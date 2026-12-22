// ml-gemm Dart WasmGC kernel — mirrors benchmarks/v2/ml-gemm/workload.js:
// C = C0 + A * B, strict f32 left-to-right accumulation in frozen i/j/k order.
//
// Dart has no f32 primitive, so every multiply and every add is rounded with
// Math.fround (f64 -> f32) exactly like the JS oracle:
//   acc = fround(acc + fround(a * b))
// This is bit-identical to hardware f32 arithmetic (f32xf32 products are exact
// in f64; fround(acc + exactProduct) == f32.add). The fround overhead is real
// and disclosed per-variant. Outputs are written as fround(acc + 0) to
// normalize -0 to +0, matching the oracle's "acc + 0".
//
// The harness calls `dartKernels.stage_gemm(...)` once and times
// `dartKernels.gemm_staged()`: the kernel runs on Dart lists the inputs were
// copied into before timing, as the linear-memory C/C++/Rust variants run on
// a copy in their memory.

import 'dart:js_interop';
import 'dart:typed_data';

@pragma('wasm:prefer-inline')
double fround(double x) => Float32x4.splat(x).x;

@JSExport()
class GemmKernels {
  static Float32List _a = Float32List(0);
  static Float32List _b = Float32List(0);
  static Float32List _c0 = Float32List(0);
  static Float32List _out = Float32List(0);
  static int _m = 0;
  static int _n = 0;
  static int _k = 0;

  /// Copies the inputs into Dart lists and allocates the output. The harness
  /// calls this once, before timing, the way it writes the inputs into a
  /// linear-memory module. [outJs] is not read or written here.
  @JSExport('stage_gemm')
  void stageGemm(
    JSFloat32Array aJs,
    JSFloat32Array bJs,
    JSFloat32Array c0Js,
    JSFloat32Array outJs,
    int m,
    int n,
    int k,
  ) {
    _a = Float32List(m * k)..setRange(0, m * k, aJs.toDart);
    _b = Float32List(k * n)..setRange(0, k * n, bJs.toDart);
    _c0 = Float32List(m * n)..setRange(0, m * n, c0Js.toDart);
    _out = Float32List(m * n);
    _m = m;
    _n = n;
    _k = k;
  }

  /// The timed kernel: multiplies the staged inputs.
  @JSExport('gemm_staged')
  void gemmStaged() {
    final a = _a;
    final b = _b;
    final c0 = _c0;
    final out = _out;
    final m = _m;
    final n = _n;
    final k = _k;
    _gemm(a, b, c0, out, m, n, k);
  }

  /// Copies the last product to the caller, for the output check.
  @JSExport('read_gemm_out')
  void readGemmOut(JSFloat32Array outJs) {
    outJs.toDart.setRange(0, _out.length, _out);
  }

  /// Stages, multiplies and reads back in one call, for callers that pass
  /// the arrays along.
  @JSExport('gemm')
  void gemm(
    JSFloat32Array aJs,
    JSFloat32Array bJs,
    JSFloat32Array c0Js,
    JSFloat32Array outJs,
    int m,
    int n,
    int k,
  ) {
    stageGemm(aJs, bJs, c0Js, outJs, m, n, k);
    gemmStaged();
    readGemmOut(outJs);
  }

  static void _gemm(
    Float32List a,
    Float32List b,
    Float32List c0,
    Float32List out,
    int m,
    int n,
    int k,
  ) {
    for (int i = 0; i < m; i++) {
      for (int j = 0; j < n; j++) {
        double acc = c0[i * n + j];
        for (int t = 0; t < k; t++) {
          acc = fround(acc + fround(a[i * k + t] * b[t * n + j]));
        }
        out[i * n + j] = fround(acc + 0.0);
      }
    }
  }
}

void main() {
  dartKernels = createJSInteropWrapper(GemmKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
