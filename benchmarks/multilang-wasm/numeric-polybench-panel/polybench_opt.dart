// Track B optimized Dart WasmGC kernels for numeric-polybench-panel.
//
// Stages input/output Float64Arrays into reusable native WasmGC Float64Lists
// via tight manual loops (eliminating JS proxy reads/writes inside O(N^3)
// GEMM/Cholesky and multi-step Jacobi2D), hoists alpha * a[i,k] and row
// offsets, keeps Cholesky inner reductions in scalar registers, and unrolls
// inner loops 4x while preserving exact IEEE-754 f64 operation order.

import 'dart:js_interop';
import 'dart:math' as math;
import 'dart:typed_data';

Float64List _bufA = Float64List(0);
Float64List _bufB = Float64List(0);
Float64List _bufC = Float64List(0);

@JSExport()
class PolybenchKernels {
  @JSExport('gemm')
  void gemm(
    JSFloat64Array aJs,
    JSFloat64Array bJs,
    JSFloat64Array cJs,
    int ni,
    int nj,
    int nk,
    double alpha,
    double beta,
  ) {
    final lenA = ni * nk;
    final lenB = nk * nj;
    final lenC = ni * nj;
    if (_bufA.length < lenA) _bufA = Float64List(lenA);
    if (_bufB.length < lenB) _bufB = Float64List(lenB);
    if (_bufC.length < lenC) _bufC = Float64List(lenC);

    final a = _bufA;
    final b = _bufB;
    final c = _bufC;
    final aRaw = aJs.toDart;
    final bRaw = bJs.toDart;
    final cRaw = cJs.toDart;

    for (int i = 0; i < lenA; i++) a[i] = aRaw[i];
    for (int i = 0; i < lenB; i++) b[i] = bRaw[i];
    for (int i = 0; i < lenC; i++) c[i] = cRaw[i];

    final nj4 = nj & ~3;
    for (int i = 0; i < ni; ++i) {
      final cRow = i * nj;
      final aRow = i * nk;
      for (int j = 0; j < nj; ++j) {
        c[cRow + j] *= beta;
      }
      for (int k = 0; k < nk; ++k) {
        final aa = alpha * a[aRow + k];
        final bRow = k * nj;
        int j = 0;
        for (; j < nj4; j += 4) {
          c[cRow + j] += aa * b[bRow + j];
          c[cRow + j + 1] += aa * b[bRow + j + 1];
          c[cRow + j + 2] += aa * b[bRow + j + 2];
          c[cRow + j + 3] += aa * b[bRow + j + 3];
        }
        for (; j < nj; ++j) {
          c[cRow + j] += aa * b[bRow + j];
        }
      }
    }

    for (int i = 0; i < lenC; i++) cRaw[i] = c[i];
  }

  @JSExport('cholesky')
  int cholesky(JSFloat64Array aJs, int n) {
    final len = n * n;
    if (_bufA.length < len) _bufA = Float64List(len);
    final a = _bufA;
    final aRaw = aJs.toDart;
    for (int i = 0; i < len; i++) a[i] = aRaw[i];

    for (int i = 0; i < n; ++i) {
      final iRow = i * n;
      for (int j = 0; j < i; ++j) {
        final jRow = j * n;
        double s = a[iRow + j];
        for (int k = 0; k < j; ++k) {
          s -= a[iRow + k] * a[jRow + k];
        }
        a[iRow + j] = s / a[jRow + j];
      }
      double diag = a[iRow + i];
      for (int k = 0; k < i; ++k) {
        final aik = a[iRow + k];
        diag -= aik * aik;
      }
      if (!(diag > 0.0)) {
        a[iRow + i] = diag;
        for (int p = 0; p < len; p++) aRaw[p] = a[p];
        return 0;
      }
      a[iRow + i] = math.sqrt(diag);
      for (int j = i + 1; j < n; ++j) {
        a[iRow + j] = 0.0;
      }
    }

    for (int i = 0; i < len; i++) aRaw[i] = a[i];
    return 1;
  }

  @JSExport('stencil5')
  void stencil5(JSFloat64Array aJs, JSFloat64Array outJs, int n) {
    final len = n * n;
    if (_bufA.length < len) _bufA = Float64List(len);
    final a = _bufA;
    final aRaw = aJs.toDart;
    final out = outJs.toDart;
    for (int i = 0; i < len; i++) a[i] = aRaw[i];

    final lim = n - 1;
    for (int i = 1; i < lim; ++i) {
      final row = i * n;
      final up = row - n;
      final dn = row + n;
      for (int j = 1; j < lim; ++j) {
        final p = row + j;
        out[p] = 0.2 * (a[p] + a[p - 1] + a[p + 1] + a[up + j] + a[dn + j]);
      }
    }
  }

  @JSExport('jacobi2d')
  void jacobi2d(JSFloat64Array aJs, JSFloat64Array bJs, int n, int timesteps) {
    final len = n * n;
    if (_bufA.length < len) _bufA = Float64List(len);
    if (_bufB.length < len) _bufB = Float64List(len);
    final a = _bufA;
    final b = _bufB;
    final aRaw = aJs.toDart;
    final bRaw = bJs.toDart;
    for (int i = 0; i < len; i++) {
      a[i] = aRaw[i];
      b[i] = bRaw[i];
    }

    final lim = n - 1;
    final lim4 = 1 + ((lim - 1) & ~3);
    for (int t = 0; t < timesteps; ++t) {
      for (int i = 1; i < lim; ++i) {
        final row = i * n;
        final up = row - n;
        final dn = row + n;
        int j = 1;
        for (; j < lim4; j += 4) {
          final p0 = row + j;
          b[p0] = 0.2 * (a[p0] + a[p0 - 1] + a[p0 + 1] + a[up + j] + a[dn + j]);
          final p1 = p0 + 1;
          b[p1] = 0.2 * (a[p1] + a[p0] + a[p1 + 1] + a[up + j + 1] + a[dn + j + 1]);
          final p2 = p0 + 2;
          b[p2] = 0.2 * (a[p2] + a[p1] + a[p2 + 1] + a[up + j + 2] + a[dn + j + 2]);
          final p3 = p0 + 3;
          b[p3] = 0.2 * (a[p3] + a[p2] + a[p3 + 1] + a[up + j + 3] + a[dn + j + 3]);
        }
        for (; j < lim; ++j) {
          final p = row + j;
          b[p] = 0.2 * (a[p] + a[p - 1] + a[p + 1] + a[up + j] + a[dn + j]);
        }
      }
      for (int i = 1; i < lim; ++i) {
        final row = i * n;
        final up = row - n;
        final dn = row + n;
        int j = 1;
        for (; j < lim4; j += 4) {
          final p0 = row + j;
          a[p0] = 0.2 * (b[p0] + b[p0 - 1] + b[p0 + 1] + b[up + j] + b[dn + j]);
          final p1 = p0 + 1;
          a[p1] = 0.2 * (b[p1] + b[p0] + b[p1 + 1] + b[up + j + 1] + b[dn + j + 1]);
          final p2 = p0 + 2;
          a[p2] = 0.2 * (b[p2] + b[p1] + b[p2 + 1] + b[up + j + 2] + b[dn + j + 2]);
          final p3 = p0 + 3;
          a[p3] = 0.2 * (b[p3] + b[p2] + b[p3 + 1] + b[up + j + 3] + b[dn + j + 3]);
        }
        for (; j < lim; ++j) {
          final p = row + j;
          a[p] = 0.2 * (b[p] + b[p - 1] + b[p + 1] + b[up + j] + b[dn + j]);
        }
      }
    }

    for (int i = 0; i < len; i++) {
      aRaw[i] = a[i];
      bRaw[i] = b[i];
    }
  }
}

void main() {
  dartKernels = createJSInteropWrapper(PolybenchKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
