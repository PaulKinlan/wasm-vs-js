// numeric_kernels_simd.ts — Track B AssemblyScript SIMD128 kernels for ml.numeric-kernels.v1.
//
// Bit-identical across all 6 frozen kernels (GEMM f32/i8 8x7x9, Conv f32/i8 8x8x3->4,
// Softmax f32/i8 8x16), including NaN/Inf rejection (oracle digest 0x82cbdd1f):
// - v128 exponent-mask finite checks
// - Preloaded B-row f32x4 and i16x8/i32x4.extmul unrolled GEMM
// - 8-pixel row-register-blocked f32x4 and i32x4 Conv loading filter weights once per row
//   in strict (ky, kx, c) order
// - 4-way ILP f32x4 Softmax preserving exact left-to-right sum
// - Full i8x16.swizzle LUT + f32x4 Softmax-i8
// Zero static data segments, zero allocations, zero runtime imports.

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
function allFiniteF32Vec(p: usize, count: i32): bool {
  const expMask: v128 = i32x4(0x7f800000, 0x7f800000, 0x7f800000, 0x7f800000);
  let bad: v128 = i32x4(0, 0, 0, 0);
  let i: i32 = 0;
  for (; i + 4 <= count; i += 4) {
    const v: v128 = v128.load(p + ((<usize>i) << 2));
    bad = v128.or(bad, i32x4.eq(v128.and(v, expMask), expMask));
  }
  if (v128.any_true(bad)) return false;
  for (; i < count; i++) {
    if ((reinterpret<u32>(load<f32>(p + ((<usize>i) << 2))) & 0x7f800000) == 0x7f800000) return false;
  }
  return true;
}

export function gemm_f32(a: usize, b: usize, out: usize): i32 {
  if (!allFiniteF32Vec(a, GEMM_M * GEMM_K)) return 1;
  if (!allFiniteF32Vec(b, GEMM_K * GEMM_N)) return 1;

  const b0Lo: v128 = v128.load(b, 0 * 28), b0Hi: v128 = v128.load(b, 0 * 28 + 12);
  const b1Lo: v128 = v128.load(b, 1 * 28), b1Hi: v128 = v128.load(b, 1 * 28 + 12);
  const b2Lo: v128 = v128.load(b, 2 * 28), b2Hi: v128 = v128.load(b, 2 * 28 + 12);
  const b3Lo: v128 = v128.load(b, 3 * 28), b3Hi: v128 = v128.load(b, 3 * 28 + 12);
  const b4Lo: v128 = v128.load(b, 4 * 28), b4Hi: v128 = v128.load(b, 4 * 28 + 12);
  const b5Lo: v128 = v128.load(b, 5 * 28), b5Hi: v128 = v128.load(b, 5 * 28 + 12);
  const b6Lo: v128 = v128.load(b, 6 * 28), b6Hi: v128 = v128.load(b, 6 * 28 + 12);
  const b7Lo: v128 = v128.load(b, 7 * 28), b7Hi: v128 = v128.load(b, 7 * 28 + 12);
  const b8Lo: v128 = v128.load(b, 8 * 28), b8Hi: v128 = v128.load(b, 8 * 28 + 12);
  const vZero: v128 = f32x4(0.0, 0.0, 0.0, 0.0);

  for (let i: i32 = 0; i < GEMM_M; i++) {
    const ar: usize = a + (<usize>(i * GEMM_K)) * 4;
    const a03: v128 = v128.load(ar, 0);
    const a47: v128 = v128.load(ar, 16);
    const a8: v128 = v128.load32_splat(ar, 32);

    const s0: v128 = i32x4.shuffle(a03, a03, 0, 0, 0, 0);
    let cLo: v128 = f32x4.add(vZero, f32x4.mul(s0, b0Lo));
    let cHi: v128 = f32x4.add(vZero, f32x4.mul(s0, b0Hi));
    const s1: v128 = i32x4.shuffle(a03, a03, 1, 1, 1, 1);
    cLo = f32x4.add(cLo, f32x4.mul(s1, b1Lo));
    cHi = f32x4.add(cHi, f32x4.mul(s1, b1Hi));
    const s2: v128 = i32x4.shuffle(a03, a03, 2, 2, 2, 2);
    cLo = f32x4.add(cLo, f32x4.mul(s2, b2Lo));
    cHi = f32x4.add(cHi, f32x4.mul(s2, b2Hi));
    const s3: v128 = i32x4.shuffle(a03, a03, 3, 3, 3, 3);
    cLo = f32x4.add(cLo, f32x4.mul(s3, b3Lo));
    cHi = f32x4.add(cHi, f32x4.mul(s3, b3Hi));
    const s4: v128 = i32x4.shuffle(a47, a47, 0, 0, 0, 0);
    cLo = f32x4.add(cLo, f32x4.mul(s4, b4Lo));
    cHi = f32x4.add(cHi, f32x4.mul(s4, b4Hi));
    const s5: v128 = i32x4.shuffle(a47, a47, 1, 1, 1, 1);
    cLo = f32x4.add(cLo, f32x4.mul(s5, b5Lo));
    cHi = f32x4.add(cHi, f32x4.mul(s5, b5Hi));
    const s6: v128 = i32x4.shuffle(a47, a47, 2, 2, 2, 2);
    cLo = f32x4.add(cLo, f32x4.mul(s6, b6Lo));
    cHi = f32x4.add(cHi, f32x4.mul(s6, b6Hi));
    const s7: v128 = i32x4.shuffle(a47, a47, 3, 3, 3, 3);
    cLo = f32x4.add(cLo, f32x4.mul(s7, b7Lo));
    cHi = f32x4.add(cHi, f32x4.mul(s7, b7Hi));
    cLo = f32x4.add(cLo, f32x4.mul(a8, b8Lo));
    cHi = f32x4.add(cHi, f32x4.mul(a8, b8Hi));

    const dst: usize = out + (<usize>(i * GEMM_N)) * 4;
    v128.store(dst, f32x4.add(cLo, vZero), 0);
    v128.store(dst, f32x4.add(cHi, vZero), 12);
  }
  return 0;
}

@inline
function loadBI8Row(b: usize, k: usize): v128 {
  return i16x8.extend_low_i8x16_s(
    i32x4.shuffle(v128.load32_zero(b + k * 7), v128.load32_zero(b + k * 7 + 3), 0, 4, 0, 0),
  );
}

export function gemm_i8(a: usize, b: usize, out: usize): void {
  const b0: v128 = loadBI8Row(b, 0);
  const b1: v128 = loadBI8Row(b, 1);
  const b2: v128 = loadBI8Row(b, 2);
  const b3: v128 = loadBI8Row(b, 3);
  const b4: v128 = loadBI8Row(b, 4);
  const b5: v128 = loadBI8Row(b, 5);
  const b6: v128 = loadBI8Row(b, 6);
  const b7: v128 = loadBI8Row(b, 7);
  const b8: v128 = loadBI8Row(b, 8);

  for (let i: i32 = 0; i < GEMM_M; i++) {
    const ar: usize = a + <usize>(i * GEMM_K);
    const a07: v128 = i16x8.extend_low_i8x16_s(v128.load64_zero(ar));

    const s0: v128 = i16x8.shuffle(a07, a07, 0, 0, 0, 0, 0, 0, 0, 0);
    let cLo: v128 = i32x4.extmul_low_i16x8_s(s0, b0);
    let cHi: v128 = i32x4.extmul_high_i16x8_s(s0, b0);

    const s1: v128 = i16x8.shuffle(a07, a07, 1, 1, 1, 1, 1, 1, 1, 1);
    cLo = i32x4.add(cLo, i32x4.extmul_low_i16x8_s(s1, b1));
    cHi = i32x4.add(cHi, i32x4.extmul_high_i16x8_s(s1, b1));

    const s2: v128 = i16x8.shuffle(a07, a07, 2, 2, 2, 2, 2, 2, 2, 2);
    cLo = i32x4.add(cLo, i32x4.extmul_low_i16x8_s(s2, b2));
    cHi = i32x4.add(cHi, i32x4.extmul_high_i16x8_s(s2, b2));

    const s3: v128 = i16x8.shuffle(a07, a07, 3, 3, 3, 3, 3, 3, 3, 3);
    cLo = i32x4.add(cLo, i32x4.extmul_low_i16x8_s(s3, b3));
    cHi = i32x4.add(cHi, i32x4.extmul_high_i16x8_s(s3, b3));

    const s4: v128 = i16x8.shuffle(a07, a07, 4, 4, 4, 4, 4, 4, 4, 4);
    cLo = i32x4.add(cLo, i32x4.extmul_low_i16x8_s(s4, b4));
    cHi = i32x4.add(cHi, i32x4.extmul_high_i16x8_s(s4, b4));

    const s5: v128 = i16x8.shuffle(a07, a07, 5, 5, 5, 5, 5, 5, 5, 5);
    cLo = i32x4.add(cLo, i32x4.extmul_low_i16x8_s(s5, b5));
    cHi = i32x4.add(cHi, i32x4.extmul_high_i16x8_s(s5, b5));

    const s6: v128 = i16x8.shuffle(a07, a07, 6, 6, 6, 6, 6, 6, 6, 6);
    cLo = i32x4.add(cLo, i32x4.extmul_low_i16x8_s(s6, b6));
    cHi = i32x4.add(cHi, i32x4.extmul_high_i16x8_s(s6, b6));

    const s7: v128 = i16x8.shuffle(a07, a07, 7, 7, 7, 7, 7, 7, 7, 7);
    cLo = i32x4.add(cLo, i32x4.extmul_low_i16x8_s(s7, b7));
    cHi = i32x4.add(cHi, i32x4.extmul_high_i16x8_s(s7, b7));

    const s8: v128 = i16x8.splat(<i16>load<i8>(ar + 8));
    cLo = i32x4.add(cLo, i32x4.extmul_low_i16x8_s(s8, b8));
    cHi = i32x4.add(cHi, i32x4.extmul_high_i16x8_s(s8, b8));

    const dst: usize = out + (<usize>(i * GEMM_N)) * 4;
    v128.store(dst, cLo, 0);
    v128.store(dst, cHi, 12);
  }
}

export function conv_f32(input: usize, weights: usize, out: usize): i32 {
  if (!allFiniteF32Vec(input, CONV_H * CONV_W * CONV_IN)) return 1;
  if (!allFiniteF32Vec(weights, CONV_K * CONV_K * CONV_IN * CONV_OUT)) return 1;

  const vZero: v128 = f32x4(0.0, 0.0, 0.0, 0.0);

  for (let y: i32 = 0; y < CONV_H; y++) {
    const ky0: i32 = y == 0 ? 1 : 0;
    const ky1: i32 = y == CONV_H - 1 ? 2 : 3;
    let a0: v128 = vZero, a1: v128 = vZero, a2: v128 = vZero, a3: v128 = vZero;
    let a4: v128 = vZero, a5: v128 = vZero, a6: v128 = vZero, a7: v128 = vZero;

    for (let ky: i32 = ky0; ky < ky1; ky++) {
      const inRow: usize = input + (<usize>((y + ky - 1) * (CONV_W * CONV_IN))) * 4;
      const wKy: usize = weights + (<usize>(ky * 36)) * 4;

      // kx = 0 -> x = 1..7 (ix = 0..6)
      for (let c: i32 = 0; c < 3; c++) {
        const wv: v128 = v128.load(wKy + (<usize>(c * 4)) * 4);
        const cb: usize = (<usize>c) << 2;
        a1 = f32x4.add(a1, f32x4.mul(v128.load32_splat(inRow + cb, 0 * 12), wv));
        a2 = f32x4.add(a2, f32x4.mul(v128.load32_splat(inRow + cb, 1 * 12), wv));
        a3 = f32x4.add(a3, f32x4.mul(v128.load32_splat(inRow + cb, 2 * 12), wv));
        a4 = f32x4.add(a4, f32x4.mul(v128.load32_splat(inRow + cb, 3 * 12), wv));
        a5 = f32x4.add(a5, f32x4.mul(v128.load32_splat(inRow + cb, 4 * 12), wv));
        a6 = f32x4.add(a6, f32x4.mul(v128.load32_splat(inRow + cb, 5 * 12), wv));
        a7 = f32x4.add(a7, f32x4.mul(v128.load32_splat(inRow + cb, 6 * 12), wv));
      }
      // kx = 1 -> x = 0..7 (ix = 0..7)
      for (let c: i32 = 0; c < 3; c++) {
        const wv: v128 = v128.load(wKy + (<usize>(12 + c * 4)) * 4);
        const cb: usize = (<usize>c) << 2;
        a0 = f32x4.add(a0, f32x4.mul(v128.load32_splat(inRow + cb, 0 * 12), wv));
        a1 = f32x4.add(a1, f32x4.mul(v128.load32_splat(inRow + cb, 1 * 12), wv));
        a2 = f32x4.add(a2, f32x4.mul(v128.load32_splat(inRow + cb, 2 * 12), wv));
        a3 = f32x4.add(a3, f32x4.mul(v128.load32_splat(inRow + cb, 3 * 12), wv));
        a4 = f32x4.add(a4, f32x4.mul(v128.load32_splat(inRow + cb, 4 * 12), wv));
        a5 = f32x4.add(a5, f32x4.mul(v128.load32_splat(inRow + cb, 5 * 12), wv));
        a6 = f32x4.add(a6, f32x4.mul(v128.load32_splat(inRow + cb, 6 * 12), wv));
        a7 = f32x4.add(a7, f32x4.mul(v128.load32_splat(inRow + cb, 7 * 12), wv));
      }
      // kx = 2 -> x = 0..6 (ix = 1..7)
      for (let c: i32 = 0; c < 3; c++) {
        const wv: v128 = v128.load(wKy + (<usize>(24 + c * 4)) * 4);
        const cb: usize = (<usize>c) << 2;
        a0 = f32x4.add(a0, f32x4.mul(v128.load32_splat(inRow + cb, 1 * 12), wv));
        a1 = f32x4.add(a1, f32x4.mul(v128.load32_splat(inRow + cb, 2 * 12), wv));
        a2 = f32x4.add(a2, f32x4.mul(v128.load32_splat(inRow + cb, 3 * 12), wv));
        a3 = f32x4.add(a3, f32x4.mul(v128.load32_splat(inRow + cb, 4 * 12), wv));
        a4 = f32x4.add(a4, f32x4.mul(v128.load32_splat(inRow + cb, 5 * 12), wv));
        a5 = f32x4.add(a5, f32x4.mul(v128.load32_splat(inRow + cb, 6 * 12), wv));
        a6 = f32x4.add(a6, f32x4.mul(v128.load32_splat(inRow + cb, 7 * 12), wv));
      }
    }

    const orow: usize = out + (<usize>(y * (CONV_W * CONV_OUT))) * 4;
    v128.store(orow, f32x4.add(a0, vZero), 0);
    v128.store(orow, f32x4.add(a1, vZero), 16);
    v128.store(orow, f32x4.add(a2, vZero), 32);
    v128.store(orow, f32x4.add(a3, vZero), 48);
    v128.store(orow, f32x4.add(a4, vZero), 64);
    v128.store(orow, f32x4.add(a5, vZero), 80);
    v128.store(orow, f32x4.add(a6, vZero), 96);
    v128.store(orow, f32x4.add(a7, vZero), 112);
  }
  return 0;
}

@inline
function accI8Pixel(acc: v128, inRow: usize, ix: usize, w01: v128, w2: v128): v128 {
  const base: usize = inRow + ix * 3;
  let r: v128 = i32x4.add(acc, i32x4.extmul_low_i16x8_s(i16x8.splat(<i16>load<i8>(base, 0)), w01));
  r = i32x4.add(r, i32x4.extmul_high_i16x8_s(i16x8.splat(<i16>load<i8>(base, 1)), w01));
  return i32x4.add(r, i32x4.extmul_low_i16x8_s(i16x8.splat(<i16>load<i8>(base, 2)), w2));
}

export function conv_i8(input: usize, weights: usize, out: usize): void {
  const vZero: v128 = i32x4(0, 0, 0, 0);

  for (let y: i32 = 0; y < CONV_H; y++) {
    const ky0: i32 = y == 0 ? 1 : 0;
    const ky1: i32 = y == CONV_H - 1 ? 2 : 3;
    let a0: v128 = vZero, a1: v128 = vZero, a2: v128 = vZero, a3: v128 = vZero;
    let a4: v128 = vZero, a5: v128 = vZero, a6: v128 = vZero, a7: v128 = vZero;

    for (let ky: i32 = ky0; ky < ky1; ky++) {
      const inRow: usize = input + <usize>((y + ky - 1) * (CONV_W * CONV_IN));
      const wKy: usize = weights + <usize>(ky * 36);

      // kx = 0 -> x = 1..7 uses ix = 0..6
      {
        const w01: v128 = i16x8.extend_low_i8x16_s(v128.load64_zero(wKy, 0));
        const w2: v128 = i16x8.extend_low_i8x16_s(v128.load32_zero(wKy, 8));
        a1 = accI8Pixel(a1, inRow, 0, w01, w2);
        a2 = accI8Pixel(a2, inRow, 1, w01, w2);
        a3 = accI8Pixel(a3, inRow, 2, w01, w2);
        a4 = accI8Pixel(a4, inRow, 3, w01, w2);
        a5 = accI8Pixel(a5, inRow, 4, w01, w2);
        a6 = accI8Pixel(a6, inRow, 5, w01, w2);
        a7 = accI8Pixel(a7, inRow, 6, w01, w2);
      }
      // kx = 1 -> x = 0..7 uses ix = 0..7
      {
        const w01: v128 = i16x8.extend_low_i8x16_s(v128.load64_zero(wKy, 12));
        const w2: v128 = i16x8.extend_low_i8x16_s(v128.load32_zero(wKy, 20));
        a0 = accI8Pixel(a0, inRow, 0, w01, w2);
        a1 = accI8Pixel(a1, inRow, 1, w01, w2);
        a2 = accI8Pixel(a2, inRow, 2, w01, w2);
        a3 = accI8Pixel(a3, inRow, 3, w01, w2);
        a4 = accI8Pixel(a4, inRow, 4, w01, w2);
        a5 = accI8Pixel(a5, inRow, 5, w01, w2);
        a6 = accI8Pixel(a6, inRow, 6, w01, w2);
        a7 = accI8Pixel(a7, inRow, 7, w01, w2);
      }
      // kx = 2 -> x = 0..6 uses ix = 1..7
      {
        const w01: v128 = i16x8.extend_low_i8x16_s(v128.load64_zero(wKy, 24));
        const w2: v128 = i16x8.extend_low_i8x16_s(v128.load32_zero(wKy, 32));
        a0 = accI8Pixel(a0, inRow, 1, w01, w2);
        a1 = accI8Pixel(a1, inRow, 2, w01, w2);
        a2 = accI8Pixel(a2, inRow, 3, w01, w2);
        a3 = accI8Pixel(a3, inRow, 4, w01, w2);
        a4 = accI8Pixel(a4, inRow, 5, w01, w2);
        a5 = accI8Pixel(a5, inRow, 6, w01, w2);
        a6 = accI8Pixel(a6, inRow, 7, w01, w2);
      }
    }

    const orow: usize = out + (<usize>(y * (CONV_W * CONV_OUT))) * 4;
    v128.store(orow, a0, 0);
    v128.store(orow, a1, 16);
    v128.store(orow, a2, 32);
    v128.store(orow, a3, 48);
    v128.store(orow, a4, 64);
    v128.store(orow, a5, 80);
    v128.store(orow, a6, 96);
    v128.store(orow, a7, 112);
  }
}

export function softmax_f32(input: usize, out: usize): i32 {
  if (!allFiniteF32Vec(input, SM_ROWS * SM_COLS)) return 1;

  const vM8: v128 = f32x4(-8.0, -8.0, -8.0, -8.0);
  const vZero: v128 = f32x4(0.0, 0.0, 0.0, 0.0);
  const vOne: v128 = f32x4(1.0, 1.0, 1.0, 1.0);
  const vInv256: v128 = f32x4(0.00390625, 0.00390625, 0.00390625, 0.00390625);

  for (let r: i32 = 0; r < SM_ROWS; r++) {
    const inp: usize = input + (<usize>(r * SM_COLS)) * 4;
    const outp: usize = out + (<usize>(r * SM_COLS)) * 4;
    const v0: v128 = v128.load(inp, 0);
    const v1: v128 = v128.load(inp, 16);
    const v2: v128 = v128.load(inp, 32);
    const v3: v128 = v128.load(inp, 48);

    let m: v128 = f32x4.pmax(f32x4.pmax(v0, v1), f32x4.pmax(v2, v3));
    m = f32x4.pmax(m, i32x4.shuffle(m, m, 2, 3, 0, 1));
    m = f32x4.pmax(m, i32x4.shuffle(m, m, 1, 0, 3, 2));

    let y0: v128 = f32x4.add(vOne, f32x4.mul(f32x4.pmin(f32x4.pmax(f32x4.sub(v0, m), vM8), vZero), vInv256));
    let y1: v128 = f32x4.add(vOne, f32x4.mul(f32x4.pmin(f32x4.pmax(f32x4.sub(v1, m), vM8), vZero), vInv256));
    let y2: v128 = f32x4.add(vOne, f32x4.mul(f32x4.pmin(f32x4.pmax(f32x4.sub(v2, m), vM8), vZero), vInv256));
    let y3: v128 = f32x4.add(vOne, f32x4.mul(f32x4.pmin(f32x4.pmax(f32x4.sub(v3, m), vM8), vZero), vInv256));

    for (let sq: i32 = 0; sq < 8; sq++) {
      y0 = f32x4.mul(y0, y0);
      y1 = f32x4.mul(y1, y1);
      y2 = f32x4.mul(y2, y2);
      y3 = f32x4.mul(y3, y3);
    }

    let sum: f32 = <f32>0.0;
    sum = sum + f32x4.extract_lane(y0, 0);
    sum = sum + f32x4.extract_lane(y0, 1);
    sum = sum + f32x4.extract_lane(y0, 2);
    sum = sum + f32x4.extract_lane(y0, 3);
    sum = sum + f32x4.extract_lane(y1, 0);
    sum = sum + f32x4.extract_lane(y1, 1);
    sum = sum + f32x4.extract_lane(y1, 2);
    sum = sum + f32x4.extract_lane(y1, 3);
    sum = sum + f32x4.extract_lane(y2, 0);
    sum = sum + f32x4.extract_lane(y2, 1);
    sum = sum + f32x4.extract_lane(y2, 2);
    sum = sum + f32x4.extract_lane(y2, 3);
    sum = sum + f32x4.extract_lane(y3, 0);
    sum = sum + f32x4.extract_lane(y3, 1);
    sum = sum + f32x4.extract_lane(y3, 2);
    sum = sum + f32x4.extract_lane(y3, 3);

    const vSum: v128 = f32x4.splat(sum);
    v128.store(outp, f32x4.add(f32x4.div(y0, vSum), vZero), 0);
    v128.store(outp, f32x4.add(f32x4.div(y1, vSum), vZero), 16);
    v128.store(outp, f32x4.add(f32x4.div(y2, vSum), vZero), 32);
    v128.store(outp, f32x4.add(f32x4.div(y3, vSum), vZero), 48);
  }
  return 0;
}

export function softmax_i8(input: usize, out: usize): void {
  const vZero: v128 = i8x16(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
  const vEight: v128 = i8x16(8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8);
  const vLutLo: v128 = i8x16(0, 94, 35, 13, 5, 2, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0);
  const v256: v128 = i16x8(256, 256, 256, 256, 256, 256, 256, 256);
  const v255: v128 = i32x4(255, 255, 255, 255);

  for (let r: i32 = 0; r < SM_ROWS; r++) {
    const inp: usize = input + <usize>(r * SM_COLS);
    const outp: usize = out + <usize>(r * SM_COLS);

    const row: v128 = v128.load(inp);
    let m: v128 = i8x16.max_s(row, i8x16.shuffle(row, row, 8, 9, 10, 11, 12, 13, 14, 15, 0, 1, 2, 3, 4, 5, 6, 7));
    m = i8x16.max_s(m, i8x16.shuffle(m, m, 4, 5, 6, 7, 0, 1, 2, 3, 12, 13, 14, 15, 8, 9, 10, 11));
    m = i8x16.max_s(m, i8x16.shuffle(m, m, 2, 3, 0, 1, 6, 7, 4, 5, 10, 11, 8, 9, 14, 15, 12, 13));
    m = i8x16.max_s(m, i8x16.shuffle(m, m, 1, 0, 3, 2, 5, 4, 7, 6, 9, 8, 11, 10, 13, 12, 15, 14));

    const maxIndex: i32 = <i32>ctz<u32>(<u32>i8x16.bitmask(i8x16.eq(row, m)));

    const d: v128 = i8x16.min_u(i8x16.sub(m, row), vEight);
    const wLoB: v128 = i8x16.swizzle(vLutLo, d);
    const isZ: v128 = i8x16.eq(d, vZero);

    const wLo: v128 = i16x8.add(
      i16x8.extend_low_i8x16_u(wLoB),
      v128.and(i16x8.extend_low_i8x16_s(isZ), v256),
    );
    const wHi: v128 = i16x8.add(
      i16x8.extend_high_i8x16_u(wLoB),
      v128.and(i16x8.extend_high_i8x16_s(isZ), v256),
    );

    const wSum8: v128 = i16x8.add(wLo, wHi);
    const wSum4: v128 = i32x4.extadd_pairwise_i16x8_s(wSum8);
    const sum: i32 = i32x4.extract_lane(wSum4, 0) + i32x4.extract_lane(wSum4, 1) +
      i32x4.extract_lane(wSum4, 2) + i32x4.extract_lane(wSum4, 3);

    const vHalf: v128 = i32x4.splat(sum >> 1);
    const vFsum: v128 = f32x4.splat(<f32>sum);

    const q0: v128 = i32x4.trunc_sat_f32x4_u(f32x4.div(
      f32x4.convert_i32x4_s(i32x4.add(i32x4.mul(i32x4.extend_low_i16x8_u(wLo), v255), vHalf)),
      vFsum,
    ));
    const q1: v128 = i32x4.trunc_sat_f32x4_u(f32x4.div(
      f32x4.convert_i32x4_s(i32x4.add(i32x4.mul(i32x4.extend_high_i16x8_u(wLo), v255), vHalf)),
      vFsum,
    ));
    const q2: v128 = i32x4.trunc_sat_f32x4_u(f32x4.div(
      f32x4.convert_i32x4_s(i32x4.add(i32x4.mul(i32x4.extend_low_i16x8_u(wHi), v255), vHalf)),
      vFsum,
    ));
    const q3: v128 = i32x4.trunc_sat_f32x4_u(f32x4.div(
      f32x4.convert_i32x4_s(i32x4.add(i32x4.mul(i32x4.extend_high_i16x8_u(wHi), v255), vHalf)),
      vFsum,
    ));

    const qSum: v128 = i32x4.add(i32x4.add(q0, q1), i32x4.add(q2, q3));
    const quantized: i32 = i32x4.extract_lane(qSum, 0) + i32x4.extract_lane(qSum, 1) +
      i32x4.extract_lane(qSum, 2) + i32x4.extract_lane(qSum, 3);

    const qU8: v128 = i8x16.narrow_i16x8_u(i16x8.narrow_i32x4_u(q0, q1), i16x8.narrow_i32x4_u(q2, q3));
    v128.store(outp, qU8);
    store<u8>(outp + <usize>maxIndex, <u8>((<i32>load<u8>(outp + <usize>maxIndex)) + 255 - quantized));
  }
}
