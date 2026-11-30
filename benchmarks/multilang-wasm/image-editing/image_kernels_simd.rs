#![no_std]

use core::arch::wasm32::*;

#[panic_handler]
fn panic(_info: &core::panic::PanicInfo) -> ! {
    unreachable()
}

// Track B SIMD128 image-editing kernels (bit-identical to Track A image_kernels.rs).
// Fixed page-0 ABI layout (bytes):
//   source RGBA = 0, output RGBA = 16384, visited mask / luma = 32768,
//   stack / horizontal u16 = 36864, nine u32 counters = 49152.
// No `static` state so bss/data never overlaps page-0 host memory.

const SRC: usize = 0;
const OUT: usize = 16384;
const MASK_LUMA: usize = 32768;
const STACK_HORIZ: usize = 36864;
const COUNTERS: usize = 49152;
const FLOOD_THRESHOLD: u8 = 12;
const FLOOD_REPLACE_RGBA: u32 = 0xbfe6_8b22; // (34, 139, 230, 191) LE

#[inline(always)]
fn mem_zero() -> *mut u8 {
    core::hint::black_box(0usize) as *mut u8
}

#[inline(always)]
unsafe fn write_counters(
    base: *mut u8,
    operations: u32,
    read_bytes: u32,
    write_bytes: u32,
    visited_pixels: u32,
    changed_pixels: u32,
    neighbor_tests: u32,
    stack_pushes: u32,
    stack_pops: u32,
    max_frontier: u32,
) {
    let ctr = base.add(COUNTERS) as *mut u32;
    *ctr.add(0) = operations;
    *ctr.add(1) = read_bytes;
    *ctr.add(2) = write_bytes;
    *ctr.add(3) = visited_pixels;
    *ctr.add(4) = changed_pixels;
    *ctr.add(5) = neighbor_tests;
    *ctr.add(6) = stack_pushes;
    *ctr.add(7) = stack_pops;
    *ctr.add(8) = max_frontier;
}

#[no_mangle]
pub extern "C" fn flood_fill(width: u32, height: u32, seed_x: u32, seed_y: u32) {
    unsafe {
        let base = mem_zero();
        let src32 = base.add(SRC) as *const u32;
        let out32 = base.add(OUT) as *mut u32;
        let mask = base.add(MASK_LUMA);
        let stack = base.add(STACK_HORIZ) as *mut u32;

        let seed_index = seed_y * width + seed_x;
        let seed_px = *src32.add(seed_index as usize);

        if seed_px == FLOOD_REPLACE_RGBA {
            write_counters(base, 4, 4, 0, 0, 0, 0, 0, 0, 0);
            return;
        }

        let vseed = u32x4_splat(seed_px);
        let vthresh = u8x16_splat(FLOOD_THRESHOLD);
        let vhi = u8x16_add_sat(vseed, vthresh);
        let vlo = u8x16_sub_sat(vseed, vthresh);

        let mut stack_size: u32 = 1;
        let mut max_frontier: u32 = 1;
        let mut stack_pops: u32 = 0;
        let mut changed_pixels: u32 = 0;
        let mut neighbor_tests: u32 = 0;

        *mask.add(seed_index as usize) = 1;
        let total = width * height;
        let last_row = total - width;
        let w_m1 = width - 1;

        if (width & w_m1) == 0 {
            *stack.add(0) = seed_index;
            while stack_size != 0 {
                stack_size -= 1;
                let index = *stack.add(stack_size as usize);
                stack_pops += 1;

                let vpx = v128_load32_zero(src32.add(index as usize));
                let bad = v128_or(u8x16_sub_sat(vpx, vhi), u8x16_sub_sat(vlo, vpx));
                if u32x4_extract_lane::<0>(bad) == 0 {
                    *out32.add(index as usize) = FLOOD_REPLACE_RGBA;
                    changed_pixels += 1;

                    let x = index & w_m1;
                    if index >= width && index < last_row && x > 0 && x < w_m1 {
                        neighbor_tests += 4;
                        let n0 = index - width;
                        let n1 = index + 1;
                        let n2 = index + width;
                        let n3 = index - 1;
                        if *mask.add(n0 as usize) == 0 {
                            *mask.add(n0 as usize) = 1;
                            *stack.add(stack_size as usize) = n0;
                            stack_size += 1;
                        }
                        if *mask.add(n1 as usize) == 0 {
                            *mask.add(n1 as usize) = 1;
                            *stack.add(stack_size as usize) = n1;
                            stack_size += 1;
                        }
                        if *mask.add(n2 as usize) == 0 {
                            *mask.add(n2 as usize) = 1;
                            *stack.add(stack_size as usize) = n2;
                            stack_size += 1;
                        }
                        if *mask.add(n3 as usize) == 0 {
                            *mask.add(n3 as usize) = 1;
                            *stack.add(stack_size as usize) = n3;
                            stack_size += 1;
                        }
                    } else {
                        if index >= width {
                            neighbor_tests += 1;
                            let n = index - width;
                            if *mask.add(n as usize) == 0 {
                                *mask.add(n as usize) = 1;
                                *stack.add(stack_size as usize) = n;
                                stack_size += 1;
                            }
                        }
                        if x < w_m1 {
                            neighbor_tests += 1;
                            let n = index + 1;
                            if *mask.add(n as usize) == 0 {
                                *mask.add(n as usize) = 1;
                                *stack.add(stack_size as usize) = n;
                                stack_size += 1;
                            }
                        }
                        if index < last_row {
                            neighbor_tests += 1;
                            let n = index + width;
                            if *mask.add(n as usize) == 0 {
                                *mask.add(n as usize) = 1;
                                *stack.add(stack_size as usize) = n;
                                stack_size += 1;
                            }
                        }
                        if x > 0 {
                            neighbor_tests += 1;
                            let n = index - 1;
                            if *mask.add(n as usize) == 0 {
                                *mask.add(n as usize) = 1;
                                *stack.add(stack_size as usize) = n;
                                stack_size += 1;
                            }
                        }
                    }
                    if stack_size > max_frontier {
                        max_frontier = stack_size;
                    }
                }
            }
        } else {
            *stack.add(0) = (seed_index << 16) | seed_x;
            while stack_size != 0 {
                stack_size -= 1;
                let packed = *stack.add(stack_size as usize);
                let index = packed >> 16;
                let x = packed & 0xffff;
                stack_pops += 1;

                let vpx = v128_load32_zero(src32.add(index as usize));
                let bad = v128_or(u8x16_sub_sat(vpx, vhi), u8x16_sub_sat(vlo, vpx));
                if u32x4_extract_lane::<0>(bad) == 0 {
                    *out32.add(index as usize) = FLOOD_REPLACE_RGBA;
                    changed_pixels += 1;

                    if index >= width {
                        neighbor_tests += 1;
                        let n = index - width;
                        if *mask.add(n as usize) == 0 {
                            *mask.add(n as usize) = 1;
                            *stack.add(stack_size as usize) = (n << 16) | x;
                            stack_size += 1;
                        }
                    }
                    if x < w_m1 {
                        neighbor_tests += 1;
                        let n = index + 1;
                        if *mask.add(n as usize) == 0 {
                            *mask.add(n as usize) = 1;
                            *stack.add(stack_size as usize) = (n << 16) | (x + 1);
                            stack_size += 1;
                        }
                    }
                    if index < last_row {
                        neighbor_tests += 1;
                        let n = index + width;
                        if *mask.add(n as usize) == 0 {
                            *mask.add(n as usize) = 1;
                            *stack.add(stack_size as usize) = (n << 16) | x;
                            stack_size += 1;
                        }
                    }
                    if x > 0 {
                        neighbor_tests += 1;
                        let n = index - 1;
                        if *mask.add(n as usize) == 0 {
                            *mask.add(n as usize) = 1;
                            *stack.add(stack_size as usize) = (n << 16) | (x - 1);
                            stack_size += 1;
                        }
                    }
                    if stack_size > max_frontier {
                        max_frontier = stack_size;
                    }
                }
            }
        }

        let stack_pushes = stack_pops;
        let operations = 4 + stack_pops * 8 + neighbor_tests;
        let read_bytes = 4 + stack_pops * 8 + neighbor_tests;
        let write_bytes = stack_pushes * 5 + changed_pixels * 4;
        write_counters(
            base,
            operations,
            read_bytes,
            write_bytes,
            stack_pops,
            changed_pixels,
            neighbor_tests,
            stack_pushes,
            stack_pops,
            max_frontier,
        );
    }
}

#[no_mangle]
pub extern "C" fn luma_gaussian_pipeline(width: u32, height: u32) {
    unsafe {
        let base = mem_zero();
        let src = base.add(SRC) as *const u8;
        let out = base.add(OUT);
        let luma = base.add(MASK_LUMA);
        let horiz = base.add(STACK_HORIZ) as *mut u16;

        let w = width as usize;
        let h = height as usize;
        let pixels = w * h;

        // Pass 1: Integer luma (77*R + 150*G + 29*B + 128) >> 8 — 16 pixels/iter in SIMD128.
        let k77 = u16x8_splat(77);
        let k150 = u16x8_splat(150);
        let k29 = u16x8_splat(29);
        let k128 = u16x8_splat(128);

        let mut i = 0usize;
        while i + 16 <= pixels {
            let p = src.add(i * 4);
            let p0 = v128_load(p as *const v128);
            let p1 = v128_load(p.add(16) as *const v128);
            let p2 = v128_load(p.add(32) as *const v128);
            let p3 = v128_load(p.add(48) as *const v128);

            let rg0 = u8x16_shuffle::<0, 4, 8, 12, 16, 20, 24, 28, 1, 5, 9, 13, 17, 21, 25, 29>(p0, p1);
            let b0 = u8x16_shuffle::<2, 6, 10, 14, 18, 22, 26, 30, 0, 0, 0, 0, 0, 0, 0, 0>(p0, p1);
            let s0 = u16x8_add(
                u16x8_add(
                    u16x8_mul(u16x8_extend_low_u8x16(rg0), k77),
                    u16x8_mul(u16x8_extend_high_u8x16(rg0), k150),
                ),
                u16x8_add(u16x8_mul(u16x8_extend_low_u8x16(b0), k29), k128),
            );
            let l0 = u16x8_shr(s0, 8);

            let rg1 = u8x16_shuffle::<0, 4, 8, 12, 16, 20, 24, 28, 1, 5, 9, 13, 17, 21, 25, 29>(p2, p3);
            let b1 = u8x16_shuffle::<2, 6, 10, 14, 18, 22, 26, 30, 0, 0, 0, 0, 0, 0, 0, 0>(p2, p3);
            let s1 = u16x8_add(
                u16x8_add(
                    u16x8_mul(u16x8_extend_low_u8x16(rg1), k77),
                    u16x8_mul(u16x8_extend_high_u8x16(rg1), k150),
                ),
                u16x8_add(u16x8_mul(u16x8_extend_low_u8x16(b1), k29), k128),
            );
            let l1 = u16x8_shr(s1, 8);

            v128_store(luma.add(i) as *mut v128, u8x16_narrow_i16x8(l0, l1));
            i += 16;
        }
        while i < pixels {
            let o = i * 4;
            let v = (77 * (*src.add(o) as u32)
                + 150 * (*src.add(o + 1) as u32)
                + 29 * (*src.add(o + 2) as u32)
                + 128)
                >> 8;
            *luma.add(i) = v as u8;
            i += 1;
        }

        // Pass 2: Horizontal [1, 2, 1] per row — aligned 8-pixel SIMD128 across entire row.
        for y in 0..h {
            let lrow = luma.add(y * w);
            let hrow = horiz.add(y * w);
            if w >= 9 {
                let m0 = u16x8_load_extend_u8x8(lrow);
                let l0 = u16x8_shuffle::<0, 0, 1, 2, 3, 4, 5, 6>(m0, m0);
                let r0 = u16x8_load_extend_u8x8(lrow.add(1));
                v128_store(hrow as *mut v128, u16x8_add(u16x8_add(l0, r0), u16x8_shl(m0, 1)));

                let mut x = 8usize;
                while x + 8 < w {
                    let vl = u16x8_load_extend_u8x8(lrow.add(x - 1));
                    let vm = u16x8_load_extend_u8x8(lrow.add(x));
                    let vr = u16x8_load_extend_u8x8(lrow.add(x + 1));
                    v128_store(
                        hrow.add(x) as *mut v128,
                        u16x8_add(u16x8_add(vl, vr), u16x8_shl(vm, 1)),
                    );
                    x += 8;
                }
                let tail = w - 8;
                let vlt = u16x8_load_extend_u8x8(lrow.add(tail - 1));
                let vmt = u16x8_load_extend_u8x8(lrow.add(tail));
                let vrt = u16x8_shuffle::<1, 2, 3, 4, 5, 6, 7, 7>(vmt, vmt);
                v128_store(
                    hrow.add(tail) as *mut v128,
                    u16x8_add(u16x8_add(vlt, vrt), u16x8_shl(vmt, 1)),
                );
            } else if w == 1 {
                *hrow = 4 * (*lrow as u16);
            } else {
                *hrow = 3 * (*lrow as u16) + (*lrow.add(1) as u16);
                for x in 1..(w - 1) {
                    *hrow.add(x) =
                        (*lrow.add(x - 1) as u16) + 2 * (*lrow.add(x) as u16) + (*lrow.add(x + 1) as u16);
                }
                *hrow.add(w - 1) = (*lrow.add(w - 2) as u16) + 3 * (*lrow.add(w - 1) as u16);
            }
        }

        // Pass 3: Vertical [1, 2, 1] + RGBA pack — 8 pixels/iter in u16x8 SIMD128 + u8x16_shuffle.
        let k8 = u16x8_splat(8);
        for y in 0..h {
            let ty = if y == 0 { 0 } else { y - 1 };
            let by = if y + 1 >= h { y } else { y + 1 };
            let trow = horiz.add(ty * w);
            let mrow = horiz.add(y * w);
            let brow = horiz.add(by * w);
            let srow = src.add(y * w * 4);
            let orow = out.add(y * w * 4);

            let mut x = 0usize;
            while x + 8 <= w {
                let vt = v128_load(trow.add(x) as *const v128);
                let vm = v128_load(mrow.add(x) as *const v128);
                let vb = v128_load(brow.add(x) as *const v128);
                let val = u16x8_shr(
                    u16x8_add(u16x8_add(vt, vb), u16x8_add(u16x8_shl(vm, 1), k8)),
                    4,
                );
                let s0 = v128_load(srow.add(x * 4) as *const v128);
                let s1 = v128_load(srow.add(x * 4 + 16) as *const v128);
                let o0 = u8x16_shuffle::<0, 0, 0, 19, 2, 2, 2, 23, 4, 4, 4, 27, 6, 6, 6, 31>(val, s0);
                let o1 = u8x16_shuffle::<8, 8, 8, 19, 10, 10, 10, 23, 12, 12, 12, 27, 14, 14, 14, 31>(val, s1);
                v128_store(orow.add(x * 4) as *mut v128, o0);
                v128_store(orow.add(x * 4 + 16) as *mut v128, o1);
                x += 8;
            }
            while x < w {
                let v = (((*trow.add(x) as u32)
                    + 2 * (*mrow.add(x) as u32)
                    + (*brow.add(x) as u32)
                    + 8)
                    >> 4) as u8;
                let o = x * 4;
                *orow.add(o) = v;
                *orow.add(o + 1) = v;
                *orow.add(o + 2) = v;
                *orow.add(o + 3) = *srow.add(o + 3);
                x += 1;
            }
        }

        let px = pixels as u32;
        write_counters(base, px * 19, px * 13, px * 7, px, 0, 0, 0, 0, 0);
    }
}
