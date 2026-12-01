#include <stdint.h>
#include <wasm_simd128.h>

// Quantized INT8 ResNet-style image inference kernel (Track B C++ SIMD128).
//
// Explicit wasm_simd128 optimizations:
// - Prepacks Conv1, Conv2a, Conv2b, and Dense weights into i16x8 dot-product pairs once per batch
// - Zero-pads 18x18x3 input and 10x10x8 feature maps to eliminate all spatial boundary branches
// - 4-column register-blocked Conv2a/Conv2b reusing 6 loaded input pixels across kx=0..2 and
//   sharing each weight vector across 4 output pixels via i32x4.dot_i16x8_s
// - Fuses Global Average Pooling into Conv2b in exact i16x8 (max sum 8,128) with zero feat_c traffic
// - Vectorizes clamp_relu_i8 via i16x8.narrow_i32x4_s + i16x8.max_s(0) + i8x16.narrow_i16x8_s
//
// 100% bit-identical to Track A (oracle digest 0x41786798).

namespace {

constexpr uint32_t MAX_IMAGES = 200u;
constexpr uint32_t IMG_W = 16u;
constexpr uint32_t IMG_H = 16u;
constexpr uint32_t IMG_C = 3u;
constexpr uint32_t IMG_BYTES = IMG_W * IMG_H * IMG_C;
constexpr uint32_t MAX_INPUT = MAX_IMAGES * IMG_BYTES;

constexpr uint32_t FEAT_W = 8u;
constexpr uint32_t FEAT_H = 8u;
constexpr uint32_t FEAT_C = 8u;
constexpr uint32_t NUM_CLASSES = 10u;

constexpr uint32_t OFF_CONV1_W = 0u;
constexpr uint32_t OFF_CONV1_B = 216u;
constexpr uint32_t OFF_CONV2A_W = 224u;
constexpr uint32_t OFF_CONV2A_B = 800u;
constexpr uint32_t OFF_CONV2B_W = 808u;
constexpr uint32_t OFF_CONV2B_B = 1384u;
constexpr uint32_t OFF_DENSE_W = 1392u;
constexpr uint32_t OFF_DENSE_B = 1472u;
constexpr uint32_t WEIGHTS_BUF_SIZE = 1536u;

constexpr uint32_t RESULT_WORDS = 12u + MAX_IMAGES + MAX_IMAGES * NUM_CLASSES;

alignas(16) int8_t input_buf[MAX_INPUT];
alignas(16) int8_t weights_buf[WEIGHTS_BUF_SIZE];
alignas(16) uint32_t result_buf[RESULT_WORDS];

alignas(16) int8_t pad_img[18 * 64];
alignas(16) int8_t feat_a_pad[10 * 10 * 8];
alignas(16) int8_t feat_b_pad[10 * 10 * 8];

alignas(16) v128_t c1_w[28];
alignas(16) v128_t c2a_w[72];
alignas(16) v128_t c2b_w[72];
alignas(16) v128_t dense_w_packed[10];

inline v128_t pack_dot_pair(const int8_t* r0, const int8_t* r1, uint32_t oc_off) {
  return wasm_i16x8_make(
      static_cast<int16_t>(r0[oc_off + 0u]), static_cast<int16_t>(r1[oc_off + 0u]),
      static_cast<int16_t>(r0[oc_off + 1u]), static_cast<int16_t>(r1[oc_off + 1u]),
      static_cast<int16_t>(r0[oc_off + 2u]), static_cast<int16_t>(r1[oc_off + 2u]),
      static_cast<int16_t>(r0[oc_off + 3u]), static_cast<int16_t>(r1[oc_off + 3u]));
}

inline v128_t pack_dot_single(const int8_t* r0, uint32_t oc_off) {
  return wasm_i16x8_make(
      static_cast<int16_t>(r0[oc_off + 0u]), 0,
      static_cast<int16_t>(r0[oc_off + 1u]), 0,
      static_cast<int16_t>(r0[oc_off + 2u]), 0,
      static_cast<int16_t>(r0[oc_off + 3u]), 0);
}

void prepack_weights() {
  const int8_t* c1_src = weights_buf + OFF_CONV1_W;
  for (uint32_t ky = 0u; ky < 3u; ky++) {
    const int8_t* row_base = c1_src + ky * 9u * 8u;
    for (uint32_t p = 0u; p < 4u; p++) {
      const int8_t* r0 = row_base + (p * 2u) * 8u;
      const int8_t* r1 = row_base + (p * 2u + 1u) * 8u;
      c1_w[(ky * 4u + p) * 2u + 0u] = pack_dot_pair(r0, r1, 0u);
      c1_w[(ky * 4u + p) * 2u + 1u] = pack_dot_pair(r0, r1, 4u);
    }
  }
  const int8_t* k8_0 = c1_src + (0u * 9u + 8u) * 8u;
  const int8_t* k8_1 = c1_src + (1u * 9u + 8u) * 8u;
  const int8_t* k8_2 = c1_src + (2u * 9u + 8u) * 8u;
  c1_w[24] = pack_dot_pair(k8_0, k8_1, 0u);
  c1_w[25] = pack_dot_pair(k8_0, k8_1, 4u);
  c1_w[26] = pack_dot_single(k8_2, 0u);
  c1_w[27] = pack_dot_single(k8_2, 4u);

  const int8_t* c2a_src = weights_buf + OFF_CONV2A_W;
  const int8_t* c2b_src = weights_buf + OFF_CONV2B_W;
  for (uint32_t t = 0u; t < 9u; t++) {
    const int8_t* ta = c2a_src + t * 64u;
    const int8_t* tb = c2b_src + t * 64u;
    for (uint32_t p = 0u; p < 4u; p++) {
      const int8_t* ra0 = ta + (p * 2u) * 8u;
      const int8_t* ra1 = ta + (p * 2u + 1u) * 8u;
      c2a_w[(t * 4u + p) * 2u + 0u] = pack_dot_pair(ra0, ra1, 0u);
      c2a_w[(t * 4u + p) * 2u + 1u] = pack_dot_pair(ra0, ra1, 4u);

      const int8_t* rb0 = tb + (p * 2u) * 8u;
      const int8_t* rb1 = tb + (p * 2u + 1u) * 8u;
      c2b_w[(t * 4u + p) * 2u + 0u] = pack_dot_pair(rb0, rb1, 0u);
      c2b_w[(t * 4u + p) * 2u + 1u] = pack_dot_pair(rb0, rb1, 4u);
    }
  }

  const int8_t* dw_src = weights_buf + OFF_DENSE_W;
  for (uint32_t oc = 0u; oc < NUM_CLASSES; oc++) {
    dense_w_packed[oc] = wasm_i16x8_load8x8(dw_src + oc * 8u);
  }
}

inline void clamp_relu_store_8(v128_t acc_lo, v128_t acc_hi, v128_t zero, int8_t* dst) {
  v128_t s_lo = wasm_i32x4_shr(acc_lo, 8);
  v128_t s_hi = wasm_i32x4_shr(acc_hi, 8);
  v128_t n16 = wasm_i16x8_max(wasm_i16x8_narrow_i32x4(s_lo, s_hi), zero);
  v128_t n8 = wasm_i8x16_narrow_i16x8(n16, n16);
  wasm_v128_store64_lane(dst, n8, 0);
}

void conv1_3x3_s2_simd(const int8_t* __restrict img, v128_t bias_lo, v128_t bias_hi) {
  for (uint32_t r = 0u; r < 16u; r++) {
    const int8_t* s = img + r * 48u;
    int8_t* d = pad_img + (r + 1u) * 64u + 3u;
    wasm_v128_store(d + 0u, wasm_v128_load(s + 0u));
    wasm_v128_store(d + 16u, wasm_v128_load(s + 16u));
    wasm_v128_store(d + 32u, wasm_v128_load(s + 32u));
  }

  const v128_t zero = wasm_i16x8_splat(0);
  const v128_t w_k8_01_lo = c1_w[24];
  const v128_t w_k8_01_hi = c1_w[25];
  const v128_t w_k8_2_lo = c1_w[26];
  const v128_t w_k8_2_hi = c1_w[27];

  for (uint32_t oy = 0u; oy < FEAT_H; oy++) {
    const int8_t* row0 = pad_img + (oy * 2u + 0u) * 64u;
    const int8_t* row1 = pad_img + (oy * 2u + 1u) * 64u;
    const int8_t* row2 = pad_img + (oy * 2u + 2u) * 64u;
    int8_t* out_row = feat_a_pad + ((oy + 1u) * 10u + 1u) * 8u;

    for (uint32_t ox = 0u; ox < FEAT_W; ox++) {
      uint32_t xoff = ox * 6u;
      const int8_t* p0 = row0 + xoff;
      const int8_t* p1 = row1 + xoff;
      const int8_t* p2 = row2 + xoff;

      v128_t v0 = wasm_i16x8_load8x8(p0);
      v128_t v1 = wasm_i16x8_load8x8(p1);
      v128_t v2 = wasm_i16x8_load8x8(p2);

      v128_t acc_lo = bias_lo;
      v128_t acc_hi = bias_hi;

      v128_t q00 = wasm_i32x4_shuffle(v0, v0, 0, 0, 0, 0);
      v128_t q01 = wasm_i32x4_shuffle(v0, v0, 1, 1, 1, 1);
      v128_t q02 = wasm_i32x4_shuffle(v0, v0, 2, 2, 2, 2);
      v128_t q03 = wasm_i32x4_shuffle(v0, v0, 3, 3, 3, 3);
      acc_lo = wasm_i32x4_add(acc_lo, wasm_i32x4_dot_i16x8(q00, c1_w[0]));
      acc_hi = wasm_i32x4_add(acc_hi, wasm_i32x4_dot_i16x8(q00, c1_w[1]));
      acc_lo = wasm_i32x4_add(acc_lo, wasm_i32x4_dot_i16x8(q01, c1_w[2]));
      acc_hi = wasm_i32x4_add(acc_hi, wasm_i32x4_dot_i16x8(q01, c1_w[3]));
      acc_lo = wasm_i32x4_add(acc_lo, wasm_i32x4_dot_i16x8(q02, c1_w[4]));
      acc_hi = wasm_i32x4_add(acc_hi, wasm_i32x4_dot_i16x8(q02, c1_w[5]));
      acc_lo = wasm_i32x4_add(acc_lo, wasm_i32x4_dot_i16x8(q03, c1_w[6]));
      acc_hi = wasm_i32x4_add(acc_hi, wasm_i32x4_dot_i16x8(q03, c1_w[7]));

      v128_t q10 = wasm_i32x4_shuffle(v1, v1, 0, 0, 0, 0);
      v128_t q11 = wasm_i32x4_shuffle(v1, v1, 1, 1, 1, 1);
      v128_t q12 = wasm_i32x4_shuffle(v1, v1, 2, 2, 2, 2);
      v128_t q13 = wasm_i32x4_shuffle(v1, v1, 3, 3, 3, 3);
      acc_lo = wasm_i32x4_add(acc_lo, wasm_i32x4_dot_i16x8(q10, c1_w[8]));
      acc_hi = wasm_i32x4_add(acc_hi, wasm_i32x4_dot_i16x8(q10, c1_w[9]));
      acc_lo = wasm_i32x4_add(acc_lo, wasm_i32x4_dot_i16x8(q11, c1_w[10]));
      acc_hi = wasm_i32x4_add(acc_hi, wasm_i32x4_dot_i16x8(q11, c1_w[11]));
      acc_lo = wasm_i32x4_add(acc_lo, wasm_i32x4_dot_i16x8(q12, c1_w[12]));
      acc_hi = wasm_i32x4_add(acc_hi, wasm_i32x4_dot_i16x8(q12, c1_w[13]));
      acc_lo = wasm_i32x4_add(acc_lo, wasm_i32x4_dot_i16x8(q13, c1_w[14]));
      acc_hi = wasm_i32x4_add(acc_hi, wasm_i32x4_dot_i16x8(q13, c1_w[15]));

      v128_t q20 = wasm_i32x4_shuffle(v2, v2, 0, 0, 0, 0);
      v128_t q21 = wasm_i32x4_shuffle(v2, v2, 1, 1, 1, 1);
      v128_t q22 = wasm_i32x4_shuffle(v2, v2, 2, 2, 2, 2);
      v128_t q23 = wasm_i32x4_shuffle(v2, v2, 3, 3, 3, 3);
      acc_lo = wasm_i32x4_add(acc_lo, wasm_i32x4_dot_i16x8(q20, c1_w[16]));
      acc_hi = wasm_i32x4_add(acc_hi, wasm_i32x4_dot_i16x8(q20, c1_w[17]));
      acc_lo = wasm_i32x4_add(acc_lo, wasm_i32x4_dot_i16x8(q21, c1_w[18]));
      acc_hi = wasm_i32x4_add(acc_hi, wasm_i32x4_dot_i16x8(q21, c1_w[19]));
      acc_lo = wasm_i32x4_add(acc_lo, wasm_i32x4_dot_i16x8(q22, c1_w[20]));
      acc_hi = wasm_i32x4_add(acc_hi, wasm_i32x4_dot_i16x8(q22, c1_w[21]));
      acc_lo = wasm_i32x4_add(acc_lo, wasm_i32x4_dot_i16x8(q23, c1_w[22]));
      acc_hi = wasm_i32x4_add(acc_hi, wasm_i32x4_dot_i16x8(q23, c1_w[23]));

      uint32_t e0 = static_cast<uint16_t>(static_cast<int16_t>(p0[8]));
      uint32_t e1 = static_cast<uint16_t>(static_cast<int16_t>(p1[8]));
      uint32_t e2 = static_cast<uint16_t>(static_cast<int16_t>(p2[8]));
      v128_t pair01 = wasm_i32x4_splat(static_cast<int32_t>(e0 | (e1 << 16)));
      v128_t pair2 = wasm_i32x4_splat(static_cast<int32_t>(e2));
      acc_lo = wasm_i32x4_add(acc_lo, wasm_i32x4_dot_i16x8(pair01, w_k8_01_lo));
      acc_hi = wasm_i32x4_add(acc_hi, wasm_i32x4_dot_i16x8(pair01, w_k8_01_hi));
      acc_lo = wasm_i32x4_add(acc_lo, wasm_i32x4_dot_i16x8(pair2, w_k8_2_lo));
      acc_hi = wasm_i32x4_add(acc_hi, wasm_i32x4_dot_i16x8(pair2, w_k8_2_hi));

      clamp_relu_store_8(acc_lo, acc_hi, zero, out_row + ox * 8u);
    }
  }
}

__attribute__((always_inline)) inline void accum_4cols_tap(
    const v128_t* w_tap,
    v128_t p0, v128_t p1, v128_t p2, v128_t p3,
    v128_t& a0_lo, v128_t& a0_hi,
    v128_t& a1_lo, v128_t& a1_hi,
    v128_t& a2_lo, v128_t& a2_hi,
    v128_t& a3_lo, v128_t& a3_hi) {
#define PAIR_STEP(LANE, WIDX)                                                 \
  do {                                                                        \
    v128_t wl = w_tap[(WIDX)];                                                \
    v128_t wh = w_tap[(WIDX) + 1];                                            \
    v128_t s0 = wasm_i32x4_shuffle(p0, p0, (LANE), (LANE), (LANE), (LANE));   \
    v128_t s1 = wasm_i32x4_shuffle(p1, p1, (LANE), (LANE), (LANE), (LANE));   \
    v128_t s2 = wasm_i32x4_shuffle(p2, p2, (LANE), (LANE), (LANE), (LANE));   \
    v128_t s3 = wasm_i32x4_shuffle(p3, p3, (LANE), (LANE), (LANE), (LANE));   \
    a0_lo = wasm_i32x4_add(a0_lo, wasm_i32x4_dot_i16x8(s0, wl));              \
    a0_hi = wasm_i32x4_add(a0_hi, wasm_i32x4_dot_i16x8(s0, wh));              \
    a1_lo = wasm_i32x4_add(a1_lo, wasm_i32x4_dot_i16x8(s1, wl));              \
    a1_hi = wasm_i32x4_add(a1_hi, wasm_i32x4_dot_i16x8(s1, wh));              \
    a2_lo = wasm_i32x4_add(a2_lo, wasm_i32x4_dot_i16x8(s2, wl));              \
    a2_hi = wasm_i32x4_add(a2_hi, wasm_i32x4_dot_i16x8(s2, wh));              \
    a3_lo = wasm_i32x4_add(a3_lo, wasm_i32x4_dot_i16x8(s3, wl));              \
    a3_hi = wasm_i32x4_add(a3_hi, wasm_i32x4_dot_i16x8(s3, wh));              \
  } while (0)
  PAIR_STEP(0, 0);
  PAIR_STEP(1, 2);
  PAIR_STEP(2, 4);
  PAIR_STEP(3, 6);
#undef PAIR_STEP
}

void conv2a_3x3_s1_relu_simd(v128_t bias_lo, v128_t bias_hi) {
  const v128_t zero = wasm_i16x8_splat(0);
  for (uint32_t oy = 0u; oy < FEAT_H; oy++) {
    for (uint32_t ox0 = 0u; ox0 < FEAT_W; ox0 += 4u) {
      v128_t a0_lo = bias_lo, a0_hi = bias_hi;
      v128_t a1_lo = bias_lo, a1_hi = bias_hi;
      v128_t a2_lo = bias_lo, a2_hi = bias_hi;
      v128_t a3_lo = bias_lo, a3_hi = bias_hi;

      for (uint32_t ky = 0u; ky < 3u; ky++) {
        const int8_t* row = feat_a_pad + ((oy + ky) * 10u + ox0) * 8u;
        v128_t q0 = wasm_i16x8_load8x8(row + 0u);
        v128_t q1 = wasm_i16x8_load8x8(row + 8u);
        v128_t q2 = wasm_i16x8_load8x8(row + 16u);
        v128_t q3 = wasm_i16x8_load8x8(row + 24u);
        v128_t q4 = wasm_i16x8_load8x8(row + 32u);
        v128_t q5 = wasm_i16x8_load8x8(row + 40u);

        accum_4cols_tap(c2a_w + (ky * 3u + 0u) * 8u, q0, q1, q2, q3,
                        a0_lo, a0_hi, a1_lo, a1_hi, a2_lo, a2_hi, a3_lo, a3_hi);
        accum_4cols_tap(c2a_w + (ky * 3u + 1u) * 8u, q1, q2, q3, q4,
                        a0_lo, a0_hi, a1_lo, a1_hi, a2_lo, a2_hi, a3_lo, a3_hi);
        accum_4cols_tap(c2a_w + (ky * 3u + 2u) * 8u, q2, q3, q4, q5,
                        a0_lo, a0_hi, a1_lo, a1_hi, a2_lo, a2_hi, a3_lo, a3_hi);
      }

      int8_t* out_p = feat_b_pad + ((oy + 1u) * 10u + (ox0 + 1u)) * 8u;
      clamp_relu_store_8(a0_lo, a0_hi, zero, out_p + 0u);
      clamp_relu_store_8(a1_lo, a1_hi, zero, out_p + 8u);
      clamp_relu_store_8(a2_lo, a2_hi, zero, out_p + 16u);
      clamp_relu_store_8(a3_lo, a3_hi, zero, out_p + 24u);
    }
  }
}

inline v128_t skip_relu_i16(v128_t acc_lo, v128_t acc_hi, const int8_t* skip_ptr,
                            v128_t zero, v128_t max127) {
  v128_t sk = wasm_i16x8_load8x8(skip_ptr);
  v128_t s_lo = wasm_i32x4_add(wasm_i32x4_shr(acc_lo, 8), wasm_i32x4_extend_low_i16x8(sk));
  v128_t s_hi = wasm_i32x4_add(wasm_i32x4_shr(acc_hi, 8), wasm_i32x4_extend_high_i16x8(sk));
  v128_t n16 = wasm_i16x8_narrow_i32x4(s_lo, s_hi);
  return wasm_i16x8_min(wasm_i16x8_max(n16, zero), max127);
}

v128_t conv2b_3x3_s1_skip_relu_gap_simd(v128_t bias_lo, v128_t bias_hi) {
  const v128_t zero = wasm_i16x8_splat(0);
  const v128_t max127 = wasm_i16x8_splat(127);
  v128_t gap_sum = zero;

  for (uint32_t oy = 0u; oy < FEAT_H; oy++) {
    for (uint32_t ox0 = 0u; ox0 < FEAT_W; ox0 += 4u) {
      v128_t a0_lo = bias_lo, a0_hi = bias_hi;
      v128_t a1_lo = bias_lo, a1_hi = bias_hi;
      v128_t a2_lo = bias_lo, a2_hi = bias_hi;
      v128_t a3_lo = bias_lo, a3_hi = bias_hi;

      for (uint32_t ky = 0u; ky < 3u; ky++) {
        const int8_t* row = feat_b_pad + ((oy + ky) * 10u + ox0) * 8u;
        v128_t q0 = wasm_i16x8_load8x8(row + 0u);
        v128_t q1 = wasm_i16x8_load8x8(row + 8u);
        v128_t q2 = wasm_i16x8_load8x8(row + 16u);
        v128_t q3 = wasm_i16x8_load8x8(row + 24u);
        v128_t q4 = wasm_i16x8_load8x8(row + 32u);
        v128_t q5 = wasm_i16x8_load8x8(row + 40u);

        accum_4cols_tap(c2b_w + (ky * 3u + 0u) * 8u, q0, q1, q2, q3,
                        a0_lo, a0_hi, a1_lo, a1_hi, a2_lo, a2_hi, a3_lo, a3_hi);
        accum_4cols_tap(c2b_w + (ky * 3u + 1u) * 8u, q1, q2, q3, q4,
                        a0_lo, a0_hi, a1_lo, a1_hi, a2_lo, a2_hi, a3_lo, a3_hi);
        accum_4cols_tap(c2b_w + (ky * 3u + 2u) * 8u, q2, q3, q4, q5,
                        a0_lo, a0_hi, a1_lo, a1_hi, a2_lo, a2_hi, a3_lo, a3_hi);
      }

      const int8_t* sk_p = feat_a_pad + ((oy + 1u) * 10u + (ox0 + 1u)) * 8u;
      v128_t r0 = skip_relu_i16(a0_lo, a0_hi, sk_p + 0u, zero, max127);
      v128_t r1 = skip_relu_i16(a1_lo, a1_hi, sk_p + 8u, zero, max127);
      v128_t r2 = skip_relu_i16(a2_lo, a2_hi, sk_p + 16u, zero, max127);
      v128_t r3 = skip_relu_i16(a3_lo, a3_hi, sk_p + 24u, zero, max127);
      gap_sum = wasm_i16x8_add(gap_sum, wasm_i16x8_add(wasm_i16x8_add(r0, r1),
                                                       wasm_i16x8_add(r2, r3)));
    }
  }
  return wasm_i16x8_shr(gap_sum, 6);
}

inline int32_t hsum_i32x4(v128_t v) {
  v128_t s1 = wasm_i32x4_add(v, wasm_i32x4_shuffle(v, v, 2, 3, 0, 1));
  v128_t s2 = wasm_i32x4_add(s1, wasm_i32x4_shuffle(s1, s1, 1, 0, 3, 2));
  return wasm_i32x4_extract_lane(s2, 0);
}

}  // namespace

extern "C" {

__attribute__((visibility("default")))
uint32_t get_input_ptr(void) {
  return static_cast<uint32_t>(reinterpret_cast<uintptr_t>(input_buf));
}

__attribute__((visibility("default")))
uint32_t get_weights_ptr(void) {
  return static_cast<uint32_t>(reinterpret_cast<uintptr_t>(weights_buf));
}

__attribute__((visibility("default")))
uint32_t get_result_ptr(void) {
  return static_cast<uint32_t>(reinterpret_cast<uintptr_t>(result_buf));
}

__attribute__((visibility("default")))
uint32_t int8_resnet_infer(uint32_t num_images) {
  if (num_images > MAX_IMAGES) num_images = MAX_IMAGES;

  result_buf[0] = 0u;
  result_buf[1] = num_images;
  for (uint32_t c = 0u; c < NUM_CLASSES; c++) {
    result_buf[2u + c] = 0u;
  }

  v128_t zero = wasm_i32x4_splat(0);
  for (uint32_t z = 0u; z < 18u * 64u; z += 16u) {
    wasm_v128_store(pad_img + z, zero);
  }
  for (uint32_t z = 0u; z < 10u * 10u * 8u; z += 16u) {
    wasm_v128_store(feat_a_pad + z, zero);
    wasm_v128_store(feat_b_pad + z, zero);
  }

  prepack_weights();

  v128_t c1_b = wasm_i16x8_load8x8(weights_buf + OFF_CONV1_B);
  v128_t c1_b_lo = wasm_i32x4_shl(wasm_i32x4_extend_low_i16x8(c1_b), 4);
  v128_t c1_b_hi = wasm_i32x4_shl(wasm_i32x4_extend_high_i16x8(c1_b), 4);

  v128_t c2a_b = wasm_i16x8_load8x8(weights_buf + OFF_CONV2A_B);
  v128_t c2a_b_lo = wasm_i32x4_shl(wasm_i32x4_extend_low_i16x8(c2a_b), 4);
  v128_t c2a_b_hi = wasm_i32x4_shl(wasm_i32x4_extend_high_i16x8(c2a_b), 4);

  v128_t c2b_b = wasm_i16x8_load8x8(weights_buf + OFF_CONV2B_B);
  v128_t c2b_b_lo = wasm_i32x4_shl(wasm_i32x4_extend_low_i16x8(c2b_b), 4);
  v128_t c2b_b_hi = wasm_i32x4_shl(wasm_i32x4_extend_high_i16x8(c2b_b), 4);

  const int8_t* dense_b = weights_buf + OFF_DENSE_B;

  uint32_t digest = 2166136261u;

  for (uint32_t img = 0u; img < num_images; img++) {
    conv1_3x3_s2_simd(input_buf + img * IMG_BYTES, c1_b_lo, c1_b_hi);
    conv2a_3x3_s1_relu_simd(c2a_b_lo, c2a_b_hi);
    v128_t gap_v = conv2b_3x3_s1_skip_relu_gap_simd(c2b_b_lo, c2b_b_hi);

    uint32_t best_class = 0u;
    int32_t best_logit = 0;
    uint32_t logit_base = 12u + MAX_IMAGES + img * NUM_CLASSES;

    for (uint32_t oc = 0u; oc < NUM_CLASSES; oc++) {
      int32_t acc = (static_cast<int32_t>(dense_b[oc]) << 4) +
                    hsum_i32x4(wasm_i32x4_dot_i16x8(gap_v, dense_w_packed[oc]));
      uint32_t u = static_cast<uint32_t>(acc);
      result_buf[logit_base + oc] = u;
      digest = (digest ^ (u & 0xFFu)) * 16777619u;
      digest = (digest ^ ((u >> 8) & 0xFFu)) * 16777619u;
      digest = (digest ^ ((u >> 16) & 0xFFu)) * 16777619u;
      digest = (digest ^ ((u >> 24) & 0xFFu)) * 16777619u;

      if (oc == 0u || acc > best_logit) {
        best_logit = acc;
        best_class = oc;
      }
    }

    result_buf[12u + img] = best_class;
    result_buf[2u + best_class] += 1u;
    digest = (digest ^ best_class) * 16777619u;
  }

  result_buf[0] = digest;
  return digest;
}

}  // extern "C"
