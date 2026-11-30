#![no_std]

use core::arch::wasm32::*;

#[panic_handler]
fn panic(_info: &core::panic::PanicInfo) -> ! {
    unreachable()
}

// Track B SIMD128 ChaCha20-Poly1305 AEAD (bit-identical to Track A crypto.rs / RFC 8439).
// - 4-block parallel u32x4 SIMD128 ChaCha20 (256B/iter) with byte-shuffle rotl16/rotl8
//   and direct 4x4 transpose-XOR without intermediate stack buffers.
// - Fast register-kept scalar ChaCha20 for single blocks (Poly1305 key derivation & tails < 256B).
// - 4-way interleaved SIMD128 Poly1305 using u64x2_extmul_low/high_u32x4 + pure SIMD carry
//   propagation across 4 independent streams (vh * r^4 + M), folded once at the end.

#[inline(always)]
unsafe fn load32_le(p: *const u8) -> u32 {
    core::ptr::read_unaligned(p as *const u32)
}

#[inline(always)]
unsafe fn store32_le(p: *mut u8, v: u32) {
    core::ptr::write_unaligned(p as *mut u32, v);
}

#[inline(always)]
fn qr_s(a: &mut u32, b: &mut u32, c: &mut u32, d: &mut u32) {
    *a = a.wrapping_add(*b); *d = (*d ^ *a).rotate_left(16);
    *c = c.wrapping_add(*d); *b = (*b ^ *c).rotate_left(12);
    *a = a.wrapping_add(*b); *d = (*d ^ *a).rotate_left(8);
    *c = c.wrapping_add(*d); *b = (*b ^ *c).rotate_left(7);
}

#[inline(always)]
fn rotl16_v(x: v128) -> v128 {
    u8x16_shuffle::<2, 3, 0, 1, 6, 7, 4, 5, 10, 11, 8, 9, 14, 15, 12, 13>(x, x)
}
#[inline(always)]
fn rotl8_v(x: v128) -> v128 {
    u8x16_shuffle::<3, 0, 1, 2, 7, 4, 5, 6, 11, 8, 9, 10, 15, 12, 13, 14>(x, x)
}
#[inline(always)]
fn rotl12_v(x: v128) -> v128 {
    v128_or(u32x4_shl(x, 12), u32x4_shr(x, 20))
}
#[inline(always)]
fn rotl7_v(x: v128) -> v128 {
    v128_or(u32x4_shl(x, 7), u32x4_shr(x, 25))
}

#[inline(always)]
fn qr_v(a: &mut v128, b: &mut v128, c: &mut v128, d: &mut v128) {
    *a = u32x4_add(*a, *b); *d = rotl16_v(v128_xor(*d, *a));
    *c = u32x4_add(*c, *d); *b = rotl12_v(v128_xor(*b, *c));
    *a = u32x4_add(*a, *b); *d = rotl8_v(v128_xor(*d, *a));
    *c = u32x4_add(*c, *d); *b = rotl7_v(v128_xor(*b, *c));
}

#[inline(always)]
unsafe fn chacha_poly_key_scalar(key: *const u8, nonce: *const u8) -> [u32; 8] {
    let (i0, i1, i2, i3) = (0x6170_7865u32, 0x3320_646eu32, 0x7962_2d32u32, 0x6b20_6574u32);
    let i4 = load32_le(key);      let i5 = load32_le(key.add(4));
    let i6 = load32_le(key.add(8));  let i7 = load32_le(key.add(12));
    let i8 = load32_le(key.add(16)); let i9 = load32_le(key.add(20));
    let i10 = load32_le(key.add(24)); let i11 = load32_le(key.add(28));
    let i12 = 0u32;
    let i13 = load32_le(nonce); let i14 = load32_le(nonce.add(4)); let i15 = load32_le(nonce.add(8));
    let (mut x0, mut x1, mut x2, mut x3) = (i0, i1, i2, i3);
    let (mut x4, mut x5, mut x6, mut x7) = (i4, i5, i6, i7);
    let (mut x8, mut x9, mut x10, mut x11) = (i8, i9, i10, i11);
    let (mut x12, mut x13, mut x14, mut x15) = (i12, i13, i14, i15);
    for _ in 0..10 {
        qr_s(&mut x0, &mut x4, &mut x8, &mut x12);  qr_s(&mut x1, &mut x5, &mut x9, &mut x13);
        qr_s(&mut x2, &mut x6, &mut x10, &mut x14); qr_s(&mut x3, &mut x7, &mut x11, &mut x15);
        qr_s(&mut x0, &mut x5, &mut x10, &mut x15); qr_s(&mut x1, &mut x6, &mut x11, &mut x12);
        qr_s(&mut x2, &mut x7, &mut x8, &mut x13);  qr_s(&mut x3, &mut x4, &mut x9, &mut x14);
    }
    [
        x0.wrapping_add(i0), x1.wrapping_add(i1), x2.wrapping_add(i2), x3.wrapping_add(i3),
        x4.wrapping_add(i4), x5.wrapping_add(i5), x6.wrapping_add(i6), x7.wrapping_add(i7),
    ]
}

#[inline(always)]
fn chacha_block_scalar(
    k0: u32, k1: u32, k2: u32, k3: u32, k4: u32, k5: u32, k6: u32, k7: u32,
    counter: u32, n0: u32, n1: u32, n2: u32,
) -> [u32; 16] {
    let (i0, i1, i2, i3) = (0x6170_7865u32, 0x3320_646eu32, 0x7962_2d32u32, 0x6b20_6574u32);
    let (mut x0, mut x1, mut x2, mut x3) = (i0, i1, i2, i3);
    let (mut x4, mut x5, mut x6, mut x7) = (k0, k1, k2, k3);
    let (mut x8, mut x9, mut x10, mut x11) = (k4, k5, k6, k7);
    let (mut x12, mut x13, mut x14, mut x15) = (counter, n0, n1, n2);
    for _ in 0..10 {
        qr_s(&mut x0, &mut x4, &mut x8, &mut x12);  qr_s(&mut x1, &mut x5, &mut x9, &mut x13);
        qr_s(&mut x2, &mut x6, &mut x10, &mut x14); qr_s(&mut x3, &mut x7, &mut x11, &mut x15);
        qr_s(&mut x0, &mut x5, &mut x10, &mut x15); qr_s(&mut x1, &mut x6, &mut x11, &mut x12);
        qr_s(&mut x2, &mut x7, &mut x8, &mut x13);  qr_s(&mut x3, &mut x4, &mut x9, &mut x14);
    }
    [
        x0.wrapping_add(i0), x1.wrapping_add(i1), x2.wrapping_add(i2), x3.wrapping_add(i3),
        x4.wrapping_add(k0), x5.wrapping_add(k1), x6.wrapping_add(k2), x7.wrapping_add(k3),
        x8.wrapping_add(k4), x9.wrapping_add(k5), x10.wrapping_add(k6), x11.wrapping_add(k7),
        x12.wrapping_add(counter), x13.wrapping_add(n0), x14.wrapping_add(n1), x15.wrapping_add(n2),
    ]
}

#[inline(always)]
unsafe fn transpose4_xor(a: v128, b: v128, c: v128, d: v128, src: *const u8, dst: *mut u8, off: usize) {
    let t0 = u32x4_shuffle::<0, 4, 1, 5>(a, b);
    let t1 = u32x4_shuffle::<0, 4, 1, 5>(c, d);
    let t2 = u32x4_shuffle::<2, 6, 3, 7>(a, b);
    let t3 = u32x4_shuffle::<2, 6, 3, 7>(c, d);
    let q0 = u64x2_shuffle::<0, 2>(t0, t1);
    let q1 = u64x2_shuffle::<1, 3>(t0, t1);
    let q2 = u64x2_shuffle::<0, 2>(t2, t3);
    let q3 = u64x2_shuffle::<1, 3>(t2, t3);
    v128_store(dst.add(off) as *mut v128,       v128_xor(v128_load(src.add(off) as *const v128), q0));
    v128_store(dst.add(64 + off) as *mut v128,  v128_xor(v128_load(src.add(64 + off) as *const v128), q1));
    v128_store(dst.add(128 + off) as *mut v128, v128_xor(v128_load(src.add(128 + off) as *const v128), q2));
    v128_store(dst.add(192 + off) as *mut v128, v128_xor(v128_load(src.add(192 + off) as *const v128), q3));
}

unsafe fn stream_xor_simd(key: *const u8, nonce: *const u8, input: *const u8, len: u32, out: *mut u8) {
    if len == 0 {
        return;
    }
    let k0 = load32_le(key);      let k1 = load32_le(key.add(4));
    let k2 = load32_le(key.add(8));  let k3 = load32_le(key.add(12));
    let k4 = load32_le(key.add(16)); let k5 = load32_le(key.add(20));
    let k6 = load32_le(key.add(24)); let k7 = load32_le(key.add(28));
    let n0 = load32_le(nonce); let n1 = load32_le(nonce.add(4)); let n2 = load32_le(nonce.add(8));
    let mut counter: u32 = 1;
    let mut off: usize = 0;
    let total = len as usize;

    // 4-block parallel u32x4 SIMD128 ChaCha20 (256 bytes/iter).
    if total >= 256 {
        let c0 = u32x4_splat(0x6170_7865); let c1 = u32x4_splat(0x3320_646e);
        let c2 = u32x4_splat(0x7962_2d32); let c3 = u32x4_splat(0x6b20_6574);
        let c4 = u32x4_splat(k0);  let c5 = u32x4_splat(k1);
        let c6 = u32x4_splat(k2);  let c7 = u32x4_splat(k3);
        let c8 = u32x4_splat(k4);  let c9 = u32x4_splat(k5);
        let c10 = u32x4_splat(k6); let c11 = u32x4_splat(k7);
        let c13 = u32x4_splat(n0); let c14 = u32x4_splat(n1); let c15 = u32x4_splat(n2);
        let v_four = u32x4_splat(4);
        let mut c12 = u32x4(1, 2, 3, 4);

        while off + 256 <= total {
            let (mut x0, mut x1, mut x2, mut x3) = (c0, c1, c2, c3);
            let (mut x4, mut x5, mut x6, mut x7) = (c4, c5, c6, c7);
            let (mut x8, mut x9, mut x10, mut x11) = (c8, c9, c10, c11);
            let (mut x12, mut x13, mut x14, mut x15) = (c12, c13, c14, c15);

            for _ in 0..10 {
                qr_v(&mut x0, &mut x4, &mut x8, &mut x12);  qr_v(&mut x1, &mut x5, &mut x9, &mut x13);
                qr_v(&mut x2, &mut x6, &mut x10, &mut x14); qr_v(&mut x3, &mut x7, &mut x11, &mut x15);
                qr_v(&mut x0, &mut x5, &mut x10, &mut x15); qr_v(&mut x1, &mut x6, &mut x11, &mut x12);
                qr_v(&mut x2, &mut x7, &mut x8, &mut x13);  qr_v(&mut x3, &mut x4, &mut x9, &mut x14);
            }

            x0 = u32x4_add(x0, c0);   x1 = u32x4_add(x1, c1);
            x2 = u32x4_add(x2, c2);   x3 = u32x4_add(x3, c3);
            x4 = u32x4_add(x4, c4);   x5 = u32x4_add(x5, c5);
            x6 = u32x4_add(x6, c6);   x7 = u32x4_add(x7, c7);
            x8 = u32x4_add(x8, c8);   x9 = u32x4_add(x9, c9);
            x10 = u32x4_add(x10, c10); x11 = u32x4_add(x11, c11);
            x12 = u32x4_add(x12, c12); x13 = u32x4_add(x13, c13);
            x14 = u32x4_add(x14, c14); x15 = u32x4_add(x15, c15);

            let src = input.add(off);
            let dst = out.add(off);
            transpose4_xor(x0, x1, x2, x3, src, dst, 0);
            transpose4_xor(x4, x5, x6, x7, src, dst, 16);
            transpose4_xor(x8, x9, x10, x11, src, dst, 32);
            transpose4_xor(x12, x13, x14, x15, src, dst, 48);

            c12 = u32x4_add(c12, v_four);
            counter += 4;
            off += 256;
        }
    }

    while off + 64 <= total {
        let blk = chacha_block_scalar(k0, k1, k2, k3, k4, k5, k6, k7, counter, n0, n1, n2);
        let bs = blk.as_ptr() as *const u8;
        v128_store(out.add(off) as *mut v128,      v128_xor(v128_load(input.add(off) as *const v128),      v128_load(bs as *const v128)));
        v128_store(out.add(off + 16) as *mut v128, v128_xor(v128_load(input.add(off + 16) as *const v128), v128_load(bs.add(16) as *const v128)));
        v128_store(out.add(off + 32) as *mut v128, v128_xor(v128_load(input.add(off + 32) as *const v128), v128_load(bs.add(32) as *const v128)));
        v128_store(out.add(off + 48) as *mut v128, v128_xor(v128_load(input.add(off + 48) as *const v128), v128_load(bs.add(48) as *const v128)));
        counter += 1;
        off += 64;
    }

    if off < total {
        let blk = chacha_block_scalar(k0, k1, k2, k3, k4, k5, k6, k7, counter, n0, n1, n2);
        let bs = blk.as_ptr() as *const u8;
        let rem = total - off;
        let mut i = 0usize;
        while i + 16 <= rem {
            v128_store(out.add(off + i) as *mut v128, v128_xor(v128_load(input.add(off + i) as *const v128), v128_load(bs.add(i) as *const v128)));
            i += 16;
        }
        while i < rem {
            *out.add(off + i) = *input.add(off + i) ^ *bs.add(i);
            i += 1;
        }
    }
}

#[derive(Clone, Copy)]
struct Limbs5(u32, u32, u32, u32, u32);

#[inline(always)]
fn poly_mul_limbs(a: Limbs5, r: Limbs5, s1: u32, s2: u32, s3: u32, s4: u32) -> Limbs5 {
    let d0 = (a.0 as u64) * (r.0 as u64) + (a.1 as u64) * (s4 as u64) + (a.2 as u64) * (s3 as u64) + (a.3 as u64) * (s2 as u64) + (a.4 as u64) * (s1 as u64);
    let mut d1 = (a.0 as u64) * (r.1 as u64) + (a.1 as u64) * (r.0 as u64) + (a.2 as u64) * (s4 as u64) + (a.3 as u64) * (s3 as u64) + (a.4 as u64) * (s2 as u64);
    let mut d2 = (a.0 as u64) * (r.2 as u64) + (a.1 as u64) * (r.1 as u64) + (a.2 as u64) * (r.0 as u64) + (a.3 as u64) * (s4 as u64) + (a.4 as u64) * (s3 as u64);
    let mut d3 = (a.0 as u64) * (r.3 as u64) + (a.1 as u64) * (r.2 as u64) + (a.2 as u64) * (r.1 as u64) + (a.3 as u64) * (r.0 as u64) + (a.4 as u64) * (s4 as u64);
    let mut d4 = (a.0 as u64) * (r.4 as u64) + (a.1 as u64) * (r.3 as u64) + (a.2 as u64) * (r.2 as u64) + (a.3 as u64) * (r.1 as u64) + (a.4 as u64) * (r.0 as u64);
    let mut c = (d0 >> 26) as u32; let mut h0 = (d0 as u32) & 0x3ff_ffff; d1 += c as u64;
    c = (d1 >> 26) as u32; let mut h1 = (d1 as u32) & 0x3ff_ffff; d2 += c as u64;
    c = (d2 >> 26) as u32; let h2 = (d2 as u32) & 0x3ff_ffff; d3 += c as u64;
    c = (d3 >> 26) as u32; let h3 = (d3 as u32) & 0x3ff_ffff; d4 += c as u64;
    c = (d4 >> 26) as u32; let h4 = (d4 as u32) & 0x3ff_ffff; h0 += c * 5;
    c = h0 >> 26; h0 &= 0x3ff_ffff; h1 += c;
    Limbs5(h0, h1, h2, h3, h4)
}

#[inline(always)]
fn poly_step(h: &mut Limbs5, r: Limbs5, s1: u32, s2: u32, s3: u32, s4: u32, t0: u32, t1: u32, t2: u32, t3: u32, hibit: u32) {
    let a = Limbs5(
        h.0 + (t0 & 0x3ff_ffff),
        h.1 + (((t0 >> 26) | (t1 << 6)) & 0x3ff_ffff),
        h.2 + (((t1 >> 20) | (t2 << 12)) & 0x3ff_ffff),
        h.3 + (((t2 >> 14) | (t3 << 18)) & 0x3ff_ffff),
        h.4 + (t3 >> 8) + hibit,
    );
    *h = poly_mul_limbs(a, r, s1, s2, s3, s4);
}

// Note: rustc's LLVM lowers u64x2_extmul_low_u32x4 to emulated i64x2.mul when operands are reused,
// whereas u64x2_extmul_high_u32x4 reliably emits native single-instruction i64x2.extmul_high_i32x4_u.
// Swapping the 64-bit halves (lanes 0,1 <-> 2,3) once lets both halves execute via native extmul_high!
#[inline(always)]
fn extmul5_high(a0: v128, b0: v128, a1: v128, b1: v128, a2: v128, b2: v128, a3: v128, b3: v128, a4: v128, b4: v128) -> v128 {
    u64x2_add(
        u64x2_add(u64x2_extmul_high_u32x4(a0, b0), u64x2_extmul_high_u32x4(a1, b1)),
        u64x2_add(
            u64x2_extmul_high_u32x4(a2, b2),
            u64x2_add(u64x2_extmul_high_u32x4(a3, b3), u64x2_extmul_high_u32x4(a4, b4)),
        ),
    )
}

#[inline(always)]
fn swap64(v: v128) -> v128 {
    u64x2_shuffle::<1, 0>(v, v)
}

#[inline(always)]
fn extmul5_hsum_sw(
    a0: v128, a0s: v128, b0: v128, b0s: v128,
    a1: v128, a1s: v128, b1: v128, b1s: v128,
    a2: v128, a2s: v128, b2: v128, b2s: v128,
    a3: v128, a3s: v128, b3: v128, b3s: v128,
    a4: v128, a4s: v128, b4: v128, b4s: v128,
) -> u64 {
    let lo = extmul5_high(a0s, b0s, a1s, b1s, a2s, b2s, a3s, b3s, a4s, b4s);
    let hi = extmul5_high(a0, b0, a1, b1, a2, b2, a3, b3, a4, b4);
    let s = u64x2_add(lo, hi);
    u64x2_extract_lane::<0>(s) + u64x2_extract_lane::<1>(s)
}

#[inline(always)]
unsafe fn load4_poly_blocks(ptr: *const u8, vmask26: v128, vhibit: v128) -> (v128, v128, v128, v128, v128) {
    let b0 = v128_load(ptr as *const v128);
    let b1 = v128_load(ptr.add(16) as *const v128);
    let b2 = v128_load(ptr.add(32) as *const v128);
    let b3 = v128_load(ptr.add(48) as *const v128);
    let u0 = u32x4_shuffle::<0, 4, 1, 5>(b0, b1);
    let u1 = u32x4_shuffle::<0, 4, 1, 5>(b2, b3);
    let u2 = u32x4_shuffle::<2, 6, 3, 7>(b0, b1);
    let u3 = u32x4_shuffle::<2, 6, 3, 7>(b2, b3);
    let t0 = u64x2_shuffle::<0, 2>(u0, u1);
    let t1 = u64x2_shuffle::<1, 3>(u0, u1);
    let t2 = u64x2_shuffle::<0, 2>(u2, u3);
    let t3 = u64x2_shuffle::<1, 3>(u2, u3);
    let a0 = v128_and(t0, vmask26);
    let a1 = v128_and(v128_or(u32x4_shr(t0, 26), u32x4_shl(t1, 6)), vmask26);
    let a2 = v128_and(v128_or(u32x4_shr(t1, 20), u32x4_shl(t2, 12)), vmask26);
    let a3 = v128_and(v128_or(u32x4_shr(t2, 14), u32x4_shl(t3, 18)), vmask26);
    let a4 = u32x4_add(u32x4_shr(t3, 8), vhibit);
    (a0, a1, a2, a3, a4)
}

unsafe fn aead_tag_simd(
    key: *const u8, nonce: *const u8, aad: *const u8, aad_len: u32, ct: *const u8, len: u32, tag: *mut u8,
) {
    let pk = chacha_poly_key_scalar(key, nonce);
    let (kt0, kt1, kt2, kt3) = (pk[0], pk[1], pk[2], pk[3]);
    let (pad0, pad1, pad2, pad3) = (pk[4], pk[5], pk[6], pk[7]);

    let r0 = kt0 & 0x3ff_ffff;
    let r1 = ((kt0 >> 26) | (kt1 << 6)) & 0x3ff_ff03;
    let r2 = ((kt1 >> 20) | (kt2 << 12)) & 0x3ffc_0ff;
    let r3 = ((kt2 >> 14) | (kt3 << 18)) & 0x3f03_fff;
    let r4 = (kt3 >> 8) & 0x0f_ffff;
    let s1 = r1 * 5; let s2 = r2 * 5; let s3 = r3 * 5; let s4 = r4 * 5;
    let r = Limbs5(r0, r1, r2, r3, r4);

    let mut h = Limbs5(0, 0, 0, 0, 0);

    let mut m = aad;
    let mut rem = aad_len as usize;
    while rem >= 16 {
        poly_step(&mut h, r, s1, s2, s3, s4, load32_le(m), load32_le(m.add(4)), load32_le(m.add(8)), load32_le(m.add(12)), 1 << 24);
        m = m.add(16);
        rem -= 16;
    }
    if rem > 0 {
        let mut blk = [0u8; 16];
        for i in 0..rem {
            blk[i] = *m.add(i);
        }
        let bp = blk.as_ptr();
        poly_step(&mut h, r, s1, s2, s3, s4, load32_le(bp), load32_le(bp.add(4)), load32_le(bp.add(8)), load32_le(bp.add(12)), 1 << 24);
    }

    m = ct;
    rem = len as usize;
    if rem >= 128 {
        let p2 = poly_mul_limbs(r, r, s1, s2, s3, s4);
        let p3 = poly_mul_limbs(p2, r, s1, s2, s3, s4);
        let p4 = poly_mul_limbs(p3, r, s1, s2, s3, s4);

        let vr4_0 = u32x4_splat(p4.0); let vr4_1 = u32x4_splat(p4.1);
        let vr4_2 = u32x4_splat(p4.2); let vr4_3 = u32x4_splat(p4.3); let vr4_4 = u32x4_splat(p4.4);
        let vs4_1 = u32x4_splat(p4.1 * 5); let vs4_2 = u32x4_splat(p4.2 * 5);
        let vs4_3 = u32x4_splat(p4.3 * 5); let vs4_4 = u32x4_splat(p4.4 * 5);

        let vmask26 = u32x4_splat(0x3ff_ffff);
        let vmask26_64 = u64x2_splat(0x3ff_ffff);
        let vhibit = u32x4_splat(1 << 24);
        let vfive = u32x4_splat(5);

        // Store blocks (0,1) in high lanes of vh*_a and blocks (2,3) in high lanes of vh*_b
        // so EVERY multiply uses native single-instruction u64x2_extmul_high_u32x4 (0 i64x2.mul!).
        let (mut m0, mut m1, mut m2, mut m3, mut m4) = load4_poly_blocks(m, vmask26, vhibit);
        m0 = u32x4_add(m0, u32x4(h.0, 0, 0, 0));
        m1 = u32x4_add(m1, u32x4(h.1, 0, 0, 0));
        m2 = u32x4_add(m2, u32x4(h.2, 0, 0, 0));
        m3 = u32x4_add(m3, u32x4(h.3, 0, 0, 0));
        m4 = u32x4_add(m4, u32x4(h.4, 0, 0, 0));
        let (mut ha0, mut ha1, mut ha2, mut ha3, mut ha4) = (swap64(m0), swap64(m1), swap64(m2), swap64(m3), swap64(m4));
        let (mut hb0, mut hb1, mut hb2, mut hb3, mut hb4) = (m0, m1, m2, m3, m4);
        m = m.add(64);
        rem -= 64;

        // Store r^4 constants on stack and read via volatile once per 64-byte iteration so LLVM
        // does not hoist zext(vr4) out of the loop and defeat native i64x2.extmul_high_i32x4_u.
        let r4_tbl: [v128; 9] = [
            vr4_0, vr4_1, vr4_2, vr4_3, vr4_4,
            vs4_1, vs4_2, vs4_3, vs4_4,
        ];
        let r4_ptr = r4_tbl.as_ptr();

        while rem >= 64 {
            let (n0, n1, n2, n3, n4) = load4_poly_blocks(m, vmask26, vhibit);
            let k_r0 = core::ptr::read_volatile(r4_ptr);
            let k_r1 = core::ptr::read_volatile(r4_ptr.add(1));
            let k_r2 = core::ptr::read_volatile(r4_ptr.add(2));
            let k_r3 = core::ptr::read_volatile(r4_ptr.add(3));
            let k_r4 = core::ptr::read_volatile(r4_ptr.add(4));
            let k_s1 = core::ptr::read_volatile(r4_ptr.add(5));
            let k_s2 = core::ptr::read_volatile(r4_ptr.add(6));
            let k_s3 = core::ptr::read_volatile(r4_ptr.add(7));
            let k_s4 = core::ptr::read_volatile(r4_ptr.add(8));

            let mut d0l = extmul5_high(ha0, k_r0, ha1, k_s4, ha2, k_s3, ha3, k_s2, ha4, k_s1);
            let mut d0h = extmul5_high(hb0, k_r0, hb1, k_s4, hb2, k_s3, hb3, k_s2, hb4, k_s1);
            let mut d1l = extmul5_high(ha0, k_r1, ha1, k_r0, ha2, k_s4, ha3, k_s3, ha4, k_s2);
            let mut d1h = extmul5_high(hb0, k_r1, hb1, k_r0, hb2, k_s4, hb3, k_s3, hb4, k_s2);
            let mut d2l = extmul5_high(ha0, k_r2, ha1, k_r1, ha2, k_r0, ha3, k_s4, ha4, k_s3);
            let mut d2h = extmul5_high(hb0, k_r2, hb1, k_r1, hb2, k_r0, hb3, k_s4, hb4, k_s3);
            let mut d3l = extmul5_high(ha0, k_r3, ha1, k_r2, ha2, k_r1, ha3, k_r0, ha4, k_s4);
            let mut d3h = extmul5_high(hb0, k_r3, hb1, k_r2, hb2, k_r1, hb3, k_r0, hb4, k_s4);
            let mut d4l = extmul5_high(ha0, k_r4, ha1, k_r3, ha2, k_r2, ha3, k_r1, ha4, k_r0);
            let mut d4h = extmul5_high(hb0, k_r4, hb1, k_r3, hb2, k_r2, hb3, k_r1, hb4, k_r0);

            let mut cl = u64x2_shr(d0l, 26); let mut ch = u64x2_shr(d0h, 26);
            d0l = v128_and(d0l, vmask26_64); d0h = v128_and(d0h, vmask26_64);
            d1l = u64x2_add(d1l, cl); d1h = u64x2_add(d1h, ch);

            cl = u64x2_shr(d1l, 26); ch = u64x2_shr(d1h, 26);
            d1l = v128_and(d1l, vmask26_64); d1h = v128_and(d1h, vmask26_64);
            d2l = u64x2_add(d2l, cl); d2h = u64x2_add(d2h, ch);

            cl = u64x2_shr(d2l, 26); ch = u64x2_shr(d2h, 26);
            d2l = v128_and(d2l, vmask26_64); d2h = v128_and(d2h, vmask26_64);
            d3l = u64x2_add(d3l, cl); d3h = u64x2_add(d3h, ch);

            cl = u64x2_shr(d3l, 26); ch = u64x2_shr(d3h, 26);
            d3l = v128_and(d3l, vmask26_64); d3h = v128_and(d3h, vmask26_64);
            d4l = u64x2_add(d4l, cl); d4h = u64x2_add(d4h, ch);

            cl = u64x2_shr(d4l, 26); ch = u64x2_shr(d4h, 26);
            d4l = v128_and(d4l, vmask26_64); d4h = v128_and(d4h, vmask26_64);

            // Pack (lo, hi) -> high lanes of ha/hb directly via shuffle!
            let c4a = u32x4_shuffle::<0, 2, 0, 2>(cl, cl);
            let c4b = u32x4_shuffle::<0, 2, 0, 2>(ch, ch);
            ha0 = u32x4_add(u32x4_shuffle::<0, 2, 0, 2>(d0l, d0l), u32x4_mul(c4a, vfive));
            hb0 = u32x4_add(u32x4_shuffle::<0, 2, 0, 2>(d0h, d0h), u32x4_mul(c4b, vfive));
            let c0a = u32x4_shr(ha0, 26);
            let c0b = u32x4_shr(hb0, 26);
            ha0 = u32x4_add(v128_and(ha0, vmask26), swap64(n0));
            hb0 = u32x4_add(v128_and(hb0, vmask26), n0);
            ha1 = u32x4_add(u32x4_add(u32x4_shuffle::<0, 2, 0, 2>(d1l, d1l), c0a), swap64(n1));
            hb1 = u32x4_add(u32x4_add(u32x4_shuffle::<0, 2, 0, 2>(d1h, d1h), c0b), n1);
            ha2 = u32x4_add(u32x4_shuffle::<0, 2, 0, 2>(d2l, d2l), swap64(n2));
            hb2 = u32x4_add(u32x4_shuffle::<0, 2, 0, 2>(d2h, d2h), n2);
            ha3 = u32x4_add(u32x4_shuffle::<0, 2, 0, 2>(d3l, d3l), swap64(n3));
            hb3 = u32x4_add(u32x4_shuffle::<0, 2, 0, 2>(d3h, d3h), n3);
            ha4 = u32x4_add(u32x4_shuffle::<0, 2, 0, 2>(d4l, d4l), swap64(n4));
            hb4 = u32x4_add(u32x4_shuffle::<0, 2, 0, 2>(d4h, d4h), n4);

            m = m.add(64);
            rem -= 64;
        }

        let vr0 = u32x4(p4.0, p3.0, p2.0, r.0); let vr0s = swap64(vr0);
        let vr1 = u32x4(p4.1, p3.1, p2.1, r.1); let vr1s = swap64(vr1);
        let vr2 = u32x4(p4.2, p3.2, p2.2, r.2); let vr2s = swap64(vr2);
        let vr3 = u32x4(p4.3, p3.3, p2.3, r.3); let vr3s = swap64(vr3);
        let vr4 = u32x4(p4.4, p3.4, p2.4, r.4); let vr4s = swap64(vr4);
        let vs1 = u32x4_mul(vr1, vfive); let vs1s = swap64(vs1);
        let vs2 = u32x4_mul(vr2, vfive); let vs2s = swap64(vs2);
        let vs3 = u32x4_mul(vr3, vfive); let vs3s = swap64(vs3);
        let vs4 = u32x4_mul(vr4, vfive); let vs4s = swap64(vs4);

        let d0 = extmul5_hsum_sw(hb0,ha0,vr0,vr0s, hb1,ha1,vs4,vs4s, hb2,ha2,vs3,vs3s, hb3,ha3,vs2,vs2s, hb4,ha4,vs1,vs1s);
        let mut d1 = extmul5_hsum_sw(hb0,ha0,vr1,vr1s, hb1,ha1,vr0,vr0s, hb2,ha2,vs4,vs4s, hb3,ha3,vs3,vs3s, hb4,ha4,vs2,vs2s);
        let mut d2 = extmul5_hsum_sw(hb0,ha0,vr2,vr2s, hb1,ha1,vr1,vr1s, hb2,ha2,vr0,vr0s, hb3,ha3,vs4,vs4s, hb4,ha4,vs3,vs3s);
        let mut d3 = extmul5_hsum_sw(hb0,ha0,vr3,vr3s, hb1,ha1,vr2,vr2s, hb2,ha2,vr1,vr1s, hb3,ha3,vr0,vr0s, hb4,ha4,vs4,vs4s);
        let mut d4 = extmul5_hsum_sw(hb0,ha0,vr4,vr4s, hb1,ha1,vr3,vr3s, hb2,ha2,vr2,vr2s, hb3,ha3,vr1,vr1s, hb4,ha4,vr0,vr0s);

        let mut c = (d0 >> 26) as u32; let mut h0 = (d0 as u32) & 0x3ff_ffff; d1 += c as u64;
        c = (d1 >> 26) as u32; let mut h1 = (d1 as u32) & 0x3ff_ffff; d2 += c as u64;
        c = (d2 >> 26) as u32; let h2 = (d2 as u32) & 0x3ff_ffff; d3 += c as u64;
        c = (d3 >> 26) as u32; let h3 = (d3 as u32) & 0x3ff_ffff; d4 += c as u64;
        c = (d4 >> 26) as u32; let h4 = (d4 as u32) & 0x3ff_ffff; h0 += c * 5;
        c = h0 >> 26; h0 &= 0x3ff_ffff; h1 += c;
        h = Limbs5(h0, h1, h2, h3, h4);
    }

    while rem >= 16 {
        poly_step(&mut h, r, s1, s2, s3, s4, load32_le(m), load32_le(m.add(4)), load32_le(m.add(8)), load32_le(m.add(12)), 1 << 24);
        m = m.add(16);
        rem -= 16;
    }
    if rem > 0 {
        let mut blk = [0u8; 16];
        for i in 0..rem {
            blk[i] = *m.add(i);
        }
        let bp = blk.as_ptr();
        poly_step(&mut h, r, s1, s2, s3, s4, load32_le(bp), load32_le(bp.add(4)), load32_le(bp.add(8)), load32_le(bp.add(12)), 1 << 24);
    }

    poly_step(&mut h, r, s1, s2, s3, s4, aad_len, 0, len, 0, 1 << 24);

    let (mut h0, mut h1, mut h2, mut h3, mut h4) = (h.0, h.1, h.2, h.3, h.4);
    let mut c = h1 >> 26; h1 &= 0x3ff_ffff; h2 += c;
    c = h2 >> 26; h2 &= 0x3ff_ffff; h3 += c;
    c = h3 >> 26; h3 &= 0x3ff_ffff; h4 += c;
    c = h4 >> 26; h4 &= 0x3ff_ffff; h0 += c * 5;
    c = h0 >> 26; h0 &= 0x3ff_ffff; h1 += c;

    let mut g0 = h0.wrapping_add(5); c = g0 >> 26; g0 &= 0x3ff_ffff;
    let mut g1 = h1.wrapping_add(c); c = g1 >> 26; g1 &= 0x3ff_ffff;
    let mut g2 = h2.wrapping_add(c); c = g2 >> 26; g2 &= 0x3ff_ffff;
    let mut g3 = h3.wrapping_add(c); c = g3 >> 26; g3 &= 0x3ff_ffff;
    let g4 = h4.wrapping_add(c).wrapping_sub(1 << 26);

    let mask = (g4 >> 31).wrapping_sub(1);
    let nmask = !mask;
    h0 = (h0 & nmask) | (g0 & mask);
    h1 = (h1 & nmask) | (g1 & mask);
    h2 = (h2 & nmask) | (g2 & mask);
    h3 = (h3 & nmask) | (g3 & mask);
    h4 = (h4 & nmask) | (g4 & mask);

    let f0 = ((h0 | (h1 << 26)) as u64) + (pad0 as u64);
    let f1 = (((h1 >> 6) | (h2 << 20)) as u64) + (pad1 as u64) + (f0 >> 32);
    let f2 = (((h2 >> 12) | (h3 << 14)) as u64) + (pad2 as u64) + (f1 >> 32);
    let f3 = (((h3 >> 18) | (h4 << 8)) as u64) + (pad3 as u64) + (f2 >> 32);
    store32_le(tag, f0 as u32);
    store32_le(tag.add(4), f1 as u32);
    store32_le(tag.add(8), f2 as u32);
    store32_le(tag.add(12), f3 as u32);
}

#[no_mangle]
pub extern "C" fn seal(
    key: *const u8, nonce: *const u8, aad: *const u8, aad_len: u32,
    plain: *const u8, len: u32, out: *mut u8, tag: *mut u8,
) -> i32 {
    unsafe {
        stream_xor_simd(key, nonce, plain, len, out);
        aead_tag_simd(key, nonce, aad, aad_len, out, len, tag);
    }
    len as i32
}

#[no_mangle]
pub extern "C" fn open(
    key: *const u8, nonce: *const u8, aad: *const u8, aad_len: u32,
    ct: *const u8, len: u32, tag: *const u8, out: *mut u8,
) -> i32 {
    unsafe {
        let mut expected = [0u8; 16];
        aead_tag_simd(key, nonce, aad, aad_len, ct, len, expected.as_mut_ptr());
        let diff = v128_xor(v128_load(expected.as_ptr() as *const v128), v128_load(tag as *const v128));
        if v128_any_true(diff) {
            return -1;
        }
        stream_xor_simd(key, nonce, ct, len, out);
    }
    len as i32
}
