#![no_std]

use core::ptr::addr_of_mut;

#[panic_handler]
fn panic(_info: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

// Radix-2 f32 FFT Spectral Filter pipeline — Rust / Linear-Memory Wasm
//
// Bit-identical mirror of spectral_filter_kernel.c and
// benchmarks/base/numeric-fft-spectral-filter/workload.js.

const MAX_N: usize = 65536;

static mut SIGNAL_BUF: [f32; MAX_N] = [0.0; MAX_N];
static mut WINDOW_BUF: [f32; MAX_N] = [0.0; MAX_N];
static mut TWIDDLE_BUF: [f32; MAX_N * 2] = [0.0; MAX_N * 2];
static mut GAIN_BUF: [f32; MAX_N] = [0.0; MAX_N];
static mut DATA_BUF: [f32; MAX_N * 2] = [0.0; MAX_N * 2];

unsafe fn fft_radix2_f32(data: *mut f32, n: usize, twiddles: *const f32) {
    let mut i: usize = 1;
    let mut j: usize = 0;
    while i < n {
        let mut bit = n >> 1;
        while (j & bit) != 0 {
            j ^= bit;
            bit >>= 1;
        }
        j ^= bit;
        if i < j {
            let left = i << 1;
            let right = j << 1;
            let tr = *data.add(left);
            *data.add(left) = *data.add(right);
            *data.add(right) = tr;
            let ti = *data.add(left + 1);
            *data.add(left + 1) = *data.add(right + 1);
            *data.add(right + 1) = ti;
        }
        i += 1;
    }

    let mut tw_start: usize = 0;
    let mut len: usize = 2;
    while len <= n {
        let half = len >> 1;
        let mut start: usize = 0;
        while start < n {
            let mut tw = tw_start;
            let mut k: usize = 0;
            while k < half {
                let wc = *twiddles.add(tw);
                let ws = *twiddles.add(tw + 1);
                tw += 2;
                let even = (start + k) << 1;
                let odd = (start + k + half) << 1;
                let er = *data.add(even);
                let ei = *data.add(even + 1);
                let or_ = *data.add(odd);
                let oi = *data.add(odd + 1);
                let tr = (wc * or_) - (ws * oi);
                let ti = (wc * oi) + (ws * or_);
                *data.add(even) = er + tr;
                *data.add(even + 1) = ei + ti;
                *data.add(odd) = er - tr;
                *data.add(odd + 1) = ei - ti;
                k += 1;
            }
            start += len;
        }
        tw_start += half << 1;
        len <<= 1;
    }
}

#[no_mangle]
pub extern "C" fn get_signal_ptr() -> u32 {
    addr_of_mut!(SIGNAL_BUF) as usize as u32
}

#[no_mangle]
pub extern "C" fn get_window_ptr() -> u32 {
    addr_of_mut!(WINDOW_BUF) as usize as u32
}

#[no_mangle]
pub extern "C" fn get_twiddle_ptr() -> u32 {
    addr_of_mut!(TWIDDLE_BUF) as usize as u32
}

#[no_mangle]
pub extern "C" fn get_gain_ptr() -> u32 {
    addr_of_mut!(GAIN_BUF) as usize as u32
}

#[no_mangle]
pub extern "C" fn get_data_ptr() -> u32 {
    addr_of_mut!(DATA_BUF) as usize as u32
}

#[no_mangle]
pub extern "C" fn spectral_filter(n: u32) -> u32 {
    let nu = n as usize;
    if nu < 2 || nu > MAX_N || (nu & (nu - 1)) != 0 {
        return 0;
    }
    unsafe {
        let signal = addr_of_mut!(SIGNAL_BUF) as *const f32;
        let window = addr_of_mut!(WINDOW_BUF) as *const f32;
        let twiddles = addr_of_mut!(TWIDDLE_BUF) as *const f32;
        let gains = addr_of_mut!(GAIN_BUF) as *const f32;
        let data = addr_of_mut!(DATA_BUF) as *mut f32;

        let mut i: usize = 0;
        while i < nu {
            let idx = i << 1;
            *data.add(idx) = *signal.add(i) * *window.add(i);
            *data.add(idx + 1) = 0.0f32;
            i += 1;
        }

        fft_radix2_f32(data, nu, twiddles);

        i = 0;
        while i < nu {
            let idx = i << 1;
            let g = *gains.add(i);
            *data.add(idx) = *data.add(idx) * g;
            *data.add(idx + 1) = -(*data.add(idx + 1) * g);
            i += 1;
        }

        fft_radix2_f32(data, nu, twiddles);

        let scale = 1.0f32 / (n as f32);
        i = 0;
        while i < nu {
            let idx = i << 1;
            *data.add(idx) = *data.add(idx) * scale;
            *data.add(idx + 1) = (-*data.add(idx + 1)) * scale;
            i += 1;
        }
    }
    n << 1
}
