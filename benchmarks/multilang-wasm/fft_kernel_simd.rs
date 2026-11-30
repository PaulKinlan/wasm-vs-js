#![no_std]
#![allow(static_mut_refs)]

use core::arch::wasm32::*;

#[panic_handler]
fn panic(_info: &core::panic::PanicInfo) -> ! {
    unreachable()
}

// fft_kernel_simd.rs — Track B SIMD128 variant of fft_kernel.rs
// Lazily caches the exact four-term Taylor f32 twiddle recurrence for steps
// 1..=256 and executes fused radix-8 (steps 1,2,4) + fused radix-4 ((8,16),
// (32,64), (128,256)) SIMD128 passes in strict f32 order (0 ULP, bit-identical).

const PI: f32 = 3.14159265358979323846;
const TWO_PI: f32 = 2.0 * PI;
const HALF_PI: f32 = 1.57079632679489661923;

fn sinf_custom(mut x: f32) -> f32 {
    while x > PI {
        x -= TWO_PI;
    }
    while x < -PI {
        x += TWO_PI;
    }
    let x2 = x * x;
    let x3 = x * x2;
    let x5 = x3 * x2;
    let x7 = x5 * x2;
    x - (x3 / 6.0) + (x5 / 120.0) - (x7 / 5040.0)
}

fn cosf_custom(x: f32) -> f32 {
    sinf_custom(x + HALF_PI)
}

static mut TW_RE: [f32; 512] = [0.0; 512];
static mut TW_IM: [f32; 512] = [0.0; 512];
static mut TW_INIT: u32 = 0;

unsafe fn init_twiddles() {
    let mut step: usize = 1;
    while step <= 256 {
        let angle = -PI / step as f32;
        let w_real = cosf_custom(angle);
        let w_imag = sinf_custom(angle);
        let mut cur_r: f32 = 1.0;
        let mut cur_i: f32 = 0.0;
        let mut j = 0usize;
        while j < step {
            TW_RE[step + j] = cur_r;
            TW_IM[step + j] = cur_i;
            let nr = cur_r * w_real - cur_i * w_imag;
            let ni = cur_r * w_imag + cur_i * w_real;
            cur_r = nr;
            cur_i = ni;
            j += 1;
        }
        step <<= 1;
    }
    TW_INIT = 1;
}

#[inline(always)]
unsafe fn fused_radix4_stage(real: *mut f32, imag: *mut f32, len: usize, s: usize) {
    let s2 = s << 1;
    let s3 = s + s2;
    let block = s << 2;
    let tr1 = TW_RE.as_ptr().add(s);
    let ti1 = TW_IM.as_ptr().add(s);
    let tr2a = TW_RE.as_ptr().add(s2);
    let ti2a = TW_IM.as_ptr().add(s2);
    let tr2b = TW_RE.as_ptr().add(s2 + s);
    let ti2b = TW_IM.as_ptr().add(s2 + s);

    let mut i = 0usize;
    while i < len {
        let r0p = real.add(i);
        let r1p = real.add(i + s);
        let r2p = real.add(i + s2);
        let r3p = real.add(i + s3);
        let i0p = imag.add(i);
        let i1p = imag.add(i + s);
        let i2p = imag.add(i + s2);
        let i3p = imag.add(i + s3);
        let mut j = 0usize;
        while j < s {
            let w1r = v128_load(tr1.add(j) as *const v128);
            let w1i = v128_load(ti1.add(j) as *const v128);

            let r0 = v128_load(r0p.add(j) as *const v128);
            let i0 = v128_load(i0p.add(j) as *const v128);
            let r1 = v128_load(r1p.add(j) as *const v128);
            let i1 = v128_load(i1p.add(j) as *const v128);
            let tr = f32x4_sub(f32x4_mul(r1, w1r), f32x4_mul(i1, w1i));
            let ti = f32x4_add(f32x4_mul(r1, w1i), f32x4_mul(i1, w1r));
            let a0r = f32x4_add(r0, tr);
            let a0i = f32x4_add(i0, ti);
            let a1r = f32x4_sub(r0, tr);
            let a1i = f32x4_sub(i0, ti);

            let r2 = v128_load(r2p.add(j) as *const v128);
            let i2 = v128_load(i2p.add(j) as *const v128);
            let r3 = v128_load(r3p.add(j) as *const v128);
            let i3 = v128_load(i3p.add(j) as *const v128);
            let tr = f32x4_sub(f32x4_mul(r3, w1r), f32x4_mul(i3, w1i));
            let ti = f32x4_add(f32x4_mul(r3, w1i), f32x4_mul(i3, w1r));
            let a2r = f32x4_add(r2, tr);
            let a2i = f32x4_add(i2, ti);
            let a3r = f32x4_sub(r2, tr);
            let a3i = f32x4_sub(i2, ti);

            let w2ar = v128_load(tr2a.add(j) as *const v128);
            let w2ai = v128_load(ti2a.add(j) as *const v128);
            let tr = f32x4_sub(f32x4_mul(a2r, w2ar), f32x4_mul(a2i, w2ai));
            let ti = f32x4_add(f32x4_mul(a2r, w2ai), f32x4_mul(a2i, w2ar));
            v128_store(r0p.add(j) as *mut v128, f32x4_add(a0r, tr));
            v128_store(r2p.add(j) as *mut v128, f32x4_sub(a0r, tr));
            v128_store(i0p.add(j) as *mut v128, f32x4_add(a0i, ti));
            v128_store(i2p.add(j) as *mut v128, f32x4_sub(a0i, ti));

            let w2br = v128_load(tr2b.add(j) as *const v128);
            let w2bi = v128_load(ti2b.add(j) as *const v128);
            let tr = f32x4_sub(f32x4_mul(a3r, w2br), f32x4_mul(a3i, w2bi));
            let ti = f32x4_add(f32x4_mul(a3r, w2bi), f32x4_mul(a3i, w2br));
            v128_store(r1p.add(j) as *mut v128, f32x4_add(a1r, tr));
            v128_store(r3p.add(j) as *mut v128, f32x4_sub(a1r, tr));
            v128_store(i1p.add(j) as *mut v128, f32x4_add(a1i, ti));
            v128_store(i3p.add(j) as *mut v128, f32x4_sub(a1i, ti));

            j += 4;
        }
        i += block;
    }
}

#[no_mangle]
pub extern "C" fn fft_butterfly(real: *mut f32, imag: *mut f32, len: u32) {
    let len = len as usize;
    if len < 2 {
        return;
    }
    unsafe {
        if TW_INIT == 0 {
            init_twiddles();
        }

        let mut step: usize = 1;
        if len >= 8 && (len & 7) == 0 {
            let v_one = f32x4_splat(1.0);
            let v_zero = f32x4_splat(0.0);
            let tw2_r = f32x4(1.0, TW_RE[3], 1.0, TW_RE[3]);
            let tw2_i = f32x4(0.0, TW_IM[3], 0.0, TW_IM[3]);
            let tw4_r = v128_load(TW_RE.as_ptr().add(4) as *const v128);
            let tw4_i = v128_load(TW_IM.as_ptr().add(4) as *const v128);

            // Pass 1: fused stages step = 1, 2, 4
            let mut i = 0usize;
            while i < len {
                let r0 = v128_load(real.add(i) as *const v128);
                let r1 = v128_load(real.add(i + 4) as *const v128);
                let i0 = v128_load(imag.add(i) as *const v128);
                let i1 = v128_load(imag.add(i + 4) as *const v128);

                let ru1 = i32x4_shuffle::<0, 2, 4, 6>(r0, r1);
                let rv1 = i32x4_shuffle::<1, 3, 5, 7>(r0, r1);
                let iu1 = i32x4_shuffle::<0, 2, 4, 6>(i0, i1);
                let iv1 = i32x4_shuffle::<1, 3, 5, 7>(i0, i1);

                let tr1 = f32x4_sub(f32x4_mul(rv1, v_one), f32x4_mul(iv1, v_zero));
                let ti1 = f32x4_add(f32x4_mul(rv1, v_zero), f32x4_mul(iv1, v_one));
                let rs1 = f32x4_add(ru1, tr1);
                let rd1 = f32x4_sub(ru1, tr1);
                let is1 = f32x4_add(iu1, ti1);
                let id1 = f32x4_sub(iu1, ti1);

                let ru2 = i32x4_shuffle::<0, 4, 2, 6>(rs1, rd1);
                let rv2 = i32x4_shuffle::<1, 5, 3, 7>(rs1, rd1);
                let iu2 = i32x4_shuffle::<0, 4, 2, 6>(is1, id1);
                let iv2 = i32x4_shuffle::<1, 5, 3, 7>(is1, id1);

                let tr2 = f32x4_sub(f32x4_mul(rv2, tw2_r), f32x4_mul(iv2, tw2_i));
                let ti2 = f32x4_add(f32x4_mul(rv2, tw2_i), f32x4_mul(iv2, tw2_r));
                let rs2 = f32x4_add(ru2, tr2);
                let rd2 = f32x4_sub(ru2, tr2);
                let is2 = f32x4_add(iu2, ti2);
                let id2 = f32x4_sub(iu2, ti2);

                let ru4 = i32x4_shuffle::<0, 1, 4, 5>(rs2, rd2);
                let rv4 = i32x4_shuffle::<2, 3, 6, 7>(rs2, rd2);
                let iu4 = i32x4_shuffle::<0, 1, 4, 5>(is2, id2);
                let iv4 = i32x4_shuffle::<2, 3, 6, 7>(is2, id2);

                let tr4 = f32x4_sub(f32x4_mul(rv4, tw4_r), f32x4_mul(iv4, tw4_i));
                let ti4 = f32x4_add(f32x4_mul(rv4, tw4_i), f32x4_mul(iv4, tw4_r));
                v128_store(real.add(i) as *mut v128, f32x4_add(ru4, tr4));
                v128_store(real.add(i + 4) as *mut v128, f32x4_sub(ru4, tr4));
                v128_store(imag.add(i) as *mut v128, f32x4_add(iu4, ti4));
                v128_store(imag.add(i + 4) as *mut v128, f32x4_sub(iu4, ti4));

                i += 8;
            }
            step = 8;

            while (step << 2) <= len && (step << 1) <= 256 && (len & ((step << 2) - 1)) == 0 {
                fused_radix4_stage(real, imag, len, step);
                step <<= 2;
            }

            while step < len && step <= 256 {
                let tr_tab = TW_RE.as_ptr().add(step);
                let ti_tab = TW_IM.as_ptr().add(step);
                let mut i = 0usize;
                while i < len {
                    let ru_p = real.add(i);
                    let rv_p = real.add(i + step);
                    let iu_p = imag.add(i);
                    let iv_p = imag.add(i + step);
                    let mut j = 0usize;
                    while j < step {
                        let tw_r = v128_load(tr_tab.add(j) as *const v128);
                        let tw_i = v128_load(ti_tab.add(j) as *const v128);
                        let ru = v128_load(ru_p.add(j) as *const v128);
                        let rv = v128_load(rv_p.add(j) as *const v128);
                        let iu = v128_load(iu_p.add(j) as *const v128);
                        let iv = v128_load(iv_p.add(j) as *const v128);
                        let tr = f32x4_sub(f32x4_mul(rv, tw_r), f32x4_mul(iv, tw_i));
                        let ti = f32x4_add(f32x4_mul(rv, tw_i), f32x4_mul(iv, tw_r));
                        v128_store(ru_p.add(j) as *mut v128, f32x4_add(ru, tr));
                        v128_store(rv_p.add(j) as *mut v128, f32x4_sub(ru, tr));
                        v128_store(iu_p.add(j) as *mut v128, f32x4_add(iu, ti));
                        v128_store(iv_p.add(j) as *mut v128, f32x4_sub(iu, ti));
                        j += 4;
                    }
                    i += step << 1;
                }
                step <<= 1;
            }
        }

        while step < len {
            let angle = -PI / step as f32;
            let w_real = cosf_custom(angle);
            let w_imag = sinf_custom(angle);
            let mut i = 0usize;
            while i < len {
                let mut cur_w_real: f32 = 1.0;
                let mut cur_w_imag: f32 = 0.0;
                let mut j = 0usize;
                while j < step {
                    let u = i + j;
                    let v = i + j + step;
                    let tr = *real.add(v) * cur_w_real - *imag.add(v) * cur_w_imag;
                    let ti = *real.add(v) * cur_w_imag + *imag.add(v) * cur_w_real;
                    *real.add(v) = *real.add(u) - tr;
                    *imag.add(v) = *imag.add(u) - ti;
                    *real.add(u) = *real.add(u) + tr;
                    *imag.add(u) = *imag.add(u) + ti;
                    let next_w_real = cur_w_real * w_real - cur_w_imag * w_imag;
                    let next_w_imag = cur_w_real * w_imag + cur_w_imag * w_real;
                    cur_w_real = next_w_real;
                    cur_w_imag = next_w_imag;
                    j += 1;
                }
                i += step << 1;
            }
            step <<= 1;
        }
    }
}
