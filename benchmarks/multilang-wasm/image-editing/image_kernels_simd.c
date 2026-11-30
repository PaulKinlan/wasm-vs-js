#include <stdint.h>
#include <wasm_simd128.h>

// Track B SIMD128 image-editing kernels (bit-identical to Track A image_kernels.c).
// Fixed page-0 ABI layout (bytes):
//   source RGBA = 0, output RGBA = 16384, visited mask / luma = 32768,
//   stack / horizontal u16 = 36864, nine u32 counters = 49152.

#define SRC 0u
#define OUT 16384u
#define MASK_LUMA 32768u
#define STACK_HORIZ 36864u
#define COUNTERS 49152u
#define FLOOD_THRESHOLD 12u
#define FLOOD_REPLACE_RGBA 0xbfe68b22u // (34, 139, 230, 191) LE

// Return base address 0 without exposing a compile-time NULL constant to LLVM.
static inline uint8_t *mem_zero(void) {
  uintptr_t p = 0;
  __asm__("" : "+r"(p));
  return (uint8_t *)p;
}

static inline void write_counters(
    uint8_t *base,
    uint32_t operations,
    uint32_t read_bytes,
    uint32_t write_bytes,
    uint32_t visited_pixels,
    uint32_t changed_pixels,
    uint32_t neighbor_tests,
    uint32_t stack_pushes,
    uint32_t stack_pops,
    uint32_t max_frontier) {
  uint32_t * __restrict ctr = (uint32_t *)(base + COUNTERS);
  ctr[0] = operations;
  ctr[1] = read_bytes;
  ctr[2] = write_bytes;
  ctr[3] = visited_pixels;
  ctr[4] = changed_pixels;
  ctr[5] = neighbor_tests;
  ctr[6] = stack_pushes;
  ctr[7] = stack_pops;
  ctr[8] = max_frontier;
}

__attribute__((export_name("flood_fill")))
void flood_fill(uint32_t width, uint32_t height, uint32_t seed_x, uint32_t seed_y) {
  uint8_t *base = mem_zero();
  const uint32_t * __restrict src32 = (const uint32_t *)(base + SRC);
  uint32_t * __restrict out32 = (uint32_t *)(base + OUT);
  uint8_t * __restrict mask = base + MASK_LUMA;
  uint32_t * __restrict stack = (uint32_t *)(base + STACK_HORIZ);

  const uint32_t seed_index = seed_y * width + seed_x;
  const uint32_t seed_px = src32[seed_index];

  if (seed_px == FLOOD_REPLACE_RGBA) {
    write_counters(base, 4u, 4u, 0u, 0u, 0u, 0u, 0u, 0u, 0u);
    return;
  }

  // Precompute saturating bounds [seed - 12, seed + 12] in u8x16 for branchless 4-channel check.
  const v128_t vseed = wasm_i32x4_splat((int32_t)seed_px);
  const v128_t vthresh = wasm_i8x16_splat((int8_t)FLOOD_THRESHOLD);
  const v128_t vhi = wasm_u8x16_add_sat(vseed, vthresh);
  const v128_t vlo = wasm_u8x16_sub_sat(vseed, vthresh);

  uint32_t stack_size = 1u;
  uint32_t max_frontier = 1u;
  uint32_t stack_pops = 0u;
  uint32_t changed_pixels = 0u;
  uint32_t neighbor_tests = 0u;

  mask[seed_index] = 1u;
  const uint32_t total = width * height;
  const uint32_t last_row = total - width;
  const uint32_t w_m1 = width - 1u;

  if ((width & w_m1) == 0u) {
    stack[0] = seed_index;
    while (stack_size != 0u) {
      const uint32_t index = stack[--stack_size];
      stack_pops += 1u;

      const v128_t vpx = wasm_v128_load32_zero(&src32[index]);
      const v128_t bad = wasm_v128_or(wasm_u8x16_sub_sat(vpx, vhi), wasm_u8x16_sub_sat(vlo, vpx));
      if (wasm_i32x4_extract_lane(bad, 0) == 0) {
        out32[index] = FLOOD_REPLACE_RGBA;
        changed_pixels += 1u;

        const uint32_t x = index & w_m1;
        if (index >= width && index < last_row && x > 0u && x < w_m1) {
          neighbor_tests += 4u;
          const uint32_t n0 = index - width;
          const uint32_t n1 = index + 1u;
          const uint32_t n2 = index + width;
          const uint32_t n3 = index - 1u;
          if (mask[n0] == 0u) { mask[n0] = 1u; stack[stack_size++] = n0; }
          if (mask[n1] == 0u) { mask[n1] = 1u; stack[stack_size++] = n1; }
          if (mask[n2] == 0u) { mask[n2] = 1u; stack[stack_size++] = n2; }
          if (mask[n3] == 0u) { mask[n3] = 1u; stack[stack_size++] = n3; }
        } else {
          if (index >= width) {
            neighbor_tests += 1u;
            const uint32_t n = index - width;
            if (mask[n] == 0u) { mask[n] = 1u; stack[stack_size++] = n; }
          }
          if (x < w_m1) {
            neighbor_tests += 1u;
            const uint32_t n = index + 1u;
            if (mask[n] == 0u) { mask[n] = 1u; stack[stack_size++] = n; }
          }
          if (index < last_row) {
            neighbor_tests += 1u;
            const uint32_t n = index + width;
            if (mask[n] == 0u) { mask[n] = 1u; stack[stack_size++] = n; }
          }
          if (x > 0u) {
            neighbor_tests += 1u;
            const uint32_t n = index - 1u;
            if (mask[n] == 0u) { mask[n] = 1u; stack[stack_size++] = n; }
          }
        }
        if (stack_size > max_frontier) max_frontier = stack_size;
      }
    }
  } else {
    stack[0] = (seed_index << 16) | seed_x;
    while (stack_size != 0u) {
      const uint32_t packed = stack[--stack_size];
      const uint32_t index = packed >> 16;
      const uint32_t x = packed & 0xffffu;
      stack_pops += 1u;

      const v128_t vpx = wasm_v128_load32_zero(&src32[index]);
      const v128_t bad = wasm_v128_or(wasm_u8x16_sub_sat(vpx, vhi), wasm_u8x16_sub_sat(vlo, vpx));
      if (wasm_i32x4_extract_lane(bad, 0) == 0) {
        out32[index] = FLOOD_REPLACE_RGBA;
        changed_pixels += 1u;

        if (index >= width) {
          neighbor_tests += 1u;
          const uint32_t n = index - width;
          if (mask[n] == 0u) { mask[n] = 1u; stack[stack_size++] = (n << 16) | x; }
        }
        if (x < w_m1) {
          neighbor_tests += 1u;
          const uint32_t n = index + 1u;
          if (mask[n] == 0u) { mask[n] = 1u; stack[stack_size++] = (n << 16) | (x + 1u); }
        }
        if (index < last_row) {
          neighbor_tests += 1u;
          const uint32_t n = index + width;
          if (mask[n] == 0u) { mask[n] = 1u; stack[stack_size++] = (n << 16) | x; }
        }
        if (x > 0u) {
          neighbor_tests += 1u;
          const uint32_t n = index - 1u;
          if (mask[n] == 0u) { mask[n] = 1u; stack[stack_size++] = (n << 16) | (x - 1u); }
        }
        if (stack_size > max_frontier) max_frontier = stack_size;
      }
    }
  }

  const uint32_t stack_pushes = stack_pops;
  const uint32_t operations = 4u + stack_pops * 8u + neighbor_tests;
  const uint32_t read_bytes = 4u + stack_pops * 8u + neighbor_tests;
  const uint32_t write_bytes = stack_pushes * 5u + changed_pixels * 4u;
  write_counters(
      base,
      operations,
      read_bytes,
      write_bytes,
      stack_pops,
      changed_pixels,
      neighbor_tests,
      stack_pushes,
      stack_pops,
      max_frontier);
}

__attribute__((export_name("luma_gaussian_pipeline")))
void luma_gaussian_pipeline(uint32_t width, uint32_t height) {
  uint8_t *base = mem_zero();
  const uint8_t * __restrict src = base + SRC;
  uint8_t * __restrict out = base + OUT;
  uint8_t * __restrict luma = base + MASK_LUMA;
  uint16_t * __restrict horiz = (uint16_t *)(base + STACK_HORIZ);

  const uint32_t pixels = width * height;

  // Pass 1: Integer luma (77*R + 150*G + 29*B + 128) >> 8 — 16 pixels/iter in SIMD128.
  const v128_t k77 = wasm_i16x8_splat(77);
  const v128_t k150 = wasm_i16x8_splat(150);
  const v128_t k29 = wasm_i16x8_splat(29);
  const v128_t k128 = wasm_i16x8_splat(128);

  uint32_t i = 0u;
  for (; i + 16u <= pixels; i += 16u) {
    const uint8_t *p = src + i * 4u;
    const v128_t p0 = wasm_v128_load(p);
    const v128_t p1 = wasm_v128_load(p + 16);
    const v128_t p2 = wasm_v128_load(p + 32);
    const v128_t p3 = wasm_v128_load(p + 48);

    const v128_t rg0 = wasm_i8x16_shuffle(p0, p1, 0,4,8,12, 16,20,24,28, 1,5,9,13, 17,21,25,29);
    const v128_t b0  = wasm_i8x16_shuffle(p0, p1, 2,6,10,14, 18,22,26,30, 0,0,0,0, 0,0,0,0);
    const v128_t s0 = wasm_i16x8_add(
        wasm_i16x8_add(
            wasm_i16x8_mul(wasm_u16x8_extend_low_u8x16(rg0), k77),
            wasm_i16x8_mul(wasm_u16x8_extend_high_u8x16(rg0), k150)),
        wasm_i16x8_add(
            wasm_i16x8_mul(wasm_u16x8_extend_low_u8x16(b0), k29),
            k128));
    const v128_t l0 = wasm_u16x8_shr(s0, 8);

    const v128_t rg1 = wasm_i8x16_shuffle(p2, p3, 0,4,8,12, 16,20,24,28, 1,5,9,13, 17,21,25,29);
    const v128_t b1  = wasm_i8x16_shuffle(p2, p3, 2,6,10,14, 18,22,26,30, 0,0,0,0, 0,0,0,0);
    const v128_t s1 = wasm_i16x8_add(
        wasm_i16x8_add(
            wasm_i16x8_mul(wasm_u16x8_extend_low_u8x16(rg1), k77),
            wasm_i16x8_mul(wasm_u16x8_extend_high_u8x16(rg1), k150)),
        wasm_i16x8_add(
            wasm_i16x8_mul(wasm_u16x8_extend_low_u8x16(b1), k29),
            k128));
    const v128_t l1 = wasm_u16x8_shr(s1, 8);

    wasm_v128_store(luma + i, wasm_u8x16_narrow_i16x8(l0, l1));
  }
  for (; i < pixels; i += 1u) {
    const uint32_t o = i * 4u;
    luma[i] = (uint8_t)((77u * src[o] + 150u * src[o + 1u] + 29u * src[o + 2u] + 128u) >> 8);
  }

  // Pass 2: Horizontal [1, 2, 1] per row — aligned 8-pixel SIMD128 across entire row.
  for (uint32_t y = 0u; y < height; y += 1u) {
    const uint8_t * __restrict lrow = luma + y * width;
    uint16_t * __restrict hrow = horiz + y * width;
    if (width >= 9u) {
      const v128_t m0 = wasm_u16x8_load8x8(lrow);
      const v128_t l0 = wasm_i16x8_shuffle(m0, m0, 0, 0, 1, 2, 3, 4, 5, 6);
      const v128_t r0 = wasm_u16x8_load8x8(lrow + 1u);
      wasm_v128_store(hrow, wasm_i16x8_add(wasm_i16x8_add(l0, r0), wasm_i16x8_shl(m0, 1)));

      uint32_t x = 8u;
      for (; x + 8u < width; x += 8u) {
        const v128_t vL = wasm_u16x8_load8x8(lrow + x - 1u);
        const v128_t vM = wasm_u16x8_load8x8(lrow + x);
        const v128_t vR = wasm_u16x8_load8x8(lrow + x + 1u);
        wasm_v128_store(hrow + x, wasm_i16x8_add(wasm_i16x8_add(vL, vR), wasm_i16x8_shl(vM, 1)));
      }
      const uint32_t tail = width - 8u;
      const v128_t vLt = wasm_u16x8_load8x8(lrow + tail - 1u);
      const v128_t vMt = wasm_u16x8_load8x8(lrow + tail);
      const v128_t vRt = wasm_i16x8_shuffle(vMt, vMt, 1, 2, 3, 4, 5, 6, 7, 7);
      wasm_v128_store(hrow + tail, wasm_i16x8_add(wasm_i16x8_add(vLt, vRt), wasm_i16x8_shl(vMt, 1)));
    } else if (width == 1u) {
      hrow[0] = (uint16_t)(4u * lrow[0]);
    } else {
      hrow[0] = (uint16_t)(3u * lrow[0] + lrow[1]);
      for (uint32_t x = 1u; x + 1u < width; x += 1u) {
        hrow[x] = (uint16_t)(lrow[x - 1u] + 2u * lrow[x] + lrow[x + 1u]);
      }
      hrow[width - 1u] = (uint16_t)(lrow[width - 2u] + 3u * lrow[width - 1u]);
    }
  }

  // Pass 3: Vertical [1, 2, 1] + RGBA pack — 8 pixels/iter in u16x8 SIMD128 + i8x16_shuffle.
  const v128_t k8 = wasm_i16x8_splat(8);
  for (uint32_t y = 0u; y < height; y += 1u) {
    const uint32_t ty = y == 0u ? 0u : y - 1u;
    const uint32_t by = y + 1u >= height ? y : y + 1u;
    const uint16_t * __restrict trow = horiz + ty * width;
    const uint16_t * __restrict mrow = horiz + y * width;
    const uint16_t * __restrict brow = horiz + by * width;
    const uint8_t * __restrict srow = src + y * width * 4u;
    uint8_t * __restrict orow = out + y * width * 4u;

    uint32_t x = 0u;
    for (; x + 8u <= width; x += 8u) {
      const v128_t vT = wasm_v128_load(trow + x);
      const v128_t vM = wasm_v128_load(mrow + x);
      const v128_t vB = wasm_v128_load(brow + x);
      const v128_t val = wasm_u16x8_shr(
          wasm_i16x8_add(wasm_i16x8_add(vT, vB), wasm_i16x8_add(wasm_i16x8_shl(vM, 1), k8)),
          4);
      const v128_t s0 = wasm_v128_load(srow + x * 4u);
      const v128_t s1 = wasm_v128_load(srow + x * 4u + 16u);
      const v128_t o0 = wasm_i8x16_shuffle(val, s0, 0,0,0,19, 2,2,2,23, 4,4,4,27, 6,6,6,31);
      const v128_t o1 = wasm_i8x16_shuffle(val, s1, 8,8,8,19, 10,10,10,23, 12,12,12,27, 14,14,14,31);
      wasm_v128_store(orow + x * 4u, o0);
      wasm_v128_store(orow + x * 4u + 16u, o1);
    }
    for (; x < width; x += 1u) {
      const uint8_t v = (uint8_t)((trow[x] + 2u * mrow[x] + brow[x] + 8u) >> 4);
      const uint32_t o = x * 4u;
      orow[o] = v;
      orow[o + 1u] = v;
      orow[o + 2u] = v;
      orow[o + 3u] = srow[o + 3u];
    }
  }

  write_counters(base, pixels * 19u, pixels * 13u, pixels * 7u, pixels, 0u, 0u, 0u, 0u, 0u);
}
