#![no_std]

use core::ptr::addr_of_mut;

#[panic_handler]
fn panic(_info: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

// Virtualized DOM Scrolling kernel — Rust / Linear-Memory Wasm
//
// Bit-identical mirror of vscroll_kernel.c and
// public/benchmarks/dom-virtualized-scrolling/engine.js.

const ROW_COUNT: usize = 100_000;
const MAX_ACTIONS: usize = 2048;

static mut PREFIX_BUF: [f64; ROW_COUNT + 1] = [0.0; ROW_COUNT + 1];
static mut ACTIONS_BUF: [u32; MAX_ACTIONS * 2] = [0; MAX_ACTIONS * 2];
static mut RESULTS_BUF: [u32; MAX_ACTIONS * 3] = [0; MAX_ACTIONS * 3];

#[no_mangle]
pub extern "C" fn get_prefix_ptr() -> u32 {
    addr_of_mut!(PREFIX_BUF) as usize as u32
}

#[no_mangle]
pub extern "C" fn get_actions_ptr() -> u32 {
    addr_of_mut!(ACTIONS_BUF) as usize as u32
}

#[no_mangle]
pub extern "C" fn get_results_ptr() -> u32 {
    addr_of_mut!(RESULTS_BUF) as usize as u32
}

#[no_mangle]
pub extern "C" fn vscroll_trace(mut actions_len: u32) -> u32 {
    if (actions_len as usize) > MAX_ACTIONS {
        actions_len = MAX_ACTIONS as u32;
    }
    unsafe {
        let prefix = addr_of_mut!(PREFIX_BUF) as *const f64;
        let actions = addr_of_mut!(ACTIONS_BUF) as *const u32;
        let results = addr_of_mut!(RESULTS_BUF) as *mut u32;

        let mut total_visible: u32 = 0;
        let len = actions_len as usize;
        let mut a: usize = 0;
        while a < len {
            let scroll_top = *actions.add(a * 2) as f64;
            let viewport_height = *actions.add(a * 2 + 1) as f64;

            let mut lo: i32 = 0;
            let mut hi: i32 = (ROW_COUNT as i32) - 1;
            let mut start_index: usize = 0;
            while lo <= hi {
                let mid = (lo + hi) >> 1;
                if *prefix.add(mid as usize) <= scroll_top {
                    start_index = mid as usize;
                    lo = mid + 1;
                } else {
                    hi = mid - 1;
                }
            }

            let mut end_index = start_index;
            let scroll_bottom = scroll_top + viewport_height;
            while end_index < ROW_COUNT && *prefix.add(end_index) < scroll_bottom {
                end_index += 1;
            }

            let mut visible_count = (end_index - start_index) as u32;
            if visible_count < 1 {
                visible_count = 1;
            }

            let out_base = a * 3;
            *results.add(out_base) = start_index as u32;
            *results.add(out_base + 1) = end_index as u32;
            *results.add(out_base + 2) = visible_count;
            total_visible = total_visible.wrapping_add(visible_count);
            a += 1;
        }
        total_visible
    }
}
