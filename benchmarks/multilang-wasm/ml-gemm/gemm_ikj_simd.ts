// gemm_ikj_simd.ts — Track B AssemblyScript SIMD128 kernel for ml.gemm.v1.
//
// Register-blocked i/k/j GEMM with 4x16 f32x4 SIMD128 accumulation (4 rows of A
// sharing 16 contiguous columns of B = 4 v128 loads per k step, 4x k-unrolled
// with v128 loads of A and i32x4.shuffle lane splats).
//
// Bit-identical to the strict-f32 oracle: every output cell (i, j) starts at
// C0[i][j], accumulates A[i][t] * B[t][j] in strict ascending t = 0..k-1 order
// with unfused f32x4.mul + f32x4.add, and normalizes -0 to +0 via +0.0f.
// Zero allocations, zero static data segments, zero runtime imports.

export function gemm(
  a: usize,
  b: usize,
  c0: usize,
  out: usize,
  m: u32,
  n: u32,
  k: u32,
): void {
  const vZero: v128 = f32x4(0.0, 0.0, 0.0, 0.0);
  const strideABytes: usize = (<usize>k) << 2;
  const strideBBytes: usize = (<usize>n) << 2;

  let i: u32 = 0;
  for (; i + 4 <= m; i += 4) {
    const a0: usize = a + (<usize>i) * strideABytes;
    const a1: usize = a0 + strideABytes;
    const a2: usize = a1 + strideABytes;
    const a3: usize = a2 + strideABytes;

    const cRow0: usize = c0 + (<usize>i) * strideBBytes;
    const cRow1: usize = cRow0 + strideBBytes;
    const cRow2: usize = cRow1 + strideBBytes;
    const cRow3: usize = cRow2 + strideBBytes;

    const oRow0: usize = out + (<usize>i) * strideBBytes;
    const oRow1: usize = oRow0 + strideBBytes;
    const oRow2: usize = oRow1 + strideBBytes;
    const oRow3: usize = oRow2 + strideBBytes;

    let j: u32 = 0;
    for (; j + 16 <= n; j += 16) {
      const jBytes: usize = (<usize>j) << 2;
      let c00: v128 = v128.load(cRow0 + jBytes, 0);
      let c01: v128 = v128.load(cRow0 + jBytes, 16);
      let c02: v128 = v128.load(cRow0 + jBytes, 32);
      let c03: v128 = v128.load(cRow0 + jBytes, 48);

      let c10: v128 = v128.load(cRow1 + jBytes, 0);
      let c11: v128 = v128.load(cRow1 + jBytes, 16);
      let c12: v128 = v128.load(cRow1 + jBytes, 32);
      let c13: v128 = v128.load(cRow1 + jBytes, 48);

      let c20: v128 = v128.load(cRow2 + jBytes, 0);
      let c21: v128 = v128.load(cRow2 + jBytes, 16);
      let c22: v128 = v128.load(cRow2 + jBytes, 32);
      let c23: v128 = v128.load(cRow2 + jBytes, 48);

      let c30: v128 = v128.load(cRow3 + jBytes, 0);
      let c31: v128 = v128.load(cRow3 + jBytes, 16);
      let c32: v128 = v128.load(cRow3 + jBytes, 32);
      let c33: v128 = v128.load(cRow3 + jBytes, 48);

      let bp: usize = b + jBytes;
      let t: u32 = 0;
      for (; t + 4 <= k; t += 4) {
        const tBytes: usize = (<usize>t) << 2;
        const r0: v128 = v128.load(a0 + tBytes);
        const r1: v128 = v128.load(a1 + tBytes);
        const r2: v128 = v128.load(a2 + tBytes);
        const r3: v128 = v128.load(a3 + tBytes);

        // t + 0
        {
          const w0: v128 = v128.load(bp, 0);
          const w1: v128 = v128.load(bp, 16);
          const w2: v128 = v128.load(bp, 32);
          const w3: v128 = v128.load(bp, 48);
          const va0: v128 = i32x4.shuffle(r0, r0, 0, 0, 0, 0);
          const va1: v128 = i32x4.shuffle(r1, r1, 0, 0, 0, 0);
          const va2: v128 = i32x4.shuffle(r2, r2, 0, 0, 0, 0);
          const va3: v128 = i32x4.shuffle(r3, r3, 0, 0, 0, 0);
          c00 = f32x4.add(c00, f32x4.mul(va0, w0));
          c01 = f32x4.add(c01, f32x4.mul(va0, w1));
          c02 = f32x4.add(c02, f32x4.mul(va0, w2));
          c03 = f32x4.add(c03, f32x4.mul(va0, w3));
          c10 = f32x4.add(c10, f32x4.mul(va1, w0));
          c11 = f32x4.add(c11, f32x4.mul(va1, w1));
          c12 = f32x4.add(c12, f32x4.mul(va1, w2));
          c13 = f32x4.add(c13, f32x4.mul(va1, w3));
          c20 = f32x4.add(c20, f32x4.mul(va2, w0));
          c21 = f32x4.add(c21, f32x4.mul(va2, w1));
          c22 = f32x4.add(c22, f32x4.mul(va2, w2));
          c23 = f32x4.add(c23, f32x4.mul(va2, w3));
          c30 = f32x4.add(c30, f32x4.mul(va3, w0));
          c31 = f32x4.add(c31, f32x4.mul(va3, w1));
          c32 = f32x4.add(c32, f32x4.mul(va3, w2));
          c33 = f32x4.add(c33, f32x4.mul(va3, w3));
          bp += strideBBytes;
        }
        // t + 1
        {
          const w0: v128 = v128.load(bp, 0);
          const w1: v128 = v128.load(bp, 16);
          const w2: v128 = v128.load(bp, 32);
          const w3: v128 = v128.load(bp, 48);
          const va0: v128 = i32x4.shuffle(r0, r0, 1, 1, 1, 1);
          const va1: v128 = i32x4.shuffle(r1, r1, 1, 1, 1, 1);
          const va2: v128 = i32x4.shuffle(r2, r2, 1, 1, 1, 1);
          const va3: v128 = i32x4.shuffle(r3, r3, 1, 1, 1, 1);
          c00 = f32x4.add(c00, f32x4.mul(va0, w0));
          c01 = f32x4.add(c01, f32x4.mul(va0, w1));
          c02 = f32x4.add(c02, f32x4.mul(va0, w2));
          c03 = f32x4.add(c03, f32x4.mul(va0, w3));
          c10 = f32x4.add(c10, f32x4.mul(va1, w0));
          c11 = f32x4.add(c11, f32x4.mul(va1, w1));
          c12 = f32x4.add(c12, f32x4.mul(va1, w2));
          c13 = f32x4.add(c13, f32x4.mul(va1, w3));
          c20 = f32x4.add(c20, f32x4.mul(va2, w0));
          c21 = f32x4.add(c21, f32x4.mul(va2, w1));
          c22 = f32x4.add(c22, f32x4.mul(va2, w2));
          c23 = f32x4.add(c23, f32x4.mul(va2, w3));
          c30 = f32x4.add(c30, f32x4.mul(va3, w0));
          c31 = f32x4.add(c31, f32x4.mul(va3, w1));
          c32 = f32x4.add(c32, f32x4.mul(va3, w2));
          c33 = f32x4.add(c33, f32x4.mul(va3, w3));
          bp += strideBBytes;
        }
        // t + 2
        {
          const w0: v128 = v128.load(bp, 0);
          const w1: v128 = v128.load(bp, 16);
          const w2: v128 = v128.load(bp, 32);
          const w3: v128 = v128.load(bp, 48);
          const va0: v128 = i32x4.shuffle(r0, r0, 2, 2, 2, 2);
          const va1: v128 = i32x4.shuffle(r1, r1, 2, 2, 2, 2);
          const va2: v128 = i32x4.shuffle(r2, r2, 2, 2, 2, 2);
          const va3: v128 = i32x4.shuffle(r3, r3, 2, 2, 2, 2);
          c00 = f32x4.add(c00, f32x4.mul(va0, w0));
          c01 = f32x4.add(c01, f32x4.mul(va0, w1));
          c02 = f32x4.add(c02, f32x4.mul(va0, w2));
          c03 = f32x4.add(c03, f32x4.mul(va0, w3));
          c10 = f32x4.add(c10, f32x4.mul(va1, w0));
          c11 = f32x4.add(c11, f32x4.mul(va1, w1));
          c12 = f32x4.add(c12, f32x4.mul(va1, w2));
          c13 = f32x4.add(c13, f32x4.mul(va1, w3));
          c20 = f32x4.add(c20, f32x4.mul(va2, w0));
          c21 = f32x4.add(c21, f32x4.mul(va2, w1));
          c22 = f32x4.add(c22, f32x4.mul(va2, w2));
          c23 = f32x4.add(c23, f32x4.mul(va2, w3));
          c30 = f32x4.add(c30, f32x4.mul(va3, w0));
          c31 = f32x4.add(c31, f32x4.mul(va3, w1));
          c32 = f32x4.add(c32, f32x4.mul(va3, w2));
          c33 = f32x4.add(c33, f32x4.mul(va3, w3));
          bp += strideBBytes;
        }
        // t + 3
        {
          const w0: v128 = v128.load(bp, 0);
          const w1: v128 = v128.load(bp, 16);
          const w2: v128 = v128.load(bp, 32);
          const w3: v128 = v128.load(bp, 48);
          const va0: v128 = i32x4.shuffle(r0, r0, 3, 3, 3, 3);
          const va1: v128 = i32x4.shuffle(r1, r1, 3, 3, 3, 3);
          const va2: v128 = i32x4.shuffle(r2, r2, 3, 3, 3, 3);
          const va3: v128 = i32x4.shuffle(r3, r3, 3, 3, 3, 3);
          c00 = f32x4.add(c00, f32x4.mul(va0, w0));
          c01 = f32x4.add(c01, f32x4.mul(va0, w1));
          c02 = f32x4.add(c02, f32x4.mul(va0, w2));
          c03 = f32x4.add(c03, f32x4.mul(va0, w3));
          c10 = f32x4.add(c10, f32x4.mul(va1, w0));
          c11 = f32x4.add(c11, f32x4.mul(va1, w1));
          c12 = f32x4.add(c12, f32x4.mul(va1, w2));
          c13 = f32x4.add(c13, f32x4.mul(va1, w3));
          c20 = f32x4.add(c20, f32x4.mul(va2, w0));
          c21 = f32x4.add(c21, f32x4.mul(va2, w1));
          c22 = f32x4.add(c22, f32x4.mul(va2, w2));
          c23 = f32x4.add(c23, f32x4.mul(va2, w3));
          c30 = f32x4.add(c30, f32x4.mul(va3, w0));
          c31 = f32x4.add(c31, f32x4.mul(va3, w1));
          c32 = f32x4.add(c32, f32x4.mul(va3, w2));
          c33 = f32x4.add(c33, f32x4.mul(va3, w3));
          bp += strideBBytes;
        }
      }
      for (; t < k; t++, bp += strideBBytes) {
        const tBytes: usize = (<usize>t) << 2;
        const w0: v128 = v128.load(bp, 0);
        const w1: v128 = v128.load(bp, 16);
        const w2: v128 = v128.load(bp, 32);
        const w3: v128 = v128.load(bp, 48);
        const va0: v128 = v128.load32_splat(a0 + tBytes);
        const va1: v128 = v128.load32_splat(a1 + tBytes);
        const va2: v128 = v128.load32_splat(a2 + tBytes);
        const va3: v128 = v128.load32_splat(a3 + tBytes);
        c00 = f32x4.add(c00, f32x4.mul(va0, w0));
        c01 = f32x4.add(c01, f32x4.mul(va0, w1));
        c02 = f32x4.add(c02, f32x4.mul(va0, w2));
        c03 = f32x4.add(c03, f32x4.mul(va0, w3));
        c10 = f32x4.add(c10, f32x4.mul(va1, w0));
        c11 = f32x4.add(c11, f32x4.mul(va1, w1));
        c12 = f32x4.add(c12, f32x4.mul(va1, w2));
        c13 = f32x4.add(c13, f32x4.mul(va1, w3));
        c20 = f32x4.add(c20, f32x4.mul(va2, w0));
        c21 = f32x4.add(c21, f32x4.mul(va2, w1));
        c22 = f32x4.add(c22, f32x4.mul(va2, w2));
        c23 = f32x4.add(c23, f32x4.mul(va2, w3));
        c30 = f32x4.add(c30, f32x4.mul(va3, w0));
        c31 = f32x4.add(c31, f32x4.mul(va3, w1));
        c32 = f32x4.add(c32, f32x4.mul(va3, w2));
        c33 = f32x4.add(c33, f32x4.mul(va3, w3));
      }

      v128.store(oRow0 + jBytes, f32x4.add(c00, vZero), 0);
      v128.store(oRow0 + jBytes, f32x4.add(c01, vZero), 16);
      v128.store(oRow0 + jBytes, f32x4.add(c02, vZero), 32);
      v128.store(oRow0 + jBytes, f32x4.add(c03, vZero), 48);

      v128.store(oRow1 + jBytes, f32x4.add(c10, vZero), 0);
      v128.store(oRow1 + jBytes, f32x4.add(c11, vZero), 16);
      v128.store(oRow1 + jBytes, f32x4.add(c12, vZero), 32);
      v128.store(oRow1 + jBytes, f32x4.add(c13, vZero), 48);

      v128.store(oRow2 + jBytes, f32x4.add(c20, vZero), 0);
      v128.store(oRow2 + jBytes, f32x4.add(c21, vZero), 16);
      v128.store(oRow2 + jBytes, f32x4.add(c22, vZero), 32);
      v128.store(oRow2 + jBytes, f32x4.add(c23, vZero), 48);

      v128.store(oRow3 + jBytes, f32x4.add(c30, vZero), 0);
      v128.store(oRow3 + jBytes, f32x4.add(c31, vZero), 16);
      v128.store(oRow3 + jBytes, f32x4.add(c32, vZero), 32);
      v128.store(oRow3 + jBytes, f32x4.add(c33, vZero), 48);
    }

    for (; j + 4 <= n; j += 4) {
      const jBytes: usize = (<usize>j) << 2;
      let c0v: v128 = v128.load(cRow0 + jBytes);
      let c1v: v128 = v128.load(cRow1 + jBytes);
      let c2v: v128 = v128.load(cRow2 + jBytes);
      let c3v: v128 = v128.load(cRow3 + jBytes);
      let bp: usize = b + jBytes;
      for (let t: u32 = 0; t < k; t++, bp += strideBBytes) {
        const tBytes: usize = (<usize>t) << 2;
        const bv: v128 = v128.load(bp);
        c0v = f32x4.add(c0v, f32x4.mul(v128.load32_splat(a0 + tBytes), bv));
        c1v = f32x4.add(c1v, f32x4.mul(v128.load32_splat(a1 + tBytes), bv));
        c2v = f32x4.add(c2v, f32x4.mul(v128.load32_splat(a2 + tBytes), bv));
        c3v = f32x4.add(c3v, f32x4.mul(v128.load32_splat(a3 + tBytes), bv));
      }
      v128.store(oRow0 + jBytes, f32x4.add(c0v, vZero));
      v128.store(oRow1 + jBytes, f32x4.add(c1v, vZero));
      v128.store(oRow2 + jBytes, f32x4.add(c2v, vZero));
      v128.store(oRow3 + jBytes, f32x4.add(c3v, vZero));
    }

    for (; j < n; j++) {
      const jBytes: usize = (<usize>j) << 2;
      let s0: f32 = load<f32>(cRow0 + jBytes);
      let s1: f32 = load<f32>(cRow1 + jBytes);
      let s2: f32 = load<f32>(cRow2 + jBytes);
      let s3: f32 = load<f32>(cRow3 + jBytes);
      let bp: usize = b + jBytes;
      for (let t: u32 = 0; t < k; t++, bp += strideBBytes) {
        const tBytes: usize = (<usize>t) << 2;
        const bv: f32 = load<f32>(bp);
        s0 += load<f32>(a0 + tBytes) * bv;
        s1 += load<f32>(a1 + tBytes) * bv;
        s2 += load<f32>(a2 + tBytes) * bv;
        s3 += load<f32>(a3 + tBytes) * bv;
      }
      store<f32>(oRow0 + jBytes, s0 + <f32>0.0);
      store<f32>(oRow1 + jBytes, s1 + <f32>0.0);
      store<f32>(oRow2 + jBytes, s2 + <f32>0.0);
      store<f32>(oRow3 + jBytes, s3 + <f32>0.0);
    }
  }

  for (; i < m; i++) {
    const aRow: usize = a + (<usize>i) * strideABytes;
    const cRow: usize = c0 + (<usize>i) * strideBBytes;
    const oRow: usize = out + (<usize>i) * strideBBytes;
    let j: u32 = 0;
    for (; j + 4 <= n; j += 4) {
      const jBytes: usize = (<usize>j) << 2;
      let cv: v128 = v128.load(cRow + jBytes);
      let bp: usize = b + jBytes;
      for (let t: u32 = 0; t < k; t++, bp += strideBBytes) {
        cv = f32x4.add(cv, f32x4.mul(v128.load32_splat(aRow + ((<usize>t) << 2)), v128.load(bp)));
      }
      v128.store(oRow + jBytes, f32x4.add(cv, vZero));
    }
    for (; j < n; j++) {
      const jBytes: usize = (<usize>j) << 2;
      let s: f32 = load<f32>(cRow + jBytes);
      let bp: usize = b + jBytes;
      for (let t: u32 = 0; t < k; t++, bp += strideBBytes) {
        s += load<f32>(aRow + ((<usize>t) << 2)) * load<f32>(bp);
      }
      store<f32>(oRow + jBytes, s + <f32>0.0);
    }
  }
}
