// Track B optimized Dart WasmGC kernel for audio-fir.
//
// Eliminates per-iteration @JS('Math.fround') boundary calls: uses a
// 4-element native Float32List rounding scratch and 4x unrolled inner
// convolution, staying 100% bit-identical to the strict-f32 oracle. It runs on
// native WasmGC Float32Lists that stage_fir filled before timing.

import 'dart:js_interop';
import 'dart:typed_data';

@JSExport()
class FirKernels {
  static Float32List _in = Float32List(0);
  static Float32List _taps = Float32List(0);
  static Float32List _out = Float32List(0);
  static int _inputLen = 0;
  static int _tapsLen = 0;
  static final Float32List _r = Float32List(4);

  /// Copies the input and the taps into Dart lists and allocates the output.
  /// The harness calls this once, before timing, the way it writes the input
  /// and the taps into a linear-memory module. [outputJs] is not read or
  /// written here.
  @JSExport('stage_fir')
  void stageFir(
    JSFloat32Array inputJs,
    JSFloat32Array tapsJs,
    JSFloat32Array outputJs,
    int inputLen,
    int tapsLen,
  ) {
    final outLen = inputLen + tapsLen - 1;
    _in = Float32List(inputLen)..setRange(0, inputLen, inputJs.toDart);
    _taps = Float32List(tapsLen)..setRange(0, tapsLen, tapsJs.toDart);
    _out = Float32List(outLen < 0 ? 0 : outLen);
    _inputLen = inputLen;
    _tapsLen = tapsLen;
  }

  /// Copies the last output to the caller, for the output check.
  @JSExport('read_fir_out')
  void readFirOut(JSFloat32Array outputJs) {
    outputJs.toDart.setRange(0, _out.length, _out);
  }

  /// Stages, convolves and reads back in one call, for callers that pass the
  /// arrays along.
  @JSExport('fir')
  void fir(
    JSFloat32Array inputJs,
    JSFloat32Array tapsJs,
    JSFloat32Array outputJs,
    int inputLen,
    int tapsLen,
  ) {
    stageFir(inputJs, tapsJs, outputJs, inputLen, tapsLen);
    firStaged();
    readFirOut(outputJs);
  }

  /// The timed kernel: convolves the staged input with the staged taps. The
  /// kernel does not modify its inputs, so nothing is restored.
  @JSExport('fir_staged')
  void firStaged() {
    final input = _in;
    final taps = _taps;
    final out = _out;
    final inputLen = _inputLen;
    final tapsLen = _tapsLen;
    final outLen = inputLen + tapsLen - 1;

    out.fillRange(0, outLen, 0.0);

    final r = _r;
    final taps4 = tapsLen & ~3;
    for (int i = 0; i < inputLen; i++) {
      final sample = input[i];
      int j = 0;
      for (; j < taps4; j += 4) {
        r[0] = sample * taps[j];
        r[1] = sample * taps[j + 1];
        r[2] = sample * taps[j + 2];
        r[3] = sample * taps[j + 3];
        final base = i + j;
        out[base] = out[base] + r[0];
        out[base + 1] = out[base + 1] + r[1];
        out[base + 2] = out[base + 2] + r[2];
        out[base + 3] = out[base + 3] + r[3];
      }
      for (; j < tapsLen; j++) {
        r[0] = sample * taps[j];
        out[i + j] = out[i + j] + r[0];
      }
    }
  }
}

void main() {
  dartKernels = createJSInteropWrapper(FirKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
