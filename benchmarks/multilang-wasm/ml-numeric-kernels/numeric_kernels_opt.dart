// Track B optimized Dart WasmGC kernels for ml-numeric-kernels.
//
// Eliminates @JS('Math.fround') boundary calls (using native Float32List store
// demotion and a local Float32List(2) rounding scratch), stages small tensors
// into reusable native WasmGC typed arrays via tight manual loops, hoists
// multi-channel accumulators into scalar registers for convI8/convF32, and
// caches row deltas in softmaxI8 (100% bit-identical to strict-f32/i8 oracle).

import 'dart:js_interop';
import 'dart:typed_data';

final Float32List _f = Float32List(2);
final Float32List _aF32 = Float32List(72);
final Float32List _bF32 = Float32List(63);
final Float32List _inConvF32 = Float32List(192);
final Float32List _wConvF32 = Float32List(108);
final Float32List _softRowF32 = Float32List(16);
final Int8List _aI8 = Int8List(72);
final Int8List _bI8 = Int8List(63);
final Int8List _inConvI8 = Int8List(192);
final Int8List _wConvI8 = Int8List(108);
final Int32List _softRowD = Int32List(16);
final Int32List _lutI8 = Int32List.fromList(const <int>[256, 94, 35, 13, 5, 2, 1, 0, 0]);

double _f32(double x) {
  _f[0] = x;
  return _f[0];
}

double _expApproxF32(double value) {
  final f = _f;
  final x = value < -8.0 ? -8.0 : (value > 0.0 ? 0.0 : value);
  f[0] = x / 256.0;
  f[0] = 1.0 + f[0];
  double y = f[0];
  f[0] = y * y; y = f[0];
  f[0] = y * y; y = f[0];
  f[0] = y * y; y = f[0];
  f[0] = y * y; y = f[0];
  f[0] = y * y; y = f[0];
  f[0] = y * y; y = f[0];
  f[0] = y * y; y = f[0];
  f[0] = y * y; y = f[0];
  return y;
}

@JSExport()
class NumericKernels {
  @JSExport('gemmF32')
  void gemmF32(JSFloat32Array aJs, JSFloat32Array bJs, JSFloat32Array outJs) {
    final aRaw = aJs.toDart;
    final bRaw = bJs.toDart;
    final out = outJs.toDart;
    final a = _aF32;
    final b = _bF32;
    for (int i = 0; i < 72; i++) a[i] = aRaw[i];
    for (int i = 0; i < 63; i++) b[i] = bRaw[i];
    final f = _f;

    for (int i = 0; i < 8; i++) {
      final aRow = i * 9;
      final outRow = i * 7;
      for (int j = 0; j < 7; j++) {
        double acc = 0.0;
        for (int k = 0; k < 9; k++) {
          f[0] = a[aRow + k] * b[k * 7 + j];
          f[0] = acc + f[0];
          acc = f[0];
        }
        out[outRow + j] = acc + 0.0;
      }
    }
  }

  @JSExport('gemmI8')
  void gemmI8(JSInt8Array aJs, JSInt8Array bJs, JSInt32Array outJs) {
    final aRaw = aJs.toDart;
    final bRaw = bJs.toDart;
    final out = outJs.toDart;
    final a = _aI8;
    final b = _bI8;
    for (int i = 0; i < 72; i++) a[i] = aRaw[i];
    for (int i = 0; i < 63; i++) b[i] = bRaw[i];

    for (int i = 0; i < 8; i++) {
      final r = i * 9;
      final a0 = a[r], a1 = a[r + 1], a2 = a[r + 2];
      final a3 = a[r + 3], a4 = a[r + 4], a5 = a[r + 5];
      final a6 = a[r + 6], a7 = a[r + 7], a8 = a[r + 8];
      final outRow = i * 7;
      for (int j = 0; j < 7; j++) {
        out[outRow + j] = a0 * b[j] +
            a1 * b[7 + j] +
            a2 * b[14 + j] +
            a3 * b[21 + j] +
            a4 * b[28 + j] +
            a5 * b[35 + j] +
            a6 * b[42 + j] +
            a7 * b[49 + j] +
            a8 * b[56 + j];
      }
    }
  }

  @JSExport('convF32')
  void convF32(JSFloat32Array inputJs, JSFloat32Array weightsJs, JSFloat32Array outJs) {
    final inRaw = inputJs.toDart;
    final wRaw = weightsJs.toDart;
    final out = outJs.toDart;
    final input = _inConvF32;
    final weights = _wConvF32;
    for (int i = 0; i < 192; i++) input[i] = inRaw[i];
    for (int i = 0; i < 108; i++) weights[i] = wRaw[i];
    final f = _f;

    for (int y = 0; y < 8; y++) {
      final kyStart = y == 0 ? 1 : 0;
      final kyEnd = y == 7 ? 2 : 3;
      for (int x = 0; x < 8; x++) {
        final kxStart = x == 0 ? 1 : 0;
        final kxEnd = x == 7 ? 2 : 3;
        double a0 = 0.0, a1 = 0.0, a2 = 0.0, a3 = 0.0;
        for (int ky = kyStart; ky < kyEnd; ky++) {
          final iyBase = (y + ky - 1) << 3;
          final wKy = ky * 36; // ky * 3 * 3 * 4
          for (int kx = kxStart; kx < kxEnd; kx++) {
            final inOff = (iyBase + x + kx - 1) * 3;
            final wOff = wKy + kx * 12;
            for (int c = 0; c < 3; c++) {
              final v = input[inOff + c];
              final wc = wOff + (c << 2);
              f[0] = v * weights[wc]; f[0] = a0 + f[0]; a0 = f[0];
              f[0] = v * weights[wc + 1]; f[0] = a1 + f[0]; a1 = f[0];
              f[0] = v * weights[wc + 2]; f[0] = a2 + f[0]; a2 = f[0];
              f[0] = v * weights[wc + 3]; f[0] = a3 + f[0]; a3 = f[0];
            }
          }
        }
        final ob = ((y << 3) + x) << 2;
        out[ob] = a0 + 0.0;
        out[ob + 1] = a1 + 0.0;
        out[ob + 2] = a2 + 0.0;
        out[ob + 3] = a3 + 0.0;
      }
    }
  }

  @JSExport('convI8')
  void convI8(JSInt8Array inputJs, JSInt8Array weightsJs, JSInt32Array outJs) {
    final inRaw = inputJs.toDart;
    final wRaw = weightsJs.toDart;
    final out = outJs.toDart;
    final input = _inConvI8;
    final weights = _wConvI8;
    for (int i = 0; i < 192; i++) input[i] = inRaw[i];
    for (int i = 0; i < 108; i++) weights[i] = wRaw[i];

    for (int y = 0; y < 8; y++) {
      final kyStart = y == 0 ? 1 : 0;
      final kyEnd = y == 7 ? 2 : 3;
      for (int x = 0; x < 8; x++) {
        final kxStart = x == 0 ? 1 : 0;
        final kxEnd = x == 7 ? 2 : 3;
        int a0 = 0, a1 = 0, a2 = 0, a3 = 0;
        for (int ky = kyStart; ky < kyEnd; ky++) {
          final iyBase = (y + ky - 1) << 3;
          final wKy = ky * 36;
          for (int kx = kxStart; kx < kxEnd; kx++) {
            final inOff = (iyBase + x + kx - 1) * 3;
            final wOff = wKy + kx * 12;
            final v0 = input[inOff], v1 = input[inOff + 1], v2 = input[inOff + 2];
            a0 += v0 * weights[wOff] + v1 * weights[wOff + 4] + v2 * weights[wOff + 8];
            a1 += v0 * weights[wOff + 1] + v1 * weights[wOff + 5] + v2 * weights[wOff + 9];
            a2 += v0 * weights[wOff + 2] + v1 * weights[wOff + 6] + v2 * weights[wOff + 10];
            a3 += v0 * weights[wOff + 3] + v1 * weights[wOff + 7] + v2 * weights[wOff + 11];
          }
        }
        final ob = ((y << 3) + x) << 2;
        out[ob] = a0;
        out[ob + 1] = a1;
        out[ob + 2] = a2;
        out[ob + 3] = a3;
      }
    }
  }

  @JSExport('softmaxF32')
  void softmaxF32(JSFloat32Array inputJs, JSFloat32Array outJs) {
    final input = inputJs.toDart;
    final out = outJs.toDart;
    final row = _softRowF32;
    for (int r = 0; r < 8; r++) {
      final base = r << 4;
      double maxVal = input[base];
      row[0] = maxVal;
      for (int c = 1; c < 16; c++) {
        final v = input[base + c];
        row[c] = v;
        if (v > maxVal) maxVal = v;
      }
      double sum = 0.0;
      for (int c = 0; c < 16; c++) {
        final e = _expApproxF32(_f32(row[c] - maxVal));
        row[c] = e;
        sum = _f32(sum + e);
      }
      for (int c = 0; c < 16; c++) {
        out[base + c] = _f32(row[c] / sum) + 0.0;
      }
    }
  }

  @JSExport('softmaxI8')
  void softmaxI8(JSInt8Array inputJs, JSUint8Array outJs) {
    final input = inputJs.toDart;
    final out = outJs.toDart;
    final lut = _lutI8;
    final rowD = _softRowD;
    for (int r = 0; r < 8; r++) {
      final base = r << 4;
      int maxVal = input[base];
      int maxIndex = 0;
      rowD[0] = maxVal;
      for (int c = 1; c < 16; c++) {
        final v = input[base + c];
        rowD[c] = v;
        if (v > maxVal) {
          maxVal = v;
          maxIndex = c;
        }
      }
      int sum = 0;
      for (int c = 0; c < 16; c++) {
        int d = maxVal - rowD[c];
        if (d > 8) d = 8;
        final w = lut[d];
        rowD[c] = w;
        sum += w;
      }
      final halfSum = sum >> 1;
      int quantized = 0;
      int maxQ = 0;
      for (int c = 0; c < 16; c++) {
        final q = (rowD[c] * 255 + halfSum) ~/ sum;
        out[base + c] = q;
        if (c == maxIndex) maxQ = q;
        quantized += q;
      }
      out[base + maxIndex] = maxQ + 255 - quantized;
    }
  }
}

void main() {
  dartKernels = createJSInteropWrapper(NumericKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
