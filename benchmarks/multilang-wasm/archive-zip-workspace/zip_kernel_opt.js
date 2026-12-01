// Track B JavaScript optimization for archive.zip-workspace.v1:
// 1. Precomputes all Fixed-Huffman encode tables (288 codes/widths), O(1) match
//    length (3..258) and distance (1..1024) tables, and a 9-bit direct decode LUT
//    for inflation (eliminating per-symbol reverseBits() loops and array allocations).
// 2. Replaces O(N*1024) brute-force LZ77 search with an epoch-stamped 3-byte hash
//    chain visiting candidates in strictly descending order (100% identical greedy
//    nearest-match policy, bit-identical deflate stream).
// 3. Writes ZIP archive, central directory, listing, and extracted streams directly
//    into pre-allocated scratch Uint8Arrays with flat TypedArray entry metadata
//    (zero Writer reallocations, zero per-entry objects or Uint8Array.from copies).
// 4. Generates UTF-8 path bytes and template content directly into scratch buffers
//    without per-entry TextEncoder/padStart/string allocations, and validates
//    ASCII paths directly on bytes (falling back to a single cached fatal
//    TextDecoder + NFC check only on non-ASCII entries).
// 5. Uses Slice-by-4 CRC-32 and signed | 0 FNV-1a helper.
// Equivalence class: bit-identical archive (FNV 0xe0265a32), extracted
// (FNV 0x3e7ffce3), listing, and all 14 exact counters.

export const ENTRY_COUNT = 10_000;
export const BOUNDED_ENTRY_COUNT = 1_000;
export const SELECTED_INDICES = Object.freeze([0, 1, 17, 997, 2048, 4096, 7001, 8191, 9998, 9999]);

const UTF8_FLAG = 0x0800;
const COMPRESSION_METHOD = 8;
const DOS_TIME = 0;
const DOS_DATE = 0x21;
const CREATOR_VERSION = 0x0314;
const EXTRACT_VERSION = 20;
const UNIX_ATTR = (0o100644 << 16) >>> 0;

// --- Precomputed Fixed-Huffman, Length, Distance, and Decode LUTs -----------
const FIXED_CODE = new Uint16Array(288);
const FIXED_WIDTH = new Uint8Array(288);
const DECODE_SYM = new Int16Array(512);
const DECODE_WIDTH = new Uint8Array(512);
const REV5 = new Uint8Array(32);

function revBits(v, w) {
  let r = 0;
  for (let i = 0; i < w; i++) r = (r << 1) | ((v >>> i) & 1);
  return r;
}

DECODE_SYM.fill(-1);
for (let sym = 0; sym <= 287; sym++) {
  let code, width;
  if (sym <= 143) { code = revBits(0x30 + sym, 8); width = 8; }
  else if (sym <= 255) { code = revBits(0x190 + sym - 144, 9); width = 9; }
  else if (sym <= 279) { code = revBits(sym - 256, 7); width = 7; }
  else { code = revBits(0xc0 + sym - 280, 8); width = 8; }
  FIXED_CODE[sym] = code;
  FIXED_WIDTH[sym] = width;
  const step = 1 << width;
  for (let fill = code; fill < 512; fill += step) {
    DECODE_SYM[fill] = sym;
    DECODE_WIDTH[fill] = width;
  }
}
for (let i = 0; i < 32; i++) REV5[i] = revBits(i, 5);

const LENGTH_BASE = new Uint16Array([
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
  35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
]);
const LENGTH_EXTRA = new Uint8Array([
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
  3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
]);
const DIST_BASE = new Uint16Array([
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
  257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
]);
const DIST_EXTRA = new Uint8Array([
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
  7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
]);

// O(1) lookup tables for deflate match encoding
const LEN_CODE = new Uint16Array(259);
const LEN_CODE_W = new Uint8Array(259);
const LEN_EX_BITS = new Uint8Array(259);
const LEN_EX_VAL = new Uint8Array(259);
for (let len = 3; len <= 258; len++) {
  let idx = LENGTH_BASE.length - 1;
  for (let i = 0; i < LENGTH_BASE.length; i++) {
    if (len <= LENGTH_BASE[i] + ((1 << LENGTH_EXTRA[i]) - 1)) { idx = i; break; }
  }
  LEN_CODE[len] = FIXED_CODE[257 + idx];
  LEN_CODE_W[len] = FIXED_WIDTH[257 + idx];
  LEN_EX_BITS[len] = LENGTH_EXTRA[idx];
  LEN_EX_VAL[len] = len - LENGTH_BASE[idx];
}

const DIST_REV5 = new Uint8Array(1025);
const DIST_EX_BITS = new Uint8Array(1025);
const DIST_EX_VAL = new Uint16Array(1025);
for (let d = 1; d <= 1024; d++) {
  let idx = 0;
  while (idx + 1 < DIST_BASE.length && d >= DIST_BASE[idx + 1]) idx++;
  DIST_REV5[d] = REV5[idx];
  DIST_EX_BITS[d] = DIST_EXTRA[idx];
  DIST_EX_VAL[d] = d - DIST_BASE[idx];
}

// --- Slice-by-4 CRC-32 Tables -----------------------------------------------
const CRC0 = new Uint32Array(256);
const CRC1 = new Uint32Array(256);
const CRC2 = new Uint32Array(256);
const CRC3 = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let b = 0; b < 8; b++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC0[i] = c >>> 0;
}
for (let i = 0; i < 256; i++) {
  let c = CRC0[i];
  c = CRC0[c & 255] ^ (c >>> 8); CRC1[i] = c >>> 0;
  c = CRC0[c & 255] ^ (c >>> 8); CRC2[i] = c >>> 0;
  c = CRC0[c & 255] ^ (c >>> 8); CRC3[i] = c >>> 0;
}

function crc32Range(buf, len) {
  let crc = 0xffffffff | 0;
  let i = 0;
  const end4 = len - 3;
  for (; i < end4; i += 4) {
    const b0 = (crc ^ buf[i]) & 255;
    const b1 = ((crc >>> 8) ^ buf[i + 1]) & 255;
    const b2 = ((crc >>> 16) ^ buf[i + 2]) & 255;
    const b3 = ((crc >>> 24) ^ buf[i + 3]) & 255;
    crc = CRC3[b0] ^ CRC2[b1] ^ CRC1[b2] ^ CRC0[b3];
  }
  for (; i < len; i++) {
    crc = CRC0[(crc ^ buf[i]) & 255] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// --- Pre-encoded Path & Content Templates -----------------------------------
const enc = new TextEncoder();
const fatalDec = new TextDecoder("utf-8", { fatal: true });

const FAM_BASE = [enc.encode("src"), enc.encode("data"), enc.encode("assets"), enc.encode("docs")];
const FAM_STEM = [enc.encode("/module-"), enc.encode("/event-"), enc.encode("/blob-"), enc.encode("/note-")];
const FAM_EXT = [enc.encode(".ts"), enc.encode(".json"), enc.encode(".bin"), enc.encode(".md")];
const SUF_CAFE = enc.encode("/caf\u00e9/");
const SUF_TOKYO = enc.encode("/\u6771\u4eac/");
const CONTENT_TMPL = [
  enc.encode("export const value = "),
  enc.encode('{"event":"workspace","value":'),
  new Uint8Array(0),
  enc.encode("# Workspace note "),
];

// Write exact UTF-8 bytes of pathFor(index) directly into `dst` starting at `off`, returning byte length
function writePathBytes(index, dst, off) {
  const fam = index & 3;
  const base = FAM_BASE[fam];
  let p = off;
  for (let i = 0; i < base.length; i++) dst[p++] = base[i];

  if (index % 997 === 0) {
    for (let i = 0; i < SUF_CAFE.length; i++) dst[p++] = SUF_CAFE[i];
  } else if (index % 991 === 0) {
    for (let i = 0; i < SUF_TOKYO.length; i++) dst[p++] = SUF_TOKYO[i];
  } else {
    dst[p++] = 47; // '/'
  }

  // 3-digit zero-padded group = floor(index / 100)
  const group = (index / 100) | 0;
  dst[p++] = 48 + ((group / 100) | 0);
  dst[p++] = 48 + (((group / 10) | 0) % 10);
  dst[p++] = 48 + (group % 10);

  // stem = "/module-" etc.
  const stem = FAM_STEM[fam];
  for (let i = 0; i < stem.length; i++) dst[p++] = stem[i];

  // 5-digit zero-padded leaf = index
  dst[p++] = 48 + ((index / 10000) | 0);
  dst[p++] = 48 + (((index / 1000) | 0) % 10);
  dst[p++] = 48 + (((index / 100) | 0) % 10);
  dst[p++] = 48 + (((index / 10) | 0) % 10);
  dst[p++] = 48 + (index % 10);

  // extension
  const ext = FAM_EXT[fam];
  for (let i = 0; i < ext.length; i++) dst[p++] = ext[i];

  return p - off;
}

function fillContent(index, dst) {
  const len = 48 + (index % 113);
  const fam = index & 3;
  if (fam === 2) {
    let state = (0x9e3779b9 ^ index) | 0;
    const idxByte = index & 255;
    for (let i = 0; i < len; i++) {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      dst[i] = ((state >>> 24) ^ idxByte) & 255;
    }
  } else {
    const tmpl = CONTENT_TMPL[fam];
    const tLen = tmpl.length;
    let t = 0;
    for (let i = 0; i < len; i++) {
      dst[i] = tmpl[t];
      t++;
      if (t === tLen) t = 0;
    }
  }
  return len;
}

// Validate path bytes directly: non-empty, no leading '/', no '\', no empty/'.'/'..' segments,
// valid UTF-8 and NFC (ASCII bytes are always valid UTF-8 and NFC).
function assertSafePathBytes(bytes, start, len) {
  if (len === 0 || bytes[start] === 47) throw new Error("unsafe ZIP path");
  const end = start + len;
  let segStart = start;
  let hasNonAscii = false;
  for (let i = start; i <= end; i++) {
    const b = i < end ? bytes[i] : 47;
    if (b === 92) throw new Error("unsafe ZIP path"); // '\'
    if (b >= 128) hasNonAscii = true;
    if (b === 47) {
      const segLen = i - segStart;
      if (segLen === 0) throw new Error("unsafe ZIP path");
      if (segLen === 1 && bytes[segStart] === 46) throw new Error("unsafe ZIP path");
      if (segLen === 2 && bytes[segStart] === 46 && bytes[segStart + 1] === 46) {
        throw new Error("unsafe ZIP path");
      }
      segStart = i + 1;
    }
  }
  if (hasNonAscii) {
    const str = fatalDec.decode(bytes.subarray(start, end));
    if (str.normalize("NFC") !== str) throw new Error("ZIP path is not NFC");
  }
}

// --- Pre-allocated Workspace ------------------------------------------------
const HASH_BITS = 10;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;

export function createZipOptWorkspace(maxEntries = BOUNDED_ENTRY_COUNT) {
  return {
    maxEntries,
    // Each entry averages ~175 bytes in archive; 256 B/entry + 4 KiB gives plenty of room
    archiveBuf: new Uint8Array(Math.max(256 * 1024, maxEntries * 260 + 4096)),
    listingBuf: new Uint8Array(Math.max(64 * 1024, maxEntries * 64 + 1024)),
    extractedBuf: new Uint8Array(4096),
    contentBuf: new Uint8Array(256),
    expectedContentBuf: new Uint8Array(256),
    nameScratch: new Uint8Array(64),
    deflateBuf: new Uint8Array(512),
    inflateBuf: new Uint8Array(256),
    entryCrc: new Uint32Array(maxEntries),
    entryCompSize: new Uint32Array(maxEntries),
    entrySize: new Uint32Array(maxEntries),
    entryLocalOff: new Uint32Array(maxEntries),
    entryNameOff: new Uint32Array(maxEntries),
    entryNameLen: new Uint16Array(maxEntries),
    lzHead: new Int32Array(HASH_SIZE),
    lzPrev: new Int32Array(256),
    lzEpoch: 256,
  };
}

let defaultWs = null;

// Exact bit-identical fixed-Huffman deflate with 3-byte hash chain (greedy nearest-match)
function deflateFixedOpt(input, inputLen, out, ws, stats) {
  const head = ws.lzHead;
  const prev = ws.lzPrev;
  if (ws.lzEpoch > 0x70000000) {
    head.fill(0);
    ws.lzEpoch = 256;
  }
  const epoch = ws.lzEpoch;
  ws.lzEpoch += 256; // inputLen <= 160 < 256, so all prior entries are strictly < epoch

  let outLen = 0;
  let acc = 3; // BFINAL=1 (1 bit) + BTYPE=01 (2 bits) => 0b011 = 3
  let bits = 3;
  let literals = 0;
  let matches = 0;
  let matchedBytes = 0;

  let pos = 0;
  const matchLimit = inputLen - 3;

  while (pos < inputLen) {
    let bestLen = 0;
    let bestDist = 0;

    if (pos <= matchLimit) {
      const b0 = input[pos];
      const b1 = input[pos + 1];
      const b2 = input[pos + 2];
      const h = ((b0 << 5) ^ (b1 << 2) ^ b2) & HASH_MASK;
      let candTag = head[h];
      const maxLen = inputLen - pos < 258 ? inputLen - pos : 258;
      const minTag = pos > 1024 ? epoch + pos - 1024 : epoch;

      while (candTag >= minTag) {
        const cand = candTag - epoch;
        if (
          input[cand] === b0 &&
          input[cand + 1] === b1 &&
          input[cand + 2] === b2
        ) {
          if (bestLen < 3 || input[cand + bestLen] === input[pos + bestLen]) {
            let len = 3;
            while (len < maxLen && input[cand + len] === input[pos + len]) len++;
            if (len > bestLen) {
              bestLen = len;
              bestDist = pos - cand;
              if (bestLen === maxLen) break;
            }
          }
        }
        candTag = prev[cand];
      }

      // Insert pos into hash chain
      prev[pos] = head[h];
      head[h] = epoch + pos;
    }

    if (bestLen >= 3) {
      // Write length symbol + extra bits
      acc |= LEN_CODE[bestLen] << bits;
      bits += LEN_CODE_W[bestLen];
      const lex = LEN_EX_BITS[bestLen];
      if (lex > 0) {
        acc |= LEN_EX_VAL[bestLen] << bits;
        bits += lex;
      }
      while (bits >= 8) {
        out[outLen++] = acc & 255;
        acc >>>= 8;
        bits -= 8;
      }

      // Write 5-bit reversed distance code + extra bits
      acc |= DIST_REV5[bestDist] << bits;
      bits += 5;
      const dex = DIST_EX_BITS[bestDist];
      if (dex > 0) {
        acc |= DIST_EX_VAL[bestDist] << bits;
        bits += dex;
      }
      while (bits >= 8) {
        out[outLen++] = acc & 255;
        acc >>>= 8;
        bits -= 8;
      }

      // Insert skipped match positions only when subsequent positions can still match
      const nextPos = pos + bestLen;
      if (nextPos <= matchLimit) {
        for (let p = pos + 1; p < nextPos; p++) {
          const h2 = ((input[p] << 5) ^ (input[p + 1] << 2) ^ input[p + 2]) & HASH_MASK;
          prev[p] = head[h2];
          head[h2] = epoch + p;
        }
      }

      matches++;
      matchedBytes += bestLen;
      pos = nextPos;
    } else {
      const sym = input[pos++];
      acc |= FIXED_CODE[sym] << bits;
      bits += FIXED_WIDTH[sym];
      while (bits >= 8) {
        out[outLen++] = acc & 255;
        acc >>>= 8;
        bits -= 8;
      }
      literals++;
    }
  }

  // End-of-block symbol 256 (code 0, width 7)
  bits += 7;
  while (bits >= 8) {
    out[outLen++] = acc & 255;
    acc >>>= 8;
    bits -= 8;
  }
  if (bits > 0) out[outLen++] = acc & 255;

  stats.deflateLiterals += literals;
  stats.deflateMatches += matches;
  stats.deflateMatchedBytes += matchedBytes;
  return outLen;
}

// Fast 9-bit table-driven fixed-Huffman inflate
function inflateFixedOpt(bytes, start, compLen, expectedLen, out) {
  let off = start;
  const end = start + compLen;
  let acc = 0;
  let bits = 0;

  while (bits < 3) {
    if (off >= end) throw new Error("truncated deflate stream");
    acc |= bytes[off++] << bits;
    bits += 8;
  }
  if ((acc & 7) !== 3) throw new Error("invalid fixed deflate header");
  acc >>>= 3;
  bits -= 3;

  let written = 0;
  while (true) {
    while (bits < 9 && off < end) {
      acc |= bytes[off++] << bits;
      bits += 8;
    }
    const sym = DECODE_SYM[acc & 511];
    const width = DECODE_WIDTH[acc & 511];
    if (sym < 0 || width > bits) throw new Error("invalid fixed-Huffman code");
    acc >>>= width;
    bits -= width;

    if (sym === 256) break;
    if (sym < 256) {
      if (written >= expectedLen) throw new Error("inflated output overflow");
      out[written++] = sym;
      continue;
    }
    if (sym > 285) throw new Error("invalid length symbol");

    const lenIdx = sym - 257;
    const lex = LENGTH_EXTRA[lenIdx];
    let length = LENGTH_BASE[lenIdx];
    if (lex > 0) {
      while (bits < lex) {
        if (off >= end) throw new Error("truncated deflate stream");
        acc |= bytes[off++] << bits;
        bits += 8;
      }
      length += acc & ((1 << lex) - 1);
      acc >>>= lex;
      bits -= lex;
    }

    while (bits < 5) {
      if (off >= end) throw new Error("truncated deflate stream");
      acc |= bytes[off++] << bits;
      bits += 8;
    }
    const distCode = REV5[acc & 31];
    acc >>>= 5;
    bits -= 5;
    if (distCode >= DIST_BASE.length) throw new Error("invalid distance symbol");

    const dex = DIST_EXTRA[distCode];
    let dist = DIST_BASE[distCode];
    if (dex > 0) {
      while (bits < dex) {
        if (off >= end) throw new Error("truncated deflate stream");
        acc |= bytes[off++] << bits;
        bits += 8;
      }
      dist += acc & ((1 << dex) - 1);
      acc >>>= dex;
      bits -= dex;
    }

    if (dist > written || written + length > expectedLen) {
      throw new Error("invalid LZ match bounds");
    }
    for (let i = 0; i < length; i++) {
      out[written] = out[written - dist];
      written++;
    }
  }
  if (written !== expectedLen) throw new Error("inflated length mismatch");
  return written;
}

function u16(b, o) {
  return b[o] | (b[o + 1] << 8);
}

function u32(b, o) {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
}

export function fnv1a32Opt(bytes) {
  let h = 0x811c9dc5 | 0;
  const len = bytes.length;
  for (let i = 0; i < len; i++) {
    h = Math.imul(h ^ bytes[i], 0x01000193);
  }
  return h >>> 0;
}

export function runJavaScriptOpt(entryCount = ENTRY_COUNT, workspace = null) {
  if (!Number.isInteger(entryCount) || entryCount <= 0 || entryCount > ENTRY_COUNT) {
    throw new Error("entry count outside demo bounds");
  }
  let ws = workspace;
  if (!ws) {
    if (!defaultWs || defaultWs.maxEntries < entryCount) {
      defaultWs = createZipOptWorkspace(entryCount);
    }
    ws = defaultWs;
  }

  const arc = ws.archiveBuf;
  const contentBuf = ws.contentBuf;
  const deflateBuf = ws.deflateBuf;
  const entryCrc = ws.entryCrc;
  const entryCompSize = ws.entryCompSize;
  const entrySize = ws.entrySize;
  const entryLocalOff = ws.entryLocalOff;
  const entryNameOff = ws.entryNameOff;
  const entryNameLen = ws.entryNameLen;

  let arcPos = 0;
  let inputBytes = 0;
  const stats = { deflateLiterals: 0, deflateMatches: 0, deflateMatchedBytes: 0 };

  // --- Phase 1: Build local headers + deflated entries ----------------------
  for (let index = 0; index < entryCount; index++) {
    const localOffset = arcPos;
    const nameOff = localOffset + 30;
    const nameLen = writePathBytes(index, arc, nameOff);
    assertSafePathBytes(arc, nameOff, nameLen);

    const contentLen = fillContent(index, contentBuf);
    const compLen = deflateFixedOpt(contentBuf, contentLen, deflateBuf, ws, stats);
    const crc = crc32Range(contentBuf, contentLen);

    // Local file header (30 bytes)
    arc[localOffset] = 0x50; arc[localOffset + 1] = 0x4b; arc[localOffset + 2] = 0x03; arc[localOffset + 3] = 0x04;
    arc[localOffset + 4] = EXTRACT_VERSION; arc[localOffset + 5] = 0;
    arc[localOffset + 6] = 0; arc[localOffset + 7] = 0x08; // UTF8_FLAG = 0x0800
    arc[localOffset + 8] = COMPRESSION_METHOD; arc[localOffset + 9] = 0;
    arc[localOffset + 10] = DOS_TIME; arc[localOffset + 11] = 0;
    arc[localOffset + 12] = DOS_DATE; arc[localOffset + 13] = 0;
    arc[localOffset + 14] = crc & 255; arc[localOffset + 15] = (crc >>> 8) & 255;
    arc[localOffset + 16] = (crc >>> 16) & 255; arc[localOffset + 17] = (crc >>> 24) & 255;
    arc[localOffset + 18] = compLen & 255; arc[localOffset + 19] = (compLen >>> 8) & 255;
    arc[localOffset + 20] = (compLen >>> 16) & 255; arc[localOffset + 21] = (compLen >>> 24) & 255;
    arc[localOffset + 22] = contentLen & 255; arc[localOffset + 23] = (contentLen >>> 8) & 255;
    arc[localOffset + 24] = (contentLen >>> 16) & 255; arc[localOffset + 25] = (contentLen >>> 24) & 255;
    arc[localOffset + 26] = nameLen & 255; arc[localOffset + 27] = (nameLen >>> 8) & 255;
    arc[localOffset + 28] = 0; arc[localOffset + 29] = 0;

    // Copy compressed bytes directly after name
    const dataOff = nameOff + nameLen;
    for (let i = 0; i < compLen; i++) arc[dataOff + i] = deflateBuf[i];
    arcPos = dataOff + compLen;

    entryCrc[index] = crc;
    entryCompSize[index] = compLen;
    entrySize[index] = contentLen;
    entryLocalOff[index] = localOffset;
    entryNameOff[index] = nameOff;
    entryNameLen[index] = nameLen;
    inputBytes += contentLen;
  }

  // --- Phase 2: Central directory + EOCD ------------------------------------
  const centralOffset = arcPos;
  for (let index = 0; index < entryCount; index++) {
    const p = arcPos;
    const crc = entryCrc[index];
    const compLen = entryCompSize[index];
    const size = entrySize[index];
    const localOff = entryLocalOff[index];
    const nameOff = entryNameOff[index];
    const nameLen = entryNameLen[index];

    arc[p] = 0x50; arc[p + 1] = 0x4b; arc[p + 2] = 0x01; arc[p + 3] = 0x02;
    arc[p + 4] = 0x14; arc[p + 5] = 0x03; // CREATOR_VERSION 0x0314
    arc[p + 6] = EXTRACT_VERSION; arc[p + 7] = 0;
    arc[p + 8] = 0; arc[p + 9] = 0x08;
    arc[p + 10] = COMPRESSION_METHOD; arc[p + 11] = 0;
    arc[p + 12] = DOS_TIME; arc[p + 13] = 0;
    arc[p + 14] = DOS_DATE; arc[p + 15] = 0;
    arc[p + 16] = crc & 255; arc[p + 17] = (crc >>> 8) & 255;
    arc[p + 18] = (crc >>> 16) & 255; arc[p + 19] = (crc >>> 24) & 255;
    arc[p + 20] = compLen & 255; arc[p + 21] = (compLen >>> 8) & 255;
    arc[p + 22] = (compLen >>> 16) & 255; arc[p + 23] = (compLen >>> 24) & 255;
    arc[p + 24] = size & 255; arc[p + 25] = (size >>> 8) & 255;
    arc[p + 26] = (size >>> 16) & 255; arc[p + 27] = (size >>> 24) & 255;
    arc[p + 28] = nameLen & 255; arc[p + 29] = (nameLen >>> 8) & 255;
    arc[p + 30] = 0; arc[p + 31] = 0;
    arc[p + 32] = 0; arc[p + 33] = 0;
    arc[p + 34] = 0; arc[p + 35] = 0;
    arc[p + 36] = 0; arc[p + 37] = 0;
    arc[p + 38] = UNIX_ATTR & 255; arc[p + 39] = (UNIX_ATTR >>> 8) & 255;
    arc[p + 40] = (UNIX_ATTR >>> 16) & 255; arc[p + 41] = (UNIX_ATTR >>> 24) & 255;
    arc[p + 42] = localOff & 255; arc[p + 43] = (localOff >>> 8) & 255;
    arc[p + 44] = (localOff >>> 16) & 255; arc[p + 45] = (localOff >>> 24) & 255;

    const dstName = p + 46;
    for (let i = 0; i < nameLen; i++) arc[dstName + i] = arc[nameOff + i];
    arcPos = dstName + nameLen;
  }

  const centralSize = arcPos - centralOffset;
  const eocdPos = arcPos;
  arc[eocdPos] = 0x50; arc[eocdPos + 1] = 0x4b; arc[eocdPos + 2] = 0x05; arc[eocdPos + 3] = 0x06;
  arc[eocdPos + 4] = 0; arc[eocdPos + 5] = 0;
  arc[eocdPos + 6] = 0; arc[eocdPos + 7] = 0;
  arc[eocdPos + 8] = entryCount & 255; arc[eocdPos + 9] = (entryCount >>> 8) & 255;
  arc[eocdPos + 10] = entryCount & 255; arc[eocdPos + 11] = (entryCount >>> 8) & 255;
  arc[eocdPos + 12] = centralSize & 255; arc[eocdPos + 13] = (centralSize >>> 8) & 255;
  arc[eocdPos + 14] = (centralSize >>> 16) & 255; arc[eocdPos + 15] = (centralSize >>> 24) & 255;
  arc[eocdPos + 16] = centralOffset & 255; arc[eocdPos + 17] = (centralOffset >>> 8) & 255;
  arc[eocdPos + 18] = (centralOffset >>> 16) & 255; arc[eocdPos + 19] = (centralOffset >>> 24) & 255;
  arc[eocdPos + 20] = 0; arc[eocdPos + 21] = 0;
  const archiveLen = eocdPos + 22;

  // --- Phase 3: Inspect archive + verify headers + extract selected entries --
  let foundEocd = -1;
  const eocdStart = archiveLen > 65_557 ? archiveLen - 65_557 : 0;
  for (let o = archiveLen - 22; o >= eocdStart; o--) {
    if (u32(arc, o) === 0x06054b50) { foundEocd = o; break; }
  }
  if (foundEocd + 22 !== archiveLen || u16(arc, foundEocd + 20) !== 0) {
    throw new Error("EOCD metadata mismatch");
  }
  if (u16(arc, foundEocd + 4) !== 0 || u16(arc, foundEocd + 6) !== 0) {
    throw new Error("multi-disk ZIP forbidden");
  }
  const count = u16(arc, foundEocd + 10);
  if (count !== u16(arc, foundEocd + 8) || count !== entryCount) {
    throw new Error("entry count mismatch");
  }
  const cdSize = u32(arc, foundEocd + 12);
  const cdOff = u32(arc, foundEocd + 16);
  if (cdOff + cdSize !== foundEocd) throw new Error("central-directory bounds mismatch");

  const listing = ws.listingBuf;
  const extracted = ws.extractedBuf;
  const nameScratch = ws.nameScratch;
  const inflateBuf = ws.inflateBuf;
  const expContentBuf = ws.expectedContentBuf;

  let listPos = 0;
  let extPos = 0;
  let extractedBytes = 0;
  let extractedEntries = 0;
  let selCursor = 0;
  let nextSel = SELECTED_INDICES[0] < entryCount ? SELECTED_INDICES[0] : -1;

  let cursor = cdOff;
  for (let index = 0; index < count; index++) {
    if (cursor + 46 > foundEocd || u32(arc, cursor) !== 0x02014b50) {
      throw new Error("invalid central header");
    }
    if (
      u16(arc, cursor + 4) !== CREATOR_VERSION ||
      u16(arc, cursor + 6) !== EXTRACT_VERSION ||
      u16(arc, cursor + 8) !== UTF8_FLAG ||
      u16(arc, cursor + 10) !== COMPRESSION_METHOD ||
      u16(arc, cursor + 12) !== DOS_TIME ||
      u16(arc, cursor + 14) !== DOS_DATE ||
      u16(arc, cursor + 30) !== 0 ||
      u16(arc, cursor + 32) !== 0 ||
      u16(arc, cursor + 34) !== 0 ||
      u16(arc, cursor + 36) !== 0 ||
      u32(arc, cursor + 38) !== UNIX_ATTR
    ) {
      throw new Error("metadata policy mismatch");
    }
    const crc = u32(arc, cursor + 16);
    const compSize = u32(arc, cursor + 20);
    const size = u32(arc, cursor + 24);
    const nameLen = u16(arc, cursor + 28);
    const localOff = u32(arc, cursor + 42);

    const cdNameOff = cursor + 46;
    if (cdNameOff + nameLen > foundEocd) throw new Error("central name overflow");

    assertSafePathBytes(arc, cdNameOff, nameLen);
    const expNameLen = writePathBytes(index, nameScratch, 0);
    if (nameLen !== expNameLen) throw new Error("path order mismatch");
    for (let i = 0; i < nameLen; i++) {
      if (arc[cdNameOff + i] !== nameScratch[i]) throw new Error("path order mismatch");
    }

    // Write listing record
    listing[listPos] = nameLen & 255;
    listing[listPos + 1] = (nameLen >>> 8) & 255;
    listPos += 2;
    for (let i = 0; i < nameLen; i++) listing[listPos + i] = arc[cdNameOff + i];
    listPos += nameLen;
    listing[listPos] = size & 255; listing[listPos + 1] = (size >>> 8) & 255;
    listing[listPos + 2] = (size >>> 16) & 255; listing[listPos + 3] = (size >>> 24) & 255;
    listing[listPos + 4] = compSize & 255; listing[listPos + 5] = (compSize >>> 8) & 255;
    listing[listPos + 6] = (compSize >>> 16) & 255; listing[listPos + 7] = (compSize >>> 24) & 255;
    listing[listPos + 8] = crc & 255; listing[listPos + 9] = (crc >>> 8) & 255;
    listing[listPos + 10] = (crc >>> 16) & 255; listing[listPos + 11] = (crc >>> 24) & 255;
    listPos += 12;

    // Verify local header matches central header
    if (localOff + 30 > cdOff || u32(arc, localOff) !== 0x04034b50) {
      throw new Error("invalid local header");
    }
    if (
      u16(arc, localOff + 4) !== EXTRACT_VERSION ||
      u16(arc, localOff + 6) !== UTF8_FLAG ||
      u16(arc, localOff + 8) !== COMPRESSION_METHOD ||
      u16(arc, localOff + 10) !== DOS_TIME ||
      u16(arc, localOff + 12) !== DOS_DATE ||
      u32(arc, localOff + 14) !== crc ||
      u32(arc, localOff + 18) !== compSize ||
      u32(arc, localOff + 22) !== size ||
      u16(arc, localOff + 26) !== nameLen ||
      u16(arc, localOff + 28) !== 0
    ) {
      throw new Error("local metadata mismatch");
    }
    const localNameOff = localOff + 30;
    const dataOff = localNameOff + nameLen;
    if (dataOff + compSize > cdOff) throw new Error("compressed data overflow");
    for (let i = 0; i < nameLen; i++) {
      if (arc[localNameOff + i] !== arc[cdNameOff + i]) {
        throw new Error("local and central names differ");
      }
    }

    if (index === nextSel) {
      const plainLen = inflateFixedOpt(arc, dataOff, compSize, size, inflateBuf);
      if (crc32Range(inflateBuf, plainLen) !== crc) throw new Error("CRC mismatch");
      const expLen = fillContent(index, expContentBuf);
      if (expLen !== plainLen) throw new Error("extracted content mismatch");
      for (let i = 0; i < plainLen; i++) {
        if (inflateBuf[i] !== expContentBuf[i]) throw new Error("extracted content mismatch");
      }
      extracted[extPos] = index & 255; extracted[extPos + 1] = (index >>> 8) & 255;
      extracted[extPos + 2] = (index >>> 16) & 255; extracted[extPos + 3] = (index >>> 24) & 255;
      extracted[extPos + 4] = plainLen & 255; extracted[extPos + 5] = (plainLen >>> 8) & 255;
      extracted[extPos + 6] = (plainLen >>> 16) & 255; extracted[extPos + 7] = (plainLen >>> 24) & 255;
      extPos += 8;
      for (let i = 0; i < plainLen; i++) extracted[extPos + i] = inflateBuf[i];
      extPos += plainLen;
      extractedBytes += plainLen;
      extractedEntries++;
      selCursor++;
      nextSel = selCursor < SELECTED_INDICES.length && SELECTED_INDICES[selCursor] < entryCount
        ? SELECTED_INDICES[selCursor]
        : -1;
    }

    cursor = cdNameOff + nameLen;
  }

  if (cursor !== foundEocd) throw new Error("central directory trailing bytes");

  return {
    variant: "js-opt",
    archive: arc.subarray(0, archiveLen),
    listing: listing.subarray(0, listPos),
    extracted: extracted.subarray(0, extPos),
    counters: {
      entries: entryCount,
      inputBytes,
      crcBytes: inputBytes,
      deflateLiterals: stats.deflateLiterals,
      deflateMatches: stats.deflateMatches,
      deflateMatchedBytes: stats.deflateMatchedBytes,
      deflateEndSymbols: entryCount,
      localHeaders: entryCount,
      centralHeaders: entryCount,
      zip64Records: 0,
      boundaryCrossings: 0,
      listedEntries: count,
      extractedEntries,
      extractedBytes,
    },
  };
}
