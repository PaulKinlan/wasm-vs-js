/* Radix-2 f32 FFT Spectral Filter pipeline — C / Linear-Memory Wasm
 *
 * Bit-identical mirror of benchmarks/base/numeric-fft-spectral-filter/workload.js
 * and numeric-fft-spectral-filter.wat:
 *   1. Hann windowing: data[2i] = signal[i] * window[i], data[2i+1] = 0.0f
 *   2. Forward radix-2 DIT FFT in strict IEEE-754 f32 (compiled with -ffp-contract=off)
 *   3. Per-bin spectral gain + complex conjugate
 *   4. Inverse FFT via forward radix-2 DIT FFT
 *   5. Complex conjugate + 1/N scale
 */

typedef unsigned int u32;

#define MAX_N 65536u

static float signal_buf[MAX_N];
static float window_buf[MAX_N];
static float twiddle_buf[MAX_N * 2u];
static float gain_buf[MAX_N];
static float data_buf[MAX_N * 2u];

static void fft_radix2_f32(float *data, u32 n, const float *twiddles) {
  for (u32 i = 1u, j = 0u; i < n; i++) {
    u32 bit = n >> 1;
    for (; (j & bit) != 0u; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      u32 left = i << 1;
      u32 right = j << 1;
      float tmp = data[left];
      data[left] = data[right];
      data[right] = tmp;
      tmp = data[left + 1u];
      data[left + 1u] = data[right + 1u];
      data[right + 1u] = tmp;
    }
  }

  u32 tw_start = 0u;
  for (u32 len = 2u; len <= n; len <<= 1) {
    u32 half = len >> 1;
    for (u32 start = 0u; start < n; start += len) {
      u32 tw = tw_start;
      for (u32 j = 0u; j < half; j++) {
        float wc = twiddles[tw++];
        float ws = twiddles[tw++];
        u32 even = (start + j) << 1;
        u32 odd = (start + j + half) << 1;
        float er = data[even];
        float ei = data[even + 1u];
        float or_ = data[odd];
        float oi = data[odd + 1u];
        float tr = (wc * or_) - (ws * oi);
        float ti = (wc * oi) + (ws * or_);
        data[even] = er + tr;
        data[even + 1u] = ei + ti;
        data[odd] = er - tr;
        data[odd + 1u] = ei - ti;
      }
    }
    tw_start += half << 1;
  }
}

__attribute__((export_name("get_signal_ptr")))
u32 get_signal_ptr(void) {
  return (u32)(unsigned long)signal_buf;
}

__attribute__((export_name("get_window_ptr")))
u32 get_window_ptr(void) {
  return (u32)(unsigned long)window_buf;
}

__attribute__((export_name("get_twiddle_ptr")))
u32 get_twiddle_ptr(void) {
  return (u32)(unsigned long)twiddle_buf;
}

__attribute__((export_name("get_gain_ptr")))
u32 get_gain_ptr(void) {
  return (u32)(unsigned long)gain_buf;
}

__attribute__((export_name("get_data_ptr")))
u32 get_data_ptr(void) {
  return (u32)(unsigned long)data_buf;
}

__attribute__((export_name("spectral_filter")))
u32 spectral_filter(u32 n) {
  if (n < 2u || n > MAX_N || (n & (n - 1u)) != 0u) return 0u;

  for (u32 i = 0u; i < n; i++) {
    u32 idx = i << 1;
    data_buf[idx] = signal_buf[i] * window_buf[i];
    data_buf[idx + 1u] = 0.0f;
  }

  fft_radix2_f32(data_buf, n, twiddle_buf);

  for (u32 i = 0u; i < n; i++) {
    u32 idx = i << 1;
    float g = gain_buf[i];
    data_buf[idx] = data_buf[idx] * g;
    data_buf[idx + 1u] = -(data_buf[idx + 1u] * g);
  }

  fft_radix2_f32(data_buf, n, twiddle_buf);

  float scale = 1.0f / (float)n;
  for (u32 i = 0u; i < n; i++) {
    u32 idx = i << 1;
    data_buf[idx] = data_buf[idx] * scale;
    data_buf[idx + 1u] = (-data_buf[idx + 1u]) * scale;
  }

  return n << 1;
}
