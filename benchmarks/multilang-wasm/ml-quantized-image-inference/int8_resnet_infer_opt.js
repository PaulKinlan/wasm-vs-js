// Track B JavaScript optimization for ml.quantized-image-inference.v1:
// 1. Replaces inner-loop Int32Array jsAcc[0..7] memory traffic with 8 scalar
//    Int32 register accumulators (a0..a7) across Conv1, Conv2a, and Conv2b.
// 2. Transposes Conv2a/Conv2b weights once per batch into contiguous [ky][kx][oc][ic]
//    layout (1,152 bytes) so every 8-channel dot product streams sequential bytes.
// 3. Hoists ky/kx spatial padding bounds outside the kernel loops and runs
//    branchless fully unrolled ic = 0..7 x oc = 0..7 inner loops (eliminating
//    branch mispredictions across the 200-image batch).
// 4. Fuses Global Average Pool across all 8 channels in a single 64-pixel pass,
//    unrolls the 8-input Dense dot product, uses signed | 0 FNV-1a hashing, and
//    reuses pre-allocated workspace TypedArrays.
// Equivalence class: bit-identical across all 200 images, classCounts,
// predictions, logits, and exact digest 0x41786798.

const NUM_IMAGES = 200;
const IMG_W = 16;
const IMG_H = 16;
const IMG_C = 3;
const IMG_BYTES = IMG_W * IMG_H * IMG_C;
const FEAT_W = 8;
const FEAT_H = 8;
const FEAT_C = 8;
const FEAT_BYTES = FEAT_W * FEAT_H * FEAT_C;
const NUM_CLASSES = 10;

const OFF_CONV1_W = 0;
const OFF_CONV1_B = 216;
const OFF_CONV2A_W = 224;
const OFF_CONV2A_B = 800;
const OFF_CONV2B_W = 808;
const OFF_CONV2B_B = 1384;
const OFF_DENSE_W = 1392;
const OFF_DENSE_B = 1472;

export function createResnetOptWorkspace(maxImages = NUM_IMAGES) {
  return {
    maxImages,
    featA: new Int8Array(FEAT_BYTES),
    featB: new Int8Array(FEAT_BYTES),
    featC: new Int8Array(FEAT_BYTES),
    w2aT: new Int8Array(576),
    w2bT: new Int8Array(576),
    classCounts: new Uint32Array(NUM_CLASSES),
    predictions: new Uint32Array(maxImages),
    logits: new Int32Array(maxImages * NUM_CLASSES),
  };
}

let defaultWs = null;

function transposeConv3x3Weights(weights, srcOff, dst) {
  for (let k = 0; k < 9; k++) {
    const sBase = srcOff + (k << 6);
    const dBase = k << 6;
    for (let oc = 0; oc < 8; oc++) {
      const dRow = dBase + (oc << 3);
      for (let ic = 0; ic < 8; ic++) {
        dst[dRow + ic] = weights[sBase + (ic << 3) + oc];
      }
    }
  }
}

function conv1Opt(images, imgBase, weights, out) {
  const b0 = weights[OFF_CONV1_B] << 4;
  const b1 = weights[OFF_CONV1_B + 1] << 4;
  const b2 = weights[OFF_CONV1_B + 2] << 4;
  const b3 = weights[OFF_CONV1_B + 3] << 4;
  const b4 = weights[OFF_CONV1_B + 4] << 4;
  const b5 = weights[OFF_CONV1_B + 5] << 4;
  const b6 = weights[OFF_CONV1_B + 6] << 4;
  const b7 = weights[OFF_CONV1_B + 7] << 4;

  for (let oy = 0; oy < FEAT_H; oy++) {
    const kyStart = oy === 0 ? 1 : 0;
    const dstRow = oy << 6;
    for (let ox = 0; ox < FEAT_W; ox++) {
      const kxStart = ox === 0 ? 1 : 0;
      let a0 = b0, a1 = b1, a2 = b2, a3 = b3;
      let a4 = b4, a5 = b5, a6 = b6, a7 = b7;

      for (let ky = kyStart; ky < 3; ky++) {
        const iyRow = imgBase + ((oy << 1) + ky - 1) * 48;
        const wKy = OFF_CONV1_W + ky * 72;
        for (let kx = kxStart; kx < 3; kx++) {
          const px = iyRow + ((ox << 1) + kx - 1) * 3;
          const w = wKy + kx * 24;

          const v0 = images[px];
          const v1 = images[px + 1];
          const v2 = images[px + 2];

          a0 = (a0 + v0 * weights[w] + v1 * weights[w + 8] + v2 * weights[w + 16]) | 0;
          a1 = (a1 + v0 * weights[w + 1] + v1 * weights[w + 9] + v2 * weights[w + 17]) | 0;
          a2 = (a2 + v0 * weights[w + 2] + v1 * weights[w + 10] + v2 * weights[w + 18]) | 0;
          a3 = (a3 + v0 * weights[w + 3] + v1 * weights[w + 11] + v2 * weights[w + 19]) | 0;
          a4 = (a4 + v0 * weights[w + 4] + v1 * weights[w + 12] + v2 * weights[w + 20]) | 0;
          a5 = (a5 + v0 * weights[w + 5] + v1 * weights[w + 13] + v2 * weights[w + 21]) | 0;
          a6 = (a6 + v0 * weights[w + 6] + v1 * weights[w + 14] + v2 * weights[w + 22]) | 0;
          a7 = (a7 + v0 * weights[w + 7] + v1 * weights[w + 15] + v2 * weights[w + 23]) | 0;
        }
      }

      const dst = dstRow + (ox << 3);
      let q;
      q = a0 >> 8; out[dst] = q <= 0 ? 0 : q >= 127 ? 127 : q;
      q = a1 >> 8; out[dst + 1] = q <= 0 ? 0 : q >= 127 ? 127 : q;
      q = a2 >> 8; out[dst + 2] = q <= 0 ? 0 : q >= 127 ? 127 : q;
      q = a3 >> 8; out[dst + 3] = q <= 0 ? 0 : q >= 127 ? 127 : q;
      q = a4 >> 8; out[dst + 4] = q <= 0 ? 0 : q >= 127 ? 127 : q;
      q = a5 >> 8; out[dst + 5] = q <= 0 ? 0 : q >= 127 ? 127 : q;
      q = a6 >> 8; out[dst + 6] = q <= 0 ? 0 : q >= 127 ? 127 : q;
      q = a7 >> 8; out[dst + 7] = q <= 0 ? 0 : q >= 127 ? 127 : q;
    }
  }
}

function conv3x3ReluOpt(src, wT, weights, bOff, out) {
  const b0 = weights[bOff] << 4;
  const b1 = weights[bOff + 1] << 4;
  const b2 = weights[bOff + 2] << 4;
  const b3 = weights[bOff + 3] << 4;
  const b4 = weights[bOff + 4] << 4;
  const b5 = weights[bOff + 5] << 4;
  const b6 = weights[bOff + 6] << 4;
  const b7 = weights[bOff + 7] << 4;

  for (let oy = 0; oy < FEAT_H; oy++) {
    const kyStart = oy === 0 ? 1 : 0;
    const kyEnd = oy === 7 ? 2 : 3;
    const dstRow = oy << 6;
    for (let ox = 0; ox < FEAT_W; ox++) {
      const kxStart = ox === 0 ? 1 : 0;
      const kxEnd = ox === 7 ? 2 : 3;
      let a0 = b0, a1 = b1, a2 = b2, a3 = b3;
      let a4 = b4, a5 = b5, a6 = b6, a7 = b7;

      for (let ky = kyStart; ky < kyEnd; ky++) {
        const iyRow = (oy + ky - 1) << 6;
        const wKy = ky * 192;
        for (let kx = kxStart; kx < kxEnd; kx++) {
          const px = iyRow + ((ox + kx - 1) << 3);
          const w = wKy + (kx << 6);

          const v0 = src[px], v1 = src[px + 1], v2 = src[px + 2], v3 = src[px + 3];
          const v4 = src[px + 4], v5 = src[px + 5], v6 = src[px + 6], v7 = src[px + 7];

          a0 = (a0 + v0 * wT[w] + v1 * wT[w + 1] + v2 * wT[w + 2] + v3 * wT[w + 3] + v4 * wT[w + 4] + v5 * wT[w + 5] + v6 * wT[w + 6] + v7 * wT[w + 7]) | 0;
          a1 = (a1 + v0 * wT[w + 8] + v1 * wT[w + 9] + v2 * wT[w + 10] + v3 * wT[w + 11] + v4 * wT[w + 12] + v5 * wT[w + 13] + v6 * wT[w + 14] + v7 * wT[w + 15]) | 0;
          a2 = (a2 + v0 * wT[w + 16] + v1 * wT[w + 17] + v2 * wT[w + 18] + v3 * wT[w + 19] + v4 * wT[w + 20] + v5 * wT[w + 21] + v6 * wT[w + 22] + v7 * wT[w + 23]) | 0;
          a3 = (a3 + v0 * wT[w + 24] + v1 * wT[w + 25] + v2 * wT[w + 26] + v3 * wT[w + 27] + v4 * wT[w + 28] + v5 * wT[w + 29] + v6 * wT[w + 30] + v7 * wT[w + 31]) | 0;
          a4 = (a4 + v0 * wT[w + 32] + v1 * wT[w + 33] + v2 * wT[w + 34] + v3 * wT[w + 35] + v4 * wT[w + 36] + v5 * wT[w + 37] + v6 * wT[w + 38] + v7 * wT[w + 39]) | 0;
          a5 = (a5 + v0 * wT[w + 40] + v1 * wT[w + 41] + v2 * wT[w + 42] + v3 * wT[w + 43] + v4 * wT[w + 44] + v5 * wT[w + 45] + v6 * wT[w + 46] + v7 * wT[w + 47]) | 0;
          a6 = (a6 + v0 * wT[w + 48] + v1 * wT[w + 49] + v2 * wT[w + 50] + v3 * wT[w + 51] + v4 * wT[w + 52] + v5 * wT[w + 53] + v6 * wT[w + 54] + v7 * wT[w + 55]) | 0;
          a7 = (a7 + v0 * wT[w + 56] + v1 * wT[w + 57] + v2 * wT[w + 58] + v3 * wT[w + 59] + v4 * wT[w + 60] + v5 * wT[w + 61] + v6 * wT[w + 62] + v7 * wT[w + 63]) | 0;
        }
      }

      const dst = dstRow + (ox << 3);
      let q;
      q = a0 >> 8; out[dst] = q <= 0 ? 0 : q >= 127 ? 127 : q;
      q = a1 >> 8; out[dst + 1] = q <= 0 ? 0 : q >= 127 ? 127 : q;
      q = a2 >> 8; out[dst + 2] = q <= 0 ? 0 : q >= 127 ? 127 : q;
      q = a3 >> 8; out[dst + 3] = q <= 0 ? 0 : q >= 127 ? 127 : q;
      q = a4 >> 8; out[dst + 4] = q <= 0 ? 0 : q >= 127 ? 127 : q;
      q = a5 >> 8; out[dst + 5] = q <= 0 ? 0 : q >= 127 ? 127 : q;
      q = a6 >> 8; out[dst + 6] = q <= 0 ? 0 : q >= 127 ? 127 : q;
      q = a7 >> 8; out[dst + 7] = q <= 0 ? 0 : q >= 127 ? 127 : q;
    }
  }
}

function conv3x3SkipReluOpt(src, skip, wT, weights, bOff, out) {
  const b0 = weights[bOff] << 4;
  const b1 = weights[bOff + 1] << 4;
  const b2 = weights[bOff + 2] << 4;
  const b3 = weights[bOff + 3] << 4;
  const b4 = weights[bOff + 4] << 4;
  const b5 = weights[bOff + 5] << 4;
  const b6 = weights[bOff + 6] << 4;
  const b7 = weights[bOff + 7] << 4;

  for (let oy = 0; oy < FEAT_H; oy++) {
    const kyStart = oy === 0 ? 1 : 0;
    const kyEnd = oy === 7 ? 2 : 3;
    const dstRow = oy << 6;
    for (let ox = 0; ox < FEAT_W; ox++) {
      const kxStart = ox === 0 ? 1 : 0;
      const kxEnd = ox === 7 ? 2 : 3;
      let a0 = b0, a1 = b1, a2 = b2, a3 = b3;
      let a4 = b4, a5 = b5, a6 = b6, a7 = b7;

      for (let ky = kyStart; ky < kyEnd; ky++) {
        const iyRow = (oy + ky - 1) << 6;
        const wKy = ky * 192;
        for (let kx = kxStart; kx < kxEnd; kx++) {
          const px = iyRow + ((ox + kx - 1) << 3);
          const w = wKy + (kx << 6);

          const v0 = src[px], v1 = src[px + 1], v2 = src[px + 2], v3 = src[px + 3];
          const v4 = src[px + 4], v5 = src[px + 5], v6 = src[px + 6], v7 = src[px + 7];

          a0 = (a0 + v0 * wT[w] + v1 * wT[w + 1] + v2 * wT[w + 2] + v3 * wT[w + 3] + v4 * wT[w + 4] + v5 * wT[w + 5] + v6 * wT[w + 6] + v7 * wT[w + 7]) | 0;
          a1 = (a1 + v0 * wT[w + 8] + v1 * wT[w + 9] + v2 * wT[w + 10] + v3 * wT[w + 11] + v4 * wT[w + 12] + v5 * wT[w + 13] + v6 * wT[w + 14] + v7 * wT[w + 15]) | 0;
          a2 = (a2 + v0 * wT[w + 16] + v1 * wT[w + 17] + v2 * wT[w + 18] + v3 * wT[w + 19] + v4 * wT[w + 20] + v5 * wT[w + 21] + v6 * wT[w + 22] + v7 * wT[w + 23]) | 0;
          a3 = (a3 + v0 * wT[w + 24] + v1 * wT[w + 25] + v2 * wT[w + 26] + v3 * wT[w + 27] + v4 * wT[w + 28] + v5 * wT[w + 29] + v6 * wT[w + 30] + v7 * wT[w + 31]) | 0;
          a4 = (a4 + v0 * wT[w + 32] + v1 * wT[w + 33] + v2 * wT[w + 34] + v3 * wT[w + 35] + v4 * wT[w + 36] + v5 * wT[w + 37] + v6 * wT[w + 38] + v7 * wT[w + 39]) | 0;
          a5 = (a5 + v0 * wT[w + 40] + v1 * wT[w + 41] + v2 * wT[w + 42] + v3 * wT[w + 43] + v4 * wT[w + 44] + v5 * wT[w + 45] + v6 * wT[w + 46] + v7 * wT[w + 47]) | 0;
          a6 = (a6 + v0 * wT[w + 48] + v1 * wT[w + 49] + v2 * wT[w + 50] + v3 * wT[w + 51] + v4 * wT[w + 52] + v5 * wT[w + 53] + v6 * wT[w + 54] + v7 * wT[w + 55]) | 0;
          a7 = (a7 + v0 * wT[w + 56] + v1 * wT[w + 57] + v2 * wT[w + 58] + v3 * wT[w + 59] + v4 * wT[w + 60] + v5 * wT[w + 61] + v6 * wT[w + 62] + v7 * wT[w + 63]) | 0;
        }
      }

      const dst = dstRow + (ox << 3);
      let q;
      q = (a0 >> 8) + skip[dst]; out[dst] = q <= 0 ? 0 : q >= 127 ? 127 : q;
      q = (a1 >> 8) + skip[dst + 1]; out[dst + 1] = q <= 0 ? 0 : q >= 127 ? 127 : q;
      q = (a2 >> 8) + skip[dst + 2]; out[dst + 2] = q <= 0 ? 0 : q >= 127 ? 127 : q;
      q = (a3 >> 8) + skip[dst + 3]; out[dst + 3] = q <= 0 ? 0 : q >= 127 ? 127 : q;
      q = (a4 >> 8) + skip[dst + 4]; out[dst + 4] = q <= 0 ? 0 : q >= 127 ? 127 : q;
      q = (a5 >> 8) + skip[dst + 5]; out[dst + 5] = q <= 0 ? 0 : q >= 127 ? 127 : q;
      q = (a6 >> 8) + skip[dst + 6]; out[dst + 6] = q <= 0 ? 0 : q >= 127 ? 127 : q;
      q = (a7 >> 8) + skip[dst + 7]; out[dst + 7] = q <= 0 ? 0 : q >= 127 ? 127 : q;
    }
  }
}

export function runJsOpt(fixture, workspace = null) {
  const { images, weights } = fixture;
  const numImages = Math.min(NUM_IMAGES, fixture.numImages ?? NUM_IMAGES);
  let ws = workspace;
  if (!ws) {
    if (!defaultWs || defaultWs.maxImages < numImages) {
      defaultWs = createResnetOptWorkspace(Math.max(NUM_IMAGES, numImages));
    }
    ws = defaultWs;
  }

  const { featA, featB, featC, w2aT, w2bT, classCounts, predictions, logits } = ws;
  transposeConv3x3Weights(weights, OFF_CONV2A_W, w2aT);
  transposeConv3x3Weights(weights, OFF_CONV2B_W, w2bT);
  classCounts.fill(0);

  let digest = 2166136261 | 0;

  for (let img = 0; img < numImages; img++) {
    const imgBase = img * IMG_BYTES;
    conv1Opt(images, imgBase, weights, featA);
    conv3x3ReluOpt(featA, w2aT, weights, OFF_CONV2A_B, featB);
    conv3x3SkipReluOpt(featB, featA, w2bT, weights, OFF_CONV2B_B, featC);

    let s0 = 0, s1 = 0, s2 = 0, s3 = 0, s4 = 0, s5 = 0, s6 = 0, s7 = 0;
    for (let p = 0; p < FEAT_BYTES; p += 8) {
      s0 += featC[p]; s1 += featC[p + 1]; s2 += featC[p + 2]; s3 += featC[p + 3];
      s4 += featC[p + 4]; s5 += featC[p + 5]; s6 += featC[p + 6]; s7 += featC[p + 7];
    }
    const g0 = s0 >> 6, g1 = s1 >> 6, g2 = s2 >> 6, g3 = s3 >> 6;
    const g4 = s4 >> 6, g5 = s5 >> 6, g6 = s6 >> 6, g7 = s7 >> 6;

    let bestClass = 0;
    let bestLogit = 0;
    const logitBase = img * NUM_CLASSES;

    for (let oc = 0; oc < NUM_CLASSES; oc++) {
      const dw = OFF_DENSE_W + (oc << 3);
      const acc = (
        (weights[OFF_DENSE_B + oc] << 4) +
        g0 * weights[dw] + g1 * weights[dw + 1] +
        g2 * weights[dw + 2] + g3 * weights[dw + 3] +
        g4 * weights[dw + 4] + g5 * weights[dw + 5] +
        g6 * weights[dw + 6] + g7 * weights[dw + 7]
      ) | 0;
      logits[logitBase + oc] = acc;

      digest = Math.imul(digest ^ (acc & 0xff), 16777619);
      digest = Math.imul(digest ^ ((acc >>> 8) & 0xff), 16777619);
      digest = Math.imul(digest ^ ((acc >>> 16) & 0xff), 16777619);
      digest = Math.imul(digest ^ (acc >>> 24), 16777619);

      if (oc === 0 || acc > bestLogit) {
        bestLogit = acc;
        bestClass = oc;
      }
    }

    predictions[img] = bestClass;
    classCounts[bestClass]++;
    digest = Math.imul(digest ^ bestClass, 16777619);
  }

  const digestU32 = digest >>> 0;
  return {
    digest: `0x${digestU32.toString(16).padStart(8, "0")}`,
    digestU32,
    numImages,
    classCounts,
    predictions: numImages === predictions.length ? predictions : predictions.subarray(0, numImages),
    logits: numImages * NUM_CLASSES === logits.length ? logits : logits.subarray(0, numImages * NUM_CLASSES),
  };
}
