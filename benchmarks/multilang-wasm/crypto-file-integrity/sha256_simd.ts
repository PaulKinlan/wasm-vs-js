// sha256_simd.ts - Track B AssemblyScript SIMD128 SHA-256 kernel
// Bit-identical to Track A sha256.ts / FIPS 180-4.
// - Zero-copy multi-block loop in sha256_update compressing 64-byte blocks
//   directly from the input buffer.
// - SIMD128 v128.load + i8x16.shuffle big-endian byte-swap for all 16 message
//   words w0..w15 per block (4 shuffles instead of 64 byte loads) and SIMD128
//   big-endian digest store.
// - Fully unrolled 64 FIPS 180-4 rounds with 16-word circular register window
//   w0..w15, static register rotation (zero h=g;g=f moves), inline immediate
//   K[0..63] constants, native i32.rotr, and reduced-op Ch/Maj expressions.
// - Zero managed arrays and zero runtime imports.

const STATE_OFF: usize = 0;   // u32[8]
const BLOCK_OFF: usize = 64;  // u8[64]
const DIGEST_OFF: usize = 128; // u8[32]

let blockLen: u32 = 0;
let totalLen: u64 = 0;

@inline
function s0(x: u32): u32 {
  return rotr<u32>(x, 7) ^ rotr<u32>(x, 18) ^ (x >> 3);
}

@inline
function s1(x: u32): u32 {
  return rotr<u32>(x, 17) ^ rotr<u32>(x, 19) ^ (x >> 10);
}

@inline
function S0(x: u32): u32 {
  return rotr<u32>(x, 2) ^ rotr<u32>(x, 13) ^ rotr<u32>(x, 22);
}

@inline
function S1(x: u32): u32 {
  return rotr<u32>(x, 6) ^ rotr<u32>(x, 11) ^ rotr<u32>(x, 25);
}

@inline
function bswapV128(v: v128): v128 {
  return i8x16.shuffle(v, v, 3, 2, 1, 0, 7, 6, 5, 4, 11, 10, 9, 8, 15, 14, 13, 12);
}

function compressBlocks(p: usize, nblocks: u32): void {
  while (nblocks > 0) {
    nblocks--;

    const q0: v128 = bswapV128(v128.load(p, 0));
    const q1: v128 = bswapV128(v128.load(p, 16));
    const q2: v128 = bswapV128(v128.load(p, 32));
    const q3: v128 = bswapV128(v128.load(p, 48));
    p += 64;

    let w0: u32 = <u32>i32x4.extract_lane(q0, 0);
    let w1: u32 = <u32>i32x4.extract_lane(q0, 1);
    let w2: u32 = <u32>i32x4.extract_lane(q0, 2);
    let w3: u32 = <u32>i32x4.extract_lane(q0, 3);
    let w4: u32 = <u32>i32x4.extract_lane(q1, 0);
    let w5: u32 = <u32>i32x4.extract_lane(q1, 1);
    let w6: u32 = <u32>i32x4.extract_lane(q1, 2);
    let w7: u32 = <u32>i32x4.extract_lane(q1, 3);
    let w8: u32 = <u32>i32x4.extract_lane(q2, 0);
    let w9: u32 = <u32>i32x4.extract_lane(q2, 1);
    let w10: u32 = <u32>i32x4.extract_lane(q2, 2);
    let w11: u32 = <u32>i32x4.extract_lane(q2, 3);
    let w12: u32 = <u32>i32x4.extract_lane(q3, 0);
    let w13: u32 = <u32>i32x4.extract_lane(q3, 1);
    let w14: u32 = <u32>i32x4.extract_lane(q3, 2);
    let w15: u32 = <u32>i32x4.extract_lane(q3, 3);

    let a: u32 = load<u32>(STATE_OFF, 0);
    let b: u32 = load<u32>(STATE_OFF, 4);
    let c: u32 = load<u32>(STATE_OFF, 8);
    let d: u32 = load<u32>(STATE_OFF, 12);
    let e: u32 = load<u32>(STATE_OFF, 16);
    let f: u32 = load<u32>(STATE_OFF, 20);
    let g: u32 = load<u32>(STATE_OFF, 24);
    let h: u32 = load<u32>(STATE_OFF, 28);

    let t1: u32, t2: u32;

    // Rounds 0..15
    t1 = h + 0x428a2f98 + w0 + S1(e) + (g ^ (e & (f ^ g))); t2 = S0(a) + ((a & (b | c)) | (b & c)); d += t1; h = t1 + t2;
    t1 = g + 0x71374491 + w1 + S1(d) + (f ^ (d & (e ^ f))); t2 = S0(h) + ((h & (a | b)) | (a & b)); c += t1; g = t1 + t2;
    t1 = f + 0xb5c0fbcf + w2 + S1(c) + (e ^ (c & (d ^ e))); t2 = S0(g) + ((g & (h | a)) | (h & a)); b += t1; f = t1 + t2;
    t1 = e + 0xe9b5dba5 + w3 + S1(b) + (d ^ (b & (c ^ d))); t2 = S0(f) + ((f & (g | h)) | (g & h)); a += t1; e = t1 + t2;
    t1 = d + 0x3956c25b + w4 + S1(a) + (c ^ (a & (b ^ c))); t2 = S0(e) + ((e & (f | g)) | (f & g)); h += t1; d = t1 + t2;
    t1 = c + 0x59f111f1 + w5 + S1(h) + (b ^ (h & (a ^ b))); t2 = S0(d) + ((d & (e | f)) | (e & f)); g += t1; c = t1 + t2;
    t1 = b + 0x923f82a4 + w6 + S1(g) + (a ^ (g & (h ^ a))); t2 = S0(c) + ((c & (d | e)) | (d & e)); f += t1; b = t1 + t2;
    t1 = a + 0xab1c5ed5 + w7 + S1(f) + (h ^ (f & (g ^ h))); t2 = S0(b) + ((b & (c | d)) | (c & d)); e += t1; a = t1 + t2;
    t1 = h + 0xd807aa98 + w8 + S1(e) + (g ^ (e & (f ^ g))); t2 = S0(a) + ((a & (b | c)) | (b & c)); d += t1; h = t1 + t2;
    t1 = g + 0x12835b01 + w9 + S1(d) + (f ^ (d & (e ^ f))); t2 = S0(h) + ((h & (a | b)) | (a & b)); c += t1; g = t1 + t2;
    t1 = f + 0x243185be + w10 + S1(c) + (e ^ (c & (d ^ e))); t2 = S0(g) + ((g & (h | a)) | (h & a)); b += t1; f = t1 + t2;
    t1 = e + 0x550c7dc3 + w11 + S1(b) + (d ^ (b & (c ^ d))); t2 = S0(f) + ((f & (g | h)) | (g & h)); a += t1; e = t1 + t2;
    t1 = d + 0x72be5d74 + w12 + S1(a) + (c ^ (a & (b ^ c))); t2 = S0(e) + ((e & (f | g)) | (f & g)); h += t1; d = t1 + t2;
    t1 = c + 0x80deb1fe + w13 + S1(h) + (b ^ (h & (a ^ b))); t2 = S0(d) + ((d & (e | f)) | (e & f)); g += t1; c = t1 + t2;
    t1 = b + 0x9bdc06a7 + w14 + S1(g) + (a ^ (g & (h ^ a))); t2 = S0(c) + ((c & (d | e)) | (d & e)); f += t1; b = t1 + t2;
    t1 = a + 0xc19bf174 + w15 + S1(f) + (h ^ (f & (g ^ h))); t2 = S0(b) + ((b & (c | d)) | (c & d)); e += t1; a = t1 + t2;

    // Rounds 16..31
    w0 += s0(w1) + w9 + s1(w14); t1 = h + 0xe49b69c1 + w0 + S1(e) + (g ^ (e & (f ^ g))); t2 = S0(a) + ((a & (b | c)) | (b & c)); d += t1; h = t1 + t2;
    w1 += s0(w2) + w10 + s1(w15); t1 = g + 0xefbe4786 + w1 + S1(d) + (f ^ (d & (e ^ f))); t2 = S0(h) + ((h & (a | b)) | (a & b)); c += t1; g = t1 + t2;
    w2 += s0(w3) + w11 + s1(w0); t1 = f + 0x0fc19dc6 + w2 + S1(c) + (e ^ (c & (d ^ e))); t2 = S0(g) + ((g & (h | a)) | (h & a)); b += t1; f = t1 + t2;
    w3 += s0(w4) + w12 + s1(w1); t1 = e + 0x240ca1cc + w3 + S1(b) + (d ^ (b & (c ^ d))); t2 = S0(f) + ((f & (g | h)) | (g & h)); a += t1; e = t1 + t2;
    w4 += s0(w5) + w13 + s1(w2); t1 = d + 0x2de92c6f + w4 + S1(a) + (c ^ (a & (b ^ c))); t2 = S0(e) + ((e & (f | g)) | (f & g)); h += t1; d = t1 + t2;
    w5 += s0(w6) + w14 + s1(w3); t1 = c + 0x4a7484aa + w5 + S1(h) + (b ^ (h & (a ^ b))); t2 = S0(d) + ((d & (e | f)) | (e & f)); g += t1; c = t1 + t2;
    w6 += s0(w7) + w15 + s1(w4); t1 = b + 0x5cb0a9dc + w6 + S1(g) + (a ^ (g & (h ^ a))); t2 = S0(c) + ((c & (d | e)) | (d & e)); f += t1; b = t1 + t2;
    w7 += s0(w8) + w0 + s1(w5); t1 = a + 0x76f988da + w7 + S1(f) + (h ^ (f & (g ^ h))); t2 = S0(b) + ((b & (c | d)) | (c & d)); e += t1; a = t1 + t2;
    w8 += s0(w9) + w1 + s1(w6); t1 = h + 0x983e5152 + w8 + S1(e) + (g ^ (e & (f ^ g))); t2 = S0(a) + ((a & (b | c)) | (b & c)); d += t1; h = t1 + t2;
    w9 += s0(w10) + w2 + s1(w7); t1 = g + 0xa831c66d + w9 + S1(d) + (f ^ (d & (e ^ f))); t2 = S0(h) + ((h & (a | b)) | (a & b)); c += t1; g = t1 + t2;
    w10 += s0(w11) + w3 + s1(w8); t1 = f + 0xb00327c8 + w10 + S1(c) + (e ^ (c & (d ^ e))); t2 = S0(g) + ((g & (h | a)) | (h & a)); b += t1; f = t1 + t2;
    w11 += s0(w12) + w4 + s1(w9); t1 = e + 0xbf597fc7 + w11 + S1(b) + (d ^ (b & (c ^ d))); t2 = S0(f) + ((f & (g | h)) | (g & h)); a += t1; e = t1 + t2;
    w12 += s0(w13) + w5 + s1(w10); t1 = d + 0xc6e00bf3 + w12 + S1(a) + (c ^ (a & (b ^ c))); t2 = S0(e) + ((e & (f | g)) | (f & g)); h += t1; d = t1 + t2;
    w13 += s0(w14) + w6 + s1(w11); t1 = c + 0xd5a79147 + w13 + S1(h) + (b ^ (h & (a ^ b))); t2 = S0(d) + ((d & (e | f)) | (e & f)); g += t1; c = t1 + t2;
    w14 += s0(w15) + w7 + s1(w12); t1 = b + 0x06ca6351 + w14 + S1(g) + (a ^ (g & (h ^ a))); t2 = S0(c) + ((c & (d | e)) | (d & e)); f += t1; b = t1 + t2;
    w15 += s0(w0) + w8 + s1(w13); t1 = a + 0x14292967 + w15 + S1(f) + (h ^ (f & (g ^ h))); t2 = S0(b) + ((b & (c | d)) | (c & d)); e += t1; a = t1 + t2;

    // Rounds 32..47
    w0 += s0(w1) + w9 + s1(w14); t1 = h + 0x27b70a85 + w0 + S1(e) + (g ^ (e & (f ^ g))); t2 = S0(a) + ((a & (b | c)) | (b & c)); d += t1; h = t1 + t2;
    w1 += s0(w2) + w10 + s1(w15); t1 = g + 0x2e1b2138 + w1 + S1(d) + (f ^ (d & (e ^ f))); t2 = S0(h) + ((h & (a | b)) | (a & b)); c += t1; g = t1 + t2;
    w2 += s0(w3) + w11 + s1(w0); t1 = f + 0x4d2c6dfc + w2 + S1(c) + (e ^ (c & (d ^ e))); t2 = S0(g) + ((g & (h | a)) | (h & a)); b += t1; f = t1 + t2;
    w3 += s0(w4) + w12 + s1(w1); t1 = e + 0x53380d13 + w3 + S1(b) + (d ^ (b & (c ^ d))); t2 = S0(f) + ((f & (g | h)) | (g & h)); a += t1; e = t1 + t2;
    w4 += s0(w5) + w13 + s1(w2); t1 = d + 0x650a7354 + w4 + S1(a) + (c ^ (a & (b ^ c))); t2 = S0(e) + ((e & (f | g)) | (f & g)); h += t1; d = t1 + t2;
    w5 += s0(w6) + w14 + s1(w3); t1 = c + 0x766a0abb + w5 + S1(h) + (b ^ (h & (a ^ b))); t2 = S0(d) + ((d & (e | f)) | (e & f)); g += t1; c = t1 + t2;
    w6 += s0(w7) + w15 + s1(w4); t1 = b + 0x81c2c92e + w6 + S1(g) + (a ^ (g & (h ^ a))); t2 = S0(c) + ((c & (d | e)) | (d & e)); f += t1; b = t1 + t2;
    w7 += s0(w8) + w0 + s1(w5); t1 = a + 0x92722c85 + w7 + S1(f) + (h ^ (f & (g ^ h))); t2 = S0(b) + ((b & (c | d)) | (c & d)); e += t1; a = t1 + t2;
    w8 += s0(w9) + w1 + s1(w6); t1 = h + 0xa2bfe8a1 + w8 + S1(e) + (g ^ (e & (f ^ g))); t2 = S0(a) + ((a & (b | c)) | (b & c)); d += t1; h = t1 + t2;
    w9 += s0(w10) + w2 + s1(w7); t1 = g + 0xa81a664b + w9 + S1(d) + (f ^ (d & (e ^ f))); t2 = S0(h) + ((h & (a | b)) | (a & b)); c += t1; g = t1 + t2;
    w10 += s0(w11) + w3 + s1(w8); t1 = f + 0xc24b8b70 + w10 + S1(c) + (e ^ (c & (d ^ e))); t2 = S0(g) + ((g & (h | a)) | (h & a)); b += t1; f = t1 + t2;
    w11 += s0(w12) + w4 + s1(w9); t1 = e + 0xc76c51a3 + w11 + S1(b) + (d ^ (b & (c ^ d))); t2 = S0(f) + ((f & (g | h)) | (g & h)); a += t1; e = t1 + t2;
    w12 += s0(w13) + w5 + s1(w10); t1 = d + 0xd192e819 + w12 + S1(a) + (c ^ (a & (b ^ c))); t2 = S0(e) + ((e & (f | g)) | (f & g)); h += t1; d = t1 + t2;
    w13 += s0(w14) + w6 + s1(w11); t1 = c + 0xd6990624 + w13 + S1(h) + (b ^ (h & (a ^ b))); t2 = S0(d) + ((d & (e | f)) | (e & f)); g += t1; c = t1 + t2;
    w14 += s0(w15) + w7 + s1(w12); t1 = b + 0xf40e3585 + w14 + S1(g) + (a ^ (g & (h ^ a))); t2 = S0(c) + ((c & (d | e)) | (d & e)); f += t1; b = t1 + t2;
    w15 += s0(w0) + w8 + s1(w13); t1 = a + 0x106aa070 + w15 + S1(f) + (h ^ (f & (g ^ h))); t2 = S0(b) + ((b & (c | d)) | (c & d)); e += t1; a = t1 + t2;

    // Rounds 48..63
    w0 += s0(w1) + w9 + s1(w14); t1 = h + 0x19a4c116 + w0 + S1(e) + (g ^ (e & (f ^ g))); t2 = S0(a) + ((a & (b | c)) | (b & c)); d += t1; h = t1 + t2;
    w1 += s0(w2) + w10 + s1(w15); t1 = g + 0x1e376c08 + w1 + S1(d) + (f ^ (d & (e ^ f))); t2 = S0(h) + ((h & (a | b)) | (a & b)); c += t1; g = t1 + t2;
    w2 += s0(w3) + w11 + s1(w0); t1 = f + 0x2748774c + w2 + S1(c) + (e ^ (c & (d ^ e))); t2 = S0(g) + ((g & (h | a)) | (h & a)); b += t1; f = t1 + t2;
    w3 += s0(w4) + w12 + s1(w1); t1 = e + 0x34b0bcb5 + w3 + S1(b) + (d ^ (b & (c ^ d))); t2 = S0(f) + ((f & (g | h)) | (g & h)); a += t1; e = t1 + t2;
    w4 += s0(w5) + w13 + s1(w2); t1 = d + 0x391c0cb3 + w4 + S1(a) + (c ^ (a & (b ^ c))); t2 = S0(e) + ((e & (f | g)) | (f & g)); h += t1; d = t1 + t2;
    w5 += s0(w6) + w14 + s1(w3); t1 = c + 0x4ed8aa4a + w5 + S1(h) + (b ^ (h & (a ^ b))); t2 = S0(d) + ((d & (e | f)) | (e & f)); g += t1; c = t1 + t2;
    w6 += s0(w7) + w15 + s1(w4); t1 = b + 0x5b9cca4f + w6 + S1(g) + (a ^ (g & (h ^ a))); t2 = S0(c) + ((c & (d | e)) | (d & e)); f += t1; b = t1 + t2;
    w7 += s0(w8) + w0 + s1(w5); t1 = a + 0x682e6ff3 + w7 + S1(f) + (h ^ (f & (g ^ h))); t2 = S0(b) + ((b & (c | d)) | (c & d)); e += t1; a = t1 + t2;
    w8 += s0(w9) + w1 + s1(w6); t1 = h + 0x748f82ee + w8 + S1(e) + (g ^ (e & (f ^ g))); t2 = S0(a) + ((a & (b | c)) | (b & c)); d += t1; h = t1 + t2;
    w9 += s0(w10) + w2 + s1(w7); t1 = g + 0x78a5636f + w9 + S1(d) + (f ^ (d & (e ^ f))); t2 = S0(h) + ((h & (a | b)) | (a & b)); c += t1; g = t1 + t2;
    w10 += s0(w11) + w3 + s1(w8); t1 = f + 0x84c87814 + w10 + S1(c) + (e ^ (c & (d ^ e))); t2 = S0(g) + ((g & (h | a)) | (h & a)); b += t1; f = t1 + t2;
    w11 += s0(w12) + w4 + s1(w9); t1 = e + 0x8cc70208 + w11 + S1(b) + (d ^ (b & (c ^ d))); t2 = S0(f) + ((f & (g | h)) | (g & h)); a += t1; e = t1 + t2;
    w12 += s0(w13) + w5 + s1(w10); t1 = d + 0x90befffa + w12 + S1(a) + (c ^ (a & (b ^ c))); t2 = S0(e) + ((e & (f | g)) | (f & g)); h += t1; d = t1 + t2;
    w13 += s0(w14) + w6 + s1(w11); t1 = c + 0xa4506ceb + w13 + S1(h) + (b ^ (h & (a ^ b))); t2 = S0(d) + ((d & (e | f)) | (e & f)); g += t1; c = t1 + t2;
    w14 += s0(w15) + w7 + s1(w12); t1 = b + 0xbef9a3f7 + w14 + S1(g) + (a ^ (g & (h ^ a))); t2 = S0(c) + ((c & (d | e)) | (d & e)); f += t1; b = t1 + t2;
    w15 += s0(w0) + w8 + s1(w13); t1 = a + 0xc67178f2 + w15 + S1(f) + (h ^ (f & (g ^ h))); t2 = S0(b) + ((b & (c | d)) | (c & d)); e += t1; a = t1 + t2;

    store<u32>(STATE_OFF, load<u32>(STATE_OFF, 0) + a, 0);
    store<u32>(STATE_OFF, load<u32>(STATE_OFF, 4) + b, 4);
    store<u32>(STATE_OFF, load<u32>(STATE_OFF, 8) + c, 8);
    store<u32>(STATE_OFF, load<u32>(STATE_OFF, 12) + d, 12);
    store<u32>(STATE_OFF, load<u32>(STATE_OFF, 16) + e, 16);
    store<u32>(STATE_OFF, load<u32>(STATE_OFF, 20) + f, 20);
    store<u32>(STATE_OFF, load<u32>(STATE_OFF, 24) + g, 24);
    store<u32>(STATE_OFF, load<u32>(STATE_OFF, 28) + h, 28);
  }
}

export function sha256_reset(): void {
  v128.store(STATE_OFF, i32x4(0x6a09e667, <i32>0xbb67ae85, 0x3c6ef372, <i32>0xa54ff53a), 0);
  v128.store(STATE_OFF, i32x4(0x510e527f, <i32>0x9b05688c, 0x1f83d9ab, 0x5be0cd19), 16);
  blockLen = 0;
  totalLen = 0;
}

export function sha256_update(data: usize, len: u32): void {
  totalLen += <u64>len;
  let p: usize = data;
  let rem: u32 = len;

  if (blockLen != 0) {
    const need: u32 = 64 - blockLen;
    if (rem < need) {
      for (let i: u32 = 0; i < rem; i++) {
        store<u8>(BLOCK_OFF + <usize>(blockLen + i), load<u8>(p + <usize>i));
      }
      blockLen += rem;
      return;
    }
    for (let i: u32 = 0; i < need; i++) {
      store<u8>(BLOCK_OFF + <usize>(blockLen + i), load<u8>(p + <usize>i));
    }
    compressBlocks(BLOCK_OFF, 1);
    p += <usize>need;
    rem -= need;
    blockLen = 0;
  }

  if (rem >= 64) {
    const nblocks: u32 = rem >> 6;
    compressBlocks(p, nblocks);
    const consumed: u32 = nblocks << 6;
    p += <usize>consumed;
    rem -= consumed;
  }

  for (let i: u32 = 0; i < rem; i++) {
    store<u8>(BLOCK_OFF + <usize>i, load<u8>(p + <usize>i));
  }
  blockLen = rem;
}

export function sha256_finish(): u32 {
  const bitLen: u64 = totalLen << 3;
  store<u8>(BLOCK_OFF + <usize>blockLen, 0x80);
  blockLen++;
  if (blockLen > 56) {
    while (blockLen < 64) {
      store<u8>(BLOCK_OFF + <usize>blockLen, 0);
      blockLen++;
    }
    compressBlocks(BLOCK_OFF, 1);
    blockLen = 0;
  }
  while (blockLen < 56) {
    store<u8>(BLOCK_OFF + <usize>blockLen, 0);
    blockLen++;
  }
  store<u32>(BLOCK_OFF, bswap<u32>(<u32>(bitLen >> 32)), 56);
  store<u32>(BLOCK_OFF, bswap<u32>(<u32>bitLen), 60);
  compressBlocks(BLOCK_OFF, 1);

  v128.store(DIGEST_OFF, bswapV128(v128.load(STATE_OFF, 0)), 0);
  v128.store(DIGEST_OFF, bswapV128(v128.load(STATE_OFF, 16)), 16);
  return <u32>DIGEST_OFF;
}
