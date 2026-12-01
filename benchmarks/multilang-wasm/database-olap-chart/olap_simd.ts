// olap_simd.ts - Track B AssemblyScript SIMD128 variant of database-olap-chart/olap.ts
// Bit-identical to Track A olap.ts across all 560 output words and all 9 counters
// (including exact sortComparisons = 207,481).
// - Explicit SIMD128 i8x16.swizzle + i32x4.ge_u 4-row columnar predicate scan
//   with fast zero-mask skip and 4-row vectorized emit.
// - Packs (sort_key ^ desc_xor, row_id) into contiguous u64 merge keys,
//   eliminating indirect key gathers during sort.
// - 4-block-interleaved branchless select<u64> ping-pong bottom-up merge sort
//   preserving exact comparison counts.

const ROWS: u32 = 10000;
const QUERIES: u32 = 5;
const CATEGORIES: u32 = 16;
const TOP: u32 = 8;
const ROW_WORDS: u32 = 6;
const QUERY_WORDS: u32 = 6;
const HEADER: u32 = 8;
const OUT_PER_QUERY: u32 = 112;
const OUTPUT_WORDS: u32 = QUERIES * OUT_PER_QUERY;
const MAGIC: u32 = 0x50414c4f;

const INPUT_WORDS: u32 = HEADER + ROWS * ROW_WORDS + QUERIES * QUERY_WORDS; // 60038

const INPUT_OFF: usize = 0;          // 240152 bytes [0..240152)
const RESULT_OFF: usize = 240160;    // 560 * 4 = 2240 bytes [240160..242400)
const PAIRS_A_OFF: usize = 242400;   // 10000 * 8 = 80000 bytes [242400..322400)
const PAIRS_B_OFF: usize = 322400;   // 10000 * 8 = 80000 bytes [322400..402400)
const COUNTERS_OFF: usize = 402400;  // 9 * 4 = 36 bytes
const COUNT_OFF: usize = 402448;     // 16 * 4 = 64 bytes
const UNITS_OFF: usize = 402512;     // 16 * 8 = 128 bytes
const REVENUE_OFF: usize = 402640;   // 16 * 8 = 128 bytes
const REG_LUT_OFF: usize = 402768;   // 16 bytes
const CAT_LUT_OFF: usize = 402784;   // 16 bytes

let sortComps: u32 = 0;

export function input_ptr(): u32 {
  return <u32>INPUT_OFF;
}

export function result_ptr(): u32 {
  return <u32>RESULT_OFF;
}

export function counter(index: u32): u32 {
  return index < 9 ? load<u32>(COUNTERS_OFF + (<usize>index << 2)) : 0;
}

@inline
function copyU64(dst: usize, src: usize, count: u32): void {
  let k: usize = 0;
  const end2: usize = <usize>(count & ~1) << 3;
  while (k < end2) {
    v128.store(dst + k, v128.load(src + k));
    k += 16;
  }
  if ((count & 1) != 0) {
    store<u64>(dst + k, load<u64>(src + k));
  }
}

function stableSortU64(length: u32): usize {
  let src: usize = PAIRS_A_OFF;
  let dst: usize = PAIRS_B_OFF;
  let comps: u32 = 0;

  if (length <= 1) {
    sortComps = 0;
    return src;
  }

  // Specialized width = 1 pass: 2-pair unrolled branchless compare-swap
  {
    let i: u32 = 0;
    for (; i + 4 <= length; i += 4) {
      const ib: usize = <usize>i << 3;
      const a0: u64 = load<u64>(src + ib, 0);
      const b0: u64 = load<u64>(src + ib, 8);
      const a1: u64 = load<u64>(src + ib, 16);
      const b1: u64 = load<u64>(src + ib, 24);
      const lt0: bool = a0 < b0;
      const lt1: bool = a1 < b1;
      store<u64>(dst + ib, select<u64>(a0, b0, lt0), 0);
      store<u64>(dst + ib, select<u64>(b0, a0, lt0), 8);
      store<u64>(dst + ib, select<u64>(a1, b1, lt1), 16);
      store<u64>(dst + ib, select<u64>(b1, a1, lt1), 24);
    }
    for (; i + 2 <= length; i += 2) {
      const ib: usize = <usize>i << 3;
      const a: u64 = load<u64>(src + ib, 0);
      const b: u64 = load<u64>(src + ib, 8);
      const lt: bool = a < b;
      store<u64>(dst + ib, select<u64>(a, b, lt), 0);
      store<u64>(dst + ib, select<u64>(b, a, lt), 8);
    }
    comps += length >> 1;
    if (i < length) {
      const ib: usize = <usize>i << 3;
      store<u64>(dst + ib, load<u64>(src + ib));
    }
    const tmp: usize = src;
    src = dst;
    dst = tmp;
  }

  for (let width: u32 = 2; width < length; width <<= 1) {
    const step: u32 = width << 1;
    let left: u32 = 0;

    // 4-block-interleaved branchless merge
    for (; left + (step << 2) <= length; left += step << 2) {
      const l0: u32 = left;
      const l1: u32 = left + step;
      const l2: u32 = left + (step << 1);
      const l3: u32 = l2 + step;
      let i0: u32 = l0, m0: u32 = l0 + width, j0: u32 = m0, r0: u32 = l0 + step, o0: u32 = l0;
      let i1: u32 = l1, m1: u32 = l1 + width, j1: u32 = m1, r1: u32 = l1 + step, o1: u32 = l1;
      let i2: u32 = l2, m2: u32 = l2 + width, j2: u32 = m2, r2: u32 = l2 + step, o2: u32 = l2;
      let i3: u32 = l3, m3: u32 = l3 + width, j3: u32 = m3, r3: u32 = l3 + step, o3: u32 = l3;

      while (i0 < m0 && j0 < r0 && i1 < m1 && j1 < r1 && i2 < m2 && j2 < r2 && i3 < m3 && j3 < r3) {
        const a0: u64 = load<u64>(src + (<usize>i0 << 3)), b0: u64 = load<u64>(src + (<usize>j0 << 3));
        const a1: u64 = load<u64>(src + (<usize>i1 << 3)), b1: u64 = load<u64>(src + (<usize>j1 << 3));
        const a2: u64 = load<u64>(src + (<usize>i2 << 3)), b2: u64 = load<u64>(src + (<usize>j2 << 3));
        const a3: u64 = load<u64>(src + (<usize>i3 << 3)), b3: u64 = load<u64>(src + (<usize>j3 << 3));
        const t0: u32 = <u32>(a0 < b0), t1: u32 = <u32>(a1 < b1);
        const t2: u32 = <u32>(a2 < b2), t3: u32 = <u32>(a3 < b3);
        store<u64>(dst + (<usize>o0 << 3), select<u64>(a0, b0, t0 != 0)); o0++; i0 += t0; j0 += t0 ^ 1;
        store<u64>(dst + (<usize>o1 << 3), select<u64>(a1, b1, t1 != 0)); o1++; i1 += t1; j1 += t1 ^ 1;
        store<u64>(dst + (<usize>o2 << 3), select<u64>(a2, b2, t2 != 0)); o2++; i2 += t2; j2 += t2 ^ 1;
        store<u64>(dst + (<usize>o3 << 3), select<u64>(a3, b3, t3 != 0)); o3++; i3 += t3; j3 += t3 ^ 1;
      }
      while (i0 < m0 && j0 < r0) {
        const a: u64 = load<u64>(src + (<usize>i0 << 3)), b: u64 = load<u64>(src + (<usize>j0 << 3));
        const t: u32 = <u32>(a < b);
        store<u64>(dst + (<usize>o0 << 3), select<u64>(a, b, t != 0)); o0++; i0 += t; j0 += t ^ 1;
      }
      while (i1 < m1 && j1 < r1) {
        const a: u64 = load<u64>(src + (<usize>i1 << 3)), b: u64 = load<u64>(src + (<usize>j1 << 3));
        const t: u32 = <u32>(a < b);
        store<u64>(dst + (<usize>o1 << 3), select<u64>(a, b, t != 0)); o1++; i1 += t; j1 += t ^ 1;
      }
      while (i2 < m2 && j2 < r2) {
        const a: u64 = load<u64>(src + (<usize>i2 << 3)), b: u64 = load<u64>(src + (<usize>j2 << 3));
        const t: u32 = <u32>(a < b);
        store<u64>(dst + (<usize>o2 << 3), select<u64>(a, b, t != 0)); o2++; i2 += t; j2 += t ^ 1;
      }
      while (i3 < m3 && j3 < r3) {
        const a: u64 = load<u64>(src + (<usize>i3 << 3)), b: u64 = load<u64>(src + (<usize>j3 << 3));
        const t: u32 = <u32>(a < b);
        store<u64>(dst + (<usize>o3 << 3), select<u64>(a, b, t != 0)); o3++; i3 += t; j3 += t ^ 1;
      }
      comps += (o0 - l0) + (o1 - l1) + (o2 - l2) + (o3 - l3);
      if (i0 < m0) copyU64(dst + (<usize>o0 << 3), src + (<usize>i0 << 3), m0 - i0);
      else if (j0 < r0) copyU64(dst + (<usize>o0 << 3), src + (<usize>j0 << 3), r0 - j0);
      if (i1 < m1) copyU64(dst + (<usize>o1 << 3), src + (<usize>i1 << 3), m1 - i1);
      else if (j1 < r1) copyU64(dst + (<usize>o1 << 3), src + (<usize>j1 << 3), r1 - j1);
      if (i2 < m2) copyU64(dst + (<usize>o2 << 3), src + (<usize>i2 << 3), m2 - i2);
      else if (j2 < r2) copyU64(dst + (<usize>o2 << 3), src + (<usize>j2 << 3), r2 - j2);
      if (i3 < m3) copyU64(dst + (<usize>o3 << 3), src + (<usize>i3 << 3), m3 - i3);
      else if (j3 < r3) copyU64(dst + (<usize>o3 << 3), src + (<usize>j3 << 3), r3 - j3);
    }

    // 2-block-interleaved branchless merge tail
    for (; left + (step << 1) <= length; left += step << 1) {
      const l0: u32 = left;
      const l1: u32 = left + step;
      let i0: u32 = l0, m0: u32 = l0 + width, j0: u32 = m0, r0: u32 = l0 + step, o0: u32 = l0;
      let i1: u32 = l1, m1: u32 = l1 + width, j1: u32 = m1, r1: u32 = l1 + step, o1: u32 = l1;
      while (i0 < m0 && j0 < r0 && i1 < m1 && j1 < r1) {
        const a0: u64 = load<u64>(src + (<usize>i0 << 3)), b0: u64 = load<u64>(src + (<usize>j0 << 3));
        const a1: u64 = load<u64>(src + (<usize>i1 << 3)), b1: u64 = load<u64>(src + (<usize>j1 << 3));
        const t0: u32 = <u32>(a0 < b0), t1: u32 = <u32>(a1 < b1);
        store<u64>(dst + (<usize>o0 << 3), select<u64>(a0, b0, t0 != 0)); o0++; i0 += t0; j0 += t0 ^ 1;
        store<u64>(dst + (<usize>o1 << 3), select<u64>(a1, b1, t1 != 0)); o1++; i1 += t1; j1 += t1 ^ 1;
      }
      while (i0 < m0 && j0 < r0) {
        const a: u64 = load<u64>(src + (<usize>i0 << 3)), b: u64 = load<u64>(src + (<usize>j0 << 3));
        const t: u32 = <u32>(a < b);
        store<u64>(dst + (<usize>o0 << 3), select<u64>(a, b, t != 0)); o0++; i0 += t; j0 += t ^ 1;
      }
      while (i1 < m1 && j1 < r1) {
        const a: u64 = load<u64>(src + (<usize>i1 << 3)), b: u64 = load<u64>(src + (<usize>j1 << 3));
        const t: u32 = <u32>(a < b);
        store<u64>(dst + (<usize>o1 << 3), select<u64>(a, b, t != 0)); o1++; i1 += t; j1 += t ^ 1;
      }
      comps += (o0 - l0) + (o1 - l1);
      if (i0 < m0) copyU64(dst + (<usize>o0 << 3), src + (<usize>i0 << 3), m0 - i0);
      else if (j0 < r0) copyU64(dst + (<usize>o0 << 3), src + (<usize>j0 << 3), r0 - j0);
      if (i1 < m1) copyU64(dst + (<usize>o1 << 3), src + (<usize>i1 << 3), m1 - i1);
      else if (j1 < r1) copyU64(dst + (<usize>o1 << 3), src + (<usize>j1 << 3), r1 - j1);
    }

    for (; left < length; left += step) {
      const mid: u32 = left + width;
      if (mid >= length) {
        copyU64(dst + (<usize>left << 3), src + (<usize>left << 3), length - left);
        break;
      }
      let right: u32 = left + step;
      if (right > length) right = length;
      let i: u32 = left, j: u32 = mid, o: u32 = left;
      while (i < mid && j < right) {
        const a: u64 = load<u64>(src + (<usize>i << 3)), b: u64 = load<u64>(src + (<usize>j << 3));
        const takeA: u32 = <u32>(a < b);
        store<u64>(dst + (<usize>o << 3), select<u64>(a, b, takeA != 0));
        o++;
        i += takeA;
        j += takeA ^ 1;
      }
      comps += o - left;
      if (i < mid) copyU64(dst + (<usize>o << 3), src + (<usize>i << 3), mid - i);
      else if (j < right) copyU64(dst + (<usize>o << 3), src + (<usize>j << 3), right - j);
    }

    const tmp: usize = src;
    src = dst;
    dst = tmp;
  }

  sortComps = comps;
  return src;
}

export function run(byteLength: u32): u32 {
  const expected: u32 = INPUT_WORDS * 4;
  if (
    byteLength != expected ||
    load<u32>(INPUT_OFF, 0) != MAGIC ||
    load<u32>(INPUT_OFF, 4) != 1 ||
    load<u32>(INPUT_OFF, 8) != ROWS ||
    load<u32>(INPUT_OFF, 12) != QUERIES ||
    load<u32>(INPUT_OFF, 16) != CATEGORIES ||
    load<u32>(INPUT_OFF, 20) != TOP ||
    load<u32>(INPUT_OFF, 24) != ROW_WORDS ||
    load<u32>(INPUT_OFF, 28) != QUERY_WORDS
  ) return 0;

  store<u32>(COUNTERS_OFF, QUERIES, 0);
  store<u32>(COUNTERS_OFF, 0, 4);
  store<u32>(COUNTERS_OFF, 0, 8);
  store<u32>(COUNTERS_OFF, 0, 12);
  store<u32>(COUNTERS_OFF, 0, 16);
  store<u32>(COUNTERS_OFF, 0, 20);
  store<u32>(COUNTERS_OFF, QUERIES * CATEGORIES, 24);
  store<u32>(COUNTERS_OFF, QUERIES * TOP, 28);
  store<u32>(COUNTERS_OFF, OUTPUT_WORDS, 32);

  const colRegion: usize = INPUT_OFF + (<usize>(HEADER + 1 * ROWS) << 2);
  const colCategory: usize = INPUT_OFF + (<usize>(HEADER + 2 * ROWS) << 2);
  const colUnits: usize = INPUT_OFF + (<usize>(HEADER + 4 * ROWS) << 2);
  const colRevenue: usize = INPUT_OFF + (<usize>(HEADER + 5 * ROWS) << 2);
  const queryStart: usize = INPUT_OFF + (<usize>(HEADER + ROWS * ROW_WORDS) << 2);

  const vZero: v128 = i32x4(0, 0, 0, 0);
  const vFour: v128 = i32x4.splat(4);

  for (let q: u32 = 0; q < QUERIES; q++) {
    const qp: usize = queryStart + (<usize>(q * QUERY_WORDS) << 2);
    const regionMask: u32 = load<u32>(qp, 0);
    const categoryMask: u32 = load<u32>(qp, 4);
    const minUnits: u32 = load<u32>(qp, 8);
    const descending: u32 = load<u32>(qp, 12);
    const sortColumn: u32 = load<u32>(qp, 16);
    const revision: u32 = load<u32>(qp, 20);

    for (let off: usize = 0; off < 64; off += 16) v128.store(COUNT_OFF + off, vZero);
    for (let off: usize = 0; off < 128; off += 16) {
      v128.store(UNITS_OFF + off, vZero);
      v128.store(REVENUE_OFF + off, vZero);
    }

    for (let b: u32 = 0; b < 16; b++) {
      store<u8>(REG_LUT_OFF + <usize>b, b < 8 && ((regionMask >> b) & 1) != 0 ? 0xff : 0);
      store<u8>(CAT_LUT_OFF + <usize>b, ((categoryMask >> b) & 1) != 0 ? 0xff : 0);
    }
    const regLut: v128 = v128.load(REG_LUT_OFF);
    const catLut: v128 = v128.load(CAT_LUT_OFF);
    const vMinUnits: v128 = i32x4.splat(<i32>minUnits);
    const descXor: u32 = descending != 0 ? 0xffffffff : 0;
    const vDescXor: v128 = i32x4.splat(<i32>descXor);
    const colKey: usize = sortColumn == 0 ? colRevenue : colUnits;

    let matched: u32 = 0;
    let filterDigest: u32 = 0x811c9dc5;
    let vRow: v128 = i32x4(0, 1, 2, 3);

    for (let row: u32 = 0; row < ROWS; row += 4, vRow = i32x4.add(vRow, vFour)) {
      const rb: usize = <usize>row << 2;
      const vReg: v128 = v128.load(colRegion + rb);
      const vCat: v128 = v128.load(colCategory + rb);
      const vAmt: v128 = v128.load(colUnits + rb);

      const mRc: v128 = v128.and(i8x16.swizzle(regLut, vReg), i8x16.swizzle(catLut, vCat));
      const mAll: v128 = v128.and(i32x4.shl(mRc, 24), i32x4.ge_u(vAmt, vMinUnits));
      let mask: u32 = <u32>i32x4.bitmask(mAll);
      if (mask == 0) continue;

      if (mask == 0xf) {
        const vK: v128 = v128.xor(v128.load(colKey + rb), vDescXor);
        const dstP: usize = PAIRS_A_OFF + (<usize>matched << 3);
        v128.store(dstP, i32x4.shuffle(vRow, vK, 0, 4, 1, 5), 0);
        v128.store(dstP, i32x4.shuffle(vRow, vK, 2, 6, 3, 7), 16);
        matched += 4;
        filterDigest = (filterDigest ^ row) * 0x01000193;
        filterDigest = (filterDigest ^ (row + 1)) * 0x01000193;
        filterDigest = (filterDigest ^ (row + 2)) * 0x01000193;
        filterDigest = (filterDigest ^ (row + 3)) * 0x01000193;

        const c0: usize = <usize>load<u32>(colCategory + rb, 0);
        const c1: usize = <usize>load<u32>(colCategory + rb, 4);
        const c2: usize = <usize>load<u32>(colCategory + rb, 8);
        const c3: usize = <usize>load<u32>(colCategory + rb, 12);
        store<u32>(COUNT_OFF + (c0 << 2), load<u32>(COUNT_OFF + (c0 << 2)) + 1);
        store<u64>(UNITS_OFF + (c0 << 3), load<u64>(UNITS_OFF + (c0 << 3)) + <u64>load<u32>(colUnits + rb, 0));
        store<u64>(REVENUE_OFF + (c0 << 3), load<u64>(REVENUE_OFF + (c0 << 3)) + <u64>load<u32>(colRevenue + rb, 0));

        store<u32>(COUNT_OFF + (c1 << 2), load<u32>(COUNT_OFF + (c1 << 2)) + 1);
        store<u64>(UNITS_OFF + (c1 << 3), load<u64>(UNITS_OFF + (c1 << 3)) + <u64>load<u32>(colUnits + rb, 4));
        store<u64>(REVENUE_OFF + (c1 << 3), load<u64>(REVENUE_OFF + (c1 << 3)) + <u64>load<u32>(colRevenue + rb, 4));

        store<u32>(COUNT_OFF + (c2 << 2), load<u32>(COUNT_OFF + (c2 << 2)) + 1);
        store<u64>(UNITS_OFF + (c2 << 3), load<u64>(UNITS_OFF + (c2 << 3)) + <u64>load<u32>(colUnits + rb, 8));
        store<u64>(REVENUE_OFF + (c2 << 3), load<u64>(REVENUE_OFF + (c2 << 3)) + <u64>load<u32>(colRevenue + rb, 8));

        store<u32>(COUNT_OFF + (c3 << 2), load<u32>(COUNT_OFF + (c3 << 2)) + 1);
        store<u64>(UNITS_OFF + (c3 << 3), load<u64>(UNITS_OFF + (c3 << 3)) + <u64>load<u32>(colUnits + rb, 12));
        store<u64>(REVENUE_OFF + (c3 << 3), load<u64>(REVENUE_OFF + (c3 << 3)) + <u64>load<u32>(colRevenue + rb, 12));
        continue;
      }

      do {
        const lane: u32 = ctz<u32>(mask);
        mask &= mask - 1;
        const r: u32 = row + lane;
        const rOff: usize = <usize>r << 2;
        const cat: usize = <usize>load<u32>(colCategory + rOff);
        const amt: u32 = load<u32>(colUnits + rOff);
        const rev: u32 = load<u32>(colRevenue + rOff);
        const key: u32 = load<u32>(colKey + rOff) ^ descXor;
        store<u64>(PAIRS_A_OFF + (<usize>matched << 3), (<u64>key << 32) | <u64>r);
        matched++;
        filterDigest = (filterDigest ^ r) * 0x01000193;
        store<u32>(COUNT_OFF + (cat << 2), load<u32>(COUNT_OFF + (cat << 2)) + 1);
        store<u64>(UNITS_OFF + (cat << 3), load<u64>(UNITS_OFF + (cat << 3)) + <u64>amt);
        store<u64>(REVENUE_OFF + (cat << 3), load<u64>(REVENUE_OFF + (cat << 3)) + <u64>rev);
      } while (mask != 0);
    }

    const sorted: usize = stableSortU64(matched);

    store<u32>(COUNTERS_OFF, load<u32>(COUNTERS_OFF, 4) + ROWS, 4);
    store<u32>(COUNTERS_OFF, load<u32>(COUNTERS_OFF, 8) + ROWS * 3, 8);
    store<u32>(COUNTERS_OFF, load<u32>(COUNTERS_OFF, 12) + matched, 12);
    store<u32>(COUNTERS_OFF, load<u32>(COUNTERS_OFF, 16) + sortComps, 16);
    store<u32>(COUNTERS_OFF, load<u32>(COUNTERS_OFF, 20) + matched, 20);

    let outP: usize = RESULT_OFF + (<usize>(q * OUT_PER_QUERY) << 2);
    store<u32>(outP, q, 0);
    store<u32>(outP, matched, 4);
    store<u32>(outP, sortColumn, 8);
    store<u32>(outP, descending, 12);
    store<u32>(outP, filterDigest, 16);
    store<u32>(outP, TOP, 20);
    store<u32>(outP, CATEGORIES, 24);
    store<u32>(outP, revision, 28);
    outP += 32;

    for (let i: u32 = 0; i < TOP; i++) {
      const row: u32 = <u32>load<u64>(sorted + (<usize>i << 3));
      const rOff: usize = <usize>row << 2;
      store<u32>(outP, row, 0);
      store<u32>(outP, load<u32>(colUnits + rOff), 4);
      store<u32>(outP, load<u32>(colRevenue + rOff), 8);
      outP += 12;
    }

    for (let b: usize = 0; b < <usize>CATEGORIES; b++) {
      const u: u64 = load<u64>(UNITS_OFF + (b << 3));
      const r: u64 = load<u64>(REVENUE_OFF + (b << 3));
      store<u32>(outP, load<u32>(COUNT_OFF + (b << 2)), 0);
      store<u32>(outP, <u32>u, 4);
      store<u32>(outP, <u32>(u >> 32), 8);
      store<u32>(outP, <u32>r, 12);
      store<u32>(outP, <u32>(r >> 32), 16);
      outP += 20;
    }
  }
  return OUTPUT_WORDS;
}
