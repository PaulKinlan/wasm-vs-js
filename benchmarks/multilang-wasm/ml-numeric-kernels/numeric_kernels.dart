// ml-numeric-kernels Dart WasmGC kernel — mirrors
// benchmarks/base/ml-numeric-kernels/workload.js exactly: GEMM f32/i8,
// Conv f32/i8, Softmax f32/i8 on the frozen shapes (GEMM 8x7x9, CONV
// 8x8x3->4 k3/s1/p1, SOFTMAX 8x16).
//
// Dart has no f32 primitive, so every f32 multiply/add/division is rounded
// with Math.fround (f64 -> f32) exactly like the JS oracle — bit-identical to
// hardware f32 arithmetic. i8/i32/u8 operations are exact on Dart ints. The
// fround overhead is real and disclosed per-variant.

import 'dart:js_interop';
import 'dart:typed_data';

@pragma('wasm:prefer-inline')
double fround(double x) => Float32x4.splat(x).x;

@JSExport()
class NumericKernels {
  static Float32List _gemmF32A = Float32List(72);
  static Float32List _gemmF32B = Float32List(63);
  static Float32List _gemmF32Out = Float32List(56);

  static Int8List _gemmI8A = Int8List(72);
  static Int8List _gemmI8B = Int8List(63);
  static Int32List _gemmI8Out = Int32List(56);

  static Float32List _convF32In = Float32List(192);
  static Float32List _convF32W = Float32List(108);
  static Float32List _convF32Out = Float32List(256);

  static Int8List _convI8In = Int8List(192);
  static Int8List _convI8W = Int8List(108);
  static Int32List _convI8Out = Int32List(256);

  static Float32List _smF32In = Float32List(128);
  static Float32List _smF32Out = Float32List(128);

  static Int8List _smI8In = Int8List(128);
  static Uint8List _smI8Out = Uint8List(128);

  @JSExport('stage_gemmF32')
  void stageGemmF32(JSFloat32Array aJs, JSFloat32Array bJs, JSFloat32Array outJs) {
    _gemmF32A = Float32List(72)..setRange(0, 72, aJs.toDart);
    _gemmF32B = Float32List(63)..setRange(0, 63, bJs.toDart);
    _gemmF32Out = Float32List(56);
  }

  @JSExport('gemmF32_staged')
  void gemmF32Staged() {
    final a = _gemmF32A;
    final b = _gemmF32B;
    final out = _gemmF32Out;
    for (int i = 0; i < 8; i++) {
      for (int j = 0; j < 7; j++) {
        double acc = 0.0;
        for (int k = 0; k < 9; k++) {
          acc = fround(acc + fround(a[i * 9 + k] * b[k * 7 + j]));
        }
        out[i * 7 + j] = fround(acc + 0.0);
      }
    }
  }

  @JSExport('read_gemmF32_out')
  void readGemmF32Out(JSFloat32Array outJs) {
    outJs.toDart.setRange(0, 56, _gemmF32Out);
  }

  @JSExport('gemmF32')
  void gemmF32(JSFloat32Array aJs, JSFloat32Array bJs, JSFloat32Array outJs) {
    stageGemmF32(aJs, bJs, outJs);
    gemmF32Staged();
    readGemmF32Out(outJs);
  }

  @JSExport('stage_gemmI8')
  void stageGemmI8(JSInt8Array aJs, JSInt8Array bJs, JSInt32Array outJs) {
    _gemmI8A = Int8List(72)..setRange(0, 72, aJs.toDart);
    _gemmI8B = Int8List(63)..setRange(0, 63, bJs.toDart);
    _gemmI8Out = Int32List(56);
  }

  @JSExport('gemmI8_staged')
  void gemmI8Staged() {
    final a = _gemmI8A;
    final b = _gemmI8B;
    final out = _gemmI8Out;
    for (int i = 0; i < 8; i++) {
      for (int j = 0; j < 7; j++) {
        int acc = 0;
        for (int k = 0; k < 9; k++) {
          acc += a[i * 9 + k] * b[k * 7 + j];
        }
        out[i * 7 + j] = acc;
      }
    }
  }

  @JSExport('read_gemmI8_out')
  void readGemmI8Out(JSInt32Array outJs) {
    outJs.toDart.setRange(0, 56, _gemmI8Out);
  }

  @JSExport('gemmI8')
  void gemmI8(JSInt8Array aJs, JSInt8Array bJs, JSInt32Array outJs) {
    stageGemmI8(aJs, bJs, outJs);
    gemmI8Staged();
    readGemmI8Out(outJs);
  }

  @JSExport('stage_convF32')
  void stageConvF32(JSFloat32Array inputJs, JSFloat32Array weightsJs, JSFloat32Array outJs) {
    _convF32In = Float32List(192)..setRange(0, 192, inputJs.toDart);
    _convF32W = Float32List(108)..setRange(0, 108, weightsJs.toDart);
    _convF32Out = Float32List(256);
  }

  @JSExport('convF32_staged')
  void convF32Staged() {
    final input = _convF32In;
    final weights = _convF32W;
    final out = _convF32Out;
    for (int y = 0; y < 8; y++) {
      for (int x = 0; x < 8; x++) {
        for (int o = 0; o < 4; o++) {
          double acc = 0.0;
          for (int ky = 0; ky < 3; ky++) {
            for (int kx = 0; kx < 3; kx++) {
              int iy = y + ky - 1, ix = x + kx - 1;
              if (iy < 0 || ix < 0 || iy >= 8 || ix >= 8) continue;
              for (int c = 0; c < 3; c++) {
                acc = fround(acc +
                    fround(input[(iy * 8 + ix) * 3 + c] * weights[((ky * 3 + kx) * 3 + c) * 4 + o]));
              }
            }
          }
          out[(y * 8 + x) * 4 + o] = fround(acc + 0.0);
        }
      }
    }
  }

  @JSExport('read_convF32_out')
  void readConvF32Out(JSFloat32Array outJs) {
    outJs.toDart.setRange(0, 256, _convF32Out);
  }

  @JSExport('convF32')
  void convF32(JSFloat32Array inputJs, JSFloat32Array weightsJs, JSFloat32Array outJs) {
    stageConvF32(inputJs, weightsJs, outJs);
    convF32Staged();
    readConvF32Out(outJs);
  }

  @JSExport('stage_convI8')
  void stageConvI8(JSInt8Array inputJs, JSInt8Array weightsJs, JSInt32Array outJs) {
    _convI8In = Int8List(192)..setRange(0, 192, inputJs.toDart);
    _convI8W = Int8List(108)..setRange(0, 108, weightsJs.toDart);
    _convI8Out = Int32List(256);
  }

  @JSExport('convI8_staged')
  void convI8Staged() {
    final input = _convI8In;
    final weights = _convI8W;
    final out = _convI8Out;
    for (int y = 0; y < 8; y++) {
      for (int x = 0; x < 8; x++) {
        for (int o = 0; o < 4; o++) {
          int acc = 0;
          for (int ky = 0; ky < 3; ky++) {
            for (int kx = 0; kx < 3; kx++) {
              int iy = y + ky - 1, ix = x + kx - 1;
              if (iy < 0 || ix < 0 || iy >= 8 || ix >= 8) continue;
              for (int c = 0; c < 3; c++) {
                acc += input[(iy * 8 + ix) * 3 + c] * weights[((ky * 3 + kx) * 3 + c) * 4 + o];
              }
            }
          }
          out[(y * 8 + x) * 4 + o] = acc;
        }
      }
    }
  }

  @JSExport('read_convI8_out')
  void readConvI8Out(JSInt32Array outJs) {
    outJs.toDart.setRange(0, 256, _convI8Out);
  }

  @JSExport('convI8')
  void convI8(JSInt8Array inputJs, JSInt8Array weightsJs, JSInt32Array outJs) {
    stageConvI8(inputJs, weightsJs, outJs);
    convI8Staged();
    readConvI8Out(outJs);
  }

  double expApproxF32(double value) {
    final x = fround(value < -8.0 ? -8.0 : (value > 0.0 ? 0.0 : value));
    double y = fround(1.0 + fround(x / 256.0));
    for (int i = 0; i < 8; i++) {
      y = fround(y * y);
    }
    return y;
  }

  @JSExport('stage_softmaxF32')
  void stageSoftmaxF32(JSFloat32Array inputJs, JSFloat32Array outJs) {
    _smF32In = Float32List(128)..setRange(0, 128, inputJs.toDart);
    _smF32Out = Float32List(128);
  }

  @JSExport('softmaxF32_staged')
  void softmaxF32Staged() {
    final input = _smF32In;
    final out = _smF32Out;
    for (int r = 0; r < 8; r++) {
      final base = r * 16;
      double max = input[base];
      for (int c = 1; c < 16; c++) {
        if (input[base + c] > max) max = input[base + c];
      }
      double sum = 0.0;
      for (int c = 0; c < 16; c++) {
        final e = expApproxF32(fround(input[base + c] - max));
        out[base + c] = e;
        sum = fround(sum + e);
      }
      for (int c = 0; c < 16; c++) {
        out[base + c] = fround(fround(out[base + c] / sum) + 0.0);
      }
    }
  }

  @JSExport('read_softmaxF32_out')
  void readSoftmaxF32Out(JSFloat32Array outJs) {
    outJs.toDart.setRange(0, 128, _smF32Out);
  }

  @JSExport('softmaxF32')
  void softmaxF32(JSFloat32Array inputJs, JSFloat32Array outJs) {
    stageSoftmaxF32(inputJs, outJs);
    softmaxF32Staged();
    readSoftmaxF32Out(outJs);
  }

  @JSExport('stage_softmaxI8')
  void stageSoftmaxI8(JSInt8Array inputJs, JSUint8Array outJs) {
    _smI8In = Int8List(128)..setRange(0, 128, inputJs.toDart);
    _smI8Out = Uint8List(128);
  }

  @JSExport('softmaxI8_staged')
  void softmaxI8Staged() {
    final input = _smI8In;
    final out = _smI8Out;
    const lut = [256, 94, 35, 13, 5, 2, 1, 0, 0];
    for (int r = 0; r < 8; r++) {
      final base = r * 16;
      int max = input[base], maxIndex = 0;
      for (int c = 1; c < 16; c++) {
        if (input[base + c] > max) {
          max = input[base + c];
          maxIndex = c;
        }
      }
      int sum = 0;
      for (int c = 0; c < 16; c++) {
        int d = max - input[base + c];
        if (d > 8) d = 8;
        sum += lut[d];
      }
      int quantized = 0;
      for (int c = 0; c < 16; c++) {
        int d = max - input[base + c];
        if (d > 8) d = 8;
        final q = (lut[d] * 255 + sum ~/ 2) ~/ sum;
        out[base + c] = q;
        quantized += q;
      }
      out[base + maxIndex] = out[base + maxIndex] + 255 - quantized;
    }
  }

  @JSExport('read_softmaxI8_out')
  void readSoftmaxI8Out(JSUint8Array outJs) {
    outJs.toDart.setRange(0, 128, _smI8Out);
  }

  @JSExport('softmaxI8')
  void softmaxI8(JSInt8Array inputJs, JSUint8Array outJs) {
    stageSoftmaxI8(inputJs, outJs);
    softmaxI8Staged();
    readSoftmaxI8Out(outJs);
  }
}

void main() {
  dartKernels = createJSInteropWrapper(NumericKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
