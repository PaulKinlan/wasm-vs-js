// AssemblyScript Track A kernel for dom.virtualized-scrolling.v1.
// Bit-identical mirror of vscroll_kernel.c using fixed linear-memory buffers.

const ROW_COUNT: u32 = 100000;
const MAX_ACTIONS: u32 = 2048;

// Fixed linear-memory layout starting at 64 KiB (8-byte aligned, no heap).
//   PREFIX_OFF:  f64[100001] = 800,008 bytes @ 65536..865544
//   ACTIONS_OFF: u32[4096]   =  16,384 bytes @ 865552..881936
//   RESULTS_OFF: u32[6144]   =  24,576 bytes @ 881936..906512
// Total end = 906,512 bytes -> 16 Wasm pages (1,048,576 bytes).
const PREFIX_OFF: usize = 65536;
const ACTIONS_OFF: usize = 865552;
const RESULTS_OFF: usize = 881936;

export function get_prefix_ptr(): u32 {
  return <u32>PREFIX_OFF;
}

export function get_actions_ptr(): u32 {
  return <u32>ACTIONS_OFF;
}

export function get_results_ptr(): u32 {
  return <u32>RESULTS_OFF;
}

export function vscroll_trace(actions_len: u32): u32 {
  const count: u32 = actions_len > MAX_ACTIONS ? MAX_ACTIONS : actions_len;
  let totalVisible: u32 = 0;

  for (let a: u32 = 0; a < count; a++) {
    const actAddr: usize = ACTIONS_OFF + (<usize>a << 3);
    const scrollTop: f64 = <f64>load<u32>(actAddr);
    const viewportHeight: f64 = <f64>load<u32>(actAddr + 4);

    let lo: i32 = 0;
    let hi: i32 = <i32>ROW_COUNT - 1;
    let startIndex: u32 = 0;
    while (lo <= hi) {
      const mid: i32 = (lo + hi) >> 1;
      if (load<f64>(PREFIX_OFF + (<usize>mid << 3)) <= scrollTop) {
        startIndex = <u32>mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    let endIndex: u32 = startIndex;
    const scrollBottom: f64 = scrollTop + viewportHeight;
    while (endIndex < ROW_COUNT && load<f64>(PREFIX_OFF + (<usize>endIndex << 3)) < scrollBottom) {
      endIndex++;
    }

    let visibleCount: u32 = endIndex - startIndex;
    if (visibleCount < 1) visibleCount = 1;

    const outAddr: usize = RESULTS_OFF + <usize>(a * 12);
    store<u32>(outAddr, startIndex);
    store<u32>(outAddr + 4, endIndex);
    store<u32>(outAddr + 8, visibleCount);
    totalVisible += visibleCount;
  }

  return totalVisible;
}
