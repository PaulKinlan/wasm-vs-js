// text-markdown-cms Dart WasmGC kernel — exact mirror of markdown_cms_kernel.c.
//
// Parses the frozen 10,978,068-byte 500-document Markdown corpus ('MCF1' +
// framed documents), transforms + sanitizes AST nodes against the URL and raw
// HTML allowlists, renders TOC-first canonical HTML into a WasmGC output
// buffer, and computes the FNV-1a digest over the 11,057,325-byte output
// stream (oracle 0xe5a7f519).
//
// Results (u32 words written to caller-provided JSUint32Array):
//   [0] documents        (=500)         [1] input_bytes    (=10976060)
//   [2] tokens           (=2997)        [3] ast_nodes      (=5996)
//   [4] transforms       (=1001)        [5] sanitizer_ck   (=1000)
//   [6] output_bytes     (=11057325)    [7] rejected       (=499)
//   [8] output_fnv1a     (=0xe5a7f519)  [9] status_code    (0 = ok)

import 'dart:js_interop';
import 'dart:typed_data';

const int _fixtureMagic = 0x3146434d; // "MCF1" LE
const int _documents = 500;
const int _recordFields = 6;
const int _maxRecords = 4096;
const int _maxInput = 40960;
const int _maxOutput = 12 * 1024 * 1024;
const int _u32 = 0xFFFFFFFF;

const int _tH1 = 1;
const int _tH2 = 2;
const int _tParagraph = 3;
const int _tLink = 4;
const int _tFigure = 5;
const int _tRaw = 6;

Uint8List _ascii(String s) {
  final out = Uint8List(s.length);
  for (var i = 0; i < s.length; i++) {
    out[i] = s.codeUnitAt(i);
  }
  return out;
}

final Uint8List _entAmp = _ascii('&amp;');
final Uint8List _entLt = _ascii('&lt;');
final Uint8List _entGt = _ascii('&gt;');
final Uint8List _entQuot = _ascii('&quot;');
final Uint8List _litSection = _ascii('section');

final Uint8List _urlImgPrefix = _ascii('https://images.example.test/');
final Uint8List _urlPrefixA = _ascii('https://example.test/');
final Uint8List _urlPrefixB = _ascii('https://docs.example.test/');

final Uint8List _litNavOpen =
    _ascii('<nav aria-label="Table of contents"><ol>');
final Uint8List _litLiOpen = _ascii('<li><a href="#');
final Uint8List _litCloseQuoteGt = _ascii('">');
final Uint8List _litLiClose = _ascii('</a></li>');
final Uint8List _litNavClose = _ascii('</ol></nav>');
final Uint8List _litH1Open = _ascii('<h1 id="');
final Uint8List _litH1Close = _ascii('</h1>');
final Uint8List _litH2Open = _ascii('<h2 id="');
final Uint8List _litH2Close = _ascii('</h2>');
final Uint8List _litPOpen = _ascii('<p>');
final Uint8List _litPClose = _ascii('</p>');
final Uint8List _litLinkOpen = _ascii('<p><a href="');
final Uint8List _litLinkClose = _ascii('</a></p>');
final Uint8List _litFigOpen = _ascii('<figure><img src="');
final Uint8List _litFigAlt = _ascii('" alt="');
final Uint8List _litFigClose = _ascii('"></figure>');

@JSExport()
class MarkdownCmsKernels {
  final Uint8List _out = Uint8List(_maxOutput);
  final Uint32List _ast = Uint32List(_maxRecords * _recordFields);

  late Uint8List _fixture;
  int _outAt = 0;

  // Transform outputs (reused per document).
  int _headings = 0;
  int _links = 0;
  int _figures = 0;
  int _transforms = 0;
  int _sanitizer = 0;
  int _rejected = 0;

  int _readU32Le(int off) {
    return _fixture[off] |
        (_fixture[off + 1] << 8) |
        (_fixture[off + 2] << 16) |
        (_fixture[off + 3] << 24);
  }

  void _outByteRaw(int v) {
    _out[_outAt++] = v;
  }

  void _outBytes(Uint8List p) {
    final n = p.length;
    for (var i = 0; i < n; i++) {
      _out[_outAt++] = p[i];
    }
  }

  void _outFixtureRange(int off, int n) {
    for (var i = 0; i < n; i++) {
      _out[_outAt++] = _fixture[off + i];
    }
  }

  bool _isAlnumAscii(int c) {
    return (c >= 65 && c <= 90) ||
        (c >= 97 && c <= 122) ||
        (c >= 48 && c <= 57);
  }

  int _toLowerAscii(int c) => (c >= 65 && c <= 90) ? c + 32 : c;

  int _utf8Len(int c) {
    if (c < 0x80) return 1;
    if ((c & 0xe0) == 0xc0) return 2;
    if ((c & 0xf0) == 0xe0) return 3;
    if ((c & 0xf8) == 0xf0) return 4;
    return 1;
  }

  void _writeEscaped(int off, int n) {
    for (var i = 0; i < n; i++) {
      final c = _fixture[off + i];
      if (c == 38) {
        _outBytes(_entAmp);
      } else if (c == 60) {
        _outBytes(_entLt);
      } else if (c == 62) {
        _outBytes(_entGt);
      } else if (c == 34) {
        _outBytes(_entQuot);
      } else {
        _outByteRaw(c);
      }
    }
  }

  void _writeSlug(int off, int n) {
    final startAt = _outAt;
    var dash = false;
    var i = 0;
    while (i < n) {
      final c = _fixture[off + i];
      if (c < 0x80) {
        if (_isAlnumAscii(c)) {
          _outByteRaw(_toLowerAscii(c));
          dash = false;
        } else if (_outAt > startAt && !dash) {
          _outByteRaw(45); // '-'
          dash = true;
        }
        i++;
      } else {
        if (_outAt > startAt && !dash) {
          _outByteRaw(45);
          dash = true;
        }
        i += _utf8Len(c);
      }
    }
    if (_outAt > startAt && _out[_outAt - 1] == 45) {
      _outAt--;
    }
    if (_outAt == startAt) {
      _outBytes(_litSection);
    }
  }

  bool _allowedRaw(int off, int n) {
    // <em>...</em>
    if (n >= 9 &&
        _fixture[off] == 60 &&
        _fixture[off + 1] == 101 &&
        _fixture[off + 2] == 109 &&
        _fixture[off + 3] == 62 &&
        _fixture[off + n - 5] == 60 &&
        _fixture[off + n - 4] == 47 &&
        _fixture[off + n - 3] == 101 &&
        _fixture[off + n - 2] == 109 &&
        _fixture[off + n - 1] == 62) {
      for (var i = 4; i < n - 5; i++) {
        final c = _fixture[off + i];
        if (c == 60 || c == 62) return false;
      }
      return true;
    }
    // <strong>...</strong>
    if (n >= 17 &&
        _fixture[off] == 60 &&
        _fixture[off + 1] == 115 &&
        _fixture[off + 2] == 116 &&
        _fixture[off + 3] == 114 &&
        _fixture[off + 4] == 111 &&
        _fixture[off + 5] == 110 &&
        _fixture[off + 6] == 103 &&
        _fixture[off + 7] == 62 &&
        _fixture[off + n - 9] == 60 &&
        _fixture[off + n - 8] == 47 &&
        _fixture[off + n - 7] == 115 &&
        _fixture[off + n - 6] == 116 &&
        _fixture[off + n - 5] == 114 &&
        _fixture[off + n - 4] == 111 &&
        _fixture[off + n - 3] == 110 &&
        _fixture[off + n - 2] == 103 &&
        _fixture[off + n - 1] == 62) {
      for (var i = 8; i < n - 9; i++) {
        final c = _fixture[off + i];
        if (c == 60 || c == 62) return false;
      }
      return true;
    }
    return false;
  }

  bool _hasPrefix(int off, int n, Uint8List prefix) {
    final plen = prefix.length;
    if (n < plen) return false;
    for (var i = 0; i < plen; i++) {
      if (_fixture[off + i] != prefix[i]) return false;
    }
    return true;
  }

  bool _safeUrl(int off, int n, bool image) {
    for (var i = 0; i < n; i++) {
      final c = _fixture[off + i];
      if (c <= 32 ||
          c >= 127 ||
          c == 34 ||
          c == 39 ||
          c == 60 ||
          c == 62 ||
          c == 92) {
        return false;
      }
    }
    if (image) {
      return _hasPrefix(off, n, _urlImgPrefix);
    }
    return _hasPrefix(off, n, _urlPrefixA) || _hasPrefix(off, n, _urlPrefixB);
  }

  int _parseMarkdown(int docOff, int docLen) {
    if (docLen > _maxInput) return -1;
    var nodeCount = 0;
    var nonEmpty = 0;
    var start = 0;
    for (var end = 0; end <= docLen; end++) {
      if (end != docLen && _fixture[docOff + end] != 10) continue;
      if (end == start) {
        start = end + 1;
        continue;
      }
      nonEmpty++;
      if (nonEmpty > _maxRecords) return -2;

      var type = _tParagraph;
      var textStart = start;
      var textLength = end - start;
      var urlStart = 0;
      var urlLength = 0;
      final s0 = _fixture[docOff + start];
      final s1 = (start + 1 < end) ? _fixture[docOff + start + 1] : 0;
      final s2 = (start + 2 < end) ? _fixture[docOff + start + 2] : 0;

      if (textLength >= 3 && s0 == 35 && s1 == 32) {
        type = _tH1;
        textStart = start + 2;
        textLength -= 2;
      } else if (textLength >= 4 && s0 == 35 && s1 == 35 && s2 == 32) {
        type = _tH2;
        textStart = start + 3;
        textLength -= 3;
      } else if (s0 == 60) {
        type = _tRaw;
      } else if (s0 == 91 || (textLength >= 5 && s0 == 33 && s1 == 91)) {
        final image = s0 == 33;
        var cursor = start + (image ? 1 : 0);
        final candidateTextStart = cursor + 1;
        var close = 0;
        for (; cursor + 2 < end; cursor++) {
          if (_fixture[docOff + cursor] == 93 &&
              _fixture[docOff + cursor + 1] == 40) {
            close = cursor;
            break;
          }
        }
        if (close != 0 && _fixture[docOff + end - 1] == 41) {
          type = image ? _tFigure : _tLink;
          textStart = candidateTextStart;
          textLength = close - candidateTextStart;
          urlStart = close + 2;
          urlLength = end - urlStart - 1;
        }
      }

      final base = nodeCount * _recordFields;
      _ast[base] = type;
      _ast[base + 1] = docOff + textStart;
      _ast[base + 2] = textLength;
      _ast[base + 3] = urlStart != 0 ? docOff + urlStart : 0;
      _ast[base + 4] = urlLength;
      _ast[base + 5] = 0;
      nodeCount++;
      start = end + 1;
    }
    return nodeCount;
  }

  void _transformAst(int nodeCount) {
    var headings = 0;
    var links = 0;
    var figures = 0;
    var transforms = 0;
    var sanitizer = 0;
    var rejected = 0;
    for (var i = 0; i < nodeCount; i++) {
      final base = i * _recordFields;
      final type = _ast[base];
      if (type == _tH1 || type == _tH2) {
        headings++;
        transforms++;
        _ast[base + 5] = 1;
      } else if (type == _tLink || type == _tFigure) {
        if (type == _tLink) {
          links++;
        } else {
          figures++;
        }
        transforms++;
        sanitizer++;
        final ok = _safeUrl(_ast[base + 3], _ast[base + 4], type == _tFigure);
        _ast[base + 5] = ok ? 1 : 0;
        if (!ok) rejected++;
      } else if (type == _tRaw) {
        sanitizer++;
        final ok = _allowedRaw(_ast[base + 1], _ast[base + 2]);
        _ast[base + 5] = ok ? 1 : 0;
        if (!ok) rejected++;
      } else {
        _ast[base + 5] = 1;
      }
    }
    _headings = headings;
    _links = links;
    _figures = figures;
    _transforms = transforms;
    _sanitizer = sanitizer;
    _rejected = rejected;
  }

  void _renderAst(int nodeCount, int headings) {
    if (headings != 0) {
      _outBytes(_litNavOpen);
      for (var i = 0; i < nodeCount; i++) {
        final base = i * _recordFields;
        final type = _ast[base];
        if (type == _tH1 || type == _tH2) {
          final tOff = _ast[base + 1];
          final tLen = _ast[base + 2];
          _outBytes(_litLiOpen);
          _writeSlug(tOff, tLen);
          _outBytes(_litCloseQuoteGt);
          _writeEscaped(tOff, tLen);
          _outBytes(_litLiClose);
        }
      }
      _outBytes(_litNavClose);
    }
    for (var i = 0; i < nodeCount; i++) {
      final base = i * _recordFields;
      final type = _ast[base];
      final flag = _ast[base + 5];
      final tOff = _ast[base + 1];
      final tLen = _ast[base + 2];
      if (type == _tH1) {
        _outBytes(_litH1Open);
        _writeSlug(tOff, tLen);
        _outBytes(_litCloseQuoteGt);
        _writeEscaped(tOff, tLen);
        _outBytes(_litH1Close);
      } else if (type == _tH2) {
        _outBytes(_litH2Open);
        _writeSlug(tOff, tLen);
        _outBytes(_litCloseQuoteGt);
        _writeEscaped(tOff, tLen);
        _outBytes(_litH2Close);
      } else if (type == _tParagraph) {
        _outBytes(_litPOpen);
        _writeEscaped(tOff, tLen);
        _outBytes(_litPClose);
      } else if (type == _tLink && flag != 0) {
        _outBytes(_litLinkOpen);
        _writeEscaped(_ast[base + 3], _ast[base + 4]);
        _outBytes(_litCloseQuoteGt);
        _writeEscaped(tOff, tLen);
        _outBytes(_litLinkClose);
      } else if (type == _tFigure && flag != 0) {
        _outBytes(_litFigOpen);
        _writeEscaped(_ast[base + 3], _ast[base + 4]);
        _outBytes(_litFigAlt);
        _writeEscaped(tOff, tLen);
        _outBytes(_litFigClose);
      } else if (type == _tRaw && flag != 0) {
        _outFixtureRange(tOff, tLen);
      }
    }
  }

  Uint8List _stagedFixture = Uint8List(0);
  int _stagedFixtureLen = 0;
  final Uint32List _stagedResults = Uint32List(10);

  @JSExport('stage_markdown_cms_render')
  void stageMarkdownCmsRender(
    JSUint8Array fixtureJs,
    JSUint32Array resultsJs,
    int fixtureLen,
  ) {
    final raw = fixtureJs.toDart;
    final n = fixtureLen > 0 ? fixtureLen : 0;
    if (_stagedFixture.length < n) {
      _stagedFixture = Uint8List(n);
    }
    for (var i = 0; i < n; i++) {
      _stagedFixture[i] = raw[i];
    }
    _fixture = _stagedFixture;
    _stagedFixtureLen = fixtureLen;
  }

  @JSExport('markdown_cms_render_staged')
  int markdownCmsRenderStaged() {
    final fixtureLen = _stagedFixtureLen;
    _outAt = 0;
    if (fixtureLen < 8) return -1;
    if (_readU32Le(0) != _fixtureMagic) return -2;
    if (_readU32Le(4) != _documents) return -3;

    var cur = 8;
    var cDocs = 0;
    var cInputBytes = 0;
    var cTokens = 0;
    var cAstNodes = 0;
    var cTransforms = 0;
    var cSanitizer = 0;
    var cRejected = 0;

    for (var d = 0; d < _documents; d++) {
      if (cur + 4 > fixtureLen) return -4;
      final docLen = _readU32Le(cur);
      cur += 4;
      if (cur + docLen > fixtureLen) return -5;
      final nodeCount = _parseMarkdown(cur, docLen);
      if (nodeCount < 0) return -6;
      _transformAst(nodeCount);
      _renderAst(nodeCount, _headings);
      cDocs++;
      cInputBytes += docLen;
      cTokens += nodeCount;
      cAstNodes += nodeCount +
          _headings * 2 +
          (_headings != 0 ? 2 : 0) +
          _links +
          _figures;
      cTransforms += _transforms;
      cSanitizer += _sanitizer;
      cRejected += _rejected;
      cur += docLen;
    }
    if (cur != fixtureLen) return -7;

    var fnv = 0x811c9dc5;
    for (var i = 0; i < _outAt; i++) {
      fnv = ((fnv ^ _out[i]) * 0x01000193) & _u32;
    }

    _stagedResults[0] = cDocs;
    _stagedResults[1] = cInputBytes;
    _stagedResults[2] = cTokens;
    _stagedResults[3] = cAstNodes;
    _stagedResults[4] = cTransforms;
    _stagedResults[5] = cSanitizer;
    _stagedResults[6] = _outAt;
    _stagedResults[7] = cRejected;
    _stagedResults[8] = fnv;
    _stagedResults[9] = 0;
    return 0;
  }

  @JSExport('read_markdown_cms_render_out')
  void readMarkdownCmsRenderOut(JSUint32Array resultsJs) {
    final results = resultsJs.toDart;
    for (var i = 0; i < 10; i++) {
      results[i] = _stagedResults[i];
    }
  }

  @JSExport('markdown_cms_render')
  int markdownCmsRender(
    JSUint8Array fixtureJs,
    JSUint32Array resultsJs,
    int fixtureLen,
  ) {
    stageMarkdownCmsRender(fixtureJs, resultsJs, fixtureLen);
    final ret = markdownCmsRenderStaged();
    if (ret == 0) {
      readMarkdownCmsRenderOut(resultsJs);
    }
    return ret;
  }
}

void main() {
  dartKernels = createJSInteropWrapper(MarkdownCmsKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
