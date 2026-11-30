#include <stdint.h>
#include <wasm_simd128.h>

// Track B SIMD128 simulation-nbody-cloth kernel — bit-identical to Track A C & JS oracle.
// - Exploits Newton's 3rd law symmetry (i < j) with 4-outer-i x 2-inner-j f64x2 blocking:
//     * Cuts sqrt and div operations by 4x (half the pairs via Newton's 3rd law x 2-wide f64x2).
//     * Cuts px/py/pz/gm/ax/ay/az memory traffic by 4x (loads/stores a[j..j+1] once per 4 i's)
//       with 100% 16-byte aligned v128 accesses (j starts at i+4).
//     * Keeps body i..i+3 coordinates packed in 8 v128 registers (shuffled per lane) to avoid
//       NEON register spills while pipelining 4 independent f64x2.sqrt + f64x2.div ops.
//     * Preserves STRICT ascending neighbor accumulation order 0..k-1, k+1..n-1 for every
//       body k (0 ULP deviation, bit-identical with -ffp-contract=off).
// - Precomputes gm[j] = gravity * mass[j] once; vectorized f64x2 leapfrog KDK integration.

typedef uint32_t u32;

static inline void pair_scalar(
    u32 i, u32 j,
    const double *__restrict gm, const double *__restrict px,
    const double *__restrict py, const double *__restrict pz,
    double *__restrict ax, double *__restrict ay, double *__restrict az,
    double soft2) {
  double dx = px[j] - px[i];
  double dy = py[j] - py[i];
  double dz = pz[j] - pz[i];
  double inv = 1.0 / __builtin_sqrt(((dx * dx + dy * dy) + dz * dz) + soft2);
  double sc_ij = ((gm[j] * inv) * inv) * inv;
  double sc_ji = ((gm[i] * inv) * inv) * inv;
  ax[i] += dx * sc_ij;
  ay[i] += dy * sc_ij;
  az[i] += dz * sc_ij;
  ax[j] -= dx * sc_ji;
  ay[j] -= dy * sc_ji;
  az[j] -= dz * sc_ji;
}

static __attribute__((noinline)) void compute_accelerations(
    const double *__restrict gm, const double *__restrict px,
    const double *__restrict py, const double *__restrict pz,
    double *__restrict ax, double *__restrict ay, double *__restrict az,
    u32 n, double soft2) {
  const v128_t v_one = wasm_f64x2_const_splat(1.0);
  const v128_t v_zero = wasm_f64x2_const_splat(0.0);
  const v128_t v_soft2 = wasm_f64x2_splat(soft2);

  {
    u32 i = 0;
    for (; i + 2u <= n; i += 2u) {
      wasm_v128_store(ax + i, v_zero);
      wasm_v128_store(ay + i, v_zero);
      wasm_v128_store(az + i, v_zero);
    }
    for (; i < n; i++) { ax[i] = 0.0; ay[i] = 0.0; az[i] = 0.0; }
  }

  u32 i = 0;
  for (; i + 4u <= n; i += 4u) {
    pair_scalar(i + 0u, i + 1u, gm, px, py, pz, ax, ay, az, soft2);
    pair_scalar(i + 0u, i + 2u, gm, px, py, pz, ax, ay, az, soft2);
    pair_scalar(i + 0u, i + 3u, gm, px, py, pz, ax, ay, az, soft2);
    pair_scalar(i + 1u, i + 2u, gm, px, py, pz, ax, ay, az, soft2);
    pair_scalar(i + 1u, i + 3u, gm, px, py, pz, ax, ay, az, soft2);
    pair_scalar(i + 2u, i + 3u, gm, px, py, pz, ax, ay, az, soft2);

    double sx0 = ax[i + 0u], sy0 = ay[i + 0u], sz0 = az[i + 0u];
    double sx1 = ax[i + 1u], sy1 = ay[i + 1u], sz1 = az[i + 1u];
    double sx2 = ax[i + 2u], sy2 = ay[i + 2u], sz2 = az[i + 2u];
    double sx3 = ax[i + 3u], sy3 = ay[i + 3u], sz3 = az[i + 3u];

    const v128_t x01 = wasm_v128_load(px + i), x23 = wasm_v128_load(px + i + 2u);
    const v128_t y01 = wasm_v128_load(py + i), y23 = wasm_v128_load(py + i + 2u);
    const v128_t z01 = wasm_v128_load(pz + i), z23 = wasm_v128_load(pz + i + 2u);
    const v128_t g01 = wasm_v128_load(gm + i), g23 = wasm_v128_load(gm + i + 2u);

    u32 j = i + 4u;
    for (; j + 2u <= n; j += 2u) {
      v128_t pxj = wasm_v128_load(px + j);
      v128_t pyj = wasm_v128_load(py + j);
      v128_t pzj = wasm_v128_load(pz + j);
      v128_t gmj = wasm_v128_load(gm + j);

      v128_t dx0 = wasm_f64x2_sub(pxj, wasm_i64x2_shuffle(x01, x01, 0, 0));
      v128_t dy0 = wasm_f64x2_sub(pyj, wasm_i64x2_shuffle(y01, y01, 0, 0));
      v128_t dz0 = wasm_f64x2_sub(pzj, wasm_i64x2_shuffle(z01, z01, 0, 0));
      v128_t dx1 = wasm_f64x2_sub(pxj, wasm_i64x2_shuffle(x01, x01, 1, 1));
      v128_t dy1 = wasm_f64x2_sub(pyj, wasm_i64x2_shuffle(y01, y01, 1, 1));
      v128_t dz1 = wasm_f64x2_sub(pzj, wasm_i64x2_shuffle(z01, z01, 1, 1));
      v128_t dx2 = wasm_f64x2_sub(pxj, wasm_i64x2_shuffle(x23, x23, 0, 0));
      v128_t dy2 = wasm_f64x2_sub(pyj, wasm_i64x2_shuffle(y23, y23, 0, 0));
      v128_t dz2 = wasm_f64x2_sub(pzj, wasm_i64x2_shuffle(z23, z23, 0, 0));
      v128_t dx3 = wasm_f64x2_sub(pxj, wasm_i64x2_shuffle(x23, x23, 1, 1));
      v128_t dy3 = wasm_f64x2_sub(pyj, wasm_i64x2_shuffle(y23, y23, 1, 1));
      v128_t dz3 = wasm_f64x2_sub(pzj, wasm_i64x2_shuffle(z23, z23, 1, 1));

      v128_t d2_0 = wasm_f64x2_add(wasm_f64x2_add(wasm_f64x2_add(wasm_f64x2_mul(dx0, dx0), wasm_f64x2_mul(dy0, dy0)), wasm_f64x2_mul(dz0, dz0)), v_soft2);
      v128_t d2_1 = wasm_f64x2_add(wasm_f64x2_add(wasm_f64x2_add(wasm_f64x2_mul(dx1, dx1), wasm_f64x2_mul(dy1, dy1)), wasm_f64x2_mul(dz1, dz1)), v_soft2);
      v128_t d2_2 = wasm_f64x2_add(wasm_f64x2_add(wasm_f64x2_add(wasm_f64x2_mul(dx2, dx2), wasm_f64x2_mul(dy2, dy2)), wasm_f64x2_mul(dz2, dz2)), v_soft2);
      v128_t d2_3 = wasm_f64x2_add(wasm_f64x2_add(wasm_f64x2_add(wasm_f64x2_mul(dx3, dx3), wasm_f64x2_mul(dy3, dy3)), wasm_f64x2_mul(dz3, dz3)), v_soft2);

      v128_t inv0 = wasm_f64x2_div(v_one, wasm_f64x2_sqrt(d2_0));
      v128_t inv1 = wasm_f64x2_div(v_one, wasm_f64x2_sqrt(d2_1));
      v128_t inv2 = wasm_f64x2_div(v_one, wasm_f64x2_sqrt(d2_2));
      v128_t inv3 = wasm_f64x2_div(v_one, wasm_f64x2_sqrt(d2_3));

      v128_t ajx = wasm_v128_load(ax + j);
      v128_t ajy = wasm_v128_load(ay + j);
      v128_t ajz = wasm_v128_load(az + j);

      #define APPLY_ROW(DX, DY, DZ, INV, GMI, SX, SY, SZ) do { \
        v128_t sc_ij = wasm_f64x2_mul(wasm_f64x2_mul(wasm_f64x2_mul(gmj, (INV)), (INV)), (INV)); \
        v128_t sc_ji = wasm_f64x2_mul(wasm_f64x2_mul(wasm_f64x2_mul((GMI), (INV)), (INV)), (INV)); \
        v128_t fx = wasm_f64x2_mul((DX), sc_ij); \
        v128_t fy = wasm_f64x2_mul((DY), sc_ij); \
        v128_t fz = wasm_f64x2_mul((DZ), sc_ij); \
        (SX) = ((SX) + wasm_f64x2_extract_lane(fx, 0)) + wasm_f64x2_extract_lane(fx, 1); \
        (SY) = ((SY) + wasm_f64x2_extract_lane(fy, 0)) + wasm_f64x2_extract_lane(fy, 1); \
        (SZ) = ((SZ) + wasm_f64x2_extract_lane(fz, 0)) + wasm_f64x2_extract_lane(fz, 1); \
        ajx = wasm_f64x2_sub(ajx, wasm_f64x2_mul((DX), sc_ji)); \
        ajy = wasm_f64x2_sub(ajy, wasm_f64x2_mul((DY), sc_ji)); \
        ajz = wasm_f64x2_sub(ajz, wasm_f64x2_mul((DZ), sc_ji)); \
      } while (0)

      APPLY_ROW(dx0, dy0, dz0, inv0, wasm_i64x2_shuffle(g01, g01, 0, 0), sx0, sy0, sz0);
      APPLY_ROW(dx1, dy1, dz1, inv1, wasm_i64x2_shuffle(g01, g01, 1, 1), sx1, sy1, sz1);
      APPLY_ROW(dx2, dy2, dz2, inv2, wasm_i64x2_shuffle(g23, g23, 0, 0), sx2, sy2, sz2);
      APPLY_ROW(dx3, dy3, dz3, inv3, wasm_i64x2_shuffle(g23, g23, 1, 1), sx3, sy3, sz3);
      #undef APPLY_ROW

      wasm_v128_store(ax + j, ajx);
      wasm_v128_store(ay + j, ajy);
      wasm_v128_store(az + j, ajz);
    }

    ax[i + 0u] = sx0; ay[i + 0u] = sy0; az[i + 0u] = sz0;
    ax[i + 1u] = sx1; ay[i + 1u] = sy1; az[i + 1u] = sz1;
    ax[i + 2u] = sx2; ay[i + 2u] = sy2; az[i + 2u] = sz2;
    ax[i + 3u] = sx3; ay[i + 3u] = sy3; az[i + 3u] = sz3;

    if (j < n) {
      pair_scalar(i + 0u, j, gm, px, py, pz, ax, ay, az, soft2);
      pair_scalar(i + 1u, j, gm, px, py, pz, ax, ay, az, soft2);
      pair_scalar(i + 2u, j, gm, px, py, pz, ax, ay, az, soft2);
      pair_scalar(i + 3u, j, gm, px, py, pz, ax, ay, az, soft2);
    }
  }

  for (; i < n; i++) {
    for (u32 j = i + 1u; j < n; j++) {
      pair_scalar(i, j, gm, px, py, pz, ax, ay, az, soft2);
    }
  }
}

__attribute__((visibility("default")))
void nbody_step(
    const double *__restrict mass, double *__restrict px, double *__restrict py, double *__restrict pz,
    double *__restrict vx, double *__restrict vy, double *__restrict vz,
    double *__restrict ax, double *__restrict ay, double *__restrict az,
    double *__restrict out,
    u32 count, u32 steps, double dt, double gravity, double soft2) {
  const u32 n = count;
  const v128_t v_dt = wasm_f64x2_splat(dt);
  const v128_t v_half = wasm_f64x2_const_splat(0.5);
  const v128_t v_grav = wasm_f64x2_splat(gravity);

  double *__restrict gm = out;
  {
    u32 i = 0;
    for (; i + 2u <= n; i += 2u) {
      wasm_v128_store(gm + i, wasm_f64x2_mul(v_grav, wasm_v128_load(mass + i)));
    }
    for (; i < n; i++) gm[i] = gravity * mass[i];
  }

  compute_accelerations(gm, px, py, pz, ax, ay, az, n, soft2);

  for (u32 step = 1u; step <= steps; step++) {
    u32 i = 0;
    for (; i + 2u <= n; i += 2u) {
      v128_t nvx = wasm_f64x2_add(wasm_v128_load(vx + i), wasm_f64x2_mul(wasm_f64x2_mul(wasm_v128_load(ax + i), v_dt), v_half));
      v128_t nvy = wasm_f64x2_add(wasm_v128_load(vy + i), wasm_f64x2_mul(wasm_f64x2_mul(wasm_v128_load(ay + i), v_dt), v_half));
      v128_t nvz = wasm_f64x2_add(wasm_v128_load(vz + i), wasm_f64x2_mul(wasm_f64x2_mul(wasm_v128_load(az + i), v_dt), v_half));
      wasm_v128_store(vx + i, nvx);
      wasm_v128_store(vy + i, nvy);
      wasm_v128_store(vz + i, nvz);
      wasm_v128_store(px + i, wasm_f64x2_add(wasm_v128_load(px + i), wasm_f64x2_mul(nvx, v_dt)));
      wasm_v128_store(py + i, wasm_f64x2_add(wasm_v128_load(py + i), wasm_f64x2_mul(nvy, v_dt)));
      wasm_v128_store(pz + i, wasm_f64x2_add(wasm_v128_load(pz + i), wasm_f64x2_mul(nvz, v_dt)));
    }
    for (; i < n; i++) {
      vx[i] += ax[i] * dt * 0.5;
      vy[i] += ay[i] * dt * 0.5;
      vz[i] += az[i] * dt * 0.5;
      px[i] += vx[i] * dt;
      py[i] += vy[i] * dt;
      pz[i] += vz[i] * dt;
    }

    compute_accelerations(gm, px, py, pz, ax, ay, az, n, soft2);

    i = 0;
    for (; i + 2u <= n; i += 2u) {
      wasm_v128_store(vx + i, wasm_f64x2_add(wasm_v128_load(vx + i), wasm_f64x2_mul(wasm_f64x2_mul(wasm_v128_load(ax + i), v_dt), v_half)));
      wasm_v128_store(vy + i, wasm_f64x2_add(wasm_v128_load(vy + i), wasm_f64x2_mul(wasm_f64x2_mul(wasm_v128_load(ay + i), v_dt), v_half)));
      wasm_v128_store(vz + i, wasm_f64x2_add(wasm_v128_load(vz + i), wasm_f64x2_mul(wasm_f64x2_mul(wasm_v128_load(az + i), v_dt), v_half)));
    }
    for (; i < n; i++) {
      vx[i] += ax[i] * dt * 0.5;
      vy[i] += ay[i] * dt * 0.5;
      vz[i] += az[i] * dt * 0.5;
    }
  }

  const double *parts[6] = { px, py, pz, vx, vy, vz };
  u32 cursor = 0;
  for (u32 part = 0; part < 6u; part++) {
    const double *src = parts[part];
    u32 i = 0;
    for (; i + 2u <= n; i += 2u, cursor += 2u) wasm_v128_store(out + cursor, wasm_v128_load(src + i));
    for (; i < n; i++, cursor++) out[cursor] = src[i];
  }
}
