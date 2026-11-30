#![no_std]

use core::arch::wasm32::*;

#[panic_handler]
fn panic(_info: &core::panic::PanicInfo) -> ! {
    unreachable()
}

// fir_simd.rs — Track B SIMD128 variant of audio-fir (Rust)
// Output-stationary 32-sample (8 x f32x4) register-blocked direct convolution
// with 4-tap unrolled inner loop. Accumulates every output sample in strict
// ascending input-sample order i = (n - taps_len + 1) + k (0 ULP, bit-identical).

#[inline(always)]
unsafe fn fir_scalar_range(
    input: *const f32,
    taps: *const f32,
    output: *mut f32,
    input_len: usize,
    taps_len: usize,
    n_start: usize,
    n_end: usize,
) {
    let mut n = n_start;
    while n < n_end {
        let i_min = if n >= taps_len { n - taps_len + 1 } else { 0 };
        let i_max = if n < input_len { n } else { input_len - 1 };
        let mut acc = 0.0f32;
        let mut i = i_min;
        while i <= i_max {
            acc += *input.add(i) * *taps.add(n - i);
            i += 1;
        }
        *output.add(n) = acc;
        n += 1;
    }
}

#[no_mangle]
pub extern "C" fn fir(
    input: *const f32,
    taps: *const f32,
    output: *mut f32,
    input_len: u32,
    taps_len: u32,
) {
    let input_len = input_len as usize;
    let taps_len = taps_len as usize;
    if input_len == 0 || taps_len == 0 {
        return;
    }
    let out_len = input_len + taps_len - 1;
    let head_end = if taps_len - 1 < out_len { taps_len - 1 } else { out_len };

    unsafe {
        fir_scalar_range(input, taps, output, input_len, taps_len, 0, head_end);

        let mut n = head_end;
        let t4 = taps_len & !3usize;
        if input_len > 31 {
            let steady_limit = input_len - 31;
            while n < steady_limit {
                let p = input.add(n - taps_len + 1);
                let tp = taps.add(taps_len);
                let mut a0 = f32x4_splat(0.0);
                let mut a1 = f32x4_splat(0.0);
                let mut a2 = f32x4_splat(0.0);
                let mut a3 = f32x4_splat(0.0);
                let mut a4 = f32x4_splat(0.0);
                let mut a5 = f32x4_splat(0.0);
                let mut a6 = f32x4_splat(0.0);
                let mut a7 = f32x4_splat(0.0);

                let mut k = 0usize;
                while k < t4 {
                    let tv = v128_load(tp.sub(k + 4) as *const v128);
                    let h0 = i32x4_shuffle::<3, 3, 3, 3>(tv, tv);
                    let h1 = i32x4_shuffle::<2, 2, 2, 2>(tv, tv);
                    let h2 = i32x4_shuffle::<1, 1, 1, 1>(tv, tv);
                    let h3 = i32x4_shuffle::<0, 0, 0, 0>(tv, tv);
                    let pk = p.add(k);

                    macro_rules! fir_step {
                        ($off:expr, $hv:expr) => {
                            a0 = f32x4_add(a0, f32x4_mul(v128_load(pk.add($off + 0) as *const v128), $hv));
                            a1 = f32x4_add(a1, f32x4_mul(v128_load(pk.add($off + 4) as *const v128), $hv));
                            a2 = f32x4_add(a2, f32x4_mul(v128_load(pk.add($off + 8) as *const v128), $hv));
                            a3 = f32x4_add(a3, f32x4_mul(v128_load(pk.add($off + 12) as *const v128), $hv));
                            a4 = f32x4_add(a4, f32x4_mul(v128_load(pk.add($off + 16) as *const v128), $hv));
                            a5 = f32x4_add(a5, f32x4_mul(v128_load(pk.add($off + 20) as *const v128), $hv));
                            a6 = f32x4_add(a6, f32x4_mul(v128_load(pk.add($off + 24) as *const v128), $hv));
                            a7 = f32x4_add(a7, f32x4_mul(v128_load(pk.add($off + 28) as *const v128), $hv));
                        };
                    }

                    fir_step!(0, h0);
                    fir_step!(1, h1);
                    fir_step!(2, h2);
                    fir_step!(3, h3);
                    k += 4;
                }
                while k < taps_len {
                    let h = v128_load32_splat(tp.sub(k + 1) as *const u32);
                    let pk = p.add(k);
                    a0 = f32x4_add(a0, f32x4_mul(v128_load(pk.add(0) as *const v128), h));
                    a1 = f32x4_add(a1, f32x4_mul(v128_load(pk.add(4) as *const v128), h));
                    a2 = f32x4_add(a2, f32x4_mul(v128_load(pk.add(8) as *const v128), h));
                    a3 = f32x4_add(a3, f32x4_mul(v128_load(pk.add(12) as *const v128), h));
                    a4 = f32x4_add(a4, f32x4_mul(v128_load(pk.add(16) as *const v128), h));
                    a5 = f32x4_add(a5, f32x4_mul(v128_load(pk.add(20) as *const v128), h));
                    a6 = f32x4_add(a6, f32x4_mul(v128_load(pk.add(24) as *const v128), h));
                    a7 = f32x4_add(a7, f32x4_mul(v128_load(pk.add(28) as *const v128), h));
                    k += 1;
                }

                let out_p = output.add(n);
                v128_store(out_p.add(0) as *mut v128, a0);
                v128_store(out_p.add(4) as *mut v128, a1);
                v128_store(out_p.add(8) as *mut v128, a2);
                v128_store(out_p.add(12) as *mut v128, a3);
                v128_store(out_p.add(16) as *mut v128, a4);
                v128_store(out_p.add(20) as *mut v128, a5);
                v128_store(out_p.add(24) as *mut v128, a6);
                v128_store(out_p.add(28) as *mut v128, a7);
                n += 32;
            }
        }

        fir_scalar_range(input, taps, output, input_len, taps_len, n, out_len);
    }
}
