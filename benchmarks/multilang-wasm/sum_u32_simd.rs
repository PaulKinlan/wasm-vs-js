#![no_std]

use core::arch::wasm32::*;

#[panic_handler]
fn panic(_info: &core::panic::PanicInfo) -> ! {
    unreachable()
}

// Track B SIMD128 variant of sum_u32.rs
// 8-way unrolled v128 (i32x4) vector accumulators (32 u32 / 128 B per iteration).
// Modulo-2^32 addition is strictly associative and commutative (bit-identical).
#[no_mangle]
pub extern "C" fn sum_u32(ptr: *const u32, len: u32) -> u32 {
    let len = len as usize;
    let mut a0 = i32x4_splat(0);
    let mut a1 = i32x4_splat(0);
    let mut a2 = i32x4_splat(0);
    let mut a3 = i32x4_splat(0);
    let mut a4 = i32x4_splat(0);
    let mut a5 = i32x4_splat(0);
    let mut a6 = i32x4_splat(0);
    let mut a7 = i32x4_splat(0);

    let mut i = 0usize;
    let limit32 = len & !31usize;
    unsafe {
        while i < limit32 {
            let base = ptr.add(i);
            a0 = i32x4_add(a0, v128_load(base as *const v128));
            a1 = i32x4_add(a1, v128_load(base.add(4) as *const v128));
            a2 = i32x4_add(a2, v128_load(base.add(8) as *const v128));
            a3 = i32x4_add(a3, v128_load(base.add(12) as *const v128));
            a4 = i32x4_add(a4, v128_load(base.add(16) as *const v128));
            a5 = i32x4_add(a5, v128_load(base.add(20) as *const v128));
            a6 = i32x4_add(a6, v128_load(base.add(24) as *const v128));
            a7 = i32x4_add(a7, v128_load(base.add(28) as *const v128));
            i += 32;
        }

        let mut acc = i32x4_add(
            i32x4_add(i32x4_add(a0, a1), i32x4_add(a2, a3)),
            i32x4_add(i32x4_add(a4, a5), i32x4_add(a6, a7)),
        );

        let limit4 = len & !3usize;
        while i < limit4 {
            acc = i32x4_add(acc, v128_load(ptr.add(i) as *const v128));
            i += 4;
        }

        let shuf1 = i32x4_shuffle::<2, 3, 0, 1>(acc, acc);
        let sum2 = i32x4_add(acc, shuf1);
        let mut total = (i32x4_extract_lane::<0>(sum2) as u32)
            .wrapping_add(i32x4_extract_lane::<1>(sum2) as u32);

        while i < len {
            total = total.wrapping_add(*ptr.add(i));
            i += 1;
        }
        total
    }
}
