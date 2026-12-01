#include <stdint.h>
#include <wasm_simd128.h>

// Track B C++ SIMD128 SHA-256 kernel (bit-identical to Track A sha256.cpp / FIPS 180-4).
// - Zero-copy multi-block loop in sha256_update eliminating 1 MiB byte copying.
// - SIMD128 i8x16.shuffle big-endian block loads (4 v128 loads per 64-byte block) and
//   4-wide i32x4 SIMD128 message schedule expansion (W[t] + K[t]) running on vector pipes
//   overlapped with the fully unrolled 64-round scalar compression state chain with static
//   register rotation and reduced-op Ch/Maj expressions.

namespace {

using u8 = uint8_t;
using u32 = uint32_t;
using u64 = uint64_t;

u32 state[8];
u8 block[64];
u32 block_len;
u64 total_len;
u8 digest[32];

inline u32 rotr(u32 x, u32 n) { return (x >> n) | (x << (32u - n)); }

inline void store_be32(u8* p, u32 x) {
  u32 v = __builtin_bswap32(x);
  __builtin_memcpy(p, &v, 4);
}

inline v128_t bswap32_v(v128_t x) {
  return wasm_i8x16_shuffle(x, x, 3, 2, 1, 0, 7, 6, 5, 4, 11, 10, 9, 8, 15, 14, 13, 12);
}

inline v128_t rotr_v(v128_t x, uint32_t n) {
  return wasm_v128_or(wasm_u32x4_shr(x, n), wasm_i32x4_shl(x, 32u - n));
}

inline v128_t sigma0_v(v128_t x) {
  return wasm_v128_xor(wasm_v128_xor(rotr_v(x, 7u), rotr_v(x, 18u)), wasm_u32x4_shr(x, 3u));
}

inline v128_t sigma1_v(v128_t x) {
  return wasm_v128_xor(wasm_v128_xor(rotr_v(x, 17u), rotr_v(x, 19u)), wasm_u32x4_shr(x, 10u));
}

// Compute next 4 message schedule words [W_t, W_{t+1}, W_{t+2}, W_{t+3}] from
// prev 16 words in (w0, w1, w2, w3).
inline v128_t sched_next4(v128_t w0, v128_t w1, v128_t w2, v128_t w3) {
  v128_t wm15 = wasm_i32x4_shuffle(w0, w1, 1, 2, 3, 4);
  v128_t wm7 = wasm_i32x4_shuffle(w2, w3, 1, 2, 3, 4);
  v128_t base = wasm_i32x4_add(wasm_i32x4_add(w0, wm7), sigma0_v(wm15));
  // Lower 2 lanes depend on w3 lanes (2, 3) -> shift right by 2 lanes into (0, 1)
  v128_t s1_lo = sigma1_v(wasm_i32x4_shuffle(w3, w3, 2, 3, 0, 0));
  v128_t lo = wasm_i32x4_add(base, s1_lo);
  // Upper 2 lanes depend on lo lanes (0, 1) -> place into lanes (2, 3)
  v128_t s1_hi = sigma1_v(wasm_i32x4_shuffle(lo, lo, 0, 0, 0, 1));
  v128_t hi = wasm_i32x4_add(base, s1_hi);
  return wasm_i64x2_shuffle(lo, hi, 0, 3);
}

#define S0(x) (rotr((x), 2u) ^ rotr((x), 13u) ^ rotr((x), 22u))
#define S1(x) (rotr((x), 6u) ^ rotr((x), 11u) ^ rotr((x), 25u))
#define CH(e, f, g) ((g) ^ ((e) & ((f) ^ (g))))
#define MAJ(a, b, c) (((a) & ((b) | (c))) | ((b) & (c)))

#define RND_WK(a, b, c, d, e, f, g, h, wk) do { \
  u32 _t1 = (h) + (wk) + S1(e) + CH(e, f, g); \
  u32 _t2 = S0(a) + MAJ(a, b, c); \
  (d) += _t1; \
  (h) = _t1 + _t2; \
} while (0)

#define RND4(a, b, c, d, e, f, g, h, vwk) do { \
  RND_WK(a, b, c, d, e, f, g, h, static_cast<u32>(wasm_i32x4_extract_lane((vwk), 0))); \
  RND_WK(h, a, b, c, d, e, f, g, static_cast<u32>(wasm_i32x4_extract_lane((vwk), 1))); \
  RND_WK(g, h, a, b, c, d, e, f, static_cast<u32>(wasm_i32x4_extract_lane((vwk), 2))); \
  RND_WK(f, g, h, a, b, c, d, e, static_cast<u32>(wasm_i32x4_extract_lane((vwk), 3))); \
} while (0)

void compress_blocks(const u8* __restrict p, u32 nblocks) {
  while (nblocks--) {
    v128_t w0 = bswap32_v(wasm_v128_load(p + 0));
    v128_t w1 = bswap32_v(wasm_v128_load(p + 16));
    v128_t w2 = bswap32_v(wasm_v128_load(p + 32));
    v128_t w3 = bswap32_v(wasm_v128_load(p + 48));
    p += 64;

    u32 a = state[0], b = state[1], c = state[2], d = state[3];
    u32 e = state[4], f = state[5], g = state[6], h = state[7];

    // Rounds 0..15 (interleave next quad schedule ahead of round execution)
    v128_t wk = wasm_i32x4_add(w0, wasm_i32x4_const(0x428a2f98, 0x71374491, static_cast<int32_t>(0xb5c0fbcf), static_cast<int32_t>(0xe9b5dba5)));
    w0 = sched_next4(w0, w1, w2, w3);
    RND4(a, b, c, d, e, f, g, h, wk);

    wk = wasm_i32x4_add(w1, wasm_i32x4_const(0x3956c25b, 0x59f111f1, static_cast<int32_t>(0x923f82a4), static_cast<int32_t>(0xab1c5ed5)));
    w1 = sched_next4(w1, w2, w3, w0);
    RND4(e, f, g, h, a, b, c, d, wk);

    wk = wasm_i32x4_add(w2, wasm_i32x4_const(static_cast<int32_t>(0xd807aa98), 0x12835b01, 0x243185be, 0x550c7dc3));
    w2 = sched_next4(w2, w3, w0, w1);
    RND4(a, b, c, d, e, f, g, h, wk);

    wk = wasm_i32x4_add(w3, wasm_i32x4_const(0x72be5d74, static_cast<int32_t>(0x80deb1fe), static_cast<int32_t>(0x9bdc06a7), static_cast<int32_t>(0xc19bf174)));
    w3 = sched_next4(w3, w0, w1, w2);
    RND4(e, f, g, h, a, b, c, d, wk);

    // Rounds 16..31
    wk = wasm_i32x4_add(w0, wasm_i32x4_const(static_cast<int32_t>(0xe49b69c1), static_cast<int32_t>(0xefbe4786), 0x0fc19dc6, 0x240ca1cc));
    w0 = sched_next4(w0, w1, w2, w3);
    RND4(a, b, c, d, e, f, g, h, wk);

    wk = wasm_i32x4_add(w1, wasm_i32x4_const(0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da));
    w1 = sched_next4(w1, w2, w3, w0);
    RND4(e, f, g, h, a, b, c, d, wk);

    wk = wasm_i32x4_add(w2, wasm_i32x4_const(static_cast<int32_t>(0x983e5152), static_cast<int32_t>(0xa831c66d), static_cast<int32_t>(0xb00327c8), static_cast<int32_t>(0xbf597fc7)));
    w2 = sched_next4(w2, w3, w0, w1);
    RND4(a, b, c, d, e, f, g, h, wk);

    wk = wasm_i32x4_add(w3, wasm_i32x4_const(static_cast<int32_t>(0xc6e00bf3), static_cast<int32_t>(0xd5a79147), 0x06ca6351, 0x14292967));
    w3 = sched_next4(w3, w0, w1, w2);
    RND4(e, f, g, h, a, b, c, d, wk);

    // Rounds 32..47
    wk = wasm_i32x4_add(w0, wasm_i32x4_const(0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13));
    w0 = sched_next4(w0, w1, w2, w3);
    RND4(a, b, c, d, e, f, g, h, wk);

    wk = wasm_i32x4_add(w1, wasm_i32x4_const(0x650a7354, 0x766a0abb, static_cast<int32_t>(0x81c2c92e), static_cast<int32_t>(0x92722c85)));
    w1 = sched_next4(w1, w2, w3, w0);
    RND4(e, f, g, h, a, b, c, d, wk);

    wk = wasm_i32x4_add(w2, wasm_i32x4_const(static_cast<int32_t>(0xa2bfe8a1), static_cast<int32_t>(0xa81a664b), static_cast<int32_t>(0xc24b8b70), static_cast<int32_t>(0xc76c51a3)));
    w2 = sched_next4(w2, w3, w0, w1);
    RND4(a, b, c, d, e, f, g, h, wk);

    wk = wasm_i32x4_add(w3, wasm_i32x4_const(static_cast<int32_t>(0xd192e819), static_cast<int32_t>(0xd6990624), static_cast<int32_t>(0xf40e3585), 0x106aa070));
    w3 = sched_next4(w3, w0, w1, w2);
    RND4(e, f, g, h, a, b, c, d, wk);

    // Rounds 48..63
    wk = wasm_i32x4_add(w0, wasm_i32x4_const(0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5));
    RND4(a, b, c, d, e, f, g, h, wk);

    wk = wasm_i32x4_add(w1, wasm_i32x4_const(0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3));
    RND4(e, f, g, h, a, b, c, d, wk);

    wk = wasm_i32x4_add(w2, wasm_i32x4_const(0x748f82ee, 0x78a5636f, static_cast<int32_t>(0x84c87814), static_cast<int32_t>(0x8cc70208)));
    RND4(a, b, c, d, e, f, g, h, wk);

    wk = wasm_i32x4_add(w3, wasm_i32x4_const(static_cast<int32_t>(0x90befffa), static_cast<int32_t>(0xa4506ceb), static_cast<int32_t>(0xbef9a3f7), static_cast<int32_t>(0xc67178f2)));
    RND4(e, f, g, h, a, b, c, d, wk);

    state[0] += a; state[1] += b; state[2] += c; state[3] += d;
    state[4] += e; state[5] += f; state[6] += g; state[7] += h;
  }
}

}  // namespace

extern "C" {

__attribute__((visibility("default"), export_name("sha256_reset")))
void sha256_reset(void) {
  state[0] = 0x6a09e667u; state[1] = 0xbb67ae85u; state[2] = 0x3c6ef372u; state[3] = 0xa54ff53au;
  state[4] = 0x510e527fu; state[5] = 0x9b05688cu; state[6] = 0x1f83d9abu; state[7] = 0x5be0cd19u;
  block_len = 0u;
  total_len = 0u;
}

__attribute__((visibility("default"), export_name("sha256_update")))
void sha256_update(const u8* data, u32 len) {
  total_len += len;
  if (block_len != 0u) {
    u32 need = 64u - block_len;
    if (len < need) {
      for (u32 i = 0u; i < len; i++) block[block_len + i] = data[i];
      block_len += len;
      return;
    }
    for (u32 i = 0u; i < need; i++) block[block_len + i] = data[i];
    compress_blocks(block, 1u);
    data += need;
    len -= need;
    block_len = 0u;
  }
  if (len >= 64u) {
    u32 nblocks = len >> 6;
    compress_blocks(data, nblocks);
    u32 consumed = nblocks << 6;
    data += consumed;
    len -= consumed;
  }
  for (u32 i = 0u; i < len; i++) block[i] = data[i];
  block_len = len;
}

__attribute__((visibility("default"), export_name("sha256_finish")))
u32 sha256_finish(void) {
  u64 bit_len = total_len * 8u;
  block[block_len++] = 0x80u;
  if (block_len > 56u) {
    while (block_len < 64u) block[block_len++] = 0u;
    compress_blocks(block, 1u);
    block_len = 0u;
  }
  while (block_len < 56u) block[block_len++] = 0u;
  store_be32(block + 56, static_cast<u32>(bit_len >> 32));
  store_be32(block + 60, static_cast<u32>(bit_len));
  compress_blocks(block, 1u);
  for (u32 i = 0u; i < 8u; i++) store_be32(digest + i * 4u, state[i]);
  return static_cast<u32>(reinterpret_cast<uintptr_t>(digest));
}

}  // extern "C"
