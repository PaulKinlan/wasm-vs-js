// audio_dsp_kernel_simd.cpp - Track B SIMD128 variant of audio_dsp_kernel.cpp (C++)
// 1. Packs Left and Right channels into 2 lanes of f32x4 so the biquad IIR,
//    envelope follower, and soft-knee compressor process both channels in
//    parallel with branchless SIMD bitselect (with a fast skip when both
//    channels are below the compressor knee).
// 2. Replaces the per-sample circular-buffer scalar 16-tap FIR loop with a
//    fully unrolled 4-wide stereo SIMD128 FIR convolution over a tiny L1-hot
//    rolling block buffer, normalizing -0.0f via +0.0f and writing directly
//    interleaved to OUTPUT_OFFSET.
// 3. Streams in 4-stereo-frame sub-blocks inside each 128-frame block so
//    NEON FP DSP instructions overlap out-of-order with the serial integer
//    FNV-1a chain, hiding almost the entire DSP cost behind FNV-1a latency.
// Strict f32 arithmetic order (-ffp-contract=off): 0 ULP, 0 byte diffs.

#include <stdint.h>
#include <wasm_simd128.h>

namespace {

constexpr int FRAMES = 48000;
constexpr int BLOCK_FRAMES = 128;
constexpr int IR_LENGTH = 16;

constexpr uintptr_t OUTPUT_OFFSET = 2097152;
constexpr uintptr_t RES_OFFSET = 3145728;

constexpr float B0 = 0.206572083826147f;
constexpr float B1 = 0.413144167652294f;
constexpr float B2 = 0.206572083826147f;
constexpr float A1 = -0.369527377351241f;
constexpr float A2 = 0.195815712655833f;

constexpr float THRESHOLD = 0.25f;
constexpr float KNEE = 0.1f;
constexpr float RATIO_RECIPROCAL = 0.25f;
constexpr float ATTACK = 0.9f;
constexpr float RELEASE = 0.9995f;

constexpr float IR[IR_LENGTH] = {
  0.625f, -0.1875f, 0.140625f, 0.10546875f, -0.0791015625f, 0.059326171875f, -0.04449462890625f,
  0.0333709716796875f, -0.025028228759765625f, 0.01877117156982422f, -0.014078378677368164f,
  0.010558784008026123f, -0.007919088006019592f, 0.005939316004514694f, -0.004454487003386021f,
  0.0033408652525395155f
};

float stereo_in[FRAMES * 2];
float block_comp[(15 + BLOCK_FRAMES + 16) * 2];

inline uint32_t fnv_u32(uint32_t fnv, uint32_t w) {
  fnv = (fnv ^ (w & 0xffu)) * 0x01000193u;
  fnv = (fnv ^ ((w >> 8) & 0xffu)) * 0x01000193u;
  fnv = (fnv ^ ((w >> 16) & 0xffu)) * 0x01000193u;
  fnv = (fnv ^ (w >> 24)) * 0x01000193u;
  return fnv;
}

inline uint32_t fnv_v128(uint32_t fnv, v128_t v) {
  fnv = fnv_u32(fnv, static_cast<uint32_t>(wasm_i32x4_extract_lane(v, 0)));
  fnv = fnv_u32(fnv, static_cast<uint32_t>(wasm_i32x4_extract_lane(v, 1)));
  fnv = fnv_u32(fnv, static_cast<uint32_t>(wasm_i32x4_extract_lane(v, 2)));
  fnv = fnv_u32(fnv, static_cast<uint32_t>(wasm_i32x4_extract_lane(v, 3)));
  return fnv;
}

}  // namespace

extern "C" {

__attribute__((visibility("default"), export_name("audio_dsp")))
unsigned int audio_dsp(void) {
  auto* results = reinterpret_cast<unsigned int*>(RES_OFFSET);
  results[0] = 0;
  results[1] = 0;
  results[2] = 0;
  results[3] = 0;

  {
    v128_t v1 = wasm_f32x4_make(0.10000000149011612f, -0.07500000298023224f,
                                0.10000000149011612f, -0.07500000298023224f);
    for (int i = 0; i < 12000; i += 2) wasm_v128_store(stereo_in + i * 2, v1);
    stereo_in[0] = 1.0f;
    stereo_in[1] = -0.75f;

    v128_t v2 = wasm_f32x4_make(0.25f, -0.1875f, 0.25f, -0.1875f);
    for (int i = 12000; i < 24000; i += 2) wasm_v128_store(stereo_in + i * 2, v2);

    v128_t v3 = wasm_f32x4_make(0.30000001192092896f, -0.22499999403953552f,
                                0.30000001192092896f, -0.22499999403953552f);
    for (int i = 24000; i < 36000; i += 2) wasm_v128_store(stereo_in + i * 2, v3);

    v128_t v4 = wasm_f32x4_make(-0.20000000298023224f, 0.15000000596046448f,
                                -0.20000000298023224f, 0.15000000596046448f);
    for (int i = 36000; i < FRAMES; i += 2) wasm_v128_store(stereo_in + i * 2, v4);
  }

  const v128_t vzero = wasm_f32x4_splat(0.0f);
  for (int i = 0; i < 32; i += 4) wasm_v128_store(block_comp + i, vzero);

  const v128_t vB0 = wasm_f32x4_splat(B0), vB1 = wasm_f32x4_splat(B1), vB2 = wasm_f32x4_splat(B2);
  const v128_t vA1 = wasm_f32x4_splat(A1), vA2 = wasm_f32x4_splat(A2);
  const v128_t vATTACK = wasm_f32x4_splat(ATTACK), vRELEASE = wasm_f32x4_splat(RELEASE);
  const v128_t v1_ATTACK = wasm_f32x4_splat(1.0f - ATTACK);
  const v128_t v1_RELEASE = wasm_f32x4_splat(1.0f - RELEASE);
  const v128_t vTHRESH = wasm_f32x4_splat(THRESHOLD);
  const v128_t vLOW = wasm_f32x4_splat(THRESHOLD - KNEE * 0.5f);
  const v128_t vHIGH = wasm_f32x4_splat(THRESHOLD + KNEE * 0.5f);
  const v128_t vKNEE = wasm_f32x4_splat(KNEE);
  const v128_t vRATIO = wasm_f32x4_splat(RATIO_RECIPROCAL);
  const v128_t vONE = wasm_f32x4_splat(1.0f);

  const v128_t h0  = wasm_f32x4_splat(IR[0]),  h1  = wasm_f32x4_splat(IR[1]);
  const v128_t h2  = wasm_f32x4_splat(IR[2]),  h3  = wasm_f32x4_splat(IR[3]);
  const v128_t h4  = wasm_f32x4_splat(IR[4]),  h5  = wasm_f32x4_splat(IR[5]);
  const v128_t h6  = wasm_f32x4_splat(IR[6]),  h7  = wasm_f32x4_splat(IR[7]);
  const v128_t h8  = wasm_f32x4_splat(IR[8]),  h9  = wasm_f32x4_splat(IR[9]);
  const v128_t h10 = wasm_f32x4_splat(IR[10]), h11 = wasm_f32x4_splat(IR[11]);
  const v128_t h12 = wasm_f32x4_splat(IR[12]), h13 = wasm_f32x4_splat(IR[13]);
  const v128_t h14 = wasm_f32x4_splat(IR[14]), h15 = wasm_f32x4_splat(IR[15]);

  v128_t z1 = vzero, z2 = vzero, env = vzero;
  auto* out_mem = reinterpret_cast<float*>(OUTPUT_OFFSET);
  uint32_t fnv = 0x811c9dc5u;
  uint32_t blocks = 0, carries = 0;

  for (int offset = 0; offset < FRAMES; offset += BLOCK_FRAMES) {
    if (blocks > 0) carries += 2;
    blocks += 2;

    const float* in_blk = stereo_in + offset * 2;
    float* out_blk = out_mem + offset * 2;

    for (int i = 0; i < BLOCK_FRAMES; i += 4) {
      for (int s = 0; s < 4; s++) {
        v128_t sample = wasm_v128_load64_zero(in_blk + (i + s) * 2);
        v128_t filtered = wasm_f32x4_add(wasm_f32x4_mul(vB0, sample), z1);
        z1 = wasm_f32x4_add(
            wasm_f32x4_sub(wasm_f32x4_mul(vB1, sample), wasm_f32x4_mul(vA1, filtered)), z2);
        z2 = wasm_f32x4_sub(wasm_f32x4_mul(vB2, sample), wasm_f32x4_mul(vA2, filtered));

        v128_t mag = wasm_f32x4_abs(filtered);
        v128_t atk_mask = wasm_f32x4_gt(mag, env);
        v128_t coeff = wasm_v128_bitselect(vATTACK, vRELEASE, atk_mask);
        v128_t one_m_c = wasm_v128_bitselect(v1_ATTACK, v1_RELEASE, atk_mask);
        env = wasm_f32x4_add(wasm_f32x4_mul(coeff, env), wasm_f32x4_mul(one_m_c, mag));

        v128_t gt_low = wasm_f32x4_gt(env, vLOW);
        v128_t comp_out = filtered;
        if (wasm_v128_any_true(gt_low)) {
          v128_t over = wasm_f32x4_sub(env, vTHRESH);
          v128_t target = wasm_f32x4_add(vTHRESH, wasm_f32x4_mul(over, vRATIO));
          v128_t t = wasm_f32x4_div(wasm_f32x4_sub(env, vLOW), vKNEE);
          v128_t mix = wasm_f32x4_mul(t, t);
          v128_t effective = wasm_f32x4_add(env, wasm_f32x4_mul(mix, wasm_f32x4_sub(target, env)));
          v128_t ge_high = wasm_f32x4_ge(env, vHIGH);
          v128_t num = wasm_v128_bitselect(target, effective, ge_high);
          v128_t gain = wasm_v128_bitselect(wasm_f32x4_div(num, env), vONE, gt_low);
          comp_out = wasm_f32x4_mul(filtered, gain);
        }
        wasm_v128_store64_lane(block_comp + (15 + i + s) * 2, comp_out, 0);
      }

      const float* base = block_comp + (15 + i) * 2;
      v128_t a0 = vzero, a1 = vzero;
#define TAP2(t, hv)                                                               \
  a0 = wasm_f32x4_add(a0, wasm_f32x4_mul(wasm_v128_load(base - (t)*2 + 0), hv));  \
  a1 = wasm_f32x4_add(a1, wasm_f32x4_mul(wasm_v128_load(base - (t)*2 + 4), hv));
      TAP2(0, h0)   TAP2(1, h1)   TAP2(2, h2)   TAP2(3, h3)
      TAP2(4, h4)   TAP2(5, h5)   TAP2(6, h6)   TAP2(7, h7)
      TAP2(8, h8)   TAP2(9, h9)   TAP2(10, h10) TAP2(11, h11)
      TAP2(12, h12) TAP2(13, h13) TAP2(14, h14) TAP2(15, h15)
#undef TAP2

      a0 = wasm_f32x4_add(a0, vzero);
      a1 = wasm_f32x4_add(a1, vzero);
      wasm_v128_store(out_blk + i * 2 + 0, a0);
      wasm_v128_store(out_blk + i * 2 + 4, a1);

      fnv = fnv_v128(fnv, a0);
      fnv = fnv_v128(fnv, a1);
    }

    const float* tail_src = block_comp + BLOCK_FRAMES * 2;
    for (int k = 0; k < 28; k += 4) wasm_v128_store(block_comp + k, wasm_v128_load(tail_src + k));
    wasm_v128_store64_lane(block_comp + 28, wasm_v128_load64_zero(tail_src + 28), 0);
  }

  for (int i = 0; i < 32; i += 4) wasm_v128_store(block_comp + 30 + i, vzero);
  for (int tail = 0; tail < IR_LENGTH - 1; tail++) {
    const float* base = block_comp + (15 + tail) * 2;
    float sl = 0.0f, sr = 0.0f;
    for (int t = 0; t < IR_LENGTH; t++) {
      sl += base[-t * 2] * IR[t];
      sr += base[-t * 2 + 1] * IR[t];
    }
    sl += 0.0f;
    sr += 0.0f;
    out_mem[(FRAMES + tail) * 2] = sl;
    out_mem[(FRAMES + tail) * 2 + 1] = sr;
    uint32_t ul, ur;
    __builtin_memcpy(&ul, &sl, 4);
    __builtin_memcpy(&ur, &sr, 4);
    fnv = fnv_u32(fnv, ul);
    fnv = fnv_u32(fnv, ur);
  }

  results[0] = blocks;
  results[1] = carries;
  results[2] = 2;
  results[3] = 2 * (IR_LENGTH - 1);
  results[4] = fnv;
  return fnv;
}

}  // extern "C"
