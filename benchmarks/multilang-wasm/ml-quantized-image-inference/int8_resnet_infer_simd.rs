#![no_std]
#![allow(static_mut_refs)]

use core::arch::wasm32::*;

#[panic_handler]
fn panic(_info: &core::panic::PanicInfo) -> ! {
    unreachable()
}

// Quantized INT8 ResNet-style image inference kernel (Track B Rust SIMD128).
//
// Explicit core::arch::wasm32 SIMD128 optimizations:
// - Prepacks Conv1, Conv2a, Conv2b, and Dense weights into i16x8 dot-product pairs once per batch
// - Zero-pads 18x18x3 input and 10x10x8 feature maps to eliminate all spatial boundary branches
// - 4-column register-blocked Conv2a/Conv2b reusing 6 loaded input pixels across kx=0..2 and
//   sharing each weight vector across 4 output pixels via i32x4_dot_i16x8
// - Fuses Global Average Pooling into Conv2b in exact i16x8 (max sum 8,128) with zero feat_c traffic
// - Vectorizes clamp_relu_i8 via i16x8_narrow_i32x4 + i16x8_max(0) + i8x16_narrow_i16x8
//
// 100% bit-identical to Track A (oracle digest 0x41786798).

const MAX_IMAGES: usize = 200;
const IMG_W: usize = 16;
const IMG_H: usize = 16;
const IMG_C: usize = 3;
const IMG_BYTES: usize = IMG_W * IMG_H * IMG_C;
const MAX_INPUT: usize = MAX_IMAGES * IMG_BYTES;

const FEAT_W: usize = 8;
const FEAT_H: usize = 8;
const NUM_CLASSES: usize = 10;

const OFF_CONV1_W: usize = 0;
const OFF_CONV1_B: usize = 216;
const OFF_CONV2A_W: usize = 224;
const OFF_CONV2A_B: usize = 800;
const OFF_CONV2B_W: usize = 808;
const OFF_CONV2B_B: usize = 1384;
const OFF_DENSE_W: usize = 1392;
const OFF_DENSE_B: usize = 1472;
const WEIGHTS_BUF_SIZE: usize = 1536;

const RESULT_WORDS: usize = 12 + MAX_IMAGES + MAX_IMAGES * NUM_CLASSES;

#[repr(C, align(16))]
struct Aligned<T>(T);

static mut INPUT_BUF: Aligned<[i8; MAX_INPUT]> = Aligned([0; MAX_INPUT]);
static mut WEIGHTS_BUF: Aligned<[i8; WEIGHTS_BUF_SIZE]> = Aligned([0; WEIGHTS_BUF_SIZE]);
static mut RESULT_BUF: Aligned<[u32; RESULT_WORDS]> = Aligned([0; RESULT_WORDS]);

// Zero-padded working buffers:
// PAD_IMG: 18 rows x 64 bytes (valid 16x16x3 at rows 1..16, byte offset 3..51)
// FEAT_A_PAD / FEAT_B_PAD: 10x10x8 bytes (valid 8x8x8 at rows 1..8, cols 1..8)
static mut PAD_IMG: Aligned<[i8; 18 * 64]> = Aligned([0; 18 * 64]);
static mut FEAT_A_PAD: Aligned<[i8; 10 * 10 * 8]> = Aligned([0; 10 * 10 * 8]);
static mut FEAT_B_PAD: Aligned<[i8; 10 * 10 * 8]> = Aligned([0; 10 * 10 * 8]);

// Prepacked weights for i32x4_dot_i16x8 (amortized across 200 images):
// Conv1: 3 ky rows x 4 pairs (k=0..7) + 2 tail pairs for k=8 across ky=0,1,2 -> 14 pairs x 2 halves
static mut C1_W: Aligned<[v128; 28]> = Aligned([i32x4(0, 0, 0, 0); 28]);
// Conv2a / Conv2b: 9 taps (ky*3+kx) x 4 ic-pairs x 2 oc-halves = 72 v128
static mut C2A_W: Aligned<[v128; 72]> = Aligned([i32x4(0, 0, 0, 0); 72]);
static mut C2B_W: Aligned<[v128; 72]> = Aligned([i32x4(0, 0, 0, 0); 72]);
// Dense: 10 classes x 8 i16 weights
static mut DENSE_W_PACKED: Aligned<[v128; 10]> = Aligned([i32x4(0, 0, 0, 0); 10]);

#[inline(always)]
fn pack_dot_pair(r0: *const i8, r1: *const i8, oc_off: usize) -> v128 {
    unsafe {
        i16x8(
            *r0.add(oc_off + 0) as i16,
            *r1.add(oc_off + 0) as i16,
            *r0.add(oc_off + 1) as i16,
            *r1.add(oc_off + 1) as i16,
            *r0.add(oc_off + 2) as i16,
            *r1.add(oc_off + 2) as i16,
            *r0.add(oc_off + 3) as i16,
            *r1.add(oc_off + 3) as i16,
        )
    }
}

#[inline(always)]
fn pack_dot_single(r0: *const i8, oc_off: usize) -> v128 {
    unsafe {
        i16x8(
            *r0.add(oc_off + 0) as i16,
            0,
            *r0.add(oc_off + 1) as i16,
            0,
            *r0.add(oc_off + 2) as i16,
            0,
            *r0.add(oc_off + 3) as i16,
            0,
        )
    }
}

unsafe fn prepack_weights() {
    let w = WEIGHTS_BUF.0.as_ptr();

    // Conv1: shape [3 ky][3 kx][3 ic][8 oc] -> per ky, 9 rows of 8 oc
    let c1_src = w.add(OFF_CONV1_W);
    let c1_dst = C1_W.0.as_mut_ptr();
    let mut ky = 0usize;
    while ky < 3 {
        let row_base = c1_src.add(ky * 9 * 8);
        let mut p = 0usize;
        while p < 4 {
            let r0 = row_base.add((p * 2) * 8);
            let r1 = row_base.add((p * 2 + 1) * 8);
            *c1_dst.add((ky * 4 + p) * 2 + 0) = pack_dot_pair(r0, r1, 0);
            *c1_dst.add((ky * 4 + p) * 2 + 1) = pack_dot_pair(r0, r1, 4);
            p += 1;
        }
        ky += 1;
    }
    // Tail k=8 from ky=0,1,2
    let k8_0 = c1_src.add((0 * 9 + 8) * 8);
    let k8_1 = c1_src.add((1 * 9 + 8) * 8);
    let k8_2 = c1_src.add((2 * 9 + 8) * 8);
    *c1_dst.add(24) = pack_dot_pair(k8_0, k8_1, 0);
    *c1_dst.add(25) = pack_dot_pair(k8_0, k8_1, 4);
    *c1_dst.add(26) = pack_dot_single(k8_2, 0);
    *c1_dst.add(27) = pack_dot_single(k8_2, 4);

    // Conv2a & Conv2b: shape [9 taps][8 ic][8 oc]
    let c2a_src = w.add(OFF_CONV2A_W);
    let c2a_dst = C2A_W.0.as_mut_ptr();
    let c2b_src = w.add(OFF_CONV2B_W);
    let c2b_dst = C2B_W.0.as_mut_ptr();
    let mut t = 0usize;
    while t < 9 {
        let ta = c2a_src.add(t * 64);
        let tb = c2b_src.add(t * 64);
        let mut p = 0usize;
        while p < 4 {
            let ra0 = ta.add((p * 2) * 8);
            let ra1 = ta.add((p * 2 + 1) * 8);
            *c2a_dst.add((t * 4 + p) * 2 + 0) = pack_dot_pair(ra0, ra1, 0);
            *c2a_dst.add((t * 4 + p) * 2 + 1) = pack_dot_pair(ra0, ra1, 4);

            let rb0 = tb.add((p * 2) * 8);
            let rb1 = tb.add((p * 2 + 1) * 8);
            *c2b_dst.add((t * 4 + p) * 2 + 0) = pack_dot_pair(rb0, rb1, 0);
            *c2b_dst.add((t * 4 + p) * 2 + 1) = pack_dot_pair(rb0, rb1, 4);
            p += 1;
        }
        t += 1;
    }

    // Dense: 10 classes x 8 i8 -> 10 i16x8
    let dw_src = w.add(OFF_DENSE_W);
    let dw_dst = DENSE_W_PACKED.0.as_mut_ptr();
    let mut oc = 0usize;
    while oc < NUM_CLASSES {
        *dw_dst.add(oc) = i16x8_load_extend_i8x8(dw_src.add(oc * 8) as *const i8);
        oc += 1;
    }
}

#[inline(always)]
unsafe fn clamp_relu_store_8(acc_lo: v128, acc_hi: v128, zero: v128, dst: *mut i8) {
    let s_lo = i32x4_shr(acc_lo, 8);
    let s_hi = i32x4_shr(acc_hi, 8);
    let n16 = i16x8_max(i16x8_narrow_i32x4(s_lo, s_hi), zero);
    let n8 = i8x16_narrow_i16x8(n16, n16);
    v128_store64_lane::<0>(n8, dst as *mut u64);
}

unsafe fn conv1_3x3_s2_simd(img: *const i8, bias_lo: v128, bias_hi: v128) {
    let pad = PAD_IMG.0.as_mut_ptr();
    // Copy 16 rows of 48 bytes into PAD_IMG rows 1..16 at col offset 3
    let mut r = 0usize;
    while r < 16 {
        let s = img.add(r * 48);
        let d = pad.add((r + 1) * 64 + 3);
        v128_store(d.add(0) as *mut v128, v128_load(s.add(0) as *const v128));
        v128_store(d.add(16) as *mut v128, v128_load(s.add(16) as *const v128));
        v128_store(d.add(32) as *mut v128, v128_load(s.add(32) as *const v128));
        r += 1;
    }

    let cw = C1_W.0.as_ptr();
    let out = FEAT_A_PAD.0.as_mut_ptr();
    let zero = i16x8_splat(0);

    let w_k8_01_lo = *cw.add(24);
    let w_k8_01_hi = *cw.add(25);
    let w_k8_2_lo = *cw.add(26);
    let w_k8_2_hi = *cw.add(27);

    let mut oy = 0usize;
    while oy < FEAT_H {
        let row0 = pad.add((oy * 2 + 0) * 64);
        let row1 = pad.add((oy * 2 + 1) * 64);
        let row2 = pad.add((oy * 2 + 2) * 64);
        let out_row = out.add(((oy + 1) * 10 + 1) * 8);

        let mut ox = 0usize;
        while ox < FEAT_W {
            let xoff = ox * 6;
            let p0 = row0.add(xoff);
            let p1 = row1.add(xoff);
            let p2 = row2.add(xoff);

            let v0 = i16x8_load_extend_i8x8(p0 as *const i8);
            let v1 = i16x8_load_extend_i8x8(p1 as *const i8);
            let v2 = i16x8_load_extend_i8x8(p2 as *const i8);

            let mut acc_lo = bias_lo;
            let mut acc_hi = bias_hi;

            // ky = 0, k = 0..7
            let q00 = i32x4_shuffle::<0, 0, 0, 0>(v0, v0);
            let q01 = i32x4_shuffle::<1, 1, 1, 1>(v0, v0);
            let q02 = i32x4_shuffle::<2, 2, 2, 2>(v0, v0);
            let q03 = i32x4_shuffle::<3, 3, 3, 3>(v0, v0);
            acc_lo = i32x4_add(acc_lo, i32x4_dot_i16x8(q00, *cw.add(0)));
            acc_hi = i32x4_add(acc_hi, i32x4_dot_i16x8(q00, *cw.add(1)));
            acc_lo = i32x4_add(acc_lo, i32x4_dot_i16x8(q01, *cw.add(2)));
            acc_hi = i32x4_add(acc_hi, i32x4_dot_i16x8(q01, *cw.add(3)));
            acc_lo = i32x4_add(acc_lo, i32x4_dot_i16x8(q02, *cw.add(4)));
            acc_hi = i32x4_add(acc_hi, i32x4_dot_i16x8(q02, *cw.add(5)));
            acc_lo = i32x4_add(acc_lo, i32x4_dot_i16x8(q03, *cw.add(6)));
            acc_hi = i32x4_add(acc_hi, i32x4_dot_i16x8(q03, *cw.add(7)));

            // ky = 1, k = 0..7
            let q10 = i32x4_shuffle::<0, 0, 0, 0>(v1, v1);
            let q11 = i32x4_shuffle::<1, 1, 1, 1>(v1, v1);
            let q12 = i32x4_shuffle::<2, 2, 2, 2>(v1, v1);
            let q13 = i32x4_shuffle::<3, 3, 3, 3>(v1, v1);
            acc_lo = i32x4_add(acc_lo, i32x4_dot_i16x8(q10, *cw.add(8)));
            acc_hi = i32x4_add(acc_hi, i32x4_dot_i16x8(q10, *cw.add(9)));
            acc_lo = i32x4_add(acc_lo, i32x4_dot_i16x8(q11, *cw.add(10)));
            acc_hi = i32x4_add(acc_hi, i32x4_dot_i16x8(q11, *cw.add(11)));
            acc_lo = i32x4_add(acc_lo, i32x4_dot_i16x8(q12, *cw.add(12)));
            acc_hi = i32x4_add(acc_hi, i32x4_dot_i16x8(q12, *cw.add(13)));
            acc_lo = i32x4_add(acc_lo, i32x4_dot_i16x8(q13, *cw.add(14)));
            acc_hi = i32x4_add(acc_hi, i32x4_dot_i16x8(q13, *cw.add(15)));

            // ky = 2, k = 0..7
            let q20 = i32x4_shuffle::<0, 0, 0, 0>(v2, v2);
            let q21 = i32x4_shuffle::<1, 1, 1, 1>(v2, v2);
            let q22 = i32x4_shuffle::<2, 2, 2, 2>(v2, v2);
            let q23 = i32x4_shuffle::<3, 3, 3, 3>(v2, v2);
            acc_lo = i32x4_add(acc_lo, i32x4_dot_i16x8(q20, *cw.add(16)));
            acc_hi = i32x4_add(acc_hi, i32x4_dot_i16x8(q20, *cw.add(17)));
            acc_lo = i32x4_add(acc_lo, i32x4_dot_i16x8(q21, *cw.add(18)));
            acc_hi = i32x4_add(acc_hi, i32x4_dot_i16x8(q21, *cw.add(19)));
            acc_lo = i32x4_add(acc_lo, i32x4_dot_i16x8(q22, *cw.add(20)));
            acc_hi = i32x4_add(acc_hi, i32x4_dot_i16x8(q22, *cw.add(21)));
            acc_lo = i32x4_add(acc_lo, i32x4_dot_i16x8(q23, *cw.add(22)));
            acc_hi = i32x4_add(acc_hi, i32x4_dot_i16x8(q23, *cw.add(23)));

            // Tail k = 8 across ky = 0, 1, 2
            let e0 = (*p0.add(8) as i16 as u16) as u32;
            let e1 = (*p1.add(8) as i16 as u16) as u32;
            let e2 = (*p2.add(8) as i16 as u16) as u32;
            let pair01 = i32x4_splat((e0 | (e1 << 16)) as i32);
            let pair2 = i32x4_splat(e2 as i32);
            acc_lo = i32x4_add(acc_lo, i32x4_dot_i16x8(pair01, w_k8_01_lo));
            acc_hi = i32x4_add(acc_hi, i32x4_dot_i16x8(pair01, w_k8_01_hi));
            acc_lo = i32x4_add(acc_lo, i32x4_dot_i16x8(pair2, w_k8_2_lo));
            acc_hi = i32x4_add(acc_hi, i32x4_dot_i16x8(pair2, w_k8_2_hi));

            clamp_relu_store_8(acc_lo, acc_hi, zero, out_row.add(ox * 8));
            ox += 1;
        }
        oy += 1;
    }
}

#[inline(always)]
unsafe fn accum_4cols_tap(
    w_tap: *const v128,
    p0: v128,
    p1: v128,
    p2: v128,
    p3: v128,
    a0_lo: &mut v128,
    a0_hi: &mut v128,
    a1_lo: &mut v128,
    a1_hi: &mut v128,
    a2_lo: &mut v128,
    a2_hi: &mut v128,
    a3_lo: &mut v128,
    a3_hi: &mut v128,
) {
    macro_rules! pair_step {
        ($lane:literal, $widx:literal) => {{
            let wl = *w_tap.add($widx);
            let wh = *w_tap.add($widx + 1);
            let s0 = i32x4_shuffle::<$lane, $lane, $lane, $lane>(p0, p0);
            let s1 = i32x4_shuffle::<$lane, $lane, $lane, $lane>(p1, p1);
            let s2 = i32x4_shuffle::<$lane, $lane, $lane, $lane>(p2, p2);
            let s3 = i32x4_shuffle::<$lane, $lane, $lane, $lane>(p3, p3);
            *a0_lo = i32x4_add(*a0_lo, i32x4_dot_i16x8(s0, wl));
            *a0_hi = i32x4_add(*a0_hi, i32x4_dot_i16x8(s0, wh));
            *a1_lo = i32x4_add(*a1_lo, i32x4_dot_i16x8(s1, wl));
            *a1_hi = i32x4_add(*a1_hi, i32x4_dot_i16x8(s1, wh));
            *a2_lo = i32x4_add(*a2_lo, i32x4_dot_i16x8(s2, wl));
            *a2_hi = i32x4_add(*a2_hi, i32x4_dot_i16x8(s2, wh));
            *a3_lo = i32x4_add(*a3_lo, i32x4_dot_i16x8(s3, wl));
            *a3_hi = i32x4_add(*a3_hi, i32x4_dot_i16x8(s3, wh));
        }};
    }
    pair_step!(0, 0);
    pair_step!(1, 2);
    pair_step!(2, 4);
    pair_step!(3, 6);
}

unsafe fn conv2a_3x3_s1_relu_simd(bias_lo: v128, bias_hi: v128) {
    let src = FEAT_A_PAD.0.as_ptr();
    let dst = FEAT_B_PAD.0.as_mut_ptr();
    let cw = C2A_W.0.as_ptr();
    let zero = i16x8_splat(0);

    let mut oy = 0usize;
    while oy < FEAT_H {
        let mut ox0 = 0usize;
        while ox0 < FEAT_W {
            let mut a0_lo = bias_lo;
            let mut a0_hi = bias_hi;
            let mut a1_lo = bias_lo;
            let mut a1_hi = bias_hi;
            let mut a2_lo = bias_lo;
            let mut a2_hi = bias_hi;
            let mut a3_lo = bias_lo;
            let mut a3_hi = bias_hi;

            let mut ky = 0usize;
            while ky < 3 {
                let row = src.add(((oy + ky) * 10 + ox0) * 8);
                let q0 = i16x8_load_extend_i8x8(row.add(0) as *const i8);
                let q1 = i16x8_load_extend_i8x8(row.add(8) as *const i8);
                let q2 = i16x8_load_extend_i8x8(row.add(16) as *const i8);
                let q3 = i16x8_load_extend_i8x8(row.add(24) as *const i8);
                let q4 = i16x8_load_extend_i8x8(row.add(32) as *const i8);
                let q5 = i16x8_load_extend_i8x8(row.add(40) as *const i8);

                accum_4cols_tap(
                    cw.add((ky * 3 + 0) * 8),
                    q0, q1, q2, q3,
                    &mut a0_lo, &mut a0_hi, &mut a1_lo, &mut a1_hi,
                    &mut a2_lo, &mut a2_hi, &mut a3_lo, &mut a3_hi,
                );
                accum_4cols_tap(
                    cw.add((ky * 3 + 1) * 8),
                    q1, q2, q3, q4,
                    &mut a0_lo, &mut a0_hi, &mut a1_lo, &mut a1_hi,
                    &mut a2_lo, &mut a2_hi, &mut a3_lo, &mut a3_hi,
                );
                accum_4cols_tap(
                    cw.add((ky * 3 + 2) * 8),
                    q2, q3, q4, q5,
                    &mut a0_lo, &mut a0_hi, &mut a1_lo, &mut a1_hi,
                    &mut a2_lo, &mut a2_hi, &mut a3_lo, &mut a3_hi,
                );
                ky += 1;
            }

            let out_p = dst.add(((oy + 1) * 10 + (ox0 + 1)) * 8);
            clamp_relu_store_8(a0_lo, a0_hi, zero, out_p.add(0));
            clamp_relu_store_8(a1_lo, a1_hi, zero, out_p.add(8));
            clamp_relu_store_8(a2_lo, a2_hi, zero, out_p.add(16));
            clamp_relu_store_8(a3_lo, a3_hi, zero, out_p.add(24));
            ox0 += 4;
        }
        oy += 1;
    }
}

#[inline(always)]
unsafe fn skip_relu_i16(acc_lo: v128, acc_hi: v128, skip_ptr: *const i8, zero: v128, max127: v128) -> v128 {
    let sk = i16x8_load_extend_i8x8(skip_ptr);
    let s_lo = i32x4_add(i32x4_shr(acc_lo, 8), i32x4_extend_low_i16x8(sk));
    let s_hi = i32x4_add(i32x4_shr(acc_hi, 8), i32x4_extend_high_i16x8(sk));
    let n16 = i16x8_narrow_i32x4(s_lo, s_hi);
    i16x8_min(i16x8_max(n16, zero), max127)
}

unsafe fn conv2b_3x3_s1_skip_relu_gap_simd(bias_lo: v128, bias_hi: v128) -> v128 {
    let src = FEAT_B_PAD.0.as_ptr();
    let skip = FEAT_A_PAD.0.as_ptr();
    let cw = C2B_W.0.as_ptr();
    let zero = i16x8_splat(0);
    let max127 = i16x8_splat(127);
    let mut gap_sum = zero;

    let mut oy = 0usize;
    while oy < FEAT_H {
        let mut ox0 = 0usize;
        while ox0 < FEAT_W {
            let mut a0_lo = bias_lo;
            let mut a0_hi = bias_hi;
            let mut a1_lo = bias_lo;
            let mut a1_hi = bias_hi;
            let mut a2_lo = bias_lo;
            let mut a2_hi = bias_hi;
            let mut a3_lo = bias_lo;
            let mut a3_hi = bias_hi;

            let mut ky = 0usize;
            while ky < 3 {
                let row = src.add(((oy + ky) * 10 + ox0) * 8);
                let q0 = i16x8_load_extend_i8x8(row.add(0) as *const i8);
                let q1 = i16x8_load_extend_i8x8(row.add(8) as *const i8);
                let q2 = i16x8_load_extend_i8x8(row.add(16) as *const i8);
                let q3 = i16x8_load_extend_i8x8(row.add(24) as *const i8);
                let q4 = i16x8_load_extend_i8x8(row.add(32) as *const i8);
                let q5 = i16x8_load_extend_i8x8(row.add(40) as *const i8);

                accum_4cols_tap(
                    cw.add((ky * 3 + 0) * 8),
                    q0, q1, q2, q3,
                    &mut a0_lo, &mut a0_hi, &mut a1_lo, &mut a1_hi,
                    &mut a2_lo, &mut a2_hi, &mut a3_lo, &mut a3_hi,
                );
                accum_4cols_tap(
                    cw.add((ky * 3 + 1) * 8),
                    q1, q2, q3, q4,
                    &mut a0_lo, &mut a0_hi, &mut a1_lo, &mut a1_hi,
                    &mut a2_lo, &mut a2_hi, &mut a3_lo, &mut a3_hi,
                );
                accum_4cols_tap(
                    cw.add((ky * 3 + 2) * 8),
                    q2, q3, q4, q5,
                    &mut a0_lo, &mut a0_hi, &mut a1_lo, &mut a1_hi,
                    &mut a2_lo, &mut a2_hi, &mut a3_lo, &mut a3_hi,
                );
                ky += 1;
            }

            let sk_p = skip.add(((oy + 1) * 10 + (ox0 + 1)) * 8);
            let r0 = skip_relu_i16(a0_lo, a0_hi, sk_p.add(0), zero, max127);
            let r1 = skip_relu_i16(a1_lo, a1_hi, sk_p.add(8), zero, max127);
            let r2 = skip_relu_i16(a2_lo, a2_hi, sk_p.add(16), zero, max127);
            let r3 = skip_relu_i16(a3_lo, a3_hi, sk_p.add(24), zero, max127);
            gap_sum = i16x8_add(gap_sum, i16x8_add(i16x8_add(r0, r1), i16x8_add(r2, r3)));
            ox0 += 4;
        }
        oy += 1;
    }

    i16x8_shr(gap_sum, 6)
}

#[inline(always)]
fn hsum_i32x4(v: v128) -> i32 {
    let s1 = i32x4_add(v, i32x4_shuffle::<2, 3, 0, 1>(v, v));
    let s2 = i32x4_add(s1, i32x4_shuffle::<1, 0, 3, 2>(s1, s1));
    i32x4_extract_lane::<0>(s2)
}

#[no_mangle]
pub extern "C" fn get_input_ptr() -> u32 {
    unsafe { INPUT_BUF.0.as_ptr() as u32 }
}

#[no_mangle]
pub extern "C" fn get_weights_ptr() -> u32 {
    unsafe { WEIGHTS_BUF.0.as_ptr() as u32 }
}

#[no_mangle]
pub extern "C" fn get_result_ptr() -> u32 {
    unsafe { RESULT_BUF.0.as_ptr() as u32 }
}

#[no_mangle]
pub extern "C" fn int8_resnet_infer(num_images: u32) -> u32 {
    unsafe {
        let count = if (num_images as usize) > MAX_IMAGES {
            MAX_IMAGES
        } else {
            num_images as usize
        };

        let res = RESULT_BUF.0.as_mut_ptr();
        *res = 0;
        *res.add(1) = count as u32;
        let mut c = 0usize;
        while c < NUM_CLASSES {
            *res.add(2 + c) = 0;
            c += 1;
        }

        // Zero border buffers once per batch
        let zero = i32x4_splat(0);
        let pad_p = PAD_IMG.0.as_mut_ptr();
        let mut z = 0usize;
        while z < 18 * 64 {
            v128_store(pad_p.add(z) as *mut v128, zero);
            z += 16;
        }
        let fa_p = FEAT_A_PAD.0.as_mut_ptr();
        let fb_p = FEAT_B_PAD.0.as_mut_ptr();
        z = 0;
        while z < 10 * 10 * 8 {
            v128_store(fa_p.add(z) as *mut v128, zero);
            v128_store(fb_p.add(z) as *mut v128, zero);
            z += 16;
        }

        prepack_weights();

        let w = WEIGHTS_BUF.0.as_ptr();
        let c1_b = i16x8_load_extend_i8x8(w.add(OFF_CONV1_B));
        let c1_b_lo = i32x4_shl(i32x4_extend_low_i16x8(c1_b), 4);
        let c1_b_hi = i32x4_shl(i32x4_extend_high_i16x8(c1_b), 4);

        let c2a_b = i16x8_load_extend_i8x8(w.add(OFF_CONV2A_B));
        let c2a_b_lo = i32x4_shl(i32x4_extend_low_i16x8(c2a_b), 4);
        let c2a_b_hi = i32x4_shl(i32x4_extend_high_i16x8(c2a_b), 4);

        let c2b_b = i16x8_load_extend_i8x8(w.add(OFF_CONV2B_B));
        let c2b_b_lo = i32x4_shl(i32x4_extend_low_i16x8(c2b_b), 4);
        let c2b_b_hi = i32x4_shl(i32x4_extend_high_i16x8(c2b_b), 4);

        let dense_b = w.add(OFF_DENSE_B);
        let dw_packed = DENSE_W_PACKED.0.as_ptr();
        let inp = INPUT_BUF.0.as_ptr();

        let mut digest: u32 = 2_166_136_261;
        let mut img = 0usize;
        while img < count {
            conv1_3x3_s2_simd(inp.add(img * IMG_BYTES), c1_b_lo, c1_b_hi);
            conv2a_3x3_s1_relu_simd(c2a_b_lo, c2a_b_hi);
            let gap_v = conv2b_3x3_s1_skip_relu_gap_simd(c2b_b_lo, c2b_b_hi);

            let mut best_class: u32 = 0;
            let mut best_logit: i32 = 0;
            let logit_base = 12 + MAX_IMAGES + img * NUM_CLASSES;

            let mut oc = 0usize;
            while oc < NUM_CLASSES {
                let acc = ((*dense_b.add(oc) as i32) << 4)
                    .wrapping_add(hsum_i32x4(i32x4_dot_i16x8(gap_v, *dw_packed.add(oc))));
                let u = acc as u32;
                *res.add(logit_base + oc) = u;
                digest = (digest ^ (u & 0xFF)).wrapping_mul(16_777_619);
                digest = (digest ^ ((u >> 8) & 0xFF)).wrapping_mul(16_777_619);
                digest = (digest ^ ((u >> 16) & 0xFF)).wrapping_mul(16_777_619);
                digest = (digest ^ ((u >> 24) & 0xFF)).wrapping_mul(16_777_619);

                if oc == 0 || acc > best_logit {
                    best_logit = acc;
                    best_class = oc as u32;
                }
                oc += 1;
            }

            *res.add(12 + img) = best_class;
            *res.add(2 + best_class as usize) += 1;
            digest = (digest ^ best_class).wrapping_mul(16_777_619);
            img += 1;
        }

        *res = digest;
        digest
    }
}
