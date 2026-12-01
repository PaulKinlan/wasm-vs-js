// int8_resnet_infer_simd.ts — Track B AssemblyScript SIMD128 kernel for
// ml.quantized-image-inference.v1.
//
// Bit-identical to Track A int8_resnet_infer.ts (oracle digest 0x41786798, exact
// classCounts, predictions, and 2,000 logits):
// - Repacks Conv1, Conv2a, and Conv2b weights once per batch into i16x8 pair-interleaved
//   [ky][kx][ic_pair][oc] layout for i32x4.dot_i16x8_s (64 MACs in 8 dot ops).
// - Uses zero-padded 10x10x8 feature maps to eliminate all inner spatial bounds checks
//   in Conv2a and Conv2b, processing 8 output pixels per row simultaneously in 16 i32x4
//   accumulators so each weight block is loaded once per row (8x fewer weight loads).
// - Vectorizes Conv1 (i32x4.dot_i16x8_s across 8 output channels), ReLU+clamp+pack
//   (i32x4.max_s/min_s + narrow), Global Average Pool (single-pass i16x8 across 64 pixels),
//   and Dense layer (10x i32x4.dot_i16x8_s).
// Fits inside 4 Wasm pages (262144 bytes); zero allocations, zero static data, zero imports.

const MAX_IMAGES: u32 = 200;
const IMG_W: u32 = 16;
const IMG_H: u32 = 16;
const IMG_C: u32 = 3;
const IMG_BYTES: u32 = IMG_W * IMG_H * IMG_C; // 768
const MAX_INPUT: u32 = MAX_IMAGES * IMG_BYTES; // 153600

const FEAT_W: u32 = 8;
const FEAT_H: u32 = 8;
const FEAT_C: u32 = 8;
const FEAT_BYTES: u32 = FEAT_W * FEAT_H * FEAT_C; // 512
const NUM_CLASSES: u32 = 10;

const OFF_CONV1_W: usize = 0;
const OFF_CONV1_B: usize = 216;
const OFF_CONV2A_W: usize = 224;
const OFF_CONV2A_B: usize = 800;
const OFF_CONV2B_W: usize = 808;
const OFF_CONV2B_B: usize = 1384;
const OFF_DENSE_W: usize = 1392;
const OFF_DENSE_B: usize = 1472;
const WEIGHTS_BUF_SIZE: u32 = 1536;

const RESULT_WORDS: u32 = 12 + MAX_IMAGES + MAX_IMAGES * NUM_CLASSES; // 2212

// Same public ABI offsets as Track A (exact match for get_input_ptr / get_weights_ptr / get_result_ptr).
const INPUT_OFF: usize = 65536;
const WEIGHTS_OFF: usize = INPUT_OFF + <usize>MAX_INPUT; // 219136
const FEAT_A_OFF: usize = WEIGHTS_OFF + <usize>WEIGHTS_BUF_SIZE; // 220672
const FEAT_B_OFF: usize = FEAT_A_OFF + <usize>FEAT_BYTES; // 221184
const FEAT_C_OFF: usize = FEAT_B_OFF + <usize>FEAT_BYTES; // 221696
const RESULT_OFF: usize = FEAT_C_OFF + <usize>FEAT_BYTES; // 222208

// Scratch area after RESULT_OFF (222208 + 8848 = 231056, 16-byte aligned; well within 262144 bytes).
const PAD_STRIDE: usize = 80; // 10 pixels * 8 channels
const PAD_BYTES: usize = 800; // 10 * 10 * 8
const PAD_A_OFF: usize = 231056;
const PAD_B_OFF: usize = PAD_A_OFF + PAD_BYTES; // 231856
const W1_PACK_OFF: usize = PAD_B_OFF + PAD_BYTES; // 232656 (9 * 64 = 576 bytes)
const W2A_PACK_OFF: usize = W1_PACK_OFF + 576; // 233232 (9 * 128 = 1152 bytes)
const W2B_PACK_OFF: usize = W2A_PACK_OFF + 1152; // 234384 (9 * 128 = 1152 bytes)
// End = 235536 bytes < 262144 bytes (4 pages).

function zeroPadBuffers(): void {
  const vZero: v128 = i32x4(0, 0, 0, 0);
  // Zero full PAD_A and PAD_B (1600 bytes = 100 v128 stores) so borders are always 0.
  for (let off: usize = 0; off < 1600; off += 16) {
    v128.store(PAD_A_OFF + off, vZero);
  }
}

function repackConv1Weights(src: usize, dst: usize): void {
  // src layout: [9][3][8] i8 (24 bytes per tap).
  // dst layout: [9][4 v128] = 64 bytes per tap:
  //   +0:  [w[0,0], w[1,0], w[0,1], w[1,1], w[0,2], w[1,2], w[0,3], w[1,3]] (i16x8)
  //   +16: [w[0,4], w[1,4], w[0,5], w[1,5], w[0,6], w[1,6], w[0,7], w[1,7]] (i16x8)
  //   +32: [w[2,0], 0,      w[2,1], 0,      w[2,2], 0,      w[2,3], 0     ] (i16x8)
  //   +48: [w[2,4], 0,      w[2,5], 0,      w[2,6], 0,      w[2,7], 0     ] (i16x8)
  const vZero: v128 = i16x8(0, 0, 0, 0, 0, 0, 0, 0);
  for (let k: usize = 0; k < 9; k++) {
    const s: usize = src + k * 24;
    const d: usize = dst + (k << 6);
    const w0: v128 = v128.load8x8_s(s, 0);
    const w1: v128 = v128.load8x8_s(s, 8);
    const w2: v128 = v128.load8x8_s(s, 16);
    v128.store(d, i16x8.shuffle(w0, w1, 0, 8, 1, 9, 2, 10, 3, 11), 0);
    v128.store(d, i16x8.shuffle(w0, w1, 4, 12, 5, 13, 6, 14, 7, 15), 16);
    v128.store(d, i16x8.shuffle(w2, vZero, 0, 8, 1, 8, 2, 8, 3, 8), 32);
    v128.store(d, i16x8.shuffle(w2, vZero, 4, 8, 5, 8, 6, 8, 7, 8), 48);
  }
}

function repackConv3x3Weights(src: usize, dst: usize): void {
  // src layout: [9][8][8] i8 (64 bytes per tap).
  // dst layout: [9][8 v128] = 128 bytes per tap:
  //   pair p in 0..3 -> lo (+p*32) for oc 0..3, hi (+p*32+16) for oc 4..7.
  for (let k: usize = 0; k < 9; k++) {
    const s: usize = src + (k << 6);
    const d: usize = dst + (k << 7);
    for (let p: usize = 0; p < 4; p++) {
      const wa: v128 = v128.load8x8_s(s + (p << 4), 0);
      const wb: v128 = v128.load8x8_s(s + (p << 4), 8);
      v128.store(d + (p << 5), i16x8.shuffle(wa, wb, 0, 8, 1, 9, 2, 10, 3, 11), 0);
      v128.store(d + (p << 5), i16x8.shuffle(wa, wb, 4, 12, 5, 13, 6, 14, 7, 15), 16);
    }
  }
}

@inline
function reluPack8(lo: v128, hi: v128): v128 {
  const vZero: v128 = i32x4(0, 0, 0, 0);
  const v127: v128 = i32x4(127, 127, 127, 127);
  const cLo: v128 = i32x4.min_s(i32x4.max_s(i32x4.shr_s(lo, 8), vZero), v127);
  const cHi: v128 = i32x4.min_s(i32x4.max_s(i32x4.shr_s(hi, 8), vZero), v127);
  const p16: v128 = i16x8.narrow_i32x4_s(cLo, cHi);
  return i8x16.narrow_i16x8_s(p16, p16);
}

@inline
function reluSkipPack8(lo: v128, hi: v128, skipPtr: usize): v128 {
  const vZero: v128 = i32x4(0, 0, 0, 0);
  const v127: v128 = i32x4(127, 127, 127, 127);
  const sk16: v128 = v128.load8x8_s(skipPtr);
  const sLo: v128 = i32x4.add(i32x4.shr_s(lo, 8), i32x4.extend_low_i16x8_s(sk16));
  const sHi: v128 = i32x4.add(i32x4.shr_s(hi, 8), i32x4.extend_high_i16x8_s(sk16));
  const cLo: v128 = i32x4.min_s(i32x4.max_s(sLo, vZero), v127);
  const cHi: v128 = i32x4.min_s(i32x4.max_s(sHi, vZero), v127);
  const p16: v128 = i16x8.narrow_i32x4_s(cLo, cHi);
  return i8x16.narrow_i16x8_s(p16, p16);
}

function conv1_3x3_s2_pad(img: usize, wPack: usize, b: usize, padOut: usize): void {
  const b16: v128 = v128.load8x8_s(b);
  const bLo: v128 = i32x4.shl(i32x4.extend_low_i16x8_s(b16), 4);
  const bHi: v128 = i32x4.shl(i32x4.extend_high_i16x8_s(b16), 4);

  for (let oy: u32 = 0; oy < FEAT_H; oy++) {
    const kyStart: u32 = oy == 0 ? 1 : 0;
    const dstRow: usize = padOut + (<usize>(oy + 1)) * PAD_STRIDE + 8;

    let a0L: v128 = bLo, a0H: v128 = bHi;
    let a1L: v128 = bLo, a1H: v128 = bHi;
    let a2L: v128 = bLo, a2H: v128 = bHi;
    let a3L: v128 = bLo, a3H: v128 = bHi;
    let a4L: v128 = bLo, a4H: v128 = bHi;
    let a5L: v128 = bLo, a5H: v128 = bHi;
    let a6L: v128 = bLo, a6H: v128 = bHi;
    let a7L: v128 = bLo, a7H: v128 = bHi;

    for (let ky: u32 = kyStart; ky < 3; ky++) {
      const iyRow: usize = img + <usize>(((oy << 1) + ky - 1) * 48);
      const wKy: usize = wPack + (<usize>(ky * 3)) * 64;

      // kx = 0: valid for ox = 1..7 (ix = 1, 3, 5, 7, 9, 11, 13)
      {
        const w01L: v128 = v128.load(wKy, 0);
        const w01H: v128 = v128.load(wKy, 16);
        const w2L: v128 = v128.load(wKy, 32);
        const w2H: v128 = v128.load(wKy, 48);

        let v: v128 = i16x8.extend_low_i8x16_s(v128.load32_zero(iyRow, 1 * 3));
        let vp01: v128 = i32x4.shuffle(v, v, 0, 0, 0, 0);
        let vp2: v128 = i32x4.shuffle(v, v, 1, 1, 1, 1);
        a1L = i32x4.add(a1L, i32x4.add(i32x4.dot_i16x8_s(vp01, w01L), i32x4.dot_i16x8_s(vp2, w2L)));
        a1H = i32x4.add(a1H, i32x4.add(i32x4.dot_i16x8_s(vp01, w01H), i32x4.dot_i16x8_s(vp2, w2H)));

        v = i16x8.extend_low_i8x16_s(v128.load32_zero(iyRow, 3 * 3));
        vp01 = i32x4.shuffle(v, v, 0, 0, 0, 0); vp2 = i32x4.shuffle(v, v, 1, 1, 1, 1);
        a2L = i32x4.add(a2L, i32x4.add(i32x4.dot_i16x8_s(vp01, w01L), i32x4.dot_i16x8_s(vp2, w2L)));
        a2H = i32x4.add(a2H, i32x4.add(i32x4.dot_i16x8_s(vp01, w01H), i32x4.dot_i16x8_s(vp2, w2H)));

        v = i16x8.extend_low_i8x16_s(v128.load32_zero(iyRow, 5 * 3));
        vp01 = i32x4.shuffle(v, v, 0, 0, 0, 0); vp2 = i32x4.shuffle(v, v, 1, 1, 1, 1);
        a3L = i32x4.add(a3L, i32x4.add(i32x4.dot_i16x8_s(vp01, w01L), i32x4.dot_i16x8_s(vp2, w2L)));
        a3H = i32x4.add(a3H, i32x4.add(i32x4.dot_i16x8_s(vp01, w01H), i32x4.dot_i16x8_s(vp2, w2H)));

        v = i16x8.extend_low_i8x16_s(v128.load32_zero(iyRow, 7 * 3));
        vp01 = i32x4.shuffle(v, v, 0, 0, 0, 0); vp2 = i32x4.shuffle(v, v, 1, 1, 1, 1);
        a4L = i32x4.add(a4L, i32x4.add(i32x4.dot_i16x8_s(vp01, w01L), i32x4.dot_i16x8_s(vp2, w2L)));
        a4H = i32x4.add(a4H, i32x4.add(i32x4.dot_i16x8_s(vp01, w01H), i32x4.dot_i16x8_s(vp2, w2H)));

        v = i16x8.extend_low_i8x16_s(v128.load32_zero(iyRow, 9 * 3));
        vp01 = i32x4.shuffle(v, v, 0, 0, 0, 0); vp2 = i32x4.shuffle(v, v, 1, 1, 1, 1);
        a5L = i32x4.add(a5L, i32x4.add(i32x4.dot_i16x8_s(vp01, w01L), i32x4.dot_i16x8_s(vp2, w2L)));
        a5H = i32x4.add(a5H, i32x4.add(i32x4.dot_i16x8_s(vp01, w01H), i32x4.dot_i16x8_s(vp2, w2H)));

        v = i16x8.extend_low_i8x16_s(v128.load32_zero(iyRow, 11 * 3));
        vp01 = i32x4.shuffle(v, v, 0, 0, 0, 0); vp2 = i32x4.shuffle(v, v, 1, 1, 1, 1);
        a6L = i32x4.add(a6L, i32x4.add(i32x4.dot_i16x8_s(vp01, w01L), i32x4.dot_i16x8_s(vp2, w2L)));
        a6H = i32x4.add(a6H, i32x4.add(i32x4.dot_i16x8_s(vp01, w01H), i32x4.dot_i16x8_s(vp2, w2H)));

        v = i16x8.extend_low_i8x16_s(v128.load32_zero(iyRow, 13 * 3));
        vp01 = i32x4.shuffle(v, v, 0, 0, 0, 0); vp2 = i32x4.shuffle(v, v, 1, 1, 1, 1);
        a7L = i32x4.add(a7L, i32x4.add(i32x4.dot_i16x8_s(vp01, w01L), i32x4.dot_i16x8_s(vp2, w2L)));
        a7H = i32x4.add(a7H, i32x4.add(i32x4.dot_i16x8_s(vp01, w01H), i32x4.dot_i16x8_s(vp2, w2H)));
      }

      // kx = 1: valid for ox = 0..7 (ix = 0, 2, 4, 6, 8, 10, 12, 14)
      {
        const w01L: v128 = v128.load(wKy + 64, 0);
        const w01H: v128 = v128.load(wKy + 64, 16);
        const w2L: v128 = v128.load(wKy + 64, 32);
        const w2H: v128 = v128.load(wKy + 64, 48);

        let v: v128 = i16x8.extend_low_i8x16_s(v128.load32_zero(iyRow, 0 * 3));
        let vp01: v128 = i32x4.shuffle(v, v, 0, 0, 0, 0);
        let vp2: v128 = i32x4.shuffle(v, v, 1, 1, 1, 1);
        a0L = i32x4.add(a0L, i32x4.add(i32x4.dot_i16x8_s(vp01, w01L), i32x4.dot_i16x8_s(vp2, w2L)));
        a0H = i32x4.add(a0H, i32x4.add(i32x4.dot_i16x8_s(vp01, w01H), i32x4.dot_i16x8_s(vp2, w2H)));

        v = i16x8.extend_low_i8x16_s(v128.load32_zero(iyRow, 2 * 3));
        vp01 = i32x4.shuffle(v, v, 0, 0, 0, 0); vp2 = i32x4.shuffle(v, v, 1, 1, 1, 1);
        a1L = i32x4.add(a1L, i32x4.add(i32x4.dot_i16x8_s(vp01, w01L), i32x4.dot_i16x8_s(vp2, w2L)));
        a1H = i32x4.add(a1H, i32x4.add(i32x4.dot_i16x8_s(vp01, w01H), i32x4.dot_i16x8_s(vp2, w2H)));

        v = i16x8.extend_low_i8x16_s(v128.load32_zero(iyRow, 4 * 3));
        vp01 = i32x4.shuffle(v, v, 0, 0, 0, 0); vp2 = i32x4.shuffle(v, v, 1, 1, 1, 1);
        a2L = i32x4.add(a2L, i32x4.add(i32x4.dot_i16x8_s(vp01, w01L), i32x4.dot_i16x8_s(vp2, w2L)));
        a2H = i32x4.add(a2H, i32x4.add(i32x4.dot_i16x8_s(vp01, w01H), i32x4.dot_i16x8_s(vp2, w2H)));

        v = i16x8.extend_low_i8x16_s(v128.load32_zero(iyRow, 6 * 3));
        vp01 = i32x4.shuffle(v, v, 0, 0, 0, 0); vp2 = i32x4.shuffle(v, v, 1, 1, 1, 1);
        a3L = i32x4.add(a3L, i32x4.add(i32x4.dot_i16x8_s(vp01, w01L), i32x4.dot_i16x8_s(vp2, w2L)));
        a3H = i32x4.add(a3H, i32x4.add(i32x4.dot_i16x8_s(vp01, w01H), i32x4.dot_i16x8_s(vp2, w2H)));

        v = i16x8.extend_low_i8x16_s(v128.load32_zero(iyRow, 8 * 3));
        vp01 = i32x4.shuffle(v, v, 0, 0, 0, 0); vp2 = i32x4.shuffle(v, v, 1, 1, 1, 1);
        a4L = i32x4.add(a4L, i32x4.add(i32x4.dot_i16x8_s(vp01, w01L), i32x4.dot_i16x8_s(vp2, w2L)));
        a4H = i32x4.add(a4H, i32x4.add(i32x4.dot_i16x8_s(vp01, w01H), i32x4.dot_i16x8_s(vp2, w2H)));

        v = i16x8.extend_low_i8x16_s(v128.load32_zero(iyRow, 10 * 3));
        vp01 = i32x4.shuffle(v, v, 0, 0, 0, 0); vp2 = i32x4.shuffle(v, v, 1, 1, 1, 1);
        a5L = i32x4.add(a5L, i32x4.add(i32x4.dot_i16x8_s(vp01, w01L), i32x4.dot_i16x8_s(vp2, w2L)));
        a5H = i32x4.add(a5H, i32x4.add(i32x4.dot_i16x8_s(vp01, w01H), i32x4.dot_i16x8_s(vp2, w2H)));

        v = i16x8.extend_low_i8x16_s(v128.load32_zero(iyRow, 12 * 3));
        vp01 = i32x4.shuffle(v, v, 0, 0, 0, 0); vp2 = i32x4.shuffle(v, v, 1, 1, 1, 1);
        a6L = i32x4.add(a6L, i32x4.add(i32x4.dot_i16x8_s(vp01, w01L), i32x4.dot_i16x8_s(vp2, w2L)));
        a6H = i32x4.add(a6H, i32x4.add(i32x4.dot_i16x8_s(vp01, w01H), i32x4.dot_i16x8_s(vp2, w2H)));

        v = i16x8.extend_low_i8x16_s(v128.load32_zero(iyRow, 14 * 3));
        vp01 = i32x4.shuffle(v, v, 0, 0, 0, 0); vp2 = i32x4.shuffle(v, v, 1, 1, 1, 1);
        a7L = i32x4.add(a7L, i32x4.add(i32x4.dot_i16x8_s(vp01, w01L), i32x4.dot_i16x8_s(vp2, w2L)));
        a7H = i32x4.add(a7H, i32x4.add(i32x4.dot_i16x8_s(vp01, w01H), i32x4.dot_i16x8_s(vp2, w2H)));
      }

      // kx = 2: valid for ox = 0..7 (ix = 1, 3, 5, 7, 9, 11, 13, 15)
      {
        const w01L: v128 = v128.load(wKy + 128, 0);
        const w01H: v128 = v128.load(wKy + 128, 16);
        const w2L: v128 = v128.load(wKy + 128, 32);
        const w2H: v128 = v128.load(wKy + 128, 48);

        let v: v128 = i16x8.extend_low_i8x16_s(v128.load32_zero(iyRow, 1 * 3));
        let vp01: v128 = i32x4.shuffle(v, v, 0, 0, 0, 0);
        let vp2: v128 = i32x4.shuffle(v, v, 1, 1, 1, 1);
        a0L = i32x4.add(a0L, i32x4.add(i32x4.dot_i16x8_s(vp01, w01L), i32x4.dot_i16x8_s(vp2, w2L)));
        a0H = i32x4.add(a0H, i32x4.add(i32x4.dot_i16x8_s(vp01, w01H), i32x4.dot_i16x8_s(vp2, w2H)));

        v = i16x8.extend_low_i8x16_s(v128.load32_zero(iyRow, 3 * 3));
        vp01 = i32x4.shuffle(v, v, 0, 0, 0, 0); vp2 = i32x4.shuffle(v, v, 1, 1, 1, 1);
        a1L = i32x4.add(a1L, i32x4.add(i32x4.dot_i16x8_s(vp01, w01L), i32x4.dot_i16x8_s(vp2, w2L)));
        a1H = i32x4.add(a1H, i32x4.add(i32x4.dot_i16x8_s(vp01, w01H), i32x4.dot_i16x8_s(vp2, w2H)));

        v = i16x8.extend_low_i8x16_s(v128.load32_zero(iyRow, 5 * 3));
        vp01 = i32x4.shuffle(v, v, 0, 0, 0, 0); vp2 = i32x4.shuffle(v, v, 1, 1, 1, 1);
        a2L = i32x4.add(a2L, i32x4.add(i32x4.dot_i16x8_s(vp01, w01L), i32x4.dot_i16x8_s(vp2, w2L)));
        a2H = i32x4.add(a2H, i32x4.add(i32x4.dot_i16x8_s(vp01, w01H), i32x4.dot_i16x8_s(vp2, w2H)));

        v = i16x8.extend_low_i8x16_s(v128.load32_zero(iyRow, 7 * 3));
        vp01 = i32x4.shuffle(v, v, 0, 0, 0, 0); vp2 = i32x4.shuffle(v, v, 1, 1, 1, 1);
        a3L = i32x4.add(a3L, i32x4.add(i32x4.dot_i16x8_s(vp01, w01L), i32x4.dot_i16x8_s(vp2, w2L)));
        a3H = i32x4.add(a3H, i32x4.add(i32x4.dot_i16x8_s(vp01, w01H), i32x4.dot_i16x8_s(vp2, w2H)));

        v = i16x8.extend_low_i8x16_s(v128.load32_zero(iyRow, 9 * 3));
        vp01 = i32x4.shuffle(v, v, 0, 0, 0, 0); vp2 = i32x4.shuffle(v, v, 1, 1, 1, 1);
        a4L = i32x4.add(a4L, i32x4.add(i32x4.dot_i16x8_s(vp01, w01L), i32x4.dot_i16x8_s(vp2, w2L)));
        a4H = i32x4.add(a4H, i32x4.add(i32x4.dot_i16x8_s(vp01, w01H), i32x4.dot_i16x8_s(vp2, w2H)));

        v = i16x8.extend_low_i8x16_s(v128.load32_zero(iyRow, 11 * 3));
        vp01 = i32x4.shuffle(v, v, 0, 0, 0, 0); vp2 = i32x4.shuffle(v, v, 1, 1, 1, 1);
        a5L = i32x4.add(a5L, i32x4.add(i32x4.dot_i16x8_s(vp01, w01L), i32x4.dot_i16x8_s(vp2, w2L)));
        a5H = i32x4.add(a5H, i32x4.add(i32x4.dot_i16x8_s(vp01, w01H), i32x4.dot_i16x8_s(vp2, w2H)));

        v = i16x8.extend_low_i8x16_s(v128.load32_zero(iyRow, 13 * 3));
        vp01 = i32x4.shuffle(v, v, 0, 0, 0, 0); vp2 = i32x4.shuffle(v, v, 1, 1, 1, 1);
        a6L = i32x4.add(a6L, i32x4.add(i32x4.dot_i16x8_s(vp01, w01L), i32x4.dot_i16x8_s(vp2, w2L)));
        a6H = i32x4.add(a6H, i32x4.add(i32x4.dot_i16x8_s(vp01, w01H), i32x4.dot_i16x8_s(vp2, w2H)));

        v = i16x8.extend_low_i8x16_s(v128.load32_zero(iyRow, 15 * 3));
        vp01 = i32x4.shuffle(v, v, 0, 0, 0, 0); vp2 = i32x4.shuffle(v, v, 1, 1, 1, 1);
        a7L = i32x4.add(a7L, i32x4.add(i32x4.dot_i16x8_s(vp01, w01L), i32x4.dot_i16x8_s(vp2, w2L)));
        a7H = i32x4.add(a7H, i32x4.add(i32x4.dot_i16x8_s(vp01, w01H), i32x4.dot_i16x8_s(vp2, w2H)));
      }
    }

    v128.store64_lane(dstRow, reluPack8(a0L, a0H), 0, 0);
    v128.store64_lane(dstRow, reluPack8(a1L, a1H), 0, 8);
    v128.store64_lane(dstRow, reluPack8(a2L, a2H), 0, 16);
    v128.store64_lane(dstRow, reluPack8(a3L, a3H), 0, 24);
    v128.store64_lane(dstRow, reluPack8(a4L, a4H), 0, 32);
    v128.store64_lane(dstRow, reluPack8(a5L, a5H), 0, 40);
    v128.store64_lane(dstRow, reluPack8(a6L, a6H), 0, 48);
    v128.store64_lane(dstRow, reluPack8(a7L, a7H), 0, 56);
  }
}

@inline
function dot8x8Lo(v: v128, w01L: v128, w23L: v128, w45L: v128, w67L: v128): v128 {
  const s0: v128 = i32x4.dot_i16x8_s(i32x4.shuffle(v, v, 0, 0, 0, 0), w01L);
  const s1: v128 = i32x4.dot_i16x8_s(i32x4.shuffle(v, v, 1, 1, 1, 1), w23L);
  const s2: v128 = i32x4.dot_i16x8_s(i32x4.shuffle(v, v, 2, 2, 2, 2), w45L);
  const s3: v128 = i32x4.dot_i16x8_s(i32x4.shuffle(v, v, 3, 3, 3, 3), w67L);
  return i32x4.add(i32x4.add(s0, s1), i32x4.add(s2, s3));
}

function conv3x3_s1_pad(
  padSrc: usize,
  wPack: usize,
  b: usize,
  outBase: usize,
  outRowStride: usize,
  outColOff: usize,
  hasSkip: bool,
  padSkip: usize,
): void {
  const b16: v128 = v128.load8x8_s(b);
  const bLo: v128 = i32x4.shl(i32x4.extend_low_i16x8_s(b16), 4);
  const bHi: v128 = i32x4.shl(i32x4.extend_high_i16x8_s(b16), 4);

  for (let oy: u32 = 0; oy < FEAT_H; oy++) {
    let a0L: v128 = bLo, a0H: v128 = bHi;
    let a1L: v128 = bLo, a1H: v128 = bHi;
    let a2L: v128 = bLo, a2H: v128 = bHi;
    let a3L: v128 = bLo, a3H: v128 = bHi;
    let a4L: v128 = bLo, a4H: v128 = bHi;
    let a5L: v128 = bLo, a5H: v128 = bHi;
    let a6L: v128 = bLo, a6H: v128 = bHi;
    let a7L: v128 = bLo, a7H: v128 = bHi;

    const kyStart: u32 = oy == 0 ? 1 : 0;
    const kyEnd: u32 = oy == 7 ? 2 : 3;

    for (let ky: u32 = kyStart; ky < kyEnd; ky++) {
      // In padSrc, row (oy + ky) corresponds to iy = oy + ky - 1 shifted by +1!
      const sRow: usize = padSrc + (<usize>(oy + ky)) * PAD_STRIDE;
      const wKy: usize = wPack + (<usize>(ky * 3)) * 128;

      // Load all 8 active pixels of sRow (padded columns 1..8) once per ky!
      const p0: v128 = v128.load8x8_s(sRow, 8);
      const p1: v128 = v128.load8x8_s(sRow, 16);
      const p2: v128 = v128.load8x8_s(sRow, 24);
      const p3: v128 = v128.load8x8_s(sRow, 32);
      const p4: v128 = v128.load8x8_s(sRow, 40);
      const p5: v128 = v128.load8x8_s(sRow, 48);
      const p6: v128 = v128.load8x8_s(sRow, 56);
      const p7: v128 = v128.load8x8_s(sRow, 64);

      // kx = 0 -> ox = 1..7 uses p0..p6
      {
        const w01L: v128 = v128.load(wKy, 0);
        const w01H: v128 = v128.load(wKy, 16);
        const w23L: v128 = v128.load(wKy, 32);
        const w23H: v128 = v128.load(wKy, 48);
        const w45L: v128 = v128.load(wKy, 64);
        const w45H: v128 = v128.load(wKy, 80);
        const w67L: v128 = v128.load(wKy, 96);
        const w67H: v128 = v128.load(wKy, 112);

        a1L = i32x4.add(a1L, dot8x8Lo(p0, w01L, w23L, w45L, w67L));
        a1H = i32x4.add(a1H, dot8x8Lo(p0, w01H, w23H, w45H, w67H));
        a2L = i32x4.add(a2L, dot8x8Lo(p1, w01L, w23L, w45L, w67L));
        a2H = i32x4.add(a2H, dot8x8Lo(p1, w01H, w23H, w45H, w67H));
        a3L = i32x4.add(a3L, dot8x8Lo(p2, w01L, w23L, w45L, w67L));
        a3H = i32x4.add(a3H, dot8x8Lo(p2, w01H, w23H, w45H, w67H));
        a4L = i32x4.add(a4L, dot8x8Lo(p3, w01L, w23L, w45L, w67L));
        a4H = i32x4.add(a4H, dot8x8Lo(p3, w01H, w23H, w45H, w67H));
        a5L = i32x4.add(a5L, dot8x8Lo(p4, w01L, w23L, w45L, w67L));
        a5H = i32x4.add(a5H, dot8x8Lo(p4, w01H, w23H, w45H, w67H));
        a6L = i32x4.add(a6L, dot8x8Lo(p5, w01L, w23L, w45L, w67L));
        a6H = i32x4.add(a6H, dot8x8Lo(p5, w01H, w23H, w45H, w67H));
        a7L = i32x4.add(a7L, dot8x8Lo(p6, w01L, w23L, w45L, w67L));
        a7H = i32x4.add(a7H, dot8x8Lo(p6, w01H, w23H, w45H, w67H));
      }
      // kx = 1 -> ox = 0..7 uses p0..p7
      {
        const wk: usize = wKy + 128;
        const w01L: v128 = v128.load(wk, 0);
        const w01H: v128 = v128.load(wk, 16);
        const w23L: v128 = v128.load(wk, 32);
        const w23H: v128 = v128.load(wk, 48);
        const w45L: v128 = v128.load(wk, 64);
        const w45H: v128 = v128.load(wk, 80);
        const w67L: v128 = v128.load(wk, 96);
        const w67H: v128 = v128.load(wk, 112);

        a0L = i32x4.add(a0L, dot8x8Lo(p0, w01L, w23L, w45L, w67L));
        a0H = i32x4.add(a0H, dot8x8Lo(p0, w01H, w23H, w45H, w67H));
        a1L = i32x4.add(a1L, dot8x8Lo(p1, w01L, w23L, w45L, w67L));
        a1H = i32x4.add(a1H, dot8x8Lo(p1, w01H, w23H, w45H, w67H));
        a2L = i32x4.add(a2L, dot8x8Lo(p2, w01L, w23L, w45L, w67L));
        a2H = i32x4.add(a2H, dot8x8Lo(p2, w01H, w23H, w45H, w67H));
        a3L = i32x4.add(a3L, dot8x8Lo(p3, w01L, w23L, w45L, w67L));
        a3H = i32x4.add(a3H, dot8x8Lo(p3, w01H, w23H, w45H, w67H));
        a4L = i32x4.add(a4L, dot8x8Lo(p4, w01L, w23L, w45L, w67L));
        a4H = i32x4.add(a4H, dot8x8Lo(p4, w01H, w23H, w45H, w67H));
        a5L = i32x4.add(a5L, dot8x8Lo(p5, w01L, w23L, w45L, w67L));
        a5H = i32x4.add(a5H, dot8x8Lo(p5, w01H, w23H, w45H, w67H));
        a6L = i32x4.add(a6L, dot8x8Lo(p6, w01L, w23L, w45L, w67L));
        a6H = i32x4.add(a6H, dot8x8Lo(p6, w01H, w23H, w45H, w67H));
        a7L = i32x4.add(a7L, dot8x8Lo(p7, w01L, w23L, w45L, w67L));
        a7H = i32x4.add(a7H, dot8x8Lo(p7, w01H, w23H, w45H, w67H));
      }
      // kx = 2 -> ox = 0..6 uses p1..p7
      {
        const wk: usize = wKy + 256;
        const w01L: v128 = v128.load(wk, 0);
        const w01H: v128 = v128.load(wk, 16);
        const w23L: v128 = v128.load(wk, 32);
        const w23H: v128 = v128.load(wk, 48);
        const w45L: v128 = v128.load(wk, 64);
        const w45H: v128 = v128.load(wk, 80);
        const w67L: v128 = v128.load(wk, 96);
        const w67H: v128 = v128.load(wk, 112);

        a0L = i32x4.add(a0L, dot8x8Lo(p1, w01L, w23L, w45L, w67L));
        a0H = i32x4.add(a0H, dot8x8Lo(p1, w01H, w23H, w45H, w67H));
        a1L = i32x4.add(a1L, dot8x8Lo(p2, w01L, w23L, w45L, w67L));
        a1H = i32x4.add(a1H, dot8x8Lo(p2, w01H, w23H, w45H, w67H));
        a2L = i32x4.add(a2L, dot8x8Lo(p3, w01L, w23L, w45L, w67L));
        a2H = i32x4.add(a2H, dot8x8Lo(p3, w01H, w23H, w45H, w67H));
        a3L = i32x4.add(a3L, dot8x8Lo(p4, w01L, w23L, w45L, w67L));
        a3H = i32x4.add(a3H, dot8x8Lo(p4, w01H, w23H, w45H, w67H));
        a4L = i32x4.add(a4L, dot8x8Lo(p5, w01L, w23L, w45L, w67L));
        a4H = i32x4.add(a4H, dot8x8Lo(p5, w01H, w23H, w45H, w67H));
        a5L = i32x4.add(a5L, dot8x8Lo(p6, w01L, w23L, w45L, w67L));
        a5H = i32x4.add(a5H, dot8x8Lo(p6, w01H, w23H, w45H, w67H));
        a6L = i32x4.add(a6L, dot8x8Lo(p7, w01L, w23L, w45L, w67L));
        a6H = i32x4.add(a6H, dot8x8Lo(p7, w01H, w23H, w45H, w67H));
      }
    }

    const dstRow: usize = outBase + (<usize>oy) * outRowStride + outColOff;
    if (!hasSkip) {
      v128.store64_lane(dstRow, reluPack8(a0L, a0H), 0, 0);
      v128.store64_lane(dstRow, reluPack8(a1L, a1H), 0, 8);
      v128.store64_lane(dstRow, reluPack8(a2L, a2H), 0, 16);
      v128.store64_lane(dstRow, reluPack8(a3L, a3H), 0, 24);
      v128.store64_lane(dstRow, reluPack8(a4L, a4H), 0, 32);
      v128.store64_lane(dstRow, reluPack8(a5L, a5H), 0, 40);
      v128.store64_lane(dstRow, reluPack8(a6L, a6H), 0, 48);
      v128.store64_lane(dstRow, reluPack8(a7L, a7H), 0, 56);
    } else {
      const skRow: usize = padSkip + (<usize>(oy + 1)) * PAD_STRIDE + 8;
      v128.store64_lane(dstRow, reluSkipPack8(a0L, a0H, skRow + 0), 0, 0);
      v128.store64_lane(dstRow, reluSkipPack8(a1L, a1H, skRow + 8), 0, 8);
      v128.store64_lane(dstRow, reluSkipPack8(a2L, a2H, skRow + 16), 0, 16);
      v128.store64_lane(dstRow, reluSkipPack8(a3L, a3H, skRow + 24), 0, 24);
      v128.store64_lane(dstRow, reluSkipPack8(a4L, a4H, skRow + 32), 0, 32);
      v128.store64_lane(dstRow, reluSkipPack8(a5L, a5H, skRow + 40), 0, 40);
      v128.store64_lane(dstRow, reluSkipPack8(a6L, a6H, skRow + 48), 0, 48);
      v128.store64_lane(dstRow, reluSkipPack8(a7L, a7H, skRow + 56), 0, 56);
    }
  }
}

export function get_input_ptr(): u32 {
  return <u32>INPUT_OFF;
}

export function get_weights_ptr(): u32 {
  return <u32>WEIGHTS_OFF;
}

export function get_result_ptr(): u32 {
  return <u32>RESULT_OFF;
}

export function int8_resnet_infer(numImages: u32): u32 {
  if (numImages > MAX_IMAGES) numImages = MAX_IMAGES;

  store<u32>(RESULT_OFF, 0);
  store<u32>(RESULT_OFF + 4, numImages);
  for (let c: u32 = 0; c < NUM_CLASSES; c++) {
    store<u32>(RESULT_OFF + (<usize>(2 + c) << 2), 0);
  }

  const conv1W: usize = WEIGHTS_OFF + OFF_CONV1_W;
  const conv1B: usize = WEIGHTS_OFF + OFF_CONV1_B;
  const conv2aW: usize = WEIGHTS_OFF + OFF_CONV2A_W;
  const conv2aB: usize = WEIGHTS_OFF + OFF_CONV2A_B;
  const conv2bW: usize = WEIGHTS_OFF + OFF_CONV2B_W;
  const conv2bB: usize = WEIGHTS_OFF + OFF_CONV2B_B;
  const denseW: usize = WEIGHTS_OFF + OFF_DENSE_W;
  const denseB: usize = WEIGHTS_OFF + OFF_DENSE_B;

  zeroPadBuffers();
  repackConv1Weights(conv1W, W1_PACK_OFF);
  repackConv3x3Weights(conv2aW, W2A_PACK_OFF);
  repackConv3x3Weights(conv2bW, W2B_PACK_OFF);

  let digest: u32 = 2166136261;

  for (let img: u32 = 0; img < numImages; img++) {
    const imgPtr: usize = INPUT_OFF + <usize>(img * IMG_BYTES);
    conv1_3x3_s2_pad(imgPtr, W1_PACK_OFF, conv1B, PAD_A_OFF);
    conv3x3_s1_pad(PAD_A_OFF, W2A_PACK_OFF, conv2aB, PAD_B_OFF + PAD_STRIDE, PAD_STRIDE, 8, false, 0);
    conv3x3_s1_pad(PAD_B_OFF, W2B_PACK_OFF, conv2bB, FEAT_C_OFF, 64, 0, true, PAD_A_OFF);

    // Vectorized single-pass Global Average Pool across 64 pixels (8 channels in i16x8).
    let sum0: v128 = i16x8(0, 0, 0, 0, 0, 0, 0, 0);
    let sum1: v128 = i16x8(0, 0, 0, 0, 0, 0, 0, 0);
    for (let p: usize = 0; p < FEAT_BYTES; p += 16) {
      const pair: v128 = v128.load(FEAT_C_OFF + p);
      sum0 = i16x8.add(sum0, i16x8.extend_low_i8x16_s(pair));
      sum1 = i16x8.add(sum1, i16x8.extend_high_i8x16_s(pair));
    }
    const vGap: v128 = i16x8.shr_s(i16x8.add(sum0, sum1), 6);

    let bestClass: u32 = 0;
    let bestLogit: i32 = 0;
    const logitBase: u32 = 12 + MAX_IMAGES + img * NUM_CLASSES;

    for (let oc: u32 = 0; oc < NUM_CLASSES; oc++) {
      const dw: v128 = v128.load8x8_s(denseW + (<usize>oc << 3));
      const d4: v128 = i32x4.dot_i16x8_s(vGap, dw);
      const acc: i32 = ((<i32>load<i8>(denseB + <usize>oc)) << 4) +
        i32x4.extract_lane(d4, 0) + i32x4.extract_lane(d4, 1) +
        i32x4.extract_lane(d4, 2) + i32x4.extract_lane(d4, 3);

      const u: u32 = <u32>acc;
      store<u32>(RESULT_OFF + (<usize>(logitBase + oc) << 2), u);
      digest = (digest ^ (u & 0xFF)) * 16777619;
      digest = (digest ^ ((u >> 8) & 0xFF)) * 16777619;
      digest = (digest ^ ((u >> 16) & 0xFF)) * 16777619;
      digest = (digest ^ ((u >> 24) & 0xFF)) * 16777619;

      if (oc == 0 || acc > bestLogit) {
        bestLogit = acc;
        bestClass = oc;
      }
    }

    store<u32>(RESULT_OFF + (<usize>(12 + img) << 2), bestClass);
    const cntPtr: usize = RESULT_OFF + (<usize>(2 + bestClass) << 2);
    store<u32>(cntPtr, load<u32>(cntPtr) + 1);
    digest = (digest ^ bestClass) * 16777619;
  }

  store<u32>(RESULT_OFF, digest);
  return digest;
}
