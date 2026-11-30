// stft_simd.c — Track B SIMD128 variant of audio-stft (C)
// 1. Precomputes bit-reversed index bases (1 lookup per 8 samples), pre-permutes
//    the window vector into contiguous SIMD quads, and deinterleaves the twiddle
//    table into SoA layout once per stft() call.
// 2. Uses split (SoA) real/imag layout in scratch to eliminate intra-stage shuffles.
// 3. Fuses windowing + bit-reversal + stages 1..3 (half_len = 1, 2, 4) into Pass 1,
//    fuses intermediate stage pairs into radix-4 passes (with s=8 twiddles hoisted
//    into SIMD registers), and fuses the final radix-8/4/2 stage with interleaved
//    v128 stores directly into spectrogram (4 total passes for N=1024).
// Strict IEEE-754 f32 evaluation order (-ffp-contract=off): 0 ULP, bit-identical.

#include <stdint.h>
#include <wasm_simd128.h>

static uint16_t bitrev8_tab[512];
static uint32_t cached_n = 0;
static float tw_re[4096];
static float tw_im[4096];
static float win_br[4096];

static void fft_radix2_scalar(float* data, uint32_t n, const float* twiddle) {
  for (uint32_t i = 1, j = 0; i < n; i++) {
    uint32_t bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      uint32_t ri = i * 2, rj = j * 2;
      float t = data[ri]; data[ri] = data[rj]; data[rj] = t;
      t = data[ri + 1]; data[ri + 1] = data[rj + 1]; data[rj + 1] = t;
    }
  }
  uint32_t tw_idx = 0;
  for (uint32_t len = 2; len <= n; len <<= 1) {
    uint32_t half_len = len >> 1;
    for (uint32_t i = 0; i < n; i += len) {
      uint32_t tw = tw_idx;
      for (uint32_t j = 0; j < half_len; j++) {
        float w_cos = twiddle[tw];
        float w_sin = twiddle[tw + 1];
        tw += 2;
        uint32_t even_idx = (i + j) * 2;
        uint32_t odd_idx = (i + j + half_len) * 2;
        float even_re = data[even_idx], even_im = data[even_idx + 1];
        float odd_re = data[odd_idx], odd_im = data[odd_idx + 1];
        float t_re = w_cos * odd_re - w_sin * odd_im;
        float t_im = w_cos * odd_im + w_sin * odd_re;
        data[even_idx] = even_re + t_re;
        data[even_idx + 1] = even_im + t_im;
        data[odd_idx] = even_re - t_re;
        data[odd_idx + 1] = even_im - t_im;
      }
    }
    tw_idx += half_len * 2;
  }
}

static void prepare_tables(
    const float* __restrict window, const float* __restrict twiddle, uint32_t n) {
  if (cached_n != n) {
    uint32_t m_count = n >> 3;
    uint32_t shift = 0;
    for (uint32_t tmp = m_count; tmp > 1; tmp >>= 1) shift++;
    for (uint32_t m = 0; m < m_count; m++) {
      uint32_t x = m, r = 0;
      for (uint32_t b = 0; b < shift; b++) {
        r = (r << 1) | (x & 1u);
        x >>= 1;
      }
      bitrev8_tab[m] = (uint16_t)r;
    }
    cached_n = n;
  }

  uint32_t q1 = n >> 3, q2 = n >> 2, q4 = n >> 1, m_count = n >> 3;
  for (uint32_t m = 0; m < m_count; m++) {
    uint32_t b = bitrev8_tab[m];
    float* dst = win_br + (m << 3);
    dst[0] = window[b];
    dst[1] = window[b + q2];
    dst[2] = window[b + q1];
    dst[3] = window[b + q1 + q2];
    dst[4] = window[b + q4];
    dst[5] = window[b + q4 + q2];
    dst[6] = window[b + q4 + q1];
    dst[7] = window[b + q4 + q1 + q2];
  }

  tw_re[1] = twiddle[0];
  tw_im[1] = twiddle[1];
  uint32_t pairs = n - 1, p = 1;
  for (; p + 3 < pairs; p += 4) {
    v128_t a = wasm_v128_load(twiddle + p * 2);
    v128_t b = wasm_v128_load(twiddle + p * 2 + 4);
    wasm_v128_store(tw_re + p + 1, wasm_i32x4_shuffle(a, b, 0, 2, 4, 6));
    wasm_v128_store(tw_im + p + 1, wasm_i32x4_shuffle(a, b, 1, 3, 5, 7));
  }
  for (; p < pairs; p++) {
    tw_re[p + 1] = twiddle[p * 2];
    tw_im[p + 1] = twiddle[p * 2 + 1];
  }
}

#define BFLY(ar, ai, br, bi, wr, wi, out0r, out0i, out1r, out1i)                         \
  do {                                                                                   \
    v128_t _tr = wasm_f32x4_sub(wasm_f32x4_mul((wr), (br)), wasm_f32x4_mul((wi), (bi))); \
    v128_t _ti = wasm_f32x4_add(wasm_f32x4_mul((wr), (bi)), wasm_f32x4_mul((wi), (br))); \
    (out0r) = wasm_f32x4_add((ar), _tr);                                                 \
    (out0i) = wasm_f32x4_add((ai), _ti);                                                 \
    (out1r) = wasm_f32x4_sub((ar), _tr);                                                 \
    (out1i) = wasm_f32x4_sub((ai), _ti);                                                 \
  } while (0)

#define STORE_INTERLEAVED(dst, vr, vi)                                     \
  do {                                                                     \
    wasm_v128_store((dst),     wasm_i32x4_shuffle((vr), (vi), 0, 4, 1, 5)); \
    wasm_v128_store((dst) + 4, wasm_i32x4_shuffle((vr), (vi), 2, 6, 3, 7)); \
  } while (0)

static inline void fused_radix4_s8(float* __restrict re, float* __restrict im, uint32_t n) {
  const v128_t w1r0 = wasm_v128_load(tw_re + 8),  w1i0 = wasm_v128_load(tw_im + 8);
  const v128_t w1r1 = wasm_v128_load(tw_re + 12), w1i1 = wasm_v128_load(tw_im + 12);
  const v128_t w2r0 = wasm_v128_load(tw_re + 16), w2i0 = wasm_v128_load(tw_im + 16);
  const v128_t w2r1 = wasm_v128_load(tw_re + 20), w2i1 = wasm_v128_load(tw_im + 20);
  const v128_t w2r2 = wasm_v128_load(tw_re + 24), w2i2 = wasm_v128_load(tw_im + 24);
  const v128_t w2r3 = wasm_v128_load(tw_re + 28), w2i3 = wasm_v128_load(tw_im + 28);

  for (uint32_t i = 0; i < n; i += 32) {
    v128_t a0r, a0i, a1r, a1i, a2r, a2i, a3r, a3i, o0r, o0i, o1r, o1i;
    BFLY(wasm_v128_load(re+i+0),  wasm_v128_load(im+i+0),  wasm_v128_load(re+i+8),  wasm_v128_load(im+i+8),  w1r0, w1i0, a0r, a0i, a1r, a1i);
    BFLY(wasm_v128_load(re+i+16), wasm_v128_load(im+i+16), wasm_v128_load(re+i+24), wasm_v128_load(im+i+24), w1r0, w1i0, a2r, a2i, a3r, a3i);
    BFLY(a0r, a0i, a2r, a2i, w2r0, w2i0, o0r, o0i, o1r, o1i);
    wasm_v128_store(re+i+0, o0r); wasm_v128_store(re+i+16, o1r); wasm_v128_store(im+i+0, o0i); wasm_v128_store(im+i+16, o1i);
    BFLY(a1r, a1i, a3r, a3i, w2r2, w2i2, o0r, o0i, o1r, o1i);
    wasm_v128_store(re+i+8, o0r); wasm_v128_store(re+i+24, o1r); wasm_v128_store(im+i+8, o0i); wasm_v128_store(im+i+24, o1i);

    BFLY(wasm_v128_load(re+i+4),  wasm_v128_load(im+i+4),  wasm_v128_load(re+i+12), wasm_v128_load(im+i+12), w1r1, w1i1, a0r, a0i, a1r, a1i);
    BFLY(wasm_v128_load(re+i+20), wasm_v128_load(im+i+20), wasm_v128_load(re+i+28), wasm_v128_load(im+i+28), w1r1, w1i1, a2r, a2i, a3r, a3i);
    BFLY(a0r, a0i, a2r, a2i, w2r1, w2i1, o0r, o0i, o1r, o1i);
    wasm_v128_store(re+i+4, o0r); wasm_v128_store(re+i+20, o1r); wasm_v128_store(im+i+4, o0i); wasm_v128_store(im+i+20, o1i);
    BFLY(a1r, a1i, a3r, a3i, w2r3, w2i3, o0r, o0i, o1r, o1i);
    wasm_v128_store(re+i+12, o0r); wasm_v128_store(re+i+28, o1r); wasm_v128_store(im+i+12, o0i); wasm_v128_store(im+i+28, o1i);
  }
}

static inline void fused_radix4_soa(float* __restrict re, float* __restrict im, uint32_t n, uint32_t s) {
  uint32_t s2 = s << 1, s3 = s + s2, block = s << 2;
  const float* tr1 = tw_re + s, *ti1 = tw_im + s;
  const float* tr2a = tw_re + s2, *ti2a = tw_im + s2;
  const float* tr2b = tw_re + s2 + s, *ti2b = tw_im + s2 + s;
  for (uint32_t i = 0; i < n; i += block) {
    float* r0p = re + i, *r1p = r0p + s, *r2p = r0p + s2, *r3p = r0p + s3;
    float* i0p = im + i, *i1p = i0p + s, *i2p = i0p + s2, *i3p = i0p + s3;
    for (uint32_t j = 0; j < s; j += 4) {
      v128_t w1r = wasm_v128_load(tr1 + j), w1i = wasm_v128_load(ti1 + j);
      v128_t a0r, a0i, a1r, a1i, a2r, a2i, a3r, a3i, o0r, o0i, o1r, o1i;
      BFLY(wasm_v128_load(r0p+j), wasm_v128_load(i0p+j), wasm_v128_load(r1p+j), wasm_v128_load(i1p+j), w1r, w1i, a0r, a0i, a1r, a1i);
      BFLY(wasm_v128_load(r2p+j), wasm_v128_load(i2p+j), wasm_v128_load(r3p+j), wasm_v128_load(i3p+j), w1r, w1i, a2r, a2i, a3r, a3i);
      BFLY(a0r, a0i, a2r, a2i, wasm_v128_load(tr2a+j), wasm_v128_load(ti2a+j), o0r, o0i, o1r, o1i);
      wasm_v128_store(r0p+j, o0r); wasm_v128_store(r2p+j, o1r); wasm_v128_store(i0p+j, o0i); wasm_v128_store(i2p+j, o1i);
      BFLY(a1r, a1i, a3r, a3i, wasm_v128_load(tr2b+j), wasm_v128_load(ti2b+j), o0r, o0i, o1r, o1i);
      wasm_v128_store(r1p+j, o0r); wasm_v128_store(r3p+j, o1r); wasm_v128_store(i1p+j, o0i); wasm_v128_store(i3p+j, o1i);
    }
  }
}

static inline void fused_final_radix8_out(
    const float* __restrict re, const float* __restrict im,
    float* __restrict spec, uint32_t s) {
  uint32_t s2 = s << 1, s3 = s + s2, s4 = s << 2;
  uint32_t s5 = s4 + s, s6 = s4 + s2, s7 = s4 + s3;
  const float* tr1 = tw_re + s, *ti1 = tw_im + s;
  const float* tr2a = tw_re + s2, *ti2a = tw_im + s2;
  const float* tr2b = tw_re + s2 + s, *ti2b = tw_im + s2 + s;
  const float* tr4 = tw_re + s4, *ti4 = tw_im + s4;

  for (uint32_t j = 0; j < s; j += 4) {
    v128_t w1r = wasm_v128_load(tr1 + j), w1i = wasm_v128_load(ti1 + j);
    v128_t w2ar = wasm_v128_load(tr2a + j), w2ai = wasm_v128_load(ti2a + j);
    v128_t w2br = wasm_v128_load(tr2b + j), w2bi = wasm_v128_load(ti2b + j);

    v128_t a0r, a0i, a1r, a1i, a2r, a2i, a3r, a3i;
    BFLY(wasm_v128_load(re+j),    wasm_v128_load(im+j),    wasm_v128_load(re+s+j),  wasm_v128_load(im+s+j),  w1r, w1i, a0r, a0i, a1r, a1i);
    BFLY(wasm_v128_load(re+s2+j), wasm_v128_load(im+s2+j), wasm_v128_load(re+s3+j), wasm_v128_load(im+s3+j), w1r, w1i, a2r, a2i, a3r, a3i);
    v128_t u0r, u0i, u2r, u2i, u1r, u1i, u3r, u3i;
    BFLY(a0r, a0i, a2r, a2i, w2ar, w2ai, u0r, u0i, u2r, u2i);
    BFLY(a1r, a1i, a3r, a3i, w2br, w2bi, u1r, u1i, u3r, u3i);

    BFLY(wasm_v128_load(re+s4+j), wasm_v128_load(im+s4+j), wasm_v128_load(re+s5+j), wasm_v128_load(im+s5+j), w1r, w1i, a0r, a0i, a1r, a1i);
    BFLY(wasm_v128_load(re+s6+j), wasm_v128_load(im+s6+j), wasm_v128_load(re+s7+j), wasm_v128_load(im+s7+j), w1r, w1i, a2r, a2i, a3r, a3i);
    v128_t v0r, v0i, v2r, v2i, v1r, v1i, v3r, v3i;
    BFLY(a0r, a0i, a2r, a2i, w2ar, w2ai, v0r, v0i, v2r, v2i);
    BFLY(a1r, a1i, a3r, a3i, w2br, w2bi, v1r, v1i, v3r, v3i);

    v128_t er, ei, or_, oi;
    BFLY(u0r, u0i, v0r, v0i, wasm_v128_load(tr4+j),    wasm_v128_load(ti4+j),    er, ei, or_, oi);
    STORE_INTERLEAVED(spec + j * 2,        er, ei);
    STORE_INTERLEAVED(spec + (s4 + j) * 2, or_, oi);

    BFLY(u1r, u1i, v1r, v1i, wasm_v128_load(tr4+s+j),  wasm_v128_load(ti4+s+j),  er, ei, or_, oi);
    STORE_INTERLEAVED(spec + (s + j) * 2,  er, ei);
    STORE_INTERLEAVED(spec + (s5 + j) * 2, or_, oi);

    BFLY(u2r, u2i, v2r, v2i, wasm_v128_load(tr4+s2+j), wasm_v128_load(ti4+s2+j), er, ei, or_, oi);
    STORE_INTERLEAVED(spec + (s2 + j) * 2, er, ei);
    STORE_INTERLEAVED(spec + (s6 + j) * 2, or_, oi);

    BFLY(u3r, u3i, v3r, v3i, wasm_v128_load(tr4+s3+j), wasm_v128_load(ti4+s3+j), er, ei, or_, oi);
    STORE_INTERLEAVED(spec + (s3 + j) * 2, er, ei);
    STORE_INTERLEAVED(spec + (s7 + j) * 2, or_, oi);
  }
}

__attribute__((visibility("default")))
void stft(
    const float* __restrict input, uint32_t input_len, uint32_t frame_size, uint32_t hop_size,
    const float* __restrict window, const float* __restrict twiddle,
    float* __restrict scratch, float* __restrict spectrogram) {
  uint32_t num_frames = 1 + (input_len - frame_size) / hop_size;

  // Scalar fallback for tiny or very large non-standard frame sizes
  if (frame_size < 16 || frame_size > 4096 || (frame_size & (frame_size - 1)) != 0) {
    for (uint32_t frame = 0; frame < num_frames; frame++) {
      uint32_t offset = frame * hop_size;
      for (uint32_t i = 0; i < frame_size; i++) {
        scratch[i * 2] = input[offset + i] * window[i];
        scratch[i * 2 + 1] = 0.0f;
      }
      fft_radix2_scalar(scratch, frame_size, twiddle);
      uint32_t spec_offset = frame * frame_size * 2;
      for (uint32_t i = 0; i < frame_size * 2; i++) {
        spectrogram[spec_offset + i] = scratch[i];
      }
    }
    return;
  }

  prepare_tables(window, twiddle, frame_size);

  float* re = scratch;
  float* im = scratch + frame_size;

  const v128_t w1r = wasm_f32x4_splat(tw_re[1]);
  const v128_t w1i = wasm_f32x4_splat(tw_im[1]);
  const v128_t w2r = wasm_f32x4_make(tw_re[2], tw_re[3], tw_re[2], tw_re[3]);
  const v128_t w2i = wasm_f32x4_make(tw_im[2], tw_im[3], tw_im[2], tw_im[3]);
  const v128_t w4r = wasm_v128_load(tw_re + 4);
  const v128_t w4i = wasm_v128_load(tw_im + 4);
  const v128_t vzero = wasm_f32x4_splat(0.0f);

  const uint32_t q1 = frame_size >> 3, q2 = frame_size >> 2, q3 = q1 + q2, q4 = frame_size >> 1;
  const uint32_t m_count = frame_size >> 3;

  for (uint32_t frame = 0; frame < num_frames; frame++) {
    const float* in0 = input + frame * hop_size;
    const float* in4 = in0 + q4;
    float* spec_f = spectrogram + frame * frame_size * 2;

    for (uint32_t m = 0; m < m_count; m++) {
      uint32_t b = bitrev8_tab[m], k = m << 3;
      const float* p0 = in0 + b;
      const float* p4 = in4 + b;
      v128_t ru1 = wasm_f32x4_mul(wasm_f32x4_make(p0[0], p0[q2], p0[q1], p0[q3]), wasm_v128_load(win_br + k));
      v128_t rv1 = wasm_f32x4_mul(wasm_f32x4_make(p4[0], p4[q2], p4[q1], p4[q3]), wasm_v128_load(win_br + k + 4));

      v128_t tr1 = wasm_f32x4_sub(wasm_f32x4_mul(w1r, rv1), wasm_f32x4_mul(w1i, vzero));
      v128_t ti1 = wasm_f32x4_add(wasm_f32x4_mul(w1r, vzero), wasm_f32x4_mul(w1i, rv1));
      v128_t rs1 = wasm_f32x4_add(ru1, tr1), rd1 = wasm_f32x4_sub(ru1, tr1);
      v128_t is1 = wasm_f32x4_add(vzero, ti1), id1 = wasm_f32x4_sub(vzero, ti1);

      v128_t ru2 = wasm_i32x4_shuffle(rs1, rd1, 0, 4, 2, 6);
      v128_t rv2 = wasm_i32x4_shuffle(rs1, rd1, 1, 5, 3, 7);
      v128_t iu2 = wasm_i32x4_shuffle(is1, id1, 0, 4, 2, 6);
      v128_t iv2 = wasm_i32x4_shuffle(is1, id1, 1, 5, 3, 7);
      v128_t rs2, is2, rd2, id2;
      BFLY(ru2, iu2, rv2, iv2, w2r, w2i, rs2, is2, rd2, id2);

      v128_t ru4 = wasm_i32x4_shuffle(rs2, rd2, 0, 1, 4, 5);
      v128_t rv4 = wasm_i32x4_shuffle(rs2, rd2, 2, 3, 6, 7);
      v128_t iu4 = wasm_i32x4_shuffle(is2, id2, 0, 1, 4, 5);
      v128_t iv4 = wasm_i32x4_shuffle(is2, id2, 2, 3, 6, 7);
      v128_t o0r, o0i, o1r, o1i;
      BFLY(ru4, iu4, rv4, iv4, w4r, w4i, o0r, o0i, o1r, o1i);
      wasm_v128_store(re + k, o0r);     wasm_v128_store(re + k + 4, o1r);
      wasm_v128_store(im + k, o0i);     wasm_v128_store(im + k + 4, o1i);
    }

    uint32_t s = 8;
    if ((s << 3) < frame_size) {
      fused_radix4_s8(re, im, frame_size);
      s = 32;
    }
    while ((s << 3) < frame_size) {
      fused_radix4_soa(re, im, frame_size, s);
      s <<= 2;
    }
    if ((s << 3) == frame_size) {
      fused_final_radix8_out(re, im, spec_f, s);
    } else if ((s << 2) == frame_size) {
      uint32_t s2 = s << 1, s3 = s + s2;
      const float* tr1 = tw_re + s, *ti1 = tw_im + s;
      const float* tr2a = tw_re + s2, *ti2a = tw_im + s2;
      const float* tr2b = tw_re + s2 + s, *ti2b = tw_im + s2 + s;
      for (uint32_t j = 0; j < s; j += 4) {
        v128_t w1r_ = wasm_v128_load(tr1+j), w1i_ = wasm_v128_load(ti1+j);
        v128_t a0r, a0i, a1r, a1i, a2r, a2i, a3r, a3i, er, ei, or_, oi;
        BFLY(wasm_v128_load(re+j),    wasm_v128_load(im+j),    wasm_v128_load(re+s+j),  wasm_v128_load(im+s+j),  w1r_, w1i_, a0r, a0i, a1r, a1i);
        BFLY(wasm_v128_load(re+s2+j), wasm_v128_load(im+s2+j), wasm_v128_load(re+s3+j), wasm_v128_load(im+s3+j), w1r_, w1i_, a2r, a2i, a3r, a3i);
        BFLY(a0r, a0i, a2r, a2i, wasm_v128_load(tr2a+j), wasm_v128_load(ti2a+j), er, ei, or_, oi);
        STORE_INTERLEAVED(spec_f + j * 2, er, ei);
        STORE_INTERLEAVED(spec_f + (s2 + j) * 2, or_, oi);
        BFLY(a1r, a1i, a3r, a3i, wasm_v128_load(tr2b+j), wasm_v128_load(ti2b+j), er, ei, or_, oi);
        STORE_INTERLEAVED(spec_f + (s + j) * 2, er, ei);
        STORE_INTERLEAVED(spec_f + (s3 + j) * 2, or_, oi);
      }
    } else {
      const float* tr = tw_re + s, *ti = tw_im + s;
      for (uint32_t j = 0; j < s; j += 4) {
        v128_t er, ei, or_, oi;
        BFLY(wasm_v128_load(re+j), wasm_v128_load(im+j), wasm_v128_load(re+s+j), wasm_v128_load(im+s+j),
             wasm_v128_load(tr+j), wasm_v128_load(ti+j), er, ei, or_, oi);
        STORE_INTERLEAVED(spec_f + j * 2, er, ei);
        STORE_INTERLEAVED(spec_f + (s + j) * 2, or_, oi);
      }
    }
  }
}
