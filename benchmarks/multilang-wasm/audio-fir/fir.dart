// audio-fir Dart WasmGC kernel
// Mirrors benchmarks/audio-fir/workload.ts direct convolution:
// output[i+j] += input[i] * taps[j]
//
// The harness calls `dartKernels.stage_fir(...)` once and times
// `dartKernels.fir_staged()`: the kernel runs on Dart lists the input and the
// taps were copied into before timing, as the linear-memory C/C++/Rust
// variants run on a copy in their memory.

import 'dart:js_interop';
import 'dart:typed_data';

@pragma('wasm:prefer-inline')
double fround(double x) => Float32x4.splat(x).x;

@JSExport()
class FirKernels {
  // The staged input, taps and lengths, and the list the output goes to.
  static Float32List _input = Float32List(0);
  static Float32List _taps = Float32List(0);
  static Float32List _output = Float32List(0);
  static int _inputLen = 0;
  static int _tapsLen = 0;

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
    _input = Float32List(inputLen)..setRange(0, inputLen, inputJs.toDart);
    _taps = Float32List(tapsLen)..setRange(0, tapsLen, tapsJs.toDart);
    _output = Float32List(outLen < 0 ? 0 : outLen);
    _inputLen = inputLen;
    _tapsLen = tapsLen;
  }

  /// The timed kernel: convolves the staged input with the staged taps. The
  /// kernel does not modify its inputs, so nothing is restored.
  @JSExport('fir_staged')
  void firStaged() {
    final input = _input;
    final taps = _taps;
    final output = _output;
    final inputLen = _inputLen;
    final tapsLen = _tapsLen;
    _fir(input, taps, output, inputLen, tapsLen);
  }

  /// Copies the last output to the caller, for the output check.
  @JSExport('read_fir_out')
  void readFirOut(JSFloat32Array outputJs) {
    outputJs.toDart.setRange(0, _output.length, _output);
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

  static void _fir(
    Float32List input,
    Float32List taps,
    Float32List output,
    int inputLen,
    int tapsLen,
  ) {
    final outLen = inputLen + tapsLen - 1;
    for (int k = 0; k < outLen; k++) {
      output[k] = 0.0;
    }
    for (int i = 0; i < inputLen; i++) {
      final sample = input[i];
      for (int j = 0; j < tapsLen; j++) {
        output[i + j] = fround(output[i + j] + fround(sample * taps[j]));
      }
    }
  }
}

void main() {
  dartKernels = createJSInteropWrapper(FirKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
