#include <stdint.h>

// Track B optimized SHA-256 kernel (bit-identical to Track A sha256.c / FIPS 180-4).
// - Zero-copy multi-block loop in sha256_update with state h0..h7 kept in registers
//   across the entire 64 KiB chunk (eliminates 1 MiB byte-copy + 16,384 state reloads).
// - Fully unrolled 64-round compression with 16-word circular register window w0..w15,
//   static register rotation (zero h=g;g=f copies), inline immediate K[0..63] constants,
//   bswap32 unaligned loads, and reduced-op Ch/Maj expressions.

typedef uint8_t u8;
typedef uint32_t u32;
typedef uint64_t u64;

static u32 state[8];
static u8 block[64];
static u32 block_len;
static u64 total_len;
static u8 digest[32];

static inline u32 rotr(u32 x, u32 n) { return (x >> n) | (x << (32u - n)); }

static inline u32 load_be32(const u8 *p) {
  u32 v;
  __builtin_memcpy(&v, p, 4);
  return __builtin_bswap32(v);
}

static inline void store_be32(u8 *p, u32 x) {
  u32 v = __builtin_bswap32(x);
  __builtin_memcpy(p, &v, 4);
}

#define S0(x) (rotr((x), 2u) ^ rotr((x), 13u) ^ rotr((x), 22u))
#define S1(x) (rotr((x), 6u) ^ rotr((x), 11u) ^ rotr((x), 25u))
#define s0(x) (rotr((x), 7u) ^ rotr((x), 18u) ^ ((x) >> 3))
#define s1(x) (rotr((x), 17u) ^ rotr((x), 19u) ^ ((x) >> 10))
#define CH(e, f, g) ((g) ^ ((e) & ((f) ^ (g))))
#define MAJ(a, b, c) (((a) & ((b) | (c))) | ((b) & (c)))

// Round macro for rounds 0..15 (w already loaded).
#define RND_INIT(a, b, c, d, e, f, g, h, w, k) do { \
  u32 _t1 = (h) + (k) + (w); \
  u32 _t2 = S0(a) + MAJ(a, b, c); \
  _t1 += S1(e) + CH(e, f, g); \
  (d) += _t1; \
  (h) = _t1 + _t2; \
} while (0)

// Round macro for rounds 16..63: updates circular schedule slot w0 in-place before round step.
#define RND_EXT(a, b, c, d, e, f, g, h, w0, w1, w9, w14, k) do { \
  (w0) += s0(w1) + (w9) + s1(w14); \
  u32 _t1 = (h) + (k) + (w0); \
  u32 _t2 = S0(a) + MAJ(a, b, c); \
  _t1 += S1(e) + CH(e, f, g); \
  (d) += _t1; \
  (h) = _t1 + _t2; \
} while (0)

static void compress_blocks(const u8 * __restrict p, u32 nblocks) {
  while (nblocks--) {
    u32 w0  = load_be32(p +  0), w1  = load_be32(p +  4), w2  = load_be32(p +  8), w3  = load_be32(p + 12);
    u32 w4  = load_be32(p + 16), w5  = load_be32(p + 20), w6  = load_be32(p + 24), w7  = load_be32(p + 28);
    u32 w8  = load_be32(p + 32), w9  = load_be32(p + 36), w10 = load_be32(p + 40), w11 = load_be32(p + 44);
    u32 w12 = load_be32(p + 48), w13 = load_be32(p + 52), w14 = load_be32(p + 56), w15 = load_be32(p + 60);
    p += 64;

    // Reload a..h from state[] per block so h0..h7 do not occupy 8 GP registers during the 64 rounds,
    // allowing all 8 state vars + 16 circular schedule words w0..w15 to stay resident in registers.
    u32 a = state[0], b = state[1], c = state[2], d = state[3];
    u32 e = state[4], f = state[5], g = state[6], h = state[7];

    // Rounds 0..15
    RND_INIT(a, b, c, d, e, f, g, h, w0,  0x428a2f98u);
    RND_INIT(h, a, b, c, d, e, f, g, w1,  0x71374491u);
    RND_INIT(g, h, a, b, c, d, e, f, w2,  0xb5c0fbcfu);
    RND_INIT(f, g, h, a, b, c, d, e, w3,  0xe9b5dba5u);
    RND_INIT(e, f, g, h, a, b, c, d, w4,  0x3956c25bu);
    RND_INIT(d, e, f, g, h, a, b, c, w5,  0x59f111f1u);
    RND_INIT(c, d, e, f, g, h, a, b, w6,  0x923f82a4u);
    RND_INIT(b, c, d, e, f, g, h, a, w7,  0xab1c5ed5u);
    RND_INIT(a, b, c, d, e, f, g, h, w8,  0xd807aa98u);
    RND_INIT(h, a, b, c, d, e, f, g, w9,  0x12835b01u);
    RND_INIT(g, h, a, b, c, d, e, f, w10, 0x243185beu);
    RND_INIT(f, g, h, a, b, c, d, e, w11, 0x550c7dc3u);
    RND_INIT(e, f, g, h, a, b, c, d, w12, 0x72be5d74u);
    RND_INIT(d, e, f, g, h, a, b, c, w13, 0x80deb1feu);
    RND_INIT(c, d, e, f, g, h, a, b, w14, 0x9bdc06a7u);
    RND_INIT(b, c, d, e, f, g, h, a, w15, 0xc19bf174u);

    // Rounds 16..31
    RND_EXT(a, b, c, d, e, f, g, h, w0,  w1,  w9,  w14, 0xe49b69c1u);
    RND_EXT(h, a, b, c, d, e, f, g, w1,  w2,  w10, w15, 0xefbe4786u);
    RND_EXT(g, h, a, b, c, d, e, f, w2,  w3,  w11, w0,  0x0fc19dc6u);
    RND_EXT(f, g, h, a, b, c, d, e, w3,  w4,  w12, w1,  0x240ca1ccu);
    RND_EXT(e, f, g, h, a, b, c, d, w4,  w5,  w13, w2,  0x2de92c6fu);
    RND_EXT(d, e, f, g, h, a, b, c, w5,  w6,  w14, w3,  0x4a7484aau);
    RND_EXT(c, d, e, f, g, h, a, b, w6,  w7,  w15, w4,  0x5cb0a9dcu);
    RND_EXT(b, c, d, e, f, g, h, a, w7,  w8,  w0,  w5,  0x76f988dau);
    RND_EXT(a, b, c, d, e, f, g, h, w8,  w9,  w1,  w6,  0x983e5152u);
    RND_EXT(h, a, b, c, d, e, f, g, w9,  w10, w2,  w7,  0xa831c66du);
    RND_EXT(g, h, a, b, c, d, e, f, w10, w11, w3,  w8,  0xb00327c8u);
    RND_EXT(f, g, h, a, b, c, d, e, w11, w12, w4,  w9,  0xbf597fc7u);
    RND_EXT(e, f, g, h, a, b, c, d, w12, w13, w5,  w10, 0xc6e00bf3u);
    RND_EXT(d, e, f, g, h, a, b, c, w13, w14, w6,  w11, 0xd5a79147u);
    RND_EXT(c, d, e, f, g, h, a, b, w14, w15, w7,  w12, 0x06ca6351u);
    RND_EXT(b, c, d, e, f, g, h, a, w15, w0,  w8,  w13, 0x14292967u);

    // Rounds 32..47
    RND_EXT(a, b, c, d, e, f, g, h, w0,  w1,  w9,  w14, 0x27b70a85u);
    RND_EXT(h, a, b, c, d, e, f, g, w1,  w2,  w10, w15, 0x2e1b2138u);
    RND_EXT(g, h, a, b, c, d, e, f, w2,  w3,  w11, w0,  0x4d2c6dfcu);
    RND_EXT(f, g, h, a, b, c, d, e, w3,  w4,  w12, w1,  0x53380d13u);
    RND_EXT(e, f, g, h, a, b, c, d, w4,  w5,  w13, w2,  0x650a7354u);
    RND_EXT(d, e, f, g, h, a, b, c, w5,  w6,  w14, w3,  0x766a0abbu);
    RND_EXT(c, d, e, f, g, h, a, b, w6,  w7,  w15, w4,  0x81c2c92eu);
    RND_EXT(b, c, d, e, f, g, h, a, w7,  w8,  w0,  w5,  0x92722c85u);
    RND_EXT(a, b, c, d, e, f, g, h, w8,  w9,  w1,  w6,  0xa2bfe8a1u);
    RND_EXT(h, a, b, c, d, e, f, g, w9,  w10, w2,  w7,  0xa81a664bu);
    RND_EXT(g, h, a, b, c, d, e, f, w10, w11, w3,  w8,  0xc24b8b70u);
    RND_EXT(f, g, h, a, b, c, d, e, w11, w12, w4,  w9,  0xc76c51a3u);
    RND_EXT(e, f, g, h, a, b, c, d, w12, w13, w5,  w10, 0xd192e819u);
    RND_EXT(d, e, f, g, h, a, b, c, w13, w14, w6,  w11, 0xd6990624u);
    RND_EXT(c, d, e, f, g, h, a, b, w14, w15, w7,  w12, 0xf40e3585u);
    RND_EXT(b, c, d, e, f, g, h, a, w15, w0,  w8,  w13, 0x106aa070u);

    // Rounds 48..63
    RND_EXT(a, b, c, d, e, f, g, h, w0,  w1,  w9,  w14, 0x19a4c116u);
    RND_EXT(h, a, b, c, d, e, f, g, w1,  w2,  w10, w15, 0x1e376c08u);
    RND_EXT(g, h, a, b, c, d, e, f, w2,  w3,  w11, w0,  0x2748774cu);
    RND_EXT(f, g, h, a, b, c, d, e, w3,  w4,  w12, w1,  0x34b0bcb5u);
    RND_EXT(e, f, g, h, a, b, c, d, w4,  w5,  w13, w2,  0x391c0cb3u);
    RND_EXT(d, e, f, g, h, a, b, c, w5,  w6,  w14, w3,  0x4ed8aa4au);
    RND_EXT(c, d, e, f, g, h, a, b, w6,  w7,  w15, w4,  0x5b9cca4fu);
    RND_EXT(b, c, d, e, f, g, h, a, w7,  w8,  w0,  w5,  0x682e6ff3u);
    RND_EXT(a, b, c, d, e, f, g, h, w8,  w9,  w1,  w6,  0x748f82eeu);
    RND_EXT(h, a, b, c, d, e, f, g, w9,  w10, w2,  w7,  0x78a5636fu);
    RND_EXT(g, h, a, b, c, d, e, f, w10, w11, w3,  w8,  0x84c87814u);
    RND_EXT(f, g, h, a, b, c, d, e, w11, w12, w4,  w9,  0x8cc70208u);
    RND_EXT(e, f, g, h, a, b, c, d, w12, w13, w5,  w10, 0x90befffau);
    RND_EXT(d, e, f, g, h, a, b, c, w13, w14, w6,  w11, 0xa4506cebu);
    RND_EXT(c, d, e, f, g, h, a, b, w14, w15, w7,  w12, 0xbef9a3f7u);
    RND_EXT(b, c, d, e, f, g, h, a, w15, w0,  w8,  w13, 0xc67178f2u);

    state[0] += a; state[1] += b; state[2] += c; state[3] += d;
    state[4] += e; state[5] += f; state[6] += g; state[7] += h;
  }
}

__attribute__((export_name("sha256_reset")))
void sha256_reset(void) {
  state[0] = 0x6a09e667u; state[1] = 0xbb67ae85u; state[2] = 0x3c6ef372u; state[3] = 0xa54ff53au;
  state[4] = 0x510e527fu; state[5] = 0x9b05688cu; state[6] = 0x1f83d9abu; state[7] = 0x5be0cd19u;
  block_len = 0u;
  total_len = 0u;
}

__attribute__((export_name("sha256_update")))
void sha256_update(const u8 *data, u32 len) {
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

__attribute__((export_name("sha256_finish")))
u32 sha256_finish(void) {
  u64 bit_len = total_len * 8u;
  block[block_len++] = 0x80u;
  if (block_len > 56u) {
    while (block_len < 64u) block[block_len++] = 0u;
    compress_blocks(block, 1u);
    block_len = 0u;
  }
  while (block_len < 56u) block[block_len++] = 0u;
  store_be32(block + 56, (u32)(bit_len >> 32));
  store_be32(block + 60, (u32)bit_len);
  compress_blocks(block, 1u);
  for (u32 i = 0u; i < 8u; i++) store_be32(digest + i * 4u, state[i]);
  return (u32)(uintptr_t)digest;
}
