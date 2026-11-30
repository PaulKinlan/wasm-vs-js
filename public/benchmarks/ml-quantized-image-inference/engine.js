// Deterministic quantized int8 ResNet-style CNN inference engine (JavaScript + Wasm).
//
// Architecture (pure int8/int32 integer arithmetic, bit-identical across JS/C/C++/Rust/SIMD128):
//   - Input batch: 200 synthetic 16x16x3 int8 images
//   - Conv1: 3 -> 8 channels, 3x3 stride 2, pad 1 -> 8x8x8, int32 accum + bias + >> 8 + ReLU
//   - Residual block:
//       Conv2a: 8 -> 8 channels, 3x3 stride 1, pad 1 -> 8x8x8, int32 accum + bias + >> 8 + ReLU
//       Conv2b: 8 -> 8 channels, 3x3 stride 1, pad 1 -> 8x8x8, int32 accum + bias + >> 8 + skip + ReLU
//   - Global Average Pool: 8x8x8 -> 8 (sum >> 6)
//   - Dense: 8 -> 10 int32 logits -> argmax predicted class (0..9)

export const NUM_IMAGES = 200;
export const IMG_W = 16;
export const IMG_H = 16;
export const IMG_C = 3;
export const IMG_BYTES = IMG_W * IMG_H * IMG_C;
export const FEAT_W = 8;
export const FEAT_H = 8;
export const FEAT_C = 8;
export const FEAT_BYTES = FEAT_W * FEAT_H * FEAT_C;
export const NUM_CLASSES = 10;
export const WEIGHTS_BYTES = 1482;
export const DEFAULT_WASM_URL = "/artifacts/multilang-wasm-benchmark/int8_resnet_infer_c.wasm";

const OFF_CONV1_W = 0;
const OFF_CONV1_B = 216;
const OFF_CONV2A_W = 224;
const OFF_CONV2A_B = 800;
const OFF_CONV2B_W = 808;
const OFF_CONV2B_B = 1384;
const OFF_DENSE_W = 1392;
const OFF_DENSE_B = 1472;

const jsFeatA = new Int8Array(FEAT_BYTES);
const jsFeatB = new Int8Array(FEAT_BYTES);
const jsFeatC = new Int8Array(FEAT_BYTES);
const jsAcc = new Int32Array(FEAT_C);
const jsGap = new Int32Array(FEAT_C);

function xorshift32(s) {
  let x = s >>> 0;
  x = (x ^ (x << 13)) >>> 0;
  x = (x ^ (x >>> 17)) >>> 0;
  x = (x ^ (x << 5)) >>> 0;
  return x >>> 0;
}

/**
 * Generate a deterministic batch of 200 synthetic 16x16x3 int8 images
 * and quantized int8 weights/biases for the compact ResNet-style CNN.
 */
export function generateFixture(numImages = NUM_IMAGES) {
  const count = Math.min(NUM_IMAGES, Math.max(1, numImages | 0));
  const images = new Int8Array(count * IMG_BYTES);
  const weights = new Int8Array(WEIGHTS_BYTES);

  // Deterministic quantized weights in [-64, 63] and biases in [-16, 15].
  let wSeed = 0x5245534e; // "RESN"
  for (let i = 0; i < WEIGHTS_BYTES; i++) {
    wSeed = xorshift32(wSeed);
    const isBias =
      (i >= OFF_CONV1_B && i < OFF_CONV2A_W) ||
      (i >= OFF_CONV2A_B && i < OFF_CONV2B_W) ||
      (i >= OFF_CONV2B_B && i < OFF_DENSE_W) ||
      i >= OFF_DENSE_B;
    if (isBias) {
      weights[i] = ((wSeed >>> 8) & 31) - 16;
    } else {
      weights[i] = ((wSeed >>> 8) & 127) - 64;
    }
  }
  // Balance each dense-layer class row to near-zero mean so argmax spans all 10 classes.
  for (let oc = 0; oc < NUM_CLASSES; oc++) {
    let sum = 0;
    const row = OFF_DENSE_W + oc * FEAT_C;
    for (let ic = 0; ic < FEAT_C; ic++) sum += weights[row + ic];
    const mean = Math.round(sum / FEAT_C);
    for (let ic = 0; ic < FEAT_C; ic++) {
      weights[row + ic] = Math.max(-64, Math.min(63, weights[row + ic] - mean));
    }
  }

  // Deterministic batch of 200 16x16x3 synthetic images with distinct spatial motifs + noise.
  let iSeed = 0x494d4738; // "IMG8"
  for (let img = 0; img < count; img++) {
    const base = img * IMG_BYTES;
    const motif = img % NUM_CLASSES;
    const freqX = 1 + (motif % 4);
    const freqY = 1 + ((motif >> 1) % 4);
    const chBias0 = ((motif * 23) % 90) - 45;
    const chBias1 = ((motif * 37) % 90) - 45;
    const chBias2 = ((motif * 53) % 90) - 45;

    for (let y = 0; y < IMG_H; y++) {
      for (let x = 0; x < IMG_W; x++) {
        iSeed = xorshift32(iSeed);
        const n0 = ((iSeed & 63) - 32);
        const n1 = (((iSeed >>> 6) & 63) - 32);
        const n2 = (((iSeed >>> 12) & 63) - 32);
        const pat = (((x * freqX + y * freqY + motif * 3) & 15) - 8) * 9;
        const p = base + (y * IMG_W + x) * IMG_C;

        const r = Math.max(-128, Math.min(127, pat + chBias0 + n0));
        const g = Math.max(-128, Math.min(127, -pat + chBias1 + n1));
        const b = Math.max(-128, Math.min(127, ((x - y) * 5) + chBias2 + n2));
        images[p] = r;
        images[p + 1] = g;
        images[p + 2] = b;
      }
    }
  }

  return { images, weights, numImages: count };
}

function clampReluI8(x) {
  if (x <= 0) return 0;
  if (x >= 127) return 127;
  return x;
}

function conv1Js(images, imgBase, weights, out) {
  for (let oy = 0; oy < FEAT_H; oy++) {
    for (let ox = 0; ox < FEAT_W; ox++) {
      for (let oc = 0; oc < FEAT_C; oc++) {
        jsAcc[oc] = weights[OFF_CONV1_B + oc] << 4;
      }
      for (let ky = 0; ky < 3; ky++) {
        const iy = oy * 2 + ky - 1;
        if (iy < 0 || iy >= IMG_H) continue;
        for (let kx = 0; kx < 3; kx++) {
          const ix = ox * 2 + kx - 1;
          if (ix < 0 || ix >= IMG_W) continue;
          const pxBase = imgBase + (iy * IMG_W + ix) * IMG_C;
          const wkBase = OFF_CONV1_W + ((ky * 3 + kx) * IMG_C) * FEAT_C;
          for (let ic = 0; ic < IMG_C; ic++) {
            const v = images[pxBase + ic];
            const wRow = wkBase + ic * FEAT_C;
            for (let oc = 0; oc < FEAT_C; oc++) {
              jsAcc[oc] = (jsAcc[oc] + Math.imul(v, weights[wRow + oc])) | 0;
            }
          }
        }
      }
      const dstBase = (oy * FEAT_W + ox) * FEAT_C;
      for (let oc = 0; oc < FEAT_C; oc++) {
        out[dstBase + oc] = clampReluI8(jsAcc[oc] >> 8);
      }
    }
  }
}

function conv3x3ReluJs(src, weights, wOff, bOff, out) {
  for (let oy = 0; oy < FEAT_H; oy++) {
    for (let ox = 0; ox < FEAT_W; ox++) {
      for (let oc = 0; oc < FEAT_C; oc++) {
        jsAcc[oc] = weights[bOff + oc] << 4;
      }
      for (let ky = 0; ky < 3; ky++) {
        const iy = oy + ky - 1;
        if (iy < 0 || iy >= FEAT_H) continue;
        for (let kx = 0; kx < 3; kx++) {
          const ix = ox + kx - 1;
          if (ix < 0 || ix >= FEAT_W) continue;
          const pxBase = (iy * FEAT_W + ix) * FEAT_C;
          const wkBase = wOff + ((ky * 3 + kx) * FEAT_C) * FEAT_C;
          for (let ic = 0; ic < FEAT_C; ic++) {
            const v = src[pxBase + ic];
            const wRow = wkBase + ic * FEAT_C;
            for (let oc = 0; oc < FEAT_C; oc++) {
              jsAcc[oc] = (jsAcc[oc] + Math.imul(v, weights[wRow + oc])) | 0;
            }
          }
        }
      }
      const dstBase = (oy * FEAT_W + ox) * FEAT_C;
      for (let oc = 0; oc < FEAT_C; oc++) {
        out[dstBase + oc] = clampReluI8(jsAcc[oc] >> 8);
      }
    }
  }
}

function conv3x3SkipReluJs(src, skip, weights, wOff, bOff, out) {
  for (let oy = 0; oy < FEAT_H; oy++) {
    for (let ox = 0; ox < FEAT_W; ox++) {
      for (let oc = 0; oc < FEAT_C; oc++) {
        jsAcc[oc] = weights[bOff + oc] << 4;
      }
      for (let ky = 0; ky < 3; ky++) {
        const iy = oy + ky - 1;
        if (iy < 0 || iy >= FEAT_H) continue;
        for (let kx = 0; kx < 3; kx++) {
          const ix = ox + kx - 1;
          if (ix < 0 || ix >= FEAT_W) continue;
          const pxBase = (iy * FEAT_W + ix) * FEAT_C;
          const wkBase = wOff + ((ky * 3 + kx) * FEAT_C) * FEAT_C;
          for (let ic = 0; ic < FEAT_C; ic++) {
            const v = src[pxBase + ic];
            const wRow = wkBase + ic * FEAT_C;
            for (let oc = 0; oc < FEAT_C; oc++) {
              jsAcc[oc] = (jsAcc[oc] + Math.imul(v, weights[wRow + oc])) | 0;
            }
          }
        }
      }
      const dstBase = (oy * FEAT_W + ox) * FEAT_C;
      for (let oc = 0; oc < FEAT_C; oc++) {
        out[dstBase + oc] = clampReluI8((jsAcc[oc] >> 8) + skip[dstBase + oc]);
      }
    }
  }
}

/**
 * Run quantized int8 ResNet-style CNN inference over the image batch in JavaScript.
 */
export function runJs(fixture) {
  const { images, weights } = fixture;
  const numImages = Math.min(NUM_IMAGES, fixture.numImages ?? NUM_IMAGES);
  const classCounts = new Uint32Array(NUM_CLASSES);
  const predictions = new Uint32Array(numImages);
  const logits = new Int32Array(numImages * NUM_CLASSES);

  let digest = 2166136261 >>> 0;

  for (let img = 0; img < numImages; img++) {
    const imgBase = img * IMG_BYTES;
    conv1Js(images, imgBase, weights, jsFeatA);
    conv3x3ReluJs(jsFeatA, weights, OFF_CONV2A_W, OFF_CONV2A_B, jsFeatB);
    conv3x3SkipReluJs(jsFeatB, jsFeatA, weights, OFF_CONV2B_W, OFF_CONV2B_B, jsFeatC);

    for (let c = 0; c < FEAT_C; c++) {
      let sum = 0;
      for (let p = 0; p < FEAT_W * FEAT_H; p++) {
        sum = (sum + jsFeatC[p * FEAT_C + c]) | 0;
      }
      jsGap[c] = sum >> 6;
    }

    let bestClass = 0;
    let bestLogit = 0;
    const logitBase = img * NUM_CLASSES;

    for (let oc = 0; oc < NUM_CLASSES; oc++) {
      let acc = weights[OFF_DENSE_B + oc] << 4;
      const dwBase = OFF_DENSE_W + oc * FEAT_C;
      for (let ic = 0; ic < FEAT_C; ic++) {
        acc = (acc + Math.imul(jsGap[ic], weights[dwBase + ic])) | 0;
      }
      logits[logitBase + oc] = acc;
      const u = acc >>> 0;
      digest = Math.imul((digest ^ (u & 0xff)) >>> 0, 16777619) >>> 0;
      digest = Math.imul((digest ^ ((u >>> 8) & 0xff)) >>> 0, 16777619) >>> 0;
      digest = Math.imul((digest ^ ((u >>> 16) & 0xff)) >>> 0, 16777619) >>> 0;
      digest = Math.imul((digest ^ ((u >>> 24) & 0xff)) >>> 0, 16777619) >>> 0;

      if (oc === 0 || acc > bestLogit) {
        bestLogit = acc;
        bestClass = oc;
      }
    }

    predictions[img] = bestClass;
    classCounts[bestClass]++;
    digest = Math.imul((digest ^ bestClass) >>> 0, 16777619) >>> 0;
  }

  return {
    digest: `0x${(digest >>> 0).toString(16).padStart(8, "0")}`,
    digestU32: digest >>> 0,
    numImages,
    classCounts,
    predictions,
    logits,
  };
}

/**
 * Instantiate the compiled Wasm kernel from bytes, an ArrayBuffer, or a URL.
 */
export async function instantiateWasm(wasmBytesOrUrl = DEFAULT_WASM_URL) {
  let bytes;
  if (wasmBytesOrUrl instanceof Uint8Array) {
    bytes = wasmBytesOrUrl;
  } else if (wasmBytesOrUrl instanceof ArrayBuffer) {
    bytes = new Uint8Array(wasmBytesOrUrl);
  } else if (ArrayBuffer.isView(wasmBytesOrUrl)) {
    bytes = new Uint8Array(
      wasmBytesOrUrl.buffer,
      wasmBytesOrUrl.byteOffset,
      wasmBytesOrUrl.byteLength,
    );
  } else {
    const url = typeof wasmBytesOrUrl === "string" || wasmBytesOrUrl instanceof URL
      ? wasmBytesOrUrl
      : DEFAULT_WASM_URL;
    const response = await fetch(url, { cache: "no-store" });
    if (!response.ok) {
      throw new Error(`Failed to fetch Wasm module (${response.status}): ${url}`);
    }
    bytes = new Uint8Array(await response.arrayBuffer());
  }
  const { instance } = await WebAssembly.instantiate(bytes, {});
  return instance;
}

/**
 * Run quantized int8 ResNet-style CNN inference over the image batch in WebAssembly.
 */
export function runWasm(fixture, instance) {
  const { memory, get_input_ptr, get_weights_ptr, get_result_ptr, int8_resnet_infer } =
    instance.exports;
  const numImages = Math.min(NUM_IMAGES, fixture.numImages ?? NUM_IMAGES);
  const inPtr = get_input_ptr() >>> 0;
  const wPtr = get_weights_ptr() >>> 0;

  new Int8Array(memory.buffer, inPtr, numImages * IMG_BYTES).set(
    fixture.images.subarray(0, numImages * IMG_BYTES),
  );
  new Int8Array(memory.buffer, wPtr, WEIGHTS_BYTES).set(fixture.weights);

  const digestU32 = int8_resnet_infer(numImages) >>> 0;
  const resPtr = get_result_ptr() >>> 0;
  const resU32 = new Uint32Array(memory.buffer, resPtr, 12 + NUM_IMAGES + NUM_IMAGES * NUM_CLASSES);
  const resI32 = new Int32Array(memory.buffer, resPtr, 12 + NUM_IMAGES + NUM_IMAGES * NUM_CLASSES);

  if ((resU32[0] >>> 0) !== digestU32 || (resU32[1] >>> 0) !== numImages) {
    throw new Error("ResNet Wasm result header mismatch");
  }

  const classCounts = new Uint32Array(resU32.subarray(2, 12));
  const predictions = new Uint32Array(resU32.subarray(12, 12 + numImages));
  const logits = new Int32Array(
    resI32.subarray(12 + NUM_IMAGES, 12 + NUM_IMAGES + numImages * NUM_CLASSES),
  );

  return {
    digest: `0x${digestU32.toString(16).padStart(8, "0")}`,
    digestU32,
    numImages,
    classCounts,
    predictions,
    logits,
  };
}
