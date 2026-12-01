// pdf_engine.ts — AssemblyScript multilang kernel for document.pdf-viewer.v1.
//
// Exact mirror of pdf_engine.c: parses the 100-page PDF report (xref table,
// trailer, Catalog/Pages tree, Type3 Font + ToUnicode CMap + CharProcs +
// Widths, page content streams, NEEDLE text search, and 1224x1584 RGBA page
// rasterization).
//
// Zero heap allocations; only small ASCII keyword slices live in low static
// memory, and all runtime buffers sit at fixed linear-memory offsets starting
// at 64 KiB (total ~8.9 MiB inside 16 MiB = 256 pages).

const INPUT_CAPACITY: u32 = 1048576;
const PAGE_CAPACITY: u32 = 128;
const TEXT_CAPACITY: u32 = 96;
const OBJECT_CAPACITY: u32 = 512;
const WIDTH: u32 = 1224;
const HEIGHT: u32 = 1584;
const RGBA_BYTES: u32 = WIDTH * HEIGHT * 4;

// Fixed linear-memory layout (starts at 64 KiB, well past low static keywords)
const INPUT_OFF: usize = 65536; // 1,048,576 B -> ends 1,114,112
const OBJ_OFFSETS_OFF: usize = 1114112; // 512 * 4 = 2048 B
const OBJ_ENDS_OFF: usize = 1116160; // 512 * 4 = 2048 B
const PAGE_TEXT_OFF: usize = 1118208; // 128 * 96 = 12288 B
const PAGE_CODES_OFF: usize = 1130496; // 128 * 96 = 12288 B
const PAGE_LENGTHS_OFF: usize = 1142784; // 128 * 4 = 512 B
const PAGE_X_OFF: usize = 1143296; // 128 * 4 = 512 B
const PAGE_Y_OFF: usize = 1143808; // 128 * 4 = 512 B
const PAGE_FONT_SIZE_OFF: usize = 1144320; // 128 * 4 = 512 B
const UNICODE_MAP_OFF: usize = 1144832; // 256 B
const UNICODE_VALID_OFF: usize = 1145088; // 256 B
const GLYPH_ROWS_OFF: usize = 1145344; // 256 * 7 = 1792 B
const GLYPH_WIDTHS_OFF: usize = 1147136; // 256 * 4 = 1024 B
const HIT_PAGES_OFF: usize = 1148160; // 128 * 4 = 512 B
const COUNTERS_OFF: usize = 1148672; // 9 * 4 = 36 B
const RGBA_OFF: usize = 1150976; // 7,755,264 B -> ends 8,906,240 (< 16 MiB)

// Static ASCII literal byte slices (packed in low memory < 512 bytes)
const K_PDF_HDR: usize = memory.data<u8>([37, 80, 68, 70, 45, 49, 46, 55, 10]); // "%PDF-1.7\n" (9)
const K_STARTXREF: usize = memory.data<u8>([115, 116, 97, 114, 116, 120, 114, 101, 102]); // "startxref" (9)
const K_XREF: usize = memory.data<u8>([120, 114, 101, 102]); // "xref" (4)
const K_TRAILER: usize = memory.data<u8>([116, 114, 97, 105, 108, 101, 114]); // "trailer" (7)
const K_OBJ: usize = memory.data<u8>([111, 98, 106]); // "obj" (3)
const K_ENDOBJ: usize = memory.data<u8>([101, 110, 100, 111, 98, 106]); // "endobj" (6)
const K_STREAM: usize = memory.data<u8>([115, 116, 114, 101, 97, 109]); // "stream" (6)
const K_ENDSTREAM: usize = memory.data<u8>([101, 110, 100, 115, 116, 114, 101, 97, 109]); // "endstream" (9)
const K_BEGINCMAP: usize = memory.data<u8>([98, 101, 103, 105, 110, 99, 109, 97, 112]); // "begincmap" (9)
const K_ENDCMAP: usize = memory.data<u8>([101, 110, 100, 99, 109, 97, 112]); // "endcmap" (7)
const K_DICT_OPEN: usize = memory.data<u8>([60, 60]); // "<<" (2)
const K_DICT_CLOSE: usize = memory.data<u8>([62, 62]); // ">>" (2)
const K_LBRACKET: usize = memory.data<u8>([91]); // "[" (1)
const K_RBRACKET: usize = memory.data<u8>([93]); // "]" (1)
const K_R: usize = memory.data<u8>([82]); // "R" (1)
const K_D1: usize = memory.data<u8>([100, 49]); // "d1" (2)
const K_RE: usize = memory.data<u8>([114, 101]); // "re" (2)
const K_F: usize = memory.data<u8>([102]); // "f" (1)
const K_BT: usize = memory.data<u8>([66, 84]); // "BT" (2)
const K_F1_NAME: usize = memory.data<u8>([70, 49]); // "F1" (2)
const K_TF: usize = memory.data<u8>([84, 102]); // "Tf" (2)
const K_TD: usize = memory.data<u8>([84, 100]); // "Td" (2)
const K_TJ: usize = memory.data<u8>([84, 106]); // "Tj" (2)
const K_ET: usize = memory.data<u8>([69, 84]); // "ET" (2)
const K_SIZE: usize = memory.data<u8>([47, 83, 105, 122, 101]); // "/Size" (5)
const K_ROOT: usize = memory.data<u8>([47, 82, 111, 111, 116]); // "/Root" (5)
const K_TYPE: usize = memory.data<u8>([47, 84, 121, 112, 101]); // "/Type" (5)
const K_CATALOG: usize = memory.data<u8>([47, 67, 97, 116, 97, 108, 111, 103]); // "/Catalog" (8)
const K_PAGES: usize = memory.data<u8>([47, 80, 97, 103, 101, 115]); // "/Pages" (6)
const K_PAGE: usize = memory.data<u8>([47, 80, 97, 103, 101]); // "/Page" (5)
const K_COUNT: usize = memory.data<u8>([47, 67, 111, 117, 110, 116]); // "/Count" (6)
const K_KIDS: usize = memory.data<u8>([47, 75, 105, 100, 115]); // "/Kids" (5)
const K_PARENT: usize = memory.data<u8>([47, 80, 97, 114, 101, 110, 116]); // "/Parent" (7)
const K_RESOURCES: usize = memory.data<u8>([47, 82, 101, 115, 111, 117, 114, 99, 101, 115]); // "/Resources" (10)
const K_FONT: usize = memory.data<u8>([47, 70, 111, 110, 116]); // "/Font" (5)
const K_F1_KEY: usize = memory.data<u8>([47, 70, 49]); // "/F1" (3)
const K_CONTENTS: usize = memory.data<u8>([47, 67, 111, 110, 116, 101, 110, 116, 115]); // "/Contents" (9)
const K_LENGTH: usize = memory.data<u8>([47, 76, 101, 110, 103, 116, 104]); // "/Length" (7)
const K_SUBTYPE: usize = memory.data<u8>([47, 83, 117, 98, 116, 121, 112, 101]); // "/Subtype" (8)
const K_TYPE3: usize = memory.data<u8>([47, 84, 121, 112, 101, 51]); // "/Type3" (6)
const K_TOUNICODE: usize = memory.data<u8>([47, 84, 111, 85, 110, 105, 99, 111, 100, 101]); // "/ToUnicode" (10)
const K_CHARPROCS: usize = memory.data<u8>([47, 67, 104, 97, 114, 80, 114, 111, 99, 115]); // "/CharProcs" (10)
const K_DIFFERENCES: usize = memory.data<u8>([47, 68, 105, 102, 102, 101, 114, 101, 110, 99, 101, 115]); // "/Differences" (12)
const K_FIRSTCHAR: usize = memory.data<u8>([47, 70, 105, 114, 115, 116, 67, 104, 97, 114]); // "/FirstChar" (10)
const K_LASTCHAR: usize = memory.data<u8>([47, 76, 97, 115, 116, 67, 104, 97, 114]); // "/LastChar" (9)
const K_WIDTHS: usize = memory.data<u8>([47, 87, 105, 100, 116, 104, 115]); // "/Widths" (7)
// "/FontMatrix [0.125 0 0 0.125 0 0]" (33)
const K_FONTMATRIX: usize = memory.data<u8>([
  47, 70, 111, 110, 116, 77, 97, 116, 114, 105, 120, 32, 91,
  48, 46, 49, 50, 53, 32, 48, 32, 48, 32, 48, 46, 49, 50, 53, 32, 48, 32, 48, 93,
]);
// "/MediaBox [0 0 612 792]" (23)
const K_MEDIABOX: usize = memory.data<u8>([
  47, 77, 101, 100, 105, 97, 66, 111, 120, 32, 91,
  48, 32, 48, 32, 54, 49, 50, 32, 55, 57, 50, 93,
]);

let input_length: u32 = 0;
let object_count: u32 = 0;
let hits: u32 = 0;
let last_error: u32 = 0;

// Out-parameter globals for cursor-returning and multi-output helpers:
let gAt: u32 = 0;
let gUVal: u32 = 0;
let gIVal: i32 = 0;
let gRangeStart: u32 = 0;
let gRangeEnd: u32 = 0;
let gDictStart: u32 = 0;
let gDictEnd: u32 = 0;
let gRefId: u32 = 0;

export function input_ptr(): u32 { return <u32>INPUT_OFF; }
export function rgba_ptr(): u32 { return <u32>RGBA_OFF; }
export function counters_ptr(): u32 { return <u32>COUNTERS_OFF; }
export function error_code(): u32 { return last_error; }
export function page_count(): u32 { return load<u32>(COUNTERS_OFF + 4); }
export function hit_count(): u32 { return hits; }
export function hit_page(index: u32): u32 {
  return index < hits ? load<u32>(HIT_PAGES_OFF + (<usize>index) * 4) : 0;
}
export function text_ptr(page: u32): u32 {
  return page < load<u32>(COUNTERS_OFF + 4)
    ? <u32>(PAGE_TEXT_OFF + (<usize>(page * TEXT_CAPACITY)))
    : 0;
}
export function text_len(page: u32): u32 {
  return page < load<u32>(COUNTERS_OFF + 4)
    ? load<u32>(PAGE_LENGTHS_OFF + (<usize>page) * 4)
    : 0;
}

@inline
function inByte(at: u32): u8 {
  return load<u8>(INPUT_OFF + <usize>at);
}

@inline
function ws(c: u8): bool {
  return c == 0 || c == 9 || c == 10 || c == 12 || c == 13 || c == 32;
}

@inline
function isDigit(c: u8): bool {
  return c >= 48 && c <= 57;
}

@inline
function isDelimiter(c: u8): bool {
  return ws(c) || c == 47 || c == 60 || c == 62 || c == 91 || c == 93 ||
    c == 40 || c == 41 || c == 37;
}

function skipWs(at: u32, end: u32): u32 {
  while (at < end) {
    const c: u8 = inByte(at);
    if (ws(c)) {
      at++;
      continue;
    }
    if (c == 37) {
      // '%'
      while (at < end && inByte(at) != 10 && inByte(at) != 13) at++;
      continue;
    }
    break;
  }
  return at;
}

@inline
function literalAt(at: u32, end: u32, text: usize, length: u32): bool {
  if (at + length > end) return false;
  for (let i: u32 = 0; i < length; i++) {
    if (inByte(at + i) != load<u8>(text + <usize>i)) return false;
  }
  return true;
}

function findRange(at: u32, end: u32, text: usize, length: u32): u32 {
  while (at + length <= end) {
    if (literalAt(at, end, text, length)) return at;
    at++;
  }
  return 0xffffffff;
}

function readUint(at: u32, end: u32): bool {
  at = skipWs(at, end);
  if (at >= end || !isDigit(inByte(at))) {
    gAt = at;
    return false;
  }
  let result: u32 = 0;
  while (at < end && isDigit(inByte(at))) {
    const next: u32 = result * 10 + (<u32>(inByte(at) - 48));
    if (next < result) {
      gAt = at;
      return false;
    }
    result = next;
    at++;
  }
  gAt = at;
  gUVal = result;
  return true;
}

function readInt(at: u32, end: u32): bool {
  at = skipWs(at, end);
  let negative: bool = false;
  if (at < end && inByte(at) == 45) {
    negative = true;
    at++;
  }
  if (!readUint(at, end) || gUVal > 0x7fffffff) return false;
  gIVal = negative ? -(<i32>gUVal) : <i32>gUVal;
  return true;
}

function matchToken(at: u32, end: u32, token: usize, length: u32): bool {
  at = skipWs(at, end);
  if (!literalAt(at, end, token, length)) {
    gAt = at;
    return false;
  }
  if (at + length < end && !isDelimiter(inByte(at + length))) {
    gAt = at;
    return false;
  }
  gAt = at + length;
  return true;
}

@inline
function keyAt(at: u32, end: u32, key: usize, length: u32): bool {
  return literalAt(at, end, key, length) &&
    (at == 0 || isDelimiter(inByte(at - 1))) &&
    (at + length == end || isDelimiter(inByte(at + length)));
}

function findKey(start: u32, end: u32, key: usize, length: u32): u32 {
  for (let at: u32 = start; at + length <= end; at++) {
    if (keyAt(at, end, key, length)) return at;
  }
  return 0xffffffff;
}

function findDirectKey(start: u32, end: u32, key: usize, length: u32): u32 {
  start = skipWs(start, end);
  if (!literalAt(start, end, K_DICT_OPEN, 2)) return 0xffffffff;
  let depth: u32 = 0;
  let at: u32 = start;
  while (at < end) {
    const c: u8 = inByte(at);
    if (c == 37) {
      while (at < end && inByte(at) != 10 && inByte(at) != 13) at++;
      continue;
    }
    if (c == 40) {
      let stringDepth: u32 = 1;
      at++;
      while (at < end && stringDepth != 0) {
        const sc: u8 = inByte(at);
        if (sc == 92) {
          at += at + 1 < end ? 2 : 1;
          continue;
        }
        if (sc == 40) stringDepth++;
        else if (sc == 41) stringDepth--;
        at++;
      }
      if (stringDepth != 0) return 0xffffffff;
      continue;
    }
    if (literalAt(at, end, K_DICT_OPEN, 2)) {
      depth++;
      at += 2;
      continue;
    }
    if (literalAt(at, end, K_DICT_CLOSE, 2)) {
      if (depth == 0) return 0xffffffff;
      depth--;
      at += 2;
      if (depth == 0) return 0xffffffff;
      continue;
    }
    if (depth == 1 && keyAt(at, end, key, length)) return at;
    at++;
  }
  return 0xffffffff;
}

function dictionaryAfter(start: u32, end: u32, key: usize, length: u32): bool {
  let at: u32 = findDirectKey(start, end, key, length);
  if (at == 0xffffffff) return false;
  at = skipWs(at + length, end);
  if (!literalAt(at, end, K_DICT_OPEN, 2)) return false;
  gDictStart = at;
  let depth: u32 = 0;
  while (at < end) {
    if (inByte(at) == 40) {
      let stringDepth: u32 = 1;
      at++;
      while (at < end && stringDepth != 0) {
        const sc: u8 = inByte(at);
        if (sc == 92) {
          at += at + 1 < end ? 2 : 1;
          continue;
        }
        if (sc == 40) stringDepth++;
        else if (sc == 41) stringDepth--;
        at++;
      }
      if (stringDepth != 0) return false;
      continue;
    }
    if (literalAt(at, end, K_DICT_OPEN, 2)) {
      depth++;
      at += 2;
      continue;
    }
    if (literalAt(at, end, K_DICT_CLOSE, 2)) {
      if (depth == 0) return false;
      depth--;
      at += 2;
      if (depth == 0) {
        gDictEnd = at;
        return true;
      }
      continue;
    }
    at++;
  }
  return false;
}

function directRefAfter(start: u32, end: u32, key: usize, length: u32): bool {
  let at: u32 = findDirectKey(start, end, key, length);
  if (at == 0xffffffff) return false;
  at += length;
  if (!readUint(at, end)) return false;
  const id: u32 = gUVal;
  at = gAt;
  if (!readUint(at, end) || gUVal != 0) return false;
  at = gAt;
  if (!matchToken(at, end, K_R, 1)) return false;
  gRefId = id;
  return true;
}

function refAfter(start: u32, end: u32, key: usize, length: u32): bool {
  let at: u32 = findKey(start, end, key, length);
  if (at == 0xffffffff) return false;
  at += length;
  if (!readUint(at, end)) return false;
  const id: u32 = gUVal;
  at = gAt;
  if (!readUint(at, end) || gUVal != 0) return false;
  at = gAt;
  if (!matchToken(at, end, K_R, 1)) return false;
  gRefId = id;
  return true;
}

function objectRange(id: u32): bool {
  if (id == 0 || id > object_count) return false;
  const os: u32 = load<u32>(OBJ_OFFSETS_OFF + (<usize>id) * 4);
  const oe: u32 = load<u32>(OBJ_ENDS_OFF + (<usize>id) * 4);
  if (os == 0 || oe <= os) return false;
  gRangeStart = os;
  gRangeEnd = oe;
  return true;
}

function objectHas(id: u32, key: usize, klen: u32, name: usize, nlen: u32): bool {
  if (!objectRange(id)) return false;
  const start: u32 = gRangeStart;
  const end: u32 = gRangeEnd;
  let at: u32 = findKey(start, end, key, klen);
  if (at == 0xffffffff) return false;
  at = skipWs(at + klen, end);
  return keyAt(at, end, name, nlen);
}

function streamRange(id: u32): bool {
  if (!objectRange(id)) return false;
  const os: u32 = gRangeStart;
  const oe: u32 = gRangeEnd;
  const lengthAt: u32 = findKey(os, oe, K_LENGTH, 7);
  const streamAt: u32 = findRange(os, oe, K_STREAM, 6);
  if (lengthAt == 0xffffffff || streamAt == 0xffffffff) return false;
  if (!readUint(lengthAt + 7, oe)) return false;
  const len: u32 = gUVal;
  let at: u32 = streamAt + 6;
  if (at < oe && inByte(at) == 13) at++;
  if (at >= oe || inByte(at) != 10) return false;
  at++;
  if (at + len > oe) return false;
  const sStart: u32 = at;
  const sEnd: u32 = at + len;
  at += len;
  if (at < oe && inByte(at) == 13) at++;
  if (at < oe && inByte(at) == 10) at++;
  if (!literalAt(at, oe, K_ENDSTREAM, 9)) return false;
  gRangeStart = sStart;
  gRangeEnd = sEnd;
  return true;
}

@inline
function hexValue(c: u8): i32 {
  if (c >= 48 && c <= 57) return <i32>(c - 48);
  if (c >= 97 && c <= 102) return <i32>(c - 97 + 10);
  if (c >= 65 && c <= 70) return <i32>(c - 65 + 10);
  return -1;
}

function parseToUnicode(id: u32): bool {
  if (!streamRange(id)) return false;
  let at: u32 = gRangeStart;
  const end: u32 = gRangeEnd;
  if (
    findRange(at, end, K_BEGINCMAP, 9) == 0xffffffff ||
    findRange(at, end, K_ENDCMAP, 7) == 0xffffffff
  ) {
    return false;
  }
  let mappings: u32 = 0;
  while (at + 11 <= end) {
    if (inByte(at) != 60 || inByte(at + 3) != 62) {
      at++;
      continue;
    }
    const a: i32 = hexValue(inByte(at + 1));
    const b: i32 = hexValue(inByte(at + 2));
    const p: u32 = skipWs(at + 4, end);
    if (a < 0 || b < 0 || p + 6 > end || inByte(p) != 60 || inByte(p + 5) != 62) {
      at++;
      continue;
    }
    const h0: i32 = hexValue(inByte(p + 1));
    const h1: i32 = hexValue(inByte(p + 2));
    const h2: i32 = hexValue(inByte(p + 3));
    const h3: i32 = hexValue(inByte(p + 4));
    const code: u32 = <u32>(a * 16 + b);
    const scalar: u32 = <u32>(h0 * 4096 + h1 * 256 + h2 * 16 + h3);
    if (h0 < 0 || h1 < 0 || h2 < 0 || h3 < 0 || scalar > 127 || load<u8>(UNICODE_VALID_OFF + <usize>code) != 0) {
      return false;
    }
    store<u8>(UNICODE_MAP_OFF + <usize>code, <u8>scalar);
    store<u8>(UNICODE_VALID_OFF + <usize>code, 1);
    mappings++;
    at = p + 6;
  }
  return mappings > 0;
}

function sameName(at: u32, length: u32, other: u32, otherLength: u32): bool {
  if (length != otherLength) return false;
  for (let i: u32 = 0; i < length; i++) {
    if (inByte(at + i) != inByte(other + i)) return false;
  }
  return true;
}

function charprocRef(cpStart: u32, cpEnd: u32, nameAt: u32, nameLength: u32): bool {
  let at: u32 = cpStart;
  while (at < cpEnd) {
    at = skipWs(at, cpEnd);
    if (at >= cpEnd || inByte(at) != 47) return false;
    at++;
    const start: u32 = at;
    while (at < cpEnd && !isDelimiter(inByte(at))) at++;
    const length: u32 = at - start;
    if (!readUint(at, cpEnd)) return false;
    const objId: u32 = gUVal;
    at = gAt;
    if (!readUint(at, cpEnd) || gUVal != 0) return false;
    at = gAt;
    if (!matchToken(at, cpEnd, K_R, 1)) return false;
    at = gAt;
    if (sameName(start, length, nameAt, nameLength)) {
      gRefId = objId;
      return true;
    }
  }
  return false;
}

function parseCharproc(id: u32, code: u32): bool {
  if (!streamRange(id)) return false;
  let at: u32 = gRangeStart;
  const end: u32 = gRangeEnd;
  for (let i: u32 = 0; i < 6; i++) {
    if (!readInt(at, end)) return false;
    at = gAt;
  }
  if (!matchToken(at, end, K_D1, 2)) return false;
  at = gAt;
  while (true) {
    at = skipWs(at, end);
    if (at == end) return true;
    if (!readInt(at, end)) return false;
    const x: i32 = gIVal;
    at = gAt;
    if (!readInt(at, end)) return false;
    const y: i32 = gIVal;
    at = gAt;
    if (!readInt(at, end)) return false;
    const w: i32 = gIVal;
    at = gAt;
    if (!readInt(at, end)) return false;
    const h: i32 = gIVal;
    at = gAt;
    if (!matchToken(at, end, K_RE, 2)) return false;
    at = gAt;
    if (!matchToken(at, end, K_F, 1)) return false;
    at = gAt;
    if (x < 0 || x > 4 || y < 0 || y > 6 || w != 1 || h != 1) return false;
    const rowPtr: usize = GLYPH_ROWS_OFF + <usize>(code * 7 + (6 - <u32>y));
    store<u8>(rowPtr, load<u8>(rowPtr) | <u8>((<u32>1) << (4 - <u32>x)));
  }
}

function parseFont(id: u32): bool {
  if (!objectRange(id)) return false;
  const start: u32 = gRangeStart;
  const end: u32 = gRangeEnd;
  if (
    !objectHas(id, K_TYPE, 5, K_FONT, 5) ||
    !objectHas(id, K_SUBTYPE, 8, K_TYPE3, 6) ||
    findRange(start, end, K_FONTMATRIX, 33) == 0xffffffff ||
    !refAfter(start, end, K_TOUNICODE, 10) ||
    !parseToUnicode(gRefId)
  ) {
    return false;
  }
  let cp: u32 = findKey(start, end, K_CHARPROCS, 10);
  if (cp == 0xffffffff) return false;
  cp = findRange(cp, end, K_DICT_OPEN, 2);
  if (cp == 0xffffffff) return false;
  const cpEnd: u32 = findRange(cp + 2, end, K_DICT_CLOSE, 2);
  if (cpEnd == 0xffffffff) return false;
  cp += 2;

  let differences: u32 = findKey(start, end, K_DIFFERENCES, 12);
  if (differences == 0xffffffff) return false;
  differences = findRange(differences, end, K_LBRACKET, 1);
  if (differences == 0xffffffff) return false;
  const diffEnd: u32 = findRange(differences + 1, end, K_RBRACKET, 1);
  if (diffEnd == 0xffffffff) return false;

  let at: u32 = differences + 1;
  let code: u32 = 0xffffffff;
  while (at < diffEnd) {
    at = skipWs(at, diffEnd);
    if (at >= diffEnd) break;
    if (isDigit(inByte(at))) {
      if (!readUint(at, diffEnd) || gUVal > 255) return false;
      code = gUVal;
      at = gAt;
    } else if (inByte(at) == 47) {
      at++;
      const name: u32 = at;
      while (at < diffEnd && !isDelimiter(inByte(at))) at++;
      if (code > 255 || !charprocRef(cp, cpEnd, name, at - name) || !parseCharproc(gRefId, code)) {
        return false;
      }
      code++;
    } else {
      return false;
    }
  }

  let firstAt: u32 = findKey(start, end, K_FIRSTCHAR, 10);
  let lastAt: u32 = findKey(start, end, K_LASTCHAR, 9);
  if (firstAt == 0xffffffff || lastAt == 0xffffffff) return false;
  if (!readUint(firstAt + 10, end)) return false;
  const first: u32 = gUVal;
  if (!readUint(lastAt + 9, end)) return false;
  const last: u32 = gUVal;
  if (first > last || last > 255) return false;

  let widths: u32 = findKey(start, end, K_WIDTHS, 7);
  if (widths == 0xffffffff) return false;
  widths = findRange(widths, end, K_LBRACKET, 1);
  if (widths == 0xffffffff) return false;
  at = widths + 1;
  for (let c: u32 = first; c <= last; c++) {
    if (!readUint(at, end)) return false;
    store<u32>(GLYPH_WIDTHS_OFF + (<usize>c) * 4, gUVal);
    at = gAt;
  }
  at = skipWs(at, end);
  return at < end && inByte(at) == 93;
}

function parseContent(id: u32, page: u32): bool {
  if (!streamRange(id)) return false;
  let at: u32 = gRangeStart;
  const end: u32 = gRangeEnd;
  if (!matchToken(at, end, K_BT, 2)) return false;
  at = skipWs(gAt, end);
  if (at >= end || inByte(at) != 47) return false;
  at++;
  if (!matchToken(at, end, K_F1_NAME, 2)) return false;
  at = gAt;
  if (!readUint(at, end)) return false;
  store<u32>(PAGE_FONT_SIZE_OFF + (<usize>page) * 4, gUVal);
  at = gAt;
  if (!matchToken(at, end, K_TF, 2)) return false;
  at = gAt;
  if (!readUint(at, end)) return false;
  store<u32>(PAGE_X_OFF + (<usize>page) * 4, gUVal);
  at = gAt;
  if (!readUint(at, end)) return false;
  store<u32>(PAGE_Y_OFF + (<usize>page) * 4, gUVal);
  at = gAt;
  if (!matchToken(at, end, K_TD, 2)) return false;
  at = skipWs(gAt, end);
  if (at >= end || inByte(at) != 40) return false;
  at++;
  let length: u32 = 0;
  const pageOff: usize = <usize>(page * TEXT_CAPACITY);
  while (at < end && inByte(at) != 41) {
    let code: u8 = inByte(at++);
    if (code == 92) {
      if (at >= end) return false;
      code = inByte(at++);
    }
    if (length >= TEXT_CAPACITY || load<u8>(UNICODE_VALID_OFF + <usize>code) == 0) return false;
    store<u8>(PAGE_CODES_OFF + pageOff + <usize>length, code);
    store<u8>(PAGE_TEXT_OFF + pageOff + <usize>length, load<u8>(UNICODE_MAP_OFF + <usize>code));
    length++;
  }
  if (at >= end || inByte(at) != 41) return false;
  at++;
  if (!matchToken(at, end, K_TJ, 2)) return false;
  at = gAt;
  if (!matchToken(at, end, K_ET, 2)) return false;
  at = skipWs(gAt, end);
  if (at != end) return false;
  store<u32>(PAGE_LENGTHS_OFF + (<usize>page) * 4, length);
  return true;
}

export function parse(length: u32): u32 {
  last_error = 0;
  input_length = length;
  hits = 0;
  for (let i: u32 = 0; i < 9; i++) store<u32>(COUNTERS_OFF + (<usize>i) * 4, 0);
  for (let i: u32 = 0; i < OBJECT_CAPACITY; i++) {
    store<u32>(OBJ_OFFSETS_OFF + (<usize>i) * 4, 0);
    store<u32>(OBJ_ENDS_OFF + (<usize>i) * 4, 0);
  }
  for (let i: u32 = 0; i < 256; i++) {
    store<u8>(UNICODE_MAP_OFF + <usize>i, 0);
    store<u8>(UNICODE_VALID_OFF + <usize>i, 0);
    store<u32>(GLYPH_WIDTHS_OFF + (<usize>i) * 4, 0);
    for (let r: u32 = 0; r < 7; r++) {
      store<u8>(GLYPH_ROWS_OFF + <usize>(i * 7 + r), 0);
    }
  }

  if (length < 128 || length > INPUT_CAPACITY || !literalAt(0, length, K_PDF_HDR, 9)) {
    last_error = 1;
    return 1;
  }
  let sx: u32 = findRange(length > 64 ? length - 64 : 0, length, K_STARTXREF, 9);
  if (sx == 0xffffffff) {
    last_error = 2;
    return 2;
  }
  sx += 9;
  if (!readUint(sx, length) || gUVal >= length || !literalAt(gUVal, length, K_XREF, 4)) {
    last_error = 3;
    return 3;
  }
  const xref: u32 = gUVal;
  let at: u32 = xref + 4;
  if (!readUint(at, length) || gUVal != 0) {
    last_error = 4;
    return 4;
  }
  at = gAt;
  if (!readUint(at, length) || gUVal < 2 || gUVal > OBJECT_CAPACITY) {
    last_error = 4;
    return 4;
  }
  const size: u32 = gUVal;
  at = gAt;
  object_count = size - 1;

  for (let id: u32 = 0; id < size; id++) {
    if (!readUint(at, length)) { last_error = 5; return 5; }
    const offset: u32 = gUVal;
    at = gAt;
    if (!readUint(at, length)) { last_error = 5; return 5; }
    const generation: u32 = gUVal;
    at = skipWs(gAt, length);
    const state: u8 = inByte(at++);
    while (at < length && inByte(at) != 10) at++;
    if (at < length) at++;
    if (id == 0) {
      if (state != 102 || generation != 65535) { last_error = 6; return 6; }
    } else {
      if (state != 110 || generation != 0 || offset == 0 || offset >= xref) {
        last_error = 7;
        return 7;
      }
      store<u32>(OBJ_OFFSETS_OFF + (<usize>id) * 4, offset);
    }
  }

  if (!literalAt(at, length, K_TRAILER, 7)) { last_error = 8; return 8; }
  const trailerEnd: u32 = findRange(at, length, K_STARTXREF, 9);
  if (trailerEnd == 0xffffffff) { last_error = 9; return 9; }
  const sizeKey: u32 = findKey(at, trailerEnd, K_SIZE, 5);
  const rootKey: u32 = findKey(at, trailerEnd, K_ROOT, 5);
  if (sizeKey == 0xffffffff || rootKey == 0xffffffff) { last_error = 9; return 9; }
  if (!readUint(sizeKey + 5, trailerEnd) || gUVal != size) { last_error = 10; return 10; }
  if (!readUint(rootKey + 5, trailerEnd)) { last_error = 10; return 10; }
  const root: u32 = gUVal;
  let rk: u32 = gAt;
  if (!readUint(rk, trailerEnd) || gUVal != 0) { last_error = 10; return 10; }
  rk = gAt;
  if (!matchToken(rk, trailerEnd, K_R, 1) || root == 0 || root >= size) {
    last_error = 10;
    return 10;
  }

  for (let id: u32 = 1; id < size; id++) {
    let p: u32 = load<u32>(OBJ_OFFSETS_OFF + (<usize>id) * 4);
    if (!readUint(p, xref) || gUVal != id) { last_error = 11; return 11; }
    p = gAt;
    if (!readUint(p, xref) || gUVal != 0) { last_error = 11; return 11; }
    p = gAt;
    if (!matchToken(p, xref, K_OBJ, 3)) { last_error = 11; return 11; }
    p = gAt;
    const next: u32 = id + 1 < size ? load<u32>(OBJ_OFFSETS_OFF + (<usize>(id + 1)) * 4) : xref;
    const close: u32 = findRange(p, next, K_ENDOBJ, 6);
    if (close == 0xffffffff) { last_error = 12; return 12; }
    store<u32>(OBJ_OFFSETS_OFF + (<usize>id) * 4, p);
    store<u32>(OBJ_ENDS_OFF + (<usize>id) * 4, close);
  }

  if (!objectRange(root)) { last_error = 13; return 13; }
  const rootStart: u32 = gRangeStart;
  const rootEnd: u32 = gRangeEnd;
  if (!objectHas(root, K_TYPE, 5, K_CATALOG, 8) || !refAfter(rootStart, rootEnd, K_PAGES, 6)) {
    last_error = 13;
    return 13;
  }
  const pagesRoot: u32 = gRefId;

  if (!objectRange(pagesRoot)) { last_error = 14; return 14; }
  const pagesStart: u32 = gRangeStart;
  const pagesEnd: u32 = gRangeEnd;
  if (!objectHas(pagesRoot, K_TYPE, 5, K_PAGES, 6)) { last_error = 14; return 14; }

  const countAt: u32 = findKey(pagesStart, pagesEnd, K_COUNT, 6);
  let kids: u32 = findKey(pagesStart, pagesEnd, K_KIDS, 5);
  if (countAt == 0xffffffff || kids == 0xffffffff) { last_error = 15; return 15; }
  if (!readUint(countAt + 6, pagesEnd) || gUVal == 0 || gUVal > PAGE_CAPACITY) {
    last_error = 16;
    return 16;
  }
  const count: u32 = gUVal;
  kids = findRange(kids, pagesEnd, K_LBRACKET, 1);
  if (kids == 0xffffffff) { last_error = 17; return 17; }
  kids++;

  let sharedFont: u32 = 0;
  for (let page: u32 = 0; page < count; page++) {
    if (!readUint(kids, pagesEnd)) { last_error = 18; return 18; }
    const pageId: u32 = gUVal;
    kids = gAt;
    if (!readUint(kids, pagesEnd) || gUVal != 0) { last_error = 18; return 18; }
    kids = gAt;
    if (!matchToken(kids, pagesEnd, K_R, 1)) { last_error = 18; return 18; }
    kids = gAt;

    if (!objectRange(pageId)) { last_error = 19; return 19; }
    const ps: u32 = gRangeStart;
    const pe: u32 = gRangeEnd;
    if (!objectHas(pageId, K_TYPE, 5, K_PAGE, 5)) { last_error = 19; return 19; }
    if (!refAfter(ps, pe, K_PARENT, 7) || gRefId != pagesRoot) { last_error = 19; return 19; }
    if (findRange(ps, pe, K_MEDIABOX, 23) == 0xffffffff) { last_error = 19; return 19; }
    if (!dictionaryAfter(ps, pe, K_RESOURCES, 10)) { last_error = 19; return 19; }
    const resStart: u32 = gDictStart;
    const resEnd: u32 = gDictEnd;
    if (!dictionaryAfter(resStart, resEnd, K_FONT, 5)) { last_error = 19; return 19; }
    const fontsStart: u32 = gDictStart;
    const fontsEnd: u32 = gDictEnd;
    if (!directRefAfter(fontsStart, fontsEnd, K_F1_KEY, 3)) { last_error = 19; return 19; }
    const font: u32 = gRefId;
    if (!refAfter(ps, pe, K_CONTENTS, 9)) { last_error = 19; return 19; }
    const contents: u32 = gRefId;

    if (page == 0) {
      sharedFont = font;
      if (!parseFont(font)) { last_error = 20; return 20; }
    } else if (font != sharedFont) {
      last_error = 21;
      return 21;
    }
    if (!parseContent(contents, page)) { last_error = 22; return 22; }
  }

  kids = skipWs(kids, pagesEnd);
  if (kids >= pagesEnd || inByte(kids) != 93) { last_error = 23; return 23; }

  let glyphs: u32 = 0;
  let comparisons: u32 = 0;
  for (let page: u32 = 0; page < count; page++) {
    let found: bool = false;
    const plen: u32 = load<u32>(PAGE_LENGTHS_OFF + (<usize>page) * 4);
    const pbase: usize = PAGE_TEXT_OFF + <usize>(page * TEXT_CAPACITY);
    for (let i: u32 = 0; i + 6 <= plen; i++) {
      comparisons++;
      if (
        load<u8>(pbase + <usize>i) == 78 && // 'N'
        load<u8>(pbase + <usize>(i + 1)) == 69 && // 'E'
        load<u8>(pbase + <usize>(i + 2)) == 69 && // 'E'
        load<u8>(pbase + <usize>(i + 3)) == 68 && // 'D'
        load<u8>(pbase + <usize>(i + 4)) == 76 && // 'L'
        load<u8>(pbase + <usize>(i + 5)) == 69 // 'E'
      ) {
        found = true;
      }
    }
    if (found) {
      store<u32>(HIT_PAGES_OFF + (<usize>hits) * 4, page + 1);
      hits++;
    }
    glyphs += plen;
  }

  store<u32>(COUNTERS_OFF + 0, object_count);
  store<u32>(COUNTERS_OFF + 4, count);
  store<u32>(COUNTERS_OFF + 8, glyphs);
  store<u32>(COUNTERS_OFF + 12, comparisons);
  store<u32>(COUNTERS_OFF + 16, 0);
  store<u32>(COUNTERS_OFF + 20, WIDTH);
  store<u32>(COUNTERS_OFF + 24, HEIGHT);
  store<u32>(COUNTERS_OFF + 28, 1);
  store<u32>(COUNTERS_OFF + 32, RGBA_BYTES);
  return 0;
}

@inline
function rasterPageAllowed(page: u32): bool {
  return page == 1 || page == 25 || page == 50 || page == 75 || page == 100;
}

export function render_page(page: u32): u32 {
  if (!rasterPageAllowed(page) || page > load<u32>(COUNTERS_OFF + 4)) {
    last_error = 24;
    return 24;
  }
  for (let i: u32 = 0; i < RGBA_BYTES; i++) {
    store<u8>(RGBA_OFF + <usize>i, 255);
  }
  const index: u32 = page - 1;
  if (load<u32>(PAGE_FONT_SIZE_OFF + (<usize>index) * 4) != 16) {
    last_error = 25;
    return 25;
  }
  let x: u32 = load<u32>(PAGE_X_OFF + (<usize>index) * 4) * 2;
  const py: u32 = load<u32>(PAGE_Y_OFF + (<usize>index) * 4);
  const plen: u32 = load<u32>(PAGE_LENGTHS_OFF + (<usize>index) * 4);
  const codeBase: usize = PAGE_CODES_OFF + <usize>(index * TEXT_CAPACITY);
  for (let g: u32 = 0; g < plen; g++) {
    const code: u32 = <u32>load<u8>(codeBase + <usize>g);
    const gw: u32 = load<u32>(GLYPH_WIDTHS_OFF + (<usize>code) * 4);
    if (load<u8>(UNICODE_VALID_OFF + <usize>code) == 0 || gw == 0) {
      last_error = 26;
      return 26;
    }
    for (let row: u32 = 0; row < 7; row++) {
      const bits: u8 = load<u8>(GLYPH_ROWS_OFF + <usize>(code * 7 + row));
      for (let col: u32 = 0; col < 5; col++) {
        if ((((<u32>bits) >>> (4 - col)) & 1) != 0) {
          const left: u32 = x + col * 4;
          const top: u32 = HEIGHT - py * 2 - 28 + row * 4;
          if (left + 4 >= WIDTH || top + 4 >= HEIGHT) {
            last_error = 27;
            return 27;
          }
          for (let dy: u32 = 0; dy <= 4; dy++) {
            for (let dx: u32 = 0; dx <= 4; dx++) {
              const out: usize = RGBA_OFF + (<usize>(((top + dy) * WIDTH + left + dx) * 4));
              store<u8>(out, 0);
              store<u8>(out + 1, 0);
              store<u8>(out + 2, 0);
            }
          }
        }
      }
    }
    x += gw * 4;
  }
  store<u32>(COUNTERS_OFF + 16, load<u32>(COUNTERS_OFF + 16) + 1);
  return 0;
}
