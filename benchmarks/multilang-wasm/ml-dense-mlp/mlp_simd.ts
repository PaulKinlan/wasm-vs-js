// mlp_simd.ts — Track B AssemblyScript SIMD128 kernel for ml.dense-mlp.v1.
//
// Bit-identical to Track A asc and JS oracle:
// - 4x16 register-blocked f32x4 GEMM in strict ascending i = 0..width-1 order
//   with 4x i-unrolling via v128 loads of x[bi][i..i+3] and i32x4.shuffle lane splats.
// - 4-chain ILP f64x2 vectorized GELU-tanh evaluating 8 elements/iter with exact
//   IEEE-754 f64x2 Horner polynomial and bit-shifted 2^k scaling.
// - Uses compile-time v128 constants only (zero static memory data segments,
//   zero allocations, zero runtime imports).

const LN2: f64 = 0.6931471805599453;

@inline
function pow2ExactScalar(k: i32): f64 {
  const bits: u64 = (<u64>(k + 1023)) << 52;
  return reinterpret<f64>(bits);
}

@inline
function frozenExpScalar(x: f64): f64 {
  if (x != x) return x;
  if (x > 709.7827) return Infinity;
  if (x < -708.39) return 0.0;
  const k: f64 = Math.floor(x / LN2 + 0.5);
  const r: f64 = x - k * LN2;
  let p: f64 = 0.00000000208767569878681;
  p = p * r + 0.000000025052108385441718;
  p = p * r + 0.0000002755731922398589;
  p = p * r + 0.0000027557319223985893;
  p = p * r + 0.0000248015873015873;
  p = p * r + 0.0001984126984126984;
  p = p * r + 0.001388888888888889;
  p = p * r + 0.008333333333333333;
  p = p * r + 0.041666666666666664;
  p = p * r + 0.16666666666666666;
  p = p * r + 0.5;
  p = p * r + 1.0;
  p = p * r + 1.0;
  return p * pow2ExactScalar(<i32>k);
}

@inline
function geluFrozenScalar(p: f64): f64 {
  const inner: f64 = 0.7978845608028654 * (p + 0.044715 * ((p * p) * p));
  let t: f64;
  if (inner != inner) t = inner;
  else if (inner >= 9.011) t = 1.0;
  else if (inner <= -9.011) t = -1.0;
  else t = 1.0 - 2.0 / (frozenExpScalar(2.0 * inner) + 1.0);
  return 0.5 * p * (1.0 + t);
}

@inline
function geluF64x2Fast(p: v128, inner: v128): v128 {
  const vLn2: v128 = f64x2(0.6931471805599453, 0.6931471805599453);
  const vHalf: v128 = f64x2(0.5, 0.5);
  const vOne: v128 = f64x2(1.0, 1.0);
  const vTwo: v128 = f64x2(2.0, 2.0);
  const vBias: v128 = i32x4(1023, 1023, 1023, 1023);
  const x: v128 = f64x2.mul(vTwo, inner);
  const k: v128 = f64x2.floor(f64x2.add(f64x2.div(x, vLn2), vHalf));
  const r: v128 = f64x2.sub(x, f64x2.mul(k, vLn2));
  let poly: v128 = f64x2(0.00000000208767569878681, 0.00000000208767569878681);
  poly = f64x2.add(f64x2.mul(poly, r), f64x2(0.000000025052108385441718, 0.000000025052108385441718));
  poly = f64x2.add(f64x2.mul(poly, r), f64x2(0.0000002755731922398589, 0.0000002755731922398589));
  poly = f64x2.add(f64x2.mul(poly, r), f64x2(0.0000027557319223985893, 0.0000027557319223985893));
  poly = f64x2.add(f64x2.mul(poly, r), f64x2(0.0000248015873015873, 0.0000248015873015873));
  poly = f64x2.add(f64x2.mul(poly, r), f64x2(0.0001984126984126984, 0.0001984126984126984));
  poly = f64x2.add(f64x2.mul(poly, r), f64x2(0.001388888888888889, 0.001388888888888889));
  poly = f64x2.add(f64x2.mul(poly, r), f64x2(0.008333333333333333, 0.008333333333333333));
  poly = f64x2.add(f64x2.mul(poly, r), f64x2(0.041666666666666664, 0.041666666666666664));
  poly = f64x2.add(f64x2.mul(poly, r), f64x2(0.16666666666666666, 0.16666666666666666));
  poly = f64x2.add(f64x2.mul(poly, r), vHalf);
  poly = f64x2.add(f64x2.mul(poly, r), vOne);
  poly = f64x2.add(f64x2.mul(poly, r), vOne);
  const pow2k: v128 = i64x2.shl(
    i64x2.extend_low_i32x4_s(i32x4.add(i32x4.trunc_sat_f64x2_s_zero(k), vBias)),
    52,
  );
  const ex: v128 = f64x2.mul(poly, pow2k);
  const t: v128 = f64x2.sub(vOne, f64x2.div(vTwo, f64x2.add(ex, vOne)));
  return f64x2.mul(f64x2.mul(vHalf, p), f64x2.add(vOne, t));
}

@inline
function makeF64x2(a: f64, b: f64): v128 {
  return f64x2.replace_lane(f64x2.splat(a), 1, b);
}

function geluInPlace(buffer: usize, len: u32): void {
  const vC0: v128 = f64x2(0.7978845608028654, 0.7978845608028654);
  const vC1: v128 = f64x2(0.044715, 0.044715);
  const vLim: v128 = f64x2(9.011, 9.011);
  const vLn2: v128 = f64x2(0.6931471805599453, 0.6931471805599453);
  const vHalf: v128 = f64x2(0.5, 0.5);
  const vOne: v128 = f64x2(1.0, 1.0);
  const vTwo: v128 = f64x2(2.0, 2.0);
  const vBias: v128 = i32x4(1023, 1023, 1023, 1023);
  const vZeroF32: v128 = f32x4(0.0, 0.0, 0.0, 0.0);

  let idx: u32 = 0;
  for (; idx + 8 <= len; idx += 8) {
    const base: usize = buffer + ((<usize>idx) << 2);
    const fa: v128 = v128.load(base, 0);
    const fb: v128 = v128.load(base, 16);
    const p0: v128 = f64x2.promote_low_f32x4(fa);
    const p1: v128 = f64x2.promote_low_f32x4(i32x4.shuffle(fa, fa, 2, 3, 2, 3));
    const p2: v128 = f64x2.promote_low_f32x4(fb);
    const p3: v128 = f64x2.promote_low_f32x4(i32x4.shuffle(fb, fb, 2, 3, 2, 3));

    const in0: v128 = f64x2.mul(vC0, f64x2.add(p0, f64x2.mul(vC1, f64x2.mul(f64x2.mul(p0, p0), p0))));
    const in1: v128 = f64x2.mul(vC0, f64x2.add(p1, f64x2.mul(vC1, f64x2.mul(f64x2.mul(p1, p1), p1))));
    const in2: v128 = f64x2.mul(vC0, f64x2.add(p2, f64x2.mul(vC1, f64x2.mul(f64x2.mul(p2, p2), p2))));
    const in3: v128 = f64x2.mul(vC0, f64x2.add(p3, f64x2.mul(vC1, f64x2.mul(f64x2.mul(p3, p3), p3))));

    const m0: v128 = f64x2.lt(f64x2.abs(in0), vLim);
    const m1: v128 = f64x2.lt(f64x2.abs(in1), vLim);
    const m2: v128 = f64x2.lt(f64x2.abs(in2), vLim);
    const m3: v128 = f64x2.lt(f64x2.abs(in3), vLim);

    let res0: v128, res1: v128, res2: v128, res3: v128;
    if (i64x2.all_true(v128.and(v128.and(m0, m1), v128.and(m2, m3)))) {
      const x0: v128 = f64x2.mul(vTwo, in0);
      const x1: v128 = f64x2.mul(vTwo, in1);
      const x2: v128 = f64x2.mul(vTwo, in2);
      const x3: v128 = f64x2.mul(vTwo, in3);
      const k0: v128 = f64x2.floor(f64x2.add(f64x2.div(x0, vLn2), vHalf));
      const k1: v128 = f64x2.floor(f64x2.add(f64x2.div(x1, vLn2), vHalf));
      const k2: v128 = f64x2.floor(f64x2.add(f64x2.div(x2, vLn2), vHalf));
      const k3: v128 = f64x2.floor(f64x2.add(f64x2.div(x3, vLn2), vHalf));
      const r0: v128 = f64x2.sub(x0, f64x2.mul(k0, vLn2));
      const r1: v128 = f64x2.sub(x1, f64x2.mul(k1, vLn2));
      const r2: v128 = f64x2.sub(x2, f64x2.mul(k2, vLn2));
      const r3: v128 = f64x2.sub(x3, f64x2.mul(k3, vLn2));

      let poly0: v128 = f64x2(0.00000000208767569878681, 0.00000000208767569878681);
      let poly1: v128 = poly0;
      let poly2: v128 = poly0;
      let poly3: v128 = poly0;

      let vc: v128 = f64x2(0.000000025052108385441718, 0.000000025052108385441718);
      poly0 = f64x2.add(f64x2.mul(poly0, r0), vc); poly1 = f64x2.add(f64x2.mul(poly1, r1), vc);
      poly2 = f64x2.add(f64x2.mul(poly2, r2), vc); poly3 = f64x2.add(f64x2.mul(poly3, r3), vc);

      vc = f64x2(0.0000002755731922398589, 0.0000002755731922398589);
      poly0 = f64x2.add(f64x2.mul(poly0, r0), vc); poly1 = f64x2.add(f64x2.mul(poly1, r1), vc);
      poly2 = f64x2.add(f64x2.mul(poly2, r2), vc); poly3 = f64x2.add(f64x2.mul(poly3, r3), vc);

      vc = f64x2(0.0000027557319223985893, 0.0000027557319223985893);
      poly0 = f64x2.add(f64x2.mul(poly0, r0), vc); poly1 = f64x2.add(f64x2.mul(poly1, r1), vc);
      poly2 = f64x2.add(f64x2.mul(poly2, r2), vc); poly3 = f64x2.add(f64x2.mul(poly3, r3), vc);

      vc = f64x2(0.0000248015873015873, 0.0000248015873015873);
      poly0 = f64x2.add(f64x2.mul(poly0, r0), vc); poly1 = f64x2.add(f64x2.mul(poly1, r1), vc);
      poly2 = f64x2.add(f64x2.mul(poly2, r2), vc); poly3 = f64x2.add(f64x2.mul(poly3, r3), vc);

      vc = f64x2(0.0001984126984126984, 0.0001984126984126984);
      poly0 = f64x2.add(f64x2.mul(poly0, r0), vc); poly1 = f64x2.add(f64x2.mul(poly1, r1), vc);
      poly2 = f64x2.add(f64x2.mul(poly2, r2), vc); poly3 = f64x2.add(f64x2.mul(poly3, r3), vc);

      vc = f64x2(0.001388888888888889, 0.001388888888888889);
      poly0 = f64x2.add(f64x2.mul(poly0, r0), vc); poly1 = f64x2.add(f64x2.mul(poly1, r1), vc);
      poly2 = f64x2.add(f64x2.mul(poly2, r2), vc); poly3 = f64x2.add(f64x2.mul(poly3, r3), vc);

      vc = f64x2(0.008333333333333333, 0.008333333333333333);
      poly0 = f64x2.add(f64x2.mul(poly0, r0), vc); poly1 = f64x2.add(f64x2.mul(poly1, r1), vc);
      poly2 = f64x2.add(f64x2.mul(poly2, r2), vc); poly3 = f64x2.add(f64x2.mul(poly3, r3), vc);

      vc = f64x2(0.041666666666666664, 0.041666666666666664);
      poly0 = f64x2.add(f64x2.mul(poly0, r0), vc); poly1 = f64x2.add(f64x2.mul(poly1, r1), vc);
      poly2 = f64x2.add(f64x2.mul(poly2, r2), vc); poly3 = f64x2.add(f64x2.mul(poly3, r3), vc);

      vc = f64x2(0.16666666666666666, 0.16666666666666666);
      poly0 = f64x2.add(f64x2.mul(poly0, r0), vc); poly1 = f64x2.add(f64x2.mul(poly1, r1), vc);
      poly2 = f64x2.add(f64x2.mul(poly2, r2), vc); poly3 = f64x2.add(f64x2.mul(poly3, r3), vc);

      poly0 = f64x2.add(f64x2.mul(poly0, r0), vHalf); poly1 = f64x2.add(f64x2.mul(poly1, r1), vHalf);
      poly2 = f64x2.add(f64x2.mul(poly2, r2), vHalf); poly3 = f64x2.add(f64x2.mul(poly3, r3), vHalf);

      poly0 = f64x2.add(f64x2.mul(poly0, r0), vOne); poly1 = f64x2.add(f64x2.mul(poly1, r1), vOne);
      poly2 = f64x2.add(f64x2.mul(poly2, r2), vOne); poly3 = f64x2.add(f64x2.mul(poly3, r3), vOne);

      poly0 = f64x2.add(f64x2.mul(poly0, r0), vOne); poly1 = f64x2.add(f64x2.mul(poly1, r1), vOne);
      poly2 = f64x2.add(f64x2.mul(poly2, r2), vOne); poly3 = f64x2.add(f64x2.mul(poly3, r3), vOne);

      const pow2k0: v128 = i64x2.shl(i64x2.extend_low_i32x4_s(i32x4.add(i32x4.trunc_sat_f64x2_s_zero(k0), vBias)), 52);
      const pow2k1: v128 = i64x2.shl(i64x2.extend_low_i32x4_s(i32x4.add(i32x4.trunc_sat_f64x2_s_zero(k1), vBias)), 52);
      const pow2k2: v128 = i64x2.shl(i64x2.extend_low_i32x4_s(i32x4.add(i32x4.trunc_sat_f64x2_s_zero(k2), vBias)), 52);
      const pow2k3: v128 = i64x2.shl(i64x2.extend_low_i32x4_s(i32x4.add(i32x4.trunc_sat_f64x2_s_zero(k3), vBias)), 52);

      const t0: v128 = f64x2.sub(vOne, f64x2.div(vTwo, f64x2.add(f64x2.mul(poly0, pow2k0), vOne)));
      const t1: v128 = f64x2.sub(vOne, f64x2.div(vTwo, f64x2.add(f64x2.mul(poly1, pow2k1), vOne)));
      const t2: v128 = f64x2.sub(vOne, f64x2.div(vTwo, f64x2.add(f64x2.mul(poly2, pow2k2), vOne)));
      const t3: v128 = f64x2.sub(vOne, f64x2.div(vTwo, f64x2.add(f64x2.mul(poly3, pow2k3), vOne)));

      res0 = f64x2.mul(f64x2.mul(vHalf, p0), f64x2.add(vOne, t0));
      res1 = f64x2.mul(f64x2.mul(vHalf, p1), f64x2.add(vOne, t1));
      res2 = f64x2.mul(f64x2.mul(vHalf, p2), f64x2.add(vOne, t2));
      res3 = f64x2.mul(f64x2.mul(vHalf, p3), f64x2.add(vOne, t3));
    } else {
      res0 = i64x2.all_true(m0) ? geluF64x2Fast(p0, in0) : makeF64x2(geluFrozenScalar(f64x2.extract_lane(p0, 0)), geluFrozenScalar(f64x2.extract_lane(p0, 1)));
      res1 = i64x2.all_true(m1) ? geluF64x2Fast(p1, in1) : makeF64x2(geluFrozenScalar(f64x2.extract_lane(p1, 0)), geluFrozenScalar(f64x2.extract_lane(p1, 1)));
      res2 = i64x2.all_true(m2) ? geluF64x2Fast(p2, in2) : makeF64x2(geluFrozenScalar(f64x2.extract_lane(p2, 0)), geluFrozenScalar(f64x2.extract_lane(p2, 1)));
      res3 = i64x2.all_true(m3) ? geluF64x2Fast(p3, in3) : makeF64x2(geluFrozenScalar(f64x2.extract_lane(p3, 0)), geluFrozenScalar(f64x2.extract_lane(p3, 1)));
    }

    const d0: v128 = f32x4.demote_f64x2_zero(res0);
    const d1: v128 = f32x4.demote_f64x2_zero(res1);
    const d2: v128 = f32x4.demote_f64x2_zero(res2);
    const d3: v128 = f32x4.demote_f64x2_zero(res3);
    v128.store(base, f32x4.add(i32x4.shuffle(d0, d1, 0, 1, 4, 5), vZeroF32), 0);
    v128.store(base, f32x4.add(i32x4.shuffle(d2, d3, 0, 1, 4, 5), vZeroF32), 16);
  }
  for (; idx < len; idx++) {
    const at: usize = buffer + ((<usize>idx) << 2);
    store<f32>(at, <f32>geluFrozenScalar(<f64>load<f32>(at)) + <f32>0.0);
  }
}

function linearLayerF32(
  x: usize,
  w: usize,
  bias: usize,
  y: usize,
  batch: u32,
  width: u32,
): void {
  const vZero: v128 = f32x4(0.0, 0.0, 0.0, 0.0);
  const wStrideBytes: usize = (<usize>width) << 2;

  let bi: u32 = 0;
  for (; bi + 4 <= batch; bi += 4) {
    const x0: usize = x + (<usize>bi) * wStrideBytes;
    const x1: usize = x0 + wStrideBytes;
    const x2: usize = x1 + wStrideBytes;
    const x3: usize = x2 + wStrideBytes;
    const y0: usize = y + (<usize>bi) * wStrideBytes;
    const y1: usize = y0 + wStrideBytes;
    const y2: usize = y1 + wStrideBytes;
    const y3: usize = y2 + wStrideBytes;

    let o: u32 = 0;
    for (; o + 16 <= width; o += 16) {
      const ob: usize = (<usize>o) << 2;
      const b0: v128 = v128.load(bias + ob, 0);
      const b1: v128 = v128.load(bias + ob, 16);
      const b2: v128 = v128.load(bias + ob, 32);
      const b3: v128 = v128.load(bias + ob, 48);

      let c00: v128 = b0, c01: v128 = b1, c02: v128 = b2, c03: v128 = b3;
      let c10: v128 = b0, c11: v128 = b1, c12: v128 = b2, c13: v128 = b3;
      let c20: v128 = b0, c21: v128 = b1, c22: v128 = b2, c23: v128 = b3;
      let c30: v128 = b0, c31: v128 = b1, c32: v128 = b2, c33: v128 = b3;

      let wp: usize = w + ob;
      let i: u32 = 0;
      for (; i + 4 <= width; i += 4) {
        const ib: usize = (<usize>i) << 2;
        const r0: v128 = v128.load(x0 + ib);
        const r1: v128 = v128.load(x1 + ib);
        const r2: v128 = v128.load(x2 + ib);
        const r3: v128 = v128.load(x3 + ib);

        // i + 0
        {
          const w0: v128 = v128.load(wp, 0);
          const w1: v128 = v128.load(wp, 16);
          const w2: v128 = v128.load(wp, 32);
          const w3: v128 = v128.load(wp, 48);
          const vx0: v128 = i32x4.shuffle(r0, r0, 0, 0, 0, 0);
          const vx1: v128 = i32x4.shuffle(r1, r1, 0, 0, 0, 0);
          const vx2: v128 = i32x4.shuffle(r2, r2, 0, 0, 0, 0);
          const vx3: v128 = i32x4.shuffle(r3, r3, 0, 0, 0, 0);
          c00 = f32x4.add(c00, f32x4.mul(vx0, w0));
          c01 = f32x4.add(c01, f32x4.mul(vx0, w1));
          c02 = f32x4.add(c02, f32x4.mul(vx0, w2));
          c03 = f32x4.add(c03, f32x4.mul(vx0, w3));
          c10 = f32x4.add(c10, f32x4.mul(vx1, w0));
          c11 = f32x4.add(c11, f32x4.mul(vx1, w1));
          c12 = f32x4.add(c12, f32x4.mul(vx1, w2));
          c13 = f32x4.add(c13, f32x4.mul(vx1, w3));
          c20 = f32x4.add(c20, f32x4.mul(vx2, w0));
          c21 = f32x4.add(c21, f32x4.mul(vx2, w1));
          c22 = f32x4.add(c22, f32x4.mul(vx2, w2));
          c23 = f32x4.add(c23, f32x4.mul(vx2, w3));
          c30 = f32x4.add(c30, f32x4.mul(vx3, w0));
          c31 = f32x4.add(c31, f32x4.mul(vx3, w1));
          c32 = f32x4.add(c32, f32x4.mul(vx3, w2));
          c33 = f32x4.add(c33, f32x4.mul(vx3, w3));
          wp += wStrideBytes;
        }
        // i + 1
        {
          const w0: v128 = v128.load(wp, 0);
          const w1: v128 = v128.load(wp, 16);
          const w2: v128 = v128.load(wp, 32);
          const w3: v128 = v128.load(wp, 48);
          const vx0: v128 = i32x4.shuffle(r0, r0, 1, 1, 1, 1);
          const vx1: v128 = i32x4.shuffle(r1, r1, 1, 1, 1, 1);
          const vx2: v128 = i32x4.shuffle(r2, r2, 1, 1, 1, 1);
          const vx3: v128 = i32x4.shuffle(r3, r3, 1, 1, 1, 1);
          c00 = f32x4.add(c00, f32x4.mul(vx0, w0));
          c01 = f32x4.add(c01, f32x4.mul(vx0, w1));
          c02 = f32x4.add(c02, f32x4.mul(vx0, w2));
          c03 = f32x4.add(c03, f32x4.mul(vx0, w3));
          c10 = f32x4.add(c10, f32x4.mul(vx1, w0));
          c11 = f32x4.add(c11, f32x4.mul(vx1, w1));
          c12 = f32x4.add(c12, f32x4.mul(vx1, w2));
          c13 = f32x4.add(c13, f32x4.mul(vx1, w3));
          c20 = f32x4.add(c20, f32x4.mul(vx2, w0));
          c21 = f32x4.add(c21, f32x4.mul(vx2, w1));
          c22 = f32x4.add(c22, f32x4.mul(vx2, w2));
          c23 = f32x4.add(c23, f32x4.mul(vx2, w3));
          c30 = f32x4.add(c30, f32x4.mul(vx3, w0));
          c31 = f32x4.add(c31, f32x4.mul(vx3, w1));
          c32 = f32x4.add(c32, f32x4.mul(vx3, w2));
          c33 = f32x4.add(c33, f32x4.mul(vx3, w3));
          wp += wStrideBytes;
        }
        // i + 2
        {
          const w0: v128 = v128.load(wp, 0);
          const w1: v128 = v128.load(wp, 16);
          const w2: v128 = v128.load(wp, 32);
          const w3: v128 = v128.load(wp, 48);
          const vx0: v128 = i32x4.shuffle(r0, r0, 2, 2, 2, 2);
          const vx1: v128 = i32x4.shuffle(r1, r1, 2, 2, 2, 2);
          const vx2: v128 = i32x4.shuffle(r2, r2, 2, 2, 2, 2);
          const vx3: v128 = i32x4.shuffle(r3, r3, 2, 2, 2, 2);
          c00 = f32x4.add(c00, f32x4.mul(vx0, w0));
          c01 = f32x4.add(c01, f32x4.mul(vx0, w1));
          c02 = f32x4.add(c02, f32x4.mul(vx0, w2));
          c03 = f32x4.add(c03, f32x4.mul(vx0, w3));
          c10 = f32x4.add(c10, f32x4.mul(vx1, w0));
          c11 = f32x4.add(c11, f32x4.mul(vx1, w1));
          c12 = f32x4.add(c12, f32x4.mul(vx1, w2));
          c13 = f32x4.add(c13, f32x4.mul(vx1, w3));
          c20 = f32x4.add(c20, f32x4.mul(vx2, w0));
          c21 = f32x4.add(c21, f32x4.mul(vx2, w1));
          c22 = f32x4.add(c22, f32x4.mul(vx2, w2));
          c23 = f32x4.add(c23, f32x4.mul(vx2, w3));
          c30 = f32x4.add(c30, f32x4.mul(vx3, w0));
          c31 = f32x4.add(c31, f32x4.mul(vx3, w1));
          c32 = f32x4.add(c32, f32x4.mul(vx3, w2));
          c33 = f32x4.add(c33, f32x4.mul(vx3, w3));
          wp += wStrideBytes;
        }
        // i + 3
        {
          const w0: v128 = v128.load(wp, 0);
          const w1: v128 = v128.load(wp, 16);
          const w2: v128 = v128.load(wp, 32);
          const w3: v128 = v128.load(wp, 48);
          const vx0: v128 = i32x4.shuffle(r0, r0, 3, 3, 3, 3);
          const vx1: v128 = i32x4.shuffle(r1, r1, 3, 3, 3, 3);
          const vx2: v128 = i32x4.shuffle(r2, r2, 3, 3, 3, 3);
          const vx3: v128 = i32x4.shuffle(r3, r3, 3, 3, 3, 3);
          c00 = f32x4.add(c00, f32x4.mul(vx0, w0));
          c01 = f32x4.add(c01, f32x4.mul(vx0, w1));
          c02 = f32x4.add(c02, f32x4.mul(vx0, w2));
          c03 = f32x4.add(c03, f32x4.mul(vx0, w3));
          c10 = f32x4.add(c10, f32x4.mul(vx1, w0));
          c11 = f32x4.add(c11, f32x4.mul(vx1, w1));
          c12 = f32x4.add(c12, f32x4.mul(vx1, w2));
          c13 = f32x4.add(c13, f32x4.mul(vx1, w3));
          c20 = f32x4.add(c20, f32x4.mul(vx2, w0));
          c21 = f32x4.add(c21, f32x4.mul(vx2, w1));
          c22 = f32x4.add(c22, f32x4.mul(vx2, w2));
          c23 = f32x4.add(c23, f32x4.mul(vx2, w3));
          c30 = f32x4.add(c30, f32x4.mul(vx3, w0));
          c31 = f32x4.add(c31, f32x4.mul(vx3, w1));
          c32 = f32x4.add(c32, f32x4.mul(vx3, w2));
          c33 = f32x4.add(c33, f32x4.mul(vx3, w3));
          wp += wStrideBytes;
        }
      }
      for (; i < width; i++, wp += wStrideBytes) {
        const ib: usize = (<usize>i) << 2;
        const w0: v128 = v128.load(wp, 0);
        const w1: v128 = v128.load(wp, 16);
        const w2: v128 = v128.load(wp, 32);
        const w3: v128 = v128.load(wp, 48);
        const vx0: v128 = v128.load32_splat(x0 + ib);
        const vx1: v128 = v128.load32_splat(x1 + ib);
        const vx2: v128 = v128.load32_splat(x2 + ib);
        const vx3: v128 = v128.load32_splat(x3 + ib);
        c00 = f32x4.add(c00, f32x4.mul(vx0, w0));
        c01 = f32x4.add(c01, f32x4.mul(vx0, w1));
        c02 = f32x4.add(c02, f32x4.mul(vx0, w2));
        c03 = f32x4.add(c03, f32x4.mul(vx0, w3));
        c10 = f32x4.add(c10, f32x4.mul(vx1, w0));
        c11 = f32x4.add(c11, f32x4.mul(vx1, w1));
        c12 = f32x4.add(c12, f32x4.mul(vx1, w2));
        c13 = f32x4.add(c13, f32x4.mul(vx1, w3));
        c20 = f32x4.add(c20, f32x4.mul(vx2, w0));
        c21 = f32x4.add(c21, f32x4.mul(vx2, w1));
        c22 = f32x4.add(c22, f32x4.mul(vx2, w2));
        c23 = f32x4.add(c23, f32x4.mul(vx2, w3));
        c30 = f32x4.add(c30, f32x4.mul(vx3, w0));
        c31 = f32x4.add(c31, f32x4.mul(vx3, w1));
        c32 = f32x4.add(c32, f32x4.mul(vx3, w2));
        c33 = f32x4.add(c33, f32x4.mul(vx3, w3));
      }

      v128.store(y0 + ob, f32x4.add(c00, vZero), 0);
      v128.store(y0 + ob, f32x4.add(c01, vZero), 16);
      v128.store(y0 + ob, f32x4.add(c02, vZero), 32);
      v128.store(y0 + ob, f32x4.add(c03, vZero), 48);

      v128.store(y1 + ob, f32x4.add(c10, vZero), 0);
      v128.store(y1 + ob, f32x4.add(c11, vZero), 16);
      v128.store(y1 + ob, f32x4.add(c12, vZero), 32);
      v128.store(y1 + ob, f32x4.add(c13, vZero), 48);

      v128.store(y2 + ob, f32x4.add(c20, vZero), 0);
      v128.store(y2 + ob, f32x4.add(c21, vZero), 16);
      v128.store(y2 + ob, f32x4.add(c22, vZero), 32);
      v128.store(y2 + ob, f32x4.add(c23, vZero), 48);

      v128.store(y3 + ob, f32x4.add(c30, vZero), 0);
      v128.store(y3 + ob, f32x4.add(c31, vZero), 16);
      v128.store(y3 + ob, f32x4.add(c32, vZero), 32);
      v128.store(y3 + ob, f32x4.add(c33, vZero), 48);
    }

    for (; o + 4 <= width; o += 4) {
      const ob: usize = (<usize>o) << 2;
      const b0: v128 = v128.load(bias + ob);
      let c0: v128 = b0, c1: v128 = b0, c2: v128 = b0, c3: v128 = b0;
      let wp: usize = w + ob;
      for (let i: u32 = 0; i < width; i++, wp += wStrideBytes) {
        const ib: usize = (<usize>i) << 2;
        const w0: v128 = v128.load(wp);
        c0 = f32x4.add(c0, f32x4.mul(v128.load32_splat(x0 + ib), w0));
        c1 = f32x4.add(c1, f32x4.mul(v128.load32_splat(x1 + ib), w0));
        c2 = f32x4.add(c2, f32x4.mul(v128.load32_splat(x2 + ib), w0));
        c3 = f32x4.add(c3, f32x4.mul(v128.load32_splat(x3 + ib), w0));
      }
      v128.store(y0 + ob, f32x4.add(c0, vZero));
      v128.store(y1 + ob, f32x4.add(c1, vZero));
      v128.store(y2 + ob, f32x4.add(c2, vZero));
      v128.store(y3 + ob, f32x4.add(c3, vZero));
    }

    for (; o < width; o++) {
      const ob: usize = (<usize>o) << 2;
      const b0: f32 = load<f32>(bias + ob);
      let c0: f32 = b0, c1: f32 = b0, c2: f32 = b0, c3: f32 = b0;
      let wp: usize = w + ob;
      for (let i: u32 = 0; i < width; i++, wp += wStrideBytes) {
        const ib: usize = (<usize>i) << 2;
        const wv: f32 = load<f32>(wp);
        c0 += load<f32>(x0 + ib) * wv;
        c1 += load<f32>(x1 + ib) * wv;
        c2 += load<f32>(x2 + ib) * wv;
        c3 += load<f32>(x3 + ib) * wv;
      }
      store<f32>(y0 + ob, c0 + <f32>0.0);
      store<f32>(y1 + ob, c1 + <f32>0.0);
      store<f32>(y2 + ob, c2 + <f32>0.0);
      store<f32>(y3 + ob, c3 + <f32>0.0);
    }
  }

  for (; bi < batch; bi++) {
    const xr: usize = x + (<usize>bi) * wStrideBytes;
    const yr: usize = y + (<usize>bi) * wStrideBytes;
    let o: u32 = 0;
    for (; o + 4 <= width; o += 4) {
      const ob: usize = (<usize>o) << 2;
      let c0: v128 = v128.load(bias + ob);
      let wp: usize = w + ob;
      for (let i: u32 = 0; i < width; i++, wp += wStrideBytes) {
        c0 = f32x4.add(c0, f32x4.mul(v128.load32_splat(xr + ((<usize>i) << 2)), v128.load(wp)));
      }
      v128.store(yr + ob, f32x4.add(c0, vZero));
    }
    for (; o < width; o++) {
      const ob: usize = (<usize>o) << 2;
      let acc: f32 = load<f32>(bias + ob);
      let wp: usize = w + ob;
      for (let i: u32 = 0; i < width; i++, wp += wStrideBytes) {
        acc += load<f32>(xr + ((<usize>i) << 2)) * load<f32>(wp);
      }
      store<f32>(yr + ob, acc + <f32>0.0);
    }
  }
}

export function mlp_forward(
  x: usize,
  w: usize,
  bias: usize,
  scratchA: usize,
  scratchB: usize,
  y: usize,
  batch: u32,
  width: u32,
  hiddenLayers: u32,
): void {
  const layers: u32 = hiddenLayers + 1;
  let input: usize = x;
  const wwBytes: usize = (<usize>(width * width)) << 2;
  const wBytes: usize = (<usize>width) << 2;
  const bw: u32 = batch * width;
  for (let layer: u32 = 0; layer < layers; layer++) {
    const out: usize = layer == layers - 1 ? y : ((layer & 1) == 0 ? scratchA : scratchB);
    linearLayerF32(input, w + (<usize>layer) * wwBytes, bias + (<usize>layer) * wBytes, out, batch, width);
    if (layer < layers - 1) {
      geluInPlace(out, bw);
    }
    input = out;
  }
}
