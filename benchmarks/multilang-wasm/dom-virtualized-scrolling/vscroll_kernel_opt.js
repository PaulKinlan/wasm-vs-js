// Track B optimized JavaScript kernel for dom.virtualized-scrolling.v1.
//
// Eliminates 1,800 per-action object allocations and dynamic Array growth,
// operates directly on pre-packed flat Uint32Array(scrollTop, viewportHeight)
// pairs and a reusable Uint32Array(actionsLen * 3) output buffer, and uses
// interpolation-hinted local search with exact binary-search fallback so
// every (startIndex, endIndex, visibleCount) triple is 100% bit-identical to
// runVirtualizedScrollingJS() in public/benchmarks/dom-virtualized-scrolling/engine.js.

const ROW_COUNT = 100000;

export function runVscrollOpt(prefixSums, actionsPacked, actionsLen, resultsOut) {
  let totalVisible = 0;
  let outIdx = 0;
  const maxIdx = ROW_COUNT - 1;
  const invAvgRow = maxIdx > 0 && prefixSums[ROW_COUNT] > 0
    ? ROW_COUNT / prefixSums[ROW_COUNT]
    : 1 / 59.5;

  for (let a = 0; a < actionsLen; a++) {
    const scrollTop = actionsPacked[a << 1];
    const viewportHeight = actionsPacked[(a << 1) | 1];

    let guess = (scrollTop * invAvgRow) | 0;
    if (guess > maxIdx) guess = maxIdx;
    let lo = guess - 8;
    if (lo < 0) lo = 0;
    let hi = guess + 8;
    if (hi > maxIdx) hi = maxIdx;

    if (prefixSums[lo] > scrollTop) {
      hi = lo - 1;
      lo = 0;
    } else if (prefixSums[hi] <= scrollTop) {
      lo = hi;
      hi = maxIdx;
    }

    let startIndex = lo;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (prefixSums[mid] <= scrollTop) {
        startIndex = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    let endIndex = startIndex;
    const scrollBottom = scrollTop + viewportHeight;
    while (endIndex < ROW_COUNT && prefixSums[endIndex] < scrollBottom) {
      endIndex++;
    }

    const diff = endIndex - startIndex;
    const visibleCount = diff > 1 ? diff : 1;
    resultsOut[outIdx] = startIndex;
    resultsOut[outIdx + 1] = endIndex;
    resultsOut[outIdx + 2] = visibleCount;
    outIdx += 3;
    totalVisible += visibleCount;
  }

  return totalVisible;
}
