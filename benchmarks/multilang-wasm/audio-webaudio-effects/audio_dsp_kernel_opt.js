// Track B JavaScript optimization for audio.webaudio-effects.v1:
// 1. Pre-allocates stereo input, zero-padded linear compressed buffers, and
//    interleaved Float32Array/Uint32Array/Uint8Array output views (zero per-call
//    allocations, zero DataView.setFloat32 calls on little-endian hosts).
// 2. Interleaves Left and Right channels in a single stereo biquad + envelope +
//    soft-knee compressor loop, exposing 2-way ILP across the serial IIR/envelope
//    recurrences while hoisting all coefficients into scalar FP locals.
// 3. Replaces the 16-tap circular history buffer & per-tap wrap branch with a
//    zero-padded linear compressed buffer and 4-output register-blocked, fully
//    unrolled 16-tap FIR in strict ascending tap = 0..15 f32 order (4x input
//    reuse, 4 parallel fadd chains, 0 ULP deviation).
// 4. Normalizes -0.0 -> +0.0 via + 0 on store and computes FNV-1a over Uint32
//    words (4 bytes per load).
// Equivalence class: bit-identical (0 byte diffs, exact oracle FNV 0xc4a95b57 = 3299433303).

const f = Math.fround;

const SAMPLE_RATE = 48000;
const DEFAULT_FRAMES = 48000;
const IR_LENGTH = 16;
const TAIL_FRAMES = IR_LENGTH - 1;
const SEED = 0x51f15e5d;

const B0 = f(0.206572083826147);
const B1 = f(0.413144167652294);
const B2 = f(0.206572083826147);
const A1 = f(-0.369527377351241);
const A2 = f(0.195815712655833);

const THRESHOLD = f(0.25);
const KNEE = f(0.1);
const RATIO_RECIP = f(0.25);
const ATTACK = f(0.9);
const RELEASE = f(0.9995);
const ONE_MINUS_ATTACK = f(f(1) - ATTACK);
const ONE_MINUS_RELEASE = f(f(1) - RELEASE);
const HALF_KNEE = f(KNEE * f(0.5));
const LOW = f(THRESHOLD - HALF_KNEE);
const HIGH = f(THRESHOLD + HALF_KNEE);

const IR0 = f(0.625);
const IR1 = f(-0.1875);
const IR2 = f(0.140625);
const IR3 = f(0.10546875);
const IR4 = f(-0.0791015625);
const IR5 = f(0.059326171875);
const IR6 = f(-0.04449462890625);
const IR7 = f(0.0333709716796875);
const IR8 = f(-0.025028228759765625);
const IR9 = f(0.01877117156982422);
const IR10 = f(-0.014078378677368164);
const IR11 = f(0.010558784008026123);
const IR12 = f(-0.007919088006019592);
const IR13 = f(0.005939316004514694);
const IR14 = f(-0.004454487003386021);
const IR15 = f(0.0033408652525395155);

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

export function createAudioDspOptWorkspace(frames = DEFAULT_FRAMES) {
  const outputFrames = frames + TAIL_FRAMES;
  const outBuf = new ArrayBuffer(outputFrames * 8);
  return {
    frames,
    outputFrames,
    leftIn: new Float32Array(frames),
    rightIn: new Float32Array(frames),
    compL: new Float32Array(frames + TAIL_FRAMES * 2),
    compR: new Float32Array(frames + TAIL_FRAMES * 2),
    outF32: new Float32Array(outBuf),
    outU32: new Uint32Array(outBuf),
    outU8: new Uint8Array(outBuf),
  };
}

let cachedWs = null;

function fillFixture(left, right, frames) {
  left[0] = 1;
  right[0] = f(-0.75);
  const firstEnd = frames < SAMPLE_RATE ? frames : SAMPLE_RATE;
  const e1 = firstEnd < 12000 ? firstEnd : 12000;
  const e2 = firstEnd < 24000 ? firstEnd : 24000;
  const e3 = firstEnd < 36000 ? firstEnd : 36000;
  if (e1 > 1) {
    left.fill(f(0.1), 1, e1);
    right.fill(f(-0.1 * 0.75), 1, e1);
  }
  if (e2 > e1) {
    left.fill(f(0.25), e1, e2);
    right.fill(f(-0.25 * 0.75), e1, e2);
  }
  if (e3 > e2) {
    left.fill(f(0.3), e2, e3);
    right.fill(f(-0.3 * 0.75), e2, e3);
  }
  if (firstEnd > e3) {
    left.fill(f(-0.2), e3, firstEnd);
    right.fill(f(0.2 * 0.75), e3, firstEnd);
  }

  if (frames > SAMPLE_RATE) {
    let phaseL = 0;
    let phaseR = 0;
    const sweepEnd = frames < SAMPLE_RATE * 11 ? frames : SAMPLE_RATE * 11;
    const invDenom = 1 / (SAMPLE_RATE * 10);
    for (let i = SAMPLE_RATE; i < sweepEnd; i++) {
      const t = (i - SAMPLE_RATE) * invDenom;
      phaseL += 0.0025 + t * 0.19;
      phaseR += 0.0031 + t * 0.17;
      left[i] = f(Math.sin(phaseL) * 0.72);
      right[i] = f(Math.sin(phaseR) * 0.64);
    }
    let state = SEED >>> 0;
    for (let i = SAMPLE_RATE * 11; i < frames; i++) {
      state ^= state << 13; state >>>= 0; state ^= state >>> 17; state ^= state << 5; state >>>= 0;
      left[i] = f((state / 0x1_0000_0000) * 1.4 - 0.7);
      state ^= state << 13; state >>>= 0; state ^= state >>> 17; state ^= state << 5; state >>>= 0;
      right[i] = f((state / 0x1_0000_0000) * 1.4 - 0.7);
    }
  }
}

function biquadAndCompressStereo(leftIn, rightIn, compL, compR, frames) {
  let lz1 = f(0), lz2 = f(0), lenv = f(0);
  let rz1 = f(0), rz2 = f(0), renv = f(0);
  for (let i = 0; i < frames; i++) {
    const sl = leftIn[i];
    const sr = rightIn[i];

    const fl = f(f(B0 * sl) + lz1);
    const fr_ = f(f(B0 * sr) + rz1);
    lz1 = f(f(f(B1 * sl) - f(A1 * fl)) + lz2);
    rz1 = f(f(f(B1 * sr) - f(A1 * fr_)) + rz2);
    lz2 = f(f(B2 * sl) - f(A2 * fl));
    rz2 = f(f(B2 * sr) - f(A2 * fr_));

    const lmag = fl < 0 ? -fl : fl;
    const rmag = fr_ < 0 ? -fr_ : fr_;
    lenv = lmag > lenv
      ? f(f(ATTACK * lenv) + f(ONE_MINUS_ATTACK * lmag))
      : f(f(RELEASE * lenv) + f(ONE_MINUS_RELEASE * lmag));
    renv = rmag > renv
      ? f(f(ATTACK * renv) + f(ONE_MINUS_ATTACK * rmag))
      : f(f(RELEASE * renv) + f(ONE_MINUS_RELEASE * rmag));

    let cl;
    if (lenv <= LOW) {
      cl = fl;
    } else {
      const target = f(THRESHOLD + f(f(lenv - THRESHOLD) * RATIO_RECIP));
      if (lenv >= HIGH) {
        cl = f(fl * f(target / lenv));
      } else {
        const t = f(f(lenv - LOW) / KNEE);
        cl = f(fl * f(f(lenv + f(f(t * t) * f(target - lenv))) / lenv));
      }
    }

    let cr;
    if (renv <= LOW) {
      cr = fr_;
    } else {
      const target = f(THRESHOLD + f(f(renv - THRESHOLD) * RATIO_RECIP));
      if (renv >= HIGH) {
        cr = f(fr_ * f(target / renv));
      } else {
        const t = f(f(renv - LOW) / KNEE);
        cr = f(fr_ * f(f(renv + f(f(t * t) * f(target - renv))) / renv));
      }
    }

    compL[i + TAIL_FRAMES] = cl;
    compR[i + TAIL_FRAMES] = cr;
  }
}

function convolveChannel4x(comp, outF32, chOff, outputFrames) {
  let i = 0;
  const end4 = outputFrames - 3;
  for (; i < end4; i += 4) {
    const p = i + TAIL_FRAMES;
    let c0 = comp[p], c1 = comp[p + 1], c2 = comp[p + 2], c3 = comp[p + 3];
    let a0 = f(c0 * IR0), a1 = f(c1 * IR0), a2 = f(c2 * IR0), a3 = f(c3 * IR0);

    let cm = comp[p - 1];
    a0 = f(a0 + f(cm * IR1)); a1 = f(a1 + f(c0 * IR1)); a2 = f(a2 + f(c1 * IR1)); a3 = f(a3 + f(c2 * IR1));
    c3 = c2; c2 = c1; c1 = c0; c0 = cm;

    cm = comp[p - 2];
    a0 = f(a0 + f(cm * IR2)); a1 = f(a1 + f(c0 * IR2)); a2 = f(a2 + f(c1 * IR2)); a3 = f(a3 + f(c2 * IR2));
    c3 = c2; c2 = c1; c1 = c0; c0 = cm;

    cm = comp[p - 3];
    a0 = f(a0 + f(cm * IR3)); a1 = f(a1 + f(c0 * IR3)); a2 = f(a2 + f(c1 * IR3)); a3 = f(a3 + f(c2 * IR3));
    c3 = c2; c2 = c1; c1 = c0; c0 = cm;

    cm = comp[p - 4];
    a0 = f(a0 + f(cm * IR4)); a1 = f(a1 + f(c0 * IR4)); a2 = f(a2 + f(c1 * IR4)); a3 = f(a3 + f(c2 * IR4));
    c3 = c2; c2 = c1; c1 = c0; c0 = cm;

    cm = comp[p - 5];
    a0 = f(a0 + f(cm * IR5)); a1 = f(a1 + f(c0 * IR5)); a2 = f(a2 + f(c1 * IR5)); a3 = f(a3 + f(c2 * IR5));
    c3 = c2; c2 = c1; c1 = c0; c0 = cm;

    cm = comp[p - 6];
    a0 = f(a0 + f(cm * IR6)); a1 = f(a1 + f(c0 * IR6)); a2 = f(a2 + f(c1 * IR6)); a3 = f(a3 + f(c2 * IR6));
    c3 = c2; c2 = c1; c1 = c0; c0 = cm;

    cm = comp[p - 7];
    a0 = f(a0 + f(cm * IR7)); a1 = f(a1 + f(c0 * IR7)); a2 = f(a2 + f(c1 * IR7)); a3 = f(a3 + f(c2 * IR7));
    c3 = c2; c2 = c1; c1 = c0; c0 = cm;

    cm = comp[p - 8];
    a0 = f(a0 + f(cm * IR8)); a1 = f(a1 + f(c0 * IR8)); a2 = f(a2 + f(c1 * IR8)); a3 = f(a3 + f(c2 * IR8));
    c3 = c2; c2 = c1; c1 = c0; c0 = cm;

    cm = comp[p - 9];
    a0 = f(a0 + f(cm * IR9)); a1 = f(a1 + f(c0 * IR9)); a2 = f(a2 + f(c1 * IR9)); a3 = f(a3 + f(c2 * IR9));
    c3 = c2; c2 = c1; c1 = c0; c0 = cm;

    cm = comp[p - 10];
    a0 = f(a0 + f(cm * IR10)); a1 = f(a1 + f(c0 * IR10)); a2 = f(a2 + f(c1 * IR10)); a3 = f(a3 + f(c2 * IR10));
    c3 = c2; c2 = c1; c1 = c0; c0 = cm;

    cm = comp[p - 11];
    a0 = f(a0 + f(cm * IR11)); a1 = f(a1 + f(c0 * IR11)); a2 = f(a2 + f(c1 * IR11)); a3 = f(a3 + f(c2 * IR11));
    c3 = c2; c2 = c1; c1 = c0; c0 = cm;

    cm = comp[p - 12];
    a0 = f(a0 + f(cm * IR12)); a1 = f(a1 + f(c0 * IR12)); a2 = f(a2 + f(c1 * IR12)); a3 = f(a3 + f(c2 * IR12));
    c3 = c2; c2 = c1; c1 = c0; c0 = cm;

    cm = comp[p - 13];
    a0 = f(a0 + f(cm * IR13)); a1 = f(a1 + f(c0 * IR13)); a2 = f(a2 + f(c1 * IR13)); a3 = f(a3 + f(c2 * IR13));
    c3 = c2; c2 = c1; c1 = c0; c0 = cm;

    cm = comp[p - 14];
    a0 = f(a0 + f(cm * IR14)); a1 = f(a1 + f(c0 * IR14)); a2 = f(a2 + f(c1 * IR14)); a3 = f(a3 + f(c2 * IR14));
    c3 = c2; c2 = c1; c1 = c0; c0 = cm;

    cm = comp[p - 15];
    a0 = f(a0 + f(cm * IR15)); a1 = f(a1 + f(c0 * IR15)); a2 = f(a2 + f(c1 * IR15)); a3 = f(a3 + f(c2 * IR15));

    const o = (i << 1) + chOff;
    outF32[o] = a0 + 0;
    outF32[o + 2] = a1 + 0;
    outF32[o + 4] = a2 + 0;
    outF32[o + 6] = a3 + 0;
  }
  for (; i < outputFrames; i++) {
    const p = i + TAIL_FRAMES;
    let sum = f(comp[p] * IR0);
    sum = f(sum + f(comp[p - 1] * IR1));
    sum = f(sum + f(comp[p - 2] * IR2));
    sum = f(sum + f(comp[p - 3] * IR3));
    sum = f(sum + f(comp[p - 4] * IR4));
    sum = f(sum + f(comp[p - 5] * IR5));
    sum = f(sum + f(comp[p - 6] * IR6));
    sum = f(sum + f(comp[p - 7] * IR7));
    sum = f(sum + f(comp[p - 8] * IR8));
    sum = f(sum + f(comp[p - 9] * IR9));
    sum = f(sum + f(comp[p - 10] * IR10));
    sum = f(sum + f(comp[p - 11] * IR11));
    sum = f(sum + f(comp[p - 12] * IR12));
    sum = f(sum + f(comp[p - 13] * IR13));
    sum = f(sum + f(comp[p - 14] * IR14));
    sum = f(sum + f(comp[p - 15] * IR15));
    outF32[(i << 1) + chOff] = sum + 0;
  }
}

function fnv1aU32Words(u32, wordCount) {
  let h = 0x811c9dc5 | 0;
  for (let i = 0; i < wordCount; i++) {
    const w = u32[i];
    h = Math.imul(h ^ (w & 0xff), 0x01000193);
    h = Math.imul(h ^ ((w >>> 8) & 0xff), 0x01000193);
    h = Math.imul(h ^ ((w >>> 16) & 0xff), 0x01000193);
    h = Math.imul(h ^ (w >>> 24), 0x01000193);
  }
  return h >>> 0;
}

export function runAudioDspOpt(frames = DEFAULT_FRAMES, workspace = null) {
  let ws = workspace;
  if (!ws) {
    if (!cachedWs || cachedWs.frames !== frames) {
      cachedWs = createAudioDspOptWorkspace(frames);
    }
    ws = cachedWs;
  }
  const { leftIn, rightIn, compL, compR, outF32, outU32, outU8, outputFrames } = ws;

  fillFixture(leftIn, rightIn, frames);
  biquadAndCompressStereo(leftIn, rightIn, compL, compR, frames);
  convolveChannel4x(compL, outF32, 0, outputFrames);
  convolveChannel4x(compR, outF32, 1, outputFrames);

  if (IS_LITTLE_ENDIAN) {
    return fnv1aU32Words(outU32, outputFrames * 2);
  }
  const dv = new DataView(outU8.buffer);
  for (let i = 0; i < outputFrames; i++) {
    dv.setFloat32(i * 8, outF32[i * 2], true);
    dv.setFloat32(i * 8 + 4, outF32[i * 2 + 1], true);
  }
  let h = 0x811c9dc5 | 0;
  for (let i = 0; i < outU8.length; i++) {
    h = Math.imul(h ^ outU8[i], 0x01000193);
  }
  return h >>> 0;
}
