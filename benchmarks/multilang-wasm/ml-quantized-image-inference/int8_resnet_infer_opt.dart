// Track B optimized Dart WasmGC kernel for ml-quantized-image-inference.
//
// Scalarizes all 8 output channel accumulators into local registers across
// conv1/conv2a/conv2b, skips zero ReLU activations before 8-wide MACs, hoists
// bias initialization and kernel bounds out of inner loops, and unrolls
// 8-channel GAP and dense dot products (100% bit-identical logits and FNV-1a
// digest).
//
// The images and the weights are copied into Dart lists before timing
// (stage_int8_resnet_infer); the harness then times int8_resnet_infer_staged.

import 'dart:js_interop';
import 'dart:typed_data';

const int _maxImages = 200;
const int _imgW = 16;
const int _imgH = 16;
const int _imgC = 3;
const int _imgBytes = _imgW * _imgH * _imgC;
const int _maxInput = _maxImages * _imgBytes;

const int _featW = 8;
const int _featH = 8;
const int _featC = 8;
const int _featBytes = _featW * _featH * _featC;
const int _numClasses = 10;

const int _offConv1W = 0;
const int _offConv1B = 216;
const int _offConv2aW = 224;
const int _offConv2aB = 800;
const int _offConv2bW = 808;
const int _offConv2bB = 1384;
const int _offDenseW = 1392;
const int _offDenseB = 1472;
const int _weightsBufSize = 1536;
const int _u32 = 0xFFFFFFFF;

int _clampReluI8(int x) => x <= 0 ? 0 : (x >= 127 ? 127 : x);

void _conv1_3x3S2(Int8List img, Int8List w, int imgOff, Int8List out) {
  final b0 = w[_offConv1B] << 4;
  final b1 = w[_offConv1B + 1] << 4;
  final b2 = w[_offConv1B + 2] << 4;
  final b3 = w[_offConv1B + 3] << 4;
  final b4 = w[_offConv1B + 4] << 4;
  final b5 = w[_offConv1B + 5] << 4;
  final b6 = w[_offConv1B + 6] << 4;
  final b7 = w[_offConv1B + 7] << 4;

  for (int oy = 0; oy < _featH; oy++) {
    final kyStart = oy == 0 ? 1 : 0;
    for (int ox = 0; ox < _featW; ox++) {
      final kxStart = ox == 0 ? 1 : 0;
      int a0 = b0, a1 = b1, a2 = b2, a3 = b3;
      int a4 = b4, a5 = b5, a6 = b6, a7 = b7;

      for (int ky = kyStart; ky < 3; ky++) {
        final iy = (oy << 1) + ky - 1;
        final iyBase = imgOff + (iy << 4) * _imgC;
        final wkKy = _offConv1W + ky * 72; // ky * 3 * 3 * 8
        for (int kx = kxStart; kx < 3; kx++) {
          final ix = (ox << 1) + kx - 1;
          final pxOff = iyBase + ix * _imgC;
          final wkOff = wkKy + kx * 24; // kx * 3 * 8
          for (int ic = 0; ic < _imgC; ic++) {
            final v = img[pxOff + ic];
            if (v != 0) {
              final wr = wkOff + (ic << 3);
              a0 += v * w[wr];
              a1 += v * w[wr + 1];
              a2 += v * w[wr + 2];
              a3 += v * w[wr + 3];
              a4 += v * w[wr + 4];
              a5 += v * w[wr + 5];
              a6 += v * w[wr + 6];
              a7 += v * w[wr + 7];
            }
          }
        }
      }

      final dstOff = ((oy << 3) + ox) << 3;
      out[dstOff] = _clampReluI8(a0 >> 8);
      out[dstOff + 1] = _clampReluI8(a1 >> 8);
      out[dstOff + 2] = _clampReluI8(a2 >> 8);
      out[dstOff + 3] = _clampReluI8(a3 >> 8);
      out[dstOff + 4] = _clampReluI8(a4 >> 8);
      out[dstOff + 5] = _clampReluI8(a5 >> 8);
      out[dstOff + 6] = _clampReluI8(a6 >> 8);
      out[dstOff + 7] = _clampReluI8(a7 >> 8);
    }
  }
}

void _conv3x3S1Relu(
  Int8List src,
  Int8List w,
  int wOff,
  int bOff,
  Int8List out,
) {
  final b0 = w[bOff] << 4;
  final b1 = w[bOff + 1] << 4;
  final b2 = w[bOff + 2] << 4;
  final b3 = w[bOff + 3] << 4;
  final b4 = w[bOff + 4] << 4;
  final b5 = w[bOff + 5] << 4;
  final b6 = w[bOff + 6] << 4;
  final b7 = w[bOff + 7] << 4;

  for (int oy = 0; oy < _featH; oy++) {
    final kyStart = oy == 0 ? 1 : 0;
    final kyEnd = oy == 7 ? 2 : 3;
    for (int ox = 0; ox < _featW; ox++) {
      final kxStart = ox == 0 ? 1 : 0;
      final kxEnd = ox == 7 ? 2 : 3;
      int a0 = b0, a1 = b1, a2 = b2, a3 = b3;
      int a4 = b4, a5 = b5, a6 = b6, a7 = b7;

      for (int ky = kyStart; ky < kyEnd; ky++) {
        final iyBase = (oy + ky - 1) << 3;
        final wkKy = wOff + ky * 192; // ky * 3 * 8 * 8
        for (int kx = kxStart; kx < kxEnd; kx++) {
          final pxOff = (iyBase + ox + kx - 1) << 3;
          final wkOff = wkKy + (kx << 6); // kx * 64
          for (int ic = 0; ic < _featC; ic++) {
            final v = src[pxOff + ic];
            if (v != 0) {
              final wr = wkOff + (ic << 3);
              a0 += v * w[wr];
              a1 += v * w[wr + 1];
              a2 += v * w[wr + 2];
              a3 += v * w[wr + 3];
              a4 += v * w[wr + 4];
              a5 += v * w[wr + 5];
              a6 += v * w[wr + 6];
              a7 += v * w[wr + 7];
            }
          }
        }
      }

      final dstOff = ((oy << 3) + ox) << 3;
      out[dstOff] = _clampReluI8(a0 >> 8);
      out[dstOff + 1] = _clampReluI8(a1 >> 8);
      out[dstOff + 2] = _clampReluI8(a2 >> 8);
      out[dstOff + 3] = _clampReluI8(a3 >> 8);
      out[dstOff + 4] = _clampReluI8(a4 >> 8);
      out[dstOff + 5] = _clampReluI8(a5 >> 8);
      out[dstOff + 6] = _clampReluI8(a6 >> 8);
      out[dstOff + 7] = _clampReluI8(a7 >> 8);
    }
  }
}

void _conv3x3S1SkipRelu(
  Int8List src,
  Int8List skip,
  Int8List w,
  int wOff,
  int bOff,
  Int8List out,
) {
  final b0 = w[bOff] << 4;
  final b1 = w[bOff + 1] << 4;
  final b2 = w[bOff + 2] << 4;
  final b3 = w[bOff + 3] << 4;
  final b4 = w[bOff + 4] << 4;
  final b5 = w[bOff + 5] << 4;
  final b6 = w[bOff + 6] << 4;
  final b7 = w[bOff + 7] << 4;

  for (int oy = 0; oy < _featH; oy++) {
    final kyStart = oy == 0 ? 1 : 0;
    final kyEnd = oy == 7 ? 2 : 3;
    for (int ox = 0; ox < _featW; ox++) {
      final kxStart = ox == 0 ? 1 : 0;
      final kxEnd = ox == 7 ? 2 : 3;
      int a0 = b0, a1 = b1, a2 = b2, a3 = b3;
      int a4 = b4, a5 = b5, a6 = b6, a7 = b7;

      for (int ky = kyStart; ky < kyEnd; ky++) {
        final iyBase = (oy + ky - 1) << 3;
        final wkKy = wOff + ky * 192;
        for (int kx = kxStart; kx < kxEnd; kx++) {
          final pxOff = (iyBase + ox + kx - 1) << 3;
          final wkOff = wkKy + (kx << 6);
          for (int ic = 0; ic < _featC; ic++) {
            final v = src[pxOff + ic];
            if (v != 0) {
              final wr = wkOff + (ic << 3);
              a0 += v * w[wr];
              a1 += v * w[wr + 1];
              a2 += v * w[wr + 2];
              a3 += v * w[wr + 3];
              a4 += v * w[wr + 4];
              a5 += v * w[wr + 5];
              a6 += v * w[wr + 6];
              a7 += v * w[wr + 7];
            }
          }
        }
      }

      final pos = ((oy << 3) + ox) << 3;
      out[pos] = _clampReluI8((a0 >> 8) + skip[pos]);
      out[pos + 1] = _clampReluI8((a1 >> 8) + skip[pos + 1]);
      out[pos + 2] = _clampReluI8((a2 >> 8) + skip[pos + 2]);
      out[pos + 3] = _clampReluI8((a3 >> 8) + skip[pos + 3]);
      out[pos + 4] = _clampReluI8((a4 >> 8) + skip[pos + 4]);
      out[pos + 5] = _clampReluI8((a5 >> 8) + skip[pos + 5]);
      out[pos + 6] = _clampReluI8((a6 >> 8) + skip[pos + 6]);
      out[pos + 7] = _clampReluI8((a7 >> 8) + skip[pos + 7]);
    }
  }
}

@JSExport()
class Int8ResnetInferKernels {
  // The staged images, weights and image count, and the lists the kernel
  // works in.
  static Int8List _inputBuf = Int8List(0);
  static Int8List _weightsBuf = Int8List(0);
  static int _numImages = 0;
  static Int8List _featBufA = Int8List(0);
  static Int8List _featBufB = Int8List(0);
  static Int8List _featBufC = Int8List(0);

  /// Copies the images and the weights into Dart lists, remembers the image
  /// count and allocates the lists the kernel works in. The harness calls
  /// this once, before timing, the way it writes both into a linear-memory
  /// module.
  @JSExport('stage_int8_resnet_infer')
  void stageInt8ResnetInfer(
    JSInt8Array imagesJs,
    JSInt8Array weightsJs,
    int numImages,
  ) {
    _numImages = numImages;
    if (numImages > _maxImages) numImages = _maxImages;
    if (numImages < 0) numImages = 0;

    final imgBytesTotal = numImages * _imgBytes;
    _inputBuf = Int8List(_maxInput)
      ..setRange(0, imgBytesTotal, imagesJs.toDart);
    final wRaw = weightsJs.toDart;
    final wLen = wRaw.length < _weightsBufSize ? wRaw.length : _weightsBufSize;
    _weightsBuf = Int8List(_weightsBufSize)..setRange(0, wLen, wRaw);
    _featBufA = Int8List(_featBytes);
    _featBufB = Int8List(_featBytes);
    _featBufC = Int8List(_featBytes);
  }

  /// Stages and runs in one call, for callers that pass the arrays along.
  @JSExport('int8_resnet_infer')
  int int8_resnet_infer(
    JSInt8Array imagesJs,
    JSInt8Array weightsJs,
    int numImages,
  ) {
    stageInt8ResnetInfer(imagesJs, weightsJs, numImages);
    return int8ResnetInferStaged();
  }

  /// The timed kernel: runs the network on the staged images and weights.
  @JSExport('int8_resnet_infer_staged')
  int int8ResnetInferStaged() {
    final input = _inputBuf;
    final w = _weightsBuf;
    final featA = _featBufA;
    final featB = _featBufB;
    final featC = _featBufC;
    int numImages = _numImages;
    if (numImages > _maxImages) numImages = _maxImages;
    if (numImages < 0) numImages = 0;

    int digest = 2166136261;

    for (int img = 0; img < numImages; img++) {
      _conv1_3x3S2(input, w, img * _imgBytes, featA);
      _conv3x3S1Relu(featA, w, _offConv2aW, _offConv2aB, featB);
      _conv3x3S1SkipRelu(featB, featA, w, _offConv2bW, _offConv2bB, featC);

      int s0 = 0, s1 = 0, s2 = 0, s3 = 0, s4 = 0, s5 = 0, s6 = 0, s7 = 0;
      for (int p = 0; p < 64; p++) {
        final b = p << 3;
        s0 += featC[b];
        s1 += featC[b + 1];
        s2 += featC[b + 2];
        s3 += featC[b + 3];
        s4 += featC[b + 4];
        s5 += featC[b + 5];
        s6 += featC[b + 6];
        s7 += featC[b + 7];
      }
      final g0 = s0 >> 6, g1 = s1 >> 6, g2 = s2 >> 6, g3 = s3 >> 6;
      final g4 = s4 >> 6, g5 = s5 >> 6, g6 = s6 >> 6, g7 = s7 >> 6;

      int bestClass = 0;
      int bestLogit = 0;

      for (int oc = 0; oc < _numClasses; oc++) {
        final dwOff = _offDenseW + (oc << 3);
        final acc = (w[_offDenseB + oc] << 4) +
            g0 * w[dwOff] +
            g1 * w[dwOff + 1] +
            g2 * w[dwOff + 2] +
            g3 * w[dwOff + 3] +
            g4 * w[dwOff + 4] +
            g5 * w[dwOff + 5] +
            g6 * w[dwOff + 6] +
            g7 * w[dwOff + 7];
        final u = acc & _u32;
        digest = ((digest ^ (u & 0xFF)) * 16777619) & _u32;
        digest = ((digest ^ ((u >>> 8) & 0xFF)) * 16777619) & _u32;
        digest = ((digest ^ ((u >>> 16) & 0xFF)) * 16777619) & _u32;
        digest = ((digest ^ ((u >>> 24) & 0xFF)) * 16777619) & _u32;

        if (oc == 0 || acc > bestLogit) {
          bestLogit = acc;
          bestClass = oc;
        }
      }

      digest = ((digest ^ bestClass) * 16777619) & _u32;
    }

    return digest;
  }
}

void main() {
  dartKernels = createJSInteropWrapper(Int8ResnetInferKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
