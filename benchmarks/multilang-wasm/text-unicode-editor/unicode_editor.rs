#![no_std]

use core::ptr::addr_of_mut;

#[panic_handler]
fn panic(_info: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

// Deterministic Unicode 15.1 Editor Pipeline — Rust / Linear-Memory Wasm
//
// Bit-identical mirror of public/benchmarks/text-unicode-editor/engine.js.

const MAX_IN_CP: usize = 65536;
const MAX_NFD_CP: usize = 262144;
const MAX_NFC_CP: usize = 131072;
const MAX_FOLD_CP: usize = 262144;

const S_BASE: u32 = 0xac00;
const L_BASE: u32 = 0x1100;
const V_BASE: u32 = 0x1161;
const T_BASE: u32 = 0x11a7;
const L_COUNT: u32 = 19;
const V_COUNT: u32 = 21;
const T_COUNT: u32 = 28;
const N_COUNT: u32 = V_COUNT * T_COUNT;
const S_COUNT: u32 = L_COUNT * N_COUNT;

const GCB_OTHER: u8 = 0;
const GCB_CR: u8 = 1;
const GCB_LF: u8 = 2;
const GCB_CONTROL: u8 = 3;
const GCB_EXTEND: u8 = 4;
const GCB_ZWJ: u8 = 5;
const GCB_RI: u8 = 6;
const GCB_PREPEND: u8 = 7;
const GCB_SPACING_MARK: u8 = 8;
const GCB_L: u8 = 9;
const GCB_V: u8 = 10;
const GCB_T: u8 = 11;
const GCB_LV: u8 = 12;
const GCB_LVT: u8 = 13;

const INCB_NONE: u8 = 0;
const INCB_LINKER: u8 = 1;
const INCB_CONSONANT: u8 = 2;
const INCB_EXTEND: u8 = 3;

static mut INPUT_BUF: [u32; MAX_IN_CP] = [0; MAX_IN_CP];
static mut NFD_BUF: [u32; MAX_NFD_CP] = [0; MAX_NFD_CP];
static mut NFC_BUF: [u32; MAX_NFC_CP] = [0; MAX_NFC_CP];
static mut FOLD_BUF: [u32; MAX_FOLD_CP] = [0; MAX_FOLD_CP];
static mut GCB_BUF: [u8; MAX_NFC_CP] = [0; MAX_NFC_CP];
static mut INCB_BUF: [u8; MAX_NFC_CP] = [0; MAX_NFC_CP];
static mut EXT_PICT_BUF: [u8; MAX_NFC_CP] = [0; MAX_NFC_CP];
static mut RESULT_BUF: [u32; 6] = [0; 6];

const CANON_DECOMP_LEN: usize = 76;
static CANON_DECOMP: [u32; CANON_DECOMP_LEN * 3] = [
    0x00c0, 0x0041, 0x0300,
    0x00c1, 0x0041, 0x0301,
    0x00c2, 0x0041, 0x0302,
    0x00c3, 0x0041, 0x0303,
    0x00c4, 0x0041, 0x0308,
    0x00c5, 0x0041, 0x030a,
    0x00c7, 0x0043, 0x0327,
    0x00c8, 0x0045, 0x0300,
    0x00c9, 0x0045, 0x0301,
    0x00ca, 0x0045, 0x0302,
    0x00cb, 0x0045, 0x0308,
    0x00cc, 0x0049, 0x0300,
    0x00cd, 0x0049, 0x0301,
    0x00ce, 0x0049, 0x0302,
    0x00cf, 0x0049, 0x0308,
    0x00d1, 0x004e, 0x0303,
    0x00d2, 0x004f, 0x0300,
    0x00d3, 0x004f, 0x0301,
    0x00d4, 0x004f, 0x0302,
    0x00d5, 0x004f, 0x0303,
    0x00d6, 0x004f, 0x0308,
    0x00d9, 0x0055, 0x0300,
    0x00da, 0x0055, 0x0301,
    0x00db, 0x0055, 0x0302,
    0x00dc, 0x0055, 0x0308,
    0x00dd, 0x0059, 0x0301,
    0x00e0, 0x0061, 0x0300,
    0x00e1, 0x0061, 0x0301,
    0x00e2, 0x0061, 0x0302,
    0x00e3, 0x0061, 0x0303,
    0x00e4, 0x0061, 0x0308,
    0x00e5, 0x0061, 0x030a,
    0x00e7, 0x0063, 0x0327,
    0x00e8, 0x0065, 0x0300,
    0x00e9, 0x0065, 0x0301,
    0x00ea, 0x0065, 0x0302,
    0x00eb, 0x0065, 0x0308,
    0x00ec, 0x0069, 0x0300,
    0x00ed, 0x0069, 0x0301,
    0x00ee, 0x0069, 0x0302,
    0x00ef, 0x0069, 0x0308,
    0x00f1, 0x006e, 0x0303,
    0x00f2, 0x006f, 0x0300,
    0x00f3, 0x006f, 0x0301,
    0x00f4, 0x006f, 0x0302,
    0x00f5, 0x006f, 0x0303,
    0x00f6, 0x006f, 0x0308,
    0x00f9, 0x0075, 0x0300,
    0x00fa, 0x0075, 0x0301,
    0x00fb, 0x0075, 0x0302,
    0x00fc, 0x0075, 0x0308,
    0x00fd, 0x0079, 0x0301,
    0x00ff, 0x0079, 0x0308,
    0x011e, 0x0047, 0x0306,
    0x011f, 0x0067, 0x0306,
    0x0130, 0x0049, 0x0307,
    0x0386, 0x0391, 0x0301,
    0x0388, 0x0395, 0x0301,
    0x0389, 0x0397, 0x0301,
    0x038a, 0x0399, 0x0301,
    0x038c, 0x039f, 0x0301,
    0x038e, 0x03a5, 0x0301,
    0x038f, 0x03a9, 0x0301,
    0x03aa, 0x0399, 0x0308,
    0x03ab, 0x03a5, 0x0308,
    0x03ac, 0x03b1, 0x0301,
    0x03ad, 0x03b5, 0x0301,
    0x03ae, 0x03b7, 0x0301,
    0x03af, 0x03b9, 0x0301,
    0x03ca, 0x03b9, 0x0308,
    0x03cb, 0x03c5, 0x0308,
    0x03cc, 0x03bf, 0x0301,
    0x03cd, 0x03c5, 0x0301,
    0x03ce, 0x03c9, 0x0301,
    0x1e92, 0x005a, 0x0323,
    0x1e93, 0x007a, 0x0323,
];

const CANON_COMP_LEN: usize = 76;
static CANON_COMP: [u32; CANON_COMP_LEN * 2] = [
    0x00410300, 0x00c0,
    0x00410301, 0x00c1,
    0x00410302, 0x00c2,
    0x00410303, 0x00c3,
    0x00410308, 0x00c4,
    0x0041030a, 0x00c5,
    0x00430327, 0x00c7,
    0x00450300, 0x00c8,
    0x00450301, 0x00c9,
    0x00450302, 0x00ca,
    0x00450308, 0x00cb,
    0x00470306, 0x011e,
    0x00490300, 0x00cc,
    0x00490301, 0x00cd,
    0x00490302, 0x00ce,
    0x00490307, 0x0130,
    0x00490308, 0x00cf,
    0x004e0303, 0x00d1,
    0x004f0300, 0x00d2,
    0x004f0301, 0x00d3,
    0x004f0302, 0x00d4,
    0x004f0303, 0x00d5,
    0x004f0308, 0x00d6,
    0x00550300, 0x00d9,
    0x00550301, 0x00da,
    0x00550302, 0x00db,
    0x00550308, 0x00dc,
    0x00590301, 0x00dd,
    0x005a0323, 0x1e92,
    0x00610300, 0x00e0,
    0x00610301, 0x00e1,
    0x00610302, 0x00e2,
    0x00610303, 0x00e3,
    0x00610308, 0x00e4,
    0x0061030a, 0x00e5,
    0x00630327, 0x00e7,
    0x00650300, 0x00e8,
    0x00650301, 0x00e9,
    0x00650302, 0x00ea,
    0x00650308, 0x00eb,
    0x00670306, 0x011f,
    0x00690300, 0x00ec,
    0x00690301, 0x00ed,
    0x00690302, 0x00ee,
    0x00690308, 0x00ef,
    0x006e0303, 0x00f1,
    0x006f0300, 0x00f2,
    0x006f0301, 0x00f3,
    0x006f0302, 0x00f4,
    0x006f0303, 0x00f5,
    0x006f0308, 0x00f6,
    0x00750300, 0x00f9,
    0x00750301, 0x00fa,
    0x00750302, 0x00fb,
    0x00750308, 0x00fc,
    0x00790301, 0x00fd,
    0x00790308, 0x00ff,
    0x007a0323, 0x1e93,
    0x03910301, 0x0386,
    0x03950301, 0x0388,
    0x03970301, 0x0389,
    0x03990301, 0x038a,
    0x03990308, 0x03aa,
    0x039f0301, 0x038c,
    0x03a50301, 0x038e,
    0x03a50308, 0x03ab,
    0x03a90301, 0x038f,
    0x03b10301, 0x03ac,
    0x03b50301, 0x03ad,
    0x03b70301, 0x03ae,
    0x03b90301, 0x03af,
    0x03b90308, 0x03ca,
    0x03bf0301, 0x03cc,
    0x03c50301, 0x03cd,
    0x03c50308, 0x03cb,
    0x03c90301, 0x03ce,
];

static NEEDLE_0: [u32; 7] = [0x73, 0x74, 0x72, 0x61, 0x73, 0x73, 0x65];
static NEEDLE_1: [u32; 7] = [0x66, 0x69, 0x61, 0x6e, 0x63, 0xe9, 0x65];
static NEEDLE_2: [u32; 7] = [0x03c3, 0x03af, 0x03c3, 0x03c5, 0x03c6, 0x03bf, 0x03c3];
static NEEDLE_3: [u32; 2] = [0xd55c, 0xae00];

#[inline(always)]
fn fnv_mix_u32(mut h: u32, v: u32) -> u32 {
    h = (h ^ (v & 0xff)).wrapping_mul(0x01000193);
    h = (h ^ ((v >> 8) & 0xff)).wrapping_mul(0x01000193);
    h = (h ^ ((v >> 16) & 0xff)).wrapping_mul(0x01000193);
    h = (h ^ ((v >> 24) & 0xff)).wrapping_mul(0x01000193);
    h
}

#[inline(always)]
fn get_ccc(cp: u32) -> u32 {
    if cp < 0x0300 {
        return 0;
    }
    if cp <= 0x036f {
        if cp <= 0x0314 { return 230; }
        if cp == 0x0315 { return 232; }
        if cp <= 0x0319 { return 220; }
        if cp == 0x031a { return 232; }
        if cp == 0x031b { return 216; }
        if cp <= 0x0320 { return 220; }
        if cp <= 0x0322 { return 202; }
        if cp <= 0x0326 { return 220; }
        if cp <= 0x0328 { return 202; }
        if cp <= 0x0333 { return 220; }
        if cp <= 0x0338 { return 1; }
        if cp <= 0x033c { return 220; }
        if cp <= 0x0344 { return 230; }
        if cp == 0x0345 { return 240; }
        if cp <= 0x034c { return 230; }
        if cp <= 0x034e { return 220; }
        if cp == 0x034f { return 0; }
        if cp <= 0x0352 { return 230; }
        if cp <= 0x0356 { return 220; }
        if cp == 0x0357 { return 230; }
        if cp == 0x0358 { return 232; }
        if cp <= 0x035a { return 220; }
        if cp == 0x035b { return 230; }
        if cp == 0x035c { return 233; }
        if cp <= 0x035e { return 234; }
        if cp == 0x035f { return 233; }
        if cp <= 0x0361 { return 234; }
        if cp == 0x0362 { return 233; }
        return 230;
    }
    if cp >= 0x05b0 && cp <= 0x05c2 {
        if cp <= 0x05bb { return 10 + (cp - 0x05b0); }
        if cp == 0x05bc { return 21; }
        if cp == 0x05bd { return 22; }
        if cp == 0x05bf { return 23; }
        if cp == 0x05c1 { return 24; }
        if cp == 0x05c2 { return 25; }
        return 0;
    }
    if cp == 0x094d || cp == 0x09cd || cp == 0x0acd
        || cp == 0x0b4d || cp == 0x0bcd || cp == 0x0c4d || cp == 0x0d4d
    {
        return 9;
    }
    0
}

#[inline(always)]
fn canon_decomp_index(cp: u32) -> i32 {
    if cp < 0x00c0 || cp > 0x1e93 {
        return -1;
    }
    let mut lo: i32 = 0;
    let mut hi: i32 = (CANON_DECOMP_LEN as i32) - 1;
    while lo <= hi {
        let mid = (lo + hi) >> 1;
        let key = CANON_DECOMP[(mid as usize) * 3];
        if cp < key {
            hi = mid - 1;
        } else if cp > key {
            lo = mid + 1;
        } else {
            return mid;
        }
    }
    -1
}

#[inline(always)]
fn canon_compose(a: u32, b: u32) -> u32 {
    if a >= L_BASE && a < L_BASE + L_COUNT && b >= V_BASE && b < V_BASE + V_COUNT {
        return S_BASE + (a - L_BASE) * N_COUNT + (b - V_BASE) * T_COUNT;
    }
    if a >= S_BASE && a < S_BASE + S_COUNT {
        let s_idx = a - S_BASE;
        if (s_idx % T_COUNT) == 0 && b > T_BASE && b < T_BASE + T_COUNT {
            return a + (b - T_BASE);
        }
    }
    if b < 0x0300 || b > 0x0327 || a > 0x03ff {
        return 0;
    }
    let target = (a << 16) | b;
    let mut lo: i32 = 0;
    let mut hi: i32 = (CANON_COMP_LEN as i32) - 1;
    while lo <= hi {
        let mid = (lo + hi) >> 1;
        let key = CANON_COMP[(mid as usize) * 2];
        if target < key {
            hi = mid - 1;
        } else if target > key {
            lo = mid + 1;
        } else {
            return CANON_COMP[(mid as usize) * 2 + 1];
        }
    }
    0
}

#[inline(always)]
fn get_gcb(cp: u32) -> u8 {
    if cp == 0x000d { return GCB_CR; }
    if cp == 0x000a { return GCB_LF; }
    if cp < 0x0020 || (cp >= 0x007f && cp <= 0x009f) || cp == 0x200b || cp == 0x2028 || cp == 0x2029 {
        return GCB_CONTROL;
    }
    if cp < 0x0300 { return GCB_OTHER; }
    if cp <= 0x036f { return GCB_EXTEND; }
    if cp >= 0x0591 && cp <= 0x05c7 {
        if cp <= 0x05bd || cp == 0x05bf || cp == 0x05c1 || cp == 0x05c2 || cp == 0x05c4 || cp == 0x05c5 || cp == 0x05c7 {
            return GCB_EXTEND;
        }
        return GCB_OTHER;
    }
    if cp >= 0x0600 && cp <= 0x0605 { return GCB_PREPEND; }
    if (cp >= 0x064b && cp <= 0x065f) || cp == 0x0670 { return GCB_EXTEND; }
    if cp == 0x06dd || cp == 0x070f || cp == 0x0890 || cp == 0x0891 || cp == 0x08e2 {
        return GCB_PREPEND;
    }

    if cp >= 0x0900 && cp <= 0x0d7f {
        if cp == 0x0901 || cp == 0x0902 || cp == 0x093c
            || (cp >= 0x0941 && cp <= 0x0948) || cp == 0x094d
            || (cp >= 0x0951 && cp <= 0x0957) || cp == 0x0962 || cp == 0x0963
        {
            return GCB_EXTEND;
        }
        if cp == 0x0903 || cp == 0x093b || (cp >= 0x093e && cp <= 0x0940)
            || (cp >= 0x0949 && cp <= 0x094c) || cp == 0x094e || cp == 0x094f
        {
            return GCB_SPACING_MARK;
        }
        if cp == 0x0981 || cp == 0x09bc || cp == 0x09be
            || (cp >= 0x09c1 && cp <= 0x09c4) || cp == 0x09cd || cp == 0x09d7
            || cp == 0x09e2 || cp == 0x09e3
        {
            return GCB_EXTEND;
        }
        if cp == 0x0982 || cp == 0x0983 || cp == 0x09bf || cp == 0x09c0
            || cp == 0x09c7 || cp == 0x09c8 || cp == 0x09cb || cp == 0x09cc
        {
            return GCB_SPACING_MARK;
        }
        if cp == 0x0b82 || cp == 0x0bbe || cp == 0x0bc0 || cp == 0x0bcd || cp == 0x0bd7 {
            return GCB_EXTEND;
        }
        if cp == 0x0bbf || cp == 0x0bc1 || cp == 0x0bc2
            || (cp >= 0x0bc6 && cp <= 0x0bc8) || (cp >= 0x0bca && cp <= 0x0bcc)
        {
            return GCB_SPACING_MARK;
        }
        if cp == 0x0c00 || cp == 0x0c04 || cp == 0x0c3c
            || (cp >= 0x0c3e && cp <= 0x0c40) || (cp >= 0x0c46 && cp <= 0x0c48)
            || (cp >= 0x0c4a && cp <= 0x0c4d) || cp == 0x0c55 || cp == 0x0c56
            || cp == 0x0c62 || cp == 0x0c63
        {
            return GCB_EXTEND;
        }
        if (cp >= 0x0c01 && cp <= 0x0c03) || (cp >= 0x0c41 && cp <= 0x0c44) {
            return GCB_SPACING_MARK;
        }
        if cp == 0x0d00 || cp == 0x0d01 || cp == 0x0d3b || cp == 0x0d3c || cp == 0x0d3e
            || (cp >= 0x0d41 && cp <= 0x0d44) || cp == 0x0d4d || cp == 0x0d57
            || cp == 0x0d62 || cp == 0x0d63
        {
            return GCB_EXTEND;
        }
        if cp == 0x0d02 || cp == 0x0d03 || cp == 0x0d3f || cp == 0x0d40
            || (cp >= 0x0d46 && cp <= 0x0d48) || (cp >= 0x0d4a && cp <= 0x0d4c)
        {
            return GCB_SPACING_MARK;
        }
        if cp == 0x0d4e { return GCB_PREPEND; }
        return GCB_OTHER;
    }

    if cp >= 0x1100 && cp <= 0x11ff {
        if cp <= 0x115f { return GCB_L; }
        if cp <= 0x11a7 { return GCB_V; }
        return GCB_T;
    }
    if cp == 0x200c { return GCB_EXTEND; }
    if cp == 0x200d { return GCB_ZWJ; }
    if cp >= 0xa960 && cp <= 0xa97c { return GCB_L; }
    if cp >= S_BASE && cp < S_BASE + S_COUNT {
        return if ((cp - S_BASE) % T_COUNT) == 0 { GCB_LV } else { GCB_LVT };
    }
    if cp >= 0xd7b0 && cp <= 0xd7c6 { return GCB_V; }
    if cp >= 0xd7cb && cp <= 0xd7fb { return GCB_T; }
    if cp >= 0xfe00 && cp <= 0xfe0f { return GCB_EXTEND; }
    if cp >= 0x1f1e6 && cp <= 0x1f1ff { return GCB_RI; }
    if cp >= 0x1f3fb && cp <= 0x1f3ff { return GCB_EXTEND; }
    if cp >= 0xe0100 && cp <= 0xe01ef { return GCB_EXTEND; }
    GCB_OTHER
}

#[inline(always)]
fn get_incb(cp: u32, gcb: u8) -> u8 {
    if cp == 0x094d || cp == 0x09cd || cp == 0x0acd
        || cp == 0x0b4d || cp == 0x0c4d || cp == 0x0d4d
    {
        return INCB_LINKER;
    }
    if (cp >= 0x0915 && cp <= 0x0939) || (cp >= 0x0958 && cp <= 0x095f)
        || (cp >= 0x0995 && cp <= 0x09b9) || (cp >= 0x0a95 && cp <= 0x0ab9)
        || (cp >= 0x0b15 && cp <= 0x0b39) || (cp >= 0x0c15 && cp <= 0x0c39)
        || (cp >= 0x0d15 && cp <= 0x0d3a)
    {
        return INCB_CONSONANT;
    }
    if cp == 0x200c || cp == 0x200d || gcb == GCB_EXTEND {
        return INCB_EXTEND;
    }
    INCB_NONE
}

#[inline(always)]
fn is_extended_pictographic(cp: u32) -> u8 {
    if cp < 0x2600 { return 0; }
    if cp <= 0x27bf { return 1; }
    if cp >= 0x1f300 && cp <= 0x1f5ff {
        if cp >= 0x1f3fb && cp <= 0x1f3ff { return 0; }
        return 1;
    }
    if cp >= 0x1f600 && cp <= 0x1f64f { return 1; }
    if cp >= 0x1f680 && cp <= 0x1f6ff { return 1; }
    if cp >= 0x1f900 && cp <= 0x1f9ff { return 1; }
    if cp >= 0x1fa70 && cp <= 0x1faff { return 1; }
    0
}

fn search_needle(fold: &[u32], needle: &[u32], needle_idx: u32, h: &mut u32) -> u32 {
    let folded_len = fold.len();
    let nlen = needle.len();
    let mut hits: u32 = 0;
    if folded_len >= nlen {
        let limit = folded_len - nlen;
        let first = needle[0];
        let mut i: usize = 0;
        while i <= limit {
            if fold[i] == first {
                let mut matched = true;
                let mut j: usize = 1;
                while j < nlen {
                    if fold[i + j] != needle[j] {
                        matched = false;
                        break;
                    }
                    j += 1;
                }
                if matched {
                    hits += 1;
                    *h = fnv_mix_u32(*h, (needle_idx << 24) | (i as u32));
                }
            }
            i += 1;
        }
    }
    hits
}

#[no_mangle]
pub extern "C" fn get_input_ptr() -> u32 {
    addr_of_mut!(INPUT_BUF) as u32
}

#[no_mangle]
pub extern "C" fn get_result_ptr() -> u32 {
    addr_of_mut!(RESULT_BUF) as u32
}

#[no_mangle]
pub extern "C" fn unicode_editor(mut cp_len: u32) -> u32 {
    if (cp_len as usize) > MAX_IN_CP {
        cp_len = MAX_IN_CP as u32;
    }
    let len = cp_len as usize;

    unsafe {
        let input = core::slice::from_raw_parts(addr_of_mut!(INPUT_BUF) as *const u32, len);
        let nfd = core::slice::from_raw_parts_mut(addr_of_mut!(NFD_BUF) as *mut u32, MAX_NFD_CP);
        let nfc = core::slice::from_raw_parts_mut(addr_of_mut!(NFC_BUF) as *mut u32, MAX_NFC_CP);
        let fold = core::slice::from_raw_parts_mut(addr_of_mut!(FOLD_BUF) as *mut u32, MAX_FOLD_CP);
        let gcb = core::slice::from_raw_parts_mut(addr_of_mut!(GCB_BUF) as *mut u8, MAX_NFC_CP);
        let incb = core::slice::from_raw_parts_mut(addr_of_mut!(INCB_BUF) as *mut u8, MAX_NFC_CP);
        let ext_pict = core::slice::from_raw_parts_mut(addr_of_mut!(EXT_PICT_BUF) as *mut u8, MAX_NFC_CP);
        let result = core::slice::from_raw_parts_mut(addr_of_mut!(RESULT_BUF) as *mut u32, 6);

        // 1. Canonical NFD decomposition
        let mut nfd_len: usize = 0;
        let mut i: usize = 0;
        while i < len {
            let cp = input[i];
            if cp >= S_BASE && cp < S_BASE + S_COUNT {
                let s_idx = cp - S_BASE;
                let l = L_BASE + (s_idx / N_COUNT);
                let v = V_BASE + ((s_idx % N_COUNT) / T_COUNT);
                let t = T_BASE + (s_idx % T_COUNT);
                nfd[nfd_len] = l;
                nfd_len += 1;
                nfd[nfd_len] = v;
                nfd_len += 1;
                if t != T_BASE {
                    nfd[nfd_len] = t;
                    nfd_len += 1;
                }
            } else {
                let idx = canon_decomp_index(cp);
                if idx >= 0 {
                    let base = (idx as usize) * 3;
                    nfd[nfd_len] = CANON_DECOMP[base + 1];
                    nfd_len += 1;
                    nfd[nfd_len] = CANON_DECOMP[base + 2];
                    nfd_len += 1;
                } else {
                    nfd[nfd_len] = cp;
                    nfd_len += 1;
                }
            }
            i += 1;
        }

        // 2. Canonical Combining Class (CCC) bubble reorder
        let mut idx_ccc: usize = 1;
        while idx_ccc < nfd_len {
            let ccc = get_ccc(nfd[idx_ccc]);
            if ccc != 0 {
                let mut cur = idx_ccc;
                while cur > 0 {
                    let prev_ccc = get_ccc(nfd[cur - 1]);
                    if prev_ccc == 0 || prev_ccc <= ccc {
                        break;
                    }
                    let tmp = nfd[cur - 1];
                    nfd[cur - 1] = nfd[cur];
                    nfd[cur] = tmp;
                    cur -= 1;
                }
            }
            idx_ccc += 1;
        }

        // 3. Canonical NFC composition
        let mut nfc_len: usize = 0;
        if nfd_len > 0 {
            nfc[0] = nfd[0];
            nfc_len = 1;
            let mut starter_idx: usize = 0;
            let mut starter = nfd[0];
            let mut prev_ccc = get_ccc(starter);
            let mut k: usize = 1;
            while k < nfd_len {
                let ch = nfd[k];
                let ccc = get_ccc(ch);
                let composed = if prev_ccc == 0 || prev_ccc < ccc {
                    canon_compose(starter, ch)
                } else {
                    0
                };
                if composed != 0 {
                    nfc[starter_idx] = composed;
                    starter = composed;
                } else {
                    if ccc == 0 {
                        starter_idx = nfc_len;
                        starter = ch;
                    }
                    nfc[nfc_len] = ch;
                    nfc_len += 1;
                    prev_ccc = ccc;
                }
                k += 1;
            }
        }

        let mut h: u32 = 0x811c9dc5;
        let mut m: usize = 0;
        while m < nfd_len {
            h = fnv_mix_u32(h, nfd[m]);
            m += 1;
        }
        h = fnv_mix_u32(h, nfd_len as u32);
        m = 0;
        while m < nfc_len {
            h = fnv_mix_u32(h, nfc[m]);
            m += 1;
        }
        h = fnv_mix_u32(h, nfc_len as u32);

        // 4. UAX #29 Extended Grapheme Cluster segmentation
        m = 0;
        while m < nfc_len {
            let cp = nfc[m];
            let g = get_gcb(cp);
            gcb[m] = g;
            incb[m] = get_incb(cp, g);
            ext_pict[m] = is_extended_pictographic(cp);
            m += 1;
        }
        let mut grapheme_count: u32 = 0;
        if nfc_len > 0 {
            grapheme_count = 1;
            h = fnv_mix_u32(h, 0);
            let mut gi: usize = 1;
            while gi < nfc_len {
                let before = gcb[gi - 1];
                let after = gcb[gi];
                let mut should_break = true;
                if before == GCB_CR && after == GCB_LF {
                    should_break = false;
                } else if before == GCB_CONTROL || before == GCB_CR || before == GCB_LF
                    || after == GCB_CONTROL || after == GCB_CR || after == GCB_LF
                {
                    should_break = true;
                } else if before == GCB_L
                    && (after == GCB_L || after == GCB_V || after == GCB_LV || after == GCB_LVT)
                {
                    should_break = false;
                } else if (before == GCB_LV || before == GCB_V)
                    && (after == GCB_V || after == GCB_T)
                {
                    should_break = false;
                } else if (before == GCB_LVT || before == GCB_T) && after == GCB_T {
                    should_break = false;
                } else if after == GCB_EXTEND || after == GCB_ZWJ || after == GCB_SPACING_MARK {
                    should_break = false;
                } else if before == GCB_PREPEND {
                    should_break = false;
                } else if incb[gi] == INCB_CONSONANT {
                    let mut cur: isize = (gi as isize) - 1;
                    let mut saw_linker = false;
                    while cur >= 0
                        && (incb[cur as usize] == INCB_EXTEND || incb[cur as usize] == INCB_LINKER)
                    {
                        if incb[cur as usize] == INCB_LINKER {
                            saw_linker = true;
                        }
                        cur -= 1;
                    }
                    if saw_linker && cur >= 0 && incb[cur as usize] == INCB_CONSONANT {
                        should_break = false;
                    }
                }
                if should_break && ext_pict[gi] != 0 && before == GCB_ZWJ {
                    let mut cur: isize = (gi as isize) - 2;
                    while cur >= 0 && gcb[cur as usize] == GCB_EXTEND {
                        cur -= 1;
                    }
                    if cur >= 0 && ext_pict[cur as usize] != 0 {
                        should_break = false;
                    }
                }
                if should_break && before == GCB_RI && after == GCB_RI {
                    let mut ri_run: u32 = 0;
                    let mut cur: isize = (gi as isize) - 1;
                    while cur >= 0 && gcb[cur as usize] == GCB_RI {
                        ri_run += 1;
                        cur -= 1;
                    }
                    if (ri_run & 1) == 1 {
                        should_break = false;
                    }
                }
                if should_break {
                    grapheme_count += 1;
                    h = fnv_mix_u32(h, gi as u32);
                }
                gi += 1;
            }
        }
        h = fnv_mix_u32(h, grapheme_count);

        // 5. Full Unicode 15.1 case folding
        let mut folded_len: usize = 0;
        let mut fi: usize = 0;
        while fi < nfc_len {
            let cp = nfc[fi];
            if cp >= 0x0041 && cp <= 0x005a {
                fold[folded_len] = cp + 0x20;
                folded_len += 1;
            } else if (cp >= 0x00c0 && cp <= 0x00d6) || (cp >= 0x00d8 && cp <= 0x00de) {
                fold[folded_len] = cp + 0x20;
                folded_len += 1;
            } else if cp == 0x00df {
                fold[folded_len] = 0x0073;
                folded_len += 1;
                fold[folded_len] = 0x0073;
                folded_len += 1;
            } else if cp == 0x011e {
                fold[folded_len] = 0x011f;
                folded_len += 1;
            } else if cp == 0x0130 {
                fold[folded_len] = 0x0069;
                folded_len += 1;
                fold[folded_len] = 0x0307;
                folded_len += 1;
            } else if (cp >= 0x0391 && cp <= 0x03a1) || (cp >= 0x03a3 && cp <= 0x03ab) {
                fold[folded_len] = cp + 0x20;
                folded_len += 1;
            } else if cp == 0x03c2 {
                fold[folded_len] = 0x03c3;
                folded_len += 1;
            } else if cp == 0x1e92 {
                fold[folded_len] = 0x1e93;
                folded_len += 1;
            } else if cp == 0xfb00 {
                fold[folded_len] = 0x0066;
                folded_len += 1;
                fold[folded_len] = 0x0066;
                folded_len += 1;
            } else if cp == 0xfb01 {
                fold[folded_len] = 0x0066;
                folded_len += 1;
                fold[folded_len] = 0x0069;
                folded_len += 1;
            } else if cp == 0xfb02 {
                fold[folded_len] = 0x0066;
                folded_len += 1;
                fold[folded_len] = 0x006c;
                folded_len += 1;
            } else if cp == 0xfb03 {
                fold[folded_len] = 0x0066;
                folded_len += 1;
                fold[folded_len] = 0x0066;
                folded_len += 1;
                fold[folded_len] = 0x0069;
                folded_len += 1;
            } else if cp == 0xfb04 {
                fold[folded_len] = 0x0066;
                folded_len += 1;
                fold[folded_len] = 0x0066;
                folded_len += 1;
                fold[folded_len] = 0x006c;
                folded_len += 1;
            } else if cp == 0xfb05 || cp == 0xfb06 {
                fold[folded_len] = 0x0073;
                folded_len += 1;
                fold[folded_len] = 0x0074;
                folded_len += 1;
            } else {
                fold[folded_len] = cp;
                folded_len += 1;
            }
            fi += 1;
        }
        m = 0;
        while m < folded_len {
            h = fnv_mix_u32(h, fold[m]);
            m += 1;
        }
        h = fnv_mix_u32(h, folded_len as u32);

        // 6. Multi-needle substring search (4 multilingual needles)
        let fold_slice = &fold[..folded_len];
        let mut search_hits: u32 = 0;
        search_hits += search_needle(fold_slice, &NEEDLE_0, 0, &mut h);
        search_hits += search_needle(fold_slice, &NEEDLE_1, 1, &mut h);
        search_hits += search_needle(fold_slice, &NEEDLE_2, 2, &mut h);
        search_hits += search_needle(fold_slice, &NEEDLE_3, 3, &mut h);
        h = fnv_mix_u32(h, search_hits);

        result[0] = nfd_len as u32;
        result[1] = nfc_len as u32;
        result[2] = grapheme_count;
        result[3] = folded_len as u32;
        result[4] = search_hits;
        result[5] = h;
        h
    }
}
