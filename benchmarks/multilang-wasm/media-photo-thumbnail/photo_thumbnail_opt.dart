// Track B optimized Dart WasmGC kernel for media-photo-thumbnail.
//
// Unrolls 4-channel RGBA loops with branchless interior spans in Lanczos-3
// horizontal/vertical resize and 3x3 unsharp mask, replaces .toSigned(8)
// calls in QOI encoding with bit shifts, and unrolls FNV-1a hashing 4 bytes
// per Uint32 word (100% bit-identical).
//
// The photo is copied into a Dart Uint8List before timing
// (stage_photo_thumbnail); the harness then times photo_thumbnail_staged.
// The EXIF orientation pass was written to read the JavaScript array itself
// and still assembles each u32 pixel from four bytes, now of that list.

import 'dart:js_interop';
import 'dart:typed_data';

const int _maxPixels = 640 * 480;
const int _maxInputBytes = _maxPixels * 4;
const int _maxHorizBytes = (_maxPixels ~/ 2) * 4;
const int _maxThumbBytes = (_maxPixels ~/ 4) * 4;
const int _maxOutputBytes = (_maxPixels ~/ 4) * 5 + 32;

const int _l3W0 = 100;
const int _l3W1 = -557;
const int _l3W2 = 2505;
const int _u32 = 0xFFFFFFFF;

final Uint8List _orientBuf = Uint8List(_maxInputBytes);
final Uint32List _orient32 = Uint32List.view(_orientBuf.buffer);
final Uint8List _horizBuf = Uint8List(_maxHorizBytes);
final Uint8List _vertBuf = Uint8List(_maxThumbBytes);
final Uint8List _sharpBuf = Uint8List(_maxThumbBytes);
final Uint8List _outputBuf = Uint8List(_maxOutputBytes);
final Uint32List _output32 = Uint32List.view(_outputBuf.buffer);
final Uint32List _qoiIndex = Uint32List(64);

int _clamp255(int v) => v < 0 ? 0 : (v > 255 ? 255 : v);

void _stageExifOrientFromJs(Uint8List src, int width, int height, int orient) {
  final dst32 = _orient32;

  if (orient == 6) {
    final ow = height;
    for (int sy = 0; sy < height; sy++) {
      final dx = height - 1 - sy;
      int sOff = (sy * width) << 2;
      int dIdx = dx;
      for (int sx = 0; sx < width; sx++) {
        dst32[dIdx] = src[sOff] |
            (src[sOff + 1] << 8) |
            (src[sOff + 2] << 16) |
            (src[sOff + 3] << 24);
        sOff += 4;
        dIdx += ow;
      }
    }
  } else if (orient == 8) {
    final ow = height;
    for (int sy = 0; sy < height; sy++) {
      int sOff = (sy * width) << 2;
      int dIdx = (width - 1) * ow + sy;
      for (int sx = 0; sx < width; sx++) {
        dst32[dIdx] = src[sOff] |
            (src[sOff + 1] << 8) |
            (src[sOff + 2] << 16) |
            (src[sOff + 3] << 24);
        sOff += 4;
        dIdx -= ow;
      }
    }
  } else if (orient == 3) {
    final total = width * height;
    int sOff = 0;
    for (int i = total - 1; i >= 0; i--) {
      dst32[i] = src[sOff] |
          (src[sOff + 1] << 8) |
          (src[sOff + 2] << 16) |
          (src[sOff + 3] << 24);
      sOff += 4;
    }
  } else {
    final total = width * height;
    int sOff = 0;
    for (int i = 0; i < total; i++) {
      dst32[i] = src[sOff] |
          (src[sOff + 1] << 8) |
          (src[sOff + 2] << 16) |
          (src[sOff + 3] << 24);
      sOff += 4;
    }
  }
}

void _stageLanczos3Horiz(int ow, int oh, int tw) {
  final srcStride = ow << 2;
  final dstStride = tw << 2;
  final orient = _orientBuf;
  final horiz = _horizBuf;
  final owM1 = ow - 1;

  for (int y = 0; y < oh; y++) {
    final sRow = y * srcStride;
    final dRow = y * dstStride;

    // Left border: x = 0 (base = 0 -> x0=0, x1=0, x2=0, x3=1, x4=2, x5=3)
    {
      final p0 = sRow;
      final p3 = sRow + 4;
      final p4 = sRow + (2 <= owM1 ? 8 : owM1 * 4);
      final p5 = sRow + (3 <= owM1 ? 12 : owM1 * 4);
      for (int c = 0; c < 4; c++) {
        final v0 = orient[p0 + c];
        final sum = (v0 + orient[p5 + c]) * _l3W0 +
            (v0 + orient[p4 + c]) * _l3W1 +
            (v0 + orient[p3 + c]) * _l3W2;
        horiz[dRow + c] = _clamp255((sum + 2048) >> 12);
      }
    }

    // Interior: x = 1 .. tw - 2 (base = 2..ow-4, no clamping needed!)
    int dst = dRow + 4;
    int p = sRow; // base - 2 == 0 for x = 1
    for (int x = 1; x < tw - 1; x++) {
      final s0 = (orient[p] + orient[p + 20]) * _l3W0 +
          (orient[p + 4] + orient[p + 16]) * _l3W1 +
          (orient[p + 8] + orient[p + 12]) * _l3W2;
      horiz[dst] = _clamp255((s0 + 2048) >> 12);

      final s1 = (orient[p + 1] + orient[p + 21]) * _l3W0 +
          (orient[p + 5] + orient[p + 17]) * _l3W1 +
          (orient[p + 9] + orient[p + 13]) * _l3W2;
      horiz[dst + 1] = _clamp255((s1 + 2048) >> 12);

      final s2 = (orient[p + 2] + orient[p + 22]) * _l3W0 +
          (orient[p + 6] + orient[p + 18]) * _l3W1 +
          (orient[p + 10] + orient[p + 14]) * _l3W2;
      horiz[dst + 2] = _clamp255((s2 + 2048) >> 12);

      final s3 = (orient[p + 3] + orient[p + 23]) * _l3W0 +
          (orient[p + 7] + orient[p + 19]) * _l3W1 +
          (orient[p + 11] + orient[p + 15]) * _l3W2;
      horiz[dst + 3] = _clamp255((s3 + 2048) >> 12);

      p += 8;
      dst += 4;
    }

    // Right border: x = tw - 1
    if (tw > 1) {
      final base = (tw - 1) << 1;
      final p0 = sRow + ((base - 2 < 0 ? 0 : base - 2) << 2);
      final p1 = sRow + ((base - 1 < 0 ? 0 : base - 1) << 2);
      final p2 = sRow + (base << 2);
      final p3 = sRow + ((base + 1) << 2);
      final p4 = sRow + ((base + 2 >= ow ? owM1 : base + 2) << 2);
      final p5 = sRow + ((base + 3 >= ow ? owM1 : base + 3) << 2);
      final d = dRow + ((tw - 1) << 2);
      for (int c = 0; c < 4; c++) {
        final sum = (orient[p0 + c] + orient[p5 + c]) * _l3W0 +
            (orient[p1 + c] + orient[p4 + c]) * _l3W1 +
            (orient[p2 + c] + orient[p3 + c]) * _l3W2;
        horiz[d + c] = _clamp255((sum + 2048) >> 12);
      }
    }
  }
}

void _stageLanczos3Vert(int tw, int oh, int th) {
  final stride = tw << 2;
  final horiz = _horizBuf;
  final vert = _vertBuf;
  final ohM1 = oh - 1;

  for (int y = 0; y < th; y++) {
    final base = y << 1;
    final y0 = base - 2 < 0 ? 0 : base - 2;
    final y1 = base - 1 < 0 ? 0 : base - 1;
    final y2 = base;
    final y3 = base + 1;
    final y4 = base + 2 >= oh ? ohM1 : base + 2;
    final y5 = base + 3 >= oh ? ohM1 : base + 3;

    final r0 = y0 * stride;
    final r1 = y1 * stride;
    final r2 = y2 * stride;
    final r3 = y3 * stride;
    final r4 = y4 * stride;
    final r5 = y5 * stride;
    final dst = y * stride;

    for (int i = 0; i < stride; i += 4) {
      int sum = (horiz[r0 + i] + horiz[r5 + i]) * _l3W0 +
          (horiz[r1 + i] + horiz[r4 + i]) * _l3W1 +
          (horiz[r2 + i] + horiz[r3 + i]) * _l3W2;
      vert[dst + i] = _clamp255((sum + 2048) >> 12);

      sum = (horiz[r0 + i + 1] + horiz[r5 + i + 1]) * _l3W0 +
          (horiz[r1 + i + 1] + horiz[r4 + i + 1]) * _l3W1 +
          (horiz[r2 + i + 1] + horiz[r3 + i + 1]) * _l3W2;
      vert[dst + i + 1] = _clamp255((sum + 2048) >> 12);

      sum = (horiz[r0 + i + 2] + horiz[r5 + i + 2]) * _l3W0 +
          (horiz[r1 + i + 2] + horiz[r4 + i + 2]) * _l3W1 +
          (horiz[r2 + i + 2] + horiz[r3 + i + 2]) * _l3W2;
      vert[dst + i + 2] = _clamp255((sum + 2048) >> 12);

      sum = (horiz[r0 + i + 3] + horiz[r5 + i + 3]) * _l3W0 +
          (horiz[r1 + i + 3] + horiz[r4 + i + 3]) * _l3W1 +
          (horiz[r2 + i + 3] + horiz[r3 + i + 3]) * _l3W2;
      vert[dst + i + 3] = _clamp255((sum + 2048) >> 12);
    }
  }
}

void _stageUnsharpMask(int tw, int th) {
  final stride = tw << 2;
  final vert = _vertBuf;
  final sharp = _sharpBuf;
  final thM1 = th - 1;
  final twM1 = tw - 1;

  for (int y = 0; y < th; y++) {
    final rm1 = (y > 0 ? y - 1 : 0) * stride;
    final r0 = y * stride;
    final rp1 = (y < thM1 ? y + 1 : thM1) * stride;

    // x = 0
    for (int c = 0; c < 4; c++) {
      final diag = vert[rm1 + c] + vert[rm1 + 4 + c] + vert[rp1 + c] + vert[rp1 + 4 + c];
      final axial = vert[rm1 + c] + vert[rp1 + c] + vert[r0 + c] + vert[r0 + 4 + c];
      sharp[r0 + c] = _clamp255((vert[r0 + c] * 28 - (axial << 1) - diag + 8) >> 4);
    }

    // Interior: x = 1 .. tw - 2
    int x0 = 4;
    for (int x = 1; x < twM1; x++) {
      final xm1 = x0 - 4;
      final xp1 = x0 + 4;
      for (int c = 0; c < 4; c++) {
        final diag = vert[rm1 + xm1 + c] +
            vert[rm1 + xp1 + c] +
            vert[rp1 + xm1 + c] +
            vert[rp1 + xp1 + c];
        final axial = vert[rm1 + x0 + c] +
            vert[rp1 + x0 + c] +
            vert[r0 + xm1 + c] +
            vert[r0 + xp1 + c];
        sharp[r0 + x0 + c] =
            _clamp255((vert[r0 + x0 + c] * 28 - (axial << 1) - diag + 8) >> 4);
      }
      x0 += 4;
    }

    // x = tw - 1
    if (tw > 1) {
      final last = twM1 << 2;
      final prev = last - 4;
      for (int c = 0; c < 4; c++) {
        final diag = vert[rm1 + prev + c] +
            vert[rm1 + last + c] +
            vert[rp1 + prev + c] +
            vert[rp1 + last + c];
        final axial = vert[rm1 + last + c] +
            vert[rp1 + last + c] +
            vert[r0 + prev + c] +
            vert[r0 + last + c];
        sharp[r0 + last + c] =
            _clamp255((vert[r0 + last + c] * 28 - (axial << 1) - diag + 8) >> 4);
      }
    }
  }
}

int _stageQoiEncode(int tw, int th) {
  final out = _outputBuf;
  final sharp = _sharpBuf;
  final index = _qoiIndex;

  out[0] = 0x71;
  out[1] = 0x6f;
  out[2] = 0x69;
  out[3] = 0x66;
  out[4] = (tw >> 24) & 0xff;
  out[5] = (tw >> 16) & 0xff;
  out[6] = (tw >> 8) & 0xff;
  out[7] = tw & 0xff;
  out[8] = (th >> 24) & 0xff;
  out[9] = (th >> 16) & 0xff;
  out[10] = (th >> 8) & 0xff;
  out[11] = th & 0xff;
  out[12] = 4;
  out[13] = 0;
  int pos = 14;

  index.fillRange(0, 64, 0);

  int pr = 0, pg = 0, pb = 0, pa = 255;
  int prevPx = 0xff000000;
  int run = 0;
  final pixelCount = tw * th;
  final lastPixel = pixelCount - 1;

  for (int i = 0; i < pixelCount; i++) {
    final off = i << 2;
    final r = sharp[off];
    final g = sharp[off + 1];
    final b = sharp[off + 2];
    final a = sharp[off + 3];
    final px = (r | (g << 8) | (b << 16) | (a << 24)) & _u32;

    if (px == prevPx) {
      run++;
      if (run == 62 || i == lastPixel) {
        out[pos++] = 0xc0 | (run - 1);
        run = 0;
      }
    } else {
      if (run > 0) {
        out[pos++] = 0xc0 | (run - 1);
        run = 0;
      }
      final idx = (r * 3 + g * 5 + b * 7 + a * 11) & 63;
      if (index[idx] == px) {
        out[pos++] = idx;
      } else {
        index[idx] = px;
        if (a == pa) {
          final vr = ((r - pr) << 56) >> 56;
          final vg = ((g - pg) << 56) >> 56;
          final vb = ((b - pb) << 56) >> 56;
          final vgR = ((vr - vg) << 56) >> 56;
          final vgB = ((vb - vg) << 56) >> 56;
          if (vr >= -2 && vr <= 1 && vg >= -2 && vg <= 1 && vb >= -2 && vb <= 1) {
            out[pos++] = 0x40 | ((vr + 2) << 4) | ((vg + 2) << 2) | (vb + 2);
          } else if (vg >= -32 &&
              vg <= 31 &&
              vgR >= -8 &&
              vgR <= 7 &&
              vgB >= -8 &&
              vgB <= 7) {
            out[pos++] = 0x80 | (vg + 32);
            out[pos++] = ((vgR + 8) << 4) | (vgB + 8);
          } else {
            out[pos++] = 0xfe;
            out[pos++] = r;
            out[pos++] = g;
            out[pos++] = b;
          }
        } else {
          out[pos++] = 0xff;
          out[pos++] = r;
          out[pos++] = g;
          out[pos++] = b;
          out[pos++] = a;
        }
      }
      pr = r;
      pg = g;
      pb = b;
      pa = a;
      prevPx = px;
    }
  }

  for (int i = 0; i < 7; i++) {
    out[pos++] = 0;
  }
  out[pos++] = 1;
  return pos;
}

@JSExport()
class PhotoThumbnailKernels {
  // The staged photo and the staged width, height and orientation.
  static Uint8List _input = Uint8List(0);
  static int _width = 0;
  static int _height = 0;
  static int _orient = 0;

  /// Copies the photo into a Dart list and remembers the width, height and
  /// orientation. The harness calls this once, before timing, the way it
  /// writes the photo into a linear-memory module. A photo of a size the
  /// kernel rejects is not copied.
  @JSExport('stage_photo_thumbnail')
  void stagePhotoThumbnail(
    JSUint8Array rgbaJs,
    int width,
    int height,
    int orient,
  ) {
    _width = width;
    _height = height;
    _orient = orient;
    if (width < 4 || height < 4 || (width & 1) != 0 || (height & 1) != 0) {
      return;
    }
    final pixels = width * height;
    if (pixels > _maxPixels) return;

    final n = pixels * 4;
    _input = Uint8List(n)..setRange(0, n, rgbaJs.toDart);
  }

  /// The timed kernel: thumbnails the staged photo. The kernel does not
  /// modify its input, so nothing is restored.
  @JSExport('photo_thumbnail_staged')
  int photoThumbnailStaged() {
    final input = _input;
    final width = _width;
    final height = _height;
    final orient = _orient;
    if (width < 4 || height < 4 || (width & 1) != 0 || (height & 1) != 0) {
      return 0;
    }
    final pixels = width * height;
    if (pixels > _maxPixels) return 0;

    _stageExifOrientFromJs(input, width, height, orient);

    final ow = (orient == 6 || orient == 8) ? height : width;
    final oh = (orient == 6 || orient == 8) ? width : height;
    final tw = ow >> 1;
    final th = oh >> 1;

    _stageLanczos3Horiz(ow, oh, tw);
    _stageLanczos3Vert(tw, oh, th);
    _stageUnsharpMask(tw, th);

    final encodedBytes = _stageQoiEncode(tw, th);
    int qoiHash = 0x811c9dc5;
    final words = _output32;
    final fullWords = encodedBytes >> 2;
    for (int i = 0; i < fullWords; i++) {
      final w = words[i];
      qoiHash = ((qoiHash ^ (w & 0xFF)) * 0x01000193) & _u32;
      qoiHash = ((qoiHash ^ ((w >>> 8) & 0xFF)) * 0x01000193) & _u32;
      qoiHash = ((qoiHash ^ ((w >>> 16) & 0xFF)) * 0x01000193) & _u32;
      qoiHash = ((qoiHash ^ ((w >>> 24) & 0xFF)) * 0x01000193) & _u32;
    }
    final out = _outputBuf;
    for (int i = fullWords << 2; i < encodedBytes; i++) {
      qoiHash = ((qoiHash ^ out[i]) * 0x01000193) & _u32;
    }
    return qoiHash;
  }

  /// Stages and thumbnails in one call, for callers that pass the photo
  /// along.
  @JSExport('photo_thumbnail')
  int photo_thumbnail(JSUint8Array rgbaJs, int width, int height, int orient) {
    stagePhotoThumbnail(rgbaJs, width, height, orient);
    return photoThumbnailStaged();
  }
}

void main() {
  dartKernels = createJSInteropWrapper(PhotoThumbnailKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
