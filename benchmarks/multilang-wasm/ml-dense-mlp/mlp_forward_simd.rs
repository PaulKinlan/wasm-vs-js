#![no_std]

use core::arch::wasm32::*;

#[panic_handler]
fn panic(_info: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

// Track B SIMD128 ml-dense-mlp Rust kernel — bit-identical to Track A & JS oracle.
// - Register-blocked 4x16 f32x4 GEMM in strict ascending i = 0..width-1 order
//   with 4x i-unrolling via v128 loads of x[bi][i..i+3] and lane-splat shuffles.
// - 4-chain ILP f64x2 GELU-tanh evaluating 8 elements per iteration with exact
//   IEEE-754 f64x2 Horner polynomial and bit-shifted 2^k scaling.

const LN2: f64 = 0.6931471805599453;

#[inline(always)]
fn pow2_exact_scalar(k: i32) -> f64 {
    let bits: u64 = ((k + 1023) as u64) << 52;
    f64::from_bits(bits)
}

#[inline(always)]
fn frozen_exp_scalar(x: f64) -> f64 {
    if x.is_nan() {
        return x;
    }
    if x > 709.7827 {
        return f64::INFINITY;
    }
    if x < -708.39 {
        return 0.0;
    }
    let v = x / LN2 + 0.5;
    let t = v as i64 as f64;
    let k = if v < t { t - 1.0 } else { t };
    let r = x - k * LN2;
    let mut p = 0.00000000208767569878681;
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
    p * pow2_exact_scalar(k as i32)
}

#[inline(always)]
fn gelu_frozen_scalar(p: f64) -> f64 {
    let inner = 0.7978845608028654 * (p + 0.044715 * ((p * p) * p));
    let t = if inner.is_nan() {
        inner
    } else if inner >= 9.011 {
        1.0
    } else if inner <= -9.011 {
        -1.0
    } else {
        1.0 - 2.0 / (frozen_exp_scalar(2.0 * inner) + 1.0)
    };
    0.5 * p * (1.0 + t)
}

#[inline(always)]
unsafe fn gelu_f64x2_fast(p: v128, inner: v128) -> v128 {
    let v_ln2 = f64x2_splat(LN2);
    let v_half = f64x2_splat(0.5);
    let v_one = f64x2_splat(1.0);
    let v_two = f64x2_splat(2.0);
    let x = f64x2_mul(v_two, inner);
    let k = f64x2_floor(f64x2_add(f64x2_div(x, v_ln2), v_half));
    let r = f64x2_sub(x, f64x2_mul(k, v_ln2));
    let mut poly = f64x2_splat(0.00000000208767569878681);
    poly = f64x2_add(f64x2_mul(poly, r), f64x2_splat(0.000000025052108385441718));
    poly = f64x2_add(f64x2_mul(poly, r), f64x2_splat(0.0000002755731922398589));
    poly = f64x2_add(f64x2_mul(poly, r), f64x2_splat(0.0000027557319223985893));
    poly = f64x2_add(f64x2_mul(poly, r), f64x2_splat(0.0000248015873015873));
    poly = f64x2_add(f64x2_mul(poly, r), f64x2_splat(0.0001984126984126984));
    poly = f64x2_add(f64x2_mul(poly, r), f64x2_splat(0.001388888888888889));
    poly = f64x2_add(f64x2_mul(poly, r), f64x2_splat(0.008333333333333333));
    poly = f64x2_add(f64x2_mul(poly, r), f64x2_splat(0.041666666666666664));
    poly = f64x2_add(f64x2_mul(poly, r), f64x2_splat(0.16666666666666666));
    poly = f64x2_add(f64x2_mul(poly, r), v_half);
    poly = f64x2_add(f64x2_mul(poly, r), v_one);
    poly = f64x2_add(f64x2_mul(poly, r), v_one);
    let pow2k = i64x2_shl(
        i64x2_extend_low_i32x4(i32x4_add(i32x4_trunc_sat_f64x2_zero(k), i32x4_splat(1023))),
        52,
    );
    let ex = f64x2_mul(poly, pow2k);
    let t = f64x2_sub(v_one, f64x2_div(v_two, f64x2_add(ex, v_one)));
    f64x2_mul(f64x2_mul(v_half, p), f64x2_add(v_one, t))
}

unsafe fn gelu_in_place(buffer: *mut f32, len: usize) {
    let v_c0 = f64x2_splat(0.7978845608028654);
    let v_c1 = f64x2_splat(0.044715);
    let v_lim = f64x2_splat(9.011);
    let v_ln2 = f64x2_splat(LN2);
    let v_half = f64x2_splat(0.5);
    let v_one = f64x2_splat(1.0);
    let v_two = f64x2_splat(2.0);
    let v_bias = i32x4_splat(1023);
    let v_zero_f32 = f32x4_splat(0.0);

    let mut idx = 0usize;
    while idx + 8 <= len {
        let fa = v128_load(buffer.add(idx) as *const v128);
        let fb = v128_load(buffer.add(idx + 4) as *const v128);
        let p0 = f64x2_promote_low_f32x4(fa);
        let p1 = f64x2_promote_low_f32x4(i32x4_shuffle::<2, 3, 2, 3>(fa, fa));
        let p2 = f64x2_promote_low_f32x4(fb);
        let p3 = f64x2_promote_low_f32x4(i32x4_shuffle::<2, 3, 2, 3>(fb, fb));

        let in0 = f64x2_mul(v_c0, f64x2_add(p0, f64x2_mul(v_c1, f64x2_mul(f64x2_mul(p0, p0), p0))));
        let in1 = f64x2_mul(v_c0, f64x2_add(p1, f64x2_mul(v_c1, f64x2_mul(f64x2_mul(p1, p1), p1))));
        let in2 = f64x2_mul(v_c0, f64x2_add(p2, f64x2_mul(v_c1, f64x2_mul(f64x2_mul(p2, p2), p2))));
        let in3 = f64x2_mul(v_c0, f64x2_add(p3, f64x2_mul(v_c1, f64x2_mul(f64x2_mul(p3, p3), p3))));

        let m0 = f64x2_lt(f64x2_abs(in0), v_lim);
        let m1 = f64x2_lt(f64x2_abs(in1), v_lim);
        let m2 = f64x2_lt(f64x2_abs(in2), v_lim);
        let m3 = f64x2_lt(f64x2_abs(in3), v_lim);

        let (res0, res1, res2, res3) = if i64x2_all_true(v128_and(v128_and(m0, m1), v128_and(m2, m3))) {
            let x0 = f64x2_mul(v_two, in0);
            let x1 = f64x2_mul(v_two, in1);
            let x2 = f64x2_mul(v_two, in2);
            let x3 = f64x2_mul(v_two, in3);
            let k0 = f64x2_floor(f64x2_add(f64x2_div(x0, v_ln2), v_half));
            let k1 = f64x2_floor(f64x2_add(f64x2_div(x1, v_ln2), v_half));
            let k2 = f64x2_floor(f64x2_add(f64x2_div(x2, v_ln2), v_half));
            let k3 = f64x2_floor(f64x2_add(f64x2_div(x3, v_ln2), v_half));
            let r0 = f64x2_sub(x0, f64x2_mul(k0, v_ln2));
            let r1 = f64x2_sub(x1, f64x2_mul(k1, v_ln2));
            let r2 = f64x2_sub(x2, f64x2_mul(k2, v_ln2));
            let r3 = f64x2_sub(x3, f64x2_mul(k3, v_ln2));

            let mut poly0 = f64x2_splat(0.00000000208767569878681);
            let mut poly1 = poly0;
            let mut poly2 = poly0;
            let mut poly3 = poly0;
            macro_rules! hs4 {
                ($c:expr) => {{
                    let vc = f64x2_splat($c);
                    poly0 = f64x2_add(f64x2_mul(poly0, r0), vc);
                    poly1 = f64x2_add(f64x2_mul(poly1, r1), vc);
                    poly2 = f64x2_add(f64x2_mul(poly2, r2), vc);
                    poly3 = f64x2_add(f64x2_mul(poly3, r3), vc);
                }};
            }
            hs4!(0.000000025052108385441718);
            hs4!(0.0000002755731922398589);
            hs4!(0.0000027557319223985893);
            hs4!(0.0000248015873015873);
            hs4!(0.0001984126984126984);
            hs4!(0.001388888888888889);
            hs4!(0.008333333333333333);
            hs4!(0.041666666666666664);
            hs4!(0.16666666666666666);
            hs4!(0.5);
            hs4!(1.0);
            hs4!(1.0);

            let pow2k0 = i64x2_shl(i64x2_extend_low_i32x4(i32x4_add(i32x4_trunc_sat_f64x2_zero(k0), v_bias)), 52);
            let pow2k1 = i64x2_shl(i64x2_extend_low_i32x4(i32x4_add(i32x4_trunc_sat_f64x2_zero(k1), v_bias)), 52);
            let pow2k2 = i64x2_shl(i64x2_extend_low_i32x4(i32x4_add(i32x4_trunc_sat_f64x2_zero(k2), v_bias)), 52);
            let pow2k3 = i64x2_shl(i64x2_extend_low_i32x4(i32x4_add(i32x4_trunc_sat_f64x2_zero(k3), v_bias)), 52);

            let t0 = f64x2_sub(v_one, f64x2_div(v_two, f64x2_add(f64x2_mul(poly0, pow2k0), v_one)));
            let t1 = f64x2_sub(v_one, f64x2_div(v_two, f64x2_add(f64x2_mul(poly1, pow2k1), v_one)));
            let t2 = f64x2_sub(v_one, f64x2_div(v_two, f64x2_add(f64x2_mul(poly2, pow2k2), v_one)));
            let t3 = f64x2_sub(v_one, f64x2_div(v_two, f64x2_add(f64x2_mul(poly3, pow2k3), v_one)));

            (
                f64x2_mul(f64x2_mul(v_half, p0), f64x2_add(v_one, t0)),
                f64x2_mul(f64x2_mul(v_half, p1), f64x2_add(v_one, t1)),
                f64x2_mul(f64x2_mul(v_half, p2), f64x2_add(v_one, t2)),
                f64x2_mul(f64x2_mul(v_half, p3), f64x2_add(v_one, t3)),
            )
        } else {
            let fallback = |p: v128, inp: v128, m: v128| -> v128 {
                if i64x2_all_true(m) {
                    gelu_f64x2_fast(p, inp)
                } else {
                    f64x2(
                        gelu_frozen_scalar(f64x2_extract_lane::<0>(p)),
                        gelu_frozen_scalar(f64x2_extract_lane::<1>(p)),
                    )
                }
            };
            (
                fallback(p0, in0, m0),
                fallback(p1, in1, m1),
                fallback(p2, in2, m2),
                fallback(p3, in3, m3),
            )
        };

        let d0 = f32x4_demote_f64x2_zero(res0);
        let d1 = f32x4_demote_f64x2_zero(res1);
        let d2 = f32x4_demote_f64x2_zero(res2);
        let d3 = f32x4_demote_f64x2_zero(res3);
        v128_store(buffer.add(idx) as *mut v128, f32x4_add(i32x4_shuffle::<0, 1, 4, 5>(d0, d1), v_zero_f32));
        v128_store(buffer.add(idx + 4) as *mut v128, f32x4_add(i32x4_shuffle::<0, 1, 4, 5>(d2, d3), v_zero_f32));
        idx += 8;
    }
    while idx < len {
        *buffer.add(idx) = gelu_frozen_scalar(*buffer.add(idx) as f64) as f32 + 0.0;
        idx += 1;
    }
}

unsafe fn linear_layer_f32(
    x: *const f32,
    w: *const f32,
    bias: *const f32,
    y: *mut f32,
    batch: usize,
    width: usize,
) {
    let v_zero = f32x4_splat(0.0);
    let mut bi = 0usize;
    while bi + 4 <= batch {
        let x0 = x.add(bi * width);
        let x1 = x.add((bi + 1) * width);
        let x2 = x.add((bi + 2) * width);
        let x3 = x.add((bi + 3) * width);
        let y0 = y.add(bi * width);
        let y1 = y.add((bi + 1) * width);
        let y2 = y.add((bi + 2) * width);
        let y3 = y.add((bi + 3) * width);

        let mut o = 0usize;
        while o + 16 <= width {
            let b0 = v128_load(bias.add(o) as *const v128);
            let b1 = v128_load(bias.add(o + 4) as *const v128);
            let b2 = v128_load(bias.add(o + 8) as *const v128);
            let b3 = v128_load(bias.add(o + 12) as *const v128);

            let (mut c00, mut c01, mut c02, mut c03) = (b0, b1, b2, b3);
            let (mut c10, mut c11, mut c12, mut c13) = (b0, b1, b2, b3);
            let (mut c20, mut c21, mut c22, mut c23) = (b0, b1, b2, b3);
            let (mut c30, mut c31, mut c32, mut c33) = (b0, b1, b2, b3);

            macro_rules! mac4x16 {
                ($wp:expr, $vx0:expr, $vx1:expr, $vx2:expr, $vx3:expr) => {{
                    let w0 = v128_load($wp as *const v128);
                    let w1 = v128_load($wp.add(4) as *const v128);
                    let w2 = v128_load($wp.add(8) as *const v128);
                    let w3 = v128_load($wp.add(12) as *const v128);
                    c00 = f32x4_add(c00, f32x4_mul($vx0, w0));
                    c01 = f32x4_add(c01, f32x4_mul($vx0, w1));
                    c02 = f32x4_add(c02, f32x4_mul($vx0, w2));
                    c03 = f32x4_add(c03, f32x4_mul($vx0, w3));
                    c10 = f32x4_add(c10, f32x4_mul($vx1, w0));
                    c11 = f32x4_add(c11, f32x4_mul($vx1, w1));
                    c12 = f32x4_add(c12, f32x4_mul($vx1, w2));
                    c13 = f32x4_add(c13, f32x4_mul($vx1, w3));
                    c20 = f32x4_add(c20, f32x4_mul($vx2, w0));
                    c21 = f32x4_add(c21, f32x4_mul($vx2, w1));
                    c22 = f32x4_add(c22, f32x4_mul($vx2, w2));
                    c23 = f32x4_add(c23, f32x4_mul($vx2, w3));
                    c30 = f32x4_add(c30, f32x4_mul($vx3, w0));
                    c31 = f32x4_add(c31, f32x4_mul($vx3, w1));
                    c32 = f32x4_add(c32, f32x4_mul($vx3, w2));
                    c33 = f32x4_add(c33, f32x4_mul($vx3, w3));
                }};
            }

            let mut wp = w.add(o);
            let mut i = 0usize;
            while i + 4 <= width {
                let r0 = v128_load(x0.add(i) as *const v128);
                let r1 = v128_load(x1.add(i) as *const v128);
                let r2 = v128_load(x2.add(i) as *const v128);
                let r3 = v128_load(x3.add(i) as *const v128);

                mac4x16!(wp, i32x4_shuffle::<0, 0, 0, 0>(r0, r0), i32x4_shuffle::<0, 0, 0, 0>(r1, r1),
                         i32x4_shuffle::<0, 0, 0, 0>(r2, r2), i32x4_shuffle::<0, 0, 0, 0>(r3, r3));
                wp = wp.add(width);
                mac4x16!(wp, i32x4_shuffle::<1, 1, 1, 1>(r0, r0), i32x4_shuffle::<1, 1, 1, 1>(r1, r1),
                         i32x4_shuffle::<1, 1, 1, 1>(r2, r2), i32x4_shuffle::<1, 1, 1, 1>(r3, r3));
                wp = wp.add(width);
                mac4x16!(wp, i32x4_shuffle::<2, 2, 2, 2>(r0, r0), i32x4_shuffle::<2, 2, 2, 2>(r1, r1),
                         i32x4_shuffle::<2, 2, 2, 2>(r2, r2), i32x4_shuffle::<2, 2, 2, 2>(r3, r3));
                wp = wp.add(width);
                mac4x16!(wp, i32x4_shuffle::<3, 3, 3, 3>(r0, r0), i32x4_shuffle::<3, 3, 3, 3>(r1, r1),
                         i32x4_shuffle::<3, 3, 3, 3>(r2, r2), i32x4_shuffle::<3, 3, 3, 3>(r3, r3));
                wp = wp.add(width);
                i += 4;
            }
            while i < width {
                mac4x16!(
                    wp,
                    v128_load32_splat(x0.add(i) as *const u32),
                    v128_load32_splat(x1.add(i) as *const u32),
                    v128_load32_splat(x2.add(i) as *const u32),
                    v128_load32_splat(x3.add(i) as *const u32)
                );
                wp = wp.add(width);
                i += 1;
            }

            v128_store(y0.add(o) as *mut v128, f32x4_add(c00, v_zero));
            v128_store(y0.add(o + 4) as *mut v128, f32x4_add(c01, v_zero));
            v128_store(y0.add(o + 8) as *mut v128, f32x4_add(c02, v_zero));
            v128_store(y0.add(o + 12) as *mut v128, f32x4_add(c03, v_zero));

            v128_store(y1.add(o) as *mut v128, f32x4_add(c10, v_zero));
            v128_store(y1.add(o + 4) as *mut v128, f32x4_add(c11, v_zero));
            v128_store(y1.add(o + 8) as *mut v128, f32x4_add(c12, v_zero));
            v128_store(y1.add(o + 12) as *mut v128, f32x4_add(c13, v_zero));

            v128_store(y2.add(o) as *mut v128, f32x4_add(c20, v_zero));
            v128_store(y2.add(o + 4) as *mut v128, f32x4_add(c21, v_zero));
            v128_store(y2.add(o + 8) as *mut v128, f32x4_add(c22, v_zero));
            v128_store(y2.add(o + 12) as *mut v128, f32x4_add(c23, v_zero));

            v128_store(y3.add(o) as *mut v128, f32x4_add(c30, v_zero));
            v128_store(y3.add(o + 4) as *mut v128, f32x4_add(c31, v_zero));
            v128_store(y3.add(o + 8) as *mut v128, f32x4_add(c32, v_zero));
            v128_store(y3.add(o + 12) as *mut v128, f32x4_add(c33, v_zero));
            o += 16;
        }
        while o + 4 <= width {
            let b0 = v128_load(bias.add(o) as *const v128);
            let (mut c0, mut c1, mut c2, mut c3) = (b0, b0, b0, b0);
            let mut wp = w.add(o);
            for i in 0..width {
                let w0 = v128_load(wp as *const v128);
                c0 = f32x4_add(c0, f32x4_mul(v128_load32_splat(x0.add(i) as *const u32), w0));
                c1 = f32x4_add(c1, f32x4_mul(v128_load32_splat(x1.add(i) as *const u32), w0));
                c2 = f32x4_add(c2, f32x4_mul(v128_load32_splat(x2.add(i) as *const u32), w0));
                c3 = f32x4_add(c3, f32x4_mul(v128_load32_splat(x3.add(i) as *const u32), w0));
                wp = wp.add(width);
            }
            v128_store(y0.add(o) as *mut v128, f32x4_add(c0, v_zero));
            v128_store(y1.add(o) as *mut v128, f32x4_add(c1, v_zero));
            v128_store(y2.add(o) as *mut v128, f32x4_add(c2, v_zero));
            v128_store(y3.add(o) as *mut v128, f32x4_add(c3, v_zero));
            o += 4;
        }
        while o < width {
            let b0 = *bias.add(o);
            let (mut c0, mut c1, mut c2, mut c3) = (b0, b0, b0, b0);
            let mut wp = w.add(o);
            for i in 0..width {
                let wv = *wp;
                c0 += *x0.add(i) * wv;
                c1 += *x1.add(i) * wv;
                c2 += *x2.add(i) * wv;
                c3 += *x3.add(i) * wv;
                wp = wp.add(width);
            }
            *y0.add(o) = c0 + 0.0;
            *y1.add(o) = c1 + 0.0;
            *y2.add(o) = c2 + 0.0;
            *y3.add(o) = c3 + 0.0;
            o += 1;
        }
        bi += 4;
    }
    while bi < batch {
        let xr = x.add(bi * width);
        let yr = y.add(bi * width);
        let mut o = 0usize;
        while o + 4 <= width {
            let mut c0 = v128_load(bias.add(o) as *const v128);
            let mut wp = w.add(o);
            for i in 0..width {
                c0 = f32x4_add(
                    c0,
                    f32x4_mul(
                        v128_load32_splat(xr.add(i) as *const u32),
                        v128_load(wp as *const v128),
                    ),
                );
                wp = wp.add(width);
            }
            v128_store(yr.add(o) as *mut v128, f32x4_add(c0, v_zero));
            o += 4;
        }
        while o < width {
            let mut acc = *bias.add(o);
            let mut wp = w.add(o);
            for i in 0..width {
                acc += *xr.add(i) * *wp;
                wp = wp.add(width);
            }
            *yr.add(o) = acc + 0.0;
            o += 1;
        }
        bi += 1;
    }
}

#[no_mangle]
pub extern "C" fn mlp_forward(
    x: *const f32,
    w: *const f32,
    bias: *const f32,
    scratch_a: *mut f32,
    scratch_b: *mut f32,
    y: *mut f32,
    batch: u32,
    width: u32,
    hidden_layers: u32,
) {
    unsafe {
        let layers = (hidden_layers + 1) as usize;
        let b = batch as usize;
        let width_us = width as usize;
        let ww = width_us * width_us;
        let bw = b * width_us;
        let mut input = x;
        for layer in 0..layers {
            let out = if layer == layers - 1 {
                y
            } else if (layer & 1) == 0 {
                scratch_a
            } else {
                scratch_b
            };
            linear_layer_f32(input, w.add(layer * ww), bias.add(layer * width_us), out, b, width_us);
            if layer < layers - 1 {
                gelu_in_place(out, bw);
            }
            input = out;
        }
    }
}
