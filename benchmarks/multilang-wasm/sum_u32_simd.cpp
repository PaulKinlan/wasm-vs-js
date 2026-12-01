// sum_u32_simd.cpp - Track B SIMD128 variant of sum_u32.cpp (C++)
// Uses 8-way unrolled v128 (i32x4) vector accumulators (32 u32 / 128 B per iteration)
// to saturate SIMD load/add throughput while breaking loop-carried dependency chains.
// Modulo-2^32 unsigned integer addition is strictly associative and commutative:
// 0-bit deviation (bit-identical) to Track A scalar sum_u32 for all inputs and lengths.

#include <stdint.h>
#include <wasm_simd128.h>

extern "C" {

__attribute__((visibility("default")))
uint32_t sum_u32(const uint32_t* __restrict ptr, uint32_t len) {
  v128_t a0 = wasm_i32x4_splat(0);
  v128_t a1 = wasm_i32x4_splat(0);
  v128_t a2 = wasm_i32x4_splat(0);
  v128_t a3 = wasm_i32x4_splat(0);
  v128_t a4 = wasm_i32x4_splat(0);
  v128_t a5 = wasm_i32x4_splat(0);
  v128_t a6 = wasm_i32x4_splat(0);
  v128_t a7 = wasm_i32x4_splat(0);

  uint32_t i = 0;
  uint32_t limit32 = len & ~31u;
  for (; i < limit32; i += 32) {
    a0 = wasm_i32x4_add(a0, wasm_v128_load(ptr + i));
    a1 = wasm_i32x4_add(a1, wasm_v128_load(ptr + i + 4));
    a2 = wasm_i32x4_add(a2, wasm_v128_load(ptr + i + 8));
    a3 = wasm_i32x4_add(a3, wasm_v128_load(ptr + i + 12));
    a4 = wasm_i32x4_add(a4, wasm_v128_load(ptr + i + 16));
    a5 = wasm_i32x4_add(a5, wasm_v128_load(ptr + i + 20));
    a6 = wasm_i32x4_add(a6, wasm_v128_load(ptr + i + 24));
    a7 = wasm_i32x4_add(a7, wasm_v128_load(ptr + i + 28));
  }

  v128_t acc = wasm_i32x4_add(
      wasm_i32x4_add(wasm_i32x4_add(a0, a1), wasm_i32x4_add(a2, a3)),
      wasm_i32x4_add(wasm_i32x4_add(a4, a5), wasm_i32x4_add(a6, a7)));

  uint32_t limit4 = len & ~3u;
  for (; i < limit4; i += 4) {
    acc = wasm_i32x4_add(acc, wasm_v128_load(ptr + i));
  }

  v128_t shuf1 = wasm_i32x4_shuffle(acc, acc, 2, 3, 0, 1);
  v128_t sum2 = wasm_i32x4_add(acc, shuf1);
  uint32_t total = static_cast<uint32_t>(wasm_i32x4_extract_lane(sum2, 0)) +
                   static_cast<uint32_t>(wasm_i32x4_extract_lane(sum2, 1));

  for (; i < len; i++) {
    total += ptr[i];
  }
  return total;
}

}  // extern "C"
