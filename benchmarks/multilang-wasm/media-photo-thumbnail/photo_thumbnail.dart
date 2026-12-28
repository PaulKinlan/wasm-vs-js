// media-photo-thumbnail Dart WasmGC kernel — exact mirror of
// photo_thumbnail.c (scalar Track A baseline).
//
// Fixed-point integer pipeline on a 640x480 RGBA photo:
//   1. EXIF auto-orient (640x480 -> 480x640 for orient = 6)
//   2. Separable Q12 6-tap Lanczos-3 resize (480x640 -> 240x320)
//   3. 3x3 unsharp-mask sharpen filter (240x320 -> 240x320)
//   4. Spec-compliant QOI binary encode + FNV-1a checksum over QOI bytes
//
// Dart ints are 64-bit signed, so signed 8-bit QOI deltas use `.toSigned(8)`
// and FNV-1a mixes are masked with `& 0xFFFFFFFF`.
//
// The harness calls `dartKernels.stage_photo_thumbnail(...)` once and times
// `dartKernels.photo_thumbnail_staged()`: the kernel runs on a Dart list the
// photo was copied into before timing, as the linear-memory variants run on a
// copy in their memory.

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

@JSExport()
class PhotoThumbnailKernels {
  // The staged photo, as u32 pixels, and the staged width, height and
  // orientation.
  static Uint32List _input32 = Uint32List(0);
  static int _width = 0;
  static int _height = 0;
  static int _orient = 0;

  final Uint8List _orientBuf = Uint8List(_maxInputBytes);
  late final Uint32List _orient32 = Uint32List.view(_orientBuf.buffer);
  final Uint8List _horizBuf = Uint8List(_maxHorizBytes);
  final Uint8List _vertBuf = Uint8List(_maxThumbBytes);
  final Uint8List _sharpBuf = Uint8List(_maxThumbBytes);
  final Uint8List _outputBuf = Uint8List(_maxOutputBytes);
  final Uint32List _qoiIndex = Uint32List(64);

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
    final input = Uint8List(n)..setRange(0, n, rgbaJs.toDart);
    _input32 = Uint32List.view(input.buffer);
  }

  /// The timed kernel: thumbnails the staged photo. The kernel does not
  /// modify its input, so nothing is restored.
  @JSExport('photo_thumbnail_staged')
  int photoThumbnailStaged() {
    final input32 = _input32;
    final width = _width;
    final height = _height;
    final orient = _orient;
    if (width < 4 || height < 4 || (width & 1) != 0 || (height & 1) != 0) {
      return 0;
    }
    final pixels = width * height;
    if (pixels > _maxPixels) return 0;

    final ow = (orient == 6 || orient == 8) ? height : width;
    final oh = (orient == 6 || orient == 8) ? width : height;
    _stageExifOrient(input32, _orient32, width, height, orient);

    final tw = ow >> 1;
    final th = oh >> 1;
    _stageLanczos3Horiz(ow, oh, tw);
    _stageLanczos3Vert(tw, oh, th);
    _stageUnsharpMask(tw, th);

    final encodedBytes = _stageQoiEncode(tw, th);
    var qoiHash = 0x811c9dc5;
    final out = _outputBuf;
    for (var i = 0; i < encodedBytes; i++) {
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

  int _clamp255(int v) => v < 0 ? 0 : (v > 255 ? 255 : v);

  static void _stageExifOrient(
    Uint32List src32,
    Uint32List dst32,
    int width,
    int height,
    int orient,
  ) {
    if (orient == 6) {
      final ow = height;
      for (var sy = 0; sy < height; sy++) {
        final dx = height - 1 - sy;
        final srcRow = sy * width;
        for (var sx = 0; sx < width; sx++) {
          dst32[sx * ow + dx] = src32[srcRow + sx];
        }
      }
    } else if (orient == 8) {
      final ow = height;
      for (var sy = 0; sy < height; sy++) {
        final srcRow = sy * width;
        for (var sx = 0; sx < width; sx++) {
          dst32[(width - 1 - sx) * ow + sy] = src32[srcRow + sx];
        }
      }
    } else if (orient == 3) {
      final total = width * height;
      for (var i = 0; i < total; i++) {
        dst32[total - 1 - i] = src32[i];
      }
    } else {
      final total = width * height;
      for (var i = 0; i < total; i++) {
        dst32[i] = src32[i];
      }
    }
  }

  void _stageLanczos3Horiz(int ow, int oh, int tw) {
    final srcStride = ow * 4;
    final dstStride = tw * 4;
    final orient = _orientBuf;
    final horiz = _horizBuf;

    for (var y = 0; y < oh; y++) {
      final sRow = y * srcStride;
      final dRow = y * dstStride;
      for (var x = 0; x < tw; x++) {
        final base = x * 2;
        final x0 = base - 2 < 0 ? 0 : base - 2;
        final x1 = base - 1 < 0 ? 0 : base - 1;
        final x2 = base;
        final x3 = base + 1;
        final x4 = base + 2 >= ow ? ow - 1 : base + 2;
        final x5 = base + 3 >= ow ? ow - 1 : base + 3;

        final p0 = sRow + x0 * 4;
        final p1 = sRow + x1 * 4;
        final p2 = sRow + x2 * 4;
        final p3 = sRow + x3 * 4;
        final p4 = sRow + x4 * 4;
        final p5 = sRow + x5 * 4;
        final dst = dRow + x * 4;

        for (var c = 0; c < 4; c++) {
          final sum = (orient[p0 + c] + orient[p5 + c]) * _l3W0 +
              (orient[p1 + c] + orient[p4 + c]) * _l3W1 +
              (orient[p2 + c] + orient[p3 + c]) * _l3W2;
          horiz[dst + c] = _clamp255((sum + 2048) >> 12);
        }
      }
    }
  }

  void _stageLanczos3Vert(int tw, int oh, int th) {
    final stride = tw * 4;
    final horiz = _horizBuf;
    final vert = _vertBuf;

    for (var y = 0; y < th; y++) {
      final base = y * 2;
      final y0 = base - 2 < 0 ? 0 : base - 2;
      final y1 = base - 1 < 0 ? 0 : base - 1;
      final y2 = base;
      final y3 = base + 1;
      final y4 = base + 2 >= oh ? oh - 1 : base + 2;
      final y5 = base + 3 >= oh ? oh - 1 : base + 3;

      final r0 = y0 * stride;
      final r1 = y1 * stride;
      final r2 = y2 * stride;
      final r3 = y3 * stride;
      final r4 = y4 * stride;
      final r5 = y5 * stride;
      final dst = y * stride;

      for (var i = 0; i < stride; i++) {
        final sum = (horiz[r0 + i] + horiz[r5 + i]) * _l3W0 +
            (horiz[r1 + i] + horiz[r4 + i]) * _l3W1 +
            (horiz[r2 + i] + horiz[r3 + i]) * _l3W2;
        vert[dst + i] = _clamp255((sum + 2048) >> 12);
      }
    }
  }

  void _stageUnsharpMask(int tw, int th) {
    final stride = tw * 4;
    final vert = _vertBuf;
    final sharp = _sharpBuf;

    for (var y = 0; y < th; y++) {
      final rm1 = (y > 0 ? y - 1 : 0) * stride;
      final r0 = y * stride;
      final rp1 = (y + 1 < th ? y + 1 : th - 1) * stride;
      final dst = y * stride;

      for (var x = 0; x < tw; x++) {
        final xm1 = (x > 0 ? x - 1 : 0) * 4;
        final x0 = x * 4;
        final xp1 = (x + 1 < tw ? x + 1 : tw - 1) * 4;

        for (var c = 0; c < 4; c++) {
          final diag = vert[rm1 + xm1 + c] +
              vert[rm1 + xp1 + c] +
              vert[rp1 + xm1 + c] +
              vert[rp1 + xp1 + c];
          final axial = vert[rm1 + x0 + c] +
              vert[rp1 + x0 + c] +
              vert[r0 + xm1 + c] +
              vert[r0 + xp1 + c];
          final acc = vert[r0 + x0 + c] * 28 - (axial << 1) - diag;
          sharp[dst + x0 + c] = _clamp255((acc + 8) >> 4);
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
    var pos = 14;

    index.fillRange(0, 64, 0);

    var pr = 0, pg = 0, pb = 0, pa = 255;
    var prevPx = 0xff000000;
    var run = 0;
    final pixelCount = tw * th;

    for (var i = 0; i < pixelCount; i++) {
      final off = i * 4;
      final r = sharp[off];
      final g = sharp[off + 1];
      final b = sharp[off + 2];
      final a = sharp[off + 3];
      final px = (r | (g << 8) | (b << 16) | (a << 24)) & _u32;

      if (px == prevPx) {
        run++;
        if (run == 62 || i == pixelCount - 1) {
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
            final vr = (r - pr).toSigned(8);
            final vg = (g - pg).toSigned(8);
            final vb = (b - pb).toSigned(8);
            final vgR = (vr - vg).toSigned(8);
            final vgB = (vb - vg).toSigned(8);
            if (vr >= -2 &&
                vr <= 1 &&
                vg >= -2 &&
                vg <= 1 &&
                vb >= -2 &&
                vb <= 1) {
              out[pos++] =
                  0x40 | ((vr + 2) << 4) | ((vg + 2) << 2) | (vb + 2);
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

    for (var i = 0; i < 7; i++) {
      out[pos++] = 0;
    }
    out[pos++] = 1;
    return pos;
  }
}

void main() {
  dartKernels = createJSInteropWrapper(PhotoThumbnailKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
