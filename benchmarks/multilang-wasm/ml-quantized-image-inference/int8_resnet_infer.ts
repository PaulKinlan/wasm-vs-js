// AssemblyScript Track A kernel for ml.quantized-image-inference.v1.
// Bit-identical mirror of int8_resnet_infer.c using fixed linear-memory buffers.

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

// Fixed linear-memory layout starting at 64 KiB (16-byte aligned, no heap).
const INPUT_OFF: usize = 65536;
const WEIGHTS_OFF: usize = INPUT_OFF + <usize>MAX_INPUT; // 219136
const FEAT_A_OFF: usize = WEIGHTS_OFF + <usize>WEIGHTS_BUF_SIZE; // 220672
const FEAT_B_OFF: usize = FEAT_A_OFF + <usize>FEAT_BYTES; // 221184
const FEAT_C_OFF: usize = FEAT_B_OFF + <usize>FEAT_BYTES; // 221696
const RESULT_OFF: usize = FEAT_C_OFF + <usize>FEAT_BYTES; // 222208
// Total end = 222208 + 8848 = 231056 bytes -> 4 Wasm pages (262144 bytes).

@inline
function clampReluI8(x: i32): i8 {
  if (x <= 0) return 0;
  if (x >= 127) return 127;
  return <i8>x;
}

function conv1_3x3_s2(img: usize, w: usize, b: usize, out: usize): void {
  const b0: i32 = (<i32>load<i8>(b + 0)) << 4;
  const b1: i32 = (<i32>load<i8>(b + 1)) << 4;
  const b2: i32 = (<i32>load<i8>(b + 2)) << 4;
  const b3: i32 = (<i32>load<i8>(b + 3)) << 4;
  const b4: i32 = (<i32>load<i8>(b + 4)) << 4;
  const b5: i32 = (<i32>load<i8>(b + 5)) << 4;
  const b6: i32 = (<i32>load<i8>(b + 6)) << 4;
  const b7: i32 = (<i32>load<i8>(b + 7)) << 4;

  for (let oy: u32 = 0; oy < FEAT_H; oy++) {
    for (let ox: u32 = 0; ox < FEAT_W; ox++) {
      let a0: i32 = b0;
      let a1: i32 = b1;
      let a2: i32 = b2;
      let a3: i32 = b3;
      let a4: i32 = b4;
      let a5: i32 = b5;
      let a6: i32 = b6;
      let a7: i32 = b7;

      for (let ky: u32 = 0; ky < 3; ky++) {
        const iy: i32 = <i32>(oy * 2 + ky) - 1;
        if (<u32>iy >= IMG_H) continue;
        const iyRow: u32 = <u32>iy * IMG_W;
        for (let kx: u32 = 0; kx < 3; kx++) {
          const ix: i32 = <i32>(ox * 2 + kx) - 1;
          if (<u32>ix >= IMG_W) continue;
          const px: usize = img + <usize>((iyRow + <u32>ix) * IMG_C);
          const wk: usize = w + <usize>(((ky * 3 + kx) * IMG_C) * FEAT_C);
          for (let ic: u32 = 0; ic < IMG_C; ic++) {
            const v: i32 = <i32>load<i8>(px + <usize>ic);
            const wRow: usize = wk + <usize>(ic * FEAT_C);
            a0 += v * <i32>load<i8>(wRow + 0);
            a1 += v * <i32>load<i8>(wRow + 1);
            a2 += v * <i32>load<i8>(wRow + 2);
            a3 += v * <i32>load<i8>(wRow + 3);
            a4 += v * <i32>load<i8>(wRow + 4);
            a5 += v * <i32>load<i8>(wRow + 5);
            a6 += v * <i32>load<i8>(wRow + 6);
            a7 += v * <i32>load<i8>(wRow + 7);
          }
        }
      }

      const dst: usize = out + <usize>((oy * FEAT_W + ox) * FEAT_C);
      store<i8>(dst + 0, clampReluI8(a0 >> 8));
      store<i8>(dst + 1, clampReluI8(a1 >> 8));
      store<i8>(dst + 2, clampReluI8(a2 >> 8));
      store<i8>(dst + 3, clampReluI8(a3 >> 8));
      store<i8>(dst + 4, clampReluI8(a4 >> 8));
      store<i8>(dst + 5, clampReluI8(a5 >> 8));
      store<i8>(dst + 6, clampReluI8(a6 >> 8));
      store<i8>(dst + 7, clampReluI8(a7 >> 8));
    }
  }
}

function conv_3x3_s1_relu(src: usize, w: usize, b: usize, out: usize): void {
  const b0: i32 = (<i32>load<i8>(b + 0)) << 4;
  const b1: i32 = (<i32>load<i8>(b + 1)) << 4;
  const b2: i32 = (<i32>load<i8>(b + 2)) << 4;
  const b3: i32 = (<i32>load<i8>(b + 3)) << 4;
  const b4: i32 = (<i32>load<i8>(b + 4)) << 4;
  const b5: i32 = (<i32>load<i8>(b + 5)) << 4;
  const b6: i32 = (<i32>load<i8>(b + 6)) << 4;
  const b7: i32 = (<i32>load<i8>(b + 7)) << 4;

  for (let oy: u32 = 0; oy < FEAT_H; oy++) {
    for (let ox: u32 = 0; ox < FEAT_W; ox++) {
      let a0: i32 = b0;
      let a1: i32 = b1;
      let a2: i32 = b2;
      let a3: i32 = b3;
      let a4: i32 = b4;
      let a5: i32 = b5;
      let a6: i32 = b6;
      let a7: i32 = b7;

      for (let ky: u32 = 0; ky < 3; ky++) {
        const iy: i32 = <i32>(oy + ky) - 1;
        if (<u32>iy >= FEAT_H) continue;
        const iyRow: u32 = <u32>iy * FEAT_W;
        for (let kx: u32 = 0; kx < 3; kx++) {
          const ix: i32 = <i32>(ox + kx) - 1;
          if (<u32>ix >= FEAT_W) continue;
          const px: usize = src + <usize>((iyRow + <u32>ix) * FEAT_C);
          const wk: usize = w + <usize>(((ky * 3 + kx) * FEAT_C) * FEAT_C);
          for (let ic: u32 = 0; ic < FEAT_C; ic++) {
            const v: i32 = <i32>load<i8>(px + <usize>ic);
            const wRow: usize = wk + <usize>(ic * FEAT_C);
            a0 += v * <i32>load<i8>(wRow + 0);
            a1 += v * <i32>load<i8>(wRow + 1);
            a2 += v * <i32>load<i8>(wRow + 2);
            a3 += v * <i32>load<i8>(wRow + 3);
            a4 += v * <i32>load<i8>(wRow + 4);
            a5 += v * <i32>load<i8>(wRow + 5);
            a6 += v * <i32>load<i8>(wRow + 6);
            a7 += v * <i32>load<i8>(wRow + 7);
          }
        }
      }

      const dst: usize = out + <usize>((oy * FEAT_W + ox) * FEAT_C);
      store<i8>(dst + 0, clampReluI8(a0 >> 8));
      store<i8>(dst + 1, clampReluI8(a1 >> 8));
      store<i8>(dst + 2, clampReluI8(a2 >> 8));
      store<i8>(dst + 3, clampReluI8(a3 >> 8));
      store<i8>(dst + 4, clampReluI8(a4 >> 8));
      store<i8>(dst + 5, clampReluI8(a5 >> 8));
      store<i8>(dst + 6, clampReluI8(a6 >> 8));
      store<i8>(dst + 7, clampReluI8(a7 >> 8));
    }
  }
}

function conv_3x3_s1_skip_relu(src: usize, skip: usize, w: usize, b: usize, out: usize): void {
  const b0: i32 = (<i32>load<i8>(b + 0)) << 4;
  const b1: i32 = (<i32>load<i8>(b + 1)) << 4;
  const b2: i32 = (<i32>load<i8>(b + 2)) << 4;
  const b3: i32 = (<i32>load<i8>(b + 3)) << 4;
  const b4: i32 = (<i32>load<i8>(b + 4)) << 4;
  const b5: i32 = (<i32>load<i8>(b + 5)) << 4;
  const b6: i32 = (<i32>load<i8>(b + 6)) << 4;
  const b7: i32 = (<i32>load<i8>(b + 7)) << 4;

  for (let oy: u32 = 0; oy < FEAT_H; oy++) {
    for (let ox: u32 = 0; ox < FEAT_W; ox++) {
      let a0: i32 = b0;
      let a1: i32 = b1;
      let a2: i32 = b2;
      let a3: i32 = b3;
      let a4: i32 = b4;
      let a5: i32 = b5;
      let a6: i32 = b6;
      let a7: i32 = b7;

      for (let ky: u32 = 0; ky < 3; ky++) {
        const iy: i32 = <i32>(oy + ky) - 1;
        if (<u32>iy >= FEAT_H) continue;
        const iyRow: u32 = <u32>iy * FEAT_W;
        for (let kx: u32 = 0; kx < 3; kx++) {
          const ix: i32 = <i32>(ox + kx) - 1;
          if (<u32>ix >= FEAT_W) continue;
          const px: usize = src + <usize>((iyRow + <u32>ix) * FEAT_C);
          const wk: usize = w + <usize>(((ky * 3 + kx) * FEAT_C) * FEAT_C);
          for (let ic: u32 = 0; ic < FEAT_C; ic++) {
            const v: i32 = <i32>load<i8>(px + <usize>ic);
            const wRow: usize = wk + <usize>(ic * FEAT_C);
            a0 += v * <i32>load<i8>(wRow + 0);
            a1 += v * <i32>load<i8>(wRow + 1);
            a2 += v * <i32>load<i8>(wRow + 2);
            a3 += v * <i32>load<i8>(wRow + 3);
            a4 += v * <i32>load<i8>(wRow + 4);
            a5 += v * <i32>load<i8>(wRow + 5);
            a6 += v * <i32>load<i8>(wRow + 6);
            a7 += v * <i32>load<i8>(wRow + 7);
          }
        }
      }

      const pos: usize = <usize>((oy * FEAT_W + ox) * FEAT_C);
      const dst: usize = out + pos;
      const sk: usize = skip + pos;
      store<i8>(dst + 0, clampReluI8((a0 >> 8) + <i32>load<i8>(sk + 0)));
      store<i8>(dst + 1, clampReluI8((a1 >> 8) + <i32>load<i8>(sk + 1)));
      store<i8>(dst + 2, clampReluI8((a2 >> 8) + <i32>load<i8>(sk + 2)));
      store<i8>(dst + 3, clampReluI8((a3 >> 8) + <i32>load<i8>(sk + 3)));
      store<i8>(dst + 4, clampReluI8((a4 >> 8) + <i32>load<i8>(sk + 4)));
      store<i8>(dst + 5, clampReluI8((a5 >> 8) + <i32>load<i8>(sk + 5)));
      store<i8>(dst + 6, clampReluI8((a6 >> 8) + <i32>load<i8>(sk + 6)));
      store<i8>(dst + 7, clampReluI8((a7 >> 8) + <i32>load<i8>(sk + 7)));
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

  let digest: u32 = 2166136261;

  for (let img: u32 = 0; img < numImages; img++) {
    const imgPtr: usize = INPUT_OFF + <usize>(img * IMG_BYTES);
    conv1_3x3_s2(imgPtr, conv1W, conv1B, FEAT_A_OFF);
    conv_3x3_s1_relu(FEAT_A_OFF, conv2aW, conv2aB, FEAT_B_OFF);
    conv_3x3_s1_skip_relu(FEAT_B_OFF, FEAT_A_OFF, conv2bW, conv2bB, FEAT_C_OFF);

    let g0: i32 = 0;
    let g1: i32 = 0;
    let g2: i32 = 0;
    let g3: i32 = 0;
    let g4: i32 = 0;
    let g5: i32 = 0;
    let g6: i32 = 0;
    let g7: i32 = 0;
    for (let p: u32 = 0; p < FEAT_W * FEAT_H; p++) {
      const base: usize = FEAT_C_OFF + <usize>(p * FEAT_C);
      g0 += <i32>load<i8>(base + 0);
      g1 += <i32>load<i8>(base + 1);
      g2 += <i32>load<i8>(base + 2);
      g3 += <i32>load<i8>(base + 3);
      g4 += <i32>load<i8>(base + 4);
      g5 += <i32>load<i8>(base + 5);
      g6 += <i32>load<i8>(base + 6);
      g7 += <i32>load<i8>(base + 7);
    }
    g0 >>= 6;
    g1 >>= 6;
    g2 >>= 6;
    g3 >>= 6;
    g4 >>= 6;
    g5 >>= 6;
    g6 >>= 6;
    g7 >>= 6;

    let bestClass: u32 = 0;
    let bestLogit: i32 = 0;
    const logitBase: u32 = 12 + MAX_IMAGES + img * NUM_CLASSES;

    for (let oc: u32 = 0; oc < NUM_CLASSES; oc++) {
      const dw: usize = denseW + <usize>(oc * FEAT_C);
      const acc: i32 =
        ((<i32>load<i8>(denseB + <usize>oc)) << 4) +
        g0 * <i32>load<i8>(dw + 0) +
        g1 * <i32>load<i8>(dw + 1) +
        g2 * <i32>load<i8>(dw + 2) +
        g3 * <i32>load<i8>(dw + 3) +
        g4 * <i32>load<i8>(dw + 4) +
        g5 * <i32>load<i8>(dw + 5) +
        g6 * <i32>load<i8>(dw + 6) +
        g7 * <i32>load<i8>(dw + 7);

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
