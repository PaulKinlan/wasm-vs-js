// text-unicode-editor Dart WasmGC kernel — exact mirror of unicode_editor.c.
//
// Unicode 15.1 pipeline over 65,536 code points:
//   1. Canonical NFD decomposition (algorithmic Hangul + 76-entry table)
//   2. Canonical Combining Class (CCC) bubble reorder
//   3. Canonical NFC composition (algorithmic Hangul + 76-entry table)
//   4. UAX #29 Extended Grapheme Cluster segmentation
//   5. Full Unicode 15.1 case folding
//   6. Substring search for 4 multilingual needles
//
// Results (u32 words written to caller-provided JSUint32Array):
//   [0] nfd_len (=70437)        [1] nfc_len (=63279)
//   [2] grapheme_count (=51988) [3] folded_len (=64410)
//   [4] search_hits (=1508)     [5] output_hash (=0xf63237de)

import 'dart:js_interop';
import 'dart:typed_data';

const int _maxInCp = 65536;
const int _maxNfdCp = 262144;
const int _maxNfcCp = 131072;
const int _maxFoldCp = 262144;
const int _u32 = 0xFFFFFFFF;

const int _sBase = 0xac00;
const int _lBase = 0x1100;
const int _vBase = 0x1161;
const int _tBase = 0x11a7;
const int _lCount = 19;
const int _vCount = 21;
const int _tCount = 28;
const int _nCount = 588;
const int _sCount = 11172;

const int _gcbOther = 0;
const int _gcbCr = 1;
const int _gcbLf = 2;
const int _gcbControl = 3;
const int _gcbExtend = 4;
const int _gcbZwj = 5;
const int _gcbRi = 6;
const int _gcbPrepend = 7;
const int _gcbSpacingMark = 8;
const int _gcbL = 9;
const int _gcbV = 10;
const int _gcbT = 11;
const int _gcbLv = 12;
const int _gcbLvt = 13;

const int _incbNone = 0;
const int _incbLinker = 1;
const int _incbConsonant = 2;
const int _incbExtend = 3;

const int _canonDecompLen = 76;
final Uint32List _canonDecomp = Uint32List.fromList([
  0x00c0, 0x0041, 0x0300,
  0x00c1, 0x0041, 0x0301,
  0x00c2, 0x0041, 0x0302,
  0x00c3, 0x0041, 0x0303,
  0x00c4, 0x0041, 0x0308,
  0x00c5, 0x0041, 0x030a,
  0x00c7, 0x0043, 0x0327,
  0x00c8, 0x0045, 0x0300,
  0x00c9, 0x0045, 0x0301,
  0x00ca, 0x0045, 0x0302,
  0x00cb, 0x0045, 0x0308,
  0x00cc, 0x0049, 0x0300,
  0x00cd, 0x0049, 0x0301,
  0x00ce, 0x0049, 0x0302,
  0x00cf, 0x0049, 0x0308,
  0x00d1, 0x004e, 0x0303,
  0x00d2, 0x004f, 0x0300,
  0x00d3, 0x004f, 0x0301,
  0x00d4, 0x004f, 0x0302,
  0x00d5, 0x004f, 0x0303,
  0x00d6, 0x004f, 0x0308,
  0x00d9, 0x0055, 0x0300,
  0x00da, 0x0055, 0x0301,
  0x00db, 0x0055, 0x0302,
  0x00dc, 0x0055, 0x0308,
  0x00dd, 0x0059, 0x0301,
  0x00e0, 0x0061, 0x0300,
  0x00e1, 0x0061, 0x0301,
  0x00e2, 0x0061, 0x0302,
  0x00e3, 0x0061, 0x0303,
  0x00e4, 0x0061, 0x0308,
  0x00e5, 0x0061, 0x030a,
  0x00e7, 0x0063, 0x0327,
  0x00e8, 0x0065, 0x0300,
  0x00e9, 0x0065, 0x0301,
  0x00ea, 0x0065, 0x0302,
  0x00eb, 0x0065, 0x0308,
  0x00ec, 0x0069, 0x0300,
  0x00ed, 0x0069, 0x0301,
  0x00ee, 0x0069, 0x0302,
  0x00ef, 0x0069, 0x0308,
  0x00f1, 0x006e, 0x0303,
  0x00f2, 0x006f, 0x0300,
  0x00f3, 0x006f, 0x0301,
  0x00f4, 0x006f, 0x0302,
  0x00f5, 0x006f, 0x0303,
  0x00f6, 0x006f, 0x0308,
  0x00f9, 0x0075, 0x0300,
  0x00fa, 0x0075, 0x0301,
  0x00fb, 0x0075, 0x0302,
  0x00fc, 0x0075, 0x0308,
  0x00fd, 0x0079, 0x0301,
  0x00ff, 0x0079, 0x0308,
  0x011e, 0x0047, 0x0306,
  0x011f, 0x0067, 0x0306,
  0x0130, 0x0049, 0x0307,
  0x0386, 0x0391, 0x0301,
  0x0388, 0x0395, 0x0301,
  0x0389, 0x0397, 0x0301,
  0x038a, 0x0399, 0x0301,
  0x038c, 0x039f, 0x0301,
  0x038e, 0x03a5, 0x0301,
  0x038f, 0x03a9, 0x0301,
  0x03aa, 0x0399, 0x0308,
  0x03ab, 0x03a5, 0x0308,
  0x03ac, 0x03b1, 0x0301,
  0x03ad, 0x03b5, 0x0301,
  0x03ae, 0x03b7, 0x0301,
  0x03af, 0x03b9, 0x0301,
  0x03ca, 0x03b9, 0x0308,
  0x03cb, 0x03c5, 0x0308,
  0x03cc, 0x03bf, 0x0301,
  0x03cd, 0x03c5, 0x0301,
  0x03ce, 0x03c9, 0x0301,
  0x1e92, 0x005a, 0x0323,
  0x1e93, 0x007a, 0x0323,
]);

const int _canonCompLen = 76;
final Uint32List _canonComp = Uint32List.fromList([
  0x00410300, 0x00c0,
  0x00410301, 0x00c1,
  0x00410302, 0x00c2,
  0x00410303, 0x00c3,
  0x00410308, 0x00c4,
  0x0041030a, 0x00c5,
  0x00430327, 0x00c7,
  0x00450300, 0x00c8,
  0x00450301, 0x00c9,
  0x00450302, 0x00ca,
  0x00450308, 0x00cb,
  0x00470306, 0x011e,
  0x00490300, 0x00cc,
  0x00490301, 0x00cd,
  0x00490302, 0x00ce,
  0x00490307, 0x0130,
  0x00490308, 0x00cf,
  0x004e0303, 0x00d1,
  0x004f0300, 0x00d2,
  0x004f0301, 0x00d3,
  0x004f0302, 0x00d4,
  0x004f0303, 0x00d5,
  0x004f0308, 0x00d6,
  0x00550300, 0x00d9,
  0x00550301, 0x00da,
  0x00550302, 0x00db,
  0x00550308, 0x00dc,
  0x00590301, 0x00dd,
  0x005a0323, 0x1e92,
  0x00610300, 0x00e0,
  0x00610301, 0x00e1,
  0x00610302, 0x00e2,
  0x00610303, 0x00e3,
  0x00610308, 0x00e4,
  0x0061030a, 0x00e5,
  0x00630327, 0x00e7,
  0x00650300, 0x00e8,
  0x00650301, 0x00e9,
  0x00650302, 0x00ea,
  0x00650308, 0x00eb,
  0x00670306, 0x011f,
  0x00690300, 0x00ec,
  0x00690301, 0x00ed,
  0x00690302, 0x00ee,
  0x00690308, 0x00ef,
  0x006e0303, 0x00f1,
  0x006f0300, 0x00f2,
  0x006f0301, 0x00f3,
  0x006f0302, 0x00f4,
  0x006f0303, 0x00f5,
  0x006f0308, 0x00f6,
  0x00750300, 0x00f9,
  0x00750301, 0x00fa,
  0x00750302, 0x00fb,
  0x00750308, 0x00fc,
  0x00790301, 0x00fd,
  0x00790308, 0x00ff,
  0x007a0323, 0x1e93,
  0x03910301, 0x0386,
  0x03950301, 0x0388,
  0x03970301, 0x0389,
  0x03990301, 0x038a,
  0x03990308, 0x03aa,
  0x039f0301, 0x038c,
  0x03a50301, 0x038e,
  0x03a50308, 0x03ab,
  0x03a90301, 0x038f,
  0x03b10301, 0x03ac,
  0x03b50301, 0x03ad,
  0x03b70301, 0x03ae,
  0x03b90301, 0x03af,
  0x03b90308, 0x03ca,
  0x03bf0301, 0x03cc,
  0x03c50301, 0x03cd,
  0x03c50308, 0x03cb,
  0x03c90301, 0x03ce,
]);

final Uint32List _needle0 =
    Uint32List.fromList([0x73, 0x74, 0x72, 0x61, 0x73, 0x73, 0x65]);
final Uint32List _needle1 =
    Uint32List.fromList([0x66, 0x69, 0x61, 0x6e, 0x63, 0xe9, 0x65]);
final Uint32List _needle2 =
    Uint32List.fromList([0x03c3, 0x03af, 0x03c3, 0x03c5, 0x03c6, 0x03bf, 0x03c3]);
final Uint32List _needle3 = Uint32List.fromList([0xd55c, 0xae00]);

int _fnvMixU32(int h, int v) {
  h = ((h ^ (v & 0xff)) * 0x01000193) & _u32;
  h = ((h ^ ((v >>> 8) & 0xff)) * 0x01000193) & _u32;
  h = ((h ^ ((v >>> 16) & 0xff)) * 0x01000193) & _u32;
  h = ((h ^ ((v >>> 24) & 0xff)) * 0x01000193) & _u32;
  return h;
}

int _getCcc(int cp) {
  if (cp < 0x0300) return 0;
  if (cp <= 0x036f) {
    if (cp <= 0x0314) return 230;
    if (cp == 0x0315) return 232;
    if (cp <= 0x0319) return 220;
    if (cp == 0x031a) return 232;
    if (cp == 0x031b) return 216;
    if (cp <= 0x0320) return 220;
    if (cp <= 0x0322) return 202;
    if (cp <= 0x0326) return 220;
    if (cp <= 0x0328) return 202;
    if (cp <= 0x0333) return 220;
    if (cp <= 0x0338) return 1;
    if (cp <= 0x033c) return 220;
    if (cp <= 0x0344) return 230;
    if (cp == 0x0345) return 240;
    if (cp <= 0x034c) return 230;
    if (cp <= 0x034e) return 220;
    if (cp == 0x034f) return 0;
    if (cp <= 0x0352) return 230;
    if (cp <= 0x0356) return 220;
    if (cp == 0x0357) return 230;
    if (cp == 0x0358) return 232;
    if (cp <= 0x035a) return 220;
    if (cp == 0x035b) return 230;
    if (cp == 0x035c) return 233;
    if (cp <= 0x035e) return 234;
    if (cp == 0x035f) return 233;
    if (cp <= 0x0361) return 234;
    if (cp == 0x0362) return 233;
    return 230;
  }
  if (cp >= 0x05b0 && cp <= 0x05c2) {
    if (cp <= 0x05bb) return 10 + (cp - 0x05b0);
    if (cp == 0x05bc) return 21;
    if (cp == 0x05bd) return 22;
    if (cp == 0x05bf) return 23;
    if (cp == 0x05c1) return 24;
    if (cp == 0x05c2) return 25;
    return 0;
  }
  if (cp == 0x094d ||
      cp == 0x09cd ||
      cp == 0x0acd ||
      cp == 0x0b4d ||
      cp == 0x0bcd ||
      cp == 0x0c4d ||
      cp == 0x0d4d) {
    return 9;
  }
  return 0;
}

int _canonDecompIndex(int cp) {
  if (cp < 0x00c0 || cp > 0x1e93) return -1;
  var lo = 0;
  var hi = _canonDecompLen - 1;
  while (lo <= hi) {
    final mid = (lo + hi) >> 1;
    final key = _canonDecomp[mid * 3];
    if (cp < key) {
      hi = mid - 1;
    } else if (cp > key) {
      lo = mid + 1;
    } else {
      return mid;
    }
  }
  return -1;
}

int _canonCompose(int a, int b) {
  if (a >= _lBase && a < _lBase + _lCount && b >= _vBase && b < _vBase + _vCount) {
    return _sBase + (a - _lBase) * _nCount + (b - _vBase) * _tCount;
  }
  if (a >= _sBase && a < _sBase + _sCount) {
    final sIdx = a - _sBase;
    if ((sIdx % _tCount) == 0 && b > _tBase && b < _tBase + _tCount) {
      return a + (b - _tBase);
    }
  }
  if (b < 0x0300 || b > 0x0327 || a > 0x03ff) return 0;
  final target = (a << 16) | b;
  var lo = 0;
  var hi = _canonCompLen - 1;
  while (lo <= hi) {
    final mid = (lo + hi) >> 1;
    final key = _canonComp[mid * 2];
    if (target < key) {
      hi = mid - 1;
    } else if (target > key) {
      lo = mid + 1;
    } else {
      return _canonComp[mid * 2 + 1];
    }
  }
  return 0;
}

int _getGcb(int cp) {
  if (cp == 0x000d) return _gcbCr;
  if (cp == 0x000a) return _gcbLf;
  if (cp < 0x0020 ||
      (cp >= 0x007f && cp <= 0x009f) ||
      cp == 0x200b ||
      cp == 0x2028 ||
      cp == 0x2029) {
    return _gcbControl;
  }
  if (cp < 0x0300) return _gcbOther;
  if (cp <= 0x036f) return _gcbExtend;
  if (cp >= 0x0591 && cp <= 0x05c7) {
    if (cp <= 0x05bd ||
        cp == 0x05bf ||
        cp == 0x05c1 ||
        cp == 0x05c2 ||
        cp == 0x05c4 ||
        cp == 0x05c5 ||
        cp == 0x05c7) {
      return _gcbExtend;
    }
    return _gcbOther;
  }
  if (cp >= 0x0600 && cp <= 0x0605) return _gcbPrepend;
  if ((cp >= 0x064b && cp <= 0x065f) || cp == 0x0670) return _gcbExtend;
  if (cp == 0x06dd ||
      cp == 0x070f ||
      cp == 0x0890 ||
      cp == 0x0891 ||
      cp == 0x08e2) {
    return _gcbPrepend;
  }

  if (cp >= 0x0900 && cp <= 0x0d7f) {
    if (cp == 0x0901 ||
        cp == 0x0902 ||
        cp == 0x093c ||
        (cp >= 0x0941 && cp <= 0x0948) ||
        cp == 0x094d ||
        (cp >= 0x0951 && cp <= 0x0957) ||
        cp == 0x0962 ||
        cp == 0x0963) {
      return _gcbExtend;
    }
    if (cp == 0x0903 ||
        cp == 0x093b ||
        (cp >= 0x093e && cp <= 0x0940) ||
        (cp >= 0x0949 && cp <= 0x094c) ||
        cp == 0x094e ||
        cp == 0x094f) {
      return _gcbSpacingMark;
    }
    if (cp == 0x0981 ||
        cp == 0x09bc ||
        cp == 0x09be ||
        (cp >= 0x09c1 && cp <= 0x09c4) ||
        cp == 0x09cd ||
        cp == 0x09d7 ||
        cp == 0x09e2 ||
        cp == 0x09e3) {
      return _gcbExtend;
    }
    if (cp == 0x0982 ||
        cp == 0x0983 ||
        cp == 0x09bf ||
        cp == 0x09c0 ||
        cp == 0x09c7 ||
        cp == 0x09c8 ||
        cp == 0x09cb ||
        cp == 0x09cc) {
      return _gcbSpacingMark;
    }
    if (cp == 0x0b82 ||
        cp == 0x0bbe ||
        cp == 0x0bc0 ||
        cp == 0x0bcd ||
        cp == 0x0bd7) {
      return _gcbExtend;
    }
    if (cp == 0x0bbf ||
        cp == 0x0bc1 ||
        cp == 0x0bc2 ||
        (cp >= 0x0bc6 && cp <= 0x0bc8) ||
        (cp >= 0x0bca && cp <= 0x0bcc)) {
      return _gcbSpacingMark;
    }
    if (cp == 0x0c00 ||
        cp == 0x0c04 ||
        cp == 0x0c3c ||
        (cp >= 0x0c3e && cp <= 0x0c40) ||
        (cp >= 0x0c46 && cp <= 0x0c48) ||
        (cp >= 0x0c4a && cp <= 0x0c4d) ||
        cp == 0x0c55 ||
        cp == 0x0c56 ||
        cp == 0x0c62 ||
        cp == 0x0c63) {
      return _gcbExtend;
    }
    if ((cp >= 0x0c01 && cp <= 0x0c03) || (cp >= 0x0c41 && cp <= 0x0c44)) {
      return _gcbSpacingMark;
    }
    if (cp == 0x0d00 ||
        cp == 0x0d01 ||
        cp == 0x0d3b ||
        cp == 0x0d3c ||
        cp == 0x0d3e ||
        (cp >= 0x0d41 && cp <= 0x0d44) ||
        cp == 0x0d4d ||
        cp == 0x0d57 ||
        cp == 0x0d62 ||
        cp == 0x0d63) {
      return _gcbExtend;
    }
    if (cp == 0x0d02 ||
        cp == 0x0d03 ||
        cp == 0x0d3f ||
        cp == 0x0d40 ||
        (cp >= 0x0d46 && cp <= 0x0d48) ||
        (cp >= 0x0d4a && cp <= 0x0d4c)) {
      return _gcbSpacingMark;
    }
    if (cp == 0x0d4e) return _gcbPrepend;
    return _gcbOther;
  }

  if (cp >= 0x1100 && cp <= 0x11ff) {
    if (cp <= 0x115f) return _gcbL;
    if (cp <= 0x11a7) return _gcbV;
    return _gcbT;
  }
  if (cp == 0x200c) return _gcbExtend;
  if (cp == 0x200d) return _gcbZwj;
  if (cp >= 0xa960 && cp <= 0xa97c) return _gcbL;
  if (cp >= _sBase && cp < _sBase + _sCount) {
    return ((cp - _sBase) % _tCount) == 0 ? _gcbLv : _gcbLvt;
  }
  if (cp >= 0xd7b0 && cp <= 0xd7c6) return _gcbV;
  if (cp >= 0xd7cb && cp <= 0xd7fb) return _gcbT;
  if (cp >= 0xfe00 && cp <= 0xfe0f) return _gcbExtend;
  if (cp >= 0x1f1e6 && cp <= 0x1f1ff) return _gcbRi;
  if (cp >= 0x1f3fb && cp <= 0x1f3ff) return _gcbExtend;
  if (cp >= 0xe0100 && cp <= 0xe01ef) return _gcbExtend;
  return _gcbOther;
}

int _getIncb(int cp, int gcb) {
  if (cp == 0x094d ||
      cp == 0x09cd ||
      cp == 0x0acd ||
      cp == 0x0b4d ||
      cp == 0x0c4d ||
      cp == 0x0d4d) {
    return _incbLinker;
  }
  if ((cp >= 0x0915 && cp <= 0x0939) ||
      (cp >= 0x0958 && cp <= 0x095f) ||
      (cp >= 0x0995 && cp <= 0x09b9) ||
      (cp >= 0x0a95 && cp <= 0x0ab9) ||
      (cp >= 0x0b15 && cp <= 0x0b39) ||
      (cp >= 0x0c15 && cp <= 0x0c39) ||
      (cp >= 0x0d15 && cp <= 0x0d3a)) {
    return _incbConsonant;
  }
  if (cp == 0x200c || cp == 0x200d || gcb == _gcbExtend) return _incbExtend;
  return _incbNone;
}

int _isExtendedPictographic(int cp) {
  if (cp < 0x2600) return 0;
  if (cp <= 0x27bf) return 1;
  if (cp >= 0x1f300 && cp <= 0x1f5ff) {
    if (cp >= 0x1f3fb && cp <= 0x1f3ff) return 0;
    return 1;
  }
  if (cp >= 0x1f600 && cp <= 0x1f64f) return 1;
  if (cp >= 0x1f680 && cp <= 0x1f6ff) return 1;
  if (cp >= 0x1f900 && cp <= 0x1f9ff) return 1;
  if (cp >= 0x1fa70 && cp <= 0x1faff) return 1;
  return 0;
}

@JSExport()
class UnicodeEditorKernels {
  final Uint32List _nfdBuf = Uint32List(_maxNfdCp);
  final Uint32List _nfcBuf = Uint32List(_maxNfcCp);
  final Uint32List _foldBuf = Uint32List(_maxFoldCp);
  final Uint8List _gcbBuf = Uint8List(_maxNfcCp);
  final Uint8List _incbBuf = Uint8List(_maxNfcCp);
  final Uint8List _extPictBuf = Uint8List(_maxNfcCp);
  final Uint32List _results = Uint32List(6);
  Uint32List _inputBuf = Uint32List(0);
  int _cpLen = 0;

  int _h = 0;

  int _searchNeedle(int foldedLen, Uint32List needle, int needleIdx) {
    final nlen = needle.length;
    var hits = 0;
    var h = _h;
    if (foldedLen >= nlen) {
      final limit = foldedLen - nlen;
      final first = needle[0];
      for (var i = 0; i <= limit; i++) {
        if (_foldBuf[i] != first) continue;
        var matched = true;
        for (var j = 1; j < nlen; j++) {
          if (_foldBuf[i + j] != needle[j]) {
            matched = false;
            break;
          }
        }
        if (matched) {
          hits++;
          h = _fnvMixU32(h, ((needleIdx << 24) | i) & _u32);
        }
      }
    }
    _h = h;
    return hits;
  }

  @JSExport('stage_unicode_editor')
  void stageUnicodeEditor(
    JSUint32Array inputJs,
    JSUint32Array resultsJs,
    int cpLen,
  ) {
    final src = inputJs.toDart;
    final n = src.length;
    _inputBuf = Uint32List(n)..setRange(0, n, src);
    _cpLen = cpLen;
  }

  @JSExport('unicode_editor_staged')
  int unicodeEditorStaged() {
    final inputBuf = _inputBuf;
    var len = _cpLen;
    if (len > _maxInCp) len = _maxInCp;

    // 1. Canonical NFD decomposition
    var nfdLen = 0;
    for (var i = 0; i < len; i++) {
      final cp = inputBuf[i];
      if (cp >= _sBase && cp < _sBase + _sCount) {
        final sIdx = cp - _sBase;
        final l = _lBase + (sIdx ~/ _nCount);
        final v = _vBase + ((sIdx % _nCount) ~/ _tCount);
        final t = _tBase + (sIdx % _tCount);
        _nfdBuf[nfdLen++] = l;
        _nfdBuf[nfdLen++] = v;
        if (t != _tBase) _nfdBuf[nfdLen++] = t;
      } else {
        final idx = _canonDecompIndex(cp);
        if (idx >= 0) {
          _nfdBuf[nfdLen++] = _canonDecomp[idx * 3 + 1];
          _nfdBuf[nfdLen++] = _canonDecomp[idx * 3 + 2];
        } else {
          _nfdBuf[nfdLen++] = cp;
        }
      }
    }

    // 2. Canonical Combining Class (CCC) bubble reorder
    for (var i = 1; i < nfdLen; i++) {
      final ccc = _getCcc(_nfdBuf[i]);
      if (ccc == 0) continue;
      var cur = i;
      while (cur > 0) {
        final prevCcc = _getCcc(_nfdBuf[cur - 1]);
        if (prevCcc == 0 || prevCcc <= ccc) break;
        final tmp = _nfdBuf[cur - 1];
        _nfdBuf[cur - 1] = _nfdBuf[cur];
        _nfdBuf[cur] = tmp;
        cur--;
      }
    }

    // 3. Canonical NFC composition
    var nfcLen = 0;
    if (nfdLen > 0) {
      _nfcBuf[0] = _nfdBuf[0];
      nfcLen = 1;
      var starterIdx = 0;
      var starter = _nfdBuf[0];
      var prevCcc = _getCcc(starter);
      for (var i = 1; i < nfdLen; i++) {
        final ch = _nfdBuf[i];
        final ccc = _getCcc(ch);
        var composed = 0;
        if (prevCcc == 0 || prevCcc < ccc) {
          composed = _canonCompose(starter, ch);
        }
        if (composed != 0) {
          _nfcBuf[starterIdx] = composed;
          starter = composed;
        } else {
          if (ccc == 0) {
            starterIdx = nfcLen;
            starter = ch;
          }
          _nfcBuf[nfcLen++] = ch;
          prevCcc = ccc;
        }
      }
    }

    var h = 0x811c9dc5;
    for (var i = 0; i < nfdLen; i++) {
      h = _fnvMixU32(h, _nfdBuf[i]);
    }
    h = _fnvMixU32(h, nfdLen);
    for (var i = 0; i < nfcLen; i++) {
      h = _fnvMixU32(h, _nfcBuf[i]);
    }
    h = _fnvMixU32(h, nfcLen);

    // 4. UAX #29 Extended Grapheme Cluster segmentation
    for (var i = 0; i < nfcLen; i++) {
      final cp = _nfcBuf[i];
      final g = _getGcb(cp);
      _gcbBuf[i] = g;
      _incbBuf[i] = _getIncb(cp, g);
      _extPictBuf[i] = _isExtendedPictographic(cp);
    }
    var graphemeCount = 0;
    if (nfcLen > 0) {
      graphemeCount = 1;
      h = _fnvMixU32(h, 0);
      for (var i = 1; i < nfcLen; i++) {
        final before = _gcbBuf[i - 1];
        final after = _gcbBuf[i];
        var shouldBreak = true;
        if (before == _gcbCr && after == _gcbLf) {
          shouldBreak = false;
        } else if (before == _gcbControl ||
            before == _gcbCr ||
            before == _gcbLf ||
            after == _gcbControl ||
            after == _gcbCr ||
            after == _gcbLf) {
          shouldBreak = true;
        } else if (before == _gcbL &&
            (after == _gcbL ||
                after == _gcbV ||
                after == _gcbLv ||
                after == _gcbLvt)) {
          shouldBreak = false;
        } else if ((before == _gcbLv || before == _gcbV) &&
            (after == _gcbV || after == _gcbT)) {
          shouldBreak = false;
        } else if ((before == _gcbLvt || before == _gcbT) && after == _gcbT) {
          shouldBreak = false;
        } else if (after == _gcbExtend ||
            after == _gcbZwj ||
            after == _gcbSpacingMark) {
          shouldBreak = false;
        } else if (before == _gcbPrepend) {
          shouldBreak = false;
        } else if (_incbBuf[i] == _incbConsonant) {
          var cur = i - 1;
          var sawLinker = false;
          while (cur >= 0 &&
              (_incbBuf[cur] == _incbExtend || _incbBuf[cur] == _incbLinker)) {
            if (_incbBuf[cur] == _incbLinker) sawLinker = true;
            cur--;
          }
          if (sawLinker && cur >= 0 && _incbBuf[cur] == _incbConsonant) {
            shouldBreak = false;
          }
        }
        if (shouldBreak && _extPictBuf[i] != 0 && before == _gcbZwj) {
          var cur = i - 2;
          while (cur >= 0 && _gcbBuf[cur] == _gcbExtend) {
            cur--;
          }
          if (cur >= 0 && _extPictBuf[cur] != 0) shouldBreak = false;
        }
        if (shouldBreak && before == _gcbRi && after == _gcbRi) {
          var riRun = 0;
          for (var cur = i - 1; cur >= 0 && _gcbBuf[cur] == _gcbRi; cur--) {
            riRun++;
          }
          if ((riRun & 1) == 1) shouldBreak = false;
        }
        if (shouldBreak) {
          graphemeCount++;
          h = _fnvMixU32(h, i);
        }
      }
    }
    h = _fnvMixU32(h, graphemeCount);

    // 5. Full Unicode 15.1 case folding
    var foldedLen = 0;
    for (var i = 0; i < nfcLen; i++) {
      final cp = _nfcBuf[i];
      if (cp >= 0x0041 && cp <= 0x005a) {
        _foldBuf[foldedLen++] = cp + 0x20;
      } else if ((cp >= 0x00c0 && cp <= 0x00d6) ||
          (cp >= 0x00d8 && cp <= 0x00de)) {
        _foldBuf[foldedLen++] = cp + 0x20;
      } else if (cp == 0x00df) {
        _foldBuf[foldedLen++] = 0x0073;
        _foldBuf[foldedLen++] = 0x0073;
      } else if (cp == 0x011e) {
        _foldBuf[foldedLen++] = 0x011f;
      } else if (cp == 0x0130) {
        _foldBuf[foldedLen++] = 0x0069;
        _foldBuf[foldedLen++] = 0x0307;
      } else if ((cp >= 0x0391 && cp <= 0x03a1) ||
          (cp >= 0x03a3 && cp <= 0x03ab)) {
        _foldBuf[foldedLen++] = cp + 0x20;
      } else if (cp == 0x03c2) {
        _foldBuf[foldedLen++] = 0x03c3;
      } else if (cp == 0x1e92) {
        _foldBuf[foldedLen++] = 0x1e93;
      } else if (cp == 0xfb00) {
        _foldBuf[foldedLen++] = 0x0066;
        _foldBuf[foldedLen++] = 0x0066;
      } else if (cp == 0xfb01) {
        _foldBuf[foldedLen++] = 0x0066;
        _foldBuf[foldedLen++] = 0x0069;
      } else if (cp == 0xfb02) {
        _foldBuf[foldedLen++] = 0x0066;
        _foldBuf[foldedLen++] = 0x006c;
      } else if (cp == 0xfb03) {
        _foldBuf[foldedLen++] = 0x0066;
        _foldBuf[foldedLen++] = 0x0066;
        _foldBuf[foldedLen++] = 0x0069;
      } else if (cp == 0xfb04) {
        _foldBuf[foldedLen++] = 0x0066;
        _foldBuf[foldedLen++] = 0x0066;
        _foldBuf[foldedLen++] = 0x006c;
      } else if (cp == 0xfb05 || cp == 0xfb06) {
        _foldBuf[foldedLen++] = 0x0073;
        _foldBuf[foldedLen++] = 0x0074;
      } else {
        _foldBuf[foldedLen++] = cp;
      }
    }
    for (var i = 0; i < foldedLen; i++) {
      h = _fnvMixU32(h, _foldBuf[i]);
    }
    h = _fnvMixU32(h, foldedLen);

    // 6. Multi-needle substring search (4 multilingual needles)
    _h = h;
    var searchHits = 0;
    searchHits += _searchNeedle(foldedLen, _needle0, 0);
    searchHits += _searchNeedle(foldedLen, _needle1, 1);
    searchHits += _searchNeedle(foldedLen, _needle2, 2);
    searchHits += _searchNeedle(foldedLen, _needle3, 3);
    h = _fnvMixU32(_h, searchHits);

    _results[0] = nfdLen;
    _results[1] = nfcLen;
    _results[2] = graphemeCount;
    _results[3] = foldedLen;
    _results[4] = searchHits;
    _results[5] = h;
    return h;
  }

  @JSExport('unicode_editor')
  int unicodeEditor(
    JSUint32Array inputJs,
    JSUint32Array resultsJs,
    int cpLen,
  ) {
    stageUnicodeEditor(inputJs, resultsJs, cpLen);
    final h = unicodeEditorStaged();
    resultsJs.toDart.setRange(0, 6, _results);
    return h;
  }
}

void main() {
  dartKernels = createJSInteropWrapper(UnicodeEditorKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
