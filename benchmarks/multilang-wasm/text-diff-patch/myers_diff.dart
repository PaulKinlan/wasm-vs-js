// text-diff-patch Dart WasmGC kernel — exact mirror of the JS myersDiff
// (same prefix/suffix trim, O(ND) forward pass with per-d trace snapshots,
// same backtrack, same op emission order, same counters). Inputs are interned
// line IDs, copied into Dart lists before timing (stage_myers_diff), as the
// linear-memory variants run on a copy in their memory. Emits (op, x, y)
// triples; line values are derivable from base/target so they are not written.
//
// Dart note: the v/trace working set uses dart:typed_data buffers (the JS
// baseline uses Int32Array) — no f32 issue here, but the WasmGC managed-heap
// version is still disclosed separately from the linear-memory variants.

import 'dart:js_interop';
import 'dart:typed_data';

@JSExport()
class MyersKernels {
  // The staged input, and the lists the kernel writes.
  static Uint32List _base = Uint32List(0);
  static Uint32List _target = Uint32List(0);
  static Uint32List _outOp = Uint32List(0);
  static Uint32List _outX = Uint32List(0);
  static Uint32List _outY = Uint32List(0);
  static Uint32List _scratch = Uint32List(0);
  static int _outCap = 0;
  static Uint32List _ed = Uint32List(0);
  static Uint32List _fs = Uint32List(0);

  // What the last run returned.
  static int _count = 0;

  /// Copies the two inputs into Dart lists and allocates the output and
  /// scratch lists. The harness calls this once, before timing, the way it
  /// writes the inputs into a linear-memory module and lays out that module's
  /// output and scratch regions. Of the output and scratch arguments only the
  /// lengths are used.
  @JSExport('stage_myers_diff')
  void stageMyersDiff(
    JSUint32Array baseJs,
    JSUint32Array targetJs,
    JSUint32Array outOpJs,
    JSUint32Array outXJs,
    JSUint32Array outYJs,
    JSUint32Array scratchJs,
    int outCap,
    JSUint32Array edJs,
    JSUint32Array fsJs,
  ) {
    final base = baseJs.toDart;
    final target = targetJs.toDart;
    _base = Uint32List(base.length)..setRange(0, base.length, base);
    _target = Uint32List(target.length)..setRange(0, target.length, target);
    _outOp = Uint32List(outOpJs.toDart.length);
    _outX = Uint32List(outXJs.toDart.length);
    _outY = Uint32List(outYJs.toDart.length);
    _scratch = Uint32List(scratchJs.toDart.length);
    _outCap = outCap;
    _ed = Uint32List(edJs.toDart.length);
    _fs = Uint32List(fsJs.toDart.length);
  }

  /// The timed kernel: diffs the staged input. The kernel does not modify
  /// its inputs, so nothing is restored.
  @JSExport('myers_diff_staged')
  int myersDiffStaged() {
    final base = _base;
    final target = _target;
    final outOp = _outOp;
    final outX = _outX;
    final outY = _outY;
    final scratch = _scratch;
    final outCap = _outCap;
    final ed = _ed;
    final fs = _fs;
    final count = _myersDiff(
      base,
      target,
      outOp,
      outX,
      outY,
      scratch,
      outCap,
      ed,
      fs,
    );
    _count = count;
    return count;
  }

  /// Copies the edit script and the two counters of the last run to the
  /// caller, for the output check.
  @JSExport('read_myers_diff_out')
  void readMyersDiffOut(
    JSUint32Array outOpJs,
    JSUint32Array outXJs,
    JSUint32Array outYJs,
    JSUint32Array edJs,
    JSUint32Array fsJs,
  ) {
    final count = _count;
    if (count > 0) {
      outOpJs.toDart.setRange(0, count, _outOp);
      outXJs.toDart.setRange(0, count, _outX);
      outYJs.toDart.setRange(0, count, _outY);
    }
    edJs.toDart.setRange(0, _ed.length, _ed);
    fsJs.toDart.setRange(0, _fs.length, _fs);
  }

  /// Stages, diffs and reads back in one call, for callers that pass the
  /// arrays along.
  @JSExport('myers_diff')
  int myersDiff(
    JSUint32Array baseJs,
    JSUint32Array targetJs,
    JSUint32Array outOpJs,
    JSUint32Array outXJs,
    JSUint32Array outYJs,
    JSUint32Array scratchJs,
    int outCap,
    JSUint32Array edJs,
    JSUint32Array fsJs,
  ) {
    stageMyersDiff(
      baseJs,
      targetJs,
      outOpJs,
      outXJs,
      outYJs,
      scratchJs,
      outCap,
      edJs,
      fsJs,
    );
    final count = myersDiffStaged();
    readMyersDiffOut(outOpJs, outXJs, outYJs, edJs, fsJs);
    return count;
  }

  static int _myersDiff(
    Uint32List base,
    Uint32List target,
    Uint32List outOp,
    Uint32List outX,
    Uint32List outY,
    Uint32List scratch,
    int outCap,
    Uint32List ed,
    Uint32List fs,
  ) {
    int prefix = 0;
    while (prefix < base.length && prefix < target.length &&
        base[prefix] == target[prefix]) {
      prefix++;
    }
    int suffix = 0;
    while (suffix < base.length - prefix && suffix < target.length - prefix &&
        base[base.length - 1 - suffix] == target[target.length - 1 - suffix]) {
      suffix++;
    }
    final n = base.length - prefix - suffix;
    final m = target.length - prefix - suffix;
    final max = n + m;
    final vstride = 2 * max + 1;
    // scratch layout: v[0..vstride), then trace snapshots of vstride each.
    final v = Uint32List.view(scratch.buffer, scratch.offsetInBytes, vstride);
    final trace = Uint32List.view(
      scratch.buffer,
      scratch.offsetInBytes + vstride * 4,
      vstride * (max + 1),
    );

    int count = 0;
    int editDistance = 0;
    int frontierSteps = 0;

    // Suffix equal ops first (JS push order).
    for (int index = 0; index < suffix; index++) {
      if (count >= outCap) break;
      outOp[count] = 0;
      outX[count] = base.length - 1 - index;
      outY[count] = target.length - 1 - index;
      count++;
    }

    if (n == 0) {
      for (int y = m - 1; y >= 0; y--) {
        if (count >= outCap) break;
        outOp[count] = 2;
        outX[count] = prefix;
        outY[count] = prefix + y;
        count++;
      }
      editDistance = m;
    } else if (m == 0) {
      for (int x = n - 1; x >= 0; x--) {
        if (count >= outCap) break;
        outOp[count] = 1;
        outX[count] = prefix + x;
        outY[count] = prefix;
        count++;
      }
      editDistance = n;
    } else {
      final offset = max;
      v[offset + 1] = 0;
      var d = 0;
      var done = false;
      while (d <= max && !done) {
        for (var k = -d; k <= d; k += 2) {
          frontierSteps++;
          int x;
          if (k == -d || (k != d && v[offset + k - 1] < v[offset + k + 1])) {
            x = v[offset + k + 1];
          } else {
            x = v[offset + k - 1] + 1;
          }
          var y = x - k;
          while (x < n && y < m && base[prefix + x] == target[prefix + y]) {
            x++;
            y++;
          }
          v[offset + k] = x;
          if (x >= n && y >= m) {
            trace.setRange(d * vstride, d * vstride + vstride, v);
            editDistance = d;
            done = true;
            break;
          }
        }
        if (!done) {
          trace.setRange(d * vstride, d * vstride + vstride, v);
        }
        d++;
      }

      var x = n;
      var y = m;
      for (var d2 = editDistance; d2 > 0; d2--) {
        final prior = Uint32List.view(
          scratch.buffer,
          scratch.offsetInBytes + vstride * 4 + (d2 - 1) * vstride * 4,
          vstride,
        );
        final k = x - y;
        final down = k == -d2 || (k != d2 && prior[offset + k - 1] < prior[offset + k + 1]);
        final previousK = down ? k + 1 : k - 1;
        final previousX = prior[offset + previousK];
        final previousY = previousX - previousK;
        while (x > previousX && y > previousY) {
          x--;
          y--;
          if (count >= outCap) break;
          outOp[count] = 0;
          outX[count] = prefix + x;
          outY[count] = prefix + y;
          count++;
        }
        if (down) {
          y--;
          if (count >= outCap) break;
          outOp[count] = 2;
          outX[count] = prefix + x;
          outY[count] = prefix + y;
          count++;
        } else {
          x--;
          if (count >= outCap) break;
          outOp[count] = 1;
          outX[count] = prefix + x;
          outY[count] = prefix + y;
          count++;
        }
      }
    }
    // Prefix equal ops.
    for (int index = prefix - 1; index >= 0; index--) {
      if (count >= outCap) break;
      outOp[count] = 0;
      outX[count] = index;
      outY[count] = index;
      count++;
    }
    // Reverse the whole script (JS reverse.reverse()).
    for (int i = 0; i < count ~/ 2; i++) {
      final j = count - 1 - i;
      final to = outOp[i], tx = outX[i], ty = outY[i];
      outOp[i] = outOp[j];
      outX[i] = outX[j];
      outY[i] = outY[j];
      outOp[j] = to;
      outX[j] = tx;
      outY[j] = ty;
    }

    ed[0] = editDistance;
    fs[0] = frontierSteps;
    return count;
  }
}

void main() {
  dartKernels = createJSInteropWrapper(MyersKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
