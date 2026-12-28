// Track B optimized Dart WasmGC kernels for image-editing.
//
// Optimizations (100% bit-identical output and counters):
// - flood_fill: reuses preallocated WasmGC Uint32List stack and Uint8List
//   visited mask, packs (y, x) coordinates on the stack to eliminate per-pixel
//   division/modulo (% width, ~/ width), and inlines neighbor pushes.
// - luma_gaussian_pipeline: runs intermediate luma and horizontal blur passes
//   in reusable native WasmGC Uint8List/Uint16List buffers with 2D (y, x)
//   loops and branchless interior spans (eliminating % and ~/ per pixel).
//
// Both kernels run on Dart lists the images were copied into before timing
// (stage_flood_fill, stage_luma_gaussian_pipeline); the harness then times
// flood_fill_staged / luma_gaussian_pipeline_staged and reads the results
// back with read_flood_fill_out / read_luma_gaussian_pipeline_out.

import 'dart:js_interop';
import 'dart:typed_data';

const int _floodThreshold = 12;

Uint32List _stack = Uint32List(0);
Uint8List _mask = Uint8List(0);
Uint8List _luma = Uint8List(0);
Uint16List _horiz = Uint16List(0);

@JSExport()
class ImageKernels {
  // The staged flood_fill input, and the lists the kernel writes. The output
  // image is an in/out argument: the caller passes the image, and the kernel
  // overwrites it. A pristine copy is kept to restore from.
  static Uint8List _floodSource = Uint8List(0);
  static Uint8List _floodBaseOutput = Uint8List(0);
  static Uint8List _floodOutput = Uint8List(0);
  static Uint32List _floodCounters = Uint32List(0);
  static int _floodWidth = 0;
  static int _floodHeight = 0;
  static int _floodSeedX = 0;
  static int _floodSeedY = 0;

  // The staged luma_gaussian_pipeline input, and the lists the kernel writes.
  static Uint8List _pipeSource = Uint8List(0);
  static Uint8List _pipeOutput = Uint8List(0);
  static Uint32List _pipeCounters = Uint32List(0);
  static int _pipeWidth = 0;
  static int _pipeHeight = 0;

  /// Copies the image and the output image as passed (a copy of the image)
  /// into Dart lists, and allocates the working output and the counters. The
  /// harness calls this once, before timing, the way it writes the image into
  /// a linear-memory module. The mask argument is not used (the kernel keeps
  /// its own visited mask); of the counters argument only the length is used.
  @JSExport('stage_flood_fill')
  void stageFloodFill(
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
    _floodSource = Uint8List(source.length)..setRange(0, source.length, source);
    _floodBaseOutput = Uint8List(output.length)
      ..setRange(0, output.length, output);
    _floodOutput = Uint8List(output.length);
    _floodCounters = Uint32List(countersJs.toDart.length);
    _floodWidth = width;
    _floodHeight = height;
    _floodSeedX = seedX;
    _floodSeedY = seedY;
  }

  /// The timed kernel. It overwrites the output image, so each call first
  /// restores it, as the harness does for a linear-memory module before it
  /// calls flood_fill. The kernel clears its own visited mask.
  @JSExport('flood_fill_staged')
  void floodFillStaged() {
    final source = _floodSource;
    final output = _floodOutput;
    final counters = _floodCounters;
    final width = _floodWidth;
    final height = _floodHeight;
    final seedX = _floodSeedX;
    final seedY = _floodSeedY;
    output.setRange(0, output.length, _floodBaseOutput);
    _floodFill(source, output, counters, width, height, seedX, seedY);
  }

  /// Copies the output image and the counters of the last run to the caller,
  /// for the output check. The mask argument is not written, as flood_fill
  /// never wrote it.
  @JSExport('read_flood_fill_out')
  void readFloodFillOut(
    JSUint8Array outputJs,
    JSUint8Array maskJs,
    JSUint32Array countersJs,
  ) {
    outputJs.toDart.setRange(0, _floodOutput.length, _floodOutput);
    countersJs.toDart.setRange(0, _floodCounters.length, _floodCounters);
  }

  /// Stages, fills and reads back in one call, for callers that pass the
  /// arrays along.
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
    stageFloodFill(
      sourceJs,
      outputJs,
      maskJs,
      countersJs,
      width,
      height,
      seedX,
      seedY,
    );
    floodFillStaged();
    readFloodFillOut(outputJs, maskJs, countersJs);
  }

  /// Copies the image into a Dart list and allocates the output image and the
  /// counters. The harness calls this once, before timing, the way it writes
  /// the image into a linear-memory module. The luma and horizontal arguments
  /// are not used (the kernel keeps its own planes); of the output and
  /// counters arguments only the lengths are used.
  @JSExport('stage_luma_gaussian_pipeline')
  void stageLumaGaussianPipeline(
    JSUint8Array sourceJs,
    JSUint8Array outputJs,
    JSUint8Array lumaJs,
    JSUint16Array horizontalJs,
    JSUint32Array countersJs,
    int width,
    int height,
  ) {
    final source = sourceJs.toDart;
    _pipeSource = Uint8List(source.length)..setRange(0, source.length, source);
    _pipeOutput = Uint8List(outputJs.toDart.length);
    _pipeCounters = Uint32List(countersJs.toDart.length);
    _pipeWidth = width;
    _pipeHeight = height;
  }

  /// The timed kernel. It does not modify the image and overwrites all of its
  /// outputs, so nothing is restored.
  @JSExport('luma_gaussian_pipeline_staged')
  void lumaGaussianPipelineStaged() {
    final source = _pipeSource;
    final output = _pipeOutput;
    final counters = _pipeCounters;
    final width = _pipeWidth;
    final height = _pipeHeight;
    _lumaGaussianPipeline(source, output, counters, width, height);
  }

  /// Copies the output image and the counters of the last run to the caller,
  /// for the output check. The luma and horizontal arguments are not written,
  /// as luma_gaussian_pipeline never wrote them.
  @JSExport('read_luma_gaussian_pipeline_out')
  void readLumaGaussianPipelineOut(
    JSUint8Array outputJs,
    JSUint8Array lumaJs,
    JSUint16Array horizontalJs,
    JSUint32Array countersJs,
  ) {
    outputJs.toDart.setRange(0, _pipeOutput.length, _pipeOutput);
    countersJs.toDart.setRange(0, _pipeCounters.length, _pipeCounters);
  }

  /// Stages, runs the pipeline and reads back in one call, for callers that
  /// pass the arrays along.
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
    stageLumaGaussianPipeline(
      sourceJs,
      outputJs,
      lumaJs,
      horizontalJs,
      countersJs,
      width,
      height,
    );
    lumaGaussianPipelineStaged();
    readLumaGaussianPipelineOut(outputJs, lumaJs, horizontalJs, countersJs);
  }

  static void _floodFill(
    Uint8List source,
    Uint8List output,
    Uint32List counters,
    int width,
    int height,
    int seedX,
    int seedY,
  ) {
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

  static void _lumaGaussianPipeline(
    Uint8List source,
    Uint8List output,
    Uint32List counters,
    int width,
    int height,
  ) {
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
