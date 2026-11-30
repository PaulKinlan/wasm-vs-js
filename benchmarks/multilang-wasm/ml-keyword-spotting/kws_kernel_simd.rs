#![no_std]
#![allow(static_mut_refs)]

use core::arch::wasm32::*;

mod constants;
use constants::*;

#[panic_handler]
fn panic(_info: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

// Track B SIMD128 ml-keyword-spotting-v1 Rust kernel — bit-identical to Track A & JS oracle.
// - Rolling zero-padded 58x16 context window eliminates modulo & bounds checks in Conv0.
// - 5-column register-blocked Conv0 with packed i16x8 weights via i32x4.dot_i16x8_s.
// - Depthwise 3x3 with sliding 3-row register window + i16x8_extmul_i8x16 + 2-tap i16x8
//   accumulation; Pointwise 1x1 processing 2 pixels per v128 load via i32x4.dot_i16x8_s.
// - Branchless i32x4-abs + unsigned i64x2 shift requantization across 8 channels.
// - Hoisted SIMD i16x8 global average pooling + SIMD FFT/window/band-sum.

const HOP_SAMPLES: usize = 320;
const WINDOW_SAMPLES: usize = 480;
const FFT_SIZE: usize = 512;
const HOPS: usize = 300;
const FEATURES: usize = 10;
const CHANNELS: usize = 8;
const CLASSES: usize = 12;
const ROWS: usize = 25;
const COLUMNS: usize = 5;
const ELEMENTS: usize = ROWS * COLUMNS;

const PCM_OFFSET: usize = 1048576;
const FEATURES_OFFSET: usize = 4194304;
const SCORES_OFFSET: usize = 5242880;
const RESULTS_OFFSET: usize = 6291456;

#[repr(align(16))]
struct AlignedI32<const N: usize>([i32; N]);
#[repr(align(16))]
struct AlignedI8<const N: usize>([i8; N]);

static mut RE_BUF: AlignedI32<FFT_SIZE> = AlignedI32([0; FFT_SIZE]);
static mut IM_BUF: AlignedI32<FFT_SIZE> = AlignedI32([0; FFT_SIZE]);
static mut BANDS: AlignedI32<16> = AlignedI32([0; 16]);
static mut PAD_CTX: AlignedI8<{ 58 * 16 }> = AlignedI8([0; 58 * 16]);
static mut ACT_A: AlignedI8<{ ELEMENTS * CHANNELS + 16 }> = AlignedI8([0; ELEMENTS * CHANNELS + 16]);
static mut ACT_B: AlignedI8<{ ELEMENTS * CHANNELS + 16 }> = AlignedI8([0; ELEMENTS * CHANNELS + 16]);

static mut CONV0_W_LO: [v128; 20] = [i32x4(0, 0, 0, 0); 20];
static mut CONV0_W_HI: [v128; 20] = [i32x4(0, 0, 0, 0); 20];
static mut DW_W_PACKED: [[v128; 9]; 4] = [[i32x4(0, 0, 0, 0); 9]; 4];
static mut PW_W_LO: [[v128; 4]; 4] = [[i32x4(0, 0, 0, 0); 4]; 4];
static mut PW_W_HI: [[v128; 4]; 4] = [[i32x4(0, 0, 0, 0); 4]; 4];
static mut TW_RE_STAGE: AlignedI32<512> = AlignedI32([0; 512]);
static mut TW_IM_STAGE: AlignedI32<512> = AlignedI32([0; 512]);
static mut BITREV_I: [u16; 256] = [0; 256];
static mut BITREV_J: [u16; 256] = [0; 256];
static mut BITREV_COUNT: usize = 0;

#[inline(always)]
fn clamp_i8_scalar(x: i64) -> i32 {
    if x < -128 { -128 } else if x > 127 { 127 } else { x as i32 }
}

#[inline(always)]
fn round_div_i64(value: i64, divisor: i64) -> i64 {
    if value >= 0 { (value + divisor / 2) / divisor } else { -((-value + divisor / 2) / divisor) }
}

#[inline(always)]
fn ilog2_u32(x: u32) -> i32 {
    if x <= 1 { 0 } else { 31 - x.leading_zeros() as i32 }
}

#[inline(always)]
unsafe fn requantize8_relu(acc_lo: v128, acc_hi: v128, v_mult: v128) -> v128 {
    let v_zero = i32x4_splat(0);
    let v_half = i64x2_splat(8388608);
    let al = i32x4_max(acc_lo, v_zero);
    let ah = i32x4_max(acc_hi, v_zero);
    let p0 = u64x2_shr(i64x2_add(i64x2_extmul_low_i32x4(al, v_mult), v_half), 24);
    let p1 = u64x2_shr(i64x2_add(i64x2_extmul_high_i32x4(al, v_mult), v_half), 24);
    let p2 = u64x2_shr(i64x2_add(i64x2_extmul_low_i32x4(ah, v_mult), v_half), 24);
    let p3 = u64x2_shr(i64x2_add(i64x2_extmul_high_i32x4(ah, v_mult), v_half), 24);
    let q16 = i16x8_narrow_i32x4(
        i32x4_shuffle::<0, 2, 4, 6>(p0, p1),
        i32x4_shuffle::<0, 2, 4, 6>(p2, p3),
    );
    i8x16_narrow_i16x8(q16, q16)
}

#[inline(always)]
unsafe fn requantize8_signed(acc_lo: v128, acc_hi: v128, v_mult: v128) -> v128 {
    let v_half = i64x2_splat(8388608);
    let s_lo = i32x4_shr(acc_lo, 31);
    let s_hi = i32x4_shr(acc_hi, 31);
    let a_lo = i32x4_abs(acc_lo);
    let a_hi = i32x4_abs(acc_hi);
    let p0 = u64x2_shr(i64x2_add(i64x2_extmul_low_i32x4(a_lo, v_mult), v_half), 24);
    let p1 = u64x2_shr(i64x2_add(i64x2_extmul_high_i32x4(a_lo, v_mult), v_half), 24);
    let p2 = u64x2_shr(i64x2_add(i64x2_extmul_low_i32x4(a_hi, v_mult), v_half), 24);
    let p3 = u64x2_shr(i64x2_add(i64x2_extmul_high_i32x4(a_hi, v_mult), v_half), 24);
    let q_lo = i32x4_sub(v128_xor(i32x4_shuffle::<0, 2, 4, 6>(p0, p1), s_lo), s_lo);
    let q_hi = i32x4_sub(v128_xor(i32x4_shuffle::<0, 2, 4, 6>(p2, p3), s_hi), s_hi);
    let q16 = i16x8_narrow_i32x4(q_lo, q_hi);
    i8x16_narrow_i16x8(q16, q16)
}

unsafe fn init_tables() {
    let mut cnt = 0usize;
    for i in 0..FFT_SIZE as u32 {
        let mut x = i;
        let mut r = 0u32;
        for _ in 0..9 {
            r = (r << 1) | (x & 1);
            x >>= 1;
        }
        if r > i {
            BITREV_I[cnt] = i as u16;
            BITREV_J[cnt] = r as u16;
            cnt += 1;
        }
    }
    BITREV_COUNT = cnt;

    let mut half = 4usize;
    while half <= 256 {
        let step = 256 / half;
        for o in 0..half {
            TW_RE_STAGE.0[half + o] = KWS_TWIDDLE_REAL_Q15[o * step];
            TW_IM_STAGE.0[half + o] = KWS_TWIDDLE_IMAG_Q15[o * step];
        }
        half <<= 1;
    }

    for p in 0..20 {
        let t0 = p * 2;
        let t1 = t0 + 1;
        CONV0_W_LO[p] = i16x8(
            KWS_CONV0_WEIGHTS[0 * 40 + t0] as i16, KWS_CONV0_WEIGHTS[0 * 40 + t1] as i16,
            KWS_CONV0_WEIGHTS[1 * 40 + t0] as i16, KWS_CONV0_WEIGHTS[1 * 40 + t1] as i16,
            KWS_CONV0_WEIGHTS[2 * 40 + t0] as i16, KWS_CONV0_WEIGHTS[2 * 40 + t1] as i16,
            KWS_CONV0_WEIGHTS[3 * 40 + t0] as i16, KWS_CONV0_WEIGHTS[3 * 40 + t1] as i16,
        );
        CONV0_W_HI[p] = i16x8(
            KWS_CONV0_WEIGHTS[4 * 40 + t0] as i16, KWS_CONV0_WEIGHTS[4 * 40 + t1] as i16,
            KWS_CONV0_WEIGHTS[5 * 40 + t0] as i16, KWS_CONV0_WEIGHTS[5 * 40 + t1] as i16,
            KWS_CONV0_WEIGHTS[6 * 40 + t0] as i16, KWS_CONV0_WEIGHTS[6 * 40 + t1] as i16,
            KWS_CONV0_WEIGHTS[7 * 40 + t0] as i16, KWS_CONV0_WEIGHTS[7 * 40 + t1] as i16,
        );
    }

    let dw_src = [&KWS_DW0_WEIGHTS, &KWS_DW1_WEIGHTS, &KWS_DW2_WEIGHTS, &KWS_DW3_WEIGHTS];
    let pw_src = [&KWS_PW0_WEIGHTS, &KWS_PW1_WEIGHTS, &KWS_PW2_WEIGHTS, &KWS_PW3_WEIGHTS];
    for b in 0..4 {
        let dw = dw_src[b];
        for t in 0..9 {
            DW_W_PACKED[b][t] = i8x16(
                dw[0*9+t], dw[1*9+t], dw[2*9+t], dw[3*9+t], dw[4*9+t], dw[5*9+t], dw[6*9+t], dw[7*9+t],
                dw[0*9+t], dw[1*9+t], dw[2*9+t], dw[3*9+t], dw[4*9+t], dw[5*9+t], dw[6*9+t], dw[7*9+t],
            );
        }
        let pw = pw_src[b];
        for p in 0..4 {
            let ic0 = p * 2;
            let ic1 = ic0 + 1;
            PW_W_LO[b][p] = i16x8(
                pw[0*8+ic0] as i16, pw[0*8+ic1] as i16, pw[1*8+ic0] as i16, pw[1*8+ic1] as i16,
                pw[2*8+ic0] as i16, pw[2*8+ic1] as i16, pw[3*8+ic0] as i16, pw[3*8+ic1] as i16,
            );
            PW_W_HI[b][p] = i16x8(
                pw[4*8+ic0] as i16, pw[4*8+ic1] as i16, pw[5*8+ic0] as i16, pw[5*8+ic1] as i16,
                pw[6*8+ic0] as i16, pw[6*8+ic1] as i16, pw[7*8+ic0] as i16, pw[7*8+ic1] as i16,
            );
        }
    }
}

#[inline(never)]
unsafe fn dw_block(src: *const i8, dst: *mut i8, w: *const v128, bias: *const i32, mult: i32) {
    let dw_b_lo = v128_load(bias as *const v128);
    let dw_b_hi = v128_load(bias.add(4) as *const v128);
    let dw_m = i32x4_splat(mult);
    let w0 = *w.add(0); let w1 = *w.add(1); let w2 = *w.add(2);
    let w3 = *w.add(3); let w4 = *w.add(4); let w5 = *w.add(5);
    let w6 = *w.add(6); let w7 = *w.add(7); let w8 = *w.add(8);
    let v_zero = i8x16_splat(0);

    let (mut p01, mut p23, mut p4z) = (v_zero, v_zero, v_zero);
    let mut c01 = v128_load(src as *const v128);
    let mut c23 = v128_load(src.add(16) as *const v128);
    let mut c4z = v128_load64_zero(src.add(32) as *const u64);

    macro_rules! add16 {
        ($lo:ident, $hi:ident, $v:expr) => {{
            $lo = i32x4_add($lo, i32x4_extend_low_i16x8($v));
            $hi = i32x4_add($hi, i32x4_extend_high_i16x8($v));
        }};
    }

    for row in 0..ROWS {
        let (n01, n23, n4z) = if row + 1 < ROWS {
            let nr = src.add((row + 1) * 40);
            (
                v128_load(nr as *const v128),
                v128_load(nr.add(16) as *const v128),
                v128_load64_zero(nr.add(32) as *const u64),
            )
        } else {
            (v_zero, v_zero, v_zero)
        };

        let out_row = dst.add(row * 40);
        // col 0
        let r0 = {
            let s0 = i16x8_add(i16x8_extmul_low_i8x16(p01, w1), i16x8_extmul_high_i8x16(p01, w2));
            let s1 = i16x8_add(i16x8_extmul_low_i8x16(c01, w4), i16x8_extmul_high_i8x16(c01, w5));
            let s2 = i16x8_add(i16x8_extmul_low_i8x16(n01, w7), i16x8_extmul_high_i8x16(n01, w8));
            let (mut lo, mut hi) = (dw_b_lo, dw_b_hi);
            add16!(lo, hi, s0); add16!(lo, hi, s1); add16!(lo, hi, s2);
            requantize8_signed(lo, hi, dw_m)
        };
        // col 1
        let r1 = {
            let s0 = i16x8_add(i16x8_extmul_low_i8x16(p01, w0), i16x8_extmul_high_i8x16(p01, w1));
            let s1 = i16x8_add(i16x8_extmul_low_i8x16(p23, w2), i16x8_extmul_low_i8x16(c01, w3));
            let s2 = i16x8_add(i16x8_extmul_high_i8x16(c01, w4), i16x8_extmul_low_i8x16(c23, w5));
            let s3 = i16x8_add(i16x8_extmul_low_i8x16(n01, w6), i16x8_extmul_high_i8x16(n01, w7));
            let s4 = i16x8_extmul_low_i8x16(n23, w8);
            let (mut lo, mut hi) = (dw_b_lo, dw_b_hi);
            add16!(lo, hi, s0); add16!(lo, hi, s1); add16!(lo, hi, s2); add16!(lo, hi, s3); add16!(lo, hi, s4);
            requantize8_signed(lo, hi, dw_m)
        };
        // col 2
        let r2 = {
            let s0 = i16x8_add(i16x8_extmul_high_i8x16(p01, w0), i16x8_extmul_low_i8x16(p23, w1));
            let s1 = i16x8_add(i16x8_extmul_high_i8x16(p23, w2), i16x8_extmul_high_i8x16(c01, w3));
            let s2 = i16x8_add(i16x8_extmul_low_i8x16(c23, w4), i16x8_extmul_high_i8x16(c23, w5));
            let s3 = i16x8_add(i16x8_extmul_high_i8x16(n01, w6), i16x8_extmul_low_i8x16(n23, w7));
            let s4 = i16x8_extmul_high_i8x16(n23, w8);
            let (mut lo, mut hi) = (dw_b_lo, dw_b_hi);
            add16!(lo, hi, s0); add16!(lo, hi, s1); add16!(lo, hi, s2); add16!(lo, hi, s3); add16!(lo, hi, s4);
            requantize8_signed(lo, hi, dw_m)
        };
        // col 3
        let r3 = {
            let s0 = i16x8_add(i16x8_extmul_low_i8x16(p23, w0), i16x8_extmul_high_i8x16(p23, w1));
            let s1 = i16x8_add(i16x8_extmul_low_i8x16(p4z, w2), i16x8_extmul_low_i8x16(c23, w3));
            let s2 = i16x8_add(i16x8_extmul_high_i8x16(c23, w4), i16x8_extmul_low_i8x16(c4z, w5));
            let s3 = i16x8_add(i16x8_extmul_low_i8x16(n23, w6), i16x8_extmul_high_i8x16(n23, w7));
            let s4 = i16x8_extmul_low_i8x16(n4z, w8);
            let (mut lo, mut hi) = (dw_b_lo, dw_b_hi);
            add16!(lo, hi, s0); add16!(lo, hi, s1); add16!(lo, hi, s2); add16!(lo, hi, s3); add16!(lo, hi, s4);
            requantize8_signed(lo, hi, dw_m)
        };
        // col 4
        let r4 = {
            let s0 = i16x8_add(i16x8_extmul_high_i8x16(p23, w0), i16x8_extmul_low_i8x16(p4z, w1));
            let s1 = i16x8_add(i16x8_extmul_high_i8x16(c23, w3), i16x8_extmul_low_i8x16(c4z, w4));
            let s2 = i16x8_add(i16x8_extmul_high_i8x16(n23, w6), i16x8_extmul_low_i8x16(n4z, w7));
            let (mut lo, mut hi) = (dw_b_lo, dw_b_hi);
            add16!(lo, hi, s0); add16!(lo, hi, s1); add16!(lo, hi, s2);
            requantize8_signed(lo, hi, dw_m)
        };
        v128_store(out_row as *mut v128, u64x2_shuffle::<0, 2>(r0, r1));
        v128_store(out_row.add(16) as *mut v128, u64x2_shuffle::<0, 2>(r2, r3));
        v128_store64_lane::<0>(r4, out_row.add(32) as *mut u64);

        p01 = c01; p23 = c23; p4z = c4z;
        c01 = n01; c23 = n23; c4z = n4z;
    }
}

#[inline(never)]
unsafe fn pw_block(src: *const i8, dst: *mut i8, wl: *const v128, wh: *const v128, bias: *const i32, mult: i32) {
    let b_lo = v128_load(bias as *const v128);
    let b_hi = v128_load(bias.add(4) as *const v128);
    let pl0 = *wl.add(0); let pl1 = *wl.add(1); let pl2 = *wl.add(2); let pl3 = *wl.add(3);
    let ph0 = *wh.add(0); let ph1 = *wh.add(1); let ph2 = *wh.add(2); let ph3 = *wh.add(3);
    let v_mult = i32x4_splat(mult);

    let mut el = 0usize;
    while el < 124 {
        let q = v128_load(src.add(el * 8) as *const v128);
        let xa = i16x8_extend_low_i8x16(q);
        let xb = i16x8_extend_high_i8x16(q);

        let al = i32x4_add(
            i32x4_add(b_lo, i32x4_add(
                i32x4_dot_i16x8(i32x4_shuffle::<0,0,0,0>(xa, xa), pl0),
                i32x4_dot_i16x8(i32x4_shuffle::<1,1,1,1>(xa, xa), pl1),
            )),
            i32x4_add(
                i32x4_dot_i16x8(i32x4_shuffle::<2,2,2,2>(xa, xa), pl2),
                i32x4_dot_i16x8(i32x4_shuffle::<3,3,3,3>(xa, xa), pl3),
            ),
        );
        let ah = i32x4_add(
            i32x4_add(b_hi, i32x4_add(
                i32x4_dot_i16x8(i32x4_shuffle::<0,0,0,0>(xa, xa), ph0),
                i32x4_dot_i16x8(i32x4_shuffle::<1,1,1,1>(xa, xa), ph1),
            )),
            i32x4_add(
                i32x4_dot_i16x8(i32x4_shuffle::<2,2,2,2>(xa, xa), ph2),
                i32x4_dot_i16x8(i32x4_shuffle::<3,3,3,3>(xa, xa), ph3),
            ),
        );

        let bl = i32x4_add(
            i32x4_add(b_lo, i32x4_add(
                i32x4_dot_i16x8(i32x4_shuffle::<0,0,0,0>(xb, xb), pl0),
                i32x4_dot_i16x8(i32x4_shuffle::<1,1,1,1>(xb, xb), pl1),
            )),
            i32x4_add(
                i32x4_dot_i16x8(i32x4_shuffle::<2,2,2,2>(xb, xb), pl2),
                i32x4_dot_i16x8(i32x4_shuffle::<3,3,3,3>(xb, xb), pl3),
            ),
        );
        let bh = i32x4_add(
            i32x4_add(b_hi, i32x4_add(
                i32x4_dot_i16x8(i32x4_shuffle::<0,0,0,0>(xb, xb), ph0),
                i32x4_dot_i16x8(i32x4_shuffle::<1,1,1,1>(xb, xb), ph1),
            )),
            i32x4_add(
                i32x4_dot_i16x8(i32x4_shuffle::<2,2,2,2>(xb, xb), ph2),
                i32x4_dot_i16x8(i32x4_shuffle::<3,3,3,3>(xb, xb), ph3),
            ),
        );

        let ra = requantize8_relu(al, ah, v_mult);
        let rb = requantize8_relu(bl, bh, v_mult);
        v128_store(dst.add(el * 8) as *mut v128, u64x2_shuffle::<0, 2>(ra, rb));
        el += 2;
    }
    let xa = i16x8_extend_low_i8x16(v128_load64_zero(src.add(124 * 8) as *const u64));
    let al = i32x4_add(
        i32x4_add(b_lo, i32x4_add(
            i32x4_dot_i16x8(i32x4_shuffle::<0,0,0,0>(xa, xa), pl0),
            i32x4_dot_i16x8(i32x4_shuffle::<1,1,1,1>(xa, xa), pl1),
        )),
        i32x4_add(
            i32x4_dot_i16x8(i32x4_shuffle::<2,2,2,2>(xa, xa), pl2),
            i32x4_dot_i16x8(i32x4_shuffle::<3,3,3,3>(xa, xa), pl3),
        ),
    );
    let ah = i32x4_add(
        i32x4_add(b_hi, i32x4_add(
            i32x4_dot_i16x8(i32x4_shuffle::<0,0,0,0>(xa, xa), ph0),
            i32x4_dot_i16x8(i32x4_shuffle::<1,1,1,1>(xa, xa), ph1),
        )),
        i32x4_add(
            i32x4_dot_i16x8(i32x4_shuffle::<2,2,2,2>(xa, xa), ph2),
            i32x4_dot_i16x8(i32x4_shuffle::<3,3,3,3>(xa, xa), ph3),
        ),
    );
    v128_store64_lane::<0>(requantize8_relu(al, ah, v_mult), dst.add(124 * 8) as *mut u64);
}

#[inline(never)]
unsafe fn feature_for_hop(hop: usize, out: *mut i8) {
    let pcm_base = (PCM_OFFSET as *const i16).add(hop * HOP_SAMPLES);
    let re = RE_BUF.0.as_mut_ptr();
    let im = IM_BUF.0.as_mut_ptr();
    let v_zero = i32x4_splat(0);

    let mut i = 0usize;
    while i < WINDOW_SAMPLES {
        let s = i32x4_extend_low_i16x8(v128_load64_zero(pcm_base.add(i) as *const u64));
        let w = v128_load(KWS_WINDOW_Q15.as_ptr().add(i) as *const v128);
        v128_store(re.add(i) as *mut v128, i32x4_shr(i32x4_mul(s, w), 15));
        v128_store(im.add(i) as *mut v128, v_zero);
        i += 4;
    }
    while i < FFT_SIZE {
        v128_store(re.add(i) as *mut v128, v_zero);
        v128_store(im.add(i) as *mut v128, v_zero);
        i += 4;
    }

    let cnt = BITREV_COUNT;
    for k in 0..cnt {
        let a = *BITREV_I.as_ptr().add(k) as usize;
        let b = *BITREV_J.as_ptr().add(k) as usize;
        let tr = *re.add(a);
        *re.add(a) = *re.add(b);
        *re.add(b) = tr;
    }

    // Stage 1: length=2, half=1
    let v_wr = i32x4_splat(32767);
    let mut start = 0usize;
    while start < FFT_SIZE {
        let v0 = v128_load(re.add(start) as *const v128);
        let v1 = v128_load(re.add(start + 4) as *const v128);
        let ar = i32x4_shuffle::<0, 2, 4, 6>(v0, v1);
        let br = i32x4_shuffle::<1, 3, 5, 7>(v0, v1);
        let tr = i32x4_shr(i32x4_mul(br, v_wr), 15);
        let r_e = i32x4_shr(i32x4_add(ar, tr), 1);
        let r_o = i32x4_shr(i32x4_sub(ar, tr), 1);
        v128_store(re.add(start) as *mut v128, i32x4_shuffle::<0, 4, 1, 5>(r_e, r_o));
        v128_store(re.add(start + 4) as *mut v128, i32x4_shuffle::<2, 6, 3, 7>(r_e, r_o));
        start += 8;
    }

    // Stage 2: length=4, half=2
    let wr0 = KWS_TWIDDLE_REAL_Q15[0] as i64;
    let wi1 = KWS_TWIDDLE_IMAG_Q15[128] as i64;
    start = 0;
    while start < FFT_SIZE {
        let ar0 = *re.add(start);
        let br0 = *re.add(start + 2);
        let tr0 = ((br0 as i64 * wr0) >> 15) as i32;
        *re.add(start) = (ar0 + tr0) >> 1;
        *re.add(start + 2) = (ar0 - tr0) >> 1;

        let ar1 = *re.add(start + 1);
        let br1 = *re.add(start + 3);
        let ti1 = ((br1 as i64 * wi1) >> 15) as i32;
        *re.add(start + 1) = ar1 >> 1;
        *im.add(start + 1) = ti1 >> 1;
        *re.add(start + 3) = ar1 >> 1;
        *im.add(start + 3) = (-ti1) >> 1;
        start += 4;
    }

    // Stages 3..9: half = 4..256
    let mut length = 8usize;
    while length <= FFT_SIZE {
        let half = length >> 1;
        let tw_r = TW_RE_STAGE.0.as_ptr().add(half);
        let tw_i = TW_IM_STAGE.0.as_ptr().add(half);
        let mut s = 0usize;
        while s < FFT_SIZE {
            let ra = re.add(s);
            let ia = im.add(s);
            let rb = ra.add(half);
            let ib = ia.add(half);
            let mut o = 0usize;
            while o < half {
                let br = v128_load(rb.add(o) as *const v128);
                let bi = v128_load(ib.add(o) as *const v128);
                let wr = v128_load(tw_r.add(o) as *const v128);
                let wi = v128_load(tw_i.add(o) as *const v128);

                let tr_lo = i64x2_shr(i64x2_sub(i64x2_extmul_low_i32x4(br, wr), i64x2_extmul_low_i32x4(bi, wi)), 15);
                let tr_hi = i64x2_shr(i64x2_sub(i64x2_extmul_high_i32x4(br, wr), i64x2_extmul_high_i32x4(bi, wi)), 15);
                let ti_lo = i64x2_shr(i64x2_add(i64x2_extmul_low_i32x4(br, wi), i64x2_extmul_low_i32x4(bi, wr)), 15);
                let ti_hi = i64x2_shr(i64x2_add(i64x2_extmul_high_i32x4(br, wi), i64x2_extmul_high_i32x4(bi, wr)), 15);

                let tr = i32x4_shuffle::<0, 2, 4, 6>(tr_lo, tr_hi);
                let ti = i32x4_shuffle::<0, 2, 4, 6>(ti_lo, ti_hi);
                let ar = v128_load(ra.add(o) as *const v128);
                let ai = v128_load(ia.add(o) as *const v128);

                v128_store(ra.add(o) as *mut v128, i32x4_shr(i32x4_add(ar, tr), 1));
                v128_store(ia.add(o) as *mut v128, i32x4_shr(i32x4_add(ai, ti), 1));
                v128_store(rb.add(o) as *mut v128, i32x4_shr(i32x4_sub(ar, tr), 1));
                v128_store(ib.add(o) as *mut v128, i32x4_shr(i32x4_sub(ai, ti), 1));
                o += 4;
            }
            s += length;
        }
        length <<= 1;
    }

    for band in 0..FEATURES {
        let begin = 1 + (band * 256) / FEATURES;
        let end = 1 + ((band + 1) * 256) / FEATURES;
        let mut acc = i32x4_splat(0);
        let mut bin = begin;
        while bin + 4 <= end {
            acc = i32x4_add(
                acc,
                i32x4_add(
                    i32x4_abs(v128_load(re.add(bin) as *const v128)),
                    i32x4_abs(v128_load(im.add(bin) as *const v128)),
                ),
            );
            bin += 4;
        }
        let mut sum: u32 = 1u32
            .wrapping_add(i32x4_extract_lane::<0>(acc) as u32)
            .wrapping_add(i32x4_extract_lane::<1>(acc) as u32)
            .wrapping_add(i32x4_extract_lane::<2>(acc) as u32)
            .wrapping_add(i32x4_extract_lane::<3>(acc) as u32);
        while bin < end {
            let rv = *re.add(bin);
            let iv = *im.add(bin);
            sum = sum.wrapping_add((if rv < 0 { -rv } else { rv } + if iv < 0 { -iv } else { iv }) as u32);
            bin += 1;
        }
        *BANDS.0.as_mut_ptr().add(band) = ilog2_u32(sum);
    }

    let b0 = v128_load(BANDS.0.as_ptr() as *const v128);
    let b1 = v128_load(BANDS.0.as_ptr().add(4) as *const v128);
    let b8 = *BANDS.0.as_ptr().add(8);
    let b9 = *BANDS.0.as_ptr().add(9);
    for coeff in 0..FEATURES {
        let dct = KWS_DCT_Q15.as_ptr().add(coeff * FEATURES);
        let s = i32x4_add(
            i32x4_mul(b0, v128_load(dct as *const v128)),
            i32x4_mul(b1, v128_load(dct.add(4) as *const v128)),
        );
        let sum = i32x4_extract_lane::<0>(s)
            + i32x4_extract_lane::<1>(s)
            + i32x4_extract_lane::<2>(s)
            + i32x4_extract_lane::<3>(s)
            + b8 * *dct.add(8)
            + b9 * *dct.add(9);
        let raw = clamp_i8_scalar((sum >> 13) as i64);
        *out.add(coeff) = *KWS_NORMALIZATION_I8.as_ptr().add((coeff as i32 * 256 + raw + 128) as usize);
    }
}

#[inline(never)]
unsafe fn conv0_layer() {
    let c0_bias_lo = v128_load(KWS_CONV0_BIASES.as_ptr() as *const v128);
    let c0_bias_hi = v128_load(KWS_CONV0_BIASES.as_ptr().add(4) as *const v128);
    let c0_mult = i32x4_splat(KWS_CONV0_MULTIPLIER_Q24 as i32);
    let ctx = PAD_CTX.0.as_ptr();
    let out_base = ACT_A.0.as_mut_ptr();

    for row in 0..ROWS {
        let base_r = row * 2;
        let (mut l0, mut h0) = (c0_bias_lo, c0_bias_hi);
        let (mut l1, mut h1) = (c0_bias_lo, c0_bias_hi);
        let (mut l2, mut h2) = (c0_bias_lo, c0_bias_hi);
        let (mut l3, mut h3) = (c0_bias_lo, c0_bias_hi);
        let (mut l4, mut h4) = (c0_bias_lo, c0_bias_hi);

        for kr in 0..10 {
            let raw = v128_load(ctx.add((base_r + kr) * 16) as *const v128);
            let lo8 = i16x8_extend_low_i8x16(raw);
            let hi8 = i16x8_extend_high_i8x16(raw);
            let p0 = i32x4_shuffle::<0,0,0,0>(lo8, lo8);
            let p1 = i32x4_shuffle::<1,1,1,1>(lo8, lo8);
            let p2 = i32x4_shuffle::<2,2,2,2>(lo8, lo8);
            let p3 = i32x4_shuffle::<3,3,3,3>(lo8, lo8);
            let p4 = i32x4_shuffle::<0,0,0,0>(hi8, hi8);
            let p5 = i32x4_shuffle::<1,1,1,1>(hi8, hi8);

            let wl0 = *CONV0_W_LO.as_ptr().add(kr * 2);
            let wh0 = *CONV0_W_HI.as_ptr().add(kr * 2);
            let wl1 = *CONV0_W_LO.as_ptr().add(kr * 2 + 1);
            let wh1 = *CONV0_W_HI.as_ptr().add(kr * 2 + 1);

            l0 = i32x4_add(l0, i32x4_add(i32x4_dot_i16x8(p0, wl0), i32x4_dot_i16x8(p1, wl1)));
            h0 = i32x4_add(h0, i32x4_add(i32x4_dot_i16x8(p0, wh0), i32x4_dot_i16x8(p1, wh1)));
            l1 = i32x4_add(l1, i32x4_add(i32x4_dot_i16x8(p1, wl0), i32x4_dot_i16x8(p2, wl1)));
            h1 = i32x4_add(h1, i32x4_add(i32x4_dot_i16x8(p1, wh0), i32x4_dot_i16x8(p2, wh1)));
            l2 = i32x4_add(l2, i32x4_add(i32x4_dot_i16x8(p2, wl0), i32x4_dot_i16x8(p3, wl1)));
            h2 = i32x4_add(h2, i32x4_add(i32x4_dot_i16x8(p2, wh0), i32x4_dot_i16x8(p3, wh1)));
            l3 = i32x4_add(l3, i32x4_add(i32x4_dot_i16x8(p3, wl0), i32x4_dot_i16x8(p4, wl1)));
            h3 = i32x4_add(h3, i32x4_add(i32x4_dot_i16x8(p3, wh0), i32x4_dot_i16x8(p4, wh1)));
            l4 = i32x4_add(l4, i32x4_add(i32x4_dot_i16x8(p4, wl0), i32x4_dot_i16x8(p5, wl1)));
            h4 = i32x4_add(h4, i32x4_add(i32x4_dot_i16x8(p4, wh0), i32x4_dot_i16x8(p5, wh1)));
        }

        let out_row = out_base.add(row * 40);
        let r0 = requantize8_relu(l0, h0, c0_mult);
        let r1 = requantize8_relu(l1, h1, c0_mult);
        let r2 = requantize8_relu(l2, h2, c0_mult);
        let r3 = requantize8_relu(l3, h3, c0_mult);
        let r4 = requantize8_relu(l4, h4, c0_mult);
        v128_store(out_row as *mut v128, u64x2_shuffle::<0, 2>(r0, r1));
        v128_store(out_row.add(16) as *mut v128, u64x2_shuffle::<0, 2>(r2, r3));
        v128_store64_lane::<0>(r4, out_row.add(32) as *mut u64);
    }
}

unsafe fn infer_hop(feature: *const i8, scores: *mut i32) {
    let ctx = PAD_CTX.0.as_mut_ptr();
    for r in 4..52 {
        v128_store(ctx.add(r * 16) as *mut v128, v128_load(ctx.add((r + 1) * 16) as *const v128));
    }
    let dst_row = ctx.add(52 * 16 + 1);
    for f in 0..FEATURES {
        *dst_row.add(f) = *feature.add(f);
    }

    conv0_layer();

    let a = ACT_A.0.as_mut_ptr();
    let b = ACT_B.0.as_mut_ptr();
    dw_block(a, b, DW_W_PACKED[0].as_ptr(), KWS_DW0_BIASES.as_ptr(), KWS_DW0_MULTIPLIER_Q24 as i32);
    pw_block(b, a, PW_W_LO[0].as_ptr(), PW_W_HI[0].as_ptr(), KWS_PW0_BIASES.as_ptr(), KWS_PW0_MULTIPLIER_Q24 as i32);
    dw_block(a, b, DW_W_PACKED[1].as_ptr(), KWS_DW1_BIASES.as_ptr(), KWS_DW1_MULTIPLIER_Q24 as i32);
    pw_block(b, a, PW_W_LO[1].as_ptr(), PW_W_HI[1].as_ptr(), KWS_PW1_BIASES.as_ptr(), KWS_PW1_MULTIPLIER_Q24 as i32);
    dw_block(a, b, DW_W_PACKED[2].as_ptr(), KWS_DW2_BIASES.as_ptr(), KWS_DW2_MULTIPLIER_Q24 as i32);
    pw_block(b, a, PW_W_LO[2].as_ptr(), PW_W_HI[2].as_ptr(), KWS_PW2_BIASES.as_ptr(), KWS_PW2_MULTIPLIER_Q24 as i32);
    dw_block(a, b, DW_W_PACKED[3].as_ptr(), KWS_DW3_BIASES.as_ptr(), KWS_DW3_MULTIPLIER_Q24 as i32);
    pw_block(b, a, PW_W_LO[3].as_ptr(), PW_W_HI[3].as_ptr(), KWS_PW3_BIASES.as_ptr(), KWS_PW3_MULTIPLIER_Q24 as i32);

    let mut sum8 = i16x8_splat(0);
    let mut i = 0usize;
    while i < 124 * CHANNELS {
        let q = v128_load(a.add(i) as *const v128);
        sum8 = i16x8_add(sum8, i16x8_add(i16x8_extend_low_i8x16(q), i16x8_extend_high_i8x16(q)));
        i += 16;
    }
    sum8 = i16x8_add(sum8, i16x8_extend_low_i8x16(v128_load64_zero(a.add(124 * CHANNELS) as *const u64)));

    let v_pool = i16x8(
        round_div_i64(i16x8_extract_lane::<0>(sum8) as i64, ELEMENTS as i64) as i16,
        round_div_i64(i16x8_extract_lane::<1>(sum8) as i64, ELEMENTS as i64) as i16,
        round_div_i64(i16x8_extract_lane::<2>(sum8) as i64, ELEMENTS as i64) as i16,
        round_div_i64(i16x8_extract_lane::<3>(sum8) as i64, ELEMENTS as i64) as i16,
        round_div_i64(i16x8_extract_lane::<4>(sum8) as i64, ELEMENTS as i64) as i16,
        round_div_i64(i16x8_extract_lane::<5>(sum8) as i64, ELEMENTS as i64) as i16,
        round_div_i64(i16x8_extract_lane::<6>(sum8) as i64, ELEMENTS as i64) as i16,
        round_div_i64(i16x8_extract_lane::<7>(sum8) as i64, ELEMENTS as i64) as i16,
    );

    for ci in 0..CLASSES {
        let w = i16x8_extend_low_i8x16(v128_load64_zero(KWS_DENSE_WEIGHTS.as_ptr().add(ci * CHANNELS) as *const u64));
        let prod = i32x4_dot_i16x8(v_pool, w);
        *scores.add(ci) = *KWS_DENSE_BIASES.as_ptr().add(ci)
            + i32x4_extract_lane::<0>(prod)
            + i32x4_extract_lane::<1>(prod)
            + i32x4_extract_lane::<2>(prod)
            + i32x4_extract_lane::<3>(prod);
    }
}

unsafe fn fnv1a(data: *const u8, length: usize) -> u32 {
    let mut hash: u32 = 0x811c_9dc5;
    for i in 0..length {
        hash ^= *data.add(i) as u32;
        hash = hash.wrapping_mul(0x0100_0193);
    }
    hash
}

#[no_mangle]
pub extern "C" fn kws_run() -> i32 {
    unsafe {
        init_tables();
        let ctx = PAD_CTX.0.as_mut_ptr();
        let v_zero = i32x4_splat(0);
        for r in 0..58 {
            v128_store(ctx.add(r * 16) as *mut v128, v_zero);
        }

        let all_features = FEATURES_OFFSET as *mut i8;
        let all_scores = SCORES_OFFSET as *mut i32;
        let detections = RESULTS_OFFSET as *mut u32;
        let mut detection_count: u32 = 0;
        let mut accepted: usize = 10;
        let mut candidate: usize = 10;
        let mut candidate_count: u32 = 0;

        for hop in 0..HOPS {
            let feature = all_features.add(hop * FEATURES);
            let scores = all_scores.add(hop * CLASSES);
            feature_for_hop(hop, feature);
            infer_hop(feature, scores);

            let mut best = 0usize;
            for c in 1..CLASSES {
                if *scores.add(c) > *scores.add(best) {
                    best = c;
                }
            }
            if best == candidate {
                candidate_count += 1;
            } else {
                candidate = best;
                candidate_count = 1;
            }
            if candidate_count == 5 && candidate != accepted {
                accepted = candidate;
                if accepted != 10 && (detection_count as usize) < HOPS {
                    let out = (detection_count * 3) as usize;
                    *detections.add(out) = hop as u32;
                    *detections.add(out + 1) = accepted as u32;
                    *detections.add(out + 2) = *scores.add(accepted) as u32;
                    detection_count += 1;
                }
            }
        }

        let counters = (RESULTS_OFFSET + 3072) as *mut u32;
        *counters.add(0) = 300;
        *counters.add(1) = 300;
        *counters.add(2) = 300 * 480;
        *counters.add(3) = 300;
        *counters.add(4) = 300 * 2304;
        *counters.add(5) = 300 * 256;
        *counters.add(6) = 300 * 10;
        *counters.add(7) = 300 * 25 * 5 * 8 * 10 * 4;
        *counters.add(8) = 300 * 4 * 25 * 5 * 8 * 9;
        *counters.add(9) = 300 * 4 * 25 * 5 * 8 * 8;
        *counters.add(10) = 300 * 25 * 5 * 8;
        *counters.add(11) = 300 * 8 * 12;
        *counters.add(12) = 300 * 12;
        *counters.add(13) = 300 * 10;
        *counters.add(14) = 193280;
        *counters.add(15) = 300 * 10 + 300 * 12 * 4 + detection_count * 12;
        *counters.add(16) = detection_count * 3;

        let fnvs = (RESULTS_OFFSET + 3200) as *mut u32;
        *fnvs.add(0) = fnv1a(FEATURES_OFFSET as *const u8, HOPS * FEATURES);
        *fnvs.add(1) = fnv1a(SCORES_OFFSET as *const u8, HOPS * CLASSES * 4);
        *fnvs.add(2) = fnv1a(RESULTS_OFFSET as *const u8, detection_count as usize * 12);
    }
    0
}
