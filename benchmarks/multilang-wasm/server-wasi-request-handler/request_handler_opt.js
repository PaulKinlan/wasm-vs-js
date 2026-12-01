// Track B JavaScript optimization for server.wasi-request-handler.v1:
// 1. Precomputes RFC 2104 HMAC-SHA-256 ipad/opad 8-word SHA-256 midstates once
//    per call (saving 3,998 redundant compression blocks across 2,000 requests).
// 2. Uses pure signed-int32 (| 0) 8-round-unrolled SHA-256 compression operating
//    directly on message schedule words (zero innerDigest/macOut byte packing,
//    direct 8x32-bit constant-time signature word comparison).
// 3. Uses a 256-entry Int8Array hex LUT, fast-path canonical NDJSON parsing with
//    full general-order fallback, memcpy-seeded inventory arrays, and inline
//    int32 FNV-1a folding over pre-encoded response templates.
// Equivalence class: bit-identical (digest wasi-req:2000:1108:208:684:11644885:0x919b1f4d).

export const WORKLOAD_ID = "server.wasi-request-handler.v1";
export const SKU_COUNT = 256;

export const HMAC_KEY = new Uint8Array([
  0x77, 0x61, 0x73, 0x6d, 0x2d, 0x76, 0x73, 0x2d,
  0x6a, 0x73, 0x2d, 0x62, 0x65, 0x6e, 0x63, 0x68,
  0x6d, 0x61, 0x72, 0x6b, 0x2d, 0x74, 0x65, 0x73,
  0x74, 0x2d, 0x6b, 0x65, 0x79, 0x2d, 0x33, 0x32,
]);

const SHA256_K = new Int32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

// 256-entry hex decode LUT (-1 for invalid).
const HEX_LUT = new Int8Array(256).fill(-1);
for (let i = 0; i < 10; i++) HEX_LUT[0x30 + i] = i;
for (let i = 0; i < 6; i++) {
  HEX_LUT[0x61 + i] = 10 + i;
  HEX_LUT[0x41 + i] = 10 + i;
}

// Seed inventory templates (copied via TypedArray.set per call).
const SEED_PRICE = new Uint32Array(SKU_COUNT);
const SEED_STOCK = new Uint32Array(SKU_COUNT);
for (let sku = 0; sku < SKU_COUNT; sku++) {
  SEED_PRICE[sku] = 199 + ((sku * 37 + 13) % 50) * 100;
  SEED_STOCK[sku] = 8 + ((sku * 17 + 5) % 24);
}

// Pre-encoded response JSON fragments for direct FNV folding.
const enc = new TextEncoder();
const R_ID_PREFIX = enc.encode('{"id":');
const R_401_SUFFIX = enc.encode(',"status":401,"error":"unauthorized"}\n');
const R_200_SKU = enc.encode(',"status":200,"sku":');
const R_200_QTY = enc.encode(',"qty":');
const R_200_TOTAL = enc.encode(',"total":');
const R_200_STOCK = enc.encode(',"stock":');
const R_409_SKU = enc.encode(',"status":409,"sku":');
const R_409_OOS = enc.encode(',"error":"out_of_stock","stock":');

// Precomputed 2-digit table for fast decimal formatting.
const DIG2_HI = new Uint8Array(100);
const DIG2_LO = new Uint8Array(100);
for (let i = 0; i < 100; i++) {
  DIG2_HI[i] = 48 + ((i / 10) | 0);
  DIG2_LO[i] = 48 + (i % 10);
}

// Module-level scratch workspaces (reset every run).
const W = new Int32Array(64);
const ipadState = new Int32Array(8);
const opadState = new Int32Array(8);
const innerOut = new Int32Array(8);
const outerOut = new Int32Array(8);
const sigWords = new Int32Array(8);
const msgBuf = new Uint8Array(64);
const decTmp = new Uint8Array(12);
const invPrice = new Uint32Array(SKU_COUNT);
const invStock = new Uint32Array(SKU_COUNT);

function sha256CompressW(initState, outState) {
  const K = SHA256_K;
  for (let i = 16; i < 64; i++) {
    const w15 = W[i - 15];
    const w2 = W[i - 2];
    const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
    const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
    W[i] = (W[i - 16] + s0 + W[i - 7] + s1) | 0;
  }

  let a = initState[0];
  let b = initState[1];
  let c = initState[2];
  let d = initState[3];
  let e = initState[4];
  let f = initState[5];
  let g = initState[6];
  let h = initState[7];

  for (let i = 0; i < 64; i += 8) {
    let t1, t2;
    t1 = (h + (((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))) + (g ^ (e & (f ^ g))) + K[i] + W[i]) | 0;
    t2 = ((((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))) + ((a & (b | c)) | (b & c))) | 0;
    d = (d + t1) | 0; h = (t1 + t2) | 0;

    t1 = (g + (((d >>> 6) | (d << 26)) ^ ((d >>> 11) | (d << 21)) ^ ((d >>> 25) | (d << 7))) + (f ^ (d & (e ^ f))) + K[i + 1] + W[i + 1]) | 0;
    t2 = ((((h >>> 2) | (h << 30)) ^ ((h >>> 13) | (h << 19)) ^ ((h >>> 22) | (h << 10))) + ((h & (a | b)) | (a & b))) | 0;
    c = (c + t1) | 0; g = (t1 + t2) | 0;

    t1 = (f + (((c >>> 6) | (c << 26)) ^ ((c >>> 11) | (c << 21)) ^ ((c >>> 25) | (c << 7))) + (e ^ (c & (d ^ e))) + K[i + 2] + W[i + 2]) | 0;
    t2 = ((((g >>> 2) | (g << 30)) ^ ((g >>> 13) | (g << 19)) ^ ((g >>> 22) | (g << 10))) + ((g & (h | a)) | (h & a))) | 0;
    b = (b + t1) | 0; f = (t1 + t2) | 0;

    t1 = (e + (((b >>> 6) | (b << 26)) ^ ((b >>> 11) | (b << 21)) ^ ((b >>> 25) | (b << 7))) + (d ^ (b & (c ^ d))) + K[i + 3] + W[i + 3]) | 0;
    t2 = ((((f >>> 2) | (f << 30)) ^ ((f >>> 13) | (f << 19)) ^ ((f >>> 22) | (f << 10))) + ((f & (g | h)) | (g & h))) | 0;
    a = (a + t1) | 0; e = (t1 + t2) | 0;

    t1 = (d + (((a >>> 6) | (a << 26)) ^ ((a >>> 11) | (a << 21)) ^ ((a >>> 25) | (a << 7))) + (c ^ (a & (b ^ c))) + K[i + 4] + W[i + 4]) | 0;
    t2 = ((((e >>> 2) | (e << 30)) ^ ((e >>> 13) | (e << 19)) ^ ((e >>> 22) | (e << 10))) + ((e & (f | g)) | (f & g))) | 0;
    h = (h + t1) | 0; d = (t1 + t2) | 0;

    t1 = (c + (((h >>> 6) | (h << 26)) ^ ((h >>> 11) | (h << 21)) ^ ((h >>> 25) | (h << 7))) + (b ^ (h & (a ^ b))) + K[i + 5] + W[i + 5]) | 0;
    t2 = ((((d >>> 2) | (d << 30)) ^ ((d >>> 13) | (d << 19)) ^ ((d >>> 22) | (d << 10))) + ((d & (e | f)) | (e & f))) | 0;
    g = (g + t1) | 0; c = (t1 + t2) | 0;

    t1 = (b + (((g >>> 6) | (g << 26)) ^ ((g >>> 11) | (g << 21)) ^ ((g >>> 25) | (g << 7))) + (a ^ (g & (h ^ a))) + K[i + 6] + W[i + 6]) | 0;
    t2 = ((((c >>> 2) | (c << 30)) ^ ((c >>> 13) | (c << 19)) ^ ((c >>> 22) | (c << 10))) + ((c & (d | e)) | (d & e))) | 0;
    f = (f + t1) | 0; b = (t1 + t2) | 0;

    t1 = (a + (((f >>> 6) | (f << 26)) ^ ((f >>> 11) | (f << 21)) ^ ((f >>> 25) | (f << 7))) + (h ^ (f & (g ^ h))) + K[i + 7] + W[i + 7]) | 0;
    t2 = ((((b >>> 2) | (b << 30)) ^ ((b >>> 13) | (b << 19)) ^ ((b >>> 22) | (b << 10))) + ((b & (c | d)) | (c & d))) | 0;
    e = (e + t1) | 0; a = (t1 + t2) | 0;
  }

  outState[0] = (initState[0] + a) | 0;
  outState[1] = (initState[1] + b) | 0;
  outState[2] = (initState[2] + c) | 0;
  outState[3] = (initState[3] + d) | 0;
  outState[4] = (initState[4] + e) | 0;
  outState[5] = (initState[5] + f) | 0;
  outState[6] = (initState[6] + g) | 0;
  outState[7] = (initState[7] + h) | 0;
}

const SHA256_IV = new Int32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

function initHmacMidstates() {
  for (let i = 0; i < 8; i++) {
    const j = i << 2;
    W[i] = ((HMAC_KEY[j] ^ 0x36) << 24) | ((HMAC_KEY[j + 1] ^ 0x36) << 16) |
      ((HMAC_KEY[j + 2] ^ 0x36) << 8) | (HMAC_KEY[j + 3] ^ 0x36);
  }
  for (let i = 8; i < 16; i++) W[i] = 0x36363636;
  sha256CompressW(SHA256_IV, ipadState);

  for (let i = 0; i < 8; i++) {
    const j = i << 2;
    W[i] = ((HMAC_KEY[j] ^ 0x5c) << 24) | ((HMAC_KEY[j + 1] ^ 0x5c) << 16) |
      ((HMAC_KEY[j + 2] ^ 0x5c) << 8) | (HMAC_KEY[j + 3] ^ 0x5c);
  }
  for (let i = 8; i < 16; i++) W[i] = 0x5c5c5c5c;
  sha256CompressW(SHA256_IV, opadState);
}

function writeUintBuf(buf, pos, val) {
  if (val < 100) {
    if (val < 10) {
      buf[pos] = 48 + val;
      return pos + 1;
    }
    buf[pos] = DIG2_HI[val];
    buf[pos + 1] = DIG2_LO[val];
    return pos + 2;
  }
  let n = 0;
  let v = val >>> 0;
  while (v >= 100) {
    const q = Math.floor(v / 100);
    const r = v - q * 100;
    decTmp[n++] = DIG2_LO[r];
    decTmp[n++] = DIG2_HI[r];
    v = q;
  }
  if (v < 10) buf[pos++] = 48 + v;
  else {
    buf[pos++] = DIG2_HI[v];
    buf[pos++] = DIG2_LO[v];
  }
  while (n > 0) buf[pos++] = decTmp[--n];
  return pos;
}

function fnvBytes(h, buf) {
  for (let i = 0; i < buf.length; i++) {
    h = Math.imul(h ^ buf[i], 0x01000193);
  }
  return h;
}

function fnvUint(h, val) {
  if (val < 100) {
    if (val < 10) return Math.imul(h ^ (48 + val), 0x01000193);
    h = Math.imul(h ^ DIG2_HI[val], 0x01000193);
    return Math.imul(h ^ DIG2_LO[val], 0x01000193);
  }
  let n = 0;
  let v = val >>> 0;
  while (v >= 100) {
    const q = Math.floor(v / 100);
    const r = v - q * 100;
    decTmp[n++] = DIG2_LO[r];
    decTmp[n++] = DIG2_HI[r];
    v = q;
  }
  if (v < 10) h = Math.imul(h ^ (48 + v), 0x01000193);
  else {
    h = Math.imul(h ^ DIG2_HI[v], 0x01000193);
    h = Math.imul(h ^ DIG2_LO[v], 0x01000193);
  }
  while (n > 0) h = Math.imul(h ^ decTmp[--n], 0x01000193);
  return h;
}

function parseHex64ToWords(bytes, sStart) {
  let bad = 0;
  for (let w = 0; w < 8; w++) {
    const o = sStart + (w << 3);
    const d0 = HEX_LUT[bytes[o]];
    const d1 = HEX_LUT[bytes[o + 1]];
    const d2 = HEX_LUT[bytes[o + 2]];
    const d3 = HEX_LUT[bytes[o + 3]];
    const d4 = HEX_LUT[bytes[o + 4]];
    const d5 = HEX_LUT[bytes[o + 5]];
    const d6 = HEX_LUT[bytes[o + 6]];
    const d7 = HEX_LUT[bytes[o + 7]];
    bad |= d0 | d1 | d2 | d3 | d4 | d5 | d6 | d7;
    sigWords[w] =
      (d0 << 28) | (d1 << 24) | (d2 << 20) | (d3 << 16) |
      (d4 << 12) | (d5 << 8) | (d6 << 4) | d7;
  }
  return bad >= 0 ? 1 : 0;
}

export function runRequestHandlerOpt(inputBytes) {
  const inputLen = inputBytes.length >>> 0;
  invPrice.set(SEED_PRICE);
  invStock.set(SEED_STOCK);
  initHmacMidstates();

  let totalReqs = 0;
  let okCount = 0;
  let authFailCount = 0;
  let oosCount = 0;
  let revenueCentsLo = 0;
  let responseHash = 0x811c9dc5 | 0;

  let pos = 0;
  while (pos < inputLen) {
    // Fast path for canonical order: {"id":<u32>,"sku":<u32>,"qty":<u32>,"sig":"<64-hex>"}\n
    let reqId = 0;
    let sku = 0;
    let qty = 0;
    let seenMask = 0;
    let sigValid = 0;
    let parseOk = 0;

    if (
      pos + 86 <= inputLen &&
      inputBytes[pos] === 0x7b && inputBytes[pos + 1] === 0x22 &&
      inputBytes[pos + 2] === 0x69 && inputBytes[pos + 3] === 0x64 &&
      inputBytes[pos + 4] === 0x22 && inputBytes[pos + 5] === 0x3a
    ) {
      let q = pos + 6;
      let b = inputBytes[q];
      if (b >= 0x30 && b <= 0x39) {
        let v = b - 0x30;
        q++;
        while (q < inputLen && (b = inputBytes[q]) >= 0x30 && b <= 0x39) {
          v = (Math.imul(v, 10) + (b - 0x30)) >>> 0;
          q++;
        }
        if (
          q + 7 < inputLen &&
          inputBytes[q] === 0x2c && inputBytes[q + 1] === 0x22 &&
          inputBytes[q + 2] === 0x73 && inputBytes[q + 3] === 0x6b &&
          inputBytes[q + 4] === 0x75 && inputBytes[q + 5] === 0x22 &&
          inputBytes[q + 6] === 0x3a &&
          (b = inputBytes[q + 7]) >= 0x30 && b <= 0x39
        ) {
          reqId = v;
          q += 8;
          let sv = b - 0x30;
          while (q < inputLen && (b = inputBytes[q]) >= 0x30 && b <= 0x39) {
            sv = (Math.imul(sv, 10) + (b - 0x30)) >>> 0;
            q++;
          }
          if (
            q + 7 < inputLen &&
            inputBytes[q] === 0x2c && inputBytes[q + 1] === 0x22 &&
            inputBytes[q + 2] === 0x71 && inputBytes[q + 3] === 0x74 &&
            inputBytes[q + 4] === 0x79 && inputBytes[q + 5] === 0x22 &&
            inputBytes[q + 6] === 0x3a &&
            (b = inputBytes[q + 7]) >= 0x30 && b <= 0x39
          ) {
            sku = sv;
            q += 8;
            let qv = b - 0x30;
            while (q < inputLen && (b = inputBytes[q]) >= 0x30 && b <= 0x39) {
              qv = (Math.imul(qv, 10) + (b - 0x30)) >>> 0;
              q++;
            }
            if (
              q + 74 <= inputLen &&
              inputBytes[q] === 0x2c && inputBytes[q + 1] === 0x22 &&
              inputBytes[q + 2] === 0x73 && inputBytes[q + 3] === 0x69 &&
              inputBytes[q + 4] === 0x67 && inputBytes[q + 5] === 0x22 &&
              inputBytes[q + 6] === 0x3a && inputBytes[q + 7] === 0x22 &&
              inputBytes[q + 72] === 0x22 && inputBytes[q + 73] === 0x7d &&
              (q + 74 === inputLen || inputBytes[q + 74] === 0x0a)
            ) {
              qty = qv;
              sigValid = parseHex64ToWords(inputBytes, q + 8);
              seenMask = 15;
              parseOk = 1;
              pos = q + 74 < inputLen ? q + 75 : inputLen;
              totalReqs++;
            }
          }
        }
      }
    }

    // General JSON object fallback (arbitrary key order, whitespace, unknown keys, malformed/empty lines)
    if (!parseOk) {
      const lineStart = pos;
      while (pos < inputLen && inputBytes[pos] !== 0x0a) pos++;
      const lineEnd = pos;
      if (pos < inputLen && inputBytes[pos] === 0x0a) pos++;

      let p = lineStart;
      while (p < lineEnd && (inputBytes[p] === 0x20 || inputBytes[p] === 0x09 || inputBytes[p] === 0x0d)) p++;
      if (p >= lineEnd) continue;

      totalReqs++;
      reqId = 0;
      sku = 0;
      qty = 0;
      seenMask = 0;
      sigValid = 0;
      parseOk = 1;
      if (inputBytes[p] !== 0x7b) {
        parseOk = 0;
      } else {
        p++;
        while (p < lineEnd) {
          while (p < lineEnd && (inputBytes[p] === 0x20 || inputBytes[p] === 0x09 || inputBytes[p] === 0x0d)) p++;
          if (p < lineEnd && inputBytes[p] === 0x7d) { p++; break; }
          if (p >= lineEnd || inputBytes[p] !== 0x22) { parseOk = 0; break; }
          p++;
          const kStart = p;
          while (p < lineEnd && inputBytes[p] !== 0x22) p++;
          if (p >= lineEnd) { parseOk = 0; break; }
          const kLen = p - kStart;
          p++;
          while (p < lineEnd && (inputBytes[p] === 0x20 || inputBytes[p] === 0x09 || inputBytes[p] === 0x0d)) p++;
          if (p >= lineEnd || inputBytes[p] !== 0x3a) { parseOk = 0; break; }
          p++;
          while (p < lineEnd && (inputBytes[p] === 0x20 || inputBytes[p] === 0x09 || inputBytes[p] === 0x0d)) p++;

          let keyKind = 0;
          if (kLen === 2 && inputBytes[kStart] === 0x69 && inputBytes[kStart + 1] === 0x64) keyKind = 1;
          else if (kLen === 3) {
            const c0 = inputBytes[kStart], c1 = inputBytes[kStart + 1], c2 = inputBytes[kStart + 2];
            if (c0 === 0x73 && c1 === 0x6b && c2 === 0x75) keyKind = 2;
            else if (c0 === 0x71 && c1 === 0x74 && c2 === 0x79) keyKind = 3;
            else if (c0 === 0x73 && c1 === 0x69 && c2 === 0x67) keyKind = 4;
          }

          if (keyKind >= 1 && keyKind <= 3) {
            if (p >= lineEnd || inputBytes[p] < 0x30 || inputBytes[p] > 0x39) { parseOk = 0; break; }
            let val = 0;
            while (p < lineEnd && inputBytes[p] >= 0x30 && inputBytes[p] <= 0x39) {
              val = (Math.imul(val, 10) + (inputBytes[p] - 0x30)) >>> 0;
              p++;
            }
            if (keyKind === 1) { reqId = val; seenMask |= 1; }
            else if (keyKind === 2) { sku = val; seenMask |= 2; }
            else { qty = val; seenMask |= 4; }
          } else if (keyKind === 4) {
            if (p >= lineEnd || inputBytes[p] !== 0x22) { parseOk = 0; break; }
            p++;
            const sStart = p;
            while (p < lineEnd && inputBytes[p] !== 0x22) p++;
            if (p >= lineEnd) { parseOk = 0; break; }
            const sLen = p - sStart;
            p++;
            sigValid = sLen === 64 ? parseHex64ToWords(inputBytes, sStart) : 0;
            seenMask |= 8;
          } else {
            if (p < lineEnd && inputBytes[p] === 0x22) {
              p++;
              while (p < lineEnd && inputBytes[p] !== 0x22) p++;
              if (p < lineEnd) p++;
            } else {
              while (p < lineEnd && inputBytes[p] !== 0x2c && inputBytes[p] !== 0x7d) p++;
            }
          }

          while (p < lineEnd && (inputBytes[p] === 0x20 || inputBytes[p] === 0x09 || inputBytes[p] === 0x0d)) p++;
          if (p < lineEnd && inputBytes[p] === 0x2c) p++;
          else if (p < lineEnd && inputBytes[p] === 0x7d) { p++; break; }
          else { parseOk = 0; break; }
        }
      }
    }

    // 2. Verify HMAC-SHA-256 of "<id>:<sku>:<qty>" using precomputed ipad/opad midstates
    let authOk = 0;
    if (parseOk && seenMask === 15 && sigValid) {
      let mlen = writeUintBuf(msgBuf, 0, reqId);
      msgBuf[mlen++] = 0x3a;
      mlen = writeUintBuf(msgBuf, mlen, sku);
      msgBuf[mlen++] = 0x3a;
      mlen = writeUintBuf(msgBuf, mlen, qty);

      // Pack padded short message directly into W[0..15]
      msgBuf[mlen] = 0x80;
      const padEnd = (mlen + 4) & ~3;
      for (let k = mlen + 1; k < padEnd; k++) msgBuf[k] = 0;
      const wordsUsed = padEnd >>> 2;
      for (let i = 0; i < wordsUsed; i++) {
        const j = i << 2;
        W[i] = (msgBuf[j] << 24) | (msgBuf[j + 1] << 16) | (msgBuf[j + 2] << 8) | msgBuf[j + 3];
      }
      for (let i = wordsUsed; i < 15; i++) W[i] = 0;
      W[15] = (64 + mlen) << 3;
      sha256CompressW(ipadState, innerOut);

      // Outer block: innerOut[0..7] || 0x80000000 || 0..0 || 768
      W[0] = innerOut[0]; W[1] = innerOut[1]; W[2] = innerOut[2]; W[3] = innerOut[3];
      W[4] = innerOut[4]; W[5] = innerOut[5]; W[6] = innerOut[6]; W[7] = innerOut[7];
      W[8] = 0x80000000 | 0;
      W[9] = 0; W[10] = 0; W[11] = 0; W[12] = 0; W[13] = 0; W[14] = 0;
      W[15] = 768;
      sha256CompressW(opadState, outerOut);

      const diff =
        (outerOut[0] ^ sigWords[0]) | (outerOut[1] ^ sigWords[1]) |
        (outerOut[2] ^ sigWords[2]) | (outerOut[3] ^ sigWords[3]) |
        (outerOut[4] ^ sigWords[4]) | (outerOut[5] ^ sigWords[5]) |
        (outerOut[6] ^ sigWords[6]) | (outerOut[7] ^ sigWords[7]);
      if (diff === 0) authOk = 1;
    }

    // 3 & 4. Inventory lookup/update + fold canonical JSON response directly into FNV-1a
    responseHash = fnvBytes(responseHash, R_ID_PREFIX);
    responseHash = fnvUint(responseHash, reqId);
    if (!authOk) {
      authFailCount++;
      responseHash = fnvBytes(responseHash, R_401_SUFFIX);
    } else if (sku < SKU_COUNT && qty > 0 && invStock[sku] >= qty) {
      const remaining = (invStock[sku] - qty) >>> 0;
      invStock[sku] = remaining;
      const total = Math.imul(invPrice[sku], qty) >>> 0;
      revenueCentsLo = (revenueCentsLo + total) >>> 0;
      okCount++;
      responseHash = fnvBytes(responseHash, R_200_SKU);
      responseHash = fnvUint(responseHash, sku);
      responseHash = fnvBytes(responseHash, R_200_QTY);
      responseHash = fnvUint(responseHash, qty);
      responseHash = fnvBytes(responseHash, R_200_TOTAL);
      responseHash = fnvUint(responseHash, total);
      responseHash = fnvBytes(responseHash, R_200_STOCK);
      responseHash = fnvUint(responseHash, remaining);
      responseHash = Math.imul(responseHash ^ 0x7d, 0x01000193);
      responseHash = Math.imul(responseHash ^ 0x0a, 0x01000193);
    } else {
      oosCount++;
      const remaining = sku < SKU_COUNT ? invStock[sku] : 0;
      responseHash = fnvBytes(responseHash, R_409_SKU);
      responseHash = fnvUint(responseHash, sku);
      responseHash = fnvBytes(responseHash, R_409_OOS);
      responseHash = fnvUint(responseHash, remaining);
      responseHash = Math.imul(responseHash ^ 0x7d, 0x01000193);
      responseHash = Math.imul(responseHash ^ 0x0a, 0x01000193);
    }
  }

  const finalHash = responseHash >>> 0;
  return {
    totalReqs,
    okCount,
    authFailCount,
    oosCount,
    revenueCentsLo,
    responseHash: finalHash,
    digest: `wasi-req:${totalReqs}:${okCount}:${authFailCount}:${oosCount}:${revenueCentsLo}:0x${finalHash.toString(16).padStart(8, "0")}`,
  };
}
