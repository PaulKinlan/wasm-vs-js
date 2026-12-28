// ml-quantized-image-inference Dart WasmGC kernel — exact mirror of
// int8_resnet_infer.c.
//
// Runs a quantized int8 residual CNN (3x3 stride-2 conv1 -> 3x3 stride-1
// conv2a -> 3x3 stride-1 conv2b with skip connection -> 8x8 GAP -> 10-class
// dense layer) over a batch of 16x16x3 int8 images and returns the FNV-1a
// digest over all logits and predicted classes.
//
// Dart ints are 64-bit signed, so FNV-1a mixes are masked with `& 0xFFFFFFFF`
// and signed 32-bit logit bytes are extracted via `(acc & 0xFFFFFFFF) >>> s`.
//
// The harness calls `dartKernels.stage_int8_resnet_infer(...)` once and times
// `dartKernels.int8_resnet_infer_staged()`: the kernel runs on Dart lists the
// images and the weights were copied into before timing, as the linear-memory
// C/C++/Rust variants run on a copy in their memory.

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
  static Int32List _acc = Int32List(0);
  static Int32List _gap = Int32List(0);

  static int _clampReluI8(int x) => x <= 0 ? 0 : (x >= 127 ? 127 : x);

  static void _conv1_3x3S2(
    Int8List img,
    Int8List w,
    Int32List acc,
    int imgOff,
    Int8List out,
  ) {
    for (var oy = 0; oy < _featH; oy++) {
      for (var ox = 0; ox < _featW; ox++) {
        for (var oc = 0; oc < _featC; oc++) {
          acc[oc] = w[_offConv1B + oc] << 4;
        }
        for (var ky = 0; ky < 3; ky++) {
          final iy = oy * 2 + ky - 1;
          if (iy < 0 || iy >= _imgH) continue;
          for (var kx = 0; kx < 3; kx++) {
            final ix = ox * 2 + kx - 1;
            if (ix < 0 || ix >= _imgW) continue;
            final pxOff = imgOff + (iy * _imgW + ix) * _imgC;
            final wkOff = _offConv1W + ((ky * 3 + kx) * _imgC) * _featC;
            for (var ic = 0; ic < _imgC; ic++) {
              final v = img[pxOff + ic];
              final wRow = wkOff + ic * _featC;
              for (var oc = 0; oc < _featC; oc++) {
                acc[oc] += v * w[wRow + oc];
              }
            }
          }
        }
        final dstOff = (oy * _featW + ox) * _featC;
        for (var oc = 0; oc < _featC; oc++) {
          out[dstOff + oc] = _clampReluI8(acc[oc] >> 8);
        }
      }
    }
  }

  static void _conv3x3S1Relu(
    Int8List src,
    Int8List w,
    Int32List acc,
    int wOff,
    int bOff,
    Int8List out,
  ) {
    for (var oy = 0; oy < _featH; oy++) {
      for (var ox = 0; ox < _featW; ox++) {
        for (var oc = 0; oc < _featC; oc++) {
          acc[oc] = w[bOff + oc] << 4;
        }
        for (var ky = 0; ky < 3; ky++) {
          final iy = oy + ky - 1;
          if (iy < 0 || iy >= _featH) continue;
          for (var kx = 0; kx < 3; kx++) {
            final ix = ox + kx - 1;
            if (ix < 0 || ix >= _featW) continue;
            final pxOff = (iy * _featW + ix) * _featC;
            final wkOff = wOff + ((ky * 3 + kx) * _featC) * _featC;
            for (var ic = 0; ic < _featC; ic++) {
              final v = src[pxOff + ic];
              final wRow = wkOff + ic * _featC;
              for (var oc = 0; oc < _featC; oc++) {
                acc[oc] += v * w[wRow + oc];
              }
            }
          }
        }
        final dstOff = (oy * _featW + ox) * _featC;
        for (var oc = 0; oc < _featC; oc++) {
          out[dstOff + oc] = _clampReluI8(acc[oc] >> 8);
        }
      }
    }
  }

  static void _conv3x3S1SkipRelu(
    Int8List src,
    Int8List skip,
    Int8List w,
    Int32List acc,
    int wOff,
    int bOff,
    Int8List out,
  ) {
    for (var oy = 0; oy < _featH; oy++) {
      for (var ox = 0; ox < _featW; ox++) {
        for (var oc = 0; oc < _featC; oc++) {
          acc[oc] = w[bOff + oc] << 4;
        }
        for (var ky = 0; ky < 3; ky++) {
          final iy = oy + ky - 1;
          if (iy < 0 || iy >= _featH) continue;
          for (var kx = 0; kx < 3; kx++) {
            final ix = ox + kx - 1;
            if (ix < 0 || ix >= _featW) continue;
            final pxOff = (iy * _featW + ix) * _featC;
            final wkOff = wOff + ((ky * 3 + kx) * _featC) * _featC;
            for (var ic = 0; ic < _featC; ic++) {
              final v = src[pxOff + ic];
              final wRow = wkOff + ic * _featC;
              for (var oc = 0; oc < _featC; oc++) {
                acc[oc] += v * w[wRow + oc];
              }
            }
          }
        }
        final pos = (oy * _featW + ox) * _featC;
        for (var oc = 0; oc < _featC; oc++) {
          out[pos + oc] = _clampReluI8((acc[oc] >> 8) + skip[pos + oc]);
        }
      }
    }
  }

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
    final weightsDart = weightsJs.toDart;
    final wLen = weightsDart.length < _weightsBufSize
        ? weightsDart.length
        : _weightsBufSize;
    _weightsBuf = Int8List(_weightsBufSize)..setRange(0, wLen, weightsDart);
    _featBufA = Int8List(_featBytes);
    _featBufB = Int8List(_featBytes);
    _featBufC = Int8List(_featBytes);
    _acc = Int32List(_featC);
    _gap = Int32List(_featC);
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
    final convAcc = _acc;
    final gap = _gap;
    var numImages = _numImages;
    if (numImages > _maxImages) numImages = _maxImages;
    if (numImages < 0) numImages = 0;

    var digest = 2166136261;

    for (var img = 0; img < numImages; img++) {
      _conv1_3x3S2(input, w, convAcc, img * _imgBytes, featA);
      _conv3x3S1Relu(featA, w, convAcc, _offConv2aW, _offConv2aB, featB);
      _conv3x3S1SkipRelu(
        featB,
        featA,
        w,
        convAcc,
        _offConv2bW,
        _offConv2bB,
        featC,
      );

      for (var c = 0; c < _featC; c++) {
        var sum = 0;
        for (var p = 0; p < _featW * _featH; p++) {
          sum += featC[p * _featC + c];
        }
        gap[c] = sum >> 6;
      }

      var bestClass = 0;
      var bestLogit = 0;

      for (var oc = 0; oc < _numClasses; oc++) {
        var acc = w[_offDenseB + oc] << 4;
        final dwOff = _offDenseW + oc * _featC;
        for (var ic = 0; ic < _featC; ic++) {
          acc += gap[ic] * w[dwOff + ic];
        }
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
