// tooling-minify-format Dart WasmGC kernel — exact mirror of minify_source.c.
//
// 72-file (~507 KiB) JS, CSS, and HTML byte-level lexer, comment stripper, and
// whitespace normalizer, folding output bytes into FNV-1a (oracle 0x30152841).
//
// Results (u32 words written to caller-provided JSUint32Array):
//   [0] input_len (=518512)        [1] out_pos (=332216)
//   [2] comments_stripped (=2568)  [3] token_count (=71208)
//   [4] output_hash (=0x30152841)

import 'dart:js_interop';
import 'dart:typed_data';

const int _maxInput = 786432;
const int _maxOutput = 786432;
const int _kindJs = 0;
const int _kindCss = 1;
const int _kindHtml = 2;
const int _u32 = 0xFFFFFFFF;

bool _isWs(int b) => b == 32 || b == 9 || b == 10 || b == 13 || b == 12;

bool _isIdent(int b) =>
    (b >= 97 && b <= 122) ||
    (b >= 65 && b <= 90) ||
    (b >= 48 && b <= 57) ||
    b == 95 ||
    b == 36 ||
    b >= 128;

int _toLower(int b) => (b >= 65 && b <= 90) ? b + 32 : b;

bool _isCssPunct(int b) =>
    b == 123 ||
    b == 125 ||
    b == 58 ||
    b == 59 ||
    b == 44 ||
    b == 62 ||
    b == 43 ||
    b == 126;

@JSExport()
class MinifySourceKernels {
  final Uint8List _out = Uint8List(_maxOutput);
  final Uint32List _results = Uint32List(5);
  Uint8List _inBuf = Uint8List(0);
  int _inputLen = 0;

  int _outPos = 0;
  int _commentsStripped = 0;
  int _tokenCount = 0;

  int _readLe32(Uint8List buf, int off) {
    return buf[off] |
        (buf[off + 1] << 8) |
        (buf[off + 2] << 16) |
        (buf[off + 3] << 24);
  }

  void _emit(int b) {
    if (_outPos < _maxOutput) {
      _out[_outPos++] = b;
    }
  }

  bool _matchCiPreOpen(Uint8List src, int pos, int end) {
    if (pos + 4 > end) return false;
    if (src[pos] != 60 ||
        _toLower(src[pos + 1]) != 112 ||
        _toLower(src[pos + 2]) != 114 ||
        _toLower(src[pos + 3]) != 101) {
      return false;
    }
    if (pos + 4 == end) return true;
    final next = src[pos + 4];
    return next == 62 || _isWs(next) || next == 47;
  }

  bool _matchCiPreClose(Uint8List src, int pos, int end) {
    if (pos + 6 > end) return false;
    return src[pos] == 60 &&
        src[pos + 1] == 47 &&
        _toLower(src[pos + 2]) == 112 &&
        _toLower(src[pos + 3]) == 114 &&
        _toLower(src[pos + 4]) == 101 &&
        src[pos + 5] == 62;
  }

  void _minifyJs(Uint8List src, int start, int end) {
    var i = start;
    var lastByte = 0;
    var pendingSpace = false;

    while (i < end) {
      final b = src[i];
      if (_isWs(b)) {
        while (i < end && _isWs(src[i])) {
          i++;
        }
        pendingSpace = true;
      } else if (b == 47 && i + 1 < end && src[i + 1] == 47) {
        _commentsStripped++;
        i += 2;
        while (i < end && src[i] != 10 && src[i] != 13) {
          i++;
        }
        pendingSpace = true;
      } else if (b == 47 && i + 1 < end && src[i + 1] == 42) {
        _commentsStripped++;
        i += 2;
        while (i + 1 < end && !(src[i] == 42 && src[i + 1] == 47)) {
          i++;
        }
        if (i + 1 < end) {
          i += 2;
        } else {
          i = end;
        }
        pendingSpace = true;
      } else if (b == 39 || b == 34 || b == 96) {
        final q = b;
        if (pendingSpace && lastByte != 0) {
          if ((_isIdent(lastByte) && _isIdent(q)) ||
              (lastByte == 43 && q == 43) ||
              (lastByte == 45 && q == 45) ||
              (lastByte == 47 && q == 47)) {
            _emit(32);
          }
        }
        pendingSpace = false;
        _tokenCount++;
        _emit(q);
        i++;
        while (i < end) {
          final c = src[i++];
          _emit(c);
          if (c == 92 && i < end) {
            _emit(src[i++]);
          } else if (c == q) {
            break;
          }
        }
        lastByte = q;
        pendingSpace = false;
      } else if (_isIdent(b)) {
        if (pendingSpace && lastByte != 0) {
          if ((_isIdent(lastByte) && _isIdent(b)) ||
              (lastByte == 43 && b == 43) ||
              (lastByte == 45 && b == 45) ||
              (lastByte == 47 && b == 47)) {
            _emit(32);
          }
        }
        pendingSpace = false;
        _tokenCount++;
        while (i < end && _isIdent(src[i])) {
          final c = src[i++];
          _emit(c);
          lastByte = c;
        }
        pendingSpace = false;
      } else {
        if (pendingSpace && lastByte != 0) {
          if ((_isIdent(lastByte) && _isIdent(b)) ||
              (lastByte == 43 && b == 43) ||
              (lastByte == 45 && b == 45) ||
              (lastByte == 47 && b == 47)) {
            _emit(32);
          }
        }
        pendingSpace = false;
        _tokenCount++;
        _emit(b);
        lastByte = b;
        i++;
        pendingSpace = false;
      }
    }
  }

  void _minifyCss(Uint8List src, int start, int end) {
    var i = start;
    var lastByte = 0;
    var pendingSpace = false;

    while (i < end) {
      final b = src[i];
      if (_isWs(b)) {
        while (i < end && _isWs(src[i])) {
          i++;
        }
        pendingSpace = true;
      } else if (b == 47 && i + 1 < end && src[i + 1] == 42) {
        _commentsStripped++;
        i += 2;
        while (i + 1 < end && !(src[i] == 42 && src[i + 1] == 47)) {
          i++;
        }
        if (i + 1 < end) {
          i += 2;
        } else {
          i = end;
        }
        pendingSpace = true;
      } else if (b == 39 || b == 34) {
        final q = b;
        if (pendingSpace &&
            lastByte != 0 &&
            !_isCssPunct(lastByte) &&
            !_isCssPunct(q)) {
          _emit(32);
        }
        pendingSpace = false;
        _tokenCount++;
        _emit(q);
        i++;
        while (i < end) {
          final c = src[i++];
          _emit(c);
          if (c == 92 && i < end) {
            _emit(src[i++]);
          } else if (c == q) {
            break;
          }
        }
        lastByte = q;
        pendingSpace = false;
      } else if (_isCssPunct(b)) {
        pendingSpace = false;
        _tokenCount++;
        _emit(b);
        lastByte = b;
        i++;
      } else {
        if (pendingSpace &&
            lastByte != 0 &&
            !_isCssPunct(lastByte) &&
            !_isCssPunct(b)) {
          _emit(32);
        }
        pendingSpace = false;
        _tokenCount++;
        while (i < end &&
            !_isWs(src[i]) &&
            !_isCssPunct(src[i]) &&
            src[i] != 39 &&
            src[i] != 34 &&
            !(src[i] == 47 && i + 1 < end && src[i + 1] == 42)) {
          final c = src[i++];
          _emit(c);
          lastByte = c;
        }
        pendingSpace = false;
      }
    }
  }

  void _minifyHtml(Uint8List src, int start, int end) {
    var i = start;
    while (i < end) {
      if (i + 4 <= end &&
          src[i] == 60 &&
          src[i + 1] == 33 &&
          src[i + 2] == 45 &&
          src[i + 3] == 45) {
        _commentsStripped++;
        i += 4;
        while (i + 2 < end &&
            !(src[i] == 45 && src[i + 1] == 45 && src[i + 2] == 62)) {
          i++;
        }
        if (i + 2 < end) {
          i += 3;
        } else {
          i = end;
        }
      } else if (_matchCiPreOpen(src, i, end)) {
        _tokenCount++;
        _emit(src[i++]);
        while (i < end) {
          if (_matchCiPreClose(src, i, end)) {
            for (var k = 0; k < 6; k++) {
              _emit(src[i++]);
            }
            _tokenCount++;
            break;
          }
          _emit(src[i++]);
        }
      } else if (src[i] == 60) {
        _tokenCount++;
        _emit(60);
        i++;
        var lastTagByte = 60;
        var tagPendingSpace = false;
        while (i < end) {
          final c = src[i];
          if (c == 62) {
            _emit(62);
            i++;
            break;
          } else if (_isWs(c)) {
            while (i < end && _isWs(src[i])) {
              i++;
            }
            tagPendingSpace = true;
          } else if (c == 61) {
            tagPendingSpace = false;
            _emit(61);
            lastTagByte = 61;
            i++;
          } else if (c == 34 || c == 39) {
            final q = c;
            if (tagPendingSpace && lastTagByte != 60 && lastTagByte != 61) {
              _emit(32);
            }
            tagPendingSpace = false;
            _emit(q);
            i++;
            while (i < end) {
              final sc = src[i++];
              _emit(sc);
              if (sc == q) break;
            }
            lastTagByte = q;
          } else {
            if (tagPendingSpace && lastTagByte != 60 && lastTagByte != 61) {
              _emit(32);
            }
            tagPendingSpace = false;
            _emit(c);
            lastTagByte = c;
            i++;
          }
        }
      } else {
        final textStart = i;
        var textEnd = i;
        while (textEnd < end && src[textEnd] != 60) {
          textEnd++;
        }
        var p = textStart;
        var leadHasNl = false;
        while (p < textEnd && _isWs(src[p])) {
          if (src[p] == 10 || src[p] == 13) leadHasNl = true;
          p++;
        }
        if (p < textEnd) {
          var q = textEnd;
          var trailHasNl = false;
          while (q > p && _isWs(src[q - 1])) {
            if (src[q - 1] == 10 || src[q - 1] == 13) trailHasNl = true;
            q--;
          }
          _tokenCount++;
          if (p > textStart && !leadHasNl) _emit(32);
          var inWs = false;
          for (var k = p; k < q; k++) {
            final c = src[k];
            if (_isWs(c)) {
              if (!inWs) {
                _emit(32);
                inWs = true;
              }
            } else {
              _emit(c);
              inWs = false;
            }
          }
          if (q < textEnd && !trailHasNl) _emit(32);
        }
        i = textEnd;
      }
    }
  }

  @JSExport('stage_minify_source')
  void stageMinifySource(
    JSUint8Array inputJs,
    JSUint32Array resultsJs,
    int inputLen,
  ) {
    final src = inputJs.toDart;
    final n = src.length;
    _inBuf = Uint8List(n)..setRange(0, n, src);
    _inputLen = inputLen;
  }

  @JSExport('minify_source_staged')
  int minifySourceStaged() {
    final inputBuf = _inBuf;
    final inputLen = _inputLen;

    _outPos = 0;
    _commentsStripped = 0;
    _tokenCount = 0;

    if (inputLen < 4 || inputLen > _maxInput) {
      for (var k = 0; k < 5; k++) {
        _results[k] = 0;
      }
      return 0;
    }

    final numFiles = _readLe32(inputBuf, 0);
    if (numFiles > (inputLen - 4) ~/ 12) {
      for (var k = 0; k < 5; k++) {
        _results[k] = 0;
      }
      return 0;
    }

    for (var f = 0; f < numFiles; f++) {
      final hdr = 4 + f * 12;
      final kind = _readLe32(inputBuf, hdr);
      final off = _readLe32(inputBuf, hdr + 4);
      final len = _readLe32(inputBuf, hdr + 8);
      if (off > inputLen || len > inputLen - off) break;
      if (f > 0) _emit(10);
      final end = off + len;
      if (kind == _kindJs) {
        _minifyJs(inputBuf, off, end);
      } else if (kind == _kindCss) {
        _minifyCss(inputBuf, off, end);
      } else if (kind == _kindHtml) {
        _minifyHtml(inputBuf, off, end);
      }
    }

    var hash = 0x811c9dc5;
    for (var i = 0; i < _outPos; i++) {
      hash = ((hash ^ _out[i]) * 0x01000193) & _u32;
    }

    _results[0] = inputLen;
    _results[1] = _outPos;
    _results[2] = _commentsStripped;
    _results[3] = _tokenCount;
    _results[4] = hash;
    return _outPos;
  }

  @JSExport('minify_source_out')
  int minifySourceOut(int i) => _results[i];

  @JSExport('minify_source')
  int minifySource(
    JSUint8Array inputJs,
    JSUint32Array resultsJs,
    int inputLen,
  ) {
    stageMinifySource(inputJs, resultsJs, inputLen);
    final outPos = minifySourceStaged();
    resultsJs.toDart.setRange(0, 5, _results);
    return outPos;
  }
}

void main() {
  dartKernels = createJSInteropWrapper(MinifySourceKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
