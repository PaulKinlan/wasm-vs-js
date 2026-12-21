// Track B optimized Dart WasmGC kernel for ml-dense-mlp.
//
// Eliminates @JS('Math.fround') boundary calls. Applies bit-identical loop
// interchange (bi/o/i -> bi/i/o) with 4x unrolling along contiguous weight
// rows, uses Float32List store demotion for exact strict-f32 accumulation,
// and reuses a single ByteData(8) for pow2Exact in frozen GELU-tanh.
//
// The harness calls stage_mlp_forward(...) once and times
// mlp_forward_staged(): the kernel runs on native WasmGC Float32Lists that
// staging filled (x, weights, bias) or allocated (scratch, output) before
// timing.

import 'dart:js_interop';
import 'dart:typed_data';

const double _ln2 = 0.6931471805599453;

final Float64List _expCoeffs = Float64List.fromList(const <double>[
  1.0, 1.0, 0.5, 0.16666666666666666, 0.041666666666666664,
  0.008333333333333333, 0.001388888888888889, 0.0001984126984126984,
  0.0000248015873015873, 0.0000027557319223985893,
  0.0000002755731922398589, 0.000000025052108385441718,
  0.00000000208767569878681,
]);

final ByteData _pow2Bytes = ByteData(8);
final Float32List _r = Float32List(4);

double _pow2Exact(int k) {
  _pow2Bytes.setUint32(0, 0, Endian.little);
  _pow2Bytes.setUint32(4, (k + 1023) << 20, Endian.little);
  return _pow2Bytes.getFloat64(0, Endian.little);
}

double _frozenExp(double x) {
  if (x.isNaN) return x;
  if (x > 709.7827) return double.infinity;
  if (x < -708.39) return 0.0;
  final k = (x / _ln2 + 0.5).floor();
  final r = x - k * _ln2;
  final c = _expCoeffs;
  double p = c[12];
  p = p * r + c[11];
  p = p * r + c[10];
  p = p * r + c[9];
  p = p * r + c[8];
  p = p * r + c[7];
  p = p * r + c[6];
  p = p * r + c[5];
  p = p * r + c[4];
  p = p * r + c[3];
  p = p * r + c[2];
  p = p * r + c[1];
  p = p * r + c[0];
  return p * _pow2Exact(k);
}

double _geluFrozenF64(double p) {
  final inner = 0.7978845608028654 * (p + 0.044715 * ((p * p) * p));
  double th;
  if (inner.isNaN) {
    th = inner;
  } else if (inner >= 9.011) {
    th = 1.0;
  } else if (inner <= -9.011) {
    th = -1.0;
  } else {
    th = 1.0 - 2.0 / (_frozenExp(2.0 * inner) + 1.0);
  }
  return 0.5 * p * (1.0 + th);
}

@JSExport()
class MlpKernels {
  static Float32List _xBuf = Float32List(0);
  static Float32List _wBuf = Float32List(0);
  static Float32List _bBuf = Float32List(0);
  static Float32List _sABuf = Float32List(0);
  static Float32List _sBBuf = Float32List(0);
  static Float32List _yBuf = Float32List(0);
  static int _batch = 0;
  static int _width = 0;
  static int _hiddenLayers = 0;

  /// Copies the inputs into Dart lists and allocates the scratch and output
  /// arrays. The harness calls this once, before timing, the way it writes
  /// the inputs into a linear-memory module. [scratchAJs], [scratchBJs] and
  /// [yJs] are not read or written here.
  @JSExport('stage_mlp_forward')
  void stageMlpForward(
    JSFloat32Array xJs,
    JSFloat32Array wJs,
    JSFloat32Array biasJs,
    JSFloat32Array scratchAJs,
    JSFloat32Array scratchBJs,
    JSFloat32Array yJs,
    int batch,
    int width,
    int hiddenLayers,
  ) {
    final layers = hiddenLayers + 1;
    final bw = batch * width;
    final wLen = layers * width * width;
    final bLen = layers * width;

    _xBuf = Float32List(bw)..setRange(0, bw, xJs.toDart);
    _wBuf = Float32List(wLen)..setRange(0, wLen, wJs.toDart);
    _bBuf = Float32List(bLen)..setRange(0, bLen, biasJs.toDart);
    _sABuf = Float32List(bw);
    _sBBuf = Float32List(bw);
    _yBuf = Float32List(bw);
    _batch = batch;
    _width = width;
    _hiddenLayers = hiddenLayers;
  }

  /// The timed kernel: the forward pass on the staged inputs.
  @JSExport('mlp_forward_staged')
  void mlpForwardStaged() {
    final x = _xBuf;
    final w = _wBuf;
    final bias = _bBuf;
    final sA = _sABuf;
    final sB = _sBBuf;
    final y = _yBuf;
    final batch = _batch;
    final width = _width;
    final hiddenLayers = _hiddenLayers;
    _mlpForward(x, w, bias, sA, sB, y, batch, width, hiddenLayers);
  }

  /// Copies the last result to the caller, for the output check.
  @JSExport('read_mlp_forward_out')
  void readMlpForwardOut(JSFloat32Array yJs) {
    yJs.toDart.setRange(0, _yBuf.length, _yBuf);
  }

  /// Stages, runs and reads back in one call, for callers that pass the
  /// arrays along.
  @JSExport('mlp_forward')
  void mlpForward(
    JSFloat32Array xJs,
    JSFloat32Array wJs,
    JSFloat32Array biasJs,
    JSFloat32Array scratchAJs,
    JSFloat32Array scratchBJs,
    JSFloat32Array yJs,
    int batch,
    int width,
    int hiddenLayers,
  ) {
    stageMlpForward(xJs, wJs, biasJs, scratchAJs, scratchBJs, yJs, batch, width, hiddenLayers);
    mlpForwardStaged();
    readMlpForwardOut(yJs);
  }

  static void _mlpForward(
    Float32List x,
    Float32List w,
    Float32List bias,
    Float32List sA,
    Float32List sB,
    Float32List y,
    int batch,
    int width,
    int hiddenLayers,
  ) {
    final layers = hiddenLayers + 1;
    final bw = batch * width;

    final r = _r;
    final w4 = width & ~3;
    Float32List input = x;

    for (int layer = 0; layer < layers; layer++) {
      final Float32List out;
      if (layer == layers - 1) {
        out = y;
      } else if ((layer & 1) == 0) {
        out = sA;
      } else {
        out = sB;
      }

      final layerWBase = layer * width * width;
      final layerBBase = layer * width;

      for (int bi = 0; bi < batch; bi++) {
        final rowBase = bi * width;
        // Initialize output row from bias
        for (int o = 0; o < width; o++) {
          out[rowBase + o] = bias[layerBBase + o];
        }
        // Row-streaming i/o order: every (bi, o) accumulates strictly i = 0..width-1
        for (int i = 0; i < width; i++) {
          final xVal = input[rowBase + i];
          final wRow = layerWBase + i * width;
          int o = 0;
          for (; o < w4; o += 4) {
            r[0] = xVal * w[wRow + o];
            r[1] = xVal * w[wRow + o + 1];
            r[2] = xVal * w[wRow + o + 2];
            r[3] = xVal * w[wRow + o + 3];
            final ob = rowBase + o;
            out[ob] = out[ob] + r[0];
            out[ob + 1] = out[ob + 1] + r[1];
            out[ob + 2] = out[ob + 2] + r[2];
            out[ob + 3] = out[ob + 3] + r[3];
          }
          for (; o < width; o++) {
            r[0] = xVal * w[wRow + o];
            out[rowBase + o] = out[rowBase + o] + r[0];
          }
        }
        // Normalize -0.0 to +0.0 (exact match to fround(acc + 0.0))
        for (int o = 0; o < width; o++) {
          out[rowBase + o] = out[rowBase + o] + 0.0;
        }
      }

      if (layer < layers - 1) {
        for (int index = 0; index < bw; index++) {
          out[index] = _geluFrozenF64(out[index]);
          out[index] = out[index] + 0.0;
        }
      }
      input = out;
    }
  }
}

void main() {
  dartKernels = createJSInteropWrapper(MlpKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
