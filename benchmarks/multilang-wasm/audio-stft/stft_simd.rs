#![no_std]
#![allow(static_mut_refs)]

use core::arch::wasm32::*;

#[panic_handler]
fn panic(_info: &core::panic::PanicInfo) -> ! {
    unreachable()
}

// stft_simd.rs — Track B SIMD128 variant of audio-stft (Rust)
// Precomputes bit-reversed 8-sample bases, pre-permutes the window into
// contiguous SIMD quads, deinterleaves twiddles to SoA once per call, and runs
// a 4-pass fused radix-8/4 SoA SIMD128 FFT writing directly interleaved into
// spectrogram (0 ULP deviation, bit-identical to Track A).

static mut BITREV8_TAB: [u16; 512] = [0; 512];
static mut CACHED_N: usize = 0;
static mut TW_RE: [f32; 4096] = [0.0; 4096];
static mut TW_IM: [f32; 4096] = [0.0; 4096];
static mut WIN_BR: [f32; 4096] = [0.0; 4096];

#[inline(always)]
fn bfly(
    ar: v128,
    ai: v128,
    br: v128,
    bi: v128,
    wr: v128,
    wi: v128,
) -> (v128, v128, v128, v128) {
    let tr = f32x4_sub(f32x4_mul(wr, br), f32x4_mul(wi, bi));
    let ti = f32x4_add(f32x4_mul(wr, bi), f32x4_mul(wi, br));
    (
        f32x4_add(ar, tr),
        f32x4_add(ai, ti),
        f32x4_sub(ar, tr),
        f32x4_sub(ai, ti),
    )
}

#[inline(always)]
unsafe fn store_interleaved(dst: *mut f32, vr: v128, vi: v128) {
    v128_store(dst as *mut v128, i32x4_shuffle::<0, 4, 1, 5>(vr, vi));
    v128_store(dst.add(4) as *mut v128, i32x4_shuffle::<2, 6, 3, 7>(vr, vi));
}

unsafe fn fft_radix2_scalar(data: *mut f32, n: usize, twiddle: *const f32) {
    let mut j = 0usize;
    for i in 1..n {
        let mut bit = n >> 1;
        while (j & bit) != 0 {
            j ^= bit;
            bit >>= 1;
        }
        j ^= bit;
        if i < j {
            let ri = i * 2;
            let rj = j * 2;
            let tr = *data.add(ri);
            *data.add(ri) = *data.add(rj);
            *data.add(rj) = tr;
            let ti = *data.add(ri + 1);
            *data.add(ri + 1) = *data.add(rj + 1);
            *data.add(rj + 1) = ti;
        }
    }
    let mut tw_idx = 0usize;
    let mut len = 2usize;
    while len <= n {
        let half_len = len >> 1;
        let mut i = 0usize;
        while i < n {
            let mut tw = tw_idx;
            for jj in 0..half_len {
                let w_cos = *twiddle.add(tw);
                let w_sin = *twiddle.add(tw + 1);
                tw += 2;
                let even_idx = (i + jj) * 2;
                let odd_idx = (i + jj + half_len) * 2;
                let even_re = *data.add(even_idx);
                let even_im = *data.add(even_idx + 1);
                let odd_re = *data.add(odd_idx);
                let odd_im = *data.add(odd_idx + 1);
                let t_re = w_cos * odd_re - w_sin * odd_im;
                let t_im = w_cos * odd_im + w_sin * odd_re;
                *data.add(even_idx) = even_re + t_re;
                *data.add(even_idx + 1) = even_im + t_im;
                *data.add(odd_idx) = even_re - t_re;
                *data.add(odd_idx + 1) = even_im - t_im;
            }
            i += len;
        }
        tw_idx += half_len * 2;
        len <<= 1;
    }
}

unsafe fn prepare_tables(window: *const f32, twiddle: *const f32, n: usize) {
    let m_count = n >> 3;
    if CACHED_N != n {
        let mut shift = 0u32;
        let mut tmp = m_count;
        while tmp > 1 {
            shift += 1;
            tmp >>= 1;
        }
        for m in 0..m_count {
            let mut x = m;
            let mut r = 0usize;
            for _ in 0..shift {
                r = (r << 1) | (x & 1);
                x >>= 1;
            }
            BITREV8_TAB[m] = r as u16;
        }
        CACHED_N = n;
    }

    let q1 = n >> 3;
    let q2 = n >> 2;
    let q4 = n >> 1;
    let win_dst = WIN_BR.as_mut_ptr();
    for m in 0..m_count {
        let b = BITREV8_TAB[m] as usize;
        let dst = win_dst.add(m << 3);
        *dst.add(0) = *window.add(b);
        *dst.add(1) = *window.add(b + q2);
        *dst.add(2) = *window.add(b + q1);
        *dst.add(3) = *window.add(b + q1 + q2);
        *dst.add(4) = *window.add(b + q4);
        *dst.add(5) = *window.add(b + q4 + q2);
        *dst.add(6) = *window.add(b + q4 + q1);
        *dst.add(7) = *window.add(b + q4 + q1 + q2);
    }

    TW_RE[1] = *twiddle;
    TW_IM[1] = *twiddle.add(1);
    let pairs = n - 1;
    let mut p = 1usize;
    let tw_re_p = TW_RE.as_mut_ptr();
    let tw_im_p = TW_IM.as_mut_ptr();
    while p + 3 < pairs {
        let a = v128_load(twiddle.add(p * 2) as *const v128);
        let b = v128_load(twiddle.add(p * 2 + 4) as *const v128);
        v128_store(tw_re_p.add(p + 1) as *mut v128, i32x4_shuffle::<0, 2, 4, 6>(a, b));
        v128_store(tw_im_p.add(p + 1) as *mut v128, i32x4_shuffle::<1, 3, 5, 7>(a, b));
        p += 4;
    }
    while p < pairs {
        *tw_re_p.add(p + 1) = *twiddle.add(p * 2);
        *tw_im_p.add(p + 1) = *twiddle.add(p * 2 + 1);
        p += 1;
    }
}

#[inline(always)]
unsafe fn fused_radix4_s8(re: *mut f32, im: *mut f32, n: usize) {
    let tr = TW_RE.as_ptr();
    let ti = TW_IM.as_ptr();
    let w1r0 = v128_load(tr.add(8) as *const v128);
    let w1i0 = v128_load(ti.add(8) as *const v128);
    let w1r1 = v128_load(tr.add(12) as *const v128);
    let w1i1 = v128_load(ti.add(12) as *const v128);
    let w2r0 = v128_load(tr.add(16) as *const v128);
    let w2i0 = v128_load(ti.add(16) as *const v128);
    let w2r1 = v128_load(tr.add(20) as *const v128);
    let w2i1 = v128_load(ti.add(20) as *const v128);
    let w2r2 = v128_load(tr.add(24) as *const v128);
    let w2i2 = v128_load(ti.add(24) as *const v128);
    let w2r3 = v128_load(tr.add(28) as *const v128);
    let w2i3 = v128_load(ti.add(28) as *const v128);

    let mut i = 0usize;
    while i < n {
        let r = re.add(i);
        let im_p = im.add(i);

        let (a0r, a0i, a1r, a1i) = bfly(
            v128_load(r.add(0) as *const v128),
            v128_load(im_p.add(0) as *const v128),
            v128_load(r.add(8) as *const v128),
            v128_load(im_p.add(8) as *const v128),
            w1r0,
            w1i0,
        );
        let (a2r, a2i, a3r, a3i) = bfly(
            v128_load(r.add(16) as *const v128),
            v128_load(im_p.add(16) as *const v128),
            v128_load(r.add(24) as *const v128),
            v128_load(im_p.add(24) as *const v128),
            w1r0,
            w1i0,
        );
        let (o0r, o0i, o1r, o1i) = bfly(a0r, a0i, a2r, a2i, w2r0, w2i0);
        v128_store(r.add(0) as *mut v128, o0r);
        v128_store(r.add(16) as *mut v128, o1r);
        v128_store(im_p.add(0) as *mut v128, o0i);
        v128_store(im_p.add(16) as *mut v128, o1i);
        let (o0r, o0i, o1r, o1i) = bfly(a1r, a1i, a3r, a3i, w2r2, w2i2);
        v128_store(r.add(8) as *mut v128, o0r);
        v128_store(r.add(24) as *mut v128, o1r);
        v128_store(im_p.add(8) as *mut v128, o0i);
        v128_store(im_p.add(24) as *mut v128, o1i);

        let (a0r, a0i, a1r, a1i) = bfly(
            v128_load(r.add(4) as *const v128),
            v128_load(im_p.add(4) as *const v128),
            v128_load(r.add(12) as *const v128),
            v128_load(im_p.add(12) as *const v128),
            w1r1,
            w1i1,
        );
        let (a2r, a2i, a3r, a3i) = bfly(
            v128_load(r.add(20) as *const v128),
            v128_load(im_p.add(20) as *const v128),
            v128_load(r.add(28) as *const v128),
            v128_load(im_p.add(28) as *const v128),
            w1r1,
            w1i1,
        );
        let (o0r, o0i, o1r, o1i) = bfly(a0r, a0i, a2r, a2i, w2r1, w2i1);
        v128_store(r.add(4) as *mut v128, o0r);
        v128_store(r.add(20) as *mut v128, o1r);
        v128_store(im_p.add(4) as *mut v128, o0i);
        v128_store(im_p.add(20) as *mut v128, o1i);
        let (o0r, o0i, o1r, o1i) = bfly(a1r, a1i, a3r, a3i, w2r3, w2i3);
        v128_store(r.add(12) as *mut v128, o0r);
        v128_store(r.add(28) as *mut v128, o1r);
        v128_store(im_p.add(12) as *mut v128, o0i);
        v128_store(im_p.add(28) as *mut v128, o1i);

        i += 32;
    }
}

#[inline(always)]
unsafe fn fused_radix4_soa(re: *mut f32, im: *mut f32, n: usize, s: usize) {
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
    while i < n {
        let r0p = re.add(i);
        let r1p = r0p.add(s);
        let r2p = r0p.add(s2);
        let r3p = r0p.add(s3);
        let i0p = im.add(i);
        let i1p = i0p.add(s);
        let i2p = i0p.add(s2);
        let i3p = i0p.add(s3);
        let mut j = 0usize;
        while j < s {
            let w1r = v128_load(tr1.add(j) as *const v128);
            let w1i = v128_load(ti1.add(j) as *const v128);
            let (a0r, a0i, a1r, a1i) = bfly(
                v128_load(r0p.add(j) as *const v128),
                v128_load(i0p.add(j) as *const v128),
                v128_load(r1p.add(j) as *const v128),
                v128_load(i1p.add(j) as *const v128),
                w1r,
                w1i,
            );
            let (a2r, a2i, a3r, a3i) = bfly(
                v128_load(r2p.add(j) as *const v128),
                v128_load(i2p.add(j) as *const v128),
                v128_load(r3p.add(j) as *const v128),
                v128_load(i3p.add(j) as *const v128),
                w1r,
                w1i,
            );
            let (o0r, o0i, o1r, o1i) = bfly(
                a0r,
                a0i,
                a2r,
                a2i,
                v128_load(tr2a.add(j) as *const v128),
                v128_load(ti2a.add(j) as *const v128),
            );
            v128_store(r0p.add(j) as *mut v128, o0r);
            v128_store(r2p.add(j) as *mut v128, o1r);
            v128_store(i0p.add(j) as *mut v128, o0i);
            v128_store(i2p.add(j) as *mut v128, o1i);
            let (o0r, o0i, o1r, o1i) = bfly(
                a1r,
                a1i,
                a3r,
                a3i,
                v128_load(tr2b.add(j) as *const v128),
                v128_load(ti2b.add(j) as *const v128),
            );
            v128_store(r1p.add(j) as *mut v128, o0r);
            v128_store(r3p.add(j) as *mut v128, o1r);
            v128_store(i1p.add(j) as *mut v128, o0i);
            v128_store(i3p.add(j) as *mut v128, o1i);
            j += 4;
        }
        i += block;
    }
}

#[inline(always)]
unsafe fn fused_final_radix8_out(re: *const f32, im: *const f32, spec: *mut f32, s: usize) {
    let s2 = s << 1;
    let s3 = s + s2;
    let s4 = s << 2;
    let s5 = s4 + s;
    let s6 = s4 + s2;
    let s7 = s4 + s3;
    let tr1 = TW_RE.as_ptr().add(s);
    let ti1 = TW_IM.as_ptr().add(s);
    let tr2a = TW_RE.as_ptr().add(s2);
    let ti2a = TW_IM.as_ptr().add(s2);
    let tr2b = TW_RE.as_ptr().add(s2 + s);
    let ti2b = TW_IM.as_ptr().add(s2 + s);
    let tr4 = TW_RE.as_ptr().add(s4);
    let ti4 = TW_IM.as_ptr().add(s4);

    let mut j = 0usize;
    while j < s {
        let w1r = v128_load(tr1.add(j) as *const v128);
        let w1i = v128_load(ti1.add(j) as *const v128);
        let w2ar = v128_load(tr2a.add(j) as *const v128);
        let w2ai = v128_load(ti2a.add(j) as *const v128);
        let w2br = v128_load(tr2b.add(j) as *const v128);
        let w2bi = v128_load(ti2b.add(j) as *const v128);

        let (a0r, a0i, a1r, a1i) = bfly(
            v128_load(re.add(j) as *const v128),
            v128_load(im.add(j) as *const v128),
            v128_load(re.add(s + j) as *const v128),
            v128_load(im.add(s + j) as *const v128),
            w1r,
            w1i,
        );
        let (a2r, a2i, a3r, a3i) = bfly(
            v128_load(re.add(s2 + j) as *const v128),
            v128_load(im.add(s2 + j) as *const v128),
            v128_load(re.add(s3 + j) as *const v128),
            v128_load(im.add(s3 + j) as *const v128),
            w1r,
            w1i,
        );
        let (u0r, u0i, u2r, u2i) = bfly(a0r, a0i, a2r, a2i, w2ar, w2ai);
        let (u1r, u1i, u3r, u3i) = bfly(a1r, a1i, a3r, a3i, w2br, w2bi);

        let (a0r, a0i, a1r, a1i) = bfly(
            v128_load(re.add(s4 + j) as *const v128),
            v128_load(im.add(s4 + j) as *const v128),
            v128_load(re.add(s5 + j) as *const v128),
            v128_load(im.add(s5 + j) as *const v128),
            w1r,
            w1i,
        );
        let (a2r, a2i, a3r, a3i) = bfly(
            v128_load(re.add(s6 + j) as *const v128),
            v128_load(im.add(s6 + j) as *const v128),
            v128_load(re.add(s7 + j) as *const v128),
            v128_load(im.add(s7 + j) as *const v128),
            w1r,
            w1i,
        );
        let (v0r, v0i, v2r, v2i) = bfly(a0r, a0i, a2r, a2i, w2ar, w2ai);
        let (v1r, v1i, v3r, v3i) = bfly(a1r, a1i, a3r, a3i, w2br, w2bi);

        let (er, ei, or_, oi) = bfly(
            u0r, u0i, v0r, v0i,
            v128_load(tr4.add(j) as *const v128),
            v128_load(ti4.add(j) as *const v128),
        );
        store_interleaved(spec.add(j * 2), er, ei);
        store_interleaved(spec.add((s4 + j) * 2), or_, oi);

        let (er, ei, or_, oi) = bfly(
            u1r, u1i, v1r, v1i,
            v128_load(tr4.add(s + j) as *const v128),
            v128_load(ti4.add(s + j) as *const v128),
        );
        store_interleaved(spec.add((s + j) * 2), er, ei);
        store_interleaved(spec.add((s5 + j) * 2), or_, oi);

        let (er, ei, or_, oi) = bfly(
            u2r, u2i, v2r, v2i,
            v128_load(tr4.add(s2 + j) as *const v128),
            v128_load(ti4.add(s2 + j) as *const v128),
        );
        store_interleaved(spec.add((s2 + j) * 2), er, ei);
        store_interleaved(spec.add((s6 + j) * 2), or_, oi);

        let (er, ei, or_, oi) = bfly(
            u3r, u3i, v3r, v3i,
            v128_load(tr4.add(s3 + j) as *const v128),
            v128_load(ti4.add(s3 + j) as *const v128),
        );
        store_interleaved(spec.add((s3 + j) * 2), er, ei);
        store_interleaved(spec.add((s7 + j) * 2), or_, oi);

        j += 4;
    }
}

#[no_mangle]
pub extern "C" fn stft(
    input: *const f32,
    input_len: u32,
    frame_size: u32,
    hop_size: u32,
    window: *const f32,
    twiddle: *const f32,
    scratch: *mut f32,
    spectrogram: *mut f32,
) {
    let input_len = input_len as usize;
    let frame_size = frame_size as usize;
    let hop_size = hop_size as usize;
    let num_frames = 1 + (input_len - frame_size) / hop_size;

    unsafe {
        if frame_size < 16 || frame_size > 4096 || (frame_size & (frame_size - 1)) != 0 {
            for frame in 0..num_frames {
                let offset = frame * hop_size;
                for i in 0..frame_size {
                    *scratch.add(i * 2) = *input.add(offset + i) * *window.add(i);
                    *scratch.add(i * 2 + 1) = 0.0;
                }
                fft_radix2_scalar(scratch, frame_size, twiddle);
                let spec_offset = frame * frame_size * 2;
                core::ptr::copy_nonoverlapping(scratch, spectrogram.add(spec_offset), frame_size * 2);
            }
            return;
        }

        prepare_tables(window, twiddle, frame_size);

        let re = scratch;
        let im = scratch.add(frame_size);

        let w1r = f32x4_splat(TW_RE[1]);
        let w1i = f32x4_splat(TW_IM[1]);
        let w2r = f32x4(TW_RE[2], TW_RE[3], TW_RE[2], TW_RE[3]);
        let w2i = f32x4(TW_IM[2], TW_IM[3], TW_IM[2], TW_IM[3]);
        let w4r = v128_load(TW_RE.as_ptr().add(4) as *const v128);
        let w4i = v128_load(TW_IM.as_ptr().add(4) as *const v128);
        let vzero = f32x4_splat(0.0);

        let q1 = frame_size >> 3;
        let q2 = frame_size >> 2;
        let q3 = q1 + q2;
        let q4 = frame_size >> 1;
        let m_count = frame_size >> 3;
        let win_br_p = WIN_BR.as_ptr();
        let bitrev_p = BITREV8_TAB.as_ptr();

        for frame in 0..num_frames {
            let in0 = input.add(frame * hop_size);
            let in4 = in0.add(q4);
            let spec_f = spectrogram.add(frame * frame_size * 2);

            for m in 0..m_count {
                let b = *bitrev_p.add(m) as usize;
                let k = m << 3;
                let p0 = in0.add(b);
                let p4 = in4.add(b);
                let ru1 = f32x4_mul(
                    f32x4(*p0, *p0.add(q2), *p0.add(q1), *p0.add(q3)),
                    v128_load(win_br_p.add(k) as *const v128),
                );
                let rv1 = f32x4_mul(
                    f32x4(*p4, *p4.add(q2), *p4.add(q1), *p4.add(q3)),
                    v128_load(win_br_p.add(k + 4) as *const v128),
                );

                let tr1 = f32x4_sub(f32x4_mul(w1r, rv1), f32x4_mul(w1i, vzero));
                let ti1 = f32x4_add(f32x4_mul(w1r, vzero), f32x4_mul(w1i, rv1));
                let rs1 = f32x4_add(ru1, tr1);
                let rd1 = f32x4_sub(ru1, tr1);
                let is1 = f32x4_add(vzero, ti1);
                let id1 = f32x4_sub(vzero, ti1);

                let ru2 = i32x4_shuffle::<0, 4, 2, 6>(rs1, rd1);
                let rv2 = i32x4_shuffle::<1, 5, 3, 7>(rs1, rd1);
                let iu2 = i32x4_shuffle::<0, 4, 2, 6>(is1, id1);
                let iv2 = i32x4_shuffle::<1, 5, 3, 7>(is1, id1);
                let (rs2, is2, rd2, id2) = bfly(ru2, iu2, rv2, iv2, w2r, w2i);

                let ru4 = i32x4_shuffle::<0, 1, 4, 5>(rs2, rd2);
                let rv4 = i32x4_shuffle::<2, 3, 6, 7>(rs2, rd2);
                let iu4 = i32x4_shuffle::<0, 1, 4, 5>(is2, id2);
                let iv4 = i32x4_shuffle::<2, 3, 6, 7>(is2, id2);
                let (o0r, o0i, o1r, o1i) = bfly(ru4, iu4, rv4, iv4, w4r, w4i);
                v128_store(re.add(k) as *mut v128, o0r);
                v128_store(re.add(k + 4) as *mut v128, o1r);
                v128_store(im.add(k) as *mut v128, o0i);
                v128_store(im.add(k + 4) as *mut v128, o1i);
            }

            let mut s = 8usize;
            if (s << 3) < frame_size {
                fused_radix4_s8(re, im, frame_size);
                s = 32;
            }
            while (s << 3) < frame_size {
                fused_radix4_soa(re, im, frame_size, s);
                s <<= 2;
            }
            if (s << 3) == frame_size {
                fused_final_radix8_out(re, im, spec_f, s);
            } else if (s << 2) == frame_size {
                let s2 = s << 1;
                let s3 = s + s2;
                let tr1 = TW_RE.as_ptr().add(s);
                let ti1 = TW_IM.as_ptr().add(s);
                let tr2a = TW_RE.as_ptr().add(s2);
                let ti2a = TW_IM.as_ptr().add(s2);
                let tr2b = TW_RE.as_ptr().add(s2 + s);
                let ti2b = TW_IM.as_ptr().add(s2 + s);
                let mut j = 0usize;
                while j < s {
                    let w1r_ = v128_load(tr1.add(j) as *const v128);
                    let w1i_ = v128_load(ti1.add(j) as *const v128);
                    let (a0r, a0i, a1r, a1i) = bfly(
                        v128_load(re.add(j) as *const v128),
                        v128_load(im.add(j) as *const v128),
                        v128_load(re.add(s + j) as *const v128),
                        v128_load(im.add(s + j) as *const v128),
                        w1r_,
                        w1i_,
                    );
                    let (a2r, a2i, a3r, a3i) = bfly(
                        v128_load(re.add(s2 + j) as *const v128),
                        v128_load(im.add(s2 + j) as *const v128),
                        v128_load(re.add(s3 + j) as *const v128),
                        v128_load(im.add(s3 + j) as *const v128),
                        w1r_,
                        w1i_,
                    );
                    let (er, ei, or_, oi) = bfly(
                        a0r, a0i, a2r, a2i,
                        v128_load(tr2a.add(j) as *const v128),
                        v128_load(ti2a.add(j) as *const v128),
                    );
                    store_interleaved(spec_f.add(j * 2), er, ei);
                    store_interleaved(spec_f.add((s2 + j) * 2), or_, oi);
                    let (er, ei, or_, oi) = bfly(
                        a1r, a1i, a3r, a3i,
                        v128_load(tr2b.add(j) as *const v128),
                        v128_load(ti2b.add(j) as *const v128),
                    );
                    store_interleaved(spec_f.add((s + j) * 2), er, ei);
                    store_interleaved(spec_f.add((s3 + j) * 2), or_, oi);
                    j += 4;
                }
            } else {
                let tr = TW_RE.as_ptr().add(s);
                let ti = TW_IM.as_ptr().add(s);
                let mut j = 0usize;
                while j < s {
                    let (er, ei, or_, oi) = bfly(
                        v128_load(re.add(j) as *const v128),
                        v128_load(im.add(j) as *const v128),
                        v128_load(re.add(s + j) as *const v128),
                        v128_load(im.add(s + j) as *const v128),
                        v128_load(tr.add(j) as *const v128),
                        v128_load(ti.add(j) as *const v128),
                    );
                    store_interleaved(spec_f.add(j * 2), er, ei);
                    store_interleaved(spec_f.add((s + j) * 2), or_, oi);
                    j += 4;
                }
            }
        }
    }
}
