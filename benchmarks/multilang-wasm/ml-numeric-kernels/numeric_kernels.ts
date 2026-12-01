// numeric_kernels.ts — AssemblyScript multilang kernel for ml.numeric-kernels.v1.
//
// Exact mirror of numeric_kernels.c / benchmarks/base/ml-numeric-kernels/workload.js:
// GEMM f32/i8 (8x7x9), Conv f32/i8 (8x8x3->4 k3/s1/p1), Softmax f32/i8 (8x16).
//
// ZERO static data segments and ZERO heap allocations: the adapter places
// inA at offset 0 of linear memory, so no static tables may live in memory.

const GEMM_M: i32 = 8;
const GEMM_N: i32 = 7;
const GEMM_K: i32 = 9;
const CONV_H: i32 = 8;
const CONV_W: i32 = 8;
const CONV_IN: i32 = 3;
const CONV_OUT: i32 = 4;
const CONV_K: i32 = 3;
const SM_ROWS: i32 = 8;
const SM_COLS: i32 = 16;

@inline
function finiteF32(value: f32): bool {
  return (reinterpret<u32>(value) & 0x7f800000) != 0x7f800000;
}

export function gemm_f32(a: usize, b: usize, out: usize): i32 {
  for (let x: i32 = 0; x < GEMM_M * GEMM_K; x++) {
    if (!finiteF32(load<f32>(a + (<usize>x) * 4))) return 1;
  }
  for (let x: i32 = 0; x < GEMM_K * GEMM_N; x++) {
    if (!finiteF32(load<f32>(b + (<usize>x) * 4))) return 1;
  }
  for (let i: i32 = 0; i < GEMM_M; i++) {
    for (let j: i32 = 0; j < GEMM_N; j++) {
      let acc: f32 = <f32>0.0;
      for (let k: i32 = 0; k < GEMM_K; k++) {
        const av: f32 = load<f32>(a + (<usize>(i * GEMM_K + k)) * 4);
        const bv: f32 = load<f32>(b + (<usize>(k * GEMM_N + j)) * 4);
        acc = acc + av * bv;
      }
      store<f32>(out + (<usize>(i * GEMM_N + j)) * 4, acc + <f32>0.0);
    }
  }
  return 0;
}

export function gemm_i8(a: usize, b: usize, out: usize): void {
  for (let i: i32 = 0; i < GEMM_M; i++) {
    for (let j: i32 = 0; j < GEMM_N; j++) {
      let acc: i32 = 0;
      for (let k: i32 = 0; k < GEMM_K; k++) {
        acc += (<i32>load<i8>(a + <usize>(i * GEMM_K + k))) *
          (<i32>load<i8>(b + <usize>(k * GEMM_N + j)));
      }
      store<i32>(out + (<usize>(i * GEMM_N + j)) * 4, acc);
    }
  }
}

@inline
function inputIndex(y: i32, x: i32, c: i32): i32 {
  return (y * CONV_W + x) * CONV_IN + c;
}

@inline
function weightIndex(ky: i32, kx: i32, c: i32, o: i32): i32 {
  return ((ky * CONV_K + kx) * CONV_IN + c) * CONV_OUT + o;
}

export function conv_f32(input: usize, weights: usize, out: usize): i32 {
  for (let x: i32 = 0; x < CONV_H * CONV_W * CONV_IN; x++) {
    if (!finiteF32(load<f32>(input + (<usize>x) * 4))) return 1;
  }
  for (let x: i32 = 0; x < CONV_K * CONV_K * CONV_IN * CONV_OUT; x++) {
    if (!finiteF32(load<f32>(weights + (<usize>x) * 4))) return 1;
  }
  for (let y: i32 = 0; y < CONV_H; y++) {
    for (let x: i32 = 0; x < CONV_W; x++) {
      for (let o: i32 = 0; o < CONV_OUT; o++) {
        let acc: f32 = <f32>0.0;
        for (let ky: i32 = 0; ky < CONV_K; ky++) {
          for (let kx: i32 = 0; kx < CONV_K; kx++) {
            const iy: i32 = y + ky - 1;
            const ix: i32 = x + kx - 1;
            if (iy < 0 || ix < 0 || iy >= CONV_H || ix >= CONV_W) continue;
            for (let c: i32 = 0; c < CONV_IN; c++) {
              const iv: f32 = load<f32>(input + (<usize>inputIndex(iy, ix, c)) * 4);
              const wv: f32 = load<f32>(weights + (<usize>weightIndex(ky, kx, c, o)) * 4);
              acc = acc + iv * wv;
            }
          }
        }
        store<f32>(out + (<usize>((y * CONV_W + x) * CONV_OUT + o)) * 4, acc + <f32>0.0);
      }
    }
  }
  return 0;
}

export function conv_i8(input: usize, weights: usize, out: usize): void {
  for (let y: i32 = 0; y < CONV_H; y++) {
    for (let x: i32 = 0; x < CONV_W; x++) {
      for (let o: i32 = 0; o < CONV_OUT; o++) {
        let acc: i32 = 0;
        for (let ky: i32 = 0; ky < CONV_K; ky++) {
          for (let kx: i32 = 0; kx < CONV_K; kx++) {
            const iy: i32 = y + ky - 1;
            const ix: i32 = x + kx - 1;
            if (iy < 0 || ix < 0 || iy >= CONV_H || ix >= CONV_W) continue;
            for (let c: i32 = 0; c < CONV_IN; c++) {
              acc += (<i32>load<i8>(input + <usize>inputIndex(iy, ix, c))) *
                (<i32>load<i8>(weights + <usize>weightIndex(ky, kx, c, o)));
            }
          }
        }
        store<i32>(out + (<usize>((y * CONV_W + x) * CONV_OUT + o)) * 4, acc);
      }
    }
  }
}

@inline
function expApprox(value: f32): f32 {
  const x: f32 = value < <f32>-8.0 ? <f32>-8.0 : (value > <f32>0.0 ? <f32>0.0 : value);
  let y: f32 = <f32>1.0 + x / <f32>256.0;
  for (let i: i32 = 0; i < 8; i++) {
    y = y * y;
  }
  return y;
}

export function softmax_f32(input: usize, out: usize): i32 {
  for (let x: i32 = 0; x < SM_ROWS * SM_COLS; x++) {
    if (!finiteF32(load<f32>(input + (<usize>x) * 4))) return 1;
  }
  for (let r: i32 = 0; r < SM_ROWS; r++) {
    const base: i32 = r * SM_COLS;
    let maxVal: f32 = load<f32>(input + (<usize>base) * 4);
    for (let c: i32 = 1; c < SM_COLS; c++) {
      const v: f32 = load<f32>(input + (<usize>(base + c)) * 4);
      if (v > maxVal) maxVal = v;
    }
    let sum: f32 = <f32>0.0;
    for (let c: i32 = 0; c < SM_COLS; c++) {
      const e: f32 = expApprox(load<f32>(input + (<usize>(base + c)) * 4) - maxVal);
      store<f32>(out + (<usize>(base + c)) * 4, e);
      sum = sum + e;
    }
    for (let c: i32 = 0; c < SM_COLS; c++) {
      const ptr: usize = out + (<usize>(base + c)) * 4;
      store<f32>(ptr, load<f32>(ptr) / sum + <f32>0.0);
    }
  }
  return 0;
}

@inline
function softmaxLut(d: i32): i32 {
  if (d == 0) return 256;
  if (d == 1) return 94;
  if (d == 2) return 35;
  if (d == 3) return 13;
  if (d == 4) return 5;
  if (d == 5) return 2;
  if (d == 6) return 1;
  return 0;
}

export function softmax_i8(input: usize, out: usize): void {
  for (let r: i32 = 0; r < SM_ROWS; r++) {
    const base: i32 = r * SM_COLS;
    let maxVal: i32 = <i32>load<i8>(input + <usize>base);
    let maxIndex: i32 = 0;
    for (let c: i32 = 1; c < SM_COLS; c++) {
      const v: i32 = <i32>load<i8>(input + <usize>(base + c));
      if (v > maxVal) {
        maxVal = v;
        maxIndex = c;
      }
    }
    let sum: i32 = 0;
    for (let c: i32 = 0; c < SM_COLS; c++) {
      let d: i32 = maxVal - <i32>load<i8>(input + <usize>(base + c));
      if (d > 8) d = 8;
      sum += softmaxLut(d);
    }
    let quantized: i32 = 0;
    for (let c: i32 = 0; c < SM_COLS; c++) {
      let d: i32 = maxVal - <i32>load<i8>(input + <usize>(base + c));
      if (d > 8) d = 8;
      const q: i32 = (softmaxLut(d) * 255 + sum / 2) / sum;
      store<u8>(out + <usize>(base + c), <u8>q);
      quantized += q;
    }
    const maxPtr: usize = out + <usize>(base + maxIndex);
    store<u8>(maxPtr, <u8>((<i32>load<u8>(maxPtr)) + 255 - quantized));
  }
}
