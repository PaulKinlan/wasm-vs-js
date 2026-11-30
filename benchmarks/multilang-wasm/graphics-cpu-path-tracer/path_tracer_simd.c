#include <stdint.h>
#include <wasm_simd128.h>

// Track B SIMD128 4-ray packet Cornell-box path tracer (bit-identical to Track A
// path_tracer.c: exact framebuffer digest 0x509d4baf and all 9 ABI counters).
// Traces 4 rays simultaneously in f32x4 SoA across the unrolled 13-node BVH,
// sphere intersection (f32x4_sqrt), xorshift32 RNG (i32x4), and shading.

#define MAX_WIDTH 512u
#define MAX_HEIGHT 512u
#define MAX_SPP 64u
#define MAX_BOUNCES 4u
#define EPSILON 0.001f
#define SEED 0x6d2b79f5u

static uint8_t framebuffer[MAX_WIDTH * MAX_HEIGHT * 4];
static uint32_t counters[9];

static const float sp_cx[7]   = {0.0f, -1001.0f, 1001.0f, 0.0f, -0.6f, 0.65f, 0.0f};
static const float sp_cy[7]   = {-1001.0f, 0.0f, 0.0f, 0.0f, -0.45f, -0.55f, 2.3f};
static const float sp_cz[7]   = {0.0f, 0.0f, 0.0f, -1001.0f, 0.3f, -0.2f, 0.0f};
static const float sp_r2[7]   = {1000000.0f, 1000000.0f, 1000000.0f, 1000000.0f, 0.55f * 0.55f, 0.45f * 0.45f, 0.25f};
static const float sp_cr[7]   = {0.72f, 0.72f, 0.12f, 0.72f, 0.75f, 0.2f, 1.0f};
static const float sp_cg[7]   = {0.72f, 0.12f, 0.72f, 0.72f, 0.68f, 0.38f, 1.0f};
static const float sp_cb[7]   = {0.72f, 0.12f, 0.18f, 0.72f, 0.22f, 0.82f, 1.0f};
static const float sp_emit[7] = {0.0f, 0.0f, 0.0f, 0.0f, 0.0f, 0.0f, 8.0f};

static inline uint32_t lane_count(v128_t mask) {
  return (uint32_t)__builtin_popcount((unsigned)wasm_i32x4_bitmask(mask));
}

static inline v128_t rng4(v128_t x) {
  x = wasm_v128_xor(x, wasm_i32x4_shl(x, 13));
  x = wasm_v128_xor(x, wasm_u32x4_shr(x, 17));
  x = wasm_v128_xor(x, wasm_i32x4_shl(x, 5));
  return x;
}

static inline v128_t unit4(v128_t x) {
  return wasm_f32x4_mul(wasm_f32x4_convert_u32x4(wasm_u32x4_shr(x, 8)), wasm_f32x4_splat(1.0f / 16777216.0f));
}

static inline v128_t dot4(v128_t ax, v128_t ay, v128_t az, v128_t bx, v128_t by, v128_t bz) {
  return wasm_f32x4_add(wasm_f32x4_mul(ax, bx), wasm_f32x4_add(wasm_f32x4_mul(ay, by), wasm_f32x4_mul(az, bz)));
}

static inline void norm4(v128_t x, v128_t y, v128_t z, v128_t *ox, v128_t *oy, v128_t *oz) {
  const v128_t d = dot4(x, y, z, x, y, z);
  const v128_t is_zero = wasm_f32x4_eq(d, wasm_f32x4_const(0.0f, 0.0f, 0.0f, 0.0f));
  const v128_t l = wasm_f32x4_sqrt(d);
  *ox = wasm_v128_bitselect(wasm_f32x4_const(0.0f, 0.0f, 0.0f, 0.0f), wasm_f32x4_div(x, l), is_zero);
  *oy = wasm_v128_bitselect(wasm_f32x4_const(1.0f, 1.0f, 1.0f, 1.0f), wasm_f32x4_div(y, l), is_zero);
  *oz = wasm_v128_bitselect(wasm_f32x4_const(0.0f, 0.0f, 0.0f, 0.0f), wasm_f32x4_div(z, l), is_zero);
}

// 4-ray simultaneous AABB slab test with exact Track A IEEE-754 semantics per lane.
static inline v128_t hit_box4(
    v128_t active,
    v128_t ox, v128_t oy, v128_t oz,
    v128_t invx, v128_t invy, v128_t invz,
    v128_t negx, v128_t negy, v128_t negz,
    v128_t tmax,
    float mnx, float mny, float mnz,
    float mxx, float mxy, float mxz) {
  v128_t lo = wasm_f32x4_splat(EPSILON);
  v128_t hi = tmax;
  v128_t t0, t1, a, b;

  // Axis X
  t0 = wasm_f32x4_mul(wasm_f32x4_sub(wasm_f32x4_splat(mnx), ox), invx);
  t1 = wasm_f32x4_mul(wasm_f32x4_sub(wasm_f32x4_splat(mxx), ox), invx);
  a = wasm_v128_bitselect(t1, t0, negx);
  b = wasm_v128_bitselect(t0, t1, negx);
  lo = wasm_f32x4_pmax(a, lo);
  hi = wasm_f32x4_pmin(b, hi);
  v128_t ok = wasm_v128_andnot(active, wasm_f32x4_lt(hi, lo));

  // Axis Y
  t0 = wasm_f32x4_mul(wasm_f32x4_sub(wasm_f32x4_splat(mny), oy), invy);
  t1 = wasm_f32x4_mul(wasm_f32x4_sub(wasm_f32x4_splat(mxy), oy), invy);
  a = wasm_v128_bitselect(t1, t0, negy);
  b = wasm_v128_bitselect(t0, t1, negy);
  lo = wasm_f32x4_pmax(a, lo);
  hi = wasm_f32x4_pmin(b, hi);
  ok = wasm_v128_andnot(ok, wasm_f32x4_lt(hi, lo));

  // Axis Z
  t0 = wasm_f32x4_mul(wasm_f32x4_sub(wasm_f32x4_splat(mnz), oz), invz);
  t1 = wasm_f32x4_mul(wasm_f32x4_sub(wasm_f32x4_splat(mxz), oz), invz);
  a = wasm_v128_bitselect(t1, t0, negz);
  b = wasm_v128_bitselect(t0, t1, negz);
  lo = wasm_f32x4_pmax(a, lo);
  hi = wasm_f32x4_pmin(b, hi);
  return wasm_v128_andnot(ok, wasm_f32x4_lt(hi, lo));
}

static inline void test_sphere4(
    int prim,
    v128_t mask,
    uint32_t n_mask,
    v128_t ox, v128_t oy, v128_t oz,
    v128_t dx, v128_t dy, v128_t dz,
    v128_t *best,
    v128_t *best_idx,
    uint32_t *intersections) {
  *intersections += n_mask;
  const v128_t ocx = wasm_f32x4_sub(ox, wasm_f32x4_splat(sp_cx[prim]));
  const v128_t ocy = wasm_f32x4_sub(oy, wasm_f32x4_splat(sp_cy[prim]));
  const v128_t ocz = wasm_f32x4_sub(oz, wasm_f32x4_splat(sp_cz[prim]));
  const v128_t half = dot4(ocx, ocy, ocz, dx, dy, dz);
  const v128_t origin_sq = dot4(ocx, ocy, ocz, ocx, ocy, ocz);
  const v128_t c = wasm_f32x4_sub(origin_sq, wasm_f32x4_splat(sp_r2[prim]));
  const v128_t disc = wasm_f32x4_sub(wasm_f32x4_mul(half, half), c);
  const v128_t valid_disc = wasm_v128_and(mask, wasm_f32x4_ge(disc, wasm_f32x4_const(0.0f, 0.0f, 0.0f, 0.0f)));
  if (!wasm_v128_any_true(valid_disc)) return;

  const v128_t root = wasm_f32x4_sqrt(wasm_f32x4_pmax(disc, wasm_f32x4_const(0.0f, 0.0f, 0.0f, 0.0f)));
  const v128_t nhalf = wasm_f32x4_neg(half);
  const v128_t t_near = wasm_f32x4_sub(nhalf, root);
  const v128_t t_far = wasm_f32x4_add(nhalf, root);
  const v128_t eps = wasm_f32x4_splat(EPSILON);
  const v128_t t = wasm_v128_bitselect(t_far, t_near, wasm_f32x4_le(t_near, eps));

  const v128_t gt_eps = wasm_f32x4_gt(t, eps);
  const v128_t lt_best = wasm_f32x4_lt(t, *best);
  const v128_t eq_tie = wasm_v128_and(wasm_f32x4_eq(t, *best), wasm_i32x4_lt(wasm_i32x4_splat(prim), *best_idx));
  const v128_t better = wasm_v128_and(wasm_v128_and(valid_disc, gt_eps), wasm_v128_or(lt_best, eq_tie));
  *best = wasm_v128_bitselect(t, *best, better);
  *best_idx = wasm_v128_bitselect(wasm_i32x4_splat(prim), *best_idx, better);
}

static inline void intersect4(
    v128_t active,
    uint32_t n_active,
    v128_t ox, v128_t oy, v128_t oz,
    v128_t dx, v128_t dy, v128_t dz,
    v128_t *out_best,
    v128_t *out_idx,
    uint32_t *node_tests,
    uint32_t *intersections) {
  const v128_t one = wasm_f32x4_const(1.0f, 1.0f, 1.0f, 1.0f);
  const v128_t invx = wasm_f32x4_div(one, dx);
  const v128_t invy = wasm_f32x4_div(one, dy);
  const v128_t invz = wasm_f32x4_div(one, dz);
  const v128_t zero = wasm_f32x4_const(0.0f, 0.0f, 0.0f, 0.0f);
  const v128_t negx = wasm_f32x4_lt(invx, zero);
  const v128_t negy = wasm_f32x4_lt(invy, zero);
  const v128_t negz = wasm_f32x4_lt(invz, zero);

  v128_t best = wasm_f32x4_splat(1.0e30f);
  v128_t best_idx = wasm_i32x4_splat(-1);
  uint32_t nt = *node_tests + n_active;

  // Node 0: [-2001..2001, -2001..1000, -2001..1000]
  const v128_t m0 = hit_box4(active, ox, oy, oz, invx, invy, invz, negx, negy, negz, best,
                             -2001.0f, -2001.0f, -2001.0f, 2001.0f, 1000.0f, 1000.0f);
  const int bm0 = wasm_i32x4_bitmask(m0);
  if (bm0) {
    // Node 1 has identical AABB to Node 0 and best is unchanged => exact same hit mask m0!
    // m0 enters Node 1, Node 3, Node 4, and Node 2 => 4 * popcount(bm0) node tests.
    nt += (uint32_t)__builtin_popcount((unsigned)bm0) * 4u;

    // Node 3: children 7, 8
    const v128_t m3 = hit_box4(m0, ox, oy, oz, invx, invy, invz, negx, negy, negz, best,
                               -1000.0f, -2001.0f, -2001.0f, 1000.0f, 1000.0f, 1000.0f);
    const int bm3 = wasm_i32x4_bitmask(m3);
    if (bm3) {
      nt += (uint32_t)__builtin_popcount((unsigned)bm3) * 2u;
      const v128_t m7 = hit_box4(m3, ox, oy, oz, invx, invy, invz, negx, negy, negz, best,
                                 -1000.0f, -2001.0f, -1000.0f, 1000.0f, -1.0f, 1000.0f);
      const int bm7 = wasm_i32x4_bitmask(m7);
      if (bm7) test_sphere4(0, m7, (uint32_t)__builtin_popcount((unsigned)bm7), ox, oy, oz, dx, dy, dz, &best, &best_idx, intersections);

      const v128_t m8 = hit_box4(m3, ox, oy, oz, invx, invy, invz, negx, negy, negz, best,
                                 -1000.0f, -1000.0f, -2001.0f, 1000.0f, 1000.0f, -1.0f);
      const int bm8 = wasm_i32x4_bitmask(m8);
      if (bm8) test_sphere4(3, m8, (uint32_t)__builtin_popcount((unsigned)bm8), ox, oy, oz, dx, dy, dz, &best, &best_idx, intersections);
    }

    // Node 4: children 9, 10
    const v128_t m4 = hit_box4(m0, ox, oy, oz, invx, invy, invz, negx, negy, negz, best,
                               -2001.0f, -1000.0f, -1000.0f, 2001.0f, 1000.0f, 1000.0f);
    const int bm4 = wasm_i32x4_bitmask(m4);
    if (bm4) {
      nt += (uint32_t)__builtin_popcount((unsigned)bm4) * 2u;
      const v128_t m9 = hit_box4(m4, ox, oy, oz, invx, invy, invz, negx, negy, negz, best,
                                 -2001.0f, -1000.0f, -1000.0f, -1.0f, 1000.0f, 1000.0f);
      const int bm9 = wasm_i32x4_bitmask(m9);
      if (bm9) test_sphere4(1, m9, (uint32_t)__builtin_popcount((unsigned)bm9), ox, oy, oz, dx, dy, dz, &best, &best_idx, intersections);

      const v128_t m10 = hit_box4(m4, ox, oy, oz, invx, invy, invz, negx, negy, negz, best,
                                  1.0f, -1000.0f, -1000.0f, 2001.0f, 1000.0f, 1000.0f);
      const int bm10 = wasm_i32x4_bitmask(m10);
      if (bm10) test_sphere4(2, m10, (uint32_t)__builtin_popcount((unsigned)bm10), ox, oy, oz, dx, dy, dz, &best, &best_idx, intersections);
    }

    // Node 2: children 5, 6
    const v128_t m2 = hit_box4(m0, ox, oy, oz, invx, invy, invz, negx, negy, negz, best,
                               -0x1.266668p+0f, -1.0f, -0x1.4cccccp-1f,
                               0x1.199998p+0f, 0x1.666666p+1f, 0x1.b33334p-1f);
    const int bm2 = wasm_i32x4_bitmask(m2);
    if (bm2) {
      nt += (uint32_t)__builtin_popcount((unsigned)bm2) * 2u;
      const v128_t m5 = hit_box4(m2, ox, oy, oz, invx, invy, invz, negx, negy, negz, best,
                                 -0x1.266668p+0f, -1.0f, -0.25f,
                                 -0x1.9999ap-5f, 0x1.9999ap-4f, 0x1.b33334p-1f);
      const int bm5 = wasm_i32x4_bitmask(m5);
      if (bm5) test_sphere4(4, m5, (uint32_t)__builtin_popcount((unsigned)bm5), ox, oy, oz, dx, dy, dz, &best, &best_idx, intersections);

      const v128_t m6 = hit_box4(m2, ox, oy, oz, invx, invy, invz, negx, negy, negz, best,
                                 -0.5f, -1.0f, -0x1.4cccccp-1f,
                                 0x1.199998p+0f, 0x1.666666p+1f, 0.5f);
      const int bm6 = wasm_i32x4_bitmask(m6);
      if (bm6) {
        nt += (uint32_t)__builtin_popcount((unsigned)bm6) * 2u;
        const v128_t m11 = hit_box4(m6, ox, oy, oz, invx, invy, invz, negx, negy, negz, best,
                                    0x1.999998p-3f, -1.0f, -0x1.4cccccp-1f,
                                    0x1.199998p+0f, -0x1.9999ap-4f, 0x1.fffffep-3f);
        const int bm11 = wasm_i32x4_bitmask(m11);
        if (bm11) test_sphere4(5, m11, (uint32_t)__builtin_popcount((unsigned)bm11), ox, oy, oz, dx, dy, dz, &best, &best_idx, intersections);

        const v128_t m12 = hit_box4(m6, ox, oy, oz, invx, invy, invz, negx, negy, negz, best,
                                    -0.5f, 0x1.ccccccp+0f, -0.5f,
                                    0.5f, 0x1.666666p+1f, 0.5f);
        const int bm12 = wasm_i32x4_bitmask(m12);
        if (bm12) test_sphere4(6, m12, (uint32_t)__builtin_popcount((unsigned)bm12), ox, oy, oz, dx, dy, dz, &best, &best_idx, intersections);
      }
    }
  }

  *node_tests = nt;
  *out_best = best;
  *out_idx = best_idx;
}

__attribute__((export_name("framebuffer_ptr")))
uint32_t framebuffer_ptr(void) { return (uint32_t)(uintptr_t)framebuffer; }

__attribute__((export_name("counters_ptr")))
uint32_t counters_ptr(void) { return (uint32_t)(uintptr_t)counters; }

__attribute__((export_name("render")))
int render(uint32_t width, uint32_t height, uint32_t spp) {
  if (width < 1 || height < 1 || spp < 1 || width > MAX_WIDTH || height > MAX_HEIGHT || spp > MAX_SPP) return 1;

  uint32_t c_rays = 0u, c_bounces = 0u, c_node_tests = 0u, c_intersections = 0u, c_rng_draws = 0u;
  const v128_t v_fw = wasm_f32x4_splat((float)width);
  const v128_t v_fh = wasm_f32x4_splat((float)height);
  const v128_t v_spp = wasm_f32x4_splat((float)spp);
  const v128_t v_zero = wasm_f32x4_const(0.0f, 0.0f, 0.0f, 0.0f);
  const v128_t v_one = wasm_f32x4_const(1.0f, 1.0f, 1.0f, 1.0f);
  const v128_t v_two = wasm_f32x4_const(2.0f, 2.0f, 2.0f, 2.0f);
  const v128_t v_1p7 = wasm_f32x4_splat(1.7f);
  const v128_t v_eps = wasm_f32x4_splat(EPSILON);
  const v128_t v_0p1 = wasm_f32x4_splat(0.1f);
  const v128_t v_0p95 = wasm_f32x4_splat(0.95f);
  const v128_t v_255 = wasm_f32x4_const(255.0f, 255.0f, 255.0f, 255.0f);
  const v128_t v_half = wasm_f32x4_const(0.5f, 0.5f, 0.5f, 0.5f);
  const v128_t v_0123 = wasm_i32x4_const(0, 1, 2, 3);
  const v128_t v_i0 = wasm_i32x4_const(0, 0, 0, 0);

  for (uint32_t y = 0; y < height; y++) {
    const v128_t v_fy = wasm_f32x4_splat((float)y);
    for (uint32_t x = 0; x < width; x++) {
      const uint32_t pixel = y * width + x;
      const v128_t v_fx = wasm_f32x4_splat((float)x);
      const uint32_t pseed = SEED ^ (pixel * 0x9e3779b9u);
      float ar = 0.0f, ag = 0.0f, ab = 0.0f;

      for (uint32_t sbase = 0; sbase < spp; sbase += 4u) {
        const uint32_t rem = spp - sbase < 4u ? spp - sbase : 4u;
        v128_t active = wasm_u32x4_lt(v_0123, wasm_i32x4_splat((int32_t)rem));
        const v128_t vsamp = wasm_i32x4_add(wasm_i32x4_splat((int32_t)sbase), v_0123);
        v128_t state = wasm_v128_xor(wasm_i32x4_splat((int32_t)pseed), wasm_i32x4_mul(vsamp, wasm_i32x4_splat((int32_t)0x85ebca6bu)));

        state = rng4(state); const v128_t jx = unit4(state);
        state = rng4(state); const v128_t jy = unit4(state);
        c_rng_draws += rem * 2u;

        const v128_t px = wasm_f32x4_div(wasm_f32x4_add(v_fx, jx), v_fw);
        const v128_t py = wasm_f32x4_div(wasm_f32x4_add(v_fy, jy), v_fh);
        const v128_t sx = wasm_f32x4_mul(wasm_f32x4_sub(wasm_f32x4_mul(px, v_two), v_one), v_1p7);
        const v128_t sy = wasm_f32x4_mul(wasm_f32x4_sub(v_one, wasm_f32x4_mul(py, v_two)), v_1p7);

        v128_t ox = v_zero, oy = v_zero, oz = wasm_f32x4_splat(4.5f);
        v128_t dx, dy, dz;
        norm4(sx, sy, wasm_f32x4_splat(-4.5f), &dx, &dy, &dz);

        v128_t tr = v_one, tg = v_one, tb = v_one;
        v128_t rr = v_zero, rg = v_zero, rb = v_zero;
        uint32_t n_active = rem;
        c_rays += rem;

        for (uint32_t bounce = 0; bounce < MAX_BOUNCES; bounce++) {
          v128_t best, best_idx;
          intersect4(active, n_active, ox, oy, oz, dx, dy, dz, &best, &best_idx, &c_node_tests, &c_intersections);

          const v128_t hit = wasm_v128_and(active, wasm_i32x4_ge(best_idx, v_i0));
          const int bm_hit = wasm_i32x4_bitmask(hit);
          if (!bm_hit) break;
          c_bounces += (uint32_t)__builtin_popcount((unsigned)bm_hit);

          // Gather sphere parameters for the 4 lanes (7 spheres => fast direct index).
          const int i0 = wasm_i32x4_extract_lane(best_idx, 0);
          const int i1 = wasm_i32x4_extract_lane(best_idx, 1);
          const int i2 = wasm_i32x4_extract_lane(best_idx, 2);
          const int i3 = wasm_i32x4_extract_lane(best_idx, 3);
          const int s0 = i0 >= 0 ? i0 : 0;
          const int s1 = i1 >= 0 ? i1 : 0;
          const int s2 = i2 >= 0 ? i2 : 0;
          const int s3 = i3 >= 0 ? i3 : 0;

          const v128_t emit = wasm_f32x4_make(sp_emit[s0], sp_emit[s1], sp_emit[s2], sp_emit[s3]);
          const v128_t is_emit = wasm_v128_and(hit, wasm_f32x4_gt(emit, v_zero));
          if (wasm_v128_any_true(is_emit)) {
            rr = wasm_v128_bitselect(wasm_f32x4_add(rr, wasm_f32x4_mul(tr, emit)), rr, is_emit);
            rg = wasm_v128_bitselect(wasm_f32x4_add(rg, wasm_f32x4_mul(tg, emit)), rg, is_emit);
            rb = wasm_v128_bitselect(wasm_f32x4_add(rb, wasm_f32x4_mul(tb, emit)), rb, is_emit);
          }
          active = wasm_v128_andnot(hit, is_emit);
          int bm_act = wasm_i32x4_bitmask(active);
          if (!bm_act) break;
          n_active = (uint32_t)__builtin_popcount((unsigned)bm_act);

          const v128_t cr = wasm_f32x4_make(sp_cr[s0], sp_cr[s1], sp_cr[s2], sp_cr[s3]);
          const v128_t cg = wasm_f32x4_make(sp_cg[s0], sp_cg[s1], sp_cg[s2], sp_cg[s3]);
          const v128_t cb = wasm_f32x4_make(sp_cb[s0], sp_cb[s1], sp_cb[s2], sp_cb[s3]);
          tr = wasm_f32x4_mul(tr, cr);
          tg = wasm_f32x4_mul(tg, cg);
          tb = wasm_f32x4_mul(tb, cb);

          if (bounce >= 2u) {
            const v128_t tmax_c = wasm_f32x4_pmax(wasm_f32x4_pmax(tb, tg), tr);
            const v128_t prob = wasm_f32x4_pmax(wasm_f32x4_pmin(tmax_c, v_0p95), v_0p1);
            const v128_t nstate = rng4(state);
            state = wasm_v128_bitselect(nstate, state, active);
            c_rng_draws += n_active;
            active = wasm_v128_andnot(active, wasm_f32x4_gt(unit4(state), prob));
            bm_act = wasm_i32x4_bitmask(active);
            if (!bm_act) break;
            n_active = (uint32_t)__builtin_popcount((unsigned)bm_act);
            tr = wasm_f32x4_div(tr, prob);
            tg = wasm_f32x4_div(tg, prob);
            tb = wasm_f32x4_div(tb, prob);
          }

          c_rng_draws += n_active * 3u;
          c_rays += n_active;
          if (bounce == MAX_BOUNCES - 1u) break;

          // Compute hit point p and normal n for active lanes.
          const v128_t px_h = wasm_f32x4_add(ox, wasm_f32x4_mul(dx, best));
          const v128_t py_h = wasm_f32x4_add(oy, wasm_f32x4_mul(dy, best));
          const v128_t pz_h = wasm_f32x4_add(oz, wasm_f32x4_mul(dz, best));
          const v128_t scx = wasm_f32x4_make(sp_cx[s0], sp_cx[s1], sp_cx[s2], sp_cx[s3]);
          const v128_t scy = wasm_f32x4_make(sp_cy[s0], sp_cy[s1], sp_cy[s2], sp_cy[s3]);
          const v128_t scz = wasm_f32x4_make(sp_cz[s0], sp_cz[s1], sp_cz[s2], sp_cz[s3]);
          v128_t nx, ny, nz;
          norm4(wasm_f32x4_sub(px_h, scx), wasm_f32x4_sub(py_h, scy), wasm_f32x4_sub(pz_h, scz), &nx, &ny, &nz);

          const v128_t st1 = rng4(state);
          const v128_t st2 = rng4(st1);
          const v128_t st3 = rng4(st2);
          state = wasm_v128_bitselect(st3, state, active);

          const v128_t rx = wasm_f32x4_sub(wasm_f32x4_mul(unit4(st1), v_two), v_one);
          const v128_t ry = wasm_f32x4_sub(wasm_f32x4_mul(unit4(st2), v_two), v_one);
          const v128_t rz = wasm_f32x4_sub(wasm_f32x4_mul(unit4(st3), v_two), v_one);
          v128_t hx, hy, hz;
          norm4(rx, ry, rz, &hx, &hy, &hz);

          const v128_t flip = wasm_f32x4_lt(dot4(hx, hy, hz, nx, ny, nz), v_zero);
          dx = wasm_v128_bitselect(wasm_f32x4_neg(hx), hx, flip);
          dy = wasm_v128_bitselect(wasm_f32x4_neg(hy), hy, flip);
          dz = wasm_v128_bitselect(wasm_f32x4_neg(hz), hz, flip);
          ox = wasm_f32x4_add(px_h, wasm_f32x4_mul(nx, v_eps));
          oy = wasm_f32x4_add(py_h, wasm_f32x4_mul(ny, v_eps));
          oz = wasm_f32x4_add(pz_h, wasm_f32x4_mul(nz, v_eps));
        }

        // Strict ascending sample order reduction (0 -> 1 -> 2 -> 3) for 0 ULP bit-identity!
        ar += wasm_f32x4_extract_lane(rr, 0); ag += wasm_f32x4_extract_lane(rg, 0); ab += wasm_f32x4_extract_lane(rb, 0);
        if (rem > 1u) { ar += wasm_f32x4_extract_lane(rr, 1); ag += wasm_f32x4_extract_lane(rg, 1); ab += wasm_f32x4_extract_lane(rb, 1); }
        if (rem > 2u) { ar += wasm_f32x4_extract_lane(rr, 2); ag += wasm_f32x4_extract_lane(rg, 2); ab += wasm_f32x4_extract_lane(rb, 2); }
        if (rem > 3u) { ar += wasm_f32x4_extract_lane(rr, 3); ag += wasm_f32x4_extract_lane(rg, 3); ab += wasm_f32x4_extract_lane(rb, 3); }
      }

      const v128_t val = wasm_f32x4_div(wasm_f32x4_make(ar, ag, ab, 0.0f), v_spp);
      const v128_t mapped = wasm_f32x4_div(val, wasm_f32x4_add(v_one, val));
      const v128_t clamped = wasm_f32x4_pmax(v_zero, wasm_f32x4_pmin(v_one, mapped));
      const v128_t scaled = wasm_f32x4_add(wasm_f32x4_mul(wasm_f32x4_sqrt(clamped), v_255), v_half);
      const v128_t q = wasm_i32x4_min(wasm_i32x4_max(wasm_i32x4_trunc_sat_f32x4(scaled), v_i0), wasm_i32x4_const(255, 255, 255, 255));
      const uint32_t off = pixel * 4u;
      framebuffer[off] = (uint8_t)wasm_i32x4_extract_lane(q, 0);
      framebuffer[off + 1u] = (uint8_t)wasm_i32x4_extract_lane(q, 1);
      framebuffer[off + 2u] = (uint8_t)wasm_i32x4_extract_lane(q, 2);
      framebuffer[off + 3u] = 255u;
    }
  }

  counters[0] = c_rays;
  counters[1] = c_bounces;
  counters[2] = c_node_tests;
  counters[3] = c_intersections;
  counters[4] = width * height * spp;
  counters[5] = c_rng_draws;
  counters[6] = 0u;
  counters[7] = width * height * 4u;
  counters[8] = 1u;
  return 0;
}
