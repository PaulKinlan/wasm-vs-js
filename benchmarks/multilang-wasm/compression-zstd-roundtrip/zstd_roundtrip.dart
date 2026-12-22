// compression-zstd-roundtrip Dart WasmGC kernel — exact mirror of zstd_roundtrip.c.
//
// Compresses a 256 KiB web-IDE snapshot into the frozen Zstd-framed LZ77
// format (with xxHash32 content checksum), decompresses it, verifies exact
// byte-for-byte round-trip equality, and returns `comp_hash ^ rest_hash`
// (oracle: 0x5407d0ad).
//
// The kernel runs on a Dart Uint8List the input was copied into before timing
// (stage_zstd_roundtrip), as the linear-memory variants run on a copy in
// their memory; the harness then times zstd_roundtrip_staged.

import 'dart:js_interop';
import 'dart:typed_data';

const int _maxInput = 262144;
const int _maxCompressed = _maxInput + 4096;
const int _maxBlockSize = 131072;
const int _maxSeqBuf = 196608;
const int _hashBits = 14;
const int _hashSize = 1 << _hashBits;
const int _hashEmpty = 0xFFFFFFFF;
const int _maxOffset = 65535;
const int _zstdMagic = 0xFD2FB528;
const int _frameHeaderDesc = 0xA4;
const int _u32 = 0xFFFFFFFF;

@JSExport()
class ZstdRoundtripKernels {
  // The staged input, and the lists the kernel writes.
  static Uint8List _input = Uint8List(0);
  static int _inputLen = 0;
  static Uint8List _outputBuf = Uint8List(0);
  static Uint8List _compressedBuf = Uint8List(0);
  static Uint8List _litBuf = Uint8List(0);
  static Uint8List _seqBuf = Uint8List(0);
  static Uint32List _hashTable = Uint32List(0);

  static int _restoredLen = 0;

  /// Copies the input into a Dart list, remembers its length and allocates
  /// the output and scratch lists. The harness calls this once, before
  /// timing, the way it writes the input into a linear-memory module, whose
  /// output and scratch regions are laid out in its memory.
  @JSExport('stage_zstd_roundtrip')
  void stageZstdRoundtrip(JSUint8Array inputJs, int inputLen) {
    final n = (inputLen > 0 && inputLen <= _maxInput) ? inputLen : 0;
    _input = Uint8List(n)..setRange(0, n, inputJs.toDart);
    _inputLen = inputLen;
    _outputBuf = Uint8List(_maxInput);
    _compressedBuf = Uint8List(_maxCompressed);
    _litBuf = Uint8List(_maxBlockSize);
    _seqBuf = Uint8List(_maxSeqBuf);
    _hashTable = Uint32List(_hashSize);
  }

  /// The timed kernel: round-trips the staged input. The kernel does not
  /// modify its input, so nothing is restored.
  @JSExport('zstd_roundtrip_staged')
  int zstdRoundtripStaged() {
    final input = _input;
    final inputLen = _inputLen;
    final outputBuf = _outputBuf;
    final compressedBuf = _compressedBuf;
    final litBuf = _litBuf;
    final seqBuf = _seqBuf;
    final hashTable = _hashTable;
    if (inputLen < 0 || inputLen > _maxInput) return 0;

    final compLen = _compressFrame(
      input,
      inputLen,
      compressedBuf,
      litBuf,
      seqBuf,
      hashTable,
    );
    _restoredLen = 0;
    if (!_decompressFrame(compLen, compressedBuf, outputBuf)) return 0;
    if (_restoredLen != inputLen) return 0;

    for (var i = 0; i < inputLen; i++) {
      if (outputBuf[i] != input[i]) return 0;
    }

    final compHash = _fnv1a32(compressedBuf, compLen);
    final restHash = _fnv1a32(outputBuf, _restoredLen);
    return (compHash ^ restHash) & _u32;
  }

  /// Stages and round-trips in one call, for callers that pass the input
  /// along.
  @JSExport('zstd_roundtrip')
  int zstdRoundtrip(JSUint8Array inputJs, int inputLen) {
    stageZstdRoundtrip(inputJs, inputLen);
    return zstdRoundtripStaged();
  }

  // The helpers below take their lists as parameters and are static, not
  // instance methods of the exported class.
  static int _readU32Le(Uint8List buf, int pos) =>
      (buf[pos] |
          (buf[pos + 1] << 8) |
          (buf[pos + 2] << 16) |
          (buf[pos + 3] << 24)) &
      _u32;

  static void _writeU32Le(Uint8List buf, int pos, int v) {
    buf[pos] = v & 0xFF;
    buf[pos + 1] = (v >>> 8) & 0xFF;
    buf[pos + 2] = (v >>> 16) & 0xFF;
    buf[pos + 3] = (v >>> 24) & 0xFF;
  }

  static int _rotl32(int x, int r) {
    final u = x & _u32;
    return (((u << r) & _u32) | (u >>> (32 - r))) & _u32;
  }

  static int _xxhash32(Uint8List buf, int len) {
    const p1 = 0x9E3779B1;
    const p2 = 0x85EBCA77;
    const p3 = 0xC2B2AE3D;
    const p4 = 0x27D4EB2F;
    const p5 = 0x165667B1;

    int h;
    var p = 0;

    if (len >= 16) {
      var v1 = (p1 + p2) & _u32;
      var v2 = p2;
      var v3 = 0;
      var v4 = (0 - p1) & _u32;
      final limit = len - 16;
      while (p <= limit) {
        v1 = (_rotl32((v1 + ((_readU32Le(buf, p) * p2) & _u32)) & _u32, 13) * p1) & _u32;
        p += 4;
        v2 = (_rotl32((v2 + ((_readU32Le(buf, p) * p2) & _u32)) & _u32, 13) * p1) & _u32;
        p += 4;
        v3 = (_rotl32((v3 + ((_readU32Le(buf, p) * p2) & _u32)) & _u32, 13) * p1) & _u32;
        p += 4;
        v4 = (_rotl32((v4 + ((_readU32Le(buf, p) * p2) & _u32)) & _u32, 13) * p1) & _u32;
        p += 4;
      }
      h = (_rotl32(v1, 1) + _rotl32(v2, 7) + _rotl32(v3, 12) + _rotl32(v4, 18)) & _u32;
    } else {
      h = p5;
    }

    h = (h + len) & _u32;

    while (p + 4 <= len) {
      h = (_rotl32((h + ((_readU32Le(buf, p) * p3) & _u32)) & _u32, 17) * p4) & _u32;
      p += 4;
    }

    while (p < len) {
      h = (_rotl32((h + ((buf[p] * p5) & _u32)) & _u32, 11) * p1) & _u32;
      p += 1;
    }

    h = (h ^ (h >>> 15)) & _u32;
    h = (h * p2) & _u32;
    h = (h ^ (h >>> 13)) & _u32;
    h = (h * p3) & _u32;
    h = (h ^ (h >>> 16)) & _u32;
    return h;
  }

  static int _fnv1a32(Uint8List buf, int len) {
    var h = 2166136261;
    for (var i = 0; i < len; i++) {
      h = ((h ^ buf[i]) * 16777619) & _u32;
    }
    return h;
  }

  static int _hash4(Uint8List src, int pos) =>
      ((_readU32Le(src, pos) * 2654435761) & _u32) >>> (32 - _hashBits);

  static int _writeVarint(Uint8List dst, int pos, int v) {
    while (v >= 128) {
      dst[pos++] = (v & 0x7F) | 0x80;
      v >>>= 7;
    }
    dst[pos++] = v & 0x7F;
    return pos;
  }

  static void _copyBytes(
    Uint8List dst,
    int dstOff,
    Uint8List src,
    int srcOff,
    int n,
  ) {
    for (var i = 0; i < n; i++) {
      dst[dstOff + i] = src[srcOff + i];
    }
  }

  static int _compressFrame(
    Uint8List srcAll,
    int inputLen,
    Uint8List compressedBuf,
    Uint8List litBuf,
    Uint8List seqBuf,
    Uint32List hashTable,
  ) {
    _writeU32Le(compressedBuf, 0, _zstdMagic);
    compressedBuf[4] = _frameHeaderDesc;
    _writeU32Le(compressedBuf, 5, inputLen);
    var cpos = 9;

    var blockStart = 0;
    do {
      final remAll = inputLen - blockStart;
      final blockLen = remAll > _maxBlockSize ? _maxBlockSize : remAll;
      final lastBlock = (blockStart + blockLen == inputLen) ? 1 : 0;

      var isRle = blockLen > 0;
      if (isRle) {
        final b0 = srcAll[blockStart];
        for (var i = 1; i < blockLen; i++) {
          if (srcAll[blockStart + i] != b0) {
            isRle = false;
            break;
          }
        }
      }

      if (isRle) {
        final bh = lastBlock | (1 << 1) | (blockLen << 3);
        compressedBuf[cpos++] = bh & 0xFF;
        compressedBuf[cpos++] = (bh >>> 8) & 0xFF;
        compressedBuf[cpos++] = (bh >>> 16) & 0xFF;
        compressedBuf[cpos++] = srcAll[blockStart];
      } else {
        for (var i = 0; i < _hashSize; i++) {
          hashTable[i] = _hashEmpty;
        }

        var rep0 = 1;
        var rep1 = 4;
        var litLen = 0;
        var seqBytes = 0;
        var seqCount = 0;
        var anchor = 0;
        var p = 0;

        while (p + 4 <= blockLen) {
          final h = _hash4(srcAll, blockStart + p);
          final cand = hashTable[h];
          hashTable[h] = p;

          if (cand != _hashEmpty &&
              p > cand &&
              (p - cand) <= _maxOffset &&
              srcAll[blockStart + cand] == srcAll[blockStart + p] &&
              srcAll[blockStart + cand + 1] == srcAll[blockStart + p + 1] &&
              srcAll[blockStart + cand + 2] == srcAll[blockStart + p + 2] &&
              srcAll[blockStart + cand + 3] == srcAll[blockStart + p + 3]) {
            final offset = p - cand;
            var ml = 4;
            while (p + ml < blockLen &&
                srcAll[blockStart + cand + ml] == srcAll[blockStart + p + ml]) {
              ml++;
            }

            final ll = p - anchor;
            _copyBytes(litBuf, litLen, srcAll, blockStart + anchor, ll);
            litLen += ll;

            final llCode = ll < 7 ? ll : 7;
            final mlBase = ml - 4;
            final mlCode = mlBase < 7 ? mlBase : 7;
            int ofMode;
            if (offset == rep0) {
              ofMode = 0;
            } else if (offset == rep1) {
              ofMode = 1;
              rep1 = rep0;
              rep0 = offset;
            } else if (offset <= 255) {
              ofMode = 2;
              rep1 = rep0;
              rep0 = offset;
            } else {
              ofMode = 3;
              rep1 = rep0;
              rep0 = offset;
            }

            seqBuf[seqBytes++] = (llCode << 5) | (mlCode << 2) | ofMode;
            if (llCode == 7) {
              seqBytes = _writeVarint(seqBuf, seqBytes, ll - 7);
            }
            if (mlCode == 7) {
              seqBytes = _writeVarint(seqBuf, seqBytes, mlBase - 7);
            }
            if (ofMode == 2) {
              seqBuf[seqBytes++] = offset & 0xFF;
            } else if (ofMode == 3) {
              seqBuf[seqBytes++] = offset & 0xFF;
              seqBuf[seqBytes++] = (offset >>> 8) & 0xFF;
            }

            seqCount++;
            if (p + 5 <= blockLen) {
              hashTable[_hash4(srcAll, blockStart + p + 1)] = p + 1;
            }
            p += ml;
            anchor = p;
          } else {
            p++;
          }
        }

        final remLit = blockLen - anchor;
        _copyBytes(litBuf, litLen, srcAll, blockStart + anchor, remLit);
        litLen += remLit;

        final payloadLen = 8 + litLen + seqBytes;
        if (payloadLen < blockLen) {
          final bh = lastBlock | (2 << 1) | (payloadLen << 3);
          compressedBuf[cpos++] = bh & 0xFF;
          compressedBuf[cpos++] = (bh >>> 8) & 0xFF;
          compressedBuf[cpos++] = (bh >>> 16) & 0xFF;
          _writeU32Le(compressedBuf, cpos, litLen);
          cpos += 4;
          _writeU32Le(compressedBuf, cpos, seqCount);
          cpos += 4;
          _copyBytes(compressedBuf, cpos, litBuf, 0, litLen);
          cpos += litLen;
          _copyBytes(compressedBuf, cpos, seqBuf, 0, seqBytes);
          cpos += seqBytes;
        } else {
          final bh = lastBlock | (blockLen << 3);
          compressedBuf[cpos++] = bh & 0xFF;
          compressedBuf[cpos++] = (bh >>> 8) & 0xFF;
          compressedBuf[cpos++] = (bh >>> 16) & 0xFF;
          _copyBytes(compressedBuf, cpos, srcAll, blockStart, blockLen);
          cpos += blockLen;
        }
      }

      blockStart += blockLen;
    } while (blockStart < inputLen);

    final checksum = _xxhash32(srcAll, inputLen);
    _writeU32Le(compressedBuf, cpos, checksum);
    cpos += 4;
    return cpos;
  }

  static bool _decompressFrame(
    int compLen,
    Uint8List compressedBuf,
    Uint8List outputBuf,
  ) {
    if (compLen < 13) return false;
    if (_readU32Le(compressedBuf, 0) != _zstdMagic) return false;
    if (compressedBuf[4] != _frameHeaderDesc) return false;
    final expectedSize = _readU32Le(compressedBuf, 5);
    if (expectedSize > _maxInput) return false;

    final bodyEnd = compLen - 4;
    var cpos = 9;
    var opos = 0;
    var lastBlock = 0;

    while (lastBlock == 0) {
      if (cpos + 3 > bodyEnd) return false;
      final bh = compressedBuf[cpos] |
          (compressedBuf[cpos + 1] << 8) |
          (compressedBuf[cpos + 2] << 16);
      cpos += 3;

      lastBlock = bh & 1;
      final blockType = (bh >>> 1) & 3;
      final blockSize = bh >>> 3;

      if (blockType == 0) {
        if (cpos + blockSize > bodyEnd || opos + blockSize > expectedSize) {
          return false;
        }
        _copyBytes(outputBuf, opos, compressedBuf, cpos, blockSize);
        cpos += blockSize;
        opos += blockSize;
      } else if (blockType == 1) {
        if (cpos + 1 > bodyEnd || opos + blockSize > expectedSize) {
          return false;
        }
        final val = compressedBuf[cpos++];
        for (var i = 0; i < blockSize; i++) {
          outputBuf[opos + i] = val;
        }
        opos += blockSize;
      } else if (blockType == 2) {
        if (blockSize < 8 || cpos + blockSize > bodyEnd) return false;
        final blockEnd = cpos + blockSize;
        final litLen = _readU32Le(compressedBuf, cpos);
        cpos += 4;
        final seqCount = _readU32Le(compressedBuf, cpos);
        cpos += 4;
        final litStart = cpos;
        if (litStart + litLen > blockEnd) return false;
        var litPos = 0;
        var seqPos = litStart + litLen;
        var rep0 = 1;
        var rep1 = 4;
        final blockOutStart = opos;

        for (var s = 0; s < seqCount; s++) {
          if (seqPos >= blockEnd) return false;
          final tag = compressedBuf[seqPos++];
          var ll = (tag >>> 5) & 7;
          final mlCode = (tag >>> 2) & 7;
          final ofMode = tag & 3;

          if (ll == 7) {
            var extra = 0;
            var shift = 0;
            for (;;) {
              if (seqPos >= blockEnd) return false;
              final b = compressedBuf[seqPos++];
              extra = (extra | (((b & 0x7F) << shift) & _u32)) & _u32;
              if ((b & 0x80) == 0) break;
              shift += 7;
            }
            ll = 7 + extra;
          }

          var ml = mlCode + 4;
          if (mlCode == 7) {
            var extra = 0;
            var shift = 0;
            for (;;) {
              if (seqPos >= blockEnd) return false;
              final b = compressedBuf[seqPos++];
              extra = (extra | (((b & 0x7F) << shift) & _u32)) & _u32;
              if ((b & 0x80) == 0) break;
              shift += 7;
            }
            ml = 11 + extra;
          }

          int offset;
          if (ofMode == 0) {
            offset = rep0;
          } else if (ofMode == 1) {
            offset = rep1;
            rep1 = rep0;
            rep0 = offset;
          } else if (ofMode == 2) {
            if (seqPos >= blockEnd) return false;
            offset = compressedBuf[seqPos++];
            rep1 = rep0;
            rep0 = offset;
          } else {
            if (seqPos + 2 > blockEnd) return false;
            offset = compressedBuf[seqPos] | (compressedBuf[seqPos + 1] << 8);
            seqPos += 2;
            rep1 = rep0;
            rep0 = offset;
          }

          if (litPos + ll > litLen || opos + ll + ml > expectedSize) {
            return false;
          }
          _copyBytes(outputBuf, opos, compressedBuf, litStart + litPos, ll);
          litPos += ll;
          opos += ll;

          if (offset == 0 || offset > opos - blockOutStart) return false;
          final matchSrc = opos - offset;
          for (var k = 0; k < ml; k++) {
            outputBuf[opos + k] = outputBuf[matchSrc + k];
          }
          opos += ml;
        }

        final remLit = litLen - litPos;
        if (opos + remLit > expectedSize) return false;
        _copyBytes(outputBuf, opos, compressedBuf, litStart + litPos, remLit);
        opos += remLit;

        if (seqPos != blockEnd) return false;
        cpos = blockEnd;
      } else {
        return false;
      }
    }

    if (opos != expectedSize || cpos != bodyEnd) return false;
    final storedXxh = _readU32Le(compressedBuf, bodyEnd);
    final calcXxh = _xxhash32(outputBuf, opos);
    if (calcXxh != storedXxh) return false;

    _restoredLen = opos;
    return true;
  }
}

void main() {
  dartKernels = createJSInteropWrapper(ZstdRoundtripKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
