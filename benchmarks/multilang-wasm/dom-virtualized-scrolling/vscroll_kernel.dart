// Virtualized DOM Scrolling Dart WasmGC kernel — exact mirror of
// vscroll_kernel.c and public/benchmarks/dom-virtualized-scrolling/engine.js.
//
// The prefix sums and the packed actions are copied into Dart lists before
// timing (stage_vscroll_trace), as the linear-memory variants run on a copy
// in their memory.

import 'dart:js_interop';
import 'dart:typed_data';

const int _rowCount = 100000;

@JSExport()
class VscrollKernels {
  // The staged input, and the list the kernel writes.
  static Float64List _prefix = Float64List(0);
  static Uint32List _actions = Uint32List(0);
  static int _actionsLen = 0;
  static Uint32List _results = Uint32List(0);

  /// Copies the prefix sums and the packed actions into Dart lists and
  /// allocates the result list. The harness calls this once, before timing,
  /// the way it writes the two inputs into a linear-memory module, whose
  /// result buffer is laid out in its memory. Of the result argument only the
  /// length is used.
  @JSExport('stage_vscroll_trace')
  void stageVscrollTrace(
    JSFloat64Array prefixJs,
    JSUint32Array actionsJs,
    int actionsLen,
    JSUint32Array resultsJs,
  ) {
    final prefix = prefixJs.toDart;
    final actions = actionsJs.toDart;
    _prefix = Float64List(prefix.length)..setRange(0, prefix.length, prefix);
    _actions = Uint32List(actions.length)..setRange(0, actions.length, actions);
    _actionsLen = actionsLen;
    _results = Uint32List(resultsJs.toDart.length);
  }

  /// The timed kernel: computes the windows of the staged actions. The kernel
  /// does not modify its inputs, so nothing is restored.
  @JSExport('vscroll_trace_staged')
  int vscrollTraceStaged() {
    final prefix = _prefix;
    final actions = _actions;
    final actionsLen = _actionsLen;
    final results = _results;
    return _vscrollTrace(prefix, actions, actionsLen, results);
  }

  /// Copies the windows of the last run to the caller, for the output check.
  @JSExport('read_vscroll_trace_out')
  void readVscrollTraceOut(JSUint32Array resultsJs) {
    final resultWords = _actionsLen * 3;
    if (resultWords > 0) {
      resultsJs.toDart.setRange(0, resultWords, _results);
    }
  }

  /// Stages, runs and reads back in one call, for callers that pass the
  /// arrays along.
  @JSExport('vscroll_trace')
  int vscrollTrace(
    JSFloat64Array prefixJs,
    JSUint32Array actionsJs,
    int actionsLen,
    JSUint32Array resultsJs,
  ) {
    stageVscrollTrace(prefixJs, actionsJs, actionsLen, resultsJs);
    final totalVisible = vscrollTraceStaged();
    readVscrollTraceOut(resultsJs);
    return totalVisible;
  }

  static int _vscrollTrace(
    Float64List prefix,
    Uint32List actions,
    int actionsLen,
    Uint32List results,
  ) {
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
