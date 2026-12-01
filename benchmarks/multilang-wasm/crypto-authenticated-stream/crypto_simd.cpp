#include <stdint.h>
#include <wasm_simd128.h>

// Track B C++ SIMD128 ChaCha20-Poly1305 AEAD (bit-identical to Track A crypto.cpp / RFC 8439).
// - 4-block parallel i32x4 SIMD128 ChaCha20 (256B/iter) with byte-shuffle rotl16/rotl8
//   and direct 4x4 transpose-XOR without intermediate stack buffers.
// - Fast register-kept scalar ChaCha20 for single blocks (Poly1305 key derivation & tails < 256B).
// - 4-block parallel SIMD128 Poly1305 using u64x2.extmul_low/high_u32x4 with pure SIMD carry propagation.

namespace {

using u8 = uint8_t;
using u32 = uint32_t;
using u64 = uint64_t;

inline u32 load32_le(const u8* p) {
  u32 v;
  __builtin_memcpy(&v, p, 4);
  return v;
}

inline void store32_le(u8* p, u32 v) {
  __builtin_memcpy(p, &v, 4);
}

inline u32 rotl32(u32 x, u32 n) { return (x << n) | (x >> (32u - n)); }

#define QR_S(a, b, c, d) do { \
  a += b; d = rotl32(d ^ a, 16u); c += d; b = rotl32(b ^ c, 12u); \
  a += b; d = rotl32(d ^ a,  8u); c += d; b = rotl32(b ^ c,  7u); \
} while (0)

inline v128_t rotl16_v(v128_t x) {
  return wasm_i8x16_shuffle(x, x, 2, 3, 0, 1, 6, 7, 4, 5, 10, 11, 8, 9, 14, 15, 12, 13);
}
inline v128_t rotl8_v(v128_t x) {
  return wasm_i8x16_shuffle(x, x, 3, 0, 1, 2, 7, 4, 5, 6, 11, 8, 9, 10, 15, 12, 13, 14);
}
inline v128_t rotl12_v(v128_t x) {
  return wasm_v128_or(wasm_i32x4_shl(x, 12), wasm_u32x4_shr(x, 20));
}
inline v128_t rotl7_v(v128_t x) {
  return wasm_v128_or(wasm_i32x4_shl(x, 7), wasm_u32x4_shr(x, 25));
}

#define QR_V(a, b, c, d) do { \
  a = wasm_i32x4_add(a, b); d = rotl16_v(wasm_v128_xor(d, a)); \
  c = wasm_i32x4_add(c, d); b = rotl12_v(wasm_v128_xor(b, c)); \
  a = wasm_i32x4_add(a, b); d = rotl8_v(wasm_v128_xor(d, a)); \
  c = wasm_i32x4_add(c, d); b = rotl7_v(wasm_v128_xor(b, c)); \
} while (0)

inline void chacha_poly_key_scalar(
    const u8* __restrict key, const u8* __restrict nonce, u32 out8[8]) {
  const u32 i0 = 0x61707865u, i1 = 0x3320646eu, i2 = 0x79622d32u, i3 = 0x6b206574u;
  const u32 i4 = load32_le(key),      i5 = load32_le(key + 4);
  const u32 i6 = load32_le(key + 8),  i7 = load32_le(key + 12);
  const u32 i8 = load32_le(key + 16), i9 = load32_le(key + 20);
  const u32 i10 = load32_le(key + 24), i11 = load32_le(key + 28);
  const u32 i12 = 0u;
  const u32 i13 = load32_le(nonce), i14 = load32_le(nonce + 4), i15 = load32_le(nonce + 8);
  u32 x0 = i0, x1 = i1, x2 = i2, x3 = i3;
  u32 x4 = i4, x5 = i5, x6 = i6, x7 = i7;
  u32 x8 = i8, x9 = i9, x10 = i10, x11 = i11;
  u32 x12 = i12, x13 = i13, x14 = i14, x15 = i15;
  for (int r = 0; r < 10; r++) {
    QR_S(x0, x4, x8, x12);  QR_S(x1, x5, x9, x13);
    QR_S(x2, x6, x10, x14); QR_S(x3, x7, x11, x15);
    QR_S(x0, x5, x10, x15); QR_S(x1, x6, x11, x12);
    QR_S(x2, x7, x8, x13);  QR_S(x3, x4, x9, x14);
  }
  out8[0] = x0 + i0; out8[1] = x1 + i1; out8[2] = x2 + i2; out8[3] = x3 + i3;
  out8[4] = x4 + i4; out8[5] = x5 + i5; out8[6] = x6 + i6; out8[7] = x7 + i7;
}

inline void chacha_block_scalar(
    u32 k0, u32 k1, u32 k2, u32 k3, u32 k4, u32 k5, u32 k6, u32 k7,
    u32 counter, u32 n0, u32 n1, u32 n2, u32 out[16]) {
  const u32 i0 = 0x61707865u, i1 = 0x3320646eu, i2 = 0x79622d32u, i3 = 0x6b206574u;
  u32 x0 = i0, x1 = i1, x2 = i2, x3 = i3;
  u32 x4 = k0, x5 = k1, x6 = k2, x7 = k3;
  u32 x8 = k4, x9 = k5, x10 = k6, x11 = k7;
  u32 x12 = counter, x13 = n0, x14 = n1, x15 = n2;
  for (int r = 0; r < 10; r++) {
    QR_S(x0, x4, x8, x12);  QR_S(x1, x5, x9, x13);
    QR_S(x2, x6, x10, x14); QR_S(x3, x7, x11, x15);
    QR_S(x0, x5, x10, x15); QR_S(x1, x6, x11, x12);
    QR_S(x2, x7, x8, x13);  QR_S(x3, x4, x9, x14);
  }
  out[0] = x0 + i0; out[1] = x1 + i1; out[2] = x2 + i2; out[3] = x3 + i3;
  out[4] = x4 + k0; out[5] = x5 + k1; out[6] = x6 + k2; out[7] = x7 + k3;
  out[8] = x8 + k4; out[9] = x9 + k5; out[10] = x10 + k6; out[11] = x11 + k7;
  out[12] = x12 + counter; out[13] = x13 + n0; out[14] = x14 + n1; out[15] = x15 + n2;
}

#define TRANSPOSE4_XOR(a, b, c, d, src, dst, blk_off) do { \
  v128_t t0 = wasm_i32x4_shuffle(a, b, 0, 4, 1, 5); \
  v128_t t1 = wasm_i32x4_shuffle(c, d, 0, 4, 1, 5); \
  v128_t t2 = wasm_i32x4_shuffle(a, b, 2, 6, 3, 7); \
  v128_t t3 = wasm_i32x4_shuffle(c, d, 2, 6, 3, 7); \
  v128_t q0 = wasm_i64x2_shuffle(t0, t1, 0, 2); \
  v128_t q1 = wasm_i64x2_shuffle(t0, t1, 1, 3); \
  v128_t q2 = wasm_i64x2_shuffle(t2, t3, 0, 2); \
  v128_t q3 = wasm_i64x2_shuffle(t2, t3, 1, 3); \
  wasm_v128_store((dst) + 0   + (blk_off), wasm_v128_xor(wasm_v128_load((src) + 0   + (blk_off)), q0)); \
  wasm_v128_store((dst) + 64  + (blk_off), wasm_v128_xor(wasm_v128_load((src) + 64  + (blk_off)), q1)); \
  wasm_v128_store((dst) + 128 + (blk_off), wasm_v128_xor(wasm_v128_load((src) + 128 + (blk_off)), q2)); \
  wasm_v128_store((dst) + 192 + (blk_off), wasm_v128_xor(wasm_v128_load((src) + 192 + (blk_off)), q3)); \
} while (0)

void stream_xor_simd(
    const u8* __restrict key,
    const u8* __restrict nonce,
    const u8* __restrict in,
    u32 len,
    u8* __restrict out) {
  if (len == 0u) return;
  const u32 k0 = load32_le(key),      k1 = load32_le(key + 4);
  const u32 k2 = load32_le(key + 8),  k3 = load32_le(key + 12);
  const u32 k4 = load32_le(key + 16), k5 = load32_le(key + 20);
  const u32 k6 = load32_le(key + 24), k7 = load32_le(key + 28);
  const u32 n0 = load32_le(nonce), n1 = load32_le(nonce + 4), n2 = load32_le(nonce + 8);
  u32 counter = 1u;
  u32 off = 0u;

  if (len >= 256u) {
    const v128_t c0 = wasm_i32x4_splat(0x61707865);
    const v128_t c1 = wasm_i32x4_splat(0x3320646e);
    const v128_t c2 = wasm_i32x4_splat(0x79622d32);
    const v128_t c3 = wasm_i32x4_splat(0x6b206574);
    const v128_t c4 = wasm_i32x4_splat(static_cast<int32_t>(k0)), c5 = wasm_i32x4_splat(static_cast<int32_t>(k1));
    const v128_t c6 = wasm_i32x4_splat(static_cast<int32_t>(k2)), c7 = wasm_i32x4_splat(static_cast<int32_t>(k3));
    const v128_t c8 = wasm_i32x4_splat(static_cast<int32_t>(k4)), c9 = wasm_i32x4_splat(static_cast<int32_t>(k5));
    const v128_t c10 = wasm_i32x4_splat(static_cast<int32_t>(k6)), c11 = wasm_i32x4_splat(static_cast<int32_t>(k7));
    const v128_t c13 = wasm_i32x4_splat(static_cast<int32_t>(n0));
    const v128_t c14 = wasm_i32x4_splat(static_cast<int32_t>(n1));
    const v128_t c15 = wasm_i32x4_splat(static_cast<int32_t>(n2));
    const v128_t v_four = wasm_i32x4_splat(4);
    v128_t c12 = wasm_i32x4_const(1, 2, 3, 4);

    while (off + 256u <= len) {
      v128_t x0 = c0, x1 = c1, x2 = c2, x3 = c3;
      v128_t x4 = c4, x5 = c5, x6 = c6, x7 = c7;
      v128_t x8 = c8, x9 = c9, x10 = c10, x11 = c11;
      v128_t x12 = c12, x13 = c13, x14 = c14, x15 = c15;

      #pragma clang loop unroll(disable)
      for (int round = 0; round < 10; round++) {
        QR_V(x0, x4, x8, x12);  QR_V(x1, x5, x9, x13);
        QR_V(x2, x6, x10, x14); QR_V(x3, x7, x11, x15);
        QR_V(x0, x5, x10, x15); QR_V(x1, x6, x11, x12);
        QR_V(x2, x7, x8, x13);  QR_V(x3, x4, x9, x14);
      }

      x0 = wasm_i32x4_add(x0, c0);   x1 = wasm_i32x4_add(x1, c1);
      x2 = wasm_i32x4_add(x2, c2);   x3 = wasm_i32x4_add(x3, c3);
      x4 = wasm_i32x4_add(x4, c4);   x5 = wasm_i32x4_add(x5, c5);
      x6 = wasm_i32x4_add(x6, c6);   x7 = wasm_i32x4_add(x7, c7);
      x8 = wasm_i32x4_add(x8, c8);   x9 = wasm_i32x4_add(x9, c9);
      x10 = wasm_i32x4_add(x10, c10); x11 = wasm_i32x4_add(x11, c11);
      x12 = wasm_i32x4_add(x12, c12); x13 = wasm_i32x4_add(x13, c13);
      x14 = wasm_i32x4_add(x14, c14); x15 = wasm_i32x4_add(x15, c15);

      const u8* src = in + off;
      u8* dst = out + off;
      TRANSPOSE4_XOR(x0, x1, x2, x3, src, dst, 0);
      TRANSPOSE4_XOR(x4, x5, x6, x7, src, dst, 16);
      TRANSPOSE4_XOR(x8, x9, x10, x11, src, dst, 32);
      TRANSPOSE4_XOR(x12, x13, x14, x15, src, dst, 48);

      c12 = wasm_i32x4_add(c12, v_four);
      counter += 4u;
      off += 256u;
    }
  }

  u32 blk[16];
  while (off + 64u <= len) {
    chacha_block_scalar(k0, k1, k2, k3, k4, k5, k6, k7, counter, n0, n1, n2, blk);
    const auto* bs = reinterpret_cast<const u8*>(blk);
    wasm_v128_store(out + off,      wasm_v128_xor(wasm_v128_load(in + off),      wasm_v128_load(bs)));
    wasm_v128_store(out + off + 16, wasm_v128_xor(wasm_v128_load(in + off + 16), wasm_v128_load(bs + 16)));
    wasm_v128_store(out + off + 32, wasm_v128_xor(wasm_v128_load(in + off + 32), wasm_v128_load(bs + 32)));
    wasm_v128_store(out + off + 48, wasm_v128_xor(wasm_v128_load(in + off + 48), wasm_v128_load(bs + 48)));
    counter += 1u;
    off += 64u;
  }
  if (off < len) {
    chacha_block_scalar(k0, k1, k2, k3, k4, k5, k6, k7, counter, n0, n1, n2, blk);
    const auto* bs = reinterpret_cast<const u8*>(blk);
    const u32 rem = len - off;
    u32 i = 0u;
    for (; i + 16u <= rem; i += 16u) {
      wasm_v128_store(out + off + i, wasm_v128_xor(wasm_v128_load(in + off + i), wasm_v128_load(bs + i)));
    }
    for (; i < rem; i++) out[off + i] = in[off + i] ^ bs[i];
  }
}

struct Limbs5 { u32 l0, l1, l2, l3, l4; };

inline Limbs5 poly_mul_limbs(Limbs5 a, Limbs5 r, u32 s1, u32 s2, u32 s3, u32 s4) {
  u64 d0 = static_cast<u64>(a.l0)*r.l0 + static_cast<u64>(a.l1)*s4 + static_cast<u64>(a.l2)*s3 + static_cast<u64>(a.l3)*s2 + static_cast<u64>(a.l4)*s1;
  u64 d1 = static_cast<u64>(a.l0)*r.l1 + static_cast<u64>(a.l1)*r.l0 + static_cast<u64>(a.l2)*s4 + static_cast<u64>(a.l3)*s3 + static_cast<u64>(a.l4)*s2;
  u64 d2 = static_cast<u64>(a.l0)*r.l2 + static_cast<u64>(a.l1)*r.l1 + static_cast<u64>(a.l2)*r.l0 + static_cast<u64>(a.l3)*s4 + static_cast<u64>(a.l4)*s3;
  u64 d3 = static_cast<u64>(a.l0)*r.l3 + static_cast<u64>(a.l1)*r.l2 + static_cast<u64>(a.l2)*r.l1 + static_cast<u64>(a.l3)*r.l0 + static_cast<u64>(a.l4)*s4;
  u64 d4 = static_cast<u64>(a.l0)*r.l4 + static_cast<u64>(a.l1)*r.l3 + static_cast<u64>(a.l2)*r.l2 + static_cast<u64>(a.l3)*r.l1 + static_cast<u64>(a.l4)*r.l0;
  u32 c = static_cast<u32>(d0 >> 26); u32 h0 = static_cast<u32>(d0) & 0x3ffffffu; d1 += c;
  c = static_cast<u32>(d1 >> 26); u32 h1 = static_cast<u32>(d1) & 0x3ffffffu; d2 += c;
  c = static_cast<u32>(d2 >> 26); u32 h2 = static_cast<u32>(d2) & 0x3ffffffu; d3 += c;
  c = static_cast<u32>(d3 >> 26); u32 h3 = static_cast<u32>(d3) & 0x3ffffffu; d4 += c;
  c = static_cast<u32>(d4 >> 26); u32 h4 = static_cast<u32>(d4) & 0x3ffffffu; h0 += c * 5u;
  c = h0 >> 26; h0 &= 0x3ffffffu; h1 += c;
  return Limbs5{h0, h1, h2, h3, h4};
}

inline u64 hsum_u64x2(v128_t a, v128_t b) {
  v128_t s = wasm_i64x2_add(a, b);
  return static_cast<u64>(wasm_i64x2_extract_lane(s, 0)) + static_cast<u64>(wasm_i64x2_extract_lane(s, 1));
}

#define POLY_STEP(t0, t1, t2, t3, hibit) do { \
  h0 += (t0) & 0x3ffffffu; \
  h1 += (((t0) >> 26) | ((t1) << 6)) & 0x3ffffffu; \
  h2 += (((t1) >> 20) | ((t2) << 12)) & 0x3ffffffu; \
  h3 += (((t2) >> 14) | ((t3) << 18)) & 0x3ffffffu; \
  h4 += ((t3) >> 8) + (hibit); \
  u64 d0 = static_cast<u64>(h0)*r0 + static_cast<u64>(h1)*s4 + static_cast<u64>(h2)*s3 + static_cast<u64>(h3)*s2 + static_cast<u64>(h4)*s1; \
  u64 d1 = static_cast<u64>(h0)*r1 + static_cast<u64>(h1)*r0 + static_cast<u64>(h2)*s4 + static_cast<u64>(h3)*s3 + static_cast<u64>(h4)*s2; \
  u64 d2 = static_cast<u64>(h0)*r2 + static_cast<u64>(h1)*r1 + static_cast<u64>(h2)*r0 + static_cast<u64>(h3)*s4 + static_cast<u64>(h4)*s3; \
  u64 d3 = static_cast<u64>(h0)*r3 + static_cast<u64>(h1)*r2 + static_cast<u64>(h2)*r1 + static_cast<u64>(h3)*r0 + static_cast<u64>(h4)*s4; \
  u64 d4 = static_cast<u64>(h0)*r4 + static_cast<u64>(h1)*r3 + static_cast<u64>(h2)*r2 + static_cast<u64>(h3)*r1 + static_cast<u64>(h4)*r0; \
  u32 c = static_cast<u32>(d0 >> 26); h0 = static_cast<u32>(d0) & 0x3ffffffu; d1 += c; \
  c = static_cast<u32>(d1 >> 26); h1 = static_cast<u32>(d1) & 0x3ffffffu; d2 += c; \
  c = static_cast<u32>(d2 >> 26); h2 = static_cast<u32>(d2) & 0x3ffffffu; d3 += c; \
  c = static_cast<u32>(d3 >> 26); h3 = static_cast<u32>(d3) & 0x3ffffffu; d4 += c; \
  c = static_cast<u32>(d4 >> 26); h4 = static_cast<u32>(d4) & 0x3ffffffu; h0 += c * 5u; \
  c = h0 >> 26; h0 &= 0x3ffffffu; h1 += c; \
} while (0)

inline v128_t keep_v(v128_t v) {
  __asm__("" : "+r"(v));
  return v;
}
inline v128_t extmul_lo(v128_t a, v128_t b) {
  return wasm_u64x2_extmul_low_u32x4(keep_v(a), keep_v(b));
}
inline v128_t extmul_hi(v128_t a, v128_t b) {
  return wasm_u64x2_extmul_high_u32x4(keep_v(a), keep_v(b));
}

#define EXTMUL_SUM5(a0,b0, a1,b1, a2,b2, a3,b3, a4,b4) \
  hsum_u64x2( \
    wasm_i64x2_add( \
      wasm_i64x2_add(extmul_lo(a0,b0), extmul_lo(a1,b1)), \
      wasm_i64x2_add(extmul_lo(a2,b2), wasm_i64x2_add(extmul_lo(a3,b3), extmul_lo(a4,b4))) \
    ), \
    wasm_i64x2_add( \
      wasm_i64x2_add(extmul_hi(a0,b0), extmul_hi(a1,b1)), \
      wasm_i64x2_add(extmul_hi(a2,b2), wasm_i64x2_add(extmul_hi(a3,b3), extmul_hi(a4,b4))) \
    ) \
  )

#define EXTMUL5_VEC(lo_out, hi_out, a0,b0, a1,b1, a2,b2, a3,b3, a4,b4) do { \
  (lo_out) = wasm_i64x2_add( \
    wasm_i64x2_add(extmul_lo(a0,b0), extmul_lo(a1,b1)), \
    wasm_i64x2_add(extmul_lo(a2,b2), wasm_i64x2_add(extmul_lo(a3,b3), extmul_lo(a4,b4)))); \
  (hi_out) = wasm_i64x2_add( \
    wasm_i64x2_add(extmul_hi(a0,b0), extmul_hi(a1,b1)), \
    wasm_i64x2_add(extmul_hi(a2,b2), wasm_i64x2_add(extmul_hi(a3,b3), extmul_hi(a4,b4)))); \
} while (0)

#define LOAD4_POLY_BLOCKS(ptr, a0, a1, a2, a3, a4) do { \
  const v128_t _b0 = wasm_v128_load((ptr)); \
  const v128_t _b1 = wasm_v128_load((ptr) + 16); \
  const v128_t _b2 = wasm_v128_load((ptr) + 32); \
  const v128_t _b3 = wasm_v128_load((ptr) + 48); \
  const v128_t _u0 = wasm_i32x4_shuffle(_b0, _b1, 0, 4, 1, 5); \
  const v128_t _u1 = wasm_i32x4_shuffle(_b2, _b3, 0, 4, 1, 5); \
  const v128_t _u2 = wasm_i32x4_shuffle(_b0, _b1, 2, 6, 3, 7); \
  const v128_t _u3 = wasm_i32x4_shuffle(_b2, _b3, 2, 6, 3, 7); \
  const v128_t _t0 = wasm_i64x2_shuffle(_u0, _u1, 0, 2); \
  const v128_t _t1 = wasm_i64x2_shuffle(_u0, _u1, 1, 3); \
  const v128_t _t2 = wasm_i64x2_shuffle(_u2, _u3, 0, 2); \
  const v128_t _t3 = wasm_i64x2_shuffle(_u2, _u3, 1, 3); \
  (a0) = wasm_v128_and(_t0, vmask26); \
  (a1) = wasm_v128_and(wasm_v128_or(wasm_u32x4_shr(_t0, 26), wasm_i32x4_shl(_t1, 6)), vmask26); \
  (a2) = wasm_v128_and(wasm_v128_or(wasm_u32x4_shr(_t1, 20), wasm_i32x4_shl(_t2, 12)), vmask26); \
  (a3) = wasm_v128_and(wasm_v128_or(wasm_u32x4_shr(_t2, 14), wasm_i32x4_shl(_t3, 18)), vmask26); \
  (a4) = wasm_i32x4_add(wasm_u32x4_shr(_t3, 8), vhibit); \
} while (0)

void aead_tag_simd(
    const u8* __restrict key,
    const u8* __restrict nonce,
    const u8* __restrict aad,
    u32 aad_len,
    const u8* __restrict ct,
    u32 len,
    u8* __restrict tag) {
  u32 pk[8];
  chacha_poly_key_scalar(key, nonce, pk);
  const u32 kt0 = pk[0], kt1 = pk[1], kt2 = pk[2], kt3 = pk[3];
  const u32 pad0 = pk[4], pad1 = pk[5], pad2 = pk[6], pad3 = pk[7];

  const u32 r0 = kt0 & 0x3ffffffu;
  const u32 r1 = ((kt0 >> 26) | (kt1 << 6)) & 0x3ffff03u;
  const u32 r2 = ((kt1 >> 20) | (kt2 << 12)) & 0x3ffc0ffu;
  const u32 r3 = ((kt2 >> 14) | (kt3 << 18)) & 0x3f03fffu;
  const u32 r4 = (kt3 >> 8) & 0x00fffffu;
  const u32 s1 = r1 * 5u, s2 = r2 * 5u, s3 = r3 * 5u, s4 = r4 * 5u;

  u32 h0 = 0u, h1 = 0u, h2 = 0u, h3 = 0u, h4 = 0u;

  const u8* m = aad;
  u32 rem = aad_len;
  while (rem >= 16u) {
    POLY_STEP(load32_le(m), load32_le(m + 4), load32_le(m + 8), load32_le(m + 12), 1u << 24);
    m += 16; rem -= 16u;
  }
  if (rem) {
    u8 blk[16];
    wasm_v128_store(blk, wasm_i32x4_const(0, 0, 0, 0));
    for (u32 i = 0u; i < rem; i++) blk[i] = m[i];
    POLY_STEP(load32_le(blk), load32_le(blk + 4), load32_le(blk + 8), load32_le(blk + 12), 1u << 24);
  }

  m = ct;
  rem = len;
  if (rem >= 128u) {
    const Limbs5 p1 = {r0, r1, r2, r3, r4};
    const Limbs5 p2 = poly_mul_limbs(p1, p1, s1, s2, s3, s4);
    const Limbs5 p3 = poly_mul_limbs(p2, p1, s1, s2, s3, s4);
    const Limbs5 p4 = poly_mul_limbs(p3, p1, s1, s2, s3, s4);

    const v128_t vr4_0 = wasm_i32x4_splat(static_cast<int32_t>(p4.l0));
    const v128_t vr4_1 = wasm_i32x4_splat(static_cast<int32_t>(p4.l1));
    const v128_t vr4_2 = wasm_i32x4_splat(static_cast<int32_t>(p4.l2));
    const v128_t vr4_3 = wasm_i32x4_splat(static_cast<int32_t>(p4.l3));
    const v128_t vr4_4 = wasm_i32x4_splat(static_cast<int32_t>(p4.l4));
    const v128_t vs4_1 = wasm_i32x4_splat(static_cast<int32_t>(p4.l1 * 5u));
    const v128_t vs4_2 = wasm_i32x4_splat(static_cast<int32_t>(p4.l2 * 5u));
    const v128_t vs4_3 = wasm_i32x4_splat(static_cast<int32_t>(p4.l3 * 5u));
    const v128_t vs4_4 = wasm_i32x4_splat(static_cast<int32_t>(p4.l4 * 5u));

    const v128_t vmask26 = wasm_i32x4_splat(0x3ffffff);
    const v128_t vmask26_64 = wasm_i64x2_splat(0x3ffffffLL);
    const v128_t vhibit = wasm_i32x4_splat(1 << 24);
    const v128_t vfive = wasm_i32x4_splat(5);

    v128_t vh0, vh1, vh2, vh3, vh4;
    LOAD4_POLY_BLOCKS(m, vh0, vh1, vh2, vh3, vh4);
    vh0 = wasm_i32x4_add(vh0, wasm_i32x4_make(static_cast<int32_t>(h0), 0, 0, 0));
    vh1 = wasm_i32x4_add(vh1, wasm_i32x4_make(static_cast<int32_t>(h1), 0, 0, 0));
    vh2 = wasm_i32x4_add(vh2, wasm_i32x4_make(static_cast<int32_t>(h2), 0, 0, 0));
    vh3 = wasm_i32x4_add(vh3, wasm_i32x4_make(static_cast<int32_t>(h3), 0, 0, 0));
    vh4 = wasm_i32x4_add(vh4, wasm_i32x4_make(static_cast<int32_t>(h4), 0, 0, 0));
    m += 64; rem -= 64u;

    while (rem >= 64u) {
      v128_t m0, m1, m2, m3, m4;
      LOAD4_POLY_BLOCKS(m, m0, m1, m2, m3, m4);

      v128_t d0l, d0h, d1l, d1h, d2l, d2h, d3l, d3h, d4l, d4h;
      EXTMUL5_VEC(d0l, d0h, vh0,vr4_0, vh1,vs4_4, vh2,vs4_3, vh3,vs4_2, vh4,vs4_1);
      EXTMUL5_VEC(d1l, d1h, vh0,vr4_1, vh1,vr4_0, vh2,vs4_4, vh3,vs4_3, vh4,vs4_2);
      EXTMUL5_VEC(d2l, d2h, vh0,vr4_2, vh1,vr4_1, vh2,vr4_0, vh3,vs4_4, vh4,vs4_3);
      EXTMUL5_VEC(d3l, d3h, vh0,vr4_3, vh1,vr4_2, vh2,vr4_1, vh3,vr4_0, vh4,vs4_4);
      EXTMUL5_VEC(d4l, d4h, vh0,vr4_4, vh1,vr4_3, vh2,vr4_2, vh3,vr4_1, vh4,vr4_0);

      v128_t cl, ch;
      cl = wasm_u64x2_shr(d0l, 26); ch = wasm_u64x2_shr(d0h, 26);
      d0l = wasm_v128_and(d0l, vmask26_64); d0h = wasm_v128_and(d0h, vmask26_64);
      d1l = wasm_i64x2_add(d1l, cl); d1h = wasm_i64x2_add(d1h, ch);

      cl = wasm_u64x2_shr(d1l, 26); ch = wasm_u64x2_shr(d1h, 26);
      d1l = wasm_v128_and(d1l, vmask26_64); d1h = wasm_v128_and(d1h, vmask26_64);
      d2l = wasm_i64x2_add(d2l, cl); d2h = wasm_i64x2_add(d2h, ch);

      cl = wasm_u64x2_shr(d2l, 26); ch = wasm_u64x2_shr(d2h, 26);
      d2l = wasm_v128_and(d2l, vmask26_64); d2h = wasm_v128_and(d2h, vmask26_64);
      d3l = wasm_i64x2_add(d3l, cl); d3h = wasm_i64x2_add(d3h, ch);

      cl = wasm_u64x2_shr(d3l, 26); ch = wasm_u64x2_shr(d3h, 26);
      d3l = wasm_v128_and(d3l, vmask26_64); d3h = wasm_v128_and(d3h, vmask26_64);
      d4l = wasm_i64x2_add(d4l, cl); d4h = wasm_i64x2_add(d4h, ch);

      cl = wasm_u64x2_shr(d4l, 26); ch = wasm_u64x2_shr(d4h, 26);
      d4l = wasm_v128_and(d4l, vmask26_64); d4h = wasm_v128_and(d4h, vmask26_64);

      const v128_t c4 = wasm_i32x4_shuffle(cl, ch, 0, 2, 4, 6);
      vh0 = wasm_i32x4_add(wasm_i32x4_shuffle(d0l, d0h, 0, 2, 4, 6), wasm_i32x4_mul(c4, vfive));
      const v128_t c0 = wasm_u32x4_shr(vh0, 26);
      vh0 = wasm_i32x4_add(wasm_v128_and(vh0, vmask26), m0);
      vh1 = wasm_i32x4_add(wasm_i32x4_add(wasm_i32x4_shuffle(d1l, d1h, 0, 2, 4, 6), c0), m1);
      vh2 = wasm_i32x4_add(wasm_i32x4_shuffle(d2l, d2h, 0, 2, 4, 6), m2);
      vh3 = wasm_i32x4_add(wasm_i32x4_shuffle(d3l, d3h, 0, 2, 4, 6), m3);
      vh4 = wasm_i32x4_add(wasm_i32x4_shuffle(d4l, d4h, 0, 2, 4, 6), m4);

      m += 64; rem -= 64u;
    }

    const v128_t vr0 = wasm_i32x4_make(static_cast<int32_t>(p4.l0), static_cast<int32_t>(p3.l0), static_cast<int32_t>(p2.l0), static_cast<int32_t>(p1.l0));
    const v128_t vr1 = wasm_i32x4_make(static_cast<int32_t>(p4.l1), static_cast<int32_t>(p3.l1), static_cast<int32_t>(p2.l1), static_cast<int32_t>(p1.l1));
    const v128_t vr2 = wasm_i32x4_make(static_cast<int32_t>(p4.l2), static_cast<int32_t>(p3.l2), static_cast<int32_t>(p2.l2), static_cast<int32_t>(p1.l2));
    const v128_t vr3 = wasm_i32x4_make(static_cast<int32_t>(p4.l3), static_cast<int32_t>(p3.l3), static_cast<int32_t>(p2.l3), static_cast<int32_t>(p1.l3));
    const v128_t vr4 = wasm_i32x4_make(static_cast<int32_t>(p4.l4), static_cast<int32_t>(p3.l4), static_cast<int32_t>(p2.l4), static_cast<int32_t>(p1.l4));
    const v128_t vs1 = wasm_i32x4_mul(vr1, vfive);
    const v128_t vs2 = wasm_i32x4_mul(vr2, vfive);
    const v128_t vs3 = wasm_i32x4_mul(vr3, vfive);
    const v128_t vs4 = wasm_i32x4_mul(vr4, vfive);

    u64 d0 = EXTMUL_SUM5(vh0,vr0, vh1,vs4, vh2,vs3, vh3,vs2, vh4,vs1);
    u64 d1 = EXTMUL_SUM5(vh0,vr1, vh1,vr0, vh2,vs4, vh3,vs3, vh4,vs2);
    u64 d2 = EXTMUL_SUM5(vh0,vr2, vh1,vr1, vh2,vr0, vh3,vs4, vh4,vs3);
    u64 d3 = EXTMUL_SUM5(vh0,vr3, vh1,vr2, vh2,vr1, vh3,vr0, vh4,vs4);
    u64 d4 = EXTMUL_SUM5(vh0,vr4, vh1,vr3, vh2,vr2, vh3,vr1, vh4,vr0);

    u32 c = static_cast<u32>(d0 >> 26); h0 = static_cast<u32>(d0) & 0x3ffffffu; d1 += c;
    c = static_cast<u32>(d1 >> 26); h1 = static_cast<u32>(d1) & 0x3ffffffu; d2 += c;
    c = static_cast<u32>(d2 >> 26); h2 = static_cast<u32>(d2) & 0x3ffffffu; d3 += c;
    c = static_cast<u32>(d3 >> 26); h3 = static_cast<u32>(d3) & 0x3ffffffu; d4 += c;
    c = static_cast<u32>(d4 >> 26); h4 = static_cast<u32>(d4) & 0x3ffffffu; h0 += c * 5u;
    c = h0 >> 26; h0 &= 0x3ffffffu; h1 += c;
  }
  while (rem >= 16u) {
    POLY_STEP(load32_le(m), load32_le(m + 4), load32_le(m + 8), load32_le(m + 12), 1u << 24);
    m += 16; rem -= 16u;
  }
  if (rem) {
    u8 blk[16];
    wasm_v128_store(blk, wasm_i32x4_const(0, 0, 0, 0));
    for (u32 i = 0u; i < rem; i++) blk[i] = m[i];
    POLY_STEP(load32_le(blk), load32_le(blk + 4), load32_le(blk + 8), load32_le(blk + 12), 1u << 24);
  }

  POLY_STEP(aad_len, 0u, len, 0u, 1u << 24);

  u32 c = h1 >> 26; h1 &= 0x3ffffffu; h2 += c;
  c = h2 >> 26; h2 &= 0x3ffffffu; h3 += c;
  c = h3 >> 26; h3 &= 0x3ffffffu; h4 += c;
  c = h4 >> 26; h4 &= 0x3ffffffu; h0 += c * 5u;
  c = h0 >> 26; h0 &= 0x3ffffffu; h1 += c;

  u32 g0 = h0 + 5u; c = g0 >> 26; g0 &= 0x3ffffffu;
  u32 g1 = h1 + c;  c = g1 >> 26; g1 &= 0x3ffffffu;
  u32 g2 = h2 + c;  c = g2 >> 26; g2 &= 0x3ffffffu;
  u32 g3 = h3 + c;  c = g3 >> 26; g3 &= 0x3ffffffu;
  u32 g4 = h4 + c - (1u << 26);

  const u32 mask = (g4 >> 31) - 1u, nmask = ~mask;
  h0 = (h0 & nmask) | (g0 & mask);
  h1 = (h1 & nmask) | (g1 & mask);
  h2 = (h2 & nmask) | (g2 & mask);
  h3 = (h3 & nmask) | (g3 & mask);
  h4 = (h4 & nmask) | (g4 & mask);

  const u64 f0 = static_cast<u64>(static_cast<u32>(h0 | (h1 << 26))) + static_cast<u64>(pad0);
  const u64 f1 = static_cast<u64>(static_cast<u32>((h1 >> 6) | (h2 << 20))) + static_cast<u64>(pad1) + (f0 >> 32);
  const u64 f2 = static_cast<u64>(static_cast<u32>((h2 >> 12) | (h3 << 14))) + static_cast<u64>(pad2) + (f1 >> 32);
  const u64 f3 = static_cast<u64>(static_cast<u32>((h3 >> 18) | (h4 << 8))) + static_cast<u64>(pad3) + (f2 >> 32);
  store32_le(tag, static_cast<u32>(f0));
  store32_le(tag + 4, static_cast<u32>(f1));
  store32_le(tag + 8, static_cast<u32>(f2));
  store32_le(tag + 12, static_cast<u32>(f3));
}

}  // namespace

extern "C" {

__attribute__((visibility("default"), export_name("seal")))
int seal(const u8* key, const u8* nonce, const u8* aad, u32 aad_len, const u8* plain, u32 len, u8* out, u8* tag) {
  stream_xor_simd(key, nonce, plain, len, out);
  aead_tag_simd(key, nonce, aad, aad_len, out, len, tag);
  return static_cast<int>(len);
}

__attribute__((visibility("default"), export_name("open")))
int open(const u8* key, const u8* nonce, const u8* aad, u32 aad_len, const u8* ct, u32 len, const u8* tag, u8* out) {
  u8 expected[16];
  aead_tag_simd(key, nonce, aad, aad_len, ct, len, expected);
  const v128_t diff = wasm_v128_xor(wasm_v128_load(expected), wasm_v128_load(tag));
  if (wasm_v128_any_true(diff)) return -1;
  stream_xor_simd(key, nonce, ct, len, out);
  return static_cast<int>(len);
}

}  // extern "C"
