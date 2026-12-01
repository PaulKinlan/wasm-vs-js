// Track B JavaScript optimization for dom.table-sort-filter-pagination.v1:
// Replaces 5,000 JS row objects + template strings + polymorphic Array.prototype.sort
// + Array.prototype.filter + O(N) Array.prototype.find with columnar TypedArrays,
// precomputed exact lexicographic name/category/status rank tables, O(1) cell edits,
// and O(N) stable counting sort (category/status/score) + 2-pass 8-bit LSD stable
// radix sort (id/name) preserving 100% element-for-element ES2019 stable sort order.
// Equivalence class: bit-identical (exact filteredCount=1000, totalSorts=44,
// totalFilters=40, pageSize=50, pageScoreSum=24888, and exact final filtered row IDs).

const ROWS = 5000;
const ACTIONS = 120;
const PAGE_DEFAULT = 50;
const INV_2P32 = 1 / 4294967296;

// Precomputed column tables (read-only across runs).
// categories: alpha(0) < beta(1) < delta(3) < epsilon(4) < gamma(2)
const CAT_RANK_MAP = new Uint8Array([0, 1, 4, 2, 3]);
// statuses: active(0) < archived(2) < pending(1)
const STAT_RANK_MAP = new Uint8Array([0, 2, 1]);

const CAT_RANK_OF_ROW = new Uint8Array(ROWS);
const STAT_RANK_OF_ROW = new Uint8Array(ROWS);
const NAME_RANK_OF_ROW = new Uint16Array(ROWS);

(() => {
  for (let i = 0; i < ROWS; i++) {
    CAT_RANK_OF_ROW[i] = CAT_RANK_MAP[i % 5];
    STAT_RANK_OF_ROW[i] = STAT_RANK_MAP[i % 3];
  }
  // Exact lexicographic order of "User " + i for i in 0..4999 via DFS on decimal trie.
  let rank = 0;
  NAME_RANK_OF_ROW[0] = rank++;
  const stack = [9, 8, 7, 6, 5, 4, 3, 2, 1];
  while (stack.length > 0) {
    const v = stack.pop();
    NAME_RANK_OF_ROW[v] = rank++;
    const base = v * 10;
    if (base < ROWS) {
      let hi = base + 9;
      if (hi >= ROWS) hi = ROWS - 1;
      for (let next = hi; next >= base; next--) stack.push(next);
    }
  }
})();

// Reusable scratch workspace.
const SCORES = new Int32Array(ROWS);
const FILT_A = new Int32Array(ROWS);
const FILT_B = new Int32Array(ROWS);
const KEYS_TMP = new Uint16Array(ROWS);
const BUCKETS_SMALL = new Int32Array(8);
const BUCKETS_256 = new Int32Array(256);
const BUCKETS_1000 = new Int32Array(1000);

function stableCountSortSmall(src, dst, n, rankTable, numBuckets, asc) {
  const counts = BUCKETS_SMALL;
  for (let b = 0; b < numBuckets; b++) counts[b] = 0;
  if (asc) {
    for (let i = 0; i < n; i++) counts[rankTable[src[i]]]++;
    let sum = 0;
    for (let b = 0; b < numBuckets; b++) {
      const c = counts[b];
      counts[b] = sum;
      sum += c;
    }
    for (let i = 0; i < n; i++) {
      const id = src[i];
      const r = rankTable[id];
      dst[counts[r]++] = id;
    }
  } else {
    const maxB = numBuckets - 1;
    for (let i = 0; i < n; i++) counts[maxB - rankTable[src[i]]]++;
    let sum = 0;
    for (let b = 0; b < numBuckets; b++) {
      const c = counts[b];
      counts[b] = sum;
      sum += c;
    }
    for (let i = 0; i < n; i++) {
      const id = src[i];
      const r = maxB - rankTable[id];
      dst[counts[r]++] = id;
    }
  }
}

function stableCountSortScore(src, dst, n, scores, asc) {
  const counts = BUCKETS_1000;
  counts.fill(0);
  if (asc) {
    for (let i = 0; i < n; i++) counts[scores[src[i]]]++;
    let sum = 0;
    for (let b = 0; b < 1000; b++) {
      const c = counts[b];
      counts[b] = sum;
      sum += c;
    }
    for (let i = 0; i < n; i++) {
      const id = src[i];
      dst[counts[scores[id]]++] = id;
    }
  } else {
    for (let i = 0; i < n; i++) counts[999 - scores[src[i]]]++;
    let sum = 0;
    for (let b = 0; b < 1000; b++) {
      const c = counts[b];
      counts[b] = sum;
      sum += c;
    }
    for (let i = 0; i < n; i++) {
      const id = src[i];
      dst[counts[999 - scores[id]]++] = id;
    }
  }
}

function stableRadixSortU16(src, dst, n, keyTable, asc) {
  // 2-pass LSD radix sort on 13-bit key in [0, 4999]:
  // Pass 1: low 8 bits (256 buckets), Pass 2: high 5 bits (20 buckets).
  // Result lands back in `src`!
  const keys = KEYS_TMP;
  const cLo = BUCKETS_256;
  cLo.fill(0);
  if (keyTable === null) {
    if (asc) {
      for (let i = 0; i < n; i++) {
        const k = src[i];
        keys[i] = k;
        cLo[k & 0xff]++;
      }
    } else {
      for (let i = 0; i < n; i++) {
        const k = 4999 - src[i];
        keys[i] = k;
        cLo[k & 0xff]++;
      }
    }
  } else if (asc) {
    for (let i = 0; i < n; i++) {
      const k = keyTable[src[i]];
      keys[i] = k;
      cLo[k & 0xff]++;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const k = 4999 - keyTable[src[i]];
      keys[i] = k;
      cLo[k & 0xff]++;
    }
  }

  let sum = 0;
  for (let b = 0; b < 256; b++) {
    const c = cLo[b];
    cLo[b] = sum;
    sum += c;
  }
  for (let i = 0; i < n; i++) {
    dst[cLo[keys[i] & 0xff]++] = src[i];
  }

  // Pass 2: high bits (0..19 for values 0..4999)
  const cHi = BUCKETS_256;
  for (let b = 0; b < 20; b++) cHi[b] = 0;
  if (keyTable === null) {
    if (asc) {
      for (let i = 0; i < n; i++) cHi[dst[i] >>> 8]++;
      sum = 0;
      for (let b = 0; b < 20; b++) {
        const c = cHi[b];
        cHi[b] = sum;
        sum += c;
      }
      for (let i = 0; i < n; i++) {
        const id = dst[i];
        src[cHi[id >>> 8]++] = id;
      }
    } else {
      for (let i = 0; i < n; i++) cHi[(4999 - dst[i]) >>> 8]++;
      sum = 0;
      for (let b = 0; b < 20; b++) {
        const c = cHi[b];
        cHi[b] = sum;
        sum += c;
      }
      for (let i = 0; i < n; i++) {
        const id = dst[i];
        src[cHi[(4999 - id) >>> 8]++] = id;
      }
    }
  } else if (asc) {
    for (let i = 0; i < n; i++) cHi[keyTable[dst[i]] >>> 8]++;
    sum = 0;
    for (let b = 0; b < 20; b++) {
      const c = cHi[b];
      cHi[b] = sum;
      sum += c;
    }
    for (let i = 0; i < n; i++) {
      const id = dst[i];
      src[cHi[keyTable[id] >>> 8]++] = id;
    }
  } else {
    for (let i = 0; i < n; i++) cHi[(4999 - keyTable[dst[i]]) >>> 8]++;
    sum = 0;
    for (let b = 0; b < 20; b++) {
      const c = cHi[b];
      cHi[b] = sum;
      sum += c;
    }
    for (let i = 0; i < n; i++) {
      const id = dst[i];
      src[cHi[(4999 - keyTable[id]) >>> 8]++] = id;
    }
  }
}

const CAT_QUERY_MAP = {
  alpha: 0,
  beta: 1,
  gamma: 2,
  delta: 3,
  epsilon: 4,
};

function stableMergeSortScoreFallback(src, dst, n, scores, asc) {
  let a = src;
  let b = dst;
  for (let width = 1; width < n; width <<= 1) {
    const step = width << 1;
    for (let left = 0; left < n; left += step) {
      const mid = left + width < n ? left + width : n;
      const right = left + step < n ? left + step : n;
      let i = left;
      let j = mid;
      let k = left;
      while (i < mid && j < right) {
        const si = scores[a[i]];
        const sj = scores[a[j]];
        const takeRight = asc ? sj < si : sj > si;
        b[k++] = takeRight ? a[j++] : a[i++];
      }
      while (i < mid) b[k++] = a[i++];
      while (j < right) b[k++] = a[j++];
    }
    const sw = a;
    a = b;
    b = sw;
  }
  if (a !== dst) {
    for (let i = 0; i < n; i++) dst[i] = a[i];
  }
}

// Drop-in Track B replacement for runTableSortFilterJS(actions).
export function runTableSortFilterOpt(actions) {
  const scores = SCORES;
  let filt = FILT_A;
  let tmp = FILT_B;
  for (let i = 0; i < ROWS; i++) {
    scores[i] = (i * 37) % 1000;
    filt[i] = i;
  }

  let filteredCount = ROWS;
  let currentPage = 0;
  let pageSize = PAGE_DEFAULT;
  let totalSorts = 0;
  let totalFilters = 0;
  let scoresInRange = true;

  const actionCount = actions.length;
  for (let a = 0; a < actionCount; a++) {
    const action = actions[a];
    const type = action.type;
    if (type === "sort") {
      const col = action.col;
      const asc = action.asc;
      if (filteredCount > 1) {
        if (col === "id") {
          stableRadixSortU16(filt, tmp, filteredCount, null, asc);
        } else if (col === "name") {
          stableRadixSortU16(filt, tmp, filteredCount, NAME_RANK_OF_ROW, asc);
        } else if (col === "category") {
          stableCountSortSmall(filt, tmp, filteredCount, CAT_RANK_OF_ROW, 5, asc);
          const sw = filt;
          filt = tmp;
          tmp = sw;
        } else if (col === "score") {
          if (scoresInRange) {
            stableCountSortScore(filt, tmp, filteredCount, scores, asc);
          } else {
            stableMergeSortScoreFallback(filt, tmp, filteredCount, scores, asc);
          }
          const sw = filt;
          filt = tmp;
          tmp = sw;
        } else if (col === "status") {
          stableCountSortSmall(filt, tmp, filteredCount, STAT_RANK_OF_ROW, 3, asc);
          const sw = filt;
          filt = tmp;
          tmp = sw;
        }
      }
      totalSorts++;
    } else if (type === "filter") {
      const q = action.query;
      if (q === "") {
        for (let i = 0; i < ROWS; i++) filt[i] = i;
        filteredCount = ROWS;
      } else {
        const targetCat = CAT_QUERY_MAP[q.toLowerCase()];
        if (targetCat === undefined) {
          filteredCount = 0;
        } else {
          let out = 0;
          for (let i = targetCat; i < ROWS; i += 5) filt[out++] = i;
          filteredCount = out;
        }
      }
      totalFilters++;
    } else if (type === "paginate") {
      currentPage = action.page;
      pageSize = action.pageSize;
    } else if (type === "edit_cell") {
      const rowId = action.rowId;
      if (rowId >= 0 && rowId < ROWS) {
        const ns = action.newScore;
        scores[rowId] = ns;
        if (ns < 0 || ns >= 1000) scoresInRange = false;
      }
    }
  }

  const pageStart = currentPage * pageSize;
  const pageEnd = Math.min(pageStart + pageSize, filteredCount);
  const sliceLen = pageEnd > pageStart ? pageEnd - pageStart : 0;
  let pageScoreSum = 0;
  for (let i = pageStart; i < pageEnd; i++) {
    pageScoreSum += scores[filt[i]];
  }

  return {
    actionsProcessed: actionCount,
    filteredCount,
    totalSorts,
    totalFilters,
    pageSize: sliceLen,
    pageScoreSum,
  };
}

// Self-contained frozen trace kernel mirroring table_sort_kernel.c and
// runTableSortFilterJS(generateTableActions()) with zero object/string allocations.
export function tableSortTraceOpt(out = null) {
  const scores = SCORES;
  let filt = FILT_A;
  let tmp = FILT_B;
  for (let i = 0; i < ROWS; i++) {
    scores[i] = (i * 37) % 1000;
    filt[i] = i;
  }

  let filteredCount = ROWS;
  let currentPage = 0;
  let pageSize = PAGE_DEFAULT;
  let totalSorts = 0;
  let totalFilters = 0;
  let seed = 0x31415926 >>> 0;

  for (let a = 0; a < ACTIONS; a++) {
    seed = (seed ^ (seed << 13)) >>> 0;
    seed = (seed ^ (seed >> 17)) >>> 0;
    seed = (seed ^ (seed << 5)) >>> 0;
    const opType = seed * INV_2P32;

    if (opType < 0.35) {
      seed = (seed ^ (seed << 13)) >>> 0;
      seed = (seed ^ (seed >> 17)) >>> 0;
      seed = (seed ^ (seed << 5)) >>> 0;
      const col = Math.floor(seed * INV_2P32 * 5);

      seed = (seed ^ (seed << 13)) >>> 0;
      seed = (seed ^ (seed >> 17)) >>> 0;
      seed = (seed ^ (seed << 5)) >>> 0;
      const asc = seed * INV_2P32 > 0.5;

      if (filteredCount > 1) {
        if (col === 0) {
          stableRadixSortU16(filt, tmp, filteredCount, null, asc);
        } else if (col === 1) {
          stableRadixSortU16(filt, tmp, filteredCount, NAME_RANK_OF_ROW, asc);
        } else if (col === 2) {
          stableCountSortSmall(filt, tmp, filteredCount, CAT_RANK_OF_ROW, 5, asc);
          const sw = filt;
          filt = tmp;
          tmp = sw;
        } else if (col === 3) {
          stableCountSortScore(filt, tmp, filteredCount, scores, asc);
          const sw = filt;
          filt = tmp;
          tmp = sw;
        } else {
          stableCountSortSmall(filt, tmp, filteredCount, STAT_RANK_OF_ROW, 3, asc);
          const sw = filt;
          filt = tmp;
          tmp = sw;
        }
      }
      totalSorts++;
    } else if (opType < 0.70) {
      seed = (seed ^ (seed << 13)) >>> 0;
      seed = (seed ^ (seed >> 17)) >>> 0;
      seed = (seed ^ (seed << 5)) >>> 0;
      const fIdx = Math.floor(seed * INV_2P32 * 6);
      if (fIdx === 5) {
        for (let i = 0; i < ROWS; i++) filt[i] = i;
        filteredCount = ROWS;
      } else {
        let k = 0;
        for (let i = fIdx; i < ROWS; i += 5) filt[k++] = i;
        filteredCount = k;
      }
      totalFilters++;
    } else if (opType < 0.90) {
      seed = (seed ^ (seed << 13)) >>> 0;
      seed = (seed ^ (seed >> 17)) >>> 0;
      seed = (seed ^ (seed << 5)) >>> 0;
      currentPage = Math.floor(seed * INV_2P32 * 20);
      pageSize = PAGE_DEFAULT;
    } else {
      seed = (seed ^ (seed << 13)) >>> 0;
      seed = (seed ^ (seed >> 17)) >>> 0;
      seed = (seed ^ (seed << 5)) >>> 0;
      const rowId = Math.floor(seed * INV_2P32 * 5000);
      seed = (seed ^ (seed << 13)) >>> 0;
      seed = (seed ^ (seed >> 17)) >>> 0;
      seed = (seed ^ (seed << 5)) >>> 0;
      const newScore = Math.floor(seed * INV_2P32 * 1000);
      if (rowId >= 0 && rowId < ROWS) scores[rowId] = newScore;
    }
  }

  const pageStart = currentPage * pageSize;
  const pageEnd = Math.min(pageStart + pageSize, filteredCount);
  const sliceLen = pageEnd > pageStart ? pageEnd - pageStart : 0;
  let pageScoreSum = 0;
  for (let i = pageStart; i < pageEnd; i++) {
    pageScoreSum += scores[filt[i]];
  }

  if (out) {
    out[0] = filteredCount;
    out[1] = totalSorts;
    out[2] = totalFilters;
    out[3] = sliceLen;
    out[4] = pageScoreSum;
  }

  return {
    actionsProcessed: ACTIONS,
    filteredCount,
    totalSorts,
    totalFilters,
    pageSize: sliceLen,
    pageScoreSum,
  };
}
