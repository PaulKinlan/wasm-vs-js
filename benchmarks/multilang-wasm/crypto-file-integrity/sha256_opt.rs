#![no_std]

#[panic_handler]
fn panic(_info: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

// Track B optimized SHA-256 kernel (bit-identical to Track A sha256.rs / FIPS 180-4).
// - Zero-copy multi-block loop in sha256_update with state h0..h7 kept in registers
//   across the entire 64 KiB chunk.
// - Fully unrolled 64-round compression with 16-word circular register window w0..w15,
//   static register rotation (zero h=g;g=f copies), inline immediate K[0..63] constants,
//   unaligned big-endian u32 loads, and reduced-op Ch/Maj expressions.

static mut STATE: [u32; 8] = [0; 8];
static mut BLOCK: [u8; 64] = [0; 64];
static mut BLOCK_LEN: u32 = 0;
static mut TOTAL_LEN: u64 = 0;
static mut DIGEST: [u8; 32] = [0; 32];

#[inline(always)]
unsafe fn load_be32(p: *const u8) -> u32 {
    u32::from_be(core::ptr::read_unaligned(p as *const u32))
}

#[inline(always)]
unsafe fn store_be32(p: *mut u8, x: u32) {
    core::ptr::write_unaligned(p as *mut u32, x.to_be());
}

macro_rules! rnd_init {
    ($a:ident, $b:ident, $c:ident, $d:ident, $e:ident, $f:ident, $g:ident, $h:ident, $w:ident, $k:expr) => {{
        let s1 = $e.rotate_right(6) ^ $e.rotate_right(11) ^ $e.rotate_right(25);
        let ch = $g ^ ($e & ($f ^ $g));
        let t1 = $h.wrapping_add($k).wrapping_add($w).wrapping_add(s1).wrapping_add(ch);
        let s0 = $a.rotate_right(2) ^ $a.rotate_right(13) ^ $a.rotate_right(22);
        let maj = ($a & ($b | $c)) | ($b & $c);
        let t2 = s0.wrapping_add(maj);
        $d = $d.wrapping_add(t1);
        $h = t1.wrapping_add(t2);
    }};
}

macro_rules! rnd_ext {
    ($a:ident, $b:ident, $c:ident, $d:ident, $e:ident, $f:ident, $g:ident, $h:ident,
     $w0:ident, $w1:ident, $w9:ident, $w14:ident, $k:expr) => {{
        let sig0 = $w1.rotate_right(7) ^ $w1.rotate_right(18) ^ ($w1 >> 3);
        let sig1 = $w14.rotate_right(17) ^ $w14.rotate_right(19) ^ ($w14 >> 10);
        $w0 = $w0.wrapping_add(sig0).wrapping_add($w9).wrapping_add(sig1);
        let s1 = $e.rotate_right(6) ^ $e.rotate_right(11) ^ $e.rotate_right(25);
        let ch = $g ^ ($e & ($f ^ $g));
        let t1 = $h.wrapping_add($k).wrapping_add($w0).wrapping_add(s1).wrapping_add(ch);
        let s0 = $a.rotate_right(2) ^ $a.rotate_right(13) ^ $a.rotate_right(22);
        let maj = ($a & ($b | $c)) | ($b & $c);
        let t2 = s0.wrapping_add(maj);
        $d = $d.wrapping_add(t1);
        $h = t1.wrapping_add(t2);
    }};
}

unsafe fn compress_blocks(mut p: *const u8, mut nblocks: u32) {
    let st = core::ptr::addr_of_mut!(STATE) as *mut u32;
    let mut h0 = *st.add(0); let mut h1 = *st.add(1); let mut h2 = *st.add(2); let mut h3 = *st.add(3);
    let mut h4 = *st.add(4); let mut h5 = *st.add(5); let mut h6 = *st.add(6); let mut h7 = *st.add(7);

    while nblocks > 0 {
        nblocks -= 1;
        let mut w0  = load_be32(p.add(0));  let mut w1  = load_be32(p.add(4));
        let mut w2  = load_be32(p.add(8));  let mut w3  = load_be32(p.add(12));
        let mut w4  = load_be32(p.add(16)); let mut w5  = load_be32(p.add(20));
        let mut w6  = load_be32(p.add(24)); let mut w7  = load_be32(p.add(28));
        let mut w8  = load_be32(p.add(32)); let mut w9  = load_be32(p.add(36));
        let mut w10 = load_be32(p.add(40)); let mut w11 = load_be32(p.add(44));
        let mut w12 = load_be32(p.add(48)); let mut w13 = load_be32(p.add(52));
        let mut w14 = load_be32(p.add(56)); let mut w15 = load_be32(p.add(60));
        p = p.add(64);

        let (mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h) = (h0, h1, h2, h3, h4, h5, h6, h7);

        // Rounds 0..15
        rnd_init!(a, b, c, d, e, f, g, h, w0,  0x428a_2f98u32);
        rnd_init!(h, a, b, c, d, e, f, g, w1,  0x7137_4491u32);
        rnd_init!(g, h, a, b, c, d, e, f, w2,  0xb5c0_fbcfu32);
        rnd_init!(f, g, h, a, b, c, d, e, w3,  0xe9b5_dba5u32);
        rnd_init!(e, f, g, h, a, b, c, d, w4,  0x3956_c25bu32);
        rnd_init!(d, e, f, g, h, a, b, c, w5,  0x59f1_11f1u32);
        rnd_init!(c, d, e, f, g, h, a, b, w6,  0x923f_82a4u32);
        rnd_init!(b, c, d, e, f, g, h, a, w7,  0xab1c_5ed5u32);
        rnd_init!(a, b, c, d, e, f, g, h, w8,  0xd807_aa98u32);
        rnd_init!(h, a, b, c, d, e, f, g, w9,  0x1283_5b01u32);
        rnd_init!(g, h, a, b, c, d, e, f, w10, 0x2431_85beu32);
        rnd_init!(f, g, h, a, b, c, d, e, w11, 0x550c_7dc3u32);
        rnd_init!(e, f, g, h, a, b, c, d, w12, 0x72be_5d74u32);
        rnd_init!(d, e, f, g, h, a, b, c, w13, 0x80de_b1feu32);
        rnd_init!(c, d, e, f, g, h, a, b, w14, 0x9bdc_06a7u32);
        rnd_init!(b, c, d, e, f, g, h, a, w15, 0xc19b_f174u32);

        // Rounds 16..31
        rnd_ext!(a, b, c, d, e, f, g, h, w0,  w1,  w9,  w14, 0xe49b_69c1u32);
        rnd_ext!(h, a, b, c, d, e, f, g, w1,  w2,  w10, w15, 0xefbe_4786u32);
        rnd_ext!(g, h, a, b, c, d, e, f, w2,  w3,  w11, w0,  0x0fc1_9dc6u32);
        rnd_ext!(f, g, h, a, b, c, d, e, w3,  w4,  w12, w1,  0x240c_a1ccu32);
        rnd_ext!(e, f, g, h, a, b, c, d, w4,  w5,  w13, w2,  0x2de9_2c6fu32);
        rnd_ext!(d, e, f, g, h, a, b, c, w5,  w6,  w14, w3,  0x4a74_84aau32);
        rnd_ext!(c, d, e, f, g, h, a, b, w6,  w7,  w15, w4,  0x5cb0_a9dcu32);
        rnd_ext!(b, c, d, e, f, g, h, a, w7,  w8,  w0,  w5,  0x76f9_88dau32);
        rnd_ext!(a, b, c, d, e, f, g, h, w8,  w9,  w1,  w6,  0x983e_5152u32);
        rnd_ext!(h, a, b, c, d, e, f, g, w9,  w10, w2,  w7,  0xa831_c66du32);
        rnd_ext!(g, h, a, b, c, d, e, f, w10, w11, w3,  w8,  0xb003_27c8u32);
        rnd_ext!(f, g, h, a, b, c, d, e, w11, w12, w4,  w9,  0xbf59_7fc7u32);
        rnd_ext!(e, f, g, h, a, b, c, d, w12, w13, w5,  w10, 0xc6e0_0bf3u32);
        rnd_ext!(d, e, f, g, h, a, b, c, w13, w14, w6,  w11, 0xd5a7_9147u32);
        rnd_ext!(c, d, e, f, g, h, a, b, w14, w15, w7,  w12, 0x06ca_6351u32);
        rnd_ext!(b, c, d, e, f, g, h, a, w15, w0,  w8,  w13, 0x1429_2967u32);

        // Rounds 32..47
        rnd_ext!(a, b, c, d, e, f, g, h, w0,  w1,  w9,  w14, 0x27b7_0a85u32);
        rnd_ext!(h, a, b, c, d, e, f, g, w1,  w2,  w10, w15, 0x2e1b_2138u32);
        rnd_ext!(g, h, a, b, c, d, e, f, w2,  w3,  w11, w0,  0x4d2c_6dfcu32);
        rnd_ext!(f, g, h, a, b, c, d, e, w3,  w4,  w12, w1,  0x5338_0d13u32);
        rnd_ext!(e, f, g, h, a, b, c, d, w4,  w5,  w13, w2,  0x650a_7354u32);
        rnd_ext!(d, e, f, g, h, a, b, c, w5,  w6,  w14, w3,  0x766a_0abbu32);
        rnd_ext!(c, d, e, f, g, h, a, b, w6,  w7,  w15, w4,  0x81c2_c92eu32);
        rnd_ext!(b, c, d, e, f, g, h, a, w7,  w8,  w0,  w5,  0x9272_2c85u32);
        rnd_ext!(a, b, c, d, e, f, g, h, w8,  w9,  w1,  w6,  0xa2bf_e8a1u32);
        rnd_ext!(h, a, b, c, d, e, f, g, w9,  w10, w2,  w7,  0xa81a_664bu32);
        rnd_ext!(g, h, a, b, c, d, e, f, w10, w11, w3,  w8,  0xc24b_8b70u32);
        rnd_ext!(f, g, h, a, b, c, d, e, w11, w12, w4,  w9,  0xc76c_51a3u32);
        rnd_ext!(e, f, g, h, a, b, c, d, w12, w13, w5,  w10, 0xd192_e819u32);
        rnd_ext!(d, e, f, g, h, a, b, c, w13, w14, w6,  w11, 0xd699_0624u32);
        rnd_ext!(c, d, e, f, g, h, a, b, w14, w15, w7,  w12, 0xf40e_3585u32);
        rnd_ext!(b, c, d, e, f, g, h, a, w15, w0,  w8,  w13, 0x106a_a070u32);

        // Rounds 48..63
        rnd_ext!(a, b, c, d, e, f, g, h, w0,  w1,  w9,  w14, 0x19a4_c116u32);
        rnd_ext!(h, a, b, c, d, e, f, g, w1,  w2,  w10, w15, 0x1e37_6c08u32);
        rnd_ext!(g, h, a, b, c, d, e, f, w2,  w3,  w11, w0,  0x2748_774cu32);
        rnd_ext!(f, g, h, a, b, c, d, e, w3,  w4,  w12, w1,  0x34b0_bcb5u32);
        rnd_ext!(e, f, g, h, a, b, c, d, w4,  w5,  w13, w2,  0x391c_0cb3u32);
        rnd_ext!(d, e, f, g, h, a, b, c, w5,  w6,  w14, w3,  0x4ed8_aa4au32);
        rnd_ext!(c, d, e, f, g, h, a, b, w6,  w7,  w15, w4,  0x5b9c_ca4fu32);
        rnd_ext!(b, c, d, e, f, g, h, a, w7,  w8,  w0,  w5,  0x682e_6ff3u32);
        rnd_ext!(a, b, c, d, e, f, g, h, w8,  w9,  w1,  w6,  0x748f_82eeu32);
        rnd_ext!(h, a, b, c, d, e, f, g, w9,  w10, w2,  w7,  0x78a5_636fu32);
        rnd_ext!(g, h, a, b, c, d, e, f, w10, w11, w3,  w8,  0x84c8_7814u32);
        rnd_ext!(f, g, h, a, b, c, d, e, w11, w12, w4,  w9,  0x8cc7_0208u32);
        rnd_ext!(e, f, g, h, a, b, c, d, w12, w13, w5,  w10, 0x90be_fffau32);
        rnd_ext!(d, e, f, g, h, a, b, c, w13, w14, w6,  w11, 0xa450_6cebu32);
        rnd_ext!(c, d, e, f, g, h, a, b, w14, w15, w7,  w12, 0xbef9_a3f7u32);
        rnd_ext!(b, c, d, e, f, g, h, a, w15, w0,  w8,  w13, 0xc671_78f2u32);

        h0 = h0.wrapping_add(a); h1 = h1.wrapping_add(b); h2 = h2.wrapping_add(c); h3 = h3.wrapping_add(d);
        h4 = h4.wrapping_add(e); h5 = h5.wrapping_add(f); h6 = h6.wrapping_add(g); h7 = h7.wrapping_add(h);
    }

    *st.add(0) = h0; *st.add(1) = h1; *st.add(2) = h2; *st.add(3) = h3;
    *st.add(4) = h4; *st.add(5) = h5; *st.add(6) = h6; *st.add(7) = h7;
}

#[no_mangle]
pub extern "C" fn sha256_reset() {
    unsafe {
        STATE = [
            0x6a09_e667, 0xbb67_ae85, 0x3c6e_f372, 0xa54f_f53a,
            0x510e_527f, 0x9b05_688c, 0x1f83_d9ab, 0x5be0_cd19,
        ];
        BLOCK_LEN = 0;
        TOTAL_LEN = 0;
    }
}

#[no_mangle]
pub unsafe extern "C" fn sha256_update(mut data: *const u8, mut len: u32) {
    TOTAL_LEN = TOTAL_LEN.wrapping_add(len as u64);
    let blk = core::ptr::addr_of_mut!(BLOCK) as *mut u8;
    let bl = BLOCK_LEN;
    if bl != 0 {
        let need = 64 - bl;
        if len < need {
            core::ptr::copy_nonoverlapping(data, blk.add(bl as usize), len as usize);
            BLOCK_LEN = bl + len;
            return;
        }
        core::ptr::copy_nonoverlapping(data, blk.add(bl as usize), need as usize);
        compress_blocks(blk, 1);
        data = data.add(need as usize);
        len -= need;
        BLOCK_LEN = 0;
    }
    if len >= 64 {
        let nblocks = len >> 6;
        compress_blocks(data, nblocks);
        let consumed = (nblocks << 6) as usize;
        data = data.add(consumed);
        len -= consumed as u32;
    }
    if len > 0 {
        core::ptr::copy_nonoverlapping(data, blk, len as usize);
    }
    BLOCK_LEN = len;
}

#[no_mangle]
pub unsafe extern "C" fn sha256_finish() -> u32 {
    let blk = core::ptr::addr_of_mut!(BLOCK) as *mut u8;
    let bit_len = TOTAL_LEN.wrapping_mul(8);
    let mut bl = BLOCK_LEN as usize;
    *blk.add(bl) = 0x80;
    bl += 1;
    if bl > 56 {
        while bl < 64 {
            *blk.add(bl) = 0;
            bl += 1;
        }
        compress_blocks(blk, 1);
        bl = 0;
    }
    while bl < 56 {
        *blk.add(bl) = 0;
        bl += 1;
    }
    store_be32(blk.add(56), (bit_len >> 32) as u32);
    store_be32(blk.add(60), bit_len as u32);
    compress_blocks(blk, 1);
    BLOCK_LEN = 0;
    let dig = core::ptr::addr_of_mut!(DIGEST) as *mut u8;
    let st = core::ptr::addr_of!(STATE) as *const u32;
    for i in 0..8 {
        store_be32(dig.add(i * 4), *st.add(i));
    }
    dig as usize as u32
}
