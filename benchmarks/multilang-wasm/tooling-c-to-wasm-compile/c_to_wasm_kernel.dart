// Self-hosted C-to-Wasm batch compiler Dart WasmGC kernel — exact mirror of
// c_to_wasm_kernel.c and benchmarks/base/tooling-c-to-wasm-compile/compiler-js.js.

import 'dart:js_interop';
import 'dart:typed_data';

const int _maxExprBytes = 2048;
const int _maxModBytes = 4096;
const int _u32 = 0xFFFFFFFF;

Uint8List _ascii(String s) {
  final out = Uint8List(s.length);
  for (int i = 0; i < s.length; i++) out[i] = s.codeUnitAt(i);
  return out;
}

final Uint8List _litInc = _ascii('#include "fixture.h"\n');
final Uint8List _litDef = _ascii('#define BASE ');
final Uint8List _litInt = _ascii('int');
final Uint8List _litTest = _ascii('test');
final Uint8List _litVoid = _ascii('void');
final Uint8List _litReturn = _ascii('return');
final Uint8List _litBase = _ascii('BASE');

final Uint8List _wasmMagic = Uint8List.fromList([0, 97, 115, 109, 1, 0, 0, 0]);
final Uint8List _wasmType = Uint8List.fromList([1, 5, 1, 0x60, 0, 1, 0x7f]);
final Uint8List _wasmFunc = Uint8List.fromList([3, 2, 1, 0]);
final Uint8List _wasmExport = Uint8List.fromList([7, 8, 1, 4, 0x74, 0x65, 0x73, 0x74, 0, 0]);

@JSExport()
class CToWasmKernels {
  final Uint8List _expr = Uint8List(_maxExprBytes);
  final Uint8List _mod = Uint8List(_maxModBytes);

  Uint8List _stagedBatch = Uint8List(0);
  int _stagedBatchLen = 0;
  Uint8List _stagedOut = Uint8List(0);
  int _stagedOutPos = 0;
  final Uint32List _stagedRes = Uint32List(6);

  late Uint8List _src;
  int _srcOff = 0;
  int _len = 0;
  int _pos = 0;
  int _base = 0;
  int _exprLen = 0;
  int _tokens = 0;
  int _ast = 0;
  int _insns = 0;
  int _error = 0;
  int _val = 0;

  static bool _isSpace(int c) => c == 9 || c == 10 || c == 13 || c == 32;
  static bool _isAlpha(int c) =>
      (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 95;
  static bool _isDigit(int c) => c >= 48 && c <= 57;
  static bool _isAscii(int c) =>
      c == 9 || c == 10 || c == 13 || (c >= 32 && c <= 126);

  static bool _bytesEqual(Uint8List a, int aOff, Uint8List b) {
    final n = b.length;
    for (int i = 0; i < n; i++) {
      if (a[aOff + i] != b[i]) return false;
    }
    return true;
  }

  void _skipWs() {
    while (_pos < _len && _isSpace(_src[_srcOff + _pos])) {
      _pos++;
    }
  }

  bool _consumeChar(int c) {
    _skipWs();
    if (_pos >= _len || _src[_srcOff + _pos] != c) return false;
    _pos++;
    _tokens++;
    return true;
  }

  bool _consumePair(int a, int b) {
    _skipWs();
    if (_pos + 1 >= _len ||
        _src[_srcOff + _pos] != a ||
        _src[_srcOff + _pos + 1] != b) {
      return false;
    }
    _pos += 2;
    _tokens++;
    return true;
  }

  bool _consumeWord(Uint8List word) {
    _skipWs();
    final n = word.length;
    if (_pos + n > _len || !_bytesEqual(_src, _srcOff + _pos, word)) {
      return false;
    }
    if (_pos + n < _len) {
      final next = _src[_srcOff + _pos + n];
      if (_isAlpha(next) || _isDigit(next)) return false;
    }
    _pos += n;
    _tokens++;
    return true;
  }

  void _emitByte(int v) {
    if (_exprLen < _maxExprBytes) {
      _expr[_exprLen++] = v & 0xFF;
    } else {
      _error = -20;
    }
  }

  void _emitSleb(int value) {
    int v = value.toSigned(32);
    while (true) {
      int byte = v & 0x7F;
      v >>= 7;
      final sign = (byte & 0x40) != 0;
      final more = !((v == 0 && !sign) || (v == -1 && sign));
      if (more) byte |= 0x80;
      _emitByte(byte);
      if (!more) break;
    }
  }

  void _emitConst(int value) {
    _emitByte(0x41);
    _emitSleb(value);
    _ast++;
    _insns++;
  }

  bool _parsePrimary() {
    _skipWs();
    if (_consumeChar(40)) {
      if (!_parseOr() || !_consumeChar(41)) return false;
      return true;
    }
    if (_consumeChar(45)) {
      _emitByte(0x41);
      _emitByte(0x00);
      _insns++;
      if (!_parsePrimary()) return false;
      _emitByte(0x6B);
      _ast++;
      _insns++;
      _val = (-_val) & _u32;
      return true;
    }
    if (_pos < _len && _isDigit(_src[_srcOff + _pos])) {
      int parsed = 0;
      while (_pos < _len && _isDigit(_src[_srcOff + _pos])) {
        final digit = _src[_srcOff + _pos] - 48;
        _pos++;
        if (parsed > 214748364 || (parsed == 214748364 && digit > 7)) {
          return false;
        }
        parsed = parsed * 10 + digit;
      }
      _tokens++;
      _emitConst(parsed);
      _val = parsed;
      return true;
    }
    if (_consumeWord(_litBase)) {
      _emitConst(_base);
      _val = _base;
      return true;
    }
    return false;
  }

  bool _parseMul() {
    if (!_parsePrimary()) return false;
    int acc = _val;
    while (_consumeChar(42)) {
      if (!_parsePrimary()) return false;
      _emitByte(0x6C);
      _ast++;
      _insns++;
      acc = (acc * _val) & _u32;
    }
    _val = acc;
    return true;
  }

  bool _parseAdd() {
    if (!_parseMul()) return false;
    int acc = _val;
    while (true) {
      _skipWs();
      if (_pos >= _len) break;
      final op = _src[_srcOff + _pos];
      if (op != 43 && op != 45) break;
      _pos++;
      _tokens++;
      if (!_parseMul()) return false;
      _emitByte(op == 43 ? 0x6A : 0x6B);
      _ast++;
      _insns++;
      acc = (op == 43 ? acc + _val : acc - _val) & _u32;
    }
    _val = acc;
    return true;
  }

  bool _parseShift() {
    if (!_parseAdd()) return false;
    int acc = _val;
    while (true) {
      int opcode = 0;
      if (_consumePair(60, 60)) {
        opcode = 0x74;
      } else if (_consumePair(62, 62)) {
        opcode = 0x75;
      } else {
        break;
      }
      if (!_parseAdd() || _val >= 32) return false;
      _emitByte(opcode);
      _ast++;
      _insns++;
      acc = opcode == 0x74
          ? ((acc << _val) & _u32)
          : ((acc.toSigned(32) >> _val) & _u32);
    }
    _val = acc;
    return true;
  }

  bool _parseAnd() {
    if (!_parseShift()) return false;
    int acc = _val;
    while (_consumeChar(38)) {
      if (!_parseShift()) return false;
      _emitByte(0x71);
      _ast++;
      _insns++;
      acc = (acc & _val) & _u32;
    }
    _val = acc;
    return true;
  }

  bool _parseXor() {
    if (!_parseAnd()) return false;
    int acc = _val;
    while (_consumeChar(94)) {
      if (!_parseAnd()) return false;
      _emitByte(0x73);
      _ast++;
      _insns++;
      acc = (acc ^ _val) & _u32;
    }
    _val = acc;
    return true;
  }

  bool _parseOr() {
    if (!_parseXor()) return false;
    int acc = _val;
    while (_consumeChar(124)) {
      if (!_parseXor()) return false;
      _emitByte(0x72);
      _ast++;
      _insns++;
      acc = (acc | _val) & _u32;
    }
    _val = acc;
    return true;
  }

  static int _putUleb(Uint8List out, int pos, int value) {
    int p = pos;
    int v = value;
    do {
      int b = v & 0x7F;
      v >>>= 7;
      if (v != 0) b |= 0x80;
      out[p++] = b;
    } while (v != 0);
    return p;
  }

  static int _putBytes(Uint8List out, int pos, Uint8List src, int count) {
    for (int i = 0; i < count; i++) out[pos + i] = src[i];
    return pos + count;
  }

  int _compileOne(Uint8List batch, int srcOff, int srcLen, int hdrOff, int hdrLen) {
    _error = 0;
    _exprLen = 0;
    _tokens = 0;
    _ast = 2;
    _insns = 0;

    for (int i = 0; i < srcLen; i++) {
      if (!_isAscii(batch[srcOff + i])) return -9;
    }
    if (srcLen < 21 || !_bytesEqual(batch, srcOff, _litInc)) return -1;
    for (int i = 0; i < hdrLen; i++) {
      if (!_isAscii(batch[hdrOff + i])) return -10;
    }
    if (hdrLen < 15 ||
        !_bytesEqual(batch, hdrOff, _litDef) ||
        batch[hdrOff + hdrLen - 1] != 10) {
      return -2;
    }

    int hp = 13;
    bool negative = false;
    if (batch[hdrOff + hp] == 45) {
      negative = true;
      hp++;
    }
    if (hp >= hdrLen - 1 || !_isDigit(batch[hdrOff + hp])) return -3;
    int base = 0;
    final maxLast = negative ? 8 : 7;
    while (hp < hdrLen - 1 && _isDigit(batch[hdrOff + hp])) {
      final digit = batch[hdrOff + hp] - 48;
      hp++;
      if (base > 214748364 || (base == 214748364 && digit > maxLast)) return -4;
      base = base * 10 + digit;
    }
    if (hp != hdrLen - 1) return -5;
    _base = negative ? ((-base) & _u32) : (base & _u32);

    _src = batch;
    _srcOff = srcOff + 21;
    _len = srcLen - 21;
    _pos = 0;

    if (!_consumeWord(_litInt) ||
        !_consumeWord(_litTest) ||
        !_consumeChar(40) ||
        !_consumeWord(_litVoid) ||
        !_consumeChar(41) ||
        !_consumeChar(123) ||
        !_consumeWord(_litReturn) ||
        !_parseOr() ||
        !_consumeChar(59) ||
        !_consumeChar(125)) {
      return -6;
    }
    _skipWs();
    if (_pos != _len || _error != 0) return -7;

    final bodyLen = 1 + _exprLen + 1;
    final bodyLebLen = bodyLen < 128 ? 1 : 2;
    final codePayloadLen = 1 + bodyLebLen + bodyLen;
    final total = 8 + 7 + 4 + 10 + 1 + (codePayloadLen < 128 ? 1 : 2) + codePayloadLen;
    if (_maxModBytes < total) return -8;

    int p = 0;
    p = _putBytes(_mod, p, _wasmMagic, 8);
    p = _putBytes(_mod, p, _wasmType, 7);
    p = _putBytes(_mod, p, _wasmFunc, 4);
    p = _putBytes(_mod, p, _wasmExport, 10);
    _mod[p++] = 10;
    p = _putUleb(_mod, p, codePayloadLen);
    _mod[p++] = 1;
    p = _putUleb(_mod, p, bodyLen);
    _mod[p++] = 0;
    p = _putBytes(_mod, p, _expr, _exprLen);
    _mod[p++] = 0x0B;
    return p;
  }

  static int _readU32le(Uint8List b, int p) =>
      (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)) & _u32;

  @JSExport('stage_c_to_wasm_compile')
  void stageCToWasmCompile(
    JSUint8Array batchJs,
    int batchLen,
    JSUint8Array outputJs,
    JSUint32Array resultsJs,
  ) {
    final batchRaw = batchJs.toDart;
    final n = batchLen > 0 ? batchLen : 0;
    if (_stagedBatch.length < n) {
      _stagedBatch = Uint8List(n);
    }
    for (int i = 0; i < n; i++) {
      _stagedBatch[i] = batchRaw[i];
    }
    _stagedBatchLen = batchLen;
    final outCap = outputJs.toDart.length;
    if (_stagedOut.length < outCap) {
      _stagedOut = Uint8List(outCap);
    }
    _stagedOutPos = 0;
  }

  @JSExport('c_to_wasm_compile_staged')
  int cToWasmCompileStaged() {
    final batch = _stagedBatch;
    final batchLen = _stagedBatchLen;
    final output = _stagedOut;
    final results = _stagedRes;
    if (batchLen < 4) return -100;

    final count = _readU32le(batch, 0);
    int pos = 4;
    int outPos = 0;
    int totalTokens = 0;
    int totalAst = 0;
    int totalInsns = 0;
    int fnv = 0x811c9dc5;

    for (int idx = 0; idx < count; idx++) {
      if (pos + 8 > batchLen) return -101;
      final srcLen = _readU32le(batch, pos);
      final hdrLen = _readU32le(batch, pos + 4);
      pos += 8;
      if (pos + srcLen + hdrLen > batchLen) return -102;
      final srcOff = pos;
      final hdrOff = pos + srcLen;
      pos += srcLen + hdrLen;

      final modLen = _compileOne(batch, srcOff, srcLen, hdrOff, hdrLen);
      if (modLen <= 0) return modLen;
      if (outPos + modLen > output.length) return -103;
      for (int i = 0; i < modLen; i++) {
        final byte = _mod[i];
        output[outPos++] = byte;
        fnv = ((fnv ^ byte) * 0x01000193) & _u32;
      }
      totalTokens = (totalTokens + _tokens) & _u32;
      totalAst = (totalAst + _ast) & _u32;
      totalInsns = (totalInsns + _insns) & _u32;
    }

    results[0] = count;
    results[1] = outPos;
    results[2] = totalTokens;
    results[3] = totalAst;
    results[4] = totalInsns;
    results[5] = fnv;
    _stagedOutPos = outPos;
    return outPos;
  }

  @JSExport('read_c_to_wasm_compile_out')
  void readCToWasmCompileOut(
    JSUint8Array outputJs,
    JSUint32Array resultsJs,
  ) {
    final output = outputJs.toDart;
    for (int i = 0; i < _stagedOutPos; i++) {
      output[i] = _stagedOut[i];
    }
    final results = resultsJs.toDart;
    for (int i = 0; i < 6; i++) {
      results[i] = _stagedRes[i];
    }
  }

  @JSExport('c_to_wasm_compile')
  int cToWasmCompile(
    JSUint8Array batchJs,
    int batchLen,
    JSUint8Array outputJs,
    JSUint32Array resultsJs,
  ) {
    stageCToWasmCompile(batchJs, batchLen, outputJs, resultsJs);
    final outPos = cToWasmCompileStaged();
    if (outPos > 0) {
      readCToWasmCompileOut(outputJs, resultsJs);
    }
    return outPos;
  }
}

@JS('dartKernels')
external set dartKernels(JSObject value);

void main() {
  dartKernels = createJSInteropWrapper(CToWasmKernels());
}
