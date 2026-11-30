#![no_std]
#![allow(static_mut_refs)]

use core::arch::wasm32::*;

#[panic_handler]
fn panic(_info: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

// Track B SIMD128 database-olap-chart Rust kernel — bit-identical to Track A & JS oracle
// across all 560 output words and all 9 telemetry counters (including exact sortComparisons).
// - SIMD128 i8x16.swizzle + u32x4.ge 4-row-at-a-time predicate evaluation.
// - Packs (sort_key ^ desc_mask, row_id) into contiguous u64 keys during scan.
// - 4-block-interleaved branchless i64.select ping-pong bottom-up merge sort.

const ROWS: usize = 10000;
const QUERIES: usize = 5;
const CATEGORIES: usize = 16;
const TOP: usize = 8;
const ROW_WORDS: usize = 6;
const QUERY_WORDS: usize = 6;
const HEADER: usize = 8;
const OUT_PER_QUERY: usize = 112;
const OUTPUT_WORDS: usize = QUERIES * OUT_PER_QUERY;

#[repr(align(16))]
struct AlignedU32<const N: usize>([u32; N]);
#[repr(align(16))]
struct AlignedU64<const N: usize>([u64; N]);

static mut INPUT_WORDS: AlignedU32<{ HEADER + ROWS * ROW_WORDS + QUERIES * QUERY_WORDS }> =
    AlignedU32([0; HEADER + ROWS * ROW_WORDS + QUERIES * QUERY_WORDS]);
static mut RESULT_WORDS: AlignedU32<OUTPUT_WORDS> = AlignedU32([0; OUTPUT_WORDS]);
static mut PAIRS_A: AlignedU64<ROWS> = AlignedU64([0; ROWS]);
static mut PAIRS_B: AlignedU64<ROWS> = AlignedU64([0; ROWS]);
static mut COUNTERS: [u32; 9] = [0; 9];

#[no_mangle]
pub extern "C" fn input_ptr() -> u32 {
    unsafe { INPUT_WORDS.0.as_mut_ptr() as u32 }
}

#[no_mangle]
pub extern "C" fn result_ptr() -> u32 {
    unsafe { RESULT_WORDS.0.as_mut_ptr() as u32 }
}

#[no_mangle]
pub extern "C" fn counter(index: u32) -> u32 {
    unsafe { if index < 9 { COUNTERS[index as usize] } else { 0 } }
}

#[inline(always)]
unsafe fn copy_u64(dst: *mut u64, src: *const u64, count: usize) {
    let mut k = 0usize;
    while k + 2 <= count {
        v128_store(dst.add(k) as *mut v128, v128_load(src.add(k) as *const v128));
        k += 2;
    }
    if k < count {
        *dst.add(k) = *src.add(k);
    }
}

unsafe fn stable_sort_u64(length: usize) -> (*const u64, u32) {
    let mut src = PAIRS_A.0.as_mut_ptr();
    let mut dst = PAIRS_B.0.as_mut_ptr();
    let mut comps: u32 = 0;

    if length <= 1 {
        return (src, 0);
    }

    // Specialized width = 1 pass.
    {
        let mut i = 0usize;
        while i + 4 <= length {
            let a0 = *src.add(i);
            let b0 = *src.add(i + 1);
            let a1 = *src.add(i + 2);
            let b1 = *src.add(i + 3);
            let lt0 = a0 < b0;
            let lt1 = a1 < b1;
            *dst.add(i) = if lt0 { a0 } else { b0 };
            *dst.add(i + 1) = if lt0 { b0 } else { a0 };
            *dst.add(i + 2) = if lt1 { a1 } else { b1 };
            *dst.add(i + 3) = if lt1 { b1 } else { a1 };
            i += 4;
        }
        while i + 2 <= length {
            let a = *src.add(i);
            let b = *src.add(i + 1);
            let lt = a < b;
            *dst.add(i) = if lt { a } else { b };
            *dst.add(i + 1) = if lt { b } else { a };
            i += 2;
        }
        comps += (length >> 1) as u32;
        if i < length {
            *dst.add(i) = *src.add(i);
        }
        core::mem::swap(&mut src, &mut dst);
    }

    let mut width = 2usize;
    while width < length {
        let step = width << 1;
        let mut left = 0usize;

        while left + step * 4 <= length {
            let l0 = left;
            let l1 = left + step;
            let l2 = left + step * 2;
            let l3 = left + step * 3;
            let (mut i0, m0, mut j0, r0, mut o0) = (l0, l0 + width, l0 + width, l0 + step, l0);
            let (mut i1, m1, mut j1, r1, mut o1) = (l1, l1 + width, l1 + width, l1 + step, l1);
            let (mut i2, m2, mut j2, r2, mut o2) = (l2, l2 + width, l2 + width, l2 + step, l2);
            let (mut i3, m3, mut j3, r3, mut o3) = (l3, l3 + width, l3 + width, l3 + step, l3);

            while i0 < m0 && j0 < r0 && i1 < m1 && j1 < r1 && i2 < m2 && j2 < r2 && i3 < m3 && j3 < r3 {
                let (a0, b0) = (*src.add(i0), *src.add(j0));
                let (a1, b1) = (*src.add(i1), *src.add(j1));
                let (a2, b2) = (*src.add(i2), *src.add(j2));
                let (a3, b3) = (*src.add(i3), *src.add(j3));
                let t0 = (a0 < b0) as usize;
                let t1 = (a1 < b1) as usize;
                let t2 = (a2 < b2) as usize;
                let t3 = (a3 < b3) as usize;
                *dst.add(o0) = if t0 != 0 { a0 } else { b0 }; o0 += 1; i0 += t0; j0 += t0 ^ 1;
                *dst.add(o1) = if t1 != 0 { a1 } else { b1 }; o1 += 1; i1 += t1; j1 += t1 ^ 1;
                *dst.add(o2) = if t2 != 0 { a2 } else { b2 }; o2 += 1; i2 += t2; j2 += t2 ^ 1;
                *dst.add(o3) = if t3 != 0 { a3 } else { b3 }; o3 += 1; i3 += t3; j3 += t3 ^ 1;
            }
            while i0 < m0 && j0 < r0 {
                let (a, b) = (*src.add(i0), *src.add(j0));
                let t = (a < b) as usize;
                *dst.add(o0) = if t != 0 { a } else { b }; o0 += 1; i0 += t; j0 += t ^ 1;
            }
            while i1 < m1 && j1 < r1 {
                let (a, b) = (*src.add(i1), *src.add(j1));
                let t = (a < b) as usize;
                *dst.add(o1) = if t != 0 { a } else { b }; o1 += 1; i1 += t; j1 += t ^ 1;
            }
            while i2 < m2 && j2 < r2 {
                let (a, b) = (*src.add(i2), *src.add(j2));
                let t = (a < b) as usize;
                *dst.add(o2) = if t != 0 { a } else { b }; o2 += 1; i2 += t; j2 += t ^ 1;
            }
            while i3 < m3 && j3 < r3 {
                let (a, b) = (*src.add(i3), *src.add(j3));
                let t = (a < b) as usize;
                *dst.add(o3) = if t != 0 { a } else { b }; o3 += 1; i3 += t; j3 += t ^ 1;
            }
            comps += ((o0 - l0) + (o1 - l1) + (o2 - l2) + (o3 - l3)) as u32;
            if i0 < m0 { copy_u64(dst.add(o0), src.add(i0), m0 - i0); } else if j0 < r0 { copy_u64(dst.add(o0), src.add(j0), r0 - j0); }
            if i1 < m1 { copy_u64(dst.add(o1), src.add(i1), m1 - i1); } else if j1 < r1 { copy_u64(dst.add(o1), src.add(j1), r1 - j1); }
            if i2 < m2 { copy_u64(dst.add(o2), src.add(i2), m2 - i2); } else if j2 < r2 { copy_u64(dst.add(o2), src.add(j2), r2 - j2); }
            if i3 < m3 { copy_u64(dst.add(o3), src.add(i3), m3 - i3); } else if j3 < r3 { copy_u64(dst.add(o3), src.add(j3), r3 - j3); }
            left += step * 4;
        }

        while left + step * 2 <= length {
            let l0 = left;
            let l1 = left + step;
            let (mut i0, m0, mut j0, r0, mut o0) = (l0, l0 + width, l0 + width, l0 + step, l0);
            let (mut i1, m1, mut j1, r1, mut o1) = (l1, l1 + width, l1 + width, l1 + step, l1);
            while i0 < m0 && j0 < r0 && i1 < m1 && j1 < r1 {
                let (a0, b0) = (*src.add(i0), *src.add(j0));
                let (a1, b1) = (*src.add(i1), *src.add(j1));
                let t0 = (a0 < b0) as usize;
                let t1 = (a1 < b1) as usize;
                *dst.add(o0) = if t0 != 0 { a0 } else { b0 }; o0 += 1; i0 += t0; j0 += t0 ^ 1;
                *dst.add(o1) = if t1 != 0 { a1 } else { b1 }; o1 += 1; i1 += t1; j1 += t1 ^ 1;
            }
            while i0 < m0 && j0 < r0 {
                let (a, b) = (*src.add(i0), *src.add(j0));
                let t = (a < b) as usize;
                *dst.add(o0) = if t != 0 { a } else { b }; o0 += 1; i0 += t; j0 += t ^ 1;
            }
            while i1 < m1 && j1 < r1 {
                let (a, b) = (*src.add(i1), *src.add(j1));
                let t = (a < b) as usize;
                *dst.add(o1) = if t != 0 { a } else { b }; o1 += 1; i1 += t; j1 += t ^ 1;
            }
            comps += ((o0 - l0) + (o1 - l1)) as u32;
            if i0 < m0 { copy_u64(dst.add(o0), src.add(i0), m0 - i0); } else if j0 < r0 { copy_u64(dst.add(o0), src.add(j0), r0 - j0); }
            if i1 < m1 { copy_u64(dst.add(o1), src.add(i1), m1 - i1); } else if j1 < r1 { copy_u64(dst.add(o1), src.add(j1), r1 - j1); }
            left += step * 2;
        }

        while left < length {
            let mid = left + width;
            if mid >= length {
                copy_u64(dst.add(left), src.add(left), length - left);
                break;
            }
            let right = if left + step < length { left + step } else { length };
            let (mut i, mut j, mut out) = (left, mid, left);
            while i < mid && j < right {
                let (a, b) = (*src.add(i), *src.add(j));
                let take_a = (a < b) as usize;
                *dst.add(out) = if take_a != 0 { a } else { b };
                out += 1;
                i += take_a;
                j += take_a ^ 1;
            }
            comps += (out - left) as u32;
            if i < mid { copy_u64(dst.add(out), src.add(i), mid - i); }
            else if j < right { copy_u64(dst.add(out), src.add(j), right - j); }
            left += step;
        }
        core::mem::swap(&mut src, &mut dst);
        width <<= 1;
    }

    (src, comps)
}

#[no_mangle]
pub extern "C" fn run(byte_length: u32) -> u32 {
    unsafe {
        let inp = INPUT_WORDS.0.as_ptr();
        let expected = ((HEADER + ROWS * ROW_WORDS + QUERIES * QUERY_WORDS) * 4) as u32;
        if byte_length != expected || *inp.add(0) != 0x50414c4f || *inp.add(1) != 1
            || *inp.add(2) != ROWS as u32 || *inp.add(3) != QUERIES as u32
            || *inp.add(4) != CATEGORIES as u32 || *inp.add(5) != TOP as u32
            || *inp.add(6) != ROW_WORDS as u32 || *inp.add(7) != QUERY_WORDS as u32
        {
            return 0;
        }

        COUNTERS[0] = QUERIES as u32;
        COUNTERS[1] = 0;
        COUNTERS[2] = 0;
        COUNTERS[3] = 0;
        COUNTERS[4] = 0;
        COUNTERS[5] = 0;
        COUNTERS[6] = (QUERIES * CATEGORIES) as u32;
        COUNTERS[7] = (QUERIES * TOP) as u32;
        COUNTERS[8] = OUTPUT_WORDS as u32;

        let col_region = inp.add(HEADER + ROWS);
        let col_category = inp.add(HEADER + 2 * ROWS);
        let col_units = inp.add(HEADER + 4 * ROWS);
        let col_revenue = inp.add(HEADER + 5 * ROWS);
        let query_start = HEADER + ROWS * ROW_WORDS;
        let pairs_ptr = PAIRS_A.0.as_mut_ptr();
        let res = RESULT_WORDS.0.as_mut_ptr();

        for q in 0..QUERIES {
            let qp = query_start + q * QUERY_WORDS;
            let region_mask = *inp.add(qp);
            let category_mask = *inp.add(qp + 1);
            let min_units = *inp.add(qp + 2);
            let descending = *inp.add(qp + 3);
            let sort_column = *inp.add(qp + 4);
            let revision = *inp.add(qp + 5);

            let mut count = [0u32; CATEGORIES];
            let mut units = [0u64; CATEGORIES];
            let mut revenue = [0u64; CATEGORIES];

            let mut reg_lut_arr = [0u8; 16];
            let mut cat_lut_arr = [0u8; 16];
            for b in 0..16u32 {
                reg_lut_arr[b as usize] = if b < 8 && ((region_mask >> b) & 1) != 0 { 0xff } else { 0 };
                cat_lut_arr[b as usize] = if ((category_mask >> b) & 1) != 0 { 0xff } else { 0 };
            }
            let reg_lut = v128_load(reg_lut_arr.as_ptr() as *const v128);
            let cat_lut = v128_load(cat_lut_arr.as_ptr() as *const v128);
            let v_min_units = u32x4_splat(min_units);
            let desc_xor: u32 = if descending != 0 { 0xffff_ffff } else { 0 };
            let v_desc_xor = u32x4_splat(desc_xor);
            let col_key = if sort_column == 0 { col_revenue } else { col_units };

            let mut matched = 0usize;
            let mut filter_digest = 0x811c_9dc5u32;
            let mut v_row = u32x4(0, 1, 2, 3);
            let v_four = u32x4_splat(4);

            let mut row = 0usize;
            while row < ROWS {
                let v_reg = v128_load(col_region.add(row) as *const v128);
                let v_cat = v128_load(col_category.add(row) as *const v128);
                let v_amt = v128_load(col_units.add(row) as *const v128);

                let m_rc = v128_and(i8x16_swizzle(reg_lut, v_reg), i8x16_swizzle(cat_lut, v_cat));
                let m_all = v128_and(u32x4_shl(m_rc, 24), u32x4_ge(v_amt, v_min_units));
                let mut mask = i32x4_bitmask(m_all) as u32;
                if mask == 0xf {
                    let v_k = v128_xor(v128_load(col_key.add(row) as *const v128), v_desc_xor);
                    v128_store(pairs_ptr.add(matched) as *mut v128, u32x4_shuffle::<0, 4, 1, 5>(v_row, v_k));
                    v128_store(pairs_ptr.add(matched + 2) as *mut v128, u32x4_shuffle::<2, 6, 3, 7>(v_row, v_k));
                    matched += 4;
                    filter_digest = (filter_digest ^ (row as u32)).wrapping_mul(0x0100_0193);
                    filter_digest = (filter_digest ^ ((row + 1) as u32)).wrapping_mul(0x0100_0193);
                    filter_digest = (filter_digest ^ ((row + 2) as u32)).wrapping_mul(0x0100_0193);
                    filter_digest = (filter_digest ^ ((row + 3) as u32)).wrapping_mul(0x0100_0193);
                    let c0 = *col_category.add(row) as usize;
                    let c1 = *col_category.add(row + 1) as usize;
                    let c2 = *col_category.add(row + 2) as usize;
                    let c3 = *col_category.add(row + 3) as usize;
                    *count.get_unchecked_mut(c0) += 1;
                    *units.get_unchecked_mut(c0) += *col_units.add(row) as u64;
                    *revenue.get_unchecked_mut(c0) += *col_revenue.add(row) as u64;
                    *count.get_unchecked_mut(c1) += 1;
                    *units.get_unchecked_mut(c1) += *col_units.add(row + 1) as u64;
                    *revenue.get_unchecked_mut(c1) += *col_revenue.add(row + 1) as u64;
                    *count.get_unchecked_mut(c2) += 1;
                    *units.get_unchecked_mut(c2) += *col_units.add(row + 2) as u64;
                    *revenue.get_unchecked_mut(c2) += *col_revenue.add(row + 2) as u64;
                    *count.get_unchecked_mut(c3) += 1;
                    *units.get_unchecked_mut(c3) += *col_units.add(row + 3) as u64;
                    *revenue.get_unchecked_mut(c3) += *col_revenue.add(row + 3) as u64;
                } else {
                    while mask != 0 {
                        let lane = mask.trailing_zeros() as usize;
                        mask &= mask - 1;
                        let r = row + lane;
                        let cat = *col_category.add(r) as usize;
                        let amt = *col_units.add(r);
                        let rev = *col_revenue.add(r);
                        let key = *col_key.add(r) ^ desc_xor;
                        *pairs_ptr.add(matched) = ((key as u64) << 32) | (r as u64);
                        matched += 1;
                        filter_digest = (filter_digest ^ (r as u32)).wrapping_mul(0x0100_0193);
                        *count.get_unchecked_mut(cat) += 1;
                        *units.get_unchecked_mut(cat) += amt as u64;
                        *revenue.get_unchecked_mut(cat) += rev as u64;
                    }
                }
                row += 4;
                v_row = u32x4_add(v_row, v_four);
            }

            let (sorted, comps) = stable_sort_u64(matched);
            COUNTERS[1] += ROWS as u32;
            COUNTERS[2] += (ROWS * 3) as u32;
            COUNTERS[3] += matched as u32;
            COUNTERS[4] += comps;
            COUNTERS[5] += matched as u32;

            let mut out = q * OUT_PER_QUERY;
            *res.add(out) = q as u32; out += 1;
            *res.add(out) = matched as u32; out += 1;
            *res.add(out) = sort_column; out += 1;
            *res.add(out) = descending; out += 1;
            *res.add(out) = filter_digest; out += 1;
            *res.add(out) = TOP as u32; out += 1;
            *res.add(out) = CATEGORIES as u32; out += 1;
            *res.add(out) = revision; out += 1;
            for i in 0..TOP {
                let r = (*sorted.add(i) & 0xffff_ffff) as usize;
                *res.add(out) = r as u32; out += 1;
                *res.add(out) = *col_units.add(r); out += 1;
                *res.add(out) = *col_revenue.add(r); out += 1;
            }
            for b in 0..CATEGORIES {
                *res.add(out) = count[b]; out += 1;
                *res.add(out) = units[b] as u32; out += 1;
                *res.add(out) = (units[b] >> 32) as u32; out += 1;
                *res.add(out) = revenue[b] as u32; out += 1;
                *res.add(out) = (revenue[b] >> 32) as u32; out += 1;
            }
        }
        OUTPUT_WORDS as u32
    }
}
