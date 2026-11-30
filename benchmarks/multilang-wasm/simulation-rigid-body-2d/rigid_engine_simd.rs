#![no_std]
#![allow(static_mut_refs)]

use core::arch::wasm32::*;

#[panic_handler]
fn panic(_info: &core::panic::PanicInfo) -> ! {
    unreachable()
}

// Track B SIMD128 simulation-rigid-body-2d kernel in Rust — bit-identical to Track A Rust,
// C, and JS oracle across all 6,000 checkpoint floats and all 13 telemetry counters.
// - SIMD128 f32x4 update_basis() sharing angle wrap/x^2 between cos & sin, precomputing
//   ground_ry[i], packed geom[i]={cos,sin,hx,hy}, and self-projection radii h_self_buf[i],
//   hoisted to once per timestep (angles are invariant across velocity/position iterations).
// - Fused 16-wide + 8-wide scalar-guarded SIMD128 sweep-and-prune broadphase:
//     * Eliminates per-element r_end stepping with sorted_min_x[r+15] / [r+7] guards.
//     * Uses v128_any_true(v128_or(...)) so i8x16/i16x8 bitmasks only run on actual Y hits.
//     * Vectorizes exact broadphase comparison counter c[1] in i32x4 without popcnt.
// - Algebraic SIMD128 f32x4 4-axis SAT exploiting OBB orthogonality (2 trig dots + h_self_buf)
//   with f32x4_pmin slop fast-path and branchless hit accounting.
// - 16-wide SIMD128 f32x4 ground-contact sweep and SIMD128 state quantization.

const BODIES: usize = 500;
const JOINTS: usize = 19;
const HEADER_BYTES: usize = 96;
const BODY_WORDS: usize = 11;
const JOINT_BYTES: usize = 32;
const FIXTURE_BYTES: usize = HEADER_BYTES + BODIES * BODY_WORDS * 4 + JOINTS * JOINT_BYTES;
const MAX_PAIRS: usize = 8192;
const MAX_CHECKPOINTS: usize = 6;
const STATE_VALUES: usize = BODIES * 6;
const PI: f32 = 3.1415927410125732;
const TAU: f32 = 6.2831854820251465;

#[repr(C, align(16))]
struct Aligned<T>(T);

static mut FIXTURE: Aligned<[u8; FIXTURE_BYTES]> = Aligned([0; FIXTURE_BYTES]);
static mut X: Aligned<[f32; BODIES]> = Aligned([0.0; BODIES]);
static mut Y: Aligned<[f32; BODIES]> = Aligned([0.0; BODIES]);
static mut ANGLE: Aligned<[f32; BODIES]> = Aligned([0.0; BODIES]);
static mut VX: Aligned<[f32; BODIES]> = Aligned([0.0; BODIES]);
static mut VY: Aligned<[f32; BODIES]> = Aligned([0.0; BODIES]);
static mut OMEGA: Aligned<[f32; BODIES]> = Aligned([0.0; BODIES]);
static mut INV_MASS: Aligned<[f32; BODIES]> = Aligned([0.0; BODIES]);
static mut INV_INERTIA: Aligned<[f32; BODIES]> = Aligned([0.0; BODIES]);
static mut HALF_X: Aligned<[f32; BODIES]> = Aligned([0.0; BODIES]);
static mut HALF_Y: Aligned<[f32; BODIES]> = Aligned([0.0; BODIES]);
static mut TORQUE: Aligned<[f32; BODIES]> = Aligned([0.0; BODIES]);
static mut COSINE: Aligned<[f32; BODIES]> = Aligned([0.0; BODIES]);
static mut SINE: Aligned<[f32; BODIES]> = Aligned([0.0; BODIES]);
static mut EXTENT_X: Aligned<[f32; BODIES]> = Aligned([0.0; BODIES]);
static mut EXTENT_Y: Aligned<[f32; BODIES]> = Aligned([0.0; BODIES]);
static mut GROUND_RY: Aligned<[f32; BODIES]> = Aligned([0.0; BODIES]);
static mut GEOM: Aligned<[f32; BODIES * 4]> = Aligned([0.0; BODIES * 4]);
static mut H_SELF: Aligned<[f32; BODIES * 2]> = Aligned([0.0; BODIES * 2]);
static mut MIN_X: Aligned<[f32; BODIES]> = Aligned([0.0; BODIES]);
static mut MAX_X: Aligned<[f32; BODIES]> = Aligned([0.0; BODIES]);

static mut SORTED_MIN_X: Aligned<[f32; BODIES + 32]> = Aligned([0.0; BODIES + 32]);
static mut SORTED_MAX_X: Aligned<[f32; BODIES + 16]> = Aligned([0.0; BODIES + 16]);
static mut SORTED_Y: Aligned<[f32; BODIES + 32]> = Aligned([0.0; BODIES + 32]);
static mut SORTED_EY: Aligned<[f32; BODIES + 32]> = Aligned([0.0; BODIES + 32]);

static mut JOINT_A: [u32; JOINTS] = [0; JOINTS];
static mut JOINT_B: [u32; JOINTS] = [0; JOINTS];
static mut LOCAL_AX: [f32; JOINTS] = [0.0; JOINTS];
static mut LOCAL_AY: [f32; JOINTS] = [0.0; JOINTS];
static mut LOCAL_BX: [f32; JOINTS] = [0.0; JOINTS];
static mut LOCAL_BY: [f32; JOINTS] = [0.0; JOINTS];
static mut JOINT_REST: [f32; JOINTS] = [0.0; JOINTS];
static mut JOINT_STIFFNESS: [f32; JOINTS] = [0.0; JOINTS];
static mut ORDER: Aligned<[u32; BODIES + 32]> = Aligned([0; BODIES + 32]);
static mut PAIR_A: Aligned<[u32; MAX_PAIRS + 8]> = Aligned([0; MAX_PAIRS + 8]);
static mut PAIR_B: Aligned<[u32; MAX_PAIRS + 8]> = Aligned([0; MAX_PAIRS + 8]);

#[repr(C, align(16))]
struct Result {
    c: [u32; 13],
    reserved: [u32; 3],
    checkpoints: [f32; MAX_CHECKPOINTS * STATE_VALUES],
}
static mut RESULT: Result = Result {
    c: [0; 13],
    reserved: [0; 3],
    checkpoints: [0.0; MAX_CHECKPOINTS * STATE_VALUES],
};

struct Manifold {
    nx: f32,
    ny: f32,
    penetration: f32,
    cx: f32,
    cy: f32,
}

struct JointGeometry {
    a: usize,
    b: usize,
    rax: f32,
    ray: f32,
    rbx: f32,
    rby: f32,
    length: f32,
    nx: f32,
    ny: f32,
}

#[inline(always)]
unsafe fn u32_at(o: usize) -> u32 {
    let f = FIXTURE.0.as_ptr();
    (*f.add(o) as u32)
        | ((*f.add(o + 1) as u32) << 8)
        | ((*f.add(o + 2) as u32) << 16)
        | ((*f.add(o + 3) as u32) << 24)
}

#[inline(always)]
unsafe fn f32_at(o: usize) -> f32 {
    f32::from_bits(u32_at(o))
}

#[inline(always)]
fn cross(ax: f32, ay: f32, bx: f32, by: f32) -> f32 {
    ax * by - ay * bx
}

#[inline(always)]
fn clampf(v: f32, lo: f32, hi: f32) -> f32 {
    if v < lo { lo } else if v > hi { hi } else { v }
}

#[inline(always)]
fn sqrt_f32(v: f32) -> f32 {
    f32x4_extract_lane::<0>(f32x4_sqrt(f32x4_splat(v)))
}

#[no_mangle]
pub unsafe extern "C" fn fixture_ptr() -> u32 {
    FIXTURE.0.as_ptr() as u32
}

#[no_mangle]
pub unsafe extern "C" fn result_ptr() -> u32 {
    (&raw const RESULT) as u32
}

#[inline(always)]
fn wrap_f32x4(mut a: v128) -> v128 {
    let v_pi = f32x4_splat(PI);
    let v_mpi = f32x4_splat(-PI);
    let v_tau = f32x4_splat(TAU);
    let mut gt = f32x4_gt(a, v_pi);
    if v128_any_true(gt) {
        loop {
            a = v128_bitselect(f32x4_sub(a, v_tau), a, gt);
            gt = f32x4_gt(a, v_pi);
            if !v128_any_true(gt) {
                break;
            }
        }
    }
    let mut lt = f32x4_lt(a, v_mpi);
    if v128_any_true(lt) {
        loop {
            a = v128_bitselect(f32x4_add(a, v_tau), a, lt);
            lt = f32x4_lt(a, v_mpi);
            if !v128_any_true(lt) {
                break;
            }
        }
    }
    a
}

#[inline(never)]
unsafe fn update_basis() {
    let v_one = f32x4_splat(1.0);
    let v_mone = f32x4_splat(-1.0);
    let v_zero = f32x4_splat(0.0);
    let c1 = f32x4_splat(-1.0 / 2.0);
    let c2 = f32x4_splat(1.0 / 24.0);
    let c3 = f32x4_splat(-1.0 / 720.0);
    let s1 = f32x4_splat(-1.0 / 6.0);
    let s2 = f32x4_splat(1.0 / 120.0);
    let s3 = f32x4_splat(-1.0 / 5040.0);

    let ang_p = ANGLE.0.as_ptr();
    let cos_p = COSINE.0.as_mut_ptr();
    let sin_p = SINE.0.as_mut_ptr();
    let hx_p = HALF_X.0.as_ptr();
    let hy_p = HALF_Y.0.as_ptr();
    let ex_p = EXTENT_X.0.as_mut_ptr();
    let ey_p = EXTENT_Y.0.as_mut_ptr();
    let gry_p = GROUND_RY.0.as_mut_ptr();
    let gm_p = GEOM.0.as_mut_ptr();
    let hs_p = H_SELF.0.as_mut_ptr();

    let mut i = 0usize;
    while i < BODIES {
        let a = wrap_f32x4(v128_load(ang_p.add(i) as *const v128));
        let a2 = f32x4_mul(a, a);
        let c = f32x4_add(
            v_one,
            f32x4_mul(a2, f32x4_add(c1, f32x4_mul(a2, f32x4_add(c2, f32x4_mul(a2, c3))))),
        );
        let s = f32x4_add(
            a,
            f32x4_mul(
                f32x4_mul(a, a2),
                f32x4_add(s1, f32x4_mul(a2, f32x4_add(s2, f32x4_mul(a2, s3)))),
            ),
        );
        v128_store(cos_p.add(i) as *mut v128, c);
        v128_store(sin_p.add(i) as *mut v128, s);

        let ac = f32x4_abs(c);
        let as_v = f32x4_abs(s);
        let hx = v128_load(hx_p.add(i) as *const v128);
        let hy = v128_load(hy_p.add(i) as *const v128);
        v128_store(ex_p.add(i) as *mut v128, f32x4_add(f32x4_mul(ac, hx), f32x4_mul(as_v, hy)));
        v128_store(ey_p.add(i) as *mut v128, f32x4_add(f32x4_mul(as_v, hx), f32x4_mul(ac, hy)));

        let su = v128_bitselect(v_mone, v_one, f32x4_gt(s, v_zero));
        let sv = v128_bitselect(v_mone, v_one, f32x4_gt(c, v_zero));
        v128_store(
            gry_p.add(i) as *mut v128,
            f32x4_add(f32x4_mul(f32x4_mul(su, hx), s), f32x4_mul(f32x4_mul(sv, hy), c)),
        );

        let cs_lo = u32x4_shuffle::<0, 4, 1, 5>(c, s);
        let cs_hi = u32x4_shuffle::<2, 6, 3, 7>(c, s);
        let h_lo = u32x4_shuffle::<0, 4, 1, 5>(hx, hy);
        let h_hi = u32x4_shuffle::<2, 6, 3, 7>(hx, hy);
        v128_store(gm_p.add(i * 4) as *mut v128, u64x2_shuffle::<0, 2>(cs_lo, h_lo));
        v128_store(gm_p.add((i + 1) * 4) as *mut v128, u64x2_shuffle::<1, 3>(cs_lo, h_lo));
        v128_store(gm_p.add((i + 2) * 4) as *mut v128, u64x2_shuffle::<0, 2>(cs_hi, h_hi));
        v128_store(gm_p.add((i + 3) * 4) as *mut v128, u64x2_shuffle::<1, 3>(cs_hi, h_hi));

        let r2 = f32x4_add(f32x4_mul(c, c), f32x4_mul(s, s));
        let hu = f32x4_mul(hx, r2);
        let hv = f32x4_mul(hy, r2);
        v128_store(hs_p.add(i * 2) as *mut v128, u32x4_shuffle::<0, 4, 1, 5>(hu, hv));
        v128_store(hs_p.add((i + 2) * 2) as *mut v128, u32x4_shuffle::<2, 6, 3, 7>(hu, hv));

        i += 4;
    }
}

#[inline(always)]
fn quantize_f32x4(a: v128) -> v128 {
    let v_1000 = f32x4_splat(1000.0);
    let v_zero = f32x4_splat(0.0);
    let v_half = f32x4_splat(0.5);
    let v_mhalf = f32x4_splat(-0.5);
    let s = f32x4_mul(a, v_1000);
    let adj = v128_bitselect(v_mhalf, v_half, f32x4_lt(s, v_zero));
    let r = i32x4_trunc_sat_f32x4(f32x4_add(s, adj));
    f32x4_div(f32x4_convert_i32x4(r), v_1000)
}

unsafe fn quantize_state_all() {
    let xp = X.0.as_mut_ptr();
    let yp = Y.0.as_mut_ptr();
    let ap = ANGLE.0.as_mut_ptr();
    let vxp = VX.0.as_mut_ptr();
    let vyp = VY.0.as_mut_ptr();
    let op = OMEGA.0.as_mut_ptr();
    let mut i = 0usize;
    while i < BODIES {
        v128_store(xp.add(i) as *mut v128, quantize_f32x4(v128_load(xp.add(i) as *const v128)));
        v128_store(yp.add(i) as *mut v128, quantize_f32x4(v128_load(yp.add(i) as *const v128)));
        v128_store(ap.add(i) as *mut v128, quantize_f32x4(wrap_f32x4(v128_load(ap.add(i) as *const v128))));
        v128_store(vxp.add(i) as *mut v128, quantize_f32x4(v128_load(vxp.add(i) as *const v128)));
        v128_store(vyp.add(i) as *mut v128, quantize_f32x4(v128_load(vyp.add(i) as *const v128)));
        v128_store(op.add(i) as *mut v128, quantize_f32x4(v128_load(op.add(i) as *const v128)));
        i += 4;
    }
}

#[inline(always)]
unsafe fn quantize_state_xy() {
    let xp = X.0.as_mut_ptr();
    let yp = Y.0.as_mut_ptr();
    let mut i = 0usize;
    while i < BODIES {
        v128_store(xp.add(i) as *mut v128, quantize_f32x4(v128_load(xp.add(i) as *const v128)));
        v128_store(yp.add(i) as *mut v128, quantize_f32x4(v128_load(yp.add(i) as *const v128)));
        i += 4;
    }
}

#[inline(always)]
unsafe fn sat_full(a: usize, b: usize, m: &mut Manifold) -> bool {
    let gm = GEOM.0.as_ptr();
    let hs = H_SELF.0.as_ptr();
    let xp = X.0.as_ptr();
    let yp = Y.0.as_ptr();

    let ga = v128_load(gm.add(a * 4) as *const v128);
    let gb = v128_load(gm.add(b * 4) as *const v128);
    let neg_odd = u32x4(0, 0x8000_0000, 0, 0x8000_0000);
    let ax_v = v128_xor(u32x4_shuffle::<0, 1, 4, 5>(ga, gb), neg_odd);
    let ay_v = u32x4_shuffle::<1, 0, 5, 4>(ga, gb);

    let d_v = f32x4_add(
        f32x4_mul(f32x4_splat(*xp.add(b) - *xp.add(a)), ax_v),
        f32x4_mul(f32x4_splat(*yp.add(b) - *yp.add(a)), ay_v),
    );

    let p1 = f32x4_mul(u32x4_shuffle::<0, 1, 0, 1>(ga, ga), u32x4_shuffle::<0, 0, 0, 0>(gb, gb));
    let p2 = f32x4_mul(
        v128_xor(u32x4_shuffle::<1, 0, 1, 0>(ga, ga), neg_odd),
        u32x4_shuffle::<1, 1, 1, 1>(gb, gb),
    );
    let cs = f32x4_abs(f32x4_add(p1, p2));
    let sc = u32x4_shuffle::<1, 0, 3, 2>(cs, cs);

    let h_self = v128_load64_lane::<1>(
        v128_load64_zero(hs.add(a * 2) as *const u64),
        hs.add(b * 2) as *const u64,
    );
    let t1 = f32x4_mul(u32x4_shuffle::<2, 2, 6, 6>(gb, ga), cs);
    let t2 = f32x4_mul(u32x4_shuffle::<3, 3, 7, 7>(gb, ga), sc);
    let r01 = f32x4_add(f32x4_add(h_self, t1), t2);
    let r23 = f32x4_add(f32x4_add(t1, t2), h_self);
    let radius_v = u64x2_shuffle::<0, 3>(r01, r23);
    let overlap_v = f32x4_sub(radius_v, f32x4_abs(d_v));

    if v128_any_true(f32x4_le(overlap_v, f32x4_splat(0.0))) {
        return false;
    }

    let ca = f32x4_extract_lane::<0>(ga);
    let sa = f32x4_extract_lane::<1>(ga);
    let hxa = f32x4_extract_lane::<2>(ga);
    let hya = f32x4_extract_lane::<3>(ga);
    let cb = f32x4_extract_lane::<0>(gb);
    let sb = f32x4_extract_lane::<1>(gb);
    let hxb = f32x4_extract_lane::<2>(gb);
    let hyb = f32x4_extract_lane::<3>(gb);

    let ov0 = f32x4_extract_lane::<0>(overlap_v);
    let ov1 = f32x4_extract_lane::<1>(overlap_v);
    let ov2 = f32x4_extract_lane::<2>(overlap_v);
    let ov3 = f32x4_extract_lane::<3>(overlap_v);
    let mut minimum = ov0;
    let mut ax_b = ca;
    let mut ay_b = sa;
    let mut d_b = f32x4_extract_lane::<0>(d_v);
    if ov1 < minimum {
        minimum = ov1;
        ax_b = -sa;
        ay_b = ca;
        d_b = f32x4_extract_lane::<1>(d_v);
    }
    if ov2 < minimum {
        minimum = ov2;
        ax_b = cb;
        ay_b = sb;
        d_b = f32x4_extract_lane::<2>(d_v);
    }
    if ov3 < minimum {
        minimum = ov3;
        ax_b = -sb;
        ay_b = cb;
        d_b = f32x4_extract_lane::<3>(d_v);
    }
    let s = if d_b < 0.0 { -1.0 } else { 1.0 };
    let nx = ax_b * s;
    let ny = ay_b * s;

    let sau = if (nx * ca + ny * sa) < 0.0 { -1.0 } else { 1.0 };
    let sav = if (nx * -sa + ny * ca) < 0.0 { -1.0 } else { 1.0 };
    let sbu = if ((-nx) * cb + (-ny) * sb) < 0.0 { -1.0 } else { 1.0 };
    let sbv = if ((-nx) * -sb + (-ny) * cb) < 0.0 { -1.0 } else { 1.0 };
    let sax = *xp.add(a) + sau * hxa * ca + sav * hya * -sa;
    let say = *yp.add(a) + sau * hxa * sa + sav * hya * ca;
    let sbx = *xp.add(b) + sbu * hxb * cb + sbv * hyb * -sb;
    let sby = *yp.add(b) + sbu * hxb * sb + sbv * hyb * cb;
    m.nx = nx;
    m.ny = ny;
    m.penetration = minimum;
    m.cx = (sax + sbx) * 0.5;
    m.cy = (say + sby) * 0.5;
    true
}

#[inline(always)]
unsafe fn sat_and_resolve_pos(a: usize, b: usize) -> u32 {
    let gm = GEOM.0.as_ptr();
    let hs = H_SELF.0.as_ptr();
    let xp = X.0.as_mut_ptr();
    let yp = Y.0.as_mut_ptr();

    let ga = v128_load(gm.add(a * 4) as *const v128);
    let gb = v128_load(gm.add(b * 4) as *const v128);
    let neg_odd = u32x4(0, 0x8000_0000, 0, 0x8000_0000);
    let ax_v = v128_xor(u32x4_shuffle::<0, 1, 4, 5>(ga, gb), neg_odd);
    let ay_v = u32x4_shuffle::<1, 0, 5, 4>(ga, gb);

    let d_v = f32x4_add(
        f32x4_mul(f32x4_splat(*xp.add(b) - *xp.add(a)), ax_v),
        f32x4_mul(f32x4_splat(*yp.add(b) - *yp.add(a)), ay_v),
    );

    let p1 = f32x4_mul(u32x4_shuffle::<0, 1, 0, 1>(ga, ga), u32x4_shuffle::<0, 0, 0, 0>(gb, gb));
    let p2 = f32x4_mul(
        v128_xor(u32x4_shuffle::<1, 0, 1, 0>(ga, ga), neg_odd),
        u32x4_shuffle::<1, 1, 1, 1>(gb, gb),
    );
    let cs = f32x4_abs(f32x4_add(p1, p2));
    let sc = u32x4_shuffle::<1, 0, 3, 2>(cs, cs);

    let h_self = v128_load64_lane::<1>(
        v128_load64_zero(hs.add(a * 2) as *const u64),
        hs.add(b * 2) as *const u64,
    );
    let t1 = f32x4_mul(u32x4_shuffle::<2, 2, 6, 6>(gb, ga), cs);
    let t2 = f32x4_mul(u32x4_shuffle::<3, 3, 7, 7>(gb, ga), sc);
    let r01 = f32x4_add(f32x4_add(h_self, t1), t2);
    let r23 = f32x4_add(f32x4_add(t1, t2), h_self);
    let radius_v = u64x2_shuffle::<0, 3>(r01, r23);
    let overlap_v = f32x4_sub(radius_v, f32x4_abs(d_v));

    let m2 = f32x4_pmin(overlap_v, u32x4_shuffle::<2, 3, 0, 1>(overlap_v, overlap_v));
    let m1 = f32x4_pmin(m2, u32x4_shuffle::<1, 0, 3, 2>(m2, m2));
    let min_ov = f32x4_extract_lane::<0>(m1);
    let hit = (min_ov > 0.0) as u32;
    if min_ov <= 0.001 {
        return hit;
    }
    let depth = min_ov - 0.001;

    let ov0 = f32x4_extract_lane::<0>(overlap_v);
    let ov1 = f32x4_extract_lane::<1>(overlap_v);
    let ov2 = f32x4_extract_lane::<2>(overlap_v);
    let ov3 = f32x4_extract_lane::<3>(overlap_v);
    let mut minimum = ov0;
    let mut ax_b = f32x4_extract_lane::<0>(ax_v);
    let mut ay_b = f32x4_extract_lane::<0>(ay_v);
    let mut d_b = f32x4_extract_lane::<0>(d_v);
    if ov1 < minimum {
        minimum = ov1;
        ax_b = f32x4_extract_lane::<1>(ax_v);
        ay_b = f32x4_extract_lane::<1>(ay_v);
        d_b = f32x4_extract_lane::<1>(d_v);
    }
    if ov2 < minimum {
        minimum = ov2;
        ax_b = f32x4_extract_lane::<2>(ax_v);
        ay_b = f32x4_extract_lane::<2>(ay_v);
        d_b = f32x4_extract_lane::<2>(d_v);
    }
    if ov3 < minimum {
        ax_b = f32x4_extract_lane::<3>(ax_v);
        ay_b = f32x4_extract_lane::<3>(ay_v);
        d_b = f32x4_extract_lane::<3>(d_v);
    }

    let imp_p = INV_MASS.0.as_ptr();
    let ima = *imp_p.add(a);
    let imb = *imp_p.add(b);
    let den = ima + imb;
    if den > 0.0 {
        let s = if d_b < 0.0 { -1.0 } else { 1.0 };
        let nx = ax_b * s;
        let ny = ay_b * s;
        let imp = (if depth < 0.05 { depth } else { 0.05 }) / den;
        let ix = imp * nx;
        let iy = imp * ny;
        *xp.add(a) -= ix * ima;
        *yp.add(a) -= iy * ima;
        *xp.add(b) += ix * imb;
        *yp.add(b) += iy * imb;
    }
    1
}

#[inline(never)]
unsafe fn build_pairs_no_basis() -> u32 {
    let xp = X.0.as_ptr();
    let exp = EXTENT_X.0.as_ptr();
    let minp = MIN_X.0.as_mut_ptr();
    let maxp = MAX_X.0.as_mut_ptr();
    let mut i = 0usize;
    while i < BODIES {
        let vx_v = v128_load(xp.add(i) as *const v128);
        let ex_v = v128_load(exp.add(i) as *const v128);
        v128_store(minp.add(i) as *mut v128, f32x4_sub(vx_v, ex_v));
        v128_store(maxp.add(i) as *mut v128, f32x4_add(vx_v, ex_v));
        i += 4;
    }

    let ord = ORDER.0.as_mut_ptr();
    let smin = SORTED_MIN_X.0.as_mut_ptr();
    let smax = SORTED_MAX_X.0.as_mut_ptr();
    let sy = SORTED_Y.0.as_mut_ptr();
    let sey = SORTED_EY.0.as_mut_ptr();

    let mut prev_k = *minp.add(*ord as usize);
    *smin = prev_k;
    let mut k = 1usize;
    while k < BODIES {
        let id = *ord.add(k);
        let key = *minp.add(id as usize);
        if prev_k < key {
            *smin.add(k) = key;
            prev_k = key;
            k += 1;
            continue;
        }
        if prev_k == key && *ord.add(k - 1) < id {
            *smin.add(k) = key;
            prev_k = key;
            k += 1;
            continue;
        }
        let mut at = k;
        while at > 0 {
            let pk = *smin.add(at - 1);
            let p = *ord.add(at - 1);
            if pk < key || (pk == key && p < id) {
                break;
            }
            *smin.add(at) = pk;
            *ord.add(at) = p;
            at -= 1;
        }
        *smin.add(at) = key;
        *ord.add(at) = id;
        prev_k = *smin.add(k);
        k += 1;
    }

    let yp = Y.0.as_ptr();
    let eyp = EXTENT_Y.0.as_ptr();
    k = 0;
    while k < BODIES {
        let id = *ord.add(k) as usize;
        *smax.add(k) = *maxp.add(id);
        *sy.add(k) = *yp.add(id);
        *sey.add(k) = *eyp.add(id);
        k += 1;
    }
    {
        let v_inf = f32x4_splat(f32::INFINITY);
        let v_big = f32x4_splat(1e20);
        let v_neg = f32x4_splat(-1.0);
        let mut p = 0usize;
        while p < 16 {
            v128_store(smin.add(BODIES + p) as *mut v128, v_inf);
            v128_store(sy.add(BODIES + p) as *mut v128, v_big);
            v128_store(sey.add(BODIES + p) as *mut v128, v_neg);
            p += 4;
        }
    }

    let pa = PAIR_A.0.as_mut_ptr();
    let pb = PAIR_B.0.as_mut_ptr();
    let mut count = 0usize;
    let mut c1 = 0u32;
    let mut c1_v = i32x4_splat(0);

    let mut l = 0usize;
    while l < BODIES {
        let mx = *smax.add(l);
        let a = *ord.add(l);
        let v_ya = f32x4_splat(*sy.add(l));
        let v_eya = f32x4_splat(*sey.add(l));
        let mut r = l + 1;

        while *smin.add(r + 15) <= mx {
            c1 += 16;
            let y0 = f32x4_le(
                f32x4_abs(f32x4_sub(v128_load(sy.add(r) as *const v128), v_ya)),
                f32x4_add(v_eya, v128_load(sey.add(r) as *const v128)),
            );
            let y1 = f32x4_le(
                f32x4_abs(f32x4_sub(v128_load(sy.add(r + 4) as *const v128), v_ya)),
                f32x4_add(v_eya, v128_load(sey.add(r + 4) as *const v128)),
            );
            let y2 = f32x4_le(
                f32x4_abs(f32x4_sub(v128_load(sy.add(r + 8) as *const v128), v_ya)),
                f32x4_add(v_eya, v128_load(sey.add(r + 8) as *const v128)),
            );
            let y3 = f32x4_le(
                f32x4_abs(f32x4_sub(v128_load(sy.add(r + 12) as *const v128), v_ya)),
                f32x4_add(v_eya, v128_load(sey.add(r + 12) as *const v128)),
            );
            if v128_any_true(v128_or(v128_or(y0, y1), v128_or(y2, y3))) {
                let mut mask = i8x16_bitmask(i8x16_narrow_i16x8(
                    i16x8_narrow_i32x4(y0, y1),
                    i16x8_narrow_i32x4(y2, y3),
                )) as u32;
                while mask != 0 {
                    let lane = mask.trailing_zeros() as usize;
                    mask &= mask - 1;
                    if count >= MAX_PAIRS {
                        return u32::MAX;
                    }
                    *pa.add(count) = a;
                    *pb.add(count) = *ord.add(r + lane);
                    count += 1;
                }
            }
            r += 16;
        }

        if *smin.add(r + 7) <= mx {
            c1 += 8;
            let y0 = f32x4_le(
                f32x4_abs(f32x4_sub(v128_load(sy.add(r) as *const v128), v_ya)),
                f32x4_add(v_eya, v128_load(sey.add(r) as *const v128)),
            );
            let y1 = f32x4_le(
                f32x4_abs(f32x4_sub(v128_load(sy.add(r + 4) as *const v128), v_ya)),
                f32x4_add(v_eya, v128_load(sey.add(r + 4) as *const v128)),
            );
            if v128_any_true(v128_or(y0, y1)) {
                let mut mask = i16x8_bitmask(i16x8_narrow_i32x4(y0, y1)) as u32;
                while mask != 0 {
                    let lane = mask.trailing_zeros() as usize;
                    mask &= mask - 1;
                    if count >= MAX_PAIRS {
                        return u32::MAX;
                    }
                    *pa.add(count) = a;
                    *pb.add(count) = *ord.add(r + lane);
                    count += 1;
                }
            }
            r += 8;
        }

        if *smin.add(r) <= mx {
            let v_mx = f32x4_splat(mx);
            let x0 = f32x4_le(v128_load(smin.add(r) as *const v128), v_mx);
            let x1 = f32x4_le(v128_load(smin.add(r + 4) as *const v128), v_mx);
            c1_v = i32x4_sub(c1_v, i32x4_add(x0, x1));
            let y0 = f32x4_le(
                f32x4_abs(f32x4_sub(v128_load(sy.add(r) as *const v128), v_ya)),
                f32x4_add(v_eya, v128_load(sey.add(r) as *const v128)),
            );
            let y1 = f32x4_le(
                f32x4_abs(f32x4_sub(v128_load(sy.add(r + 4) as *const v128), v_ya)),
                f32x4_add(v_eya, v128_load(sey.add(r + 4) as *const v128)),
            );
            let b0 = v128_and(x0, y0);
            let b1 = v128_and(x1, y1);
            if v128_any_true(v128_or(b0, b1)) {
                let mut mask = i16x8_bitmask(i16x8_narrow_i32x4(b0, b1)) as u32;
                while mask != 0 {
                    let lane = mask.trailing_zeros() as usize;
                    mask &= mask - 1;
                    if count >= MAX_PAIRS {
                        return u32::MAX;
                    }
                    *pa.add(count) = a;
                    *pb.add(count) = *ord.add(r + lane);
                    count += 1;
                }
            }
        }
        l += 1;
    }

    c1 += (i32x4_extract_lane::<0>(c1_v) as u32)
        .wrapping_add(i32x4_extract_lane::<1>(c1_v) as u32)
        .wrapping_add(i32x4_extract_lane::<2>(c1_v) as u32)
        .wrapping_add(i32x4_extract_lane::<3>(c1_v) as u32);
    RESULT.c[1] += c1;
    count as u32
}

unsafe fn contact_velocity(m: &Manifold, a: usize, b: i32, restitution: f32, friction: f32) {
    let rax = m.cx - X.0[a];
    let ray = m.cy - Y.0[a];
    let vax = VX.0[a] - OMEGA.0[a] * ray;
    let vay = VY.0[a] + OMEGA.0[a] * rax;
    let mut inverse = INV_MASS.0[a];
    let mut rbx = 0.0f32;
    let mut rby = 0.0f32;
    let mut vbx = 0.0f32;
    let mut vby = 0.0f32;
    if b >= 0 {
        let bu = b as usize;
        rbx = m.cx - X.0[bu];
        rby = m.cy - Y.0[bu];
        vbx = VX.0[bu] - OMEGA.0[bu] * rby;
        vby = VY.0[bu] + OMEGA.0[bu] * rbx;
        inverse += INV_MASS.0[bu];
    }
    let rna = cross(rax, ray, m.nx, m.ny);
    let mut denom = inverse + rna * rna * INV_INERTIA.0[a];
    let mut rnb = 0.0f32;
    if b >= 0 {
        let bu = b as usize;
        rnb = cross(rbx, rby, m.nx, m.ny);
        denom += rnb * rnb * INV_INERTIA.0[bu];
    }
    let relx = vbx - vax;
    let rely = vby - vay;
    let nv = relx * m.nx + rely * m.ny;
    if nv >= 0.0 || denom <= 0.0 {
        return;
    }
    let impulse = -(1.0 + restitution) * nv / denom;
    let ix = impulse * m.nx;
    let iy = impulse * m.ny;
    VX.0[a] -= ix * INV_MASS.0[a];
    VY.0[a] -= iy * INV_MASS.0[a];
    OMEGA.0[a] -= rna * impulse * INV_INERTIA.0[a];
    if b >= 0 {
        let bu = b as usize;
        VX.0[bu] += ix * INV_MASS.0[bu];
        VY.0[bu] += iy * INV_MASS.0[bu];
        OMEGA.0[bu] += rnb * impulse * INV_INERTIA.0[bu];
    }
    RESULT.c[5] += 1;
    if rna != 0.0 {
        RESULT.c[7] += 1;
    }
    if b >= 0 && rnb != 0.0 {
        RESULT.c[7] += 1;
    }

    let tx = -m.ny;
    let ty = m.nx;
    let rta = cross(rax, ray, tx, ty);
    let mut tden = inverse + rta * rta * INV_INERTIA.0[a];
    let mut rtb = 0.0f32;
    if b >= 0 {
        let bu = b as usize;
        rtb = cross(rbx, rby, tx, ty);
        tden += rtb * rtb * INV_INERTIA.0[bu];
    }
    let ti = clampf(-(relx * tx + rely * ty) / tden, -friction * impulse, friction * impulse);
    let fx = ti * tx;
    let fy = ti * ty;
    VX.0[a] -= fx * INV_MASS.0[a];
    VY.0[a] -= fy * INV_MASS.0[a];
    OMEGA.0[a] -= rta * ti * INV_INERTIA.0[a];
    if b >= 0 {
        let bu = b as usize;
        VX.0[bu] += fx * INV_MASS.0[bu];
        VY.0[bu] += fy * INV_MASS.0[bu];
        OMEGA.0[bu] += rtb * ti * INV_INERTIA.0[bu];
    }
    RESULT.c[6] += 1;
}

#[inline(always)]
unsafe fn ground_velocity_pass(restitution: f32, friction: f32) {
    let v_zero = f32x4_splat(0.0);
    let yp = Y.0.as_ptr();
    let gry = GROUND_RY.0.as_ptr();
    let mut m = Manifold { nx: 0.0, ny: -1.0, penetration: 0.0, cx: 0.0, cy: 0.0 };
    let mut i = 0usize;
    while i < BODIES {
        let lowest = f32x4_add(v128_load(yp.add(i) as *const v128), v128_load(gry.add(i) as *const v128));
        let mut gmask = i32x4_bitmask(f32x4_lt(lowest, v_zero)) as u32;
        while gmask != 0 {
            let lane = gmask.trailing_zeros() as usize;
            gmask &= gmask - 1;
            let bi = i + lane;
            let su = if SINE.0[bi] > 0.0 { -1.0 } else { 1.0 };
            let sv = if COSINE.0[bi] > 0.0 { -1.0 } else { 1.0 };
            let rx = su * HALF_X.0[bi] * COSINE.0[bi] + sv * HALF_Y.0[bi] * -SINE.0[bi];
            m.penetration = -(Y.0[bi] + GROUND_RY.0[bi]);
            m.cx = X.0[bi] + rx;
            m.cy = 0.0;
            RESULT.c[3] += 1;
            RESULT.c[4] += 1;
            contact_velocity(&m, bi, -1, restitution, friction);
        }
        i += 4;
    }
}

#[inline(always)]
unsafe fn ground_position_pass() {
    let v_zero = f32x4_splat(0.0);
    let xp = X.0.as_mut_ptr();
    let yp = Y.0.as_mut_ptr();
    let gry = GROUND_RY.0.as_ptr();
    let imp_p = INV_MASS.0.as_ptr();
    let mut hits = 0u32;
    let mut i = 0usize;
    while i + 16 <= BODIES {
        let c0 = f32x4_lt(f32x4_add(v128_load(yp.add(i) as *const v128), v128_load(gry.add(i) as *const v128)), v_zero);
        let c1 = f32x4_lt(f32x4_add(v128_load(yp.add(i + 4) as *const v128), v128_load(gry.add(i + 4) as *const v128)), v_zero);
        let c2 = f32x4_lt(f32x4_add(v128_load(yp.add(i + 8) as *const v128), v128_load(gry.add(i + 8) as *const v128)), v_zero);
        let c3 = f32x4_lt(f32x4_add(v128_load(yp.add(i + 12) as *const v128), v128_load(gry.add(i + 12) as *const v128)), v_zero);
        if !v128_any_true(v128_or(v128_or(c0, c1), v128_or(c2, c3))) {
            i += 16;
            continue;
        }
        let mut gmask = i8x16_bitmask(i8x16_narrow_i16x8(
            i16x8_narrow_i32x4(c0, c1),
            i16x8_narrow_i32x4(c2, c3),
        )) as u32;
        while gmask != 0 {
            let lane = gmask.trailing_zeros() as usize;
            gmask &= gmask - 1;
            let bi = i + lane;
            hits += 1;
            let pen = -(*yp.add(bi) + *gry.add(bi));
            let depth = pen - 0.001;
            if depth > 0.0 {
                let im = *imp_p.add(bi);
                if im > 0.0 {
                    let imp = depth / im;
                    *xp.add(bi) -= (imp * 0.0) * im;
                    *yp.add(bi) -= (imp * -1.0) * im;
                }
            }
        }
        i += 16;
    }
    while i < BODIES {
        let lowest = f32x4_add(v128_load(yp.add(i) as *const v128), v128_load(gry.add(i) as *const v128));
        let mut gmask = i32x4_bitmask(f32x4_lt(lowest, v_zero)) as u32;
        while gmask != 0 {
            let lane = gmask.trailing_zeros() as usize;
            gmask &= gmask - 1;
            let bi = i + lane;
            hits += 1;
            let pen = -(*yp.add(bi) + *gry.add(bi));
            let depth = pen - 0.001;
            if depth > 0.0 {
                let im = *imp_p.add(bi);
                if im > 0.0 {
                    let imp = depth / im;
                    *xp.add(bi) -= (imp * 0.0) * im;
                    *yp.add(bi) -= (imp * -1.0) * im;
                }
            }
        }
        i += 4;
    }
    RESULT.c[3] += hits;
    RESULT.c[4] += hits;
}

#[inline(always)]
unsafe fn joint_geometry(j: usize, g: &mut JointGeometry) {
    let a = JOINT_A[j] as usize;
    let b = JOINT_B[j] as usize;
    let rax = LOCAL_AX[j] * COSINE.0[a] + LOCAL_AY[j] * -SINE.0[a];
    let ray = LOCAL_AX[j] * SINE.0[a] + LOCAL_AY[j] * COSINE.0[a];
    let rbx = LOCAL_BX[j] * COSINE.0[b] + LOCAL_BY[j] * -SINE.0[b];
    let rby = LOCAL_BX[j] * SINE.0[b] + LOCAL_BY[j] * COSINE.0[b];
    let dx = (X.0[b] + rbx) - (X.0[a] + rax);
    let dy = (Y.0[b] + rby) - (Y.0[a] + ray);
    let len = sqrt_f32(dx * dx + dy * dy);
    g.a = a;
    g.b = b;
    g.rax = rax;
    g.ray = ray;
    g.rbx = rbx;
    g.rby = rby;
    g.length = len;
    g.nx = if len > 0.000001 { dx / len } else { 1.0 };
    g.ny = if len > 0.000001 { dy / len } else { 0.0 };
}

unsafe fn joint_velocity(j: usize, g: &mut JointGeometry) {
    joint_geometry(j, g);
    let a = g.a;
    let b = g.b;
    let vax = VX.0[a] - OMEGA.0[a] * g.ray;
    let vay = VY.0[a] + OMEGA.0[a] * g.rax;
    let vbx = VX.0[b] - OMEGA.0[b] * g.rby;
    let vby = VY.0[b] + OMEGA.0[b] * g.rbx;
    let rna = cross(g.rax, g.ray, g.nx, g.ny);
    let rnb = cross(g.rbx, g.rby, g.nx, g.ny);
    let den = INV_MASS.0[a] + INV_MASS.0[b] + rna * rna * INV_INERTIA.0[a] + rnb * rnb * INV_INERTIA.0[b];
    if den <= 0.0 {
        return;
    }
    let imp = -((vbx - vax) * g.nx + (vby - vay) * g.ny) / den;
    let ix = imp * g.nx;
    let iy = imp * g.ny;
    VX.0[a] -= ix * INV_MASS.0[a];
    VY.0[a] -= iy * INV_MASS.0[a];
    OMEGA.0[a] -= rna * imp * INV_INERTIA.0[a];
    VX.0[b] += ix * INV_MASS.0[b];
    VY.0[b] += iy * INV_MASS.0[b];
    OMEGA.0[b] += rnb * imp * INV_INERTIA.0[b];
    RESULT.c[8] += 1;
}

unsafe fn joint_position(j: usize, g: &mut JointGeometry) {
    joint_geometry(j, g);
    let a = g.a;
    let b = g.b;
    let den = INV_MASS.0[a] + INV_MASS.0[b];
    if den <= 0.0 {
        return;
    }
    let imp = clampf(g.length - JOINT_REST[j], -0.05, 0.05) * JOINT_STIFFNESS[j] / den;
    let ix = imp * g.nx;
    let iy = imp * g.ny;
    X.0[a] += ix * INV_MASS.0[a];
    Y.0[a] += iy * INV_MASS.0[a];
    X.0[b] -= ix * INV_MASS.0[b];
    Y.0[b] -= iy * INV_MASS.0[b];
    RESULT.c[8] += 1;
}

unsafe fn snapshot(cp: usize) {
    let mut at = cp * STATE_VALUES;
    let dst = RESULT.checkpoints.as_mut_ptr();
    let mut i = 0usize;
    while i < BODIES {
        *dst.add(at) = X.0[i]; at += 1;
        *dst.add(at) = Y.0[i]; at += 1;
        *dst.add(at) = ANGLE.0[i]; at += 1;
        *dst.add(at) = VX.0[i]; at += 1;
        *dst.add(at) = VY.0[i]; at += 1;
        *dst.add(at) = OMEGA.0[i]; at += 1;
        i += 1;
    }
}

#[no_mangle]
pub unsafe extern "C" fn run(timesteps: u32, checkpoint_every: u32) -> i32 {
    if u32_at(8) != 2
        || u32_at(12) != BODIES as u32
        || u32_at(16) > JOINTS as u32
        || timesteps == 0
        || timesteps > 1800
        || checkpoint_every == 0
        || ((timesteps + checkpoint_every - 1) / checkpoint_every) as usize > MAX_CHECKPOINTS
    {
        return 1;
    }

    let joint_count = u32_at(16) as usize;
    let vel_iters = u32_at(24);
    let pos_iters = u32_at(28);
    let torque_steps = u32_at(68);
    let dt = f32_at(40);
    let gravity = f32_at(44);
    let restitution = f32_at(48);
    let friction = f32_at(52);
    let linear_damping = f32_at(60);
    let angular_damping = f32_at(64);

    for i in 0..13 {
        RESULT.c[i] = 0;
    }
    RESULT.reserved = [0; 3];

    for i in 0..BODIES {
        let o = HEADER_BYTES + i * BODY_WORDS * 4;
        X.0[i] = f32_at(o);
        Y.0[i] = f32_at(o + 4);
        ANGLE.0[i] = f32_at(o + 8);
        VX.0[i] = f32_at(o + 12);
        VY.0[i] = f32_at(o + 16);
        OMEGA.0[i] = f32_at(o + 20);
        INV_MASS.0[i] = f32_at(o + 24);
        INV_INERTIA.0[i] = f32_at(o + 28);
        HALF_X.0[i] = f32_at(o + 32);
        HALF_Y.0[i] = f32_at(o + 36);
        TORQUE.0[i] = f32_at(o + 40);
        ORDER.0[i] = i as u32;
    }
    let jb = HEADER_BYTES + BODIES * BODY_WORDS * 4;
    for j in 0..joint_count {
        let o = jb + j * JOINT_BYTES;
        JOINT_A[j] = u32_at(o);
        JOINT_B[j] = u32_at(o + 4);
        LOCAL_AX[j] = f32_at(o + 8);
        LOCAL_AY[j] = f32_at(o + 12);
        LOCAL_BX[j] = f32_at(o + 16);
        LOCAL_BY[j] = f32_at(o + 20);
        JOINT_REST[j] = f32_at(o + 24);
        JOINT_STIFFNESS[j] = f32_at(o + 28);
    }

    let mut m = Manifold { nx: 0.0, ny: 0.0, penetration: 0.0, cx: 0.0, cy: 0.0 };
    let mut g = JointGeometry { a: 0, b: 0, rax: 0.0, ray: 0.0, rbx: 0.0, rby: 0.0, length: 0.0, nx: 0.0, ny: 0.0 };
    let mut cp = 0usize;
    let v_dt = f32x4_splat(dt);
    let v_gdt = f32x4_splat(gravity * dt);
    let v_ld = f32x4_splat(linear_damping);
    let v_ad = f32x4_splat(angular_damping);
    let v_zero = f32x4_splat(0.0);

    for step in 0..timesteps {
        let xp = X.0.as_mut_ptr();
        let yp = Y.0.as_mut_ptr();
        let ap = ANGLE.0.as_mut_ptr();
        let vxp = VX.0.as_mut_ptr();
        let vyp = VY.0.as_mut_ptr();
        let op = OMEGA.0.as_mut_ptr();
        let tqp = TORQUE.0.as_ptr();
        let iip = INV_INERTIA.0.as_ptr();

        if step < torque_steps {
            let mut t_cnt = 0u32;
            let mut i = 0usize;
            while i < BODIES {
                let mut v_vy = f32x4_add(v128_load(vyp.add(i) as *const v128), v_gdt);
                let v_tq = v128_load(tqp.add(i) as *const v128);
                let mut v_om = v128_load(op.add(i) as *const v128);
                let nz = f32x4_ne(v_tq, v_zero);
                t_cnt += (i32x4_bitmask(nz) as u32).count_ones();
                v_om = v128_bitselect(
                    f32x4_add(v_om, f32x4_mul(f32x4_mul(v_tq, v128_load(iip.add(i) as *const v128)), v_dt)),
                    v_om,
                    nz,
                );
                let v_vx = f32x4_mul(v128_load(vxp.add(i) as *const v128), v_ld);
                v_vy = f32x4_mul(v_vy, v_ld);
                v_om = f32x4_mul(v_om, v_ad);
                v128_store(vxp.add(i) as *mut v128, v_vx);
                v128_store(vyp.add(i) as *mut v128, v_vy);
                v128_store(op.add(i) as *mut v128, v_om);
                v128_store(xp.add(i) as *mut v128, f32x4_add(v128_load(xp.add(i) as *const v128), f32x4_mul(v_vx, v_dt)));
                v128_store(yp.add(i) as *mut v128, f32x4_add(v128_load(yp.add(i) as *const v128), f32x4_mul(v_vy, v_dt)));
                v128_store(ap.add(i) as *mut v128, wrap_f32x4(f32x4_add(v128_load(ap.add(i) as *const v128), f32x4_mul(v_om, v_dt))));
                i += 4;
            }
            RESULT.c[9] += t_cnt;
        } else {
            let mut i = 0usize;
            while i < BODIES {
                let v_vx = f32x4_mul(v128_load(vxp.add(i) as *const v128), v_ld);
                let v_vy = f32x4_mul(f32x4_add(v128_load(vyp.add(i) as *const v128), v_gdt), v_ld);
                let v_om = f32x4_mul(v128_load(op.add(i) as *const v128), v_ad);
                v128_store(vxp.add(i) as *mut v128, v_vx);
                v128_store(vyp.add(i) as *mut v128, v_vy);
                v128_store(op.add(i) as *mut v128, v_om);
                v128_store(xp.add(i) as *mut v128, f32x4_add(v128_load(xp.add(i) as *const v128), f32x4_mul(v_vx, v_dt)));
                v128_store(yp.add(i) as *mut v128, f32x4_add(v128_load(yp.add(i) as *const v128), f32x4_mul(v_vy, v_dt)));
                v128_store(ap.add(i) as *mut v128, wrap_f32x4(f32x4_add(v128_load(ap.add(i) as *const v128), f32x4_mul(v_om, v_dt))));
                i += 4;
            }
        }

        quantize_state_all();
        update_basis();
        let mut pairs = build_pairs_no_basis();
        if pairs == u32::MAX {
            return 2;
        }

        let pa = PAIR_A.0.as_ptr();
        let pb = PAIR_B.0.as_ptr();

        for _ in 0..vel_iters {
            RESULT.c[10] += 1;
            ground_velocity_pass(restitution, friction);
            RESULT.c[2] += pairs;
            let mut p = 0usize;
            while p < pairs as usize {
                let a = *pa.add(p) as usize;
                let b = *pb.add(p);
                if sat_full(a, b as usize, &mut m) {
                    RESULT.c[3] += 1;
                    RESULT.c[4] += 1;
                    contact_velocity(&m, a, b as i32, restitution, friction);
                }
                p += 1;
            }
            for j in 0..joint_count {
                joint_velocity(j, &mut g);
            }
            let mut i = 0usize;
            while i < BODIES {
                v128_store(vxp.add(i) as *mut v128, quantize_f32x4(v128_load(vxp.add(i) as *const v128)));
                v128_store(vyp.add(i) as *mut v128, quantize_f32x4(v128_load(vyp.add(i) as *const v128)));
                v128_store(op.add(i) as *mut v128, quantize_f32x4(v128_load(op.add(i) as *const v128)));
                i += 4;
            }
        }

        for _ in 0..pos_iters {
            RESULT.c[11] += 1;
            pairs = build_pairs_no_basis();
            if pairs == u32::MAX {
                return 2;
            }
            ground_position_pass();
            RESULT.c[2] += pairs;
            let mut sat_hits = 0u32;
            let mut p = 0usize;
            while p < pairs as usize {
                sat_hits += sat_and_resolve_pos(*pa.add(p) as usize, *pb.add(p) as usize);
                p += 1;
            }
            RESULT.c[3] += sat_hits;
            RESULT.c[4] += sat_hits;
            for j in 0..joint_count {
                joint_position(j, &mut g);
            }
            ground_position_pass();
            quantize_state_xy();
        }

        RESULT.c[0] += 1;
        if (step + 1) % checkpoint_every == 0 || step + 1 == timesteps {
            snapshot(cp);
            cp += 1;
        }
    }
    RESULT.c[12] = (cp * STATE_VALUES) as u32;
    0
}
