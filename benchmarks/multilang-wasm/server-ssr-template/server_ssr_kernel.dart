// server-ssr-template-v1 Dart WasmGC kernel — exact mirror of
// server_ssr_kernel.c.
//
// Parses the frozen 91,442-byte 1,000-record catalog fixture, validates every
// UTF-8 string field, renders every HTML response body with text/attribute/URL
// escaping and decimal/price/date formatting into a WasmGC output buffer, and
// computes the FNV-1a digest of the framed output stream (oracle 0x7c5fa247).
//
// Results (u32 words written to caller-provided JSUint32Array):
//   [0] responses (=1000)             [1] parsed_fields (=7000)
//   [2] template_tokens (=23000)      [3] text_escapes (=2000)
//   [4] attribute_escapes (=1000)     [5] url_escapes (=2000)
//   [6] integer_formats (=4000)       [7] date_formats (=2000)
//   [8] input_bytes (=91442)          [9] output_bytes (=426192)
//   [10] output_fnv1a (=0x7c5fa247)   [11] status_code (0 = ok)

import 'dart:js_interop';
import 'dart:typed_data';

const int _fixtureMagic = 0x31465353;
const int _outputMagic = 0x314f5353;
const int _records = 1000;
const int _tokensPerResponse = 23;
const int _maxOutputBytes = 524288;
const int _u32 = 0xFFFFFFFF;

Uint8List _ascii(String s) {
  final out = Uint8List(s.length);
  for (var i = 0; i < s.length; i++) {
    out[i] = s.codeUnitAt(i);
  }
  return out;
}

final Uint8List _litHeader =
    _ascii('<!doctype html><html lang="en"><body><article data-product="');
final Uint8List _litH1Open = _ascii('"><h1>');
final Uint8List _litUserOpen = _ascii('</h1><p data-user="');
final Uint8List _litAria = _ascii('" aria-label="Catalog for ');
final Uint8List _litHello = _ascii('">Hello, ');
final Uint8List _litPriceOpen = _ascii('.</p><p class="price" data-cents="');
final Uint8List _litUsd = _ascii('">USD ');
final Uint8List _litHrefOpen = _ascii('</p><a href="/catalog/');
final Uint8List _litQueryFor = _ascii('?for=');
final Uint8List _litTimeOpen = _ascii('">Open</a><time datetime="');
final Uint8List _litTimeMid = _ascii('">');
final Uint8List _litFooter = _ascii('</time></article></body></html>');

final Uint8List _entAmp = _ascii('&amp;');
final Uint8List _entLt = _ascii('&lt;');
final Uint8List _entGt = _ascii('&gt;');
final Uint8List _entQuot = _ascii('&quot;');
final Uint8List _entApos = _ascii('&#39;');
final Uint8List _hexUpper = _ascii('0123456789ABCDEF');

@JSExport()
class ServerSsrKernels {
  final Uint8List _out = Uint8List(_maxOutputBytes);
  final Uint8List _digits = Uint8List(10);

  Uint8List _fixture = Uint8List(0);
  int _fixtureLen = 0;
  final Uint32List _results = Uint32List(12);

  int _outAt = 0;
  bool _outFailed = false;
  int _cur = 0;
  bool _curFailed = false;

  int _cTextEscapes = 0;
  int _cAttributeEscapes = 0;
  int _cUrlEscapes = 0;
  int _cIntegerFormats = 0;
  int _cDateFormats = 0;

  // String parse outputs (reused across calls).
  int _strOff = 0;
  int _strLen = 0;

  int _readU32Le(int off) {
    return _fixture[off] |
        (_fixture[off + 1] << 8) |
        (_fixture[off + 2] << 16) |
        (_fixture[off + 3] << 24);
  }

  void _outByte(int v) {
    if (_outFailed) return;
    if (_outAt >= _maxOutputBytes) {
      _outFailed = true;
      return;
    }
    _out[_outAt++] = v & 0xff;
  }

  void _outBytes(Uint8List p) {
    if (_outFailed) return;
    final n = p.length;
    if (_outAt + n > _maxOutputBytes) {
      _outFailed = true;
      return;
    }
    for (var i = 0; i < n; i++) {
      _out[_outAt++] = p[i];
    }
  }

  void _outU32Le(int v) {
    _outByte(v & 0xff);
    _outByte((v >>> 8) & 0xff);
    _outByte((v >>> 16) & 0xff);
    _outByte((v >>> 24) & 0xff);
  }

  void _outOverwriteU32Le(int at, int v) {
    _out[at] = v & 0xff;
    _out[at + 1] = (v >>> 8) & 0xff;
    _out[at + 2] = (v >>> 16) & 0xff;
    _out[at + 3] = (v >>> 24) & 0xff;
  }

  void _writeDecimal(int value, int minimum) {
    var v = value;
    var n = 0;
    do {
      _digits[n++] = 48 + (v % 10);
      v ~/= 10;
    } while (v != 0 || n < minimum);
    while (n > 0) {
      _outByte(_digits[--n]);
    }
  }

  void _writeTextEscaped(int off, int n) {
    for (var i = 0; i < n; i++) {
      final c = _fixture[off + i];
      if (c == 38) {
        _outBytes(_entAmp);
      } else if (c == 60) {
        _outBytes(_entLt);
      } else if (c == 62) {
        _outBytes(_entGt);
      } else {
        _outByte(c);
      }
    }
  }

  void _writeAttrEscaped(int off, int n) {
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
      } else if (c == 39) {
        _outBytes(_entApos);
      } else {
        _outByte(c);
      }
    }
  }

  bool _isUnreserved(int c) {
    return (c >= 65 && c <= 90) ||
        (c >= 97 && c <= 122) ||
        (c >= 48 && c <= 57) ||
        c == 45 ||
        c == 46 ||
        c == 95 ||
        c == 126;
  }

  void _writeUrlComponent(int off, int n) {
    for (var i = 0; i < n; i++) {
      final c = _fixture[off + i];
      if (_isUnreserved(c)) {
        _outByte(c);
      } else {
        _outByte(37);
        _outByte(_hexUpper[c >>> 4]);
        _outByte(_hexUpper[c & 15]);
      }
    }
  }

  bool _writeDate(int ymd) {
    final year = ymd ~/ 10000;
    final month = (ymd ~/ 100) % 100;
    final day = ymd % 100;
    if (year < 2026 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 28) {
      return false;
    }
    _writeDecimal(year, 4);
    _outByte(45);
    _writeDecimal(month, 2);
    _outByte(45);
    _writeDecimal(day, 2);
    return true;
  }

  void _writePrice(int cents) {
    _writeDecimal(cents ~/ 100, 1);
    _outByte(46);
    _writeDecimal(cents % 100, 2);
  }

  bool _validUtf8(int off, int n) {
    var i = 0;
    while (i < n) {
      final c = _fixture[off + i];
      i++;
      if (c < 0x80) continue;
      int need;
      int min;
      int value;
      if ((c & 0xe0) == 0xc0) {
        need = 1;
        min = 0x80;
        value = c & 0x1f;
      } else if ((c & 0xf0) == 0xe0) {
        need = 2;
        min = 0x800;
        value = c & 0x0f;
      } else if ((c & 0xf8) == 0xf0) {
        need = 3;
        min = 0x10000;
        value = c & 0x07;
      } else {
        return false;
      }
      if (i + need > n) return false;
      for (var j = 0; j < need; j++) {
        final d = _fixture[off + i];
        i++;
        if ((d & 0xc0) != 0x80) return false;
        value = (value << 6) | (d & 0x3f);
      }
      if (value < min || value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff)) {
        return false;
      }
    }
    return true;
  }

  int _parseU32(int end) {
    if (_curFailed || _cur > end || end - _cur < 4) {
      _curFailed = true;
      return 0;
    }
    final v = _readU32Le(_cur);
    _cur += 4;
    return v;
  }

  void _parseString(int end) {
    final length = _parseU32(end);
    if (_curFailed || length > 65536 || _cur > end || length > end - _cur) {
      _curFailed = true;
      return;
    }
    if (!_validUtf8(_cur, length)) {
      _curFailed = true;
      return;
    }
    _strOff = _cur;
    _strLen = length;
    _cur += length;
  }

  bool _renderRecord(
    int productId,
    int userId,
    int priceCents,
    int dateYmd,
    int nameOff,
    int nameN,
    int userOff,
    int userN,
    int slugOff,
    int slugN,
  ) {
    _outBytes(_litHeader);
    _writeDecimal(productId, 1);
    _cIntegerFormats++;
    _outBytes(_litH1Open);
    _writeTextEscaped(nameOff, nameN);
    _cTextEscapes++;
    _outBytes(_litUserOpen);
    _writeDecimal(userId, 1);
    _cIntegerFormats++;
    _outBytes(_litAria);
    _writeAttrEscaped(userOff, userN);
    _cAttributeEscapes++;
    _outBytes(_litHello);
    _writeTextEscaped(userOff, userN);
    _cTextEscapes++;
    _outBytes(_litPriceOpen);
    _writeDecimal(priceCents, 1);
    _cIntegerFormats++;
    _outBytes(_litUsd);
    _writePrice(priceCents);
    _cIntegerFormats++;
    _outBytes(_litHrefOpen);
    _writeUrlComponent(slugOff, slugN);
    _cUrlEscapes++;
    _outBytes(_litQueryFor);
    _writeUrlComponent(userOff, userN);
    _cUrlEscapes++;
    _outBytes(_litTimeOpen);
    if (!_writeDate(dateYmd)) return false;
    _cDateFormats++;
    _outBytes(_litTimeMid);
    if (!_writeDate(dateYmd)) return false;
    _cDateFormats++;
    _outBytes(_litFooter);
    return !_outFailed;
  }

  @JSExport('stage_ssr_render')
  void stageSsrRender(
    JSUint8Array fixtureJs,
    JSUint32Array resultsJs,
    int fixtureLen,
  ) {
    final src = fixtureJs.toDart;
    final n = src.length;
    _fixture = Uint8List(n)..setRange(0, n, src);
    _fixtureLen = fixtureLen;
  }

  @JSExport('ssr_render_staged')
  int ssrRenderStaged() {
    final fixtureLen = _fixtureLen;

    _outAt = 0;
    _outFailed = false;
    _cur = 0;
    _curFailed = false;
    _cTextEscapes = 0;
    _cAttributeEscapes = 0;
    _cUrlEscapes = 0;
    _cIntegerFormats = 0;
    _cDateFormats = 0;

    if (fixtureLen < 8) return -1;
    if (_parseU32(fixtureLen) != _fixtureMagic || _curFailed) return -2;
    if (_parseU32(fixtureLen) != _records || _curFailed) return -3;

    _outU32Le(_outputMagic);
    _outU32Le(_records);
    if (_outFailed) return -4;

    for (var index = 0; index < _records; index++) {
      final productId = _parseU32(fixtureLen);
      final userId = _parseU32(fixtureLen);
      final priceCents = _parseU32(fixtureLen);
      final dateYmd = _parseU32(fixtureLen);
      _parseString(fixtureLen);
      final nameOff = _strOff;
      final nameN = _strLen;
      _parseString(fixtureLen);
      final userOff = _strOff;
      final userN = _strLen;
      _parseString(fixtureLen);
      final slugOff = _strOff;
      final slugN = _strLen;
      if (_curFailed) return -5;

      final lengthAt = _outAt;
      _outU32Le(0);
      final start = _outAt;
      if (!_renderRecord(
        productId,
        userId,
        priceCents,
        dateYmd,
        nameOff,
        nameN,
        userOff,
        userN,
        slugOff,
        slugN,
      )) {
        return -6;
      }
      final bodyLen = _outAt - start;
      _outOverwriteU32Le(lengthAt, bodyLen);
    }

    if (_curFailed || _cur != fixtureLen) return -7;
    if (_outFailed) return -8;

    var fnv = 0x811c9dc5;
    for (var i = 0; i < _outAt; i++) {
      fnv = ((fnv ^ _out[i]) * 0x01000193) & _u32;
    }

    _results[0] = _records;
    _results[1] = _records * 7;
    _results[2] = _records * _tokensPerResponse;
    _results[3] = _cTextEscapes;
    _results[4] = _cAttributeEscapes;
    _results[5] = _cUrlEscapes;
    _results[6] = _cIntegerFormats;
    _results[7] = _cDateFormats;
    _results[8] = fixtureLen;
    _results[9] = _outAt;
    _results[10] = fnv;
    _results[11] = 0;
    return 0;
  }

  @JSExport('ssr_render_out')
  int ssrRenderOut(int i) => _results[i];

  @JSExport('ssr_render')
  int ssrRender(
    JSUint8Array fixtureJs,
    JSUint32Array resultsJs,
    int fixtureLen,
  ) {
    stageSsrRender(fixtureJs, resultsJs, fixtureLen);
    final status = ssrRenderStaged();
    if (status == 0) {
      resultsJs.toDart.setRange(0, 12, _results);
    }
    return status;
  }
}

void main() {
  dartKernels = createJSInteropWrapper(ServerSsrKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
