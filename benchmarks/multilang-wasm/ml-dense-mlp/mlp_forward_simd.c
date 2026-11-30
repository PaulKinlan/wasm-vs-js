#include <stdint.h>
#include <wasm_simd128.h>

// Track B SIMD128 ml-dense-mlp kernel — bit-identical to Track A C & JS oracle.
// - Register-blocked 4x16 f32x4 GEMM in strict ascending i = 0..width-1 order
//   with 4x i-unrolling via v128 loads of x[bi][i..i+3] and lane-splat shuffles
//   (4 batch rows share each weight vector; accumulators stay in v128 registers).
// - 4-chain ILP f64x2 GELU-tanh evaluating 8 elements per iteration with
//   exact IEEE-754 f64x2 Horner polynomial and bit-shifted 2^k scaling.
// - Uses only v128.const immediates (zero static memory data segments).

#define INFINITY (__builtin_inf())
#define LN2 0.6931471805599453

static inline double pow2_exact_scalar(int k) {
  uint64_t bits = ((uint64_t)(k + 1023)) << 52;
  double out;
  __builtin_memcpy(&out, &bits, 8);
  return out;
}

static inline double frozen_exp_scalar(double x) {
  if (x != x) return x;
  if (x > 709.7827) return INFINITY;
  if (x < -708.39) return 0.0;
  double k = __builtin_floor(x / LN2 + 0.5);
  double r = x - k * LN2;
  double p = 0.00000000208767569878681;
  p = p * r + 0.000000025052108385441718;
  p = p * r + 0.0000002755731922398589;
  p = p * r + 0.0000027557319223985893;
  p = p * r + 0.0000248015873015873;
  p = p * r + 0.0001984126984126984;
  p = p * r + 0.001388888888888889;
  p = p * r + 0.008333333333333333;
  p = p * r + 0.041666666666666664;
  p = p * r + 0.16666666666666666;
  p = p * r + 0.5;
  p = p * r + 1.0;
  p = p * r + 1.0;
  return p * pow2_exact_scalar((int)k);
}

static inline double gelu_frozen_scalar(double p) {
  double inner = 0.7978845608028654 * (p + 0.044715 * ((p * p) * p));
  double t;
  if (inner != inner) t = inner;
  else if (inner >= 9.011) t = 1.0;
  else if (inner <= -9.011) t = -1.0;
  else t = 1.0 - 2.0 / (frozen_exp_scalar(2.0 * inner) + 1.0);
  return 0.5 * p * (1.0 + t);
}

static inline v128_t gelu_f64x2_fast(v128_t p, v128_t inner) {
  const v128_t v_ln2 = wasm_f64x2_const_splat(LN2);
  const v128_t v_half = wasm_f64x2_const_splat(0.5);
  const v128_t v_one = wasm_f64x2_const_splat(1.0);
  const v128_t v_two = wasm_f64x2_const_splat(2.0);
  v128_t x = wasm_f64x2_mul(v_two, inner);
  v128_t k = wasm_f64x2_floor(wasm_f64x2_add(wasm_f64x2_div(x, v_ln2), v_half));
  v128_t r = wasm_f64x2_sub(x, wasm_f64x2_mul(k, v_ln2));
  v128_t poly = wasm_f64x2_const_splat(0.00000000208767569878681);
  poly = wasm_f64x2_add(wasm_f64x2_mul(poly, r), wasm_f64x2_const_splat(0.000000025052108385441718));
  poly = wasm_f64x2_add(wasm_f64x2_mul(poly, r), wasm_f64x2_const_splat(0.0000002755731922398589));
  poly = wasm_f64x2_add(wasm_f64x2_mul(poly, r), wasm_f64x2_const_splat(0.0000027557319223985893));
  poly = wasm_f64x2_add(wasm_f64x2_mul(poly, r), wasm_f64x2_const_splat(0.0000248015873015873));
  poly = wasm_f64x2_add(wasm_f64x2_mul(poly, r), wasm_f64x2_const_splat(0.0001984126984126984));
  poly = wasm_f64x2_add(wasm_f64x2_mul(poly, r), wasm_f64x2_const_splat(0.001388888888888889));
  poly = wasm_f64x2_add(wasm_f64x2_mul(poly, r), wasm_f64x2_const_splat(0.008333333333333333));
  poly = wasm_f64x2_add(wasm_f64x2_mul(poly, r), wasm_f64x2_const_splat(0.041666666666666664));
  poly = wasm_f64x2_add(wasm_f64x2_mul(poly, r), wasm_f64x2_const_splat(0.16666666666666666));
  poly = wasm_f64x2_add(wasm_f64x2_mul(poly, r), v_half);
  poly = wasm_f64x2_add(wasm_f64x2_mul(poly, r), v_one);
  poly = wasm_f64x2_add(wasm_f64x2_mul(poly, r), v_one);
  v128_t pow2k = wasm_i64x2_shl(
      wasm_i64x2_extend_low_i32x4(wasm_i32x4_add(wasm_i32x4_trunc_sat_f64x2_zero(k), wasm_i32x4_const_splat(1023))),
      52);
  v128_t ex = wasm_f64x2_mul(poly, pow2k);
  v128_t t = wasm_f64x2_sub(v_one, wasm_f64x2_div(v_two, wasm_f64x2_add(ex, v_one)));
  return wasm_f64x2_mul(wasm_f64x2_mul(v_half, p), wasm_f64x2_add(v_one, t));
}

static void gelu_in_place(float *__restrict buffer, uint32_t len) {
  const v128_t v_c0 = wasm_f64x2_const_splat(0.7978845608028654);
  const v128_t v_c1 = wasm_f64x2_const_splat(0.044715);
  const v128_t v_lim = wasm_f64x2_const_splat(9.011);
  const v128_t v_ln2 = wasm_f64x2_const_splat(LN2);
  const v128_t v_half = wasm_f64x2_const_splat(0.5);
  const v128_t v_one = wasm_f64x2_const_splat(1.0);
  const v128_t v_two = wasm_f64x2_const_splat(2.0);
  const v128_t v_bias = wasm_i32x4_const_splat(1023);
  const v128_t v_zero_f32 = wasm_f32x4_const_splat(0.0f);

  uint32_t idx = 0;
  for (; idx + 8u <= len; idx += 8u) {
    v128_t fa = wasm_v128_load(buffer + idx);
    v128_t fb = wasm_v128_load(buffer + idx + 4u);
    v128_t p0 = wasm_f64x2_promote_low_f32x4(fa);
    v128_t p1 = wasm_f64x2_promote_low_f32x4(wasm_i32x4_shuffle(fa, fa, 2, 3, 2, 3));
    v128_t p2 = wasm_f64x2_promote_low_f32x4(fb);
    v128_t p3 = wasm_f64x2_promote_low_f32x4(wasm_i32x4_shuffle(fb, fb, 2, 3, 2, 3));

    v128_t in0 = wasm_f64x2_mul(v_c0, wasm_f64x2_add(p0, wasm_f64x2_mul(v_c1, wasm_f64x2_mul(wasm_f64x2_mul(p0, p0), p0))));
    v128_t in1 = wasm_f64x2_mul(v_c0, wasm_f64x2_add(p1, wasm_f64x2_mul(v_c1, wasm_f64x2_mul(wasm_f64x2_mul(p1, p1), p1))));
    v128_t in2 = wasm_f64x2_mul(v_c0, wasm_f64x2_add(p2, wasm_f64x2_mul(v_c1, wasm_f64x2_mul(wasm_f64x2_mul(p2, p2), p2))));
    v128_t in3 = wasm_f64x2_mul(v_c0, wasm_f64x2_add(p3, wasm_f64x2_mul(v_c1, wasm_f64x2_mul(wasm_f64x2_mul(p3, p3), p3))));

    v128_t m0 = wasm_f64x2_lt(wasm_f64x2_abs(in0), v_lim);
    v128_t m1 = wasm_f64x2_lt(wasm_f64x2_abs(in1), v_lim);
    v128_t m2 = wasm_f64x2_lt(wasm_f64x2_abs(in2), v_lim);
    v128_t m3 = wasm_f64x2_lt(wasm_f64x2_abs(in3), v_lim);
    v128_t res0, res1, res2, res3;
    if (wasm_i64x2_all_true(wasm_v128_and(wasm_v128_and(m0, m1), wasm_v128_and(m2, m3)))) {
      v128_t x0 = wasm_f64x2_mul(v_two, in0), x1 = wasm_f64x2_mul(v_two, in1);
      v128_t x2 = wasm_f64x2_mul(v_two, in2), x3 = wasm_f64x2_mul(v_two, in3);
      v128_t k0 = wasm_f64x2_floor(wasm_f64x2_add(wasm_f64x2_div(x0, v_ln2), v_half));
      v128_t k1 = wasm_f64x2_floor(wasm_f64x2_add(wasm_f64x2_div(x1, v_ln2), v_half));
      v128_t k2 = wasm_f64x2_floor(wasm_f64x2_add(wasm_f64x2_div(x2, v_ln2), v_half));
      v128_t k3 = wasm_f64x2_floor(wasm_f64x2_add(wasm_f64x2_div(x3, v_ln2), v_half));
      v128_t r0 = wasm_f64x2_sub(x0, wasm_f64x2_mul(k0, v_ln2));
      v128_t r1 = wasm_f64x2_sub(x1, wasm_f64x2_mul(k1, v_ln2));
      v128_t r2 = wasm_f64x2_sub(x2, wasm_f64x2_mul(k2, v_ln2));
      v128_t r3 = wasm_f64x2_sub(x3, wasm_f64x2_mul(k3, v_ln2));

      v128_t poly0 = wasm_f64x2_const_splat(0.00000000208767569878681);
      v128_t poly1 = poly0, poly2 = poly0, poly3 = poly0;
      #define HS4(C) do { \
        v128_t vc = wasm_f64x2_const_splat(C); \
        poly0 = wasm_f64x2_add(wasm_f64x2_mul(poly0, r0), vc); \
        poly1 = wasm_f64x2_add(wasm_f64x2_mul(poly1, r1), vc); \
        poly2 = wasm_f64x2_add(wasm_f64x2_mul(poly2, r2), vc); \
        poly3 = wasm_f64x2_add(wasm_f64x2_mul(poly3, r3), vc); \
      } while (0)
      HS4(0.000000025052108385441718); HS4(0.0000002755731922398589);
      HS4(0.0000027557319223985893); HS4(0.0000248015873015873);
      HS4(0.0001984126984126984); HS4(0.001388888888888889);
      HS4(0.008333333333333333); HS4(0.041666666666666664);
      HS4(0.16666666666666666);
      #undef HS4
      poly0 = wasm_f64x2_add(wasm_f64x2_mul(poly0, r0), v_half);
      poly1 = wasm_f64x2_add(wasm_f64x2_mul(poly1, r1), v_half);
      poly2 = wasm_f64x2_add(wasm_f64x2_mul(poly2, r2), v_half);
      poly3 = wasm_f64x2_add(wasm_f64x2_mul(poly3, r3), v_half);
      poly0 = wasm_f64x2_add(wasm_f64x2_mul(poly0, r0), v_one);
      poly1 = wasm_f64x2_add(wasm_f64x2_mul(poly1, r1), v_one);
      poly2 = wasm_f64x2_add(wasm_f64x2_mul(poly2, r2), v_one);
      poly3 = wasm_f64x2_add(wasm_f64x2_mul(poly3, r3), v_one);
      poly0 = wasm_f64x2_add(wasm_f64x2_mul(poly0, r0), v_one);
      poly1 = wasm_f64x2_add(wasm_f64x2_mul(poly1, r1), v_one);
      poly2 = wasm_f64x2_add(wasm_f64x2_mul(poly2, r2), v_one);
      poly3 = wasm_f64x2_add(wasm_f64x2_mul(poly3, r3), v_one);

      v128_t pow2k0 = wasm_i64x2_shl(wasm_i64x2_extend_low_i32x4(wasm_i32x4_add(wasm_i32x4_trunc_sat_f64x2_zero(k0), v_bias)), 52);
      v128_t pow2k1 = wasm_i64x2_shl(wasm_i64x2_extend_low_i32x4(wasm_i32x4_add(wasm_i32x4_trunc_sat_f64x2_zero(k1), v_bias)), 52);
      v128_t pow2k2 = wasm_i64x2_shl(wasm_i64x2_extend_low_i32x4(wasm_i32x4_add(wasm_i32x4_trunc_sat_f64x2_zero(k2), v_bias)), 52);
      v128_t pow2k3 = wasm_i64x2_shl(wasm_i64x2_extend_low_i32x4(wasm_i32x4_add(wasm_i32x4_trunc_sat_f64x2_zero(k3), v_bias)), 52);
      v128_t t0 = wasm_f64x2_sub(v_one, wasm_f64x2_div(v_two, wasm_f64x2_add(wasm_f64x2_mul(poly0, pow2k0), v_one)));
      v128_t t1 = wasm_f64x2_sub(v_one, wasm_f64x2_div(v_two, wasm_f64x2_add(wasm_f64x2_mul(poly1, pow2k1), v_one)));
      v128_t t2 = wasm_f64x2_sub(v_one, wasm_f64x2_div(v_two, wasm_f64x2_add(wasm_f64x2_mul(poly2, pow2k2), v_one)));
      v128_t t3 = wasm_f64x2_sub(v_one, wasm_f64x2_div(v_two, wasm_f64x2_add(wasm_f64x2_mul(poly3, pow2k3), v_one)));
      res0 = wasm_f64x2_mul(wasm_f64x2_mul(v_half, p0), wasm_f64x2_add(v_one, t0));
      res1 = wasm_f64x2_mul(wasm_f64x2_mul(v_half, p1), wasm_f64x2_add(v_one, t1));
      res2 = wasm_f64x2_mul(wasm_f64x2_mul(v_half, p2), wasm_f64x2_add(v_one, t2));
      res3 = wasm_f64x2_mul(wasm_f64x2_mul(v_half, p3), wasm_f64x2_add(v_one, t3));
    } else {
      res0 = wasm_i64x2_all_true(m0) ? gelu_f64x2_fast(p0, in0) : wasm_f64x2_make(gelu_frozen_scalar(wasm_f64x2_extract_lane(p0, 0)), gelu_frozen_scalar(wasm_f64x2_extract_lane(p0, 1)));
      res1 = wasm_i64x2_all_true(m1) ? gelu_f64x2_fast(p1, in1) : wasm_f64x2_make(gelu_frozen_scalar(wasm_f64x2_extract_lane(p1, 0)), gelu_frozen_scalar(wasm_f64x2_extract_lane(p1, 1)));
      res2 = wasm_i64x2_all_true(m2) ? gelu_f64x2_fast(p2, in2) : wasm_f64x2_make(gelu_frozen_scalar(wasm_f64x2_extract_lane(p2, 0)), gelu_frozen_scalar(wasm_f64x2_extract_lane(p2, 1)));
      res3 = wasm_i64x2_all_true(m3) ? gelu_f64x2_fast(p3, in3) : wasm_f64x2_make(gelu_frozen_scalar(wasm_f64x2_extract_lane(p3, 0)), gelu_frozen_scalar(wasm_f64x2_extract_lane(p3, 1)));
    }
    v128_t d0 = wasm_f32x4_demote_f64x2_zero(res0), d1 = wasm_f32x4_demote_f64x2_zero(res1);
    v128_t d2 = wasm_f32x4_demote_f64x2_zero(res2), d3 = wasm_f32x4_demote_f64x2_zero(res3);
    wasm_v128_store(buffer + idx, wasm_f32x4_add(wasm_i32x4_shuffle(d0, d1, 0, 1, 4, 5), v_zero_f32));
    wasm_v128_store(buffer + idx + 4u, wasm_f32x4_add(wasm_i32x4_shuffle(d2, d3, 0, 1, 4, 5), v_zero_f32));
  }
  for (; idx < len; idx++) buffer[idx] = (float)gelu_frozen_scalar((double)buffer[idx]) + 0.0f;
}

#define MAC4X16(WP, VX0, VX1, VX2, VX3) do { \
  v128_t w0 = wasm_v128_load((WP) + 0u); \
  v128_t w1 = wasm_v128_load((WP) + 4u); \
  v128_t w2 = wasm_v128_load((WP) + 8u); \
  v128_t w3 = wasm_v128_load((WP) + 12u); \
  c00 = wasm_f32x4_add(c00, wasm_f32x4_mul((VX0), w0)); \
  c01 = wasm_f32x4_add(c01, wasm_f32x4_mul((VX0), w1)); \
  c02 = wasm_f32x4_add(c02, wasm_f32x4_mul((VX0), w2)); \
  c03 = wasm_f32x4_add(c03, wasm_f32x4_mul((VX0), w3)); \
  c10 = wasm_f32x4_add(c10, wasm_f32x4_mul((VX1), w0)); \
  c11 = wasm_f32x4_add(c11, wasm_f32x4_mul((VX1), w1)); \
  c12 = wasm_f32x4_add(c12, wasm_f32x4_mul((VX1), w2)); \
  c13 = wasm_f32x4_add(c13, wasm_f32x4_mul((VX1), w3)); \
  c20 = wasm_f32x4_add(c20, wasm_f32x4_mul((VX2), w0)); \
  c21 = wasm_f32x4_add(c21, wasm_f32x4_mul((VX2), w1)); \
  c22 = wasm_f32x4_add(c22, wasm_f32x4_mul((VX2), w2)); \
  c23 = wasm_f32x4_add(c23, wasm_f32x4_mul((VX2), w3)); \
  c30 = wasm_f32x4_add(c30, wasm_f32x4_mul((VX3), w0)); \
  c31 = wasm_f32x4_add(c31, wasm_f32x4_mul((VX3), w1)); \
  c32 = wasm_f32x4_add(c32, wasm_f32x4_mul((VX3), w2)); \
  c33 = wasm_f32x4_add(c33, wasm_f32x4_mul((VX3), w3)); \
} while (0)

static void linear_layer_f32(
    const float *__restrict x, const float *__restrict w,
    const float *__restrict bias, float *__restrict y,
    uint32_t batch, uint32_t width) {
  const v128_t v_zero = wasm_f32x4_const_splat(0.0f);
  uint32_t bi = 0;

  for (; bi + 4u <= batch; bi += 4u) {
    const float *__restrict x0 = x + (bi + 0u) * width;
    const float *__restrict x1 = x + (bi + 1u) * width;
    const float *__restrict x2 = x + (bi + 2u) * width;
    const float *__restrict x3 = x + (bi + 3u) * width;
    float *__restrict y0 = y + (bi + 0u) * width;
    float *__restrict y1 = y + (bi + 1u) * width;
    float *__restrict y2 = y + (bi + 2u) * width;
    float *__restrict y3 = y + (bi + 3u) * width;

    uint32_t o = 0;
    for (; o + 16u <= width; o += 16u) {
      v128_t b0 = wasm_v128_load(bias + o + 0u);
      v128_t b1 = wasm_v128_load(bias + o + 4u);
      v128_t b2 = wasm_v128_load(bias + o + 8u);
      v128_t b3 = wasm_v128_load(bias + o + 12u);

      v128_t c00 = b0, c01 = b1, c02 = b2, c03 = b3;
      v128_t c10 = b0, c11 = b1, c12 = b2, c13 = b3;
      v128_t c20 = b0, c21 = b1, c22 = b2, c23 = b3;
      v128_t c30 = b0, c31 = b1, c32 = b2, c33 = b3;

      const float *__restrict wp = w + o;
      uint32_t i = 0;
      for (; i + 4u <= width; i += 4u) {
        v128_t r0 = wasm_v128_load(x0 + i);
        v128_t r1 = wasm_v128_load(x1 + i);
        v128_t r2 = wasm_v128_load(x2 + i);
        v128_t r3 = wasm_v128_load(x3 + i);

        MAC4X16(wp, wasm_i32x4_shuffle(r0, r0, 0, 0, 0, 0), wasm_i32x4_shuffle(r1, r1, 0, 0, 0, 0),
                wasm_i32x4_shuffle(r2, r2, 0, 0, 0, 0), wasm_i32x4_shuffle(r3, r3, 0, 0, 0, 0));
        wp += width;
        MAC4X16(wp, wasm_i32x4_shuffle(r0, r0, 1, 1, 1, 1), wasm_i32x4_shuffle(r1, r1, 1, 1, 1, 1),
                wasm_i32x4_shuffle(r2, r2, 1, 1, 1, 1), wasm_i32x4_shuffle(r3, r3, 1, 1, 1, 1));
        wp += width;
        MAC4X16(wp, wasm_i32x4_shuffle(r0, r0, 2, 2, 2, 2), wasm_i32x4_shuffle(r1, r1, 2, 2, 2, 2),
                wasm_i32x4_shuffle(r2, r2, 2, 2, 2, 2), wasm_i32x4_shuffle(r3, r3, 2, 2, 2, 2));
        wp += width;
        MAC4X16(wp, wasm_i32x4_shuffle(r0, r0, 3, 3, 3, 3), wasm_i32x4_shuffle(r1, r1, 3, 3, 3, 3),
                wasm_i32x4_shuffle(r2, r2, 3, 3, 3, 3), wasm_i32x4_shuffle(r3, r3, 3, 3, 3, 3));
        wp += width;
      }
      for (; i < width; i++, wp += width) {
        MAC4X16(wp, wasm_v128_load32_splat(x0 + i), wasm_v128_load32_splat(x1 + i),
                wasm_v128_load32_splat(x2 + i), wasm_v128_load32_splat(x3 + i));
      }

      wasm_v128_store(y0 + o + 0u, wasm_f32x4_add(c00, v_zero));
      wasm_v128_store(y0 + o + 4u, wasm_f32x4_add(c01, v_zero));
      wasm_v128_store(y0 + o + 8u, wasm_f32x4_add(c02, v_zero));
      wasm_v128_store(y0 + o + 12u, wasm_f32x4_add(c03, v_zero));

      wasm_v128_store(y1 + o + 0u, wasm_f32x4_add(c10, v_zero));
      wasm_v128_store(y1 + o + 4u, wasm_f32x4_add(c11, v_zero));
      wasm_v128_store(y1 + o + 8u, wasm_f32x4_add(c12, v_zero));
      wasm_v128_store(y1 + o + 12u, wasm_f32x4_add(c13, v_zero));

      wasm_v128_store(y2 + o + 0u, wasm_f32x4_add(c20, v_zero));
      wasm_v128_store(y2 + o + 4u, wasm_f32x4_add(c21, v_zero));
      wasm_v128_store(y2 + o + 8u, wasm_f32x4_add(c22, v_zero));
      wasm_v128_store(y2 + o + 12u, wasm_f32x4_add(c23, v_zero));

      wasm_v128_store(y3 + o + 0u, wasm_f32x4_add(c30, v_zero));
      wasm_v128_store(y3 + o + 4u, wasm_f32x4_add(c31, v_zero));
      wasm_v128_store(y3 + o + 8u, wasm_f32x4_add(c32, v_zero));
      wasm_v128_store(y3 + o + 12u, wasm_f32x4_add(c33, v_zero));
    }
    for (; o + 4u <= width; o += 4u) {
      v128_t b0 = wasm_v128_load(bias + o);
      v128_t c0 = b0, c1 = b0, c2 = b0, c3 = b0;
      const float *__restrict wp = w + o;
      for (uint32_t i = 0; i < width; i++, wp += width) {
        v128_t w0 = wasm_v128_load(wp);
        c0 = wasm_f32x4_add(c0, wasm_f32x4_mul(wasm_v128_load32_splat(x0 + i), w0));
        c1 = wasm_f32x4_add(c1, wasm_f32x4_mul(wasm_v128_load32_splat(x1 + i), w0));
        c2 = wasm_f32x4_add(c2, wasm_f32x4_mul(wasm_v128_load32_splat(x2 + i), w0));
        c3 = wasm_f32x4_add(c3, wasm_f32x4_mul(wasm_v128_load32_splat(x3 + i), w0));
      }
      wasm_v128_store(y0 + o, wasm_f32x4_add(c0, v_zero));
      wasm_v128_store(y1 + o, wasm_f32x4_add(c1, v_zero));
      wasm_v128_store(y2 + o, wasm_f32x4_add(c2, v_zero));
      wasm_v128_store(y3 + o, wasm_f32x4_add(c3, v_zero));
    }
    for (; o < width; o++) {
      float b0 = bias[o];
      float c0 = b0, c1 = b0, c2 = b0, c3 = b0;
      const float *__restrict wp = w + o;
      for (uint32_t i = 0; i < width; i++, wp += width) {
        float wv = *wp;
        c0 += x0[i] * wv;
        c1 += x1[i] * wv;
        c2 += x2[i] * wv;
        c3 += x3[i] * wv;
      }
      y0[o] = c0 + 0.0f;
      y1[o] = c1 + 0.0f;
      y2[o] = c2 + 0.0f;
      y3[o] = c3 + 0.0f;
    }
  }

  for (; bi < batch; bi++) {
    const float *__restrict xr = x + bi * width;
    float *__restrict yr = y + bi * width;
    uint32_t o = 0;
    for (; o + 4u <= width; o += 4u) {
      v128_t c0 = wasm_v128_load(bias + o);
      const float *__restrict wp = w + o;
      for (uint32_t i = 0; i < width; i++, wp += width) {
        c0 = wasm_f32x4_add(c0, wasm_f32x4_mul(wasm_v128_load32_splat(xr + i), wasm_v128_load(wp)));
      }
      wasm_v128_store(yr + o, wasm_f32x4_add(c0, v_zero));
    }
    for (; o < width; o++) {
      float acc = bias[o];
      const float *__restrict wp = w + o;
      for (uint32_t i = 0; i < width; i++, wp += width) acc += xr[i] * (*wp);
      yr[o] = acc + 0.0f;
    }
  }
}

__attribute__((visibility("default")))
void mlp_forward(
    const float *__restrict x, const float *__restrict w, const float *__restrict bias,
    float *__restrict scratch_a, float *__restrict scratch_b, float *__restrict y,
    uint32_t batch, uint32_t width, uint32_t hidden_layers) {
  const uint32_t layers = hidden_layers + 1u;
  const float *input = x;
  const uint32_t ww = width * width;
  const uint32_t bw = batch * width;
  for (uint32_t layer = 0; layer < layers; layer++) {
    float *out = (layer == layers - 1u) ? y : ((layer & 1u) == 0u ? scratch_a : scratch_b);
    linear_layer_f32(input, w + layer * ww, bias + layer * width, out, batch, width);
    if (layer < layers - 1u) {
      gelu_in_place(out, bw);
    }
    input = out;
  }
}
