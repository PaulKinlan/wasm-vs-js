// AssemblyScript Track A kernel for server.wasi-request-handler.v1.
// Bit-identical mirror of request_handler.c using fixed linear-memory buffers.

const MAX_INPUT_BYTES: u32 = 262144;
const SKU_COUNT: u32 = 256;

// Static constant tables (stored in low static data segment, < 1 KiB).
const HMAC_KEY: usize = memory.data<u8>([
  0x77, 0x61, 0x73, 0x6d, 0x2d, 0x76, 0x73, 0x2d,
  0x6a, 0x73, 0x2d, 0x62, 0x65, 0x6e, 0x63, 0x68,
  0x6d, 0x61, 0x72, 0x6b, 0x2d, 0x74, 0x65, 0x73,
  0x74, 0x2d, 0x6b, 0x65, 0x79, 0x2d, 0x33, 0x32,
]);

const SHA256_K: usize = memory.data<u32>([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

// ASCII response fragments
// "{\"id\":" (6)
const LIT_ID: usize = memory.data<u8>([0x7b, 0x22, 0x69, 0x64, 0x22, 0x3a]);
// ",\"status\":401,\"error\":\"unauthorized\"}\n" (38)
const LIT_401: usize = memory.data<u8>([
  0x2c, 0x22, 0x73, 0x74, 0x61, 0x74, 0x75, 0x73, 0x22, 0x3a, 0x34, 0x30, 0x31, 0x2c,
  0x22, 0x65, 0x72, 0x72, 0x6f, 0x72, 0x22, 0x3a, 0x22, 0x75, 0x6e, 0x61, 0x75, 0x74,
  0x68, 0x6f, 0x72, 0x69, 0x7a, 0x65, 0x64, 0x22, 0x7d, 0x0a,
]);
// ",\"status\":200,\"sku\":" (20)
const LIT_200_SKU: usize = memory.data<u8>([
  0x2c, 0x22, 0x73, 0x74, 0x61, 0x74, 0x75, 0x73, 0x22, 0x3a,
  0x32, 0x30, 0x30, 0x2c, 0x22, 0x73, 0x6b, 0x75, 0x22, 0x3a,
]);
// ",\"qty\":" (7)
const LIT_QTY: usize = memory.data<u8>([0x2c, 0x22, 0x71, 0x74, 0x79, 0x22, 0x3a]);
// ",\"total\":" (9)
const LIT_TOTAL: usize = memory.data<u8>([0x2c, 0x22, 0x74, 0x6f, 0x74, 0x61, 0x6c, 0x22, 0x3a]);
// ",\"stock\":" (9)
const LIT_STOCK: usize = memory.data<u8>([0x2c, 0x22, 0x73, 0x74, 0x6f, 0x63, 0x6b, 0x22, 0x3a]);
// ",\"status\":409,\"sku\":" (20)
const LIT_409_SKU: usize = memory.data<u8>([
  0x2c, 0x22, 0x73, 0x74, 0x61, 0x74, 0x75, 0x73, 0x22, 0x3a,
  0x34, 0x30, 0x39, 0x2c, 0x22, 0x73, 0x6b, 0x75, 0x22, 0x3a,
]);
// ",\"error\":\"out_of_stock\",\"stock\":" (32)
const LIT_OOS_STOCK: usize = memory.data<u8>([
  0x2c, 0x22, 0x65, 0x72, 0x72, 0x6f, 0x72, 0x22, 0x3a, 0x22, 0x6f, 0x75, 0x74, 0x5f, 0x6f, 0x66,
  0x5f, 0x73, 0x74, 0x6f, 0x63, 0x6b, 0x22, 0x2c, 0x22, 0x73, 0x74, 0x6f, 0x63, 0x6b, 0x22, 0x3a,
]);

// Fixed linear-memory layout starting at 64 KiB (16-byte aligned, no heap).
const INPUT_OFF: usize = 65536;
const RESULT_OFF: usize = INPUT_OFF + <usize>MAX_INPUT_BYTES; // 327680
const INV_PRICE_OFF: usize = RESULT_OFF + 32; // 327712
const INV_STOCK_OFF: usize = INV_PRICE_OFF + (<usize>SKU_COUNT << 2); // 328736
const SHA_STATE_OFF: usize = INV_STOCK_OFF + (<usize>SKU_COUNT << 2); // 329760
const SHA_W_OFF: usize = SHA_STATE_OFF + 32; // 329792
const SHA_BLOCK_OFF: usize = SHA_W_OFF + 256; // 330048
const HMAC_PAD_OFF: usize = SHA_BLOCK_OFF + 64; // 330112
const HMAC_INNER_OFF: usize = HMAC_PAD_OFF + 64; // 330176
const SIG_BYTES_OFF: usize = HMAC_INNER_OFF + 32; // 330208
const MAC_OUT_OFF: usize = SIG_BYTES_OFF + 32; // 330240
const MSG_BUF_OFF: usize = MAC_OUT_OFF + 32; // 330272
const RESP_BUF_OFF: usize = MSG_BUF_OFF + 64; // 330336
// Total end = 330464 bytes -> 6 Wasm pages (393216 bytes).

function sha256Compress(state: usize, block: usize): void {
  for (let i: u32 = 0; i < 16; i++) {
    const j: usize = <usize>(i << 2);
    const wv: u32 =
      (<u32>load<u8>(block + j) << 24) |
      (<u32>load<u8>(block + j + 1) << 16) |
      (<u32>load<u8>(block + j + 2) << 8) |
      <u32>load<u8>(block + j + 3);
    store<u32>(SHA_W_OFF + j, wv);
  }
  for (let i: u32 = 16; i < 64; i++) {
    const w15: u32 = load<u32>(SHA_W_OFF + (<usize>(i - 15) << 2));
    const w2: u32 = load<u32>(SHA_W_OFF + (<usize>(i - 2) << 2));
    const s0: u32 = rotr<u32>(w15, 7) ^ rotr<u32>(w15, 18) ^ (w15 >> 3);
    const s1: u32 = rotr<u32>(w2, 17) ^ rotr<u32>(w2, 19) ^ (w2 >> 10);
    const wi: u32 =
      load<u32>(SHA_W_OFF + (<usize>(i - 16) << 2)) +
      s0 +
      load<u32>(SHA_W_OFF + (<usize>(i - 7) << 2)) +
      s1;
    store<u32>(SHA_W_OFF + (<usize>i << 2), wi);
  }

  let a: u32 = load<u32>(state + 0);
  let b: u32 = load<u32>(state + 4);
  let c: u32 = load<u32>(state + 8);
  let d: u32 = load<u32>(state + 12);
  let e: u32 = load<u32>(state + 16);
  let f: u32 = load<u32>(state + 20);
  let g: u32 = load<u32>(state + 24);
  let h: u32 = load<u32>(state + 28);

  for (let i: u32 = 0; i < 64; i++) {
    const S1: u32 = rotr<u32>(e, 6) ^ rotr<u32>(e, 11) ^ rotr<u32>(e, 25);
    const ch: u32 = (e & f) ^ ((~e) & g);
    const off: usize = <usize>i << 2;
    const temp1: u32 = h + S1 + ch + load<u32>(SHA256_K + off) + load<u32>(SHA_W_OFF + off);
    const S0: u32 = rotr<u32>(a, 2) ^ rotr<u32>(a, 13) ^ rotr<u32>(a, 22);
    const maj: u32 = (a & b) ^ (a & c) ^ (b & c);
    const temp2: u32 = S0 + maj;

    h = g;
    g = f;
    f = e;
    e = d + temp1;
    d = c;
    c = b;
    b = a;
    a = temp1 + temp2;
  }

  store<u32>(state + 0, load<u32>(state + 0) + a);
  store<u32>(state + 4, load<u32>(state + 4) + b);
  store<u32>(state + 8, load<u32>(state + 8) + c);
  store<u32>(state + 12, load<u32>(state + 12) + d);
  store<u32>(state + 16, load<u32>(state + 16) + e);
  store<u32>(state + 20, load<u32>(state + 20) + f);
  store<u32>(state + 24, load<u32>(state + 24) + g);
  store<u32>(state + 28, load<u32>(state + 28) + h);
}

@inline
function sha256Reset(state: usize): void {
  store<u32>(state + 0, 0x6a09e667);
  store<u32>(state + 4, 0xbb67ae85);
  store<u32>(state + 8, 0x3c6ef372);
  store<u32>(state + 12, 0xa54ff53a);
  store<u32>(state + 16, 0x510e527f);
  store<u32>(state + 20, 0x9b05688c);
  store<u32>(state + 24, 0x1f83d9ab);
  store<u32>(state + 28, 0x5be0cd19);
}

function sha256FinishShort(state: usize, data: usize, len: u32, totalBits: u32, out: usize): void {
  memory.fill(SHA_BLOCK_OFF, 0, 64);
  for (let i: u32 = 0; i < len; i++) {
    store<u8>(SHA_BLOCK_OFF + <usize>i, load<u8>(data + <usize>i));
  }
  store<u8>(SHA_BLOCK_OFF + <usize>len, 0x80);
  store<u8>(SHA_BLOCK_OFF + 60, <u8>((totalBits >> 24) & 0xff));
  store<u8>(SHA_BLOCK_OFF + 61, <u8>((totalBits >> 16) & 0xff));
  store<u8>(SHA_BLOCK_OFF + 62, <u8>((totalBits >> 8) & 0xff));
  store<u8>(SHA_BLOCK_OFF + 63, <u8>(totalBits & 0xff));
  sha256Compress(state, SHA_BLOCK_OFF);
  for (let i: u32 = 0; i < 8; i++) {
    const v: u32 = load<u32>(state + (<usize>i << 2));
    const o: usize = out + (<usize>i << 2);
    store<u8>(o + 0, <u8>((v >> 24) & 0xff));
    store<u8>(o + 1, <u8>((v >> 16) & 0xff));
    store<u8>(o + 2, <u8>((v >> 8) & 0xff));
    store<u8>(o + 3, <u8>(v & 0xff));
  }
}

function hmacSha256(msg: usize, msgLen: u32, out: usize): void {
  sha256Reset(SHA_STATE_OFF);
  for (let i: u32 = 0; i < 32; i++) {
    store<u8>(HMAC_PAD_OFF + <usize>i, load<u8>(HMAC_KEY + <usize>i) ^ 0x36);
  }
  for (let i: u32 = 32; i < 64; i++) {
    store<u8>(HMAC_PAD_OFF + <usize>i, 0x36);
  }
  sha256Compress(SHA_STATE_OFF, HMAC_PAD_OFF);
  sha256FinishShort(SHA_STATE_OFF, msg, msgLen, (64 + msgLen) * 8, HMAC_INNER_OFF);

  sha256Reset(SHA_STATE_OFF);
  for (let i: u32 = 0; i < 32; i++) {
    store<u8>(HMAC_PAD_OFF + <usize>i, load<u8>(HMAC_KEY + <usize>i) ^ 0x5c);
  }
  for (let i: u32 = 32; i < 64; i++) {
    store<u8>(HMAC_PAD_OFF + <usize>i, 0x5c);
  }
  sha256Compress(SHA_STATE_OFF, HMAC_PAD_OFF);
  sha256FinishShort(SHA_STATE_OFF, HMAC_INNER_OFF, 32, (64 + 32) * 8, out);
}

@inline
function writeLit(buf: usize, pos: u32, lit: usize, len: u32): u32 {
  for (let i: u32 = 0; i < len; i++) {
    store<u8>(buf + <usize>(pos + i), load<u8>(lit + <usize>i));
  }
  return pos + len;
}

@inline
function writeUint(buf: usize, pos: u32, val: u32): u32 {
  if (val == 0) {
    store<u8>(buf + <usize>pos, 0x30);
    return pos + 1;
  }
  const start: u32 = pos;
  while (val > 0) {
    const q: u32 = val / 10;
    store<u8>(buf + <usize>pos, <u8>(0x30 + (val - q * 10)));
    pos++;
    val = q;
  }
  let lo: u32 = start;
  let hi: u32 = pos - 1;
  while (lo < hi) {
    const tmp: u8 = load<u8>(buf + <usize>lo);
    store<u8>(buf + <usize>lo, load<u8>(buf + <usize>hi));
    store<u8>(buf + <usize>hi, tmp);
    lo++;
    hi--;
  }
  return pos;
}

@inline
function hexVal(b: u8): i32 {
  if (b >= 0x30 && b <= 0x39) return <i32>(b - 0x30);
  if (b >= 0x61 && b <= 0x66) return <i32>(b - 0x61 + 10);
  if (b >= 0x41 && b <= 0x46) return <i32>(b - 0x41 + 10);
  return -1;
}

export function get_input_ptr(): u32 {
  return <u32>INPUT_OFF;
}

export function get_result_ptr(): u32 {
  return <u32>RESULT_OFF;
}

export function request_handler(inputLen: u32): u32 {
  if (inputLen > MAX_INPUT_BYTES) inputLen = MAX_INPUT_BYTES;

  for (let sku: u32 = 0; sku < SKU_COUNT; sku++) {
    store<u32>(INV_PRICE_OFF + (<usize>sku << 2), 199 + ((sku * 37 + 13) % 50) * 100);
    store<u32>(INV_STOCK_OFF + (<usize>sku << 2), 8 + ((sku * 17 + 5) % 24));
  }

  let totalReqs: u32 = 0;
  let okCount: u32 = 0;
  let authFailCount: u32 = 0;
  let oosCount: u32 = 0;
  let revenueCentsLo: u32 = 0;
  let responseHash: u32 = 0x811c9dc5;

  let pos: u32 = 0;
  while (pos < inputLen) {
    const lineStart: u32 = pos;
    while (pos < inputLen && load<u8>(INPUT_OFF + <usize>pos) != 0x0a) pos++;
    const lineEnd: u32 = pos;
    if (pos < inputLen && load<u8>(INPUT_OFF + <usize>pos) == 0x0a) pos++;

    let p: u32 = lineStart;
    while (p < lineEnd) {
      const ch: u8 = load<u8>(INPUT_OFF + <usize>p);
      if (ch != 0x20 && ch != 0x09 && ch != 0x0d) break;
      p++;
    }
    if (p >= lineEnd) continue;

    totalReqs++;

    let reqId: u32 = 0;
    let sku: u32 = 0;
    let qty: u32 = 0;
    let seenMask: u32 = 0;
    let sigValid: u32 = 0;
    let parseOk: u32 = 1;

    if (load<u8>(INPUT_OFF + <usize>p) != 0x7b) {
      parseOk = 0;
    } else {
      p++;
      while (p < lineEnd) {
        while (p < lineEnd) {
          const ch: u8 = load<u8>(INPUT_OFF + <usize>p);
          if (ch != 0x20 && ch != 0x09 && ch != 0x0d) break;
          p++;
        }
        if (p < lineEnd && load<u8>(INPUT_OFF + <usize>p) == 0x7d) {
          p++;
          break;
        }
        if (p >= lineEnd || load<u8>(INPUT_OFF + <usize>p) != 0x22) {
          parseOk = 0;
          break;
        }
        p++;
        const kStart: u32 = p;
        while (p < lineEnd && load<u8>(INPUT_OFF + <usize>p) != 0x22) p++;
        if (p >= lineEnd) {
          parseOk = 0;
          break;
        }
        const kLen: u32 = p - kStart;
        p++;

        while (p < lineEnd) {
          const ch: u8 = load<u8>(INPUT_OFF + <usize>p);
          if (ch != 0x20 && ch != 0x09 && ch != 0x0d) break;
          p++;
        }
        if (p >= lineEnd || load<u8>(INPUT_OFF + <usize>p) != 0x3a) {
          parseOk = 0;
          break;
        }
        p++;
        while (p < lineEnd) {
          const ch: u8 = load<u8>(INPUT_OFF + <usize>p);
          if (ch != 0x20 && ch != 0x09 && ch != 0x0d) break;
          p++;
        }

        let keyKind: u32 = 0;
        const k0: u8 = kLen >= 2 ? load<u8>(INPUT_OFF + <usize>kStart) : 0;
        const k1: u8 = kLen >= 2 ? load<u8>(INPUT_OFF + <usize>(kStart + 1)) : 0;
        const k2: u8 = kLen >= 3 ? load<u8>(INPUT_OFF + <usize>(kStart + 2)) : 0;
        if (kLen == 2 && k0 == 0x69 && k1 == 0x64) {
          keyKind = 1;
        } else if (kLen == 3 && k0 == 0x73 && k1 == 0x6b && k2 == 0x75) {
          keyKind = 2;
        } else if (kLen == 3 && k0 == 0x71 && k1 == 0x74 && k2 == 0x79) {
          keyKind = 3;
        } else if (kLen == 3 && k0 == 0x73 && k1 == 0x69 && k2 == 0x67) {
          keyKind = 4;
        }

        if (keyKind >= 1 && keyKind <= 3) {
          if (p >= lineEnd) {
            parseOk = 0;
            break;
          }
          const d0: u8 = load<u8>(INPUT_OFF + <usize>p);
          if (d0 < 0x30 || d0 > 0x39) {
            parseOk = 0;
            break;
          }
          let val: u32 = 0;
          while (p < lineEnd) {
            const d: u8 = load<u8>(INPUT_OFF + <usize>p);
            if (d < 0x30 || d > 0x39) break;
            val = val * 10 + <u32>(d - 0x30);
            p++;
          }
          if (keyKind == 1) {
            reqId = val;
            seenMask |= 1;
          } else if (keyKind == 2) {
            sku = val;
            seenMask |= 2;
          } else {
            qty = val;
            seenMask |= 4;
          }
        } else if (keyKind == 4) {
          if (p >= lineEnd || load<u8>(INPUT_OFF + <usize>p) != 0x22) {
            parseOk = 0;
            break;
          }
          p++;
          const sStart: u32 = p;
          while (p < lineEnd && load<u8>(INPUT_OFF + <usize>p) != 0x22) p++;
          if (p >= lineEnd) {
            parseOk = 0;
            break;
          }
          const sLen: u32 = p - sStart;
          p++;
          if (sLen == 64) {
            let okHex: u32 = 1;
            for (let i: u32 = 0; i < 32; i++) {
              const hi: i32 = hexVal(load<u8>(INPUT_OFF + <usize>(sStart + (i << 1))));
              const lo: i32 = hexVal(load<u8>(INPUT_OFF + <usize>(sStart + (i << 1) + 1)));
              if (hi < 0 || lo < 0) {
                okHex = 0;
                break;
              }
              store<u8>(SIG_BYTES_OFF + <usize>i, <u8>((hi << 4) | lo));
            }
            sigValid = okHex;
          } else {
            sigValid = 0;
          }
          seenMask |= 8;
        } else {
          if (p < lineEnd && load<u8>(INPUT_OFF + <usize>p) == 0x22) {
            p++;
            while (p < lineEnd && load<u8>(INPUT_OFF + <usize>p) != 0x22) p++;
            if (p < lineEnd) p++;
          } else {
            while (p < lineEnd) {
              const ch: u8 = load<u8>(INPUT_OFF + <usize>p);
              if (ch == 0x2c || ch == 0x7d) break;
              p++;
            }
          }
        }

        while (p < lineEnd) {
          const ch: u8 = load<u8>(INPUT_OFF + <usize>p);
          if (ch != 0x20 && ch != 0x09 && ch != 0x0d) break;
          p++;
        }
        if (p < lineEnd && load<u8>(INPUT_OFF + <usize>p) == 0x2c) {
          p++;
        } else if (p < lineEnd && load<u8>(INPUT_OFF + <usize>p) == 0x7d) {
          p++;
          break;
        } else {
          parseOk = 0;
          break;
        }
      }
    }

    let authOk: u32 = 0;
    if (parseOk != 0 && seenMask == 15 && sigValid != 0) {
      let mlen: u32 = 0;
      mlen = writeUint(MSG_BUF_OFF, mlen, reqId);
      store<u8>(MSG_BUF_OFF + <usize>mlen, 0x3a);
      mlen++;
      mlen = writeUint(MSG_BUF_OFF, mlen, sku);
      store<u8>(MSG_BUF_OFF + <usize>mlen, 0x3a);
      mlen++;
      mlen = writeUint(MSG_BUF_OFF, mlen, qty);

      hmacSha256(MSG_BUF_OFF, mlen, MAC_OUT_OFF);
      let diff: u32 = 0;
      for (let i: u32 = 0; i < 32; i++) {
        diff |= <u32>(load<u8>(MAC_OUT_OFF + <usize>i) ^ load<u8>(SIG_BYTES_OFF + <usize>i));
      }
      if (diff == 0) authOk = 1;
    }

    let rlen: u32 = 0;
    if (authOk == 0) {
      authFailCount++;
      rlen = writeLit(RESP_BUF_OFF, rlen, LIT_ID, 6);
      rlen = writeUint(RESP_BUF_OFF, rlen, reqId);
      rlen = writeLit(RESP_BUF_OFF, rlen, LIT_401, 38);
    } else if (sku < SKU_COUNT && qty > 0 && load<u32>(INV_STOCK_OFF + (<usize>sku << 2)) >= qty) {
      const stockPtr: usize = INV_STOCK_OFF + (<usize>sku << 2);
      const remaining: u32 = load<u32>(stockPtr) - qty;
      store<u32>(stockPtr, remaining);
      const total: u32 = load<u32>(INV_PRICE_OFF + (<usize>sku << 2)) * qty;
      revenueCentsLo += total;
      okCount++;
      rlen = writeLit(RESP_BUF_OFF, rlen, LIT_ID, 6);
      rlen = writeUint(RESP_BUF_OFF, rlen, reqId);
      rlen = writeLit(RESP_BUF_OFF, rlen, LIT_200_SKU, 20);
      rlen = writeUint(RESP_BUF_OFF, rlen, sku);
      rlen = writeLit(RESP_BUF_OFF, rlen, LIT_QTY, 7);
      rlen = writeUint(RESP_BUF_OFF, rlen, qty);
      rlen = writeLit(RESP_BUF_OFF, rlen, LIT_TOTAL, 9);
      rlen = writeUint(RESP_BUF_OFF, rlen, total);
      rlen = writeLit(RESP_BUF_OFF, rlen, LIT_STOCK, 9);
      rlen = writeUint(RESP_BUF_OFF, rlen, remaining);
      store<u8>(RESP_BUF_OFF + <usize>rlen, 0x7d);
      rlen++;
      store<u8>(RESP_BUF_OFF + <usize>rlen, 0x0a);
      rlen++;
    } else {
      oosCount++;
      const remaining: u32 = sku < SKU_COUNT ? load<u32>(INV_STOCK_OFF + (<usize>sku << 2)) : 0;
      rlen = writeLit(RESP_BUF_OFF, rlen, LIT_ID, 6);
      rlen = writeUint(RESP_BUF_OFF, rlen, reqId);
      rlen = writeLit(RESP_BUF_OFF, rlen, LIT_409_SKU, 20);
      rlen = writeUint(RESP_BUF_OFF, rlen, sku);
      rlen = writeLit(RESP_BUF_OFF, rlen, LIT_OOS_STOCK, 32);
      rlen = writeUint(RESP_BUF_OFF, rlen, remaining);
      store<u8>(RESP_BUF_OFF + <usize>rlen, 0x7d);
      rlen++;
      store<u8>(RESP_BUF_OFF + <usize>rlen, 0x0a);
      rlen++;
    }

    for (let i: u32 = 0; i < rlen; i++) {
      responseHash = (responseHash ^ <u32>load<u8>(RESP_BUF_OFF + <usize>i)) * 0x01000193;
    }
  }

  store<u32>(RESULT_OFF + 0, totalReqs);
  store<u32>(RESULT_OFF + 4, okCount);
  store<u32>(RESULT_OFF + 8, authFailCount);
  store<u32>(RESULT_OFF + 12, oosCount);
  store<u32>(RESULT_OFF + 16, revenueCentsLo);
  store<u32>(RESULT_OFF + 20, responseHash);
  return responseHash;
}
