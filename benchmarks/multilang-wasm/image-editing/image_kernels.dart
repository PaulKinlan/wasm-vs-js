// image-editing multilang kernels (Dart WasmGC) — exact mirror of the pinned
// proposal WAT (benchmarks/image-editing/image-editing.wat) and
// image_kernels.c. Integer-only, so Dart's arithmetic is natively identical.
// Both kernels run on Dart lists the images were copied into before timing
// (stage_flood_fill, stage_luma_gaussian_pipeline), as the linear-memory
// variants run on a copy in their memory; the host stages the source, the
// output pre-loaded with the source and the zeroed mask exactly as the
// linear-memory host pre-stages the fixed offsets.
// Counters are written into a Uint32List in the canonical
// COUNTER_NAMES order (operations … maxFrontier).

import 'dart:js_interop';
import 'dart:typed_data';

const int floodThreshold = 12;
// FLOOD_REPLACEMENT = 34, 139, 230, 191 (contract.ts).

int absdiff(int left, int right) => left >= right ? left - right : right - left;

@JSExport()
class ImageKernels {
  // The staged flood_fill input, and the lists the kernel writes. The output
  // image and the visited mask are in/out arguments: the caller passes the
  // image and a zeroed mask, and the kernel overwrites both. A pristine copy
  // of each is kept to restore from.
  static Uint8List _floodSource = Uint8List(0);
  static Uint8List _floodBaseOutput = Uint8List(0);
  static Uint8List _floodBaseMask = Uint8List(0);
  static Uint8List _floodOutput = Uint8List(0);
  static Uint8List _floodMask = Uint8List(0);
  static Uint32List _floodCounters = Uint32List(0);
  static int _floodWidth = 0;
  static int _floodHeight = 0;
  static int _floodSeedX = 0;
  static int _floodSeedY = 0;

  // The staged luma_gaussian_pipeline input, and the lists the kernel writes.
  static Uint8List _pipeSource = Uint8List(0);
  static Uint8List _pipeOutput = Uint8List(0);
  static Uint8List _pipeLuma = Uint8List(0);
  static Uint16List _pipeHorizontal = Uint16List(0);
  static Uint32List _pipeCounters = Uint32List(0);
  static int _pipeWidth = 0;
  static int _pipeHeight = 0;

  /// Copies the image, the output image as passed (a copy of the image) and
  /// the visited mask as passed (zeroed) into Dart lists, and allocates the
  /// working output, the working mask and the counters. The harness calls
  /// this once, before timing, the way it writes the image into a
  /// linear-memory module. Of the counters argument only the length is used.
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
    final mask = maskJs.toDart;
    _floodSource = Uint8List(source.length)..setRange(0, source.length, source);
    _floodBaseOutput = Uint8List(output.length)
      ..setRange(0, output.length, output);
    _floodBaseMask = Uint8List(mask.length)..setRange(0, mask.length, mask);
    _floodOutput = Uint8List(output.length);
    _floodMask = Uint8List(mask.length);
    _floodCounters = Uint32List(countersJs.toDart.length);
    _floodWidth = width;
    _floodHeight = height;
    _floodSeedX = seedX;
    _floodSeedY = seedY;
  }

  /// The timed kernel. It overwrites the output image and the visited mask,
  /// so each call first restores both, as the harness does for a
  /// linear-memory module before it calls flood_fill.
  @JSExport('flood_fill_staged')
  void floodFillStaged() {
    final source = _floodSource;
    final output = _floodOutput;
    final mask = _floodMask;
    final counters = _floodCounters;
    final width = _floodWidth;
    final height = _floodHeight;
    final seedX = _floodSeedX;
    final seedY = _floodSeedY;
    output.setRange(0, output.length, _floodBaseOutput);
    mask.setRange(0, mask.length, _floodBaseMask);
    _floodFill(source, output, mask, counters, width, height, seedX, seedY);
  }

  /// Copies the output image, the visited mask and the counters of the last
  /// run to the caller, for the output check.
  @JSExport('read_flood_fill_out')
  void readFloodFillOut(
    JSUint8Array outputJs,
    JSUint8Array maskJs,
    JSUint32Array countersJs,
  ) {
    outputJs.toDart.setRange(0, _floodOutput.length, _floodOutput);
    maskJs.toDart.setRange(0, _floodMask.length, _floodMask);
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

  /// Copies the image into a Dart list and allocates the output image, the
  /// luma and horizontal-blur planes and the counters. The harness calls this
  /// once, before timing, the way it writes the image into a linear-memory
  /// module. Of the output, luma, horizontal and counters arguments only the
  /// lengths are used.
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
    _pipeLuma = Uint8List(lumaJs.toDart.length);
    _pipeHorizontal = Uint16List(horizontalJs.toDart.length);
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
    final luma = _pipeLuma;
    final horizontal = _pipeHorizontal;
    final counters = _pipeCounters;
    final width = _pipeWidth;
    final height = _pipeHeight;
    _lumaGaussianPipeline(
      source,
      output,
      luma,
      horizontal,
      counters,
      width,
      height,
    );
  }

  /// Copies the output image, the two planes and the counters of the last run
  /// to the caller, for the output check.
  @JSExport('read_luma_gaussian_pipeline_out')
  void readLumaGaussianPipelineOut(
    JSUint8Array outputJs,
    JSUint8Array lumaJs,
    JSUint16Array horizontalJs,
    JSUint32Array countersJs,
  ) {
    outputJs.toDart.setRange(0, _pipeOutput.length, _pipeOutput);
    lumaJs.toDart.setRange(0, _pipeLuma.length, _pipeLuma);
    horizontalJs.toDart.setRange(0, _pipeHorizontal.length, _pipeHorizontal);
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
    Uint8List mask,
    Uint32List counters,
    int width,
    int height,
    int seedX,
    int seedY,
  ) {
    for (int i = 0; i < 9; i++) {
      counters[i] = 0;
    }
    var operations = 0, readBytes = 0, writeBytes = 0;
    var visitedPixels = 0, changedPixels = 0, neighborTests = 0;
    var stackPushes = 0, stackPops = 0, maxFrontier = 0, stackSize = 0;

    final pixels = width * height;
    final stack = Uint32List(pixels);

    final seedIndex = seedY * width + seedX;
    final seedOffset = seedIndex * 4;
    final seedR = source[seedOffset];
    final seedG = source[seedOffset + 1];
    final seedB = source[seedOffset + 2];
    final seedA = source[seedOffset + 3];
    readBytes = 4;
    operations = 4;

    if (seedR != 34 || seedG != 139 || seedB != 230 || seedA != 191) {
      void push(int index) {
        mask[index] = 1;
        stack[stackSize] = index;
        stackSize += 1;
        stackPushes += 1;
        writeBytes += 5;
        if (stackSize > maxFrontier) maxFrontier = stackSize;
      }

      void tryPush(int index) {
        neighborTests += 1;
        operations += 1;
        readBytes += 1;
        if (mask[index] == 0) push(index);
      }

      push(seedIndex);
      while (stackSize != 0) {
        stackSize -= 1;
        final index = stack[stackSize];
        stackPops += 1;
        visitedPixels += 1;
        readBytes += 8;
        final offset = index * 4;

        var maximum = absdiff(source[offset], seedR);
        var difference = absdiff(source[offset + 1], seedG);
        if (difference > maximum) maximum = difference;
        difference = absdiff(source[offset + 2], seedB);
        if (difference > maximum) maximum = difference;
        difference = absdiff(source[offset + 3], seedA);
        if (difference > maximum) maximum = difference;
        operations += 8;

        if (maximum <= floodThreshold) {
          output[offset] = 34;
          output[offset + 1] = 139;
          output[offset + 2] = 230;
          output[offset + 3] = 191;
          changedPixels += 1;
          writeBytes += 4;

          final x = index % width;
          final y = index ~/ width;
          if (y > 0) tryPush(index - width);
          if (x + 1 < width) tryPush(index + 1);
          if (y + 1 < height) tryPush(index + width);
          if (x > 0) tryPush(index - 1);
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
    Uint8List luma,
    Uint16List horizontal,
    Uint32List counters,
    int width,
    int height,
  ) {
    for (int i = 0; i < 9; i++) {
      counters[i] = 0;
    }

    final pixels = width * height;

    // Integer luma: (77R + 150G + 29B + 128) >> 8.
    for (var index = 0; index < pixels; index += 1) {
      final offset = index * 4;
      luma[index] =
          (77 * source[offset] + 150 * source[offset + 1] + 29 * source[offset + 2] + 128) >>
              8;
    }

    for (var index = 0; index < pixels; index += 1) {
      final x = index % width;
      final left = x == 0 ? index : index - 1;
      final right = x + 1 >= width ? index : index + 1;
      horizontal[index] = luma[left] + 2 * luma[index] + luma[right];
    }

    for (var index = 0; index < pixels; index += 1) {
      final y = index ~/ width;
      final top = y == 0 ? index : index - width;
      final bottom = y + 1 >= height ? index : index + width;
      final value = (horizontal[top] + 2 * horizontal[index] + horizontal[bottom] + 8) >> 4;
      final offset = index * 4;
      output[offset] = value;
      output[offset + 1] = value;
      output[offset + 2] = value;
      output[offset + 3] = source[offset + 3];
    }

    counters[0] = pixels * 19;
    counters[1] = pixels * 13;
    counters[2] = pixels * 7;
    counters[3] = pixels;
  }
}

void main() {
  dartKernels = createJSInteropWrapper(ImageKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
