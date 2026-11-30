// fir_simd.cpp — Track B SIMD128 variant of audio-fir (C++)
// Output-stationary 32-sample (8 x f32x4) register-blocked direct convolution
// with 4-tap unrolled inner loop and __restrict pointer disambiguation.
// Accumulates every output sample in strict ascending input-sample order
// i = (n - taps_len + 1) + k with -ffp-contract=off (0 ULP deviation, bit-identical).

#include <stdint.h>
#include <wasm_simd128.h>

static void fir_scalar_range(
    const float* __restrict input,
    const float* __restrict taps,
    float* __restrict output,
    uint32_t input_len,
    uint32_t taps_len,
    uint32_t n_start,
    uint32_t n_end) {
  for (uint32_t n = n_start; n < n_end; n++) {
    uint32_t i_min = (n >= taps_len) ? (n - taps_len + 1) : 0;
    uint32_t i_max = (n < input_len) ? n : (input_len - 1);
    float acc = 0.0f;
    for (uint32_t i = i_min; i <= i_max; i++) {
      acc += input[i] * taps[n - i];
    }
    output[n] = acc;
  }
}

extern "C" {

__attribute__((visibility("default")))
void fir(
    const float* __restrict input,
    const float* __restrict taps,
    float* __restrict output,
    uint32_t input_len,
    uint32_t taps_len) {
  if (input_len == 0 || taps_len == 0) return;
  uint32_t out_len = input_len + taps_len - 1;
  uint32_t head_end = (taps_len - 1 < out_len) ? (taps_len - 1) : out_len;
  fir_scalar_range(input, taps, output, input_len, taps_len, 0, head_end);

  uint32_t n = head_end;
  uint32_t t4 = taps_len & ~3u;
  if (input_len > 31) {
    uint32_t steady_limit = input_len - 31;
    for (; n < steady_limit; n += 32) {
      const float* p = input + (n - taps_len + 1);
      const float* tp = taps + taps_len;
      v128_t a0 = wasm_f32x4_splat(0.0f);
      v128_t a1 = wasm_f32x4_splat(0.0f);
      v128_t a2 = wasm_f32x4_splat(0.0f);
      v128_t a3 = wasm_f32x4_splat(0.0f);
      v128_t a4 = wasm_f32x4_splat(0.0f);
      v128_t a5 = wasm_f32x4_splat(0.0f);
      v128_t a6 = wasm_f32x4_splat(0.0f);
      v128_t a7 = wasm_f32x4_splat(0.0f);

      uint32_t k = 0;
      for (; k < t4; k += 4) {
        v128_t tv = wasm_v128_load(tp - k - 4);
        v128_t h0 = wasm_i32x4_shuffle(tv, tv, 3, 3, 3, 3);
        v128_t h1 = wasm_i32x4_shuffle(tv, tv, 2, 2, 2, 2);
        v128_t h2 = wasm_i32x4_shuffle(tv, tv, 1, 1, 1, 1);
        v128_t h3 = wasm_i32x4_shuffle(tv, tv, 0, 0, 0, 0);
        const float* pk = p + k;

#define FIR_STEP(off, hv)                                                    \
  a0 = wasm_f32x4_add(a0, wasm_f32x4_mul(wasm_v128_load(pk + (off) + 0), hv));  \
  a1 = wasm_f32x4_add(a1, wasm_f32x4_mul(wasm_v128_load(pk + (off) + 4), hv));  \
  a2 = wasm_f32x4_add(a2, wasm_f32x4_mul(wasm_v128_load(pk + (off) + 8), hv));  \
  a3 = wasm_f32x4_add(a3, wasm_f32x4_mul(wasm_v128_load(pk + (off) + 12), hv)); \
  a4 = wasm_f32x4_add(a4, wasm_f32x4_mul(wasm_v128_load(pk + (off) + 16), hv)); \
  a5 = wasm_f32x4_add(a5, wasm_f32x4_mul(wasm_v128_load(pk + (off) + 20), hv)); \
  a6 = wasm_f32x4_add(a6, wasm_f32x4_mul(wasm_v128_load(pk + (off) + 24), hv)); \
  a7 = wasm_f32x4_add(a7, wasm_f32x4_mul(wasm_v128_load(pk + (off) + 28), hv));

        FIR_STEP(0, h0)
        FIR_STEP(1, h1)
        FIR_STEP(2, h2)
        FIR_STEP(3, h3)
#undef FIR_STEP
      }
      for (; k < taps_len; k++) {
        v128_t h = wasm_v128_load32_splat(tp - 1 - k);
        const float* pk = p + k;
        a0 = wasm_f32x4_add(a0, wasm_f32x4_mul(wasm_v128_load(pk + 0), h));
        a1 = wasm_f32x4_add(a1, wasm_f32x4_mul(wasm_v128_load(pk + 4), h));
        a2 = wasm_f32x4_add(a2, wasm_f32x4_mul(wasm_v128_load(pk + 8), h));
        a3 = wasm_f32x4_add(a3, wasm_f32x4_mul(wasm_v128_load(pk + 12), h));
        a4 = wasm_f32x4_add(a4, wasm_f32x4_mul(wasm_v128_load(pk + 16), h));
        a5 = wasm_f32x4_add(a5, wasm_f32x4_mul(wasm_v128_load(pk + 20), h));
        a6 = wasm_f32x4_add(a6, wasm_f32x4_mul(wasm_v128_load(pk + 24), h));
        a7 = wasm_f32x4_add(a7, wasm_f32x4_mul(wasm_v128_load(pk + 28), h));
      }
      wasm_v128_store(output + n + 0, a0);
      wasm_v128_store(output + n + 4, a1);
      wasm_v128_store(output + n + 8, a2);
      wasm_v128_store(output + n + 12, a3);
      wasm_v128_store(output + n + 16, a4);
      wasm_v128_store(output + n + 20, a5);
      wasm_v128_store(output + n + 24, a6);
      wasm_v128_store(output + n + 28, a7);
    }
  }

  fir_scalar_range(input, taps, output, input_len, taps_len, n, out_len);
}

} // extern "C"
