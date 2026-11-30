#![no_std]
#![no_main]

use core::arch::wasm32::*;
use core::panic::PanicInfo;

// Track B SIMD128 + 2-word/row sparse bitset broadphase ECS frame update kernel
// (bit-identical to Track A ecs_frame_update.rs across all digests, counters, and state words).
// Exact ABI: exports memory (16 MiB), input_ptr, result_ptr, run.

const MAX_ENTITIES: usize = 10_000;
const MAX_FRAMES: u32 = 1_000;
const INPUT_CAPACITY: usize = 82_000;
const GRID_WIDTH: usize = 128;
const GRID_CELLS: usize = 16_384;
const CELL_SHIFT: u32 = 9;
const CHECKPOINT_INTERVAL: u32 = 100;
const RESULT_STATE_OFFSET: usize = 128;
const RESULT_WORDS: usize = RESULT_STATE_OFFSET + MAX_ENTITIES * 6;
const ECS_MAGIC: u32 = 0x3143_5345;
const PRIME: u32 = 16_777_619;

#[panic_handler]
fn panic(_info: &PanicInfo) -> ! {
    unreachable()
}

// All statics zero-initialized so they reside in .bss (keeps binary ~7 KiB instead of 112 KiB).
static mut INPUT_BYTES: [u8; INPUT_CAPACITY] = [0u8; INPUT_CAPACITY];
static mut RESULT_WORDS_BUF: [u32; RESULT_WORDS] = [0u32; RESULT_WORDS];
static mut XS: [u16; MAX_ENTITIES] = [0u16; MAX_ENTITIES];
static mut YS: [u16; MAX_ENTITIES] = [0u16; MAX_ENTITIES];
static mut VXS: [i8; MAX_ENTITIES] = [0i8; MAX_ENTITIES];
static mut VYS: [i8; MAX_ENTITIES] = [0i8; MAX_ENTITIES];
static mut ANIMS: [u8; MAX_ENTITIES] = [0u8; MAX_ENTITIES];
static mut RADII: [u8; MAX_ENTITIES] = [0u8; MAX_ENTITIES];
static mut HEADS: [i16; GRID_CELLS] = [0i16; GRID_CELLS];
static mut NEXT: [i16; MAX_ENTITIES] = [0i16; MAX_ENTITIES];
static mut OCC_BITS: [u64; GRID_CELLS / 64] = [0u64; GRID_CELLS / 64];

#[inline(always)]
fn mix(hash: u32, value: u32) -> u32 {
    (hash ^ value).wrapping_mul(PRIME)
}

#[inline(always)]
fn clamp_velocity(value: i32) -> i8 {
    if value < -16 { -16 } else if value > 16 { 16 } else { value as i8 }
}

#[inline(always)]
fn control_delta(bits: u32) -> i32 {
    if bits == 3 { 0 } else { bits as i32 - 1 }
}

#[inline(always)]
unsafe fn read32(at: usize) -> u32 {
    let p = (core::ptr::addr_of!(INPUT_BYTES) as *const u8).add(at);
    core::ptr::read_unaligned(p as *const u32)
}

#[inline(always)]
unsafe fn canonical_state(entities: usize, write_state: bool) -> u32 {
    let mut digest: u32 = 0x7f4a_7c15;
    let px = core::ptr::addr_of!(XS) as *const u16;
    let py = core::ptr::addr_of!(YS) as *const u16;
    let pvx = core::ptr::addr_of!(VXS) as *const i8;
    let pvy = core::ptr::addr_of!(VYS) as *const i8;
    let pan = core::ptr::addr_of!(ANIMS) as *const u8;
    let prd = core::ptr::addr_of!(RADII) as *const u8;
    if write_state {
        let mut dst = (core::ptr::addr_of_mut!(RESULT_WORDS_BUF) as *mut u32).add(RESULT_STATE_OFFSET);
        for e in 0..entities {
            let v0 = *px.add(e) as u32;
            let v1 = *py.add(e) as u32;
            let v2 = *pvx.add(e) as u8 as u32;
            let v3 = *pvy.add(e) as u8 as u32;
            let v4 = *pan.add(e) as u32;
            let v5 = *prd.add(e) as u32;
            digest = mix(digest, e as u32);
            digest = mix(digest, v0); *dst.add(0) = v0;
            digest = mix(digest, v1); *dst.add(1) = v1;
            digest = mix(digest, v2); *dst.add(2) = v2;
            digest = mix(digest, v3); *dst.add(3) = v3;
            digest = mix(digest, v4); *dst.add(4) = v4;
            digest = mix(digest, v5); *dst.add(5) = v5;
            dst = dst.add(6);
        }
    } else {
        for e in 0..entities {
            digest = mix(digest, e as u32);
            digest = mix(digest, *px.add(e) as u32);
            digest = mix(digest, *py.add(e) as u32);
            digest = mix(digest, *pvx.add(e) as u8 as u32);
            digest = mix(digest, *pvy.add(e) as u8 as u32);
            digest = mix(digest, *pan.add(e) as u32);
            digest = mix(digest, *prd.add(e) as u32);
        }
    }
    digest
}

#[inline(always)]
unsafe fn insert_cell(heads: *mut i16, next: *mut i16, occ: *mut u64, e: usize, cell: usize) {
    let prev = *heads.add(cell);
    if prev < 0 {
        *occ.add(cell >> 6) |= 1u64 << (cell & 63);
    }
    *next.add(e) = prev;
    *heads.add(cell) = e as i16;
}

#[inline(always)]
unsafe fn process_cross_cells(
    xs: *const u16, ys: *const u16, vxs: *mut i8, vys: *mut i8, radii: *const u8, next: *const i16,
    left_head: i16, right_head: i16,
    pair_tests: &mut u32, collisions: &mut u32, state_mutations: &mut u32,
) {
    let mut left = left_head as i32;
    while left >= 0 {
        let lu = left as usize;
        let lx = *xs.add(lu) as i32;
        let ly = *ys.add(lu) as i32;
        let lr = *radii.add(lu) as i32;
        let mut right = right_head as i32;
        while right >= 0 {
            *pair_tests += 1;
            let ru = right as usize;
            let reach = lr + *radii.add(ru) as i32;
            let span = (reach << 1) as u32;
            if (((lx - *xs.add(ru) as i32) + reach) as u32) <= span
                && (((ly - *ys.add(ru) as i32) + reach) as u32) <= span
            {
                let lvx = *vxs.add(lu);
                let lvy = *vys.add(lu);
                *vxs.add(lu) = *vxs.add(ru);
                *vys.add(lu) = *vys.add(ru);
                *vxs.add(ru) = lvx;
                *vys.add(ru) = lvy;
                *collisions += 1;
                *state_mutations += 4;
            }
            right = *next.add(ru) as i32;
        }
        left = *next.add(lu) as i32;
    }
}

#[inline(always)]
unsafe fn process_same_cell(
    xs: *const u16, ys: *const u16, vxs: *mut i8, vys: *mut i8, radii: *const u8, next: *const i16,
    head_c: i16,
    pair_tests: &mut u32, collisions: &mut u32, state_mutations: &mut u32,
) {
    let mut left = head_c as i32;
    if (*next.add(left as usize)) < 0 {
        return;
    }
    while left >= 0 {
        let lu = left as usize;
        let lx = *xs.add(lu) as i32;
        let ly = *ys.add(lu) as i32;
        let lr = *radii.add(lu) as i32;
        let mut right = *next.add(lu) as i32;
        while right >= 0 {
            *pair_tests += 1;
            let ru = right as usize;
            let reach = lr + *radii.add(ru) as i32;
            let span = (reach << 1) as u32;
            if (((lx - *xs.add(ru) as i32) + reach) as u32) <= span
                && (((ly - *ys.add(ru) as i32) + reach) as u32) <= span
            {
                let lvx = *vxs.add(lu);
                let lvy = *vys.add(lu);
                *vxs.add(lu) = *vxs.add(ru);
                *vys.add(lu) = *vys.add(ru);
                *vxs.add(ru) = lvx;
                *vys.add(ru) = lvy;
                *collisions += 1;
                *state_mutations += 4;
            }
            right = *next.add(ru) as i32;
        }
        left = *next.add(lu) as i32;
    }
}

#[no_mangle]
pub extern "C" fn input_ptr() -> u32 {
    core::ptr::addr_of!(INPUT_BYTES) as usize as u32
}

#[no_mangle]
pub extern "C" fn result_ptr() -> u32 {
    core::ptr::addr_of!(RESULT_WORDS_BUF) as usize as u32
}

#[no_mangle]
pub extern "C" fn run(length: u32) -> i32 {
    unsafe {
        let len = length as usize;
        if len < 16 || len > INPUT_CAPACITY || read32(0) != ECS_MAGIC {
            return 1;
        }
        let entities = read32(4) as usize;
        let frames = read32(8);
        if entities < 2 || entities > MAX_ENTITIES || frames < 1 || frames > MAX_FRAMES {
            return 2;
        }
        if len != 16 + entities * 8 + frames as usize {
            return 3;
        }

        let input = core::ptr::addr_of!(INPUT_BYTES) as *const u8;
        let res = core::ptr::addr_of_mut!(RESULT_WORDS_BUF) as *mut u32;
        let xs = core::ptr::addr_of_mut!(XS) as *mut u16;
        let ys = core::ptr::addr_of_mut!(YS) as *mut u16;
        let vxs = core::ptr::addr_of_mut!(VXS) as *mut i8;
        let vys = core::ptr::addr_of_mut!(VYS) as *mut i8;
        let anims = core::ptr::addr_of_mut!(ANIMS) as *mut u8;
        let radii = core::ptr::addr_of_mut!(RADII) as *mut u8;
        let heads = core::ptr::addr_of_mut!(HEADS) as *mut i16;
        let next = core::ptr::addr_of_mut!(NEXT) as *mut i16;
        let occ = core::ptr::addr_of_mut!(OCC_BITS) as *mut u64;

        core::ptr::write_bytes(res as *mut u8, 0, RESULT_WORDS * 4);
        core::ptr::write_bytes(occ as *mut u8, 0, (GRID_CELLS / 64) * 8);
        let vneg1 = i16x8_splat(-1);
        let mut c = 0usize;
        while c < GRID_CELLS {
            v128_store(heads.add(c) as *mut v128, vneg1);
            c += 8;
        }

        let mut offset = 16usize;
        for e in 0..entities {
            *xs.add(e) = core::ptr::read_unaligned(input.add(offset) as *const u16);
            *ys.add(e) = core::ptr::read_unaligned(input.add(offset + 2) as *const u16);
            *vxs.add(e) = *input.add(offset + 4) as i8;
            *vys.add(e) = *input.add(offset + 5) as i8;
            *anims.add(e) = *input.add(offset + 6);
            *radii.add(e) = *input.add(offset + 7);
            offset += 8;
        }

        let trace_offset = 16usize + entities * 8;
        let mut control_mutations: u32 = 0;
        let mut pair_tests: u32 = 0;
        let mut collisions: u32 = 0;
        let mut state_mutations: u32 = 0;
        let mut checkpoint_count: u32 = 0;
        let mut checkpoint_digest: u32 = 0x5f35_6495;

        let v65535 = u32x4_splat(65535);
        let vmask3 = u8x16_splat(3);

        for frame in 0..frames {
            let control = *input.add(trace_offset + frame as usize) as u32;
            let selected_remainder = (frame % 257) as usize;
            let control_x = control_delta(control & 3);
            let control_y = control_delta((control >> 2) & 3);

            // 1. Hoisted control velocity updates.
            let mut ce = selected_remainder;
            while ce < entities {
                *vxs.add(ce) = clamp_velocity(*vxs.add(ce) as i32 + control_x);
                *vys.add(ce) = clamp_velocity(*vys.add(ce) as i32 + control_y);
                control_mutations += 2;
                state_mutations += 2;
                ce += 257;
            }

            // 2. Fused SIMD128 i32x4 kinematics + grid insertion.
            let mut e = 0usize;
            while e + 4 <= entities {
                let vx_pos = u32x4_load_extend_u16x4(xs.add(e));
                let vy_pos = u32x4_load_extend_u16x4(ys.add(e));
                let vx_vel = i32x4_extend_low_i16x8(i16x8_load_extend_i8x8(vxs.add(e)));
                let vy_vel = i32x4_extend_low_i16x8(i16x8_load_extend_i8x8(vys.add(e)));
                let nx = i32x4_add(vx_pos, vx_vel);
                let ny = i32x4_add(vy_pos, vy_vel);

                let oob = v128_or(u32x4_gt(nx, v65535), u32x4_gt(ny, v65535));
                if !v128_any_true(oob) {
                    let packed = u16x8_narrow_i32x4(nx, ny);
                    v128_store64_lane::<0>(packed, xs.add(e) as *mut u64);
                    v128_store64_lane::<1>(packed, ys.add(e) as *mut u64);

                    let vcell = v128_or(u32x4_shl(u32x4_shr(ny, CELL_SHIFT), 7), u32x4_shr(nx, CELL_SHIFT));
                    insert_cell(heads, next, occ, e,     u32x4_extract_lane::<0>(vcell) as usize);
                    insert_cell(heads, next, occ, e + 1, u32x4_extract_lane::<1>(vcell) as usize);
                    insert_cell(heads, next, occ, e + 2, u32x4_extract_lane::<2>(vcell) as usize);
                    insert_cell(heads, next, occ, e + 3, u32x4_extract_lane::<3>(vcell) as usize);
                } else {
                    for k in e..(e + 4) {
                        let mut x = *xs.add(k) as i32 + *vxs.add(k) as i32;
                        let mut y = *ys.add(k) as i32 + *vys.add(k) as i32;
                        if x < 0 { x = -x; *vxs.add(k) = -*vxs.add(k); state_mutations += 1; }
                        else if x > 65535 { x = 131_070 - x; *vxs.add(k) = -*vxs.add(k); state_mutations += 1; }
                        if y < 0 { y = -y; *vys.add(k) = -*vys.add(k); state_mutations += 1; }
                        else if y > 65535 { y = 131_070 - y; *vys.add(k) = -*vys.add(k); state_mutations += 1; }
                        *xs.add(k) = x as u16;
                        *ys.add(k) = y as u16;
                        insert_cell(heads, next, occ, k, (((y as usize) >> CELL_SHIFT) << 7) | ((x as usize) >> CELL_SHIFT));
                    }
                }
                e += 4;
            }
            while e < entities {
                let mut x = *xs.add(e) as i32 + *vxs.add(e) as i32;
                let mut y = *ys.add(e) as i32 + *vys.add(e) as i32;
                if x < 0 { x = -x; *vxs.add(e) = -*vxs.add(e); state_mutations += 1; }
                else if x > 65535 { x = 131_070 - x; *vxs.add(e) = -*vxs.add(e); state_mutations += 1; }
                if y < 0 { y = -y; *vys.add(e) = -*vys.add(e); state_mutations += 1; }
                else if y > 65535 { y = 131_070 - y; *vys.add(e) = -*vys.add(e); state_mutations += 1; }
                *xs.add(e) = x as u16;
                *ys.add(e) = y as u16;
                insert_cell(heads, next, occ, e, (((y as usize) >> CELL_SHIFT) << 7) | ((x as usize) >> CELL_SHIFT));
                e += 1;
            }
            state_mutations += (entities as u32) * 2;

            // 3. Row-oriented 128-bit bitset broadphase with register bitmask neighbor pruning.
            for row in 0..GRID_WIDTH {
                let rw = row * 2;
                let vw = v128_load(occ.add(rw) as *const v128);
                if !v128_any_true(vw) {
                    continue;
                }
                let r0 = *occ.add(rw);
                let r1 = *occ.add(rw + 1);
                *occ.add(rw) = 0;
                *occ.add(rw + 1) = 0;
                let (n0, n1) = if row + 1 < GRID_WIDTH {
                    (*occ.add(rw + 2), *occ.add(rw + 3))
                } else {
                    (0u64, 0u64)
                };
                let row_base = row << 7;

                let mut m = r0;
                while m != 0 {
                    let bit = m.trailing_zeros() as usize;
                    m &= m - 1;
                    let cell = row_base | bit;
                    let hc = *heads.add(cell);
                    process_same_cell(xs, ys, vxs, vys, radii, next, hc, &mut pair_tests, &mut collisions, &mut state_mutations);

                    if bit < 63 {
                        if (r0 & (1u64 << (bit + 1))) != 0 {
                            process_cross_cells(xs, ys, vxs, vys, radii, next, hc, *heads.add(cell + 1), &mut pair_tests, &mut collisions, &mut state_mutations);
                        }
                    } else if (r1 & 1) != 0 {
                        process_cross_cells(xs, ys, vxs, vys, radii, next, hc, *heads.add(cell + 1), &mut pair_tests, &mut collisions, &mut state_mutations);
                    }

                    if (n0 | n1) != 0 {
                        if bit > 0 && bit < 63 {
                            let bmask = n0 & (7u64 << (bit - 1));
                            if bmask != 0 {
                                if (bmask & (1u64 << (bit - 1))) != 0 {
                                    process_cross_cells(xs, ys, vxs, vys, radii, next, hc, *heads.add(cell + 127), &mut pair_tests, &mut collisions, &mut state_mutations);
                                }
                                if (bmask & (1u64 << bit)) != 0 {
                                    process_cross_cells(xs, ys, vxs, vys, radii, next, hc, *heads.add(cell + 128), &mut pair_tests, &mut collisions, &mut state_mutations);
                                }
                                if (bmask & (1u64 << (bit + 1))) != 0 {
                                    process_cross_cells(xs, ys, vxs, vys, radii, next, hc, *heads.add(cell + 129), &mut pair_tests, &mut collisions, &mut state_mutations);
                                }
                            }
                        } else if bit == 0 {
                            if (n0 & 1) != 0 {
                                process_cross_cells(xs, ys, vxs, vys, radii, next, hc, *heads.add(cell + 128), &mut pair_tests, &mut collisions, &mut state_mutations);
                            }
                            if (n0 & 2) != 0 {
                                process_cross_cells(xs, ys, vxs, vys, radii, next, hc, *heads.add(cell + 129), &mut pair_tests, &mut collisions, &mut state_mutations);
                            }
                        } else {
                            if (n0 & (1u64 << 62)) != 0 {
                                process_cross_cells(xs, ys, vxs, vys, radii, next, hc, *heads.add(cell + 127), &mut pair_tests, &mut collisions, &mut state_mutations);
                            }
                            if (n0 & (1u64 << 63)) != 0 {
                                process_cross_cells(xs, ys, vxs, vys, radii, next, hc, *heads.add(cell + 128), &mut pair_tests, &mut collisions, &mut state_mutations);
                            }
                            if (n1 & 1) != 0 {
                                process_cross_cells(xs, ys, vxs, vys, radii, next, hc, *heads.add(cell + 129), &mut pair_tests, &mut collisions, &mut state_mutations);
                            }
                        }
                    }
                    *heads.add(cell) = -1;
                }

                let mut m = r1;
                while m != 0 {
                    let bit = m.trailing_zeros() as usize;
                    m &= m - 1;
                    let cell = row_base | 64 | bit;
                    let hc = *heads.add(cell);
                    process_same_cell(xs, ys, vxs, vys, radii, next, hc, &mut pair_tests, &mut collisions, &mut state_mutations);

                    if bit < 63 && (r1 & (1u64 << (bit + 1))) != 0 {
                        process_cross_cells(xs, ys, vxs, vys, radii, next, hc, *heads.add(cell + 1), &mut pair_tests, &mut collisions, &mut state_mutations);
                    }

                    if (n0 | n1) != 0 {
                        if bit > 0 && bit < 63 {
                            let bmask = n1 & (7u64 << (bit - 1));
                            if bmask != 0 {
                                if (bmask & (1u64 << (bit - 1))) != 0 {
                                    process_cross_cells(xs, ys, vxs, vys, radii, next, hc, *heads.add(cell + 127), &mut pair_tests, &mut collisions, &mut state_mutations);
                                }
                                if (bmask & (1u64 << bit)) != 0 {
                                    process_cross_cells(xs, ys, vxs, vys, radii, next, hc, *heads.add(cell + 128), &mut pair_tests, &mut collisions, &mut state_mutations);
                                }
                                if (bmask & (1u64 << (bit + 1))) != 0 {
                                    process_cross_cells(xs, ys, vxs, vys, radii, next, hc, *heads.add(cell + 129), &mut pair_tests, &mut collisions, &mut state_mutations);
                                }
                            }
                        } else if bit == 0 {
                            if (n0 & (1u64 << 63)) != 0 {
                                process_cross_cells(xs, ys, vxs, vys, radii, next, hc, *heads.add(cell + 127), &mut pair_tests, &mut collisions, &mut state_mutations);
                            }
                            if (n1 & 1) != 0 {
                                process_cross_cells(xs, ys, vxs, vys, radii, next, hc, *heads.add(cell + 128), &mut pair_tests, &mut collisions, &mut state_mutations);
                            }
                            if (n1 & 2) != 0 {
                                process_cross_cells(xs, ys, vxs, vys, radii, next, hc, *heads.add(cell + 129), &mut pair_tests, &mut collisions, &mut state_mutations);
                            }
                        } else {
                            if (n1 & (1u64 << 62)) != 0 {
                                process_cross_cells(xs, ys, vxs, vys, radii, next, hc, *heads.add(cell + 127), &mut pair_tests, &mut collisions, &mut state_mutations);
                            }
                            if (n1 & (1u64 << 63)) != 0 {
                                process_cross_cells(xs, ys, vxs, vys, radii, next, hc, *heads.add(cell + 128), &mut pair_tests, &mut collisions, &mut state_mutations);
                            }
                        }
                    }
                    *heads.add(cell) = -1;
                }
            }

            // 4. SIMD128 i8x16 animation speed-class update (16 entities/iter).
            let control_animation = (control >> 4) & 1;
            let vbase_inc = u8x16_splat((1 + control_animation) as u8);
            let mut ae = 0usize;
            while ae + 16 <= entities {
                let vx = v128_load(vxs.add(ae) as *const v128);
                let vy = v128_load(vys.add(ae) as *const v128);
                let sp = v128_and(u8x16_add(i8x16_abs(vx), i8x16_abs(vy)), vmask3);
                let an = u8x16_add(v128_load(anims.add(ae) as *const v128), u8x16_add(sp, vbase_inc));
                v128_store(anims.add(ae) as *mut v128, an);
                ae += 16;
            }
            while ae < entities {
                let sp = ((*vxs.add(ae)).unsigned_abs() as u32 + (*vys.add(ae)).unsigned_abs() as u32) & 3;
                *anims.add(ae) = (*anims.add(ae) as u32 + 1 + sp + control_animation) as u8;
                ae += 1;
            }
            state_mutations += entities as u32;

            if (frame + 1) % CHECKPOINT_INTERVAL == 0 || frame + 1 == frames {
                let state_digest = canonical_state(entities, false);
                let at = 64 + checkpoint_count as usize * 3;
                *res.add(at) = frame + 1;
                *res.add(at + 1) = state_digest;
                *res.add(at + 2) = pair_tests;
                *res.add(29 + checkpoint_count as usize) = collisions;
                checkpoint_digest = mix(checkpoint_digest, frame + 1);
                checkpoint_digest = mix(checkpoint_digest, state_digest);
                checkpoint_digest = mix(checkpoint_digest, pair_tests);
                checkpoint_count += 1;
            }
        }

        *res.add(0) = canonical_state(entities, true);
        *res.add(1) = checkpoint_digest;
        *res.add(16) = frames;
        *res.add(17) = entities as u32;
        *res.add(18) = frames * 3;
        *res.add(19) = frames * entities as u32;
        *res.add(20) = frames * GRID_CELLS as u32;
        *res.add(21) = frames * GRID_CELLS as u32 * 5;
        *res.add(22) = frames * entities as u32;
        *res.add(23) = pair_tests;
        *res.add(24) = collisions;
        *res.add(25) = frames * entities as u32;
        *res.add(26) = checkpoint_count;
        *res.add(27) = control_mutations;
        *res.add(28) = state_mutations;
    }
    0
}
