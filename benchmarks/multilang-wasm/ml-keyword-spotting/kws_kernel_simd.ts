// kws_kernel_simd.ts — Track B AssemblyScript SIMD128 kernel for ml.keyword-spotting.v1.
//
// Bit-identical to Track A kws_kernel.ts and JS oracle across all 3 FNV-1a digests
// (0x5d815c70 / 0xee979533 / 0x86652900) and all 17 exact ABI counters:
// - Precomputed 9-bit bit-reversal swap table, contiguous stage twiddles, and
//   i64x2.extmul_i32x4_s SIMD128 FFT + i32x4.abs mel band sums + clz ilog2.
// - Rolling zero-padded 58x16 context window eliminating modulo and bounds checks.
// - 5-column register-blocked Conv0 and 2-element pointwise blocks via i32x4.dot_i16x8_s.
// - Sliding 3-row i8x16 depthwise blocks via i16x8.extmul_i8x16_s with branchless
//   i32x4.abs + u64x2 requantization.
// - Hoisted i16x8 global average pool + i32x4.dot_i16x8_s dense classifier.
// Fits inside 120 Wasm pages (7864320 bytes); zero heap allocations, zero runtime imports.

import * as C from "./constants";

const HOP_SAMPLES: i32 = 320;
const WINDOW_SAMPLES: i32 = 480;
const FFT_SIZE: i32 = 512;
const HOPS: i32 = 300;
const FEATURES: i32 = 10;
const CHANNELS: i32 = 8;
const CLASSES: i32 = 12;
const ROWS: i32 = 25;
const COLUMNS: i32 = 5;
const ELEMENTS: i32 = ROWS * COLUMNS; // 125

// Fixed ABI offsets matching Track A and multilang-runner.js.
const PCM_OFFSET: usize = 1048576;
const FEATURES_OFFSET: usize = 4194304;
const SCORES_OFFSET: usize = 5242880;
const RESULTS_OFFSET: usize = 6291456;
const COUNTERS_OFFSET: usize = RESULTS_OFFSET + 3072;
const FNVS_OFFSET: usize = RESULTS_OFFSET + 3200;

// 16-byte aligned scratch layout at 512 KiB (safely above constants.ts static data
// at low memory and safely below PCM_OFFSET at 1024 KiB).
const SCRATCH_BASE: usize = 524288;
const RE_BUF: usize = SCRATCH_BASE; // 512 * 4 = 2048
const IM_BUF: usize = RE_BUF + 2048; // 2048
const BANDS_BUF: usize = IM_BUF + 2048; // 64
const PAD_CTX_BUF: usize = BANDS_BUF + 64; // 58 * 16 = 928
const ACT_A_BUF: usize = PAD_CTX_BUF + 928; // 125*8 + 24 = 1024
const ACT_B_BUF: usize = ACT_A_BUF + 1024; // 1024
const CONV0_W_LO: usize = ACT_B_BUF + 1024; // 20 * 16 = 320
const CONV0_W_HI: usize = CONV0_W_LO + 320; // 320
const DW_W_PACKED: usize = CONV0_W_HI + 320; // 4 * 9 * 16 = 576
const PW_W_LO: usize = DW_W_PACKED + 576; // 4 * 4 * 16 = 256
const PW_W_HI: usize = PW_W_LO + 256; // 256
const TW_RE_STAGE: usize = PW_W_HI + 256; // 512 * 4 = 2048
const TW_IM_STAGE: usize = TW_RE_STAGE + 2048; // 2048
const BITREV_I: usize = TW_IM_STAGE + 2048; // 256 * 2 = 512
const BITREV_J: usize = BITREV_I + 512; // 512
const POOLED_BUF: usize = BITREV_J + 512; // 16
// Total scratch = ~14 KiB (ends ~538 KiB << 1024 KiB).

let tablesInitialized: bool = false;
let bitrevCount: i32 = 0;

@inline
function clampI8Scalar(x: i32): i32 {
  return x < -128 ? -128 : (x > 127 ? 127 : x);
}

@inline
function roundDivI32(value: i32, divisor: i32): i32 {
  return value >= 0 ? (value + (divisor >> 1)) / divisor : -((-value + (divisor >> 1)) / divisor);
}

@inline
function ilog2U32(x: u32): i32 {
  return x <= 1 ? 0 : (31 - <i32>clz<u32>(x));
}

@inline
function requantize8Relu(accLo: v128, accHi: v128, vMult: v128): v128 {
  const vZero: v128 = i32x4(0, 0, 0, 0);
  const vHalf: v128 = i64x2(8388608, 8388608);
  const aLo: v128 = i32x4.max_s(accLo, vZero);
  const aHi: v128 = i32x4.max_s(accHi, vZero);
  const p0: v128 = i64x2.shr_u(i64x2.add(i64x2.extmul_low_i32x4_s(aLo, vMult), vHalf), 24);
  const p1: v128 = i64x2.shr_u(i64x2.add(i64x2.extmul_high_i32x4_s(aLo, vMult), vHalf), 24);
  const p2: v128 = i64x2.shr_u(i64x2.add(i64x2.extmul_low_i32x4_s(aHi, vMult), vHalf), 24);
  const p3: v128 = i64x2.shr_u(i64x2.add(i64x2.extmul_high_i32x4_s(aHi, vMult), vHalf), 24);
  const q16: v128 = i16x8.narrow_i32x4_s(i32x4.shuffle(p0, p1, 0, 2, 4, 6), i32x4.shuffle(p2, p3, 0, 2, 4, 6));
  return i8x16.narrow_i16x8_s(q16, q16);
}

@inline
function requantize8Signed(accLo: v128, accHi: v128, vMult: v128): v128 {
  const vHalf: v128 = i64x2(8388608, 8388608);
  const sLo: v128 = i32x4.shr_s(accLo, 31);
  const sHi: v128 = i32x4.shr_s(accHi, 31);
  const aLo: v128 = i32x4.abs(accLo);
  const aHi: v128 = i32x4.abs(accHi);
  const p0: v128 = i64x2.shr_u(i64x2.add(i64x2.extmul_low_i32x4_s(aLo, vMult), vHalf), 24);
  const p1: v128 = i64x2.shr_u(i64x2.add(i64x2.extmul_high_i32x4_s(aLo, vMult), vHalf), 24);
  const p2: v128 = i64x2.shr_u(i64x2.add(i64x2.extmul_low_i32x4_s(aHi, vMult), vHalf), 24);
  const p3: v128 = i64x2.shr_u(i64x2.add(i64x2.extmul_high_i32x4_s(aHi, vMult), vHalf), 24);
  const qLo: v128 = i32x4.sub(v128.xor(i32x4.shuffle(p0, p1, 0, 2, 4, 6), sLo), sLo);
  const qHi: v128 = i32x4.sub(v128.xor(i32x4.shuffle(p2, p3, 0, 2, 4, 6), sHi), sHi);
  const q16: v128 = i16x8.narrow_i32x4_s(qLo, qHi);
  return i8x16.narrow_i16x8_s(q16, q16);
}

function packDwWeights(srcPtr: usize, dstPtr: usize): void {
  for (let t: usize = 0; t < 9; t++) {
    const d: usize = dstPtr + (t << 4);
    for (let ch: usize = 0; ch < 8; ch++) {
      const wv: i8 = load<i8>(srcPtr + ch * 9 + t);
      store<i8>(d + ch, wv);
      store<i8>(d + ch + 8, wv);
    }
  }
}

function packPwWeights(srcPtr: usize, dstLo: usize, dstHi: usize): void {
  for (let p: usize = 0; p < 4; p++) {
    const ic0: usize = p << 1;
    const ic1: usize = ic0 + 1;
    const dL: usize = dstLo + (p << 4);
    const dH: usize = dstHi + (p << 4);
    for (let oc: usize = 0; oc < 4; oc++) {
      store<i16>(dL + (oc << 2), <i16>load<i8>(srcPtr + oc * 8 + ic0));
      store<i16>(dL + (oc << 2) + 2, <i16>load<i8>(srcPtr + oc * 8 + ic1));
      store<i16>(dH + (oc << 2), <i16>load<i8>(srcPtr + (oc + 4) * 8 + ic0));
      store<i16>(dH + (oc << 2) + 2, <i16>load<i8>(srcPtr + (oc + 4) * 8 + ic1));
    }
  }
}

function initTables(): void {
  if (tablesInitialized) return;
  let cnt: i32 = 0;
  for (let i: u32 = 0; i < <u32>FFT_SIZE; i++) {
    let x: u32 = i;
    let r: u32 = 0;
    for (let b: i32 = 0; b < 9; b++) {
      r = (r << 1) | (x & 1);
      x >>>= 1;
    }
    if (r > i) {
      store<u16>(BITREV_I + ((<usize>cnt) << 1), <u16>i);
      store<u16>(BITREV_J + ((<usize>cnt) << 1), <u16>r);
      cnt++;
    }
  }
  bitrevCount = cnt;

  const twReSrc: usize = changetype<usize>(C.KWS_TWIDDLE_REAL_Q15);
  const twImSrc: usize = changetype<usize>(C.KWS_TWIDDLE_IMAG_Q15);
  for (let half: i32 = 4; half <= 256; half <<= 1) {
    const step: i32 = 256 / half;
    for (let o: i32 = 0; o < half; o++) {
      store<i32>(TW_RE_STAGE + ((<usize>(half + o)) << 2), load<i32>(twReSrc + ((<usize>(o * step)) << 2)));
      store<i32>(TW_IM_STAGE + ((<usize>(half + o)) << 2), load<i32>(twImSrc + ((<usize>(o * step)) << 2)));
    }
  }

  const c0Src: usize = changetype<usize>(C.KWS_CONV0_WEIGHTS);
  for (let p: usize = 0; p < 20; p++) {
    const t0: usize = p << 1;
    const t1: usize = t0 + 1;
    const dL: usize = CONV0_W_LO + (p << 4);
    const dH: usize = CONV0_W_HI + (p << 4);
    for (let oc: usize = 0; oc < 4; oc++) {
      store<i16>(dL + (oc << 2), <i16>load<i8>(c0Src + oc * 40 + t0));
      store<i16>(dL + (oc << 2) + 2, <i16>load<i8>(c0Src + oc * 40 + t1));
      store<i16>(dH + (oc << 2), <i16>load<i8>(c0Src + (oc + 4) * 40 + t0));
      store<i16>(dH + (oc << 2) + 2, <i16>load<i8>(c0Src + (oc + 4) * 40 + t1));
    }
  }

  packDwWeights(changetype<usize>(C.KWS_DW0_WEIGHTS), DW_W_PACKED + 0 * 144);
  packDwWeights(changetype<usize>(C.KWS_DW1_WEIGHTS), DW_W_PACKED + 1 * 144);
  packDwWeights(changetype<usize>(C.KWS_DW2_WEIGHTS), DW_W_PACKED + 2 * 144);
  packDwWeights(changetype<usize>(C.KWS_DW3_WEIGHTS), DW_W_PACKED + 3 * 144);

  packPwWeights(changetype<usize>(C.KWS_PW0_WEIGHTS), PW_W_LO + 0 * 64, PW_W_HI + 0 * 64);
  packPwWeights(changetype<usize>(C.KWS_PW1_WEIGHTS), PW_W_LO + 1 * 64, PW_W_HI + 1 * 64);
  packPwWeights(changetype<usize>(C.KWS_PW2_WEIGHTS), PW_W_LO + 2 * 64, PW_W_HI + 2 * 64);
  packPwWeights(changetype<usize>(C.KWS_PW3_WEIGHTS), PW_W_LO + 3 * 64, PW_W_HI + 3 * 64);

  tablesInitialized = true;
}

function dwBlock(src: usize, dst: usize, wPtr: usize, biasPtr: usize, mult: i32): void {
  const dwBLo: v128 = v128.load(biasPtr, 0);
  const dwBHi: v128 = v128.load(biasPtr, 16);
  const dwM: v128 = i32x4.splat(mult);
  const w0: v128 = v128.load(wPtr, 0);
  const w1: v128 = v128.load(wPtr, 16);
  const w2: v128 = v128.load(wPtr, 32);
  const w3: v128 = v128.load(wPtr, 48);
  const w4: v128 = v128.load(wPtr, 64);
  const w5: v128 = v128.load(wPtr, 80);
  const w6: v128 = v128.load(wPtr, 96);
  const w7: v128 = v128.load(wPtr, 112);
  const w8: v128 = v128.load(wPtr, 128);
  const vZero: v128 = i8x16(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);

  let p01: v128 = vZero, p23: v128 = vZero, p4z: v128 = vZero;
  let c01: v128 = v128.load(src, 0);
  let c23: v128 = v128.load(src, 16);
  let c4z: v128 = v128.load64_zero(src, 32);

  for (let row: i32 = 0; row < ROWS; row++) {
    let n01: v128, n23: v128, n4z: v128;
    if (row + 1 < ROWS) {
      const nr: usize = src + <usize>((row + 1) * 40);
      n01 = v128.load(nr, 0);
      n23 = v128.load(nr, 16);
      n4z = v128.load64_zero(nr, 32);
    } else {
      n01 = vZero; n23 = vZero; n4z = vZero;
    }

    const outRow: usize = dst + <usize>(row * 40);

    // col 0: p0*w1 + p1*w2 + c0*w4 + c1*w5 + n0*w7 + n1*w8
    {
      const s0: v128 = i16x8.add(i16x8.extmul_low_i8x16_s(p01, w1), i16x8.extmul_high_i8x16_s(p01, w2));
      const s1: v128 = i16x8.add(i16x8.extmul_low_i8x16_s(c01, w4), i16x8.extmul_high_i8x16_s(c01, w5));
      const s2: v128 = i16x8.add(i16x8.extmul_low_i8x16_s(n01, w7), i16x8.extmul_high_i8x16_s(n01, w8));
      let lo: v128 = i32x4.add(dwBLo, i32x4.extend_low_i16x8_s(s0));
      let hi: v128 = i32x4.add(dwBHi, i32x4.extend_high_i16x8_s(s0));
      lo = i32x4.add(lo, i32x4.extend_low_i16x8_s(s1));
      hi = i32x4.add(hi, i32x4.extend_high_i16x8_s(s1));
      lo = i32x4.add(lo, i32x4.extend_low_i16x8_s(s2));
      hi = i32x4.add(hi, i32x4.extend_high_i16x8_s(s2));
      v128.store64_lane(outRow, requantize8Signed(lo, hi, dwM), 0, 0);
    }
    // col 1: p0*w0+p1*w1, p2*w2+c0*w3, c1*w4+c2*w5, n0*w6+n1*w7, n2*w8
    {
      const s0: v128 = i16x8.add(i16x8.extmul_low_i8x16_s(p01, w0), i16x8.extmul_high_i8x16_s(p01, w1));
      const s1: v128 = i16x8.add(i16x8.extmul_low_i8x16_s(p23, w2), i16x8.extmul_low_i8x16_s(c01, w3));
      const s2: v128 = i16x8.add(i16x8.extmul_high_i8x16_s(c01, w4), i16x8.extmul_low_i8x16_s(c23, w5));
      const s3: v128 = i16x8.add(i16x8.extmul_low_i8x16_s(n01, w6), i16x8.extmul_high_i8x16_s(n01, w7));
      const s4: v128 = i16x8.extmul_low_i8x16_s(n23, w8);
      let lo: v128 = i32x4.add(dwBLo, i32x4.extend_low_i16x8_s(s0));
      let hi: v128 = i32x4.add(dwBHi, i32x4.extend_high_i16x8_s(s0));
      lo = i32x4.add(lo, i32x4.extend_low_i16x8_s(s1));
      hi = i32x4.add(hi, i32x4.extend_high_i16x8_s(s1));
      lo = i32x4.add(lo, i32x4.extend_low_i16x8_s(s2));
      hi = i32x4.add(hi, i32x4.extend_high_i16x8_s(s2));
      lo = i32x4.add(lo, i32x4.extend_low_i16x8_s(s3));
      hi = i32x4.add(hi, i32x4.extend_high_i16x8_s(s3));
      lo = i32x4.add(lo, i32x4.extend_low_i16x8_s(s4));
      hi = i32x4.add(hi, i32x4.extend_high_i16x8_s(s4));
      v128.store64_lane(outRow, requantize8Signed(lo, hi, dwM), 0, 8);
    }
    // col 2: p1*w0+p2*w1, p3*w2+c1*w3, c2*w4+c3*w5, n1*w6+n2*w7, n3*w8
    {
      const s0: v128 = i16x8.add(i16x8.extmul_high_i8x16_s(p01, w0), i16x8.extmul_low_i8x16_s(p23, w1));
      const s1: v128 = i16x8.add(i16x8.extmul_high_i8x16_s(p23, w2), i16x8.extmul_high_i8x16_s(c01, w3));
      const s2: v128 = i16x8.add(i16x8.extmul_low_i8x16_s(c23, w4), i16x8.extmul_high_i8x16_s(c23, w5));
      const s3: v128 = i16x8.add(i16x8.extmul_high_i8x16_s(n01, w6), i16x8.extmul_low_i8x16_s(n23, w7));
      const s4: v128 = i16x8.extmul_high_i8x16_s(n23, w8);
      let lo: v128 = i32x4.add(dwBLo, i32x4.extend_low_i16x8_s(s0));
      let hi: v128 = i32x4.add(dwBHi, i32x4.extend_high_i16x8_s(s0));
      lo = i32x4.add(lo, i32x4.extend_low_i16x8_s(s1));
      hi = i32x4.add(hi, i32x4.extend_high_i16x8_s(s1));
      lo = i32x4.add(lo, i32x4.extend_low_i16x8_s(s2));
      hi = i32x4.add(hi, i32x4.extend_high_i16x8_s(s2));
      lo = i32x4.add(lo, i32x4.extend_low_i16x8_s(s3));
      hi = i32x4.add(hi, i32x4.extend_high_i16x8_s(s3));
      lo = i32x4.add(lo, i32x4.extend_low_i16x8_s(s4));
      hi = i32x4.add(hi, i32x4.extend_high_i16x8_s(s4));
      v128.store64_lane(outRow, requantize8Signed(lo, hi, dwM), 0, 16);
    }
    // col 3: p2*w0+p3*w1, p4*w2+c2*w3, c3*w4+c4*w5, n2*w6+n3*w7, n4*w8
    {
      const s0: v128 = i16x8.add(i16x8.extmul_low_i8x16_s(p23, w0), i16x8.extmul_high_i8x16_s(p23, w1));
      const s1: v128 = i16x8.add(i16x8.extmul_low_i8x16_s(p4z, w2), i16x8.extmul_low_i8x16_s(c23, w3));
      const s2: v128 = i16x8.add(i16x8.extmul_high_i8x16_s(c23, w4), i16x8.extmul_low_i8x16_s(c4z, w5));
      const s3: v128 = i16x8.add(i16x8.extmul_low_i8x16_s(n23, w6), i16x8.extmul_high_i8x16_s(n23, w7));
      const s4: v128 = i16x8.extmul_low_i8x16_s(n4z, w8);
      let lo: v128 = i32x4.add(dwBLo, i32x4.extend_low_i16x8_s(s0));
      let hi: v128 = i32x4.add(dwBHi, i32x4.extend_high_i16x8_s(s0));
      lo = i32x4.add(lo, i32x4.extend_low_i16x8_s(s1));
      hi = i32x4.add(hi, i32x4.extend_high_i16x8_s(s1));
      lo = i32x4.add(lo, i32x4.extend_low_i16x8_s(s2));
      hi = i32x4.add(hi, i32x4.extend_high_i16x8_s(s2));
      lo = i32x4.add(lo, i32x4.extend_low_i16x8_s(s3));
      hi = i32x4.add(hi, i32x4.extend_high_i16x8_s(s3));
      lo = i32x4.add(lo, i32x4.extend_low_i16x8_s(s4));
      hi = i32x4.add(hi, i32x4.extend_high_i16x8_s(s4));
      v128.store64_lane(outRow, requantize8Signed(lo, hi, dwM), 0, 24);
    }
    // col 4: p3*w0+p4*w1, c3*w3+c4*w4, n3*w6+n4*w7
    {
      const s0: v128 = i16x8.add(i16x8.extmul_high_i8x16_s(p23, w0), i16x8.extmul_low_i8x16_s(p4z, w1));
      const s1: v128 = i16x8.add(i16x8.extmul_high_i8x16_s(c23, w3), i16x8.extmul_low_i8x16_s(c4z, w4));
      const s2: v128 = i16x8.add(i16x8.extmul_high_i8x16_s(n23, w6), i16x8.extmul_low_i8x16_s(n4z, w7));
      let lo: v128 = i32x4.add(dwBLo, i32x4.extend_low_i16x8_s(s0));
      let hi: v128 = i32x4.add(dwBHi, i32x4.extend_high_i16x8_s(s0));
      lo = i32x4.add(lo, i32x4.extend_low_i16x8_s(s1));
      hi = i32x4.add(hi, i32x4.extend_high_i16x8_s(s1));
      lo = i32x4.add(lo, i32x4.extend_low_i16x8_s(s2));
      hi = i32x4.add(hi, i32x4.extend_high_i16x8_s(s2));
      v128.store64_lane(outRow, requantize8Signed(lo, hi, dwM), 0, 32);
    }

    p01 = c01; p23 = c23; p4z = c4z;
    c01 = n01; c23 = n23; c4z = n4z;
  }
}

function pwBlock(src: usize, dst: usize, wlPtr: usize, whPtr: usize, biasPtr: usize, mult: i32): void {
  const bLo: v128 = v128.load(biasPtr, 0);
  const bHi: v128 = v128.load(biasPtr, 16);
  const pl0: v128 = v128.load(wlPtr, 0);
  const pl1: v128 = v128.load(wlPtr, 16);
  const pl2: v128 = v128.load(wlPtr, 32);
  const pl3: v128 = v128.load(wlPtr, 48);
  const ph0: v128 = v128.load(whPtr, 0);
  const ph1: v128 = v128.load(whPtr, 16);
  const ph2: v128 = v128.load(whPtr, 32);
  const ph3: v128 = v128.load(whPtr, 48);
  const vMult: v128 = i32x4.splat(mult);

  for (let el: i32 = 0; el < 124; el += 2) {
    const off: usize = (<usize>el) << 3;
    const q: v128 = v128.load(src + off);
    const xa: v128 = i16x8.extend_low_i8x16_s(q);
    const xb: v128 = i16x8.extend_high_i8x16_s(q);

    let al: v128 = i32x4.add(
      bLo,
      i32x4.add(
        i32x4.dot_i16x8_s(i32x4.shuffle(xa, xa, 0, 0, 0, 0), pl0),
        i32x4.dot_i16x8_s(i32x4.shuffle(xa, xa, 1, 1, 1, 1), pl1),
      ),
    );
    let ah: v128 = i32x4.add(
      bHi,
      i32x4.add(
        i32x4.dot_i16x8_s(i32x4.shuffle(xa, xa, 0, 0, 0, 0), ph0),
        i32x4.dot_i16x8_s(i32x4.shuffle(xa, xa, 1, 1, 1, 1), ph1),
      ),
    );
    al = i32x4.add(
      al,
      i32x4.add(
        i32x4.dot_i16x8_s(i32x4.shuffle(xa, xa, 2, 2, 2, 2), pl2),
        i32x4.dot_i16x8_s(i32x4.shuffle(xa, xa, 3, 3, 3, 3), pl3),
      ),
    );
    ah = i32x4.add(
      ah,
      i32x4.add(
        i32x4.dot_i16x8_s(i32x4.shuffle(xa, xa, 2, 2, 2, 2), ph2),
        i32x4.dot_i16x8_s(i32x4.shuffle(xa, xa, 3, 3, 3, 3), ph3),
      ),
    );

    let bl: v128 = i32x4.add(
      bLo,
      i32x4.add(
        i32x4.dot_i16x8_s(i32x4.shuffle(xb, xb, 0, 0, 0, 0), pl0),
        i32x4.dot_i16x8_s(i32x4.shuffle(xb, xb, 1, 1, 1, 1), pl1),
      ),
    );
    let bh: v128 = i32x4.add(
      bHi,
      i32x4.add(
        i32x4.dot_i16x8_s(i32x4.shuffle(xb, xb, 0, 0, 0, 0), ph0),
        i32x4.dot_i16x8_s(i32x4.shuffle(xb, xb, 1, 1, 1, 1), ph1),
      ),
    );
    bl = i32x4.add(
      bl,
      i32x4.add(
        i32x4.dot_i16x8_s(i32x4.shuffle(xb, xb, 2, 2, 2, 2), pl2),
        i32x4.dot_i16x8_s(i32x4.shuffle(xb, xb, 3, 3, 3, 3), pl3),
      ),
    );
    bh = i32x4.add(
      bh,
      i32x4.add(
        i32x4.dot_i16x8_s(i32x4.shuffle(xb, xb, 2, 2, 2, 2), ph2),
        i32x4.dot_i16x8_s(i32x4.shuffle(xb, xb, 3, 3, 3, 3), ph3),
      ),
    );

    const ra: v128 = requantize8Relu(al, ah, vMult);
    const rb: v128 = requantize8Relu(bl, bh, vMult);
    v128.store(dst + off, i64x2.shuffle(ra, rb, 0, 2));
  }
  {
    const off: usize = 124 * 8;
    const xa: v128 = i16x8.extend_low_i8x16_s(v128.load64_zero(src + off));
    let al: v128 = i32x4.add(
      bLo,
      i32x4.add(
        i32x4.dot_i16x8_s(i32x4.shuffle(xa, xa, 0, 0, 0, 0), pl0),
        i32x4.dot_i16x8_s(i32x4.shuffle(xa, xa, 1, 1, 1, 1), pl1),
      ),
    );
    let ah: v128 = i32x4.add(
      bHi,
      i32x4.add(
        i32x4.dot_i16x8_s(i32x4.shuffle(xa, xa, 0, 0, 0, 0), ph0),
        i32x4.dot_i16x8_s(i32x4.shuffle(xa, xa, 1, 1, 1, 1), ph1),
      ),
    );
    al = i32x4.add(
      al,
      i32x4.add(
        i32x4.dot_i16x8_s(i32x4.shuffle(xa, xa, 2, 2, 2, 2), pl2),
        i32x4.dot_i16x8_s(i32x4.shuffle(xa, xa, 3, 3, 3, 3), pl3),
      ),
    );
    ah = i32x4.add(
      ah,
      i32x4.add(
        i32x4.dot_i16x8_s(i32x4.shuffle(xa, xa, 2, 2, 2, 2), ph2),
        i32x4.dot_i16x8_s(i32x4.shuffle(xa, xa, 3, 3, 3, 3), ph3),
      ),
    );
    v128.store64_lane(dst + off, requantize8Relu(al, ah, vMult), 0);
  }
}

function featureForHop(hop: i32, outPtr: usize): void {
  const pcmBase: usize = PCM_OFFSET + (<usize>(hop * HOP_SAMPLES)) * 2;
  const winPtr: usize = changetype<usize>(C.KWS_WINDOW_Q15);
  const vZero: v128 = i32x4(0, 0, 0, 0);

  for (let i: i32 = 0; i < WINDOW_SAMPLES; i += 4) {
    const ib: usize = (<usize>i) << 2;
    const s: v128 = i32x4.extend_low_i16x8_s(v128.load64_zero(pcmBase + ((<usize>i) << 1)));
    const w: v128 = v128.load(winPtr + ib);
    v128.store(RE_BUF + ib, i32x4.shr_s(i32x4.mul(s, w), 15));
    v128.store(IM_BUF + ib, vZero);
  }
  for (let i: i32 = WINDOW_SAMPLES; i < FFT_SIZE; i += 4) {
    const ib: usize = (<usize>i) << 2;
    v128.store(RE_BUF + ib, vZero);
    v128.store(IM_BUF + ib, vZero);
  }

  for (let k: i32 = 0; k < bitrevCount; k++) {
    const ii: usize = (<usize>load<u16>(BITREV_I + ((<usize>k) << 1))) << 2;
    const jj: usize = (<usize>load<u16>(BITREV_J + ((<usize>k) << 1))) << 2;
    const tr: i32 = load<i32>(RE_BUF + ii);
    store<i32>(RE_BUF + ii, load<i32>(RE_BUF + jj));
    store<i32>(RE_BUF + jj, tr);
  }

  // Stage 1 (length = 2, wr = 32767, wi = 0, im = 0)
  {
    const vWr: v128 = i32x4(32767, 32767, 32767, 32767);
    for (let start: i32 = 0; start < FFT_SIZE; start += 8) {
      const sb: usize = (<usize>start) << 2;
      const v0: v128 = v128.load(RE_BUF + sb, 0);
      const v1: v128 = v128.load(RE_BUF + sb, 16);
      const ar: v128 = i32x4.shuffle(v0, v1, 0, 2, 4, 6);
      const br: v128 = i32x4.shuffle(v0, v1, 1, 3, 5, 7);
      const tr: v128 = i32x4.shr_s(i32x4.mul(br, vWr), 15);
      const re: v128 = i32x4.shr_s(i32x4.add(ar, tr), 1);
      const ro: v128 = i32x4.shr_s(i32x4.sub(ar, tr), 1);
      v128.store(RE_BUF + sb, i32x4.shuffle(re, ro, 0, 4, 1, 5), 0);
      v128.store(RE_BUF + sb, i32x4.shuffle(re, ro, 2, 6, 3, 7), 16);
    }
  }

  // Stage 2 (length = 4, im = 0 on input)
  {
    const wr0: i64 = <i64>load<i32>(changetype<usize>(C.KWS_TWIDDLE_REAL_Q15), 0);
    const wi1: i64 = <i64>load<i32>(changetype<usize>(C.KWS_TWIDDLE_IMAG_Q15), 128 * 4);
    for (let start: i32 = 0; start < FFT_SIZE; start += 4) {
      const sb: usize = (<usize>start) << 2;
      const ar0: i32 = load<i32>(RE_BUF + sb, 0);
      const br0: i32 = load<i32>(RE_BUF + sb, 8);
      const tr0: i32 = <i32>((<i64>br0 * wr0) >> 15);
      store<i32>(RE_BUF + sb, (ar0 + tr0) >> 1, 0);
      store<i32>(RE_BUF + sb, (ar0 - tr0) >> 1, 8);

      const ar1: i32 = load<i32>(RE_BUF + sb, 4);
      const br1: i32 = load<i32>(RE_BUF + sb, 12);
      const ti1: i32 = <i32>((<i64>br1 * wi1) >> 15);
      store<i32>(RE_BUF + sb, ar1 >> 1, 4);
      store<i32>(IM_BUF + sb, ti1 >> 1, 4);
      store<i32>(RE_BUF + sb, ar1 >> 1, 12);
      store<i32>(IM_BUF + sb, (-ti1) >> 1, 12);
    }
  }

  // Stages 3..9 (length = 8..512)
  for (let length: i32 = 8; length <= FFT_SIZE; length <<= 1) {
    const half: i32 = length >> 1;
    const halfBytes: usize = (<usize>half) << 2;
    const twR: usize = TW_RE_STAGE + halfBytes;
    const twI: usize = TW_IM_STAGE + halfBytes;
    for (let start: i32 = 0; start < FFT_SIZE; start += length) {
      const ra: usize = RE_BUF + ((<usize>start) << 2);
      const ia: usize = IM_BUF + ((<usize>start) << 2);
      const rb: usize = ra + halfBytes;
      const ib: usize = ia + halfBytes;
      for (let o: i32 = 0; o < half; o += 4) {
        const ob: usize = (<usize>o) << 2;
        const br: v128 = v128.load(rb + ob);
        const bi: v128 = v128.load(ib + ob);
        const wr: v128 = v128.load(twR + ob);
        const wi: v128 = v128.load(twI + ob);

        const trLo: v128 = i64x2.shr_s(i64x2.sub(i64x2.extmul_low_i32x4_s(br, wr), i64x2.extmul_low_i32x4_s(bi, wi)), 15);
        const trHi: v128 = i64x2.shr_s(i64x2.sub(i64x2.extmul_high_i32x4_s(br, wr), i64x2.extmul_high_i32x4_s(bi, wi)), 15);
        const tiLo: v128 = i64x2.shr_s(i64x2.add(i64x2.extmul_low_i32x4_s(br, wi), i64x2.extmul_low_i32x4_s(bi, wr)), 15);
        const tiHi: v128 = i64x2.shr_s(i64x2.add(i64x2.extmul_high_i32x4_s(br, wi), i64x2.extmul_high_i32x4_s(bi, wr)), 15);

        const tr: v128 = i32x4.shuffle(trLo, trHi, 0, 2, 4, 6);
        const ti: v128 = i32x4.shuffle(tiLo, tiHi, 0, 2, 4, 6);
        const ar: v128 = v128.load(ra + ob);
        const ai: v128 = v128.load(ia + ob);

        v128.store(ra + ob, i32x4.shr_s(i32x4.add(ar, tr), 1));
        v128.store(ia + ob, i32x4.shr_s(i32x4.add(ai, ti), 1));
        v128.store(rb + ob, i32x4.shr_s(i32x4.sub(ar, tr), 1));
        v128.store(ib + ob, i32x4.shr_s(i32x4.sub(ai, ti), 1));
      }
    }
  }

  for (let band: i32 = 0; band < FEATURES; band++) {
    const begin: i32 = 1 + (band * 256) / FEATURES;
    const end: i32 = 1 + ((band + 1) * 256) / FEATURES;
    let acc: v128 = vZero;
    let bin: i32 = begin;
    for (; bin + 4 <= end; bin += 4) {
      const bb: usize = (<usize>bin) << 2;
      acc = i32x4.add(acc, i32x4.add(i32x4.abs(v128.load(RE_BUF + bb)), i32x4.abs(v128.load(IM_BUF + bb))));
    }
    let sum: u32 = 1 +
      <u32>i32x4.extract_lane(acc, 0) + <u32>i32x4.extract_lane(acc, 1) +
      <u32>i32x4.extract_lane(acc, 2) + <u32>i32x4.extract_lane(acc, 3);
    for (; bin < end; bin++) {
      const r: i32 = load<i32>(RE_BUF + ((<usize>bin) << 2));
      const im: i32 = load<i32>(IM_BUF + ((<usize>bin) << 2));
      sum += <u32>((r < 0 ? -r : r) + (im < 0 ? -im : im));
    }
    store<i32>(BANDS_BUF + ((<usize>band) << 2), ilog2U32(sum));
  }

  const b0: v128 = v128.load(BANDS_BUF, 0);
  const b1: v128 = v128.load(BANDS_BUF, 16);
  const b8: i32 = load<i32>(BANDS_BUF, 32);
  const b9: i32 = load<i32>(BANDS_BUF, 36);
  const dctPtr: usize = changetype<usize>(C.KWS_DCT_Q15);
  const normPtr: usize = changetype<usize>(C.KWS_NORMALIZATION_I8);

  for (let coeff: i32 = 0; coeff < FEATURES; coeff++) {
    const dct: usize = dctPtr + (<usize>(coeff * FEATURES)) * 4;
    const s: v128 = i32x4.add(i32x4.mul(b0, v128.load(dct, 0)), i32x4.mul(b1, v128.load(dct, 16)));
    const sum: i32 =
      i32x4.extract_lane(s, 0) + i32x4.extract_lane(s, 1) +
      i32x4.extract_lane(s, 2) + i32x4.extract_lane(s, 3) +
      b8 * load<i32>(dct, 32) + b9 * load<i32>(dct, 36);
    store<i8>(
      outPtr + <usize>coeff,
      load<i8>(normPtr + <usize>(coeff * 256 + clampI8Scalar(sum >> 13) + 128)),
    );
  }
}

function conv0Layer(): void {
  const biasPtr: usize = changetype<usize>(C.KWS_CONV0_BIASES);
  const c0BiasLo: v128 = v128.load(biasPtr, 0);
  const c0BiasHi: v128 = v128.load(biasPtr, 16);
  const c0Mult: v128 = i32x4.splat(<i32>C.KWS_CONV0_MULTIPLIER_Q24);

  for (let row: i32 = 0; row < ROWS; row++) {
    const baseR: i32 = row << 1;
    let l0: v128 = c0BiasLo, h0: v128 = c0BiasHi;
    let l1: v128 = c0BiasLo, h1: v128 = c0BiasHi;
    let l2: v128 = c0BiasLo, h2: v128 = c0BiasHi;
    let l3: v128 = c0BiasLo, h3: v128 = c0BiasHi;
    let l4: v128 = c0BiasLo, h4: v128 = c0BiasHi;

    for (let kr: i32 = 0; kr < 10; kr++) {
      const raw: v128 = v128.load(PAD_CTX_BUF + ((<usize>(baseR + kr)) << 4));
      const lo8: v128 = i16x8.extend_low_i8x16_s(raw);
      const hi8: v128 = i16x8.extend_high_i8x16_s(raw);
      const p0: v128 = i32x4.shuffle(lo8, lo8, 0, 0, 0, 0);
      const p1: v128 = i32x4.shuffle(lo8, lo8, 1, 1, 1, 1);
      const p2: v128 = i32x4.shuffle(lo8, lo8, 2, 2, 2, 2);
      const p3: v128 = i32x4.shuffle(lo8, lo8, 3, 3, 3, 3);
      const p4: v128 = i32x4.shuffle(hi8, hi8, 0, 0, 0, 0);
      const p5: v128 = i32x4.shuffle(hi8, hi8, 1, 1, 1, 1);

      const wOff: usize = (<usize>kr) << 5;
      const wl0: v128 = v128.load(CONV0_W_LO + wOff, 0);
      const wh0: v128 = v128.load(CONV0_W_HI + wOff, 0);
      const wl1: v128 = v128.load(CONV0_W_LO + wOff, 16);
      const wh1: v128 = v128.load(CONV0_W_HI + wOff, 16);

      l0 = i32x4.add(l0, i32x4.add(i32x4.dot_i16x8_s(p0, wl0), i32x4.dot_i16x8_s(p1, wl1)));
      h0 = i32x4.add(h0, i32x4.add(i32x4.dot_i16x8_s(p0, wh0), i32x4.dot_i16x8_s(p1, wh1)));
      l1 = i32x4.add(l1, i32x4.add(i32x4.dot_i16x8_s(p1, wl0), i32x4.dot_i16x8_s(p2, wl1)));
      h1 = i32x4.add(h1, i32x4.add(i32x4.dot_i16x8_s(p1, wh0), i32x4.dot_i16x8_s(p2, wh1)));
      l2 = i32x4.add(l2, i32x4.add(i32x4.dot_i16x8_s(p2, wl0), i32x4.dot_i16x8_s(p3, wl1)));
      h2 = i32x4.add(h2, i32x4.add(i32x4.dot_i16x8_s(p2, wh0), i32x4.dot_i16x8_s(p3, wh1)));
      l3 = i32x4.add(l3, i32x4.add(i32x4.dot_i16x8_s(p3, wl0), i32x4.dot_i16x8_s(p4, wl1)));
      h3 = i32x4.add(h3, i32x4.add(i32x4.dot_i16x8_s(p3, wh0), i32x4.dot_i16x8_s(p4, wh1)));
      l4 = i32x4.add(l4, i32x4.add(i32x4.dot_i16x8_s(p4, wl0), i32x4.dot_i16x8_s(p5, wl1)));
      h4 = i32x4.add(h4, i32x4.add(i32x4.dot_i16x8_s(p4, wh0), i32x4.dot_i16x8_s(p5, wh1)));
    }

    const outRow: usize = ACT_A_BUF + <usize>(row * 40);
    const r0: v128 = requantize8Relu(l0, h0, c0Mult);
    const r1: v128 = requantize8Relu(l1, h1, c0Mult);
    const r2: v128 = requantize8Relu(l2, h2, c0Mult);
    const r3: v128 = requantize8Relu(l3, h3, c0Mult);
    const r4: v128 = requantize8Relu(l4, h4, c0Mult);
    v128.store(outRow, i64x2.shuffle(r0, r1, 0, 2), 0);
    v128.store(outRow, i64x2.shuffle(r2, r3, 0, 2), 16);
    v128.store64_lane(outRow, r4, 0, 32);
  }
}

function inferHop(featurePtr: usize, scoresPtr: usize): void {
  // Shift rolling context window (rows 4..52) and write new 10-byte feature into row 52[1..10].
  for (let r: i32 = 4; r < 52; r++) {
    v128.store(PAD_CTX_BUF + ((<usize>r) << 4), v128.load(PAD_CTX_BUF + ((<usize>(r + 1)) << 4)));
  }
  const dstCtx: usize = PAD_CTX_BUF + 52 * 16 + 1;
  store<u64>(dstCtx, load<u64>(featurePtr, 0), 0);
  store<u16>(dstCtx, load<u16>(featurePtr, 8), 8);

  conv0Layer();

  dwBlock(ACT_A_BUF, ACT_B_BUF, DW_W_PACKED + 0 * 144, changetype<usize>(C.KWS_DW0_BIASES), <i32>C.KWS_DW0_MULTIPLIER_Q24);
  pwBlock(ACT_B_BUF, ACT_A_BUF, PW_W_LO + 0 * 64, PW_W_HI + 0 * 64, changetype<usize>(C.KWS_PW0_BIASES), <i32>C.KWS_PW0_MULTIPLIER_Q24);
  dwBlock(ACT_A_BUF, ACT_B_BUF, DW_W_PACKED + 1 * 144, changetype<usize>(C.KWS_DW1_BIASES), <i32>C.KWS_DW1_MULTIPLIER_Q24);
  pwBlock(ACT_B_BUF, ACT_A_BUF, PW_W_LO + 1 * 64, PW_W_HI + 1 * 64, changetype<usize>(C.KWS_PW1_BIASES), <i32>C.KWS_PW1_MULTIPLIER_Q24);
  dwBlock(ACT_A_BUF, ACT_B_BUF, DW_W_PACKED + 2 * 144, changetype<usize>(C.KWS_DW2_BIASES), <i32>C.KWS_DW2_MULTIPLIER_Q24);
  pwBlock(ACT_B_BUF, ACT_A_BUF, PW_W_LO + 2 * 64, PW_W_HI + 2 * 64, changetype<usize>(C.KWS_PW2_BIASES), <i32>C.KWS_PW2_MULTIPLIER_Q24);
  dwBlock(ACT_A_BUF, ACT_B_BUF, DW_W_PACKED + 3 * 144, changetype<usize>(C.KWS_DW3_BIASES), <i32>C.KWS_DW3_MULTIPLIER_Q24);
  pwBlock(ACT_B_BUF, ACT_A_BUF, PW_W_LO + 3 * 64, PW_W_HI + 3 * 64, changetype<usize>(C.KWS_PW3_BIASES), <i32>C.KWS_PW3_MULTIPLIER_Q24);

  // Hoisted i16x8 Global Average Pool across 125 elements x 8 channels.
  let sum8: v128 = i16x8(0, 0, 0, 0, 0, 0, 0, 0);
  for (let i: usize = 0; i < 124 * 8; i += 16) {
    const q: v128 = v128.load(ACT_A_BUF + i);
    sum8 = i16x8.add(sum8, i16x8.add(i16x8.extend_low_i8x16_s(q), i16x8.extend_high_i8x16_s(q)));
  }
  sum8 = i16x8.add(sum8, i16x8.extend_low_i8x16_s(v128.load64_zero(ACT_A_BUF + 124 * 8)));

  store<i16>(POOLED_BUF, <i16>roundDivI32(<i32>i16x8.extract_lane_s(sum8, 0), ELEMENTS), 0);
  store<i16>(POOLED_BUF, <i16>roundDivI32(<i32>i16x8.extract_lane_s(sum8, 1), ELEMENTS), 2);
  store<i16>(POOLED_BUF, <i16>roundDivI32(<i32>i16x8.extract_lane_s(sum8, 2), ELEMENTS), 4);
  store<i16>(POOLED_BUF, <i16>roundDivI32(<i32>i16x8.extract_lane_s(sum8, 3), ELEMENTS), 6);
  store<i16>(POOLED_BUF, <i16>roundDivI32(<i32>i16x8.extract_lane_s(sum8, 4), ELEMENTS), 8);
  store<i16>(POOLED_BUF, <i16>roundDivI32(<i32>i16x8.extract_lane_s(sum8, 5), ELEMENTS), 10);
  store<i16>(POOLED_BUF, <i16>roundDivI32(<i32>i16x8.extract_lane_s(sum8, 6), ELEMENTS), 12);
  store<i16>(POOLED_BUF, <i16>roundDivI32(<i32>i16x8.extract_lane_s(sum8, 7), ELEMENTS), 14);
  const vPool: v128 = v128.load(POOLED_BUF);

  const denseWPtr: usize = changetype<usize>(C.KWS_DENSE_WEIGHTS);
  const denseBPtr: usize = changetype<usize>(C.KWS_DENSE_BIASES);
  for (let ci: i32 = 0; ci < CLASSES; ci++) {
    const w: v128 = v128.load8x8_s(denseWPtr + ((<usize>ci) << 3));
    const prod: v128 = i32x4.dot_i16x8_s(vPool, w);
    const score: i32 = load<i32>(denseBPtr + ((<usize>ci) << 2)) +
      i32x4.extract_lane(prod, 0) + i32x4.extract_lane(prod, 1) +
      i32x4.extract_lane(prod, 2) + i32x4.extract_lane(prod, 3);
    store<i32>(scoresPtr + ((<usize>ci) << 2), score);
  }
}

function fnv1a(ptr: usize, length: u32): u32 {
  let hash: u32 = 0x811c9dc5;
  for (let i: u32 = 0; i < length; i++) {
    hash = (hash ^ <u32>load<u8>(ptr + <usize>i)) * 0x01000193;
  }
  return hash;
}

export function kws_run(): i32 {
  initTables();

  let detectionCount: u32 = 0;
  const vZero: v128 = i32x4(0, 0, 0, 0);
  for (let r: i32 = 0; r < 58; r++) {
    v128.store(PAD_CTX_BUF + ((<usize>r) << 4), vZero);
  }

  let accepted: i32 = 10;
  let candidate: i32 = 10;
  let candidateCount: i32 = 0;

  for (let hop: i32 = 0; hop < HOPS; hop++) {
    const featurePtr: usize = FEATURES_OFFSET + <usize>(hop * FEATURES);
    const scoresPtr: usize = SCORES_OFFSET + <usize>(hop * CLASSES * 4);
    featureForHop(hop, featurePtr);
    inferHop(featurePtr, scoresPtr);

    let best: i32 = 0;
    let bestScore: i32 = load<i32>(scoresPtr);
    for (let c: i32 = 1; c < CLASSES; c++) {
      const sc: i32 = load<i32>(scoresPtr + ((<usize>c) << 2));
      if (sc > bestScore) {
        bestScore = sc;
        best = c;
      }
    }

    if (best == candidate) candidateCount++;
    else {
      candidate = best;
      candidateCount = 1;
    }

    if (candidateCount == 5 && candidate != accepted) {
      accepted = candidate;
      if (accepted != 10 && detectionCount < <u32>HOPS) {
        const out: usize = RESULTS_OFFSET + <usize>(detectionCount * 12);
        store<u32>(out, <u32>hop, 0);
        store<u32>(out, <u32>accepted, 4);
        store<u32>(out, <u32>load<i32>(scoresPtr + ((<usize>accepted) << 2)), 8);
        detectionCount++;
      }
    }
  }

  store<u32>(COUNTERS_OFFSET, 300, 0);
  store<u32>(COUNTERS_OFFSET, 300, 4);
  store<u32>(COUNTERS_OFFSET, 300 * 480, 8);
  store<u32>(COUNTERS_OFFSET, 300, 12);
  store<u32>(COUNTERS_OFFSET, 300 * 2304, 16);
  store<u32>(COUNTERS_OFFSET, 300 * 256, 20);
  store<u32>(COUNTERS_OFFSET, 300 * 10, 24);
  store<u32>(COUNTERS_OFFSET, 300 * 25 * 5 * 8 * 10 * 4, 28);
  store<u32>(COUNTERS_OFFSET, 300 * 4 * 25 * 5 * 8 * 9, 32);
  store<u32>(COUNTERS_OFFSET, 300 * 4 * 25 * 5 * 8 * 8, 36);
  store<u32>(COUNTERS_OFFSET, 300 * 25 * 5 * 8, 40);
  store<u32>(COUNTERS_OFFSET, 300 * 8 * 12, 44);
  store<u32>(COUNTERS_OFFSET, 300 * 12, 48);
  store<u32>(COUNTERS_OFFSET, 300 * 10, 52);
  store<u32>(COUNTERS_OFFSET, 193280, 56);
  store<u32>(COUNTERS_OFFSET, 300 * 10 + 300 * 12 * 4 + detectionCount * 12, 60);
  store<u32>(COUNTERS_OFFSET, detectionCount * 3, 64);

  store<u32>(FNVS_OFFSET, fnv1a(FEATURES_OFFSET, <u32>(HOPS * FEATURES)), 0);
  store<u32>(FNVS_OFFSET, fnv1a(SCORES_OFFSET, <u32>(HOPS * CLASSES * 4)), 4);
  store<u32>(FNVS_OFFSET, fnv1a(RESULTS_OFFSET, detectionCount * 12), 8);

  return 0;
}
