#![no_std]

use core::arch::wasm32::*;

#[panic_handler]
fn panic(_info: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

// Track B SIMD128 ml-numeric-kernels Rust kernel — bit-identical across all 6 kernels
// (GEMM f32/i8, Conv f32/i8, Softmax f32/i8).

const GEMM_M: usize = 8;
const GEMM_N: usize = 7;
const GEMM_K: usize = 9;
const CONV_H: usize = 8;
const CONV_W: usize = 8;
const CONV_IN: usize = 3;
const CONV_OUT: usize = 4;
const CONV_K: usize = 3;
const SM_ROWS: usize = 8;
const SM_COLS: usize = 16;

#[inline(always)]
unsafe fn all_finite_f32_vec(p: *const f32, count: usize) -> bool {
    let exp_mask = i32x4_splat(0x7f80_0000);
    let mut bad = i32x4_splat(0);
    let mut i = 0usize;
    while i + 4 <= count {
        let v = v128_load(p.add(i) as *const v128);
        bad = v128_or(bad, i32x4_eq(v128_and(v, exp_mask), exp_mask));
        i += 4;
    }
    if v128_any_true(bad) {
        return false;
    }
    while i < count {
        if ((*p.add(i)).to_bits() & 0x7f80_0000) == 0x7f80_0000 {
            return false;
        }
        i += 1;
    }
    true
}

#[no_mangle]
pub extern "C" fn gemm_f32(a: *const f32, b: *const f32, out: *mut f32) -> i32 {
    unsafe {
        if !all_finite_f32_vec(a, GEMM_M * GEMM_K) || !all_finite_f32_vec(b, GEMM_K * GEMM_N) {
            return 1;
        }
        let b0_lo = v128_load(b.add(0) as *const v128);
        let b0_hi = v128_load(b.add(3) as *const v128);
        let b1_lo = v128_load(b.add(7) as *const v128);
        let b1_hi = v128_load(b.add(10) as *const v128);
        let b2_lo = v128_load(b.add(14) as *const v128);
        let b2_hi = v128_load(b.add(17) as *const v128);
        let b3_lo = v128_load(b.add(21) as *const v128);
        let b3_hi = v128_load(b.add(24) as *const v128);
        let b4_lo = v128_load(b.add(28) as *const v128);
        let b4_hi = v128_load(b.add(31) as *const v128);
        let b5_lo = v128_load(b.add(35) as *const v128);
        let b5_hi = v128_load(b.add(38) as *const v128);
        let b6_lo = v128_load(b.add(42) as *const v128);
        let b6_hi = v128_load(b.add(45) as *const v128);
        let b7_lo = v128_load(b.add(49) as *const v128);
        let b7_hi = v128_load(b.add(52) as *const v128);
        let b8_lo = v128_load(b.add(56) as *const v128);
        let b8_hi = v128_load(b.add(59) as *const v128);
        let v_zero = f32x4_splat(0.0);

        for i in 0..GEMM_M {
            let ar = a.add(i * GEMM_K);
            let a03 = v128_load(ar as *const v128);
            let a47 = v128_load(ar.add(4) as *const v128);
            let a8 = v128_load32_splat(ar.add(8) as *const u32);

            let s0 = i32x4_shuffle::<0, 0, 0, 0>(a03, a03);
            let mut c_lo = f32x4_add(v_zero, f32x4_mul(s0, b0_lo));
            let mut c_hi = f32x4_add(v_zero, f32x4_mul(s0, b0_hi));

            let s1 = i32x4_shuffle::<1, 1, 1, 1>(a03, a03);
            c_lo = f32x4_add(c_lo, f32x4_mul(s1, b1_lo));
            c_hi = f32x4_add(c_hi, f32x4_mul(s1, b1_hi));

            let s2 = i32x4_shuffle::<2, 2, 2, 2>(a03, a03);
            c_lo = f32x4_add(c_lo, f32x4_mul(s2, b2_lo));
            c_hi = f32x4_add(c_hi, f32x4_mul(s2, b2_hi));

            let s3 = i32x4_shuffle::<3, 3, 3, 3>(a03, a03);
            c_lo = f32x4_add(c_lo, f32x4_mul(s3, b3_lo));
            c_hi = f32x4_add(c_hi, f32x4_mul(s3, b3_hi));

            let s4 = i32x4_shuffle::<0, 0, 0, 0>(a47, a47);
            c_lo = f32x4_add(c_lo, f32x4_mul(s4, b4_lo));
            c_hi = f32x4_add(c_hi, f32x4_mul(s4, b4_hi));

            let s5 = i32x4_shuffle::<1, 1, 1, 1>(a47, a47);
            c_lo = f32x4_add(c_lo, f32x4_mul(s5, b5_lo));
            c_hi = f32x4_add(c_hi, f32x4_mul(s5, b5_hi));

            let s6 = i32x4_shuffle::<2, 2, 2, 2>(a47, a47);
            c_lo = f32x4_add(c_lo, f32x4_mul(s6, b6_lo));
            c_hi = f32x4_add(c_hi, f32x4_mul(s6, b6_hi));

            let s7 = i32x4_shuffle::<3, 3, 3, 3>(a47, a47);
            c_lo = f32x4_add(c_lo, f32x4_mul(s7, b7_lo));
            c_hi = f32x4_add(c_hi, f32x4_mul(s7, b7_hi));

            c_lo = f32x4_add(c_lo, f32x4_mul(a8, b8_lo));
            c_hi = f32x4_add(c_hi, f32x4_mul(a8, b8_hi));

            v128_store(out.add(i * GEMM_N) as *mut v128, f32x4_add(c_lo, v_zero));
            v128_store(out.add(i * GEMM_N + 3) as *mut v128, f32x4_add(c_hi, v_zero));
        }
        0
    }
}

#[no_mangle]
pub extern "C" fn gemm_i8(a: *const i8, b: *const i8, out: *mut i32) {
    unsafe {
        macro_rules! load_b_row {
            ($k:expr) => {
                i16x8_extend_low_i8x16(i32x4_shuffle::<0, 4, 0, 0>(
                    v128_load32_zero(b.add($k * 7) as *const u32),
                    v128_load32_zero(b.add($k * 7 + 3) as *const u32),
                ))
            };
        }
        let b0 = load_b_row!(0);
        let b1 = load_b_row!(1);
        let b2 = load_b_row!(2);
        let b3 = load_b_row!(3);
        let b4 = load_b_row!(4);
        let b5 = load_b_row!(5);
        let b6 = load_b_row!(6);
        let b7 = load_b_row!(7);
        let b8 = load_b_row!(8);

        for i in 0..GEMM_M {
            let ar = a.add(i * GEMM_K);
            let a07 = i16x8_extend_low_i8x16(v128_load64_zero(ar as *const u64));
            let s0 = i16x8_shuffle::<0, 0, 0, 0, 0, 0, 0, 0>(a07, a07);
            let mut c_lo = i32x4_extmul_low_i16x8(s0, b0);
            let mut c_hi = i32x4_extmul_high_i16x8(s0, b0);
            macro_rules! step_gi8 {
                ($idx:expr, $bm:expr) => {{
                    let sk = i16x8_shuffle::<$idx, $idx, $idx, $idx, $idx, $idx, $idx, $idx>(a07, a07);
                    c_lo = i32x4_add(c_lo, i32x4_extmul_low_i16x8(sk, $bm));
                    c_hi = i32x4_add(c_hi, i32x4_extmul_high_i16x8(sk, $bm));
                }};
            }
            step_gi8!(1, b1);
            step_gi8!(2, b2);
            step_gi8!(3, b3);
            step_gi8!(4, b4);
            step_gi8!(5, b5);
            step_gi8!(6, b6);
            step_gi8!(7, b7);
            let s8 = i16x8_splat(*ar.add(8) as i16);
            c_lo = i32x4_add(c_lo, i32x4_extmul_low_i16x8(s8, b8));
            c_hi = i32x4_add(c_hi, i32x4_extmul_high_i16x8(s8, b8));
            v128_store(out.add(i * GEMM_N) as *mut v128, c_lo);
            v128_store(out.add(i * GEMM_N + 3) as *mut v128, c_hi);
        }
    }
}

#[no_mangle]
pub extern "C" fn conv_f32(input: *const f32, weights: *const f32, out: *mut f32) -> i32 {
    unsafe {
        if !all_finite_f32_vec(input, CONV_H * CONV_W * CONV_IN)
            || !all_finite_f32_vec(weights, CONV_K * CONV_K * CONV_IN * CONV_OUT)
        {
            return 1;
        }
        let v_zero = f32x4_splat(0.0);
        for y in 0..CONV_H {
            let ky0 = if y == 0 { 1 } else { 0 };
            let ky1 = if y == CONV_H - 1 { 2 } else { 3 };
            let (mut a0, mut a1, mut a2, mut a3) = (v_zero, v_zero, v_zero, v_zero);
            let (mut a4, mut a5, mut a6, mut a7) = (v_zero, v_zero, v_zero, v_zero);

            for ky in ky0..ky1 {
                let in_row = input.add((y + ky - 1) * (CONV_W * CONV_IN));
                let w_ky = weights.add(ky * 36);
                for c in 0..3 {
                    let wv = v128_load(w_ky.add(c * 4) as *const v128);
                    a1 = f32x4_add(a1, f32x4_mul(v128_load32_splat(in_row.add(c) as *const u32), wv));
                    a2 = f32x4_add(a2, f32x4_mul(v128_load32_splat(in_row.add(3 + c) as *const u32), wv));
                    a3 = f32x4_add(a3, f32x4_mul(v128_load32_splat(in_row.add(6 + c) as *const u32), wv));
                    a4 = f32x4_add(a4, f32x4_mul(v128_load32_splat(in_row.add(9 + c) as *const u32), wv));
                    a5 = f32x4_add(a5, f32x4_mul(v128_load32_splat(in_row.add(12 + c) as *const u32), wv));
                    a6 = f32x4_add(a6, f32x4_mul(v128_load32_splat(in_row.add(15 + c) as *const u32), wv));
                    a7 = f32x4_add(a7, f32x4_mul(v128_load32_splat(in_row.add(18 + c) as *const u32), wv));
                }
                for c in 0..3 {
                    let wv = v128_load(w_ky.add(12 + c * 4) as *const v128);
                    a0 = f32x4_add(a0, f32x4_mul(v128_load32_splat(in_row.add(c) as *const u32), wv));
                    a1 = f32x4_add(a1, f32x4_mul(v128_load32_splat(in_row.add(3 + c) as *const u32), wv));
                    a2 = f32x4_add(a2, f32x4_mul(v128_load32_splat(in_row.add(6 + c) as *const u32), wv));
                    a3 = f32x4_add(a3, f32x4_mul(v128_load32_splat(in_row.add(9 + c) as *const u32), wv));
                    a4 = f32x4_add(a4, f32x4_mul(v128_load32_splat(in_row.add(12 + c) as *const u32), wv));
                    a5 = f32x4_add(a5, f32x4_mul(v128_load32_splat(in_row.add(15 + c) as *const u32), wv));
                    a6 = f32x4_add(a6, f32x4_mul(v128_load32_splat(in_row.add(18 + c) as *const u32), wv));
                    a7 = f32x4_add(a7, f32x4_mul(v128_load32_splat(in_row.add(21 + c) as *const u32), wv));
                }
                for c in 0..3 {
                    let wv = v128_load(w_ky.add(24 + c * 4) as *const v128);
                    a0 = f32x4_add(a0, f32x4_mul(v128_load32_splat(in_row.add(3 + c) as *const u32), wv));
                    a1 = f32x4_add(a1, f32x4_mul(v128_load32_splat(in_row.add(6 + c) as *const u32), wv));
                    a2 = f32x4_add(a2, f32x4_mul(v128_load32_splat(in_row.add(9 + c) as *const u32), wv));
                    a3 = f32x4_add(a3, f32x4_mul(v128_load32_splat(in_row.add(12 + c) as *const u32), wv));
                    a4 = f32x4_add(a4, f32x4_mul(v128_load32_splat(in_row.add(15 + c) as *const u32), wv));
                    a5 = f32x4_add(a5, f32x4_mul(v128_load32_splat(in_row.add(18 + c) as *const u32), wv));
                    a6 = f32x4_add(a6, f32x4_mul(v128_load32_splat(in_row.add(21 + c) as *const u32), wv));
                }
            }

            let orow = out.add(y * (CONV_W * CONV_OUT));
            v128_store(orow.add(0) as *mut v128, f32x4_add(a0, v_zero));
            v128_store(orow.add(4) as *mut v128, f32x4_add(a1, v_zero));
            v128_store(orow.add(8) as *mut v128, f32x4_add(a2, v_zero));
            v128_store(orow.add(12) as *mut v128, f32x4_add(a3, v_zero));
            v128_store(orow.add(16) as *mut v128, f32x4_add(a4, v_zero));
            v128_store(orow.add(20) as *mut v128, f32x4_add(a5, v_zero));
            v128_store(orow.add(24) as *mut v128, f32x4_add(a6, v_zero));
            v128_store(orow.add(28) as *mut v128, f32x4_add(a7, v_zero));
        }
        0
    }
}

#[no_mangle]
pub extern "C" fn conv_i8(input: *const i8, weights: *const i8, out: *mut i32) {
    unsafe {
        let v_zero = i32x4_splat(0);
        for y in 0..CONV_H {
            let ky0 = if y == 0 { 1 } else { 0 };
            let ky1 = if y == CONV_H - 1 { 2 } else { 3 };
            let (mut a0, mut a1, mut a2, mut a3) = (v_zero, v_zero, v_zero, v_zero);
            let (mut a4, mut a5, mut a6, mut a7) = (v_zero, v_zero, v_zero, v_zero);

            for ky in ky0..ky1 {
                let in_row = input.add((y + ky - 1) * (CONV_W * CONV_IN));
                let w_ky = weights.add(ky * 36);
                macro_rules! acc_i8 {
                    ($acc:ident, $ix:expr, $w01:expr, $w2:expr) => {{
                        $acc = i32x4_add($acc, i32x4_extmul_low_i16x8(i16x8_splat(*in_row.add($ix * 3) as i16), $w01));
                        $acc = i32x4_add($acc, i32x4_extmul_high_i16x8(i16x8_splat(*in_row.add($ix * 3 + 1) as i16), $w01));
                        $acc = i32x4_add($acc, i32x4_extmul_low_i16x8(i16x8_splat(*in_row.add($ix * 3 + 2) as i16), $w2));
                    }};
                }
                {
                    let w01 = i16x8_extend_low_i8x16(v128_load64_zero(w_ky as *const u64));
                    let w2 = i16x8_extend_low_i8x16(v128_load32_zero(w_ky.add(8) as *const u32));
                    acc_i8!(a1, 0, w01, w2); acc_i8!(a2, 1, w01, w2); acc_i8!(a3, 2, w01, w2);
                    acc_i8!(a4, 3, w01, w2); acc_i8!(a5, 4, w01, w2); acc_i8!(a6, 5, w01, w2);
                    acc_i8!(a7, 6, w01, w2);
                }
                {
                    let w01 = i16x8_extend_low_i8x16(v128_load64_zero(w_ky.add(12) as *const u64));
                    let w2 = i16x8_extend_low_i8x16(v128_load32_zero(w_ky.add(20) as *const u32));
                    acc_i8!(a0, 0, w01, w2); acc_i8!(a1, 1, w01, w2); acc_i8!(a2, 2, w01, w2);
                    acc_i8!(a3, 3, w01, w2); acc_i8!(a4, 4, w01, w2); acc_i8!(a5, 5, w01, w2);
                    acc_i8!(a6, 6, w01, w2); acc_i8!(a7, 7, w01, w2);
                }
                {
                    let w01 = i16x8_extend_low_i8x16(v128_load64_zero(w_ky.add(24) as *const u64));
                    let w2 = i16x8_extend_low_i8x16(v128_load32_zero(w_ky.add(32) as *const u32));
                    acc_i8!(a0, 1, w01, w2); acc_i8!(a1, 2, w01, w2); acc_i8!(a2, 3, w01, w2);
                    acc_i8!(a3, 4, w01, w2); acc_i8!(a4, 5, w01, w2); acc_i8!(a5, 6, w01, w2);
                    acc_i8!(a6, 7, w01, w2);
                }
            }
            let orow = out.add(y * (CONV_W * CONV_OUT));
            v128_store(orow.add(0) as *mut v128, a0);
            v128_store(orow.add(4) as *mut v128, a1);
            v128_store(orow.add(8) as *mut v128, a2);
            v128_store(orow.add(12) as *mut v128, a3);
            v128_store(orow.add(16) as *mut v128, a4);
            v128_store(orow.add(20) as *mut v128, a5);
            v128_store(orow.add(24) as *mut v128, a6);
            v128_store(orow.add(28) as *mut v128, a7);
        }
    }
}

#[no_mangle]
pub extern "C" fn softmax_f32(input: *const f32, out: *mut f32) -> i32 {
    unsafe {
        if !all_finite_f32_vec(input, SM_ROWS * SM_COLS) {
            return 1;
        }
        let v_m8 = f32x4_splat(-8.0);
        let v_zero = f32x4_splat(0.0);
        let v_one = f32x4_splat(1.0);
        let v_inv256 = f32x4_splat(1.0 / 256.0);

        for r in 0..SM_ROWS {
            let inp = input.add(r * SM_COLS);
            let o = out.add(r * SM_COLS);
            let v0 = v128_load(inp.add(0) as *const v128);
            let v1 = v128_load(inp.add(4) as *const v128);
            let v2 = v128_load(inp.add(8) as *const v128);
            let v3 = v128_load(inp.add(12) as *const v128);

            let mut m = f32x4_pmax(f32x4_pmax(v0, v1), f32x4_pmax(v2, v3));
            m = f32x4_pmax(m, i32x4_shuffle::<2, 3, 0, 1>(m, m));
            m = f32x4_pmax(m, i32x4_shuffle::<1, 0, 3, 2>(m, m));

            let mut y0 = f32x4_add(v_one, f32x4_mul(f32x4_pmin(f32x4_pmax(f32x4_sub(v0, m), v_m8), v_zero), v_inv256));
            let mut y1 = f32x4_add(v_one, f32x4_mul(f32x4_pmin(f32x4_pmax(f32x4_sub(v1, m), v_m8), v_zero), v_inv256));
            let mut y2 = f32x4_add(v_one, f32x4_mul(f32x4_pmin(f32x4_pmax(f32x4_sub(v2, m), v_m8), v_zero), v_inv256));
            let mut y3 = f32x4_add(v_one, f32x4_mul(f32x4_pmin(f32x4_pmax(f32x4_sub(v3, m), v_m8), v_zero), v_inv256));

            for _ in 0..8 {
                y0 = f32x4_mul(y0, y0);
                y1 = f32x4_mul(y1, y1);
                y2 = f32x4_mul(y2, y2);
                y3 = f32x4_mul(y3, y3);
            }

            let mut sum = 0.0f32;
            sum += f32x4_extract_lane::<0>(y0);
            sum += f32x4_extract_lane::<1>(y0);
            sum += f32x4_extract_lane::<2>(y0);
            sum += f32x4_extract_lane::<3>(y0);
            sum += f32x4_extract_lane::<0>(y1);
            sum += f32x4_extract_lane::<1>(y1);
            sum += f32x4_extract_lane::<2>(y1);
            sum += f32x4_extract_lane::<3>(y1);
            sum += f32x4_extract_lane::<0>(y2);
            sum += f32x4_extract_lane::<1>(y2);
            sum += f32x4_extract_lane::<2>(y2);
            sum += f32x4_extract_lane::<3>(y2);
            sum += f32x4_extract_lane::<0>(y3);
            sum += f32x4_extract_lane::<1>(y3);
            sum += f32x4_extract_lane::<2>(y3);
            sum += f32x4_extract_lane::<3>(y3);

            let vsum = f32x4_splat(sum);
            v128_store(o.add(0) as *mut v128, f32x4_add(f32x4_div(y0, vsum), v_zero));
            v128_store(o.add(4) as *mut v128, f32x4_add(f32x4_div(y1, vsum), v_zero));
            v128_store(o.add(8) as *mut v128, f32x4_add(f32x4_div(y2, vsum), v_zero));
            v128_store(o.add(12) as *mut v128, f32x4_add(f32x4_div(y3, vsum), v_zero));
        }
        0
    }
}

#[no_mangle]
pub extern "C" fn softmax_i8(input: *const i8, out: *mut u8) {
    unsafe {
        let v_zero = i8x16_splat(0);
        let v_eight = i8x16_splat(8);
        let v_lut_lo = i8x16(0, 94, 35, 13, 5, 2, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0);
        let v_256 = i16x8_splat(256);
        let v_255 = i32x4_splat(255);

        for r in 0..SM_ROWS {
            let inp = input.add(r * SM_COLS);
            let o = out.add(r * SM_COLS);

            let row = v128_load(inp as *const v128);
            let mut m = i8x16_max(row, i8x16_shuffle::<8,9,10,11,12,13,14,15,0,1,2,3,4,5,6,7>(row, row));
            m = i8x16_max(m, i8x16_shuffle::<4,5,6,7,0,1,2,3,12,13,14,15,8,9,10,11>(m, m));
            m = i8x16_max(m, i8x16_shuffle::<2,3,0,1,6,7,4,5,10,11,8,9,14,15,12,13>(m, m));
            m = i8x16_max(m, i8x16_shuffle::<1,0,3,2,5,4,7,6,9,8,11,10,13,12,15,14>(m, m));

            let max_index = (i8x16_bitmask(i8x16_eq(row, m)) as u32).trailing_zeros() as usize;

            let d = u8x16_min(i8x16_sub(m, row), v_eight);
            let w_lo_b = i8x16_swizzle(v_lut_lo, d);
            let is_z = i8x16_eq(d, v_zero);

            let w_lo = i16x8_add(
                u16x8_extend_low_u8x16(w_lo_b),
                v128_and(i16x8_extend_low_i8x16(is_z), v_256),
            );
            let w_hi = i16x8_add(
                u16x8_extend_high_u8x16(w_lo_b),
                v128_and(i16x8_extend_high_i8x16(is_z), v_256),
            );

            let w_sum4 = i32x4_extadd_pairwise_i16x8(i16x8_add(w_lo, w_hi));
            let sum = i32x4_extract_lane::<0>(w_sum4)
                + i32x4_extract_lane::<1>(w_sum4)
                + i32x4_extract_lane::<2>(w_sum4)
                + i32x4_extract_lane::<3>(w_sum4);

            let v_half = i32x4_splat(sum >> 1);
            let v_fsum = f32x4_splat(sum as f32);

            let q0 = u32x4_trunc_sat_f32x4(f32x4_div(
                f32x4_convert_i32x4(i32x4_add(i32x4_mul(u32x4_extend_low_u16x8(w_lo), v_255), v_half)),
                v_fsum,
            ));
            let q1 = u32x4_trunc_sat_f32x4(f32x4_div(
                f32x4_convert_i32x4(i32x4_add(i32x4_mul(u32x4_extend_high_u16x8(w_lo), v_255), v_half)),
                v_fsum,
            ));
            let q2 = u32x4_trunc_sat_f32x4(f32x4_div(
                f32x4_convert_i32x4(i32x4_add(i32x4_mul(u32x4_extend_low_u16x8(w_hi), v_255), v_half)),
                v_fsum,
            ));
            let q3 = u32x4_trunc_sat_f32x4(f32x4_div(
                f32x4_convert_i32x4(i32x4_add(i32x4_mul(u32x4_extend_high_u16x8(w_hi), v_255), v_half)),
                v_fsum,
            ));

            let qsum = i32x4_add(i32x4_add(q0, q1), i32x4_add(q2, q3));
            let quantized = i32x4_extract_lane::<0>(qsum)
                + i32x4_extract_lane::<1>(qsum)
                + i32x4_extract_lane::<2>(qsum)
                + i32x4_extract_lane::<3>(qsum);

            let q_u8 = u8x16_narrow_i16x8(u16x8_narrow_i32x4(q0, q1), u16x8_narrow_i32x4(q2, q3));
            v128_store(o as *mut v128, q_u8);
            *o.add(max_index) = (*o.add(max_index) as i32 + 255 - quantized) as u8;
        }
    }
}
