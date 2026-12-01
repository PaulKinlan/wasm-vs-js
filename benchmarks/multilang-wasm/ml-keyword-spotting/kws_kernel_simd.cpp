#include <stdint.h>
#include <wasm_simd128.h>
#include "../../base/ml-keyword-spotting/constants.v1.h"

// Track B C++ SIMD128 DS-CNN + FFT Keyword Spotting kernel (bit-identical to Track A kws_kernel.cpp).

namespace {

constexpr int HOP_SAMPLES = 320;
constexpr int WINDOW_SAMPLES = 480;
constexpr int FFT_SIZE = 512;
constexpr int HOPS = 300;
constexpr int FEATURES = 10;
constexpr int CHANNELS = 8;
constexpr int CLASSES = 12;
constexpr int ROWS = 25;
constexpr int COLUMNS = 5;
constexpr int ELEMENTS = ROWS * COLUMNS;

constexpr uintptr_t PCM_OFFSET = 1048576u;
constexpr uintptr_t FEATURES_OFFSET = 4194304u;
constexpr uintptr_t SCORES_OFFSET = 5242880u;
constexpr uintptr_t RESULTS_OFFSET = 6291456u;

inline const int16_t* pcm_ptr() { return reinterpret_cast<const int16_t*>(PCM_OFFSET); }
inline int8_t* all_features_ptr() { return reinterpret_cast<int8_t*>(FEATURES_OFFSET); }
inline int32_t* all_scores_ptr() { return reinterpret_cast<int32_t*>(SCORES_OFFSET); }
inline uint32_t* detections_ptr() { return reinterpret_cast<uint32_t*>(RESULTS_OFFSET); }
inline uint32_t* counters_ptr_mem() { return reinterpret_cast<uint32_t*>(RESULTS_OFFSET + 3072u); }
inline uint32_t* fnvs_ptr() { return reinterpret_cast<uint32_t*>(RESULTS_OFFSET + 3200u); }

alignas(16) int32_t re_buf[FFT_SIZE];
alignas(16) int32_t im_buf[FFT_SIZE];
alignas(16) int32_t bands[16];
alignas(16) int8_t pad_ctx[58][16];
alignas(16) int8_t act_a[ELEMENTS * CHANNELS + 16];
alignas(16) int8_t act_b[ELEMENTS * CHANNELS + 16];

v128_t conv0_w_lo[20];
v128_t conv0_w_hi[20];
v128_t dw_w_packed[4][9];
v128_t pw_w_lo[4][4];
v128_t pw_w_hi[4][4];
alignas(16) int32_t tw_re_stage[512];
alignas(16) int32_t tw_im_stage[512];
uint16_t bitrev_i[256];
uint16_t bitrev_j[256];
int32_t bitrev_count;
int32_t detection_count_value;

inline int32_t clamp_i8_scalar(int64_t x) {
  return x < -128 ? -128 : (x > 127 ? 127 : static_cast<int32_t>(x));
}
inline int64_t round_div_i64(int64_t value, int64_t divisor) {
  return value >= 0 ? (value + divisor / 2) / divisor : -((-value + divisor / 2) / divisor);
}
inline int32_t ilog2_u32(uint32_t x) {
  return x <= 1u ? 0 : (31 - __builtin_clz(x));
}

inline v128_t requantize8_relu(v128_t acc_lo, v128_t acc_hi, v128_t v_mult) {
  const v128_t v_zero = wasm_i32x4_const_splat(0);
  const v128_t v_half = wasm_i64x2_const_splat(8388608LL);
  acc_lo = wasm_i32x4_max(acc_lo, v_zero);
  acc_hi = wasm_i32x4_max(acc_hi, v_zero);
  v128_t p0 = wasm_u64x2_shr(wasm_i64x2_add(wasm_i64x2_extmul_low_i32x4(acc_lo, v_mult), v_half), 24);
  v128_t p1 = wasm_u64x2_shr(wasm_i64x2_add(wasm_i64x2_extmul_high_i32x4(acc_lo, v_mult), v_half), 24);
  v128_t p2 = wasm_u64x2_shr(wasm_i64x2_add(wasm_i64x2_extmul_low_i32x4(acc_hi, v_mult), v_half), 24);
  v128_t p3 = wasm_u64x2_shr(wasm_i64x2_add(wasm_i64x2_extmul_high_i32x4(acc_hi, v_mult), v_half), 24);
  v128_t q16 = wasm_i16x8_narrow_i32x4(wasm_i32x4_shuffle(p0, p1, 0, 2, 4, 6), wasm_i32x4_shuffle(p2, p3, 0, 2, 4, 6));
  return wasm_i8x16_narrow_i16x8(q16, q16);
}

inline v128_t requantize8_signed(v128_t acc_lo, v128_t acc_hi, v128_t v_mult) {
  const v128_t v_half = wasm_i64x2_const_splat(8388608LL);
  v128_t s_lo = wasm_i32x4_shr(acc_lo, 31);
  v128_t s_hi = wasm_i32x4_shr(acc_hi, 31);
  v128_t a_lo = wasm_i32x4_abs(acc_lo);
  v128_t a_hi = wasm_i32x4_abs(acc_hi);
  v128_t p0 = wasm_u64x2_shr(wasm_i64x2_add(wasm_i64x2_extmul_low_i32x4(a_lo, v_mult), v_half), 24);
  v128_t p1 = wasm_u64x2_shr(wasm_i64x2_add(wasm_i64x2_extmul_high_i32x4(a_lo, v_mult), v_half), 24);
  v128_t p2 = wasm_u64x2_shr(wasm_i64x2_add(wasm_i64x2_extmul_low_i32x4(a_hi, v_mult), v_half), 24);
  v128_t p3 = wasm_u64x2_shr(wasm_i64x2_add(wasm_i64x2_extmul_high_i32x4(a_hi, v_mult), v_half), 24);
  v128_t q_lo = wasm_i32x4_sub(wasm_v128_xor(wasm_i32x4_shuffle(p0, p1, 0, 2, 4, 6), s_lo), s_lo);
  v128_t q_hi = wasm_i32x4_sub(wasm_v128_xor(wasm_i32x4_shuffle(p2, p3, 0, 2, 4, 6), s_hi), s_hi);
  v128_t q16 = wasm_i16x8_narrow_i32x4(q_lo, q_hi);
  return wasm_i8x16_narrow_i16x8(q16, q16);
}

void init_tables() {
  int32_t cnt = 0;
  for (uint32_t i = 0; i < FFT_SIZE; i++) {
    uint32_t x = i, r = 0;
    for (int b = 0; b < 9; b++) { r = (r << 1u) | (x & 1u); x >>= 1u; }
    if (r > i) { bitrev_i[cnt] = static_cast<uint16_t>(i); bitrev_j[cnt] = static_cast<uint16_t>(r); cnt++; }
  }
  bitrev_count = cnt;
  for (int half = 4; half <= 256; half <<= 1) {
    int step = 256 / half;
    for (int o = 0; o < half; o++) {
      tw_re_stage[half + o] = KWS_TWIDDLE_REAL_Q15[o * step];
      tw_im_stage[half + o] = KWS_TWIDDLE_IMAG_Q15[o * step];
    }
  }
  for (int p = 0; p < 20; p++) {
    int t0 = p * 2, t1 = t0 + 1;
    conv0_w_lo[p] = wasm_i16x8_make(
        KWS_CONV0_WEIGHTS[0 * 40 + t0], KWS_CONV0_WEIGHTS[0 * 40 + t1],
        KWS_CONV0_WEIGHTS[1 * 40 + t0], KWS_CONV0_WEIGHTS[1 * 40 + t1],
        KWS_CONV0_WEIGHTS[2 * 40 + t0], KWS_CONV0_WEIGHTS[2 * 40 + t1],
        KWS_CONV0_WEIGHTS[3 * 40 + t0], KWS_CONV0_WEIGHTS[3 * 40 + t1]);
    conv0_w_hi[p] = wasm_i16x8_make(
        KWS_CONV0_WEIGHTS[4 * 40 + t0], KWS_CONV0_WEIGHTS[4 * 40 + t1],
        KWS_CONV0_WEIGHTS[5 * 40 + t0], KWS_CONV0_WEIGHTS[5 * 40 + t1],
        KWS_CONV0_WEIGHTS[6 * 40 + t0], KWS_CONV0_WEIGHTS[6 * 40 + t1],
        KWS_CONV0_WEIGHTS[7 * 40 + t0], KWS_CONV0_WEIGHTS[7 * 40 + t1]);
  }
  const int8_t* dw_src[4] = { KWS_DW0_WEIGHTS, KWS_DW1_WEIGHTS, KWS_DW2_WEIGHTS, KWS_DW3_WEIGHTS };
  const int8_t* pw_src[4] = { KWS_PW0_WEIGHTS, KWS_PW1_WEIGHTS, KWS_PW2_WEIGHTS, KWS_PW3_WEIGHTS };
  for (int b = 0; b < 4; b++) {
    const int8_t* dw = dw_src[b];
    for (int t = 0; t < 9; t++) {
      dw_w_packed[b][t] = wasm_i8x16_make(
          dw[0*9+t], dw[1*9+t], dw[2*9+t], dw[3*9+t], dw[4*9+t], dw[5*9+t], dw[6*9+t], dw[7*9+t],
          dw[0*9+t], dw[1*9+t], dw[2*9+t], dw[3*9+t], dw[4*9+t], dw[5*9+t], dw[6*9+t], dw[7*9+t]);
    }
    const int8_t* pw = pw_src[b];
    for (int p = 0; p < 4; p++) {
      int ic0 = p * 2, ic1 = ic0 + 1;
      pw_w_lo[b][p] = wasm_i16x8_make(
          pw[0*8+ic0], pw[0*8+ic1], pw[1*8+ic0], pw[1*8+ic1],
          pw[2*8+ic0], pw[2*8+ic1], pw[3*8+ic0], pw[3*8+ic1]);
      pw_w_hi[b][p] = wasm_i16x8_make(
          pw[4*8+ic0], pw[4*8+ic1], pw[5*8+ic0], pw[5*8+ic1],
          pw[6*8+ic0], pw[6*8+ic1], pw[7*8+ic0], pw[7*8+ic1]);
    }
  }
}

__attribute__((noinline)) void dw_block(
    const int8_t* __restrict src, int8_t* __restrict dst,
    const v128_t* __restrict w, const int32_t* __restrict bias, int32_t mult) {
  const v128_t dw_b_lo = wasm_v128_load(bias + 0);
  const v128_t dw_b_hi = wasm_v128_load(bias + 4);
  const v128_t dw_m = wasm_i32x4_splat(mult);
  const v128_t w0 = w[0], w1 = w[1], w2 = w[2];
  const v128_t w3 = w[3], w4 = w[4], w5 = w[5];
  const v128_t w6 = w[6], w7 = w[7], w8 = w[8];
  const v128_t v_zero = wasm_i8x16_const_splat(0);

  v128_t p01 = v_zero, p23 = v_zero, p4z = v_zero;
  v128_t c01 = wasm_v128_load(src + 0);
  v128_t c23 = wasm_v128_load(src + 16);
  v128_t c4z = wasm_v128_load64_zero(src + 32);

  #define ADD_I16_TO_I32(LO, HI, V16) do { \
    LO = wasm_i32x4_add(LO, wasm_i32x4_extend_low_i16x8(V16)); \
    HI = wasm_i32x4_add(HI, wasm_i32x4_extend_high_i16x8(V16)); \
  } while (0)

  for (int row = 0; row < ROWS; row++) {
    v128_t n01, n23, n4z;
    if (row + 1 < ROWS) {
      const int8_t* nr = src + (row + 1) * 40;
      n01 = wasm_v128_load(nr + 0);
      n23 = wasm_v128_load(nr + 16);
      n4z = wasm_v128_load64_zero(nr + 32);
    } else {
      n01 = v_zero; n23 = v_zero; n4z = v_zero;
    }

    int8_t* out_row = dst + row * 40;
    {
      v128_t s0 = wasm_i16x8_add(wasm_i16x8_extmul_low_i8x16(p01, w1), wasm_i16x8_extmul_high_i8x16(p01, w2));
      v128_t s1 = wasm_i16x8_add(wasm_i16x8_extmul_low_i8x16(c01, w4), wasm_i16x8_extmul_high_i8x16(c01, w5));
      v128_t s2 = wasm_i16x8_add(wasm_i16x8_extmul_low_i8x16(n01, w7), wasm_i16x8_extmul_high_i8x16(n01, w8));
      v128_t lo = dw_b_lo, hi = dw_b_hi;
      ADD_I16_TO_I32(lo, hi, s0); ADD_I16_TO_I32(lo, hi, s1); ADD_I16_TO_I32(lo, hi, s2);
      wasm_v128_store64_lane(out_row + 0, requantize8_signed(lo, hi, dw_m), 0);
    }
    {
      v128_t s0 = wasm_i16x8_add(wasm_i16x8_extmul_low_i8x16(p01, w0), wasm_i16x8_extmul_high_i8x16(p01, w1));
      v128_t s1 = wasm_i16x8_add(wasm_i16x8_extmul_low_i8x16(p23, w2), wasm_i16x8_extmul_low_i8x16(c01, w3));
      v128_t s2 = wasm_i16x8_add(wasm_i16x8_extmul_high_i8x16(c01, w4), wasm_i16x8_extmul_low_i8x16(c23, w5));
      v128_t s3 = wasm_i16x8_add(wasm_i16x8_extmul_low_i8x16(n01, w6), wasm_i16x8_extmul_high_i8x16(n01, w7));
      v128_t s4 = wasm_i16x8_extmul_low_i8x16(n23, w8);
      v128_t lo = dw_b_lo, hi = dw_b_hi;
      ADD_I16_TO_I32(lo, hi, s0); ADD_I16_TO_I32(lo, hi, s1); ADD_I16_TO_I32(lo, hi, s2);
      ADD_I16_TO_I32(lo, hi, s3); ADD_I16_TO_I32(lo, hi, s4);
      wasm_v128_store64_lane(out_row + 8, requantize8_signed(lo, hi, dw_m), 0);
    }
    {
      v128_t s0 = wasm_i16x8_add(wasm_i16x8_extmul_high_i8x16(p01, w0), wasm_i16x8_extmul_low_i8x16(p23, w1));
      v128_t s1 = wasm_i16x8_add(wasm_i16x8_extmul_high_i8x16(p23, w2), wasm_i16x8_extmul_high_i8x16(c01, w3));
      v128_t s2 = wasm_i16x8_add(wasm_i16x8_extmul_low_i8x16(c23, w4), wasm_i16x8_extmul_high_i8x16(c23, w5));
      v128_t s3 = wasm_i16x8_add(wasm_i16x8_extmul_high_i8x16(n01, w6), wasm_i16x8_extmul_low_i8x16(n23, w7));
      v128_t s4 = wasm_i16x8_extmul_high_i8x16(n23, w8);
      v128_t lo = dw_b_lo, hi = dw_b_hi;
      ADD_I16_TO_I32(lo, hi, s0); ADD_I16_TO_I32(lo, hi, s1); ADD_I16_TO_I32(lo, hi, s2);
      ADD_I16_TO_I32(lo, hi, s3); ADD_I16_TO_I32(lo, hi, s4);
      wasm_v128_store64_lane(out_row + 16, requantize8_signed(lo, hi, dw_m), 0);
    }
    {
      v128_t s0 = wasm_i16x8_add(wasm_i16x8_extmul_low_i8x16(p23, w0), wasm_i16x8_extmul_high_i8x16(p23, w1));
      v128_t s1 = wasm_i16x8_add(wasm_i16x8_extmul_low_i8x16(p4z, w2), wasm_i16x8_extmul_low_i8x16(c23, w3));
      v128_t s2 = wasm_i16x8_add(wasm_i16x8_extmul_high_i8x16(c23, w4), wasm_i16x8_extmul_low_i8x16(c4z, w5));
      v128_t s3 = wasm_i16x8_add(wasm_i16x8_extmul_low_i8x16(n23, w6), wasm_i16x8_extmul_high_i8x16(n23, w7));
      v128_t s4 = wasm_i16x8_extmul_low_i8x16(n4z, w8);
      v128_t lo = dw_b_lo, hi = dw_b_hi;
      ADD_I16_TO_I32(lo, hi, s0); ADD_I16_TO_I32(lo, hi, s1); ADD_I16_TO_I32(lo, hi, s2);
      ADD_I16_TO_I32(lo, hi, s3); ADD_I16_TO_I32(lo, hi, s4);
      wasm_v128_store64_lane(out_row + 24, requantize8_signed(lo, hi, dw_m), 0);
    }
    {
      v128_t s0 = wasm_i16x8_add(wasm_i16x8_extmul_high_i8x16(p23, w0), wasm_i16x8_extmul_low_i8x16(p4z, w1));
      v128_t s1 = wasm_i16x8_add(wasm_i16x8_extmul_high_i8x16(c23, w3), wasm_i16x8_extmul_low_i8x16(c4z, w4));
      v128_t s2 = wasm_i16x8_add(wasm_i16x8_extmul_high_i8x16(n23, w6), wasm_i16x8_extmul_low_i8x16(n4z, w7));
      v128_t lo = dw_b_lo, hi = dw_b_hi;
      ADD_I16_TO_I32(lo, hi, s0); ADD_I16_TO_I32(lo, hi, s1); ADD_I16_TO_I32(lo, hi, s2);
      wasm_v128_store64_lane(out_row + 32, requantize8_signed(lo, hi, dw_m), 0);
    }
    p01 = c01; p23 = c23; p4z = c4z;
    c01 = n01; c23 = n23; c4z = n4z;
  }
  #undef ADD_I16_TO_I32
}

__attribute__((noinline)) void pw_block(
    const int8_t* __restrict src, int8_t* __restrict dst,
    const v128_t* __restrict wl, const v128_t* __restrict wh,
    const int32_t* __restrict bias, int32_t mult) {
  const v128_t b_lo = wasm_v128_load(bias + 0);
  const v128_t b_hi = wasm_v128_load(bias + 4);
  const v128_t pl0 = wl[0], pl1 = wl[1], pl2 = wl[2], pl3 = wl[3];
  const v128_t ph0 = wh[0], ph1 = wh[1], ph2 = wh[2], ph3 = wh[3];
  const v128_t v_mult = wasm_i32x4_splat(mult);

  for (int el = 0; el < 124; el += 2) {
    v128_t q = wasm_v128_load(src + el * 8);
    v128_t xa = wasm_i16x8_extend_low_i8x16(q);
    v128_t xb = wasm_i16x8_extend_high_i8x16(q);

    v128_t al = wasm_i32x4_add(b_lo, wasm_i32x4_add(
        wasm_i32x4_dot_i16x8(wasm_i32x4_shuffle(xa, xa, 0,0,0,0), pl0),
        wasm_i32x4_dot_i16x8(wasm_i32x4_shuffle(xa, xa, 1,1,1,1), pl1)));
    v128_t ah = wasm_i32x4_add(b_hi, wasm_i32x4_add(
        wasm_i32x4_dot_i16x8(wasm_i32x4_shuffle(xa, xa, 0,0,0,0), ph0),
        wasm_i32x4_dot_i16x8(wasm_i32x4_shuffle(xa, xa, 1,1,1,1), ph1)));
    al = wasm_i32x4_add(al, wasm_i32x4_add(
        wasm_i32x4_dot_i16x8(wasm_i32x4_shuffle(xa, xa, 2,2,2,2), pl2),
        wasm_i32x4_dot_i16x8(wasm_i32x4_shuffle(xa, xa, 3,3,3,3), pl3)));
    ah = wasm_i32x4_add(ah, wasm_i32x4_add(
        wasm_i32x4_dot_i16x8(wasm_i32x4_shuffle(xa, xa, 2,2,2,2), ph2),
        wasm_i32x4_dot_i16x8(wasm_i32x4_shuffle(xa, xa, 3,3,3,3), ph3)));

    v128_t bl = wasm_i32x4_add(b_lo, wasm_i32x4_add(
        wasm_i32x4_dot_i16x8(wasm_i32x4_shuffle(xb, xb, 0,0,0,0), pl0),
        wasm_i32x4_dot_i16x8(wasm_i32x4_shuffle(xb, xb, 1,1,1,1), pl1)));
    v128_t bh = wasm_i32x4_add(b_hi, wasm_i32x4_add(
        wasm_i32x4_dot_i16x8(wasm_i32x4_shuffle(xb, xb, 0,0,0,0), ph0),
        wasm_i32x4_dot_i16x8(wasm_i32x4_shuffle(xb, xb, 1,1,1,1), ph1)));
    bl = wasm_i32x4_add(bl, wasm_i32x4_add(
        wasm_i32x4_dot_i16x8(wasm_i32x4_shuffle(xb, xb, 2,2,2,2), pl2),
        wasm_i32x4_dot_i16x8(wasm_i32x4_shuffle(xb, xb, 3,3,3,3), pl3)));
    bh = wasm_i32x4_add(bh, wasm_i32x4_add(
        wasm_i32x4_dot_i16x8(wasm_i32x4_shuffle(xb, xb, 2,2,2,2), ph2),
        wasm_i32x4_dot_i16x8(wasm_i32x4_shuffle(xb, xb, 3,3,3,3), ph3)));

    v128_t ra = requantize8_relu(al, ah, v_mult);
    v128_t rb = requantize8_relu(bl, bh, v_mult);
    wasm_v128_store(dst + el * 8, wasm_i64x2_shuffle(ra, rb, 0, 2));
  }
  {
    v128_t xa = wasm_i16x8_extend_low_i8x16(wasm_v128_load64_zero(src + 124 * 8));
    v128_t al = wasm_i32x4_add(b_lo, wasm_i32x4_add(
        wasm_i32x4_dot_i16x8(wasm_i32x4_shuffle(xa, xa, 0,0,0,0), pl0),
        wasm_i32x4_dot_i16x8(wasm_i32x4_shuffle(xa, xa, 1,1,1,1), pl1)));
    v128_t ah = wasm_i32x4_add(b_hi, wasm_i32x4_add(
        wasm_i32x4_dot_i16x8(wasm_i32x4_shuffle(xa, xa, 0,0,0,0), ph0),
        wasm_i32x4_dot_i16x8(wasm_i32x4_shuffle(xa, xa, 1,1,1,1), ph1)));
    al = wasm_i32x4_add(al, wasm_i32x4_add(
        wasm_i32x4_dot_i16x8(wasm_i32x4_shuffle(xa, xa, 2,2,2,2), pl2),
        wasm_i32x4_dot_i16x8(wasm_i32x4_shuffle(xa, xa, 3,3,3,3), pl3)));
    ah = wasm_i32x4_add(ah, wasm_i32x4_add(
        wasm_i32x4_dot_i16x8(wasm_i32x4_shuffle(xa, xa, 2,2,2,2), ph2),
        wasm_i32x4_dot_i16x8(wasm_i32x4_shuffle(xa, xa, 3,3,3,3), ph3)));
    wasm_v128_store64_lane(dst + 124 * 8, requantize8_relu(al, ah, v_mult), 0);
  }
}

__attribute__((noinline)) void feature_for_hop(int hop, int8_t* __restrict out) {
  const int base = hop * HOP_SAMPLES;
  const int16_t* __restrict pcm_base = pcm_ptr() + base;
  const v128_t v_zero = wasm_i32x4_const_splat(0);
  for (int i = 0; i < WINDOW_SAMPLES; i += 4) {
    v128_t s = wasm_i32x4_extend_low_i16x8(wasm_v128_load64_zero(pcm_base + i));
    v128_t w = wasm_v128_load(KWS_WINDOW_Q15 + i);
    wasm_v128_store(re_buf + i, wasm_i32x4_shr(wasm_i32x4_mul(s, w), 15));
    wasm_v128_store(im_buf + i, v_zero);
  }
  for (int i = WINDOW_SAMPLES; i < FFT_SIZE; i += 4) {
    wasm_v128_store(re_buf + i, v_zero);
    wasm_v128_store(im_buf + i, v_zero);
  }
  for (int k = 0; k < bitrev_count; k++) {
    int i = bitrev_i[k], j = bitrev_j[k];
    int32_t tr = re_buf[i]; re_buf[i] = re_buf[j]; re_buf[j] = tr;
  }
  {
    const v128_t v_wr = wasm_i32x4_const_splat(32767);
    for (int start = 0; start < FFT_SIZE; start += 8) {
      v128_t v0 = wasm_v128_load(re_buf + start), v1 = wasm_v128_load(re_buf + start + 4);
      v128_t ar = wasm_i32x4_shuffle(v0, v1, 0, 2, 4, 6), br = wasm_i32x4_shuffle(v0, v1, 1, 3, 5, 7);
      v128_t tr = wasm_i32x4_shr(wasm_i32x4_mul(br, v_wr), 15);
      v128_t re = wasm_i32x4_shr(wasm_i32x4_add(ar, tr), 1), ro = wasm_i32x4_shr(wasm_i32x4_sub(ar, tr), 1);
      wasm_v128_store(re_buf + start, wasm_i32x4_shuffle(re, ro, 0, 4, 1, 5));
      wasm_v128_store(re_buf + start + 4, wasm_i32x4_shuffle(re, ro, 2, 6, 3, 7));
    }
  }
  {
    const int32_t wr0 = KWS_TWIDDLE_REAL_Q15[0], wi1 = KWS_TWIDDLE_IMAG_Q15[128];
    for (int start = 0; start < FFT_SIZE; start += 4) {
      int32_t ar0 = re_buf[start + 0], br0 = re_buf[start + 2];
      int32_t tr0 = static_cast<int32_t>((static_cast<int64_t>(br0) * wr0) >> 15);
      re_buf[start + 0] = (ar0 + tr0) >> 1; re_buf[start + 2] = (ar0 - tr0) >> 1;
      int32_t ar1 = re_buf[start + 1], br1 = re_buf[start + 3];
      int32_t ti1 = static_cast<int32_t>((static_cast<int64_t>(br1) * wi1) >> 15);
      re_buf[start + 1] = ar1 >> 1; im_buf[start + 1] = ti1 >> 1;
      re_buf[start + 3] = ar1 >> 1; im_buf[start + 3] = (-ti1) >> 1;
    }
  }
  for (int length = 8; length <= FFT_SIZE; length <<= 1) {
    const int half = length >> 1;
    const int32_t* __restrict tw_r = tw_re_stage + half, * __restrict tw_i = tw_im_stage + half;
    for (int start = 0; start < FFT_SIZE; start += length) {
      int32_t* __restrict ra = re_buf + start, * __restrict ia = im_buf + start;
      int32_t* __restrict rb = ra + half, * __restrict ib = ia + half;
      for (int o = 0; o < half; o += 4) {
        v128_t br = wasm_v128_load(rb + o), bi = wasm_v128_load(ib + o);
        v128_t wr = wasm_v128_load(tw_r + o), wi = wasm_v128_load(tw_i + o);
        v128_t tr_lo = wasm_i64x2_shr(wasm_i64x2_sub(wasm_i64x2_extmul_low_i32x4(br, wr), wasm_i64x2_extmul_low_i32x4(bi, wi)), 15);
        v128_t tr_hi = wasm_i64x2_shr(wasm_i64x2_sub(wasm_i64x2_extmul_high_i32x4(br, wr), wasm_i64x2_extmul_high_i32x4(bi, wi)), 15);
        v128_t ti_lo = wasm_i64x2_shr(wasm_i64x2_add(wasm_i64x2_extmul_low_i32x4(br, wi), wasm_i64x2_extmul_low_i32x4(bi, wr)), 15);
        v128_t ti_hi = wasm_i64x2_shr(wasm_i64x2_add(wasm_i64x2_extmul_high_i32x4(br, wi), wasm_i64x2_extmul_high_i32x4(bi, wr)), 15);
        v128_t tr = wasm_i32x4_shuffle(tr_lo, tr_hi, 0, 2, 4, 6), ti = wasm_i32x4_shuffle(ti_lo, ti_hi, 0, 2, 4, 6);
        v128_t ar = wasm_v128_load(ra + o), ai = wasm_v128_load(ia + o);
        wasm_v128_store(ra + o, wasm_i32x4_shr(wasm_i32x4_add(ar, tr), 1));
        wasm_v128_store(ia + o, wasm_i32x4_shr(wasm_i32x4_add(ai, ti), 1));
        wasm_v128_store(rb + o, wasm_i32x4_shr(wasm_i32x4_sub(ar, tr), 1));
        wasm_v128_store(ib + o, wasm_i32x4_shr(wasm_i32x4_sub(ai, ti), 1));
      }
    }
  }
  for (int band = 0; band < FEATURES; band++) {
    int begin = 1 + (band * 256) / FEATURES, end = 1 + ((band + 1) * 256) / FEATURES;
    v128_t acc = wasm_i32x4_const_splat(0);
    int bin = begin;
    for (; bin + 4 <= end; bin += 4)
      acc = wasm_i32x4_add(acc, wasm_i32x4_add(wasm_i32x4_abs(wasm_v128_load(re_buf + bin)), wasm_i32x4_abs(wasm_v128_load(im_buf + bin))));
    uint32_t sum = 1u + static_cast<uint32_t>(wasm_i32x4_extract_lane(acc, 0)) + static_cast<uint32_t>(wasm_i32x4_extract_lane(acc, 1))
        + static_cast<uint32_t>(wasm_i32x4_extract_lane(acc, 2)) + static_cast<uint32_t>(wasm_i32x4_extract_lane(acc, 3));
    for (; bin < end; bin++) { int32_t r = re_buf[bin], im = im_buf[bin]; sum += static_cast<uint32_t>((r < 0 ? -r : r) + (im < 0 ? -im : im)); }
    bands[band] = ilog2_u32(sum);
  }
  v128_t b0 = wasm_v128_load(bands + 0), b1 = wasm_v128_load(bands + 4);
  int32_t b8 = bands[8], b9 = bands[9];
  for (int coeff = 0; coeff < FEATURES; coeff++) {
    const int32_t* dct = KWS_DCT_Q15 + coeff * FEATURES;
    v128_t s = wasm_i32x4_add(wasm_i32x4_mul(b0, wasm_v128_load(dct + 0)), wasm_i32x4_mul(b1, wasm_v128_load(dct + 4)));
    int32_t sum = wasm_i32x4_extract_lane(s, 0) + wasm_i32x4_extract_lane(s, 1)
                + wasm_i32x4_extract_lane(s, 2) + wasm_i32x4_extract_lane(s, 3) + b8 * dct[8] + b9 * dct[9];
    out[coeff] = KWS_NORMALIZATION_I8[coeff * 256 + clamp_i8_scalar(static_cast<int64_t>(sum >> 13)) + 128];
  }
}

__attribute__((noinline)) void conv0_layer() {
  const v128_t c0_bias_lo = wasm_v128_load(KWS_CONV0_BIASES + 0);
  const v128_t c0_bias_hi = wasm_v128_load(KWS_CONV0_BIASES + 4);
  const v128_t c0_mult = wasm_i32x4_const_splat(static_cast<int32_t>(KWS_CONV0_MULTIPLIER_Q24));
  for (int row = 0; row < ROWS; row++) {
    const int base_r = row * 2;
    v128_t l0 = c0_bias_lo, h0 = c0_bias_hi;
    v128_t l1 = c0_bias_lo, h1 = c0_bias_hi;
    v128_t l2 = c0_bias_lo, h2 = c0_bias_hi;
    v128_t l3 = c0_bias_lo, h3 = c0_bias_hi;
    v128_t l4 = c0_bias_lo, h4 = c0_bias_hi;
    for (int kr = 0; kr < 10; kr++) {
      v128_t raw = wasm_v128_load(pad_ctx[base_r + kr]);
      v128_t lo8 = wasm_i16x8_extend_low_i8x16(raw);
      v128_t hi8 = wasm_i16x8_extend_high_i8x16(raw);
      v128_t p0 = wasm_i32x4_shuffle(lo8, lo8, 0,0,0,0), p1 = wasm_i32x4_shuffle(lo8, lo8, 1,1,1,1);
      v128_t p2 = wasm_i32x4_shuffle(lo8, lo8, 2,2,2,2), p3 = wasm_i32x4_shuffle(lo8, lo8, 3,3,3,3);
      v128_t p4 = wasm_i32x4_shuffle(hi8, hi8, 0,0,0,0), p5 = wasm_i32x4_shuffle(hi8, hi8, 1,1,1,1);
      v128_t wl0 = conv0_w_lo[kr * 2], wh0 = conv0_w_hi[kr * 2];
      v128_t wl1 = conv0_w_lo[kr * 2 + 1], wh1 = conv0_w_hi[kr * 2 + 1];
      l0 = wasm_i32x4_add(l0, wasm_i32x4_add(wasm_i32x4_dot_i16x8(p0, wl0), wasm_i32x4_dot_i16x8(p1, wl1)));
      h0 = wasm_i32x4_add(h0, wasm_i32x4_add(wasm_i32x4_dot_i16x8(p0, wh0), wasm_i32x4_dot_i16x8(p1, wh1)));
      l1 = wasm_i32x4_add(l1, wasm_i32x4_add(wasm_i32x4_dot_i16x8(p1, wl0), wasm_i32x4_dot_i16x8(p2, wl1)));
      h1 = wasm_i32x4_add(h1, wasm_i32x4_add(wasm_i32x4_dot_i16x8(p1, wh0), wasm_i32x4_dot_i16x8(p2, wh1)));
      l2 = wasm_i32x4_add(l2, wasm_i32x4_add(wasm_i32x4_dot_i16x8(p2, wl0), wasm_i32x4_dot_i16x8(p3, wl1)));
      h2 = wasm_i32x4_add(h2, wasm_i32x4_add(wasm_i32x4_dot_i16x8(p2, wh0), wasm_i32x4_dot_i16x8(p3, wh1)));
      l3 = wasm_i32x4_add(l3, wasm_i32x4_add(wasm_i32x4_dot_i16x8(p3, wl0), wasm_i32x4_dot_i16x8(p4, wl1)));
      h3 = wasm_i32x4_add(h3, wasm_i32x4_add(wasm_i32x4_dot_i16x8(p3, wh0), wasm_i32x4_dot_i16x8(p4, wh1)));
      l4 = wasm_i32x4_add(l4, wasm_i32x4_add(wasm_i32x4_dot_i16x8(p4, wl0), wasm_i32x4_dot_i16x8(p5, wl1)));
      h4 = wasm_i32x4_add(h4, wasm_i32x4_add(wasm_i32x4_dot_i16x8(p4, wh0), wasm_i32x4_dot_i16x8(p5, wh1)));
    }
    int8_t* out_row = act_a + row * 40;
    v128_t r0 = requantize8_relu(l0, h0, c0_mult), r1 = requantize8_relu(l1, h1, c0_mult);
    v128_t r2 = requantize8_relu(l2, h2, c0_mult), r3 = requantize8_relu(l3, h3, c0_mult);
    v128_t r4 = requantize8_relu(l4, h4, c0_mult);
    wasm_v128_store(out_row + 0, wasm_i64x2_shuffle(r0, r1, 0, 2));
    wasm_v128_store(out_row + 16, wasm_i64x2_shuffle(r2, r3, 0, 2));
    wasm_v128_store64_lane(out_row + 32, r4, 0);
  }
}

void infer_hop(const int8_t* __restrict feature, int32_t* __restrict scores) {
  for (int r = 4; r < 52; r++) wasm_v128_store(pad_ctx[r], wasm_v128_load(pad_ctx[r + 1]));
  for (int f = 0; f < FEATURES; f++) pad_ctx[52][1 + f] = feature[f];

  conv0_layer();

  dw_block(act_a, act_b, dw_w_packed[0], KWS_DW0_BIASES, static_cast<int32_t>(KWS_DW0_MULTIPLIER_Q24));
  pw_block(act_b, act_a, pw_w_lo[0], pw_w_hi[0], KWS_PW0_BIASES, static_cast<int32_t>(KWS_PW0_MULTIPLIER_Q24));
  dw_block(act_a, act_b, dw_w_packed[1], KWS_DW1_BIASES, static_cast<int32_t>(KWS_DW1_MULTIPLIER_Q24));
  pw_block(act_b, act_a, pw_w_lo[1], pw_w_hi[1], KWS_PW1_BIASES, static_cast<int32_t>(KWS_PW1_MULTIPLIER_Q24));
  dw_block(act_a, act_b, dw_w_packed[2], KWS_DW2_BIASES, static_cast<int32_t>(KWS_DW2_MULTIPLIER_Q24));
  pw_block(act_b, act_a, pw_w_lo[2], pw_w_hi[2], KWS_PW2_BIASES, static_cast<int32_t>(KWS_PW2_MULTIPLIER_Q24));
  dw_block(act_a, act_b, dw_w_packed[3], KWS_DW3_BIASES, static_cast<int32_t>(KWS_DW3_MULTIPLIER_Q24));
  pw_block(act_b, act_a, pw_w_lo[3], pw_w_hi[3], KWS_PW3_BIASES, static_cast<int32_t>(KWS_PW3_MULTIPLIER_Q24));

  v128_t sum8 = wasm_i16x8_const_splat(0);
  for (int i = 0; i < 124 * CHANNELS; i += 16) {
    v128_t q = wasm_v128_load(act_a + i);
    sum8 = wasm_i16x8_add(sum8, wasm_i16x8_add(wasm_i16x8_extend_low_i8x16(q), wasm_i16x8_extend_high_i8x16(q)));
  }
  sum8 = wasm_i16x8_add(sum8, wasm_i16x8_extend_low_i8x16(wasm_v128_load64_zero(act_a + 124 * CHANNELS)));

  int16_t pooled[8];
  pooled[0] = static_cast<int16_t>(round_div_i64(wasm_i16x8_extract_lane(sum8, 0), ELEMENTS));
  pooled[1] = static_cast<int16_t>(round_div_i64(wasm_i16x8_extract_lane(sum8, 1), ELEMENTS));
  pooled[2] = static_cast<int16_t>(round_div_i64(wasm_i16x8_extract_lane(sum8, 2), ELEMENTS));
  pooled[3] = static_cast<int16_t>(round_div_i64(wasm_i16x8_extract_lane(sum8, 3), ELEMENTS));
  pooled[4] = static_cast<int16_t>(round_div_i64(wasm_i16x8_extract_lane(sum8, 4), ELEMENTS));
  pooled[5] = static_cast<int16_t>(round_div_i64(wasm_i16x8_extract_lane(sum8, 5), ELEMENTS));
  pooled[6] = static_cast<int16_t>(round_div_i64(wasm_i16x8_extract_lane(sum8, 6), ELEMENTS));
  pooled[7] = static_cast<int16_t>(round_div_i64(wasm_i16x8_extract_lane(sum8, 7), ELEMENTS));
  v128_t v_pool = wasm_v128_load(pooled);

  for (int ci = 0; ci < CLASSES; ci++) {
    v128_t w = wasm_i16x8_extend_low_i8x16(wasm_v128_load64_zero(KWS_DENSE_WEIGHTS + ci * CHANNELS));
    v128_t prod = wasm_i32x4_dot_i16x8(v_pool, w);
    scores[ci] = KWS_DENSE_BIASES[ci]
        + wasm_i32x4_extract_lane(prod, 0) + wasm_i32x4_extract_lane(prod, 1)
        + wasm_i32x4_extract_lane(prod, 2) + wasm_i32x4_extract_lane(prod, 3);
  }
}

uint32_t fnv1a(const uint8_t* data, uint32_t length) {
  uint32_t hash = 0x811c9dc5u;
  for (uint32_t i = 0; i < length; i++) { hash ^= data[i]; hash *= 0x01000193u; }
  return hash;
}

}  // namespace

extern "C" {

__attribute__((visibility("default"), export_name("kws_run")))
int32_t kws_run(void) {
  init_tables();
  detection_count_value = 0;
  const v128_t v_zero = wasm_i32x4_const_splat(0);
  for (int r = 0; r < 58; r++) wasm_v128_store(pad_ctx[r], v_zero);

  int8_t* all_feat = all_features_ptr();
  int32_t* all_sc = all_scores_ptr();
  uint32_t* dets = detections_ptr();
  uint32_t* ctrs = counters_ptr_mem();
  uint32_t* fnvs = fnvs_ptr();

  int accepted = 10, candidate = 10, candidate_count = 0;
  for (int hop = 0; hop < HOPS; hop++) {
    int8_t* feature = &all_feat[hop * FEATURES];
    int32_t* scores = &all_sc[hop * CLASSES];
    feature_for_hop(hop, feature);
    infer_hop(feature, scores);
    int best = 0;
    for (int c = 1; c < CLASSES; c++) if (scores[c] > scores[best]) best = c;
    if (best == candidate) candidate_count++;
    else { candidate = best; candidate_count = 1; }
    if (candidate_count == 5 && candidate != accepted) {
      accepted = candidate;
      if (accepted != 10 && detection_count_value < HOPS) {
        int out = detection_count_value * 3;
        dets[out] = static_cast<uint32_t>(hop);
        dets[out + 1] = static_cast<uint32_t>(accepted);
        dets[out + 2] = static_cast<uint32_t>(scores[accepted]);
        detection_count_value++;
      }
    }
  }
  ctrs[0] = 300; ctrs[1] = 300; ctrs[2] = 300 * 480;
  ctrs[3] = 300; ctrs[4] = 300 * 2304; ctrs[5] = 300 * 256;
  ctrs[6] = 300 * 10; ctrs[7] = 300 * 25 * 5 * 8 * 10 * 4;
  ctrs[8] = 300 * 4 * 25 * 5 * 8 * 9; ctrs[9] = 300 * 4 * 25 * 5 * 8 * 8;
  ctrs[10] = 300 * 25 * 5 * 8; ctrs[11] = 300 * 8 * 12;
  ctrs[12] = 300 * 12; ctrs[13] = 300 * 10; ctrs[14] = 193280;
  ctrs[15] = 300 * 10 + 300 * 12 * 4 + static_cast<uint32_t>(detection_count_value) * 12u;
  ctrs[16] = static_cast<uint32_t>(detection_count_value) * 3u;
  fnvs[0] = fnv1a(reinterpret_cast<const uint8_t*>(all_feat), HOPS * FEATURES);
  fnvs[1] = fnv1a(reinterpret_cast<const uint8_t*>(all_sc), HOPS * CLASSES * 4);
  fnvs[2] = fnv1a(reinterpret_cast<const uint8_t*>(dets), static_cast<uint32_t>(detection_count_value) * 12u);
  return 0;
}

}  // extern "C"
