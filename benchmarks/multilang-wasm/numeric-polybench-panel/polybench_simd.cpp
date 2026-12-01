// polybench_simd.cpp - Track B C++ SIMD128 variant of polybench.cpp
// - 2x8 + 2x2 register-blocked f64x2 GEMM hoisting alpha * A[i, k] in strict ascending k order.
// - Cholesky with 4-wide/2-wide f64x2.mul subtracted sequentially lane-by-lane + f64x2 upper zeroing.
// - 4-wide (2x f64x2) stencil5 / jacobi2d with sliding i64x2.shuffle horizontal neighbors preserving
//   exact left-to-right IEEE-754 f64 addition order (0 ULP, bit-identical).

#include <stdint.h>
#include <wasm_simd128.h>

extern "C" {

__attribute__((visibility("default"), export_name("gemm")))
void gemm(
    const double* __restrict a,
    const double* __restrict b,
    double* __restrict c,
    int ni, int nj, int nk,
    double alpha, double beta) {
  const v128_t v_beta = wasm_f64x2_splat(beta);

  int i = 0;
  for (; i + 2 <= ni; i += 2) {
    double* c0 = c + (i + 0) * nj;
    double* c1 = c + (i + 1) * nj;
    const double* a0 = a + (i + 0) * nk;
    const double* a1 = a + (i + 1) * nk;

    int j = 0;
    for (; j + 8 <= nj; j += 8) {
      v128_t r00 = wasm_f64x2_mul(wasm_v128_load(c0 + j + 0), v_beta);
      v128_t r01 = wasm_f64x2_mul(wasm_v128_load(c0 + j + 2), v_beta);
      v128_t r02 = wasm_f64x2_mul(wasm_v128_load(c0 + j + 4), v_beta);
      v128_t r03 = wasm_f64x2_mul(wasm_v128_load(c0 + j + 6), v_beta);

      v128_t r10 = wasm_f64x2_mul(wasm_v128_load(c1 + j + 0), v_beta);
      v128_t r11 = wasm_f64x2_mul(wasm_v128_load(c1 + j + 2), v_beta);
      v128_t r12 = wasm_f64x2_mul(wasm_v128_load(c1 + j + 4), v_beta);
      v128_t r13 = wasm_f64x2_mul(wasm_v128_load(c1 + j + 6), v_beta);

      const double* bk = b + j;
      for (int k = 0; k < nk; ++k, bk += nj) {
        v128_t s0 = wasm_f64x2_splat(alpha * a0[k]);
        v128_t s1 = wasm_f64x2_splat(alpha * a1[k]);
        v128_t b0 = wasm_v128_load(bk + 0);
        v128_t b1 = wasm_v128_load(bk + 2);
        v128_t b2 = wasm_v128_load(bk + 4);
        v128_t b3 = wasm_v128_load(bk + 6);

        r00 = wasm_f64x2_add(r00, wasm_f64x2_mul(s0, b0));
        r01 = wasm_f64x2_add(r01, wasm_f64x2_mul(s0, b1));
        r02 = wasm_f64x2_add(r02, wasm_f64x2_mul(s0, b2));
        r03 = wasm_f64x2_add(r03, wasm_f64x2_mul(s0, b3));

        r10 = wasm_f64x2_add(r10, wasm_f64x2_mul(s1, b0));
        r11 = wasm_f64x2_add(r11, wasm_f64x2_mul(s1, b1));
        r12 = wasm_f64x2_add(r12, wasm_f64x2_mul(s1, b2));
        r13 = wasm_f64x2_add(r13, wasm_f64x2_mul(s1, b3));
      }

      wasm_v128_store(c0 + j + 0, r00);
      wasm_v128_store(c0 + j + 2, r01);
      wasm_v128_store(c0 + j + 4, r02);
      wasm_v128_store(c0 + j + 6, r03);
      wasm_v128_store(c1 + j + 0, r10);
      wasm_v128_store(c1 + j + 2, r11);
      wasm_v128_store(c1 + j + 4, r12);
      wasm_v128_store(c1 + j + 6, r13);
    }

    for (; j + 2 <= nj; j += 2) {
      v128_t r0 = wasm_f64x2_mul(wasm_v128_load(c0 + j), v_beta);
      v128_t r1 = wasm_f64x2_mul(wasm_v128_load(c1 + j), v_beta);
      const double* bk = b + j;
      for (int k = 0; k < nk; ++k, bk += nj) {
        v128_t bv = wasm_v128_load(bk);
        r0 = wasm_f64x2_add(r0, wasm_f64x2_mul(wasm_f64x2_splat(alpha * a0[k]), bv));
        r1 = wasm_f64x2_add(r1, wasm_f64x2_mul(wasm_f64x2_splat(alpha * a1[k]), bv));
      }
      wasm_v128_store(c0 + j, r0);
      wasm_v128_store(c1 + j, r1);
    }

    for (; j < nj; ++j) {
      double t0 = c0[j] * beta;
      double t1 = c1[j] * beta;
      const double* bk = b + j;
      for (int k = 0; k < nk; ++k, bk += nj) {
        double bv = *bk;
        t0 += (alpha * a0[k]) * bv;
        t1 += (alpha * a1[k]) * bv;
      }
      c0[j] = t0;
      c1[j] = t1;
    }
  }

  for (; i < ni; ++i) {
    double* row_c = c + i * nj;
    const double* row_a = a + i * nk;
    int j = 0;
    for (; j + 2 <= nj; j += 2) {
      v128_t rv = wasm_f64x2_mul(wasm_v128_load(row_c + j), v_beta);
      const double* bk = b + j;
      for (int k = 0; k < nk; ++k, bk += nj) {
        rv = wasm_f64x2_add(rv, wasm_f64x2_mul(wasm_f64x2_splat(alpha * row_a[k]), wasm_v128_load(bk)));
      }
      wasm_v128_store(row_c + j, rv);
    }
    for (; j < nj; ++j) {
      double t = row_c[j] * beta;
      const double* bk = b + j;
      for (int k = 0; k < nk; ++k, bk += nj) {
        t += (alpha * row_a[k]) * (*bk);
      }
      row_c[j] = t;
    }
  }
}

__attribute__((visibility("default"), export_name("cholesky")))
int cholesky(double* __restrict a, int n) {
  const v128_t v_zero = wasm_f64x2_const_splat(0.0);
  for (int i = 0; i < n; ++i) {
    double* row_i = a + i * n;
    for (int j = 0; j < i; ++j) {
      const double* row_j = a + j * n;
      double sum = row_i[j];
      int k = 0;
      for (; k + 4 <= j; k += 4) {
        v128_t p0 = wasm_f64x2_mul(wasm_v128_load(row_i + k + 0), wasm_v128_load(row_j + k + 0));
        v128_t p1 = wasm_f64x2_mul(wasm_v128_load(row_i + k + 2), wasm_v128_load(row_j + k + 2));
        sum -= wasm_f64x2_extract_lane(p0, 0);
        sum -= wasm_f64x2_extract_lane(p0, 1);
        sum -= wasm_f64x2_extract_lane(p1, 0);
        sum -= wasm_f64x2_extract_lane(p1, 1);
      }
      for (; k + 2 <= j; k += 2) {
        v128_t p0 = wasm_f64x2_mul(wasm_v128_load(row_i + k), wasm_v128_load(row_j + k));
        sum -= wasm_f64x2_extract_lane(p0, 0);
        sum -= wasm_f64x2_extract_lane(p0, 1);
      }
      for (; k < j; ++k) {
        sum -= row_i[k] * row_j[k];
      }
      row_i[j] = sum / row_j[j];
    }

    double diag = row_i[i];
    int k = 0;
    for (; k + 4 <= i; k += 4) {
      v128_t v0 = wasm_v128_load(row_i + k + 0);
      v128_t v1 = wasm_v128_load(row_i + k + 2);
      v128_t p0 = wasm_f64x2_mul(v0, v0);
      v128_t p1 = wasm_f64x2_mul(v1, v1);
      diag -= wasm_f64x2_extract_lane(p0, 0);
      diag -= wasm_f64x2_extract_lane(p0, 1);
      diag -= wasm_f64x2_extract_lane(p1, 0);
      diag -= wasm_f64x2_extract_lane(p1, 1);
    }
    for (; k + 2 <= i; k += 2) {
      v128_t v0 = wasm_v128_load(row_i + k);
      v128_t p0 = wasm_f64x2_mul(v0, v0);
      diag -= wasm_f64x2_extract_lane(p0, 0);
      diag -= wasm_f64x2_extract_lane(p0, 1);
    }
    for (; k < i; ++k) {
      double v = row_i[k];
      diag -= v * v;
    }
    if (!(diag > 0.0)) {
      row_i[i] = diag;
      return 0;
    }
    row_i[i] = __builtin_sqrt(diag);

    int j = i + 1;
    for (; j + 2 <= n; j += 2) {
      wasm_v128_store(row_i + j, v_zero);
    }
    for (; j < n; ++j) {
      row_i[j] = 0.0;
    }
  }
  return 1;
}

__attribute__((visibility("default"), export_name("stencil5")))
void stencil5(const double* __restrict a, double* __restrict out, int n) {
  const v128_t v_02 = wasm_f64x2_const_splat(0.2);
  const int end = n - 1;
  for (int i = 1; i < end; ++i) {
    const double* row_curr = a + i * n;
    const double* row_prev = row_curr - n;
    const double* row_next = row_curr + n;
    double* row_out = out + i * n;

    int j = 1;
    if (end >= 5) {
      v128_t c0 = wasm_v128_load(row_curr + 1);
      v128_t l0 = wasm_v128_load(row_curr + 0);
      for (; j + 4 <= end; j += 4) {
        v128_t c1 = wasm_v128_load(row_curr + j + 2);
        v128_t c2 = wasm_v128_load(row_curr + j + 4);

        v128_t r0 = wasm_i64x2_shuffle(c0, c1, 1, 2);
        v128_t l1 = r0;
        v128_t r1 = wasm_i64x2_shuffle(c1, c2, 1, 2);

        v128_t u0 = wasm_v128_load(row_prev + j + 0);
        v128_t u1 = wasm_v128_load(row_prev + j + 2);
        v128_t d0 = wasm_v128_load(row_next + j + 0);
        v128_t d1 = wasm_v128_load(row_next + j + 2);

        v128_t s0 = wasm_f64x2_add(wasm_f64x2_add(wasm_f64x2_add(wasm_f64x2_add(c0, l0), r0), u0), d0);
        v128_t s1 = wasm_f64x2_add(wasm_f64x2_add(wasm_f64x2_add(wasm_f64x2_add(c1, l1), r1), u1), d1);

        wasm_v128_store(row_out + j + 0, wasm_f64x2_mul(v_02, s0));
        wasm_v128_store(row_out + j + 2, wasm_f64x2_mul(v_02, s1));

        l0 = r1;
        c0 = c2;
      }
    }
    for (; j + 2 <= end; j += 2) {
      v128_t vc = wasm_v128_load(row_curr + j);
      v128_t vl = wasm_v128_load(row_curr + j - 1);
      v128_t vr = wasm_v128_load(row_curr + j + 1);
      v128_t vu = wasm_v128_load(row_prev + j);
      v128_t vd = wasm_v128_load(row_next + j);
      v128_t vs = wasm_f64x2_add(wasm_f64x2_add(wasm_f64x2_add(wasm_f64x2_add(vc, vl), vr), vu), vd);
      wasm_v128_store(row_out + j, wasm_f64x2_mul(v_02, vs));
    }
    for (; j < end; ++j) {
      row_out[j] = 0.2 * (row_curr[j] + row_curr[j - 1] + row_curr[j + 1] + row_prev[j] + row_next[j]);
    }
  }
}

__attribute__((visibility("default"), export_name("jacobi2d")))
void jacobi2d(double* __restrict a, double* __restrict b, int n, int timesteps) {
  for (int t = 0; t < timesteps; ++t) {
    stencil5(a, b, n);
    stencil5(b, a, n);
  }
}

}  // extern "C"
