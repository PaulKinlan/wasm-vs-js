// Track B optimized Dart WasmGC kernels for image-editing.
//
// Optimizations (100% bit-identical output and counters):
// - flood_fill: reuses preallocated WasmGC Uint32List stack and Uint8List
//   visited mask, packs (y, x) coordinates on the stack to eliminate per-pixel
//   division/modulo (% width, ~/ width), and inlines neighbor pushes.
// - luma_gaussian_pipeline: runs intermediate luma and horizontal blur passes
//   in reusable native WasmGC Uint8List/Uint16List buffers with 2D (y, x)
//   loops and branchless interior spans (eliminating % and ~/ per pixel).

import 'dart:js_interop';
import 'dart:typed_data';

const int _floodThreshold = 12;

Uint32List _stack = Uint32List(0);
Uint8List _mask = Uint8List(0);
Uint8List _luma = Uint8List(0);
Uint16List _horiz = Uint16List(0);

@JSExport()
class ImageKernels {
  @JSExport('flood_fill')
  void floodFill(
    JSUint8Array sourceJs,
    JSUint8Array outputJs,
    JSUint8Array maskJs,
    JSUint32Array countersJs,
    int width,
    int height,
    int seedX,
    int seedY,
  ) {
    final source = sourceJs.toDart;
    final output = outputJs.toDart;
    final counters = countersJs.toDart;

    final pixels = width * height;
    if (_stack.length < pixels) {
      _stack = Uint32List(pixels);
      _mask = Uint8List(pixels);
    }
    final stack = _stack;
    final mask = _mask;
    mask.fillRange(0, pixels, 0);

    int operations = 4;
    int readBytes = 4;
    int writeBytes = 0;
    int visitedPixels = 0;
    int changedPixels = 0;
    int neighborTests = 0;
    int stackPushes = 0;
    int stackPops = 0;
    int maxFrontier = 0;
    int stackSize = 0;

    final seedIndex = seedY * width + seedX;
    final seedOffset = seedIndex << 2;
    final seedR = source[seedOffset];
    final seedG = source[seedOffset + 1];
    final seedB = source[seedOffset + 2];
    final seedA = source[seedOffset + 3];

    if (seedR != 34 || seedG != 139 || seedB != 230 || seedA != 191) {
      mask[seedIndex] = 1;
      stack[0] = (seedY << 16) | seedX;
      stackSize = 1;
      stackPushes = 1;
      writeBytes = 5;
      maxFrontier = 1;

      final wM1 = width - 1;
      final hM1 = height - 1;

      while (stackSize != 0) {
        stackSize -= 1;
        final packed = stack[stackSize];
        final x = packed & 0xFFFF;
        final y = packed >>> 16;
        final index = y * width + x;
        stackPops += 1;
        visitedPixels += 1;
        readBytes += 8;
        final offset = index << 2;

        int d0 = source[offset] - seedR;
        if (d0 < 0) d0 = -d0;
        int d1 = source[offset + 1] - seedG;
        if (d1 < 0) d1 = -d1;
        if (d1 > d0) d0 = d1;
        int d2 = source[offset + 2] - seedB;
        if (d2 < 0) d2 = -d2;
        if (d2 > d0) d0 = d2;
        int d3 = source[offset + 3] - seedA;
        if (d3 < 0) d3 = -d3;
        if (d3 > d0) d0 = d3;
        operations += 8;

        if (d0 <= _floodThreshold) {
          output[offset] = 34;
          output[offset + 1] = 139;
          output[offset + 2] = 230;
          output[offset + 3] = 191;
          changedPixels += 1;
          writeBytes += 4;

          if (y > 0) {
            neighborTests += 1;
            operations += 1;
            readBytes += 1;
            final ni = index - width;
            if (mask[ni] == 0) {
              mask[ni] = 1;
              stack[stackSize++] = ((y - 1) << 16) | x;
              stackPushes += 1;
              writeBytes += 5;
              if (stackSize > maxFrontier) maxFrontier = stackSize;
            }
          }
          if (x < wM1) {
            neighborTests += 1;
            operations += 1;
            readBytes += 1;
            final ni = index + 1;
            if (mask[ni] == 0) {
              mask[ni] = 1;
              stack[stackSize++] = (y << 16) | (x + 1);
              stackPushes += 1;
              writeBytes += 5;
              if (stackSize > maxFrontier) maxFrontier = stackSize;
            }
          }
          if (y < hM1) {
            neighborTests += 1;
            operations += 1;
            readBytes += 1;
            final ni = index + width;
            if (mask[ni] == 0) {
              mask[ni] = 1;
              stack[stackSize++] = ((y + 1) << 16) | x;
              stackPushes += 1;
              writeBytes += 5;
              if (stackSize > maxFrontier) maxFrontier = stackSize;
            }
          }
          if (x > 0) {
            neighborTests += 1;
            operations += 1;
            readBytes += 1;
            final ni = index - 1;
            if (mask[ni] == 0) {
              mask[ni] = 1;
              stack[stackSize++] = (y << 16) | (x - 1);
              stackPushes += 1;
              writeBytes += 5;
              if (stackSize > maxFrontier) maxFrontier = stackSize;
            }
          }
        }
      }
    }

    counters[0] = operations;
    counters[1] = readBytes;
    counters[2] = writeBytes;
    counters[3] = visitedPixels;
    counters[4] = changedPixels;
    counters[5] = neighborTests;
    counters[6] = stackPushes;
    counters[7] = stackPops;
    counters[8] = maxFrontier;
  }

  @JSExport('luma_gaussian_pipeline')
  void lumaGaussianPipeline(
    JSUint8Array sourceJs,
    JSUint8Array outputJs,
    JSUint8Array lumaJs,
    JSUint16Array horizontalJs,
    JSUint32Array countersJs,
    int width,
    int height,
  ) {
    final source = sourceJs.toDart;
    final output = outputJs.toDart;
    final counters = countersJs.toDart;

    final pixels = width * height;
    if (_luma.length < pixels) {
      _luma = Uint8List(pixels);
      _horiz = Uint16List(pixels);
    }
    final luma = _luma;
    final horiz = _horiz;

    // Pass 1: Integer luma (77R + 150G + 29B + 128) >> 8
    for (int i = 0; i < pixels; i++) {
      final o = i << 2;
      luma[i] = (77 * source[o] + 150 * source[o + 1] + 29 * source[o + 2] + 128) >> 8;
    }

    // Pass 2: Horizontal [1, 2, 1] with edge clamping (no % width)
    final wM1 = width - 1;
    for (int y = 0; y < height; y++) {
      final row = y * width;
      if (width == 1) {
        horiz[row] = luma[row] << 2;
      } else {
        horiz[row] = 3 * luma[row] + luma[row + 1];
        for (int x = 1; x < wM1; x++) {
          final idx = row + x;
          horiz[idx] = luma[idx - 1] + (luma[idx] << 1) + luma[idx + 1];
        }
        final last = row + wM1;
        horiz[last] = luma[last - 1] + 3 * luma[last];
      }
    }

    // Pass 3: Vertical [1, 2, 1] + round + write RGBA (no ~/ width)
    final hM1 = height - 1;
    for (int y = 0; y < height; y++) {
      final row = y * width;
      final topRow = y > 0 ? row - width : row;
      final botRow = y < hM1 ? row + width : row;
      for (int x = 0; x < width; x++) {
        final idx = row + x;
        final val = (horiz[topRow + x] + (horiz[idx] << 1) + horiz[botRow + x] + 8) >> 4;
        final o = idx << 2;
        output[o] = val;
        output[o + 1] = val;
        output[o + 2] = val;
        output[o + 3] = source[o + 3];
      }
    }

    counters[0] = pixels * 19;
    counters[1] = pixels * 13;
    counters[2] = pixels * 7;
    counters[3] = pixels;
    counters[4] = 0;
    counters[5] = 0;
    counters[6] = 0;
    counters[7] = 0;
    counters[8] = 0;
  }
}

void main() {
  dartKernels = createJSInteropWrapper(ImageKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
