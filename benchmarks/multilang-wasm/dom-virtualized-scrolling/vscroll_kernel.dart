// Virtualized DOM Scrolling Dart WasmGC kernel — exact mirror of
// vscroll_kernel.c and public/benchmarks/dom-virtualized-scrolling/engine.js.

import 'dart:js_interop';

const int _rowCount = 100000;

@JSExport()
class VscrollKernels {
  @JSExport('vscroll_trace')
  int vscrollTrace(
    JSFloat64Array prefixJs,
    JSUint32Array actionsJs,
    int actionsLen,
    JSUint32Array resultsJs,
  ) {
    final prefix = prefixJs.toDart;
    final actions = actionsJs.toDart;
    final results = resultsJs.toDart;

    int totalVisible = 0;
    for (int a = 0; a < actionsLen; a++) {
      final double scrollTop = actions[a << 1].toDouble();
      final double viewportHeight = actions[(a << 1) | 1].toDouble();

      int lo = 0;
      int hi = _rowCount - 1;
      int startIndex = 0;
      while (lo <= hi) {
        final int mid = (lo + hi) >> 1;
        if (prefix[mid] <= scrollTop) {
          startIndex = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }

      int endIndex = startIndex;
      final double scrollBottom = scrollTop + viewportHeight;
      while (endIndex < _rowCount && prefix[endIndex] < scrollBottom) {
        endIndex++;
      }

      int visibleCount = endIndex - startIndex;
      if (visibleCount < 1) visibleCount = 1;

      final int outBase = a * 3;
      results[outBase] = startIndex;
      results[outBase + 1] = endIndex;
      results[outBase + 2] = visibleCount;
      totalVisible += visibleCount;
    }

    return totalVisible;
  }
}

@JS('dartKernels')
external set dartKernels(JSObject value);

void main() {
  dartKernels = createJSInteropWrapper(VscrollKernels());
}
