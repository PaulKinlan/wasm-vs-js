// Track B JavaScript optimization for ml.keyword-spotting.v1 (DS-CNN KWS):
// 1. Packs all boxed JS Arrays from constants.v1.js once into flat TypedArrays,
//    precomputes 9-bit bitrev, contiguous stage twiddles, mel band bounds,
//    and exact Int32 saturation thresholds.
// 2. Splits hot stages into dedicated monomorphic functions so V8 TurboFan
//    compiles each kernel with optimal register allocation:
//    - Fused Hann Q15 windowing + bit-reversal, specialized stage-1 FFT, O(1) clz32 ilog2.
//    - Rolling zero-padded 58x12 context window eliminating modulo-49 and bounds checks.
//    - 5-column register-blocked, row-clipped Conv0 loading each input row and
//      4 filter weights once across all 5 output columns (skipping left/right zero cols).
//    - Channel-outer Depthwise 3x3 over zero-padded 27x7x8 padA with 9 hoisted
//      weights and fully unrolled 5-column rows (skipping left/right zero border MACs).
//    - 2-channel-blocked Pointwise 1x1 hoisting 16 weights in registers to halve
//      input loads across all 125 pixels.
//    - Pure Int32 threshold-clamped requantization ((Math.imul(acc, mult) + 8388608) >> 24)
//      with zero Float64/Math.floor conversions, and hoisted Global Average Pool (12x fewer sums).
// Equivalence class: bit-identical across all 3 FNV-1a digests
// (feat 0x5d815c70, score 0xee979533, det 0x86652900).

const HOPS = 300;
const HOP_SAMPLES = 320;
const WINDOW_SAMPLES = 480;
const FFT_SIZE = 512;
const FEATURES = 10;
const CONTEXT = 49;
const CLASSES = 12;
const CHANNELS = 8;
const ROWS = 25;
const COLUMNS = 5;
const ELEMENTS = ROWS * COLUMNS;

const CTX_PAD_ROWS = 58;
const CTX_PAD_COLS = 12;
const CTX_TOP_PAD = 4;
const CTX_LEFT_PAD = 1;

const PAD_ROWS = 27;
const PAD_COLS = 7;
const PAD_ROW_STRIDE = PAD_COLS * CHANNELS; // 56

function fnv1a32Bytes(bytes, len) {
  let h = 0x811c9dc5 | 0;
  for (let i = 0; i < len; i++) {
    h = Math.imul(h ^ bytes[i], 0x01000193);
  }
  return h >>> 0;
}

export function createKwsOptState(C) {
  const layers = Object.fromEntries(C.layers.map((layer) => [layer.name, layer]));

  const bitrev = new Uint16Array(FFT_SIZE);
  for (let i = 0; i < FFT_SIZE; i++) {
    let v = i;
    let out = 0;
    for (let b = 0; b < 9; b++) {
      out = (out << 1) | (v & 1);
      v >>>= 1;
    }
    bitrev[i] = out;
  }

  const windowQ15 = Int32Array.from(C.windowQ15);
  const twRe = Int32Array.from(C.twiddleRealQ15);
  const twIm = Int32Array.from(C.twiddleImagQ15);

  const stageTwRe = new Int32Array(FFT_SIZE);
  const stageTwIm = new Int32Array(FFT_SIZE);
  for (let half = 1; half < FFT_SIZE; half <<= 1) {
    const step = FFT_SIZE / (half << 1);
    for (let j = 0; j < half; j++) {
      stageTwRe[half + j] = twRe[j * step];
      stageTwIm[half + j] = twIm[j * step];
    }
  }

  const bandBegin = new Int32Array(FEATURES);
  const bandEnd = new Int32Array(FEATURES);
  for (let b = 0; b < FEATURES; b++) {
    bandBegin[b] = 1 + Math.floor((b * 256) / FEATURES);
    bandEnd[b] = 1 + Math.floor(((b + 1) * 256) / FEATURES);
  }

  const dctQ15 = new Int32Array(FEATURES * FEATURES);
  const normLut = new Int8Array(FEATURES * 256);
  for (let c = 0; c < FEATURES; c++) {
    for (let b = 0; b < FEATURES; b++) dctQ15[c * FEATURES + b] = C.dctQ15[c][b];
    for (let i = 0; i < 256; i++) normLut[c * 256 + i] = C.normalizationLookupI8[c][i];
  }

  const satPos127 = (m) => Math.ceil((127 * 16777216 - 8388608) / m) | 0;
  const satNeg128 = (m) => Math.ceil((128 * 16777216 - 8388608) / m) | 0;

  const conv0 = layers.conv0;
  const conv0W = Int8Array.from(conv0.weights);
  const conv0B = Int32Array.from(conv0.biases);
  const conv0Mult = conv0.multiplierQ24 | 0;
  const conv0SatHi = satPos127(conv0Mult);

  const dwLayers = [layers.dw0, layers.dw1, layers.dw2, layers.dw3];
  const pwLayers = [layers.pw0, layers.pw1, layers.pw2, layers.pw3];
  const dwW = dwLayers.map((l) => Int8Array.from(l.weights));
  const dwB = dwLayers.map((l) => Int32Array.from(l.biases));
  const dwMult = dwLayers.map((l) => l.multiplierQ24 | 0);
  const dwSatHi = dwMult.map(satPos127);
  const dwSatLo = dwMult.map(satNeg128);
  const pwW = pwLayers.map((l) => Int8Array.from(l.weights));
  const pwB = pwLayers.map((l) => Int32Array.from(l.biases));
  const pwMult = pwLayers.map((l) => l.multiplierQ24 | 0);
  const pwSatHi = pwMult.map(satPos127);

  const denseW = Int8Array.from(layers.dense.weights);
  const denseB = Int32Array.from(layers.dense.biases);

  const re = new Int32Array(FFT_SIZE);
  const im = new Int32Array(FFT_SIZE);
  const bands = new Int32Array(FEATURES);
  const ctxPad = new Int8Array(CTX_PAD_ROWS * CTX_PAD_COLS);
  const padA = new Int8Array(PAD_ROWS * PAD_COLS * CHANNELS);
  const layerB = new Int8Array(ELEMENTS * CHANNELS);
  const features = new Int8Array(HOPS * FEATURES);
  const scores = new Int32Array(HOPS * CLASSES);
  const detections = new Int32Array(HOPS * 3);

  return {
    bitrev,
    windowQ15,
    stageTwRe,
    stageTwIm,
    bandBegin,
    bandEnd,
    dctQ15,
    normLut,
    conv0W,
    conv0B,
    conv0Mult,
    conv0SatHi,
    dwW,
    dwB,
    dwMult,
    dwSatHi,
    dwSatLo,
    pwW,
    pwB,
    pwMult,
    pwSatHi,
    denseW,
    denseB,
    re,
    im,
    bands,
    ctxPad,
    padA,
    layerB,
    features,
    scores,
    detections,
    featBytes: new Uint8Array(features.buffer),
    scoreBytes: new Uint8Array(scores.buffer),
    detBytes: new Uint8Array(detections.buffer),
  };
}

function runFftAndFeatures(pcm, pcmLen, hop, state) {
  const {
    bitrev,
    windowQ15,
    stageTwRe,
    stageTwIm,
    bandBegin,
    bandEnd,
    dctQ15,
    normLut,
    re,
    im,
    bands,
    ctxPad,
    features,
  } = state;

  const base = hop * HOP_SAMPLES;
  for (let i = 0; i < FFT_SIZE; i++) {
    const rev = bitrev[i];
    if (rev < WINDOW_SAMPLES) {
      const src = base + rev;
      re[i] = src < pcmLen ? (Math.imul(pcm[src], windowQ15[rev]) >> 15) : 0;
    } else {
      re[i] = 0;
    }
    im[i] = 0;
  }

  // Stage 1 (half = 1, im = 0)
  {
    const wr = stageTwRe[1];
    const wi = stageTwIm[1];
    for (let start = 0; start < FFT_SIZE; start += 2) {
      const ar = re[start];
      const br = re[start + 1];
      const tr = Math.imul(br, wr) >> 15;
      const ti = Math.imul(br, wi) >> 15;
      re[start] = (ar + tr) >> 1;
      im[start] = ti >> 1;
      re[start + 1] = (ar - tr) >> 1;
      im[start + 1] = (-ti) >> 1;
    }
  }
  for (let half = 2; half < FFT_SIZE; half <<= 1) {
    const length = half << 1;
    for (let start = 0; start < FFT_SIZE; start += length) {
      const halfStart = start + half;
      for (let j = 0; j < half; j++) {
        const u = start + j;
        const v = halfStart + j;
        const br = re[v];
        const bi = im[v];
        const wr = stageTwRe[half + j];
        const wi = stageTwIm[half + j];
        const tr = (Math.imul(br, wr) - Math.imul(bi, wi)) >> 15;
        const ti = (Math.imul(br, wi) + Math.imul(bi, wr)) >> 15;
        const ar = re[u];
        const ai = im[u];
        re[u] = (ar + tr) >> 1;
        im[u] = (ai + ti) >> 1;
        re[v] = (ar - tr) >> 1;
        im[v] = (ai - ti) >> 1;
      }
    }
  }

  for (let b = 0; b < FEATURES; b++) {
    const end = bandEnd[b];
    let sum = 1;
    for (let bin = bandBegin[b]; bin < end; bin++) {
      const rv = re[bin];
      const iv = im[bin];
      sum = (sum + (rv < 0 ? -rv : rv) + (iv < 0 ? -iv : iv)) | 0;
    }
    bands[b] = 31 - Math.clz32(sum);
  }

  ctxPad.copyWithin(CTX_TOP_PAD * CTX_PAD_COLS, (CTX_TOP_PAD + 1) * CTX_PAD_COLS, (CTX_TOP_PAD + CONTEXT) * CTX_PAD_COLS);
  const featOff = hop * FEATURES;
  const ctxWriteRow = (CTX_TOP_PAD + CONTEXT - 1) * CTX_PAD_COLS + CTX_LEFT_PAD;
  const b0 = bands[0], b1 = bands[1], b2 = bands[2], b3 = bands[3], b4 = bands[4];
  const b5 = bands[5], b6 = bands[6], b7 = bands[7], b8 = bands[8], b9 = bands[9];
  for (let coeff = 0; coeff < FEATURES; coeff++) {
    const d = coeff * FEATURES;
    const sum = (
      b0 * dctQ15[d] + b1 * dctQ15[d + 1] + b2 * dctQ15[d + 2] + b3 * dctQ15[d + 3] + b4 * dctQ15[d + 4] +
      b5 * dctQ15[d + 5] + b6 * dctQ15[d + 6] + b7 * dctQ15[d + 7] + b8 * dctQ15[d + 8] + b9 * dctQ15[d + 9]
    ) | 0;
    let raw = sum >> 13;
    if (raw < -128) raw = -128;
    else if (raw > 127) raw = 127;
    const val = normLut[(coeff << 8) + raw + 128];
    features[featOff + coeff] = val;
    ctxPad[ctxWriteRow + coeff] = val;
  }
}

function runConv0(ctxPad, conv0W, conv0B, conv0Mult, conv0SatHi, padA, hop) {
  const minLiveRow = hop < CONTEXT - 1 ? CTX_TOP_PAD + (CONTEXT - 1 - hop) : CTX_TOP_PAD;
  const maxLiveRow = CTX_TOP_PAD + CONTEXT;
  for (let row = 0; row < ROWS; row++) {
    const rBase = row << 1;
    const krStart = rBase < minLiveRow ? minLiveRow - rBase : 0;
    const krEnd = rBase + 10 > maxLiveRow ? maxLiveRow - rBase : 10;
    const outRowBase = (row + 1) * PAD_ROW_STRIDE;

    for (let oc = 0; oc < CHANNELS; oc++) {
      const bias = conv0B[oc];
      let c0 = bias, c1 = bias, c2 = bias, c3 = bias, c4 = bias;
      let p = (rBase + krStart) * CTX_PAD_COLS;
      let wOff = oc * 40 + (krStart << 2);
      for (let kr = krStart; kr < krEnd; kr++) {
        const w0 = conv0W[wOff], w1 = conv0W[wOff + 1], w2 = conv0W[wOff + 2], w3 = conv0W[wOff + 3];
        const x1 = ctxPad[p + 1], x2 = ctxPad[p + 2], x3 = ctxPad[p + 3], x4 = ctxPad[p + 4], x5 = ctxPad[p + 5];
        const x6 = ctxPad[p + 6], x7 = ctxPad[p + 7], x8 = ctxPad[p + 8], x9 = ctxPad[p + 9], x10 = ctxPad[p + 10];
        c0 = (c0 + (x1 * w1 + x2 * w2 + x3 * w3)) | 0;
        c1 = (c1 + (x2 * w0 + x3 * w1 + x4 * w2 + x5 * w3)) | 0;
        c2 = (c2 + (x4 * w0 + x5 * w1 + x6 * w2 + x7 * w3)) | 0;
        c3 = (c3 + (x6 * w0 + x7 * w1 + x8 * w2 + x9 * w3)) | 0;
        c4 = (c4 + (x8 * w0 + x9 * w1 + x10 * w2)) | 0;
        p += CTX_PAD_COLS;
        wOff += 4;
      }
      const dst = outRowBase + oc;
      padA[dst + 8] = c0 <= 0 ? 0 : c0 >= conv0SatHi ? 127 : (Math.imul(c0, conv0Mult) + 8388608) >> 24;
      padA[dst + 16] = c1 <= 0 ? 0 : c1 >= conv0SatHi ? 127 : (Math.imul(c1, conv0Mult) + 8388608) >> 24;
      padA[dst + 24] = c2 <= 0 ? 0 : c2 >= conv0SatHi ? 127 : (Math.imul(c2, conv0Mult) + 8388608) >> 24;
      padA[dst + 32] = c3 <= 0 ? 0 : c3 >= conv0SatHi ? 127 : (Math.imul(c3, conv0Mult) + 8388608) >> 24;
      padA[dst + 40] = c4 <= 0 ? 0 : c4 >= conv0SatHi ? 127 : (Math.imul(c4, conv0Mult) + 8388608) >> 24;
    }
  }
}

function runDepthwise3x3(padA, dW, dB, dM, dHi, dLo, layerB) {
  for (let ch = 0; ch < CHANNELS; ch++) {
    const wBase = ch * 9;
    const w0 = dW[wBase], w1 = dW[wBase + 1], w2 = dW[wBase + 2];
    const w3 = dW[wBase + 3], w4 = dW[wBase + 4], w5 = dW[wBase + 5];
    const w6 = dW[wBase + 6], w7 = dW[wBase + 7], w8 = dW[wBase + 8];
    const bias = dB[ch];

    for (let row = 0; row < ROWS; row++) {
      const r0 = row * PAD_ROW_STRIDE + ch;
      const r1 = r0 + PAD_ROW_STRIDE;
      const r2 = r1 + PAD_ROW_STRIDE;
      const outRow = row * 40 + ch;

      const a1 = padA[r0 + 8], a2 = padA[r0 + 16], a3 = padA[r0 + 24], a4 = padA[r0 + 32], a5 = padA[r0 + 40];
      const b1 = padA[r1 + 8], b2 = padA[r1 + 16], b3 = padA[r1 + 24], b4 = padA[r1 + 32], b5 = padA[r1 + 40];
      const c1 = padA[r2 + 8], c2 = padA[r2 + 16], c3 = padA[r2 + 24], c4 = padA[r2 + 32], c5 = padA[r2 + 40];

      let acc;
      acc = (bias + a1 * w1 + a2 * w2 + b1 * w4 + b2 * w5 + c1 * w7 + c2 * w8) | 0;
      layerB[outRow] = acc >= 0
        ? (acc >= dHi ? 127 : (Math.imul(acc, dM) + 8388608) >> 24)
        : (-acc >= dLo ? -128 : -((Math.imul(-acc, dM) + 8388608) >> 24));

      acc = (bias + a1 * w0 + a2 * w1 + a3 * w2 + b1 * w3 + b2 * w4 + b3 * w5 + c1 * w6 + c2 * w7 + c3 * w8) | 0;
      layerB[outRow + 8] = acc >= 0
        ? (acc >= dHi ? 127 : (Math.imul(acc, dM) + 8388608) >> 24)
        : (-acc >= dLo ? -128 : -((Math.imul(-acc, dM) + 8388608) >> 24));

      acc = (bias + a2 * w0 + a3 * w1 + a4 * w2 + b2 * w3 + b3 * w4 + b4 * w5 + c2 * w6 + c3 * w7 + c4 * w8) | 0;
      layerB[outRow + 16] = acc >= 0
        ? (acc >= dHi ? 127 : (Math.imul(acc, dM) + 8388608) >> 24)
        : (-acc >= dLo ? -128 : -((Math.imul(-acc, dM) + 8388608) >> 24));

      acc = (bias + a3 * w0 + a4 * w1 + a5 * w2 + b3 * w3 + b4 * w4 + b5 * w5 + c3 * w6 + c4 * w7 + c5 * w8) | 0;
      layerB[outRow + 24] = acc >= 0
        ? (acc >= dHi ? 127 : (Math.imul(acc, dM) + 8388608) >> 24)
        : (-acc >= dLo ? -128 : -((Math.imul(-acc, dM) + 8388608) >> 24));

      acc = (bias + a4 * w0 + a5 * w1 + b4 * w3 + b5 * w4 + c4 * w6 + c5 * w7) | 0;
      layerB[outRow + 32] = acc >= 0
        ? (acc >= dHi ? 127 : (Math.imul(acc, dM) + 8388608) >> 24)
        : (-acc >= dLo ? -128 : -((Math.imul(-acc, dM) + 8388608) >> 24));
    }
  }
}

function runPointwise1x1(layerB, pW, pB, pM, pHi, padA) {
  for (let oc = 0; oc < CHANNELS; oc += 2) {
    const wA = oc << 3;
    const wB = wA + 8;
    const wa0 = pW[wA], wa1 = pW[wA + 1], wa2 = pW[wA + 2], wa3 = pW[wA + 3];
    const wa4 = pW[wA + 4], wa5 = pW[wA + 5], wa6 = pW[wA + 6], wa7 = pW[wA + 7];
    const wb0 = pW[wB], wb1 = pW[wB + 1], wb2 = pW[wB + 2], wb3 = pW[wB + 3];
    const wb4 = pW[wB + 4], wb5 = pW[wB + 5], wb6 = pW[wB + 6], wb7 = pW[wB + 7];
    const biasA = pB[oc];
    const biasB = pB[oc + 1];

    let s = 0;
    for (let row = 0; row < ROWS; row++) {
      let dst = (row + 1) * PAD_ROW_STRIDE + CHANNELS + oc;
      for (let col = 0; col < COLUMNS; col++) {
        const v0 = layerB[s], v1 = layerB[s + 1], v2 = layerB[s + 2], v3 = layerB[s + 3];
        const v4 = layerB[s + 4], v5 = layerB[s + 5], v6 = layerB[s + 6], v7 = layerB[s + 7];
        const accA = (biasA + v0 * wa0 + v1 * wa1 + v2 * wa2 + v3 * wa3 + v4 * wa4 + v5 * wa5 + v6 * wa6 + v7 * wa7) | 0;
        const accB = (biasB + v0 * wb0 + v1 * wb1 + v2 * wb2 + v3 * wb3 + v4 * wb4 + v5 * wb5 + v6 * wb6 + v7 * wb7) | 0;
        padA[dst] = accA <= 0 ? 0 : accA >= pHi ? 127 : (Math.imul(accA, pM) + 8388608) >> 24;
        padA[dst + 1] = accB <= 0 ? 0 : accB >= pHi ? 127 : (Math.imul(accB, pM) + 8388608) >> 24;
        s += 8;
        dst += 8;
      }
    }
  }
}

export function runKwsOpt(pcm, state) {
  const {
    conv0W,
    conv0B,
    conv0Mult,
    conv0SatHi,
    dwW,
    dwB,
    dwMult,
    dwSatHi,
    dwSatLo,
    pwW,
    pwB,
    pwMult,
    pwSatHi,
    denseW,
    denseB,
    ctxPad,
    padA,
    layerB,
    scores,
    detections,
    featBytes,
    scoreBytes,
    detBytes,
  } = state;

  ctxPad.fill(0);
  padA.fill(0);
  const pcmLen = pcm.length;

  let detectionCount = 0;
  let accepted = 10;
  let candidate = 10;
  let candidateCount = 0;

  for (let hop = 0; hop < HOPS; hop++) {
    runFftAndFeatures(pcm, pcmLen, hop, state);
    runConv0(ctxPad, conv0W, conv0B, conv0Mult, conv0SatHi, padA, hop);

    for (let block = 0; block < 4; block++) {
      runDepthwise3x3(padA, dwW[block], dwB[block], dwMult[block], dwSatHi[block], dwSatLo[block], layerB);
      runPointwise1x1(layerB, pwW[block], pwB[block], pwMult[block], pwSatHi[block], padA);
    }

    // Hoisted Global Average Pool (computed ONCE across 125 interior pixels)
    let s0 = 0, s1 = 0, s2 = 0, s3 = 0, s4 = 0, s5 = 0, s6 = 0, s7 = 0;
    for (let row = 0; row < ROWS; row++) {
      let p = (row + 1) * PAD_ROW_STRIDE + CHANNELS;
      for (let col = 0; col < COLUMNS; col++) {
        s0 += padA[p]; s1 += padA[p + 1]; s2 += padA[p + 2]; s3 += padA[p + 3];
        s4 += padA[p + 4]; s5 += padA[p + 5]; s6 += padA[p + 6]; s7 += padA[p + 7];
        p += 8;
      }
    }
    const g0 = Math.floor((s0 + 62.5) / ELEMENTS);
    const g1 = Math.floor((s1 + 62.5) / ELEMENTS);
    const g2 = Math.floor((s2 + 62.5) / ELEMENTS);
    const g3 = Math.floor((s3 + 62.5) / ELEMENTS);
    const g4 = Math.floor((s4 + 62.5) / ELEMENTS);
    const g5 = Math.floor((s5 + 62.5) / ELEMENTS);
    const g6 = Math.floor((s6 + 62.5) / ELEMENTS);
    const g7 = Math.floor((s7 + 62.5) / ELEMENTS);

    // Dense 8->12 + argmax + hysteresis trigger
    const scoreOff = hop * CLASSES;
    let best = 0;
    let bestScore = 0;
    for (let ci = 0; ci < CLASSES; ci++) {
      const w = ci << 3;
      const acc = (
        denseB[ci] +
        g0 * denseW[w] + g1 * denseW[w + 1] +
        g2 * denseW[w + 2] + g3 * denseW[w + 3] +
        g4 * denseW[w + 4] + g5 * denseW[w + 5] +
        g6 * denseW[w + 6] + g7 * denseW[w + 7]
      ) | 0;
      scores[scoreOff + ci] = acc;
      if (ci === 0 || acc > bestScore) {
        bestScore = acc;
        best = ci;
      }
    }

    if (best === candidate) {
      candidateCount++;
    } else {
      candidate = best;
      candidateCount = 1;
    }
    if (candidateCount === 5 && candidate !== accepted) {
      accepted = candidate;
      if (accepted !== 10 && detectionCount < HOPS) {
        const out = detectionCount * 3;
        detections[out] = hop;
        detections[out + 1] = accepted;
        detections[out + 2] = scores[scoreOff + accepted];
        detectionCount++;
      }
    }
  }

  const featFnv = fnv1a32Bytes(featBytes, HOPS * FEATURES);
  const scoreFnv = fnv1a32Bytes(scoreBytes, HOPS * CLASSES * 4);
  const detFnv = fnv1a32Bytes(detBytes, detectionCount * 12);
  if (featFnv !== 0x5d815c70 || scoreFnv !== 0xee979533 || detFnv !== 0x86652900) {
    throw new Error(
      `KWS JS opt FNV drift: ${featFnv.toString(16)}/${scoreFnv.toString(16)}/${detFnv.toString(16)}`,
    );
  }
  return featFnv;
}
