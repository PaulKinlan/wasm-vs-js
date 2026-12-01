// AssemblyScript Track A kernel for tooling.c-to-wasm-compile.v1.
// Bit-identical mirror of c_to_wasm_kernel.c using fixed linear-memory buffers.

const MAX_BATCH_BYTES: u32 = 16384;
const MAX_OUT_BYTES: u32 = 16384;
const MAX_EXPR_BYTES: u32 = 2048;
const MAX_MOD_BYTES: u32 = 4096;

// Fixed linear-memory layout starting at 64 KiB (no heap allocations):
//   INPUT_OFF:  u8[16384] @ 65536..81920
//   OUTPUT_OFF: u8[16384] @ 81920..98304
//   EXPR_OFF:   u8[2048]  @ 98304..100352
//   MOD_OFF:    u8[4096]  @ 100352..104448
//   RESULT_OFF: u32[6]    @ 104448..104472
// Total = 104,472 bytes -> 2 Wasm pages (131,072 bytes).
const INPUT_OFF: usize = 65536;
const OUTPUT_OFF: usize = 81920;
const EXPR_OFF: usize = 98304;
const MOD_OFF: usize = 100352;
const RESULT_OFF: usize = 104448;

const LIT_INC: usize = memory.data<u8>([
  0x23, 0x69, 0x6e, 0x63, 0x6c, 0x75, 0x64, 0x65, 0x20, 0x22,
  0x66, 0x69, 0x78, 0x74, 0x75, 0x72, 0x65, 0x2e, 0x68, 0x22, 0x0a,
]); // "#include \"fixture.h\"\n" (21)
const LIT_DEF: usize = memory.data<u8>([
  0x23, 0x64, 0x65, 0x66, 0x69, 0x6e, 0x65, 0x20, 0x42, 0x41, 0x53, 0x45, 0x20,
]); // "#define BASE " (13)
const LIT_INT: usize = memory.data<u8>([0x69, 0x6e, 0x74]); // "int"
const LIT_TEST: usize = memory.data<u8>([0x74, 0x65, 0x73, 0x74]); // "test"
const LIT_VOID: usize = memory.data<u8>([0x76, 0x6f, 0x69, 0x64]); // "void"
const LIT_RETURN: usize = memory.data<u8>([0x72, 0x65, 0x74, 0x75, 0x72, 0x6e]); // "return"
const LIT_BASE: usize = memory.data<u8>([0x42, 0x41, 0x53, 0x45]); // "BASE"

const WASM_MAGIC: usize = memory.data<u8>([0, 97, 115, 109, 1, 0, 0, 0]);
const WASM_TYPE: usize = memory.data<u8>([1, 5, 1, 0x60, 0, 1, 0x7f]);
const WASM_FUNC: usize = memory.data<u8>([3, 2, 1, 0]);
const WASM_EXPORT: usize = memory.data<u8>([7, 8, 1, 4, 0x74, 0x65, 0x73, 0x74, 0, 0]);

let gSrc: usize = 0;
let gLen: u32 = 0;
let gPos: u32 = 0;
let gBase: u32 = 0;
let gExprLen: u32 = 0;
let gTokens: u32 = 0;
let gAst: u32 = 0;
let gInsns: u32 = 0;
let gError: i32 = 0;
let gVal: u32 = 0;

@inline function isSpace(c: u32): bool {
  return c == 9 || c == 10 || c == 13 || c == 32;
}
@inline function isAlpha(c: u32): bool {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 95;
}
@inline function isDigit(c: u32): bool {
  return c >= 48 && c <= 57;
}
@inline function isAscii(c: u32): bool {
  return c == 9 || c == 10 || c == 13 || (c >= 32 && c <= 126);
}

function bytesEqual(a: usize, b: usize, n: u32): bool {
  for (let i: u32 = 0; i < n; i++) {
    if (load<u8>(a + <usize>i) != load<u8>(b + <usize>i)) return false;
  }
  return true;
}

@inline function skipWs(): void {
  while (gPos < gLen && isSpace(<u32>load<u8>(gSrc + <usize>gPos))) gPos++;
}

function consumeChar(c: u32): bool {
  skipWs();
  if (gPos >= gLen || <u32>load<u8>(gSrc + <usize>gPos) != c) return false;
  gPos++;
  gTokens++;
  return true;
}

function consumePair(a: u32, b: u32): bool {
  skipWs();
  if (
    gPos + 1 >= gLen ||
    <u32>load<u8>(gSrc + <usize>gPos) != a ||
    <u32>load<u8>(gSrc + <usize>(gPos + 1)) != b
  ) {
    return false;
  }
  gPos += 2;
  gTokens++;
  return true;
}

function consumeWord(word: usize, n: u32): bool {
  skipWs();
  if (gPos + n > gLen || !bytesEqual(gSrc + <usize>gPos, word, n)) return false;
  if (gPos + n < gLen) {
    const next: u32 = <u32>load<u8>(gSrc + <usize>(gPos + n));
    if (isAlpha(next) || isDigit(next)) return false;
  }
  gPos += n;
  gTokens++;
  return true;
}

@inline function emitByte(v: u8): void {
  if (gExprLen < MAX_EXPR_BYTES) {
    store<u8>(EXPR_OFF + <usize>gExprLen, v);
    gExprLen++;
  } else {
    gError = -20;
  }
}

function emitSleb(value: i32): void {
  let v: i32 = value;
  while (true) {
    let b: u32 = <u32>(v & 0x7f);
    v >>= 7;
    const sign: bool = (b & 0x40) != 0;
    const more: bool = !((v == 0 && !sign) || (v == -1 && sign));
    if (more) b |= 0x80;
    emitByte(<u8>b);
    if (!more) break;
  }
}

function emitConst(value: u32): void {
  emitByte(0x41);
  emitSleb(<i32>value);
  gAst++;
  gInsns++;
}

function parsePrimary(): bool {
  skipWs();
  if (consumeChar(40)) { // '('
    if (!parseOr() || !consumeChar(41)) return false; // ')'
    return true;
  }
  if (consumeChar(45)) { // '-'
    emitByte(0x41);
    emitByte(0x00);
    gInsns++;
    if (!parsePrimary()) return false;
    emitByte(0x6b);
    gAst++;
    gInsns++;
    gVal = 0 - gVal;
    return true;
  }
  if (gPos < gLen && isDigit(<u32>load<u8>(gSrc + <usize>gPos))) {
    let parsed: u32 = 0;
    while (gPos < gLen && isDigit(<u32>load<u8>(gSrc + <usize>gPos))) {
      const digit: u32 = <u32>load<u8>(gSrc + <usize>gPos) - 48;
      gPos++;
      if (parsed > 214748364 || (parsed == 214748364 && digit > 7)) return false;
      parsed = parsed * 10 + digit;
    }
    gTokens++;
    emitConst(parsed);
    gVal = parsed;
    return true;
  }
  if (consumeWord(LIT_BASE, 4)) {
    emitConst(gBase);
    gVal = gBase;
    return true;
  }
  return false;
}

function parseMul(): bool {
  if (!parsePrimary()) return false;
  let acc: u32 = gVal;
  while (consumeChar(42)) { // '*'
    if (!parsePrimary()) return false;
    emitByte(0x6c);
    gAst++;
    gInsns++;
    acc = acc * gVal;
  }
  gVal = acc;
  return true;
}

function parseAdd(): bool {
  if (!parseMul()) return false;
  let acc: u32 = gVal;
  while (true) {
    skipWs();
    const op: u32 = gPos < gLen ? <u32>load<u8>(gSrc + <usize>gPos) : 0;
    if (op != 43 && op != 45) break; // '+', '-'
    gPos++;
    gTokens++;
    if (!parseMul()) return false;
    emitByte(op == 43 ? 0x6a : 0x6b);
    gAst++;
    gInsns++;
    acc = op == 43 ? acc + gVal : acc - gVal;
  }
  gVal = acc;
  return true;
}

function parseShift(): bool {
  if (!parseAdd()) return false;
  let acc: u32 = gVal;
  while (true) {
    let opcode: u8 = 0;
    if (consumePair(60, 60)) opcode = 0x74; // '<<'
    else if (consumePair(62, 62)) opcode = 0x75; // '>>'
    else break;
    if (!parseAdd() || gVal >= 32) return false;
    emitByte(opcode);
    gAst++;
    gInsns++;
    acc = opcode == 0x74 ? acc << gVal : <u32>(<i32>acc >> (<i32>gVal));
  }
  gVal = acc;
  return true;
}

function parseAnd(): bool {
  if (!parseShift()) return false;
  let acc: u32 = gVal;
  while (consumeChar(38)) { // '&'
    if (!parseShift()) return false;
    emitByte(0x71);
    gAst++;
    gInsns++;
    acc &= gVal;
  }
  gVal = acc;
  return true;
}

function parseXor(): bool {
  if (!parseAnd()) return false;
  let acc: u32 = gVal;
  while (consumeChar(94)) { // '^'
    if (!parseAnd()) return false;
    emitByte(0x73);
    gAst++;
    gInsns++;
    acc ^= gVal;
  }
  gVal = acc;
  return true;
}

function parseOr(): bool {
  if (!parseXor()) return false;
  let acc: u32 = gVal;
  while (consumeChar(124)) { // '|'
    if (!parseXor()) return false;
    emitByte(0x72);
    gAst++;
    gInsns++;
    acc |= gVal;
  }
  gVal = acc;
  return true;
}

function putUleb(outBase: usize, pos: u32, value: u32): u32 {
  let p: u32 = pos;
  let v: u32 = value;
  do {
    let b: u32 = v & 0x7f;
    v >>= 7;
    if (v != 0) b |= 0x80;
    store<u8>(outBase + <usize>p, <u8>b);
    p++;
  } while (v != 0);
  return p;
}

function putBytes(outBase: usize, pos: u32, srcBase: usize, count: u32): u32 {
  for (let i: u32 = 0; i < count; i++) {
    store<u8>(outBase + <usize>(pos + i), load<u8>(srcBase + <usize>i));
  }
  return pos + count;
}

function compileOne(src: usize, srcLen: u32, hdr: usize, hdrLen: u32): i32 {
  gError = 0;
  gExprLen = 0;
  gTokens = 0;
  gAst = 2;
  gInsns = 0;

  for (let i: u32 = 0; i < srcLen; i++) {
    if (!isAscii(<u32>load<u8>(src + <usize>i))) return -9;
  }
  if (srcLen < 21 || !bytesEqual(src, LIT_INC, 21)) return -1;
  for (let i: u32 = 0; i < hdrLen; i++) {
    if (!isAscii(<u32>load<u8>(hdr + <usize>i))) return -10;
  }
  if (hdrLen < 15 || !bytesEqual(hdr, LIT_DEF, 13) || load<u8>(hdr + <usize>(hdrLen - 1)) != 10) {
    return -2;
  }

  let hp: u32 = 13;
  let negative: bool = false;
  if (load<u8>(hdr + <usize>hp) == 45) {
    negative = true;
    hp++;
  }
  if (hp >= hdrLen - 1 || !isDigit(<u32>load<u8>(hdr + <usize>hp))) return -3;
  let base: u32 = 0;
  const maxLast: u32 = negative ? 8 : 7;
  while (hp < hdrLen - 1 && isDigit(<u32>load<u8>(hdr + <usize>hp))) {
    const digit: u32 = <u32>load<u8>(hdr + <usize>hp) - 48;
    hp++;
    if (base > 214748364 || (base == 214748364 && digit > maxLast)) return -4;
    base = base * 10 + digit;
  }
  if (hp != hdrLen - 1) return -5;
  gBase = negative ? 0 - base : base;

  gSrc = src + 21;
  gLen = srcLen - 21;
  gPos = 0;

  if (
    !consumeWord(LIT_INT, 3) ||
    !consumeWord(LIT_TEST, 4) ||
    !consumeChar(40) ||
    !consumeWord(LIT_VOID, 4) ||
    !consumeChar(41) ||
    !consumeChar(123) ||
    !consumeWord(LIT_RETURN, 6) ||
    !parseOr() ||
    !consumeChar(59) ||
    !consumeChar(125)
  ) {
    return -6;
  }
  skipWs();
  if (gPos != gLen || gError != 0) return -7;

  const bodyLen: u32 = 1 + gExprLen + 1;
  const bodyLebLen: u32 = bodyLen < 128 ? 1 : 2;
  const codePayloadLen: u32 = 1 + bodyLebLen + bodyLen;
  const total: u32 = 8 + 7 + 4 + 10 + 1 + (codePayloadLen < 128 ? 1 : 2) + codePayloadLen;
  if (MAX_MOD_BYTES < total) return -8;

  let p: u32 = 0;
  p = putBytes(MOD_OFF, p, WASM_MAGIC, 8);
  p = putBytes(MOD_OFF, p, WASM_TYPE, 7);
  p = putBytes(MOD_OFF, p, WASM_FUNC, 4);
  p = putBytes(MOD_OFF, p, WASM_EXPORT, 10);
  store<u8>(MOD_OFF + <usize>p, 10);
  p++;
  p = putUleb(MOD_OFF, p, codePayloadLen);
  store<u8>(MOD_OFF + <usize>p, 1);
  p++;
  p = putUleb(MOD_OFF, p, bodyLen);
  store<u8>(MOD_OFF + <usize>p, 0);
  p++;
  p = putBytes(MOD_OFF, p, EXPR_OFF, gExprLen);
  store<u8>(MOD_OFF + <usize>p, 0x0b);
  p++;
  return <i32>p;
}

@inline function readU32le(base: usize, p: u32): u32 {
  const a: usize = base + <usize>p;
  return <u32>load<u8>(a) |
    (<u32>load<u8>(a + 1) << 8) |
    (<u32>load<u8>(a + 2) << 16) |
    (<u32>load<u8>(a + 3) << 24);
}

export function get_input_ptr(): u32 {
  return <u32>INPUT_OFF;
}

export function get_output_ptr(): u32 {
  return <u32>OUTPUT_OFF;
}

export function get_result_ptr(): u32 {
  return <u32>RESULT_OFF;
}

export function c_to_wasm_compile(batch_len: u32): i32 {
  if (batch_len < 4 || batch_len > MAX_BATCH_BYTES) return -100;
  const count: u32 = readU32le(INPUT_OFF, 0);
  let pos: u32 = 4;
  let outPos: u32 = 0;
  let totalTokens: u32 = 0;
  let totalAst: u32 = 0;
  let totalInsns: u32 = 0;
  let fnv: u32 = 0x811c9dc5;

  for (let idx: u32 = 0; idx < count; idx++) {
    if (pos + 8 > batch_len) return -101;
    const srcLen: u32 = readU32le(INPUT_OFF, pos);
    const hdrLen: u32 = readU32le(INPUT_OFF, pos + 4);
    pos += 8;
    if (pos + srcLen + hdrLen > batch_len) return -102;
    const src: usize = INPUT_OFF + <usize>pos;
    const hdr: usize = src + <usize>srcLen;
    pos += srcLen + hdrLen;

    const modLen: i32 = compileOne(src, srcLen, hdr, hdrLen);
    if (modLen <= 0) return modLen;
    const mlen: u32 = <u32>modLen;
    if (outPos + mlen > MAX_OUT_BYTES) return -103;
    for (let i: u32 = 0; i < mlen; i++) {
      const byte: u8 = load<u8>(MOD_OFF + <usize>i);
      store<u8>(OUTPUT_OFF + <usize>outPos, byte);
      outPos++;
      fnv = (fnv ^ <u32>byte) * 0x01000193;
    }
    totalTokens += gTokens;
    totalAst += gAst;
    totalInsns += gInsns;
  }

  store<u32>(RESULT_OFF + 0, count);
  store<u32>(RESULT_OFF + 4, outPos);
  store<u32>(RESULT_OFF + 8, totalTokens);
  store<u32>(RESULT_OFF + 12, totalAst);
  store<u32>(RESULT_OFF + 16, totalInsns);
  store<u32>(RESULT_OFF + 20, fnv);
  return <i32>outPos;
}
