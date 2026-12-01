// zip_kernel_gc.ts — AssemblyScript (--runtime incremental) managed-GC kernel
// for archive.zip-workspace.v1.
//
// Same ABI and bit-identical oracle (archive FNV 0xe0265a32, extracted FNV
// 0x3e7ffce3, all 15 counters) as zip_kernel.ts / zip_kernel.c, using managed
// heap objects and dynamic buffers on AssemblyScript's TLSF/ITCMS GC heap:
//   - Builds 1,000 managed `ZipEntry` objects, allocating per-entry `name`,
//     `plain`, and `compressed` `Uint8Array`s + a managed `BitWriter` per
//     entry (dropping `plain` and `compressed` immediately after emitting each
//     local header so ITCMS reclaims them incrementally).
//   - Streams archive, central directory, listing, and extracted payloads into
//     managed growable `ByteSink` objects (`Uint8Array`).
//   - Parses all 1,000 central-directory headers into managed `CentralRecord`
//     objects (with copied `name` `Uint8Array`s) and inflates the 4 selected
//     entries via managed `BitReader` objects into fresh `Uint8Array` buffers.
//   - Writes all 17 u32 counters/digests to RES_OFFSET, pops local roots, and
//     invokes `__collect()`.
//
// Memory layout contract (compiled with --memoryBase 4194304 --initialMemory 128):
//   - [3145728 .. 3145800): RES_OFFSET (17 u32 counters + digests)
//   - [4194304 .. ):        AS static data + shadow stack + TLSF/ITCMS GC heap
//   - 128 pages = 8 MiB (4 MiB clean GC heap above memoryBase).

const BOUNDED_ENTRY_COUNT: u32 = 1000;
const UTF8_FLAG: u32 = 0x0800;
const UNIX_MODE: u32 = 0o100644;
const RES_OFFSET: usize = 3145728;

const SELECTED: StaticArray<u32> = [0, 1, 17, 997, 2048, 4096, 7001, 8191, 9998, 9999];

const LENGTH_BASE: StaticArray<u16> = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59,
  67, 83, 99, 115, 131, 163, 195, 227, 258,
];
const LENGTH_EXTRA: StaticArray<u8> = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5,
  5, 5, 5, 0,
];
const DIST_BASE: StaticArray<u16> = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513,
  769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DIST_EXTRA: StaticArray<u8> = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10,
  11, 11, 12, 12, 13, 13,
];

const TEMPLATES_0: StaticArray<u8> = [
  101, 120, 112, 111, 114, 116, 32, 99, 111, 110, 115, 116, 32, 118, 97, 108,
  117, 101, 32, 61, 32,
]; // "export const value = "
const TEMPLATES_1: StaticArray<u8> = [
  123, 34, 101, 118, 101, 110, 116, 34, 58, 34, 119, 111, 114, 107, 115, 112,
  97, 99, 101, 34, 44, 34, 118, 97, 108, 117, 101, 34, 58,
]; // '{"event":"workspace","value":'
const TEMPLATES_3: StaticArray<u8> = [
  35, 32, 87, 111, 114, 107, 115, 112, 97, 99, 101, 32, 110, 111, 116, 101, 32,
]; // "# Workspace note "

const STR_SRC: StaticArray<u8> = [115, 114, 99];
const STR_DATA: StaticArray<u8> = [100, 97, 116, 97];
const STR_ASSETS: StaticArray<u8> = [97, 115, 115, 101, 116, 115];
const STR_DOCS: StaticArray<u8> = [100, 111, 99, 115];
const STR_MODULE: StaticArray<u8> = [109, 111, 100, 117, 108, 101];
const STR_EVENT: StaticArray<u8> = [101, 118, 101, 110, 116];
const STR_BLOB: StaticArray<u8> = [98, 108, 111, 98];
const STR_NOTE: StaticArray<u8> = [110, 111, 116, 101];
const STR_TS: StaticArray<u8> = [116, 115];
const STR_JSON: StaticArray<u8> = [106, 115, 111, 110];
const STR_BIN: StaticArray<u8> = [98, 105, 110];
const STR_MD: StaticArray<u8> = [109, 100];
const STR_CAFE: StaticArray<u8> = [47, 99, 97, 102, 195, 169];
const STR_TOKYO: StaticArray<u8> = [47, 230, 157, 177, 228, 186, 172];

class ByteSink {
  buf: Uint8Array;
  len: u32 = 0;

  constructor(initialCap: u32) {
    this.buf = new Uint8Array(<i32>initialCap);
  }

  @inline
  ensure(extra: u32): void {
    const needed: u32 = this.len + extra;
    const cap: u32 = <u32>this.buf.length;
    if (needed <= cap) return;
    let nextCap: u32 = cap << 1;
    if (nextCap < needed) nextCap = needed + 4096;
    const next = new Uint8Array(<i32>nextCap);
    memory.copy(next.dataStart, this.buf.dataStart, <usize>this.len);
    this.buf = next;
  }

  @inline
  append16(v: u32): void {
    this.ensure(2);
    const p = <i32>this.len;
    unchecked(this.buf[p] = <u8>(v & 255));
    unchecked(this.buf[p + 1] = <u8>((v >>> 8) & 255));
    this.len += 2;
  }

  @inline
  append32(v: u32): void {
    this.ensure(4);
    const p = <i32>this.len;
    unchecked(this.buf[p] = <u8>(v & 255));
    unchecked(this.buf[p + 1] = <u8>((v >>> 8) & 255));
    unchecked(this.buf[p + 2] = <u8>((v >>> 16) & 255));
    unchecked(this.buf[p + 3] = <u8>((v >>> 24) & 255));
    this.len += 4;
  }

  appendBytes(src: Uint8Array): void {
    const n: u32 = <u32>src.length;
    if (n == 0) return;
    this.ensure(n);
    memory.copy(this.buf.dataStart + <usize>this.len, src.dataStart, <usize>n);
    this.len += n;
  }
}

class BitWriter {
  buf: Uint8Array;
  at: u32 = 0;
  acc: u32 = 0;
  bits: u32 = 0;
  ok: bool = true;

  constructor(cap: u32) {
    this.buf = new Uint8Array(<i32>cap);
  }

  write(value: u32, width: u32): void {
    this.acc |= value << this.bits;
    this.bits += width;
    const cap: u32 = <u32>this.buf.length;
    while (this.bits >= 8) {
      if (this.at >= cap) {
        this.ok = false;
        return;
      }
      unchecked(this.buf[<i32>this.at] = <u8>(this.acc & 255));
      this.at++;
      this.acc >>>= 8;
      this.bits -= 8;
    }
  }

  finish(): Uint8Array | null {
    if (this.bits > 0 && this.ok) {
      if (this.at < <u32>this.buf.length) {
        unchecked(this.buf[<i32>this.at] = <u8>(this.acc & 255));
        this.at++;
      } else {
        this.ok = false;
      }
    }
    if (!this.ok || this.at == 0) return null;
    const exact = new Uint8Array(<i32>this.at);
    memory.copy(exact.dataStart, this.buf.dataStart, <usize>this.at);
    return exact;
  }
}

class BitReader {
  src: Uint8Array;
  base: u32;
  len: u32;
  at: u32 = 0;
  acc: u32 = 0;
  bits: u32 = 0;
  ok: bool = true;

  constructor(src: Uint8Array, base: u32, len: u32) {
    this.src = src;
    this.base = base;
    this.len = len;
  }

  read(width: u32): u32 {
    while (this.bits < width) {
      if (this.at >= this.len) {
        this.ok = false;
        return 0;
      }
      this.acc |= (<u32>unchecked(this.src[<i32>(this.base + this.at)])) << this.bits;
      this.at++;
      this.bits += 8;
    }
    const mask: u32 = (<u32>1 << width) - 1;
    const v: u32 = this.acc & mask;
    this.acc >>>= width;
    this.bits -= width;
    return v;
  }
}

class ZipEntry {
  index: u32;
  name: Uint8Array;
  crc: u32;
  compressedSize: u32;
  plainSize: u32;
  localOffset: u32;

  constructor(
    index: u32,
    name: Uint8Array,
    crc: u32,
    compressedSize: u32,
    plainSize: u32,
    localOffset: u32,
  ) {
    this.index = index;
    this.name = name;
    this.crc = crc;
    this.compressedSize = compressedSize;
    this.plainSize = plainSize;
    this.localOffset = localOffset;
  }
}

class CentralRecord {
  index: u32;
  name: Uint8Array;
  crc: u32;
  compressedSize: u32;
  plainSize: u32;
  localOffset: u32;

  constructor(
    index: u32,
    name: Uint8Array,
    crc: u32,
    compressedSize: u32,
    plainSize: u32,
    localOffset: u32,
  ) {
    this.index = index;
    this.name = name;
    this.crc = crc;
    this.compressedSize = compressedSize;
    this.plainSize = plainSize;
    this.localOffset = localOffset;
  }
}

@inline
function get16(buf: Uint8Array, off: u32): u32 {
  const i = <i32>off;
  return (<u32>unchecked(buf[i])) | ((<u32>unchecked(buf[i + 1])) << 8);
}

@inline
function get32(buf: Uint8Array, off: u32): u32 {
  const i = <i32>off;
  return (<u32>unchecked(buf[i])) |
    ((<u32>unchecked(buf[i + 1])) << 8) |
    ((<u32>unchecked(buf[i + 2])) << 16) |
    ((<u32>unchecked(buf[i + 3])) << 24);
}

@inline
function reverseBits(value: u32, width: u32): u32 {
  let r: u32 = 0;
  for (let i: u32 = 0; i < width; i++) {
    r = (r << 1) | ((value >>> i) & 1);
  }
  return r;
}

let fcodeCode: u32 = 0;
let fcodeWidth: u32 = 0;

function fixedCode(symbol: u32): void {
  if (symbol <= 143) {
    fcodeWidth = 8;
    fcodeCode = reverseBits(0x30 + symbol, 8);
  } else if (symbol <= 255) {
    fcodeWidth = 9;
    fcodeCode = reverseBits(0x190 + symbol - 144, 9);
  } else if (symbol <= 279) {
    fcodeWidth = 7;
    fcodeCode = reverseBits(symbol - 256, 7);
  } else {
    fcodeWidth = 8;
    fcodeCode = reverseBits(0xc0 + symbol - 280, 8);
  }
}

let defLiteralCount: u32 = 0;
let defMatchCount: u32 = 0;
let defMatchedBytes: u32 = 0;

function deflateFixed(plain: Uint8Array): Uint8Array | null {
  const n: u32 = <u32>plain.length;
  const bw = new BitWriter(256);
  bw.write(1, 1);
  bw.write(1, 2);
  let pos: u32 = 0;
  while (pos < n && bw.ok) {
    let best: u32 = 0;
    let bestDist: u32 = 0;
    const earliest: u32 = pos > 1024 ? pos - 1024 : 0;
    let candidate: u32 = pos;
    while (candidate > earliest) {
      candidate--;
      let len: u32 = 0;
      while (
        len < 258 && pos + len < n &&
        unchecked(plain[<i32>(candidate + len)]) == unchecked(plain[<i32>(pos + len)])
      ) {
        len++;
      }
      if (len >= 3 && len > best) {
        best = len;
        bestDist = pos - candidate;
      }
    }
    if (best >= 3) {
      let li: u32 = 28;
      for (let k: u32 = 0; k < 29; k++) {
        const max = (<u32>unchecked(LENGTH_BASE[<i32>k])) +
          ((<u32>1 << (<u32>unchecked(LENGTH_EXTRA[<i32>k]))) - 1);
        if (best <= max) {
          li = k;
          break;
        }
      }
      fixedCode(257 + li);
      bw.write(fcodeCode, fcodeWidth);
      const lExtra = <u32>unchecked(LENGTH_EXTRA[<i32>li]);
      if (lExtra > 0) bw.write(best - (<u32>unchecked(LENGTH_BASE[<i32>li])), lExtra);
      let di: u32 = 0;
      while (di + 1 < 30 && bestDist >= (<u32>unchecked(DIST_BASE[<i32>(di + 1)]))) di++;
      bw.write(reverseBits(di, 5), 5);
      const dExtra = <u32>unchecked(DIST_EXTRA[<i32>di]);
      if (dExtra > 0) bw.write(bestDist - (<u32>unchecked(DIST_BASE[<i32>di])), dExtra);
      defMatchCount++;
      defMatchedBytes += best;
      pos += best;
    } else {
      fixedCode(<u32>unchecked(plain[<i32>pos]));
      bw.write(fcodeCode, fcodeWidth);
      defLiteralCount++;
      pos++;
    }
  }
  fixedCode(256);
  bw.write(fcodeCode, fcodeWidth);
  return bw.finish();
}

function decodeSymbol(br: BitReader): i32 {
  let code: u32 = 0;
  for (let width: u32 = 1; width <= 9; width++) {
    code |= br.read(1) << (width - 1);
    if (!br.ok) return -1;
    for (let s: u32 = 0; s <= 287; s++) {
      fixedCode(s);
      if (fcodeWidth == width && fcodeCode == code) return <i32>s;
    }
  }
  return -1;
}

function inflateFixed(src: Uint8Array, base: u32, len: u32, expected: u32): Uint8Array | null {
  const br = new BitReader(src, base, len);
  if (br.read(1) != 1 || br.read(2) != 1) return null;
  const out = new Uint8Array(<i32>expected);
  let at: u32 = 0;
  while (true) {
    const s = decodeSymbol(br);
    if (s == 256) break;
    if (s < 0) return null;
    if (s < 256) {
      if (at >= expected) return null;
      unchecked(out[<i32>at] = <u8>s);
      at++;
      continue;
    }
    if (s > 285) return null;
    const li: i32 = s - 257;
    const matchLen: u32 = (<u32>unchecked(LENGTH_BASE[li])) +
      br.read(<u32>unchecked(LENGTH_EXTRA[li]));
    const dc: u32 = reverseBits(br.read(5), 5);
    if (dc >= 30) return null;
    const dist: u32 = (<u32>unchecked(DIST_BASE[<i32>dc])) +
      br.read(<u32>unchecked(DIST_EXTRA[<i32>dc]));
    if (dist > at || at + matchLen > expected) return null;
    for (let i: u32 = 0; i < matchLen; i++) {
      unchecked(out[<i32>at] = unchecked(out[<i32>(at - dist)]));
      at++;
    }
  }
  return br.ok && at == expected ? out : null;
}

function crc32Bytes(buf: Uint8Array): u32 {
  let crc: u32 = 0xffffffff;
  const n = buf.length;
  for (let i = 0; i < n; i++) {
    crc ^= <u32>unchecked(buf[i]);
    for (let b = 0; b < 8; b++) {
      crc = (crc & 1) != 0 ? (0xedb88320 ^ (crc >>> 1)) : (crc >>> 1);
    }
  }
  return crc ^ 0xffffffff;
}

function appendStatic(dst: Uint8Array, at: u32, txt: StaticArray<u8>): u32 {
  const n = txt.length;
  for (let i = 0; i < n; i++) {
    unchecked(dst[<i32>at + i] = unchecked(txt[i]));
  }
  return at + <u32>n;
}

function buildPath(index: u32): Uint8Array {
  const tmp = new Uint8Array(64);
  let at: u32 = 0;
  const family = index & 3;
  if (family == 0) at = appendStatic(tmp, at, STR_SRC);
  else if (family == 1) at = appendStatic(tmp, at, STR_DATA);
  else if (family == 2) at = appendStatic(tmp, at, STR_ASSETS);
  else at = appendStatic(tmp, at, STR_DOCS);

  if (index % 997 == 0) at = appendStatic(tmp, at, STR_CAFE);
  else if (index % 991 == 0) at = appendStatic(tmp, at, STR_TOKYO);

  unchecked(tmp[<i32>at] = 47); at++; // '/'
  const group = index / 100;
  unchecked(tmp[<i32>at] = <u8>(48 + ((group / 100) % 10))); at++;
  unchecked(tmp[<i32>at] = <u8>(48 + ((group / 10) % 10))); at++;
  unchecked(tmp[<i32>at] = <u8>(48 + (group % 10))); at++;
  unchecked(tmp[<i32>at] = 47); at++; // '/'

  if (family == 0) at = appendStatic(tmp, at, STR_MODULE);
  else if (family == 1) at = appendStatic(tmp, at, STR_EVENT);
  else if (family == 2) at = appendStatic(tmp, at, STR_BLOB);
  else at = appendStatic(tmp, at, STR_NOTE);

  unchecked(tmp[<i32>at] = 45); at++; // '-'
  unchecked(tmp[<i32>at] = <u8>(48 + ((index / 10000) % 10))); at++;
  unchecked(tmp[<i32>at] = <u8>(48 + ((index / 1000) % 10))); at++;
  unchecked(tmp[<i32>at] = <u8>(48 + ((index / 100) % 10))); at++;
  unchecked(tmp[<i32>at] = <u8>(48 + ((index / 10) % 10))); at++;
  unchecked(tmp[<i32>at] = <u8>(48 + (index % 10))); at++;
  unchecked(tmp[<i32>at] = 46); at++; // '.'

  if (family == 0) at = appendStatic(tmp, at, STR_TS);
  else if (family == 1) at = appendStatic(tmp, at, STR_JSON);
  else if (family == 2) at = appendStatic(tmp, at, STR_BIN);
  else at = appendStatic(tmp, at, STR_MD);

  const exact = new Uint8Array(<i32>at);
  memory.copy(exact.dataStart, tmp.dataStart, <usize>at);
  return exact;
}

function buildContent(index: u32): Uint8Array {
  const n: u32 = 48 + (index % 113);
  const out = new Uint8Array(<i32>n);
  let state: u32 = 0x9e3779b9 ^ index;
  const f = index & 3;
  for (let i: u32 = 0; i < n; i++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    if (f == 2) {
      unchecked(out[<i32>i] = <u8>((state >>> 24) ^ (index & 255)));
    } else {
      let b: u8 = 0;
      if (f == 0) b = unchecked(TEMPLATES_0[<i32>(i % (<u32>TEMPLATES_0.length))]);
      else if (f == 1) b = unchecked(TEMPLATES_1[<i32>(i % (<u32>TEMPLATES_1.length))]);
      else b = unchecked(TEMPLATES_3[<i32>(i % (<u32>TEMPLATES_3.length))]);
      unchecked(out[<i32>i] = b);
    }
  }
  return out;
}

function selectedSlot(index: u32): i32 {
  for (let i = 0; i < 10; i++) {
    if (unchecked(SELECTED[i]) == index) return i;
  }
  return -1;
}

function selectedCount(entryCount: u32): u32 {
  let c: u32 = 0;
  for (let i = 0; i < 10; i++) {
    if (unchecked(SELECTED[i]) < entryCount) c++;
  }
  return c;
}

function fnv1a32(buf: Uint8Array, length: u32): u32 {
  let hash: u32 = 2166136261;
  for (let i: u32 = 0; i < length; i++) {
    hash ^= <u32>unchecked(buf[<i32>i]);
    hash = hash * 16777619;
  }
  return hash >>> 0;
}

function runZipBuild(): u32 {
  for (let i: u32 = 0; i < 18; i++) store<u32>(RES_OFFSET + (<usize>i) * 4, 0);

  const entryCount = BOUNDED_ENTRY_COUNT;
  const archive = new ByteSink(262144);
  const entries = new Array<ZipEntry>(<i32>entryCount);

  let inputTotal: u32 = 0;
  defLiteralCount = 0;
  defMatchCount = 0;
  defMatchedBytes = 0;

  for (let i: u32 = 0; i < entryCount; i++) {
    const name = buildPath(i);
    const plain = buildContent(i);
    const compressed = deflateFixed(plain);
    if (compressed === null) return 1;
    const crc = crc32Bytes(plain);

    const nl: u32 = <u32>name.length;
    const pl: u32 = <u32>plain.length;
    const cl: u32 = <u32>compressed.length;
    const localOffset = archive.len;

    unchecked(entries[<i32>i] = new ZipEntry(i, name, crc, cl, pl, localOffset));

    archive.append32(0x04034b50);
    archive.append16(20);
    archive.append16(UTF8_FLAG);
    archive.append16(8);
    archive.append16(0);
    archive.append16(0x21);
    archive.append32(crc);
    archive.append32(cl);
    archive.append32(pl);
    archive.append16(nl);
    archive.append16(0);
    archive.appendBytes(name);
    archive.appendBytes(compressed);

    inputTotal += pl;
  }

  const central = archive.len;
  for (let i: u32 = 0; i < entryCount; i++) {
    const entry = unchecked(entries[<i32>i]);
    const nl: u32 = <u32>entry.name.length;
    archive.append32(0x02014b50);
    archive.append16(0x0314);
    archive.append16(20);
    archive.append16(UTF8_FLAG);
    archive.append16(8);
    archive.append16(0);
    archive.append16(0x21);
    archive.append32(entry.crc);
    archive.append32(entry.compressedSize);
    archive.append32(entry.plainSize);
    archive.append16(nl);
    archive.append16(0);
    archive.append16(0);
    archive.append16(0);
    archive.append16(0);
    archive.append32(UNIX_MODE << 16);
    archive.append32(entry.localOffset);
    archive.appendBytes(entry.name);
  }
  const centralSize = archive.len - central;

  archive.append32(0x06054b50);
  archive.append16(0);
  archive.append16(0);
  archive.append16(entryCount);
  archive.append16(entryCount);
  archive.append32(centralSize);
  archive.append32(central);
  archive.append16(0);

  const archiveLen = archive.len;
  const archiveBuf = archive.buf;

  store<u32>(RES_OFFSET, entryCount);
  store<u32>(RES_OFFSET + 4, inputTotal);
  store<u32>(RES_OFFSET + 8, inputTotal);
  store<u32>(RES_OFFSET + 12, defLiteralCount);
  store<u32>(RES_OFFSET + 16, defMatchCount);
  store<u32>(RES_OFFSET + 20, defMatchedBytes);
  store<u32>(RES_OFFSET + 24, entryCount);
  store<u32>(RES_OFFSET + 28, entryCount);
  store<u32>(RES_OFFSET + 32, entryCount);
  store<u32>(RES_OFFSET + 36, 0);

  // Inspect central directory into managed CentralRecord objects + listing/extracted sinks.
  const eocdOff = archiveLen - 22;
  const count = get16(archiveBuf, eocdOff + 8);
  const coff = get32(archiveBuf, eocdOff + 16);

  const listing = new ByteSink(65536);
  const extracted = new ByteSink(4096);
  const parsed = new Array<CentralRecord>(<i32>count);

  let cur = coff;
  let exbytes: u32 = 0;
  for (let i: u32 = 0; i < count; i++) {
    const crc = get32(archiveBuf, cur + 16);
    const cs = get32(archiveBuf, cur + 20);
    const ps = get32(archiveBuf, cur + 24);
    const nl = get16(archiveBuf, cur + 28);
    const lo = get32(archiveBuf, cur + 42);

    const nameCopy = new Uint8Array(<i32>nl);
    memory.copy(nameCopy.dataStart, archiveBuf.dataStart + <usize>(cur + 46), <usize>nl);
    const rec = new CentralRecord(i, nameCopy, crc, cs, ps, lo);
    unchecked(parsed[<i32>i] = rec);

    listing.append16(nl);
    listing.appendBytes(rec.name);
    listing.append32(ps);
    listing.append32(cs);
    listing.append32(crc);

    const dataOff = lo + 30 + nl;
    if (selectedSlot(i) >= 0) {
      const plain2 = inflateFixed(archiveBuf, dataOff, cs, ps);
      if (plain2 === null) return 6;
      extracted.append32(i);
      extracted.append32(ps);
      extracted.appendBytes(plain2);
      exbytes += ps;
    }
    cur += 46 + nl;
  }

  store<u32>(RES_OFFSET + 40, count);
  store<u32>(RES_OFFSET + 44, selectedCount(count));
  store<u32>(RES_OFFSET + 48, exbytes);
  store<u32>(RES_OFFSET + 52, 0);
  store<u32>(RES_OFFSET + 56, 0);
  store<u32>(RES_OFFSET + 60, fnv1a32(archiveBuf, archiveLen));
  store<u32>(RES_OFFSET + 64, fnv1a32(extracted.buf, extracted.len));
  return 0;
}

export function zip_build(): u32 {
  const status = runZipBuild();
  __collect();
  return status;
}
