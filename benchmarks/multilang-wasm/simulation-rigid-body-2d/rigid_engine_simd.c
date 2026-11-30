#include <stdint.h>
#include <wasm_simd128.h>

// Track B SIMD128 simulation-rigid-body-2d kernel — bit-identical to Track A C & JS oracle
// across all 6,000 checkpoint floats and all 13 telemetry counters.
// - SIMD128 f32x4 update_basis() sharing angle wrap/x^2 between cos & sin, precomputing
//   ground_ry[i], packed geom[i]={cos,sin,hx,hy}, and self-projection radii h_self_buf[i],
//   hoisted to once per timestep (angles are invariant across velocity/position iterations).
// - Fused 16-wide + 8-wide scalar-guarded SIMD128 sweep-and-prune broadphase:
//     * Eliminates per-element r_end stepping with sorted_min_x[r+15] / [r+7] guards.
//     * Uses v128_any_true(v128_or(...)) so i8x16/i16x8 bitmasks only run on actual Y hits.
//     * Vectorizes exact broadphase comparison counter c[1] in i32x4 without popcnt.
// - Algebraic SIMD128 f32x4 4-axis SAT exploiting OBB orthogonality (2 trig dots + h_self_buf)
//   with f32x4.pmin slop fast-path and branchless hit accounting.
// - 16-wide SIMD128 f32x4 ground-contact sweep and SIMD128 state quantization.

#define BODIES 500u
#define JOINTS 19u
#define HEADER_BYTES 96u
#define BODY_WORDS 11u
#define JOINT_BYTES 32u
#define FIXTURE_BYTES (HEADER_BYTES + BODIES * BODY_WORDS * 4u + JOINTS * JOINT_BYTES)
#define MAX_PAIRS 8192u
#define MAX_CHECKPOINTS 6u
#define STATE_VALUES (BODIES * 6u)
#define PI 3.1415927410125732f
#define TAU 6.2831854820251465f

static uint8_t fixture[FIXTURE_BYTES] __attribute__((aligned(16)));
static float x[BODIES] __attribute__((aligned(16)));
static float y[BODIES] __attribute__((aligned(16)));
static float angle[BODIES] __attribute__((aligned(16)));
static float vx[BODIES] __attribute__((aligned(16)));
static float vy[BODIES] __attribute__((aligned(16)));
static float omega[BODIES] __attribute__((aligned(16)));
static float inv_mass[BODIES] __attribute__((aligned(16)));
static float inv_inertia[BODIES] __attribute__((aligned(16)));
static float half_x[BODIES] __attribute__((aligned(16)));
static float half_y[BODIES] __attribute__((aligned(16)));
static float torque[BODIES] __attribute__((aligned(16)));
static float cosine[BODIES] __attribute__((aligned(16)));
static float sine[BODIES] __attribute__((aligned(16)));
static float extent_x[BODIES] __attribute__((aligned(16)));
static float extent_y[BODIES] __attribute__((aligned(16)));
static float ground_ry[BODIES] __attribute__((aligned(16)));
static float geom[BODIES * 4u] __attribute__((aligned(16)));
static float h_self_buf[BODIES * 2u] __attribute__((aligned(16)));
static float min_x_buf[BODIES] __attribute__((aligned(16)));
static float max_x_buf[BODIES] __attribute__((aligned(16)));

static float sorted_min_x[BODIES + 32u] __attribute__((aligned(16)));
static float sorted_max_x[BODIES + 16u] __attribute__((aligned(16)));
static float sorted_y[BODIES + 32u] __attribute__((aligned(16)));
static float sorted_ey[BODIES + 32u] __attribute__((aligned(16)));

static uint32_t joint_a[JOINTS], joint_b[JOINTS];
static float local_ax[JOINTS], local_ay[JOINTS], local_bx[JOINTS], local_by[JOINTS];
static float joint_rest[JOINTS], joint_stiffness[JOINTS];
static uint32_t order[BODIES + 32u] __attribute__((aligned(16)));
static uint32_t pair_a[MAX_PAIRS + 8u] __attribute__((aligned(16)));
static uint32_t pair_b[MAX_PAIRS + 8u] __attribute__((aligned(16)));

struct Result {
  uint32_t c[13];
  uint32_t reserved[3];
  float checkpoints[MAX_CHECKPOINTS * STATE_VALUES];
};
static struct Result result __attribute__((aligned(16)));

struct Manifold {
  float nx, ny, penetration, cx, cy;
};
struct JointGeometry {
  uint32_t a, b;
  float rax, ray, rbx, rby, length, nx, ny;
};

static inline uint32_t u32_at(uint32_t o) {
  return (uint32_t)fixture[o] | ((uint32_t)fixture[o + 1u] << 8u) |
         ((uint32_t)fixture[o + 2u] << 16u) | ((uint32_t)fixture[o + 3u] << 24u);
}
static inline float f32_at(uint32_t o) {
  union { uint32_t u; float f; } v;
  v.u = u32_at(o);
  return v.f;
}
static inline float cross(float ax, float ay, float bx, float by) { return ax * by - ay * bx; }
static inline float clampf(float v, float lo, float hi) { return v < lo ? lo : (v > hi ? hi : v); }

__attribute__((visibility("default"))) uint32_t fixture_ptr(void) { return (uint32_t)(uintptr_t)fixture; }
__attribute__((visibility("default"))) uint32_t result_ptr(void) { return (uint32_t)(uintptr_t)&result; }

static inline v128_t wrap_f32x4(v128_t a) {
  const v128_t v_pi = wasm_f32x4_const_splat(PI);
  const v128_t v_mpi = wasm_f32x4_const_splat(-PI);
  const v128_t v_tau = wasm_f32x4_const_splat(TAU);
  v128_t gt = wasm_f32x4_gt(a, v_pi);
  if (__builtin_expect(wasm_v128_any_true(gt), 0)) {
    do {
      a = wasm_v128_bitselect(wasm_f32x4_sub(a, v_tau), a, gt);
      gt = wasm_f32x4_gt(a, v_pi);
    } while (wasm_v128_any_true(gt));
  }
  v128_t lt = wasm_f32x4_lt(a, v_mpi);
  if (__builtin_expect(wasm_v128_any_true(lt), 0)) {
    do {
      a = wasm_v128_bitselect(wasm_f32x4_add(a, v_tau), a, lt);
      lt = wasm_f32x4_lt(a, v_mpi);
    } while (wasm_v128_any_true(lt));
  }
  return a;
}

static void update_basis(void) {
  const v128_t v_one = wasm_f32x4_const_splat(1.0f);
  const v128_t v_mone = wasm_f32x4_const_splat(-1.0f);
  const v128_t v_zero = wasm_f32x4_const_splat(0.0f);
  const v128_t c1 = wasm_f32x4_const_splat(-1.0f / 2.0f);
  const v128_t c2 = wasm_f32x4_const_splat(1.0f / 24.0f);
  const v128_t c3 = wasm_f32x4_const_splat(-1.0f / 720.0f);
  const v128_t s1 = wasm_f32x4_const_splat(-1.0f / 6.0f);
  const v128_t s2 = wasm_f32x4_const_splat(1.0f / 120.0f);
  const v128_t s3 = wasm_f32x4_const_splat(-1.0f / 5040.0f);

  for (uint32_t i = 0; i < BODIES; i += 4u) {
    v128_t a = wrap_f32x4(wasm_v128_load(angle + i));
    v128_t a2 = wasm_f32x4_mul(a, a);
    v128_t c = wasm_f32x4_add(v_one, wasm_f32x4_mul(a2, wasm_f32x4_add(c1, wasm_f32x4_mul(a2, wasm_f32x4_add(c2, wasm_f32x4_mul(a2, c3))))));
    v128_t s = wasm_f32x4_add(a, wasm_f32x4_mul(wasm_f32x4_mul(a, a2), wasm_f32x4_add(s1, wasm_f32x4_mul(a2, wasm_f32x4_add(s2, wasm_f32x4_mul(a2, s3))))));
    wasm_v128_store(cosine + i, c);
    wasm_v128_store(sine + i, s);

    v128_t ac = wasm_f32x4_abs(c);
    v128_t as = wasm_f32x4_abs(s);
    v128_t hx = wasm_v128_load(half_x + i);
    v128_t hy = wasm_v128_load(half_y + i);
    wasm_v128_store(extent_x + i, wasm_f32x4_add(wasm_f32x4_mul(ac, hx), wasm_f32x4_mul(as, hy)));
    wasm_v128_store(extent_y + i, wasm_f32x4_add(wasm_f32x4_mul(as, hx), wasm_f32x4_mul(ac, hy)));

    v128_t su = wasm_v128_bitselect(v_mone, v_one, wasm_f32x4_gt(s, v_zero));
    v128_t sv = wasm_v128_bitselect(v_mone, v_one, wasm_f32x4_gt(c, v_zero));
    wasm_v128_store(ground_ry + i, wasm_f32x4_add(wasm_f32x4_mul(wasm_f32x4_mul(su, hx), s), wasm_f32x4_mul(wasm_f32x4_mul(sv, hy), c)));

    v128_t cs_lo = wasm_i32x4_shuffle(c, s, 0, 4, 1, 5);
    v128_t cs_hi = wasm_i32x4_shuffle(c, s, 2, 6, 3, 7);
    v128_t h_lo = wasm_i32x4_shuffle(hx, hy, 0, 4, 1, 5);
    v128_t h_hi = wasm_i32x4_shuffle(hx, hy, 2, 6, 3, 7);
    wasm_v128_store(geom + (i + 0u) * 4u, wasm_i64x2_shuffle(cs_lo, h_lo, 0, 2));
    wasm_v128_store(geom + (i + 1u) * 4u, wasm_i64x2_shuffle(cs_lo, h_lo, 1, 3));
    wasm_v128_store(geom + (i + 2u) * 4u, wasm_i64x2_shuffle(cs_hi, h_hi, 0, 2));
    wasm_v128_store(geom + (i + 3u) * 4u, wasm_i64x2_shuffle(cs_hi, h_hi, 1, 3));

    v128_t r2 = wasm_f32x4_add(wasm_f32x4_mul(c, c), wasm_f32x4_mul(s, s));
    v128_t hu = wasm_f32x4_mul(hx, r2);
    v128_t hv = wasm_f32x4_mul(hy, r2);
    wasm_v128_store(h_self_buf + i * 2u, wasm_i32x4_shuffle(hu, hv, 0, 4, 1, 5));
    wasm_v128_store(h_self_buf + (i + 2u) * 2u, wasm_i32x4_shuffle(hu, hv, 2, 6, 3, 7));
  }
}

static inline v128_t quantize_f32x4(v128_t a) {
  const v128_t v_1000 = wasm_f32x4_const_splat(1000.0f);
  const v128_t v_zero = wasm_f32x4_const_splat(0.0f);
  const v128_t v_half = wasm_f32x4_const_splat(0.5f);
  const v128_t v_mhalf = wasm_f32x4_const_splat(-0.5f);
  v128_t s = wasm_f32x4_mul(a, v_1000);
  v128_t adj = wasm_v128_bitselect(v_mhalf, v_half, wasm_f32x4_lt(s, v_zero));
  v128_t r = wasm_i32x4_trunc_sat_f32x4(wasm_f32x4_add(s, adj));
  return wasm_f32x4_div(wasm_f32x4_convert_i32x4(r), v_1000);
}

static void quantize_state_all(void) {
  for (uint32_t i = 0; i < BODIES; i += 4u) {
    wasm_v128_store(x + i, quantize_f32x4(wasm_v128_load(x + i)));
    wasm_v128_store(y + i, quantize_f32x4(wasm_v128_load(y + i)));
    wasm_v128_store(angle + i, quantize_f32x4(wrap_f32x4(wasm_v128_load(angle + i))));
    wasm_v128_store(vx + i, quantize_f32x4(wasm_v128_load(vx + i)));
    wasm_v128_store(vy + i, quantize_f32x4(wasm_v128_load(vy + i)));
    wasm_v128_store(omega + i, quantize_f32x4(wasm_v128_load(omega + i)));
  }
}

static void quantize_state_xy(void) {
  for (uint32_t i = 0; i < BODIES; i += 4u) {
    wasm_v128_store(x + i, quantize_f32x4(wasm_v128_load(x + i)));
    wasm_v128_store(y + i, quantize_f32x4(wasm_v128_load(y + i)));
  }
}

static inline int sat_full(uint32_t a, uint32_t b, struct Manifold *__restrict m) {
  const v128_t ga = wasm_v128_load(geom + a * 4u);
  const v128_t gb = wasm_v128_load(geom + b * 4u);
  const v128_t neg_odd = wasm_i32x4_const(0, (int32_t)0x80000000u, 0, (int32_t)0x80000000u);
  const v128_t ax_v = wasm_v128_xor(wasm_i32x4_shuffle(ga, gb, 0, 1, 4, 5), neg_odd);
  const v128_t ay_v = wasm_i32x4_shuffle(ga, gb, 1, 0, 5, 4);

  const v128_t d_v = wasm_f32x4_add(wasm_f32x4_mul(wasm_f32x4_splat(x[b] - x[a]), ax_v),
                                    wasm_f32x4_mul(wasm_f32x4_splat(y[b] - y[a]), ay_v));

  const v128_t p1 = wasm_f32x4_mul(wasm_i32x4_shuffle(ga, ga, 0, 1, 0, 1), wasm_i32x4_shuffle(gb, gb, 0, 0, 0, 0));
  const v128_t p2 = wasm_f32x4_mul(wasm_v128_xor(wasm_i32x4_shuffle(ga, ga, 1, 0, 1, 0), neg_odd), wasm_i32x4_shuffle(gb, gb, 1, 1, 1, 1));
  const v128_t cs = wasm_f32x4_abs(wasm_f32x4_add(p1, p2));
  const v128_t sc = wasm_i32x4_shuffle(cs, cs, 1, 0, 3, 2);

  const v128_t h_self = wasm_v128_load64_lane(h_self_buf + b * 2u, wasm_v128_load64_zero(h_self_buf + a * 2u), 1);
  const v128_t t1 = wasm_f32x4_mul(wasm_i32x4_shuffle(gb, ga, 2, 2, 6, 6), cs);
  const v128_t t2 = wasm_f32x4_mul(wasm_i32x4_shuffle(gb, ga, 3, 3, 7, 7), sc);
  const v128_t r01 = wasm_f32x4_add(wasm_f32x4_add(h_self, t1), t2);
  const v128_t r23 = wasm_f32x4_add(wasm_f32x4_add(t1, t2), h_self);
  const v128_t radius_v = wasm_i64x2_shuffle(r01, r23, 0, 3);
  const v128_t overlap_v = wasm_f32x4_sub(radius_v, wasm_f32x4_abs(d_v));

  if (wasm_v128_any_true(wasm_f32x4_le(overlap_v, wasm_f32x4_const_splat(0.0f)))) return 0;

  const float ca = wasm_f32x4_extract_lane(ga, 0), sa = wasm_f32x4_extract_lane(ga, 1);
  const float hxa = wasm_f32x4_extract_lane(ga, 2), hya = wasm_f32x4_extract_lane(ga, 3);
  const float cb = wasm_f32x4_extract_lane(gb, 0), sb = wasm_f32x4_extract_lane(gb, 1);
  const float hxb = wasm_f32x4_extract_lane(gb, 2), hyb = wasm_f32x4_extract_lane(gb, 3);

  float ov0 = wasm_f32x4_extract_lane(overlap_v, 0);
  float ov1 = wasm_f32x4_extract_lane(overlap_v, 1);
  float ov2 = wasm_f32x4_extract_lane(overlap_v, 2);
  float ov3 = wasm_f32x4_extract_lane(overlap_v, 3);
  float minimum = ov0, ax_b = ca, ay_b = sa, d_b = wasm_f32x4_extract_lane(d_v, 0);
  if (ov1 < minimum) { minimum = ov1; ax_b = -sa; ay_b = ca; d_b = wasm_f32x4_extract_lane(d_v, 1); }
  if (ov2 < minimum) { minimum = ov2; ax_b = cb; ay_b = sb; d_b = wasm_f32x4_extract_lane(d_v, 2); }
  if (ov3 < minimum) { minimum = ov3; ax_b = -sb; ay_b = cb; d_b = wasm_f32x4_extract_lane(d_v, 3); }
  float s = d_b < 0.0f ? -1.0f : 1.0f;
  float nx = ax_b * s, ny = ay_b * s;

  float sau = (nx * ca + ny * sa) < 0.0f ? -1.0f : 1.0f;
  float sav = (nx * -sa + ny * ca) < 0.0f ? -1.0f : 1.0f;
  float sbu = ((-nx) * cb + (-ny) * sb) < 0.0f ? -1.0f : 1.0f;
  float sbv = ((-nx) * -sb + (-ny) * cb) < 0.0f ? -1.0f : 1.0f;
  float sax = x[a] + sau * hxa * ca + sav * hya * -sa;
  float say = y[a] + sau * hxa * sa + sav * hya * ca;
  float sbx = x[b] + sbu * hxb * cb + sbv * hyb * -sb;
  float sby = y[b] + sbu * hxb * sb + sbv * hyb * cb;
  m->nx = nx; m->ny = ny; m->penetration = minimum;
  m->cx = (sax + sbx) * 0.5f; m->cy = (say + sby) * 0.5f;
  return 1;
}

static inline uint32_t sat_and_resolve_pos(uint32_t a, uint32_t b) {
  const v128_t ga = wasm_v128_load(geom + a * 4u);
  const v128_t gb = wasm_v128_load(geom + b * 4u);
  const v128_t neg_odd = wasm_i32x4_const(0, (int32_t)0x80000000u, 0, (int32_t)0x80000000u);
  const v128_t ax_v = wasm_v128_xor(wasm_i32x4_shuffle(ga, gb, 0, 1, 4, 5), neg_odd);
  const v128_t ay_v = wasm_i32x4_shuffle(ga, gb, 1, 0, 5, 4);

  const v128_t d_v = wasm_f32x4_add(wasm_f32x4_mul(wasm_f32x4_splat(x[b] - x[a]), ax_v),
                                    wasm_f32x4_mul(wasm_f32x4_splat(y[b] - y[a]), ay_v));

  const v128_t p1 = wasm_f32x4_mul(wasm_i32x4_shuffle(ga, ga, 0, 1, 0, 1), wasm_i32x4_shuffle(gb, gb, 0, 0, 0, 0));
  const v128_t p2 = wasm_f32x4_mul(wasm_v128_xor(wasm_i32x4_shuffle(ga, ga, 1, 0, 1, 0), neg_odd), wasm_i32x4_shuffle(gb, gb, 1, 1, 1, 1));
  const v128_t cs = wasm_f32x4_abs(wasm_f32x4_add(p1, p2));
  const v128_t sc = wasm_i32x4_shuffle(cs, cs, 1, 0, 3, 2);

  const v128_t h_self = wasm_v128_load64_lane(h_self_buf + b * 2u, wasm_v128_load64_zero(h_self_buf + a * 2u), 1);
  const v128_t t1 = wasm_f32x4_mul(wasm_i32x4_shuffle(gb, ga, 2, 2, 6, 6), cs);
  const v128_t t2 = wasm_f32x4_mul(wasm_i32x4_shuffle(gb, ga, 3, 3, 7, 7), sc);
  const v128_t r01 = wasm_f32x4_add(wasm_f32x4_add(h_self, t1), t2);
  const v128_t r23 = wasm_f32x4_add(wasm_f32x4_add(t1, t2), h_self);
  const v128_t radius_v = wasm_i64x2_shuffle(r01, r23, 0, 3);
  const v128_t overlap_v = wasm_f32x4_sub(radius_v, wasm_f32x4_abs(d_v));

  v128_t m2 = wasm_f32x4_pmin(overlap_v, wasm_i32x4_shuffle(overlap_v, overlap_v, 2, 3, 0, 1));
  v128_t m1 = wasm_f32x4_pmin(m2, wasm_i32x4_shuffle(m2, m2, 1, 0, 3, 2));
  float min_ov = wasm_f32x4_extract_lane(m1, 0);
  uint32_t hit = (uint32_t)(min_ov > 0.0f);
  if (__builtin_expect(min_ov <= 0.001f, 1)) return hit;
  float depth = min_ov - 0.001f;

  float ov0 = wasm_f32x4_extract_lane(overlap_v, 0);
  float ov1 = wasm_f32x4_extract_lane(overlap_v, 1);
  float ov2 = wasm_f32x4_extract_lane(overlap_v, 2);
  float ov3 = wasm_f32x4_extract_lane(overlap_v, 3);
  float minimum = ov0;
  float ax_b = wasm_f32x4_extract_lane(ax_v, 0), ay_b = wasm_f32x4_extract_lane(ay_v, 0), d_b = wasm_f32x4_extract_lane(d_v, 0);
  if (ov1 < minimum) { minimum = ov1; ax_b = wasm_f32x4_extract_lane(ax_v, 1); ay_b = wasm_f32x4_extract_lane(ay_v, 1); d_b = wasm_f32x4_extract_lane(d_v, 1); }
  if (ov2 < minimum) { minimum = ov2; ax_b = wasm_f32x4_extract_lane(ax_v, 2); ay_b = wasm_f32x4_extract_lane(ay_v, 2); d_b = wasm_f32x4_extract_lane(d_v, 2); }
  if (ov3 < minimum) { minimum = ov3; ax_b = wasm_f32x4_extract_lane(ax_v, 3); ay_b = wasm_f32x4_extract_lane(ay_v, 3); d_b = wasm_f32x4_extract_lane(d_v, 3); }

  float ima = inv_mass[a], imb = inv_mass[b];
  float den = ima + imb;
  if (den > 0.0f) {
    float s = d_b < 0.0f ? -1.0f : 1.0f;
    float nx = ax_b * s, ny = ay_b * s;
    float imp = (depth < 0.05f ? depth : 0.05f) / den;
    float ix = imp * nx, iy = imp * ny;
    x[a] -= ix * ima;
    y[a] -= iy * ima;
    x[b] += ix * imb;
    y[b] += iy * imb;
  }
  return 1u;
}

static __attribute__((noinline)) uint32_t build_pairs_no_basis(void) {
  for (uint32_t i = 0; i < BODIES; i += 4u) {
    v128_t vx_v = wasm_v128_load(x + i);
    v128_t ex_v = wasm_v128_load(extent_x + i);
    wasm_v128_store(min_x_buf + i, wasm_f32x4_sub(vx_v, ex_v));
    wasm_v128_store(max_x_buf + i, wasm_f32x4_add(vx_v, ex_v));
  }

  float prev_k = min_x_buf[order[0]];
  sorted_min_x[0] = prev_k;
  for (uint32_t k = 1u; k < BODIES; k++) {
    uint32_t id = order[k];
    float key = min_x_buf[id];
    if (__builtin_expect(prev_k < key, 1)) {
      sorted_min_x[k] = key;
      prev_k = key;
      continue;
    }
    if (prev_k == key && order[k - 1u] < id) {
      sorted_min_x[k] = key;
      prev_k = key;
      continue;
    }
    uint32_t at = k;
    while (at > 0u) {
      float pk = sorted_min_x[at - 1u];
      uint32_t p = order[at - 1u];
      if (pk < key || (pk == key && p < id)) break;
      sorted_min_x[at] = pk;
      order[at] = p;
      at--;
    }
    sorted_min_x[at] = key;
    order[at] = id;
    prev_k = sorted_min_x[k];
  }

  for (uint32_t k = 0; k < BODIES; k++) {
    uint32_t id = order[k];
    sorted_max_x[k] = max_x_buf[id];
    sorted_y[k] = y[id];
    sorted_ey[k] = extent_y[id];
  }
  {
    const v128_t v_inf = wasm_f32x4_const_splat(__builtin_inff());
    const v128_t v_big = wasm_f32x4_const_splat(1e20f);
    const v128_t v_neg = wasm_f32x4_const_splat(-1.0f);
    for (uint32_t k = 0; k < 16u; k += 4u) {
      wasm_v128_store(sorted_min_x + BODIES + k, v_inf);
      wasm_v128_store(sorted_y + BODIES + k, v_big);
      wasm_v128_store(sorted_ey + BODIES + k, v_neg);
    }
  }

  // Fused 16-wide + 8-wide scalar-guarded SIMD128 sweep-and-prune.
  uint32_t count = 0u;
  uint32_t c1 = 0u;
  v128_t c1_v = wasm_i32x4_const_splat(0);

  for (uint32_t l = 0; l < BODIES; l++) {
    const float mx = sorted_max_x[l];
    const uint32_t a = order[l];
    const v128_t v_ya = wasm_f32x4_splat(sorted_y[l]);
    const v128_t v_eya = wasm_f32x4_splat(sorted_ey[l]);
    uint32_t r = l + 1u;

    while (sorted_min_x[r + 15u] <= mx) {
      c1 += 16u;
      v128_t y0 = wasm_f32x4_le(wasm_f32x4_abs(wasm_f32x4_sub(wasm_v128_load(sorted_y + r), v_ya)), wasm_f32x4_add(v_eya, wasm_v128_load(sorted_ey + r)));
      v128_t y1 = wasm_f32x4_le(wasm_f32x4_abs(wasm_f32x4_sub(wasm_v128_load(sorted_y + r + 4u), v_ya)), wasm_f32x4_add(v_eya, wasm_v128_load(sorted_ey + r + 4u)));
      v128_t y2 = wasm_f32x4_le(wasm_f32x4_abs(wasm_f32x4_sub(wasm_v128_load(sorted_y + r + 8u), v_ya)), wasm_f32x4_add(v_eya, wasm_v128_load(sorted_ey + r + 8u)));
      v128_t y3 = wasm_f32x4_le(wasm_f32x4_abs(wasm_f32x4_sub(wasm_v128_load(sorted_y + r + 12u), v_ya)), wasm_f32x4_add(v_eya, wasm_v128_load(sorted_ey + r + 12u)));
      if (__builtin_expect(wasm_v128_any_true(wasm_v128_or(wasm_v128_or(y0, y1), wasm_v128_or(y2, y3))), 0)) {
        uint32_t mask = (uint32_t)wasm_i8x16_bitmask(wasm_i8x16_narrow_i16x8(wasm_i16x8_narrow_i32x4(y0, y1), wasm_i16x8_narrow_i32x4(y2, y3)));
        do {
          uint32_t lane = (uint32_t)__builtin_ctz(mask);
          mask &= mask - 1u;
          if (__builtin_expect(count >= MAX_PAIRS, 0)) return 0xffffffffu;
          pair_a[count] = a;
          pair_b[count] = order[r + lane];
          count++;
        } while (mask);
      }
      r += 16u;
    }

    if (sorted_min_x[r + 7u] <= mx) {
      c1 += 8u;
      v128_t y0 = wasm_f32x4_le(wasm_f32x4_abs(wasm_f32x4_sub(wasm_v128_load(sorted_y + r), v_ya)), wasm_f32x4_add(v_eya, wasm_v128_load(sorted_ey + r)));
      v128_t y1 = wasm_f32x4_le(wasm_f32x4_abs(wasm_f32x4_sub(wasm_v128_load(sorted_y + r + 4u), v_ya)), wasm_f32x4_add(v_eya, wasm_v128_load(sorted_ey + r + 4u)));
      if (__builtin_expect(wasm_v128_any_true(wasm_v128_or(y0, y1)), 0)) {
        uint32_t mask = (uint32_t)wasm_i16x8_bitmask(wasm_i16x8_narrow_i32x4(y0, y1));
        do {
          uint32_t lane = (uint32_t)__builtin_ctz(mask);
          mask &= mask - 1u;
          if (__builtin_expect(count >= MAX_PAIRS, 0)) return 0xffffffffu;
          pair_a[count] = a;
          pair_b[count] = order[r + lane];
          count++;
        } while (mask);
      }
      r += 8u;
    }

    if (sorted_min_x[r] <= mx) {
      const v128_t v_mx = wasm_f32x4_splat(mx);
      v128_t x0 = wasm_f32x4_le(wasm_v128_load(sorted_min_x + r), v_mx);
      v128_t x1 = wasm_f32x4_le(wasm_v128_load(sorted_min_x + r + 4u), v_mx);
      c1_v = wasm_i32x4_sub(c1_v, wasm_i32x4_add(x0, x1));
      v128_t y0 = wasm_f32x4_le(wasm_f32x4_abs(wasm_f32x4_sub(wasm_v128_load(sorted_y + r), v_ya)), wasm_f32x4_add(v_eya, wasm_v128_load(sorted_ey + r)));
      v128_t y1 = wasm_f32x4_le(wasm_f32x4_abs(wasm_f32x4_sub(wasm_v128_load(sorted_y + r + 4u), v_ya)), wasm_f32x4_add(v_eya, wasm_v128_load(sorted_ey + r + 4u)));
      v128_t b0 = wasm_v128_and(x0, y0);
      v128_t b1 = wasm_v128_and(x1, y1);
      if (__builtin_expect(wasm_v128_any_true(wasm_v128_or(b0, b1)), 0)) {
        uint32_t mask = (uint32_t)wasm_i16x8_bitmask(wasm_i16x8_narrow_i32x4(b0, b1));
        do {
          uint32_t lane = (uint32_t)__builtin_ctz(mask);
          mask &= mask - 1u;
          if (__builtin_expect(count >= MAX_PAIRS, 0)) return 0xffffffffu;
          pair_a[count] = a;
          pair_b[count] = order[r + lane];
          count++;
        } while (mask);
      }
    }
  }
  c1 += (uint32_t)wasm_i32x4_extract_lane(c1_v, 0) + (uint32_t)wasm_i32x4_extract_lane(c1_v, 1) +
        (uint32_t)wasm_i32x4_extract_lane(c1_v, 2) + (uint32_t)wasm_i32x4_extract_lane(c1_v, 3);
  result.c[1] += c1;
  return count;
}

static void contact_velocity(const struct Manifold *__restrict m, uint32_t a, int32_t b, float restitution, float friction) {
  float rax = m->cx - x[a], ray = m->cy - y[a];
  float vax = vx[a] - omega[a] * ray, vay = vy[a] + omega[a] * rax;
  float inverse = inv_mass[a], rbx = 0.0f, rby = 0.0f, vbx = 0.0f, vby = 0.0f;
  if (b >= 0) {
    rbx = m->cx - x[b]; rby = m->cy - y[b];
    vbx = vx[b] - omega[b] * rby; vby = vy[b] + omega[b] * rbx;
    inverse += inv_mass[b];
  }
  float rna = cross(rax, ray, m->nx, m->ny);
  float denom = inverse + rna * rna * inv_inertia[a], rnb = 0.0f;
  if (b >= 0) {
    rnb = cross(rbx, rby, m->nx, m->ny);
    denom += rnb * rnb * inv_inertia[b];
  }
  float relx = vbx - vax, rely = vby - vay;
  float nv = relx * m->nx + rely * m->ny;
  if (nv >= 0.0f || denom <= 0.0f) return;
  float impulse = -(1.0f + restitution) * nv / denom;
  float ix = impulse * m->nx, iy = impulse * m->ny;
  vx[a] -= ix * inv_mass[a];
  vy[a] -= iy * inv_mass[a];
  omega[a] -= rna * impulse * inv_inertia[a];
  if (b >= 0) {
    vx[b] += ix * inv_mass[b];
    vy[b] += iy * inv_mass[b];
    omega[b] += rnb * impulse * inv_inertia[b];
  }
  result.c[5]++;
  if (rna != 0.0f) result.c[7]++;
  if (b >= 0 && rnb != 0.0f) result.c[7]++;

  float tx = -m->ny, ty = m->nx;
  float rta = cross(rax, ray, tx, ty);
  float tden = inverse + rta * rta * inv_inertia[a], rtb = 0.0f;
  if (b >= 0) {
    rtb = cross(rbx, rby, tx, ty);
    tden += rtb * rtb * inv_inertia[b];
  }
  float ti = clampf(-(relx * tx + rely * ty) / tden, -friction * impulse, friction * impulse);
  float fx = ti * tx, fy = ti * ty;
  vx[a] -= fx * inv_mass[a];
  vy[a] -= fy * inv_mass[a];
  omega[a] -= rta * ti * inv_inertia[a];
  if (b >= 0) {
    vx[b] += fx * inv_mass[b];
    vy[b] += fy * inv_mass[b];
    omega[b] += rtb * ti * inv_inertia[b];
  }
  result.c[6]++;
}

static inline void ground_velocity_pass(float restitution, float friction) {
  const v128_t v_zero = wasm_f32x4_const_splat(0.0f);
  struct Manifold m;
  for (uint32_t i = 0; i < BODIES; i += 4u) {
    v128_t lowest = wasm_f32x4_add(wasm_v128_load(y + i), wasm_v128_load(ground_ry + i));
    uint32_t gmask = (uint32_t)wasm_i32x4_bitmask(wasm_f32x4_lt(lowest, v_zero));
    if (gmask == 0u) continue;
    do {
      uint32_t lane = (uint32_t)__builtin_ctz(gmask);
      gmask &= gmask - 1u;
      uint32_t bi = i + lane;
      float su = sine[bi] > 0.0f ? -1.0f : 1.0f;
      float sv = cosine[bi] > 0.0f ? -1.0f : 1.0f;
      float rx = su * half_x[bi] * cosine[bi] + sv * half_y[bi] * -sine[bi];
      m.nx = 0.0f; m.ny = -1.0f;
      m.penetration = -(y[bi] + ground_ry[bi]);
      m.cx = x[bi] + rx; m.cy = 0.0f;
      result.c[3]++; result.c[4]++;
      contact_velocity(&m, bi, -1, restitution, friction);
    } while (gmask != 0u);
  }
}

static inline void ground_position_pass(void) {
  const v128_t v_zero = wasm_f32x4_const_splat(0.0f);
  uint32_t hits = 0u;
  uint32_t i = 0u;
  for (; i + 16u <= BODIES; i += 16u) {
    v128_t c0 = wasm_f32x4_lt(wasm_f32x4_add(wasm_v128_load(y + i), wasm_v128_load(ground_ry + i)), v_zero);
    v128_t c1 = wasm_f32x4_lt(wasm_f32x4_add(wasm_v128_load(y + i + 4u), wasm_v128_load(ground_ry + i + 4u)), v_zero);
    v128_t c2 = wasm_f32x4_lt(wasm_f32x4_add(wasm_v128_load(y + i + 8u), wasm_v128_load(ground_ry + i + 8u)), v_zero);
    v128_t c3 = wasm_f32x4_lt(wasm_f32x4_add(wasm_v128_load(y + i + 12u), wasm_v128_load(ground_ry + i + 12u)), v_zero);
    if (__builtin_expect(!wasm_v128_any_true(wasm_v128_or(wasm_v128_or(c0, c1), wasm_v128_or(c2, c3))), 1)) continue;
    v128_t m16 = wasm_i8x16_narrow_i16x8(wasm_i16x8_narrow_i32x4(c0, c1), wasm_i16x8_narrow_i32x4(c2, c3));
    uint32_t gmask = (uint32_t)wasm_i8x16_bitmask(m16);
    while (gmask != 0u) {
      uint32_t lane = (uint32_t)__builtin_ctz(gmask);
      gmask &= gmask - 1u;
      uint32_t bi = i + lane;
      hits++;
      float pen = -(y[bi] + ground_ry[bi]);
      float depth = pen - 0.001f;
      if (depth > 0.0f) {
        float im = inv_mass[bi];
        if (im > 0.0f) {
          float imp = depth / im;
          x[bi] -= (imp * 0.0f) * im;
          y[bi] -= (imp * -1.0f) * im;
        }
      }
    }
  }
  for (; i < BODIES; i += 4u) {
    v128_t lowest = wasm_f32x4_add(wasm_v128_load(y + i), wasm_v128_load(ground_ry + i));
    uint32_t gmask = (uint32_t)wasm_i32x4_bitmask(wasm_f32x4_lt(lowest, v_zero));
    while (gmask != 0u) {
      uint32_t lane = (uint32_t)__builtin_ctz(gmask);
      gmask &= gmask - 1u;
      uint32_t bi = i + lane;
      hits++;
      float pen = -(y[bi] + ground_ry[bi]);
      float depth = pen - 0.001f;
      if (depth > 0.0f) {
        float im = inv_mass[bi];
        if (im > 0.0f) {
          float imp = depth / im;
          x[bi] -= (imp * 0.0f) * im;
          y[bi] -= (imp * -1.0f) * im;
        }
      }
    }
  }
  result.c[3] += hits;
  result.c[4] += hits;
}

static inline void joint_geometry(uint32_t j, struct JointGeometry *__restrict g) {
  uint32_t a = joint_a[j], b = joint_b[j];
  float rax = local_ax[j] * cosine[a] + local_ay[j] * -sine[a];
  float ray = local_ax[j] * sine[a] + local_ay[j] * cosine[a];
  float rbx = local_bx[j] * cosine[b] + local_by[j] * -sine[b];
  float rby = local_bx[j] * sine[b] + local_by[j] * cosine[b];
  float dx = (x[b] + rbx) - (x[a] + rax);
  float dy = (y[b] + rby) - (y[a] + ray);
  float len = __builtin_sqrtf(dx * dx + dy * dy);
  g->a = a; g->b = b; g->rax = rax; g->ray = ray; g->rbx = rbx; g->rby = rby;
  g->length = len;
  g->nx = len > 0.000001f ? dx / len : 1.0f;
  g->ny = len > 0.000001f ? dy / len : 0.0f;
}

static void joint_velocity(uint32_t j, struct JointGeometry *__restrict g) {
  joint_geometry(j, g);
  uint32_t a = g->a, b = g->b;
  float vax = vx[a] - omega[a] * g->ray, vay = vy[a] + omega[a] * g->rax;
  float vbx = vx[b] - omega[b] * g->rby, vby = vy[b] + omega[b] * g->rbx;
  float rna = cross(g->rax, g->ray, g->nx, g->ny);
  float rnb = cross(g->rbx, g->rby, g->nx, g->ny);
  float den = inv_mass[a] + inv_mass[b] + rna * rna * inv_inertia[a] + rnb * rnb * inv_inertia[b];
  if (den <= 0.0f) return;
  float imp = -((vbx - vax) * g->nx + (vby - vay) * g->ny) / den;
  float ix = imp * g->nx, iy = imp * g->ny;
  vx[a] -= ix * inv_mass[a]; vy[a] -= iy * inv_mass[a]; omega[a] -= rna * imp * inv_inertia[a];
  vx[b] += ix * inv_mass[b]; vy[b] += iy * inv_mass[b]; omega[b] += rnb * imp * inv_inertia[b];
  result.c[8]++;
}

static void joint_position(uint32_t j, struct JointGeometry *__restrict g) {
  joint_geometry(j, g);
  uint32_t a = g->a, b = g->b;
  float den = inv_mass[a] + inv_mass[b];
  if (den <= 0.0f) return;
  float imp = clampf(g->length - joint_rest[j], -0.05f, 0.05f) * joint_stiffness[j] / den;
  float ix = imp * g->nx, iy = imp * g->ny;
  x[a] += ix * inv_mass[a]; y[a] += iy * inv_mass[a];
  x[b] -= ix * inv_mass[b]; y[b] -= iy * inv_mass[b];
  result.c[8]++;
}

static void snapshot(uint32_t cp) {
  uint32_t at = cp * STATE_VALUES;
  for (uint32_t i = 0; i < BODIES; i++) {
    result.checkpoints[at++] = x[i];
    result.checkpoints[at++] = y[i];
    result.checkpoints[at++] = angle[i];
    result.checkpoints[at++] = vx[i];
    result.checkpoints[at++] = vy[i];
    result.checkpoints[at++] = omega[i];
  }
}

__attribute__((visibility("default")))
int32_t run(uint32_t timesteps, uint32_t checkpoint_every) {
  if (u32_at(8) != 2u || u32_at(12) != BODIES || u32_at(16) > JOINTS || timesteps == 0u ||
      timesteps > 1800u || checkpoint_every == 0u ||
      (timesteps + checkpoint_every - 1u) / checkpoint_every > MAX_CHECKPOINTS) return 1;

  uint32_t joint_count = u32_at(16), vel_iters = u32_at(24), pos_iters = u32_at(28), torque_steps = u32_at(68);
  float dt = f32_at(40), gravity = f32_at(44), restitution = f32_at(48), friction = f32_at(52);
  float linear_damping = f32_at(60), angular_damping = f32_at(64);

  for (uint32_t i = 0; i < 16u; i++) ((uint32_t *)&result)[i] = 0u;
  for (uint32_t i = 0; i < BODIES; i++) {
    uint32_t o = HEADER_BYTES + i * BODY_WORDS * 4u;
    x[i] = f32_at(o); y[i] = f32_at(o + 4u); angle[i] = f32_at(o + 8u);
    vx[i] = f32_at(o + 12u); vy[i] = f32_at(o + 16u); omega[i] = f32_at(o + 20u);
    inv_mass[i] = f32_at(o + 24u); inv_inertia[i] = f32_at(o + 28u);
    half_x[i] = f32_at(o + 32u); half_y[i] = f32_at(o + 36u);
    torque[i] = f32_at(o + 40u);
    order[i] = i;
  }
  uint32_t jb = HEADER_BYTES + BODIES * BODY_WORDS * 4u;
  for (uint32_t j = 0; j < joint_count; j++) {
    uint32_t o = jb + j * JOINT_BYTES;
    joint_a[j] = u32_at(o); joint_b[j] = u32_at(o + 4u);
    local_ax[j] = f32_at(o + 8u); local_ay[j] = f32_at(o + 12u);
    local_bx[j] = f32_at(o + 16u); local_by[j] = f32_at(o + 20u);
    joint_rest[j] = f32_at(o + 24u); joint_stiffness[j] = f32_at(o + 28u);
  }

  struct Manifold m;
  struct JointGeometry g;
  uint32_t cp = 0u;
  const v128_t v_dt = wasm_f32x4_splat(dt);
  const v128_t v_gdt = wasm_f32x4_splat(gravity * dt);
  const v128_t v_ld = wasm_f32x4_splat(linear_damping);
  const v128_t v_ad = wasm_f32x4_splat(angular_damping);
  const v128_t v_zero = wasm_f32x4_const_splat(0.0f);

  for (uint32_t step = 0; step < timesteps; step++) {
    if (step < torque_steps) {
      uint32_t t_cnt = 0u;
      for (uint32_t i = 0; i < BODIES; i += 4u) {
        v128_t v_vy = wasm_f32x4_add(wasm_v128_load(vy + i), v_gdt);
        v128_t v_tq = wasm_v128_load(torque + i);
        v128_t v_om = wasm_v128_load(omega + i);
        v128_t nz = wasm_f32x4_ne(v_tq, v_zero);
        t_cnt += (uint32_t)__builtin_popcount((uint32_t)wasm_i32x4_bitmask(nz));
        v_om = wasm_v128_bitselect(
            wasm_f32x4_add(v_om, wasm_f32x4_mul(wasm_f32x4_mul(v_tq, wasm_v128_load(inv_inertia + i)), v_dt)),
            v_om, nz);
        v128_t v_vx = wasm_f32x4_mul(wasm_v128_load(vx + i), v_ld);
        v_vy = wasm_f32x4_mul(v_vy, v_ld);
        v_om = wasm_f32x4_mul(v_om, v_ad);
        wasm_v128_store(vx + i, v_vx); wasm_v128_store(vy + i, v_vy); wasm_v128_store(omega + i, v_om);
        wasm_v128_store(x + i, wasm_f32x4_add(wasm_v128_load(x + i), wasm_f32x4_mul(v_vx, v_dt)));
        wasm_v128_store(y + i, wasm_f32x4_add(wasm_v128_load(y + i), wasm_f32x4_mul(v_vy, v_dt)));
        wasm_v128_store(angle + i, wrap_f32x4(wasm_f32x4_add(wasm_v128_load(angle + i), wasm_f32x4_mul(v_om, v_dt))));
      }
      result.c[9] += t_cnt;
    } else {
      for (uint32_t i = 0; i < BODIES; i += 4u) {
        v128_t v_vx = wasm_f32x4_mul(wasm_v128_load(vx + i), v_ld);
        v128_t v_vy = wasm_f32x4_mul(wasm_f32x4_add(wasm_v128_load(vy + i), v_gdt), v_ld);
        v128_t v_om = wasm_f32x4_mul(wasm_v128_load(omega + i), v_ad);
        wasm_v128_store(vx + i, v_vx); wasm_v128_store(vy + i, v_vy); wasm_v128_store(omega + i, v_om);
        wasm_v128_store(x + i, wasm_f32x4_add(wasm_v128_load(x + i), wasm_f32x4_mul(v_vx, v_dt)));
        wasm_v128_store(y + i, wasm_f32x4_add(wasm_v128_load(y + i), wasm_f32x4_mul(v_vy, v_dt)));
        wasm_v128_store(angle + i, wrap_f32x4(wasm_f32x4_add(wasm_v128_load(angle + i), wasm_f32x4_mul(v_om, v_dt))));
      }
    }
    quantize_state_all();
    update_basis();
    uint32_t pairs = build_pairs_no_basis();
    if (pairs == 0xffffffffu) return 2;

    for (uint32_t it = 0; it < vel_iters; it++) {
      result.c[10]++;
      ground_velocity_pass(restitution, friction);
      result.c[2] += pairs;
      for (uint32_t p = 0; p < pairs; p++) {
        if (sat_full(pair_a[p], pair_b[p], &m)) {
          result.c[3]++; result.c[4]++;
          contact_velocity(&m, pair_a[p], (int32_t)pair_b[p], restitution, friction);
        }
      }
      for (uint32_t j = 0; j < joint_count; j++) joint_velocity(j, &g);
      for (uint32_t i = 0; i < BODIES; i += 4u) {
        wasm_v128_store(vx + i, quantize_f32x4(wasm_v128_load(vx + i)));
        wasm_v128_store(vy + i, quantize_f32x4(wasm_v128_load(vy + i)));
        wasm_v128_store(omega + i, quantize_f32x4(wasm_v128_load(omega + i)));
      }
    }

    for (uint32_t it = 0; it < pos_iters; it++) {
      result.c[11]++;
      pairs = build_pairs_no_basis();
      if (pairs == 0xffffffffu) return 2;
      ground_position_pass();
      result.c[2] += pairs;
      uint32_t sat_hits = 0u;
      for (uint32_t p = 0; p < pairs; p++) {
        sat_hits += sat_and_resolve_pos(pair_a[p], pair_b[p]);
      }
      result.c[3] += sat_hits;
      result.c[4] += sat_hits;
      for (uint32_t j = 0; j < joint_count; j++) joint_position(j, &g);
      ground_position_pass();
      quantize_state_xy();
    }

    result.c[0]++;
    if ((step + 1u) % checkpoint_every == 0u || step + 1u == timesteps) snapshot(cp++);
  }
  result.c[12] = cp * STATE_VALUES;
  return 0;
}
