#include <stdint.h>
#include <wasm_simd128.h>

// Track B SIMD128 ml-numeric-kernels — bit-identical across all 6 kernels
// (GEMM f32/i8, Conv f32/i8, Softmax f32/i8) with zero static data segments.

typedef unsigned char u8;
typedef signed char i8;
typedef unsigned int u32;
typedef int i32;

#define GEMM_M 8
#define GEMM_N 7
#define GEMM_K 9
#define CONV_H 8
#define CONV_W 8
#define CONV_IN 3
#define CONV_OUT 4
#define CONV_K 3
#define SM_ROWS 8
#define SM_COLS 16

static inline int all_finite_f32_vec(const float *p, i32 count) {
  const v128_t exp_mask = wasm_i32x4_const_splat(0x7f800000);
  v128_t bad = wasm_i32x4_const_splat(0);
  i32 i = 0;
  for (; i + 4 <= count; i += 4) {
    v128_t v = wasm_v128_load(p + i);
    bad = wasm_v128_or(bad, wasm_i32x4_eq(wasm_v128_and(v, exp_mask), exp_mask));
  }
  if (wasm_v128_any_true(bad)) return 0;
  for (; i < count; i++) {
    union { float f; u32 u; } bits;
    bits.f = p[i];
    if ((bits.u & 0x7f800000u) == 0x7f800000u) return 0;
  }
  return 1;
}

__attribute__((export_name("gemm_f32")))
i32 gemm_f32(const float *__restrict a, const float *__restrict b, float *__restrict out) {
  if (!all_finite_f32_vec(a, GEMM_M * GEMM_K)) return 1;
  if (!all_finite_f32_vec(b, GEMM_K * GEMM_N)) return 1;

  v128_t b0_lo = wasm_v128_load(b + 0 * 7), b0_hi = wasm_v128_load(b + 0 * 7 + 3);
  v128_t b1_lo = wasm_v128_load(b + 1 * 7), b1_hi = wasm_v128_load(b + 1 * 7 + 3);
  v128_t b2_lo = wasm_v128_load(b + 2 * 7), b2_hi = wasm_v128_load(b + 2 * 7 + 3);
  v128_t b3_lo = wasm_v128_load(b + 3 * 7), b3_hi = wasm_v128_load(b + 3 * 7 + 3);
  v128_t b4_lo = wasm_v128_load(b + 4 * 7), b4_hi = wasm_v128_load(b + 4 * 7 + 3);
  v128_t b5_lo = wasm_v128_load(b + 5 * 7), b5_hi = wasm_v128_load(b + 5 * 7 + 3);
  v128_t b6_lo = wasm_v128_load(b + 6 * 7), b6_hi = wasm_v128_load(b + 6 * 7 + 3);
  v128_t b7_lo = wasm_v128_load(b + 7 * 7), b7_hi = wasm_v128_load(b + 7 * 7 + 3);
  v128_t b8_lo = wasm_v128_load(b + 8 * 7), b8_hi = wasm_v128_load(b + 8 * 7 + 3);
  const v128_t v_zero = wasm_f32x4_const_splat(0.0f);

  for (i32 i = 0; i < GEMM_M; i++) {
    const float *ar = a + i * GEMM_K;
    v128_t a03 = wasm_v128_load(ar);
    v128_t a47 = wasm_v128_load(ar + 4);
    v128_t a8 = wasm_v128_load32_splat(ar + 8);

    v128_t s0 = wasm_i32x4_shuffle(a03, a03, 0, 0, 0, 0);
    v128_t c_lo = wasm_f32x4_add(v_zero, wasm_f32x4_mul(s0, b0_lo));
    v128_t c_hi = wasm_f32x4_add(v_zero, wasm_f32x4_mul(s0, b0_hi));
    v128_t s1 = wasm_i32x4_shuffle(a03, a03, 1, 1, 1, 1);
    c_lo = wasm_f32x4_add(c_lo, wasm_f32x4_mul(s1, b1_lo));
    c_hi = wasm_f32x4_add(c_hi, wasm_f32x4_mul(s1, b1_hi));
    v128_t s2 = wasm_i32x4_shuffle(a03, a03, 2, 2, 2, 2);
    c_lo = wasm_f32x4_add(c_lo, wasm_f32x4_mul(s2, b2_lo));
    c_hi = wasm_f32x4_add(c_hi, wasm_f32x4_mul(s2, b2_hi));
    v128_t s3 = wasm_i32x4_shuffle(a03, a03, 3, 3, 3, 3);
    c_lo = wasm_f32x4_add(c_lo, wasm_f32x4_mul(s3, b3_lo));
    c_hi = wasm_f32x4_add(c_hi, wasm_f32x4_mul(s3, b3_hi));
    v128_t s4 = wasm_i32x4_shuffle(a47, a47, 0, 0, 0, 0);
    c_lo = wasm_f32x4_add(c_lo, wasm_f32x4_mul(s4, b4_lo));
    c_hi = wasm_f32x4_add(c_hi, wasm_f32x4_mul(s4, b4_hi));
    v128_t s5 = wasm_i32x4_shuffle(a47, a47, 1, 1, 1, 1);
    c_lo = wasm_f32x4_add(c_lo, wasm_f32x4_mul(s5, b5_lo));
    c_hi = wasm_f32x4_add(c_hi, wasm_f32x4_mul(s5, b5_hi));
    v128_t s6 = wasm_i32x4_shuffle(a47, a47, 2, 2, 2, 2);
    c_lo = wasm_f32x4_add(c_lo, wasm_f32x4_mul(s6, b6_lo));
    c_hi = wasm_f32x4_add(c_hi, wasm_f32x4_mul(s6, b6_hi));
    v128_t s7 = wasm_i32x4_shuffle(a47, a47, 3, 3, 3, 3);
    c_lo = wasm_f32x4_add(c_lo, wasm_f32x4_mul(s7, b7_lo));
    c_hi = wasm_f32x4_add(c_hi, wasm_f32x4_mul(s7, b7_hi));
    c_lo = wasm_f32x4_add(c_lo, wasm_f32x4_mul(a8, b8_lo));
    c_hi = wasm_f32x4_add(c_hi, wasm_f32x4_mul(a8, b8_hi));

    wasm_v128_store(out + i * GEMM_N, wasm_f32x4_add(c_lo, v_zero));
    wasm_v128_store(out + i * GEMM_N + 3, wasm_f32x4_add(c_hi, v_zero));
  }
  return 0;
}

__attribute__((export_name("gemm_i8")))
void gemm_i8(const i8 *__restrict a, const i8 *__restrict b, i32 *__restrict out) {
  #define LOAD_BI8_ROW(K) \
    wasm_i16x8_extend_low_i8x16(wasm_i32x4_shuffle( \
      wasm_v128_load32_zero(b + (K) * 7), wasm_v128_load32_zero(b + (K) * 7 + 3), 0, 4, 0, 0))
  v128_t b0 = LOAD_BI8_ROW(0), b1 = LOAD_BI8_ROW(1), b2 = LOAD_BI8_ROW(2);
  v128_t b3 = LOAD_BI8_ROW(3), b4 = LOAD_BI8_ROW(4), b5 = LOAD_BI8_ROW(5);
  v128_t b6 = LOAD_BI8_ROW(6), b7 = LOAD_BI8_ROW(7), b8 = LOAD_BI8_ROW(8);
  #undef LOAD_BI8_ROW

  for (i32 i = 0; i < GEMM_M; i++) {
    const i8 *ar = a + i * GEMM_K;
    v128_t a07 = wasm_i16x8_extend_low_i8x16(wasm_v128_load64_zero(ar));
    v128_t s0 = wasm_i16x8_shuffle(a07, a07, 0, 0, 0, 0, 0, 0, 0, 0);
    v128_t c_lo = wasm_i32x4_extmul_low_i16x8(s0, b0);
    v128_t c_hi = wasm_i32x4_extmul_high_i16x8(s0, b0);
    #define STEP_GI8(IDX, BMAT) do { \
      v128_t sk = wasm_i16x8_shuffle(a07, a07, IDX, IDX, IDX, IDX, IDX, IDX, IDX, IDX); \
      c_lo = wasm_i32x4_add(c_lo, wasm_i32x4_extmul_low_i16x8(sk, BMAT)); \
      c_hi = wasm_i32x4_add(c_hi, wasm_i32x4_extmul_high_i16x8(sk, BMAT)); \
    } while (0)
    STEP_GI8(1, b1); STEP_GI8(2, b2); STEP_GI8(3, b3); STEP_GI8(4, b4);
    STEP_GI8(5, b5); STEP_GI8(6, b6); STEP_GI8(7, b7);
    #undef STEP_GI8
    v128_t s8 = wasm_i16x8_splat((int16_t)ar[8]);
    c_lo = wasm_i32x4_add(c_lo, wasm_i32x4_extmul_low_i16x8(s8, b8));
    c_hi = wasm_i32x4_add(c_hi, wasm_i32x4_extmul_high_i16x8(s8, b8));
    wasm_v128_store(out + i * GEMM_N, c_lo);
    wasm_v128_store(out + i * GEMM_N + 3, c_hi);
  }
}

__attribute__((export_name("conv_f32")))
i32 conv_f32(const float *__restrict input, const float *__restrict weights, float *__restrict out) {
  if (!all_finite_f32_vec(input, CONV_H * CONV_W * CONV_IN)) return 1;
  if (!all_finite_f32_vec(weights, CONV_K * CONV_K * CONV_IN * CONV_OUT)) return 1;

  const v128_t v_zero = wasm_f32x4_const_splat(0.0f);

  // Process all 8 pixels of each row y simultaneously (8 f32x4 accumulators = a0..a7).
  // Each weight vector w[ky][kx][c][0..3] is loaded ONCE per row and shared across
  // all valid x positions in strict (ky, kx, c) order -> 0 ULP bit-identical!
  for (i32 y = 0; y < CONV_H; y++) {
    const i32 ky0 = (y == 0) ? 1 : 0;
    const i32 ky1 = (y == CONV_H - 1) ? 2 : 3;
    v128_t a0 = v_zero, a1 = v_zero, a2 = v_zero, a3 = v_zero;
    v128_t a4 = v_zero, a5 = v_zero, a6 = v_zero, a7 = v_zero;

    for (i32 ky = ky0; ky < ky1; ky++) {
      const float *in_row = input + (y + ky - 1) * (CONV_W * CONV_IN);
      const float *w_ky = weights + ky * 36;

      // kx = 0 -> ix = x - 1, valid for x = 1..7 (ix = 0..6)
      for (i32 c = 0; c < 3; c++) {
        v128_t wv = wasm_v128_load(w_ky + 0 * 12 + c * 4);
        a1 = wasm_f32x4_add(a1, wasm_f32x4_mul(wasm_v128_load32_splat(in_row + 0 * 3 + c), wv));
        a2 = wasm_f32x4_add(a2, wasm_f32x4_mul(wasm_v128_load32_splat(in_row + 1 * 3 + c), wv));
        a3 = wasm_f32x4_add(a3, wasm_f32x4_mul(wasm_v128_load32_splat(in_row + 2 * 3 + c), wv));
        a4 = wasm_f32x4_add(a4, wasm_f32x4_mul(wasm_v128_load32_splat(in_row + 3 * 3 + c), wv));
        a5 = wasm_f32x4_add(a5, wasm_f32x4_mul(wasm_v128_load32_splat(in_row + 4 * 3 + c), wv));
        a6 = wasm_f32x4_add(a6, wasm_f32x4_mul(wasm_v128_load32_splat(in_row + 5 * 3 + c), wv));
        a7 = wasm_f32x4_add(a7, wasm_f32x4_mul(wasm_v128_load32_splat(in_row + 6 * 3 + c), wv));
      }
      // kx = 1 -> ix = x, valid for x = 0..7
      for (i32 c = 0; c < 3; c++) {
        v128_t wv = wasm_v128_load(w_ky + 1 * 12 + c * 4);
        a0 = wasm_f32x4_add(a0, wasm_f32x4_mul(wasm_v128_load32_splat(in_row + 0 * 3 + c), wv));
        a1 = wasm_f32x4_add(a1, wasm_f32x4_mul(wasm_v128_load32_splat(in_row + 1 * 3 + c), wv));
        a2 = wasm_f32x4_add(a2, wasm_f32x4_mul(wasm_v128_load32_splat(in_row + 2 * 3 + c), wv));
        a3 = wasm_f32x4_add(a3, wasm_f32x4_mul(wasm_v128_load32_splat(in_row + 3 * 3 + c), wv));
        a4 = wasm_f32x4_add(a4, wasm_f32x4_mul(wasm_v128_load32_splat(in_row + 4 * 3 + c), wv));
        a5 = wasm_f32x4_add(a5, wasm_f32x4_mul(wasm_v128_load32_splat(in_row + 5 * 3 + c), wv));
        a6 = wasm_f32x4_add(a6, wasm_f32x4_mul(wasm_v128_load32_splat(in_row + 6 * 3 + c), wv));
        a7 = wasm_f32x4_add(a7, wasm_f32x4_mul(wasm_v128_load32_splat(in_row + 7 * 3 + c), wv));
      }
      // kx = 2 -> ix = x + 1, valid for x = 0..6 (ix = 1..7)
      for (i32 c = 0; c < 3; c++) {
        v128_t wv = wasm_v128_load(w_ky + 2 * 12 + c * 4);
        a0 = wasm_f32x4_add(a0, wasm_f32x4_mul(wasm_v128_load32_splat(in_row + 1 * 3 + c), wv));
        a1 = wasm_f32x4_add(a1, wasm_f32x4_mul(wasm_v128_load32_splat(in_row + 2 * 3 + c), wv));
        a2 = wasm_f32x4_add(a2, wasm_f32x4_mul(wasm_v128_load32_splat(in_row + 3 * 3 + c), wv));
        a3 = wasm_f32x4_add(a3, wasm_f32x4_mul(wasm_v128_load32_splat(in_row + 4 * 3 + c), wv));
        a4 = wasm_f32x4_add(a4, wasm_f32x4_mul(wasm_v128_load32_splat(in_row + 5 * 3 + c), wv));
        a5 = wasm_f32x4_add(a5, wasm_f32x4_mul(wasm_v128_load32_splat(in_row + 6 * 3 + c), wv));
        a6 = wasm_f32x4_add(a6, wasm_f32x4_mul(wasm_v128_load32_splat(in_row + 7 * 3 + c), wv));
      }
    }

    float *orow = out + y * (CONV_W * CONV_OUT);
    wasm_v128_store(orow + 0 * 4, wasm_f32x4_add(a0, v_zero));
    wasm_v128_store(orow + 1 * 4, wasm_f32x4_add(a1, v_zero));
    wasm_v128_store(orow + 2 * 4, wasm_f32x4_add(a2, v_zero));
    wasm_v128_store(orow + 3 * 4, wasm_f32x4_add(a3, v_zero));
    wasm_v128_store(orow + 4 * 4, wasm_f32x4_add(a4, v_zero));
    wasm_v128_store(orow + 5 * 4, wasm_f32x4_add(a5, v_zero));
    wasm_v128_store(orow + 6 * 4, wasm_f32x4_add(a6, v_zero));
    wasm_v128_store(orow + 7 * 4, wasm_f32x4_add(a7, v_zero));
  }
  return 0;
}

__attribute__((export_name("conv_i8")))
void conv_i8(const i8 *__restrict input, const i8 *__restrict weights, i32 *__restrict out) {
  const v128_t v_zero = wasm_i32x4_const_splat(0);

  // Process all 8 pixels of each row y simultaneously in a0..a7.
  // Each weight vector w[ky][kx][c][0..3] is extended ONCE per row (8x fewer extends!).
  for (i32 y = 0; y < CONV_H; y++) {
    const i32 ky0 = (y == 0) ? 1 : 0;
    const i32 ky1 = (y == CONV_H - 1) ? 2 : 3;
    v128_t a0 = v_zero, a1 = v_zero, a2 = v_zero, a3 = v_zero;
    v128_t a4 = v_zero, a5 = v_zero, a6 = v_zero, a7 = v_zero;

    for (i32 ky = ky0; ky < ky1; ky++) {
      const i8 *in_row = input + (y + ky - 1) * (CONV_W * CONV_IN);
      const i8 *w_ky = weights + ky * 36;

      // kx = 0 -> x = 1..7 uses ix = 0..6
      {
        v128_t w01 = wasm_i16x8_extend_low_i8x16(wasm_v128_load64_zero(w_ky + 0));
        v128_t w2 = wasm_i16x8_extend_low_i8x16(wasm_v128_load32_zero(w_ky + 8));
        #define ACC_I8(ACC, IX) do { \
          ACC = wasm_i32x4_add(ACC, wasm_i32x4_extmul_low_i16x8(wasm_i16x8_splat((int16_t)in_row[(IX)*3+0]), w01)); \
          ACC = wasm_i32x4_add(ACC, wasm_i32x4_extmul_high_i16x8(wasm_i16x8_splat((int16_t)in_row[(IX)*3+1]), w01)); \
          ACC = wasm_i32x4_add(ACC, wasm_i32x4_extmul_low_i16x8(wasm_i16x8_splat((int16_t)in_row[(IX)*3+2]), w2)); \
        } while (0)
        ACC_I8(a1, 0); ACC_I8(a2, 1); ACC_I8(a3, 2); ACC_I8(a4, 3);
        ACC_I8(a5, 4); ACC_I8(a6, 5); ACC_I8(a7, 6);
      }
      // kx = 1 -> x = 0..7 uses ix = 0..7
      {
        v128_t w01 = wasm_i16x8_extend_low_i8x16(wasm_v128_load64_zero(w_ky + 12));
        v128_t w2 = wasm_i16x8_extend_low_i8x16(wasm_v128_load32_zero(w_ky + 20));
        ACC_I8(a0, 0); ACC_I8(a1, 1); ACC_I8(a2, 2); ACC_I8(a3, 3);
        ACC_I8(a4, 4); ACC_I8(a5, 5); ACC_I8(a6, 6); ACC_I8(a7, 7);
      }
      // kx = 2 -> x = 0..6 uses ix = 1..7
      {
        v128_t w01 = wasm_i16x8_extend_low_i8x16(wasm_v128_load64_zero(w_ky + 24));
        v128_t w2 = wasm_i16x8_extend_low_i8x16(wasm_v128_load32_zero(w_ky + 32));
        ACC_I8(a0, 1); ACC_I8(a1, 2); ACC_I8(a2, 3); ACC_I8(a3, 4);
        ACC_I8(a4, 5); ACC_I8(a5, 6); ACC_I8(a6, 7);
        #undef ACC_I8
      }
    }

    i32 *orow = out + y * (CONV_W * CONV_OUT);
    wasm_v128_store(orow + 0 * 4, a0);
    wasm_v128_store(orow + 1 * 4, a1);
    wasm_v128_store(orow + 2 * 4, a2);
    wasm_v128_store(orow + 3 * 4, a3);
    wasm_v128_store(orow + 4 * 4, a4);
    wasm_v128_store(orow + 5 * 4, a5);
    wasm_v128_store(orow + 6 * 4, a6);
    wasm_v128_store(orow + 7 * 4, a7);
  }
}

__attribute__((export_name("softmax_f32")))
i32 softmax_f32(const float *__restrict input, float *__restrict out) {
  if (!all_finite_f32_vec(input, SM_ROWS * SM_COLS)) return 1;

  const v128_t v_m8 = wasm_f32x4_const_splat(-8.0f);
  const v128_t v_zero = wasm_f32x4_const_splat(0.0f);
  const v128_t v_one = wasm_f32x4_const_splat(1.0f);
  const v128_t v_inv256 = wasm_f32x4_const_splat(1.0f / 256.0f);

  for (i32 r = 0; r < SM_ROWS; r++) {
    const float *in = input + r * SM_COLS;
    float *o = out + r * SM_COLS;
    v128_t v0 = wasm_v128_load(in + 0);
    v128_t v1 = wasm_v128_load(in + 4);
    v128_t v2 = wasm_v128_load(in + 8);
    v128_t v3 = wasm_v128_load(in + 12);

    v128_t m = wasm_f32x4_pmax(wasm_f32x4_pmax(v0, v1), wasm_f32x4_pmax(v2, v3));
    m = wasm_f32x4_pmax(m, wasm_i32x4_shuffle(m, m, 2, 3, 0, 1));
    m = wasm_f32x4_pmax(m, wasm_i32x4_shuffle(m, m, 1, 0, 3, 2));

    v128_t y0 = wasm_f32x4_add(v_one, wasm_f32x4_mul(wasm_f32x4_pmin(wasm_f32x4_pmax(wasm_f32x4_sub(v0, m), v_m8), v_zero), v_inv256));
    v128_t y1 = wasm_f32x4_add(v_one, wasm_f32x4_mul(wasm_f32x4_pmin(wasm_f32x4_pmax(wasm_f32x4_sub(v1, m), v_m8), v_zero), v_inv256));
    v128_t y2 = wasm_f32x4_add(v_one, wasm_f32x4_mul(wasm_f32x4_pmin(wasm_f32x4_pmax(wasm_f32x4_sub(v2, m), v_m8), v_zero), v_inv256));
    v128_t y3 = wasm_f32x4_add(v_one, wasm_f32x4_mul(wasm_f32x4_pmin(wasm_f32x4_pmax(wasm_f32x4_sub(v3, m), v_m8), v_zero), v_inv256));

    for (i32 sq = 0; sq < 8; sq++) {
      y0 = wasm_f32x4_mul(y0, y0);
      y1 = wasm_f32x4_mul(y1, y1);
      y2 = wasm_f32x4_mul(y2, y2);
      y3 = wasm_f32x4_mul(y3, y3);
    }

    float sum = 0.0f;
    sum += wasm_f32x4_extract_lane(y0, 0);
    sum += wasm_f32x4_extract_lane(y0, 1);
    sum += wasm_f32x4_extract_lane(y0, 2);
    sum += wasm_f32x4_extract_lane(y0, 3);
    sum += wasm_f32x4_extract_lane(y1, 0);
    sum += wasm_f32x4_extract_lane(y1, 1);
    sum += wasm_f32x4_extract_lane(y1, 2);
    sum += wasm_f32x4_extract_lane(y1, 3);
    sum += wasm_f32x4_extract_lane(y2, 0);
    sum += wasm_f32x4_extract_lane(y2, 1);
    sum += wasm_f32x4_extract_lane(y2, 2);
    sum += wasm_f32x4_extract_lane(y2, 3);
    sum += wasm_f32x4_extract_lane(y3, 0);
    sum += wasm_f32x4_extract_lane(y3, 1);
    sum += wasm_f32x4_extract_lane(y3, 2);
    sum += wasm_f32x4_extract_lane(y3, 3);

    v128_t vsum = wasm_f32x4_splat(sum);
    wasm_v128_store(o + 0, wasm_f32x4_add(wasm_f32x4_div(y0, vsum), v_zero));
    wasm_v128_store(o + 4, wasm_f32x4_add(wasm_f32x4_div(y1, vsum), v_zero));
    wasm_v128_store(o + 8, wasm_f32x4_add(wasm_f32x4_div(y2, vsum), v_zero));
    wasm_v128_store(o + 12, wasm_f32x4_add(wasm_f32x4_div(y3, vsum), v_zero));
  }
  return 0;
}

__attribute__((export_name("softmax_i8")))
void softmax_i8(const i8 *__restrict input, u8 *__restrict out) {
  const v128_t v_zero = wasm_i8x16_const_splat(0);
  const v128_t v_eight = wasm_i8x16_const_splat(8);
  const v128_t v_lut_lo = wasm_i8x16_const(0, 94, 35, 13, 5, 2, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0);
  const v128_t v_256 = wasm_i16x8_const_splat(256);
  const v128_t v_255 = wasm_i32x4_const_splat(255);

  for (i32 r = 0; r < SM_ROWS; r++) {
    const i8 *in = input + r * SM_COLS;
    u8 *o = out + r * SM_COLS;

    v128_t row = wasm_v128_load(in);
    v128_t m = wasm_i8x16_max(row, wasm_i8x16_shuffle(row, row, 8,9,10,11,12,13,14,15, 0,1,2,3,4,5,6,7));
    m = wasm_i8x16_max(m, wasm_i8x16_shuffle(m, m, 4,5,6,7, 0,1,2,3, 12,13,14,15, 8,9,10,11));
    m = wasm_i8x16_max(m, wasm_i8x16_shuffle(m, m, 2,3, 0,1, 6,7, 4,5, 10,11, 8,9, 14,15, 12,13));
    m = wasm_i8x16_max(m, wasm_i8x16_shuffle(m, m, 1,0, 3,2, 5,4, 7,6, 9,8, 11,10, 13,12, 15,14));

    i32 max_index = __builtin_ctz((u32)wasm_i8x16_bitmask(wasm_i8x16_eq(row, m)));

    v128_t d = wasm_u8x16_min(wasm_i8x16_sub(m, row), v_eight);
    v128_t w_lo_b = wasm_i8x16_swizzle(v_lut_lo, d);
    v128_t is_z = wasm_i8x16_eq(d, v_zero);

    v128_t w_lo = wasm_i16x8_add(wasm_u16x8_extend_low_u8x16(w_lo_b),
                                 wasm_v128_and(wasm_i16x8_extend_low_i8x16(is_z), v_256));
    v128_t w_hi = wasm_i16x8_add(wasm_u16x8_extend_high_u8x16(w_lo_b),
                                 wasm_v128_and(wasm_i16x8_extend_high_i8x16(is_z), v_256));

    v128_t w_sum8 = wasm_i16x8_add(w_lo, w_hi);
    v128_t w_sum4 = wasm_i32x4_extadd_pairwise_i16x8(w_sum8);
    i32 sum = wasm_i32x4_extract_lane(w_sum4, 0) + wasm_i32x4_extract_lane(w_sum4, 1)
            + wasm_i32x4_extract_lane(w_sum4, 2) + wasm_i32x4_extract_lane(w_sum4, 3);

    v128_t v_half = wasm_i32x4_splat(sum >> 1);
    v128_t v_fsum = wasm_f32x4_splat((float)sum);

    v128_t q0 = wasm_u32x4_trunc_sat_f32x4(wasm_f32x4_div(
        wasm_f32x4_convert_i32x4(wasm_i32x4_add(wasm_i32x4_mul(wasm_u32x4_extend_low_u16x8(w_lo), v_255), v_half)), v_fsum));
    v128_t q1 = wasm_u32x4_trunc_sat_f32x4(wasm_f32x4_div(
        wasm_f32x4_convert_i32x4(wasm_i32x4_add(wasm_i32x4_mul(wasm_u32x4_extend_high_u16x8(w_lo), v_255), v_half)), v_fsum));
    v128_t q2 = wasm_u32x4_trunc_sat_f32x4(wasm_f32x4_div(
        wasm_f32x4_convert_i32x4(wasm_i32x4_add(wasm_i32x4_mul(wasm_u32x4_extend_low_u16x8(w_hi), v_255), v_half)), v_fsum));
    v128_t q3 = wasm_u32x4_trunc_sat_f32x4(wasm_f32x4_div(
        wasm_f32x4_convert_i32x4(wasm_i32x4_add(wasm_i32x4_mul(wasm_u32x4_extend_high_u16x8(w_hi), v_255), v_half)), v_fsum));

    v128_t qsum = wasm_i32x4_add(wasm_i32x4_add(q0, q1), wasm_i32x4_add(q2, q3));
    i32 quantized = wasm_i32x4_extract_lane(qsum, 0) + wasm_i32x4_extract_lane(qsum, 1)
                  + wasm_i32x4_extract_lane(qsum, 2) + wasm_i32x4_extract_lane(qsum, 3);

    v128_t q_u8 = wasm_u8x16_narrow_i16x8(wasm_u16x8_narrow_i32x4(q0, q1), wasm_u16x8_narrow_i32x4(q2, q3));
    wasm_v128_store(o, q_u8);
    o[max_index] = (u8)((i32)o[max_index] + 255 - quantized);
  }
}
