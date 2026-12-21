// HTTP/2, HPACK, QUIC, and QPACK state-machine Dart WasmGC kernel —
// exact mirror of http2_quic_kernel.c and
// benchmarks/v1/network-http2-quic-state/engine.js.
//
// The kernel runs on a Dart Uint8List the input was copied into before timing
// (stage_http2_quic_state), as the linear-memory variants run on a copy in
// their memory; the harness then times http2_quic_state_staged and reads the
// 64 state words back with read_http2_quic_state_out.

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
  // The staged input, and the lists the kernel writes.
  static Uint8List _input = Uint8List(0);
  static int _inputLen = 0;
  static Uint32List _state = Uint32List(0);
  static Uint8List _pending = Uint8List(0);

  // The parser's cursor state. The parsing helpers below take the lists as
  // parameters, so they are static, and so is the state they share.
  static int _pos = 0;
  static int _val = 0;
  static int _pn = 0;

  /// Copies the input into a Dart list and allocates the state words and the
  /// pending header block. The harness calls this once, before timing, the
  /// way it writes the input into a linear-memory module. Of the result
  /// argument only the length is used.
  @JSExport('stage_http2_quic_state')
  void stageHttp2QuicState(
    JSUint8Array inputJs,
    int inputLen,
    JSUint32Array resultJs,
  ) {
    _input = Uint8List(inputLen)..setRange(0, inputLen, inputJs.toDart);
    _inputLen = inputLen;
    _state = Uint32List(resultJs.toDart.length);
    _pending = Uint8List(_pendingCap);
  }

  /// The timed kernel: parses the staged input and returns the error count.
  /// The kernel does not modify its input, so nothing is restored.
  @JSExport('http2_quic_state_staged')
  int http2QuicStateStaged() {
    final b = _input;
    final inputLen = _inputLen;
    final o = _state;
    final pending = _pending;
    return _http2QuicState(b, inputLen, o, pending);
  }

  /// Copies the state words of the last run to the caller, for the output
  /// check.
  @JSExport('read_http2_quic_state_out')
  void readHttp2QuicStateOut(JSUint32Array resultJs) {
    resultJs.toDart.setRange(0, _state.length, _state);
  }

  /// Stages, parses and reads back in one call, for callers that pass the
  /// arrays along.
  @JSExport('http2_quic_state')
  int http2QuicState(
    JSUint8Array inputJs,
    int inputLen,
    JSUint32Array resultJs,
  ) {
    stageHttp2QuicState(inputJs, inputLen, resultJs);
    final errors = http2QuicStateStaged();
    readHttp2QuicStateOut(resultJs);
    return errors;
  }

  static void _pushEvent(Uint32List o, int code) {
    final i = o[_sEvents];
    o[_sEvents] = (i + 1) & _u32;
    if (i < 32) o[_sEventBase + i] = code & _u32;
  }

  static void _fail(Uint32List o, int code) {
    o[_sErrors] = (o[_sErrors] + 1) & _u32;
    _pushEvent(o, 0x8000 | code);
  }

  static bool _readPrefixed(Uint8List b, int end, int prefix) {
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

  static bool _readQvar(Uint8List b, int end) {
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

  static void _parseHpack(Uint8List b, int end, Uint32List o) {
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

  static void _parseH2(
    Uint8List b,
    int start,
    int end,
    Uint32List o,
    Uint8List pending,
  ) {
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
          pending[_pn++] = b[payloadOff + i];
        }
        if ((flags & 4) != 0) {
          _parseHpack(pending, _pn, o);
          _pn = 0;
        }
        _pushEvent(o, 0x0101);
      } else if (type == 9) {
        o[_sH2Cont] = (o[_sH2Cont] + 1) & _u32;
        if (_pn == 0 || stream != o[_sH2Open]) _fail(o, 5);
        for (int i = 0; i < len && _pn < _pendingCap; i++) {
          pending[_pn++] = b[payloadOff + i];
        }
        if ((flags & 4) != 0) {
          _parseHpack(pending, _pn, o);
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

  static void _parseQpack(Uint8List b, int start, int end, Uint32List o) {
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

  static void _parseQuic(Uint8List b, int start, int end, Uint32List o) {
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

  static int _http2QuicState(
    Uint8List b,
    int inputLen,
    Uint32List o,
    Uint8List pending,
  ) {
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
        _parseH2(b, p, p + len, o, pending);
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
