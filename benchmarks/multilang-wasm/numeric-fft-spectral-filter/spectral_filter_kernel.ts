// AssemblyScript Track A kernel for numeric.fft-spectral-filter.v1.
// Bit-identical mirror of spectral_filter_kernel.c using fixed linear-memory buffers.

const MAX_N: u32 = 65536;

// Fixed linear-memory layout starting at 64 KiB (no heap allocations):
//   SIGNAL_OFF:  f32[65536]  = 262,144 B @ 65536
//   WINDOW_OFF:  f32[65536]  = 262,144 B @ 327680
//   TWIDDLE_OFF: f32[131072] = 524,288 B @ 589824
//   GAIN_OFF:    f32[65536]  = 262,144 B @ 1114112
//   DATA_OFF:    f32[131072] = 524,288 B @ 1376256
// Total end = 1,900,544 bytes -> 29 Wasm pages (1,900,544 bytes).
const SIGNAL_OFF: usize = 65536;
const WINDOW_OFF: usize = 327680;
const TWIDDLE_OFF: usize = 589824;
const GAIN_OFF: usize = 1114112;
const DATA_OFF: usize = 1376256;

function fftRadix2F32(n: u32): void {
  let j: u32 = 0;
  for (let i: u32 = 1; i < n; i++) {
    let bit: u32 = n >> 1;
    while ((j & bit) != 0) {
      j ^= bit;
      bit >>= 1;
    }
    j ^= bit;
    if (i < j) {
      const left: usize = DATA_OFF + (<usize>i << 3);
      const right: usize = DATA_OFF + (<usize>j << 3);
      let tmp: f32 = load<f32>(left);
      store<f32>(left, load<f32>(right));
      store<f32>(right, tmp);
      tmp = load<f32>(left + 4);
      store<f32>(left + 4, load<f32>(right + 4));
      store<f32>(right + 4, tmp);
    }
  }

  let twStart: usize = TWIDDLE_OFF;
  for (let len: u32 = 2; len <= n; len <<= 1) {
    const half: u32 = len >> 1;
    for (let start: u32 = 0; start < n; start += len) {
      let tw: usize = twStart;
      for (let k: u32 = 0; k < half; k++) {
        const wc: f32 = load<f32>(tw);
        const ws: f32 = load<f32>(tw + 4);
        tw += 8;
        const even: usize = DATA_OFF + (<usize>(start + k) << 3);
        const odd: usize = DATA_OFF + (<usize>(start + k + half) << 3);
        const er: f32 = load<f32>(even);
        const ei: f32 = load<f32>(even + 4);
        const or_: f32 = load<f32>(odd);
        const oi: f32 = load<f32>(odd + 4);
        const tr: f32 = wc * or_ - ws * oi;
        const ti: f32 = wc * oi + ws * or_;
        store<f32>(even, er + tr);
        store<f32>(even + 4, ei + ti);
        store<f32>(odd, er - tr);
        store<f32>(odd + 4, ei - ti);
      }
    }
    twStart += <usize>half << 3;
  }
}

export function get_signal_ptr(): u32 {
  return <u32>SIGNAL_OFF;
}

export function get_window_ptr(): u32 {
  return <u32>WINDOW_OFF;
}

export function get_twiddle_ptr(): u32 {
  return <u32>TWIDDLE_OFF;
}

export function get_gain_ptr(): u32 {
  return <u32>GAIN_OFF;
}

export function get_data_ptr(): u32 {
  return <u32>DATA_OFF;
}

export function spectral_filter(n: u32): u32 {
  if (n < 2 || n > MAX_N || (n & (n - 1)) != 0) return 0;

  for (let i: u32 = 0; i < n; i++) {
    const fOff: usize = <usize>i << 2;
    const dOff: usize = DATA_OFF + (<usize>i << 3);
    store<f32>(dOff, load<f32>(SIGNAL_OFF + fOff) * load<f32>(WINDOW_OFF + fOff));
    store<f32>(dOff + 4, 0.0);
  }

  fftRadix2F32(n);

  for (let i: u32 = 0; i < n; i++) {
    const dOff: usize = DATA_OFF + (<usize>i << 3);
    const g: f32 = load<f32>(GAIN_OFF + (<usize>i << 2));
    store<f32>(dOff, load<f32>(dOff) * g);
    store<f32>(dOff + 4, -(load<f32>(dOff + 4) * g));
  }

  fftRadix2F32(n);

  const scale: f32 = <f32>1.0 / <f32>n;
  for (let i: u32 = 0; i < n; i++) {
    const dOff: usize = DATA_OFF + (<usize>i << 3);
    store<f32>(dOff, load<f32>(dOff) * scale);
    store<f32>(dOff + 4, (-load<f32>(dOff + 4)) * scale);
  }

  return n << 1;
}
