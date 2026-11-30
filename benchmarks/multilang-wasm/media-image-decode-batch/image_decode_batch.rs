#![no_std]

use core::cell::UnsafeCell;

#[panic_handler]
fn panic(_info: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

// Multi-format binary image decode batch kernel (Rust / wasm32).
// Pure integer mirror of image_decode_batch.c for 100% bit-identical digests.

struct StaticBuf<T>(UnsafeCell<T>);
unsafe impl<T> Sync for StaticBuf<T> {}

const BATCH_MAGIC: u32 = 0x3147_4d49;
const FORMAT_PNG: u32 = 1;
const FORMAT_QOI: u32 = 2;
const FORMAT_JBLK: u32 = 3;

const MAX_INPUT_BYTES: usize = 2_097_152;
const MAX_IDAT_BYTES: usize = 73_728;
const MAX_INFLATE_BYTES: usize = 73_728;
const MAX_RGBA_BYTES: usize = 65_536;

static INPUT_BUF: StaticBuf<[u8; MAX_INPUT_BYTES]> = StaticBuf(UnsafeCell::new([0u8; MAX_INPUT_BYTES]));
static IDAT_BUF: StaticBuf<[u8; MAX_IDAT_BYTES]> = StaticBuf(UnsafeCell::new([0u8; MAX_IDAT_BYTES]));
static INFLATE_BUF: StaticBuf<[u8; MAX_INFLATE_BYTES]> = StaticBuf(UnsafeCell::new([0u8; MAX_INFLATE_BYTES]));
static RGBA_BUF: StaticBuf<[u8; MAX_RGBA_BYTES]> = StaticBuf(UnsafeCell::new([0u8; MAX_RGBA_BYTES]));
static RESULT_BUF: StaticBuf<[u32; 4]> = StaticBuf(UnsafeCell::new([0u32; 4]));

static CRC32_TABLE: [u32; 256] = [
    0x00000000, 0x77073096, 0xee0e612c, 0x990951ba, 0x076dc419, 0x706af48f, 0xe963a535, 0x9e6495a3,
    0x0edb8832, 0x79dcb8a4, 0xe0d5e91e, 0x97d2d988, 0x09b64c2b, 0x7eb17cbd, 0xe7b82d07, 0x90bf1d91,
    0x1db71064, 0x6ab020f2, 0xf3b97148, 0x84be41de, 0x1adad47d, 0x6ddde4eb, 0xf4d4b551, 0x83d385c7,
    0x136c9856, 0x646ba8c0, 0xfd62f97a, 0x8a65c9ec, 0x14015c4f, 0x63066cd9, 0xfa0f3d63, 0x8d080df5,
    0x3b6e20c8, 0x4c69105e, 0xd56041e4, 0xa2677172, 0x3c03e4d1, 0x4b04d447, 0xd20d85fd, 0xa50ab56b,
    0x35b5a8fa, 0x42b2986c, 0xdbbbc9d6, 0xacbcf940, 0x32d86ce3, 0x45df5c75, 0xdcd60dcf, 0xabd13d59,
    0x26d930ac, 0x51de003a, 0xc8d75180, 0xbfd06116, 0x21b4f4b5, 0x56b3c423, 0xcfba9599, 0xb8bda50f,
    0x2802b89e, 0x5f058808, 0xc60cd9b2, 0xb10be924, 0x2f6f7c87, 0x58684c11, 0xc1611dab, 0xb6662d3d,
    0x76dc4190, 0x01db7106, 0x98d220bc, 0xefd5102a, 0x71b18589, 0x06b6b51f, 0x9fbfe4a5, 0xe8b8d433,
    0x7807c9a2, 0x0f00f934, 0x9609a88e, 0xe10e9818, 0x7f6a0dbb, 0x086d3d2d, 0x91646c97, 0xe6635c01,
    0x6b6b51f4, 0x1c6c6162, 0x856530d8, 0xf262004e, 0x6c0695ed, 0x1b01a57b, 0x8208f4c1, 0xf50fc457,
    0x65b0d9c6, 0x12b7e950, 0x8bbeb8ea, 0xfcb9887c, 0x62dd1ddf, 0x15da2d49, 0x8cd37cf3, 0xfbd44c65,
    0x4db26158, 0x3ab551ce, 0xa3bc0074, 0xd4bb30e2, 0x4adfa541, 0x3dd895d7, 0xa4d1c46d, 0xd3d6f4fb,
    0x4369e96a, 0x346ed9fc, 0xad678846, 0xda60b8d0, 0x44042d73, 0x33031de5, 0xaa0a4c5f, 0xdd0d7cc9,
    0x5005713c, 0x270241aa, 0xbe0b1010, 0xc90c2086, 0x5768b525, 0x206f85b3, 0xb966d409, 0xce61e49f,
    0x5edef90e, 0x29d9c998, 0xb0d09822, 0xc7d7a8b4, 0x59b33d17, 0x2eb40d81, 0xb7bd5c3b, 0xc0ba6cad,
    0xedb88320, 0x9abfb3b6, 0x03b6e20c, 0x74b1d29a, 0xead54739, 0x9dd277af, 0x04db2615, 0x73dc1683,
    0xe3630b12, 0x94643b84, 0x0d6d6a3e, 0x7a6a5aa8, 0xe40ecf0b, 0x9309ff9d, 0x0a00ae27, 0x7d079eb1,
    0xf00f9344, 0x8708a3d2, 0x1e01f268, 0x6906c2fe, 0xf762575d, 0x806567cb, 0x196c3671, 0x6e6b06e7,
    0xfed41b76, 0x89d32be0, 0x10da7a5a, 0x67dd4acc, 0xf9b9df6f, 0x8ebeeff9, 0x17b7be43, 0x60b08ed5,
    0xd6d6a3e8, 0xa1d1937e, 0x38d8c2c4, 0x4fdff252, 0xd1bb67f1, 0xa6bc5767, 0x3fb506dd, 0x48b2364b,
    0xd80d2bda, 0xaf0a1b4c, 0x36034af6, 0x41047a60, 0xdf60efc3, 0xa867df55, 0x316e8eef, 0x4669be79,
    0xcb61b38c, 0xbc66831a, 0x256fd2a0, 0x5268e236, 0xcc0c7795, 0xbb0b4703, 0x220216b9, 0x5505262f,
    0xc5ba3bbe, 0xb2bd0b28, 0x2bb45a92, 0x5cb36a04, 0xc2d7ffa7, 0xb5d0cf31, 0x2cd99e8b, 0x5bdeae1d,
    0x9b64c2b0, 0xec63f226, 0x756aa39c, 0x026d930a, 0x9c0906a9, 0xeb0e363f, 0x72076785, 0x05005713,
    0x95bf4a82, 0xe2b87a14, 0x7bb12bae, 0x0cb61b38, 0x92d28e9b, 0xe5d5be0d, 0x7cdcefb7, 0x0bdbdf21,
    0x86d3d2d4, 0xf1d4e242, 0x68ddb3f8, 0x1fda836e, 0x81be16cd, 0xf6b9265b, 0x6fb077e1, 0x18b74777,
    0x88085ae6, 0xff0f6a70, 0x66063bca, 0x11010b5c, 0x8f659eff, 0xf862ae69, 0x616bffd3, 0x166ccf45,
    0xa00ae278, 0xd70dd2ee, 0x4e048354, 0x3903b3c2, 0xa7672661, 0xd06016f7, 0x4969474d, 0x3e6e77db,
    0xaed16a4a, 0xd9d65adc, 0x40df0b66, 0x37d83bf0, 0xa9bcae53, 0xdebb9ec5, 0x47b2cf7f, 0x30b5ffe9,
    0xbdbdf21c, 0xcabac28a, 0x53b39330, 0x24b4a3a6, 0xbad03605, 0xcdd70693, 0x54de5729, 0x23d967bf,
    0xb3667a2e, 0xc4614ab8, 0x5d681b02, 0x2a6f2b94, 0xb40bbe37, 0xc30c8ea1, 0x5a05df1b, 0x2d02ef8d,
];

static LEN_BASE: [u16; 29] = [
    3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
    35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
];
static LEN_EXTRA: [u8; 29] = [
    0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
    3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];
static DIST_BASE: [u16; 30] = [
    1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
    257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289,
    16385, 24577,
];
static DIST_EXTRA: [u8; 30] = [
    0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
    7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
];

static ZIGZAG: [u8; 64] = [
    0, 1, 8, 16, 9, 2, 3, 10,
    17, 24, 32, 25, 18, 11, 4, 5,
    12, 19, 26, 33, 40, 48, 41, 34,
    27, 20, 13, 6, 7, 14, 21, 28,
    35, 42, 49, 56, 57, 50, 43, 36,
    29, 22, 15, 23, 30, 37, 44, 51,
    58, 59, 52, 45, 38, 31, 39, 46,
    53, 60, 61, 54, 47, 55, 62, 63,
];

static COS_Q12: [i32; 64] = [
    1448, 1448, 1448, 1448, 1448, 1448, 1448, 1448,
    2009, 1703, 1138, 400, -400, -1138, -1703, -2009,
    1892, 784, -784, -1892, -1892, -784, 784, 1892,
    1703, -400, -2009, -1138, 1138, 2009, 400, -1703,
    1448, -1448, -1448, 1448, 1448, -1448, -1448, 1448,
    1138, -2009, 400, 1703, -1703, -400, 2009, -1138,
    784, -1892, 1892, -784, -784, 1892, -1892, 784,
    400, -1138, 1703, -2009, 2009, -1703, 1138, -400,
];

#[inline(always)]
unsafe fn read_u32_be(buf: *const u8, off: usize) -> u32 {
    ((*buf.add(off) as u32) << 24)
        | ((*buf.add(off + 1) as u32) << 16)
        | ((*buf.add(off + 2) as u32) << 8)
        | (*buf.add(off + 3) as u32)
}

#[inline(always)]
unsafe fn read_u32_le(buf: *const u8, off: usize) -> u32 {
    (*buf.add(off) as u32)
        | ((*buf.add(off + 1) as u32) << 8)
        | ((*buf.add(off + 2) as u32) << 16)
        | ((*buf.add(off + 3) as u32) << 24)
}

unsafe fn calc_crc32(buf: *const u8, start: usize, len: usize) -> u32 {
    let mut crc: u32 = 0xffff_ffff;
    let end = start + len;
    let tbl = CRC32_TABLE.as_ptr();
    let mut i = start;
    while i < end {
        let idx = ((crc ^ (*buf.add(i) as u32)) & 0xff) as usize;
        crc = *tbl.add(idx) ^ (crc >> 8);
        i += 1;
    }
    crc ^ 0xffff_ffff
}

unsafe fn calc_adler32(buf: *const u8, len: usize) -> u32 {
    let mut s1: u32 = 1;
    let mut s2: u32 = 0;
    let mut i: usize = 0;
    while i < len {
        let mut chunk_end = i + 5552;
        if chunk_end > len {
            chunk_end = len;
        }
        while i < chunk_end {
            s1 += *buf.add(i) as u32;
            s2 += s1;
            i += 1;
        }
        s1 %= 65521;
        s2 %= 65521;
    }
    (s2 << 16) | s1
}

#[inline(always)]
fn paeth_predictor(a: i32, b: i32, c: i32) -> u8 {
    let p = a + b - c;
    let mut pa = p - a;
    if pa < 0 { pa = -pa; }
    let mut pb = p - b;
    if pb < 0 { pb = -pb; }
    let mut pc = p - c;
    if pc < 0 { pc = -pc; }
    if pa <= pb && pa <= pc {
        a as u8
    } else if pb <= pc {
        b as u8
    } else {
        c as u8
    }
}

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
unsafe fn read_bits(src: *const u8, pos: &mut usize, bitbuf: &mut u32, bitcnt: &mut u32, n: u32) -> u32 {
    while *bitcnt < n {
        *bitbuf |= (*src.add(*pos) as u32) << *bitcnt;
        *pos += 1;
        *bitcnt += 8;
    }
    let val = *bitbuf & ((1u32 << n) - 1);
    *bitbuf >>= n;
    *bitcnt -= n;
    val
}

#[inline(always)]
unsafe fn read_bit(src: *const u8, pos: &mut usize, bitbuf: &mut u32, bitcnt: &mut u32) -> u32 {
    if *bitcnt == 0 {
        *bitbuf = *src.add(*pos) as u32;
        *pos += 1;
        *bitcnt = 8;
    }
    let b = *bitbuf & 1;
    *bitbuf >>= 1;
    *bitcnt -= 1;
    b
}

unsafe fn decode_png(
    src: *const u8,
    base_off: usize,
    byte_len: usize,
    expected_w: usize,
    expected_h: usize,
    out_rgba: *mut u8,
) -> i32 {
    if byte_len < 33 {
        return -1;
    }
    if *src.add(base_off) != 137
        || *src.add(base_off + 1) != 80
        || *src.add(base_off + 2) != 78
        || *src.add(base_off + 3) != 71
        || *src.add(base_off + 4) != 13
        || *src.add(base_off + 5) != 10
        || *src.add(base_off + 6) != 26
        || *src.add(base_off + 7) != 10
    {
        return -2;
    }

    let idat = (*IDAT_BUF.0.get()).as_mut_ptr();
    let inflate = (*INFLATE_BUF.0.get()).as_mut_ptr();

    let mut cursor = base_off + 8;
    let end = base_off + byte_len;
    let mut idat_len: usize = 0;
    let mut width: usize = 0;
    let mut height: usize = 0;
    let mut seen_ihdr = false;
    let mut seen_iend = false;

    while cursor + 12 <= end {
        let chunk_len = read_u32_be(src, cursor) as usize;
        let ctype = read_u32_be(src, cursor + 4);
        let data_off = cursor + 8;
        if data_off + chunk_len + 4 > end {
            return -3;
        }

        let expected_crc = read_u32_be(src, data_off + chunk_len);
        let actual_crc = calc_crc32(src, cursor + 4, 4 + chunk_len);
        if actual_crc != expected_crc {
            return -4;
        }

        if ctype == 0x4948_4452 {
            if chunk_len != 13 {
                return -5;
            }
            width = read_u32_be(src, data_off) as usize;
            height = read_u32_be(src, data_off + 4) as usize;
            if width != expected_w
                || height != expected_h
                || *src.add(data_off + 8) != 8
                || *src.add(data_off + 9) != 6
            {
                return -6;
            }
            seen_ihdr = true;
        } else if ctype == 0x4944_4154 {
            if idat_len + chunk_len > MAX_IDAT_BYTES {
                return -7;
            }
            core::ptr::copy_nonoverlapping(src.add(data_off), idat.add(idat_len), chunk_len);
            idat_len += chunk_len;
        } else if ctype == 0x4945_4e44 {
            seen_iend = true;
            break;
        }
        cursor = data_off + chunk_len + 4;
    }

    if !seen_ihdr || !seen_iend || idat_len < 6 {
        return -8;
    }

    let cmf = *idat as u32;
    let flg = *idat.add(1) as u32;
    if (cmf & 0x0f) != 8 || ((cmf * 256 + flg) % 31) != 0 {
        return -9;
    }

    let mut pos: usize = 2;
    let z_end = idat_len - 4;
    let mut bitbuf: u32 = 0;
    let mut bitcnt: u32 = 0;
    let mut out_pos: usize = 0;
    let expected_raw = height * (1 + width * 4);

    let len_base_p = LEN_BASE.as_ptr();
    let len_extra_p = LEN_EXTRA.as_ptr();
    let dist_base_p = DIST_BASE.as_ptr();
    let dist_extra_p = DIST_EXTRA.as_ptr();

    let mut bfinal: u32 = 0;
    while bfinal == 0 {
        bfinal = read_bits(idat, &mut pos, &mut bitbuf, &mut bitcnt, 1);
        let btype = read_bits(idat, &mut pos, &mut bitbuf, &mut bitcnt, 2);
        if btype == 0 {
            pos -= (bitcnt >> 3) as usize;
            bitbuf = 0;
            bitcnt = 0;
            if pos + 4 > z_end {
                return -10;
            }
            let len = (*idat.add(pos) as usize) | ((*idat.add(pos + 1) as usize) << 8);
            let nlen = (*idat.add(pos + 2) as usize) | ((*idat.add(pos + 3) as usize) << 8);
            pos += 4;
            if ((len ^ nlen) & 0xffff) != 0xffff {
                return -11;
            }
            if pos + len > z_end || out_pos + len > MAX_INFLATE_BYTES {
                return -12;
            }
            core::ptr::copy_nonoverlapping(idat.add(pos), inflate.add(out_pos), len);
            out_pos += len;
            pos += len;
        } else if btype == 1 {
            loop {
                let mut v: u32 = 0;
                for _ in 0..7 {
                    v = (v << 1) | read_bit(idat, &mut pos, &mut bitbuf, &mut bitcnt);
                }
                let sym = if v <= 23 {
                    256 + v
                } else {
                    v = (v << 1) | read_bit(idat, &mut pos, &mut bitbuf, &mut bitcnt);
                    if v <= 191 {
                        v - 48
                    } else if v <= 199 {
                        280 + (v - 192)
                    } else {
                        v = (v << 1) | read_bit(idat, &mut pos, &mut bitbuf, &mut bitcnt);
                        144 + (v - 400)
                    }
                };
                if sym < 256 {
                    *inflate.add(out_pos) = sym as u8;
                    out_pos += 1;
                } else if sym == 256 {
                    break;
                } else {
                    let lc = (sym - 257) as usize;
                    let mut length = *len_base_p.add(lc) as usize;
                    let lex = *len_extra_p.add(lc) as u32;
                    if lex > 0 {
                        length += read_bits(idat, &mut pos, &mut bitbuf, &mut bitcnt, lex) as usize;
                    }
                    let mut dc: u32 = 0;
                    for _ in 0..5 {
                        dc = (dc << 1) | read_bit(idat, &mut pos, &mut bitbuf, &mut bitcnt);
                    }
                    let dcu = dc as usize;
                    let mut dist = *dist_base_p.add(dcu) as usize;
                    let dex = *dist_extra_p.add(dcu) as u32;
                    if dex > 0 {
                        dist += read_bits(idat, &mut pos, &mut bitbuf, &mut bitcnt, dex) as usize;
                    }
                    let mut k: usize = 0;
                    while k < length {
                        *inflate.add(out_pos) = *inflate.add(out_pos - dist);
                        out_pos += 1;
                        k += 1;
                    }
                }
            }
        } else {
            return -13;
        }
    }

    if out_pos != expected_raw {
        return -14;
    }
    let expected_adler = read_u32_be(idat, idat_len - 4);
    if calc_adler32(inflate, out_pos) != expected_adler {
        return -15;
    }

    let stride = width * 4;
    let mut y: usize = 0;
    while y < height {
        let raw_row = y * (1 + stride);
        let filter_type = *inflate.add(raw_row);
        let out_row = y * stride;
        let prev_row = y.wrapping_sub(1) * stride;

        if filter_type == 0 {
            core::ptr::copy_nonoverlapping(inflate.add(raw_row + 1), out_rgba.add(out_row), stride);
        } else if filter_type == 1 {
            let mut x: usize = 0;
            while x < stride {
                let a = if x >= 4 { *out_rgba.add(out_row + x - 4) } else { 0 };
                *out_rgba.add(out_row + x) = (*inflate.add(raw_row + 1 + x)).wrapping_add(a);
                x += 1;
            }
        } else if filter_type == 2 {
            let mut x: usize = 0;
            while x < stride {
                let b = if y > 0 { *out_rgba.add(prev_row + x) } else { 0 };
                *out_rgba.add(out_row + x) = (*inflate.add(raw_row + 1 + x)).wrapping_add(b);
                x += 1;
            }
        } else if filter_type == 3 {
            let mut x: usize = 0;
            while x < stride {
                let a = if x >= 4 { *out_rgba.add(out_row + x - 4) as u32 } else { 0 };
                let b = if y > 0 { *out_rgba.add(prev_row + x) as u32 } else { 0 };
                *out_rgba.add(out_row + x) =
                    (*inflate.add(raw_row + 1 + x)).wrapping_add(((a + b) >> 1) as u8);
                x += 1;
            }
        } else if filter_type == 4 {
            let mut x: usize = 0;
            while x < stride {
                let a = if x >= 4 { *out_rgba.add(out_row + x - 4) as i32 } else { 0 };
                let b = if y > 0 { *out_rgba.add(prev_row + x) as i32 } else { 0 };
                let c = if x >= 4 && y > 0 {
                    *out_rgba.add(prev_row + x - 4) as i32
                } else {
                    0
                };
                *out_rgba.add(out_row + x) =
                    (*inflate.add(raw_row + 1 + x)).wrapping_add(paeth_predictor(a, b, c));
                x += 1;
            }
        } else {
            return -16;
        }
        y += 1;
    }
    0
}

unsafe fn decode_qoi(
    src: *const u8,
    base_off: usize,
    byte_len: usize,
    expected_w: usize,
    expected_h: usize,
    out_rgba: *mut u8,
) -> i32 {
    if byte_len < 22 {
        return -1;
    }
    if *src.add(base_off) != 0x71
        || *src.add(base_off + 1) != 0x6f
        || *src.add(base_off + 2) != 0x69
        || *src.add(base_off + 3) != 0x66
    {
        return -2;
    }
    let width = read_u32_be(src, base_off + 4) as usize;
    let height = read_u32_be(src, base_off + 8) as usize;
    if width != expected_w || height != expected_h {
        return -3;
    }

    let mut index_r = [0u8; 64];
    let mut index_g = [0u8; 64];
    let mut index_b = [0u8; 64];
    let mut index_a = [0u8; 64];

    let mut r: u8 = 0;
    let mut g: u8 = 0;
    let mut b: u8 = 0;
    let mut a: u8 = 255;
    let mut run: u32 = 0;
    let mut p = base_off + 14;
    let end = base_off + byte_len - 8;
    let pixel_count = width * height;

    let mut i: usize = 0;
    while i < pixel_count {
        if run > 0 {
            run -= 1;
        } else if p < end {
            let b1 = *src.add(p);
            p += 1;
            if b1 == 0xfe {
                r = *src.add(p);
                g = *src.add(p + 1);
                b = *src.add(p + 2);
                p += 3;
            } else if b1 == 0xff {
                r = *src.add(p);
                g = *src.add(p + 1);
                b = *src.add(p + 2);
                a = *src.add(p + 3);
                p += 4;
            } else {
                let tag = b1 & 0xc0;
                if tag == 0x00 {
                    let slot = b1 as usize;
                    r = *index_r.as_ptr().add(slot);
                    g = *index_g.as_ptr().add(slot);
                    b = *index_b.as_ptr().add(slot);
                    a = *index_a.as_ptr().add(slot);
                } else if tag == 0x40 {
                    r = r.wrapping_add((b1 >> 4) & 3).wrapping_sub(2);
                    g = g.wrapping_add((b1 >> 2) & 3).wrapping_sub(2);
                    b = b.wrapping_add(b1 & 3).wrapping_sub(2);
                } else if tag == 0x80 {
                    let b2 = *src.add(p);
                    p += 1;
                    let vg = (b1 & 0x3f) as i32 - 32;
                    r = (r as i32 + vg - 8 + ((b2 >> 4) & 0x0f) as i32) as u8;
                    g = (g as i32 + vg) as u8;
                    b = (b as i32 + vg - 8 + (b2 & 0x0f) as i32) as u8;
                } else {
                    run = (b1 & 0x3f) as u32;
                }
            }
            let idx = ((r as usize) * 3 + (g as usize) * 5 + (b as usize) * 7 + (a as usize) * 11) & 63;
            *index_r.as_mut_ptr().add(idx) = r;
            *index_g.as_mut_ptr().add(idx) = g;
            *index_b.as_mut_ptr().add(idx) = b;
            *index_a.as_mut_ptr().add(idx) = a;
        }
        let off = i * 4;
        *out_rgba.add(off) = r;
        *out_rgba.add(off + 1) = g;
        *out_rgba.add(off + 2) = b;
        *out_rgba.add(off + 3) = a;
        i += 1;
    }
    0
}

unsafe fn idct8x8_to_plane(block: *const i32, out_plane: *mut u8) {
    let mut tmp = [0i32; 64];
    let tmp_p = tmp.as_mut_ptr();
    let cos_p = COS_Q12.as_ptr();

    let mut y: usize = 0;
    while y < 8 {
        let r_off = y * 8;
        let mut x: usize = 0;
        while x < 8 {
            let mut sum: i32 = 0;
            let mut u: usize = 0;
            while u < 8 {
                sum = sum.wrapping_add((*block.add(r_off + u)).wrapping_mul(*cos_p.add(u * 8 + x)));
                u += 1;
            }
            *tmp_p.add(r_off + x) = (sum + 2048) >> 12;
            x += 1;
        }
        y += 1;
    }

    let mut x: usize = 0;
    while x < 8 {
        let mut y: usize = 0;
        while y < 8 {
            let mut sum: i32 = 0;
            let mut v: usize = 0;
            while v < 8 {
                sum = sum.wrapping_add((*tmp_p.add(v * 8 + x)).wrapping_mul(*cos_p.add(v * 8 + y)));
                v += 1;
            }
            let val = ((sum + 2048) >> 12) + 128;
            *out_plane.add(y * 8 + x) = clamp255(val);
            y += 1;
        }
        x += 1;
    }
}

unsafe fn decode_jblk(
    src: *const u8,
    base_off: usize,
    byte_len: usize,
    expected_w: usize,
    expected_h: usize,
    out_rgba: *mut u8,
) -> i32 {
    if byte_len < 136 {
        return -1;
    }
    if *src.add(base_off) != 0x4a
        || *src.add(base_off + 1) != 0x42
        || *src.add(base_off + 2) != 0x4c
        || *src.add(base_off + 3) != 0x4b
    {
        return -2;
    }
    let width = (*src.add(base_off + 4) as usize) | ((*src.add(base_off + 5) as usize) << 8);
    let height = (*src.add(base_off + 6) as usize) | ((*src.add(base_off + 7) as usize) << 8);
    if width != expected_w || height != expected_h {
        return -3;
    }

    let qt_y = src.add(base_off + 8);
    let qt_c = src.add(base_off + 72);
    let zz_p = ZIGZAG.as_ptr();
    let mut pos = base_off + 136;
    let end = base_off + byte_len;
    let bw = width >> 3;
    let bh = height >> 3;

    let mut prev_dc = [0i32; 3];
    let mut block = [0i32; 64];
    let mut plane_y = [0u8; 64];
    let mut plane_cb = [0u8; 64];
    let mut plane_cr = [0u8; 64];
    let planes: [*mut u8; 3] = [plane_y.as_mut_ptr(), plane_cb.as_mut_ptr(), plane_cr.as_mut_ptr()];

    let mut by: usize = 0;
    while by < bh {
        let mut bx: usize = 0;
        while bx < bw {
            let mut p: usize = 0;
            while p < 3 {
                let block_p = block.as_mut_ptr();
                core::ptr::write_bytes(block_p, 0, 64);
                if pos + 2 > end {
                    return -4;
                }
                let dc_raw = (*src.add(pos) as u16) | ((*src.add(pos + 1) as u16) << 8);
                let dc_delta = (dc_raw as i16) as i32;
                pos += 2;

                prev_dc[p] = prev_dc[p].wrapping_add(dc_delta);
                let qt = if p == 0 { qt_y } else { qt_c };
                *block_p = prev_dc[p].wrapping_mul(*qt as i32);

                let mut k: usize = 1;
                while k < 64 {
                    if pos >= end {
                        return -5;
                    }
                    let tag = *src.add(pos);
                    pos += 1;
                    if tag == 0x00 {
                        break;
                    }
                    if tag == 0xf0 {
                        k += 16;
                        continue;
                    }
                    let run = ((tag >> 4) & 0x0f) as usize;
                    let vlen = tag & 0x0f;
                    k += run;
                    if k >= 64 {
                        return -6;
                    }
                    let coeff = if vlen == 1 {
                        let b = *src.add(pos);
                        pos += 1;
                        (b as i8) as i32
                    } else {
                        let raw = (*src.add(pos) as u16) | ((*src.add(pos + 1) as u16) << 8);
                        pos += 2;
                        (raw as i16) as i32
                    };
                    let idx = *zz_p.add(k) as usize;
                    *block_p.add(idx) = coeff.wrapping_mul(*qt.add(idx) as i32);
                    k += 1;
                }

                idct8x8_to_plane(block_p, planes[p]);
                p += 1;
            }

            let py_p = plane_y.as_ptr();
            let pcb_p = plane_cb.as_ptr();
            let pcr_p = plane_cr.as_ptr();
            let mut y: usize = 0;
            while y < 8 {
                let dst_row = ((by * 8 + y) * width + bx * 8) * 4;
                let p_row = y * 8;
                let mut x: usize = 0;
                while x < 8 {
                    let yv = *py_p.add(p_row + x) as i32;
                    let cb = *pcb_p.add(p_row + x) as i32 - 128;
                    let cr = *pcr_p.add(p_row + x) as i32 - 128;
                    let r = yv + ((1436 * cr + 512) >> 10);
                    let g = yv - ((352 * cb + 731 * cr + 512) >> 10);
                    let b = yv + ((1815 * cb + 512) >> 10);
                    let o = dst_row + x * 4;
                    *out_rgba.add(o) = clamp255(r);
                    *out_rgba.add(o + 1) = clamp255(g);
                    *out_rgba.add(o + 2) = clamp255(b);
                    *out_rgba.add(o + 3) = 255;
                    x += 1;
                }
                y += 1;
            }

            bx += 1;
        }
        by += 1;
    }
    0
}

#[no_mangle]
pub extern "C" fn get_input_ptr() -> u32 {
    INPUT_BUF.0.get() as u32
}

#[no_mangle]
pub extern "C" fn get_result_ptr() -> u32 {
    RESULT_BUF.0.get() as u32
}

#[no_mangle]
pub extern "C" fn image_decode_batch(input_len: u32) -> u32 {
    unsafe {
        let res = (*RESULT_BUF.0.get()).as_mut_ptr();
        *res = 0;
        *res.add(1) = 0;
        *res.add(2) = 0;
        *res.add(3) = 0;

        let in_len = input_len as usize;
        if in_len < 8 || in_len > MAX_INPUT_BYTES {
            return 0;
        }
        let input = (*INPUT_BUF.0.get()).as_ptr();
        if read_u32_le(input, 0) != BATCH_MAGIC {
            return 0;
        }
        let count = read_u32_le(input, 4) as usize;
        if 8 + count * 20 > in_len {
            return 0;
        }

        let rgba = (*RGBA_BUF.0.get()).as_mut_ptr();
        let mut images_decoded: u32 = 0;
        let mut total_pixels: u32 = 0;
        let mut rgba_hash: u32 = 0x811c_9dc5;

        let mut i: usize = 0;
        while i < count {
            let base = 8 + i * 20;
            let format_id = read_u32_le(input, base);
            let offset = read_u32_le(input, base + 4) as usize;
            let byte_len = read_u32_le(input, base + 8) as usize;
            let width = read_u32_le(input, base + 12) as usize;
            let height = read_u32_le(input, base + 16) as usize;

            if offset + byte_len > in_len {
                return 0;
            }
            let rgba_bytes = width * height * 4;
            if rgba_bytes > MAX_RGBA_BYTES {
                return 0;
            }

            let status = if format_id == FORMAT_PNG {
                decode_png(input, offset, byte_len, width, height, rgba)
            } else if format_id == FORMAT_QOI {
                decode_qoi(input, offset, byte_len, width, height, rgba)
            } else if format_id == FORMAT_JBLK {
                decode_jblk(input, offset, byte_len, width, height, rgba)
            } else {
                -1
            };
            if status != 0 {
                return 0;
            }

            let mut k: usize = 0;
            while k < rgba_bytes {
                rgba_hash = (rgba_hash ^ (*rgba.add(k) as u32)).wrapping_mul(0x0100_0193);
                k += 1;
            }
            images_decoded += 1;
            total_pixels += (width * height) as u32;
            i += 1;
        }

        *res = images_decoded;
        *res.add(1) = total_pixels;
        *res.add(2) = rgba_hash;
        rgba_hash
    }
}
