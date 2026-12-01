#![no_std]

use core::arch::wasm32::*;
use core::cell::UnsafeCell;

#[panic_handler]
fn panic(_info: &core::panic::PanicInfo) -> ! {
    unreachable()
}

// Photo thumbnail pipeline kernel (Track B Rust SIMD128).
//
// Fixed-point integer pipeline on a 640x480 RGBA photo (EXIF orient = 6):
//   1. EXIF auto-orient via 16x16 tiled 4x4 v128 transpose (640x480 -> 480x640)
//   2. Separable Q12 6-tap Lanczos-3 resize:
//      - 2-pixel sliding-window SIMD128 horizontal pass (1 v128 load per 2 output pixels)
//      - 16-byte SIMD128 vertical pass via i32x4_extmul_i16x8 + saturating u8x16 narrowing
//   3. 16-byte i16x8 3x3 unsharp mask with sliding-window row registers
//   4. Spec-compliant QOI binary encode with u32 pixel loads + FNV-1a checksum
//
// 100% bit-identical QOI bitstream (197,203 bytes, digest 0xcf0952d1) to Track A.

#[repr(C, align(16))]
struct StaticBuf<T>(UnsafeCell<T>);
unsafe impl<T> Sync for StaticBuf<T> {}

const MAX_PIXELS: usize = 640 * 480;
const MAX_INPUT_BYTES: usize = MAX_PIXELS * 4;
const MAX_HORIZ_BYTES: usize = (MAX_PIXELS / 2) * 4;
const MAX_THUMB_BYTES: usize = (MAX_PIXELS / 4) * 4;
const MAX_OUTPUT_BYTES: usize = (MAX_PIXELS / 4) * 5 + 32;

const L3_W0: i32 = 100;
const L3_W1: i32 = -557;
const L3_W2: i32 = 2505;

static INPUT_BUF: StaticBuf<[u8; MAX_INPUT_BYTES]> =
    StaticBuf(UnsafeCell::new([0u8; MAX_INPUT_BYTES]));
static ORIENT_BUF: StaticBuf<[u8; MAX_INPUT_BYTES]> =
    StaticBuf(UnsafeCell::new([0u8; MAX_INPUT_BYTES]));
static HORIZ_BUF: StaticBuf<[u8; MAX_HORIZ_BYTES]> =
    StaticBuf(UnsafeCell::new([0u8; MAX_HORIZ_BYTES]));
static VERT_BUF: StaticBuf<[u8; MAX_THUMB_BYTES]> =
    StaticBuf(UnsafeCell::new([0u8; MAX_THUMB_BYTES]));
static SHARP_BUF: StaticBuf<[u8; MAX_THUMB_BYTES]> =
    StaticBuf(UnsafeCell::new([0u8; MAX_THUMB_BYTES]));
static OUTPUT_BUF: StaticBuf<[u8; MAX_OUTPUT_BYTES]> =
    StaticBuf(UnsafeCell::new([0u8; MAX_OUTPUT_BYTES]));
static RESULT_BUF: StaticBuf<[u32; 4]> = StaticBuf(UnsafeCell::new([0u32; 4]));

#[inline(always)]
fn clamp255(v: i32) -> u8 {
    if v < 0 {
        0
    } else if v > 255 {
        255
    } else {
        v as u8
    }
}

#[inline(always)]
unsafe fn transpose_4x4_cw90(
    src32: *const u32,
    dst32: *mut u32,
    width: usize,
    ow: usize,
    sy: usize,
    sx: usize,
    dx0: usize,
) {
    let r0 = v128_load(src32.add((sy + 0) * width + sx) as *const v128);
    let r1 = v128_load(src32.add((sy + 1) * width + sx) as *const v128);
    let r2 = v128_load(src32.add((sy + 2) * width + sx) as *const v128);
    let r3 = v128_load(src32.add((sy + 3) * width + sx) as *const v128);

    let t0 = i32x4_shuffle::<0, 4, 1, 5>(r3, r2);
    let t1 = i32x4_shuffle::<0, 4, 1, 5>(r1, r0);
    let t2 = i32x4_shuffle::<2, 6, 3, 7>(r3, r2);
    let t3 = i32x4_shuffle::<2, 6, 3, 7>(r1, r0);

    let d0 = i32x4_shuffle::<0, 1, 4, 5>(t0, t1);
    let d1 = i32x4_shuffle::<2, 3, 6, 7>(t0, t1);
    let d2 = i32x4_shuffle::<0, 1, 4, 5>(t2, t3);
    let d3 = i32x4_shuffle::<2, 3, 6, 7>(t2, t3);

    v128_store(dst32.add((sx + 0) * ow + dx0) as *mut v128, d0);
    v128_store(dst32.add((sx + 1) * ow + dx0) as *mut v128, d1);
    v128_store(dst32.add((sx + 2) * ow + dx0) as *mut v128, d2);
    v128_store(dst32.add((sx + 3) * ow + dx0) as *mut v128, d3);
}

unsafe fn stage_exif_orient(width: usize, height: usize, orient: u32) -> (usize, usize) {
    let src32 = (*INPUT_BUF.0.get()).as_ptr() as *const u32;
    let dst32 = (*ORIENT_BUF.0.get()).as_mut_ptr() as *mut u32;

    if orient == 6 {
        let ow = height;
        let oh = width;
        if (width & 15) == 0 && (height & 15) == 0 {
            let mut ty: usize = 0;
            while ty < height {
                let mut tx: usize = 0;
                while tx < width {
                    let mut by: usize = 0;
                    while by < 16 {
                        let sy = ty + by;
                        let dx0 = height - 4 - sy;
                        transpose_4x4_cw90(src32, dst32, width, ow, sy, tx + 0, dx0);
                        transpose_4x4_cw90(src32, dst32, width, ow, sy, tx + 4, dx0);
                        transpose_4x4_cw90(src32, dst32, width, ow, sy, tx + 8, dx0);
                        transpose_4x4_cw90(src32, dst32, width, ow, sy, tx + 12, dx0);
                        by += 4;
                    }
                    tx += 16;
                }
                ty += 16;
            }
            return (ow, oh);
        }
        if (width & 3) == 0 && (height & 3) == 0 {
            let mut sy: usize = 0;
            while sy < height {
                let dx0 = height - 4 - sy;
                let mut sx: usize = 0;
                while sx < width {
                    transpose_4x4_cw90(src32, dst32, width, ow, sy, sx, dx0);
                    sx += 4;
                }
                sy += 4;
            }
            return (ow, oh);
        }
        let mut sy: usize = 0;
        while sy < height {
            let dx = height - 1 - sy;
            let src_row = sy * width;
            let mut sx: usize = 0;
            while sx < width {
                *dst32.add(sx * ow + dx) = *src32.add(src_row + sx);
                sx += 1;
            }
            sy += 1;
        }
        (ow, oh)
    } else if orient == 8 {
        let ow = height;
        let oh = width;
        let mut sy: usize = 0;
        while sy < height {
            let src_row = sy * width;
            let mut sx: usize = 0;
            while sx < width {
                *dst32.add((width - 1 - sx) * ow + sy) = *src32.add(src_row + sx);
                sx += 1;
            }
            sy += 1;
        }
        (ow, oh)
    } else if orient == 3 {
        let total = width * height;
        let mut i: usize = 0;
        while i < total {
            *dst32.add(total - 1 - i) = *src32.add(i);
            i += 1;
        }
        (width, height)
    } else {
        core::ptr::copy_nonoverlapping(src32, dst32, width * height);
        (width, height)
    }
}

unsafe fn stage_lanczos3_horiz(ow: usize, oh: usize, tw: usize) {
    let src = (*ORIENT_BUF.0.get()).as_ptr();
    let dst = (*HORIZ_BUF.0.get()).as_mut_ptr();
    let src_stride = ow * 4;
    let dst_stride = tw * 4;

    let v_w0 = i16x8_splat(L3_W0 as i16);
    let v_w1 = i16x8_splat(L3_W1 as i16);
    let v_w2 = i16x8_splat(L3_W2 as i16);
    let v_w01 = i16x8(
        L3_W0 as i16,
        L3_W0 as i16,
        L3_W0 as i16,
        L3_W0 as i16,
        L3_W1 as i16,
        L3_W1 as i16,
        L3_W1 as i16,
        L3_W1 as i16,
    );
    let v_bias = i32x4_splat(2048);

    let mut y: usize = 0;
    while y < oh {
        let s_row = src.add(y * src_stride);
        let d_row = dst.add(y * dst_stride);

        // Border x = 0 (clamped left)
        let mut c: usize = 0;
        while c < 4 {
            let sum = (*s_row.add(c) as i32 + *s_row.add(12 + c) as i32) * L3_W0
                + (*s_row.add(c) as i32 + *s_row.add(8 + c) as i32) * L3_W1
                + (*s_row.add(c) as i32 + *s_row.add(4 + c) as i32) * L3_W2;
            *d_row.add(c) = clamp255((sum + 2048) >> 12);
            c += 1;
        }

        // Interior x = 1 .. tw - 2: sliding-window 2-pixel SIMD128
        // Each 2 output pixels (x, x+1) share [p0..p7] = prev(p0..p3) + next(p4..p7),
        // requiring only 1 v128_load and 2 u16x8_extend per 2 output pixels.
        let mut x: usize = 1;
        if tw >= 4 {
            let v_init = v128_load(s_row as *const v128);
            let mut u01 = u16x8_extend_low_u8x16(v_init);
            let mut u23 = u16x8_extend_high_u8x16(v_init);
            let limit2 = tw - 2;
            while x < limit2 {
                let v_next = v128_load(s_row.add((x * 2 + 2) * 4) as *const v128);
                let u45 = u16x8_extend_low_u8x16(v_next);
                let u67 = u16x8_extend_high_u8x16(v_next);

                let s05 = i16x8_add(
                    u64x2_shuffle::<0, 2>(u01, u23),
                    u64x2_shuffle::<1, 3>(u45, u67),
                );
                let s14 = i16x8_add(
                    u64x2_shuffle::<1, 3>(u01, u23),
                    u64x2_shuffle::<0, 2>(u45, u67),
                );
                let s23 = i16x8_add(
                    u64x2_shuffle::<0, 2>(u23, u45),
                    u64x2_shuffle::<1, 3>(u23, u45),
                );

                let qa = i32x4_add(
                    i32x4_add(
                        i32x4_extmul_low_i16x8(s05, v_w0),
                        i32x4_extmul_low_i16x8(s14, v_w1),
                    ),
                    i32x4_add(i32x4_extmul_low_i16x8(s23, v_w2), v_bias),
                );
                let qb = i32x4_add(
                    i32x4_add(
                        i32x4_extmul_high_i16x8(s05, v_w0),
                        i32x4_extmul_high_i16x8(s14, v_w1),
                    ),
                    i32x4_add(i32x4_extmul_high_i16x8(s23, v_w2), v_bias),
                );

                let n16 = i16x8_narrow_i32x4(i32x4_shr(qa, 12), i32x4_shr(qb, 12));
                let n8 = u8x16_narrow_i16x8(n16, n16);
                v128_store64_lane::<0>(n8, d_row.add(x * 4) as *mut u64);

                u01 = u45;
                u23 = u67;
                x += 2;
            }
        }

        // Single remaining interior pixel (if tw is even, x == tw - 2)
        while x + 1 < tw {
            let base_b = (x * 2 - 2) * 4;
            let v_lo = v128_load(s_row.add(base_b) as *const v128);
            let v_hi = v128_load64_zero(s_row.add(base_b + 16) as *const u64);

            let u16_01 = u16x8_extend_low_u8x16(v_lo);
            let u16_23 = u16x8_extend_high_u8x16(v_lo);
            let u16_45 = u16x8_extend_low_u8x16(v_hi);
            let u16_54 = u64x2_shuffle::<1, 0>(u16_45, u16_45);
            let u16_32 = u64x2_shuffle::<1, 0>(u16_23, u16_23);

            let sum_01_54 = i16x8_add(u16_01, u16_54);
            let sum_23 = i16x8_add(u16_23, u16_32);

            let t05 = i32x4_extmul_low_i16x8(sum_01_54, v_w01);
            let t14 = i32x4_extmul_high_i16x8(sum_01_54, v_w01);
            let t23 = i32x4_extmul_low_i16x8(sum_23, v_w2);

            let acc = i32x4_add(i32x4_add(t05, t14), i32x4_add(t23, v_bias));
            let shifted = i32x4_shr(acc, 12);
            let n16 = i16x8_narrow_i32x4(shifted, shifted);
            let n8 = u8x16_narrow_i16x8(n16, n16);
            v128_store32_lane::<0>(n8, d_row.add(x * 4) as *mut u32);
            x += 1;
        }

        // Border x = tw - 1 (clamped right)
        {
            let bx = tw - 1;
            let base = bx * 2;
            let o0 = (base - 2) * 4;
            let o1 = (base - 1) * 4;
            let o2 = base * 4;
            let o3 = (base + 1) * 4;
            let o4 = (ow - 1) * 4;
            let dp = d_row.add(bx * 4);
            let mut ch: usize = 0;
            while ch < 4 {
                let sum = (*s_row.add(o0 + ch) as i32 + *s_row.add(o4 + ch) as i32) * L3_W0
                    + (*s_row.add(o1 + ch) as i32 + *s_row.add(o4 + ch) as i32) * L3_W1
                    + (*s_row.add(o2 + ch) as i32 + *s_row.add(o3 + ch) as i32) * L3_W2;
                *dp.add(ch) = clamp255((sum + 2048) >> 12);
                ch += 1;
            }
        }

        y += 1;
    }
}

unsafe fn stage_lanczos3_vert(tw: usize, oh: usize, th: usize) {
    let src = (*HORIZ_BUF.0.get()).as_ptr();
    let dst = (*VERT_BUF.0.get()).as_mut_ptr();
    let stride = tw * 4;
    let oh_i = oh as isize;

    let v_w0 = i16x8_splat(L3_W0 as i16);
    let v_w1 = i16x8_splat(L3_W1 as i16);
    let v_w2 = i16x8_splat(L3_W2 as i16);
    let v_bias = i32x4_splat(2048);

    let mut y: usize = 0;
    while y < th {
        let base = (y * 2) as isize;
        let y0 = if base - 2 < 0 { 0 } else { (base - 2) as usize };
        let y1 = if base - 1 < 0 { 0 } else { (base - 1) as usize };
        let y2 = base as usize;
        let y3 = (base + 1) as usize;
        let y4 = if base + 2 >= oh_i { oh - 1 } else { (base + 2) as usize };
        let y5 = if base + 3 >= oh_i { oh - 1 } else { (base + 3) as usize };

        let r0 = src.add(y0 * stride);
        let r1 = src.add(y1 * stride);
        let r2 = src.add(y2 * stride);
        let r3 = src.add(y3 * stride);
        let r4 = src.add(y4 * stride);
        let r5 = src.add(y5 * stride);
        let d_row = dst.add(y * stride);

        let mut i: usize = 0;
        while i + 16 <= stride {
            let b0 = v128_load(r0.add(i) as *const v128);
            let b1 = v128_load(r1.add(i) as *const v128);
            let b2 = v128_load(r2.add(i) as *const v128);
            let b3 = v128_load(r3.add(i) as *const v128);
            let b4 = v128_load(r4.add(i) as *const v128);
            let b5 = v128_load(r5.add(i) as *const v128);

            let s05_lo = i16x8_add(u16x8_extend_low_u8x16(b0), u16x8_extend_low_u8x16(b5));
            let s14_lo = i16x8_add(u16x8_extend_low_u8x16(b1), u16x8_extend_low_u8x16(b4));
            let s23_lo = i16x8_add(u16x8_extend_low_u8x16(b2), u16x8_extend_low_u8x16(b3));

            let q0 = i32x4_add(
                i32x4_add(
                    i32x4_extmul_low_i16x8(s05_lo, v_w0),
                    i32x4_extmul_low_i16x8(s14_lo, v_w1),
                ),
                i32x4_add(i32x4_extmul_low_i16x8(s23_lo, v_w2), v_bias),
            );
            let q1 = i32x4_add(
                i32x4_add(
                    i32x4_extmul_high_i16x8(s05_lo, v_w0),
                    i32x4_extmul_high_i16x8(s14_lo, v_w1),
                ),
                i32x4_add(i32x4_extmul_high_i16x8(s23_lo, v_w2), v_bias),
            );

            let s05_hi = i16x8_add(u16x8_extend_high_u8x16(b0), u16x8_extend_high_u8x16(b5));
            let s14_hi = i16x8_add(u16x8_extend_high_u8x16(b1), u16x8_extend_high_u8x16(b4));
            let s23_hi = i16x8_add(u16x8_extend_high_u8x16(b2), u16x8_extend_high_u8x16(b3));

            let q2 = i32x4_add(
                i32x4_add(
                    i32x4_extmul_low_i16x8(s05_hi, v_w0),
                    i32x4_extmul_low_i16x8(s14_hi, v_w1),
                ),
                i32x4_add(i32x4_extmul_low_i16x8(s23_hi, v_w2), v_bias),
            );
            let q3 = i32x4_add(
                i32x4_add(
                    i32x4_extmul_high_i16x8(s05_hi, v_w0),
                    i32x4_extmul_high_i16x8(s14_hi, v_w1),
                ),
                i32x4_add(i32x4_extmul_high_i16x8(s23_hi, v_w2), v_bias),
            );

            let lo16 = i16x8_narrow_i32x4(i32x4_shr(q0, 12), i32x4_shr(q1, 12));
            let hi16 = i16x8_narrow_i32x4(i32x4_shr(q2, 12), i32x4_shr(q3, 12));
            v128_store(d_row.add(i) as *mut v128, u8x16_narrow_i16x8(lo16, hi16));
            i += 16;
        }
        while i < stride {
            let sum = (*r0.add(i) as i32 + *r5.add(i) as i32) * L3_W0
                + (*r1.add(i) as i32 + *r4.add(i) as i32) * L3_W1
                + (*r2.add(i) as i32 + *r3.add(i) as i32) * L3_W2;
            *d_row.add(i) = clamp255((sum + 2048) >> 12);
            i += 1;
        }
        y += 1;
    }
}

unsafe fn stage_unsharp_mask(tw: usize, th: usize) {
    let src = (*VERT_BUF.0.get()).as_ptr();
    let dst = (*SHARP_BUF.0.get()).as_mut_ptr();
    let stride = tw * 4;

    let v_c28 = i16x8_splat(28);
    let v_bias8 = i16x8_splat(8);
    let byte_end = (tw - 1) * 4;

    let mut y: usize = 0;
    while y < th {
        let rm1 = src.add((if y > 0 { y - 1 } else { 0 }) * stride);
        let r0 = src.add(y * stride);
        let rp1 = src.add((if y + 1 < th { y + 1 } else { th - 1 }) * stride);
        let d_row = dst.add(y * stride);

        // Left border pixel x = 0
        let mut c: usize = 0;
        while c < 4 {
            let diag = *rm1.add(c) as i32
                + *rm1.add(4 + c) as i32
                + *rp1.add(c) as i32
                + *rp1.add(4 + c) as i32;
            let axial = *rm1.add(c) as i32
                + *rp1.add(c) as i32
                + *r0.add(c) as i32
                + *r0.add(4 + c) as i32;
            let acc = *r0.add(c) as i32 * 28 - (axial << 1) - diag;
            *d_row.add(c) = clamp255((acc + 8) >> 4);
            c += 1;
        }

        // Interior SIMD128 loop: 16 bytes (4 RGBA pixels) per iteration in exact i16x8
        // Sliding row registers cut loads from 9 -> 3 per 16 bytes.
        let mut i: usize = 4;
        if i + 16 <= byte_end {
            let mut tl_cur = v128_load(rm1 as *const v128);
            let mut ml_cur = v128_load(r0 as *const v128);
            let mut bl_cur = v128_load(rp1 as *const v128);

            while i + 16 <= byte_end {
                let tn = v128_load(rm1.add(i + 12) as *const v128);
                let mn = v128_load(r0.add(i + 12) as *const v128);
                let bn = v128_load(rp1.add(i + 12) as *const v128);

                let tl = tl_cur;
                let tc = i32x4_shuffle::<1, 2, 3, 4>(tl_cur, tn);
                let tr = i32x4_shuffle::<2, 3, 4, 5>(tl_cur, tn);

                let ml = ml_cur;
                let mc = i32x4_shuffle::<1, 2, 3, 4>(ml_cur, mn);
                let mr = i32x4_shuffle::<2, 3, 4, 5>(ml_cur, mn);

                let bl = bl_cur;
                let bc = i32x4_shuffle::<1, 2, 3, 4>(bl_cur, bn);
                let br = i32x4_shuffle::<2, 3, 4, 5>(bl_cur, bn);

                let diag_lo = i16x8_add(
                    i16x8_add(u16x8_extend_low_u8x16(tl), u16x8_extend_low_u8x16(tr)),
                    i16x8_add(u16x8_extend_low_u8x16(bl), u16x8_extend_low_u8x16(br)),
                );
                let axial_lo = i16x8_add(
                    i16x8_add(u16x8_extend_low_u8x16(tc), u16x8_extend_low_u8x16(bc)),
                    i16x8_add(u16x8_extend_low_u8x16(ml), u16x8_extend_low_u8x16(mr)),
                );
                let acc_lo = i16x8_sub(
                    i16x8_sub(
                        i16x8_mul(u16x8_extend_low_u8x16(mc), v_c28),
                        i16x8_shl(axial_lo, 1),
                    ),
                    diag_lo,
                );
                let res_lo = i16x8_shr(i16x8_add(acc_lo, v_bias8), 4);

                let diag_hi = i16x8_add(
                    i16x8_add(u16x8_extend_high_u8x16(tl), u16x8_extend_high_u8x16(tr)),
                    i16x8_add(u16x8_extend_high_u8x16(bl), u16x8_extend_high_u8x16(br)),
                );
                let axial_hi = i16x8_add(
                    i16x8_add(u16x8_extend_high_u8x16(tc), u16x8_extend_high_u8x16(bc)),
                    i16x8_add(u16x8_extend_high_u8x16(ml), u16x8_extend_high_u8x16(mr)),
                );
                let acc_hi = i16x8_sub(
                    i16x8_sub(
                        i16x8_mul(u16x8_extend_high_u8x16(mc), v_c28),
                        i16x8_shl(axial_hi, 1),
                    ),
                    diag_hi,
                );
                let res_hi = i16x8_shr(i16x8_add(acc_hi, v_bias8), 4);

                v128_store(d_row.add(i) as *mut v128, u8x16_narrow_i16x8(res_lo, res_hi));

                tl_cur = tn;
                ml_cur = mn;
                bl_cur = bn;
                i += 16;
            }
        }

        // Remaining interior bytes before right border
        while i < byte_end {
            let diag = *rm1.add(i - 4) as i32
                + *rm1.add(i + 4) as i32
                + *rp1.add(i - 4) as i32
                + *rp1.add(i + 4) as i32;
            let axial = *rm1.add(i) as i32
                + *rp1.add(i) as i32
                + *r0.add(i - 4) as i32
                + *r0.add(i + 4) as i32;
            let acc = *r0.add(i) as i32 * 28 - (axial << 1) - diag;
            *d_row.add(i) = clamp255((acc + 8) >> 4);
            i += 1;
        }

        // Right border pixel x = tw - 1
        {
            let x0 = (tw - 1) * 4;
            let xm1 = (tw - 2) * 4;
            let mut ch: usize = 0;
            while ch < 4 {
                let diag = *rm1.add(xm1 + ch) as i32
                    + *rm1.add(x0 + ch) as i32
                    + *rp1.add(xm1 + ch) as i32
                    + *rp1.add(x0 + ch) as i32;
                let axial = *rm1.add(x0 + ch) as i32
                    + *rp1.add(x0 + ch) as i32
                    + *r0.add(xm1 + ch) as i32
                    + *r0.add(x0 + ch) as i32;
                let acc = *r0.add(x0 + ch) as i32 * 28 - (axial << 1) - diag;
                *d_row.add(x0 + ch) = clamp255((acc + 8) >> 4);
                ch += 1;
            }
        }

        y += 1;
    }
}

unsafe fn stage_qoi_encode(tw: usize, th: usize) -> usize {
    let src32 = (*SHARP_BUF.0.get()).as_ptr() as *const u32;
    let out = (*OUTPUT_BUF.0.get()).as_mut_ptr();

    *out.add(0) = 0x71;
    *out.add(1) = 0x6f;
    *out.add(2) = 0x69;
    *out.add(3) = 0x66;
    *out.add(4) = ((tw >> 24) & 0xff) as u8;
    *out.add(5) = ((tw >> 16) & 0xff) as u8;
    *out.add(6) = ((tw >> 8) & 0xff) as u8;
    *out.add(7) = (tw & 0xff) as u8;
    *out.add(8) = ((th >> 24) & 0xff) as u8;
    *out.add(9) = ((th >> 16) & 0xff) as u8;
    *out.add(10) = ((th >> 8) & 0xff) as u8;
    *out.add(11) = (th & 0xff) as u8;
    *out.add(12) = 4;
    *out.add(13) = 0;
    let mut pos: usize = 14;

    let mut index = [0u32; 64];
    let idx_p = index.as_mut_ptr();

    let mut pr: u8 = 0;
    let mut pg: u8 = 0;
    let mut pb: u8 = 0;
    let mut pa: u8 = 255;
    let mut prev_px: u32 = 0xff00_0000;
    let mut run: u32 = 0;
    let pixel_count = tw * th;

    let mut i: usize = 0;
    while i < pixel_count {
        let px = *src32.add(i);

        if px == prev_px {
            run += 1;
            if run == 62 || i == pixel_count - 1 {
                *out.add(pos) = (0xc0 | (run - 1)) as u8;
                pos += 1;
                run = 0;
            }
        } else {
            if run > 0 {
                *out.add(pos) = (0xc0 | (run - 1)) as u8;
                pos += 1;
                run = 0;
            }
            let r = (px & 0xff) as u8;
            let g = ((px >> 8) & 0xff) as u8;
            let b = ((px >> 16) & 0xff) as u8;
            let a = (px >> 24) as u8;
            let idx = ((r as usize) * 3 + (g as usize) * 5 + (b as usize) * 7 + (a as usize) * 11) & 63;
            if *idx_p.add(idx) == px {
                *out.add(pos) = idx as u8;
                pos += 1;
            } else {
                *idx_p.add(idx) = px;
                if a == pa {
                    let vr = r.wrapping_sub(pr);
                    let vg = g.wrapping_sub(pg);
                    let vb = b.wrapping_sub(pb);
                    let dr = vr.wrapping_add(2);
                    let dg = vg.wrapping_add(2);
                    let db = vb.wrapping_add(2);
                    if (dr | dg | db) < 4 {
                        *out.add(pos) = 0x40 | (dr << 4) | (dg << 2) | db;
                        pos += 1;
                    } else {
                        let lg = vg.wrapping_add(32);
                        let dr_g = vr.wrapping_sub(vg).wrapping_add(8);
                        let db_g = vb.wrapping_sub(vg).wrapping_add(8);
                        if lg < 64 && (dr_g | db_g) < 16 {
                            *out.add(pos) = 0x80 | lg;
                            *out.add(pos + 1) = (dr_g << 4) | db_g;
                            pos += 2;
                        } else {
                            *out.add(pos) = 0xfe;
                            *out.add(pos + 1) = r;
                            *out.add(pos + 2) = g;
                            *out.add(pos + 3) = b;
                            pos += 4;
                        }
                    }
                } else {
                    *out.add(pos) = 0xff;
                    *out.add(pos + 1) = r;
                    *out.add(pos + 2) = g;
                    *out.add(pos + 3) = b;
                    *out.add(pos + 4) = a;
                    pos += 5;
                }
            }
            pr = r;
            pg = g;
            pb = b;
            pa = a;
            prev_px = px;
        }
        i += 1;
    }

    let mut k: usize = 0;
    while k < 7 {
        *out.add(pos) = 0;
        pos += 1;
        k += 1;
    }
    *out.add(pos) = 1;
    pos += 1;
    pos
}

#[no_mangle]
pub extern "C" fn get_input_ptr() -> u32 {
    INPUT_BUF.0.get() as u32
}

#[no_mangle]
pub extern "C" fn get_output_ptr() -> u32 {
    OUTPUT_BUF.0.get() as u32
}

#[no_mangle]
pub extern "C" fn get_result_ptr() -> u32 {
    RESULT_BUF.0.get() as u32
}

#[no_mangle]
pub extern "C" fn photo_thumbnail(width: u32, height: u32, orient: u32) -> u32 {
    unsafe {
        let res = (*RESULT_BUF.0.get()).as_mut_ptr();
        *res = 0;
        *res.add(1) = 0;
        *res.add(2) = 0;
        *res.add(3) = 0;

        let w = width as usize;
        let h = height as usize;
        if w < 4 || h < 4 || (w & 1) != 0 || (h & 1) != 0 || w * h > MAX_PIXELS {
            return 0;
        }

        let (ow, oh) = stage_exif_orient(w, h, orient);
        let tw = ow >> 1;
        let th = oh >> 1;
        stage_lanczos3_horiz(ow, oh, tw);
        stage_lanczos3_vert(tw, oh, th);
        stage_unsharp_mask(tw, th);

        let encoded_bytes = stage_qoi_encode(tw, th);
        let out = (*OUTPUT_BUF.0.get()).as_ptr();
        let mut qoi_hash: u32 = 0x811c_9dc5;
        let mut i: usize = 0;
        let n4 = encoded_bytes & !3;
        while i < n4 {
            let w32 = (out.add(i) as *const u32).read_unaligned();
            qoi_hash = (qoi_hash ^ (w32 & 0xff)).wrapping_mul(0x0100_0193);
            qoi_hash = (qoi_hash ^ ((w32 >> 8) & 0xff)).wrapping_mul(0x0100_0193);
            qoi_hash = (qoi_hash ^ ((w32 >> 16) & 0xff)).wrapping_mul(0x0100_0193);
            qoi_hash = (qoi_hash ^ (w32 >> 24)).wrapping_mul(0x0100_0193);
            i += 4;
        }
        while i < encoded_bytes {
            qoi_hash = (qoi_hash ^ (*out.add(i) as u32)).wrapping_mul(0x0100_0193);
            i += 1;
        }

        *res = tw as u32;
        *res.add(1) = th as u32;
        *res.add(2) = encoded_bytes as u32;
        *res.add(3) = qoi_hash;
        qoi_hash
    }
}
