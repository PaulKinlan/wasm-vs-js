// archive-zip-workspace-v1 Dart WasmGC kernel — exact mirror of zip_kernel.c.
//
// Builds a 1,000-entry fixed-Huffman DEFLATE ZIP archive in memory, parses the
// EOCD and central directory, generates the listing buffer, inflates the 4
// selected entries (< 1,000), and computes FNV-1a digests over the archive and
// extracted buffers. All 17 u32 counters/digests are written to a Dart
// Uint32List allocated before timing (stage_zip_build), as the linear-memory
// variants write them into their memory (zip_kernel.c's RES_OFFSET layout);
// the harness times zip_build_staged and reads the counters back with
// read_zip_build_out.

import 'dart:js_interop';
import 'dart:typed_data';

const int _boundedEntryCount = 1000;
const int _utf8Flag = 0x0800;
const int _unixMode = 0x81a4; // octal 0100644
const int _u32 = 0xFFFFFFFF;
const int _archiveCap = 1048576;
const int _extractCap = 1048576;
const int _listingCap = 1048576;

const List<int> _selected = <int>[
  0, 1, 17, 997, 2048, 4096, 7001, 8191, 9998, 9999,
];

const List<int> _lengthBase = <int>[
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
  35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
];

const List<int> _lengthExtra = <int>[
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
  3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];

const List<int> _distBase = <int>[
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
  257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
];

const List<int> _distExtra = <int>[
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
  7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
];

final List<Uint8List> _bases = <Uint8List>[
  Uint8List.fromList('src'.codeUnits),
  Uint8List.fromList('data'.codeUnits),
  Uint8List.fromList('assets'.codeUnits),
  Uint8List.fromList('docs'.codeUnits),
];

final List<Uint8List> _stems = <Uint8List>[
  Uint8List.fromList('module'.codeUnits),
  Uint8List.fromList('event'.codeUnits),
  Uint8List.fromList('blob'.codeUnits),
  Uint8List.fromList('note'.codeUnits),
];

final List<Uint8List> _exts = <Uint8List>[
  Uint8List.fromList('ts'.codeUnits),
  Uint8List.fromList('json'.codeUnits),
  Uint8List.fromList('bin'.codeUnits),
  Uint8List.fromList('md'.codeUnits),
];

final Uint8List _cafePrefix = Uint8List.fromList('/caf'.codeUnits);

final List<Uint8List> _templates = <Uint8List>[
  Uint8List.fromList('export const value = '.codeUnits),
  Uint8List.fromList('{"event":"workspace","value":'.codeUnits),
  Uint8List(0),
  Uint8List.fromList('# Workspace note '.codeUnits),
];

@JSExport()
class ZipWorkspaceKernels {
  final Uint8List _archiveBytes = Uint8List(_archiveCap);
  final Uint8List _extractedBytes = Uint8List(_extractCap);
  final Uint8List _listingBytes = Uint8List(_listingCap);

  final Uint32List _localOffsets = Uint32List(_boundedEntryCount);
  final Uint32List _crcs = Uint32List(_boundedEntryCount);
  final Uint32List _compressedSizes = Uint32List(_boundedEntryCount);
  final Uint32List _plainSizes = Uint32List(_boundedEntryCount);
  final Uint16List _nameSizes = Uint16List(_boundedEntryCount);

  final Uint8List _name = Uint8List(64);
  final Uint8List _plain = Uint8List(192);
  final Uint8List _compressed = Uint8List(256);
  final Uint8List _expectedName = Uint8List(64);

  // Scratch fields for fixed_code, BitWriter, BitReader, and append cursor.
  int _fcCode = 0;
  int _fcWidth = 0;

  int _bwAt = 0;
  int _bwAcc = 0;
  int _bwBits = 0;
  bool _bwOk = true;

  int _brAt = 0;
  int _brAcc = 0;
  int _brBits = 0;
  bool _brOk = true;

  int _literalTotal = 0;
  int _matchTotal = 0;
  int _matchedTotal = 0;

  void _set16(Uint8List buf, int off, int v) {
    buf[off] = v & 0xff;
    buf[off + 1] = (v >>> 8) & 0xff;
  }

  void _set32(Uint8List buf, int off, int v) {
    buf[off] = v & 0xff;
    buf[off + 1] = (v >>> 8) & 0xff;
    buf[off + 2] = (v >>> 16) & 0xff;
    buf[off + 3] = (v >>> 24) & 0xff;
  }

  int _get16(Uint8List buf, int off) => buf[off] | (buf[off + 1] << 8);

  int _get32(Uint8List buf, int off) =>
      (buf[off] |
          (buf[off + 1] << 8) |
          (buf[off + 2] << 16) |
          (buf[off + 3] << 24)) &
      _u32;

  int _reverseBits(int value, int width) {
    var r = 0;
    for (var i = 0; i < width; i++) {
      r = (r << 1) | ((value >>> i) & 1);
    }
    return r;
  }

  void _fixedCode(int symbol) {
    if (symbol <= 143) {
      _fcWidth = 8;
      _fcCode = _reverseBits(0x30 + symbol, 8);
    } else if (symbol <= 255) {
      _fcWidth = 9;
      _fcCode = _reverseBits(0x190 + symbol - 144, 9);
    } else if (symbol <= 279) {
      _fcWidth = 7;
      _fcCode = _reverseBits(symbol - 256, 7);
    } else {
      _fcWidth = 8;
      _fcCode = _reverseBits(0xc0 + symbol - 280, 8);
    }
  }

  void _bwPutBits(Uint8List out, int cap, int value, int width) {
    _bwAcc = (_bwAcc | ((value << _bwBits) & _u32)) & _u32;
    _bwBits += width;
    while (_bwBits >= 8) {
      if (_bwAt >= cap) {
        _bwOk = false;
        return;
      }
      out[_bwAt++] = _bwAcc & 0xff;
      _bwAcc >>>= 8;
      _bwBits -= 8;
    }
  }

  int _deflateFixed(Uint8List input, int n, Uint8List out, int cap) {
    _bwAt = 0;
    _bwAcc = 0;
    _bwBits = 0;
    _bwOk = true;
    _bwPutBits(out, cap, 1, 1);
    _bwPutBits(out, cap, 1, 2);
    var pos = 0;
    while (pos < n && _bwOk) {
      var best = 0;
      var bestDist = 0;
      final earliest = pos > 1024 ? pos - 1024 : 0;
      for (var candidate = pos; candidate > earliest;) {
        candidate--;
        var len = 0;
        while (len < 258 &&
            pos + len < n &&
            input[candidate + len] == input[pos + len]) {
          len++;
        }
        if (len >= 3 && len > best) {
          best = len;
          bestDist = pos - candidate;
        }
      }
      if (best >= 3) {
        var li = 28;
        for (var k = 0; k < 29; k++) {
          final max = _lengthBase[k] + ((1 << _lengthExtra[k]) - 1);
          if (best <= max) {
            li = k;
            break;
          }
        }
        _fixedCode(257 + li);
        _bwPutBits(out, cap, _fcCode, _fcWidth);
        if (_lengthExtra[li] != 0) {
          _bwPutBits(out, cap, best - _lengthBase[li], _lengthExtra[li]);
        }
        var di = 0;
        while (di + 1 < 30 && bestDist >= _distBase[di + 1]) {
          di++;
        }
        _bwPutBits(out, cap, _reverseBits(di, 5), 5);
        if (_distExtra[di] != 0) {
          _bwPutBits(out, cap, bestDist - _distBase[di], _distExtra[di]);
        }
        _matchTotal++;
        _matchedTotal += best;
        pos += best;
      } else {
        _fixedCode(input[pos++]);
        _bwPutBits(out, cap, _fcCode, _fcWidth);
        _literalTotal++;
      }
    }
    _fixedCode(256);
    _bwPutBits(out, cap, _fcCode, _fcWidth);
    if (_bwBits != 0 && _bwOk) {
      if (_bwAt >= cap) {
        _bwOk = false;
      } else {
        out[_bwAt++] = _bwAcc & 0xff;
      }
    }
    return _bwOk ? _bwAt : 0;
  }

  int _brGetBits(Uint8List input, int baseOff, int n, int width) {
    while (_brBits < width) {
      if (_brAt >= n) {
        _brOk = false;
        return 0;
      }
      _brAcc = (_brAcc | (input[baseOff + _brAt] << _brBits)) & _u32;
      _brAt++;
      _brBits += 8;
    }
    final mask = (1 << width) - 1;
    final v = _brAcc & mask;
    _brAcc >>>= width;
    _brBits -= width;
    return v;
  }

  int _decodeSymbol(Uint8List input, int baseOff, int n) {
    var code = 0;
    for (var width = 1; width <= 9; width++) {
      code |= _brGetBits(input, baseOff, n, 1) << (width - 1);
      if (!_brOk) return -1;
      for (var s = 0; s <= 287; s++) {
        _fixedCode(s);
        if (_fcWidth == width && _fcCode == code) return s;
      }
    }
    return -1;
  }

  bool _inflateFixed(
    Uint8List input,
    int baseOff,
    int n,
    Uint8List out,
    int expected,
  ) {
    _brAt = 0;
    _brAcc = 0;
    _brBits = 0;
    _brOk = true;
    if (_brGetBits(input, baseOff, n, 1) != 1 ||
        _brGetBits(input, baseOff, n, 2) != 1) {
      return false;
    }
    var at = 0;
    for (;;) {
      final s = _decodeSymbol(input, baseOff, n);
      if (s == 256) break;
      if (s < 0) return false;
      if (s < 256) {
        if (at >= expected) return false;
        out[at++] = s;
        continue;
      }
      if (s > 285) return false;
      final li = s - 257;
      final len =
          _lengthBase[li] + _brGetBits(input, baseOff, n, _lengthExtra[li]);
      final dc = _reverseBits(_brGetBits(input, baseOff, n, 5), 5);
      if (dc >= 30) return false;
      final dist =
          _distBase[dc] + _brGetBits(input, baseOff, n, _distExtra[dc]);
      if (dist > at || at + len > expected) return false;
      for (var i = 0; i < len; i++) {
        out[at] = out[at - dist];
        at++;
      }
    }
    return _brOk && at == expected;
  }

  int _crc32Bytes(Uint8List input, int n) {
    var crc = 0xffffffff;
    for (var i = 0; i < n; i++) {
      crc ^= input[i];
      for (var b = 0; b < 8; b++) {
        crc = ((crc & 1) != 0) ? (0xedb88320 ^ (crc >>> 1)) : (crc >>> 1);
      }
    }
    return (crc ^ 0xffffffff) & _u32;
  }

  int _pathCopy(Uint8List out, int at, Uint8List src) {
    for (var i = 0; i < src.length; i++) {
      out[at++] = src[i];
    }
    return at;
  }

  int _pathFor(int index, Uint8List out) {
    var at = 0;
    final family = index & 3;
    at = _pathCopy(out, at, _bases[family]);
    if (index % 997 == 0) {
      at = _pathCopy(out, at, _cafePrefix);
      out[at++] = 0xc3;
      out[at++] = 0xa9;
    } else if (index % 991 == 0) {
      out[at++] = 0x2f; // '/'
      out[at++] = 0xe6;
      out[at++] = 0x9d;
      out[at++] = 0xb1;
      out[at++] = 0xe4;
      out[at++] = 0xba;
      out[at++] = 0xac;
    }
    out[at++] = 0x2f; // '/'
    final group = index ~/ 100;
    out[at++] = 0x30 + ((group ~/ 100) % 10);
    out[at++] = 0x30 + ((group ~/ 10) % 10);
    out[at++] = 0x30 + (group % 10);
    out[at++] = 0x2f; // '/'
    at = _pathCopy(out, at, _stems[family]);
    out[at++] = 0x2d; // '-'
    out[at++] = 0x30 + ((index ~/ 10000) % 10);
    out[at++] = 0x30 + ((index ~/ 1000) % 10);
    out[at++] = 0x30 + ((index ~/ 100) % 10);
    out[at++] = 0x30 + ((index ~/ 10) % 10);
    out[at++] = 0x30 + (index % 10);
    out[at++] = 0x2e; // '.'
    at = _pathCopy(out, at, _exts[family]);
    return at;
  }

  int _contentFor(int index, Uint8List out) {
    final n = 48 + (index % 113);
    var state = (0x9e3779b9 ^ index) & _u32;
    final f = index & 3;
    final tpl = _templates[f];
    final tl = tpl.length;
    for (var i = 0; i < n; i++) {
      state = (state ^ ((state << 13) & _u32)) & _u32;
      state = (state ^ (state >>> 17)) & _u32;
      state = (state ^ ((state << 5) & _u32)) & _u32;
      out[i] = f == 2 ? (((state >>> 24) ^ (index & 255)) & 0xff) : tpl[i % tl];
    }
    return n;
  }

  int _selectedSlot(int index) {
    for (var i = 0; i < 10; i++) {
      if (_selected[i] == index) return i;
    }
    return -1;
  }

  int _selectedCount(int entryCount) {
    var count = 0;
    for (var i = 0; i < 10; i++) {
      if (_selected[i] < entryCount) count++;
    }
    return count;
  }

  int _fnv1a32(Uint8List bytes, int length) {
    var hash = 2166136261;
    for (var i = 0; i < length; i++) {
      hash = ((hash ^ bytes[i]) * 16777619) & _u32;
    }
    return hash;
  }

  // The counters of the last run.
  static Uint32List _counters = Uint32List(0);

  /// Allocates the counters the kernel writes. The harness calls this once,
  /// before timing, the way a linear-memory module has its counters laid out
  /// in memory. The kernel has no input array; of the results argument only
  /// the length is used.
  @JSExport('stage_zip_build')
  void stageZipBuild(JSUint32Array resultsJs) {
    _counters = Uint32List(resultsJs.toDart.length);
  }

  /// Copies the counters of the last run to the caller, for the output check.
  @JSExport('read_zip_build_out')
  void readZipBuildOut(JSUint32Array resultsJs) {
    final counters = _counters;
    resultsJs.toDart.setRange(0, counters.length, counters);
  }

  /// zip_build stages, runs and reads back in one call, for callers that pass
  /// their array along. Nothing times it.
  @JSExport('zip_build')
  int zipBuild(JSUint32Array resultsJs) {
    stageZipBuild(resultsJs);
    final status = zipBuildStaged();
    readZipBuildOut(resultsJs);
    return status;
  }

  /// The timed kernel: builds, lists and extracts the archive and writes the
  /// staged counters. The kernel has no input, so nothing is restored.
  @JSExport('zip_build_staged')
  int zipBuildStaged() {
    final counters = _counters;
    for (var i = 0; i < 17; i++) {
      counters[i] = 0;
    }

    const entryCount = _boundedEntryCount;
    var at = 0;
    var inputTotal = 0;
    _literalTotal = 0;
    _matchTotal = 0;
    _matchedTotal = 0;

    for (var i = 0; i < entryCount; i++) {
      final nl = _pathFor(i, _name);
      final pl = _contentFor(i, _plain);
      final cl = _deflateFixed(_plain, pl, _compressed, 256);
      final crc = _crc32Bytes(_plain, pl);
      if (cl == 0) return 1;
      _localOffsets[i] = at;
      _crcs[i] = crc;
      _compressedSizes[i] = cl;
      _plainSizes[i] = pl;
      _nameSizes[i] = nl;

      if (at + 30 + nl + cl > _archiveCap) return 2;
      _set32(_archiveBytes, at, 0x04034b50); at += 4;
      _set16(_archiveBytes, at, 20); at += 2;
      _set16(_archiveBytes, at, _utf8Flag); at += 2;
      _set16(_archiveBytes, at, 8); at += 2;
      _set16(_archiveBytes, at, 0); at += 2;
      _set16(_archiveBytes, at, 0x21); at += 2;
      _set32(_archiveBytes, at, crc); at += 4;
      _set32(_archiveBytes, at, cl); at += 4;
      _set32(_archiveBytes, at, pl); at += 4;
      _set16(_archiveBytes, at, nl); at += 2;
      _set16(_archiveBytes, at, 0); at += 2;
      for (var k = 0; k < nl; k++) {
        _archiveBytes[at++] = _name[k];
      }
      for (var k = 0; k < cl; k++) {
        _archiveBytes[at++] = _compressed[k];
      }
      inputTotal += pl;
    }

    final central = at;
    for (var i = 0; i < entryCount; i++) {
      final nl = _pathFor(i, _name);
      if (at + 46 + nl > _archiveCap) return 3;
      _set32(_archiveBytes, at, 0x02014b50); at += 4;
      _set16(_archiveBytes, at, 0x0314); at += 2;
      _set16(_archiveBytes, at, 20); at += 2;
      _set16(_archiveBytes, at, _utf8Flag); at += 2;
      _set16(_archiveBytes, at, 8); at += 2;
      _set16(_archiveBytes, at, 0); at += 2;
      _set16(_archiveBytes, at, 0x21); at += 2;
      _set32(_archiveBytes, at, _crcs[i]); at += 4;
      _set32(_archiveBytes, at, _compressedSizes[i]); at += 4;
      _set32(_archiveBytes, at, _plainSizes[i]); at += 4;
      _set16(_archiveBytes, at, nl); at += 2;
      _set16(_archiveBytes, at, 0); at += 2;
      _set16(_archiveBytes, at, 0); at += 2;
      _set16(_archiveBytes, at, 0); at += 2;
      _set16(_archiveBytes, at, 0); at += 2;
      _set32(_archiveBytes, at, (_unixMode << 16) & _u32); at += 4;
      _set32(_archiveBytes, at, _localOffsets[i]); at += 4;
      for (var k = 0; k < nl; k++) {
        _archiveBytes[at++] = _name[k];
      }
    }

    final centralSize = at - central;
    if (at + 22 > _archiveCap) return 4;
    _set32(_archiveBytes, at, 0x06054b50); at += 4;
    _set16(_archiveBytes, at, 0); at += 2;
    _set16(_archiveBytes, at, 0); at += 2;
    _set16(_archiveBytes, at, entryCount); at += 2;
    _set16(_archiveBytes, at, entryCount); at += 2;
    _set32(_archiveBytes, at, centralSize); at += 4;
    _set32(_archiveBytes, at, central); at += 4;
    _set16(_archiveBytes, at, 0); at += 2;

    final archiveLen = at;
    counters[0] = entryCount;
    counters[1] = inputTotal;
    counters[2] = inputTotal;
    counters[3] = _literalTotal;
    counters[4] = _matchTotal;
    counters[5] = _matchedTotal;
    counters[6] = entryCount;
    counters[7] = entryCount;
    counters[8] = entryCount;
    counters[9] = 0;

    // inspect_zip pass
    final e = archiveLen - 22;
    final count = _get16(_archiveBytes, e + 8);
    final coff = _get32(_archiveBytes, e + 16);
    var cur = coff;
    var lat = 0;
    var eat = 0;
    var exbytes = 0;

    for (var i = 0; i < count; i++) {
      final crc = _get32(_archiveBytes, cur + 16);
      final cs = _get32(_archiveBytes, cur + 20);
      final ps = _get32(_archiveBytes, cur + 24);
      final nl = _get16(_archiveBytes, cur + 28);
      final lo = _get32(_archiveBytes, cur + 42);
      _pathFor(i, _expectedName);

      if (lat + 14 + nl > _listingCap) return 5;
      _set16(_listingBytes, lat, nl); lat += 2;
      for (var k = 0; k < nl; k++) {
        _listingBytes[lat++] = _archiveBytes[cur + 46 + k];
      }
      _set32(_listingBytes, lat, ps); lat += 4;
      _set32(_listingBytes, lat, cs); lat += 4;
      _set32(_listingBytes, lat, crc); lat += 4;

      final data = lo + 30 + nl;
      if (_selectedSlot(i) >= 0) {
        if (!_inflateFixed(_archiveBytes, data, cs, _plain, ps)) return 6;
        if (eat + 8 + ps > _extractCap) return 7;
        _set32(_extractedBytes, eat, i); eat += 4;
        _set32(_extractedBytes, eat, ps); eat += 4;
        for (var k = 0; k < ps; k++) {
          _extractedBytes[eat++] = _plain[k];
        }
        exbytes += ps;
      }
      cur += 46 + nl;
    }

    counters[10] = count;
    counters[11] = _selectedCount(count);
    counters[12] = exbytes;
    counters[13] = 0;
    counters[14] = 0;
    counters[15] = _fnv1a32(_archiveBytes, archiveLen);
    counters[16] = _fnv1a32(_extractedBytes, eat);

    return 0;
  }
}

void main() {
  dartKernels = createJSInteropWrapper(ZipWorkspaceKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
