// serialization-protobuf-gateway Dart WasmGC kernel — exact mirror of
// protobuf_gateway_kernel.c.
//
// Walks every varint tag + payload + length prefix in the frozen 1,534,122-byte
// fixture (10,000 framed protobuf messages), decodes fields 1..11, applies the
// (active && status != 3 && id % 3 == 0) filter, and mixes the 48-byte
// per-message summary into an FNV-1a stream (oracle 0x184d983e).
//
// Results (u32 words written to caller-provided JSUint32Array):
//   [0] messages         (=10000)   [1] fields         (=170294)
//   [2] varint_bytes     (=474984)  [3] unknown_fields (=40000)
//   [4] filtered         (=1703)    [5] wire_bytes     (=1534122)
//   [6] summary_fnv1a    (=0x184d983e)  [7] status_code (0 = ok)

import 'dart:js_interop';
import 'dart:typed_data';

const int _messageCount = 10000;
const int _u32 = 0xFFFFFFFF;

@JSExport()
class ProtobufGatewayKernels {
  Uint8List _fixture = Uint8List(0);
  int _fixtureLen = 0;
  final Uint32List _results = Uint32List(8);

  int _fnv = 0;
  int _cur = 0;

  // Varint decode outputs (reused to avoid tuple allocations).
  int _vLo = 0;
  int _vHi = 0;
  int _vUsed = 0;
  int _skipVb = 0;

  // Per-message decode state.
  int _mIdLo = 0;
  int _mIdHi = 0;
  int _mActive = 0;
  int _mStatus = 0;
  int _mNameLen = 0;
  int _mTagCount = 0;
  int _mMapCount = 0;
  int _mPayloadLen = 0;
  int _mChoiceKind = 0;
  int _mNoteLen = 0;
  int _mCode = 0;

  // Per-message aggregate outputs.
  int _dFields = 0;
  int _dVarintBytes = 0;
  int _dUnknownFields = 0;

  int _readU32Le(int off) {
    return _fixture[off] |
        (_fixture[off + 1] << 8) |
        (_fixture[off + 2] << 16) |
        (_fixture[off + 3] << 24);
  }

  void _fnvReset() {
    _fnv = 0x811c9dc5;
  }

  void _fnvMixByte(int b) {
    _fnv = ((_fnv ^ b) * 0x01000193) & _u32;
  }

  void _fnvMixU32(int v) {
    _fnvMixByte(v & 0xff);
    _fnvMixByte((v >>> 8) & 0xff);
    _fnvMixByte((v >>> 16) & 0xff);
    _fnvMixByte((v >>> 24) & 0xff);
  }

  int _readVarint(int end) {
    var value = 0;
    var shift = 0;
    var bytes = 0;
    for (var i = 0; i < 10; i++) {
      if (_cur >= end) return -1;
      final b = _fixture[_cur++];
      bytes++;
      value |= (b & 0x7f) << shift;
      if ((b & 0x80) == 0) {
        _vLo = value & _u32;
        _vHi = (value >>> 32) & _u32;
        _vUsed = bytes;
        return 0;
      }
      shift += 7;
    }
    return -2;
  }

  int _skipField(int end, int wire) {
    _skipVb = 0;
    if (wire == 0) {
      if (_readVarint(end) != 0) return -1;
      _skipVb = _vUsed;
      return 0;
    }
    if (wire == 1) {
      if (_cur > end || end - _cur < 8) return -1;
      _cur += 8;
      return 0;
    }
    if (wire == 2) {
      if (_readVarint(end) != 0) return -1;
      if (_vHi != 0 || _vLo > end - _cur) return -1;
      _cur += _vLo;
      _skipVb = _vUsed;
      return 0;
    }
    if (wire == 5) {
      if (_cur > end || end - _cur < 4) return -1;
      _cur += 4;
      return 0;
    }
    return -1;
  }

  int _parseMapEntry(int start, int end) {
    _cur = start;
    while (_cur < end) {
      if (_readVarint(end) != 0) return -1;
      final wire = _vLo & 7;
      if (_skipField(end, wire) != 0) return -1;
    }
    _mMapCount++;
    return 0;
  }

  void _resetMessage() {
    _mIdLo = 0;
    _mIdHi = 0;
    _mActive = 0;
    _mStatus = 0;
    _mNameLen = 0;
    _mTagCount = 0;
    _mMapCount = 0;
    _mPayloadLen = 0;
    _mChoiceKind = 0;
    _mNoteLen = 0;
    _mCode = 0;
  }

  int _decodeMessage(int start, int end) {
    _resetMessage();
    _cur = start;
    var fields = 0;
    var varintBytes = 0;
    var unknownFields = 0;
    while (_cur < end) {
      if (_readVarint(end) != 0) return -1;
      if (_vHi != 0) return -2;
      final field = _vLo >>> 3;
      final wire = _vLo & 7;
      if (field == 0) return -3;
      fields++;
      varintBytes += _vUsed;
      if (field == 1 && wire == 0) {
        if (_readVarint(end) != 0) return -4;
        _mIdLo = _vLo;
        _mIdHi = _vHi;
        varintBytes += _vUsed;
      } else if (field == 2 && wire == 2) {
        if (_readVarint(end) != 0) return -5;
        if (_vHi != 0 || _vLo > end - _cur) return -6;
        _mNameLen = _vLo;
        _cur += _vLo;
        varintBytes += _vUsed;
      } else if (field == 3 && wire == 0) {
        if (_readVarint(end) != 0) return -7;
        _mActive = (_vLo != 0 || _vHi != 0) ? 1 : 0;
        varintBytes += _vUsed;
      } else if (field == 4 && wire == 1) {
        if (end - _cur < 8) return -8;
        _cur += 8;
      } else if (field == 5 && wire == 0) {
        if (_readVarint(end) != 0) return -9;
        _mStatus = _vLo;
        varintBytes += _vUsed;
      } else if (field == 6 && wire == 2) {
        if (_readVarint(end) != 0) return -10;
        if (_vHi != 0 || _vLo > end - _cur) return -11;
        _cur += _vLo;
        _mTagCount++;
        varintBytes += _vUsed;
      } else if (field == 7 && wire == 2) {
        if (_readVarint(end) != 0) return -12;
        if (_vHi != 0 || _vLo > end - _cur) return -13;
        final u2 = _vUsed;
        final nextCur = _cur + _vLo;
        if (_parseMapEntry(_cur, nextCur) != 0) return -14;
        _cur = nextCur;
        varintBytes += u2;
      } else if (field == 8 && wire == 2) {
        if (_readVarint(end) != 0) return -15;
        if (_vHi != 0 || _vLo > end - _cur) return -16;
        _mPayloadLen = _vLo;
        _cur += _vLo;
        varintBytes += _vUsed;
      } else if (field == 9 && wire == 2) {
        if (_readVarint(end) != 0) return -17;
        if (_vHi != 0 || _vLo > end - _cur) return -18;
        _mNoteLen = _vLo;
        _mChoiceKind = 9;
        _cur += _vLo;
        varintBytes += _vUsed;
      } else if (field == 10 && wire == 0) {
        if (_readVarint(end) != 0) return -19;
        _mCode = _vLo;
        _mChoiceKind = 10;
        varintBytes += _vUsed;
      } else if (field == 11 && wire == 5) {
        if (end - _cur < 4) return -20;
        _cur += 4;
      } else {
        if (_skipField(end, wire) != 0) return -21;
        unknownFields++;
        varintBytes += _skipVb;
      }
    }
    if (_cur != end) return -22;
    _dFields = fields;
    _dVarintBytes = varintBytes;
    _dUnknownFields = unknownFields;
    return 0;
  }

  int _mod3U64(int lo, int hi) {
    var r = 0;
    for (var i = 31; i >= 0; i--) {
      r = (r << 1) | ((hi >>> i) & 1);
      if (r >= 3) r -= 3;
    }
    for (var i = 31; i >= 0; i--) {
      r = (r << 1) | ((lo >>> i) & 1);
      if (r >= 3) r -= 3;
    }
    return r;
  }

  @JSExport('stage_protobuf_gateway')
  void stageProtobufGateway(
    JSUint8Array fixtureJs,
    JSUint32Array resultsJs,
    int fixtureLen,
  ) {
    final src = fixtureJs.toDart;
    final n = src.length;
    _fixture = Uint8List(n)..setRange(0, n, src);
    _fixtureLen = fixtureLen;
  }

  @JSExport('protobuf_gateway_staged')
  int protobufGatewayStaged() {
    final fixtureLen = _fixtureLen;

    _fnvReset();
    if (fixtureLen < 4) return -1;
    final count = _readU32Le(0);
    if (count != _messageCount) return -2;

    var msgCur = 4;
    var cMessages = 0;
    var cFields = 0;
    var cVarintBytes = 0;
    var cUnknownFields = 0;
    var cFiltered = 0;

    for (var i = 0; i < _messageCount; i++) {
      if (msgCur + 4 > fixtureLen) return -3;
      final n = _readU32Le(msgCur);
      msgCur += 4;
      if (msgCur + n > fixtureLen) return -4;
      if (_decodeMessage(msgCur, msgCur + n) != 0) return -5;
      msgCur += n;
      cMessages++;
      cFields += _dFields;
      cVarintBytes += _dVarintBytes;
      cUnknownFields += _dUnknownFields;
      final pass =
          (_mActive != 0 && _mStatus != 3 && _mod3U64(_mIdLo, _mIdHi) == 0)
              ? 1
              : 0;
      if (pass != 0) cFiltered++;
      _fnvMixU32(_mIdLo);
      _fnvMixU32(_mIdHi);
      _fnvMixU32(_mActive);
      _fnvMixU32(_mStatus);
      _fnvMixU32(_mNameLen);
      _fnvMixU32(_mTagCount);
      _fnvMixU32(_mMapCount);
      _fnvMixU32(_mPayloadLen);
      _fnvMixU32(_mChoiceKind);
      _fnvMixU32(_mNoteLen);
      _fnvMixU32(_mCode);
      _fnvMixU32(pass);
    }
    if (msgCur != fixtureLen) return -6;

    _results[0] = cMessages;
    _results[1] = cFields;
    _results[2] = cVarintBytes;
    _results[3] = cUnknownFields;
    _results[4] = cFiltered;
    _results[5] = fixtureLen;
    _results[6] = _fnv;
    _results[7] = 0;
    return 0;
  }

  @JSExport('protobuf_gateway_out')
  int protobufGatewayOut(int i) => _results[i];

  @JSExport('protobuf_gateway')
  int protobufGateway(
    JSUint8Array fixtureJs,
    JSUint32Array resultsJs,
    int fixtureLen,
  ) {
    stageProtobufGateway(fixtureJs, resultsJs, fixtureLen);
    final status = protobufGatewayStaged();
    if (status == 0) {
      resultsJs.toDart.setRange(0, 8, _results);
    }
    return status;
  }
}

void main() {
  dartKernels = createJSInteropWrapper(ProtobufGatewayKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
