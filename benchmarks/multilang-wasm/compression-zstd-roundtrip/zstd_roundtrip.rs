#![no_std]
#![allow(static_mut_refs)]

#[panic_handler]
fn panic(_info: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

const MAX_INPUT: usize = 262_144;
const MAX_COMPRESSED: usize = MAX_INPUT + 4_096;
const MAX_BLOCK_SIZE: usize = 131_072;
const MAX_SEQ_BUF: usize = 196_608;
const HASH_BITS: u32 = 14;
const HASH_SIZE: usize = 1 << HASH_BITS;
const HASH_EMPTY: u32 = 0xFFFF_FFFF;
const MAX_OFFSET: usize = 65_535;
const ZSTD_MAGIC: u32 = 0xFD2F_B528;
const FRAME_HEADER_DESC: u8 = 0xA4;

static mut INPUT_BUF: [u8; MAX_INPUT] = [0; MAX_INPUT];
static mut OUTPUT_BUF: [u8; MAX_INPUT] = [0; MAX_INPUT];
static mut COMPRESSED_BUF: [u8; MAX_COMPRESSED] = [0; MAX_COMPRESSED];
static mut LIT_BUF: [u8; MAX_BLOCK_SIZE] = [0; MAX_BLOCK_SIZE];
static mut SEQ_BUF: [u8; MAX_SEQ_BUF] = [0; MAX_SEQ_BUF];
static mut HASH_TABLE: [u32; HASH_SIZE] = [0; HASH_SIZE];
static mut RESULT_BUF: [u32; 4] = [0; 4];

#[inline(always)]
fn read_u32_le(buf: &[u8], pos: usize) -> u32 {
    (buf[pos] as u32)
        | ((buf[pos + 1] as u32) << 8)
        | ((buf[pos + 2] as u32) << 16)
        | ((buf[pos + 3] as u32) << 24)
}

#[inline(always)]
fn write_u32_le(buf: &mut [u8], pos: usize, v: u32) {
    buf[pos] = (v & 0xFF) as u8;
    buf[pos + 1] = ((v >> 8) & 0xFF) as u8;
    buf[pos + 2] = ((v >> 16) & 0xFF) as u8;
    buf[pos + 3] = ((v >> 24) & 0xFF) as u8;
}

fn xxhash32(buf: &[u8], len: usize) -> u32 {
    const P1: u32 = 0x9E37_79B1;
    const P2: u32 = 0x85EB_CA77;
    const P3: u32 = 0xC2B2_AE3D;
    const P4: u32 = 0x27D4_EB2F;
    const P5: u32 = 0x1656_67B1;

    let mut h: u32;
    let mut p: usize = 0;

    if len >= 16 {
        let mut v1 = P1.wrapping_add(P2);
        let mut v2 = P2;
        let mut v3: u32 = 0;
        let mut v4 = 0u32.wrapping_sub(P1);
        let limit = len - 16;
        while p <= limit {
            v1 = v1.wrapping_add(read_u32_le(buf, p).wrapping_mul(P2)).rotate_left(13).wrapping_mul(P1);
            p += 4;
            v2 = v2.wrapping_add(read_u32_le(buf, p).wrapping_mul(P2)).rotate_left(13).wrapping_mul(P1);
            p += 4;
            v3 = v3.wrapping_add(read_u32_le(buf, p).wrapping_mul(P2)).rotate_left(13).wrapping_mul(P1);
            p += 4;
            v4 = v4.wrapping_add(read_u32_le(buf, p).wrapping_mul(P2)).rotate_left(13).wrapping_mul(P1);
            p += 4;
        }
        h = v1.rotate_left(1)
            .wrapping_add(v2.rotate_left(7))
            .wrapping_add(v3.rotate_left(12))
            .wrapping_add(v4.rotate_left(18));
    } else {
        h = P5;
    }

    h = h.wrapping_add(len as u32);

    while p + 4 <= len {
        h = h.wrapping_add(read_u32_le(buf, p).wrapping_mul(P3)).rotate_left(17).wrapping_mul(P4);
        p += 4;
    }

    while p < len {
        h = h.wrapping_add((buf[p] as u32).wrapping_mul(P5)).rotate_left(11).wrapping_mul(P1);
        p += 1;
    }

    h ^= h >> 15;
    h = h.wrapping_mul(P2);
    h ^= h >> 13;
    h = h.wrapping_mul(P3);
    h ^= h >> 16;
    h
}

fn fnv1a32(buf: &[u8], len: usize) -> u32 {
    let mut h: u32 = 2_166_136_261;
    let mut i = 0;
    while i < len {
        h = (h ^ (buf[i] as u32)).wrapping_mul(16_777_619);
        i += 1;
    }
    h
}

#[inline(always)]
fn hash4(src: &[u8], pos: usize) -> usize {
    (read_u32_le(src, pos).wrapping_mul(2_654_435_761) >> (32 - HASH_BITS)) as usize
}

#[inline(always)]
fn write_varint(dst: &mut [u8], mut pos: usize, mut v: u32) -> usize {
    while v >= 128 {
        dst[pos] = ((v & 0x7F) | 0x80) as u8;
        pos += 1;
        v >>= 7;
    }
    dst[pos] = (v & 0x7F) as u8;
    pos + 1
}

unsafe fn compress_frame(input_len: usize) -> usize {
    let input = &INPUT_BUF[..input_len];
    let comp = &mut COMPRESSED_BUF;
    let lit = &mut LIT_BUF;
    let seq = &mut SEQ_BUF;
    let ht = &mut HASH_TABLE;

    write_u32_le(comp, 0, ZSTD_MAGIC);
    comp[4] = FRAME_HEADER_DESC;
    write_u32_le(comp, 5, input_len as u32);
    let mut cpos: usize = 9;

    let mut block_start: usize = 0;
    loop {
        let rem_all = input_len - block_start;
        let block_len = if rem_all > MAX_BLOCK_SIZE { MAX_BLOCK_SIZE } else { rem_all };
        let last_block: u32 = if block_start + block_len == input_len { 1 } else { 0 };
        let src = &input[block_start..block_start + block_len];

        let mut is_rle = block_len > 0;
        if is_rle {
            let b0 = src[0];
            let mut i = 1;
            while i < block_len {
                if src[i] != b0 {
                    is_rle = false;
                    break;
                }
                i += 1;
            }
        }

        if is_rle {
            let bh = last_block | (1 << 1) | ((block_len as u32) << 3);
            comp[cpos] = (bh & 0xFF) as u8;
            comp[cpos + 1] = ((bh >> 8) & 0xFF) as u8;
            comp[cpos + 2] = ((bh >> 16) & 0xFF) as u8;
            comp[cpos + 3] = src[0];
            cpos += 4;
        } else {
            let mut i = 0;
            while i < HASH_SIZE {
                ht[i] = HASH_EMPTY;
                i += 1;
            }

            let mut rep0: usize = 1;
            let mut rep1: usize = 4;
            let mut lit_len: usize = 0;
            let mut seq_bytes: usize = 0;
            let mut seq_count: u32 = 0;
            let mut anchor: usize = 0;
            let mut p: usize = 0;

            while p + 4 <= block_len {
                let h = hash4(src, p);
                let cand_u32 = ht[h];
                ht[h] = p as u32;

                if cand_u32 != HASH_EMPTY {
                    let cand = cand_u32 as usize;
                    if p > cand
                        && (p - cand) <= MAX_OFFSET
                        && src[cand] == src[p]
                        && src[cand + 1] == src[p + 1]
                        && src[cand + 2] == src[p + 2]
                        && src[cand + 3] == src[p + 3]
                    {
                        let offset = p - cand;
                        let mut ml: usize = 4;
                        while p + ml < block_len && src[cand + ml] == src[p + ml] {
                            ml += 1;
                        }

                        let ll = p - anchor;
                        lit[lit_len..lit_len + ll].copy_from_slice(&src[anchor..p]);
                        lit_len += ll;

                        let ll_code: u8 = if ll < 7 { ll as u8 } else { 7 };
                        let ml_base = ml - 4;
                        let ml_code: u8 = if ml_base < 7 { ml_base as u8 } else { 7 };
                        let of_mode: u8;
                        if offset == rep0 {
                            of_mode = 0;
                        } else if offset == rep1 {
                            of_mode = 1;
                            rep1 = rep0;
                            rep0 = offset;
                        } else if offset <= 255 {
                            of_mode = 2;
                            rep1 = rep0;
                            rep0 = offset;
                        } else {
                            of_mode = 3;
                            rep1 = rep0;
                            rep0 = offset;
                        }

                        seq[seq_bytes] = (ll_code << 5) | (ml_code << 2) | of_mode;
                        seq_bytes += 1;
                        if ll_code == 7 {
                            seq_bytes = write_varint(seq, seq_bytes, (ll - 7) as u32);
                        }
                        if ml_code == 7 {
                            seq_bytes = write_varint(seq, seq_bytes, (ml_base - 7) as u32);
                        }
                        if of_mode == 2 {
                            seq[seq_bytes] = (offset & 0xFF) as u8;
                            seq_bytes += 1;
                        } else if of_mode == 3 {
                            seq[seq_bytes] = (offset & 0xFF) as u8;
                            seq[seq_bytes + 1] = ((offset >> 8) & 0xFF) as u8;
                            seq_bytes += 2;
                        }

                        seq_count += 1;
                        if p + 5 <= block_len {
                            let h1 = hash4(src, p + 1);
                            ht[h1] = (p + 1) as u32;
                        }
                        p += ml;
                        anchor = p;
                        continue;
                    }
                }
                p += 1;
            }

            let rem_lit = block_len - anchor;
            lit[lit_len..lit_len + rem_lit].copy_from_slice(&src[anchor..block_len]);
            lit_len += rem_lit;

            let payload_len = 8 + lit_len + seq_bytes;
            if payload_len < block_len {
                let bh = last_block | (2 << 1) | ((payload_len as u32) << 3);
                comp[cpos] = (bh & 0xFF) as u8;
                comp[cpos + 1] = ((bh >> 8) & 0xFF) as u8;
                comp[cpos + 2] = ((bh >> 16) & 0xFF) as u8;
                cpos += 3;
                write_u32_le(comp, cpos, lit_len as u32);
                cpos += 4;
                write_u32_le(comp, cpos, seq_count);
                cpos += 4;
                comp[cpos..cpos + lit_len].copy_from_slice(&lit[..lit_len]);
                cpos += lit_len;
                comp[cpos..cpos + seq_bytes].copy_from_slice(&seq[..seq_bytes]);
                cpos += seq_bytes;
            } else {
                let bh = last_block | (0 << 1) | ((block_len as u32) << 3);
                comp[cpos] = (bh & 0xFF) as u8;
                comp[cpos + 1] = ((bh >> 8) & 0xFF) as u8;
                comp[cpos + 2] = ((bh >> 16) & 0xFF) as u8;
                cpos += 3;
                comp[cpos..cpos + block_len].copy_from_slice(src);
                cpos += block_len;
            }
        }

        block_start += block_len;
        if block_start >= input_len {
            break;
        }
    }

    let checksum = xxhash32(input, input_len);
    write_u32_le(comp, cpos, checksum);
    cpos + 4
}

unsafe fn decompress_frame(comp_len: usize) -> Option<usize> {
    if comp_len < 13 {
        return None;
    }
    let comp = &COMPRESSED_BUF[..comp_len];
    let out = &mut OUTPUT_BUF;

    if read_u32_le(comp, 0) != ZSTD_MAGIC {
        return None;
    }
    if comp[4] != FRAME_HEADER_DESC {
        return None;
    }
    let expected_size = read_u32_le(comp, 5) as usize;
    if expected_size > MAX_INPUT {
        return None;
    }

    let body_end = comp_len - 4;
    let mut cpos: usize = 9;
    let mut opos: usize = 0;
    let mut last_block: u32 = 0;

    while last_block == 0 {
        if cpos + 3 > body_end {
            return None;
        }
        let bh = (comp[cpos] as u32)
            | ((comp[cpos + 1] as u32) << 8)
            | ((comp[cpos + 2] as u32) << 16);
        cpos += 3;

        last_block = bh & 1;
        let block_type = (bh >> 1) & 3;
        let block_size = (bh >> 3) as usize;

        if block_type == 0 {
            if cpos + block_size > body_end || opos + block_size > expected_size {
                return None;
            }
            out[opos..opos + block_size].copy_from_slice(&comp[cpos..cpos + block_size]);
            cpos += block_size;
            opos += block_size;
        } else if block_type == 1 {
            if cpos + 1 > body_end || opos + block_size > expected_size {
                return None;
            }
            let val = comp[cpos];
            cpos += 1;
            let mut i = 0;
            while i < block_size {
                out[opos + i] = val;
                i += 1;
            }
            opos += block_size;
        } else if block_type == 2 {
            if block_size < 8 || cpos + block_size > body_end {
                return None;
            }
            let block_end = cpos + block_size;
            let lit_len = read_u32_le(comp, cpos) as usize;
            cpos += 4;
            let seq_count = read_u32_le(comp, cpos);
            cpos += 4;
            let lit_start = cpos;
            if lit_start + lit_len > block_end {
                return None;
            }
            let mut lit_pos: usize = 0;
            let mut seq_pos = lit_start + lit_len;
            let mut rep0: usize = 1;
            let mut rep1: usize = 4;
            let block_out_start = opos;

            let mut s: u32 = 0;
            while s < seq_count {
                if seq_pos >= block_end {
                    return None;
                }
                let tag = comp[seq_pos];
                seq_pos += 1;
                let mut ll = ((tag >> 5) & 7) as usize;
                let ml_code = ((tag >> 2) & 7) as usize;
                let of_mode = tag & 3;

                if ll == 7 {
                    let mut extra: usize = 0;
                    let mut shift: u32 = 0;
                    loop {
                        if seq_pos >= block_end {
                            return None;
                        }
                        let b = comp[seq_pos];
                        seq_pos += 1;
                        extra |= ((b & 0x7F) as usize) << shift;
                        if (b & 0x80) == 0 {
                            break;
                        }
                        shift += 7;
                    }
                    ll = 7 + extra;
                }

                let mut ml = ml_code + 4;
                if ml_code == 7 {
                    let mut extra: usize = 0;
                    let mut shift: u32 = 0;
                    loop {
                        if seq_pos >= block_end {
                            return None;
                        }
                        let b = comp[seq_pos];
                        seq_pos += 1;
                        extra |= ((b & 0x7F) as usize) << shift;
                        if (b & 0x80) == 0 {
                            break;
                        }
                        shift += 7;
                    }
                    ml = 11 + extra;
                }

                let offset: usize;
                if of_mode == 0 {
                    offset = rep0;
                } else if of_mode == 1 {
                    offset = rep1;
                    rep1 = rep0;
                    rep0 = offset;
                } else if of_mode == 2 {
                    if seq_pos >= block_end {
                        return None;
                    }
                    offset = comp[seq_pos] as usize;
                    seq_pos += 1;
                    rep1 = rep0;
                    rep0 = offset;
                } else {
                    if seq_pos + 2 > block_end {
                        return None;
                    }
                    offset = (comp[seq_pos] as usize) | ((comp[seq_pos + 1] as usize) << 8);
                    seq_pos += 2;
                    rep1 = rep0;
                    rep0 = offset;
                }

                if lit_pos + ll > lit_len || opos + ll + ml > expected_size {
                    return None;
                }
                out[opos..opos + ll]
                    .copy_from_slice(&comp[lit_start + lit_pos..lit_start + lit_pos + ll]);
                lit_pos += ll;
                opos += ll;

                if offset == 0 || offset > opos - block_out_start {
                    return None;
                }
                let match_src = opos - offset;
                let mut k = 0;
                while k < ml {
                    out[opos + k] = out[match_src + k];
                    k += 1;
                }
                opos += ml;
                s += 1;
            }

            let rem_lit = lit_len - lit_pos;
            if opos + rem_lit > expected_size {
                return None;
            }
            out[opos..opos + rem_lit]
                .copy_from_slice(&comp[lit_start + lit_pos..lit_start + lit_pos + rem_lit]);
            opos += rem_lit;

            if seq_pos != block_end {
                return None;
            }
            cpos = block_end;
        } else {
            return None;
        }
    }

    if opos != expected_size || cpos != body_end {
        return None;
    }
    let stored_xxh = read_u32_le(comp, body_end);
    let calc_xxh = xxhash32(out, opos);
    if calc_xxh != stored_xxh {
        return None;
    }
    Some(opos)
}

#[no_mangle]
pub extern "C" fn get_input_ptr() -> u32 {
    unsafe { INPUT_BUF.as_ptr() as u32 }
}

#[no_mangle]
pub extern "C" fn get_output_ptr() -> u32 {
    unsafe { OUTPUT_BUF.as_ptr() as u32 }
}

#[no_mangle]
pub extern "C" fn get_result_ptr() -> u32 {
    unsafe { RESULT_BUF.as_ptr() as u32 }
}

#[no_mangle]
pub extern "C" fn zstd_roundtrip(input_len: u32) -> u32 {
    unsafe {
        RESULT_BUF = [0; 4];
        let len = input_len as usize;
        if len > MAX_INPUT {
            return 0;
        }
        let comp_len = compress_frame(len);
        let restored_len = match decompress_frame(comp_len) {
            Some(v) => v,
            None => return 0,
        };
        if restored_len != len {
            return 0;
        }
        let mut i = 0;
        while i < len {
            if OUTPUT_BUF[i] != INPUT_BUF[i] {
                return 0;
            }
            i += 1;
        }
        let comp_hash = fnv1a32(&COMPRESSED_BUF, comp_len);
        let rest_hash = fnv1a32(&OUTPUT_BUF, restored_len);
        RESULT_BUF[0] = comp_len as u32;
        RESULT_BUF[1] = restored_len as u32;
        RESULT_BUF[2] = comp_hash;
        RESULT_BUF[3] = rest_hash;
        comp_hash ^ rest_hash
    }
}
