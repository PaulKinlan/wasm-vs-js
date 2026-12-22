// media-image-decode-batch Dart WasmGC kernel — exact mirror of
// image_decode_batch.c. The batch is copied into a Dart list before timing
// (stage_image_decode_batch), as the linear-memory variants run on a copy in
// their memory.
//
// Decodes the packed batch of 25 binary images (PNG with CRC-32 + DEFLATE +
// Adler-32 + 5 scanline filters, QOI with 64-entry index, and JBLK 8x8 DPCM +
// ZigZag RLE + Q12 separable 2D IDCT + BT.601 YCbCr-to-RGBA) and returns the
// FNV-1a checksum over all decoded RGBA bytes.
//
// Dart ints are 64-bit signed, so all u32 wraparound ops and u8/i8/i16
// narrowings are performed explicitly.

import 'dart:js_interop';
import 'dart:typed_data';

const int _batchMagic = 0x31474d49;
const int _formatPng = 1;
const int _formatQoi = 2;
const int _formatJblk = 3;

const int _maxInputBytes = 2097152;
const int _maxIdatBytes = 73728;
const int _maxInflateBytes = 73728;
const int _maxRgbaBytes = 65536;
const int _u32 = 0xFFFFFFFF;

const List<int> _crc32Table = [
  0x00000000, 0x77073096, 0xee0e612c, 0x990951ba, 0x076dc419, 0x706af48f, 0xe963a535, 0x9e6495a3,
  0x0edb8832, 0x79dcb8a4, 0xe0d5e91e, 0x97d2d988, 0x09b64c2b, 0x7eb17cbd, 0xe7b82d07, 0x90bf1d91,
  0x1db71064, 0x6ab020f2, 0xf3b97148, 0x84be41de, 0x1adad47d, 0x6ddde4eb, 0xf4d4b551, 0x83d385c7,
  0x136c9856, 0x646ba8c0, 0xfd62f97a, 0x8a65c9ec, 0x14015c4f, 0x63066cd9, 0xfa0f3d63, 0x8d080df5,
  0x3b6e20c8, 0x4c69105e, 0xd56041e4, 0xa2677172, 0x3c03e4d1, 0x4b04d447, 0xd20d85fd, 0xa50ab56b,
  0x35b5a8fa, 0x42b2986c, 0xdbbbc9d6, 0xacbcf940, 0x32d86ce3, 0x45df5c75, 0xdcd60dcf, 0xabd13d59,
  0x26d930ac, 0x51de003a, 0xc8d75180, 0xbfd06116, 0x21b4f4b5, 0x56b3c423, 0xcfba9599, 0xb8bda50f,
  0x2802b89e, 0x5f058808, 0xc60cd9b2, 0xb10be924, 0x2f6f7c87, 0x58684c11, 0xc1611dab, 0xb6662d3d,
  0x76dc4190, 0x01db7106, 0x98d220bc, 0xefd5102a, 0x71b18589, 0x06b6b51f, 0x9fbfe4a5, 0xe8b8d433,
  0x7807c9a2, 0x0f00f934, 0x9609a88e, 0xe10e9818, 0x7f6a0dbb, 0x086d3d2d, 0x91646c97, 0xe6635c01,
  0x6b6b51f4, 0x1c6c6162, 0x856530d8, 0xf262004e, 0x6c0695ed, 0x1b01a57b, 0x8208f4c1, 0xf50fc457,
  0x65b0d9c6, 0x12b7e950, 0x8bbeb8ea, 0xfcb9887c, 0x62dd1ddf, 0x15da2d49, 0x8cd37cf3, 0xfbd44c65,
  0x4db26158, 0x3ab551ce, 0xa3bc0074, 0xd4bb30e2, 0x4adfa541, 0x3dd895d7, 0xa4d1c46d, 0xd3d6f4fb,
  0x4369e96a, 0x346ed9fc, 0xad678846, 0xda60b8d0, 0x44042d73, 0x33031de5, 0xaa0a4c5f, 0xdd0d7cc9,
  0x5005713c, 0x270241aa, 0xbe0b1010, 0xc90c2086, 0x5768b525, 0x206f85b3, 0xb966d409, 0xce61e49f,
  0x5edef90e, 0x29d9c998, 0xb0d09822, 0xc7d7a8b4, 0x59b33d17, 0x2eb40d81, 0xb7bd5c3b, 0xc0ba6cad,
  0xedb88320, 0x9abfb3b6, 0x03b6e20c, 0x74b1d29a, 0xead54739, 0x9dd277af, 0x04db2615, 0x73dc1683,
  0xe3630b12, 0x94643b84, 0x0d6d6a3e, 0x7a6a5aa8, 0xe40ecf0b, 0x9309ff9d, 0x0a00ae27, 0x7d079eb1,
  0xf00f9344, 0x8708a3d2, 0x1e01f268, 0x6906c2fe, 0xf762575d, 0x806567cb, 0x196c3671, 0x6e6b06e7,
  0xfed41b76, 0x89d32be0, 0x10da7a5a, 0x67dd4acc, 0xf9b9df6f, 0x8ebeeff9, 0x17b7be43, 0x60b08ed5,
  0xd6d6a3e8, 0xa1d1937e, 0x38d8c2c4, 0x4fdff252, 0xd1bb67f1, 0xa6bc5767, 0x3fb506dd, 0x48b2364b,
  0xd80d2bda, 0xaf0a1b4c, 0x36034af6, 0x41047a60, 0xdf60efc3, 0xa867df55, 0x316e8eef, 0x4669be79,
  0xcb61b38c, 0xbc66831a, 0x256fd2a0, 0x5268e236, 0xcc0c7795, 0xbb0b4703, 0x220216b9, 0x5505262f,
  0xc5ba3bbe, 0xb2bd0b28, 0x2bb45a92, 0x5cb36a04, 0xc2d7ffa7, 0xb5d0cf31, 0x2cd99e8b, 0x5bdeae1d,
  0x9b64c2b0, 0xec63f226, 0x756aa39c, 0x026d930a, 0x9c0906a9, 0xeb0e363f, 0x72076785, 0x05005713,
  0x95bf4a82, 0xe2b87a14, 0x7bb12bae, 0x0cb61b38, 0x92d28e9b, 0xe5d5be0d, 0x7cdcefb7, 0x0bdbdf21,
  0x86d3d2d4, 0xf1d4e242, 0x68ddb3f8, 0x1fda836e, 0x81be16cd, 0xf6b9265b, 0x6fb077e1, 0x18b74777,
  0x88085ae6, 0xff0f6a70, 0x66063bca, 0x11010b5c, 0x8f659eff, 0xf862ae69, 0x616bffd3, 0x166ccf45,
  0xa00ae278, 0xd70dd2ee, 0x4e048354, 0x3903b3c2, 0xa7672661, 0xd06016f7, 0x4969474d, 0x3e6e77db,
  0xaed16a4a, 0xd9d65adc, 0x40df0b66, 0x37d83bf0, 0xa9bcae53, 0xdebb9ec5, 0x47b2cf7f, 0x30b5ffe9,
  0xbdbdf21c, 0xcabac28a, 0x53b39330, 0x24b4a3a6, 0xbad03605, 0xcdd70693, 0x54de5729, 0x23d967bf,
  0xb3667a2e, 0xc4614ab8, 0x5d681b02, 0x2a6f2b94, 0xb40bbe37, 0xc30c8ea1, 0x5a05df1b, 0x2d02ef8d,
];

const List<int> _lenBase = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
  35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
];
const List<int> _lenExtra = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
  3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];
const List<int> _distBase = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
  257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289,
  16385, 24577,
];
const List<int> _distExtra = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
  7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
];
const List<int> _zigzag = [
  0, 1, 8, 16, 9, 2, 3, 10,
  17, 24, 32, 25, 18, 11, 4, 5,
  12, 19, 26, 33, 40, 48, 41, 34,
  27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36,
  29, 22, 15, 23, 30, 37, 44, 51,
  58, 59, 52, 45, 38, 31, 39, 46,
  53, 60, 61, 54, 47, 55, 62, 63,
];
const List<int> _cosQ12 = [
  1448, 1448, 1448, 1448, 1448, 1448, 1448, 1448,
  2009, 1703, 1138, 400, -400, -1138, -1703, -2009,
  1892, 784, -784, -1892, -1892, -784, 784, 1892,
  1703, -400, -2009, -1138, 1138, 2009, 400, -1703,
  1448, -1448, -1448, 1448, 1448, -1448, -1448, 1448,
  1138, -2009, 400, 1703, -1703, -400, 2009, -1138,
  784, -1892, 1892, -784, -784, 1892, -1892, 784,
  400, -1138, 1703, -2009, 2009, -1703, 1138, -400,
];

@JSExport()
class ImageDecodeBatchKernels {
  final Uint32List _crcTable = Uint32List.fromList(_crc32Table);
  final Int32List _cosTable = Int32List.fromList(_cosQ12);
  final Uint8List _zzTable = Uint8List.fromList(_zigzag);
  final Uint16List _lenBaseTable = Uint16List.fromList(_lenBase);
  final Uint8List _lenExtraTable = Uint8List.fromList(_lenExtra);
  final Uint16List _distBaseTable = Uint16List.fromList(_distBase);
  final Uint8List _distExtraTable = Uint8List.fromList(_distExtra);

  // The staged batch, and the length the caller gave for it.
  static Uint8List _input = Uint8List(0);
  static int _inputLen = 0;

  final Uint8List _idatBuf = Uint8List(_maxIdatBytes);
  final Uint8List _inflateBuf = Uint8List(_maxInflateBytes);
  final Uint8List _rgbaBuf = Uint8List(_maxRgbaBytes);

  // QOI running index
  final Uint8List _idxR = Uint8List(64);
  final Uint8List _idxG = Uint8List(64);
  final Uint8List _idxB = Uint8List(64);
  final Uint8List _idxA = Uint8List(64);

  // JBLK scratch
  final Int32List _idctTmp = Int32List(64);
  final Int32List _block = Int32List(64);
  final Int32List _prevDc = Int32List(3);
  final Uint8List _planeY = Uint8List(64);
  final Uint8List _planeCb = Uint8List(64);
  final Uint8List _planeCr = Uint8List(64);

  // Bitstream reader state for DEFLATE
  int _bitPos = 0;
  int _bitBuf = 0;
  int _bitCnt = 0;

  int _readU32Be(Uint8List buf, int off) =>
      ((buf[off] << 24) |
          (buf[off + 1] << 16) |
          (buf[off + 2] << 8) |
          buf[off + 3]) &
      _u32;

  int _readU32Le(Uint8List buf, int off) =>
      (buf[off] |
          (buf[off + 1] << 8) |
          (buf[off + 2] << 16) |
          (buf[off + 3] << 24)) &
      _u32;

  int _calcCrc32(Uint8List buf, int start, int len) {
    var crc = _u32;
    final end = start + len;
    final table = _crcTable;
    for (var i = start; i < end; i++) {
      crc = table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ _u32) & _u32;
  }

  int _calcAdler32(Uint8List buf, int len) {
    var s1 = 1;
    var s2 = 0;
    var i = 0;
    while (i < len) {
      var chunkEnd = i + 5552;
      if (chunkEnd > len) chunkEnd = len;
      while (i < chunkEnd) {
        s1 += buf[i++];
        s2 += s1;
      }
      s1 %= 65521;
      s2 %= 65521;
    }
    return ((s2 << 16) | s1) & _u32;
  }

  int _paethPredictor(int a, int b, int c) {
    final p = a + b - c;
    var pa = p - a;
    if (pa < 0) pa = -pa;
    var pb = p - b;
    if (pb < 0) pb = -pb;
    var pc = p - c;
    if (pc < 0) pc = -pc;
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
  }

  int _clamp255(int v) => v < 0 ? 0 : (v > 255 ? 255 : v);

  int _readBits(int n) {
    while (_bitCnt < n) {
      _bitBuf |= _idatBuf[_bitPos++] << _bitCnt;
      _bitCnt += 8;
    }
    final val = _bitBuf & ((1 << n) - 1);
    _bitBuf >>>= n;
    _bitCnt -= n;
    return val;
  }

  int _readBit() {
    if (_bitCnt == 0) {
      _bitBuf = _idatBuf[_bitPos++];
      _bitCnt = 8;
    }
    final b = _bitBuf & 1;
    _bitBuf >>>= 1;
    _bitCnt--;
    return b;
  }

  int _decodePng(
    Uint8List src,
    int baseOff,
    int byteLen,
    int expectedW,
    int expectedH,
  ) {
    if (byteLen < 33) return -1;
    if (src[baseOff] != 137 ||
        src[baseOff + 1] != 80 ||
        src[baseOff + 2] != 78 ||
        src[baseOff + 3] != 71 ||
        src[baseOff + 4] != 13 ||
        src[baseOff + 5] != 10 ||
        src[baseOff + 6] != 26 ||
        src[baseOff + 7] != 10) {
      return -2;
    }

    var cursor = baseOff + 8;
    final end = baseOff + byteLen;
    var idatLen = 0;
    var width = 0;
    var height = 0;
    var seenIhdr = false;
    var seenIend = false;

    while (cursor + 12 <= end) {
      final chunkLen = _readU32Be(src, cursor);
      final type = _readU32Be(src, cursor + 4);
      final dataOff = cursor + 8;
      if (dataOff + chunkLen + 4 > end) return -3;

      final expectedCrc = _readU32Be(src, dataOff + chunkLen);
      final actualCrc = _calcCrc32(src, cursor + 4, 4 + chunkLen);
      if (actualCrc != expectedCrc) return -4;

      if (type == 0x49484452) {
        if (chunkLen != 13) return -5;
        width = _readU32Be(src, dataOff);
        height = _readU32Be(src, dataOff + 4);
        if (width != expectedW ||
            height != expectedH ||
            src[dataOff + 8] != 8 ||
            src[dataOff + 9] != 6) {
          return -6;
        }
        seenIhdr = true;
      } else if (type == 0x49444154) {
        if (idatLen + chunkLen > _maxIdatBytes) return -7;
        _idatBuf.setRange(idatLen, idatLen + chunkLen, src, dataOff);
        idatLen += chunkLen;
      } else if (type == 0x49454e44) {
        seenIend = true;
        break;
      }
      cursor = dataOff + chunkLen + 4;
    }

    if (!seenIhdr || !seenIend || idatLen < 6) return -8;

    final cmf = _idatBuf[0];
    final flg = _idatBuf[1];
    if ((cmf & 0x0f) != 8 || ((cmf * 256 + flg) % 31) != 0) return -9;

    _bitPos = 2;
    final zEnd = idatLen - 4;
    _bitBuf = 0;
    _bitCnt = 0;
    var outPos = 0;
    final expectedRaw = height * (1 + width * 4);
    final inflate = _inflateBuf;

    var bfinal = 0;
    while (bfinal == 0) {
      bfinal = _readBits(1);
      final btype = _readBits(2);
      if (btype == 0) {
        _bitPos -= (_bitCnt >> 3);
        _bitBuf = 0;
        _bitCnt = 0;
        if (_bitPos + 4 > zEnd) return -10;
        final len = _idatBuf[_bitPos] | (_idatBuf[_bitPos + 1] << 8);
        final nlen = _idatBuf[_bitPos + 2] | (_idatBuf[_bitPos + 3] << 8);
        _bitPos += 4;
        if (((len ^ nlen) & 0xffff) != 0xffff) return -11;
        if (_bitPos + len > zEnd || outPos + len > _maxInflateBytes) return -12;
        for (var k = 0; k < len; k++) {
          inflate[outPos++] = _idatBuf[_bitPos++];
        }
      } else if (btype == 1) {
        for (;;) {
          var v = 0;
          for (var b = 0; b < 7; b++) {
            v = (v << 1) | _readBit();
          }
          int sym;
          if (v <= 23) {
            sym = 256 + v;
          } else {
            v = (v << 1) | _readBit();
            if (v <= 191) {
              sym = v - 48;
            } else if (v <= 199) {
              sym = 280 + (v - 192);
            } else {
              v = (v << 1) | _readBit();
              sym = 144 + (v - 400);
            }
          }
          if (sym < 256) {
            inflate[outPos++] = sym;
          } else if (sym == 256) {
            break;
          } else {
            final lc = sym - 257;
            var length = _lenBaseTable[lc];
            final lex = _lenExtraTable[lc];
            if (lex > 0) length += _readBits(lex);
            var dc = 0;
            for (var b = 0; b < 5; b++) {
              dc = (dc << 1) | _readBit();
            }
            var dist = _distBaseTable[dc];
            final dex = _distExtraTable[dc];
            if (dex > 0) dist += _readBits(dex);
            for (var k = 0; k < length; k++) {
              inflate[outPos] = inflate[outPos - dist];
              outPos++;
            }
          }
        }
      } else {
        return -13;
      }
    }

    if (outPos != expectedRaw) return -14;
    final expectedAdler = _readU32Be(_idatBuf, idatLen - 4);
    if (_calcAdler32(inflate, outPos) != expectedAdler) return -15;

    final outRgba = _rgbaBuf;
    final stride = width * 4;
    for (var y = 0; y < height; y++) {
      final rawRow = y * (1 + stride);
      final filterType = inflate[rawRow];
      final outRow = y * stride;
      final prevRow = (y - 1) * stride;

      if (filterType == 0) {
        for (var x = 0; x < stride; x++) {
          outRgba[outRow + x] = inflate[rawRow + 1 + x];
        }
      } else if (filterType == 1) {
        for (var x = 0; x < stride; x++) {
          final a = x >= 4 ? outRgba[outRow + x - 4] : 0;
          outRgba[outRow + x] = inflate[rawRow + 1 + x] + a;
        }
      } else if (filterType == 2) {
        for (var x = 0; x < stride; x++) {
          final b = y > 0 ? outRgba[prevRow + x] : 0;
          outRgba[outRow + x] = inflate[rawRow + 1 + x] + b;
        }
      } else if (filterType == 3) {
        for (var x = 0; x < stride; x++) {
          final a = x >= 4 ? outRgba[outRow + x - 4] : 0;
          final b = y > 0 ? outRgba[prevRow + x] : 0;
          outRgba[outRow + x] = inflate[rawRow + 1 + x] + ((a + b) >> 1);
        }
      } else if (filterType == 4) {
        for (var x = 0; x < stride; x++) {
          final a = x >= 4 ? outRgba[outRow + x - 4] : 0;
          final b = y > 0 ? outRgba[prevRow + x] : 0;
          final c = (x >= 4 && y > 0) ? outRgba[prevRow + x - 4] : 0;
          outRgba[outRow + x] =
              inflate[rawRow + 1 + x] + _paethPredictor(a, b, c);
        }
      } else {
        return -16;
      }
    }
    return 0;
  }

  int _decodeQoi(
    Uint8List src,
    int baseOff,
    int byteLen,
    int expectedW,
    int expectedH,
  ) {
    if (byteLen < 22) return -1;
    if (src[baseOff] != 0x71 ||
        src[baseOff + 1] != 0x6f ||
        src[baseOff + 2] != 0x69 ||
        src[baseOff + 3] != 0x66) {
      return -2;
    }
    final width = _readU32Be(src, baseOff + 4);
    final height = _readU32Be(src, baseOff + 8);
    if (width != expectedW || height != expectedH) return -3;

    _idxR.fillRange(0, 64, 0);
    _idxG.fillRange(0, 64, 0);
    _idxB.fillRange(0, 64, 0);
    _idxA.fillRange(0, 64, 0);

    var r = 0, g = 0, b = 0, a = 255;
    var run = 0;
    var p = baseOff + 14;
    final end = baseOff + byteLen - 8;
    final pixelCount = width * height;
    final outRgba = _rgbaBuf;

    for (var i = 0; i < pixelCount; i++) {
      if (run > 0) {
        run--;
      } else if (p < end) {
        final b1 = src[p++];
        if (b1 == 0xfe) {
          r = src[p++];
          g = src[p++];
          b = src[p++];
        } else if (b1 == 0xff) {
          r = src[p++];
          g = src[p++];
          b = src[p++];
          a = src[p++];
        } else {
          final tag = b1 & 0xc0;
          if (tag == 0x00) {
            r = _idxR[b1];
            g = _idxG[b1];
            b = _idxB[b1];
            a = _idxA[b1];
          } else if (tag == 0x40) {
            r = (r + ((b1 >> 4) & 3) - 2) & 0xff;
            g = (g + ((b1 >> 2) & 3) - 2) & 0xff;
            b = (b + (b1 & 3) - 2) & 0xff;
          } else if (tag == 0x80) {
            final b2 = src[p++];
            final vg = (b1 & 0x3f) - 32;
            r = (r + vg - 8 + ((b2 >> 4) & 0x0f)) & 0xff;
            g = (g + vg) & 0xff;
            b = (b + vg - 8 + (b2 & 0x0f)) & 0xff;
          } else {
            run = b1 & 0x3f;
          }
        }
        final idx = (r * 3 + g * 5 + b * 7 + a * 11) & 63;
        _idxR[idx] = r;
        _idxG[idx] = g;
        _idxB[idx] = b;
        _idxA[idx] = a;
      }
      final off = i * 4;
      outRgba[off] = r;
      outRgba[off + 1] = g;
      outRgba[off + 2] = b;
      outRgba[off + 3] = a;
    }
    return 0;
  }

  void _idct8x8ToPlane(Int32List block, Uint8List outPlane) {
    final tmp = _idctTmp;
    final cos = _cosTable;
    for (var y = 0; y < 8; y++) {
      final rOff = y * 8;
      for (var x = 0; x < 8; x++) {
        var sum = 0;
        for (var u = 0; u < 8; u++) {
          sum += block[rOff + u] * cos[u * 8 + x];
        }
        tmp[rOff + x] = (sum + 2048) >> 12;
      }
    }
    for (var x = 0; x < 8; x++) {
      for (var y = 0; y < 8; y++) {
        var sum = 0;
        for (var v = 0; v < 8; v++) {
          sum += tmp[v * 8 + x] * cos[v * 8 + y];
        }
        final val = ((sum + 2048) >> 12) + 128;
        outPlane[y * 8 + x] = _clamp255(val);
      }
    }
  }

  int _decodeJblk(
    Uint8List src,
    int baseOff,
    int byteLen,
    int expectedW,
    int expectedH,
  ) {
    if (byteLen < 136) return -1;
    if (src[baseOff] != 0x4a ||
        src[baseOff + 1] != 0x42 ||
        src[baseOff + 2] != 0x4c ||
        src[baseOff + 3] != 0x4b) {
      return -2;
    }
    final width = src[baseOff + 4] | (src[baseOff + 5] << 8);
    final height = src[baseOff + 6] | (src[baseOff + 7] << 8);
    if (width != expectedW || height != expectedH) return -3;

    final qtYOff = baseOff + 8;
    final qtCOff = baseOff + 72;
    var pos = baseOff + 136;
    final end = baseOff + byteLen;
    final bw = width >> 3;
    final bh = height >> 3;

    _prevDc[0] = 0;
    _prevDc[1] = 0;
    _prevDc[2] = 0;

    final block = _block;
    final planeY = _planeY;
    final planeCb = _planeCb;
    final planeCr = _planeCr;
    final outRgba = _rgbaBuf;
    final zz = _zzTable;

    for (var by = 0; by < bh; by++) {
      for (var bx = 0; bx < bw; bx++) {
        for (var p = 0; p < 3; p++) {
          block.fillRange(0, 64, 0);
          if (pos + 2 > end) return -4;
          final dcDelta = (src[pos] | (src[pos + 1] << 8)).toSigned(16);
          pos += 2;

          _prevDc[p] += dcDelta;
          final qtOff = p == 0 ? qtYOff : qtCOff;
          block[0] = _prevDc[p] * src[qtOff];

          var k = 1;
          while (k < 64) {
            if (pos >= end) return -5;
            final tag = src[pos++];
            if (tag == 0x00) break;
            if (tag == 0xf0) {
              k += 16;
              continue;
            }
            final run = (tag >> 4) & 0x0f;
            final vlen = tag & 0x0f;
            k += run;
            if (k >= 64) return -6;
            int coeff;
            if (vlen == 1) {
              coeff = src[pos++].toSigned(8);
            } else {
              coeff = (src[pos] | (src[pos + 1] << 8)).toSigned(16);
              pos += 2;
            }
            final idx = zz[k];
            block[idx] = coeff * src[qtOff + idx];
            k++;
          }

          final plane = p == 0 ? planeY : (p == 1 ? planeCb : planeCr);
          _idct8x8ToPlane(block, plane);
        }

        for (var y = 0; y < 8; y++) {
          final dstRow = ((by * 8 + y) * width + bx * 8) * 4;
          final pRow = y * 8;
          for (var x = 0; x < 8; x++) {
            final yv = planeY[pRow + x];
            final cb = planeCb[pRow + x] - 128;
            final cr = planeCr[pRow + x] - 128;
            final r = yv + ((1436 * cr + 512) >> 10);
            final g = yv - ((352 * cb + 731 * cr + 512) >> 10);
            final b = yv + ((1815 * cb + 512) >> 10);
            final o = dstRow + x * 4;
            outRgba[o] = _clamp255(r);
            outRgba[o + 1] = _clamp255(g);
            outRgba[o + 2] = _clamp255(b);
            outRgba[o + 3] = 255;
          }
        }
      }
    }
    return 0;
  }

  /// Copies the batch into a Dart list and remembers its length. The harness
  /// calls this once, before timing, the way it writes the batch into a
  /// linear-memory module. A length the input buffer of image_decode_batch.c
  /// could not hold is remembered but stages no bytes; the kernel rejects
  /// that length.
  @JSExport('stage_image_decode_batch')
  void stageImageDecodeBatch(JSUint8Array inputJs, int inputLen) {
    final n = (inputLen < 0 || inputLen > _maxInputBytes) ? 0 : inputLen;
    _input = Uint8List(n)..setRange(0, n, inputJs.toDart);
    _inputLen = inputLen;
  }

  /// The timed kernel: decodes the staged batch. The kernel does not modify
  /// its input, so nothing is restored.
  @JSExport('image_decode_batch_staged')
  int imageDecodeBatchStaged() {
    final src = _input;
    final inputLen = _inputLen;
    if (inputLen < 8 || inputLen > _maxInputBytes) return 0;

    if (_readU32Le(src, 0) != _batchMagic) return 0;
    final count = _readU32Le(src, 4);
    if (8 + count * 20 > inputLen) return 0;

    var rgbaHash = 0x811c9dc5;
    final rgba = _rgbaBuf;

    for (var i = 0; i < count; i++) {
      final base = 8 + i * 20;
      final formatId = _readU32Le(src, base);
      final offset = _readU32Le(src, base + 4);
      final byteLen = _readU32Le(src, base + 8);
      final width = _readU32Le(src, base + 12);
      final height = _readU32Le(src, base + 16);

      if (offset + byteLen > inputLen) return 0;
      final rgbaBytes = width * height * 4;
      if (rgbaBytes > _maxRgbaBytes) return 0;

      var status = -1;
      if (formatId == _formatPng) {
        status = _decodePng(src, offset, byteLen, width, height);
      } else if (formatId == _formatQoi) {
        status = _decodeQoi(src, offset, byteLen, width, height);
      } else if (formatId == _formatJblk) {
        status = _decodeJblk(src, offset, byteLen, width, height);
      }
      if (status != 0) return 0;

      for (var k = 0; k < rgbaBytes; k++) {
        rgbaHash = ((rgbaHash ^ rgba[k]) * 0x01000193) & _u32;
      }
    }

    return rgbaHash;
  }

  /// Stages and decodes in one call, for callers that pass the batch along.
  @JSExport('image_decode_batch')
  int image_decode_batch(JSUint8Array inputJs, int inputLen) {
    stageImageDecodeBatch(inputJs, inputLen);
    return imageDecodeBatchStaged();
  }
}

void main() {
  dartKernels = createJSInteropWrapper(ImageDecodeBatchKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
