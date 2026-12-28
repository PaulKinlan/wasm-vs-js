// audio-stft Dart WasmGC kernel
// Mirrors benchmarks/audio-stft/workload.ts stftInto:
// Windowing + Radix-2 FFT over overlapping frames into spectrogram buffer.
//
// The harness calls `dartKernels.stage_stft(...)` once and times
// `dartKernels.stft_staged()`. The timed kernel runs on Dart lists the input
// was copied into before timing, as the linear-memory variants run on a copy
// in their memory.

import 'dart:js_interop';
import 'dart:typed_data';

@pragma('wasm:prefer-inline')
double fround(double x) => Float32x4.splat(x).x;

void _fftRadix2(Float32List data, int n, Float32List twiddle) {
  for (int i = 1, j = 0; i < n; i++) {
    int bit = n >> 1;
    for (; (j & bit) != 0; bit >>= 1) {
      j ^= bit;
    }
    j ^= bit;
    if (i < j) {
      int ri = i * 2, rj = j * 2;
      double t = data[ri]; data[ri] = data[rj]; data[rj] = t;
      t = data[ri + 1]; data[ri + 1] = data[rj + 1]; data[rj + 1] = t;
    }
  }
  int twIdx = 0;
  for (int len = 2; len <= n; len <<= 1) {
    int halfLen = len >> 1;
    for (int i = 0; i < n; i += len) {
      int tw = twIdx;
      for (int j = 0; j < halfLen; j++) {
        double wCos = twiddle[tw];
        double wSin = twiddle[tw + 1];
        tw += 2;
        int evenIdx = (i + j) * 2;
        int oddIdx = (i + j + halfLen) * 2;
        double evenRe = data[evenIdx], evenIm = data[evenIdx + 1];
        double oddRe = data[oddIdx], oddIm = data[oddIdx + 1];
        double tRe = fround(fround(wCos * oddRe) - fround(wSin * oddIm));
        double tIm = fround(fround(wCos * oddIm) + fround(wSin * oddRe));
        data[evenIdx] = fround(evenRe + tRe);
        data[evenIdx + 1] = fround(evenIm + tIm);
        data[oddIdx] = fround(evenRe - tRe);
        data[oddIdx + 1] = fround(evenIm - tIm);
      }
    }
    twIdx += halfLen * 2;
  }
}

@JSExport()
class StftKernels {
  // The staged input, and the lists the kernel writes.
  static Float32List _input = Float32List(0);
  static int _inputLen = 0;
  static int _frameSize = 0;
  static int _hopSize = 0;
  static Float32List _window = Float32List(0);
  static Float32List _twiddle = Float32List(0);
  static Float32List _scratch = Float32List(0);
  static Float32List _spectrogram = Float32List(0);

  /// Copies the three inputs into Dart lists, remembers the sizes and
  /// allocates the scratch and spectrogram lists. The harness calls this
  /// once, before timing, the way it writes the inputs into a linear-memory
  /// module and lays out that module's scratch and spectrogram regions. Of
  /// the scratch and spectrogram arguments only the lengths are used.
  @JSExport('stage_stft')
  void stageStft(
    JSFloat32Array inputJs,
    int inputLen,
    int frameSize,
    int hopSize,
    JSFloat32Array windowJs,
    JSFloat32Array twiddleJs,
    JSFloat32Array scratchJs,
    JSFloat32Array spectrogramJs,
  ) {
    final input = inputJs.toDart;
    final window = windowJs.toDart;
    final twiddle = twiddleJs.toDart;
    _input = Float32List(input.length)..setRange(0, input.length, input);
    _inputLen = inputLen;
    _frameSize = frameSize;
    _hopSize = hopSize;
    _window = Float32List(window.length)..setRange(0, window.length, window);
    _twiddle = Float32List(twiddle.length)
      ..setRange(0, twiddle.length, twiddle);
    _scratch = Float32List(scratchJs.toDart.length);
    _spectrogram = Float32List(spectrogramJs.toDart.length);
  }

  /// Copies the spectrogram of the last run to the caller, for the output
  /// check.
  @JSExport('read_stft_out')
  void readStftOut(JSFloat32Array spectrogramJs) {
    spectrogramJs.toDart.setRange(0, _spectrogram.length, _spectrogram);
  }

  /// Stages, transforms and reads back in one call, for callers that pass
  /// the arrays along. Nothing times it.
  @JSExport('stft')
  void stft(
    JSFloat32Array inputJs,
    int inputLen,
    int frameSize,
    int hopSize,
    JSFloat32Array windowJs,
    JSFloat32Array twiddleJs,
    JSFloat32Array scratchJs,
    JSFloat32Array spectrogramJs,
  ) {
    stageStft(
      inputJs,
      inputLen,
      frameSize,
      hopSize,
      windowJs,
      twiddleJs,
      scratchJs,
      spectrogramJs,
    );
    stftStaged();
    readStftOut(spectrogramJs);
  }

  /// The timed kernel: transforms the staged input. The kernel does not
  /// modify its inputs, so nothing is restored.
  @JSExport('stft_staged')
  void stftStaged() {
    final input = _input;
    final inputLen = _inputLen;
    final frameSize = _frameSize;
    final hopSize = _hopSize;
    final window = _window;
    final twiddle = _twiddle;
    final scratch = _scratch;
    final spectrogram = _spectrogram;
    final numFrames = 1 + (inputLen - frameSize) ~/ hopSize;

    for (int frame = 0; frame < numFrames; frame++) {
      int offset = frame * hopSize;
      for (int i = 0; i < frameSize; i++) {
        scratch[i * 2] = fround(input[offset + i] * window[i]);
        scratch[i * 2 + 1] = 0.0;
      }
      _fftRadix2(scratch, frameSize, twiddle);
      int specOffset = frame * frameSize * 2;
      for (int i = 0; i < frameSize * 2; i++) {
        spectrogram[specOffset + i] = scratch[i];
      }
    }
  }
}

void main() {
  dartKernels = createJSInteropWrapper(StftKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
