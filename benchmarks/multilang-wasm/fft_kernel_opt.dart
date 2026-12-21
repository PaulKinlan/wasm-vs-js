// Track B optimized Dart WasmGC kernels for multilang-wasm / sum-u32 / audio-fft / fft-kernel.
//
// Optimizations (100% bit-identical to fft_kernel.dart and strict-f32 oracle):
// - sum_u32_staged: 4-way unrolled accumulation over the staged Uint32List
//   (breaks the loop-carried add dependency).
// - fft_butterfly_staged: caches exact strict-f32 per-stage twiddle tables
//   (eliminating inner-loop twiddle recurrence), and uses native Float32List
//   store demotion for final butterfly rounding. It runs on native WasmGC
//   Float32Lists that stage_fft filled before timing.

import 'dart:js_interop';
import 'dart:typed_data';

@JSExport()
class DartKernels {
  static Float32List _re = Float32List(0);
  static Float32List _im = Float32List(0);
  static final Float32List _r = Float32List(4);

  static int _cachedLen = 0;
  static Float32List _twRe = Float32List(0);
  static Float32List _twIm = Float32List(0);

  static Uint32List _sumInput = Uint32List(0);

  @JSExport('stage_sum_u32')
  void stageSumU32(JSUint32Array values) {
    final v = values.toDart;
    _sumInput = Uint32List(v.length)..setRange(0, v.length, v);
  }

  @JSExport('sum_u32')
  int sumU32(JSUint32Array values) {
    stageSumU32(values);
    return sumU32Staged();
  }

  @JSExport('sum_u32_staged')
  int sumU32Staged() {
    final v = _sumInput;
    final n = v.length;
    int s0 = 0;
    int s1 = 0;
    int s2 = 0;
    int s3 = 0;
    int i = 0;
    final n4 = n & ~3;
    for (; i < n4; i += 4) {
      s0 += v[i];
      s1 += v[i + 1];
      s2 += v[i + 2];
      s3 += v[i + 3];
    }
    int total = s0 + s1 + s2 + s3;
    for (; i < n; i++) {
      total += v[i];
    }
    return total;
  }

  static final Float32List _round = Float32List(1);

  static double _f32(double value) {
    _round[0] = value;
    return _round[0];
  }

  static final double _pi = _f32(3.14159265358979323846);
  static final double _halfPi = _f32(1.57079632679489661923);
  static final double _twoPi = _f32(2 * _pi);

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

  static void _ensureTwiddles(int len) {
    if (_cachedLen == len) return;
    _cachedLen = len;
    _twRe = Float32List(len);
    _twIm = Float32List(len);
    int base = 0;
    for (int step = 1; step < len; step <<= 1) {
      final angle = _f32(-_pi / _f32(step.toDouble()));
      final wReal = _cosf(angle);
      final wImag = _sinf(angle);
      double curWReal = 1.0;
      double curWImag = 0.0;
      for (int j = 0; j < step; j++) {
        _twRe[base + j] = curWReal;
        _twIm[base + j] = curWImag;
        final nextWReal = _f32(_f32(curWReal * wReal) - _f32(curWImag * wImag));
        final nextWImag = _f32(_f32(curWReal * wImag) + _f32(curWImag * wReal));
        curWReal = nextWReal;
        curWImag = nextWImag;
      }
      base += step;
    }
  }

  static Float32List _baseRe = Float32List(0);
  static Float32List _baseIm = Float32List(0);

  @JSExport('stage_fft')
  void stageFft(JSFloat32Array real, JSFloat32Array imag, int len) {
    _baseRe = Float32List(len)..setRange(0, len, real.toDart);
    _baseIm = Float32List(len)..setRange(0, len, imag.toDart);
    _re = Float32List(len);
    _im = Float32List(len);
  }

  @JSExport('read_fft_out')
  void readFftOut(JSFloat32Array real, JSFloat32Array imag) {
    real.toDart.setRange(0, _re.length, _re);
    imag.toDart.setRange(0, _im.length, _im);
  }

  @JSExport('fft_butterfly')
  void fftButterfly(JSFloat32Array real, JSFloat32Array imag, int len) {
    stageFft(real, imag, len);
    fftButterflyStaged();
    readFftOut(real, imag);
  }

  @JSExport('fft_butterfly_staged')
  void fftButterflyStaged() {
    final re = _re;
    final im = _im;
    final len = re.length;
    // The transform works in place: restore the staged input first.
    re.setRange(0, len, _baseRe);
    im.setRange(0, len, _baseIm);
    if (len <= 1) return;
    _ensureTwiddles(len);

    final twRe = _twRe;
    final twIm = _twIm;
    final r = _r;

    for (int i = 0; i < len; i += 2) {
      final ru = re[i];
      final iu = im[i];
      final rv = re[i + 1];
      final iv = im[i + 1];
      r[0] = rv * 1.0;
      r[1] = iv * 0.0;
      r[2] = rv * 0.0;
      r[3] = iv * 1.0;
      r[0] = r[0] - r[1];
      r[2] = r[2] + r[3];
      final tr = r[0];
      final ti = r[2];
      re[i + 1] = ru - tr;
      im[i + 1] = iu - ti;
      re[i] = ru + tr;
      im[i] = iu + ti;
    }

    int base = 1;
    for (int step = 2; step < len; step <<= 1) {
      final stride = step << 1;
      for (int i = 0; i < len; i += stride) {
        for (int j = 0; j < step; j++) {
          final u = i + j;
          final v = u + step;
          final cwr = twRe[base + j];
          final cwi = twIm[base + j];
          final rv = re[v];
          final iv = im[v];
          r[0] = rv * cwr;
          r[1] = iv * cwi;
          r[2] = rv * cwi;
          r[3] = iv * cwr;
          r[0] = r[0] - r[1];
          r[2] = r[2] + r[3];
          final tr = r[0];
          final ti = r[2];
          final ru = re[u];
          final iu = im[u];
          re[v] = ru - tr;
          im[v] = iu - ti;
          re[u] = ru + tr;
          im[u] = iu + ti;
        }
      }
      base += step;
    }
  }
}

@JS('dartKernels')
external set dartKernels(JSObject value);

void main() {
  dartKernels = createJSInteropWrapper(DartKernels());
}
