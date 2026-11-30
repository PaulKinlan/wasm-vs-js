#![no_std]

use core::arch::wasm32::*;

#[panic_handler]
fn panic(_info: &core::panic::PanicInfo) -> ! {
    unreachable()
}

// Track B SIMD128 4-ray packet Cornell-box path tracer (bit-identical to Track A
// path_tracer.rs: exact framebuffer digest 0x509d4baf and all 9 ABI counters).
// Replaces software Newton sqrt_f64 with native Wasm SIMD128 f32x4_sqrt and traces
// 4 rays simultaneously in f32x4 SoA across the unrolled 13-node BVH, sphere
// intersection, xorshift32 RNG (u32x4), and shading.

const MAX_WIDTH: u32 = 512;
const MAX_HEIGHT: u32 = 512;
const MAX_SPP: u32 = 64;
const MAX_BOUNCES: u32 = 4;
const EPSILON: f32 = 0.001;
const SEED: u32 = 0x6d2b_79f5;

static mut FRAMEBUFFER: [u8; (MAX_WIDTH * MAX_HEIGHT * 4) as usize] = [0u8; (MAX_WIDTH * MAX_HEIGHT * 4) as usize];
static mut COUNTERS: [u32; 9] = [0u32; 9];

static SP_CX: [f32; 7] = [0.0, -1001.0, 1001.0, 0.0, -0.6, 0.65, 0.0];
static SP_CY: [f32; 7] = [-1001.0, 0.0, 0.0, 0.0, -0.45, -0.55, 2.3];
static SP_CZ: [f32; 7] = [0.0, 0.0, 0.0, -1001.0, 0.3, -0.2, 0.0];
static SP_R2: [f32; 7] = [1_000_000.0, 1_000_000.0, 1_000_000.0, 1_000_000.0, 0.55 * 0.55, 0.45 * 0.45, 0.25];
static SP_CR: [f32; 7] = [0.72, 0.72, 0.12, 0.72, 0.75, 0.2, 1.0];
static SP_CG: [f32; 7] = [0.72, 0.12, 0.72, 0.72, 0.68, 0.38, 1.0];
static SP_CB: [f32; 7] = [0.72, 0.12, 0.18, 0.72, 0.22, 0.82, 1.0];
static SP_EMIT: [f32; 7] = [0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 8.0];

#[inline(always)]
fn rng4(mut x: v128) -> v128 {
    x = v128_xor(x, u32x4_shl(x, 13));
    x = v128_xor(x, u32x4_shr(x, 17));
    x = v128_xor(x, u32x4_shl(x, 5));
    x
}

#[inline(always)]
fn unit4(x: v128) -> v128 {
    f32x4_mul(f32x4_convert_u32x4(u32x4_shr(x, 8)), f32x4_splat(1.0 / 16_777_216.0))
}

#[inline(always)]
fn dot4(ax: v128, ay: v128, az: v128, bx: v128, by: v128, bz: v128) -> v128 {
    f32x4_add(f32x4_mul(ax, bx), f32x4_add(f32x4_mul(ay, by), f32x4_mul(az, bz)))
}

#[inline(always)]
fn norm4(x: v128, y: v128, z: v128) -> (v128, v128, v128) {
    let d = dot4(x, y, z, x, y, z);
    let is_zero = f32x4_eq(d, f32x4_splat(0.0));
    let l = f32x4_sqrt(d);
    (
        v128_bitselect(f32x4_splat(0.0), f32x4_div(x, l), is_zero),
        v128_bitselect(f32x4_splat(1.0), f32x4_div(y, l), is_zero),
        v128_bitselect(f32x4_splat(0.0), f32x4_div(z, l), is_zero),
    )
}

#[inline(always)]
fn hit_box4(
    active: v128,
    ox: v128, oy: v128, oz: v128,
    invx: v128, invy: v128, invz: v128,
    negx: v128, negy: v128, negz: v128,
    tmax: v128,
    mnx: f32, mny: f32, mnz: f32,
    mxx: f32, mxy: f32, mxz: f32,
) -> v128 {
    let mut lo = f32x4_splat(EPSILON);
    let mut hi = tmax;

    let t0 = f32x4_mul(f32x4_sub(f32x4_splat(mnx), ox), invx);
    let t1 = f32x4_mul(f32x4_sub(f32x4_splat(mxx), ox), invx);
    lo = f32x4_pmax(v128_bitselect(t1, t0, negx), lo);
    hi = f32x4_pmin(v128_bitselect(t0, t1, negx), hi);
    let mut ok = v128_andnot(active, f32x4_lt(hi, lo));

    let t0 = f32x4_mul(f32x4_sub(f32x4_splat(mny), oy), invy);
    let t1 = f32x4_mul(f32x4_sub(f32x4_splat(mxy), oy), invy);
    lo = f32x4_pmax(v128_bitselect(t1, t0, negy), lo);
    hi = f32x4_pmin(v128_bitselect(t0, t1, negy), hi);
    ok = v128_andnot(ok, f32x4_lt(hi, lo));

    let t0 = f32x4_mul(f32x4_sub(f32x4_splat(mnz), oz), invz);
    let t1 = f32x4_mul(f32x4_sub(f32x4_splat(mxz), oz), invz);
    lo = f32x4_pmax(v128_bitselect(t1, t0, negz), lo);
    hi = f32x4_pmin(v128_bitselect(t0, t1, negz), hi);
    v128_andnot(ok, f32x4_lt(hi, lo))
}

#[inline(always)]
fn test_sphere4(
    prim: usize,
    mask: v128,
    n_mask: u32,
    ox: v128, oy: v128, oz: v128,
    dx: v128, dy: v128, dz: v128,
    best: &mut v128,
    best_idx: &mut v128,
    intersections: &mut u32,
) {
    *intersections += n_mask;
    let ocx = f32x4_sub(ox, f32x4_splat(SP_CX[prim]));
    let ocy = f32x4_sub(oy, f32x4_splat(SP_CY[prim]));
    let ocz = f32x4_sub(oz, f32x4_splat(SP_CZ[prim]));
    let half = dot4(ocx, ocy, ocz, dx, dy, dz);
    let origin_sq = dot4(ocx, ocy, ocz, ocx, ocy, ocz);
    let c = f32x4_sub(origin_sq, f32x4_splat(SP_R2[prim]));
    let disc = f32x4_sub(f32x4_mul(half, half), c);
    let zero = f32x4_splat(0.0);
    let valid_disc = v128_and(mask, f32x4_ge(disc, zero));
    if !v128_any_true(valid_disc) {
        return;
    }
    let root = f32x4_sqrt(f32x4_pmax(disc, zero));
    let nhalf = f32x4_neg(half);
    let t_near = f32x4_sub(nhalf, root);
    let t_far = f32x4_add(nhalf, root);
    let eps = f32x4_splat(EPSILON);
    let t = v128_bitselect(t_far, t_near, f32x4_le(t_near, eps));

    let gt_eps = f32x4_gt(t, eps);
    let lt_best = f32x4_lt(t, *best);
    let eq_tie = v128_and(f32x4_eq(t, *best), i32x4_lt(i32x4_splat(prim as i32), *best_idx));
    let better = v128_and(v128_and(valid_disc, gt_eps), v128_or(lt_best, eq_tie));
    *best = v128_bitselect(t, *best, better);
    *best_idx = v128_bitselect(i32x4_splat(prim as i32), *best_idx, better);
}

#[inline(always)]
fn intersect4(
    active: v128,
    n_active: u32,
    ox: v128, oy: v128, oz: v128,
    dx: v128, dy: v128, dz: v128,
    node_tests: &mut u32,
    intersections: &mut u32,
) -> (v128, v128) {
    let one = f32x4_splat(1.0);
    let invx = f32x4_div(one, dx);
    let invy = f32x4_div(one, dy);
    let invz = f32x4_div(one, dz);
    let zero = f32x4_splat(0.0);
    let negx = f32x4_lt(invx, zero);
    let negy = f32x4_lt(invy, zero);
    let negz = f32x4_lt(invz, zero);

    let mut best = f32x4_splat(1.0e30);
    let mut best_idx = i32x4_splat(-1);
    let mut nt = *node_tests + n_active;

    let m0 = hit_box4(active, ox, oy, oz, invx, invy, invz, negx, negy, negz, best,
                      -2001.0, -2001.0, -2001.0, 2001.0, 1000.0, 1000.0);
    let bm0 = i32x4_bitmask(m0);
    if bm0 != 0 {
        nt += bm0.count_ones() * 4;

        let m3 = hit_box4(m0, ox, oy, oz, invx, invy, invz, negx, negy, negz, best,
                          -1000.0, -2001.0, -2001.0, 1000.0, 1000.0, 1000.0);
        let bm3 = i32x4_bitmask(m3);
        if bm3 != 0 {
            nt += bm3.count_ones() * 2;
            let m7 = hit_box4(m3, ox, oy, oz, invx, invy, invz, negx, negy, negz, best,
                              -1000.0, -2001.0, -1000.0, 1000.0, -1.0, 1000.0);
            let bm7 = i32x4_bitmask(m7);
            if bm7 != 0 {
                test_sphere4(0, m7, bm7.count_ones(), ox, oy, oz, dx, dy, dz, &mut best, &mut best_idx, intersections);
            }
            let m8 = hit_box4(m3, ox, oy, oz, invx, invy, invz, negx, negy, negz, best,
                              -1000.0, -1000.0, -2001.0, 1000.0, 1000.0, -1.0);
            let bm8 = i32x4_bitmask(m8);
            if bm8 != 0 {
                test_sphere4(3, m8, bm8.count_ones(), ox, oy, oz, dx, dy, dz, &mut best, &mut best_idx, intersections);
            }
        }

        let m4 = hit_box4(m0, ox, oy, oz, invx, invy, invz, negx, negy, negz, best,
                          -2001.0, -1000.0, -1000.0, 2001.0, 1000.0, 1000.0);
        let bm4 = i32x4_bitmask(m4);
        if bm4 != 0 {
            nt += bm4.count_ones() * 2;
            let m9 = hit_box4(m4, ox, oy, oz, invx, invy, invz, negx, negy, negz, best,
                              -2001.0, -1000.0, -1000.0, -1.0, 1000.0, 1000.0);
            let bm9 = i32x4_bitmask(m9);
            if bm9 != 0 {
                test_sphere4(1, m9, bm9.count_ones(), ox, oy, oz, dx, dy, dz, &mut best, &mut best_idx, intersections);
            }
            let m10 = hit_box4(m4, ox, oy, oz, invx, invy, invz, negx, negy, negz, best,
                               1.0, -1000.0, -1000.0, 2001.0, 1000.0, 1000.0);
            let bm10 = i32x4_bitmask(m10);
            if bm10 != 0 {
                test_sphere4(2, m10, bm10.count_ones(), ox, oy, oz, dx, dy, dz, &mut best, &mut best_idx, intersections);
            }
        }

        let m2 = hit_box4(m0, ox, oy, oz, invx, invy, invz, negx, negy, negz, best,
                          -1.1500001f32, -1.0, -0.65f32, 1.0999999f32, 2.8f32, 0.85f32);
        let bm2 = i32x4_bitmask(m2);
        if bm2 != 0 {
            nt += bm2.count_ones() * 2;
            let m5 = hit_box4(m2, ox, oy, oz, invx, invy, invz, negx, negy, negz, best,
                              -1.1500001f32, -1.0, -0.25, -0.050000012f32, 0.100000024f32, 0.85f32);
            let bm5 = i32x4_bitmask(m5);
            if bm5 != 0 {
                test_sphere4(4, m5, bm5.count_ones(), ox, oy, oz, dx, dy, dz, &mut best, &mut best_idx, intersections);
            }
            let m6 = hit_box4(m2, ox, oy, oz, invx, invy, invz, negx, negy, negz, best,
                              -0.5, -1.0, -0.65f32, 1.0999999f32, 2.8f32, 0.5);
            let bm6 = i32x4_bitmask(m6);
            if bm6 != 0 {
                nt += bm6.count_ones() * 2;
                let m11 = hit_box4(m6, ox, oy, oz, invx, invy, invz, negx, negy, negz, best,
                                   0.19999999f32, -1.0, -0.65f32, 1.0999999f32, -0.100000024f32, 0.24999999f32);
                let bm11 = i32x4_bitmask(m11);
                if bm11 != 0 {
                    test_sphere4(5, m11, bm11.count_ones(), ox, oy, oz, dx, dy, dz, &mut best, &mut best_idx, intersections);
                }
                let m12 = hit_box4(m6, ox, oy, oz, invx, invy, invz, negx, negy, negz, best,
                                   -0.5, 1.8f32, -0.5, 0.5, 2.8f32, 0.5);
                let bm12 = i32x4_bitmask(m12);
                if bm12 != 0 {
                    test_sphere4(6, m12, bm12.count_ones(), ox, oy, oz, dx, dy, dz, &mut best, &mut best_idx, intersections);
                }
            }
        }
    }

    *node_tests = nt;
    (best, best_idx)
}

#[no_mangle]
pub extern "C" fn framebuffer_ptr() -> u32 {
    core::ptr::addr_of!(FRAMEBUFFER) as usize as u32
}

#[no_mangle]
pub extern "C" fn counters_ptr() -> u32 {
    core::ptr::addr_of!(COUNTERS) as usize as u32
}

#[no_mangle]
pub extern "C" fn render(width: u32, height: u32, spp: u32) -> i32 {
    if width < 1 || height < 1 || spp < 1 || width > MAX_WIDTH || height > MAX_HEIGHT || spp > MAX_SPP {
        return 1;
    }

    let mut c_rays: u32 = 0;
    let mut c_bounces: u32 = 0;
    let mut c_node_tests: u32 = 0;
    let mut c_intersections: u32 = 0;
    let mut c_rng_draws: u32 = 0;

    let v_fw = f32x4_splat(width as f32);
    let v_fh = f32x4_splat(height as f32);
    let v_spp = f32x4_splat(spp as f32);
    let v_zero = f32x4_splat(0.0);
    let v_one = f32x4_splat(1.0);
    let v_two = f32x4_splat(2.0);
    let v_1p7 = f32x4_splat(1.7);
    let v_eps = f32x4_splat(EPSILON);
    let v_0p1 = f32x4_splat(0.1);
    let v_0p95 = f32x4_splat(0.95);
    let v_255 = f32x4_splat(255.0);
    let v_half = f32x4_splat(0.5);
    let v_0123 = u32x4(0, 1, 2, 3);
    let v_i0 = i32x4_splat(0);

    unsafe {
        let fb = core::ptr::addr_of_mut!(FRAMEBUFFER) as *mut u8;
        for y in 0..height {
            let v_fy = f32x4_splat(y as f32);
            for x in 0..width {
                let pixel = y * width + x;
                let v_fx = f32x4_splat(x as f32);
                let pseed = SEED ^ pixel.wrapping_mul(0x9e37_79b9);
                let mut ar: f32 = 0.0;
                let mut ag: f32 = 0.0;
                let mut ab: f32 = 0.0;

                let mut sbase = 0u32;
                while sbase < spp {
                    let rem = if spp - sbase < 4 { spp - sbase } else { 4 };
                    let mut active = u32x4_lt(v_0123, u32x4_splat(rem));
                    let vsamp = u32x4_add(u32x4_splat(sbase), v_0123);
                    let mut state = v128_xor(u32x4_splat(pseed), i32x4_mul(vsamp, u32x4_splat(0x85eb_ca6b)));

                    state = rng4(state);
                    let jx = unit4(state);
                    state = rng4(state);
                    let jy = unit4(state);
                    c_rng_draws += rem * 2;

                    let px = f32x4_div(f32x4_add(v_fx, jx), v_fw);
                    let py = f32x4_div(f32x4_add(v_fy, jy), v_fh);
                    let sx = f32x4_mul(f32x4_sub(f32x4_mul(px, v_two), v_one), v_1p7);
                    let sy = f32x4_mul(f32x4_sub(v_one, f32x4_mul(py, v_two)), v_1p7);

                    let mut ox = v_zero;
                    let mut oy = v_zero;
                    let mut oz = f32x4_splat(4.5);
                    let (mut dx, mut dy, mut dz) = norm4(sx, sy, f32x4_splat(-4.5));

                    let mut tr = v_one;
                    let mut tg = v_one;
                    let mut tb = v_one;
                    let mut rr = v_zero;
                    let mut rg = v_zero;
                    let mut rb = v_zero;
                    let mut n_active = rem;
                    c_rays += rem;

                    for bounce in 0..MAX_BOUNCES {
                        let (best, best_idx) = intersect4(
                            active, n_active, ox, oy, oz, dx, dy, dz, &mut c_node_tests, &mut c_intersections,
                        );
                        let hit = v128_and(active, i32x4_ge(best_idx, v_i0));
                        let bm_hit = i32x4_bitmask(hit);
                        if bm_hit == 0 {
                            break;
                        }
                        c_bounces += bm_hit.count_ones();

                        let i0 = i32x4_extract_lane::<0>(best_idx);
                        let i1 = i32x4_extract_lane::<1>(best_idx);
                        let i2 = i32x4_extract_lane::<2>(best_idx);
                        let i3 = i32x4_extract_lane::<3>(best_idx);
                        let s0 = if i0 >= 0 { i0 as usize } else { 0 };
                        let s1 = if i1 >= 0 { i1 as usize } else { 0 };
                        let s2 = if i2 >= 0 { i2 as usize } else { 0 };
                        let s3 = if i3 >= 0 { i3 as usize } else { 0 };

                        let emit = f32x4(SP_EMIT[s0], SP_EMIT[s1], SP_EMIT[s2], SP_EMIT[s3]);
                        let is_emit = v128_and(hit, f32x4_gt(emit, v_zero));
                        if v128_any_true(is_emit) {
                            rr = v128_bitselect(f32x4_add(rr, f32x4_mul(tr, emit)), rr, is_emit);
                            rg = v128_bitselect(f32x4_add(rg, f32x4_mul(tg, emit)), rg, is_emit);
                            rb = v128_bitselect(f32x4_add(rb, f32x4_mul(tb, emit)), rb, is_emit);
                        }
                        active = v128_andnot(hit, is_emit);
                        let mut bm_act = i32x4_bitmask(active);
                        if bm_act == 0 {
                            break;
                        }
                        n_active = bm_act.count_ones();

                        let cr = f32x4(SP_CR[s0], SP_CR[s1], SP_CR[s2], SP_CR[s3]);
                        let cg = f32x4(SP_CG[s0], SP_CG[s1], SP_CG[s2], SP_CG[s3]);
                        let cb = f32x4(SP_CB[s0], SP_CB[s1], SP_CB[s2], SP_CB[s3]);
                        tr = f32x4_mul(tr, cr);
                        tg = f32x4_mul(tg, cg);
                        tb = f32x4_mul(tb, cb);

                        if bounce >= 2 {
                            let tmax_c = f32x4_pmax(f32x4_pmax(tb, tg), tr);
                            let prob = f32x4_pmax(f32x4_pmin(tmax_c, v_0p95), v_0p1);
                            let nstate = rng4(state);
                            state = v128_bitselect(nstate, state, active);
                            c_rng_draws += n_active;
                            active = v128_andnot(active, f32x4_gt(unit4(state), prob));
                            bm_act = i32x4_bitmask(active);
                            if bm_act == 0 {
                                break;
                            }
                            n_active = bm_act.count_ones();
                            tr = f32x4_div(tr, prob);
                            tg = f32x4_div(tg, prob);
                            tb = f32x4_div(tb, prob);
                        }

                        c_rng_draws += n_active * 3;
                        c_rays += n_active;
                        if bounce == MAX_BOUNCES - 1 {
                            break;
                        }

                        let px_h = f32x4_add(ox, f32x4_mul(dx, best));
                        let py_h = f32x4_add(oy, f32x4_mul(dy, best));
                        let pz_h = f32x4_add(oz, f32x4_mul(dz, best));
                        let scx = f32x4(SP_CX[s0], SP_CX[s1], SP_CX[s2], SP_CX[s3]);
                        let scy = f32x4(SP_CY[s0], SP_CY[s1], SP_CY[s2], SP_CY[s3]);
                        let scz = f32x4(SP_CZ[s0], SP_CZ[s1], SP_CZ[s2], SP_CZ[s3]);
                        let (nx, ny, nz) = norm4(f32x4_sub(px_h, scx), f32x4_sub(py_h, scy), f32x4_sub(pz_h, scz));

                        let st1 = rng4(state);
                        let st2 = rng4(st1);
                        let st3 = rng4(st2);
                        state = v128_bitselect(st3, state, active);

                        let rx = f32x4_sub(f32x4_mul(unit4(st1), v_two), v_one);
                        let ry = f32x4_sub(f32x4_mul(unit4(st2), v_two), v_one);
                        let rz = f32x4_sub(f32x4_mul(unit4(st3), v_two), v_one);
                        let (hx, hy, hz) = norm4(rx, ry, rz);

                        let flip = f32x4_lt(dot4(hx, hy, hz, nx, ny, nz), v_zero);
                        dx = v128_bitselect(f32x4_neg(hx), hx, flip);
                        dy = v128_bitselect(f32x4_neg(hy), hy, flip);
                        dz = v128_bitselect(f32x4_neg(hz), hz, flip);
                        ox = f32x4_add(px_h, f32x4_mul(nx, v_eps));
                        oy = f32x4_add(py_h, f32x4_mul(ny, v_eps));
                        oz = f32x4_add(pz_h, f32x4_mul(nz, v_eps));
                    }

                    ar += f32x4_extract_lane::<0>(rr); ag += f32x4_extract_lane::<0>(rg); ab += f32x4_extract_lane::<0>(rb);
                    if rem > 1 { ar += f32x4_extract_lane::<1>(rr); ag += f32x4_extract_lane::<1>(rg); ab += f32x4_extract_lane::<1>(rb); }
                    if rem > 2 { ar += f32x4_extract_lane::<2>(rr); ag += f32x4_extract_lane::<2>(rg); ab += f32x4_extract_lane::<2>(rb); }
                    if rem > 3 { ar += f32x4_extract_lane::<3>(rr); ag += f32x4_extract_lane::<3>(rg); ab += f32x4_extract_lane::<3>(rb); }
                    sbase += 4;
                }

                let val = f32x4_div(f32x4(ar, ag, ab, 0.0), v_spp);
                let mapped = f32x4_div(val, f32x4_add(v_one, val));
                let clamped = f32x4_pmax(v_zero, f32x4_pmin(v_one, mapped));
                let scaled = f32x4_add(f32x4_mul(f32x4_sqrt(clamped), v_255), v_half);
                let q = i32x4_min(i32x4_max(i32x4_trunc_sat_f32x4(scaled), v_i0), i32x4_splat(255));
                let off = (pixel * 4) as usize;
                *fb.add(off) = i32x4_extract_lane::<0>(q) as u8;
                *fb.add(off + 1) = i32x4_extract_lane::<1>(q) as u8;
                *fb.add(off + 2) = i32x4_extract_lane::<2>(q) as u8;
                *fb.add(off + 3) = 255;
            }
        }

        let ct = core::ptr::addr_of_mut!(COUNTERS) as *mut u32;
        *ct.add(0) = c_rays;
        *ct.add(1) = c_bounces;
        *ct.add(2) = c_node_tests;
        *ct.add(3) = c_intersections;
        *ct.add(4) = width * height * spp;
        *ct.add(5) = c_rng_draws;
        *ct.add(6) = 0;
        *ct.add(7) = width * height * 4;
        *ct.add(8) = 1;
    }
    0
}
