#include <stdint.h>

#ifdef __wasm_simd128__
#include <wasm_simd128.h>
#endif

// Photo thumbnail pipeline kernel (C / wasm32, plus Track B SIMD128).
//
// Fixed-point integer pipeline on a 640x480 RGBA photo (EXIF orient = 6):
//   1. EXIF auto-orient (640x480 -> 480x640)
//   2. Separable Q12 6-tap Lanczos-3 resize (480x640 -> 240x320)
//   3. 3x3 unsharp-mask sharpen filter (240x320 -> 240x320)
//   4. Spec-compliant QOI binary encode + FNV-1a checksum over QOI bytes
//
// Pure integer arithmetic guarantees 100% bit-identical output across JS, C,
// C++, Rust, and Track B C SIMD128.

#define MAX_PIXELS (640u * 480u)
#define MAX_INPUT_BYTES (MAX_PIXELS * 4u)
#define MAX_HORIZ_BYTES ((MAX_PIXELS / 2u) * 4u)
#define MAX_THUMB_BYTES ((MAX_PIXELS / 4u) * 4u)
#define MAX_OUTPUT_BYTES ((MAX_PIXELS / 4u) * 5u + 32u)

#define L3_W0 100
#define L3_W1 (-557)
#define L3_W2 2505

static uint8_t INPUT_BUF[MAX_INPUT_BYTES] __attribute__((aligned(16)));
static uint8_t ORIENT_BUF[MAX_INPUT_BYTES] __attribute__((aligned(16)));
static uint8_t HORIZ_BUF[MAX_HORIZ_BYTES] __attribute__((aligned(16)));
static uint8_t VERT_BUF[MAX_THUMB_BYTES] __attribute__((aligned(16)));
static uint8_t SHARP_BUF[MAX_THUMB_BYTES] __attribute__((aligned(16)));
static uint8_t OUTPUT_BUF[MAX_OUTPUT_BYTES] __attribute__((aligned(16)));
static uint32_t RESULT_BUF[4];

static inline uint8_t clamp255(int32_t v) {
  if (v < 0) return 0u;
  if (v > 255) return 255u;
  return (uint8_t)v;
}

static void stage_exif_orient(uint32_t width, uint32_t height, uint32_t orient,
                              uint32_t *out_w, uint32_t *out_h) {
  const uint32_t *src32 = (const uint32_t *)INPUT_BUF;
  uint32_t *dst32 = (uint32_t *)ORIENT_BUF;

  if (orient == 6u) {
    uint32_t ow = height;
    uint32_t oh = width;
    *out_w = ow;
    *out_h = oh;

#ifdef __wasm_simd128__
    if ((width & 3u) == 0u && (height & 3u) == 0u) {
      // 4x4 SIMD128 90-degree CW transpose: 4 contiguous loads -> 4 contiguous stores.
      for (uint32_t sy = 0u; sy < height; sy += 4u) {
        uint32_t dx0 = height - 4u - sy;
        const uint32_t *s0 = src32 + (sy + 0u) * width;
        const uint32_t *s1 = src32 + (sy + 1u) * width;
        const uint32_t *s2 = src32 + (sy + 2u) * width;
        const uint32_t *s3 = src32 + (sy + 3u) * width;
        for (uint32_t sx = 0u; sx < width; sx += 4u) {
          v128_t r0 = wasm_v128_load(s0 + sx);
          v128_t r1 = wasm_v128_load(s1 + sx);
          v128_t r2 = wasm_v128_load(s2 + sx);
          v128_t r3 = wasm_v128_load(s3 + sx);

          v128_t t0 = wasm_i32x4_shuffle(r3, r2, 0, 4, 1, 5);
          v128_t t1 = wasm_i32x4_shuffle(r1, r0, 0, 4, 1, 5);
          v128_t t2 = wasm_i32x4_shuffle(r3, r2, 2, 6, 3, 7);
          v128_t t3 = wasm_i32x4_shuffle(r1, r0, 2, 6, 3, 7);

          v128_t d0 = wasm_i32x4_shuffle(t0, t1, 0, 1, 4, 5);
          v128_t d1 = wasm_i32x4_shuffle(t0, t1, 2, 3, 6, 7);
          v128_t d2 = wasm_i32x4_shuffle(t2, t3, 0, 1, 4, 5);
          v128_t d3 = wasm_i32x4_shuffle(t2, t3, 2, 3, 6, 7);

          wasm_v128_store(dst32 + (sx + 0u) * ow + dx0, d0);
          wasm_v128_store(dst32 + (sx + 1u) * ow + dx0, d1);
          wasm_v128_store(dst32 + (sx + 2u) * ow + dx0, d2);
          wasm_v128_store(dst32 + (sx + 3u) * ow + dx0, d3);
        }
      }
      return;
    }
#endif
    for (uint32_t sy = 0u; sy < height; sy++) {
      uint32_t dx = height - 1u - sy;
      uint32_t src_row = sy * width;
      for (uint32_t sx = 0u; sx < width; sx++) {
        dst32[sx * ow + dx] = src32[src_row + sx];
      }
    }
  } else if (orient == 8u) {
    uint32_t ow = height;
    uint32_t oh = width;
    *out_w = ow;
    *out_h = oh;
    for (uint32_t sy = 0u; sy < height; sy++) {
      uint32_t src_row = sy * width;
      for (uint32_t sx = 0u; sx < width; sx++) {
        dst32[(width - 1u - sx) * ow + sy] = src32[src_row + sx];
      }
    }
  } else if (orient == 3u) {
    *out_w = width;
    *out_h = height;
    uint32_t total = width * height;
    for (uint32_t i = 0u; i < total; i++) {
      dst32[total - 1u - i] = src32[i];
    }
  } else {
    *out_w = width;
    *out_h = height;
    uint32_t total = width * height;
    for (uint32_t i = 0u; i < total; i++) {
      dst32[i] = src32[i];
    }
  }
}

static void stage_lanczos3_horiz(uint32_t ow, uint32_t oh, uint32_t tw) {
  uint32_t src_stride = ow * 4u;
  uint32_t dst_stride = tw * 4u;

#ifdef __wasm_simd128__
  const v128_t v_w01 = wasm_i16x8_make(
      L3_W0, L3_W0, L3_W0, L3_W0, L3_W1, L3_W1, L3_W1, L3_W1);
  const v128_t v_w2 = wasm_i16x8_splat(L3_W2);
  const v128_t v_bias = wasm_i32x4_splat(2048);

  for (uint32_t y = 0u; y < oh; y++) {
    const uint8_t *s_row = ORIENT_BUF + y * src_stride;
    uint8_t *d_row = HORIZ_BUF + y * dst_stride;

    // Border x = 0 (clamped left)
    for (uint32_t c = 0u; c < 4u; c++) {
      int32_t sum = ((int32_t)s_row[0u + c] + (int32_t)s_row[12u + c]) * L3_W0 +
                    ((int32_t)s_row[0u + c] + (int32_t)s_row[8u + c]) * L3_W1 +
                    ((int32_t)s_row[0u + c] + (int32_t)s_row[4u + c]) * L3_W2;
      d_row[c] = clamp255((sum + 2048) >> 12);
    }

    // Interior x = 1 .. tw - 2: SIMD128 across all 4 RGBA channels
    for (uint32_t x = 1u; x + 1u < tw; x++) {
      uint32_t base_b = (x * 2u - 2u) * 4u;
      v128_t v_lo = wasm_v128_load(s_row + base_b);
      v128_t v_hi = wasm_v128_load64_zero(s_row + base_b + 16u);

      v128_t u16_01 = wasm_u16x8_extend_low_u8x16(v_lo);   // [p0, p1]
      v128_t u16_23 = wasm_u16x8_extend_high_u8x16(v_lo);  // [p2, p3]
      v128_t u16_45 = wasm_u16x8_extend_low_u8x16(v_hi);   // [p4, p5]
      v128_t u16_54 = wasm_i64x2_shuffle(u16_45, u16_45, 1, 0);
      v128_t u16_32 = wasm_i64x2_shuffle(u16_23, u16_23, 1, 0);

      v128_t sum_01_54 = wasm_i16x8_add(u16_01, u16_54);   // [p0+p5, p1+p4]
      v128_t sum_23 = wasm_i16x8_add(u16_23, u16_32);      // [p2+p3, ...]

      v128_t t05 = wasm_i32x4_extmul_low_i16x8(sum_01_54, v_w01);
      v128_t t14 = wasm_i32x4_extmul_high_i16x8(sum_01_54, v_w01);
      v128_t t23 = wasm_i32x4_extmul_low_i16x8(sum_23, v_w2);

      v128_t acc = wasm_i32x4_add(wasm_i32x4_add(t05, t14), wasm_i32x4_add(t23, v_bias));
      v128_t shifted = wasm_i32x4_shr(acc, 12);
      v128_t n16 = wasm_i16x8_narrow_i32x4(shifted, shifted);
      v128_t n8 = wasm_u8x16_narrow_i16x8(n16, n16);
      wasm_v128_store32_lane(d_row + x * 4u, n8, 0);
    }

    // Border x = tw - 1 (clamped right)
    {
      uint32_t x = tw - 1u;
      uint32_t base = x * 2u;
      uint32_t o0 = (base - 2u) * 4u;
      uint32_t o1 = (base - 1u) * 4u;
      uint32_t o2 = base * 4u;
      uint32_t o3 = (base + 1u) * 4u;
      uint32_t o4 = (ow - 1u) * 4u;
      uint32_t dst = x * 4u;
      for (uint32_t c = 0u; c < 4u; c++) {
        int32_t sum = ((int32_t)s_row[o0 + c] + (int32_t)s_row[o4 + c]) * L3_W0 +
                      ((int32_t)s_row[o1 + c] + (int32_t)s_row[o4 + c]) * L3_W1 +
                      ((int32_t)s_row[o2 + c] + (int32_t)s_row[o3 + c]) * L3_W2;
        d_row[dst + c] = clamp255((sum + 2048) >> 12);
      }
    }
  }
#else
  for (uint32_t y = 0u; y < oh; y++) {
    const uint8_t *s_row = ORIENT_BUF + y * src_stride;
    uint8_t *d_row = HORIZ_BUF + y * dst_stride;
    for (uint32_t x = 0u; x < tw; x++) {
      int32_t base = (int32_t)(x * 2u);
      int32_t x0 = base - 2 < 0 ? 0 : base - 2;
      int32_t x1 = base - 1 < 0 ? 0 : base - 1;
      int32_t x2 = base;
      int32_t x3 = base + 1;
      int32_t x4 = base + 2 >= (int32_t)ow ? (int32_t)ow - 1 : base + 2;
      int32_t x5 = base + 3 >= (int32_t)ow ? (int32_t)ow - 1 : base + 3;

      const uint8_t *p0 = s_row + (uint32_t)x0 * 4u;
      const uint8_t *p1 = s_row + (uint32_t)x1 * 4u;
      const uint8_t *p2 = s_row + (uint32_t)x2 * 4u;
      const uint8_t *p3 = s_row + (uint32_t)x3 * 4u;
      const uint8_t *p4 = s_row + (uint32_t)x4 * 4u;
      const uint8_t *p5 = s_row + (uint32_t)x5 * 4u;
      uint8_t *dst = d_row + x * 4u;

      for (uint32_t c = 0u; c < 4u; c++) {
        int32_t sum = ((int32_t)p0[c] + (int32_t)p5[c]) * L3_W0 +
                      ((int32_t)p1[c] + (int32_t)p4[c]) * L3_W1 +
                      ((int32_t)p2[c] + (int32_t)p3[c]) * L3_W2;
        dst[c] = clamp255((sum + 2048) >> 12);
      }
    }
  }
#endif
}

static void stage_lanczos3_vert(uint32_t tw, uint32_t oh, uint32_t th) {
  uint32_t stride = tw * 4u;

#ifdef __wasm_simd128__
  const v128_t v_w0 = wasm_i16x8_splat(L3_W0);
  const v128_t v_w1 = wasm_i16x8_splat(L3_W1);
  const v128_t v_w2 = wasm_i16x8_splat(L3_W2);
  const v128_t v_bias = wasm_i32x4_splat(2048);

  for (uint32_t y = 0u; y < th; y++) {
    int32_t base = (int32_t)(y * 2u);
    int32_t y0 = base - 2 < 0 ? 0 : base - 2;
    int32_t y1 = base - 1 < 0 ? 0 : base - 1;
    int32_t y2 = base;
    int32_t y3 = base + 1;
    int32_t y4 = base + 2 >= (int32_t)oh ? (int32_t)oh - 1 : base + 2;
    int32_t y5 = base + 3 >= (int32_t)oh ? (int32_t)oh - 1 : base + 3;

    const uint8_t *r0 = HORIZ_BUF + (uint32_t)y0 * stride;
    const uint8_t *r1 = HORIZ_BUF + (uint32_t)y1 * stride;
    const uint8_t *r2 = HORIZ_BUF + (uint32_t)y2 * stride;
    const uint8_t *r3 = HORIZ_BUF + (uint32_t)y3 * stride;
    const uint8_t *r4 = HORIZ_BUF + (uint32_t)y4 * stride;
    const uint8_t *r5 = HORIZ_BUF + (uint32_t)y5 * stride;
    uint8_t *dst = VERT_BUF + y * stride;

    uint32_t i = 0u;
    for (; i + 16u <= stride; i += 16u) {
      v128_t b0 = wasm_v128_load(r0 + i);
      v128_t b1 = wasm_v128_load(r1 + i);
      v128_t b2 = wasm_v128_load(r2 + i);
      v128_t b3 = wasm_v128_load(r3 + i);
      v128_t b4 = wasm_v128_load(r4 + i);
      v128_t b5 = wasm_v128_load(r5 + i);

      v128_t s05_lo = wasm_i16x8_add(wasm_u16x8_extend_low_u8x16(b0), wasm_u16x8_extend_low_u8x16(b5));
      v128_t s14_lo = wasm_i16x8_add(wasm_u16x8_extend_low_u8x16(b1), wasm_u16x8_extend_low_u8x16(b4));
      v128_t s23_lo = wasm_i16x8_add(wasm_u16x8_extend_low_u8x16(b2), wasm_u16x8_extend_low_u8x16(b3));

      v128_t q0 = wasm_i32x4_add(
          wasm_i32x4_add(wasm_i32x4_extmul_low_i16x8(s05_lo, v_w0),
                         wasm_i32x4_extmul_low_i16x8(s14_lo, v_w1)),
          wasm_i32x4_add(wasm_i32x4_extmul_low_i16x8(s23_lo, v_w2), v_bias));
      v128_t q1 = wasm_i32x4_add(
          wasm_i32x4_add(wasm_i32x4_extmul_high_i16x8(s05_lo, v_w0),
                         wasm_i32x4_extmul_high_i16x8(s14_lo, v_w1)),
          wasm_i32x4_add(wasm_i32x4_extmul_high_i16x8(s23_lo, v_w2), v_bias));

      v128_t s05_hi = wasm_i16x8_add(wasm_u16x8_extend_high_u8x16(b0), wasm_u16x8_extend_high_u8x16(b5));
      v128_t s14_hi = wasm_i16x8_add(wasm_u16x8_extend_high_u8x16(b1), wasm_u16x8_extend_high_u8x16(b4));
      v128_t s23_hi = wasm_i16x8_add(wasm_u16x8_extend_high_u8x16(b2), wasm_u16x8_extend_high_u8x16(b3));

      v128_t q2 = wasm_i32x4_add(
          wasm_i32x4_add(wasm_i32x4_extmul_low_i16x8(s05_hi, v_w0),
                         wasm_i32x4_extmul_low_i16x8(s14_hi, v_w1)),
          wasm_i32x4_add(wasm_i32x4_extmul_low_i16x8(s23_hi, v_w2), v_bias));
      v128_t q3 = wasm_i32x4_add(
          wasm_i32x4_add(wasm_i32x4_extmul_high_i16x8(s05_hi, v_w0),
                         wasm_i32x4_extmul_high_i16x8(s14_hi, v_w1)),
          wasm_i32x4_add(wasm_i32x4_extmul_high_i16x8(s23_hi, v_w2), v_bias));

      v128_t lo16 = wasm_i16x8_narrow_i32x4(wasm_i32x4_shr(q0, 12), wasm_i32x4_shr(q1, 12));
      v128_t hi16 = wasm_i16x8_narrow_i32x4(wasm_i32x4_shr(q2, 12), wasm_i32x4_shr(q3, 12));
      wasm_v128_store(dst + i, wasm_u8x16_narrow_i16x8(lo16, hi16));
    }
    for (; i < stride; i++) {
      int32_t sum = ((int32_t)r0[i] + (int32_t)r5[i]) * L3_W0 +
                    ((int32_t)r1[i] + (int32_t)r4[i]) * L3_W1 +
                    ((int32_t)r2[i] + (int32_t)r3[i]) * L3_W2;
      dst[i] = clamp255((sum + 2048) >> 12);
    }
  }
#else
  for (uint32_t y = 0u; y < th; y++) {
    int32_t base = (int32_t)(y * 2u);
    int32_t y0 = base - 2 < 0 ? 0 : base - 2;
    int32_t y1 = base - 1 < 0 ? 0 : base - 1;
    int32_t y2 = base;
    int32_t y3 = base + 1;
    int32_t y4 = base + 2 >= (int32_t)oh ? (int32_t)oh - 1 : base + 2;
    int32_t y5 = base + 3 >= (int32_t)oh ? (int32_t)oh - 1 : base + 3;

    const uint8_t *r0 = HORIZ_BUF + (uint32_t)y0 * stride;
    const uint8_t *r1 = HORIZ_BUF + (uint32_t)y1 * stride;
    const uint8_t *r2 = HORIZ_BUF + (uint32_t)y2 * stride;
    const uint8_t *r3 = HORIZ_BUF + (uint32_t)y3 * stride;
    const uint8_t *r4 = HORIZ_BUF + (uint32_t)y4 * stride;
    const uint8_t *r5 = HORIZ_BUF + (uint32_t)y5 * stride;
    uint8_t *dst = VERT_BUF + y * stride;

    for (uint32_t i = 0u; i < stride; i++) {
      int32_t sum = ((int32_t)r0[i] + (int32_t)r5[i]) * L3_W0 +
                    ((int32_t)r1[i] + (int32_t)r4[i]) * L3_W1 +
                    ((int32_t)r2[i] + (int32_t)r3[i]) * L3_W2;
      dst[i] = clamp255((sum + 2048) >> 12);
    }
  }
#endif
}

static void stage_unsharp_mask(uint32_t tw, uint32_t th) {
  uint32_t stride = tw * 4u;

#ifdef __wasm_simd128__
  const v128_t v_c28 = wasm_i16x8_splat(28);
  const v128_t v_bias8 = wasm_i16x8_splat(8);

  for (uint32_t y = 0u; y < th; y++) {
    const uint8_t *rm1 = VERT_BUF + (y > 0u ? y - 1u : 0u) * stride;
    const uint8_t *r0 = VERT_BUF + y * stride;
    const uint8_t *rp1 = VERT_BUF + (y + 1u < th ? y + 1u : th - 1u) * stride;
    uint8_t *dst = SHARP_BUF + y * stride;

    // Left border pixel x = 0
    for (uint32_t c = 0u; c < 4u; c++) {
      int32_t diag = (int32_t)rm1[c] + (int32_t)rm1[4u + c] + (int32_t)rp1[c] + (int32_t)rp1[4u + c];
      int32_t axial = (int32_t)rm1[c] + (int32_t)rp1[c] + (int32_t)r0[c] + (int32_t)r0[4u + c];
      int32_t acc = (int32_t)r0[c] * 28 - (axial << 1) - diag;
      dst[c] = clamp255((acc + 8) >> 4);
    }

    // Interior SIMD128 loop: 16 bytes (4 RGBA pixels) per iteration in exact i16x8
    uint32_t byte_end = (tw - 1u) * 4u;
    uint32_t i = 4u;
    for (; i + 16u <= byte_end; i += 16u) {
      v128_t tl = wasm_v128_load(rm1 + i - 4u);
      v128_t tc = wasm_v128_load(rm1 + i);
      v128_t tr = wasm_v128_load(rm1 + i + 4u);

      v128_t ml = wasm_v128_load(r0 + i - 4u);
      v128_t mc = wasm_v128_load(r0 + i);
      v128_t mr = wasm_v128_load(r0 + i + 4u);

      v128_t bl = wasm_v128_load(rp1 + i - 4u);
      v128_t bc = wasm_v128_load(rp1 + i);
      v128_t br = wasm_v128_load(rp1 + i + 4u);

      v128_t diag_lo = wasm_i16x8_add(
          wasm_i16x8_add(wasm_u16x8_extend_low_u8x16(tl), wasm_u16x8_extend_low_u8x16(tr)),
          wasm_i16x8_add(wasm_u16x8_extend_low_u8x16(bl), wasm_u16x8_extend_low_u8x16(br)));
      v128_t axial_lo = wasm_i16x8_add(
          wasm_i16x8_add(wasm_u16x8_extend_low_u8x16(tc), wasm_u16x8_extend_low_u8x16(bc)),
          wasm_i16x8_add(wasm_u16x8_extend_low_u8x16(ml), wasm_u16x8_extend_low_u8x16(mr)));
      v128_t acc_lo = wasm_i16x8_sub(
          wasm_i16x8_sub(wasm_i16x8_mul(wasm_u16x8_extend_low_u8x16(mc), v_c28),
                         wasm_i16x8_shl(axial_lo, 1)),
          diag_lo);
      v128_t res_lo = wasm_i16x8_shr(wasm_i16x8_add(acc_lo, v_bias8), 4);

      v128_t diag_hi = wasm_i16x8_add(
          wasm_i16x8_add(wasm_u16x8_extend_high_u8x16(tl), wasm_u16x8_extend_high_u8x16(tr)),
          wasm_i16x8_add(wasm_u16x8_extend_high_u8x16(bl), wasm_u16x8_extend_high_u8x16(br)));
      v128_t axial_hi = wasm_i16x8_add(
          wasm_i16x8_add(wasm_u16x8_extend_high_u8x16(tc), wasm_u16x8_extend_high_u8x16(bc)),
          wasm_i16x8_add(wasm_u16x8_extend_high_u8x16(ml), wasm_u16x8_extend_high_u8x16(mr)));
      v128_t acc_hi = wasm_i16x8_sub(
          wasm_i16x8_sub(wasm_i16x8_mul(wasm_u16x8_extend_high_u8x16(mc), v_c28),
                         wasm_i16x8_shl(axial_hi, 1)),
          diag_hi);
      v128_t res_hi = wasm_i16x8_shr(wasm_i16x8_add(acc_hi, v_bias8), 4);

      wasm_v128_store(dst + i, wasm_u8x16_narrow_i16x8(res_lo, res_hi));
    }

    // Remaining interior bytes before right border
    for (; i < byte_end; i++) {
      int32_t diag = (int32_t)rm1[i - 4u] + (int32_t)rm1[i + 4u] +
                     (int32_t)rp1[i - 4u] + (int32_t)rp1[i + 4u];
      int32_t axial = (int32_t)rm1[i] + (int32_t)rp1[i] +
                      (int32_t)r0[i - 4u] + (int32_t)r0[i + 4u];
      int32_t acc = (int32_t)r0[i] * 28 - (axial << 1) - diag;
      dst[i] = clamp255((acc + 8) >> 4);
    }

    // Right border pixel x = tw - 1
    {
      uint32_t x0 = (tw - 1u) * 4u;
      uint32_t xm1 = (tw - 2u) * 4u;
      for (uint32_t c = 0u; c < 4u; c++) {
        int32_t diag = (int32_t)rm1[xm1 + c] + (int32_t)rm1[x0 + c] +
                       (int32_t)rp1[xm1 + c] + (int32_t)rp1[x0 + c];
        int32_t axial = (int32_t)rm1[x0 + c] + (int32_t)rp1[x0 + c] +
                        (int32_t)r0[xm1 + c] + (int32_t)r0[x0 + c];
        int32_t acc = (int32_t)r0[x0 + c] * 28 - (axial << 1) - diag;
        dst[x0 + c] = clamp255((acc + 8) >> 4);
      }
    }
  }
#else
  for (uint32_t y = 0u; y < th; y++) {
    const uint8_t *rm1 = VERT_BUF + (y > 0u ? y - 1u : 0u) * stride;
    const uint8_t *r0 = VERT_BUF + y * stride;
    const uint8_t *rp1 = VERT_BUF + (y + 1u < th ? y + 1u : th - 1u) * stride;
    uint8_t *dst = SHARP_BUF + y * stride;

    for (uint32_t x = 0u; x < tw; x++) {
      uint32_t xm1 = (x > 0u ? x - 1u : 0u) * 4u;
      uint32_t x0 = x * 4u;
      uint32_t xp1 = (x + 1u < tw ? x + 1u : tw - 1u) * 4u;

      for (uint32_t c = 0u; c < 4u; c++) {
        int32_t diag = (int32_t)rm1[xm1 + c] + (int32_t)rm1[xp1 + c] +
                       (int32_t)rp1[xm1 + c] + (int32_t)rp1[xp1 + c];
        int32_t axial = (int32_t)rm1[x0 + c] + (int32_t)rp1[x0 + c] +
                        (int32_t)r0[xm1 + c] + (int32_t)r0[xp1 + c];
        int32_t acc = (int32_t)r0[x0 + c] * 28 - (axial << 1) - diag;
        dst[x0 + c] = clamp255((acc + 8) >> 4);
      }
    }
  }
#endif
}

static uint32_t stage_qoi_encode(uint32_t tw, uint32_t th) {
  OUTPUT_BUF[0] = 0x71u;
  OUTPUT_BUF[1] = 0x6fu;
  OUTPUT_BUF[2] = 0x69u;
  OUTPUT_BUF[3] = 0x66u;
  OUTPUT_BUF[4] = (uint8_t)((tw >> 24) & 0xffu);
  OUTPUT_BUF[5] = (uint8_t)((tw >> 16) & 0xffu);
  OUTPUT_BUF[6] = (uint8_t)((tw >> 8) & 0xffu);
  OUTPUT_BUF[7] = (uint8_t)(tw & 0xffu);
  OUTPUT_BUF[8] = (uint8_t)((th >> 24) & 0xffu);
  OUTPUT_BUF[9] = (uint8_t)((th >> 16) & 0xffu);
  OUTPUT_BUF[10] = (uint8_t)((th >> 8) & 0xffu);
  OUTPUT_BUF[11] = (uint8_t)(th & 0xffu);
  OUTPUT_BUF[12] = 4u;
  OUTPUT_BUF[13] = 0u;
  uint32_t pos = 14u;

  uint32_t index[64];
  for (uint32_t i = 0u; i < 64u; i++) index[i] = 0u;

  uint8_t pr = 0u, pg = 0u, pb = 0u, pa = 255u;
  uint32_t prev_px = 0xff000000u;
  uint32_t run = 0u;
  uint32_t pixel_count = tw * th;

  for (uint32_t i = 0u; i < pixel_count; i++) {
    uint32_t off = i * 4u;
    uint8_t r = SHARP_BUF[off];
    uint8_t g = SHARP_BUF[off + 1u];
    uint8_t b = SHARP_BUF[off + 2u];
    uint8_t a = SHARP_BUF[off + 3u];
    uint32_t px = (uint32_t)r | ((uint32_t)g << 8) | ((uint32_t)b << 16) | ((uint32_t)a << 24);

    if (px == prev_px) {
      run++;
      if (run == 62u || i == pixel_count - 1u) {
        OUTPUT_BUF[pos++] = (uint8_t)(0xc0u | (run - 1u));
        run = 0u;
      }
    } else {
      if (run > 0u) {
        OUTPUT_BUF[pos++] = (uint8_t)(0xc0u | (run - 1u));
        run = 0u;
      }
      uint32_t idx = ((uint32_t)r * 3u + (uint32_t)g * 5u + (uint32_t)b * 7u + (uint32_t)a * 11u) & 63u;
      if (index[idx] == px) {
        OUTPUT_BUF[pos++] = (uint8_t)idx;
      } else {
        index[idx] = px;
        if (a == pa) {
          int8_t vr = (int8_t)(r - pr);
          int8_t vg = (int8_t)(g - pg);
          int8_t vb = (int8_t)(b - pb);
          int8_t vg_r = (int8_t)(vr - vg);
          int8_t vg_b = (int8_t)(vb - vg);
          if (vr >= -2 && vr <= 1 && vg >= -2 && vg <= 1 && vb >= -2 && vb <= 1) {
            OUTPUT_BUF[pos++] = (uint8_t)(0x40 | ((vr + 2) << 4) | ((vg + 2) << 2) | (vb + 2));
          } else if (vg >= -32 && vg <= 31 && vg_r >= -8 && vg_r <= 7 && vg_b >= -8 && vg_b <= 7) {
            OUTPUT_BUF[pos++] = (uint8_t)(0x80 | (vg + 32));
            OUTPUT_BUF[pos++] = (uint8_t)(((vg_r + 8) << 4) | (vg_b + 8));
          } else {
            OUTPUT_BUF[pos++] = 0xfeu;
            OUTPUT_BUF[pos++] = r;
            OUTPUT_BUF[pos++] = g;
            OUTPUT_BUF[pos++] = b;
          }
        } else {
          OUTPUT_BUF[pos++] = 0xffu;
          OUTPUT_BUF[pos++] = r;
          OUTPUT_BUF[pos++] = g;
          OUTPUT_BUF[pos++] = b;
          OUTPUT_BUF[pos++] = a;
        }
      }
      pr = r;
      pg = g;
      pb = b;
      pa = a;
      prev_px = px;
    }
  }

  for (uint32_t i = 0u; i < 7u; i++) OUTPUT_BUF[pos++] = 0u;
  OUTPUT_BUF[pos++] = 1u;
  return pos;
}

uint32_t get_input_ptr(void) {
  return (uint32_t)(uintptr_t)INPUT_BUF;
}

uint32_t get_output_ptr(void) {
  return (uint32_t)(uintptr_t)OUTPUT_BUF;
}

uint32_t get_result_ptr(void) {
  return (uint32_t)(uintptr_t)RESULT_BUF;
}

uint32_t photo_thumbnail(uint32_t width, uint32_t height, uint32_t orient) {
  RESULT_BUF[0] = 0u;
  RESULT_BUF[1] = 0u;
  RESULT_BUF[2] = 0u;
  RESULT_BUF[3] = 0u;

  if (width < 4u || height < 4u || (width & 1u) != 0u || (height & 1u) != 0u) return 0u;
  if (width * height > MAX_PIXELS) return 0u;

  uint32_t ow = 0u;
  uint32_t oh = 0u;
  stage_exif_orient(width, height, orient, &ow, &oh);

  uint32_t tw = ow >> 1;
  uint32_t th = oh >> 1;
  stage_lanczos3_horiz(ow, oh, tw);
  stage_lanczos3_vert(tw, oh, th);
  stage_unsharp_mask(tw, th);

  uint32_t encoded_bytes = stage_qoi_encode(tw, th);
  uint32_t qoi_hash = 0x811c9dc5u;
  for (uint32_t i = 0u; i < encoded_bytes; i++) {
    qoi_hash = (qoi_hash ^ (uint32_t)OUTPUT_BUF[i]) * 0x01000193u;
  }

  RESULT_BUF[0] = tw;
  RESULT_BUF[1] = th;
  RESULT_BUF[2] = encoded_bytes;
  RESULT_BUF[3] = qoi_hash;
  return qoi_hash;
}
