// rigid_engine_simd.ts — Track B AssemblyScript SIMD128 kernel for
// simulation.rigid-body-2d.v1.
//
// Bit-identical to Track A rigid_engine.ts and JS oracle across all 6,000 checkpoint
// floats and all 13 telemetry counters (raw digest 0x3bdf2825, runnerDigest 1005079664):
// - f32x4 updateBasis() hoisted to once per timestep (angles invariant across velocity
//   and position iterations), precomputing ground_ry, packed geom={cos,sin,hx,hy}, and
//   exact self-projection radii h_self_buf.
// - Fused 16-wide + 8-wide scalar-guarded SIMD128 sweep-and-prune broadphase with
//   v128.any_true fast skip and i32x4 vectorized comparison counter c[1].
// - Algebraic 4-axis f32x4 SAT using OBB orthogonality + f32x4.pmin slop fast-path.
// - 16-wide SIMD128 ground sweep and SIMD128 state quantization (restricted to modified
//   fields per solver pass).
// Fits inside 256 Wasm pages (16777216 bytes); zero heap allocations, zero runtime imports.

const BODIES: u32 = 500;
const JOINTS: u32 = 19;
const HEADER_BYTES: u32 = 96;
const BODY_WORDS: u32 = 11;
const JOINT_BYTES: u32 = 32;
const FIXTURE_BYTES: u32 = HEADER_BYTES + BODIES * BODY_WORDS * 4 + JOINTS * JOINT_BYTES; // 22704
const MAX_PAIRS: u32 = 8192;
const MAX_CHECKPOINTS: u32 = 6;
const STATE_VALUES: u32 = BODIES * 6; // 3000
const PI: f32 = 3.1415927410125732;
const TAU: f32 = 6.2831854820251465;

// 16-byte aligned fixed linear-memory layout (no heap, no static data segments).
const FIXTURE_OFF: usize = 0;
const B: usize = <usize>BODIES * 4; // 2000 (16-byte aligned)
const B_PAD32: usize = <usize>(BODIES + 32) * 4; // 2128 (16-byte aligned)
const B_PAD16: usize = <usize>(BODIES + 16) * 4; // 2064 (16-byte aligned)

const X_OFF: usize = 22784; // >= FIXTURE_BYTES (22704), 16-byte aligned
const Y_OFF: usize = X_OFF + B;
const ANGLE_OFF: usize = Y_OFF + B;
const VX_OFF: usize = ANGLE_OFF + B;
const VY_OFF: usize = VX_OFF + B;
const OMEGA_OFF: usize = VY_OFF + B;
const INV_MASS_OFF: usize = OMEGA_OFF + B;
const INV_INERTIA_OFF: usize = INV_MASS_OFF + B;
const HALF_X_OFF: usize = INV_INERTIA_OFF + B;
const HALF_Y_OFF: usize = HALF_X_OFF + B;
const TORQUE_OFF: usize = HALF_Y_OFF + B;
const COSINE_OFF: usize = TORQUE_OFF + B;
const SINE_OFF: usize = COSINE_OFF + B;
const EXTENT_X_OFF: usize = SINE_OFF + B;
const EXTENT_Y_OFF: usize = EXTENT_X_OFF + B;
const GROUND_RY_OFF: usize = EXTENT_Y_OFF + B;
const GEOM_OFF: usize = GROUND_RY_OFF + B; // BODIES * 16 = 8000
const H_SELF_OFF: usize = GEOM_OFF + <usize>BODIES * 16; // BODIES * 8 = 4000
const MIN_X_OFF: usize = H_SELF_OFF + <usize>BODIES * 8;
const MAX_X_OFF: usize = MIN_X_OFF + B;
const SORTED_MIN_X_OFF: usize = MAX_X_OFF + B;
const SORTED_MAX_X_OFF: usize = SORTED_MIN_X_OFF + B_PAD32;
const SORTED_Y_OFF: usize = SORTED_MAX_X_OFF + B_PAD16;
const SORTED_EY_OFF: usize = SORTED_Y_OFF + B_PAD32;
const ORDER_OFF: usize = SORTED_EY_OFF + B_PAD32;

const J_STRIDE: usize = 80; // >= JOINTS * 4 (76), 16-byte aligned
const JOINT_A_OFF: usize = ORDER_OFF + B_PAD32;
const JOINT_B_OFF: usize = JOINT_A_OFF + J_STRIDE;
const LOCAL_AX_OFF: usize = JOINT_B_OFF + J_STRIDE;
const LOCAL_AY_OFF: usize = LOCAL_AX_OFF + J_STRIDE;
const LOCAL_BX_OFF: usize = LOCAL_AY_OFF + J_STRIDE;
const LOCAL_BY_OFF: usize = LOCAL_BX_OFF + J_STRIDE;
const JOINT_REST_OFF: usize = LOCAL_BY_OFF + J_STRIDE;
const JOINT_STIFF_OFF: usize = JOINT_REST_OFF + J_STRIDE;

const PAIR_BYTES: usize = <usize>(MAX_PAIRS + 16) * 4; // 32832 (16-byte aligned)
const PAIR_A_OFF: usize = JOINT_STIFF_OFF + J_STRIDE;
const PAIR_B_OFF: usize = PAIR_A_OFF + PAIR_BYTES;
const RESULT_OFF: usize = PAIR_B_OFF + PAIR_BYTES;
const RESULT_CHECKPOINTS_OFF: usize = RESULT_OFF + 64;

// Globals for Manifold and JointGeometry (zero allocation).
let mNx: f32 = 0.0, mNy: f32 = 0.0, mPen: f32 = 0.0, mCx: f32 = 0.0, mCy: f32 = 0.0;
let gA: u32 = 0, gB: u32 = 0;
let gRax: f32 = 0.0, gRay: f32 = 0.0, gRbx: f32 = 0.0, gRby: f32 = 0.0;
let gLength: f32 = 0.0, gNx: f32 = 0.0, gNy: f32 = 0.0;

@inline
function fget(base: usize, i: u32): f32 {
  return load<f32>(base + ((<usize>i) << 2));
}

@inline
function fset(base: usize, i: u32, v: f32): void {
  store<f32>(base + ((<usize>i) << 2), v);
}

@inline
function uget(base: usize, i: u32): u32 {
  return load<u32>(base + ((<usize>i) << 2));
}

@inline
function uset(base: usize, i: u32, v: u32): void {
  store<u32>(base + ((<usize>i) << 2), v);
}

@inline
function counterAdd(i: u32, delta: u32): void {
  const p: usize = RESULT_OFF + ((<usize>i) << 2);
  store<u32>(p, load<u32>(p) + delta);
}

@inline
function u32At(o: u32): u32 {
  return load<u32>(FIXTURE_OFF + <usize>o);
}

@inline
function f32At(o: u32): f32 {
  return load<f32>(FIXTURE_OFF + <usize>o);
}

@inline
function cross(ax: f32, ay: f32, bx: f32, by: f32): f32 {
  return ax * by - ay * bx;
}

@inline
function clampf(v: f32, lo: f32, hi: f32): f32 {
  return v < lo ? lo : (v > hi ? hi : v);
}

export function fixture_ptr(): u32 {
  return <u32>FIXTURE_OFF;
}

export function result_ptr(): u32 {
  return <u32>RESULT_OFF;
}

@inline
function wrapF32x4(a0: v128): v128 {
  const vPi: v128 = f32x4(3.1415927410125732, 3.1415927410125732, 3.1415927410125732, 3.1415927410125732);
  const vMPi: v128 = f32x4(-3.1415927410125732, -3.1415927410125732, -3.1415927410125732, -3.1415927410125732);
  const vTau: v128 = f32x4(6.2831854820251465, 6.2831854820251465, 6.2831854820251465, 6.2831854820251465);
  let a: v128 = a0;
  let gt: v128 = f32x4.gt(a, vPi);
  if (v128.any_true(gt)) {
    do {
      a = v128.bitselect(f32x4.sub(a, vTau), a, gt);
      gt = f32x4.gt(a, vPi);
    } while (v128.any_true(gt));
  }
  let lt: v128 = f32x4.lt(a, vMPi);
  if (v128.any_true(lt)) {
    do {
      a = v128.bitselect(f32x4.add(a, vTau), a, lt);
      lt = f32x4.lt(a, vMPi);
    } while (v128.any_true(lt));
  }
  return a;
}

function updateBasis(): void {
  const vOne: v128 = f32x4(1.0, 1.0, 1.0, 1.0);
  const vMOne: v128 = f32x4(-1.0, -1.0, -1.0, -1.0);
  const vZero: v128 = f32x4(0.0, 0.0, 0.0, 0.0);
  const c1: v128 = f32x4(<f32>(-1.0 / 2.0), <f32>(-1.0 / 2.0), <f32>(-1.0 / 2.0), <f32>(-1.0 / 2.0));
  const c2: v128 = f32x4(<f32>(1.0 / 24.0), <f32>(1.0 / 24.0), <f32>(1.0 / 24.0), <f32>(1.0 / 24.0));
  const c3: v128 = f32x4(<f32>(-1.0 / 720.0), <f32>(-1.0 / 720.0), <f32>(-1.0 / 720.0), <f32>(-1.0 / 720.0));
  const s1: v128 = f32x4(<f32>(-1.0 / 6.0), <f32>(-1.0 / 6.0), <f32>(-1.0 / 6.0), <f32>(-1.0 / 6.0));
  const s2: v128 = f32x4(<f32>(1.0 / 120.0), <f32>(1.0 / 120.0), <f32>(1.0 / 120.0), <f32>(1.0 / 120.0));
  const s3: v128 = f32x4(<f32>(-1.0 / 5040.0), <f32>(-1.0 / 5040.0), <f32>(-1.0 / 5040.0), <f32>(-1.0 / 5040.0));

  for (let i: u32 = 0; i < BODIES; i += 4) {
    const ib: usize = (<usize>i) << 2;
    const a: v128 = wrapF32x4(v128.load(ANGLE_OFF + ib));
    const a2: v128 = f32x4.mul(a, a);
    const c: v128 = f32x4.add(vOne, f32x4.mul(a2, f32x4.add(c1, f32x4.mul(a2, f32x4.add(c2, f32x4.mul(a2, c3))))));
    const s: v128 = f32x4.add(a, f32x4.mul(f32x4.mul(a, a2), f32x4.add(s1, f32x4.mul(a2, f32x4.add(s2, f32x4.mul(a2, s3))))));
    v128.store(COSINE_OFF + ib, c);
    v128.store(SINE_OFF + ib, s);

    const ac: v128 = f32x4.abs(c);
    const asv: v128 = f32x4.abs(s);
    const hx: v128 = v128.load(HALF_X_OFF + ib);
    const hy: v128 = v128.load(HALF_Y_OFF + ib);
    v128.store(EXTENT_X_OFF + ib, f32x4.add(f32x4.mul(ac, hx), f32x4.mul(asv, hy)));
    v128.store(EXTENT_Y_OFF + ib, f32x4.add(f32x4.mul(asv, hx), f32x4.mul(ac, hy)));

    const su: v128 = v128.bitselect(vMOne, vOne, f32x4.gt(s, vZero));
    const sv: v128 = v128.bitselect(vMOne, vOne, f32x4.gt(c, vZero));
    v128.store(GROUND_RY_OFF + ib, f32x4.add(f32x4.mul(f32x4.mul(su, hx), s), f32x4.mul(f32x4.mul(sv, hy), c)));

    const csLo: v128 = i32x4.shuffle(c, s, 0, 4, 1, 5);
    const csHi: v128 = i32x4.shuffle(c, s, 2, 6, 3, 7);
    const hLo: v128 = i32x4.shuffle(hx, hy, 0, 4, 1, 5);
    const hHi: v128 = i32x4.shuffle(hx, hy, 2, 6, 3, 7);
    const gBase: usize = GEOM_OFF + ((<usize>i) << 4);
    v128.store(gBase, i64x2.shuffle(csLo, hLo, 0, 2), 0);
    v128.store(gBase, i64x2.shuffle(csLo, hLo, 1, 3), 16);
    v128.store(gBase, i64x2.shuffle(csHi, hHi, 0, 2), 32);
    v128.store(gBase, i64x2.shuffle(csHi, hHi, 1, 3), 48);

    const r2: v128 = f32x4.add(f32x4.mul(c, c), f32x4.mul(s, s));
    const hu: v128 = f32x4.mul(hx, r2);
    const hv: v128 = f32x4.mul(hy, r2);
    const hsBase: usize = H_SELF_OFF + ((<usize>i) << 3);
    v128.store(hsBase, i32x4.shuffle(hu, hv, 0, 4, 1, 5), 0);
    v128.store(hsBase, i32x4.shuffle(hu, hv, 2, 6, 3, 7), 16);
  }
}

@inline
function quantizeF32x4(a: v128): v128 {
  const v1000: v128 = f32x4(1000.0, 1000.0, 1000.0, 1000.0);
  const vZero: v128 = f32x4(0.0, 0.0, 0.0, 0.0);
  const vHalf: v128 = f32x4(0.5, 0.5, 0.5, 0.5);
  const vMHalf: v128 = f32x4(-0.5, -0.5, -0.5, -0.5);
  const s: v128 = f32x4.mul(a, v1000);
  const adj: v128 = v128.bitselect(vMHalf, vHalf, f32x4.lt(s, vZero));
  const r: v128 = i32x4.trunc_sat_f32x4_s(f32x4.add(s, adj));
  return f32x4.div(f32x4.convert_i32x4_s(r), v1000);
}

function quantizeStateAll(): void {
  for (let i: u32 = 0; i < BODIES; i += 4) {
    const ib: usize = (<usize>i) << 2;
    v128.store(X_OFF + ib, quantizeF32x4(v128.load(X_OFF + ib)));
    v128.store(Y_OFF + ib, quantizeF32x4(v128.load(Y_OFF + ib)));
    v128.store(ANGLE_OFF + ib, quantizeF32x4(wrapF32x4(v128.load(ANGLE_OFF + ib))));
    v128.store(VX_OFF + ib, quantizeF32x4(v128.load(VX_OFF + ib)));
    v128.store(VY_OFF + ib, quantizeF32x4(v128.load(VY_OFF + ib)));
    v128.store(OMEGA_OFF + ib, quantizeF32x4(v128.load(OMEGA_OFF + ib)));
  }
}

function quantizeStateXy(): void {
  for (let i: u32 = 0; i < BODIES; i += 4) {
    const ib: usize = (<usize>i) << 2;
    v128.store(X_OFF + ib, quantizeF32x4(v128.load(X_OFF + ib)));
    v128.store(Y_OFF + ib, quantizeF32x4(v128.load(Y_OFF + ib)));
  }
}

@inline
function satFull(a: u32, b: u32): bool {
  const ga: v128 = v128.load(GEOM_OFF + ((<usize>a) << 4));
  const gb: v128 = v128.load(GEOM_OFF + ((<usize>b) << 4));
  const negOdd: v128 = i32x4(0, -2147483648, 0, -2147483648);
  const axV: v128 = v128.xor(i32x4.shuffle(ga, gb, 0, 1, 4, 5), negOdd);
  const ayV: v128 = i32x4.shuffle(ga, gb, 1, 0, 5, 4);

  const xa: f32 = fget(X_OFF, a), ya: f32 = fget(Y_OFF, a);
  const xb: f32 = fget(X_OFF, b), yb: f32 = fget(Y_OFF, b);
  const dV: v128 = f32x4.add(
    f32x4.mul(f32x4.splat(xb - xa), axV),
    f32x4.mul(f32x4.splat(yb - ya), ayV),
  );

  const p1: v128 = f32x4.mul(i32x4.shuffle(ga, ga, 0, 1, 0, 1), i32x4.shuffle(gb, gb, 0, 0, 0, 0));
  const p2: v128 = f32x4.mul(v128.xor(i32x4.shuffle(ga, ga, 1, 0, 1, 0), negOdd), i32x4.shuffle(gb, gb, 1, 1, 1, 1));
  const cs: v128 = f32x4.abs(f32x4.add(p1, p2));
  const sc: v128 = i32x4.shuffle(cs, cs, 1, 0, 3, 2);

  const hSelf: v128 = v128.load64_lane(
    H_SELF_OFF + ((<usize>b) << 3),
    v128.load64_zero(H_SELF_OFF + ((<usize>a) << 3)),
    1,
  );
  const t1: v128 = f32x4.mul(i32x4.shuffle(gb, ga, 2, 2, 6, 6), cs);
  const t2: v128 = f32x4.mul(i32x4.shuffle(gb, ga, 3, 3, 7, 7), sc);
  const r01: v128 = f32x4.add(f32x4.add(hSelf, t1), t2);
  const r23: v128 = f32x4.add(f32x4.add(t1, t2), hSelf);
  const radiusV: v128 = i64x2.shuffle(r01, r23, 0, 3);
  const overlapV: v128 = f32x4.sub(radiusV, f32x4.abs(dV));

  if (v128.any_true(f32x4.le(overlapV, f32x4(0.0, 0.0, 0.0, 0.0)))) return false;

  const ca: f32 = f32x4.extract_lane(ga, 0), sa: f32 = f32x4.extract_lane(ga, 1);
  const hxa: f32 = f32x4.extract_lane(ga, 2), hya: f32 = f32x4.extract_lane(ga, 3);
  const cb: f32 = f32x4.extract_lane(gb, 0), sb: f32 = f32x4.extract_lane(gb, 1);
  const hxb: f32 = f32x4.extract_lane(gb, 2), hyb: f32 = f32x4.extract_lane(gb, 3);

  const ov0: f32 = f32x4.extract_lane(overlapV, 0);
  const ov1: f32 = f32x4.extract_lane(overlapV, 1);
  const ov2: f32 = f32x4.extract_lane(overlapV, 2);
  const ov3: f32 = f32x4.extract_lane(overlapV, 3);
  let minimum: f32 = ov0, axB: f32 = ca, ayB: f32 = sa, dB: f32 = f32x4.extract_lane(dV, 0);
  if (ov1 < minimum) { minimum = ov1; axB = -sa; ayB = ca; dB = f32x4.extract_lane(dV, 1); }
  if (ov2 < minimum) { minimum = ov2; axB = cb; ayB = sb; dB = f32x4.extract_lane(dV, 2); }
  if (ov3 < minimum) { minimum = ov3; axB = -sb; ayB = cb; dB = f32x4.extract_lane(dV, 3); }
  const s: f32 = dB < <f32>0.0 ? <f32>-1.0 : <f32>1.0;
  const nx: f32 = axB * s, ny: f32 = ayB * s;

  const sau: f32 = (nx * ca + ny * sa) < <f32>0.0 ? <f32>-1.0 : <f32>1.0;
  const sav: f32 = (nx * -sa + ny * ca) < <f32>0.0 ? <f32>-1.0 : <f32>1.0;
  const sbu: f32 = ((-nx) * cb + (-ny) * sb) < <f32>0.0 ? <f32>-1.0 : <f32>1.0;
  const sbv: f32 = ((-nx) * -sb + (-ny) * cb) < <f32>0.0 ? <f32>-1.0 : <f32>1.0;
  const sax: f32 = xa + sau * hxa * ca + sav * hya * -sa;
  const say: f32 = ya + sau * hxa * sa + sav * hya * ca;
  const sbx: f32 = xb + sbu * hxb * cb + sbv * hyb * -sb;
  const sby: f32 = yb + sbu * hxb * sb + sbv * hyb * cb;
  mNx = nx; mNy = ny; mPen = minimum;
  mCx = (sax + sbx) * <f32>0.5;
  mCy = (say + sby) * <f32>0.5;
  return true;
}

@inline
function satAndResolvePos(a: u32, b: u32): u32 {
  const ga: v128 = v128.load(GEOM_OFF + ((<usize>a) << 4));
  const gb: v128 = v128.load(GEOM_OFF + ((<usize>b) << 4));
  const negOdd: v128 = i32x4(0, -2147483648, 0, -2147483648);
  const axV: v128 = v128.xor(i32x4.shuffle(ga, gb, 0, 1, 4, 5), negOdd);
  const ayV: v128 = i32x4.shuffle(ga, gb, 1, 0, 5, 4);

  const xa: f32 = fget(X_OFF, a), ya: f32 = fget(Y_OFF, a);
  const xb: f32 = fget(X_OFF, b), yb: f32 = fget(Y_OFF, b);
  const dV: v128 = f32x4.add(
    f32x4.mul(f32x4.splat(xb - xa), axV),
    f32x4.mul(f32x4.splat(yb - ya), ayV),
  );

  const p1: v128 = f32x4.mul(i32x4.shuffle(ga, ga, 0, 1, 0, 1), i32x4.shuffle(gb, gb, 0, 0, 0, 0));
  const p2: v128 = f32x4.mul(v128.xor(i32x4.shuffle(ga, ga, 1, 0, 1, 0), negOdd), i32x4.shuffle(gb, gb, 1, 1, 1, 1));
  const cs: v128 = f32x4.abs(f32x4.add(p1, p2));
  const sc: v128 = i32x4.shuffle(cs, cs, 1, 0, 3, 2);

  const hSelf: v128 = v128.load64_lane(
    H_SELF_OFF + ((<usize>b) << 3),
    v128.load64_zero(H_SELF_OFF + ((<usize>a) << 3)),
    1,
  );
  const t1: v128 = f32x4.mul(i32x4.shuffle(gb, ga, 2, 2, 6, 6), cs);
  const t2: v128 = f32x4.mul(i32x4.shuffle(gb, ga, 3, 3, 7, 7), sc);
  const r01: v128 = f32x4.add(f32x4.add(hSelf, t1), t2);
  const r23: v128 = f32x4.add(f32x4.add(t1, t2), hSelf);
  const radiusV: v128 = i64x2.shuffle(r01, r23, 0, 3);
  const overlapV: v128 = f32x4.sub(radiusV, f32x4.abs(dV));

  const m2: v128 = f32x4.pmin(overlapV, i32x4.shuffle(overlapV, overlapV, 2, 3, 0, 1));
  const m1: v128 = f32x4.pmin(m2, i32x4.shuffle(m2, m2, 1, 0, 3, 2));
  const minOv: f32 = f32x4.extract_lane(m1, 0);
  const hit: u32 = minOv > <f32>0.0 ? 1 : 0;
  if (minOv <= <f32>0.001) return hit;
  const depth: f32 = minOv - <f32>0.001;

  const ov0: f32 = f32x4.extract_lane(overlapV, 0);
  const ov1: f32 = f32x4.extract_lane(overlapV, 1);
  const ov2: f32 = f32x4.extract_lane(overlapV, 2);
  const ov3: f32 = f32x4.extract_lane(overlapV, 3);
  let minimum: f32 = ov0;
  let axB: f32 = f32x4.extract_lane(axV, 0);
  let ayB: f32 = f32x4.extract_lane(ayV, 0);
  let dB: f32 = f32x4.extract_lane(dV, 0);
  if (ov1 < minimum) { minimum = ov1; axB = f32x4.extract_lane(axV, 1); ayB = f32x4.extract_lane(ayV, 1); dB = f32x4.extract_lane(dV, 1); }
  if (ov2 < minimum) { minimum = ov2; axB = f32x4.extract_lane(axV, 2); ayB = f32x4.extract_lane(ayV, 2); dB = f32x4.extract_lane(dV, 2); }
  if (ov3 < minimum) { minimum = ov3; axB = f32x4.extract_lane(axV, 3); ayB = f32x4.extract_lane(ayV, 3); dB = f32x4.extract_lane(dV, 3); }

  const ima: f32 = fget(INV_MASS_OFF, a), imb: f32 = fget(INV_MASS_OFF, b);
  const den: f32 = ima + imb;
  if (den > <f32>0.0) {
    const s: f32 = dB < <f32>0.0 ? <f32>-1.0 : <f32>1.0;
    const nx: f32 = axB * s, ny: f32 = ayB * s;
    const imp: f32 = (depth < <f32>0.05 ? depth : <f32>0.05) / den;
    const ix: f32 = imp * nx, iy: f32 = imp * ny;
    fset(X_OFF, a, xa - ix * ima);
    fset(Y_OFF, a, ya - iy * ima);
    fset(X_OFF, b, xb + ix * imb);
    fset(Y_OFF, b, yb + iy * imb);
  }
  return 1;
}

function buildPairsNoBasis(): u32 {
  for (let i: u32 = 0; i < BODIES; i += 4) {
    const ib: usize = (<usize>i) << 2;
    const vxV: v128 = v128.load(X_OFF + ib);
    const exV: v128 = v128.load(EXTENT_X_OFF + ib);
    v128.store(MIN_X_OFF + ib, f32x4.sub(vxV, exV));
    v128.store(MAX_X_OFF + ib, f32x4.add(vxV, exV));
  }

  let prevK: f32 = fget(MIN_X_OFF, uget(ORDER_OFF, 0));
  fset(SORTED_MIN_X_OFF, 0, prevK);
  for (let k: u32 = 1; k < BODIES; k++) {
    const id: u32 = uget(ORDER_OFF, k);
    const key: f32 = fget(MIN_X_OFF, id);
    if (prevK < key) {
      fset(SORTED_MIN_X_OFF, k, key);
      prevK = key;
      continue;
    }
    if (prevK == key && uget(ORDER_OFF, k - 1) < id) {
      fset(SORTED_MIN_X_OFF, k, key);
      prevK = key;
      continue;
    }
    let at: u32 = k;
    while (at > 0) {
      const pk: f32 = fget(SORTED_MIN_X_OFF, at - 1);
      const p: u32 = uget(ORDER_OFF, at - 1);
      if (pk < key || (pk == key && p < id)) break;
      fset(SORTED_MIN_X_OFF, at, pk);
      uset(ORDER_OFF, at, p);
      at--;
    }
    fset(SORTED_MIN_X_OFF, at, key);
    uset(ORDER_OFF, at, id);
    prevK = fget(SORTED_MIN_X_OFF, k);
  }

  for (let k: u32 = 0; k < BODIES; k++) {
    const id: u32 = uget(ORDER_OFF, k);
    fset(SORTED_MAX_X_OFF, k, fget(MAX_X_OFF, id));
    fset(SORTED_Y_OFF, k, fget(Y_OFF, id));
    fset(SORTED_EY_OFF, k, fget(EXTENT_Y_OFF, id));
  }
  {
    const vInf: v128 = f32x4.splat(<f32>Infinity);
    const vBig: v128 = f32x4(1e20, 1e20, 1e20, 1e20);
    const vNeg: v128 = f32x4(-1.0, -1.0, -1.0, -1.0);
    for (let k: u32 = 0; k < 16; k += 4) {
      const kb: usize = (<usize>(BODIES + k)) << 2;
      v128.store(SORTED_MIN_X_OFF + kb, vInf);
      v128.store(SORTED_Y_OFF + kb, vBig);
      v128.store(SORTED_EY_OFF + kb, vNeg);
    }
  }

  let count: u32 = 0;
  let c1: u32 = 0;
  let c1V: v128 = i32x4(0, 0, 0, 0);

  for (let l: u32 = 0; l < BODIES; l++) {
    const mx: f32 = fget(SORTED_MAX_X_OFF, l);
    const a: u32 = uget(ORDER_OFF, l);
    const vYa: v128 = f32x4.splat(fget(SORTED_Y_OFF, l));
    const vEya: v128 = f32x4.splat(fget(SORTED_EY_OFF, l));
    let r: u32 = l + 1;

    while (fget(SORTED_MIN_X_OFF, r + 15) <= mx) {
      c1 += 16;
      const rb: usize = (<usize>r) << 2;
      const y0: v128 = f32x4.le(f32x4.abs(f32x4.sub(v128.load(SORTED_Y_OFF + rb, 0), vYa)), f32x4.add(vEya, v128.load(SORTED_EY_OFF + rb, 0)));
      const y1: v128 = f32x4.le(f32x4.abs(f32x4.sub(v128.load(SORTED_Y_OFF + rb, 16), vYa)), f32x4.add(vEya, v128.load(SORTED_EY_OFF + rb, 16)));
      const y2: v128 = f32x4.le(f32x4.abs(f32x4.sub(v128.load(SORTED_Y_OFF + rb, 32), vYa)), f32x4.add(vEya, v128.load(SORTED_EY_OFF + rb, 32)));
      const y3: v128 = f32x4.le(f32x4.abs(f32x4.sub(v128.load(SORTED_Y_OFF + rb, 48), vYa)), f32x4.add(vEya, v128.load(SORTED_EY_OFF + rb, 48)));
      if (v128.any_true(v128.or(v128.or(y0, y1), v128.or(y2, y3)))) {
        let mask: u32 = <u32>i8x16.bitmask(i8x16.narrow_i16x8_s(i16x8.narrow_i32x4_s(y0, y1), i16x8.narrow_i32x4_s(y2, y3)));
        do {
          const lane: u32 = ctz<u32>(mask);
          mask &= mask - 1;
          if (count >= MAX_PAIRS) return 0xffffffff;
          uset(PAIR_A_OFF, count, a);
          uset(PAIR_B_OFF, count, uget(ORDER_OFF, r + lane));
          count++;
        } while (mask != 0);
      }
      r += 16;
    }

    if (fget(SORTED_MIN_X_OFF, r + 7) <= mx) {
      c1 += 8;
      const rb: usize = (<usize>r) << 2;
      const y0: v128 = f32x4.le(f32x4.abs(f32x4.sub(v128.load(SORTED_Y_OFF + rb, 0), vYa)), f32x4.add(vEya, v128.load(SORTED_EY_OFF + rb, 0)));
      const y1: v128 = f32x4.le(f32x4.abs(f32x4.sub(v128.load(SORTED_Y_OFF + rb, 16), vYa)), f32x4.add(vEya, v128.load(SORTED_EY_OFF + rb, 16)));
      if (v128.any_true(v128.or(y0, y1))) {
        let mask: u32 = <u32>i16x8.bitmask(i16x8.narrow_i32x4_s(y0, y1));
        do {
          const lane: u32 = ctz<u32>(mask);
          mask &= mask - 1;
          if (count >= MAX_PAIRS) return 0xffffffff;
          uset(PAIR_A_OFF, count, a);
          uset(PAIR_B_OFF, count, uget(ORDER_OFF, r + lane));
          count++;
        } while (mask != 0);
      }
      r += 8;
    }

    if (fget(SORTED_MIN_X_OFF, r) <= mx) {
      const rb: usize = (<usize>r) << 2;
      const vMx: v128 = f32x4.splat(mx);
      const x0: v128 = f32x4.le(v128.load(SORTED_MIN_X_OFF + rb, 0), vMx);
      const x1: v128 = f32x4.le(v128.load(SORTED_MIN_X_OFF + rb, 16), vMx);
      c1V = i32x4.sub(c1V, i32x4.add(x0, x1));
      const y0: v128 = f32x4.le(f32x4.abs(f32x4.sub(v128.load(SORTED_Y_OFF + rb, 0), vYa)), f32x4.add(vEya, v128.load(SORTED_EY_OFF + rb, 0)));
      const y1: v128 = f32x4.le(f32x4.abs(f32x4.sub(v128.load(SORTED_Y_OFF + rb, 16), vYa)), f32x4.add(vEya, v128.load(SORTED_EY_OFF + rb, 16)));
      const b0: v128 = v128.and(x0, y0);
      const b1: v128 = v128.and(x1, y1);
      if (v128.any_true(v128.or(b0, b1))) {
        let mask: u32 = <u32>i16x8.bitmask(i16x8.narrow_i32x4_s(b0, b1));
        do {
          const lane: u32 = ctz<u32>(mask);
          mask &= mask - 1;
          if (count >= MAX_PAIRS) return 0xffffffff;
          uset(PAIR_A_OFF, count, a);
          uset(PAIR_B_OFF, count, uget(ORDER_OFF, r + lane));
          count++;
        } while (mask != 0);
      }
    }
  }

  c1 += <u32>i32x4.extract_lane(c1V, 0) + <u32>i32x4.extract_lane(c1V, 1) +
    <u32>i32x4.extract_lane(c1V, 2) + <u32>i32x4.extract_lane(c1V, 3);
  counterAdd(1, c1);
  return count;
}

function contactVelocity(a: u32, b: i32, restitution: f32, friction: f32): void {
  const rax: f32 = mCx - fget(X_OFF, a), ray: f32 = mCy - fget(Y_OFF, a);
  const vax: f32 = fget(VX_OFF, a) - fget(OMEGA_OFF, a) * ray;
  const vay: f32 = fget(VY_OFF, a) + fget(OMEGA_OFF, a) * rax;
  const ima: f32 = fget(INV_MASS_OFF, a);
  const iia: f32 = fget(INV_INERTIA_OFF, a);
  let inverse: f32 = ima;
  let rbx: f32 = <f32>0.0, rby: f32 = <f32>0.0, vbx: f32 = <f32>0.0, vby: f32 = <f32>0.0;
  let imb: f32 = <f32>0.0, iib: f32 = <f32>0.0;
  if (b >= 0) {
    const bu: u32 = <u32>b;
    rbx = mCx - fget(X_OFF, bu);
    rby = mCy - fget(Y_OFF, bu);
    vbx = fget(VX_OFF, bu) - fget(OMEGA_OFF, bu) * rby;
    vby = fget(VY_OFF, bu) + fget(OMEGA_OFF, bu) * rbx;
    imb = fget(INV_MASS_OFF, bu);
    iib = fget(INV_INERTIA_OFF, bu);
    inverse += imb;
  }
  const rna: f32 = cross(rax, ray, mNx, mNy);
  let denom: f32 = inverse + rna * rna * iia;
  let rnb: f32 = <f32>0.0;
  if (b >= 0) {
    rnb = cross(rbx, rby, mNx, mNy);
    denom += rnb * rnb * iib;
  }
  const relx: f32 = vbx - vax, rely: f32 = vby - vay;
  const nv: f32 = relx * mNx + rely * mNy;
  if (nv >= <f32>0.0 || denom <= <f32>0.0) return;
  const impulse: f32 = -(<f32>1.0 + restitution) * nv / denom;
  const ix: f32 = impulse * mNx, iy: f32 = impulse * mNy;
  fset(VX_OFF, a, fget(VX_OFF, a) - ix * ima);
  fset(VY_OFF, a, fget(VY_OFF, a) - iy * ima);
  fset(OMEGA_OFF, a, fget(OMEGA_OFF, a) - rna * impulse * iia);
  if (b >= 0) {
    const bu: u32 = <u32>b;
    fset(VX_OFF, bu, fget(VX_OFF, bu) + ix * imb);
    fset(VY_OFF, bu, fget(VY_OFF, bu) + iy * imb);
    fset(OMEGA_OFF, bu, fget(OMEGA_OFF, bu) + rnb * impulse * iib);
  }
  counterAdd(5, 1);
  if (rna != <f32>0.0) counterAdd(7, 1);
  if (b >= 0 && rnb != <f32>0.0) counterAdd(7, 1);

  const tx: f32 = -mNy, ty: f32 = mNx;
  const rta: f32 = cross(rax, ray, tx, ty);
  let tden: f32 = inverse + rta * rta * iia;
  let rtb: f32 = <f32>0.0;
  if (b >= 0) {
    rtb = cross(rbx, rby, tx, ty);
    tden += rtb * rtb * iib;
  }
  const ti: f32 = clampf(-(relx * tx + rely * ty) / tden, -friction * impulse, friction * impulse);
  const fx: f32 = ti * tx, fy: f32 = ti * ty;
  fset(VX_OFF, a, fget(VX_OFF, a) - fx * ima);
  fset(VY_OFF, a, fget(VY_OFF, a) - fy * ima);
  fset(OMEGA_OFF, a, fget(OMEGA_OFF, a) - rta * ti * iia);
  if (b >= 0) {
    const bu: u32 = <u32>b;
    fset(VX_OFF, bu, fget(VX_OFF, bu) + fx * imb);
    fset(VY_OFF, bu, fget(VY_OFF, bu) + fy * imb);
    fset(OMEGA_OFF, bu, fget(OMEGA_OFF, bu) + rtb * ti * iib);
  }
  counterAdd(6, 1);
}

@inline
function groundVelocityPass(restitution: f32, friction: f32): void {
  const vZero: v128 = f32x4(0.0, 0.0, 0.0, 0.0);
  for (let i: u32 = 0; i < BODIES; i += 4) {
    const ib: usize = (<usize>i) << 2;
    const lowest: v128 = f32x4.add(v128.load(Y_OFF + ib), v128.load(GROUND_RY_OFF + ib));
    let gmask: u32 = <u32>i32x4.bitmask(f32x4.lt(lowest, vZero));
    if (gmask == 0) continue;
    do {
      const lane: u32 = ctz<u32>(gmask);
      gmask &= gmask - 1;
      const bi: u32 = i + lane;
      const s: f32 = fget(SINE_OFF, bi), c: f32 = fget(COSINE_OFF, bi);
      const su: f32 = s > <f32>0.0 ? <f32>-1.0 : <f32>1.0;
      const sv: f32 = c > <f32>0.0 ? <f32>-1.0 : <f32>1.0;
      const rx: f32 = su * fget(HALF_X_OFF, bi) * c + sv * fget(HALF_Y_OFF, bi) * -s;
      mNx = <f32>0.0; mNy = <f32>-1.0;
      mPen = -(fget(Y_OFF, bi) + fget(GROUND_RY_OFF, bi));
      mCx = fget(X_OFF, bi) + rx; mCy = <f32>0.0;
      counterAdd(3, 1);
      counterAdd(4, 1);
      contactVelocity(bi, -1, restitution, friction);
    } while (gmask != 0);
  }
}

@inline
function groundPositionPass(): void {
  const vZero: v128 = f32x4(0.0, 0.0, 0.0, 0.0);
  let hits: u32 = 0;
  let i: u32 = 0;
  for (; i + 16 <= BODIES; i += 16) {
    const ib: usize = (<usize>i) << 2;
    const c0: v128 = f32x4.lt(f32x4.add(v128.load(Y_OFF + ib, 0), v128.load(GROUND_RY_OFF + ib, 0)), vZero);
    const c1: v128 = f32x4.lt(f32x4.add(v128.load(Y_OFF + ib, 16), v128.load(GROUND_RY_OFF + ib, 16)), vZero);
    const c2: v128 = f32x4.lt(f32x4.add(v128.load(Y_OFF + ib, 32), v128.load(GROUND_RY_OFF + ib, 32)), vZero);
    const c3: v128 = f32x4.lt(f32x4.add(v128.load(Y_OFF + ib, 48), v128.load(GROUND_RY_OFF + ib, 48)), vZero);
    if (!v128.any_true(v128.or(v128.or(c0, c1), v128.or(c2, c3)))) continue;
    let gmask: u32 = <u32>i8x16.bitmask(i8x16.narrow_i16x8_s(i16x8.narrow_i32x4_s(c0, c1), i16x8.narrow_i32x4_s(c2, c3)));
    while (gmask != 0) {
      const lane: u32 = ctz<u32>(gmask);
      gmask &= gmask - 1;
      const bi: u32 = i + lane;
      hits++;
      const pen: f32 = -(fget(Y_OFF, bi) + fget(GROUND_RY_OFF, bi));
      const depth: f32 = pen - <f32>0.001;
      if (depth > <f32>0.0) {
        const im: f32 = fget(INV_MASS_OFF, bi);
        if (im > <f32>0.0) {
          const imp: f32 = depth / im;
          fset(X_OFF, bi, fget(X_OFF, bi) - (imp * <f32>0.0) * im);
          fset(Y_OFF, bi, fget(Y_OFF, bi) - (imp * <f32>-1.0) * im);
        }
      }
    }
  }
  for (; i < BODIES; i += 4) {
    const ib: usize = (<usize>i) << 2;
    const lowest: v128 = f32x4.add(v128.load(Y_OFF + ib), v128.load(GROUND_RY_OFF + ib));
    let gmask: u32 = <u32>i32x4.bitmask(f32x4.lt(lowest, vZero));
    while (gmask != 0) {
      const lane: u32 = ctz<u32>(gmask);
      gmask &= gmask - 1;
      const bi: u32 = i + lane;
      hits++;
      const pen: f32 = -(fget(Y_OFF, bi) + fget(GROUND_RY_OFF, bi));
      const depth: f32 = pen - <f32>0.001;
      if (depth > <f32>0.0) {
        const im: f32 = fget(INV_MASS_OFF, bi);
        if (im > <f32>0.0) {
          const imp: f32 = depth / im;
          fset(X_OFF, bi, fget(X_OFF, bi) - (imp * <f32>0.0) * im);
          fset(Y_OFF, bi, fget(Y_OFF, bi) - (imp * <f32>-1.0) * im);
        }
      }
    }
  }
  counterAdd(3, hits);
  counterAdd(4, hits);
}

@inline
function jointGeometry(j: u32): void {
  const a: u32 = uget(JOINT_A_OFF, j), b: u32 = uget(JOINT_B_OFF, j);
  const ca: f32 = fget(COSINE_OFF, a), sa: f32 = fget(SINE_OFF, a);
  const cb: f32 = fget(COSINE_OFF, b), sb: f32 = fget(SINE_OFF, b);
  const rax: f32 = fget(LOCAL_AX_OFF, j) * ca + fget(LOCAL_AY_OFF, j) * -sa;
  const ray: f32 = fget(LOCAL_AX_OFF, j) * sa + fget(LOCAL_AY_OFF, j) * ca;
  const rbx: f32 = fget(LOCAL_BX_OFF, j) * cb + fget(LOCAL_BY_OFF, j) * -sb;
  const rby: f32 = fget(LOCAL_BX_OFF, j) * sb + fget(LOCAL_BY_OFF, j) * cb;
  const dx: f32 = (fget(X_OFF, b) + rbx) - (fget(X_OFF, a) + rax);
  const dy: f32 = (fget(Y_OFF, b) + rby) - (fget(Y_OFF, a) + ray);
  const len: f32 = Mathf.sqrt(dx * dx + dy * dy);
  gA = a; gB = b;
  gRax = rax; gRay = ray; gRbx = rbx; gRby = rby;
  gLength = len;
  gNx = len > <f32>0.000001 ? dx / len : <f32>1.0;
  gNy = len > <f32>0.000001 ? dy / len : <f32>0.0;
}

function jointVelocity(j: u32): void {
  jointGeometry(j);
  const a: u32 = gA, b: u32 = gB;
  const vax: f32 = fget(VX_OFF, a) - fget(OMEGA_OFF, a) * gRay;
  const vay: f32 = fget(VY_OFF, a) + fget(OMEGA_OFF, a) * gRax;
  const vbx: f32 = fget(VX_OFF, b) - fget(OMEGA_OFF, b) * gRby;
  const vby: f32 = fget(VY_OFF, b) + fget(OMEGA_OFF, b) * gRbx;
  const rna: f32 = cross(gRax, gRay, gNx, gNy);
  const rnb: f32 = cross(gRbx, gRby, gNx, gNy);
  const ima: f32 = fget(INV_MASS_OFF, a), imb: f32 = fget(INV_MASS_OFF, b);
  const iia: f32 = fget(INV_INERTIA_OFF, a), iib: f32 = fget(INV_INERTIA_OFF, b);
  const den: f32 = ima + imb + rna * rna * iia + rnb * rnb * iib;
  if (den <= <f32>0.0) return;
  const imp: f32 = -((vbx - vax) * gNx + (vby - vay) * gNy) / den;
  const ix: f32 = imp * gNx, iy: f32 = imp * gNy;
  fset(VX_OFF, a, fget(VX_OFF, a) - ix * ima);
  fset(VY_OFF, a, fget(VY_OFF, a) - iy * ima);
  fset(OMEGA_OFF, a, fget(OMEGA_OFF, a) - rna * imp * iia);
  fset(VX_OFF, b, fget(VX_OFF, b) + ix * imb);
  fset(VY_OFF, b, fget(VY_OFF, b) + iy * imb);
  fset(OMEGA_OFF, b, fget(OMEGA_OFF, b) + rnb * imp * iib);
  counterAdd(8, 1);
}

function jointPosition(j: u32): void {
  jointGeometry(j);
  const a: u32 = gA, b: u32 = gB;
  const ima: f32 = fget(INV_MASS_OFF, a), imb: f32 = fget(INV_MASS_OFF, b);
  const den: f32 = ima + imb;
  if (den <= <f32>0.0) return;
  const imp: f32 = clampf(gLength - fget(JOINT_REST_OFF, j), <f32>-0.05, <f32>0.05) *
    fget(JOINT_STIFF_OFF, j) / den;
  const ix: f32 = imp * gNx, iy: f32 = imp * gNy;
  fset(X_OFF, a, fget(X_OFF, a) + ix * ima);
  fset(Y_OFF, a, fget(Y_OFF, a) + iy * ima);
  fset(X_OFF, b, fget(X_OFF, b) - ix * imb);
  fset(Y_OFF, b, fget(Y_OFF, b) - iy * imb);
  counterAdd(8, 1);
}

function snapshot(cp: u32): void {
  let at: u32 = cp * STATE_VALUES;
  for (let i: u32 = 0; i < BODIES; i++) {
    fset(RESULT_CHECKPOINTS_OFF, at++, fget(X_OFF, i));
    fset(RESULT_CHECKPOINTS_OFF, at++, fget(Y_OFF, i));
    fset(RESULT_CHECKPOINTS_OFF, at++, fget(ANGLE_OFF, i));
    fset(RESULT_CHECKPOINTS_OFF, at++, fget(VX_OFF, i));
    fset(RESULT_CHECKPOINTS_OFF, at++, fget(VY_OFF, i));
    fset(RESULT_CHECKPOINTS_OFF, at++, fget(OMEGA_OFF, i));
  }
}

export function run(timesteps: u32, checkpointEvery: u32): i32 {
  if (
    u32At(8) != 2 || u32At(12) != BODIES || u32At(16) > JOINTS || timesteps == 0 ||
    timesteps > 1800 || checkpointEvery == 0 ||
    (timesteps + checkpointEvery - 1) / checkpointEvery > MAX_CHECKPOINTS
  ) return 1;

  const jointCount: u32 = u32At(16);
  const velIters: u32 = u32At(24);
  const posIters: u32 = u32At(28);
  const torqueSteps: u32 = u32At(68);
  const dt: f32 = f32At(40);
  const gravity: f32 = f32At(44);
  const restitution: f32 = f32At(48);
  const friction: f32 = f32At(52);
  const linearDamping: f32 = f32At(60);
  const angularDamping: f32 = f32At(64);

  for (let i: u32 = 0; i < 16; i++) uset(RESULT_OFF, i, 0);
  for (let i: u32 = 0; i < BODIES; i++) {
    const o: u32 = HEADER_BYTES + i * BODY_WORDS * 4;
    fset(X_OFF, i, f32At(o));
    fset(Y_OFF, i, f32At(o + 4));
    fset(ANGLE_OFF, i, f32At(o + 8));
    fset(VX_OFF, i, f32At(o + 12));
    fset(VY_OFF, i, f32At(o + 16));
    fset(OMEGA_OFF, i, f32At(o + 20));
    fset(INV_MASS_OFF, i, f32At(o + 24));
    fset(INV_INERTIA_OFF, i, f32At(o + 28));
    fset(HALF_X_OFF, i, f32At(o + 32));
    fset(HALF_Y_OFF, i, f32At(o + 36));
    fset(TORQUE_OFF, i, f32At(o + 40));
    uset(ORDER_OFF, i, i);
  }
  const jb: u32 = HEADER_BYTES + BODIES * BODY_WORDS * 4;
  for (let j: u32 = 0; j < jointCount; j++) {
    const o: u32 = jb + j * JOINT_BYTES;
    uset(JOINT_A_OFF, j, u32At(o));
    uset(JOINT_B_OFF, j, u32At(o + 4));
    fset(LOCAL_AX_OFF, j, f32At(o + 8));
    fset(LOCAL_AY_OFF, j, f32At(o + 12));
    fset(LOCAL_BX_OFF, j, f32At(o + 16));
    fset(LOCAL_BY_OFF, j, f32At(o + 20));
    fset(JOINT_REST_OFF, j, f32At(o + 24));
    fset(JOINT_STIFF_OFF, j, f32At(o + 28));
  }

  let cp: u32 = 0;
  const vDt: v128 = f32x4.splat(dt);
  const vGdt: v128 = f32x4.splat(gravity * dt);
  const vLd: v128 = f32x4.splat(linearDamping);
  const vAd: v128 = f32x4.splat(angularDamping);
  const vZero: v128 = f32x4(0.0, 0.0, 0.0, 0.0);

  for (let step: u32 = 0; step < timesteps; step++) {
    if (step < torqueSteps) {
      let tCnt: u32 = 0;
      for (let i: u32 = 0; i < BODIES; i += 4) {
        const ib: usize = (<usize>i) << 2;
        let vVy: v128 = f32x4.add(v128.load(VY_OFF + ib), vGdt);
        const vTq: v128 = v128.load(TORQUE_OFF + ib);
        let vOm: v128 = v128.load(OMEGA_OFF + ib);
        const nz: v128 = f32x4.ne(vTq, vZero);
        tCnt += popcnt<u32>(<u32>i32x4.bitmask(nz));
        vOm = v128.bitselect(
          f32x4.add(vOm, f32x4.mul(f32x4.mul(vTq, v128.load(INV_INERTIA_OFF + ib)), vDt)),
          vOm,
          nz,
        );
        const vVx: v128 = f32x4.mul(v128.load(VX_OFF + ib), vLd);
        vVy = f32x4.mul(vVy, vLd);
        vOm = f32x4.mul(vOm, vAd);
        v128.store(VX_OFF + ib, vVx);
        v128.store(VY_OFF + ib, vVy);
        v128.store(OMEGA_OFF + ib, vOm);
        v128.store(X_OFF + ib, f32x4.add(v128.load(X_OFF + ib), f32x4.mul(vVx, vDt)));
        v128.store(Y_OFF + ib, f32x4.add(v128.load(Y_OFF + ib), f32x4.mul(vVy, vDt)));
        v128.store(ANGLE_OFF + ib, wrapF32x4(f32x4.add(v128.load(ANGLE_OFF + ib), f32x4.mul(vOm, vDt))));
      }
      counterAdd(9, tCnt);
    } else {
      for (let i: u32 = 0; i < BODIES; i += 4) {
        const ib: usize = (<usize>i) << 2;
        const vVx: v128 = f32x4.mul(v128.load(VX_OFF + ib), vLd);
        const vVy: v128 = f32x4.mul(f32x4.add(v128.load(VY_OFF + ib), vGdt), vLd);
        const vOm: v128 = f32x4.mul(v128.load(OMEGA_OFF + ib), vAd);
        v128.store(VX_OFF + ib, vVx);
        v128.store(VY_OFF + ib, vVy);
        v128.store(OMEGA_OFF + ib, vOm);
        v128.store(X_OFF + ib, f32x4.add(v128.load(X_OFF + ib), f32x4.mul(vVx, vDt)));
        v128.store(Y_OFF + ib, f32x4.add(v128.load(Y_OFF + ib), f32x4.mul(vVy, vDt)));
        v128.store(ANGLE_OFF + ib, wrapF32x4(f32x4.add(v128.load(ANGLE_OFF + ib), f32x4.mul(vOm, vDt))));
      }
    }
    quantizeStateAll();
    updateBasis();
    let pairs: u32 = buildPairsNoBasis();
    if (pairs == 0xffffffff) return 2;

    for (let it: u32 = 0; it < velIters; it++) {
      counterAdd(10, 1);
      groundVelocityPass(restitution, friction);
      counterAdd(2, pairs);
      for (let p: u32 = 0; p < pairs; p++) {
        const a: u32 = uget(PAIR_A_OFF, p);
        const b: u32 = uget(PAIR_B_OFF, p);
        if (satFull(a, b)) {
          counterAdd(3, 1);
          counterAdd(4, 1);
          contactVelocity(a, <i32>b, restitution, friction);
        }
      }
      for (let j: u32 = 0; j < jointCount; j++) jointVelocity(j);
      for (let i: u32 = 0; i < BODIES; i += 4) {
        const ib: usize = (<usize>i) << 2;
        v128.store(VX_OFF + ib, quantizeF32x4(v128.load(VX_OFF + ib)));
        v128.store(VY_OFF + ib, quantizeF32x4(v128.load(VY_OFF + ib)));
        v128.store(OMEGA_OFF + ib, quantizeF32x4(v128.load(OMEGA_OFF + ib)));
      }
    }

    for (let it: u32 = 0; it < posIters; it++) {
      counterAdd(11, 1);
      pairs = buildPairsNoBasis();
      if (pairs == 0xffffffff) return 2;
      groundPositionPass();
      counterAdd(2, pairs);
      let satHits: u32 = 0;
      for (let p: u32 = 0; p < pairs; p++) {
        satHits += satAndResolvePos(uget(PAIR_A_OFF, p), uget(PAIR_B_OFF, p));
      }
      counterAdd(3, satHits);
      counterAdd(4, satHits);
      for (let j: u32 = 0; j < jointCount; j++) jointPosition(j);
      groundPositionPass();
      quantizeStateXy();
    }

    counterAdd(0, 1);
    if ((step + 1) % checkpointEvery == 0 || step + 1 == timesteps) snapshot(cp++);
  }
  uset(RESULT_OFF, 12, cp * STATE_VALUES);
  return 0;
}
