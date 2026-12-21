// Radix-2 f32 FFT Spectral Filter Dart WasmGC kernel — exact mirror of
// spectral_filter_kernel.c and benchmarks/base/numeric-fft-spectral-filter/workload.js.
//
// Strict IEEE-754 f32 semantics are enforced by rounding every intermediate
// floating-point result through a 1-element Float32List (same convention as
// benchmarks/multilang-wasm/fft_kernel.dart) so every output float bit agrees
// with JavaScript (Math.fround), WAT, AssemblyScript, C, C++, and Rust.
//
// The four inputs are copied into Dart lists before timing
// (stage_spectral_filter), as the linear-memory variants run on a copy in
// their memory; the harness times spectral_filter_staged().

import 'dart:js_interop';
import 'dart:typed_data';

@JSExport()
class SpectralFilterKernels {
  static final Float32List _round = Float32List(1);

  static double _f32(double value) {
    _round[0] = value;
    return _round[0];
  }

  static void _fftRadix2F32(Float32List data, int n, Float32List twiddles) {
    int j = 0;
    for (int i = 1; i < n; i++) {
      int bit = n >> 1;
      while ((j & bit) != 0) {
        j ^= bit;
        bit >>= 1;
      }
      j ^= bit;
      if (i < j) {
        final left = i << 1;
        final right = j << 1;
        final tr = data[left];
        data[left] = data[right];
        data[right] = tr;
        final ti = data[left + 1];
        data[left + 1] = data[right + 1];
        data[right + 1] = ti;
      }
    }

    int twStart = 0;
    for (int len = 2; len <= n; len <<= 1) {
      final half = len >> 1;
      for (int start = 0; start < n; start += len) {
        int tw = twStart;
        for (int k = 0; k < half; k++) {
          final wc = twiddles[tw++];
          final ws = twiddles[tw++];
          final even = (start + k) << 1;
          final odd = (start + k + half) << 1;
          final er = data[even];
          final ei = data[even + 1];
          final orVal = data[odd];
          final oi = data[odd + 1];
          final tr = _f32(_f32(wc * orVal) - _f32(ws * oi));
          final ti = _f32(_f32(wc * oi) + _f32(ws * orVal));
          data[even] = _f32(er + tr);
          data[even + 1] = _f32(ei + ti);
          data[odd] = _f32(er - tr);
          data[odd + 1] = _f32(ei - ti);
        }
      }
      twStart += half << 1;
    }
  }

  // The staged input, and the list the kernel writes.
  static Float32List _signal = Float32List(0);
  static Float32List _window = Float32List(0);
  static Float32List _twiddles = Float32List(0);
  static Float32List _gains = Float32List(0);
  static Float32List _data = Float32List(0);
  static int _n = 0;

  /// Copies the four inputs into Dart lists, allocates the output list and
  /// remembers n. The harness calls this once, before timing, the way it
  /// writes the inputs into a linear-memory module. Of the output argument
  /// only the length is used.
  @JSExport('stage_spectral_filter')
  void stageSpectralFilter(
    JSFloat32Array signalJs,
    JSFloat32Array windowJs,
    JSFloat32Array twiddlesJs,
    JSFloat32Array gainsJs,
    JSFloat32Array dataJs,
    int n,
  ) {
    final signal = signalJs.toDart;
    final window = windowJs.toDart;
    final twiddles = twiddlesJs.toDart;
    final gains = gainsJs.toDart;
    _signal = Float32List(signal.length)..setRange(0, signal.length, signal);
    _window = Float32List(window.length)..setRange(0, window.length, window);
    _twiddles = Float32List(twiddles.length)
      ..setRange(0, twiddles.length, twiddles);
    _gains = Float32List(gains.length)..setRange(0, gains.length, gains);
    _data = Float32List(dataJs.toDart.length);
    _n = n;
  }

  /// The timed kernel: filters the staged input. The kernel does not modify
  /// its inputs, so nothing is restored.
  @JSExport('spectral_filter_staged')
  int spectralFilterStaged() {
    final signal = _signal;
    final window = _window;
    final twiddles = _twiddles;
    final gains = _gains;
    final data = _data;
    final n = _n;
    return _spectralFilter(signal, window, twiddles, gains, data, n);
  }

  /// Copies the last result to the caller, for the output check.
  @JSExport('read_spectral_filter_out')
  void readSpectralFilterOut(JSFloat32Array dataJs) {
    dataJs.toDart.setRange(0, _data.length, _data);
  }

  /// Stages, filters and reads back in one call, for callers that pass the
  /// arrays along.
  @JSExport('spectral_filter')
  int spectralFilter(
    JSFloat32Array signalJs,
    JSFloat32Array windowJs,
    JSFloat32Array twiddlesJs,
    JSFloat32Array gainsJs,
    JSFloat32Array dataJs,
    int n,
  ) {
    stageSpectralFilter(signalJs, windowJs, twiddlesJs, gainsJs, dataJs, n);
    final count = spectralFilterStaged();
    readSpectralFilterOut(dataJs);
    return count;
  }

  static int _spectralFilter(
    Float32List signal,
    Float32List window,
    Float32List twiddles,
    Float32List gains,
    Float32List data,
    int n,
  ) {
    for (int i = 0; i < n; i++) {
      final idx = i << 1;
      data[idx] = _f32(signal[i] * window[i]);
      data[idx + 1] = 0.0;
    }

    _fftRadix2F32(data, n, twiddles);

    for (int i = 0; i < n; i++) {
      final idx = i << 1;
      final g = gains[i];
      data[idx] = _f32(data[idx] * g);
      data[idx + 1] = _f32(-_f32(data[idx + 1] * g));
    }

    _fftRadix2F32(data, n, twiddles);

    final scale = _f32(1.0 / n.toDouble());
    for (int i = 0; i < n; i++) {
      final idx = i << 1;
      data[idx] = _f32(data[idx] * scale);
      data[idx + 1] = _f32(_f32(-data[idx + 1]) * scale);
    }

    return n << 1;
  }
}

@JS('dartKernels')
external set dartKernels(JSObject value);

void main() {
  dartKernels = createJSInteropWrapper(SpectralFilterKernels());
}
