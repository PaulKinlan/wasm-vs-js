// polybench_simd.ts — Track B AssemblyScript SIMD128 kernel for numeric.polybench-panel.v1.
//
// Bit-identical f64x2 SIMD128 vectorization of all 4 PolyBench kernels:
// - gemm: 2x8 register-blocked f64x2 accumulation hoisting alpha * A[i, k] out of
//   inner j loops while keeping strict ascending k = 0..nk-1 IEEE-754 f64 order.
// - cholesky: register-held inner accumulators (eliminating per-k memory reload/store),
//   2-wide f64x2.mul products subtracted sequentially lane0 then lane1, and f64x2
//   upper-triangle zeroing.
// - stencil5 / jacobi2d: 4-wide (2x f64x2) vectorized 5-point stencil with sliding
//   i64x2.shuffle horizontal neighbors preserving exact left-to-right sum order.
// Zero allocations, zero static data segments, zero runtime imports.

export function gemm(
  a: usize,
  b: usize,
  c: usize,
  ni: i32,
  nj: i32,
  nk: i32,
  alpha: f64,
  beta: f64,
): void {
  const vBeta: v128 = f64x2.splat(beta);
  const strideA: usize = (<usize>nk) << 3;
  const strideB: usize = (<usize>nj) << 3;

  let i: i32 = 0;
  for (; i + 2 <= ni; i += 2) {
    const aRow0: usize = a + (<usize>i) * strideA;
    const aRow1: usize = aRow0 + strideA;
    const cRow0: usize = c + (<usize>i) * strideB;
    const cRow1: usize = cRow0 + strideB;

    let j: i32 = 0;
    for (; j + 8 <= nj; j += 8) {
      const jb: usize = (<usize>j) << 3;
      let c00: v128 = f64x2.mul(v128.load(cRow0 + jb, 0), vBeta);
      let c01: v128 = f64x2.mul(v128.load(cRow0 + jb, 16), vBeta);
      let c02: v128 = f64x2.mul(v128.load(cRow0 + jb, 32), vBeta);
      let c03: v128 = f64x2.mul(v128.load(cRow0 + jb, 48), vBeta);
      let c10: v128 = f64x2.mul(v128.load(cRow1 + jb, 0), vBeta);
      let c11: v128 = f64x2.mul(v128.load(cRow1 + jb, 16), vBeta);
      let c12: v128 = f64x2.mul(v128.load(cRow1 + jb, 32), vBeta);
      let c13: v128 = f64x2.mul(v128.load(cRow1 + jb, 48), vBeta);

      let bp: usize = b + jb;
      for (let k: i32 = 0; k < nk; ++k, bp += strideB) {
        const kb: usize = (<usize>k) << 3;
        const s0: v128 = f64x2.splat(alpha * load<f64>(aRow0 + kb));
        const s1: v128 = f64x2.splat(alpha * load<f64>(aRow1 + kb));
        const b0: v128 = v128.load(bp, 0);
        const b1: v128 = v128.load(bp, 16);
        const b2: v128 = v128.load(bp, 32);
        const b3: v128 = v128.load(bp, 48);
        c00 = f64x2.add(c00, f64x2.mul(s0, b0));
        c01 = f64x2.add(c01, f64x2.mul(s0, b1));
        c02 = f64x2.add(c02, f64x2.mul(s0, b2));
        c03 = f64x2.add(c03, f64x2.mul(s0, b3));
        c10 = f64x2.add(c10, f64x2.mul(s1, b0));
        c11 = f64x2.add(c11, f64x2.mul(s1, b1));
        c12 = f64x2.add(c12, f64x2.mul(s1, b2));
        c13 = f64x2.add(c13, f64x2.mul(s1, b3));
      }

      v128.store(cRow0 + jb, c00, 0);
      v128.store(cRow0 + jb, c01, 16);
      v128.store(cRow0 + jb, c02, 32);
      v128.store(cRow0 + jb, c03, 48);
      v128.store(cRow1 + jb, c10, 0);
      v128.store(cRow1 + jb, c11, 16);
      v128.store(cRow1 + jb, c12, 32);
      v128.store(cRow1 + jb, c13, 48);
    }

    for (; j + 2 <= nj; j += 2) {
      const jb: usize = (<usize>j) << 3;
      let c0v: v128 = f64x2.mul(v128.load(cRow0 + jb), vBeta);
      let c1v: v128 = f64x2.mul(v128.load(cRow1 + jb), vBeta);
      let bp: usize = b + jb;
      for (let k: i32 = 0; k < nk; ++k, bp += strideB) {
        const kb: usize = (<usize>k) << 3;
        const bv: v128 = v128.load(bp);
        c0v = f64x2.add(c0v, f64x2.mul(f64x2.splat(alpha * load<f64>(aRow0 + kb)), bv));
        c1v = f64x2.add(c1v, f64x2.mul(f64x2.splat(alpha * load<f64>(aRow1 + kb)), bv));
      }
      v128.store(cRow0 + jb, c0v);
      v128.store(cRow1 + jb, c1v);
    }

    for (; j < nj; ++j) {
      const jb: usize = (<usize>j) << 3;
      let v0: f64 = load<f64>(cRow0 + jb) * beta;
      let v1: f64 = load<f64>(cRow1 + jb) * beta;
      let bp: usize = b + jb;
      for (let k: i32 = 0; k < nk; ++k, bp += strideB) {
        const kb: usize = (<usize>k) << 3;
        const bv: f64 = load<f64>(bp);
        v0 += (alpha * load<f64>(aRow0 + kb)) * bv;
        v1 += (alpha * load<f64>(aRow1 + kb)) * bv;
      }
      store<f64>(cRow0 + jb, v0);
      store<f64>(cRow1 + jb, v1);
    }
  }

  for (; i < ni; ++i) {
    const aRow: usize = a + (<usize>i) * strideA;
    const cRow: usize = c + (<usize>i) * strideB;
    let j: i32 = 0;
    for (; j + 2 <= nj; j += 2) {
      const jb: usize = (<usize>j) << 3;
      let cv: v128 = f64x2.mul(v128.load(cRow + jb), vBeta);
      let bp: usize = b + jb;
      for (let k: i32 = 0; k < nk; ++k, bp += strideB) {
        const sv: v128 = f64x2.splat(alpha * load<f64>(aRow + ((<usize>k) << 3)));
        cv = f64x2.add(cv, f64x2.mul(sv, v128.load(bp)));
      }
      v128.store(cRow + jb, cv);
    }
    for (; j < nj; ++j) {
      const jb: usize = (<usize>j) << 3;
      let cv: f64 = load<f64>(cRow + jb) * beta;
      let bp: usize = b + jb;
      for (let k: i32 = 0; k < nk; ++k, bp += strideB) {
        cv += (alpha * load<f64>(aRow + ((<usize>k) << 3))) * load<f64>(bp);
      }
      store<f64>(cRow + jb, cv);
    }
  }
}

export function cholesky(a: usize, n: i32): i32 {
  const vZero: v128 = f64x2(0.0, 0.0);
  const stride: usize = (<usize>n) << 3;

  for (let i: i32 = 0; i < n; ++i) {
    const rowI: usize = a + (<usize>i) * stride;
    for (let j: i32 = 0; j < i; ++j) {
      const rowJ: usize = a + (<usize>j) * stride;
      const jb: usize = (<usize>j) << 3;
      let sum: f64 = load<f64>(rowI + jb);
      let k: i32 = 0;
      for (; k + 4 <= j; k += 4) {
        const kb: usize = (<usize>k) << 3;
        const p0: v128 = f64x2.mul(v128.load(rowI + kb, 0), v128.load(rowJ + kb, 0));
        const p1: v128 = f64x2.mul(v128.load(rowI + kb, 16), v128.load(rowJ + kb, 16));
        sum -= f64x2.extract_lane(p0, 0);
        sum -= f64x2.extract_lane(p0, 1);
        sum -= f64x2.extract_lane(p1, 0);
        sum -= f64x2.extract_lane(p1, 1);
      }
      for (; k + 2 <= j; k += 2) {
        const kb: usize = (<usize>k) << 3;
        const p0: v128 = f64x2.mul(v128.load(rowI + kb), v128.load(rowJ + kb));
        sum -= f64x2.extract_lane(p0, 0);
        sum -= f64x2.extract_lane(p0, 1);
      }
      for (; k < j; ++k) {
        const kb: usize = (<usize>k) << 3;
        sum -= load<f64>(rowI + kb) * load<f64>(rowJ + kb);
      }
      store<f64>(rowI + jb, sum / load<f64>(rowJ + jb));
    }

    const ib: usize = (<usize>i) << 3;
    let diag: f64 = load<f64>(rowI + ib);
    let k: i32 = 0;
    for (; k + 4 <= i; k += 4) {
      const kb: usize = (<usize>k) << 3;
      const v0: v128 = v128.load(rowI + kb, 0);
      const v1: v128 = v128.load(rowI + kb, 16);
      const p0: v128 = f64x2.mul(v0, v0);
      const p1: v128 = f64x2.mul(v1, v1);
      diag -= f64x2.extract_lane(p0, 0);
      diag -= f64x2.extract_lane(p0, 1);
      diag -= f64x2.extract_lane(p1, 0);
      diag -= f64x2.extract_lane(p1, 1);
    }
    for (; k + 2 <= i; k += 2) {
      const kb: usize = (<usize>k) << 3;
      const v0: v128 = v128.load(rowI + kb);
      const p0: v128 = f64x2.mul(v0, v0);
      diag -= f64x2.extract_lane(p0, 0);
      diag -= f64x2.extract_lane(p0, 1);
    }
    for (; k < i; ++k) {
      const v: f64 = load<f64>(rowI + ((<usize>k) << 3));
      diag -= v * v;
    }
    if (!(diag > 0.0)) {
      store<f64>(rowI + ib, diag);
      return 0;
    }
    store<f64>(rowI + ib, Math.sqrt(diag));

    let j: i32 = i + 1;
    for (; j + 2 <= n; j += 2) {
      v128.store(rowI + ((<usize>j) << 3), vZero);
    }
    for (; j < n; ++j) {
      store<f64>(rowI + ((<usize>j) << 3), 0.0);
    }
  }
  return 1;
}

export function stencil5(a: usize, out: usize, n: i32): void {
  const v02: v128 = f64x2(0.2, 0.2);
  const stride: usize = (<usize>n) << 3;
  const lim: i32 = n - 1;

  for (let i: i32 = 1; i < lim; ++i) {
    const rowCurr: usize = a + (<usize>i) * stride;
    const rowPrev: usize = rowCurr - stride;
    const rowNext: usize = rowCurr + stride;
    const rowOut: usize = out + (<usize>i) * stride;

    let j: i32 = 1;
    if (lim >= 5) {
      let c0: v128 = v128.load(rowCurr + 8);
      let l0: v128 = v128.load(rowCurr);
      for (; j + 4 <= lim; j += 4) {
        const jb: usize = (<usize>j) << 3;
        const c1: v128 = v128.load(rowCurr + jb + 16);
        const c2: v128 = v128.load(rowCurr + jb + 32);

        const r0: v128 = i64x2.shuffle(c0, c1, 1, 2);
        const l1: v128 = r0;
        const r1: v128 = i64x2.shuffle(c1, c2, 1, 2);

        const u0: v128 = v128.load(rowPrev + jb, 0);
        const u1: v128 = v128.load(rowPrev + jb, 16);
        const d0: v128 = v128.load(rowNext + jb, 0);
        const d1: v128 = v128.load(rowNext + jb, 16);

        const s0: v128 = f64x2.add(f64x2.add(f64x2.add(f64x2.add(c0, l0), r0), u0), d0);
        const s1: v128 = f64x2.add(f64x2.add(f64x2.add(f64x2.add(c1, l1), r1), u1), d1);

        v128.store(rowOut + jb, f64x2.mul(v02, s0), 0);
        v128.store(rowOut + jb, f64x2.mul(v02, s1), 16);

        l0 = r1;
        c0 = c2;
      }
    }
    for (; j + 2 <= lim; j += 2) {
      const jb: usize = (<usize>j) << 3;
      const vc: v128 = v128.load(rowCurr + jb);
      const vl: v128 = v128.load(rowCurr + jb - 8);
      const vr: v128 = v128.load(rowCurr + jb + 8);
      const vu: v128 = v128.load(rowPrev + jb);
      const vd: v128 = v128.load(rowNext + jb);
      const vs: v128 = f64x2.add(f64x2.add(f64x2.add(f64x2.add(vc, vl), vr), vu), vd);
      v128.store(rowOut + jb, f64x2.mul(v02, vs));
    }
    for (; j < lim; ++j) {
      const jb: usize = (<usize>j) << 3;
      const sum: f64 = load<f64>(rowCurr + jb) + load<f64>(rowCurr + jb - 8) +
        load<f64>(rowCurr + jb + 8) + load<f64>(rowPrev + jb) + load<f64>(rowNext + jb);
      store<f64>(rowOut + jb, 0.2 * sum);
    }
  }
}

export function jacobi2d(a: usize, b: usize, n: i32, timesteps: i32): void {
  for (let t: i32 = 0; t < timesteps; ++t) {
    stencil5(a, b, n);
    stencil5(b, a, n);
  }
}
