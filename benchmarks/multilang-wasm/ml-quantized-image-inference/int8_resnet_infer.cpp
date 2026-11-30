#include <stdint.h>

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
constexpr uint32_t FEAT_BYTES = FEAT_W * FEAT_H * FEAT_C;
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

int8_t input_buf[MAX_INPUT];
int8_t weights_buf[WEIGHTS_BUF_SIZE];
int8_t feat_a[FEAT_BYTES];
int8_t feat_b[FEAT_BYTES];
int8_t feat_c[FEAT_BYTES];
uint32_t result_buf[RESULT_WORDS];

inline int8_t clamp_relu_i8(int32_t x) {
  if (x <= 0) return 0;
  if (x >= 127) return 127;
  return static_cast<int8_t>(x);
}

void conv1_3x3_s2(
    const int8_t *__restrict img,
    const int8_t *__restrict w,
    const int8_t *__restrict b,
    int8_t *__restrict out) {
  for (uint32_t oy = 0u; oy < FEAT_H; oy++) {
    for (uint32_t ox = 0u; ox < FEAT_W; ox++) {
      int32_t acc[FEAT_C];
      for (uint32_t oc = 0u; oc < FEAT_C; oc++) {
        acc[oc] = static_cast<int32_t>(b[oc]) << 4;
      }
      for (uint32_t ky = 0u; ky < 3u; ky++) {
        int32_t iy = static_cast<int32_t>(oy * 2u + ky) - 1;
        if (static_cast<uint32_t>(iy) >= IMG_H) continue;
        for (uint32_t kx = 0u; kx < 3u; kx++) {
          int32_t ix = static_cast<int32_t>(ox * 2u + kx) - 1;
          if (static_cast<uint32_t>(ix) >= IMG_W) continue;
          const int8_t *__restrict px =
              img + (static_cast<uint32_t>(iy) * IMG_W + static_cast<uint32_t>(ix)) * IMG_C;
          const int8_t *__restrict wk = w + ((ky * 3u + kx) * IMG_C) * FEAT_C;
          for (uint32_t ic = 0u; ic < IMG_C; ic++) {
            int32_t v = static_cast<int32_t>(px[ic]);
            const int8_t *__restrict w_row = wk + ic * FEAT_C;
            for (uint32_t oc = 0u; oc < FEAT_C; oc++) {
              acc[oc] += v * static_cast<int32_t>(w_row[oc]);
            }
          }
        }
      }
      int8_t *__restrict dst = out + (oy * FEAT_W + ox) * FEAT_C;
      for (uint32_t oc = 0u; oc < FEAT_C; oc++) {
        dst[oc] = clamp_relu_i8(acc[oc] >> 8);
      }
    }
  }
}

void conv_3x3_s1_relu(
    const int8_t *__restrict src,
    const int8_t *__restrict w,
    const int8_t *__restrict b,
    int8_t *__restrict out) {
  for (uint32_t oy = 0u; oy < FEAT_H; oy++) {
    for (uint32_t ox = 0u; ox < FEAT_W; ox++) {
      int32_t acc[FEAT_C];
      for (uint32_t oc = 0u; oc < FEAT_C; oc++) {
        acc[oc] = static_cast<int32_t>(b[oc]) << 4;
      }
      for (uint32_t ky = 0u; ky < 3u; ky++) {
        int32_t iy = static_cast<int32_t>(oy + ky) - 1;
        if (static_cast<uint32_t>(iy) >= FEAT_H) continue;
        for (uint32_t kx = 0u; kx < 3u; kx++) {
          int32_t ix = static_cast<int32_t>(ox + kx) - 1;
          if (static_cast<uint32_t>(ix) >= FEAT_W) continue;
          const int8_t *__restrict px =
              src + (static_cast<uint32_t>(iy) * FEAT_W + static_cast<uint32_t>(ix)) * FEAT_C;
          const int8_t *__restrict wk = w + ((ky * 3u + kx) * FEAT_C) * FEAT_C;
          for (uint32_t ic = 0u; ic < FEAT_C; ic++) {
            int32_t v = static_cast<int32_t>(px[ic]);
            const int8_t *__restrict w_row = wk + ic * FEAT_C;
            for (uint32_t oc = 0u; oc < FEAT_C; oc++) {
              acc[oc] += v * static_cast<int32_t>(w_row[oc]);
            }
          }
        }
      }
      int8_t *__restrict dst = out + (oy * FEAT_W + ox) * FEAT_C;
      for (uint32_t oc = 0u; oc < FEAT_C; oc++) {
        dst[oc] = clamp_relu_i8(acc[oc] >> 8);
      }
    }
  }
}

void conv_3x3_s1_skip_relu(
    const int8_t *__restrict src,
    const int8_t *__restrict skip,
    const int8_t *__restrict w,
    const int8_t *__restrict b,
    int8_t *__restrict out) {
  for (uint32_t oy = 0u; oy < FEAT_H; oy++) {
    for (uint32_t ox = 0u; ox < FEAT_W; ox++) {
      int32_t acc[FEAT_C];
      for (uint32_t oc = 0u; oc < FEAT_C; oc++) {
        acc[oc] = static_cast<int32_t>(b[oc]) << 4;
      }
      for (uint32_t ky = 0u; ky < 3u; ky++) {
        int32_t iy = static_cast<int32_t>(oy + ky) - 1;
        if (static_cast<uint32_t>(iy) >= FEAT_H) continue;
        for (uint32_t kx = 0u; kx < 3u; kx++) {
          int32_t ix = static_cast<int32_t>(ox + kx) - 1;
          if (static_cast<uint32_t>(ix) >= FEAT_W) continue;
          const int8_t *__restrict px =
              src + (static_cast<uint32_t>(iy) * FEAT_W + static_cast<uint32_t>(ix)) * FEAT_C;
          const int8_t *__restrict wk = w + ((ky * 3u + kx) * FEAT_C) * FEAT_C;
          for (uint32_t ic = 0u; ic < FEAT_C; ic++) {
            int32_t v = static_cast<int32_t>(px[ic]);
            const int8_t *__restrict w_row = wk + ic * FEAT_C;
            for (uint32_t oc = 0u; oc < FEAT_C; oc++) {
              acc[oc] += v * static_cast<int32_t>(w_row[oc]);
            }
          }
        }
      }
      uint32_t pos = (oy * FEAT_W + ox) * FEAT_C;
      int8_t *__restrict dst = out + pos;
      const int8_t *__restrict sk = skip + pos;
      for (uint32_t oc = 0u; oc < FEAT_C; oc++) {
        dst[oc] = clamp_relu_i8((acc[oc] >> 8) + static_cast<int32_t>(sk[oc]));
      }
    }
  }
}

}  // namespace

extern "C" {

uint32_t get_input_ptr(void) {
  return static_cast<uint32_t>(reinterpret_cast<uintptr_t>(input_buf));
}

uint32_t get_weights_ptr(void) {
  return static_cast<uint32_t>(reinterpret_cast<uintptr_t>(weights_buf));
}

uint32_t get_result_ptr(void) {
  return static_cast<uint32_t>(reinterpret_cast<uintptr_t>(result_buf));
}

uint32_t int8_resnet_infer(uint32_t num_images) {
  if (num_images > MAX_IMAGES) num_images = MAX_IMAGES;

  result_buf[0] = 0u;
  result_buf[1] = num_images;
  for (uint32_t c = 0u; c < NUM_CLASSES; c++) {
    result_buf[2u + c] = 0u;
  }

  const int8_t *conv1_w = weights_buf + OFF_CONV1_W;
  const int8_t *conv1_b = weights_buf + OFF_CONV1_B;
  const int8_t *conv2a_w = weights_buf + OFF_CONV2A_W;
  const int8_t *conv2a_b = weights_buf + OFF_CONV2A_B;
  const int8_t *conv2b_w = weights_buf + OFF_CONV2B_W;
  const int8_t *conv2b_b = weights_buf + OFF_CONV2B_B;
  const int8_t *dense_w = weights_buf + OFF_DENSE_W;
  const int8_t *dense_b = weights_buf + OFF_DENSE_B;

  uint32_t digest = 2166136261u;

  for (uint32_t img = 0u; img < num_images; img++) {
    const int8_t *img_ptr = input_buf + img * IMG_BYTES;
    conv1_3x3_s2(img_ptr, conv1_w, conv1_b, feat_a);
    conv_3x3_s1_relu(feat_a, conv2a_w, conv2a_b, feat_b);
    conv_3x3_s1_skip_relu(feat_b, feat_a, conv2b_w, conv2b_b, feat_c);

    int32_t gap[FEAT_C];
    for (uint32_t c = 0u; c < FEAT_C; c++) {
      int32_t sum = 0;
      for (uint32_t p = 0u; p < FEAT_W * FEAT_H; p++) {
        sum += static_cast<int32_t>(feat_c[p * FEAT_C + c]);
      }
      gap[c] = sum >> 6;
    }

    uint32_t best_class = 0u;
    int32_t best_logit = 0;
    uint32_t logit_base = 12u + MAX_IMAGES + img * NUM_CLASSES;

    for (uint32_t oc = 0u; oc < NUM_CLASSES; oc++) {
      int32_t acc = static_cast<int32_t>(dense_b[oc]) << 4;
      const int8_t *dw = dense_w + oc * FEAT_C;
      for (uint32_t ic = 0u; ic < FEAT_C; ic++) {
        acc += gap[ic] * static_cast<int32_t>(dw[ic]);
      }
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
