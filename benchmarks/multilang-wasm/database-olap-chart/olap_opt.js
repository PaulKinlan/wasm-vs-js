// Track B JavaScript optimization for database.olap-chart.v1:
// Eliminates 35 per-run TypedArray allocations, indirect column() gathers during
// sorting, per-pass temp->indexes copy-back, per-comparison object increments,
// and 64-bit carry branches in the filter loop. Packs (sortKey, rowId) into exact
// 46-bit IEEE-754 Float64 merge keys (32-bit u32 key + 14-bit rowId < 53-bit exact
// mantissa), runs 4-block-interleaved branchless arithmetic merge sort `b + (a - b) * t`
// with specialized width=1 pass and batched comparison counts (preserving exact
// sortComparisons = 207,481), and accumulates exact 64-bit category totals in
// Float64Array(16) unpacked once per category.
// Equivalence class: bit-identical (exact 560 output words, FNV-1a 0x56304683,
// and all 9 telemetry counters including sortComparisons = 207,481).

const ROWS = 10000;
const QUERIES = 5;
const CATEGORIES = 16;
const TOP = 8;
const ROW_WORDS = 6;
const QUERY_WORDS = 6;
const HEADER_WORDS = 8;
const OUTPUT_WORDS_PER_QUERY = 112;
const OUTPUT_WORDS = OUTPUT_WORDS_PER_QUERY * QUERIES;

const ROW_STRIDE = 16384; // 2^14 > ROWS (10000); 32 + 14 = 46 bits < 53-bit Float64 mantissa
const ROW_MASK = 0x3fff;
const U32_MAX = 0xffffffff;
const INV_2P32 = 1 / 4294967296;

export function createOlapOptWorkspace() {
  return {
    pairsA: new Float64Array(ROWS),
    pairsB: new Float64Array(ROWS),
    count: new Uint32Array(CATEGORIES),
    unitsSum: new Float64Array(CATEGORIES),
    revSum: new Float64Array(CATEGORIES),
    output: new Uint32Array(OUTPUT_WORDS),
  };
}

const defaultWorkspace = createOlapOptWorkspace();

function stableSortPairs(pairsA, pairsB, length) {
  if (length <= 1) return { sorted: pairsA, comps: 0 };
  let src = pairsA;
  let dst = pairsB;
  let comps = 0;

  // Specialized width = 1 pass: 2-pair unrolled branchless compare-swap.
  {
    let i = 0;
    for (; i + 4 <= length; i += 4) {
      const a0 = src[i], b0 = src[i + 1];
      const a1 = src[i + 2], b1 = src[i + 3];
      const d0 = (a0 - b0) * +(a0 < b0);
      const d1 = (a1 - b1) * +(a1 < b1);
      dst[i] = b0 + d0;
      dst[i + 1] = a0 - d0;
      dst[i + 2] = b1 + d1;
      dst[i + 3] = a1 - d1;
    }
    for (; i + 2 <= length; i += 2) {
      const a = src[i], b = src[i + 1];
      const d = (a - b) * +(a < b);
      dst[i] = b + d;
      dst[i + 1] = a - d;
    }
    comps += length >>> 1;
    if (i < length) dst[i] = src[i];
    const sw = src;
    src = dst;
    dst = sw;
  }

  for (let width = 2; width < length; width <<= 1) {
    const step = width << 1;
    const step4 = step << 2;
    const step2 = step << 1;
    let left = 0;

    // 4-block-interleaved branchless merge: 4x ILP hides load->FCMP->FMADD latency.
    for (; left + step4 <= length; left += step4) {
      const l0 = left, l1 = left + step, l2 = l1 + step, l3 = l2 + step;
      let i0 = l0, m0 = l0 + width, j0 = m0, r0 = l0 + step, o0 = l0;
      let i1 = l1, m1 = l1 + width, j1 = m1, r1 = l1 + step, o1 = l1;
      let i2 = l2, m2 = l2 + width, j2 = m2, r2 = l2 + step, o2 = l2;
      let i3 = l3, m3 = l3 + width, j3 = m3, r3 = l3 + step, o3 = l3;
      while (
        i0 < m0 && j0 < r0 && i1 < m1 && j1 < r1 &&
        i2 < m2 && j2 < r2 && i3 < m3 && j3 < r3
      ) {
        const a0 = src[i0], b0 = src[j0], a1 = src[i1], b1 = src[j1];
        const a2 = src[i2], b2 = src[j2], a3 = src[i3], b3 = src[j3];
        const t0 = +(a0 < b0), t1 = +(a1 < b1), t2 = +(a2 < b2), t3 = +(a3 < b3);
        dst[o0++] = b0 + (a0 - b0) * t0; i0 += t0; j0 += 1 - t0;
        dst[o1++] = b1 + (a1 - b1) * t1; i1 += t1; j1 += 1 - t1;
        dst[o2++] = b2 + (a2 - b2) * t2; i2 += t2; j2 += 1 - t2;
        dst[o3++] = b3 + (a3 - b3) * t3; i3 += t3; j3 += 1 - t3;
      }
      while (i0 < m0 && j0 < r0) {
        const a = src[i0], b = src[j0], t = +(a < b);
        dst[o0++] = b + (a - b) * t; i0 += t; j0 += 1 - t;
      }
      while (i1 < m1 && j1 < r1) {
        const a = src[i1], b = src[j1], t = +(a < b);
        dst[o1++] = b + (a - b) * t; i1 += t; j1 += 1 - t;
      }
      while (i2 < m2 && j2 < r2) {
        const a = src[i2], b = src[j2], t = +(a < b);
        dst[o2++] = b + (a - b) * t; i2 += t; j2 += 1 - t;
      }
      while (i3 < m3 && j3 < r3) {
        const a = src[i3], b = src[j3], t = +(a < b);
        dst[o3++] = b + (a - b) * t; i3 += t; j3 += 1 - t;
      }
      comps += (o0 - l0) + (o1 - l1) + (o2 - l2) + (o3 - l3);
      while (i0 < m0) dst[o0++] = src[i0++];
      while (j0 < r0) dst[o0++] = src[j0++];
      while (i1 < m1) dst[o1++] = src[i1++];
      while (j1 < r1) dst[o1++] = src[j1++];
      while (i2 < m2) dst[o2++] = src[i2++];
      while (j2 < r2) dst[o2++] = src[j2++];
      while (i3 < m3) dst[o3++] = src[i3++];
      while (j3 < r3) dst[o3++] = src[j3++];
    }

    // 2-block-interleaved branchless tail.
    for (; left + step2 <= length; left += step2) {
      const l0 = left, l1 = left + step;
      let i0 = l0, m0 = l0 + width, j0 = m0, r0 = l0 + step, o0 = l0;
      let i1 = l1, m1 = l1 + width, j1 = m1, r1 = l1 + step, o1 = l1;
      while (i0 < m0 && j0 < r0 && i1 < m1 && j1 < r1) {
        const a0 = src[i0], b0 = src[j0], a1 = src[i1], b1 = src[j1];
        const t0 = +(a0 < b0), t1 = +(a1 < b1);
        dst[o0++] = b0 + (a0 - b0) * t0; i0 += t0; j0 += 1 - t0;
        dst[o1++] = b1 + (a1 - b1) * t1; i1 += t1; j1 += 1 - t1;
      }
      while (i0 < m0 && j0 < r0) {
        const a = src[i0], b = src[j0], t = +(a < b);
        dst[o0++] = b + (a - b) * t; i0 += t; j0 += 1 - t;
      }
      while (i1 < m1 && j1 < r1) {
        const a = src[i1], b = src[j1], t = +(a < b);
        dst[o1++] = b + (a - b) * t; i1 += t; j1 += 1 - t;
      }
      comps += (o0 - l0) + (o1 - l1);
      while (i0 < m0) dst[o0++] = src[i0++];
      while (j0 < r0) dst[o0++] = src[j0++];
      while (i1 < m1) dst[o1++] = src[i1++];
      while (j1 < r1) dst[o1++] = src[j1++];
    }

    // Final 1-block tail.
    for (; left < length; left += step) {
      const mid = left + width;
      if (mid >= length) {
        for (let k = left; k < length; k++) dst[k] = src[k];
        break;
      }
      const right = left + step < length ? left + step : length;
      let i = left, j = mid, out = left;
      while (i < mid && j < right) {
        const a = src[i], b = src[j], t = +(a < b);
        dst[out++] = b + (a - b) * t;
        i += t;
        j += 1 - t;
      }
      comps += out - left;
      while (i < mid) dst[out++] = src[i++];
      while (j < right) dst[out++] = src[j++];
    }

    const sw = src;
    src = dst;
    dst = sw;
  }

  return { sorted: src, comps };
}

export function runOlapOpt(fixture, ws = defaultWorkspace) {
  const words = new Uint32Array(fixture.buffer, fixture.byteOffset, fixture.byteLength >>> 2);
  const output = ws.output;
  const pairsA = ws.pairsA;
  const pairsB = ws.pairsB;
  const count = ws.count;
  const unitsSum = ws.unitsSum;
  const revSum = ws.revSum;

  const regBase = HEADER_WORDS + ROWS;
  const catBase = HEADER_WORDS + ROWS * 2;
  const unitsBase = HEADER_WORDS + ROWS * 4;
  const revBase = HEADER_WORDS + ROWS * 5;
  const queryStart = HEADER_WORDS + ROWS * ROW_WORDS;

  let matchedTotal = 0;
  let sortComparisons = 0;

  for (let q = 0; q < QUERIES; q++) {
    const qOff = queryStart + q * QUERY_WORDS;
    const regionMask = words[qOff];
    const categoryMask = words[qOff + 1];
    const minUnits = words[qOff + 2];
    const descending = words[qOff + 3];
    const sortColumn = words[qOff + 4];
    const controlRevision = words[qOff + 5];

    count.fill(0);
    unitsSum.fill(0);
    revSum.fill(0);

    let matched = 0;
    let filterDigest = 0x811c9dc5;
    const sortByRev = sortColumn === 0;

    if (descending === 0) {
      for (let row = 0; row < ROWS; row++) {
        const region = words[regBase + row];
        if (((regionMask >>> region) & 1) === 0) continue;
        const category = words[catBase + row];
        if (((categoryMask >>> category) & 1) === 0) continue;
        const units = words[unitsBase + row];
        if (units < minUnits) continue;

        const rev = words[revBase + row];
        pairsA[matched++] = (sortByRev ? rev : units) * ROW_STRIDE + row;
        filterDigest = Math.imul(filterDigest ^ row, 0x01000193) >>> 0;
        count[category] += 1;
        unitsSum[category] += units;
        revSum[category] += rev;
      }
    } else {
      for (let row = 0; row < ROWS; row++) {
        const region = words[regBase + row];
        if (((regionMask >>> region) & 1) === 0) continue;
        const category = words[catBase + row];
        if (((categoryMask >>> category) & 1) === 0) continue;
        const units = words[unitsBase + row];
        if (units < minUnits) continue;

        const rev = words[revBase + row];
        pairsA[matched++] = (U32_MAX - (sortByRev ? rev : units)) * ROW_STRIDE + row;
        filterDigest = Math.imul(filterDigest ^ row, 0x01000193) >>> 0;
        count[category] += 1;
        unitsSum[category] += units;
        revSum[category] += rev;
      }
    }

    matchedTotal += matched;
    const { sorted, comps } = stableSortPairs(pairsA, pairsB, matched);
    sortComparisons += comps;

    let out = q * OUTPUT_WORDS_PER_QUERY;
    output[out++] = q;
    output[out++] = matched;
    output[out++] = sortColumn;
    output[out++] = descending;
    output[out++] = filterDigest;
    output[out++] = TOP;
    output[out++] = CATEGORIES;
    output[out++] = controlRevision;

    for (let i = 0; i < TOP; i++) {
      const row = (sorted[i] | 0) & ROW_MASK;
      output[out++] = row;
      output[out++] = words[unitsBase + row];
      output[out++] = words[revBase + row];
    }

    for (let bin = 0; bin < CATEGORIES; bin++) {
      const u = unitsSum[bin];
      const r = revSum[bin];
      output[out++] = count[bin];
      output[out++] = u >>> 0;
      output[out++] = Math.floor(u * INV_2P32) >>> 0;
      output[out++] = r >>> 0;
      output[out++] = Math.floor(r * INV_2P32) >>> 0;
    }
  }

  return {
    output,
    counters: {
      queries: QUERIES,
      rowsVisited: QUERIES * ROWS,
      predicateChecks: QUERIES * ROWS * 3,
      matchedRows: matchedTotal,
      sortComparisons,
      aggregateRows: matchedTotal,
      chartBins: QUERIES * CATEGORIES,
      outputRows: QUERIES * TOP,
      outputWords: OUTPUT_WORDS,
    },
  };
}
