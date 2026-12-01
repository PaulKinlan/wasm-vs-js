// Track B optimized JavaScript kernel for tooling.c-to-wasm-compile.v1.
//
// Zero-allocation byte-level single-pass recursive-descent C-to-Wasm compiler
// over the packed 20-program batch buffer. Eliminates per-program regex
// validation, string concatenation/slicing, intermediate token string arrays,
// JS expression/module Array growth, and per-program Uint8Array allocations.
// Emits 100% bit-identical WebAssembly binary modules and exact FNV-1a digest.

const MAX_EXPR_BYTES = 2048;
const _expr = new Uint8Array(MAX_EXPR_BYTES);
const _mod = new Uint8Array(4096);

const _LIT_INC = new Uint8Array([
  0x23, 0x69, 0x6e, 0x63, 0x6c, 0x75, 0x64, 0x65, 0x20, 0x22,
  0x66, 0x69, 0x78, 0x74, 0x75, 0x72, 0x65, 0x2e, 0x68, 0x22, 0x0a,
]);
const _LIT_DEF = new Uint8Array([
  0x23, 0x64, 0x65, 0x66, 0x69, 0x6e, 0x65, 0x20, 0x42, 0x41, 0x53, 0x45, 0x20,
]);
const _WASM_PREFIX = new Uint8Array([
  // Magic + version (8)
  0, 97, 115, 109, 1, 0, 0, 0,
  // Type section (7)
  1, 5, 1, 0x60, 0, 1, 0x7f,
  // Function section (4)
  3, 2, 1, 0,
  // Export section (10)
  7, 8, 1, 4, 0x74, 0x65, 0x73, 0x74, 0, 0,
]);

// Character class flags: bit 0 = space, bit 1 = ascii, bit 2 = digit, bit 3 = alpha
const _CHAR_FLAGS = new Uint8Array(256);
for (let c = 0; c < 256; c++) {
  let f = 0;
  if (c === 9 || c === 10 || c === 13 || c === 32) f |= 1;
  if (c === 9 || c === 10 || c === 13 || (c >= 32 && c <= 126)) f |= 2;
  if (c >= 48 && c <= 57) f |= 4;
  if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95) f |= 8;
  _CHAR_FLAGS[c] = f;
}

let _src = null;
let _pos = 0;
let _end = 0;
let _base = 0;
let _exprLen = 0;
let _tokens = 0;
let _ast = 0;
let _insns = 0;
let _err = 0;
let _val = 0;

function skipWs() {
  const s = _src;
  const end = _end;
  let p = _pos;
  while (p < end && (_CHAR_FLAGS[s[p]] & 1) !== 0) p++;
  _pos = p;
}

function consumeChar(c) {
  skipWs();
  if (_pos >= _end || _src[_pos] !== c) return false;
  _pos++;
  _tokens++;
  return true;
}

function consumePair(a, b) {
  skipWs();
  const p = _pos;
  if (p + 1 >= _end || _src[p] !== a || _src[p + 1] !== b) return false;
  _pos = p + 2;
  _tokens++;
  return true;
}

function consumeWord3(c0, c1, c2) {
  skipWs();
  const p = _pos;
  const s = _src;
  if (p + 3 > _end || s[p] !== c0 || s[p + 1] !== c1 || s[p + 2] !== c2) return false;
  if (p + 3 < _end && (_CHAR_FLAGS[s[p + 3]] & 12) !== 0) return false;
  _pos = p + 3;
  _tokens++;
  return true;
}

function consumeWord4(c0, c1, c2, c3) {
  skipWs();
  const p = _pos;
  const s = _src;
  if (p + 4 > _end || s[p] !== c0 || s[p + 1] !== c1 || s[p + 2] !== c2 || s[p + 3] !== c3) {
    return false;
  }
  if (p + 4 < _end && (_CHAR_FLAGS[s[p + 4]] & 12) !== 0) return false;
  _pos = p + 4;
  _tokens++;
  return true;
}

function consumeWord6(c0, c1, c2, c3, c4, c5) {
  skipWs();
  const p = _pos;
  const s = _src;
  if (
    p + 6 > _end ||
    s[p] !== c0 || s[p + 1] !== c1 || s[p + 2] !== c2 ||
    s[p + 3] !== c3 || s[p + 4] !== c4 || s[p + 5] !== c5
  ) {
    return false;
  }
  if (p + 6 < _end && (_CHAR_FLAGS[s[p + 6]] & 12) !== 0) return false;
  _pos = p + 6;
  _tokens++;
  return true;
}

function emitByte(b) {
  if (_exprLen < MAX_EXPR_BYTES) _expr[_exprLen++] = b;
  else _err = -20;
}

function emitConst(value) {
  let v = value | 0;
  emitByte(0x41);
  while (true) {
    let b = v & 0x7f;
    v >>= 7;
    const sign = (b & 0x40) !== 0;
    const more = !((v === 0 && !sign) || (v === -1 && sign));
    if (more) b |= 0x80;
    emitByte(b);
    if (!more) break;
  }
  _ast++;
  _insns++;
}

function parsePrimary() {
  skipWs();
  const p = _pos;
  const s = _src;
  if (p >= _end) return false;
  const ch = s[p];
  if (ch === 40) { // '('
    _pos = p + 1;
    _tokens++;
    if (!parseOr() || !consumeChar(41)) return false;
    return true;
  }
  if (ch === 45) { // '-'
    _pos = p + 1;
    _tokens++;
    emitByte(0x41);
    emitByte(0x00);
    _insns++;
    if (!parsePrimary()) return false;
    emitByte(0x6b);
    _ast++;
    _insns++;
    _val = (-_val) | 0;
    return true;
  }
  if (ch >= 48 && ch <= 57) {
    let parsed = 0;
    let cur = p;
    const end = _end;
    while (cur < end) {
      const c = s[cur];
      if (c < 48 || c > 57) break;
      const digit = c - 48;
      if (parsed > 214748364 || (parsed === 214748364 && digit > 7)) return false;
      parsed = parsed * 10 + digit;
      cur++;
    }
    _pos = cur;
    _tokens++;
    emitConst(parsed);
    _val = parsed | 0;
    return true;
  }
  if (consumeWord4(66, 65, 83, 69)) { // BASE
    emitConst(_base);
    _val = _base;
    return true;
  }
  return false;
}

function parseMul() {
  if (!parsePrimary()) return false;
  let acc = _val;
  while (consumeChar(42)) {
    if (!parsePrimary()) return false;
    emitByte(0x6c);
    _ast++;
    _insns++;
    acc = Math.imul(acc, _val);
  }
  _val = acc;
  return true;
}

function parseAdd() {
  if (!parseMul()) return false;
  let acc = _val;
  while (true) {
    skipWs();
    if (_pos >= _end) break;
    const op = _src[_pos];
    if (op !== 43 && op !== 45) break;
    _pos++;
    _tokens++;
    if (!parseMul()) return false;
    emitByte(op === 43 ? 0x6a : 0x6b);
    _ast++;
    _insns++;
    acc = op === 43 ? ((acc + _val) | 0) : ((acc - _val) | 0);
  }
  _val = acc;
  return true;
}

function parseShift() {
  if (!parseAdd()) return false;
  let acc = _val;
  while (true) {
    let opcode = 0;
    if (consumePair(60, 60)) opcode = 0x74;
    else if (consumePair(62, 62)) opcode = 0x75;
    else break;
    if (!parseAdd() || (_val >>> 0) >= 32) return false;
    emitByte(opcode);
    _ast++;
    _insns++;
    acc = opcode === 0x74 ? (acc << _val) : (acc >> _val);
  }
  _val = acc;
  return true;
}

function parseAnd() {
  if (!parseShift()) return false;
  let acc = _val;
  while (consumeChar(38)) {
    if (!parseShift()) return false;
    emitByte(0x71);
    _ast++;
    _insns++;
    acc &= _val;
  }
  _val = acc;
  return true;
}

function parseXor() {
  if (!parseAnd()) return false;
  let acc = _val;
  while (consumeChar(94)) {
    if (!parseAnd()) return false;
    emitByte(0x73);
    _ast++;
    _insns++;
    acc ^= _val;
  }
  _val = acc;
  return true;
}

function parseOr() {
  if (!parseXor()) return false;
  let acc = _val;
  while (consumeChar(124)) {
    if (!parseXor()) return false;
    emitByte(0x72);
    _ast++;
    _insns++;
    acc |= _val;
  }
  _val = acc;
  return true;
}

function compileOne(batch, srcOff, srcLen, hdrOff, hdrLen) {
  _err = 0;
  _exprLen = 0;
  _tokens = 0;
  _ast = 2;
  _insns = 0;

  for (let i = 0; i < srcLen; i++) {
    if ((_CHAR_FLAGS[batch[srcOff + i]] & 2) === 0) return -9;
  }
  if (srcLen < 21) return -1;
  for (let i = 0; i < 21; i++) {
    if (batch[srcOff + i] !== _LIT_INC[i]) return -1;
  }
  for (let i = 0; i < hdrLen; i++) {
    if ((_CHAR_FLAGS[batch[hdrOff + i]] & 2) === 0) return -10;
  }
  if (hdrLen < 15 || batch[hdrOff + hdrLen - 1] !== 10) return -2;
  for (let i = 0; i < 13; i++) {
    if (batch[hdrOff + i] !== _LIT_DEF[i]) return -2;
  }

  let hp = 13;
  let neg = false;
  if (batch[hdrOff + hp] === 45) {
    neg = true;
    hp++;
  }
  if (hp >= hdrLen - 1 || (_CHAR_FLAGS[batch[hdrOff + hp]] & 4) === 0) return -3;
  let base = 0;
  const maxLast = neg ? 8 : 7;
  while (hp < hdrLen - 1) {
    const c = batch[hdrOff + hp];
    if (c < 48 || c > 57) break;
    const digit = c - 48;
    if (base > 214748364 || (base === 214748364 && digit > maxLast)) return -4;
    base = base * 10 + digit;
    hp++;
  }
  if (hp !== hdrLen - 1) return -5;
  _base = neg ? ((-base) | 0) : (base | 0);

  _src = batch;
  _pos = srcOff + 21;
  _end = srcOff + srcLen;

  if (
    !consumeWord3(105, 110, 116) || // int
    !consumeWord4(116, 101, 115, 116) || // test
    !consumeChar(40) ||
    !consumeWord4(118, 111, 105, 100) || // void
    !consumeChar(41) ||
    !consumeChar(123) ||
    !consumeWord6(114, 101, 116, 117, 114, 110) || // return
    !parseOr() ||
    !consumeChar(59) ||
    !consumeChar(125)
  ) {
    return -6;
  }
  skipWs();
  if (_pos !== _end || _err !== 0) return -7;

  const exprLen = _exprLen;
  const bodyLen = exprLen + 2;
  const bodyLebLen = bodyLen < 128 ? 1 : 2;
  const codePayloadLen = 1 + bodyLebLen + bodyLen;

  _mod.set(_WASM_PREFIX, 0);
  let p = 29;
  _mod[p++] = 10;
  if (codePayloadLen < 128) {
    _mod[p++] = codePayloadLen;
  } else {
    _mod[p++] = (codePayloadLen & 0x7f) | 0x80;
    _mod[p++] = codePayloadLen >>> 7;
  }
  _mod[p++] = 1;
  if (bodyLen < 128) {
    _mod[p++] = bodyLen;
  } else {
    _mod[p++] = (bodyLen & 0x7f) | 0x80;
    _mod[p++] = bodyLen >>> 7;
  }
  _mod[p++] = 0;
  for (let i = 0; i < exprLen; i++) _mod[p++] = _expr[i];
  _mod[p++] = 0x0b;
  return p;
}

export function runCToWasmOpt(batch, batchLen, output, results) {
  if (batchLen < 4) return -100;
  const count = (batch[0] | (batch[1] << 8) | (batch[2] << 16) | (batch[3] << 24)) >>> 0;
  let pos = 4;
  let outPos = 0;
  let totalTokens = 0;
  let totalAst = 0;
  let totalInsns = 0;
  let fnv = 0x811c9dc5 | 0;

  for (let idx = 0; idx < count; idx++) {
    if (pos + 8 > batchLen) return -101;
    const srcLen = (batch[pos] | (batch[pos + 1] << 8) | (batch[pos + 2] << 16) | (batch[pos + 3] << 24)) >>> 0;
    const hdrLen = (batch[pos + 4] | (batch[pos + 5] << 8) | (batch[pos + 6] << 16) | (batch[pos + 7] << 24)) >>> 0;
    pos += 8;
    if (pos + srcLen + hdrLen > batchLen) return -102;
    const srcOff = pos;
    const hdrOff = pos + srcLen;
    pos += srcLen + hdrLen;

    const modLen = compileOne(batch, srcOff, srcLen, hdrOff, hdrLen);
    if (modLen <= 0) return modLen;
    for (let i = 0; i < modLen; i++) {
      const byte = _mod[i];
      output[outPos++] = byte;
      fnv = Math.imul(fnv ^ byte, 0x01000193);
    }
    totalTokens += _tokens;
    totalAst += _ast;
    totalInsns += _insns;
  }

  results[0] = count;
  results[1] = outPos;
  results[2] = totalTokens;
  results[3] = totalAst;
  results[4] = totalInsns;
  results[5] = fnv >>> 0;
  return outPos;
}
