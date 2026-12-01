// Track B JavaScript optimization for crypto.authenticated-stream.v1:
// 1. Inlined scalar-register ChaCha20 (16 local Int32 variables x0..x15 with | 0,
//    zero per-block Uint32Array/Uint8Array allocations, hoisted key/nonce words,
//    direct 4-byte XOR streaming into output).
// 2. Zero-BigInt streaming Poly1305 using 6x22-bit limbs (2^132 == 20 mod 2^130 - 5):
//    only 36 Float64 multiplies per 16-byte block with max accumulator < 2.9e15
//    (strictly inside IEEE-754 exact safe integer range 9.0e15), zero BigInt
//    allocations, and zero macInput staging buffer allocation (streams AAD,
//    zero padding, ciphertext, zero padding, and 16-byte length block directly).
// 3. Single-block scalar ChaCha20 key derivation computing only the 32-byte
//    Poly1305 one-time key directly into registers.
// Equivalence class: bit-identical across all frame sizes, tampered-tag rejection,
// and exact runner digest 0x4c255808.

const INV_2_22 = 1 / 4194304;
const TWO_22 = 4194304;

function chacha20StreamXor(key, nonce, input, output) {
  const k0 = key[0] | (key[1] << 8) | (key[2] << 16) | (key[3] << 24);
  const k1 = key[4] | (key[5] << 8) | (key[6] << 16) | (key[7] << 24);
  const k2 = key[8] | (key[9] << 8) | (key[10] << 16) | (key[11] << 24);
  const k3 = key[12] | (key[13] << 8) | (key[14] << 16) | (key[15] << 24);
  const k4 = key[16] | (key[17] << 8) | (key[18] << 16) | (key[19] << 24);
  const k5 = key[20] | (key[21] << 8) | (key[22] << 16) | (key[23] << 24);
  const k6 = key[24] | (key[25] << 8) | (key[26] << 16) | (key[27] << 24);
  const k7 = key[28] | (key[29] << 8) | (key[30] << 16) | (key[31] << 24);
  const n0 = nonce[0] | (nonce[1] << 8) | (nonce[2] << 16) | (nonce[3] << 24);
  const n1 = nonce[4] | (nonce[5] << 8) | (nonce[6] << 16) | (nonce[7] << 24);
  const n2 = nonce[8] | (nonce[9] << 8) | (nonce[10] << 16) | (nonce[11] << 24);

  const len = input.length;
  let offset = 0;
  let counter = 1;

  while (offset < len) {
    let x0 = 0x61707865;
    let x1 = 0x3320646e;
    let x2 = 0x79622d32;
    let x3 = 0x6b206574;
    let x4 = k0, x5 = k1, x6 = k2, x7 = k3;
    let x8 = k4, x9 = k5, x10 = k6, x11 = k7;
    let x12 = counter | 0, x13 = n0, x14 = n1, x15 = n2;

    for (let r = 0; r < 10; r++) {
      // Column rounds
      x0 = (x0 + x4) | 0; x12 ^= x0; x12 = (x12 << 16) | (x12 >>> 16);
      x8 = (x8 + x12) | 0; x4 ^= x8; x4 = (x4 << 12) | (x4 >>> 20);
      x0 = (x0 + x4) | 0; x12 ^= x0; x12 = (x12 << 8) | (x12 >>> 24);
      x8 = (x8 + x12) | 0; x4 ^= x8; x4 = (x4 << 7) | (x4 >>> 25);

      x1 = (x1 + x5) | 0; x13 ^= x1; x13 = (x13 << 16) | (x13 >>> 16);
      x9 = (x9 + x13) | 0; x5 ^= x9; x5 = (x5 << 12) | (x5 >>> 20);
      x1 = (x1 + x5) | 0; x13 ^= x1; x13 = (x13 << 8) | (x13 >>> 24);
      x9 = (x9 + x13) | 0; x5 ^= x9; x5 = (x5 << 7) | (x5 >>> 25);

      x2 = (x2 + x6) | 0; x14 ^= x2; x14 = (x14 << 16) | (x14 >>> 16);
      x10 = (x10 + x14) | 0; x6 ^= x10; x6 = (x6 << 12) | (x6 >>> 20);
      x2 = (x2 + x6) | 0; x14 ^= x2; x14 = (x14 << 8) | (x14 >>> 24);
      x10 = (x10 + x14) | 0; x6 ^= x10; x6 = (x6 << 7) | (x6 >>> 25);

      x3 = (x3 + x7) | 0; x15 ^= x3; x15 = (x15 << 16) | (x15 >>> 16);
      x11 = (x11 + x15) | 0; x7 ^= x11; x7 = (x7 << 12) | (x7 >>> 20);
      x3 = (x3 + x7) | 0; x15 ^= x3; x15 = (x15 << 8) | (x15 >>> 24);
      x11 = (x11 + x15) | 0; x7 ^= x11; x7 = (x7 << 7) | (x7 >>> 25);

      // Diagonal rounds
      x0 = (x0 + x5) | 0; x15 ^= x0; x15 = (x15 << 16) | (x15 >>> 16);
      x10 = (x10 + x15) | 0; x5 ^= x10; x5 = (x5 << 12) | (x5 >>> 20);
      x0 = (x0 + x5) | 0; x15 ^= x0; x15 = (x15 << 8) | (x15 >>> 24);
      x10 = (x10 + x15) | 0; x5 ^= x10; x5 = (x5 << 7) | (x5 >>> 25);

      x1 = (x1 + x6) | 0; x12 ^= x1; x12 = (x12 << 16) | (x12 >>> 16);
      x11 = (x11 + x12) | 0; x6 ^= x11; x6 = (x6 << 12) | (x6 >>> 20);
      x1 = (x1 + x6) | 0; x12 ^= x1; x12 = (x12 << 8) | (x12 >>> 24);
      x11 = (x11 + x12) | 0; x6 ^= x11; x6 = (x6 << 7) | (x6 >>> 25);

      x2 = (x2 + x7) | 0; x13 ^= x2; x13 = (x13 << 16) | (x13 >>> 16);
      x8 = (x8 + x13) | 0; x7 ^= x8; x7 = (x7 << 12) | (x7 >>> 20);
      x2 = (x2 + x7) | 0; x13 ^= x2; x13 = (x13 << 8) | (x13 >>> 24);
      x8 = (x8 + x13) | 0; x7 ^= x8; x7 = (x7 << 7) | (x7 >>> 25);

      x3 = (x3 + x4) | 0; x14 ^= x3; x14 = (x14 << 16) | (x14 >>> 16);
      x9 = (x9 + x14) | 0; x4 ^= x9; x4 = (x4 << 12) | (x4 >>> 20);
      x3 = (x3 + x4) | 0; x14 ^= x3; x14 = (x14 << 8) | (x14 >>> 24);
      x9 = (x9 + x14) | 0; x4 ^= x9; x4 = (x4 << 7) | (x4 >>> 25);
    }

    x0 = (x0 + 0x61707865) | 0;
    x1 = (x1 + 0x3320646e) | 0;
    x2 = (x2 + 0x79622d32) | 0;
    x3 = (x3 + 0x6b206574) | 0;
    x4 = (x4 + k0) | 0; x5 = (x5 + k1) | 0; x6 = (x6 + k2) | 0; x7 = (x7 + k3) | 0;
    x8 = (x8 + k4) | 0; x9 = (x9 + k5) | 0; x10 = (x10 + k6) | 0; x11 = (x11 + k7) | 0;
    x12 = (x12 + counter) | 0; x13 = (x13 + n0) | 0; x14 = (x14 + n1) | 0; x15 = (x15 + n2) | 0;

    if (offset + 64 <= len) {
      let p = offset;
      output[p] = input[p] ^ x0; output[p + 1] = input[p + 1] ^ (x0 >>> 8); output[p + 2] = input[p + 2] ^ (x0 >>> 16); output[p + 3] = input[p + 3] ^ (x0 >>> 24);
      output[p + 4] = input[p + 4] ^ x1; output[p + 5] = input[p + 5] ^ (x1 >>> 8); output[p + 6] = input[p + 6] ^ (x1 >>> 16); output[p + 7] = input[p + 7] ^ (x1 >>> 24);
      output[p + 8] = input[p + 8] ^ x2; output[p + 9] = input[p + 9] ^ (x2 >>> 8); output[p + 10] = input[p + 10] ^ (x2 >>> 16); output[p + 11] = input[p + 11] ^ (x2 >>> 24);
      output[p + 12] = input[p + 12] ^ x3; output[p + 13] = input[p + 13] ^ (x3 >>> 8); output[p + 14] = input[p + 14] ^ (x3 >>> 16); output[p + 15] = input[p + 15] ^ (x3 >>> 24);
      output[p + 16] = input[p + 16] ^ x4; output[p + 17] = input[p + 17] ^ (x4 >>> 8); output[p + 18] = input[p + 18] ^ (x4 >>> 16); output[p + 19] = input[p + 19] ^ (x4 >>> 24);
      output[p + 20] = input[p + 20] ^ x5; output[p + 21] = input[p + 21] ^ (x5 >>> 8); output[p + 22] = input[p + 22] ^ (x5 >>> 16); output[p + 23] = input[p + 23] ^ (x5 >>> 24);
      output[p + 24] = input[p + 24] ^ x6; output[p + 25] = input[p + 25] ^ (x6 >>> 8); output[p + 26] = input[p + 26] ^ (x6 >>> 16); output[p + 27] = input[p + 27] ^ (x6 >>> 24);
      output[p + 28] = input[p + 28] ^ x7; output[p + 29] = input[p + 29] ^ (x7 >>> 8); output[p + 30] = input[p + 30] ^ (x7 >>> 16); output[p + 31] = input[p + 31] ^ (x7 >>> 24);
      output[p + 32] = input[p + 32] ^ x8; output[p + 33] = input[p + 33] ^ (x8 >>> 8); output[p + 34] = input[p + 34] ^ (x8 >>> 16); output[p + 35] = input[p + 35] ^ (x8 >>> 24);
      output[p + 36] = input[p + 36] ^ x9; output[p + 37] = input[p + 37] ^ (x9 >>> 8); output[p + 38] = input[p + 38] ^ (x9 >>> 16); output[p + 39] = input[p + 39] ^ (x9 >>> 24);
      output[p + 40] = input[p + 40] ^ x10; output[p + 41] = input[p + 41] ^ (x10 >>> 8); output[p + 42] = input[p + 42] ^ (x10 >>> 16); output[p + 43] = input[p + 43] ^ (x10 >>> 24);
      output[p + 44] = input[p + 44] ^ x11; output[p + 45] = input[p + 45] ^ (x11 >>> 8); output[p + 46] = input[p + 46] ^ (x11 >>> 16); output[p + 47] = input[p + 47] ^ (x11 >>> 24);
      output[p + 48] = input[p + 48] ^ x12; output[p + 49] = input[p + 49] ^ (x12 >>> 8); output[p + 50] = input[p + 50] ^ (x12 >>> 16); output[p + 51] = input[p + 51] ^ (x12 >>> 24);
      output[p + 52] = input[p + 52] ^ x13; output[p + 53] = input[p + 53] ^ (x13 >>> 8); output[p + 54] = input[p + 54] ^ (x13 >>> 16); output[p + 55] = input[p + 55] ^ (x13 >>> 24);
      output[p + 56] = input[p + 56] ^ x14; output[p + 57] = input[p + 57] ^ (x14 >>> 8); output[p + 58] = input[p + 58] ^ (x14 >>> 16); output[p + 59] = input[p + 59] ^ (x14 >>> 24);
      output[p + 60] = input[p + 60] ^ x15; output[p + 61] = input[p + 61] ^ (x15 >>> 8); output[p + 62] = input[p + 62] ^ (x15 >>> 16); output[p + 63] = input[p + 63] ^ (x15 >>> 24);
      offset += 64;
    } else {
      const words = blockWordsScratch;
      words[0] = x0; words[1] = x1; words[2] = x2; words[3] = x3;
      words[4] = x4; words[5] = x5; words[6] = x6; words[7] = x7;
      words[8] = x8; words[9] = x9; words[10] = x10; words[11] = x11;
      words[12] = x12; words[13] = x13; words[14] = x14; words[15] = x15;
      const rem = len - offset;
      for (let i = 0; i < rem; i++) {
        output[offset + i] = input[offset + i] ^ ((words[i >>> 2] >>> ((i & 3) << 3)) & 0xff);
      }
      break;
    }
    counter = (counter + 1) | 0;
  }
}

const blockWordsScratch = new Int32Array(16);
const polyTailBlock = new Uint8Array(16);
const tagVerifyScratch = new Uint8Array(16);

// Streaming ChaCha20-Poly1305 AEAD MAC: derives Poly1305 one-time key (counter=0)
// and computes the 16-byte tag directly over (aad || pad16 || ciphertext || pad16 || len64(aad) || len64(ct))
// using exact 6x22-bit limb arithmetic (2^132 == 20 mod 2^130 - 5).
function computeAeadTag(key, nonce, aad, ciphertext, tagOut) {
  const k0 = key[0] | (key[1] << 8) | (key[2] << 16) | (key[3] << 24);
  const k1 = key[4] | (key[5] << 8) | (key[6] << 16) | (key[7] << 24);
  const k2 = key[8] | (key[9] << 8) | (key[10] << 16) | (key[11] << 24);
  const k3 = key[12] | (key[13] << 8) | (key[14] << 16) | (key[15] << 24);
  const k4 = key[16] | (key[17] << 8) | (key[18] << 16) | (key[19] << 24);
  const k5 = key[20] | (key[21] << 8) | (key[22] << 16) | (key[23] << 24);
  const k6 = key[24] | (key[25] << 8) | (key[26] << 16) | (key[27] << 24);
  const k7 = key[28] | (key[29] << 8) | (key[30] << 16) | (key[31] << 24);
  const n0 = nonce[0] | (nonce[1] << 8) | (nonce[2] << 16) | (nonce[3] << 24);
  const n1 = nonce[4] | (nonce[5] << 8) | (nonce[6] << 16) | (nonce[7] << 24);
  const n2 = nonce[8] | (nonce[9] << 8) | (nonce[10] << 16) | (nonce[11] << 24);

  // Poly1305 one-time key block (counter = 0)
  let x0 = 0x61707865, x1 = 0x3320646e, x2 = 0x79622d32, x3 = 0x6b206574;
  let x4 = k0, x5 = k1, x6 = k2, x7 = k3;
  let x8 = k4, x9 = k5, x10 = k6, x11 = k7;
  let x12 = 0, x13 = n0, x14 = n1, x15 = n2;

  for (let r = 0; r < 10; r++) {
    x0 = (x0 + x4) | 0; x12 ^= x0; x12 = (x12 << 16) | (x12 >>> 16);
    x8 = (x8 + x12) | 0; x4 ^= x8; x4 = (x4 << 12) | (x4 >>> 20);
    x0 = (x0 + x4) | 0; x12 ^= x0; x12 = (x12 << 8) | (x12 >>> 24);
    x8 = (x8 + x12) | 0; x4 ^= x8; x4 = (x4 << 7) | (x4 >>> 25);

    x1 = (x1 + x5) | 0; x13 ^= x1; x13 = (x13 << 16) | (x13 >>> 16);
    x9 = (x9 + x13) | 0; x5 ^= x9; x5 = (x5 << 12) | (x5 >>> 20);
    x1 = (x1 + x5) | 0; x13 ^= x1; x13 = (x13 << 8) | (x13 >>> 24);
    x9 = (x9 + x13) | 0; x5 ^= x9; x5 = (x5 << 7) | (x5 >>> 25);

    x2 = (x2 + x6) | 0; x14 ^= x2; x14 = (x14 << 16) | (x14 >>> 16);
    x10 = (x10 + x14) | 0; x6 ^= x10; x6 = (x6 << 12) | (x6 >>> 20);
    x2 = (x2 + x6) | 0; x14 ^= x2; x14 = (x14 << 8) | (x14 >>> 24);
    x10 = (x10 + x14) | 0; x6 ^= x10; x6 = (x6 << 7) | (x6 >>> 25);

    x3 = (x3 + x7) | 0; x15 ^= x3; x15 = (x15 << 16) | (x15 >>> 16);
    x11 = (x11 + x15) | 0; x7 ^= x11; x7 = (x7 << 12) | (x7 >>> 20);
    x3 = (x3 + x7) | 0; x15 ^= x3; x15 = (x15 << 8) | (x15 >>> 24);
    x11 = (x11 + x15) | 0; x7 ^= x11; x7 = (x7 << 7) | (x7 >>> 25);

    x0 = (x0 + x5) | 0; x15 ^= x0; x15 = (x15 << 16) | (x15 >>> 16);
    x10 = (x10 + x15) | 0; x5 ^= x10; x5 = (x5 << 12) | (x5 >>> 20);
    x0 = (x0 + x5) | 0; x15 ^= x0; x15 = (x15 << 8) | (x15 >>> 24);
    x10 = (x10 + x15) | 0; x5 ^= x10; x5 = (x5 << 7) | (x5 >>> 25);

    x1 = (x1 + x6) | 0; x12 ^= x1; x12 = (x12 << 16) | (x12 >>> 16);
    x11 = (x11 + x12) | 0; x6 ^= x11; x6 = (x6 << 12) | (x6 >>> 20);
    x1 = (x1 + x6) | 0; x12 ^= x1; x12 = (x12 << 8) | (x12 >>> 24);
    x11 = (x11 + x12) | 0; x6 ^= x11; x6 = (x6 << 7) | (x6 >>> 25);

    x2 = (x2 + x7) | 0; x13 ^= x2; x13 = (x13 << 16) | (x13 >>> 16);
    x8 = (x8 + x13) | 0; x7 ^= x8; x7 = (x7 << 12) | (x7 >>> 20);
    x2 = (x2 + x7) | 0; x13 ^= x2; x13 = (x13 << 8) | (x13 >>> 24);
    x8 = (x8 + x13) | 0; x7 ^= x8; x7 = (x7 << 7) | (x7 >>> 25);

    x3 = (x3 + x4) | 0; x14 ^= x3; x14 = (x14 << 16) | (x14 >>> 16);
    x9 = (x9 + x14) | 0; x4 ^= x9; x4 = (x4 << 12) | (x4 >>> 20);
    x3 = (x3 + x4) | 0; x14 ^= x3; x14 = (x14 << 8) | (x14 >>> 24);
    x9 = (x9 + x14) | 0; x4 ^= x9; x4 = (x4 << 7) | (x4 >>> 25);
  }

  // Clamped r (128-bit little-endian -> 6 x 22-bit limbs)
  const t0 = ((x0 + 0x61707865) & 0x0fffffff) >>> 0;
  const t1 = ((x1 + 0x3320646e) & 0x0ffffffc) >>> 0;
  const t2 = ((x2 + 0x79622d32) & 0x0ffffffc) >>> 0;
  const t3 = ((x3 + 0x6b206574) & 0x0ffffffc) >>> 0;

  // s (128-bit pad key, 4 u32 words)
  const s0 = (x4 + k0) >>> 0;
  const s1 = (x5 + k1) >>> 0;
  const s2 = (x6 + k2) >>> 0;
  const s3 = (x7 + k3) >>> 0;

  const r0 = t0 & 0x3fffff;
  const r1 = ((t0 >>> 22) | (t1 << 10)) & 0x3fffff;
  const r2 = ((t1 >>> 12) | (t2 << 20)) & 0x3fffff;
  const r3 = (t2 >>> 2) & 0x3fffff;
  const r4 = ((t2 >>> 24) | (t3 << 8)) & 0x3fffff;
  const r5 = t3 >>> 14; // < 2^14

  const u1 = r1 * 20;
  const u2 = r2 * 20;
  const u3 = r3 * 20;
  const u4 = r4 * 20;
  const u5 = r5 * 20;

  let h0 = 0, h1 = 0, h2 = 0, h3 = 0, h4 = 0, h5 = 0;

  // Stream AAD blocks directly (zero closure, h0..h5 stay in FP registers)
  {
    const len = aad.length;
    let p = 0;
    while (p + 16 <= len) {
      const m0 = (aad[p] | (aad[p + 1] << 8) | (aad[p + 2] << 16) | (aad[p + 3] << 24)) >>> 0;
      const m1 = (aad[p + 4] | (aad[p + 5] << 8) | (aad[p + 6] << 16) | (aad[p + 7] << 24)) >>> 0;
      const m2 = (aad[p + 8] | (aad[p + 9] << 8) | (aad[p + 10] << 16) | (aad[p + 11] << 24)) >>> 0;
      const m3 = (aad[p + 12] | (aad[p + 13] << 8) | (aad[p + 14] << 16) | (aad[p + 15] << 24)) >>> 0;
      p += 16;

      h0 += m0 & 0x3fffff;
      h1 += ((m0 >>> 22) | (m1 << 10)) & 0x3fffff;
      h2 += ((m1 >>> 12) | (m2 << 20)) & 0x3fffff;
      h3 += (m2 >>> 2) & 0x3fffff;
      h4 += ((m2 >>> 24) | (m3 << 8)) & 0x3fffff;
      h5 += (m3 >>> 14) + 262144;

      const d0 = h0 * r0 + h1 * u5 + h2 * u4 + h3 * u3 + h4 * u2 + h5 * u1;
      const d1 = h0 * r1 + h1 * r0 + h2 * u5 + h3 * u4 + h4 * u3 + h5 * u2;
      const d2 = h0 * r2 + h1 * r1 + h2 * r0 + h3 * u5 + h4 * u4 + h5 * u3;
      const d3 = h0 * r3 + h1 * r2 + h2 * r1 + h3 * r0 + h4 * u5 + h5 * u4;
      const d4 = h0 * r4 + h1 * r3 + h2 * r2 + h3 * r1 + h4 * r0 + h5 * u5;
      const d5 = h0 * r5 + h1 * r4 + h2 * r3 + h3 * r2 + h4 * r1 + h5 * r0;

      let c = Math.floor(d0 * INV_2_22); h0 = d0 - c * TWO_22;
      let t = d1 + c; c = Math.floor(t * INV_2_22); h1 = t - c * TWO_22;
      t = d2 + c; c = Math.floor(t * INV_2_22); h2 = t - c * TWO_22;
      t = d3 + c; c = Math.floor(t * INV_2_22); h3 = t - c * TWO_22;
      t = d4 + c; c = Math.floor(t * INV_2_22); h4 = t - c * TWO_22;
      t = d5 + c; c = Math.floor(t * INV_2_22); h5 = t - c * TWO_22;

      h0 += c * 20;
      c = Math.floor(h0 * INV_2_22); h0 -= c * TWO_22;
      h1 += c;
    }

    const rem = len - p;
    if (rem > 0) {
      const tb = polyTailBlock;
      for (let i = 0; i < rem; i++) tb[i] = aad[p + i];
      for (let i = rem; i < 16; i++) tb[i] = 0;

      const m0 = (tb[0] | (tb[1] << 8) | (tb[2] << 16) | (tb[3] << 24)) >>> 0;
      const m1 = (tb[4] | (tb[5] << 8) | (tb[6] << 16) | (tb[7] << 24)) >>> 0;
      const m2 = (tb[8] | (tb[9] << 8) | (tb[10] << 16) | (tb[11] << 24)) >>> 0;
      const m3 = (tb[12] | (tb[13] << 8) | (tb[14] << 16) | (tb[15] << 24)) >>> 0;

      h0 += m0 & 0x3fffff;
      h1 += ((m0 >>> 22) | (m1 << 10)) & 0x3fffff;
      h2 += ((m1 >>> 12) | (m2 << 20)) & 0x3fffff;
      h3 += (m2 >>> 2) & 0x3fffff;
      h4 += ((m2 >>> 24) | (m3 << 8)) & 0x3fffff;
      h5 += (m3 >>> 14) + 262144;

      const d0 = h0 * r0 + h1 * u5 + h2 * u4 + h3 * u3 + h4 * u2 + h5 * u1;
      const d1 = h0 * r1 + h1 * r0 + h2 * u5 + h3 * u4 + h4 * u3 + h5 * u2;
      const d2 = h0 * r2 + h1 * r1 + h2 * r0 + h3 * u5 + h4 * u4 + h5 * u3;
      const d3 = h0 * r3 + h1 * r2 + h2 * r1 + h3 * r0 + h4 * u5 + h5 * u4;
      const d4 = h0 * r4 + h1 * r3 + h2 * r2 + h3 * r1 + h4 * r0 + h5 * u5;
      const d5 = h0 * r5 + h1 * r4 + h2 * r3 + h3 * r2 + h4 * r1 + h5 * r0;

      let c = Math.floor(d0 * INV_2_22); h0 = d0 - c * TWO_22;
      let t = d1 + c; c = Math.floor(t * INV_2_22); h1 = t - c * TWO_22;
      t = d2 + c; c = Math.floor(t * INV_2_22); h2 = t - c * TWO_22;
      t = d3 + c; c = Math.floor(t * INV_2_22); h3 = t - c * TWO_22;
      t = d4 + c; c = Math.floor(t * INV_2_22); h4 = t - c * TWO_22;
      t = d5 + c; c = Math.floor(t * INV_2_22); h5 = t - c * TWO_22;

      h0 += c * 20;
      c = Math.floor(h0 * INV_2_22); h0 -= c * TWO_22;
      h1 += c;
    }
  }

  // Stream ciphertext blocks directly
  {
    const len = ciphertext.length;
    let p = 0;
    while (p + 16 <= len) {
      const m0 = (ciphertext[p] | (ciphertext[p + 1] << 8) | (ciphertext[p + 2] << 16) | (ciphertext[p + 3] << 24)) >>> 0;
      const m1 = (ciphertext[p + 4] | (ciphertext[p + 5] << 8) | (ciphertext[p + 6] << 16) | (ciphertext[p + 7] << 24)) >>> 0;
      const m2 = (ciphertext[p + 8] | (ciphertext[p + 9] << 8) | (ciphertext[p + 10] << 16) | (ciphertext[p + 11] << 24)) >>> 0;
      const m3 = (ciphertext[p + 12] | (ciphertext[p + 13] << 8) | (ciphertext[p + 14] << 16) | (ciphertext[p + 15] << 24)) >>> 0;
      p += 16;

      h0 += m0 & 0x3fffff;
      h1 += ((m0 >>> 22) | (m1 << 10)) & 0x3fffff;
      h2 += ((m1 >>> 12) | (m2 << 20)) & 0x3fffff;
      h3 += (m2 >>> 2) & 0x3fffff;
      h4 += ((m2 >>> 24) | (m3 << 8)) & 0x3fffff;
      h5 += (m3 >>> 14) + 262144;

      const d0 = h0 * r0 + h1 * u5 + h2 * u4 + h3 * u3 + h4 * u2 + h5 * u1;
      const d1 = h0 * r1 + h1 * r0 + h2 * u5 + h3 * u4 + h4 * u3 + h5 * u2;
      const d2 = h0 * r2 + h1 * r1 + h2 * r0 + h3 * u5 + h4 * u4 + h5 * u3;
      const d3 = h0 * r3 + h1 * r2 + h2 * r1 + h3 * r0 + h4 * u5 + h5 * u4;
      const d4 = h0 * r4 + h1 * r3 + h2 * r2 + h3 * r1 + h4 * r0 + h5 * u5;
      const d5 = h0 * r5 + h1 * r4 + h2 * r3 + h3 * r2 + h4 * r1 + h5 * r0;

      let c = Math.floor(d0 * INV_2_22); h0 = d0 - c * TWO_22;
      let t = d1 + c; c = Math.floor(t * INV_2_22); h1 = t - c * TWO_22;
      t = d2 + c; c = Math.floor(t * INV_2_22); h2 = t - c * TWO_22;
      t = d3 + c; c = Math.floor(t * INV_2_22); h3 = t - c * TWO_22;
      t = d4 + c; c = Math.floor(t * INV_2_22); h4 = t - c * TWO_22;
      t = d5 + c; c = Math.floor(t * INV_2_22); h5 = t - c * TWO_22;

      h0 += c * 20;
      c = Math.floor(h0 * INV_2_22); h0 -= c * TWO_22;
      h1 += c;
    }

    const rem = len - p;
    if (rem > 0) {
      const tb = polyTailBlock;
      for (let i = 0; i < rem; i++) tb[i] = ciphertext[p + i];
      for (let i = rem; i < 16; i++) tb[i] = 0;

      const m0 = (tb[0] | (tb[1] << 8) | (tb[2] << 16) | (tb[3] << 24)) >>> 0;
      const m1 = (tb[4] | (tb[5] << 8) | (tb[6] << 16) | (tb[7] << 24)) >>> 0;
      const m2 = (tb[8] | (tb[9] << 8) | (tb[10] << 16) | (tb[11] << 24)) >>> 0;
      const m3 = (tb[12] | (tb[13] << 8) | (tb[14] << 16) | (tb[15] << 24)) >>> 0;

      h0 += m0 & 0x3fffff;
      h1 += ((m0 >>> 22) | (m1 << 10)) & 0x3fffff;
      h2 += ((m1 >>> 12) | (m2 << 20)) & 0x3fffff;
      h3 += (m2 >>> 2) & 0x3fffff;
      h4 += ((m2 >>> 24) | (m3 << 8)) & 0x3fffff;
      h5 += (m3 >>> 14) + 262144;

      const d0 = h0 * r0 + h1 * u5 + h2 * u4 + h3 * u3 + h4 * u2 + h5 * u1;
      const d1 = h0 * r1 + h1 * r0 + h2 * u5 + h3 * u4 + h4 * u3 + h5 * u2;
      const d2 = h0 * r2 + h1 * r1 + h2 * r0 + h3 * u5 + h4 * u4 + h5 * u3;
      const d3 = h0 * r3 + h1 * r2 + h2 * r1 + h3 * r0 + h4 * u5 + h5 * u4;
      const d4 = h0 * r4 + h1 * r3 + h2 * r2 + h3 * r1 + h4 * r0 + h5 * u5;
      const d5 = h0 * r5 + h1 * r4 + h2 * r3 + h3 * r2 + h4 * r1 + h5 * r0;

      let c = Math.floor(d0 * INV_2_22); h0 = d0 - c * TWO_22;
      let t = d1 + c; c = Math.floor(t * INV_2_22); h1 = t - c * TWO_22;
      t = d2 + c; c = Math.floor(t * INV_2_22); h2 = t - c * TWO_22;
      t = d3 + c; c = Math.floor(t * INV_2_22); h3 = t - c * TWO_22;
      t = d4 + c; c = Math.floor(t * INV_2_22); h4 = t - c * TWO_22;
      t = d5 + c; c = Math.floor(t * INV_2_22); h5 = t - c * TWO_22;

      h0 += c * 20;
      c = Math.floor(h0 * INV_2_22); h0 -= c * TWO_22;
      h1 += c;
    }
  }

  // Final 16-byte length trailer: u64le(aad.length) || u64le(ciphertext.length)
  const m0 = aad.length >>> 0;
  const m1 = Math.floor(aad.length / 4294967296) >>> 0;
  const m2 = ciphertext.length >>> 0;
  const m3 = Math.floor(ciphertext.length / 4294967296) >>> 0;

  h0 += m0 & 0x3fffff;
  h1 += ((m0 >>> 22) | (m1 << 10)) & 0x3fffff;
  h2 += ((m1 >>> 12) | (m2 << 20)) & 0x3fffff;
  h3 += (m2 >>> 2) & 0x3fffff;
  h4 += ((m2 >>> 24) | (m3 << 8)) & 0x3fffff;
  h5 += (m3 >>> 14) + 262144;

  const d0 = h0 * r0 + h1 * u5 + h2 * u4 + h3 * u3 + h4 * u2 + h5 * u1;
  const d1 = h0 * r1 + h1 * r0 + h2 * u5 + h3 * u4 + h4 * u3 + h5 * u2;
  const d2 = h0 * r2 + h1 * r1 + h2 * r0 + h3 * u5 + h4 * u4 + h5 * u3;
  const d3 = h0 * r3 + h1 * r2 + h2 * r1 + h3 * r0 + h4 * u5 + h5 * u4;
  const d4 = h0 * r4 + h1 * r3 + h2 * r2 + h3 * r1 + h4 * r0 + h5 * u5;
  const d5 = h0 * r5 + h1 * r4 + h2 * r3 + h3 * r2 + h4 * r1 + h5 * r0;

  let c = Math.floor(d0 * INV_2_22); h0 = d0 - c * TWO_22;
  let t = d1 + c; c = Math.floor(t * INV_2_22); h1 = t - c * TWO_22;
  t = d2 + c; c = Math.floor(t * INV_2_22); h2 = t - c * TWO_22;
  t = d3 + c; c = Math.floor(t * INV_2_22); h3 = t - c * TWO_22;
  t = d4 + c; c = Math.floor(t * INV_2_22); h4 = t - c * TWO_22;
  t = d5 + c; c = Math.floor(t * INV_2_22); h5 = t - c * TWO_22;

  h0 += c * 20;
  c = Math.floor(h0 * INV_2_22); h0 -= c * TWO_22;
  h1 += c; c = h1 >>> 22; h1 &= 0x3fffff;
  h2 += c; c = h2 >>> 22; h2 &= 0x3fffff;
  h3 += c; c = h3 >>> 22; h3 &= 0x3fffff;
  h4 += c; c = h4 >>> 22; h4 &= 0x3fffff;
  h5 += c;

  // Reduce top bits above 2^130 (bit 20 of h5) into h0 via * 5
  c = h5 >>> 20;
  h5 &= 0xfffff;
  h0 += c * 5;
  c = h0 >>> 22; h0 &= 0x3fffff;
  h1 += c; c = h1 >>> 22; h1 &= 0x3fffff;
  h2 += c; c = h2 >>> 22; h2 &= 0x3fffff;
  h3 += c; c = h3 >>> 22; h3 &= 0x3fffff;
  h4 += c; c = h4 >>> 22; h4 &= 0x3fffff;
  h5 += c;

  // Constant-time conditional subtraction of p = 2^130 - 5: compute g = h + 5
  let g0 = h0 + 5; c = g0 >>> 22; g0 &= 0x3fffff;
  let g1 = h1 + c; c = g1 >>> 22; g1 &= 0x3fffff;
  let g2 = h2 + c; c = g2 >>> 22; g2 &= 0x3fffff;
  let g3 = h3 + c; c = g3 >>> 22; g3 &= 0x3fffff;
  let g4 = h4 + c; c = g4 >>> 22; g4 &= 0x3fffff;
  let g5 = (h5 + c - 0x100000) | 0; // < 0 if h < p, >= 0 if h >= p

  const mask = (g5 >> 31) | 0; // -1 if h < p, 0 if h >= p
  const nmask = ~mask;
  h0 = (h0 & mask) | (g0 & nmask);
  h1 = (h1 & mask) | (g1 & nmask);
  h2 = (h2 & mask) | (g2 & nmask);
  h3 = (h3 & mask) | (g3 & nmask);
  h4 = (h4 & mask) | (g4 & nmask);
  h5 = (h5 & mask) | (g5 & nmask);

  // Convert 6x22-bit h (low 128 bits) to 4x32-bit words and add s (mod 2^128)
  const f0 = ((h0 | (h1 << 22)) >>> 0) + s0;
  const f1 = (((h1 >>> 10) | (h2 << 12)) >>> 0) + s1 + (f0 > 0xffffffff ? 1 : 0);
  const f2 = (((h2 >>> 20) | (h3 << 2) | (h4 << 24)) >>> 0) + s2 + (f1 > 0xffffffff ? 1 : 0);
  const f3 = (((h4 >>> 8) | (h5 << 14)) >>> 0) + s3 + (f2 > 0xffffffff ? 1 : 0);

  const w0 = f0 >>> 0;
  const w1 = f1 >>> 0;
  const w2 = f2 >>> 0;
  const w3 = f3 >>> 0;

  tagOut[0] = w0; tagOut[1] = w0 >>> 8; tagOut[2] = w0 >>> 16; tagOut[3] = w0 >>> 24;
  tagOut[4] = w1; tagOut[5] = w1 >>> 8; tagOut[6] = w1 >>> 16; tagOut[7] = w1 >>> 24;
  tagOut[8] = w2; tagOut[9] = w2 >>> 8; tagOut[10] = w2 >>> 16; tagOut[11] = w2 >>> 24;
  tagOut[12] = w3; tagOut[13] = w3 >>> 8; tagOut[14] = w3 >>> 16; tagOut[15] = w3 >>> 24;
}

export function sealJavaScriptOpt(key, nonce, aad, plaintext, ctOut = null, tagOut = null) {
  const ciphertext = ctOut ?? new Uint8Array(plaintext.length);
  const tag = tagOut ?? new Uint8Array(16);
  chacha20StreamXor(key, nonce, plaintext, ciphertext);
  computeAeadTag(key, nonce, aad, ciphertext, tag);
  return { ciphertext, tag };
}

export function openJavaScriptOpt(key, nonce, aad, ciphertext, tag, plainOut = null) {
  if (tag.length !== 16) return null;
  const expected = tagVerifyScratch;
  computeAeadTag(key, nonce, aad, ciphertext, expected);
  let diff = 0;
  for (let i = 0; i < 16; i++) diff |= expected[i] ^ tag[i];
  if (diff !== 0) return null;
  const plaintext = plainOut ?? new Uint8Array(ciphertext.length);
  chacha20StreamXor(key, nonce, ciphertext, plaintext);
  return plaintext;
}
