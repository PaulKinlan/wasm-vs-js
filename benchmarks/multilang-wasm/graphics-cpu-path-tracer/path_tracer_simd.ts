// path_tracer_simd.ts - Track B AssemblyScript SIMD128 4-ray packet path tracer
// Bit-identical to Track A path_tracer.ts: exact framebuffer digest 0x509d4baf
// and all 9 ABI counters.
// Traces 4 rays simultaneously in f32x4 SoA across the unrolled 13-node Cornell-box
// BVH, sphere intersection (f32x4.sqrt), xorshift32 RNG (i32x4), Russian roulette,
// hemisphere sampling, and Reinhard tone mapping with strict ascending sample reduction.

const MAX_WIDTH: u32 = 512;
const MAX_HEIGHT: u32 = 512;
const MAX_SPP: u32 = 64;
const MAX_BOUNCES: u32 = 4;
const EPSILON: f32 = 0.001;
const SEED: u32 = 0x6d2b79f5;

const COUNTERS_OFF: usize = 16;
// SoA sphere tables (7 spheres x 8 attributes, padded to 8 floats = 32B each)
const SP_CX_OFF: usize = 64;
const SP_CY_OFF: usize = 96;
const SP_CZ_OFF: usize = 128;
const SP_R2_OFF: usize = 160;
const SP_CR_OFF: usize = 192;
const SP_CG_OFF: usize = 224;
const SP_CB_OFF: usize = 256;
const SP_EMIT_OFF: usize = 288;
const FRAMEBUFFER_OFF: usize = 4096;

let sceneReady: i32 = 0;

// Module-level Wasm globals for multi-value SIMD outputs (zero allocation)
let gNormX: v128 = f32x4(0.0, 0.0, 0.0, 0.0);
let gNormY: v128 = f32x4(0.0, 0.0, 0.0, 0.0);
let gNormZ: v128 = f32x4(0.0, 0.0, 0.0, 0.0);
let gBest: v128 = f32x4(0.0, 0.0, 0.0, 0.0);
let gBestIdx: v128 = i32x4(0, 0, 0, 0);
let gNodeTests: u32 = 0;
let gIntersections: u32 = 0;

export function framebuffer_ptr(): u32 {
  return <u32>FRAMEBUFFER_OFF;
}

export function counters_ptr(): u32 {
  return <u32>COUNTERS_OFF;
}

function initSceneTables(): void {
  if (sceneReady != 0) return;
  const r4: f32 = 0.55;
  const r5: f32 = 0.45;
  const r6: f32 = 0.5;

  store<f32>(SP_CX_OFF, 0.0, 0);     store<f32>(SP_CY_OFF, -1001.0, 0);  store<f32>(SP_CZ_OFF, 0.0, 0);     store<f32>(SP_R2_OFF, 1000000.0, 0);
  store<f32>(SP_CX_OFF, -1001.0, 4); store<f32>(SP_CY_OFF, 0.0, 4);      store<f32>(SP_CZ_OFF, 0.0, 4);     store<f32>(SP_R2_OFF, 1000000.0, 4);
  store<f32>(SP_CX_OFF, 1001.0, 8);  store<f32>(SP_CY_OFF, 0.0, 8);      store<f32>(SP_CZ_OFF, 0.0, 8);     store<f32>(SP_R2_OFF, 1000000.0, 8);
  store<f32>(SP_CX_OFF, 0.0, 12);    store<f32>(SP_CY_OFF, 0.0, 12);     store<f32>(SP_CZ_OFF, -1001.0, 12); store<f32>(SP_R2_OFF, 1000000.0, 12);
  store<f32>(SP_CX_OFF, -0.6, 16);   store<f32>(SP_CY_OFF, -0.45, 16);   store<f32>(SP_CZ_OFF, 0.3, 16);    store<f32>(SP_R2_OFF, r4 * r4, 16);
  store<f32>(SP_CX_OFF, 0.65, 20);   store<f32>(SP_CY_OFF, -0.55, 20);   store<f32>(SP_CZ_OFF, -0.2, 20);   store<f32>(SP_R2_OFF, r5 * r5, 20);
  store<f32>(SP_CX_OFF, 0.0, 24);    store<f32>(SP_CY_OFF, 2.3, 24);     store<f32>(SP_CZ_OFF, 0.0, 24);    store<f32>(SP_R2_OFF, r6 * r6, 24);

  store<f32>(SP_CR_OFF, 0.72, 0);  store<f32>(SP_CG_OFF, 0.72, 0);  store<f32>(SP_CB_OFF, 0.72, 0);  store<f32>(SP_EMIT_OFF, 0.0, 0);
  store<f32>(SP_CR_OFF, 0.72, 4);  store<f32>(SP_CG_OFF, 0.12, 4);  store<f32>(SP_CB_OFF, 0.12, 4);  store<f32>(SP_EMIT_OFF, 0.0, 4);
  store<f32>(SP_CR_OFF, 0.12, 8);  store<f32>(SP_CG_OFF, 0.72, 8);  store<f32>(SP_CB_OFF, 0.18, 8);  store<f32>(SP_EMIT_OFF, 0.0, 8);
  store<f32>(SP_CR_OFF, 0.72, 12); store<f32>(SP_CG_OFF, 0.72, 12); store<f32>(SP_CB_OFF, 0.72, 12); store<f32>(SP_EMIT_OFF, 0.0, 12);
  store<f32>(SP_CR_OFF, 0.75, 16); store<f32>(SP_CG_OFF, 0.68, 16); store<f32>(SP_CB_OFF, 0.22, 16); store<f32>(SP_EMIT_OFF, 0.0, 16);
  store<f32>(SP_CR_OFF, 0.2, 20);  store<f32>(SP_CG_OFF, 0.38, 20); store<f32>(SP_CB_OFF, 0.82, 20); store<f32>(SP_EMIT_OFF, 0.0, 20);
  store<f32>(SP_CR_OFF, 1.0, 24);  store<f32>(SP_CG_OFF, 1.0, 24);  store<f32>(SP_CB_OFF, 1.0, 24);  store<f32>(SP_EMIT_OFF, 8.0, 24);

  sceneReady = 1;
}

@inline
function gather4(base: usize, s0: usize, s1: usize, s2: usize, s3: usize): v128 {
  let v: v128 = v128.load32_splat(base + (s0 << 2));
  v = v128.load32_lane(base + (s1 << 2), v, 1);
  v = v128.load32_lane(base + (s2 << 2), v, 2);
  v = v128.load32_lane(base + (s3 << 2), v, 3);
  return v;
}

@inline
function rng4(x: v128): v128 {
  x = v128.xor(x, i32x4.shl(x, 13));
  x = v128.xor(x, i32x4.shr_u(x, 17));
  x = v128.xor(x, i32x4.shl(x, 5));
  return x;
}

@inline
function unit4(x: v128): v128 {
  return f32x4.mul(
    f32x4.convert_i32x4_u(i32x4.shr_u(x, 8)),
    f32x4.splat(<f32>1.0 / <f32>16777216.0),
  );
}

@inline
function dot4(ax: v128, ay: v128, az: v128, bx: v128, by: v128, bz: v128): v128 {
  return f32x4.add(f32x4.mul(ax, bx), f32x4.add(f32x4.mul(ay, by), f32x4.mul(az, bz)));
}

@inline
function norm4(x: v128, y: v128, z: v128): void {
  const d: v128 = dot4(x, y, z, x, y, z);
  const vzero: v128 = f32x4(0.0, 0.0, 0.0, 0.0);
  const vone: v128 = f32x4(1.0, 1.0, 1.0, 1.0);
  const isZero: v128 = f32x4.eq(d, vzero);
  const l: v128 = f32x4.sqrt(d);
  gNormX = v128.bitselect(vzero, f32x4.div(x, l), isZero);
  gNormY = v128.bitselect(vone, f32x4.div(y, l), isZero);
  gNormZ = v128.bitselect(vzero, f32x4.div(z, l), isZero);
}

@inline
function hitBox4(
  active: v128,
  ox: v128, oy: v128, oz: v128,
  invx: v128, invy: v128, invz: v128,
  negx: v128, negy: v128, negz: v128,
  tmax: v128,
  mnx: f32, mny: f32, mnz: f32,
  mxx: f32, mxy: f32, mxz: f32,
): v128 {
  let lo: v128 = f32x4.splat(EPSILON);
  let hi: v128 = tmax;

  let t0: v128 = f32x4.mul(f32x4.sub(f32x4.splat(mnx), ox), invx);
  let t1: v128 = f32x4.mul(f32x4.sub(f32x4.splat(mxx), ox), invx);
  let a: v128 = v128.bitselect(t1, t0, negx);
  let b: v128 = v128.bitselect(t0, t1, negx);
  lo = f32x4.pmax(a, lo);
  hi = f32x4.pmin(b, hi);
  let ok: v128 = v128.andnot(active, f32x4.lt(hi, lo));

  t0 = f32x4.mul(f32x4.sub(f32x4.splat(mny), oy), invy);
  t1 = f32x4.mul(f32x4.sub(f32x4.splat(mxy), oy), invy);
  a = v128.bitselect(t1, t0, negy);
  b = v128.bitselect(t0, t1, negy);
  lo = f32x4.pmax(a, lo);
  hi = f32x4.pmin(b, hi);
  ok = v128.andnot(ok, f32x4.lt(hi, lo));

  t0 = f32x4.mul(f32x4.sub(f32x4.splat(mnz), oz), invz);
  t1 = f32x4.mul(f32x4.sub(f32x4.splat(mxz), oz), invz);
  a = v128.bitselect(t1, t0, negz);
  b = v128.bitselect(t0, t1, negz);
  lo = f32x4.pmax(a, lo);
  hi = f32x4.pmin(b, hi);
  return v128.andnot(ok, f32x4.lt(hi, lo));
}

@inline
function testSphere4(
  prim: i32,
  scx: f32, scy: f32, scz: f32, sr2: f32,
  mask: v128,
  nMask: u32,
  ox: v128, oy: v128, oz: v128,
  dx: v128, dy: v128, dz: v128,
): void {
  gIntersections += nMask;
  const ocx: v128 = f32x4.sub(ox, f32x4.splat(scx));
  const ocy: v128 = f32x4.sub(oy, f32x4.splat(scy));
  const ocz: v128 = f32x4.sub(oz, f32x4.splat(scz));
  const half: v128 = dot4(ocx, ocy, ocz, dx, dy, dz);
  const originSq: v128 = dot4(ocx, ocy, ocz, ocx, ocy, ocz);
  const c: v128 = f32x4.sub(originSq, f32x4.splat(sr2));
  const disc: v128 = f32x4.sub(f32x4.mul(half, half), c);
  const vzero: v128 = f32x4(0.0, 0.0, 0.0, 0.0);
  const validDisc: v128 = v128.and(mask, f32x4.ge(disc, vzero));
  if (!v128.any_true(validDisc)) return;

  const root: v128 = f32x4.sqrt(f32x4.pmax(disc, vzero));
  const nhalf: v128 = f32x4.neg(half);
  const tNear: v128 = f32x4.sub(nhalf, root);
  const tFar: v128 = f32x4.add(nhalf, root);
  const eps: v128 = f32x4.splat(EPSILON);
  const t: v128 = v128.bitselect(tFar, tNear, f32x4.le(tNear, eps));

  const gtEps: v128 = f32x4.gt(t, eps);
  const ltBest: v128 = f32x4.lt(t, gBest);
  const vprim: v128 = i32x4.splat(prim);
  const eqTie: v128 = v128.and(f32x4.eq(t, gBest), i32x4.lt_s(vprim, gBestIdx));
  const better: v128 = v128.and(v128.and(validDisc, gtEps), v128.or(ltBest, eqTie));
  gBest = v128.bitselect(t, gBest, better);
  gBestIdx = v128.bitselect(vprim, gBestIdx, better);
}

@inline
function intersect4(
  active: v128,
  nActive: u32,
  ox: v128, oy: v128, oz: v128,
  dx: v128, dy: v128, dz: v128,
): void {
  const one: v128 = f32x4(1.0, 1.0, 1.0, 1.0);
  const zero: v128 = f32x4(0.0, 0.0, 0.0, 0.0);
  const invx: v128 = f32x4.div(one, dx);
  const invy: v128 = f32x4.div(one, dy);
  const invz: v128 = f32x4.div(one, dz);
  const negx: v128 = f32x4.lt(invx, zero);
  const negy: v128 = f32x4.lt(invy, zero);
  const negz: v128 = f32x4.lt(invz, zero);

  gBest = f32x4.splat(1.0e30);
  gBestIdx = i32x4.splat(-1);
  let nt: u32 = gNodeTests + nActive;

  // Node 0: [-2001..2001, -2001..1000, -2001..1000]
  const m0: v128 = hitBox4(active, ox, oy, oz, invx, invy, invz, negx, negy, negz, gBest,
    -2001.0, -2001.0, -2001.0, 2001.0, 1000.0, 1000.0);
  const bm0: u32 = <u32>i32x4.bitmask(m0);
  if (bm0 != 0) {
    // Node 1 has identical AABB to Node 0 and best is unchanged => exact same mask m0
    nt += popcnt<u32>(bm0) * 4;

    // Node 3: children 7, 8
    const m3: v128 = hitBox4(m0, ox, oy, oz, invx, invy, invz, negx, negy, negz, gBest,
      -1000.0, -2001.0, -2001.0, 1000.0, 1000.0, 1000.0);
    const bm3: u32 = <u32>i32x4.bitmask(m3);
    if (bm3 != 0) {
      nt += popcnt<u32>(bm3) * 2;
      const m7: v128 = hitBox4(m3, ox, oy, oz, invx, invy, invz, negx, negy, negz, gBest,
        -1000.0, -2001.0, -1000.0, 1000.0, -1.0, 1000.0);
      const bm7: u32 = <u32>i32x4.bitmask(m7);
      if (bm7 != 0) testSphere4(0, 0.0, -1001.0, 0.0, 1000000.0, m7, popcnt<u32>(bm7), ox, oy, oz, dx, dy, dz);

      const m8: v128 = hitBox4(m3, ox, oy, oz, invx, invy, invz, negx, negy, negz, gBest,
        -1000.0, -1000.0, -2001.0, 1000.0, 1000.0, -1.0);
      const bm8: u32 = <u32>i32x4.bitmask(m8);
      if (bm8 != 0) testSphere4(3, 0.0, 0.0, -1001.0, 1000000.0, m8, popcnt<u32>(bm8), ox, oy, oz, dx, dy, dz);
    }

    // Node 4: children 9, 10
    const m4: v128 = hitBox4(m0, ox, oy, oz, invx, invy, invz, negx, negy, negz, gBest,
      -2001.0, -1000.0, -1000.0, 2001.0, 1000.0, 1000.0);
    const bm4: u32 = <u32>i32x4.bitmask(m4);
    if (bm4 != 0) {
      nt += popcnt<u32>(bm4) * 2;
      const m9: v128 = hitBox4(m4, ox, oy, oz, invx, invy, invz, negx, negy, negz, gBest,
        -2001.0, -1000.0, -1000.0, -1.0, 1000.0, 1000.0);
      const bm9: u32 = <u32>i32x4.bitmask(m9);
      if (bm9 != 0) testSphere4(1, -1001.0, 0.0, 0.0, 1000000.0, m9, popcnt<u32>(bm9), ox, oy, oz, dx, dy, dz);

      const m10: v128 = hitBox4(m4, ox, oy, oz, invx, invy, invz, negx, negy, negz, gBest,
        1.0, -1000.0, -1000.0, 2001.0, 1000.0, 1000.0);
      const bm10: u32 = <u32>i32x4.bitmask(m10);
      if (bm10 != 0) testSphere4(2, 1001.0, 0.0, 0.0, 1000000.0, m10, popcnt<u32>(bm10), ox, oy, oz, dx, dy, dz);
    }

    // Exact IEEE-754 tight AABB bounds for Nodes 2, 5, 6, 11, 12
    const n1150: f32 = reinterpret<f32>(0xbf933334);
    const n0650: f32 = reinterpret<f32>(0xbf266666);
    const p1100: f32 = reinterpret<f32>(0x3f8ccccc);
    const p2800: f32 = reinterpret<f32>(0x40333333);
    const p0850: f32 = reinterpret<f32>(0x3f59999a);
    const n0050: f32 = reinterpret<f32>(0xbd4cccd0);
    const p0100: f32 = reinterpret<f32>(0x3dccccd0);
    const p0200: f32 = reinterpret<f32>(0x3e4ccccc);
    const n0100: f32 = reinterpret<f32>(0xbdccccd0);
    const p0250: f32 = reinterpret<f32>(0x3e7fffff);
    const p1800: f32 = reinterpret<f32>(0x3fe66666);

    // Node 2: children 5, 6
    const m2: v128 = hitBox4(m0, ox, oy, oz, invx, invy, invz, negx, negy, negz, gBest,
      n1150, -1.0, n0650, p1100, p2800, p0850);
    const bm2: u32 = <u32>i32x4.bitmask(m2);
    if (bm2 != 0) {
      nt += popcnt<u32>(bm2) * 2;
      const m5: v128 = hitBox4(m2, ox, oy, oz, invx, invy, invz, negx, negy, negz, gBest,
        n1150, -1.0, -0.25, n0050, p0100, p0850);
      const bm5: u32 = <u32>i32x4.bitmask(m5);
      if (bm5 != 0) testSphere4(4, -0.6, -0.45, 0.3, <f32>0.55 * <f32>0.55, m5, popcnt<u32>(bm5), ox, oy, oz, dx, dy, dz);

      const m6: v128 = hitBox4(m2, ox, oy, oz, invx, invy, invz, negx, negy, negz, gBest,
        -0.5, -1.0, n0650, p1100, p2800, 0.5);
      const bm6: u32 = <u32>i32x4.bitmask(m6);
      if (bm6 != 0) {
        nt += popcnt<u32>(bm6) * 2;
        const m11: v128 = hitBox4(m6, ox, oy, oz, invx, invy, invz, negx, negy, negz, gBest,
          p0200, -1.0, n0650, p1100, n0100, p0250);
        const bm11: u32 = <u32>i32x4.bitmask(m11);
        if (bm11 != 0) testSphere4(5, 0.65, -0.55, -0.2, <f32>0.45 * <f32>0.45, m11, popcnt<u32>(bm11), ox, oy, oz, dx, dy, dz);

        const m12: v128 = hitBox4(m6, ox, oy, oz, invx, invy, invz, negx, negy, negz, gBest,
          -0.5, p1800, -0.5, 0.5, p2800, 0.5);
        const bm12: u32 = <u32>i32x4.bitmask(m12);
        if (bm12 != 0) testSphere4(6, 0.0, 2.3, 0.0, 0.25, m12, popcnt<u32>(bm12), ox, oy, oz, dx, dy, dz);
      }
    }
  }

  gNodeTests = nt;
}

export function render(width: u32, height: u32, spp: u32): i32 {
  if (
    width < 1 || height < 1 || spp < 1 ||
    width > MAX_WIDTH || height > MAX_HEIGHT || spp > MAX_SPP
  ) return 1;

  initSceneTables();

  let cRays: u32 = 0;
  let cBounces: u32 = 0;
  let cRngDraws: u32 = 0;
  gNodeTests = 0;
  gIntersections = 0;

  const vFw: v128 = f32x4.splat(<f32>width);
  const vFh: v128 = f32x4.splat(<f32>height);
  const vSpp: v128 = f32x4.splat(<f32>spp);
  const vZero: v128 = f32x4(0.0, 0.0, 0.0, 0.0);
  const vOne: v128 = f32x4(1.0, 1.0, 1.0, 1.0);
  const vTwo: v128 = f32x4(2.0, 2.0, 2.0, 2.0);
  const v1p7: v128 = f32x4.splat(1.7);
  const vEps: v128 = f32x4.splat(EPSILON);
  const v0p1: v128 = f32x4.splat(0.1);
  const v0p95: v128 = f32x4.splat(0.95);
  const v255: v128 = f32x4(255.0, 255.0, 255.0, 255.0);
  const vHalf: v128 = f32x4(0.5, 0.5, 0.5, 0.5);
  const v0123: v128 = i32x4(0, 1, 2, 3);
  const vI0: v128 = i32x4(0, 0, 0, 0);
  const vI255: v128 = i32x4(255, 255, 255, 255);
  const vSeedMul: v128 = i32x4.splat(<i32>0x85ebca6b);
  const vOzInit: v128 = f32x4.splat(4.5);
  const vDzInit: v128 = f32x4.splat(-4.5);

  for (let y: u32 = 0; y < height; y++) {
    const vFy: v128 = f32x4.splat(<f32>y);
    for (let x: u32 = 0; x < width; x++) {
      const pixel: u32 = y * width + x;
      const vFx: v128 = f32x4.splat(<f32>x);
      const pseed: u32 = SEED ^ (pixel * 0x9e3779b9);
      const vPseed: v128 = i32x4.splat(<i32>pseed);
      let ar: f32 = 0.0, ag: f32 = 0.0, ab: f32 = 0.0;

      for (let sbase: u32 = 0; sbase < spp; sbase += 4) {
        const rem: u32 = spp - sbase < 4 ? spp - sbase : 4;
        let active: v128 = i32x4.lt_u(v0123, i32x4.splat(<i32>rem));
        const vsamp: v128 = i32x4.add(i32x4.splat(<i32>sbase), v0123);
        let state: v128 = v128.xor(vPseed, i32x4.mul(vsamp, vSeedMul));

        state = rng4(state); const jx: v128 = unit4(state);
        state = rng4(state); const jy: v128 = unit4(state);
        cRngDraws += rem * 2;

        const px: v128 = f32x4.div(f32x4.add(vFx, jx), vFw);
        const py: v128 = f32x4.div(f32x4.add(vFy, jy), vFh);
        const sx: v128 = f32x4.mul(f32x4.sub(f32x4.mul(px, vTwo), vOne), v1p7);
        const sy: v128 = f32x4.mul(f32x4.sub(vOne, f32x4.mul(py, vTwo)), v1p7);

        let ox: v128 = vZero, oy: v128 = vZero, oz: v128 = vOzInit;
        norm4(sx, sy, vDzInit);
        let dx: v128 = gNormX, dy: v128 = gNormY, dz: v128 = gNormZ;

        let tr: v128 = vOne, tg: v128 = vOne, tb: v128 = vOne;
        let rr: v128 = vZero, rg: v128 = vZero, rb: v128 = vZero;
        let nActive: u32 = rem;
        cRays += rem;

        for (let bounce: u32 = 0; bounce < MAX_BOUNCES; bounce++) {
          intersect4(active, nActive, ox, oy, oz, dx, dy, dz);
          const best: v128 = gBest;
          const bestIdx: v128 = gBestIdx;

          const hit: v128 = v128.and(active, i32x4.ge_s(bestIdx, vI0));
          const bmHit: u32 = <u32>i32x4.bitmask(hit);
          if (bmHit == 0) break;
          cBounces += popcnt<u32>(bmHit);

          const i0: i32 = i32x4.extract_lane(bestIdx, 0);
          const i1: i32 = i32x4.extract_lane(bestIdx, 1);
          const i2: i32 = i32x4.extract_lane(bestIdx, 2);
          const i3: i32 = i32x4.extract_lane(bestIdx, 3);
          const s0: usize = i0 >= 0 ? <usize>i0 : 0;
          const s1: usize = i1 >= 0 ? <usize>i1 : 0;
          const s2: usize = i2 >= 0 ? <usize>i2 : 0;
          const s3: usize = i3 >= 0 ? <usize>i3 : 0;

          const emit: v128 = gather4(SP_EMIT_OFF, s0, s1, s2, s3);
          const isEmit: v128 = v128.and(hit, f32x4.gt(emit, vZero));
          if (v128.any_true(isEmit)) {
            rr = v128.bitselect(f32x4.add(rr, f32x4.mul(tr, emit)), rr, isEmit);
            rg = v128.bitselect(f32x4.add(rg, f32x4.mul(tg, emit)), rg, isEmit);
            rb = v128.bitselect(f32x4.add(rb, f32x4.mul(tb, emit)), rb, isEmit);
          }
          active = v128.andnot(hit, isEmit);
          let bmAct: u32 = <u32>i32x4.bitmask(active);
          if (bmAct == 0) break;
          nActive = popcnt<u32>(bmAct);

          tr = f32x4.mul(tr, gather4(SP_CR_OFF, s0, s1, s2, s3));
          tg = f32x4.mul(tg, gather4(SP_CG_OFF, s0, s1, s2, s3));
          tb = f32x4.mul(tb, gather4(SP_CB_OFF, s0, s1, s2, s3));

          if (bounce >= 2) {
            const tmaxC: v128 = f32x4.pmax(f32x4.pmax(tb, tg), tr);
            const prob: v128 = f32x4.pmax(f32x4.pmin(tmaxC, v0p95), v0p1);
            const nstate: v128 = rng4(state);
            state = v128.bitselect(nstate, state, active);
            cRngDraws += nActive;
            active = v128.andnot(active, f32x4.gt(unit4(state), prob));
            bmAct = <u32>i32x4.bitmask(active);
            if (bmAct == 0) break;
            nActive = popcnt<u32>(bmAct);
            tr = f32x4.div(tr, prob);
            tg = f32x4.div(tg, prob);
            tb = f32x4.div(tb, prob);
          }

          cRngDraws += nActive * 3;
          cRays += nActive;
          if (bounce == MAX_BOUNCES - 1) break;

          const pxH: v128 = f32x4.add(ox, f32x4.mul(dx, best));
          const pyH: v128 = f32x4.add(oy, f32x4.mul(dy, best));
          const pzH: v128 = f32x4.add(oz, f32x4.mul(dz, best));
          const scx: v128 = gather4(SP_CX_OFF, s0, s1, s2, s3);
          const scy: v128 = gather4(SP_CY_OFF, s0, s1, s2, s3);
          const scz: v128 = gather4(SP_CZ_OFF, s0, s1, s2, s3);
          norm4(f32x4.sub(pxH, scx), f32x4.sub(pyH, scy), f32x4.sub(pzH, scz));
          const nx: v128 = gNormX, ny: v128 = gNormY, nz: v128 = gNormZ;

          const st1: v128 = rng4(state);
          const st2: v128 = rng4(st1);
          const st3: v128 = rng4(st2);
          state = v128.bitselect(st3, state, active);

          const rx: v128 = f32x4.sub(f32x4.mul(unit4(st1), vTwo), vOne);
          const ry: v128 = f32x4.sub(f32x4.mul(unit4(st2), vTwo), vOne);
          const rz: v128 = f32x4.sub(f32x4.mul(unit4(st3), vTwo), vOne);
          norm4(rx, ry, rz);
          const hx: v128 = gNormX, hy: v128 = gNormY, hz: v128 = gNormZ;

          const flip: v128 = f32x4.lt(dot4(hx, hy, hz, nx, ny, nz), vZero);
          dx = v128.bitselect(f32x4.neg(hx), hx, flip);
          dy = v128.bitselect(f32x4.neg(hy), hy, flip);
          dz = v128.bitselect(f32x4.neg(hz), hz, flip);
          ox = f32x4.add(pxH, f32x4.mul(nx, vEps));
          oy = f32x4.add(pyH, f32x4.mul(ny, vEps));
          oz = f32x4.add(pzH, f32x4.mul(nz, vEps));
        }

        // Strict ascending sample order reduction (0 -> 1 -> 2 -> 3) for 0 ULP bit-identity
        ar += f32x4.extract_lane(rr, 0);
        ag += f32x4.extract_lane(rg, 0);
        ab += f32x4.extract_lane(rb, 0);
        if (rem > 1) {
          ar += f32x4.extract_lane(rr, 1);
          ag += f32x4.extract_lane(rg, 1);
          ab += f32x4.extract_lane(rb, 1);
        }
        if (rem > 2) {
          ar += f32x4.extract_lane(rr, 2);
          ag += f32x4.extract_lane(rg, 2);
          ab += f32x4.extract_lane(rb, 2);
        }
        if (rem > 3) {
          ar += f32x4.extract_lane(rr, 3);
          ag += f32x4.extract_lane(rg, 3);
          ab += f32x4.extract_lane(rb, 3);
        }
      }

      let rgb: v128 = f32x4.replace_lane(vZero, 0, ar);
      rgb = f32x4.replace_lane(rgb, 1, ag);
      rgb = f32x4.replace_lane(rgb, 2, ab);
      const val: v128 = f32x4.div(rgb, vSpp);
      const mapped: v128 = f32x4.div(val, f32x4.add(vOne, val));
      const clamped: v128 = f32x4.pmax(vZero, f32x4.pmin(vOne, mapped));
      const scaled: v128 = f32x4.add(f32x4.mul(f32x4.sqrt(clamped), v255), vHalf);
      const q: v128 = i32x4.min_s(i32x4.max_s(i32x4.trunc_sat_f32x4_s(scaled), vI0), vI255);
      const off: usize = FRAMEBUFFER_OFF + (<usize>pixel << 2);
      store<u8>(off, <u8>i32x4.extract_lane(q, 0), 0);
      store<u8>(off, <u8>i32x4.extract_lane(q, 1), 1);
      store<u8>(off, <u8>i32x4.extract_lane(q, 2), 2);
      store<u8>(off, 255, 3);
    }
  }

  store<u32>(COUNTERS_OFF, cRays, 0);
  store<u32>(COUNTERS_OFF, cBounces, 4);
  store<u32>(COUNTERS_OFF, gNodeTests, 8);
  store<u32>(COUNTERS_OFF, gIntersections, 12);
  store<u32>(COUNTERS_OFF, width * height * spp, 16);
  store<u32>(COUNTERS_OFF, cRngDraws, 20);
  store<u32>(COUNTERS_OFF, 0, 24);
  store<u32>(COUNTERS_OFF, width * height * 4, 28);
  store<u32>(COUNTERS_OFF, 1, 32);
  return 0;
}
