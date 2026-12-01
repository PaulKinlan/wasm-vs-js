// Track B optimized Dart WasmGC kernel for audio-fir.
//
// Eliminates per-iteration @JS('Math.fround') boundary calls and JS typed-array
// proxy reads/writes by staging input, taps, and output in reusable WasmGC
// Float32List buffers via tight manual copy loops. Uses a 4-element native
// Float32List rounding scratch and 4x unrolled inner convolution, staying 100%
// bit-identical to the strict-f32 oracle.

import 'dart:js_interop';
import 'dart:typed_data';

@JSExport()
class FirKernels {
  static Float32List _in = Float32List(0);
  static Float32List _taps = Float32List(0);
  static Float32List _out = Float32List(0);
  static final Float32List _r = Float32List(4);

  @JSExport('fir')
  void fir(
    JSFloat32Array inputJs,
    JSFloat32Array tapsJs,
    JSFloat32Array outputJs,
    int inputLen,
    int tapsLen,
  ) {
    final outLen = inputLen + tapsLen - 1;
    if (_in.length < inputLen) _in = Float32List(inputLen);
    if (_taps.length < tapsLen) _taps = Float32List(tapsLen);
    if (_out.length < outLen) _out = Float32List(outLen);

    final input = _in;
    final taps = _taps;
    final out = _out;
    final inJs = inputJs.toDart;
    final tpJs = tapsJs.toDart;
    final outJs = outputJs.toDart;

    for (int i = 0; i < inputLen; i++) {
      input[i] = inJs[i];
    }
    for (int j = 0; j < tapsLen; j++) {
      taps[j] = tpJs[j];
    }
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

    for (int k = 0; k < outLen; k++) {
      outJs[k] = out[k];
    }
  }
}

void main() {
  dartKernels = createJSInteropWrapper(FirKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
