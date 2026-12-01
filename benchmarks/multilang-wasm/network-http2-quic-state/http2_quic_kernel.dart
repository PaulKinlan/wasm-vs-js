// HTTP/2, HPACK, QUIC, and QPACK state-machine Dart WasmGC kernel —
// exact mirror of http2_quic_kernel.c and
// benchmarks/v1/network-http2-quic-state/engine.js.

import 'dart:js_interop';
import 'dart:typed_data';

const int _stateWords = 64;
const int _pendingCap = 1024;
const int _u32 = 0xFFFFFFFF;

const int _sSchema = 0;
const int _sRecords = 1;
const int _sBytes = 2;
const int _sH2Frames = 3;
const int _sH2Settings = 4;
const int _sH2Headers = 5;
const int _sH2Cont = 6;
const int _sH2Data = 7;
const int _sH2WindowUpdate = 8;
const int _sH2Rst = 9;
const int _sHpackStatic = 10;
const int _sHpackInserts = 11;
const int _sHpackHits = 12;
const int _sHpackBytes = 13;
const int _sH2Open = 14;
const int _sH2Closed = 15;
const int _sH2DataBytes = 16;
const int _sH2Window = 17;
const int _sQuicFrames = 18;
const int _sQuicStream = 19;
const int _sQuicAck = 20;
const int _sQuicMaxData = 21;
const int _sQuicReset = 22;
const int _sQuicClose = 23;
const int _sQpackCap = 24;
const int _sQpackInserts = 25;
const int _sQpackDups = 26;
const int _sQpackBytes = 27;
const int _sQuicStreamBytes = 28;
const int _sQuicMaxValue = 29;
const int _sEvents = 30;
const int _sErrors = 31;
const int _sEventBase = 32;

@JSExport()
class Http2QuicKernels {
  final Uint8List _pending = Uint8List(_pendingCap);
  int _pos = 0;
  int _val = 0;
  int _pn = 0;

  void _pushEvent(Uint32List o, int code) {
    final i = o[_sEvents];
    o[_sEvents] = (i + 1) & _u32;
    if (i < 32) o[_sEventBase + i] = code & _u32;
  }

  void _fail(Uint32List o, int code) {
    o[_sErrors] = (o[_sErrors] + 1) & _u32;
    _pushEvent(o, 0x8000 | code);
  }

  bool _readPrefixed(Uint8List b, int end, int prefix) {
    int p = _pos;
    if (p >= end) return false;
    final mask = (1 << prefix) - 1;
    int val = b[p++] & mask;
    if (val < mask) {
      _pos = p;
      _val = val;
      return true;
    }
    int shift = 0;
    while (p < end && shift <= 28) {
      final x = b[p++];
      val = (val + ((x & 127) << shift)) & _u32;
      if ((x & 128) == 0) {
        _pos = p;
        _val = val;
        return true;
      }
      shift += 7;
    }
    _pos = p;
    return false;
  }

  bool _readQvar(Uint8List b, int end) {
    int p = _pos;
    if (p >= end) return false;
    final f = b[p];
    final count = 1 << (f >> 6);
    if (count > 4 || p + count > end) return false;
    int val = f & 63;
    p++;
    for (int i = 1; i < count; i++) {
      val = (val << 8) | b[p++];
    }
    _pos = p;
    _val = val & _u32;
    return true;
  }

  void _parseHpack(Uint8List b, int end, Uint32List o) {
    final saved = _pos;
    _pos = 0;
    while (_pos < end) {
      final first = b[_pos];
      if ((first & 128) != 0) {
        if (!_readPrefixed(b, end, 7) || _val == 0) {
          _fail(o, 11);
          _pos = saved;
          return;
        }
        final idx = _val;
        if (idx <= 61) {
          o[_sHpackStatic] = (o[_sHpackStatic] + 1) & _u32;
        } else if (idx <= 61 + o[_sHpackInserts]) {
          o[_sHpackHits] = (o[_sHpackHits] + 1) & _u32;
        } else {
          _fail(o, 12);
        }
        _pushEvent(o, 0x1100 | (idx & 255));
        continue;
      }
      if ((first & 64) != 0) {
        if (!_readPrefixed(b, end, 6)) {
          _fail(o, 13);
          _pos = saved;
          return;
        }
        final ni = _val;
        int nl = 0;
        if (ni == 0) {
          if (!_readPrefixed(b, end, 7)) {
            _fail(o, 14);
            _pos = saved;
            return;
          }
          nl = _val;
          if (_pos + nl > end) {
            _fail(o, 15);
            _pos = saved;
            return;
          }
          _pos += nl;
        } else if (ni <= 61) {
          o[_sHpackStatic] = (o[_sHpackStatic] + 1) & _u32;
        }
        if (!_readPrefixed(b, end, 7)) {
          _fail(o, 16);
          _pos = saved;
          return;
        }
        final vl = _val;
        if (_pos + vl > end) {
          _fail(o, 17);
          _pos = saved;
          return;
        }
        _pos += vl;
        o[_sHpackInserts] = (o[_sHpackInserts] + 1) & _u32;
        o[_sHpackBytes] = (o[_sHpackBytes] + nl + vl + 32) & _u32;
        _pushEvent(o, 0x1200 | (o[_sHpackInserts] & 255));
        continue;
      }
      _fail(o, 18);
      _pos = saved;
      return;
    }
    _pos = saved;
  }

  void _parseH2(Uint8List b, int start, int end, Uint32List o) {
    int p = start;
    while (p < end) {
      if (p + 9 > end) {
        _fail(o, 1);
        return;
      }
      final len = (b[p] << 16) | (b[p + 1] << 8) | b[p + 2];
      final type = b[p + 3];
      final flags = b[p + 4];
      final stream = (((b[p + 5] << 24) |
                  (b[p + 6] << 16) |
                  (b[p + 7] << 8) |
                  b[p + 8]) &
              0x7fffffff);
      p += 9;
      if (p + len > end) {
        _fail(o, 2);
        return;
      }
      final payloadOff = p;
      p += len;
      o[_sH2Frames] = (o[_sH2Frames] + 1) & _u32;
      if (type == 4) {
        if (stream != 0 || (len % 6) != 0) {
          _fail(o, 3);
        } else {
          o[_sH2Settings] = (o[_sH2Settings] + 1) & _u32;
        }
        _pushEvent(o, 0x0104);
      } else if (type == 1) {
        if (stream == 0) _fail(o, 4);
        o[_sH2Headers] = (o[_sH2Headers] + 1) & _u32;
        o[_sH2Open] = stream;
        _pn = 0;
        for (int i = 0; i < len && _pn < _pendingCap; i++) {
          _pending[_pn++] = b[payloadOff + i];
        }
        if ((flags & 4) != 0) {
          _parseHpack(_pending, _pn, o);
          _pn = 0;
        }
        _pushEvent(o, 0x0101);
      } else if (type == 9) {
        o[_sH2Cont] = (o[_sH2Cont] + 1) & _u32;
        if (_pn == 0 || stream != o[_sH2Open]) _fail(o, 5);
        for (int i = 0; i < len && _pn < _pendingCap; i++) {
          _pending[_pn++] = b[payloadOff + i];
        }
        if ((flags & 4) != 0) {
          _parseHpack(_pending, _pn, o);
          _pn = 0;
        }
        _pushEvent(o, 0x0109);
      } else if (type == 0) {
        o[_sH2Data] = (o[_sH2Data] + 1) & _u32;
        o[_sH2DataBytes] = (o[_sH2DataBytes] + len) & _u32;
        if ((flags & 1) != 0) o[_sH2Closed] = stream;
        _pushEvent(o, 0x0100);
      } else if (type == 8) {
        o[_sH2WindowUpdate] = (o[_sH2WindowUpdate] + 1) & _u32;
        if (len != 4) {
          _fail(o, 6);
        } else {
          final inc = ((b[payloadOff] << 24) |
                  (b[payloadOff + 1] << 16) |
                  (b[payloadOff + 2] << 8) |
                  b[payloadOff + 3]) &
              0x7fffffff;
          o[_sH2Window] = (o[_sH2Window] + inc) & _u32;
        }
        _pushEvent(o, 0x0108);
      } else if (type == 3) {
        o[_sH2Rst] = (o[_sH2Rst] + 1) & _u32;
        if (len != 4 || stream == 0) {
          _fail(o, 7);
        } else {
          o[_sH2Closed] = stream;
        }
        _pushEvent(o, 0x0103);
      } else {
        _fail(o, 8);
      }
    }
  }

  void _parseQpack(Uint8List b, int start, int end, Uint32List o) {
    final saved = _pos;
    _pos = start;
    while (_pos < end) {
      final first = b[_pos];
      if ((first & 0xe0) == 0x20) {
        if (!_readPrefixed(b, end, 5)) {
          _fail(o, 31);
          _pos = saved;
          return;
        }
        o[_sQpackCap] = _val;
        _pushEvent(o, 0x2201);
      } else if ((first & 0xc0) == 0x40) {
        if (!_readPrefixed(b, end, 5)) {
          _fail(o, 32);
          _pos = saved;
          return;
        }
        final nl = _val;
        if (_pos + nl > end) {
          _fail(o, 33);
          _pos = saved;
          return;
        }
        _pos += nl;
        if (!_readPrefixed(b, end, 7)) {
          _fail(o, 34);
          _pos = saved;
          return;
        }
        final vl = _val;
        if (_pos + vl > end) {
          _fail(o, 35);
          _pos = saved;
          return;
        }
        _pos += vl;
        o[_sQpackInserts] = (o[_sQpackInserts] + 1) & _u32;
        o[_sQpackBytes] = (o[_sQpackBytes] + nl + vl + 32) & _u32;
        _pushEvent(o, 0x2202);
      } else if ((first & 0xe0) == 0) {
        if (!_readPrefixed(b, end, 5)) {
          _fail(o, 36);
          _pos = saved;
          return;
        }
        final d = _val;
        if (d >= o[_sQpackInserts]) {
          _fail(o, 37);
        } else {
          o[_sQpackDups] = (o[_sQpackDups] + 1) & _u32;
          o[_sQpackBytes] = (o[_sQpackBytes] << 1) & _u32;
        }
        _pushEvent(o, 0x2203);
      } else {
        _fail(o, 38);
        _pos = saved;
        return;
      }
    }
    _pos = saved;
  }

  void _parseQuic(Uint8List b, int start, int end, Uint32List o) {
    _pos = start;
    while (_pos < end) {
      if (!_readQvar(b, end)) {
        _fail(o, 20);
        return;
      }
      final type = _val;
      o[_sQuicFrames] = (o[_sQuicFrames] + 1) & _u32;
      if ((type & 0xf8) == 8) {
        if (!_readQvar(b, end)) {
          _fail(o, 21);
          return;
        }
        final stream = _val;
        if ((type & 4) != 0) {
          if (!_readQvar(b, end)) {
            _fail(o, 22);
            return;
          }
        }
        int len = end - _pos;
        if ((type & 2) != 0) {
          if (!_readQvar(b, end)) {
            _fail(o, 23);
            return;
          }
          len = _val;
        }
        if (_pos + len > end) {
          _fail(o, 24);
          return;
        }
        final dataOff = _pos;
        _pos += len;
        o[_sQuicStream] = (o[_sQuicStream] + 1) & _u32;
        o[_sQuicStreamBytes] = (o[_sQuicStreamBytes] + len) & _u32;
        if (stream == 2) _parseQpack(b, dataOff, dataOff + len, o);
        _pushEvent(o, 0x0208 | (type & 7));
      } else if (type == 2) {
        for (int i = 0; i < 4; i++) {
          if (!_readQvar(b, end)) {
            _fail(o, 25);
            return;
          }
        }
        o[_sQuicAck] = (o[_sQuicAck] + 1) & _u32;
        _pushEvent(o, 0x0202);
      } else if (type == 0x10) {
        if (!_readQvar(b, end)) {
          _fail(o, 26);
          return;
        }
        o[_sQuicMaxData] = (o[_sQuicMaxData] + 1) & _u32;
        o[_sQuicMaxValue] = _val;
        _pushEvent(o, 0x0210);
      } else if (type == 4) {
        for (int i = 0; i < 3; i++) {
          if (!_readQvar(b, end)) {
            _fail(o, 27);
            return;
          }
        }
        o[_sQuicReset] = (o[_sQuicReset] + 1) & _u32;
        _pushEvent(o, 0x0204);
      } else if (type == 0x1c) {
        for (int i = 0; i < 2; i++) {
          if (!_readQvar(b, end)) {
            _fail(o, 28);
            return;
          }
        }
        if (!_readQvar(b, end)) {
          _fail(o, 29);
          return;
        }
        final rlen = _val;
        if (_pos + rlen > end) {
          _fail(o, 30);
          return;
        }
        _pos += rlen;
        o[_sQuicClose] = (o[_sQuicClose] + 1) & _u32;
        _pushEvent(o, 0x021c);
      } else {
        _fail(o, 39);
        return;
      }
    }
  }

  @JSExport('http2_quic_state')
  int http2QuicState(JSUint8Array inputJs, int inputLen, JSUint32Array resultJs) {
    final b = inputJs.toDart;
    final o = resultJs.toDart;
    for (int i = 0; i < _stateWords; i++) o[i] = 0;
    o[_sSchema] = 1;
    o[_sBytes] = inputLen & _u32;
    _pn = 0;

    int p = 0;
    while (p < inputLen) {
      if (p + 3 > inputLen) {
        _fail(o, 40);
        break;
      }
      final proto = b[p++];
      final len = b[p] | (b[p + 1] << 8);
      p += 2;
      if (p + len > inputLen) {
        _fail(o, 41);
        break;
      }
      o[_sRecords] = (o[_sRecords] + 1) & _u32;
      if (proto == 1) {
        _parseH2(b, p, p + len, o);
      } else if (proto == 2) {
        _parseQuic(b, p, p + len, o);
      } else {
        _fail(o, 42);
      }
      p += len;
    }
    if (_pn != 0) _fail(o, 43);
    return o[_sErrors];
  }
}

@JS('dartKernels')
external set dartKernels(JSObject value);

void main() {
  dartKernels = createJSInteropWrapper(Http2QuicKernels());
}
