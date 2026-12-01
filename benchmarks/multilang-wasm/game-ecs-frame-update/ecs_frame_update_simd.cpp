#include <stddef.h>
#include <stdint.h>
#include <wasm_simd128.h>

// Track B C++ SIMD128 + 2-word/row sparse bitset broadphase ECS frame update kernel
// (bit-identical to Track A ecs_frame_update.cpp across all digests, counters, and state words).
// Exact ABI: exports memory (16 MiB), input_ptr, result_ptr, run.

namespace {

constexpr uint32_t MAX_ENTITIES = 10000u;
constexpr uint32_t MAX_FRAMES = 1000u;
constexpr uint32_t INPUT_CAPACITY = 82000u;
constexpr uint32_t GRID_WIDTH = 128u;
constexpr uint32_t GRID_CELLS = 16384u;
constexpr uint32_t CELL_SHIFT = 9u;
constexpr uint32_t CHECKPOINT_INTERVAL = 100u;
constexpr uint32_t RESULT_STATE_OFFSET = 128u;
constexpr uint32_t RESULT_WORDS = RESULT_STATE_OFFSET + MAX_ENTITIES * 6u;
constexpr uint32_t ECS_MAGIC = 0x31435345u;
constexpr uint32_t PRIME = 16777619u;

uint8_t input_bytes[INPUT_CAPACITY];
uint32_t result_words[RESULT_WORDS];
uint16_t xs[MAX_ENTITIES], ys[MAX_ENTITIES];
int8_t vxs[MAX_ENTITIES], vys[MAX_ENTITIES];
uint8_t animations[MAX_ENTITIES], radii[MAX_ENTITIES];
int16_t heads[GRID_CELLS], next_entity[MAX_ENTITIES];
uint64_t occ_bits[GRID_CELLS / 64u];

inline uint32_t read32(uint32_t at) {
  uint32_t v;
  __builtin_memcpy(&v, input_bytes + at, 4);
  return v;
}

inline uint32_t mix(uint32_t hash, uint32_t value) { return (hash ^ value) * PRIME; }

inline int8_t clamp_velocity(int32_t value) {
  if (value < -16) return -16;
  if (value > 16) return 16;
  return static_cast<int8_t>(value);
}

inline int32_t control_delta(uint32_t bits) { return bits == 3u ? 0 : static_cast<int32_t>(bits) - 1; }

inline uint32_t canonical_state(uint32_t entities, int write_state) {
  uint32_t digest = 0x7f4a7c15u;
  const uint16_t* __restrict px = xs;
  const uint16_t* __restrict py = ys;
  const int8_t* __restrict pvx = vxs;
  const int8_t* __restrict pvy = vys;
  const uint8_t* __restrict pan = animations;
  const uint8_t* __restrict prd = radii;
  if (write_state) {
    uint32_t* __restrict dst = result_words + RESULT_STATE_OFFSET;
    for (uint32_t e = 0u; e < entities; e++) {
      const uint32_t v0 = px[e], v1 = py[e], v2 = static_cast<uint8_t>(pvx[e]), v3 = static_cast<uint8_t>(pvy[e]), v4 = pan[e], v5 = prd[e];
      digest = mix(digest, e);
      digest = mix(digest, v0); dst[0] = v0;
      digest = mix(digest, v1); dst[1] = v1;
      digest = mix(digest, v2); dst[2] = v2;
      digest = mix(digest, v3); dst[3] = v3;
      digest = mix(digest, v4); dst[4] = v4;
      digest = mix(digest, v5); dst[5] = v5;
      dst += 6;
    }
  } else {
    for (uint32_t e = 0u; e < entities; e++) {
      digest = mix(digest, e);
      digest = mix(digest, px[e]);
      digest = mix(digest, py[e]);
      digest = mix(digest, static_cast<uint8_t>(pvx[e]));
      digest = mix(digest, static_cast<uint8_t>(pvy[e]));
      digest = mix(digest, pan[e]);
      digest = mix(digest, prd[e]);
    }
  }
  return digest;
}

inline void insert_cell(uint32_t e, uint32_t cell) {
  const int16_t prev = heads[cell];
  if (prev < 0) occ_bits[cell >> 6] |= 1ULL << (cell & 63u);
  next_entity[e] = prev;
  heads[cell] = static_cast<int16_t>(e);
}

inline void process_cross_cells(
    int16_t left_head, int16_t right_head,
    uint32_t* pair_tests, uint32_t* collisions, uint32_t* state_mutations) {
  for (int32_t left = left_head; left >= 0; left = next_entity[static_cast<uint32_t>(left)]) {
    const uint32_t lu = static_cast<uint32_t>(left);
    const int32_t lx = static_cast<int32_t>(xs[lu]), ly = static_cast<int32_t>(ys[lu]), lr = static_cast<int32_t>(radii[lu]);
    for (int32_t right = right_head; right >= 0; right = next_entity[static_cast<uint32_t>(right)]) {
      (*pair_tests)++;
      const uint32_t ru = static_cast<uint32_t>(right);
      const int32_t reach = lr + static_cast<int32_t>(radii[ru]);
      const uint32_t span = static_cast<uint32_t>(reach << 1);
      if (static_cast<uint32_t>(lx - static_cast<int32_t>(xs[ru]) + reach) <= span &&
          static_cast<uint32_t>(ly - static_cast<int32_t>(ys[ru]) + reach) <= span) {
        const int8_t lvx = vxs[lu], lvy = vys[lu];
        vxs[lu] = vxs[ru]; vys[lu] = vys[ru];
        vxs[ru] = lvx;     vys[ru] = lvy;
        (*collisions)++;
        *state_mutations += 4u;
      }
    }
  }
}

inline void process_same_cell(
    int16_t head_c,
    uint32_t* pair_tests, uint32_t* collisions, uint32_t* state_mutations) {
  int32_t left = head_c;
  int32_t first_next = next_entity[static_cast<uint32_t>(left)];
  if (first_next < 0) return;
  for (; left >= 0; left = next_entity[static_cast<uint32_t>(left)]) {
    const uint32_t lu = static_cast<uint32_t>(left);
    const int32_t lx = static_cast<int32_t>(xs[lu]), ly = static_cast<int32_t>(ys[lu]), lr = static_cast<int32_t>(radii[lu]);
    for (int32_t right = next_entity[lu]; right >= 0; right = next_entity[static_cast<uint32_t>(right)]) {
      (*pair_tests)++;
      const uint32_t ru = static_cast<uint32_t>(right);
      const int32_t reach = lr + static_cast<int32_t>(radii[ru]);
      const uint32_t span = static_cast<uint32_t>(reach << 1);
      if (static_cast<uint32_t>(lx - static_cast<int32_t>(xs[ru]) + reach) <= span &&
          static_cast<uint32_t>(ly - static_cast<int32_t>(ys[ru]) + reach) <= span) {
        const int8_t lvx = vxs[lu], lvy = vys[lu];
        vxs[lu] = vxs[ru]; vys[lu] = vys[ru];
        vxs[ru] = lvx;     vys[ru] = lvy;
        (*collisions)++;
        *state_mutations += 4u;
      }
    }
  }
}

}  // namespace

extern "C" {

__attribute__((visibility("default"), export_name("input_ptr")))
uint32_t input_ptr(void) { return static_cast<uint32_t>(reinterpret_cast<uintptr_t>(input_bytes)); }

__attribute__((visibility("default"), export_name("result_ptr")))
uint32_t result_ptr(void) { return static_cast<uint32_t>(reinterpret_cast<uintptr_t>(result_words)); }

__attribute__((visibility("default"), export_name("run")))
int32_t run(uint32_t length) {
  if (length < 16u || length > INPUT_CAPACITY || read32(0) != ECS_MAGIC) return 1;
  const uint32_t entities = read32(4), frames = read32(8);
  if (entities < 2u || entities > MAX_ENTITIES || frames < 1u || frames > MAX_FRAMES) return 2;
  if (length != 16u + entities * 8u + frames) return 3;

  __builtin_memset(result_words, 0, sizeof(result_words));
  __builtin_memset(occ_bits, 0, sizeof(occ_bits));
  const v128_t vneg1 = wasm_i16x8_splat(-1);
  for (uint32_t c = 0u; c < GRID_CELLS; c += 8u) wasm_v128_store(heads + c, vneg1);

  uint32_t offset = 16u;
  for (uint32_t e = 0u; e < entities; e++) {
    xs[e] = static_cast<uint16_t>(static_cast<uint32_t>(input_bytes[offset]) | (static_cast<uint32_t>(input_bytes[offset + 1u]) << 8));
    ys[e] = static_cast<uint16_t>(static_cast<uint32_t>(input_bytes[offset + 2u]) | (static_cast<uint32_t>(input_bytes[offset + 3u]) << 8));
    vxs[e] = static_cast<int8_t>(input_bytes[offset + 4u]);
    vys[e] = static_cast<int8_t>(input_bytes[offset + 5u]);
    animations[e] = input_bytes[offset + 6u];
    radii[e] = input_bytes[offset + 7u];
    offset += 8u;
  }

  const uint32_t trace_offset = 16u + entities * 8u;
  uint32_t control_mutations = 0u;
  uint32_t pair_tests = 0u, collisions = 0u, state_mutations = 0u;
  uint32_t checkpoint_count = 0u, checkpoint_digest = 0x5f356495u;

  const v128_t v65535 = wasm_i32x4_splat(65535);
  const v128_t vmask3 = wasm_i8x16_splat(3);

  for (uint32_t frame = 0u; frame < frames; frame++) {
    const uint32_t control = input_bytes[trace_offset + frame];
    const uint32_t selected_remainder = frame % 257u;
    const int32_t control_x = control_delta(control & 3u);
    const int32_t control_y = control_delta((control >> 2) & 3u);

    for (uint32_t e = selected_remainder; e < entities; e += 257u) {
      vxs[e] = clamp_velocity(static_cast<int32_t>(vxs[e]) + control_x);
      vys[e] = clamp_velocity(static_cast<int32_t>(vys[e]) + control_y);
      control_mutations += 2u;
      state_mutations += 2u;
    }

    uint32_t e = 0u;
    for (; e + 4u <= entities; e += 4u) {
      const v128_t vx_pos = wasm_u32x4_load16x4(xs + e);
      const v128_t vy_pos = wasm_u32x4_load16x4(ys + e);
      const v128_t vx_vel = wasm_i32x4_extend_low_i16x8(wasm_i16x8_load8x8(vxs + e));
      const v128_t vy_vel = wasm_i32x4_extend_low_i16x8(wasm_i16x8_load8x8(vys + e));
      const v128_t nx = wasm_i32x4_add(vx_pos, vx_vel);
      const v128_t ny = wasm_i32x4_add(vy_pos, vy_vel);

      const v128_t oob = wasm_v128_or(wasm_u32x4_gt(nx, v65535), wasm_u32x4_gt(ny, v65535));
      if (!wasm_v128_any_true(oob)) {
        const v128_t packed = wasm_u16x8_narrow_i32x4(nx, ny);
        wasm_v128_store64_lane(xs + e, packed, 0);
        wasm_v128_store64_lane(ys + e, packed, 1);

        const v128_t vcell = wasm_v128_or(wasm_i32x4_shl(wasm_u32x4_shr(ny, CELL_SHIFT), 7), wasm_u32x4_shr(nx, CELL_SHIFT));
        insert_cell(e,      static_cast<uint32_t>(wasm_i32x4_extract_lane(vcell, 0)));
        insert_cell(e + 1u, static_cast<uint32_t>(wasm_i32x4_extract_lane(vcell, 1)));
        insert_cell(e + 2u, static_cast<uint32_t>(wasm_i32x4_extract_lane(vcell, 2)));
        insert_cell(e + 3u, static_cast<uint32_t>(wasm_i32x4_extract_lane(vcell, 3)));
      } else {
        for (uint32_t k = e; k < e + 4u; k++) {
          int32_t x = static_cast<int32_t>(xs[k]) + static_cast<int32_t>(vxs[k]);
          int32_t y = static_cast<int32_t>(ys[k]) + static_cast<int32_t>(vys[k]);
          if (x < 0) { x = -x; vxs[k] = static_cast<int8_t>(-vxs[k]); state_mutations++; }
          else if (x > 65535) { x = 131070 - x; vxs[k] = static_cast<int8_t>(-vxs[k]); state_mutations++; }
          if (y < 0) { y = -y; vys[k] = static_cast<int8_t>(-vys[k]); state_mutations++; }
          else if (y > 65535) { y = 131070 - y; vys[k] = static_cast<int8_t>(-vys[k]); state_mutations++; }
          xs[k] = static_cast<uint16_t>(x);
          ys[k] = static_cast<uint16_t>(y);
          insert_cell(k, ((static_cast<uint32_t>(y) >> CELL_SHIFT) << 7) | (static_cast<uint32_t>(x) >> CELL_SHIFT));
        }
      }
    }
    for (; e < entities; e++) {
      int32_t x = static_cast<int32_t>(xs[e]) + static_cast<int32_t>(vxs[e]);
      int32_t y = static_cast<int32_t>(ys[e]) + static_cast<int32_t>(vys[e]);
      if (x < 0) { x = -x; vxs[e] = static_cast<int8_t>(-vxs[e]); state_mutations++; }
      else if (x > 65535) { x = 131070 - x; vxs[e] = static_cast<int8_t>(-vxs[e]); state_mutations++; }
      if (y < 0) { y = -y; vys[e] = static_cast<int8_t>(-vys[e]); state_mutations++; }
      else if (y > 65535) { y = 131070 - y; vys[e] = static_cast<int8_t>(-vys[e]); state_mutations++; }
      xs[e] = static_cast<uint16_t>(x);
      ys[e] = static_cast<uint16_t>(y);
      insert_cell(e, ((static_cast<uint32_t>(y) >> CELL_SHIFT) << 7) | (static_cast<uint32_t>(x) >> CELL_SHIFT));
    }
    state_mutations += entities * 2u;

    for (uint32_t row = 0u; row < GRID_WIDTH; row++) {
      const uint32_t rw = row * 2u;
      const v128_t vw = wasm_v128_load(occ_bits + rw);
      if (!wasm_v128_any_true(vw)) continue;

      const uint64_t r0 = occ_bits[rw];
      const uint64_t r1 = occ_bits[rw + 1u];
      occ_bits[rw] = 0ULL;
      occ_bits[rw + 1u] = 0ULL;

      const uint64_t n0 = (row + 1u < GRID_WIDTH) ? occ_bits[rw + 2u] : 0ULL;
      const uint64_t n1 = (row + 1u < GRID_WIDTH) ? occ_bits[rw + 3u] : 0ULL;
      const uint32_t row_base = row << 7;

      uint64_t m = r0;
      while (m) {
        const uint32_t bit = static_cast<uint32_t>(__builtin_ctzll(m));
        m &= m - 1ULL;
        const uint32_t cell = row_base | bit;
        const int16_t hc = heads[cell];
        process_same_cell(hc, &pair_tests, &collisions, &state_mutations);

        if (bit < 63u) {
          if (r0 & (1ULL << (bit + 1u))) process_cross_cells(hc, heads[cell + 1u], &pair_tests, &collisions, &state_mutations);
        } else {
          if (r1 & 1ULL) process_cross_cells(hc, heads[cell + 1u], &pair_tests, &collisions, &state_mutations);
        }

        if (n0 | n1) {
          if (bit > 0u && bit < 63u) {
            const uint64_t bmask = n0 & (7ULL << (bit - 1u));
            if (bmask) {
              if (bmask & (1ULL << (bit - 1u))) process_cross_cells(hc, heads[cell + 127u], &pair_tests, &collisions, &state_mutations);
              if (bmask & (1ULL << bit))        process_cross_cells(hc, heads[cell + 128u], &pair_tests, &collisions, &state_mutations);
              if (bmask & (1ULL << (bit + 1u))) process_cross_cells(hc, heads[cell + 129u], &pair_tests, &collisions, &state_mutations);
            }
          } else if (bit == 0u) {
            if (n0 & 1ULL) process_cross_cells(hc, heads[cell + 128u], &pair_tests, &collisions, &state_mutations);
            if (n0 & 2ULL) process_cross_cells(hc, heads[cell + 129u], &pair_tests, &collisions, &state_mutations);
          } else {
            if (n0 & (1ULL << 62)) process_cross_cells(hc, heads[cell + 127u], &pair_tests, &collisions, &state_mutations);
            if (n0 & (1ULL << 63)) process_cross_cells(hc, heads[cell + 128u], &pair_tests, &collisions, &state_mutations);
            if (n1 & 1ULL)         process_cross_cells(hc, heads[cell + 129u], &pair_tests, &collisions, &state_mutations);
          }
        }
        heads[cell] = -1;
      }

      m = r1;
      while (m) {
        const uint32_t bit = static_cast<uint32_t>(__builtin_ctzll(m));
        m &= m - 1ULL;
        const uint32_t cell = row_base | 64u | bit;
        const int16_t hc = heads[cell];
        process_same_cell(hc, &pair_tests, &collisions, &state_mutations);

        if (bit < 63u && (r1 & (1ULL << (bit + 1u)))) {
          process_cross_cells(hc, heads[cell + 1u], &pair_tests, &collisions, &state_mutations);
        }

        if (n0 | n1) {
          if (bit > 0u && bit < 63u) {
            const uint64_t bmask = n1 & (7ULL << (bit - 1u));
            if (bmask) {
              if (bmask & (1ULL << (bit - 1u))) process_cross_cells(hc, heads[cell + 127u], &pair_tests, &collisions, &state_mutations);
              if (bmask & (1ULL << bit))        process_cross_cells(hc, heads[cell + 128u], &pair_tests, &collisions, &state_mutations);
              if (bmask & (1ULL << (bit + 1u))) process_cross_cells(hc, heads[cell + 129u], &pair_tests, &collisions, &state_mutations);
            }
          } else if (bit == 0u) {
            if (n0 & (1ULL << 63)) process_cross_cells(hc, heads[cell + 127u], &pair_tests, &collisions, &state_mutations);
            if (n1 & 1ULL)         process_cross_cells(hc, heads[cell + 128u], &pair_tests, &collisions, &state_mutations);
            if (n1 & 2ULL)         process_cross_cells(hc, heads[cell + 129u], &pair_tests, &collisions, &state_mutations);
          } else {
            if (n1 & (1ULL << 62)) process_cross_cells(hc, heads[cell + 127u], &pair_tests, &collisions, &state_mutations);
            if (n1 & (1ULL << 63)) process_cross_cells(hc, heads[cell + 128u], &pair_tests, &collisions, &state_mutations);
          }
        }
        heads[cell] = -1;
      }
    }

    const uint32_t control_animation = (control >> 4) & 1u;
    const v128_t vbase_inc = wasm_i8x16_splat(static_cast<int8_t>(1u + control_animation));
    uint32_t ae = 0u;
    for (; ae + 16u <= entities; ae += 16u) {
      const v128_t vx = wasm_v128_load(vxs + ae);
      const v128_t vy = wasm_v128_load(vys + ae);
      const v128_t sp = wasm_v128_and(wasm_i8x16_add(wasm_i8x16_abs(vx), wasm_i8x16_abs(vy)), vmask3);
      const v128_t an = wasm_i8x16_add(wasm_v128_load(animations + ae), wasm_i8x16_add(sp, vbase_inc));
      wasm_v128_store(animations + ae, an);
    }
    for (; ae < entities; ae++) {
      const int8_t vx = vxs[ae], vy = vys[ae];
      const uint32_t ax = vx < 0 ? static_cast<uint32_t>(-vx) : static_cast<uint32_t>(vx);
      const uint32_t ay = vy < 0 ? static_cast<uint32_t>(-vy) : static_cast<uint32_t>(vy);
      animations[ae] = static_cast<uint8_t>(animations[ae] + 1u + ((ax + ay) & 3u) + control_animation);
    }
    state_mutations += entities;

    if ((frame + 1u) % CHECKPOINT_INTERVAL == 0u || frame + 1u == frames) {
      const uint32_t state_digest = canonical_state(entities, 0);
      const uint32_t at = 64u + checkpoint_count * 3u;
      result_words[at] = frame + 1u;
      result_words[at + 1u] = state_digest;
      result_words[at + 2u] = pair_tests;
      result_words[29u + checkpoint_count] = collisions;
      checkpoint_digest = mix(checkpoint_digest, frame + 1u);
      checkpoint_digest = mix(checkpoint_digest, state_digest);
      checkpoint_digest = mix(checkpoint_digest, pair_tests);
      checkpoint_count++;
    }
  }

  result_words[0] = canonical_state(entities, 1);
  result_words[1] = checkpoint_digest;
  result_words[16] = frames;
  result_words[17] = entities;
  result_words[18] = frames * 3u;
  result_words[19] = frames * entities;
  result_words[20] = frames * GRID_CELLS;
  result_words[21] = frames * GRID_CELLS * 5u;
  result_words[22] = frames * entities;
  result_words[23] = pair_tests;
  result_words[24] = collisions;
  result_words[25] = frames * entities;
  result_words[26] = checkpoint_count;
  result_words[27] = control_mutations;
  result_words[28] = state_mutations;
  return 0;
}

}  // extern "C"
