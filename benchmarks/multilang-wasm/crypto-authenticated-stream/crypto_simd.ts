// crypto_simd.ts - Track B AssemblyScript SIMD128 ChaCha20-Poly1305 AEAD
// Bit-identical to Track A crypto.ts / RFC 8439.
// - 4-block parallel i32x4 SIMD128 ChaCha20 (256 B/iter) with byte-shuffle
//   rotl16/rotl8 and direct 4x4 transpose-XOR without intermediate buffers.
// - Fast register-kept scalar ChaCha20 with native i32.rotl for Poly1305 key
//   derivation (block 0) and tails < 256 B.
// - 4-way interleaved SIMD128 Poly1305 using native i64x2.extmul_low/high_i32x4_u
//   with pure SIMD carry propagation and a single final horizontal fold.

const SCRATCH_BASE: usize = 65536;
const BLOCK_OFF: usize = SCRATCH_BASE;        // 64 bytes
const PK_OFF: usize = SCRATCH_BASE + 64;      // 32 bytes (8 u32)
const PAD_BLK_OFF: usize = SCRATCH_BASE + 96; // 16 bytes
const EXPECTED_OFF: usize = SCRATCH_BASE + 112; // 16 bytes
const SCRATCH_END: usize = SCRATCH_BASE + 320;

// Module-level Poly1305 limb scratch for power computation (zero heap alloc)
let ml0: u32 = 0, ml1: u32 = 0, ml2: u32 = 0, ml3: u32 = 0, ml4: u32 = 0;

@inline
function rotl16v(x: v128): v128 {
  return i8x16.shuffle(x, x, 2, 3, 0, 1, 6, 7, 4, 5, 10, 11, 8, 9, 14, 15, 12, 13);
}

@inline
function rotl8v(x: v128): v128 {
  return i8x16.shuffle(x, x, 3, 0, 1, 2, 7, 4, 5, 6, 11, 8, 9, 10, 15, 12, 13, 14);
}

@inline
function rotl12v(x: v128): v128 {
  return v128.or(i32x4.shl(x, 12), i32x4.shr_u(x, 20));
}

@inline
function rotl7v(x: v128): v128 {
  return v128.or(i32x4.shl(x, 7), i32x4.shr_u(x, 25));
}

@inline
function chachaPolyKeyScalar(key: usize, nonce: usize): void {
  const i0: u32 = 0x61707865;
  const i1: u32 = 0x3320646e;
  const i2: u32 = 0x79622d32;
  const i3: u32 = 0x6b206574;
  const i4: u32 = load<u32>(key, 0);
  const i5: u32 = load<u32>(key, 4);
  const i6: u32 = load<u32>(key, 8);
  const i7: u32 = load<u32>(key, 12);
  const i8: u32 = load<u32>(key, 16);
  const i9: u32 = load<u32>(key, 20);
  const i10: u32 = load<u32>(key, 24);
  const i11: u32 = load<u32>(key, 28);
  const i12: u32 = 0;
  const i13: u32 = load<u32>(nonce, 0);
  const i14: u32 = load<u32>(nonce, 4);
  const i15: u32 = load<u32>(nonce, 8);

  let x0 = i0, x1 = i1, x2 = i2, x3 = i3;
  let x4 = i4, x5 = i5, x6 = i6, x7 = i7;
  let x8 = i8, x9 = i9, x10 = i10, x11 = i11;
  let x12 = i12, x13 = i13, x14 = i14, x15 = i15;

  for (let r: i32 = 0; r < 10; r++) {
    x0 += x4; x12 = rotl<u32>(x12 ^ x0, 16); x8 += x12; x4 = rotl<u32>(x4 ^ x8, 12);
    x0 += x4; x12 = rotl<u32>(x12 ^ x0, 8);  x8 += x12; x4 = rotl<u32>(x4 ^ x8, 7);

    x1 += x5; x13 = rotl<u32>(x13 ^ x1, 16); x9 += x13; x5 = rotl<u32>(x5 ^ x9, 12);
    x1 += x5; x13 = rotl<u32>(x13 ^ x1, 8);  x9 += x13; x5 = rotl<u32>(x5 ^ x9, 7);

    x2 += x6; x14 = rotl<u32>(x14 ^ x2, 16); x10 += x14; x6 = rotl<u32>(x6 ^ x10, 12);
    x2 += x6; x14 = rotl<u32>(x14 ^ x2, 8);  x10 += x14; x6 = rotl<u32>(x6 ^ x10, 7);

    x3 += x7; x15 = rotl<u32>(x15 ^ x3, 16); x11 += x15; x7 = rotl<u32>(x7 ^ x11, 12);
    x3 += x7; x15 = rotl<u32>(x15 ^ x3, 8);  x11 += x15; x7 = rotl<u32>(x7 ^ x11, 7);

    x0 += x5; x15 = rotl<u32>(x15 ^ x0, 16); x10 += x15; x5 = rotl<u32>(x5 ^ x10, 12);
    x0 += x5; x15 = rotl<u32>(x15 ^ x0, 8);  x10 += x15; x5 = rotl<u32>(x5 ^ x10, 7);

    x1 += x6; x12 = rotl<u32>(x12 ^ x1, 16); x11 += x12; x6 = rotl<u32>(x6 ^ x11, 12);
    x1 += x6; x12 = rotl<u32>(x12 ^ x1, 8);  x11 += x12; x6 = rotl<u32>(x6 ^ x11, 7);

    x2 += x7; x13 = rotl<u32>(x13 ^ x2, 16); x8 += x13; x7 = rotl<u32>(x7 ^ x8, 12);
    x2 += x7; x13 = rotl<u32>(x13 ^ x2, 8);  x8 += x13; x7 = rotl<u32>(x7 ^ x8, 7);

    x3 += x4; x14 = rotl<u32>(x14 ^ x3, 16); x9 += x14; x4 = rotl<u32>(x4 ^ x9, 12);
    x3 += x4; x14 = rotl<u32>(x14 ^ x3, 8);  x9 += x14; x4 = rotl<u32>(x4 ^ x9, 7);
  }

  store<u32>(PK_OFF, x0 + i0, 0);
  store<u32>(PK_OFF, x1 + i1, 4);
  store<u32>(PK_OFF, x2 + i2, 8);
  store<u32>(PK_OFF, x3 + i3, 12);
  store<u32>(PK_OFF, x4 + i4, 16);
  store<u32>(PK_OFF, x5 + i5, 20);
  store<u32>(PK_OFF, x6 + i6, 24);
  store<u32>(PK_OFF, x7 + i7, 28);
}

@inline
function chachaBlockScalar(
  k0: u32, k1: u32, k2: u32, k3: u32,
  k4: u32, k5: u32, k6: u32, k7: u32,
  counter: u32, n0: u32, n1: u32, n2: u32,
): void {
  const i0: u32 = 0x61707865;
  const i1: u32 = 0x3320646e;
  const i2: u32 = 0x79622d32;
  const i3: u32 = 0x6b206574;
  let x0 = i0, x1 = i1, x2 = i2, x3 = i3;
  let x4 = k0, x5 = k1, x6 = k2, x7 = k3;
  let x8 = k4, x9 = k5, x10 = k6, x11 = k7;
  let x12 = counter, x13 = n0, x14 = n1, x15 = n2;

  for (let r: i32 = 0; r < 10; r++) {
    x0 += x4; x12 = rotl<u32>(x12 ^ x0, 16); x8 += x12; x4 = rotl<u32>(x4 ^ x8, 12);
    x0 += x4; x12 = rotl<u32>(x12 ^ x0, 8);  x8 += x12; x4 = rotl<u32>(x4 ^ x8, 7);

    x1 += x5; x13 = rotl<u32>(x13 ^ x1, 16); x9 += x13; x5 = rotl<u32>(x5 ^ x9, 12);
    x1 += x5; x13 = rotl<u32>(x13 ^ x1, 8);  x9 += x13; x5 = rotl<u32>(x5 ^ x9, 7);

    x2 += x6; x14 = rotl<u32>(x14 ^ x2, 16); x10 += x14; x6 = rotl<u32>(x6 ^ x10, 12);
    x2 += x6; x14 = rotl<u32>(x14 ^ x2, 8);  x10 += x14; x6 = rotl<u32>(x6 ^ x10, 7);

    x3 += x7; x15 = rotl<u32>(x15 ^ x3, 16); x11 += x15; x7 = rotl<u32>(x7 ^ x11, 12);
    x3 += x7; x15 = rotl<u32>(x15 ^ x3, 8);  x11 += x15; x7 = rotl<u32>(x7 ^ x11, 7);

    x0 += x5; x15 = rotl<u32>(x15 ^ x0, 16); x10 += x15; x5 = rotl<u32>(x5 ^ x10, 12);
    x0 += x5; x15 = rotl<u32>(x15 ^ x0, 8);  x10 += x15; x5 = rotl<u32>(x5 ^ x10, 7);

    x1 += x6; x12 = rotl<u32>(x12 ^ x1, 16); x11 += x12; x6 = rotl<u32>(x6 ^ x11, 12);
    x1 += x6; x12 = rotl<u32>(x12 ^ x1, 8);  x11 += x12; x6 = rotl<u32>(x6 ^ x11, 7);

    x2 += x7; x13 = rotl<u32>(x13 ^ x2, 16); x8 += x13; x7 = rotl<u32>(x7 ^ x8, 12);
    x2 += x7; x13 = rotl<u32>(x13 ^ x2, 8);  x8 += x13; x7 = rotl<u32>(x7 ^ x8, 7);

    x3 += x4; x14 = rotl<u32>(x14 ^ x3, 16); x9 += x14; x4 = rotl<u32>(x4 ^ x9, 12);
    x3 += x4; x14 = rotl<u32>(x14 ^ x3, 8);  x9 += x14; x4 = rotl<u32>(x4 ^ x9, 7);
  }

  store<u32>(BLOCK_OFF, x0 + i0, 0);
  store<u32>(BLOCK_OFF, x1 + i1, 4);
  store<u32>(BLOCK_OFF, x2 + i2, 8);
  store<u32>(BLOCK_OFF, x3 + i3, 12);
  store<u32>(BLOCK_OFF, x4 + k0, 16);
  store<u32>(BLOCK_OFF, x5 + k1, 20);
  store<u32>(BLOCK_OFF, x6 + k2, 24);
  store<u32>(BLOCK_OFF, x7 + k3, 28);
  store<u32>(BLOCK_OFF, x8 + k4, 32);
  store<u32>(BLOCK_OFF, x9 + k5, 36);
  store<u32>(BLOCK_OFF, x10 + k6, 40);
  store<u32>(BLOCK_OFF, x11 + k7, 44);
  store<u32>(BLOCK_OFF, x12 + counter, 48);
  store<u32>(BLOCK_OFF, x13 + n0, 52);
  store<u32>(BLOCK_OFF, x14 + n1, 56);
  store<u32>(BLOCK_OFF, x15 + n2, 60);
}

@inline
function transpose4Xor(a: v128, b: v128, c: v128, d: v128, src: usize, dst: usize): void {
  const t0: v128 = i32x4.shuffle(a, b, 0, 4, 1, 5);
  const t1: v128 = i32x4.shuffle(c, d, 0, 4, 1, 5);
  const t2: v128 = i32x4.shuffle(a, b, 2, 6, 3, 7);
  const t3: v128 = i32x4.shuffle(c, d, 2, 6, 3, 7);
  const q0: v128 = i64x2.shuffle(t0, t1, 0, 2);
  const q1: v128 = i64x2.shuffle(t0, t1, 1, 3);
  const q2: v128 = i64x2.shuffle(t2, t3, 0, 2);
  const q3: v128 = i64x2.shuffle(t2, t3, 1, 3);
  v128.store(dst, v128.xor(v128.load(src, 0), q0), 0);
  v128.store(dst, v128.xor(v128.load(src, 64), q1), 64);
  v128.store(dst, v128.xor(v128.load(src, 128), q2), 128);
  v128.store(dst, v128.xor(v128.load(src, 192), q3), 192);
}

function streamXorSimd(key: usize, nonce: usize, input: usize, len: u32, out: usize): void {
  if (len == 0) return;
  const k0: u32 = load<u32>(key, 0), k1: u32 = load<u32>(key, 4);
  const k2: u32 = load<u32>(key, 8), k3: u32 = load<u32>(key, 12);
  const k4: u32 = load<u32>(key, 16), k5: u32 = load<u32>(key, 20);
  const k6: u32 = load<u32>(key, 24), k7: u32 = load<u32>(key, 28);
  const n0: u32 = load<u32>(nonce, 0), n1: u32 = load<u32>(nonce, 4), n2: u32 = load<u32>(nonce, 8);

  let counter: u32 = 1;
  let off: u32 = 0;

  if (len >= 256) {
    const c0: v128 = i32x4.splat(0x61707865);
    const c1: v128 = i32x4.splat(0x3320646e);
    const c2: v128 = i32x4.splat(0x79622d32);
    const c3: v128 = i32x4.splat(0x6b206574);
    const c4: v128 = i32x4.splat(<i32>k0), c5: v128 = i32x4.splat(<i32>k1);
    const c6: v128 = i32x4.splat(<i32>k2), c7: v128 = i32x4.splat(<i32>k3);
    const c8: v128 = i32x4.splat(<i32>k4), c9: v128 = i32x4.splat(<i32>k5);
    const c10: v128 = i32x4.splat(<i32>k6), c11: v128 = i32x4.splat(<i32>k7);
    const c13: v128 = i32x4.splat(<i32>n0);
    const c14: v128 = i32x4.splat(<i32>n1);
    const c15: v128 = i32x4.splat(<i32>n2);
    const vFour: v128 = i32x4.splat(4);
    let c12: v128 = i32x4(1, 2, 3, 4);

    while (off + 256 <= len) {
      let x0 = c0, x1 = c1, x2 = c2, x3 = c3;
      let x4 = c4, x5 = c5, x6 = c6, x7 = c7;
      let x8 = c8, x9 = c9, x10 = c10, x11 = c11;
      let x12 = c12, x13 = c13, x14 = c14, x15 = c15;

      for (let round: i32 = 0; round < 10; round++) {
        x0 = i32x4.add(x0, x4); x12 = rotl16v(v128.xor(x12, x0)); x8 = i32x4.add(x8, x12); x4 = rotl12v(v128.xor(x4, x8));
        x0 = i32x4.add(x0, x4); x12 = rotl8v(v128.xor(x12, x0));  x8 = i32x4.add(x8, x12); x4 = rotl7v(v128.xor(x4, x8));

        x1 = i32x4.add(x1, x5); x13 = rotl16v(v128.xor(x13, x1)); x9 = i32x4.add(x9, x13); x5 = rotl12v(v128.xor(x5, x9));
        x1 = i32x4.add(x1, x5); x13 = rotl8v(v128.xor(x13, x1));  x9 = i32x4.add(x9, x13); x5 = rotl7v(v128.xor(x5, x9));

        x2 = i32x4.add(x2, x6); x14 = rotl16v(v128.xor(x14, x2)); x10 = i32x4.add(x10, x14); x6 = rotl12v(v128.xor(x6, x10));
        x2 = i32x4.add(x2, x6); x14 = rotl8v(v128.xor(x14, x2));  x10 = i32x4.add(x10, x14); x6 = rotl7v(v128.xor(x6, x10));

        x3 = i32x4.add(x3, x7); x15 = rotl16v(v128.xor(x15, x3)); x11 = i32x4.add(x11, x15); x7 = rotl12v(v128.xor(x7, x11));
        x3 = i32x4.add(x3, x7); x15 = rotl8v(v128.xor(x15, x3));  x11 = i32x4.add(x11, x15); x7 = rotl7v(v128.xor(x7, x11));

        x0 = i32x4.add(x0, x5); x15 = rotl16v(v128.xor(x15, x0)); x10 = i32x4.add(x10, x15); x5 = rotl12v(v128.xor(x5, x10));
        x0 = i32x4.add(x0, x5); x15 = rotl8v(v128.xor(x15, x0));  x10 = i32x4.add(x10, x15); x5 = rotl7v(v128.xor(x5, x10));

        x1 = i32x4.add(x1, x6); x12 = rotl16v(v128.xor(x12, x1)); x11 = i32x4.add(x11, x12); x6 = rotl12v(v128.xor(x6, x11));
        x1 = i32x4.add(x1, x6); x12 = rotl8v(v128.xor(x12, x1));  x11 = i32x4.add(x11, x12); x6 = rotl7v(v128.xor(x6, x11));

        x2 = i32x4.add(x2, x7); x13 = rotl16v(v128.xor(x13, x2)); x8 = i32x4.add(x8, x13); x7 = rotl12v(v128.xor(x7, x8));
        x2 = i32x4.add(x2, x7); x13 = rotl8v(v128.xor(x13, x2));  x8 = i32x4.add(x8, x13); x7 = rotl7v(v128.xor(x7, x8));

        x3 = i32x4.add(x3, x4); x14 = rotl16v(v128.xor(x14, x3)); x9 = i32x4.add(x9, x14); x4 = rotl12v(v128.xor(x4, x9));
        x3 = i32x4.add(x3, x4); x14 = rotl8v(v128.xor(x14, x3));  x9 = i32x4.add(x9, x14); x4 = rotl7v(v128.xor(x4, x9));
      }

      x0 = i32x4.add(x0, c0); x1 = i32x4.add(x1, c1);
      x2 = i32x4.add(x2, c2); x3 = i32x4.add(x3, c3);
      x4 = i32x4.add(x4, c4); x5 = i32x4.add(x5, c5);
      x6 = i32x4.add(x6, c6); x7 = i32x4.add(x7, c7);
      x8 = i32x4.add(x8, c8); x9 = i32x4.add(x9, c9);
      x10 = i32x4.add(x10, c10); x11 = i32x4.add(x11, c11);
      x12 = i32x4.add(x12, c12); x13 = i32x4.add(x13, c13);
      x14 = i32x4.add(x14, c14); x15 = i32x4.add(x15, c15);

      const src: usize = input + <usize>off;
      const dst: usize = out + <usize>off;
      transpose4Xor(x0, x1, x2, x3, src, dst);
      transpose4Xor(x4, x5, x6, x7, src + 16, dst + 16);
      transpose4Xor(x8, x9, x10, x11, src + 32, dst + 32);
      transpose4Xor(x12, x13, x14, x15, src + 48, dst + 48);

      c12 = i32x4.add(c12, vFour);
      counter += 4;
      off += 256;
    }
  }

  while (off + 64 <= len) {
    chachaBlockScalar(k0, k1, k2, k3, k4, k5, k6, k7, counter, n0, n1, n2);
    const src: usize = input + <usize>off;
    const dst: usize = out + <usize>off;
    v128.store(dst, v128.xor(v128.load(src, 0), v128.load(BLOCK_OFF, 0)), 0);
    v128.store(dst, v128.xor(v128.load(src, 16), v128.load(BLOCK_OFF, 16)), 16);
    v128.store(dst, v128.xor(v128.load(src, 32), v128.load(BLOCK_OFF, 32)), 32);
    v128.store(dst, v128.xor(v128.load(src, 48), v128.load(BLOCK_OFF, 48)), 48);
    counter += 1;
    off += 64;
  }

  if (off < len) {
    chachaBlockScalar(k0, k1, k2, k3, k4, k5, k6, k7, counter, n0, n1, n2);
    const rem: u32 = len - off;
    let i: u32 = 0;
    const src: usize = input + <usize>off;
    const dst: usize = out + <usize>off;
    for (; i + 16 <= rem; i += 16) {
      v128.store(dst + <usize>i, v128.xor(v128.load(src + <usize>i), v128.load(BLOCK_OFF + <usize>i)));
    }
    for (; i < rem; i++) {
      store<u8>(dst + <usize>i, load<u8>(src + <usize>i) ^ load<u8>(BLOCK_OFF + <usize>i));
    }
  }
}

@inline
function polyMulLimbs(
  a0: u32, a1: u32, a2: u32, a3: u32, a4: u32,
  r0: u32, r1: u32, r2: u32, r3: u32, r4: u32,
  s1: u32, s2: u32, s3: u32, s4: u32,
): void {
  const d0: u64 = <u64>a0 * r0 + <u64>a1 * s4 + <u64>a2 * s3 + <u64>a3 * s2 + <u64>a4 * s1;
  let d1: u64 = <u64>a0 * r1 + <u64>a1 * r0 + <u64>a2 * s4 + <u64>a3 * s3 + <u64>a4 * s2;
  let d2: u64 = <u64>a0 * r2 + <u64>a1 * r1 + <u64>a2 * r0 + <u64>a3 * s4 + <u64>a4 * s3;
  let d3: u64 = <u64>a0 * r3 + <u64>a1 * r2 + <u64>a2 * r1 + <u64>a3 * r0 + <u64>a4 * s4;
  let d4: u64 = <u64>a0 * r4 + <u64>a1 * r3 + <u64>a2 * r2 + <u64>a3 * r1 + <u64>a4 * r0;
  let c: u32 = <u32>(d0 >> 26); let h0: u32 = <u32>d0 & 0x3ffffff; d1 += c;
  c = <u32>(d1 >> 26); let h1: u32 = <u32>d1 & 0x3ffffff; d2 += c;
  c = <u32>(d2 >> 26); let h2: u32 = <u32>d2 & 0x3ffffff; d3 += c;
  c = <u32>(d3 >> 26); let h3: u32 = <u32>d3 & 0x3ffffff; d4 += c;
  c = <u32>(d4 >> 26); let h4: u32 = <u32>d4 & 0x3ffffff; h0 += c * 5;
  c = h0 >> 26; h0 &= 0x3ffffff; h1 += c;
  ml0 = h0; ml1 = h1; ml2 = h2; ml3 = h3; ml4 = h4;
}

@inline
function extmul5Lo(
  a0: v128, b0: v128, a1: v128, b1: v128, a2: v128, b2: v128, a3: v128, b3: v128, a4: v128, b4: v128,
): v128 {
  return i64x2.add(
    i64x2.add(i64x2.extmul_low_i32x4_u(a0, b0), i64x2.extmul_low_i32x4_u(a1, b1)),
    i64x2.add(
      i64x2.extmul_low_i32x4_u(a2, b2),
      i64x2.add(i64x2.extmul_low_i32x4_u(a3, b3), i64x2.extmul_low_i32x4_u(a4, b4)),
    ),
  );
}

@inline
function extmul5Hi(
  a0: v128, b0: v128, a1: v128, b1: v128, a2: v128, b2: v128, a3: v128, b3: v128, a4: v128, b4: v128,
): v128 {
  return i64x2.add(
    i64x2.add(i64x2.extmul_high_i32x4_u(a0, b0), i64x2.extmul_high_i32x4_u(a1, b1)),
    i64x2.add(
      i64x2.extmul_high_i32x4_u(a2, b2),
      i64x2.add(i64x2.extmul_high_i32x4_u(a3, b3), i64x2.extmul_high_i32x4_u(a4, b4)),
    ),
  );
}

@inline
function extmulSum5(
  a0: v128, b0: v128, a1: v128, b1: v128, a2: v128, b2: v128, a3: v128, b3: v128, a4: v128, b4: v128,
): u64 {
  const s: v128 = i64x2.add(
    extmul5Lo(a0, b0, a1, b1, a2, b2, a3, b3, a4, b4),
    extmul5Hi(a0, b0, a1, b1, a2, b2, a3, b3, a4, b4),
  );
  return <u64>i64x2.extract_lane(s, 0) + <u64>i64x2.extract_lane(s, 1);
}

@inline
function makeI32x4(a: u32, b: u32, c: u32, d: u32): v128 {
  let v: v128 = i32x4.splat(<i32>a);
  v = i32x4.replace_lane(v, 1, <i32>b);
  v = i32x4.replace_lane(v, 2, <i32>c);
  v = i32x4.replace_lane(v, 3, <i32>d);
  return v;
}

function aeadTagSimd(
  key: usize,
  nonce: usize,
  aad: usize,
  aadLen: u32,
  ct: usize,
  len: u32,
  tag: usize,
): void {
  chachaPolyKeyScalar(key, nonce);
  const kt0: u32 = load<u32>(PK_OFF, 0), kt1: u32 = load<u32>(PK_OFF, 4);
  const kt2: u32 = load<u32>(PK_OFF, 8), kt3: u32 = load<u32>(PK_OFF, 12);
  const pad0: u32 = load<u32>(PK_OFF, 16), pad1: u32 = load<u32>(PK_OFF, 20);
  const pad2: u32 = load<u32>(PK_OFF, 24), pad3: u32 = load<u32>(PK_OFF, 28);

  const r0: u32 = kt0 & 0x3ffffff;
  const r1: u32 = ((kt0 >> 26) | (kt1 << 6)) & 0x3ffff03;
  const r2: u32 = ((kt1 >> 20) | (kt2 << 12)) & 0x3ffc0ff;
  const r3: u32 = ((kt2 >> 14) | (kt3 << 18)) & 0x3f03fff;
  const r4: u32 = (kt3 >> 8) & 0x00fffff;
  const s1: u32 = r1 * 5, s2: u32 = r2 * 5, s3: u32 = r3 * 5, s4: u32 = r4 * 5;

  let h0: u32 = 0, h1: u32 = 0, h2: u32 = 0, h3: u32 = 0, h4: u32 = 0;

  // AAD blocks
  let m: usize = aad;
  let rem: u32 = aadLen;
  while (rem >= 16) {
    const t0: u32 = load<u32>(m, 0), t1: u32 = load<u32>(m, 4);
    const t2: u32 = load<u32>(m, 8), t3: u32 = load<u32>(m, 12);
    h0 += t0 & 0x3ffffff;
    h1 += ((t0 >> 26) | (t1 << 6)) & 0x3ffffff;
    h2 += ((t1 >> 20) | (t2 << 12)) & 0x3ffffff;
    h3 += ((t2 >> 14) | (t3 << 18)) & 0x3ffffff;
    h4 += (t3 >> 8) + (1 << 24);
    polyMulLimbs(h0, h1, h2, h3, h4, r0, r1, r2, r3, r4, s1, s2, s3, s4);
    h0 = ml0; h1 = ml1; h2 = ml2; h3 = ml3; h4 = ml4;
    m += 16; rem -= 16;
  }
  if (rem != 0) {
    v128.store(PAD_BLK_OFF, i32x4(0, 0, 0, 0));
    for (let i: u32 = 0; i < rem; i++) store<u8>(PAD_BLK_OFF + <usize>i, load<u8>(m + <usize>i));
    const t0: u32 = load<u32>(PAD_BLK_OFF, 0), t1: u32 = load<u32>(PAD_BLK_OFF, 4);
    const t2: u32 = load<u32>(PAD_BLK_OFF, 8), t3: u32 = load<u32>(PAD_BLK_OFF, 12);
    h0 += t0 & 0x3ffffff;
    h1 += ((t0 >> 26) | (t1 << 6)) & 0x3ffffff;
    h2 += ((t1 >> 20) | (t2 << 12)) & 0x3ffffff;
    h3 += ((t2 >> 14) | (t3 << 18)) & 0x3ffffff;
    h4 += (t3 >> 8) + (1 << 24);
    polyMulLimbs(h0, h1, h2, h3, h4, r0, r1, r2, r3, r4, s1, s2, s3, s4);
    h0 = ml0; h1 = ml1; h2 = ml2; h3 = ml3; h4 = ml4;
  }

  // Ciphertext blocks: 4-way interleaved SIMD128 Poly1305
  m = ct;
  rem = len;
  if (rem >= 128) {
    polyMulLimbs(r0, r1, r2, r3, r4, r0, r1, r2, r3, r4, s1, s2, s3, s4);
    const p2_0 = ml0, p2_1 = ml1, p2_2 = ml2, p2_3 = ml3, p2_4 = ml4;
    polyMulLimbs(p2_0, p2_1, p2_2, p2_3, p2_4, r0, r1, r2, r3, r4, s1, s2, s3, s4);
    const p3_0 = ml0, p3_1 = ml1, p3_2 = ml2, p3_3 = ml3, p3_4 = ml4;
    polyMulLimbs(p3_0, p3_1, p3_2, p3_3, p3_4, r0, r1, r2, r3, r4, s1, s2, s3, s4);
    const p4_0 = ml0, p4_1 = ml1, p4_2 = ml2, p4_3 = ml3, p4_4 = ml4;

    const vr4_0: v128 = i32x4.splat(<i32>p4_0);
    const vr4_1: v128 = i32x4.splat(<i32>p4_1);
    const vr4_2: v128 = i32x4.splat(<i32>p4_2);
    const vr4_3: v128 = i32x4.splat(<i32>p4_3);
    const vr4_4: v128 = i32x4.splat(<i32>p4_4);
    const vs4_1: v128 = i32x4.splat(<i32>(p4_1 * 5));
    const vs4_2: v128 = i32x4.splat(<i32>(p4_2 * 5));
    const vs4_3: v128 = i32x4.splat(<i32>(p4_3 * 5));
    const vs4_4: v128 = i32x4.splat(<i32>(p4_4 * 5));

    const vmask26: v128 = i32x4.splat(0x3ffffff);
    const vmask26_64: v128 = i64x2.splat(0x3ffffff);
    const vhibit: v128 = i32x4.splat(1 << 24);
    const vfive: v128 = i32x4.splat(5);
    const vzero: v128 = i32x4(0, 0, 0, 0);

    // Seed vh0..vh4 with [H_aad + M0, M1, M2, M3]
    let b0: v128 = v128.load(m, 0), b1: v128 = v128.load(m, 16);
    let b2: v128 = v128.load(m, 32), b3: v128 = v128.load(m, 48);
    let u0: v128 = i32x4.shuffle(b0, b1, 0, 4, 1, 5);
    let u1: v128 = i32x4.shuffle(b2, b3, 0, 4, 1, 5);
    let u2: v128 = i32x4.shuffle(b0, b1, 2, 6, 3, 7);
    let u3: v128 = i32x4.shuffle(b2, b3, 2, 6, 3, 7);
    let vt0: v128 = i64x2.shuffle(u0, u1, 0, 2);
    let vt1: v128 = i64x2.shuffle(u0, u1, 1, 3);
    let vt2: v128 = i64x2.shuffle(u2, u3, 0, 2);
    let vt3: v128 = i64x2.shuffle(u2, u3, 1, 3);
    let vh0: v128 = i32x4.add(v128.and(vt0, vmask26), i32x4.replace_lane(vzero, 0, <i32>h0));
    let vh1: v128 = i32x4.add(v128.and(v128.or(i32x4.shr_u(vt0, 26), i32x4.shl(vt1, 6)), vmask26), i32x4.replace_lane(vzero, 0, <i32>h1));
    let vh2: v128 = i32x4.add(v128.and(v128.or(i32x4.shr_u(vt1, 20), i32x4.shl(vt2, 12)), vmask26), i32x4.replace_lane(vzero, 0, <i32>h2));
    let vh3: v128 = i32x4.add(v128.and(v128.or(i32x4.shr_u(vt2, 14), i32x4.shl(vt3, 18)), vmask26), i32x4.replace_lane(vzero, 0, <i32>h3));
    let vh4: v128 = i32x4.add(i32x4.add(i32x4.shr_u(vt3, 8), vhibit), i32x4.replace_lane(vzero, 0, <i32>h4));
    m += 64; rem -= 64;

    while (rem >= 64) {
      b0 = v128.load(m, 0); b1 = v128.load(m, 16);
      b2 = v128.load(m, 32); b3 = v128.load(m, 48);
      u0 = i32x4.shuffle(b0, b1, 0, 4, 1, 5);
      u1 = i32x4.shuffle(b2, b3, 0, 4, 1, 5);
      u2 = i32x4.shuffle(b0, b1, 2, 6, 3, 7);
      u3 = i32x4.shuffle(b2, b3, 2, 6, 3, 7);
      vt0 = i64x2.shuffle(u0, u1, 0, 2);
      vt1 = i64x2.shuffle(u0, u1, 1, 3);
      vt2 = i64x2.shuffle(u2, u3, 0, 2);
      vt3 = i64x2.shuffle(u2, u3, 1, 3);
      const m0: v128 = v128.and(vt0, vmask26);
      const m1: v128 = v128.and(v128.or(i32x4.shr_u(vt0, 26), i32x4.shl(vt1, 6)), vmask26);
      const m2: v128 = v128.and(v128.or(i32x4.shr_u(vt1, 20), i32x4.shl(vt2, 12)), vmask26);
      const m3: v128 = v128.and(v128.or(i32x4.shr_u(vt2, 14), i32x4.shl(vt3, 18)), vmask26);
      const m4: v128 = i32x4.add(i32x4.shr_u(vt3, 8), vhibit);

      let d0l: v128 = extmul5Lo(vh0, vr4_0, vh1, vs4_4, vh2, vs4_3, vh3, vs4_2, vh4, vs4_1);
      let d0h: v128 = extmul5Hi(vh0, vr4_0, vh1, vs4_4, vh2, vs4_3, vh3, vs4_2, vh4, vs4_1);
      let d1l: v128 = extmul5Lo(vh0, vr4_1, vh1, vr4_0, vh2, vs4_4, vh3, vs4_3, vh4, vs4_2);
      let d1h: v128 = extmul5Hi(vh0, vr4_1, vh1, vr4_0, vh2, vs4_4, vh3, vs4_3, vh4, vs4_2);
      let d2l: v128 = extmul5Lo(vh0, vr4_2, vh1, vr4_1, vh2, vr4_0, vh3, vs4_4, vh4, vs4_3);
      let d2h: v128 = extmul5Hi(vh0, vr4_2, vh1, vr4_1, vh2, vr4_0, vh3, vs4_4, vh4, vs4_3);
      let d3l: v128 = extmul5Lo(vh0, vr4_3, vh1, vr4_2, vh2, vr4_1, vh3, vr4_0, vh4, vs4_4);
      let d3h: v128 = extmul5Hi(vh0, vr4_3, vh1, vr4_2, vh2, vr4_1, vh3, vr4_0, vh4, vs4_4);
      let d4l: v128 = extmul5Lo(vh0, vr4_4, vh1, vr4_3, vh2, vr4_2, vh3, vr4_1, vh4, vr4_0);
      let d4h: v128 = extmul5Hi(vh0, vr4_4, vh1, vr4_3, vh2, vr4_2, vh3, vr4_1, vh4, vr4_0);

      let cl: v128 = i64x2.shr_u(d0l, 26), ch: v128 = i64x2.shr_u(d0h, 26);
      d0l = v128.and(d0l, vmask26_64); d0h = v128.and(d0h, vmask26_64);
      d1l = i64x2.add(d1l, cl); d1h = i64x2.add(d1h, ch);

      cl = i64x2.shr_u(d1l, 26); ch = i64x2.shr_u(d1h, 26);
      d1l = v128.and(d1l, vmask26_64); d1h = v128.and(d1h, vmask26_64);
      d2l = i64x2.add(d2l, cl); d2h = i64x2.add(d2h, ch);

      cl = i64x2.shr_u(d2l, 26); ch = i64x2.shr_u(d2h, 26);
      d2l = v128.and(d2l, vmask26_64); d2h = v128.and(d2h, vmask26_64);
      d3l = i64x2.add(d3l, cl); d3h = i64x2.add(d3h, ch);

      cl = i64x2.shr_u(d3l, 26); ch = i64x2.shr_u(d3h, 26);
      d3l = v128.and(d3l, vmask26_64); d3h = v128.and(d3h, vmask26_64);
      d4l = i64x2.add(d4l, cl); d4h = i64x2.add(d4h, ch);

      cl = i64x2.shr_u(d4l, 26); ch = i64x2.shr_u(d4h, 26);
      d4l = v128.and(d4l, vmask26_64); d4h = v128.and(d4h, vmask26_64);

      const c4: v128 = i32x4.shuffle(cl, ch, 0, 2, 4, 6);
      vh0 = i32x4.add(i32x4.shuffle(d0l, d0h, 0, 2, 4, 6), i32x4.mul(c4, vfive));
      const c0v: v128 = i32x4.shr_u(vh0, 26);
      vh0 = i32x4.add(v128.and(vh0, vmask26), m0);
      vh1 = i32x4.add(i32x4.add(i32x4.shuffle(d1l, d1h, 0, 2, 4, 6), c0v), m1);
      vh2 = i32x4.add(i32x4.shuffle(d2l, d2h, 0, 2, 4, 6), m2);
      vh3 = i32x4.add(i32x4.shuffle(d3l, d3h, 0, 2, 4, 6), m3);
      vh4 = i32x4.add(i32x4.shuffle(d4l, d4h, 0, 2, 4, 6), m4);

      m += 64; rem -= 64;
    }

    const vr0: v128 = makeI32x4(p4_0, p3_0, p2_0, r0);
    const vr1: v128 = makeI32x4(p4_1, p3_1, p2_1, r1);
    const vr2: v128 = makeI32x4(p4_2, p3_2, p2_2, r2);
    const vr3: v128 = makeI32x4(p4_3, p3_3, p2_3, r3);
    const vr4: v128 = makeI32x4(p4_4, p3_4, p2_4, r4);
    const vs1: v128 = i32x4.mul(vr1, vfive);
    const vs2: v128 = i32x4.mul(vr2, vfive);
    const vs3: v128 = i32x4.mul(vr3, vfive);
    const vs4: v128 = i32x4.mul(vr4, vfive);

    const d0: u64 = extmulSum5(vh0, vr0, vh1, vs4, vh2, vs3, vh3, vs2, vh4, vs1);
    let d1: u64 = extmulSum5(vh0, vr1, vh1, vr0, vh2, vs4, vh3, vs3, vh4, vs2);
    let d2: u64 = extmulSum5(vh0, vr2, vh1, vr1, vh2, vr0, vh3, vs4, vh4, vs3);
    let d3: u64 = extmulSum5(vh0, vr3, vh1, vr2, vh2, vr1, vh3, vr0, vh4, vs4);
    let d4: u64 = extmulSum5(vh0, vr4, vh1, vr3, vh2, vr2, vh3, vr1, vh4, vr0);

    let c: u32 = <u32>(d0 >> 26); h0 = <u32>d0 & 0x3ffffff; d1 += c;
    c = <u32>(d1 >> 26); h1 = <u32>d1 & 0x3ffffff; d2 += c;
    c = <u32>(d2 >> 26); h2 = <u32>d2 & 0x3ffffff; d3 += c;
    c = <u32>(d3 >> 26); h3 = <u32>d3 & 0x3ffffff; d4 += c;
    c = <u32>(d4 >> 26); h4 = <u32>d4 & 0x3ffffff; h0 += c * 5;
    c = h0 >> 26; h0 &= 0x3ffffff; h1 += c;
  }

  while (rem >= 16) {
    const t0: u32 = load<u32>(m, 0), t1: u32 = load<u32>(m, 4);
    const t2: u32 = load<u32>(m, 8), t3: u32 = load<u32>(m, 12);
    h0 += t0 & 0x3ffffff;
    h1 += ((t0 >> 26) | (t1 << 6)) & 0x3ffffff;
    h2 += ((t1 >> 20) | (t2 << 12)) & 0x3ffffff;
    h3 += ((t2 >> 14) | (t3 << 18)) & 0x3ffffff;
    h4 += (t3 >> 8) + (1 << 24);
    polyMulLimbs(h0, h1, h2, h3, h4, r0, r1, r2, r3, r4, s1, s2, s3, s4);
    h0 = ml0; h1 = ml1; h2 = ml2; h3 = ml3; h4 = ml4;
    m += 16; rem -= 16;
  }
  if (rem != 0) {
    v128.store(PAD_BLK_OFF, i32x4(0, 0, 0, 0));
    for (let i: u32 = 0; i < rem; i++) store<u8>(PAD_BLK_OFF + <usize>i, load<u8>(m + <usize>i));
    const t0: u32 = load<u32>(PAD_BLK_OFF, 0), t1: u32 = load<u32>(PAD_BLK_OFF, 4);
    const t2: u32 = load<u32>(PAD_BLK_OFF, 8), t3: u32 = load<u32>(PAD_BLK_OFF, 12);
    h0 += t0 & 0x3ffffff;
    h1 += ((t0 >> 26) | (t1 << 6)) & 0x3ffffff;
    h2 += ((t1 >> 20) | (t2 << 12)) & 0x3ffffff;
    h3 += ((t2 >> 14) | (t3 << 18)) & 0x3ffffff;
    h4 += (t3 >> 8) + (1 << 24);
    polyMulLimbs(h0, h1, h2, h3, h4, r0, r1, r2, r3, r4, s1, s2, s3, s4);
    h0 = ml0; h1 = ml1; h2 = ml2; h3 = ml3; h4 = ml4;
  }

  // Final lengths block: (u64)aadLen || (u64)len
  h0 += aadLen & 0x3ffffff;
  h1 += (aadLen >> 26) & 0x3ffffff;
  h2 += (len << 12) & 0x3ffffff;
  h3 += (len >> 14) & 0x3ffffff;
  h4 += 1 << 24;
  polyMulLimbs(h0, h1, h2, h3, h4, r0, r1, r2, r3, r4, s1, s2, s3, s4);
  h0 = ml0; h1 = ml1; h2 = ml2; h3 = ml3; h4 = ml4;

  let c: u32 = h1 >> 26; h1 &= 0x3ffffff; h2 += c;
  c = h2 >> 26; h2 &= 0x3ffffff; h3 += c;
  c = h3 >> 26; h3 &= 0x3ffffff; h4 += c;
  c = h4 >> 26; h4 &= 0x3ffffff; h0 += c * 5;
  c = h0 >> 26; h0 &= 0x3ffffff; h1 += c;

  let g0: u32 = h0 + 5; c = g0 >> 26; g0 &= 0x3ffffff;
  let g1: u32 = h1 + c; c = g1 >> 26; g1 &= 0x3ffffff;
  let g2: u32 = h2 + c; c = g2 >> 26; g2 &= 0x3ffffff;
  let g3: u32 = h3 + c; c = g3 >> 26; g3 &= 0x3ffffff;
  const g4: u32 = h4 + c - (1 << 26);

  const mask: u32 = (g4 >> 31) - 1;
  const nmask: u32 = ~mask;
  h0 = (h0 & nmask) | (g0 & mask);
  h1 = (h1 & nmask) | (g1 & mask);
  h2 = (h2 & nmask) | (g2 & mask);
  h3 = (h3 & nmask) | (g3 & mask);
  h4 = (h4 & nmask) | (g4 & mask);

  const f0: u64 = <u64>(h0 | (h1 << 26)) + <u64>pad0;
  const f1: u64 = <u64>((h1 >> 6) | (h2 << 20)) + <u64>pad1 + (f0 >> 32);
  const f2: u64 = <u64>((h2 >> 12) | (h3 << 14)) + <u64>pad2 + (f1 >> 32);
  const f3: u64 = <u64>((h3 >> 18) | (h4 << 8)) + <u64>pad3 + (f2 >> 32);
  store<u32>(tag, <u32>f0, 0);
  store<u32>(tag, <u32>f1, 4);
  store<u32>(tag, <u32>f2, 8);
  store<u32>(tag, <u32>f3, 12);
}

export function seal(
  key: usize,
  nonce: usize,
  aad: usize,
  aadLen: u32,
  plain: usize,
  len: u32,
  out: usize,
  tag: usize,
): i32 {
  streamXorSimd(key, nonce, plain, len, out);
  aeadTagSimd(key, nonce, aad, aadLen, out, len, tag);
  return <i32>len;
}

export function open(
  key: usize,
  nonce: usize,
  aad: usize,
  aadLen: u32,
  ct: usize,
  len: u32,
  tag: usize,
  out: usize,
): i32 {
  aeadTagSimd(key, nonce, aad, aadLen, ct, len, EXPECTED_OFF);
  const diff: v128 = v128.xor(v128.load(EXPECTED_OFF), v128.load(tag));
  if (v128.any_true(diff)) return -1;
  streamXorSimd(key, nonce, ct, len, out);
  return <i32>len;
}

export function scratch_end(): u32 {
  return <u32>SCRATCH_END;
}
