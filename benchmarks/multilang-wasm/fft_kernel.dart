// Dart WasmGC kernels for the multi-language Wasm benchmark.
//
// Compiled with `dart compile wasm` (dart2wasm) to a WasmGC module and
// instantiated with the generated JS glue (public/artifacts/multilang-wasm-
// benchmark/fft_dart.mjs). main() wraps the @JSExport class and publishes it
// on globalThis as `dartKernels`; the harness then calls
// `dartKernels.stage_sum_u32(...)` and `dartKernels.stage_fft(...)` once and
// times `dartKernels.sum_u32_staged()` / `dartKernels.fft_butterfly_staged()`.
//
// Both timed kernels run on Dart lists the input was copied into before
// timing, as the linear-memory C/C++/Rust/WAT variants run on a copy in their
// memory. Same input data, same butterfly schedule, same u32 reduction
// semantics.
//
// Note: Dart has no f32 scalar, so f32 semantics are emulated by rounding
// after every operation (see _f32). That is a real cost, and it is the cost
// of computing what the other engines compute.
//
// The FFT variant previously used dart:math sin/cos in f64 and rounded only
// where results were stored into the Float32List views. It therefore computed
// a different transform from the C/C++/Rust/AssemblyScript/WAT engines, which
// build twiddle factors from a four-term f32 Taylor series (fft_kernel.c's
// sinf_custom), and produced a different spectrum — while the page claimed
// every variant was bit-identical to the oracle. It now runs the same series
// in the same precision and agrees with them byte for byte.

import 'dart:js_interop';
import 'dart:typed_data';

@JSExport()
class DartKernels {
  static Uint32List _sumInput = Uint32List(0);

  /// Copies the input into a Dart list. The harness calls this once, before
  /// timing, the way it writes the input into a linear-memory module.
  @JSExport('stage_sum_u32')
  void stageSumU32(JSUint32Array values) {
    final v = values.toDart;
    _sumInput = Uint32List(v.length)..setRange(0, v.length, v);
  }

  /// The timed kernel: sums the staged input.
  @JSExport('sum_u32_staged')
  int sumU32Staged() {
    final v = _sumInput;
    int total = 0;
    for (int i = 0; i < v.length; i++) {
      total += v[i];
    }
    return total;
  }

  /// Stages and sums in one call, for callers that pass the input along.
  @JSExport('sum_u32')
  int sumU32(JSUint32Array values) {
    stageSumU32(values);
    return sumU32Staged();
  }

  /// Rounds a double to the nearest f32. A Float32x4 lane is an f32, so
  /// putting the value into one and reading it back rounds it. The SIMD type
  /// only rounds one value here; the kernel stays scalar.
  ///
  /// The earlier form wrote the value to a one-element Float32List held in a
  /// static final field and read it back. Reading that field checks on every
  /// access whether it is initialized, sixteen times per butterfly.
  @pragma('wasm:prefer-inline')
  static double _f32(double value) => Float32x4.splat(value).x;

  static final double _pi = _f32(3.14159265358979323846);
  static final double _halfPi = _f32(1.57079632679489661923);
  static final double _twoPi = _f32(2 * _pi);

  /// The four-term f32 Taylor sine the linear-memory kernels use.
  static double _sinf(double x) {
    while (x > _pi) {
      x = _f32(x - _twoPi);
    }
    while (x < -_pi) {
      x = _f32(x + _twoPi);
    }
    final x2 = _f32(x * x);
    final x3 = _f32(x * x2);
    final x5 = _f32(x3 * x2);
    final x7 = _f32(x5 * x2);
    return _f32(
      _f32(_f32(x - _f32(x3 / _f32(6.0))) + _f32(x5 / _f32(120.0))) -
          _f32(x7 / _f32(5040.0)),
    );
  }

  static double _cosf(double x) => _sinf(_f32(x + _halfPi));

  static Float32List _fftBaseReal = Float32List(0);
  static Float32List _fftBaseImag = Float32List(0);
  static Float32List _fftReal = Float32List(0);
  static Float32List _fftImag = Float32List(0);

  /// Copies the input into Dart lists. The harness calls this once, before
  /// timing, the way it keeps the input of a linear-memory module ready.
  @JSExport('stage_fft')
  void stageFft(JSFloat32Array real, JSFloat32Array imag, int len) {
    _fftBaseReal = Float32List(len)..setRange(0, len, real.toDart);
    _fftBaseImag = Float32List(len)..setRange(0, len, imag.toDart);
    _fftReal = Float32List(len);
    _fftImag = Float32List(len);
  }

  /// The timed kernel. The transform works in place, so each call first
  /// restores the staged input, as the harness does for a linear-memory
  /// module before it calls fft_butterfly.
  @JSExport('fft_butterfly_staged')
  void fftButterflyStaged() {
    final r = _fftReal;
    final im = _fftImag;
    r.setRange(0, r.length, _fftBaseReal);
    im.setRange(0, im.length, _fftBaseImag);
    _butterfly(r, im);
  }

  /// Copies the last result to the caller, for the output check.
  @JSExport('read_fft_out')
  void readFftOut(JSFloat32Array real, JSFloat32Array imag) {
    real.toDart.setRange(0, _fftReal.length, _fftReal);
    imag.toDart.setRange(0, _fftImag.length, _fftImag);
  }

  /// Stages, transforms and reads back in one call, for callers that pass
  /// the arrays along.
  @JSExport('fft_butterfly')
  void fftButterfly(JSFloat32Array real, JSFloat32Array imag, int len) {
    stageFft(real, imag, len);
    fftButterflyStaged();
    readFftOut(real, imag);
  }

  static void _butterfly(Float32List r, Float32List im) {
    final len = r.length;
    for (int step = 1; step < len; step <<= 1) {
      final angle = _f32(-_pi / _f32(step.toDouble()));
      final wReal = _cosf(angle);
      final wImag = _sinf(angle);
      for (int i = 0; i < len; i += step << 1) {
        double curWReal = _f32(1.0);
        double curWImag = _f32(0.0);
        for (int j = 0; j < step; j++) {
          final u = i + j;
          final v = i + j + step;
          final tr = _f32(_f32(r[v] * curWReal) - _f32(im[v] * curWImag));
          final ti = _f32(_f32(r[v] * curWImag) + _f32(im[v] * curWReal));
          r[v] = _f32(r[u] - tr);
          im[v] = _f32(im[u] - ti);
          r[u] = _f32(r[u] + tr);
          im[u] = _f32(im[u] + ti);
          final nextWReal = _f32(_f32(curWReal * wReal) - _f32(curWImag * wImag));
          final nextWImag = _f32(_f32(curWReal * wImag) + _f32(curWImag * wReal));
          curWReal = nextWReal;
          curWImag = nextWImag;
        }
      }
    }
  }
}

// Writes globalThis.dartKernels (the documented globalContext interop pattern).
@JS('dartKernels')
external set dartKernels(JSObject value);

void main() {
  dartKernels = createJSInteropWrapper(DartKernels());
}
