#include <stdint.h>

// Photo thumbnail pipeline kernel (C++ / wasm32).
// Identical fixed-point integer pipeline to photo_thumbnail.c (Track A).

namespace {

constexpr uint32_t MAX_PIXELS = 640u * 480u;
constexpr uint32_t MAX_INPUT_BYTES = MAX_PIXELS * 4u;
constexpr uint32_t MAX_HORIZ_BYTES = (MAX_PIXELS / 2u) * 4u;
constexpr uint32_t MAX_THUMB_BYTES = (MAX_PIXELS / 4u) * 4u;
constexpr uint32_t MAX_OUTPUT_BYTES = (MAX_PIXELS / 4u) * 5u + 32u;

constexpr int32_t L3_W0 = 100;
constexpr int32_t L3_W1 = -557;
constexpr int32_t L3_W2 = 2505;

alignas(16) uint8_t INPUT_BUF[MAX_INPUT_BYTES];
alignas(16) uint8_t ORIENT_BUF[MAX_INPUT_BYTES];
alignas(16) uint8_t HORIZ_BUF[MAX_HORIZ_BYTES];
alignas(16) uint8_t VERT_BUF[MAX_THUMB_BYTES];
alignas(16) uint8_t SHARP_BUF[MAX_THUMB_BYTES];
alignas(16) uint8_t OUTPUT_BUF[MAX_OUTPUT_BYTES];
uint32_t RESULT_BUF[4];

inline uint8_t clamp255(int32_t v) {
  if (v < 0) return 0u;
  if (v > 255) return 255u;
  return static_cast<uint8_t>(v);
}

void stage_exif_orient(uint32_t width, uint32_t height, uint32_t orient,
                       uint32_t &out_w, uint32_t &out_h) {
  const auto *src32 = reinterpret_cast<const uint32_t *>(INPUT_BUF);
  auto *dst32 = reinterpret_cast<uint32_t *>(ORIENT_BUF);

  if (orient == 6u) {
    uint32_t ow = height;
    uint32_t oh = width;
    out_w = ow;
    out_h = oh;
    for (uint32_t sy = 0u; sy < height; sy++) {
      uint32_t dx = height - 1u - sy;
      uint32_t src_row = sy * width;
      for (uint32_t sx = 0u; sx < width; sx++) {
        dst32[sx * ow + dx] = src32[src_row + sx];
      }
    }
  } else if (orient == 8u) {
    uint32_t ow = height;
    uint32_t oh = width;
    out_w = ow;
    out_h = oh;
    for (uint32_t sy = 0u; sy < height; sy++) {
      uint32_t src_row = sy * width;
      for (uint32_t sx = 0u; sx < width; sx++) {
        dst32[(width - 1u - sx) * ow + sy] = src32[src_row + sx];
      }
    }
  } else if (orient == 3u) {
    out_w = width;
    out_h = height;
    uint32_t total = width * height;
    for (uint32_t i = 0u; i < total; i++) {
      dst32[total - 1u - i] = src32[i];
    }
  } else {
    out_w = width;
    out_h = height;
    uint32_t total = width * height;
    for (uint32_t i = 0u; i < total; i++) {
      dst32[i] = src32[i];
    }
  }
}

void stage_lanczos3_horiz(uint32_t ow, uint32_t oh, uint32_t tw) {
  uint32_t src_stride = ow * 4u;
  uint32_t dst_stride = tw * 4u;

  for (uint32_t y = 0u; y < oh; y++) {
    const uint8_t *s_row = ORIENT_BUF + y * src_stride;
    uint8_t *d_row = HORIZ_BUF + y * dst_stride;
    for (uint32_t x = 0u; x < tw; x++) {
      int32_t base = static_cast<int32_t>(x * 2u);
      int32_t x0 = base - 2 < 0 ? 0 : base - 2;
      int32_t x1 = base - 1 < 0 ? 0 : base - 1;
      int32_t x2 = base;
      int32_t x3 = base + 1;
      int32_t x4 = base + 2 >= static_cast<int32_t>(ow) ? static_cast<int32_t>(ow) - 1 : base + 2;
      int32_t x5 = base + 3 >= static_cast<int32_t>(ow) ? static_cast<int32_t>(ow) - 1 : base + 3;

      const uint8_t *p0 = s_row + static_cast<uint32_t>(x0) * 4u;
      const uint8_t *p1 = s_row + static_cast<uint32_t>(x1) * 4u;
      const uint8_t *p2 = s_row + static_cast<uint32_t>(x2) * 4u;
      const uint8_t *p3 = s_row + static_cast<uint32_t>(x3) * 4u;
      const uint8_t *p4 = s_row + static_cast<uint32_t>(x4) * 4u;
      const uint8_t *p5 = s_row + static_cast<uint32_t>(x5) * 4u;
      uint8_t *dst = d_row + x * 4u;

      for (uint32_t c = 0u; c < 4u; c++) {
        int32_t sum = (static_cast<int32_t>(p0[c]) + static_cast<int32_t>(p5[c])) * L3_W0 +
                      (static_cast<int32_t>(p1[c]) + static_cast<int32_t>(p4[c])) * L3_W1 +
                      (static_cast<int32_t>(p2[c]) + static_cast<int32_t>(p3[c])) * L3_W2;
        dst[c] = clamp255((sum + 2048) >> 12);
      }
    }
  }
}

void stage_lanczos3_vert(uint32_t tw, uint32_t oh, uint32_t th) {
  uint32_t stride = tw * 4u;

  for (uint32_t y = 0u; y < th; y++) {
    int32_t base = static_cast<int32_t>(y * 2u);
    int32_t y0 = base - 2 < 0 ? 0 : base - 2;
    int32_t y1 = base - 1 < 0 ? 0 : base - 1;
    int32_t y2 = base;
    int32_t y3 = base + 1;
    int32_t y4 = base + 2 >= static_cast<int32_t>(oh) ? static_cast<int32_t>(oh) - 1 : base + 2;
    int32_t y5 = base + 3 >= static_cast<int32_t>(oh) ? static_cast<int32_t>(oh) - 1 : base + 3;

    const uint8_t *r0 = HORIZ_BUF + static_cast<uint32_t>(y0) * stride;
    const uint8_t *r1 = HORIZ_BUF + static_cast<uint32_t>(y1) * stride;
    const uint8_t *r2 = HORIZ_BUF + static_cast<uint32_t>(y2) * stride;
    const uint8_t *r3 = HORIZ_BUF + static_cast<uint32_t>(y3) * stride;
    const uint8_t *r4 = HORIZ_BUF + static_cast<uint32_t>(y4) * stride;
    const uint8_t *r5 = HORIZ_BUF + static_cast<uint32_t>(y5) * stride;
    uint8_t *dst = VERT_BUF + y * stride;

    for (uint32_t i = 0u; i < stride; i++) {
      int32_t sum = (static_cast<int32_t>(r0[i]) + static_cast<int32_t>(r5[i])) * L3_W0 +
                    (static_cast<int32_t>(r1[i]) + static_cast<int32_t>(r4[i])) * L3_W1 +
                    (static_cast<int32_t>(r2[i]) + static_cast<int32_t>(r3[i])) * L3_W2;
      dst[i] = clamp255((sum + 2048) >> 12);
    }
  }
}

void stage_unsharp_mask(uint32_t tw, uint32_t th) {
  uint32_t stride = tw * 4u;

  for (uint32_t y = 0u; y < th; y++) {
    const uint8_t *rm1 = VERT_BUF + (y > 0u ? y - 1u : 0u) * stride;
    const uint8_t *r0 = VERT_BUF + y * stride;
    const uint8_t *rp1 = VERT_BUF + (y + 1u < th ? y + 1u : th - 1u) * stride;
    uint8_t *dst = SHARP_BUF + y * stride;

    for (uint32_t x = 0u; x < tw; x++) {
      uint32_t xm1 = (x > 0u ? x - 1u : 0u) * 4u;
      uint32_t x0 = x * 4u;
      uint32_t xp1 = (x + 1u < tw ? x + 1u : tw - 1u) * 4u;

      for (uint32_t c = 0u; c < 4u; c++) {
        int32_t diag = static_cast<int32_t>(rm1[xm1 + c]) + static_cast<int32_t>(rm1[xp1 + c]) +
                       static_cast<int32_t>(rp1[xm1 + c]) + static_cast<int32_t>(rp1[xp1 + c]);
        int32_t axial = static_cast<int32_t>(rm1[x0 + c]) + static_cast<int32_t>(rp1[x0 + c]) +
                        static_cast<int32_t>(r0[xm1 + c]) + static_cast<int32_t>(r0[xp1 + c]);
        int32_t acc = static_cast<int32_t>(r0[x0 + c]) * 28 - (axial << 1) - diag;
        dst[x0 + c] = clamp255((acc + 8) >> 4);
      }
    }
  }
}

uint32_t stage_qoi_encode(uint32_t tw, uint32_t th) {
  OUTPUT_BUF[0] = 0x71u;
  OUTPUT_BUF[1] = 0x6fu;
  OUTPUT_BUF[2] = 0x69u;
  OUTPUT_BUF[3] = 0x66u;
  OUTPUT_BUF[4] = static_cast<uint8_t>((tw >> 24) & 0xffu);
  OUTPUT_BUF[5] = static_cast<uint8_t>((tw >> 16) & 0xffu);
  OUTPUT_BUF[6] = static_cast<uint8_t>((tw >> 8) & 0xffu);
  OUTPUT_BUF[7] = static_cast<uint8_t>(tw & 0xffu);
  OUTPUT_BUF[8] = static_cast<uint8_t>((th >> 24) & 0xffu);
  OUTPUT_BUF[9] = static_cast<uint8_t>((th >> 16) & 0xffu);
  OUTPUT_BUF[10] = static_cast<uint8_t>((th >> 8) & 0xffu);
  OUTPUT_BUF[11] = static_cast<uint8_t>(th & 0xffu);
  OUTPUT_BUF[12] = 4u;
  OUTPUT_BUF[13] = 0u;
  uint32_t pos = 14u;

  uint32_t index[64] = {};

  uint8_t pr = 0u, pg = 0u, pb = 0u, pa = 255u;
  uint32_t prev_px = 0xff000000u;
  uint32_t run = 0u;
  uint32_t pixel_count = tw * th;

  for (uint32_t i = 0u; i < pixel_count; i++) {
    uint32_t off = i * 4u;
    uint8_t r = SHARP_BUF[off];
    uint8_t g = SHARP_BUF[off + 1u];
    uint8_t b = SHARP_BUF[off + 2u];
    uint8_t a = SHARP_BUF[off + 3u];
    uint32_t px = static_cast<uint32_t>(r) | (static_cast<uint32_t>(g) << 8) |
                  (static_cast<uint32_t>(b) << 16) | (static_cast<uint32_t>(a) << 24);

    if (px == prev_px) {
      run++;
      if (run == 62u || i == pixel_count - 1u) {
        OUTPUT_BUF[pos++] = static_cast<uint8_t>(0xc0u | (run - 1u));
        run = 0u;
      }
    } else {
      if (run > 0u) {
        OUTPUT_BUF[pos++] = static_cast<uint8_t>(0xc0u | (run - 1u));
        run = 0u;
      }
      uint32_t idx = (static_cast<uint32_t>(r) * 3u + static_cast<uint32_t>(g) * 5u +
                      static_cast<uint32_t>(b) * 7u + static_cast<uint32_t>(a) * 11u) & 63u;
      if (index[idx] == px) {
        OUTPUT_BUF[pos++] = static_cast<uint8_t>(idx);
      } else {
        index[idx] = px;
        if (a == pa) {
          int8_t vr = static_cast<int8_t>(r - pr);
          int8_t vg = static_cast<int8_t>(g - pg);
          int8_t vb = static_cast<int8_t>(b - pb);
          int8_t vg_r = static_cast<int8_t>(vr - vg);
          int8_t vg_b = static_cast<int8_t>(vb - vg);
          if (vr >= -2 && vr <= 1 && vg >= -2 && vg <= 1 && vb >= -2 && vb <= 1) {
            OUTPUT_BUF[pos++] =
                static_cast<uint8_t>(0x40 | ((vr + 2) << 4) | ((vg + 2) << 2) | (vb + 2));
          } else if (vg >= -32 && vg <= 31 && vg_r >= -8 && vg_r <= 7 && vg_b >= -8 && vg_b <= 7) {
            OUTPUT_BUF[pos++] = static_cast<uint8_t>(0x80 | (vg + 32));
            OUTPUT_BUF[pos++] = static_cast<uint8_t>(((vg_r + 8) << 4) | (vg_b + 8));
          } else {
            OUTPUT_BUF[pos++] = 0xfeu;
            OUTPUT_BUF[pos++] = r;
            OUTPUT_BUF[pos++] = g;
            OUTPUT_BUF[pos++] = b;
          }
        } else {
          OUTPUT_BUF[pos++] = 0xffu;
          OUTPUT_BUF[pos++] = r;
          OUTPUT_BUF[pos++] = g;
          OUTPUT_BUF[pos++] = b;
          OUTPUT_BUF[pos++] = a;
        }
      }
      pr = r;
      pg = g;
      pb = b;
      pa = a;
      prev_px = px;
    }
  }

  for (uint32_t i = 0u; i < 7u; i++) OUTPUT_BUF[pos++] = 0u;
  OUTPUT_BUF[pos++] = 1u;
  return pos;
}

}  // namespace

extern "C" {

uint32_t get_input_ptr() {
  return static_cast<uint32_t>(reinterpret_cast<uintptr_t>(INPUT_BUF));
}

uint32_t get_output_ptr() {
  return static_cast<uint32_t>(reinterpret_cast<uintptr_t>(OUTPUT_BUF));
}

uint32_t get_result_ptr() {
  return static_cast<uint32_t>(reinterpret_cast<uintptr_t>(RESULT_BUF));
}

uint32_t photo_thumbnail(uint32_t width, uint32_t height, uint32_t orient) {
  RESULT_BUF[0] = 0u;
  RESULT_BUF[1] = 0u;
  RESULT_BUF[2] = 0u;
  RESULT_BUF[3] = 0u;

  if (width < 4u || height < 4u || (width & 1u) != 0u || (height & 1u) != 0u) return 0u;
  if (width * height > MAX_PIXELS) return 0u;

  uint32_t ow = 0u;
  uint32_t oh = 0u;
  stage_exif_orient(width, height, orient, ow, oh);

  uint32_t tw = ow >> 1;
  uint32_t th = oh >> 1;
  stage_lanczos3_horiz(ow, oh, tw);
  stage_lanczos3_vert(tw, oh, th);
  stage_unsharp_mask(tw, th);

  uint32_t encoded_bytes = stage_qoi_encode(tw, th);
  uint32_t qoi_hash = 0x811c9dc5u;
  for (uint32_t i = 0u; i < encoded_bytes; i++) {
    qoi_hash = (qoi_hash ^ static_cast<uint32_t>(OUTPUT_BUF[i])) * 0x01000193u;
  }

  RESULT_BUF[0] = tw;
  RESULT_BUF[1] = th;
  RESULT_BUF[2] = encoded_bytes;
  RESULT_BUF[3] = qoi_hash;
  return qoi_hash;
}

}  // extern "C"
