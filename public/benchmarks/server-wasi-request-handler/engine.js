// Deterministic WASI-Style Order Request Handler (JS + Linear-Memory Wasm)
//
// Input: 2,000 newline-delimited signed JSON order requests (~204 KB UTF-8):
//   {"id":1,"sku":42,"qty":3,"sig":"<64-hex-hmac-sha256>"}\n
// with ~10% intentionally tampered signatures and stock-depleting SKU demand
// against a 256-SKU seeded in-memory inventory table.
//
// Pipeline (100% pure code, no crypto.subtle / host shortcuts, bit-identical
// across JS, C, C++, and Rust):
//   1. Parse JSON request fields (id, sku, qty, sig) directly from UTF-8 bytes
//   2. Compute RFC 2104 HMAC-SHA-256 (over FIPS 180-4 SHA-256) of "<id>:<sku>:<qty>"
//      with a fixed 32-byte non-secret test key and constant-time verify sig
//   3. Reject invalid signatures (401); otherwise look up SKU in the 256-entry
//      inventory table, decrement stock if stock >= qty (200) or reject (409)
//   4. Render canonical JSON response line into a byte buffer and fold every
//      response byte into an FNV-1a digest

export const WORKLOAD_ID = "server.wasi-request-handler.v1";
export const REQUEST_COUNT = 2000;
export const SKU_COUNT = 256;
export const DEFAULT_WASM_URL = "/artifacts/multilang-wasm-benchmark/request_handler_c.wasm";

// Fixed 32-byte non-secret benchmark test key: "wasm-vs-js-benchmark-test-key-32"
export const HMAC_KEY = new Uint8Array([
  0x77, 0x61, 0x73, 0x6d, 0x2d, 0x76, 0x73, 0x2d,
  0x6a, 0x73, 0x2d, 0x62, 0x65, 0x6e, 0x63, 0x68,
  0x6d, 0x61, 0x72, 0x6b, 0x2d, 0x74, 0x65, 0x73,
  0x74, 0x2d, 0x6b, 0x65, 0x79, 0x2d, 0x33, 0x32,
]);

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const HEX_LOWER = new Uint8Array([
  0x30, 0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37,
  0x38, 0x39, 0x61, 0x62, 0x63, 0x64, 0x65, 0x66,
]);

// Reusable scratch buffers (zero allocation inside request loop; reset every run)
const shaW = new Uint32Array(64);
const shaState = new Uint32Array(8);
const shaBlock = new Uint8Array(64);
const innerDigest = new Uint8Array(32);
const macOut = new Uint8Array(32);
const sigBytes = new Uint8Array(32);
const msgBuf = new Uint8Array(64);
const respBuf = new Uint8Array(128);
const invPrice = new Uint32Array(SKU_COUNT);
const invStock = new Uint32Array(SKU_COUNT);

function sha256Compress(state, block, off) {
  for (let i = 0; i < 16; i++) {
    const j = off + (i << 2);
    shaW[i] = ((block[j] << 24) | (block[j + 1] << 16) | (block[j + 2] << 8) | block[j + 3]) >>> 0;
  }
  for (let i = 16; i < 64; i++) {
    const w15 = shaW[i - 15];
    const w2 = shaW[i - 2];
    const s0 = (((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3)) >>> 0;
    const s1 = (((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10)) >>> 0;
    shaW[i] = (shaW[i - 16] + s0 + shaW[i - 7] + s1) >>> 0;
  }

  let a = state[0];
  let b = state[1];
  let c = state[2];
  let d = state[3];
  let e = state[4];
  let f = state[5];
  let g = state[6];
  let h = state[7];

  for (let i = 0; i < 64; i++) {
    const S1 = (((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))) >>> 0;
    const ch = ((e & f) ^ (~e & g)) >>> 0;
    const temp1 = (h + S1 + ch + SHA256_K[i] + shaW[i]) >>> 0;
    const S0 = (((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))) >>> 0;
    const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
    const temp2 = (S0 + maj) >>> 0;

    h = g;
    g = f;
    f = e;
    e = (d + temp1) >>> 0;
    d = c;
    c = b;
    b = a;
    a = (temp1 + temp2) >>> 0;
  }

  state[0] = (state[0] + a) >>> 0;
  state[1] = (state[1] + b) >>> 0;
  state[2] = (state[2] + c) >>> 0;
  state[3] = (state[3] + d) >>> 0;
  state[4] = (state[4] + e) >>> 0;
  state[5] = (state[5] + f) >>> 0;
  state[6] = (state[6] + g) >>> 0;
  state[7] = (state[7] + h) >>> 0;
}

function sha256Reset(state) {
  state[0] = 0x6a09e667;
  state[1] = 0xbb67ae85;
  state[2] = 0x3c6ef372;
  state[3] = 0xa54ff53a;
  state[4] = 0x510e527f;
  state[5] = 0x9b05688c;
  state[6] = 0x1f83d9ab;
  state[7] = 0x5be0cd19;
}

function sha256FinishShort(state, data, len, totalBits, out) {
  for (let i = 0; i < 64; i++) shaBlock[i] = 0;
  for (let i = 0; i < len; i++) shaBlock[i] = data[i];
  shaBlock[len] = 0x80;
  shaBlock[60] = (totalBits >>> 24) & 0xff;
  shaBlock[61] = (totalBits >>> 16) & 0xff;
  shaBlock[62] = (totalBits >>> 8) & 0xff;
  shaBlock[63] = totalBits & 0xff;
  sha256Compress(state, shaBlock, 0);
  for (let i = 0; i < 8; i++) {
    const v = state[i];
    out[i * 4] = (v >>> 24) & 0xff;
    out[i * 4 + 1] = (v >>> 16) & 0xff;
    out[i * 4 + 2] = (v >>> 8) & 0xff;
    out[i * 4 + 3] = v & 0xff;
  }
}

/** Pure RFC 2104 HMAC-SHA-256 for short payloads (msgLen <= 55). */
export function hmacSha256(msg, msgLen, out) {
  // Inner hash: SHA-256((key ^ 0x36) || msg)
  sha256Reset(shaState);
  for (let i = 0; i < 32; i++) shaBlock[i] = HMAC_KEY[i] ^ 0x36;
  for (let i = 32; i < 64; i++) shaBlock[i] = 0x36;
  sha256Compress(shaState, shaBlock, 0);
  sha256FinishShort(shaState, msg, msgLen, (64 + msgLen) * 8, innerDigest);

  // Outer hash: SHA-256((key ^ 0x5c) || innerDigest)
  sha256Reset(shaState);
  for (let i = 0; i < 32; i++) shaBlock[i] = HMAC_KEY[i] ^ 0x5c;
  for (let i = 32; i < 64; i++) shaBlock[i] = 0x5c;
  sha256Compress(shaState, shaBlock, 0);
  sha256FinishShort(shaState, innerDigest, 32, (64 + 32) * 8, out);
}

function writeAscii(buf, pos, str) {
  for (let i = 0; i < str.length; i++) {
    buf[pos++] = str.charCodeAt(i);
  }
  return pos;
}

function writeUint(buf, pos, val) {
  val = val >>> 0;
  if (val === 0) {
    buf[pos++] = 0x30;
    return pos;
  }
  const start = pos;
  while (val > 0) {
    const q = Math.floor(val / 10);
    buf[pos++] = 0x30 + (val - q * 10);
    val = q;
  }
  let lo = start;
  let hi = pos - 1;
  while (lo < hi) {
    const tmp = buf[lo];
    buf[lo] = buf[hi];
    buf[hi] = tmp;
    lo++;
    hi--;
  }
  return pos;
}

function hexVal(b) {
  if (b >= 0x30 && b <= 0x39) return b - 0x30;
  if (b >= 0x61 && b <= 0x66) return b - 0x61 + 10;
  if (b >= 0x41 && b <= 0x46) return b - 0x41 + 10;
  return -1;
}

function seedInventory() {
  for (let sku = 0; sku < SKU_COUNT; sku++) {
    invPrice[sku] = 199 + ((sku * 37 + 13) % 50) * 100;
    invStock[sku] = 8 + ((sku * 17 + 5) % 24);
  }
}

/** Generate the deterministic 2,000-request signed NDJSON UTF-8 fixture. */
export function generateFixture() {
  const out = new Uint8Array(REQUEST_COUNT * 128);
  let outPos = 0;
  let state = 0x6d36f1a7 >>> 0;

  function nextRand() {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state;
  }

  for (let req = 1; req <= REQUEST_COUNT; req++) {
    const sku = nextRand() % SKU_COUNT;
    const qty = 1 + (nextRand() % 8);
    const tamper = (nextRand() % 10) === 0;

    let mlen = 0;
    mlen = writeUint(msgBuf, mlen, req);
    msgBuf[mlen++] = 0x3a; // ':'
    mlen = writeUint(msgBuf, mlen, sku);
    msgBuf[mlen++] = 0x3a; // ':'
    mlen = writeUint(msgBuf, mlen, qty);

    hmacSha256(msgBuf, mlen, macOut);
    if (tamper) {
      macOut[0] ^= 0x01;
    }

    outPos = writeAscii(out, outPos, '{"id":');
    outPos = writeUint(out, outPos, req);
    outPos = writeAscii(out, outPos, ',"sku":');
    outPos = writeUint(out, outPos, sku);
    outPos = writeAscii(out, outPos, ',"qty":');
    outPos = writeUint(out, outPos, qty);
    outPos = writeAscii(out, outPos, ',"sig":"');
    for (let i = 0; i < 32; i++) {
      const b = macOut[i];
      out[outPos++] = HEX_LOWER[b >>> 4];
      out[outPos++] = HEX_LOWER[b & 0x0f];
    }
    out[outPos++] = 0x22; // '"'
    out[outPos++] = 0x7d; // '}'
    out[outPos++] = 0x0a; // '\n'
  }

  return out.slice(0, outPos);
}

/** Run the complete 2,000-request handler pipeline in pure JavaScript. */
export function runJs(inputBytes) {
  const inputLen = inputBytes.length >>> 0;
  seedInventory();

  let totalReqs = 0;
  let okCount = 0;
  let authFailCount = 0;
  let oosCount = 0;
  let revenueCentsLo = 0;
  let responseHash = 0x811c9dc5;

  let pos = 0;
  while (pos < inputLen) {
    // Find line bounds [lineStart, lineEnd)
    const lineStart = pos;
    while (pos < inputLen && inputBytes[pos] !== 0x0a) pos++;
    const lineEnd = pos;
    if (pos < inputLen && inputBytes[pos] === 0x0a) pos++;

    // Skip empty / whitespace-only lines
    let p = lineStart;
    while (p < lineEnd && (inputBytes[p] === 0x20 || inputBytes[p] === 0x09 || inputBytes[p] === 0x0d)) p++;
    if (p >= lineEnd) continue;

    totalReqs++;

    // 1. Parse JSON object from raw UTF-8 bytes
    let reqId = 0;
    let sku = 0;
    let qty = 0;
    let seenMask = 0;
    let sigValid = 0;
    let parseOk = 1;

    if (inputBytes[p] !== 0x7b) { // '{'
      parseOk = 0;
    } else {
      p++;
      while (p < lineEnd) {
        while (p < lineEnd && (inputBytes[p] === 0x20 || inputBytes[p] === 0x09 || inputBytes[p] === 0x0d)) p++;
        if (p < lineEnd && inputBytes[p] === 0x7d) { // '}'
          p++;
          break;
        }
        if (p >= lineEnd || inputBytes[p] !== 0x22) { // '"'
          parseOk = 0;
          break;
        }
        p++;
        const kStart = p;
        while (p < lineEnd && inputBytes[p] !== 0x22) p++;
        if (p >= lineEnd) {
          parseOk = 0;
          break;
        }
        const kLen = p - kStart;
        p++; // skip closing '"'

        while (p < lineEnd && (inputBytes[p] === 0x20 || inputBytes[p] === 0x09 || inputBytes[p] === 0x0d)) p++;
        if (p >= lineEnd || inputBytes[p] !== 0x3a) { // ':'
          parseOk = 0;
          break;
        }
        p++;
        while (p < lineEnd && (inputBytes[p] === 0x20 || inputBytes[p] === 0x09 || inputBytes[p] === 0x0d)) p++;

        // Identify key: "id", "sku", "qty", "sig"
        let keyKind = 0;
        if (kLen === 2 && inputBytes[kStart] === 0x69 && inputBytes[kStart + 1] === 0x64) {
          keyKind = 1; // id
        } else if (
          kLen === 3 && inputBytes[kStart] === 0x73 &&
          inputBytes[kStart + 1] === 0x6b && inputBytes[kStart + 2] === 0x75
        ) {
          keyKind = 2; // sku
        } else if (
          kLen === 3 && inputBytes[kStart] === 0x71 &&
          inputBytes[kStart + 1] === 0x74 && inputBytes[kStart + 2] === 0x79
        ) {
          keyKind = 3; // qty
        } else if (
          kLen === 3 && inputBytes[kStart] === 0x73 &&
          inputBytes[kStart + 1] === 0x69 && inputBytes[kStart + 2] === 0x67
        ) {
          keyKind = 4; // sig
        }

        if (keyKind >= 1 && keyKind <= 3) {
          if (p >= lineEnd || inputBytes[p] < 0x30 || inputBytes[p] > 0x39) {
            parseOk = 0;
            break;
          }
          let val = 0;
          while (p < lineEnd && inputBytes[p] >= 0x30 && inputBytes[p] <= 0x39) {
            val = (Math.imul(val, 10) + (inputBytes[p] - 0x30)) >>> 0;
            p++;
          }
          if (keyKind === 1) { reqId = val; seenMask |= 1; }
          else if (keyKind === 2) { sku = val; seenMask |= 2; }
          else { qty = val; seenMask |= 4; }
        } else if (keyKind === 4) {
          if (p >= lineEnd || inputBytes[p] !== 0x22) {
            parseOk = 0;
            break;
          }
          p++;
          const sStart = p;
          while (p < lineEnd && inputBytes[p] !== 0x22) p++;
          if (p >= lineEnd) {
            parseOk = 0;
            break;
          }
          const sLen = p - sStart;
          p++;
          if (sLen === 64) {
            let okHex = 1;
            for (let i = 0; i < 32; i++) {
              const hi = hexVal(inputBytes[sStart + (i << 1)]);
              const lo = hexVal(inputBytes[sStart + (i << 1) + 1]);
              if (hi < 0 || lo < 0) {
                okHex = 0;
                break;
              }
              sigBytes[i] = (hi << 4) | lo;
            }
            sigValid = okHex;
          } else {
            sigValid = 0;
          }
          seenMask |= 8;
        } else {
          // Skip unknown value
          if (p < lineEnd && inputBytes[p] === 0x22) {
            p++;
            while (p < lineEnd && inputBytes[p] !== 0x22) p++;
            if (p < lineEnd) p++;
          } else {
            while (p < lineEnd && inputBytes[p] !== 0x2c && inputBytes[p] !== 0x7d) p++;
          }
        }

        while (p < lineEnd && (inputBytes[p] === 0x20 || inputBytes[p] === 0x09 || inputBytes[p] === 0x0d)) p++;
        if (p < lineEnd && inputBytes[p] === 0x2c) { // ','
          p++;
        } else if (p < lineEnd && inputBytes[p] === 0x7d) { // '}'
          p++;
          break;
        } else {
          parseOk = 0;
          break;
        }
      }
    }

    // 2. Compute HMAC-SHA-256 of canonical payload "<id>:<sku>:<qty>" and constant-time compare
    let authOk = 0;
    if (parseOk && seenMask === 15 && sigValid) {
      let mlen = 0;
      mlen = writeUint(msgBuf, mlen, reqId);
      msgBuf[mlen++] = 0x3a;
      mlen = writeUint(msgBuf, mlen, sku);
      msgBuf[mlen++] = 0x3a;
      mlen = writeUint(msgBuf, mlen, qty);

      hmacSha256(msgBuf, mlen, macOut);
      let diff = 0;
      for (let i = 0; i < 32; i++) {
        diff |= (macOut[i] ^ sigBytes[i]);
      }
      if (diff === 0) authOk = 1;
    }

    // 3 & 4. Inventory lookup/update + render canonical JSON response line
    let rlen = 0;
    if (!authOk) {
      authFailCount++;
      rlen = writeAscii(respBuf, rlen, '{"id":');
      rlen = writeUint(respBuf, rlen, reqId);
      rlen = writeAscii(respBuf, rlen, ',"status":401,"error":"unauthorized"}\n');
    } else if (sku < SKU_COUNT && qty > 0 && invStock[sku] >= qty) {
      invStock[sku] = (invStock[sku] - qty) >>> 0;
      const remaining = invStock[sku];
      const total = Math.imul(invPrice[sku], qty) >>> 0;
      revenueCentsLo = (revenueCentsLo + total) >>> 0;
      okCount++;
      rlen = writeAscii(respBuf, rlen, '{"id":');
      rlen = writeUint(respBuf, rlen, reqId);
      rlen = writeAscii(respBuf, rlen, ',"status":200,"sku":');
      rlen = writeUint(respBuf, rlen, sku);
      rlen = writeAscii(respBuf, rlen, ',"qty":');
      rlen = writeUint(respBuf, rlen, qty);
      rlen = writeAscii(respBuf, rlen, ',"total":');
      rlen = writeUint(respBuf, rlen, total);
      rlen = writeAscii(respBuf, rlen, ',"stock":');
      rlen = writeUint(respBuf, rlen, remaining);
      respBuf[rlen++] = 0x7d;
      respBuf[rlen++] = 0x0a;
    } else {
      oosCount++;
      const remaining = sku < SKU_COUNT ? invStock[sku] : 0;
      rlen = writeAscii(respBuf, rlen, '{"id":');
      rlen = writeUint(respBuf, rlen, reqId);
      rlen = writeAscii(respBuf, rlen, ',"status":409,"sku":');
      rlen = writeUint(respBuf, rlen, sku);
      rlen = writeAscii(respBuf, rlen, ',"error":"out_of_stock","stock":');
      rlen = writeUint(respBuf, rlen, remaining);
      respBuf[rlen++] = 0x7d;
      respBuf[rlen++] = 0x0a;
    }

    // Fold every rendered response byte into FNV-1a digest
    for (let i = 0; i < rlen; i++) {
      responseHash = Math.imul((responseHash ^ respBuf[i]) >>> 0, 0x01000193) >>> 0;
    }
  }

  responseHash = responseHash >>> 0;
  return {
    totalReqs,
    okCount,
    authFailCount,
    oosCount,
    revenueCentsLo,
    responseHash,
    digest: `wasi-req:${totalReqs}:${okCount}:${authFailCount}:${oosCount}:${revenueCentsLo}:0x${responseHash.toString(16).padStart(8, "0")}`,
  };
}

/** Instantiate a linear-memory request_handler Wasm module from bytes or a URL. */
export async function instantiateWasm(wasmBytesOrUrl = DEFAULT_WASM_URL) {
  let bytes;
  if (wasmBytesOrUrl instanceof Uint8Array || wasmBytesOrUrl instanceof ArrayBuffer) {
    bytes = wasmBytesOrUrl;
  } else {
    const resp = await fetch(String(wasmBytesOrUrl), { cache: "no-store" });
    if (!resp.ok) throw new Error(`Failed to fetch ${wasmBytesOrUrl}: HTTP ${resp.status}`);
    bytes = await resp.arrayBuffer();
  }
  const { instance } = await WebAssembly.instantiate(bytes, {});
  return instance;
}

/** Run the linear-memory request_handler Wasm module on the given UTF-8 trace bytes. */
export function runWasm(inputBytes, instance) {
  const { memory, get_input_ptr, get_result_ptr, request_handler } = instance.exports;
  const inPtr = get_input_ptr() >>> 0;
  const inputLen = inputBytes.length >>> 0;
  new Uint8Array(memory.buffer, inPtr, inputLen).set(inputBytes);
  request_handler(inputLen);
  const resPtr = get_result_ptr() >>> 0;
  const res = new Uint32Array(memory.buffer, resPtr, 6);
  const totalReqs = res[0] >>> 0;
  const okCount = res[1] >>> 0;
  const authFailCount = res[2] >>> 0;
  const oosCount = res[3] >>> 0;
  const revenueCentsLo = res[4] >>> 0;
  const responseHash = res[5] >>> 0;
  return {
    totalReqs,
    okCount,
    authFailCount,
    oosCount,
    revenueCentsLo,
    responseHash,
    digest: `wasi-req:${totalReqs}:${okCount}:${authFailCount}:${oosCount}:${revenueCentsLo}:0x${responseHash.toString(16).padStart(8, "0")}`,
  };
}
