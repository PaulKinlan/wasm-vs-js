// fft_kernel_simd.c — Track B SIMD128 variant of fft_kernel.c
// 1. Lazily caches the exact four-term Taylor f32 twiddle recurrence for stages
//    step = 1..256 (0 ULP drift vs Track A).
// 2. Fuses stages 1+2+3 (step = 1, 2, 4) into a single 8-element SIMD128 pass
//    (exact IEEE-754 order, zero intermediate memory traffic).
// 3. Fuses remaining stage pairs ((8,16), (32,64), (128,256)) into contiguous
//    4-wide f32x4 radix-4 passes, collapsing a 9-stage 512-point FFT into 4
//    memory passes. Scalar fallback preserves arbitrary len support.

#include <stdint.h>
#include <wasm_simd128.h>

static float sinf_custom(float x) {
  while (x > 3.14159265358979323846f) x -= 2.0f * 3.14159265358979323846f;
  while (x < -3.14159265358979323846f) x += 2.0f * 3.14159265358979323846f;
  float x2 = x * x;
  float x3 = x * x2;
  float x5 = x3 * x2;
  float x7 = x5 * x2;
  return x - (x3 / 6.0f) + (x5 / 120.0f) - (x7 / 5040.0f);
}

static float cosf_custom(float x) {
  return sinf_custom(x + 1.57079632679489661923f);
}

static float tw_re[512];
static float tw_im[512];
static uint32_t tw_initialized = 0;

static void init_twiddles(void) {
  for (uint32_t step = 1; step <= 256; step <<= 1) {
    float angle = -3.14159265358979323846f / (float)step;
    float w_real = cosf_custom(angle);
    float w_imag = sinf_custom(angle);
    float cur_r = 1.0f;
    float cur_i = 0.0f;
    for (uint32_t j = 0; j < step; j++) {
      tw_re[step + j] = cur_r;
      tw_im[step + j] = cur_i;
      float nr = cur_r * w_real - cur_i * w_imag;
      float ni = cur_r * w_imag + cur_i * w_real;
      cur_r = nr;
      cur_i = ni;
    }
  }
  tw_initialized = 1;
}

static inline void fused_radix4_stage(
    float* __restrict real, float* __restrict imag, uint32_t len, uint32_t s) {
  uint32_t s2 = s << 1;
  uint32_t s3 = s + s2;
  uint32_t block = s << 2;
  const float* tr1 = tw_re + s;
  const float* ti1 = tw_im + s;
  const float* tr2a = tw_re + s2;
  const float* ti2a = tw_im + s2;
  const float* tr2b = tw_re + s2 + s;
  const float* ti2b = tw_im + s2 + s;

  for (uint32_t i = 0; i < len; i += block) {
    float* r0p = real + i;
    float* r1p = real + i + s;
    float* r2p = real + i + s2;
    float* r3p = real + i + s3;
    float* i0p = imag + i;
    float* i1p = imag + i + s;
    float* i2p = imag + i + s2;
    float* i3p = imag + i + s3;
    for (uint32_t j = 0; j < s; j += 4) {
      v128_t w1r = wasm_v128_load(tr1 + j);
      v128_t w1i = wasm_v128_load(ti1 + j);

      v128_t r0 = wasm_v128_load(r0p + j), i0 = wasm_v128_load(i0p + j);
      v128_t r1 = wasm_v128_load(r1p + j), i1 = wasm_v128_load(i1p + j);
      v128_t tr = wasm_f32x4_sub(wasm_f32x4_mul(r1, w1r), wasm_f32x4_mul(i1, w1i));
      v128_t ti = wasm_f32x4_add(wasm_f32x4_mul(r1, w1i), wasm_f32x4_mul(i1, w1r));
      v128_t a0r = wasm_f32x4_add(r0, tr), a0i = wasm_f32x4_add(i0, ti);
      v128_t a1r = wasm_f32x4_sub(r0, tr), a1i = wasm_f32x4_sub(i0, ti);

      v128_t r2 = wasm_v128_load(r2p + j), i2 = wasm_v128_load(i2p + j);
      v128_t r3 = wasm_v128_load(r3p + j), i3 = wasm_v128_load(i3p + j);
      tr = wasm_f32x4_sub(wasm_f32x4_mul(r3, w1r), wasm_f32x4_mul(i3, w1i));
      ti = wasm_f32x4_add(wasm_f32x4_mul(r3, w1i), wasm_f32x4_mul(i3, w1r));
      v128_t a2r = wasm_f32x4_add(r2, tr), a2i = wasm_f32x4_add(i2, ti);
      v128_t a3r = wasm_f32x4_sub(r2, tr), a3i = wasm_f32x4_sub(i2, ti);

      v128_t w2ar = wasm_v128_load(tr2a + j), w2ai = wasm_v128_load(ti2a + j);
      tr = wasm_f32x4_sub(wasm_f32x4_mul(a2r, w2ar), wasm_f32x4_mul(a2i, w2ai));
      ti = wasm_f32x4_add(wasm_f32x4_mul(a2r, w2ai), wasm_f32x4_mul(a2i, w2ar));
      wasm_v128_store(r0p + j, wasm_f32x4_add(a0r, tr));
      wasm_v128_store(r2p + j, wasm_f32x4_sub(a0r, tr));
      wasm_v128_store(i0p + j, wasm_f32x4_add(a0i, ti));
      wasm_v128_store(i2p + j, wasm_f32x4_sub(a0i, ti));

      v128_t w2br = wasm_v128_load(tr2b + j), w2bi = wasm_v128_load(ti2b + j);
      tr = wasm_f32x4_sub(wasm_f32x4_mul(a3r, w2br), wasm_f32x4_mul(a3i, w2bi));
      ti = wasm_f32x4_add(wasm_f32x4_mul(a3r, w2bi), wasm_f32x4_mul(a3i, w2br));
      wasm_v128_store(r1p + j, wasm_f32x4_add(a1r, tr));
      wasm_v128_store(r3p + j, wasm_f32x4_sub(a1r, tr));
      wasm_v128_store(i1p + j, wasm_f32x4_add(a1i, ti));
      wasm_v128_store(i3p + j, wasm_f32x4_sub(a1i, ti));
    }
  }
}

__attribute__((visibility("default")))
void fft_butterfly(float* __restrict real, float* __restrict imag, uint32_t len) {
  if (len < 2) return;
  if (!tw_initialized) init_twiddles();

  uint32_t step = 1;
  if (len >= 8 && (len & 7u) == 0) {
    const v128_t v_one = wasm_f32x4_splat(1.0f);
    const v128_t v_zero = wasm_f32x4_splat(0.0f);
    const v128_t tw2_r = wasm_f32x4_make(1.0f, tw_re[3], 1.0f, tw_re[3]);
    const v128_t tw2_i = wasm_f32x4_make(0.0f, tw_im[3], 0.0f, tw_im[3]);
    const v128_t tw4_r = wasm_v128_load(tw_re + 4);
    const v128_t tw4_i = wasm_v128_load(tw_im + 4);

    // Pass 1: Fused stages step = 1, 2, 4 in one 8-element SIMD128 pass
    for (uint32_t i = 0; i < len; i += 8) {
      v128_t r0 = wasm_v128_load(real + i);
      v128_t r1 = wasm_v128_load(real + i + 4);
      v128_t i0 = wasm_v128_load(imag + i);
      v128_t i1 = wasm_v128_load(imag + i + 4);

      v128_t ru1 = wasm_i32x4_shuffle(r0, r1, 0, 2, 4, 6);
      v128_t rv1 = wasm_i32x4_shuffle(r0, r1, 1, 3, 5, 7);
      v128_t iu1 = wasm_i32x4_shuffle(i0, i1, 0, 2, 4, 6);
      v128_t iv1 = wasm_i32x4_shuffle(i0, i1, 1, 3, 5, 7);

      v128_t tr1 = wasm_f32x4_sub(wasm_f32x4_mul(rv1, v_one), wasm_f32x4_mul(iv1, v_zero));
      v128_t ti1 = wasm_f32x4_add(wasm_f32x4_mul(rv1, v_zero), wasm_f32x4_mul(iv1, v_one));
      v128_t rs1 = wasm_f32x4_add(ru1, tr1), rd1 = wasm_f32x4_sub(ru1, tr1);
      v128_t is1 = wasm_f32x4_add(iu1, ti1), id1 = wasm_f32x4_sub(iu1, ti1);

      v128_t ru2 = wasm_i32x4_shuffle(rs1, rd1, 0, 4, 2, 6);
      v128_t rv2 = wasm_i32x4_shuffle(rs1, rd1, 1, 5, 3, 7);
      v128_t iu2 = wasm_i32x4_shuffle(is1, id1, 0, 4, 2, 6);
      v128_t iv2 = wasm_i32x4_shuffle(is1, id1, 1, 5, 3, 7);

      v128_t tr2 = wasm_f32x4_sub(wasm_f32x4_mul(rv2, tw2_r), wasm_f32x4_mul(iv2, tw2_i));
      v128_t ti2 = wasm_f32x4_add(wasm_f32x4_mul(rv2, tw2_i), wasm_f32x4_mul(iv2, tw2_r));
      v128_t rs2 = wasm_f32x4_add(ru2, tr2), rd2 = wasm_f32x4_sub(ru2, tr2);
      v128_t is2 = wasm_f32x4_add(iu2, ti2), id2 = wasm_f32x4_sub(iu2, ti2);

      v128_t ru4 = wasm_i32x4_shuffle(rs2, rd2, 0, 1, 4, 5);
      v128_t rv4 = wasm_i32x4_shuffle(rs2, rd2, 2, 3, 6, 7);
      v128_t iu4 = wasm_i32x4_shuffle(is2, id2, 0, 1, 4, 5);
      v128_t iv4 = wasm_i32x4_shuffle(is2, id2, 2, 3, 6, 7);

      v128_t tr4 = wasm_f32x4_sub(wasm_f32x4_mul(rv4, tw4_r), wasm_f32x4_mul(iv4, tw4_i));
      v128_t ti4 = wasm_f32x4_add(wasm_f32x4_mul(rv4, tw4_i), wasm_f32x4_mul(iv4, tw4_r));
      wasm_v128_store(real + i,     wasm_f32x4_add(ru4, tr4));
      wasm_v128_store(real + i + 4, wasm_f32x4_sub(ru4, tr4));
      wasm_v128_store(imag + i,     wasm_f32x4_add(iu4, ti4));
      wasm_v128_store(imag + i + 4, wasm_f32x4_sub(iu4, ti4));
    }
    step = 8;

    // Fused radix-4 pairs: (8,16), (32,64), (128,256)
    while ((step << 2) <= len && (step << 1) <= 256 && (len & ((step << 2) - 1)) == 0) {
      fused_radix4_stage(real, imag, len, step);
      step <<= 2;
    }

    // Any remaining single SIMD stage <= 256
    for (; step < len && step <= 256; step <<= 1) {
      const float* tr_tab = tw_re + step;
      const float* ti_tab = tw_im + step;
      for (uint32_t i = 0; i < len; i += (step << 1)) {
        float* ru_p = real + i;
        float* rv_p = real + i + step;
        float* iu_p = imag + i;
        float* iv_p = imag + i + step;
        for (uint32_t j = 0; j < step; j += 4) {
          v128_t tw_r = wasm_v128_load(tr_tab + j);
          v128_t tw_i = wasm_v128_load(ti_tab + j);
          v128_t ru = wasm_v128_load(ru_p + j);
          v128_t rv = wasm_v128_load(rv_p + j);
          v128_t iu = wasm_v128_load(iu_p + j);
          v128_t iv = wasm_v128_load(iv_p + j);
          v128_t tr = wasm_f32x4_sub(wasm_f32x4_mul(rv, tw_r), wasm_f32x4_mul(iv, tw_i));
          v128_t ti = wasm_f32x4_add(wasm_f32x4_mul(rv, tw_i), wasm_f32x4_mul(iv, tw_r));
          wasm_v128_store(ru_p + j, wasm_f32x4_add(ru, tr));
          wasm_v128_store(rv_p + j, wasm_f32x4_sub(ru, tr));
          wasm_v128_store(iu_p + j, wasm_f32x4_add(iu, ti));
          wasm_v128_store(iv_p + j, wasm_f32x4_sub(iu, ti));
        }
      }
    }
  }

  for (; step < len; step <<= 1) {
    float angle = -3.14159265358979323846f / (float)step;
    float w_real = cosf_custom(angle);
    float w_imag = sinf_custom(angle);
    for (uint32_t i = 0; i < len; i += (step << 1)) {
      float cur_w_real = 1.0f;
      float cur_w_imag = 0.0f;
      for (uint32_t j = 0; j < step; j++) {
        uint32_t u = i + j;
        uint32_t v = i + j + step;
        float tr = real[v] * cur_w_real - imag[v] * cur_w_imag;
        float ti = real[v] * cur_w_imag + imag[v] * cur_w_real;
        real[v] = real[u] - tr;
        imag[v] = imag[u] - ti;
        real[u] += tr;
        imag[u] += ti;
        float next_w_real = cur_w_real * w_real - cur_w_imag * w_imag;
        float next_w_imag = cur_w_real * w_imag + cur_w_imag * w_real;
        cur_w_real = next_w_real;
        cur_w_imag = next_w_imag;
      }
    }
  }
}
