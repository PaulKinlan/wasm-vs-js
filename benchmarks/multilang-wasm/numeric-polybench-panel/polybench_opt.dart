// Track B optimized Dart WasmGC kernels for numeric-polybench-panel.
//
// gemm_staged, cholesky_staged and jacobi2d_staged run on native WasmGC
// Float64Lists that stage_gemm, stage_cholesky and stage_jacobi2d filled
// before timing (no JS proxy reads/writes inside O(N^3) GEMM/Cholesky and
// multi-step Jacobi2D). The kernels hoist alpha * a[i,k] and row offsets,
// keep Cholesky inner reductions in scalar registers, and unroll inner loops
// 4x while preserving exact IEEE-754 f64 operation order.

import 'dart:js_interop';
import 'dart:math' as math;
import 'dart:typed_data';

// Buffer of stencil5, which the harness does not time: it copies its input
// on every call.
Float64List _bufA = Float64List(0);

@JSExport()
class PolybenchKernels {
  // The staged GEMM arrays and scalars. gemm updates c in place: _gemmC is
  // the list it runs on, _gemmBaseC the staged c it is restored from.
  static Float64List _gemmA = Float64List(0);
  static Float64List _gemmB = Float64List(0);
  static Float64List _gemmBaseC = Float64List(0);
  static Float64List _gemmC = Float64List(0);
  static int _gemmNi = 0;
  static int _gemmNj = 0;
  static int _gemmNk = 0;
  static double _gemmAlpha = 0.0;
  static double _gemmBeta = 0.0;

  // The staged Cholesky matrix, and the list the factorization runs on.
  static Float64List _choleskyBaseA = Float64List(0);
  static Float64List _choleskyA = Float64List(0);
  static int _choleskyN = 0;

  // The staged Jacobi grids, and the lists the sweeps run on.
  static Float64List _jacobiBaseA = Float64List(0);
  static Float64List _jacobiBaseB = Float64List(0);
  static Float64List _jacobiA = Float64List(0);
  static Float64List _jacobiB = Float64List(0);
  static int _jacobiN = 0;
  static int _jacobiSteps = 0;

  /// Copies the three arrays into Dart lists and remembers the scalars. The
  /// harness calls this once, before timing, the way it writes the arrays
  /// into a linear-memory module.
  @JSExport('stage_gemm')
  void stageGemm(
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
    _gemmA = Float64List(lenA)..setRange(0, lenA, aJs.toDart);
    _gemmB = Float64List(lenB)..setRange(0, lenB, bJs.toDart);
    _gemmBaseC = Float64List(lenC)..setRange(0, lenC, cJs.toDart);
    _gemmC = Float64List(lenC);
    _gemmNi = ni;
    _gemmNj = nj;
    _gemmNk = nk;
    _gemmAlpha = alpha;
    _gemmBeta = beta;
  }

  /// The timed kernel. gemm updates c in place, so each call first restores
  /// the staged c, as the harness copies c into a linear-memory module before
  /// it calls gemm.
  @JSExport('gemm_staged')
  void gemmStaged() {
    final a = _gemmA;
    final b = _gemmB;
    final c = _gemmC;
    final ni = _gemmNi;
    final nj = _gemmNj;
    final nk = _gemmNk;
    final alpha = _gemmAlpha;
    final beta = _gemmBeta;
    c.setRange(0, c.length, _gemmBaseC);
    _gemm(a, b, c, ni, nj, nk, alpha, beta);
  }

  /// Copies the last result to the caller, for the output check.
  @JSExport('read_gemm_out')
  void readGemmOut(JSFloat64Array cJs) {
    cJs.toDart.setRange(0, _gemmC.length, _gemmC);
  }

  /// Stages, multiplies and reads back in one call, for callers that pass
  /// the arrays along.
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
    stageGemm(aJs, bJs, cJs, ni, nj, nk, alpha, beta);
    gemmStaged();
    readGemmOut(cJs);
  }

  static void _gemm(
    Float64List a,
    Float64List b,
    Float64List c,
    int ni,
    int nj,
    int nk,
    double alpha,
    double beta,
  ) {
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
  }

  /// Copies the matrix into a Dart list. The harness calls this once, before
  /// timing.
  @JSExport('stage_cholesky')
  void stageCholesky(JSFloat64Array aJs, int n) {
    final len = n * n;
    _choleskyBaseA = Float64List(len)..setRange(0, len, aJs.toDart);
    _choleskyA = Float64List(len);
    _choleskyN = n;
  }

  /// The timed kernel. cholesky works in place, so each call first restores
  /// the staged matrix, as the harness copies it into a linear-memory module
  /// before it calls cholesky.
  @JSExport('cholesky_staged')
  int choleskyStaged() {
    final a = _choleskyA;
    final n = _choleskyN;
    a.setRange(0, a.length, _choleskyBaseA);
    return _cholesky(a, n);
  }

  /// Copies the last result to the caller, for the output check.
  @JSExport('read_cholesky_out')
  void readCholeskyOut(JSFloat64Array aJs) {
    aJs.toDart.setRange(0, _choleskyA.length, _choleskyA);
  }

  /// Stages, factorizes and reads back in one call, for callers that pass
  /// the array along.
  @JSExport('cholesky')
  int cholesky(JSFloat64Array aJs, int n) {
    stageCholesky(aJs, n);
    final ok = choleskyStaged();
    readCholeskyOut(aJs);
    return ok;
  }

  static int _cholesky(Float64List a, int n) {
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
        return 0;
      }
      a[iRow + i] = math.sqrt(diag);
      for (int j = i + 1; j < n; ++j) {
        a[iRow + j] = 0.0;
      }
    }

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

  /// Copies the two grids into Dart lists and remembers the scalars. The
  /// harness calls this once, before timing.
  @JSExport('stage_jacobi2d')
  void stageJacobi2d(
    JSFloat64Array aJs,
    JSFloat64Array bJs,
    int n,
    int timesteps,
  ) {
    final len = n * n;
    _jacobiBaseA = Float64List(len)..setRange(0, len, aJs.toDart);
    _jacobiBaseB = Float64List(len)..setRange(0, len, bJs.toDart);
    _jacobiA = Float64List(len);
    _jacobiB = Float64List(len);
    _jacobiN = n;
    _jacobiSteps = timesteps;
  }

  /// The timed kernel. jacobi2d overwrites both grids, so each call first
  /// restores the staged grids, as the harness copies both into a
  /// linear-memory module before it calls jacobi2d.
  @JSExport('jacobi2d_staged')
  void jacobi2dStaged() {
    final a = _jacobiA;
    final b = _jacobiB;
    final n = _jacobiN;
    final timesteps = _jacobiSteps;
    a.setRange(0, a.length, _jacobiBaseA);
    b.setRange(0, b.length, _jacobiBaseB);
    _jacobi2d(a, b, n, timesteps);
  }

  /// Copies the last result to the caller, for the output check.
  @JSExport('read_jacobi2d_out')
  void readJacobi2dOut(JSFloat64Array aJs, JSFloat64Array bJs) {
    aJs.toDart.setRange(0, _jacobiA.length, _jacobiA);
    bJs.toDart.setRange(0, _jacobiB.length, _jacobiB);
  }

  /// Stages, sweeps and reads back in one call, for callers that pass the
  /// arrays along.
  @JSExport('jacobi2d')
  void jacobi2d(JSFloat64Array aJs, JSFloat64Array bJs, int n, int timesteps) {
    stageJacobi2d(aJs, bJs, n, timesteps);
    jacobi2dStaged();
    readJacobi2dOut(aJs, bJs);
  }

  static void _jacobi2d(Float64List a, Float64List b, int n, int timesteps) {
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
  }
}

void main() {
  dartKernels = createJSInteropWrapper(PolybenchKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
