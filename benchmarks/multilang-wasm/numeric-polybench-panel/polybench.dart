// numeric-polybench-panel Dart WasmGC kernel
// Mirrors benchmarks/base/numeric-polybench-panel/workload.js & WAT/reference.c:
// 4 kernels: gemm, cholesky, stencil5, jacobi2d operating on double precision (f64).
//
// The harness stages the arrays of gemm, cholesky and jacobi2d once
// (stage_gemm, stage_cholesky, stage_jacobi2d) and times gemm_staged,
// cholesky_staged and jacobi2d_staged: the kernels run on Dart lists the
// inputs were copied into before timing, as the linear-memory C/C++/Rust
// variants run on arrays in their memory.

import 'dart:js_interop';
import 'dart:math' as math;
import 'dart:typed_data';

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
    _gemmA = Float64List(ni * nk)..setRange(0, ni * nk, aJs.toDart);
    _gemmB = Float64List(nk * nj)..setRange(0, nk * nj, bJs.toDart);
    _gemmBaseC = Float64List(ni * nj)..setRange(0, ni * nj, cJs.toDart);
    _gemmC = Float64List(ni * nj);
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
    for (int i = 0; i < ni; ++i) {
      for (int j = 0; j < nj; ++j) c[i * nj + j] *= beta;
      for (int k = 0; k < nk; ++k) {
        final aik = a[i * nk + k];
        for (int j = 0; j < nj; ++j) {
          c[i * nj + j] += alpha * aik * b[k * nj + j];
        }
      }
    }
  }

  /// Copies the matrix into a Dart list. The harness calls this once, before
  /// timing.
  @JSExport('stage_cholesky')
  void stageCholesky(JSFloat64Array aJs, int n) {
    _choleskyBaseA = Float64List(n * n)..setRange(0, n * n, aJs.toDart);
    _choleskyA = Float64List(n * n);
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
      for (int j = 0; j < i; ++j) {
        for (int k = 0; k < j; ++k) {
          a[i * n + j] -= a[i * n + k] * a[j * n + k];
        }
        a[i * n + j] /= a[j * n + j];
      }
      for (int k = 0; k < i; ++k) {
        a[i * n + i] -= a[i * n + k] * a[i * n + k];
      }
      final aii = a[i * n + i];
      if (!(aii > 0.0)) return 0;
      a[i * n + i] = math.sqrt(aii);
      for (int j = i + 1; j < n; ++j) {
        a[i * n + j] = 0.0;
      }
    }
    return 1;
  }

  @JSExport('stencil5')
  void stencil5(JSFloat64Array aJs, JSFloat64Array outJs, int n) {
    final a = aJs.toDart;
    final out = outJs.toDart;
    for (int i = 1; i < n - 1; ++i) {
      for (int j = 1; j < n - 1; ++j) {
        int p = i * n + j;
        out[p] = 0.2 * (a[p] + a[p - 1] + a[p + 1] + a[p - n] + a[p + n]);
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
    _jacobiBaseA = Float64List(n * n)..setRange(0, n * n, aJs.toDart);
    _jacobiBaseB = Float64List(n * n)..setRange(0, n * n, bJs.toDart);
    _jacobiA = Float64List(n * n);
    _jacobiB = Float64List(n * n);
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
    for (int t = 0; t < timesteps; ++t) {
      for (int i = 1; i < n - 1; ++i) {
        for (int j = 1; j < n - 1; ++j) {
          int p = i * n + j;
          b[p] = 0.2 * (a[p] + a[p - 1] + a[p + 1] + a[p - n] + a[p + n]);
        }
      }
      for (int i = 1; i < n - 1; ++i) {
        for (int j = 1; j < n - 1; ++j) {
          int p = i * n + j;
          a[p] = 0.2 * (b[p] + b[p - 1] + b[p + 1] + b[p - n] + b[p + n]);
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
