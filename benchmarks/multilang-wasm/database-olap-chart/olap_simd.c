#include <stdint.h>
#include <wasm_simd128.h>

// Track B SIMD128 database-olap-chart kernel — bit-identical to Track A C & JS oracle
// across all 560 output words and all 9 telemetry counters (including exact sortComparisons).
// - SIMD128 i8x16.swizzle + u32x4.ge 4-row-at-a-time predicate evaluation with fast skip
//   (mask==0) and vectorized 4-row emit (mask==0xf) paths.
// - Packs (sort_key ^ desc_mask, row_id) into contiguous u64 keys during scan, eliminating
//   random indirect key gathers in stable merge sort.
// - 4-block-interleaved branchless i64.select ping-pong bottom-up merge sort (4x ILP hides
//   load->compare->index latency, zero mispredictions, zero per-pass copy-back, exact batched
//   comparison count).

#define ROWS 10000u
#define QUERIES 5u
#define CATEGORIES 16u
#define TOP 8u
#define ROW_WORDS 6u
#define QUERY_WORDS 6u
#define HEADER 8u
#define OUT_PER_QUERY 112u
#define OUTPUT_WORDS (QUERIES * OUT_PER_QUERY)
#define MAGIC 0x50414c4fu

static uint32_t input_words[HEADER + ROWS * ROW_WORDS + QUERIES * QUERY_WORDS] __attribute__((aligned(16)));
static uint32_t result_words[OUTPUT_WORDS] __attribute__((aligned(16)));
static uint64_t pairs_a[ROWS] __attribute__((aligned(16)));
static uint64_t pairs_b[ROWS] __attribute__((aligned(16)));
static uint32_t counters[9];

__attribute__((visibility("default"))) uint32_t *input_ptr(void) { return input_words; }
__attribute__((visibility("default"))) uint32_t *result_ptr(void) { return result_words; }
__attribute__((visibility("default"))) uint32_t counter(uint32_t index) { return index < 9u ? counters[index] : 0u; }

static inline void copy_u64(uint64_t *__restrict dst, const uint64_t *__restrict src, uint32_t count) {
  uint32_t k = 0u;
  for (; k + 2u <= count; k += 2u) wasm_v128_store(dst + k, wasm_v128_load(src + k));
  if (k < count) dst[k] = src[k];
}

static uint64_t *stable_sort_u64(uint32_t length, uint32_t *__restrict comps_out) {
  uint64_t *src = pairs_a;
  uint64_t *dst = pairs_b;
  uint32_t comps = 0u;

  if (length <= 1u) {
    *comps_out = 0u;
    return src;
  }

  // Specialized width = 1 pass: 2-pair unrolled branchless compare-swap.
  {
    uint32_t i = 0u;
    for (; i + 4u <= length; i += 4u) {
      uint64_t a0 = src[i], b0 = src[i + 1u];
      uint64_t a1 = src[i + 2u], b1 = src[i + 3u];
      uint32_t lt0 = (uint32_t)(a0 < b0);
      uint32_t lt1 = (uint32_t)(a1 < b1);
      dst[i] = lt0 ? a0 : b0;
      dst[i + 1u] = lt0 ? b0 : a0;
      dst[i + 2u] = lt1 ? a1 : b1;
      dst[i + 3u] = lt1 ? b1 : a1;
    }
    for (; i + 2u <= length; i += 2u) {
      uint64_t a = src[i], b = src[i + 1u];
      uint32_t lt = (uint32_t)(a < b);
      dst[i] = lt ? a : b;
      dst[i + 1u] = lt ? b : a;
    }
    comps += (length >> 1u);
    if (i < length) dst[i] = src[i];
    uint64_t *tmp = src; src = dst; dst = tmp;
  }

  for (uint32_t width = 2u; width < length; width <<= 1u) {
    const uint32_t step = width << 1u;
    uint32_t left = 0u;

    // 4-block-interleaved branchless merge: 4x ILP hides load->compare->index latency.
    for (; left + step * 4u <= length; left += step * 4u) {
      uint32_t l0 = left, l1 = left + step, l2 = left + step * 2u, l3 = left + step * 3u;
      uint32_t i0 = l0, m0 = l0 + width, j0 = m0, r0 = l0 + step, o0 = l0;
      uint32_t i1 = l1, m1 = l1 + width, j1 = m1, r1 = l1 + step, o1 = l1;
      uint32_t i2 = l2, m2 = l2 + width, j2 = m2, r2 = l2 + step, o2 = l2;
      uint32_t i3 = l3, m3 = l3 + width, j3 = m3, r3 = l3 + step, o3 = l3;
      while (i0 < m0 && j0 < r0 && i1 < m1 && j1 < r1 && i2 < m2 && j2 < r2 && i3 < m3 && j3 < r3) {
        uint64_t a0 = src[i0], b0 = src[j0], a1 = src[i1], b1 = src[j1];
        uint64_t a2 = src[i2], b2 = src[j2], a3 = src[i3], b3 = src[j3];
        uint32_t t0 = (uint32_t)(a0 < b0), t1 = (uint32_t)(a1 < b1);
        uint32_t t2 = (uint32_t)(a2 < b2), t3 = (uint32_t)(a3 < b3);
        dst[o0++] = t0 ? a0 : b0; i0 += t0; j0 += (t0 ^ 1u);
        dst[o1++] = t1 ? a1 : b1; i1 += t1; j1 += (t1 ^ 1u);
        dst[o2++] = t2 ? a2 : b2; i2 += t2; j2 += (t2 ^ 1u);
        dst[o3++] = t3 ? a3 : b3; i3 += t3; j3 += (t3 ^ 1u);
      }
      while (i0 < m0 && j0 < r0) { uint64_t a = src[i0], b = src[j0]; uint32_t t = (uint32_t)(a < b); dst[o0++] = t ? a : b; i0 += t; j0 += (t ^ 1u); }
      while (i1 < m1 && j1 < r1) { uint64_t a = src[i1], b = src[j1]; uint32_t t = (uint32_t)(a < b); dst[o1++] = t ? a : b; i1 += t; j1 += (t ^ 1u); }
      while (i2 < m2 && j2 < r2) { uint64_t a = src[i2], b = src[j2]; uint32_t t = (uint32_t)(a < b); dst[o2++] = t ? a : b; i2 += t; j2 += (t ^ 1u); }
      while (i3 < m3 && j3 < r3) { uint64_t a = src[i3], b = src[j3]; uint32_t t = (uint32_t)(a < b); dst[o3++] = t ? a : b; i3 += t; j3 += (t ^ 1u); }
      comps += (o0 - l0) + (o1 - l1) + (o2 - l2) + (o3 - l3);
      if (i0 < m0) copy_u64(dst + o0, src + i0, m0 - i0); else if (j0 < r0) copy_u64(dst + o0, src + j0, r0 - j0);
      if (i1 < m1) copy_u64(dst + o1, src + i1, m1 - i1); else if (j1 < r1) copy_u64(dst + o1, src + j1, r1 - j1);
      if (i2 < m2) copy_u64(dst + o2, src + i2, m2 - i2); else if (j2 < r2) copy_u64(dst + o2, src + j2, r2 - j2);
      if (i3 < m3) copy_u64(dst + o3, src + i3, m3 - i3); else if (j3 < r3) copy_u64(dst + o3, src + j3, r3 - j3);
    }

    // 2-block-interleaved branchless merge tail.
    for (; left + step * 2u <= length; left += step * 2u) {
      uint32_t i0 = left, mid0 = left + width, j0 = mid0, right0 = left + step, out0 = left;
      uint32_t left1 = left + step;
      uint32_t i1 = left1, mid1 = left1 + width, j1 = mid1, right1 = left1 + step, out1 = left1;
      while (i0 < mid0 && j0 < right0 && i1 < mid1 && j1 < right1) {
        uint64_t a0 = src[i0], b0 = src[j0], a1 = src[i1], b1 = src[j1];
        uint32_t t0 = (uint32_t)(a0 < b0), t1 = (uint32_t)(a1 < b1);
        dst[out0++] = t0 ? a0 : b0; i0 += t0; j0 += (t0 ^ 1u);
        dst[out1++] = t1 ? a1 : b1; i1 += t1; j1 += (t1 ^ 1u);
      }
      while (i0 < mid0 && j0 < right0) { uint64_t a = src[i0], b = src[j0]; uint32_t t = (uint32_t)(a < b); dst[out0++] = t ? a : b; i0 += t; j0 += (t ^ 1u); }
      while (i1 < mid1 && j1 < right1) { uint64_t a = src[i1], b = src[j1]; uint32_t t = (uint32_t)(a < b); dst[out1++] = t ? a : b; i1 += t; j1 += (t ^ 1u); }
      comps += (out0 - left) + (out1 - left1);
      if (i0 < mid0) copy_u64(dst + out0, src + i0, mid0 - i0); else if (j0 < right0) copy_u64(dst + out0, src + j0, right0 - j0);
      if (i1 < mid1) copy_u64(dst + out1, src + i1, mid1 - i1); else if (j1 < right1) copy_u64(dst + out1, src + j1, right1 - j1);
    }

    for (; left < length; left += step) {
      uint32_t mid = left + width;
      if (mid >= length) {
        copy_u64(dst + left, src + left, length - left);
        break;
      }
      uint32_t right = left + step;
      if (right > length) right = length;
      uint32_t i = left, j = mid, out = left;
      while (i < mid && j < right) {
        uint64_t a = src[i], b = src[j];
        uint32_t take_a = (uint32_t)(a < b);
        dst[out++] = take_a ? a : b;
        i += take_a;
        j += (take_a ^ 1u);
      }
      comps += (out - left);
      if (i < mid) copy_u64(dst + out, src + i, mid - i);
      else if (j < right) copy_u64(dst + out, src + j, right - j);
    }
    uint64_t *tmp = src; src = dst; dst = tmp;
  }

  *comps_out = comps;
  return src;
}

__attribute__((visibility("default")))
uint32_t run(uint32_t byte_length) {
  const uint32_t expected = (HEADER + ROWS * ROW_WORDS + QUERIES * QUERY_WORDS) * 4u;
  if (byte_length != expected || input_words[0] != MAGIC || input_words[1] != 1u ||
      input_words[2] != ROWS || input_words[3] != QUERIES ||
      input_words[4] != CATEGORIES || input_words[5] != TOP ||
      input_words[6] != ROW_WORDS || input_words[7] != QUERY_WORDS) return 0u;

  counters[0] = QUERIES;
  counters[1] = 0u; counters[2] = 0u; counters[3] = 0u; counters[4] = 0u; counters[5] = 0u;
  counters[6] = QUERIES * CATEGORIES;
  counters[7] = QUERIES * TOP;
  counters[8] = OUTPUT_WORDS;

  const uint32_t *__restrict col_region = input_words + HEADER + 1u * ROWS;
  const uint32_t *__restrict col_category = input_words + HEADER + 2u * ROWS;
  const uint32_t *__restrict col_units = input_words + HEADER + 4u * ROWS;
  const uint32_t *__restrict col_revenue = input_words + HEADER + 5u * ROWS;
  const uint32_t query_start = HEADER + ROWS * ROW_WORDS;

  for (uint32_t q = 0u; q < QUERIES; q++) {
    uint32_t qp = query_start + q * QUERY_WORDS;
    uint32_t region_mask = input_words[qp];
    uint32_t category_mask = input_words[qp + 1u];
    uint32_t min_units = input_words[qp + 2u];
    uint32_t descending = input_words[qp + 3u];
    uint32_t sort_column = input_words[qp + 4u];
    uint32_t revision = input_words[qp + 5u];

    uint32_t count[CATEGORIES];
    uint64_t units[CATEGORIES];
    uint64_t revenue[CATEGORIES];
    for (uint32_t b = 0u; b < CATEGORIES; b++) { count[b] = 0u; units[b] = 0u; revenue[b] = 0u; }

    uint8_t reg_lut_arr[16];
    uint8_t cat_lut_arr[16];
    for (uint32_t b = 0u; b < 16u; b++) {
      reg_lut_arr[b] = (b < 8u && ((region_mask >> b) & 1u)) ? 0xffu : 0u;
      cat_lut_arr[b] = ((category_mask >> b) & 1u) ? 0xffu : 0u;
    }
    const v128_t reg_lut = wasm_v128_load(reg_lut_arr);
    const v128_t cat_lut = wasm_v128_load(cat_lut_arr);
    const v128_t v_min_units = wasm_i32x4_splat((int32_t)min_units);
    const uint32_t desc_xor = descending ? 0xffffffffu : 0u;
    const v128_t v_desc_xor = wasm_i32x4_splat((int32_t)desc_xor);
    const uint32_t *__restrict col_key = (sort_column == 0u) ? col_revenue : col_units;

    uint32_t matched = 0u;
    uint32_t filter_digest = 0x811c9dc5u;
    v128_t v_row = wasm_i32x4_const(0, 1, 2, 3);
    const v128_t v_four = wasm_i32x4_const_splat(4);

    for (uint32_t row = 0u; row < ROWS; row += 4u, v_row = wasm_i32x4_add(v_row, v_four)) {
      v128_t v_reg = wasm_v128_load(col_region + row);
      v128_t v_cat = wasm_v128_load(col_category + row);
      v128_t v_amt = wasm_v128_load(col_units + row);

      v128_t m_rc = wasm_v128_and(wasm_i8x16_swizzle(reg_lut, v_reg), wasm_i8x16_swizzle(cat_lut, v_cat));
      v128_t m_all = wasm_v128_and(wasm_i32x4_shl(m_rc, 24), wasm_u32x4_ge(v_amt, v_min_units));
      uint32_t mask = (uint32_t)wasm_i32x4_bitmask(m_all);
      if (mask == 0u) continue;

      if (mask == 0xfu) {
        v128_t v_k = wasm_v128_xor(wasm_v128_load(col_key + row), v_desc_xor);
        wasm_v128_store(pairs_a + matched, wasm_i32x4_shuffle(v_row, v_k, 0, 4, 1, 5));
        wasm_v128_store(pairs_a + matched + 2u, wasm_i32x4_shuffle(v_row, v_k, 2, 6, 3, 7));
        matched += 4u;
        filter_digest = (filter_digest ^ (row + 0u)) * 0x01000193u;
        filter_digest = (filter_digest ^ (row + 1u)) * 0x01000193u;
        filter_digest = (filter_digest ^ (row + 2u)) * 0x01000193u;
        filter_digest = (filter_digest ^ (row + 3u)) * 0x01000193u;
        uint32_t c0 = col_category[row + 0u], c1 = col_category[row + 1u];
        uint32_t c2 = col_category[row + 2u], c3 = col_category[row + 3u];
        count[c0]++; units[c0] += col_units[row + 0u]; revenue[c0] += col_revenue[row + 0u];
        count[c1]++; units[c1] += col_units[row + 1u]; revenue[c1] += col_revenue[row + 1u];
        count[c2]++; units[c2] += col_units[row + 2u]; revenue[c2] += col_revenue[row + 2u];
        count[c3]++; units[c3] += col_units[row + 3u]; revenue[c3] += col_revenue[row + 3u];
        continue;
      }

      do {
        uint32_t lane = (uint32_t)__builtin_ctz(mask);
        mask &= mask - 1u;
        uint32_t r = row + lane;
        uint32_t cat = col_category[r];
        uint32_t amt = col_units[r];
        uint32_t rev = col_revenue[r];
        uint32_t key = col_key[r] ^ desc_xor;
        pairs_a[matched++] = ((uint64_t)key << 32u) | (uint64_t)r;
        filter_digest = (filter_digest ^ r) * 0x01000193u;
        count[cat]++;
        units[cat] += amt;
        revenue[cat] += rev;
      } while (mask != 0u);
    }

    uint32_t comps = 0u;
    uint64_t *sorted = stable_sort_u64(matched, &comps);

    counters[1] += ROWS;
    counters[2] += ROWS * 3u;
    counters[3] += matched;
    counters[4] += comps;
    counters[5] += matched;

    uint32_t out = q * OUT_PER_QUERY;
    result_words[out++] = q;
    result_words[out++] = matched;
    result_words[out++] = sort_column;
    result_words[out++] = descending;
    result_words[out++] = filter_digest;
    result_words[out++] = TOP;
    result_words[out++] = CATEGORIES;
    result_words[out++] = revision;
    for (uint32_t i = 0u; i < TOP; i++) {
      uint32_t row = (uint32_t)sorted[i];
      result_words[out++] = row;
      result_words[out++] = col_units[row];
      result_words[out++] = col_revenue[row];
    }
    for (uint32_t b = 0u; b < CATEGORIES; b++) {
      result_words[out++] = count[b];
      result_words[out++] = (uint32_t)units[b];
      result_words[out++] = (uint32_t)(units[b] >> 32u);
      result_words[out++] = (uint32_t)revenue[b];
      result_words[out++] = (uint32_t)(revenue[b] >> 32u);
    }
  }
  return OUTPUT_WORDS;
}
