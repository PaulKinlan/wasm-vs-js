// Track B optimized Dart WasmGC kernel for audio-stft.
//
// Eliminates @JS('Math.fround') boundary calls and JS typed-array proxy
// accesses by staging input, window, twiddle, and spectrogram in reusable
// native WasmGC Float32List buffers. Fuses windowing with a cached bit-reversal
// table into split real/imag Float32Lists, and uses native Float32List store
// demotion for exact IEEE-754 f32 rounding (100% bit-identical).

import 'dart:js_interop';
import 'dart:typed_data';

@JSExport()
class StftKernels {
  static Float32List _input = Float32List(0);
  static Float32List _window = Float32List(0);
  static Float32List _twiddle = Float32List(0);
  static Float32List _spec = Float32List(0);
  static Float32List _re = Float32List(0);
  static Float32List _im = Float32List(0);
  static Uint16List _bitRev = Uint16List(0);
  static int _cachedFrameSize = 0;
  static final Float32List _r = Float32List(4);

  static void _ensureFrameTables(int n) {
    if (_cachedFrameSize == n) return;
    _cachedFrameSize = n;
    _re = Float32List(n);
    _im = Float32List(n);
    final rev = Uint16List(n);
    for (int i = 1, j = 0; i < n; i++) {
      int bit = n >> 1;
      for (; (j & bit) != 0; bit >>= 1) {
        j ^= bit;
      }
      j ^= bit;
      rev[i] = j;
    }
    _bitRev = rev;
  }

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
    final numFrames = 1 + (inputLen - frameSize) ~/ hopSize;
    final specLen = numFrames * frameSize * 2;
    final twLen = (frameSize - 1) * 2;

    if (_input.length < inputLen) _input = Float32List(inputLen);
    if (_window.length < frameSize) _window = Float32List(frameSize);
    if (_twiddle.length < twLen) _twiddle = Float32List(twLen);
    if (_spec.length < specLen) _spec = Float32List(specLen);
    _ensureFrameTables(frameSize);

    final input = _input;
    final window = _window;
    final twiddle = _twiddle;
    final spec = _spec;
    final re = _re;
    final im = _im;
    final bitRev = _bitRev;
    final r = _r;

    final inJs = inputJs.toDart;
    for (int i = 0; i < inputLen; i++) {
      input[i] = inJs[i];
    }
    final winJs = windowJs.toDart;
    for (int i = 0; i < frameSize; i++) {
      window[i] = winJs[i];
    }
    final twJs = twiddleJs.toDart;
    final copyTw = twJs.length < twLen ? twJs.length : twLen;
    for (int i = 0; i < copyTw; i++) {
      twiddle[i] = twJs[i];
    }

    for (int frame = 0; frame < numFrames; frame++) {
      final offset = frame * hopSize;
      // Fused windowing + bit-reversal scatter into split re/im native arrays
      for (int i = 0; i < frameSize; i++) {
        re[bitRev[i]] = input[offset + i] * window[i];
        im[i] = 0.0;
      }

      int twIdx = 0;
      for (int len = 2; len <= frameSize; len <<= 1) {
        final halfLen = len >> 1;
        for (int i = 0; i < frameSize; i += len) {
          int tw = twIdx;
          for (int j = 0; j < halfLen; j++) {
            final wCos = twiddle[tw];
            final wSin = twiddle[tw + 1];
            tw += 2;
            final even = i + j;
            final odd = even + halfLen;
            final evenRe = re[even];
            final evenIm = im[even];
            final oddRe = re[odd];
            final oddIm = im[odd];
            r[0] = wCos * oddRe;
            r[1] = wSin * oddIm;
            r[2] = wCos * oddIm;
            r[3] = wSin * oddRe;
            r[0] = r[0] - r[1];
            r[2] = r[2] + r[3];
            final tRe = r[0];
            final tIm = r[2];
            re[even] = evenRe + tRe;
            im[even] = evenIm + tIm;
            re[odd] = evenRe - tRe;
            im[odd] = evenIm - tIm;
          }
        }
        twIdx += halfLen * 2;
      }

      int specOffset = frame * frameSize * 2;
      for (int i = 0; i < frameSize; i++) {
        spec[specOffset] = re[i];
        spec[specOffset + 1] = im[i];
        specOffset += 2;
      }
    }

    final specJs = spectrogramJs.toDart;
    for (int i = 0; i < specLen; i++) {
      specJs[i] = spec[i];
    }
  }
}

void main() {
  dartKernels = createJSInteropWrapper(StftKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
