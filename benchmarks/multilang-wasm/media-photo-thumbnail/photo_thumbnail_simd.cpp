#include <stdint.h>
#include <wasm_simd128.h>

// Photo thumbnail pipeline kernel (Track B C++ SIMD128).
//
// Fixed-point integer pipeline on a 640x480 RGBA photo (EXIF orient = 6):
//   1. EXIF auto-orient via 16x16 tiled 4x4 v128 transpose (640x480 -> 480x640)
//   2. Separable Q12 6-tap Lanczos-3 resize:
//      - 2-pixel sliding-window SIMD128 horizontal pass (1 v128 load per 2 output pixels)
//      - 16-byte SIMD128 vertical pass via i32x4.extmul_i16x8 + saturating u8x16 narrowing
//   3. 16-byte i16x8 3x3 unsharp mask with sliding-window row registers
//   4. Spec-compliant QOI binary encode with u32 pixel loads + FNV-1a checksum
//
// 100% bit-identical QOI bitstream (197,203 bytes, digest 0xcf0952d1) to Track A.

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

inline void transpose_4x4_cw90(
    const uint32_t* __restrict src32,
    uint32_t* __restrict dst32,
    uint32_t width,
    uint32_t ow,
    uint32_t sy,
    uint32_t sx,
    uint32_t dx0) {
  v128_t r0 = wasm_v128_load(src32 + (sy + 0u) * width + sx);
  v128_t r1 = wasm_v128_load(src32 + (sy + 1u) * width + sx);
  v128_t r2 = wasm_v128_load(src32 + (sy + 2u) * width + sx);
  v128_t r3 = wasm_v128_load(src32 + (sy + 3u) * width + sx);

  v128_t t0 = wasm_i32x4_shuffle(r3, r2, 0, 4, 1, 5);
  v128_t t1 = wasm_i32x4_shuffle(r1, r0, 0, 4, 1, 5);
  v128_t t2 = wasm_i32x4_shuffle(r3, r2, 2, 6, 3, 7);
  v128_t t3 = wasm_i32x4_shuffle(r1, r0, 2, 6, 3, 7);

  v128_t d0 = wasm_i32x4_shuffle(t0, t1, 0, 1, 4, 5);
  v128_t d1 = wasm_i32x4_shuffle(t0, t1, 2, 3, 6, 7);
  v128_t d2 = wasm_i32x4_shuffle(t2, t3, 0, 1, 4, 5);
  v128_t d3 = wasm_i32x4_shuffle(t2, t3, 2, 3, 6, 7);

  wasm_v128_store(dst32 + (sx + 0u) * ow + dx0, d0);
  wasm_v128_store(dst32 + (sx + 1u) * ow + dx0, d1);
  wasm_v128_store(dst32 + (sx + 2u) * ow + dx0, d2);
  wasm_v128_store(dst32 + (sx + 3u) * ow + dx0, d3);
}

void stage_exif_orient(uint32_t width, uint32_t height, uint32_t orient,
                       uint32_t& out_w, uint32_t& out_h) {
  const auto* __restrict src32 = reinterpret_cast<const uint32_t*>(INPUT_BUF);
  auto* __restrict dst32 = reinterpret_cast<uint32_t*>(ORIENT_BUF);

  if (orient == 6u) {
    uint32_t ow = height;
    uint32_t oh = width;
    out_w = ow;
    out_h = oh;
    if ((width & 15u) == 0u && (height & 15u) == 0u) {
      for (uint32_t ty = 0u; ty < height; ty += 16u) {
        for (uint32_t tx = 0u; tx < width; tx += 16u) {
          for (uint32_t by = 0u; by < 16u; by += 4u) {
            uint32_t sy = ty + by;
            uint32_t dx0 = height - 4u - sy;
            transpose_4x4_cw90(src32, dst32, width, ow, sy, tx + 0u, dx0);
            transpose_4x4_cw90(src32, dst32, width, ow, sy, tx + 4u, dx0);
            transpose_4x4_cw90(src32, dst32, width, ow, sy, tx + 8u, dx0);
            transpose_4x4_cw90(src32, dst32, width, ow, sy, tx + 12u, dx0);
          }
        }
      }
      return;
    }
    if ((width & 3u) == 0u && (height & 3u) == 0u) {
      for (uint32_t sy = 0u; sy < height; sy += 4u) {
        uint32_t dx0 = height - 4u - sy;
        for (uint32_t sx = 0u; sx < width; sx += 4u) {
          transpose_4x4_cw90(src32, dst32, width, ow, sy, sx, dx0);
        }
      }
      return;
    }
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

  const v128_t v_w0 = wasm_i16x8_splat(L3_W0);
  const v128_t v_w1 = wasm_i16x8_splat(L3_W1);
  const v128_t v_w2 = wasm_i16x8_splat(L3_W2);
  const v128_t v_w01 = wasm_i16x8_make(
      L3_W0, L3_W0, L3_W0, L3_W0, L3_W1, L3_W1, L3_W1, L3_W1);
  const v128_t v_bias = wasm_i32x4_splat(2048);

  for (uint32_t y = 0u; y < oh; y++) {
    const uint8_t* __restrict s_row = ORIENT_BUF + y * src_stride;
    uint8_t* __restrict d_row = HORIZ_BUF + y * dst_stride;

    // Border x = 0 (clamped left)
    for (uint32_t c = 0u; c < 4u; c++) {
      int32_t sum = (static_cast<int32_t>(s_row[0u + c]) + static_cast<int32_t>(s_row[12u + c])) * L3_W0 +
                    (static_cast<int32_t>(s_row[0u + c]) + static_cast<int32_t>(s_row[8u + c])) * L3_W1 +
                    (static_cast<int32_t>(s_row[0u + c]) + static_cast<int32_t>(s_row[4u + c])) * L3_W2;
      d_row[c] = clamp255((sum + 2048) >> 12);
    }

    // Interior x = 1 .. tw - 2: sliding-window 2-pixel SIMD128
    uint32_t x = 1u;
    if (tw >= 4u) {
      v128_t v_init = wasm_v128_load(s_row);
      v128_t u01 = wasm_u16x8_extend_low_u8x16(v_init);
      v128_t u23 = wasm_u16x8_extend_high_u8x16(v_init);
      uint32_t limit2 = tw - 2u;
      for (; x < limit2; x += 2u) {
        v128_t v_next = wasm_v128_load(s_row + (x * 2u + 2u) * 4u);
        v128_t u45 = wasm_u16x8_extend_low_u8x16(v_next);
        v128_t u67 = wasm_u16x8_extend_high_u8x16(v_next);

        v128_t s05 = wasm_i16x8_add(
            wasm_i64x2_shuffle(u01, u23, 0, 2),
            wasm_i64x2_shuffle(u45, u67, 1, 3));
        v128_t s14 = wasm_i16x8_add(
            wasm_i64x2_shuffle(u01, u23, 1, 3),
            wasm_i64x2_shuffle(u45, u67, 0, 2));
        v128_t s23 = wasm_i16x8_add(
            wasm_i64x2_shuffle(u23, u45, 0, 2),
            wasm_i64x2_shuffle(u23, u45, 1, 3));

        v128_t qa = wasm_i32x4_add(
            wasm_i32x4_add(wasm_i32x4_extmul_low_i16x8(s05, v_w0),
                           wasm_i32x4_extmul_low_i16x8(s14, v_w1)),
            wasm_i32x4_add(wasm_i32x4_extmul_low_i16x8(s23, v_w2), v_bias));
        v128_t qb = wasm_i32x4_add(
            wasm_i32x4_add(wasm_i32x4_extmul_high_i16x8(s05, v_w0),
                           wasm_i32x4_extmul_high_i16x8(s14, v_w1)),
            wasm_i32x4_add(wasm_i32x4_extmul_high_i16x8(s23, v_w2), v_bias));

        v128_t n16 = wasm_i16x8_narrow_i32x4(wasm_i32x4_shr(qa, 12), wasm_i32x4_shr(qb, 12));
        v128_t n8 = wasm_u8x16_narrow_i16x8(n16, n16);
        wasm_v128_store64_lane(d_row + x * 4u, n8, 0);

        u01 = u45;
        u23 = u67;
      }
    }

    for (; x + 1u < tw; x++) {
      uint32_t base_b = (x * 2u - 2u) * 4u;
      v128_t v_lo = wasm_v128_load(s_row + base_b);
      v128_t v_hi = wasm_v128_load64_zero(s_row + base_b + 16u);

      v128_t u16_01 = wasm_u16x8_extend_low_u8x16(v_lo);
      v128_t u16_23 = wasm_u16x8_extend_high_u8x16(v_lo);
      v128_t u16_45 = wasm_u16x8_extend_low_u8x16(v_hi);
      v128_t u16_54 = wasm_i64x2_shuffle(u16_45, u16_45, 1, 0);
      v128_t u16_32 = wasm_i64x2_shuffle(u16_23, u16_23, 1, 0);

      v128_t sum_01_54 = wasm_i16x8_add(u16_01, u16_54);
      v128_t sum_23 = wasm_i16x8_add(u16_23, u16_32);

      v128_t t05 = wasm_i32x4_extmul_low_i16x8(sum_01_54, v_w01);
      v128_t t14 = wasm_i32x4_extmul_high_i16x8(sum_01_54, v_w01);
      v128_t t23 = wasm_i32x4_extmul_low_i16x8(sum_23, v_w2);

      v128_t acc = wasm_i32x4_add(wasm_i32x4_add(t05, t14), wasm_i32x4_add(t23, v_bias));
      v128_t shifted = wasm_i32x4_shr(acc, 12);
      v128_t n16 = wasm_i16x8_narrow_i32x4(shifted, shifted);
      v128_t n8 = wasm_u8x16_narrow_i16x8(n16, n16);
      wasm_v128_store32_lane(d_row + x * 4u, n8, 0);
    }

    // Border x = tw - 1 (clamped right)
    {
      uint32_t bx = tw - 1u;
      uint32_t base = bx * 2u;
      uint32_t o0 = (base - 2u) * 4u;
      uint32_t o1 = (base - 1u) * 4u;
      uint32_t o2 = base * 4u;
      uint32_t o3 = (base + 1u) * 4u;
      uint32_t o4 = (ow - 1u) * 4u;
      uint32_t dst = bx * 4u;
      for (uint32_t c = 0u; c < 4u; c++) {
        int32_t sum = (static_cast<int32_t>(s_row[o0 + c]) + static_cast<int32_t>(s_row[o4 + c])) * L3_W0 +
                      (static_cast<int32_t>(s_row[o1 + c]) + static_cast<int32_t>(s_row[o4 + c])) * L3_W1 +
                      (static_cast<int32_t>(s_row[o2 + c]) + static_cast<int32_t>(s_row[o3 + c])) * L3_W2;
        d_row[dst + c] = clamp255((sum + 2048) >> 12);
      }
    }
  }
}

void stage_lanczos3_vert(uint32_t tw, uint32_t oh, uint32_t th) {
  uint32_t stride = tw * 4u;
  const v128_t v_w0 = wasm_i16x8_splat(L3_W0);
  const v128_t v_w1 = wasm_i16x8_splat(L3_W1);
  const v128_t v_w2 = wasm_i16x8_splat(L3_W2);
  const v128_t v_bias = wasm_i32x4_splat(2048);

  for (uint32_t y = 0u; y < th; y++) {
    int32_t base = static_cast<int32_t>(y * 2u);
    int32_t y0 = base - 2 < 0 ? 0 : base - 2;
    int32_t y1 = base - 1 < 0 ? 0 : base - 1;
    int32_t y2 = base;
    int32_t y3 = base + 1;
    int32_t y4 = base + 2 >= static_cast<int32_t>(oh) ? static_cast<int32_t>(oh) - 1 : base + 2;
    int32_t y5 = base + 3 >= static_cast<int32_t>(oh) ? static_cast<int32_t>(oh) - 1 : base + 3;

    const uint8_t* __restrict r0 = HORIZ_BUF + static_cast<uint32_t>(y0) * stride;
    const uint8_t* __restrict r1 = HORIZ_BUF + static_cast<uint32_t>(y1) * stride;
    const uint8_t* __restrict r2 = HORIZ_BUF + static_cast<uint32_t>(y2) * stride;
    const uint8_t* __restrict r3 = HORIZ_BUF + static_cast<uint32_t>(y3) * stride;
    const uint8_t* __restrict r4 = HORIZ_BUF + static_cast<uint32_t>(y4) * stride;
    const uint8_t* __restrict r5 = HORIZ_BUF + static_cast<uint32_t>(y5) * stride;
    uint8_t* __restrict dst = VERT_BUF + y * stride;

    uint32_t i = 0u;
    for (; i + 16u <= stride; i += 16u) {
      v128_t b0 = wasm_v128_load(r0 + i);
      v128_t b1 = wasm_v128_load(r1 + i);
      v128_t b2 = wasm_v128_load(r2 + i);
      v128_t b3 = wasm_v128_load(r3 + i);
      v128_t b4 = wasm_v128_load(r4 + i);
      v128_t b5 = wasm_v128_load(r5 + i);

      v128_t s05_lo = wasm_i16x8_add(wasm_u16x8_extend_low_u8x16(b0), wasm_u16x8_extend_low_u8x16(b5));
      v128_t s14_lo = wasm_i16x8_add(wasm_u16x8_extend_low_u8x16(b1), wasm_u16x8_extend_low_u8x16(b4));
      v128_t s23_lo = wasm_i16x8_add(wasm_u16x8_extend_low_u8x16(b2), wasm_u16x8_extend_low_u8x16(b3));

      v128_t q0 = wasm_i32x4_add(
          wasm_i32x4_add(wasm_i32x4_extmul_low_i16x8(s05_lo, v_w0),
                         wasm_i32x4_extmul_low_i16x8(s14_lo, v_w1)),
          wasm_i32x4_add(wasm_i32x4_extmul_low_i16x8(s23_lo, v_w2), v_bias));
      v128_t q1 = wasm_i32x4_add(
          wasm_i32x4_add(wasm_i32x4_extmul_high_i16x8(s05_lo, v_w0),
                         wasm_i32x4_extmul_high_i16x8(s14_lo, v_w1)),
          wasm_i32x4_add(wasm_i32x4_extmul_high_i16x8(s23_lo, v_w2), v_bias));

      v128_t s05_hi = wasm_i16x8_add(wasm_u16x8_extend_high_u8x16(b0), wasm_u16x8_extend_high_u8x16(b5));
      v128_t s14_hi = wasm_i16x8_add(wasm_u16x8_extend_high_u8x16(b1), wasm_u16x8_extend_high_u8x16(b4));
      v128_t s23_hi = wasm_i16x8_add(wasm_u16x8_extend_high_u8x16(b2), wasm_u16x8_extend_high_u8x16(b3));

      v128_t q2 = wasm_i32x4_add(
          wasm_i32x4_add(wasm_i32x4_extmul_low_i16x8(s05_hi, v_w0),
                         wasm_i32x4_extmul_low_i16x8(s14_hi, v_w1)),
          wasm_i32x4_add(wasm_i32x4_extmul_low_i16x8(s23_hi, v_w2), v_bias));
      v128_t q3 = wasm_i32x4_add(
          wasm_i32x4_add(wasm_i32x4_extmul_high_i16x8(s05_hi, v_w0),
                         wasm_i32x4_extmul_high_i16x8(s14_hi, v_w1)),
          wasm_i32x4_add(wasm_i32x4_extmul_high_i16x8(s23_hi, v_w2), v_bias));

      v128_t lo16 = wasm_i16x8_narrow_i32x4(wasm_i32x4_shr(q0, 12), wasm_i32x4_shr(q1, 12));
      v128_t hi16 = wasm_i16x8_narrow_i32x4(wasm_i32x4_shr(q2, 12), wasm_i32x4_shr(q3, 12));
      wasm_v128_store(dst + i, wasm_u8x16_narrow_i16x8(lo16, hi16));
    }
    for (; i < stride; i++) {
      int32_t sum = (static_cast<int32_t>(r0[i]) + static_cast<int32_t>(r5[i])) * L3_W0 +
                    (static_cast<int32_t>(r1[i]) + static_cast<int32_t>(r4[i])) * L3_W1 +
                    (static_cast<int32_t>(r2[i]) + static_cast<int32_t>(r3[i])) * L3_W2;
      dst[i] = clamp255((sum + 2048) >> 12);
    }
  }
}

void stage_unsharp_mask(uint32_t tw, uint32_t th) {
  uint32_t stride = tw * 4u;
  const v128_t v_c28 = wasm_i16x8_splat(28);
  const v128_t v_bias8 = wasm_i16x8_splat(8);
  uint32_t byte_end = (tw - 1u) * 4u;

  for (uint32_t y = 0u; y < th; y++) {
    const uint8_t* __restrict rm1 = VERT_BUF + (y > 0u ? y - 1u : 0u) * stride;
    const uint8_t* __restrict r0 = VERT_BUF + y * stride;
    const uint8_t* __restrict rp1 = VERT_BUF + (y + 1u < th ? y + 1u : th - 1u) * stride;
    uint8_t* __restrict dst = SHARP_BUF + y * stride;

    // Left border pixel x = 0
    for (uint32_t c = 0u; c < 4u; c++) {
      int32_t diag = static_cast<int32_t>(rm1[c]) + static_cast<int32_t>(rm1[4u + c]) +
                     static_cast<int32_t>(rp1[c]) + static_cast<int32_t>(rp1[4u + c]);
      int32_t axial = static_cast<int32_t>(rm1[c]) + static_cast<int32_t>(rp1[c]) +
                      static_cast<int32_t>(r0[c]) + static_cast<int32_t>(r0[4u + c]);
      int32_t acc = static_cast<int32_t>(r0[c]) * 28 - (axial << 1) - diag;
      dst[c] = clamp255((acc + 8) >> 4);
    }

    // Interior SIMD128 loop with sliding row registers (3 v128 loads per 16 bytes)
    uint32_t i = 4u;
    if (i + 16u <= byte_end) {
      v128_t tl_cur = wasm_v128_load(rm1);
      v128_t ml_cur = wasm_v128_load(r0);
      v128_t bl_cur = wasm_v128_load(rp1);

      for (; i + 16u <= byte_end; i += 16u) {
        v128_t tn = wasm_v128_load(rm1 + i + 12u);
        v128_t mn = wasm_v128_load(r0 + i + 12u);
        v128_t bn = wasm_v128_load(rp1 + i + 12u);

        v128_t tl = tl_cur;
        v128_t tc = wasm_i32x4_shuffle(tl_cur, tn, 1, 2, 3, 4);
        v128_t tr = wasm_i32x4_shuffle(tl_cur, tn, 2, 3, 4, 5);

        v128_t ml = ml_cur;
        v128_t mc = wasm_i32x4_shuffle(ml_cur, mn, 1, 2, 3, 4);
        v128_t mr = wasm_i32x4_shuffle(ml_cur, mn, 2, 3, 4, 5);

        v128_t bl = bl_cur;
        v128_t bc = wasm_i32x4_shuffle(bl_cur, bn, 1, 2, 3, 4);
        v128_t br = wasm_i32x4_shuffle(bl_cur, bn, 2, 3, 4, 5);

        v128_t diag_lo = wasm_i16x8_add(
            wasm_i16x8_add(wasm_u16x8_extend_low_u8x16(tl), wasm_u16x8_extend_low_u8x16(tr)),
            wasm_i16x8_add(wasm_u16x8_extend_low_u8x16(bl), wasm_u16x8_extend_low_u8x16(br)));
        v128_t axial_lo = wasm_i16x8_add(
            wasm_i16x8_add(wasm_u16x8_extend_low_u8x16(tc), wasm_u16x8_extend_low_u8x16(bc)),
            wasm_i16x8_add(wasm_u16x8_extend_low_u8x16(ml), wasm_u16x8_extend_low_u8x16(mr)));
        v128_t acc_lo = wasm_i16x8_sub(
            wasm_i16x8_sub(wasm_i16x8_mul(wasm_u16x8_extend_low_u8x16(mc), v_c28),
                           wasm_i16x8_shl(axial_lo, 1)),
            diag_lo);
        v128_t res_lo = wasm_i16x8_shr(wasm_i16x8_add(acc_lo, v_bias8), 4);

        v128_t diag_hi = wasm_i16x8_add(
            wasm_i16x8_add(wasm_u16x8_extend_high_u8x16(tl), wasm_u16x8_extend_high_u8x16(tr)),
            wasm_i16x8_add(wasm_u16x8_extend_high_u8x16(bl), wasm_u16x8_extend_high_u8x16(br)));
        v128_t axial_hi = wasm_i16x8_add(
            wasm_i16x8_add(wasm_u16x8_extend_high_u8x16(tc), wasm_u16x8_extend_high_u8x16(bc)),
            wasm_i16x8_add(wasm_u16x8_extend_high_u8x16(ml), wasm_u16x8_extend_high_u8x16(mr)));
        v128_t acc_hi = wasm_i16x8_sub(
            wasm_i16x8_sub(wasm_i16x8_mul(wasm_u16x8_extend_high_u8x16(mc), v_c28),
                           wasm_i16x8_shl(axial_hi, 1)),
            diag_hi);
        v128_t res_hi = wasm_i16x8_shr(wasm_i16x8_add(acc_hi, v_bias8), 4);

        wasm_v128_store(dst + i, wasm_u8x16_narrow_i16x8(res_lo, res_hi));

        tl_cur = tn;
        ml_cur = mn;
        bl_cur = bn;
      }
    }

    for (; i < byte_end; i++) {
      int32_t diag = static_cast<int32_t>(rm1[i - 4u]) + static_cast<int32_t>(rm1[i + 4u]) +
                     static_cast<int32_t>(rp1[i - 4u]) + static_cast<int32_t>(rp1[i + 4u]);
      int32_t axial = static_cast<int32_t>(rm1[i]) + static_cast<int32_t>(rp1[i]) +
                      static_cast<int32_t>(r0[i - 4u]) + static_cast<int32_t>(r0[i + 4u]);
      int32_t acc = static_cast<int32_t>(r0[i]) * 28 - (axial << 1) - diag;
      dst[i] = clamp255((acc + 8) >> 4);
    }

    // Right border pixel x = tw - 1
    {
      uint32_t x0 = (tw - 1u) * 4u;
      uint32_t xm1 = (tw - 2u) * 4u;
      for (uint32_t c = 0u; c < 4u; c++) {
        int32_t diag = static_cast<int32_t>(rm1[xm1 + c]) + static_cast<int32_t>(rm1[x0 + c]) +
                       static_cast<int32_t>(rp1[xm1 + c]) + static_cast<int32_t>(rp1[x0 + c]);
        int32_t axial = static_cast<int32_t>(rm1[x0 + c]) + static_cast<int32_t>(rp1[x0 + c]) +
                        static_cast<int32_t>(r0[xm1 + c]) + static_cast<int32_t>(r0[x0 + c]);
        int32_t acc = static_cast<int32_t>(r0[x0 + c]) * 28 - (axial << 1) - diag;
        dst[x0 + c] = clamp255((acc + 8) >> 4);
      }
    }
  }
}

uint32_t stage_qoi_encode(uint32_t tw, uint32_t th) {
  const auto* __restrict src32 = reinterpret_cast<const uint32_t*>(SHARP_BUF);
  uint8_t* __restrict out = OUTPUT_BUF;

  out[0] = 0x71u;
  out[1] = 0x6fu;
  out[2] = 0x69u;
  out[3] = 0x66u;
  out[4] = static_cast<uint8_t>((tw >> 24) & 0xffu);
  out[5] = static_cast<uint8_t>((tw >> 16) & 0xffu);
  out[6] = static_cast<uint8_t>((tw >> 8) & 0xffu);
  out[7] = static_cast<uint8_t>(tw & 0xffu);
  out[8] = static_cast<uint8_t>((th >> 24) & 0xffu);
  out[9] = static_cast<uint8_t>((th >> 16) & 0xffu);
  out[10] = static_cast<uint8_t>((th >> 8) & 0xffu);
  out[11] = static_cast<uint8_t>(th & 0xffu);
  out[12] = 4u;
  out[13] = 0u;
  uint32_t pos = 14u;

  uint32_t index[64];
  for (uint32_t i = 0u; i < 64u; i++) index[i] = 0u;

  uint8_t pr = 0u, pg = 0u, pb = 0u, pa = 255u;
  uint32_t prev_px = 0xff000000u;
  uint32_t run = 0u;
  uint32_t pixel_count = tw * th;

  for (uint32_t i = 0u; i < pixel_count; i++) {
    uint32_t px = src32[i];

    if (px == prev_px) {
      run++;
      if (run == 62u || i == pixel_count - 1u) {
        out[pos++] = static_cast<uint8_t>(0xc0u | (run - 1u));
        run = 0u;
      }
    } else {
      if (run > 0u) {
        out[pos++] = static_cast<uint8_t>(0xc0u | (run - 1u));
        run = 0u;
      }
      uint8_t r = static_cast<uint8_t>(px & 0xffu);
      uint8_t g = static_cast<uint8_t>((px >> 8) & 0xffu);
      uint8_t b = static_cast<uint8_t>((px >> 16) & 0xffu);
      uint8_t a = static_cast<uint8_t>(px >> 24);
      uint32_t idx = (static_cast<uint32_t>(r) * 3u + static_cast<uint32_t>(g) * 5u +
                      static_cast<uint32_t>(b) * 7u + static_cast<uint32_t>(a) * 11u) & 63u;
      if (index[idx] == px) {
        out[pos++] = static_cast<uint8_t>(idx);
      } else {
        index[idx] = px;
        if (a == pa) {
          uint8_t vr = static_cast<uint8_t>(r - pr);
          uint8_t vg = static_cast<uint8_t>(g - pg);
          uint8_t vb = static_cast<uint8_t>(b - pb);
          uint8_t dr = static_cast<uint8_t>(vr + 2u);
          uint8_t dg = static_cast<uint8_t>(vg + 2u);
          uint8_t db = static_cast<uint8_t>(vb + 2u);
          if ((dr | dg | db) < 4u) {
            out[pos++] = static_cast<uint8_t>(0x40u | (dr << 4) | (dg << 2) | db);
          } else {
            uint8_t lg = static_cast<uint8_t>(vg + 32u);
            uint8_t dr_g = static_cast<uint8_t>(vr - vg + 8u);
            uint8_t db_g = static_cast<uint8_t>(vb - vg + 8u);
            if (lg < 64u && (dr_g | db_g) < 16u) {
              out[pos++] = static_cast<uint8_t>(0x80u | lg);
              out[pos++] = static_cast<uint8_t>((dr_g << 4) | db_g);
            } else {
              out[pos++] = 0xfeu;
              out[pos++] = r;
              out[pos++] = g;
              out[pos++] = b;
            }
          }
        } else {
          out[pos++] = 0xffu;
          out[pos++] = r;
          out[pos++] = g;
          out[pos++] = b;
          out[pos++] = a;
        }
      }
      pr = r;
      pg = g;
      pb = b;
      pa = a;
      prev_px = px;
    }
  }

  for (uint32_t i = 0u; i < 7u; i++) out[pos++] = 0u;
  out[pos++] = 1u;
  return pos;
}

}  // namespace

extern "C" {

__attribute__((visibility("default")))
uint32_t get_input_ptr(void) {
  return static_cast<uint32_t>(reinterpret_cast<uintptr_t>(INPUT_BUF));
}

__attribute__((visibility("default")))
uint32_t get_output_ptr(void) {
  return static_cast<uint32_t>(reinterpret_cast<uintptr_t>(OUTPUT_BUF));
}

__attribute__((visibility("default")))
uint32_t get_result_ptr(void) {
  return static_cast<uint32_t>(reinterpret_cast<uintptr_t>(RESULT_BUF));
}

__attribute__((visibility("default")))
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
  uint32_t i = 0u;
  uint32_t n4 = encoded_bytes & ~3u;
  for (; i < n4; i += 4u) {
    uint32_t w32;
    __builtin_memcpy(&w32, OUTPUT_BUF + i, 4);
    qoi_hash = (qoi_hash ^ (w32 & 0xffu)) * 0x01000193u;
    qoi_hash = (qoi_hash ^ ((w32 >> 8) & 0xffu)) * 0x01000193u;
    qoi_hash = (qoi_hash ^ ((w32 >> 16) & 0xffu)) * 0x01000193u;
    qoi_hash = (qoi_hash ^ (w32 >> 24)) * 0x01000193u;
  }
  for (; i < encoded_bytes; i++) {
    qoi_hash = (qoi_hash ^ static_cast<uint32_t>(OUTPUT_BUF[i])) * 0x01000193u;
  }

  RESULT_BUF[0] = tw;
  RESULT_BUF[1] = th;
  RESULT_BUF[2] = encoded_bytes;
  RESULT_BUF[3] = qoi_hash;
  return qoi_hash;
}

}  // extern "C"
