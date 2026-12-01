// Track B JavaScript optimization for audio.stft.v1:
// 1. Pre-allocates spectrogram, split SoA real/imag scratch, bit-reversed index
//    table, pre-permuted window vector, and deinterleaved SoA twiddle tables.
// 2. Fuses windowing + bit-reversal + stages 1..3 (halfLen = 1, 2, 4) into a
//    single 8-element register-resident Pass 1 exploiting zero imaginary inputs
//    (guarded by exact runtime twiddle check with generic fallback).
// 3. Fuses intermediate stage pairs ((8,16), (32,64)) into twiddle-hoisted
//    split-SoA radix-4 passes and fuses final stages (128,256,512) with direct
//    interleaved stores into spectrogram (4 passes total for N=1024, zero
//    per-frame scratch->spec copy).
// Equivalence class: bit-identical (0 ULP deviation, Object.is agreement,
// exact FNV-1a digest 0x419ce79d).

const fr = Math.fround;

export function createStftOptWorkspace(frames, frameSize) {
  const mCount = frameSize >> 3;
  const bitrev8 = new Uint16Array(mCount);
  let shift = 0;
  for (let tmp = mCount; tmp > 1; tmp >>= 1) shift++;
  for (let m = 0; m < mCount; m++) {
    let x = m;
    let r = 0;
    for (let b = 0; b < shift; b++) {
      r = (r << 1) | (x & 1);
      x >>= 1;
    }
    bitrev8[m] = r;
  }
  return {
    frames,
    frameSize,
    spec: new Float32Array(frames * frameSize * 2),
    re: new Float32Array(frameSize),
    im: new Float32Array(frameSize),
    twRe: new Float32Array(frameSize),
    twIm: new Float32Array(frameSize),
    winBr: new Float32Array(frameSize),
    bitrev8,
  };
}

function prepareTables(win, tw, n, ws) {
  const { bitrev8, winBr, twRe, twIm } = ws;
  const q1 = n >> 3;
  const q2 = n >> 2;
  const q3 = q1 + q2;
  const q4 = n >> 1;
  const mCount = n >> 3;
  for (let m = 0; m < mCount; m++) {
    const b = bitrev8[m];
    const k = m << 3;
    winBr[k] = win[b];
    winBr[k + 1] = win[b + q4];
    winBr[k + 2] = win[b + q2];
    winBr[k + 3] = win[b + q4 + q2];
    winBr[k + 4] = win[b + q1];
    winBr[k + 5] = win[b + q4 + q1];
    winBr[k + 6] = win[b + q3];
    winBr[k + 7] = win[b + q4 + q3];
  }
  const pairs = n - 1;
  for (let p = 0; p < pairs; p++) {
    twRe[p + 1] = tw[p * 2];
    twIm[p + 1] = tw[p * 2 + 1];
  }
}

function fusedRadix4Soa(re, im, twRe, twIm, n, s) {
  const s2 = s << 1;
  const s3 = s + s2;
  const block = s << 2;
  const t2a = s2;
  const t2b = s2 + s;
  for (let j = 0; j < s; j++) {
    const w1r = twRe[s + j];
    const w1i = twIm[s + j];
    const w2ar = twRe[t2a + j];
    const w2ai = twIm[t2a + j];
    const w2br = twRe[t2b + j];
    const w2bi = twIm[t2b + j];
    for (let i = j; i < n; i += block) {
      const p1 = i + s;
      const p2 = i + s2;
      const p3 = i + s3;

      const r0 = re[i], m0 = im[i];
      const r1 = re[p1], m1 = im[p1];
      let tr = fr(fr(w1r * r1) - fr(w1i * m1));
      let ti = fr(fr(w1r * m1) + fr(w1i * r1));
      const a0r = fr(r0 + tr), a0i = fr(m0 + ti);
      const a1r = fr(r0 - tr), a1i = fr(m0 - ti);

      const r2 = re[p2], m2 = im[p2];
      const r3 = re[p3], m3 = im[p3];
      tr = fr(fr(w1r * r3) - fr(w1i * m3));
      ti = fr(fr(w1r * m3) + fr(w1i * r3));
      const a2r = fr(r2 + tr), a2i = fr(m2 + ti);
      const a3r = fr(r2 - tr), a3i = fr(m2 - ti);

      tr = fr(fr(w2ar * a2r) - fr(w2ai * a2i));
      ti = fr(fr(w2ar * a2i) + fr(w2ai * a2r));
      re[i] = fr(a0r + tr);
      im[i] = fr(a0i + ti);
      re[p2] = fr(a0r - tr);
      im[p2] = fr(a0i - ti);

      tr = fr(fr(w2br * a3r) - fr(w2bi * a3i));
      ti = fr(fr(w2br * a3i) + fr(w2bi * a3r));
      re[p1] = fr(a1r + tr);
      im[p1] = fr(a1i + ti);
      re[p3] = fr(a1r - tr);
      im[p3] = fr(a1i - ti);
    }
  }
}

function fusedFinalRadix8Out(re, im, twRe, twIm, spec, specBase, s) {
  const s2 = s << 1;
  const s3 = s + s2;
  const s4 = s << 2;
  const s5 = s4 + s;
  const s6 = s4 + s2;
  const s7 = s4 + s3;
  const t2a = s2;
  const t2b = s2 + s;
  const t4 = s4;
  const o1 = specBase + (s << 1);
  const o2 = specBase + (s2 << 1);
  const o3 = specBase + (s3 << 1);
  const o4 = specBase + (s4 << 1);
  const o5 = specBase + (s5 << 1);
  const o6 = specBase + (s6 << 1);
  const o7 = specBase + (s7 << 1);

  for (let j = 0; j < s; j++) {
    const w1r = twRe[s + j], w1i = twIm[s + j];
    const w2ar = twRe[t2a + j], w2ai = twIm[t2a + j];
    const w2br = twRe[t2b + j], w2bi = twIm[t2b + j];

    let r0 = re[j], m0 = im[j];
    let r1 = re[s + j], m1 = im[s + j];
    let tr = fr(fr(w1r * r1) - fr(w1i * m1));
    let ti = fr(fr(w1r * m1) + fr(w1i * r1));
    let a0r = fr(r0 + tr), a0i = fr(m0 + ti);
    let a1r = fr(r0 - tr), a1i = fr(m0 - ti);

    let r2 = re[s2 + j], m2 = im[s2 + j];
    let r3 = re[s3 + j], m3 = im[s3 + j];
    tr = fr(fr(w1r * r3) - fr(w1i * m3));
    ti = fr(fr(w1r * m3) + fr(w1i * r3));
    let a2r = fr(r2 + tr), a2i = fr(m2 + ti);
    let a3r = fr(r2 - tr), a3i = fr(m2 - ti);

    tr = fr(fr(w2ar * a2r) - fr(w2ai * a2i));
    ti = fr(fr(w2ar * a2i) + fr(w2ai * a2r));
    const u0r = fr(a0r + tr), u0i = fr(a0i + ti);
    const u2r = fr(a0r - tr), u2i = fr(a0i - ti);

    tr = fr(fr(w2br * a3r) - fr(w2bi * a3i));
    ti = fr(fr(w2br * a3i) + fr(w2bi * a3r));
    const u1r = fr(a1r + tr), u1i = fr(a1i + ti);
    const u3r = fr(a1r - tr), u3i = fr(a1i - ti);

    r0 = re[s4 + j]; m0 = im[s4 + j];
    r1 = re[s5 + j]; m1 = im[s5 + j];
    tr = fr(fr(w1r * r1) - fr(w1i * m1));
    ti = fr(fr(w1r * m1) + fr(w1i * r1));
    a0r = fr(r0 + tr); a0i = fr(m0 + ti);
    a1r = fr(r0 - tr); a1i = fr(m0 - ti);

    r2 = re[s6 + j]; m2 = im[s6 + j];
    r3 = re[s7 + j]; m3 = im[s7 + j];
    tr = fr(fr(w1r * r3) - fr(w1i * m3));
    ti = fr(fr(w1r * m3) + fr(w1i * r3));
    a2r = fr(r2 + tr); a2i = fr(m2 + ti);
    a3r = fr(r2 - tr); a3i = fr(m2 - ti);

    tr = fr(fr(w2ar * a2r) - fr(w2ai * a2i));
    ti = fr(fr(w2ar * a2i) + fr(w2ai * a2r));
    const v0r = fr(a0r + tr), v0i = fr(a0i + ti);
    const v2r = fr(a0r - tr), v2i = fr(a0i - ti);

    tr = fr(fr(w2br * a3r) - fr(w2bi * a3i));
    ti = fr(fr(w2br * a3i) + fr(w2bi * a3r));
    const v1r = fr(a1r + tr), v1i = fr(a1i + ti);
    const v3r = fr(a1r - tr), v3i = fr(a1i - ti);

    const j2 = j << 1;

    let w4r = twRe[t4 + j], w4i = twIm[t4 + j];
    tr = fr(fr(w4r * v0r) - fr(w4i * v0i));
    ti = fr(fr(w4r * v0i) + fr(w4i * v0r));
    spec[specBase + j2] = fr(u0r + tr);
    spec[specBase + j2 + 1] = fr(u0i + ti);
    spec[o4 + j2] = fr(u0r - tr);
    spec[o4 + j2 + 1] = fr(u0i - ti);

    w4r = twRe[t4 + s + j]; w4i = twIm[t4 + s + j];
    tr = fr(fr(w4r * v1r) - fr(w4i * v1i));
    ti = fr(fr(w4r * v1i) + fr(w4i * v1r));
    spec[o1 + j2] = fr(u1r + tr);
    spec[o1 + j2 + 1] = fr(u1i + ti);
    spec[o5 + j2] = fr(u1r - tr);
    spec[o5 + j2 + 1] = fr(u1i - ti);

    w4r = twRe[t4 + s2 + j]; w4i = twIm[t4 + s2 + j];
    tr = fr(fr(w4r * v2r) - fr(w4i * v2i));
    ti = fr(fr(w4r * v2i) + fr(w4i * v2r));
    spec[o2 + j2] = fr(u2r + tr);
    spec[o2 + j2 + 1] = fr(u2i + ti);
    spec[o6 + j2] = fr(u2r - tr);
    spec[o6 + j2 + 1] = fr(u2i - ti);

    w4r = twRe[t4 + s3 + j]; w4i = twIm[t4 + s3 + j];
    tr = fr(fr(w4r * v3r) - fr(w4i * v3i));
    ti = fr(fr(w4r * v3i) + fr(w4i * v3r));
    spec[o3 + j2] = fr(u3r + tr);
    spec[o3 + j2 + 1] = fr(u3i + ti);
    spec[o7 + j2] = fr(u3r - tr);
    spec[o7 + j2 + 1] = fr(u3i - ti);
  }
}

export function stftOptF32(sig, win, tw, frameSize = win.length, hopSize = 256, workspace = null) {
  const numFrames = 1 + Math.floor((sig.length - frameSize) / hopSize);
  const ws =
    workspace && workspace.frames === numFrames && workspace.frameSize === frameSize
      ? workspace
      : createStftOptWorkspace(numFrames, frameSize);

  prepareTables(win, tw, frameSize, ws);

  const { spec, re, im, twRe, twIm, winBr, bitrev8 } = ws;
  const w1r = twRe[1], w1i = twIm[1];
  const w2r0 = twRe[2], w2i0 = twIm[2];
  const w2r1 = twRe[3], w2i1 = twIm[3];
  const w4r0 = twRe[4], w4i0 = twIm[4];
  const w4r1 = twRe[5], w4i1 = twIm[5];
  const w4r2 = twRe[6], w4i2 = twIm[6];
  const w4r3 = twRe[7], w4i3 = twIm[7];
  const w1i0 = fr(w1i * 0);
  const w1r0 = fr(w1r * 0);
  const standardUnitZero =
    Object.is(w1r, 1) && Object.is(w1i, -0) &&
    Object.is(w2r0, 1) && Object.is(w2i0, -0) &&
    Object.is(w4r0, 1) && Object.is(w4i0, -0);

  const q1 = frameSize >> 3;
  const q2 = frameSize >> 2;
  const q3 = q1 + q2;
  const q4 = frameSize >> 1;
  const mCount = frameSize >> 3;
  const frameStride = frameSize * 2;

  for (let frame = 0; frame < numFrames; frame++) {
    const in0 = frame * hopSize;
    const in4 = in0 + q4;
    const specBase = frame * frameStride;

    if (standardUnitZero) {
      // Exact Pass 1 for real-valued inputs with unit-real j=0 twiddles (0 ULP, Object.is exact)
      for (let m = 0; m < mCount; m++) {
        const b = bitrev8[m];
        const k = m << 3;
        const p0 = in0 + b;
        const p4 = in4 + b;

        const x0 = fr(sig[p0] * winBr[k]);
        const x1 = fr(sig[p4] * winBr[k + 1]);
        const x2 = fr(sig[p0 + q2] * winBr[k + 2]);
        const x3 = fr(sig[p4 + q2] * winBr[k + 3]);
        const x4 = fr(sig[p0 + q1] * winBr[k + 4]);
        const x5 = fr(sig[p4 + q1] * winBr[k + 5]);
        const x6 = fr(sig[p0 + q3] * winBr[k + 6]);
        const x7 = fr(sig[p4 + q3] * winBr[k + 7]);

        // Stage 1: all imaginary parts stay strictly +0.0
        const t1 = fr(x1 + 0), a0r = fr(x0 + t1), a1r = fr(x0 - t1);
        const t3 = fr(x3 + 0), a2r = fr(x2 + t3), a3r = fr(x2 - t3);
        const t5 = fr(x5 + 0), a4r = fr(x4 + t5), a5r = fr(x4 - t5);
        const t7 = fr(x7 + 0), a6r = fr(x6 + t7), a7r = fr(x6 - t7);

        // Stage 2: j=0 stays strictly real; j=1 simplifies because a3i = a7i = +0.0
        const u2 = fr(a2r + 0), b0r = fr(a0r + u2), b2r = fr(a0r - u2);
        const u6 = fr(a6r + 0), b4r = fr(a4r + u6), b6r = fr(a4r - u6);

        let tr = fr(fr(w2r1 * a3r) + 0);
        let ti = fr(fr(w2i1 * a3r) + 0);
        const b1r = fr(a1r + tr), b1i = fr(0 + ti);
        const b3r = fr(a1r - tr), b3i = fr(0 - ti);

        tr = fr(fr(w2r1 * a7r) + 0);
        ti = fr(fr(w2i1 * a7r) + 0);
        const b5r = fr(a5r + tr), b5i = fr(0 + ti);
        const b7r = fr(a5r - tr), b7i = fr(0 - ti);

        // Stage 3 -> SoA re/im
        const v4 = fr(b4r + 0);
        re[k] = fr(b0r + v4); im[k] = 0;
        re[k + 4] = fr(b0r - v4); im[k + 4] = 0;

        tr = fr(fr(w4r1 * b5r) - fr(w4i1 * b5i));
        ti = fr(fr(w4r1 * b5i) + fr(w4i1 * b5r));
        re[k + 1] = fr(b1r + tr); im[k + 1] = fr(b1i + ti);
        re[k + 5] = fr(b1r - tr); im[k + 5] = fr(b1i - ti);

        tr = fr(fr(w4r2 * b6r) + 0);
        ti = fr(fr(w4i2 * b6r) + 0);
        re[k + 2] = fr(b2r + tr); im[k + 2] = fr(0 + ti);
        re[k + 6] = fr(b2r - tr); im[k + 6] = fr(0 - ti);

        tr = fr(fr(w4r3 * b7r) - fr(w4i3 * b7i));
        ti = fr(fr(w4r3 * b7i) + fr(w4i3 * b7r));
        re[k + 3] = fr(b3r + tr); im[k + 3] = fr(b3i + ti);
        re[k + 7] = fr(b3r - tr); im[k + 7] = fr(b3i - ti);
      }
    } else {
      for (let m = 0; m < mCount; m++) {
        const b = bitrev8[m];
        const k = m << 3;
        const p0 = in0 + b;
        const p4 = in4 + b;

        const x0 = fr(sig[p0] * winBr[k]);
        const x1 = fr(sig[p4] * winBr[k + 1]);
        const x2 = fr(sig[p0 + q2] * winBr[k + 2]);
        const x3 = fr(sig[p4 + q2] * winBr[k + 3]);
        const x4 = fr(sig[p0 + q1] * winBr[k + 4]);
        const x5 = fr(sig[p4 + q1] * winBr[k + 5]);
        const x6 = fr(sig[p0 + q3] * winBr[k + 6]);
        const x7 = fr(sig[p4 + q3] * winBr[k + 7]);

        let tr = fr(fr(w1r * x1) - w1i0), ti = fr(w1r0 + fr(w1i * x1));
        const a0r = fr(x0 + tr), a0i = fr(0 + ti), a1r = fr(x0 - tr), a1i = fr(0 - ti);
        tr = fr(fr(w1r * x3) - w1i0); ti = fr(w1r0 + fr(w1i * x3));
        const a2r = fr(x2 + tr), a2i = fr(0 + ti), a3r = fr(x2 - tr), a3i = fr(0 - ti);
        tr = fr(fr(w1r * x5) - w1i0); ti = fr(w1r0 + fr(w1i * x5));
        const a4r = fr(x4 + tr), a4i = fr(0 + ti), a5r = fr(x4 - tr), a5i = fr(0 - ti);
        tr = fr(fr(w1r * x7) - w1i0); ti = fr(w1r0 + fr(w1i * x7));
        const a6r = fr(x6 + tr), a6i = fr(0 + ti), a7r = fr(x6 - tr), a7i = fr(0 - ti);

        tr = fr(fr(w2r0 * a2r) - fr(w2i0 * a2i)); ti = fr(fr(w2r0 * a2i) + fr(w2i0 * a2r));
        const b0r = fr(a0r + tr), b0i = fr(a0i + ti), b2r = fr(a0r - tr), b2i = fr(a0i - ti);
        tr = fr(fr(w2r1 * a3r) - fr(w2i1 * a3i)); ti = fr(fr(w2r1 * a3i) + fr(w2i1 * a3r));
        const b1r = fr(a1r + tr), b1i = fr(a1i + ti), b3r = fr(a1r - tr), b3i = fr(a1i - ti);
        tr = fr(fr(w2r0 * a6r) - fr(w2i0 * a6i)); ti = fr(fr(w2r0 * a6i) + fr(w2i0 * a6r));
        const b4r = fr(a4r + tr), b4i = fr(a4i + ti), b6r = fr(a4r - tr), b6i = fr(a4i - ti);
        tr = fr(fr(w2r1 * a7r) - fr(w2i1 * a7i)); ti = fr(fr(w2r1 * a7i) + fr(w2i1 * a7r));
        const b5r = fr(a5r + tr), b5i = fr(a5i + ti), b7r = fr(a5r - tr), b7i = fr(a5i - ti);

        tr = fr(fr(w4r0 * b4r) - fr(w4i0 * b4i)); ti = fr(fr(w4r0 * b4i) + fr(w4i0 * b4r));
        re[k] = fr(b0r + tr); im[k] = fr(b0i + ti); re[k + 4] = fr(b0r - tr); im[k + 4] = fr(b0i - ti);
        tr = fr(fr(w4r1 * b5r) - fr(w4i1 * b5i)); ti = fr(fr(w4r1 * b5i) + fr(w4i1 * b5r));
        re[k + 1] = fr(b1r + tr); im[k + 1] = fr(b1i + ti); re[k + 5] = fr(b1r - tr); im[k + 5] = fr(b1i - ti);
        tr = fr(fr(w4r2 * b6r) - fr(w4i2 * b6i)); ti = fr(fr(w4r2 * b6i) + fr(w4i2 * b6r));
        re[k + 2] = fr(b2r + tr); im[k + 2] = fr(b2i + ti); re[k + 6] = fr(b2r - tr); im[k + 6] = fr(b2i - ti);
        tr = fr(fr(w4r3 * b7r) - fr(w4i3 * b7i)); ti = fr(fr(w4r3 * b7i) + fr(w4i3 * b7r));
        re[k + 3] = fr(b3r + tr); im[k + 3] = fr(b3i + ti); re[k + 7] = fr(b3r - tr); im[k + 7] = fr(b3i - ti);
      }
    }

    let s = 8;
    while ((s << 3) < frameSize) {
      fusedRadix4Soa(re, im, twRe, twIm, frameSize, s);
      s <<= 2;
    }

    if ((s << 3) === frameSize) {
      fusedFinalRadix8Out(re, im, twRe, twIm, spec, specBase, s);
    } else if ((s << 2) === frameSize) {
      const s2 = s << 1;
      const s3 = s + s2;
      const o1 = specBase + (s << 1);
      const o2 = specBase + (s2 << 1);
      const o3 = specBase + (s3 << 1);
      for (let j = 0; j < s; j++) {
        const w1r_ = twRe[s + j], w1i_ = twIm[s + j];
        const r0 = re[j], m0 = im[j], r1 = re[s + j], m1 = im[s + j];
        let tr = fr(fr(w1r_ * r1) - fr(w1i_ * m1)), ti = fr(fr(w1r_ * m1) + fr(w1i_ * r1));
        const a0r = fr(r0 + tr), a0i = fr(m0 + ti), a1r = fr(r0 - tr), a1i = fr(m0 - ti);
        const r2 = re[s2 + j], m2 = im[s2 + j], r3 = re[s3 + j], m3 = im[s3 + j];
        tr = fr(fr(w1r_ * r3) - fr(w1i_ * m3)); ti = fr(fr(w1r_ * m3) + fr(w1i_ * r3));
        const a2r = fr(r2 + tr), a2i = fr(m2 + ti), a3r = fr(r2 - tr), a3i = fr(m2 - ti);

        const j2 = j << 1;
        let w2r = twRe[s2 + j], w2i = twIm[s2 + j];
        tr = fr(fr(w2r * a2r) - fr(w2i * a2i)); ti = fr(fr(w2r * a2i) + fr(w2i * a2r));
        spec[specBase + j2] = fr(a0r + tr); spec[specBase + j2 + 1] = fr(a0i + ti);
        spec[o2 + j2] = fr(a0r - tr); spec[o2 + j2 + 1] = fr(a0i - ti);

        w2r = twRe[s2 + s + j]; w2i = twIm[s2 + s + j];
        tr = fr(fr(w2r * a3r) - fr(w2i * a3i)); ti = fr(fr(w2r * a3i) + fr(w2i * a3r));
        spec[o1 + j2] = fr(a1r + tr); spec[o1 + j2 + 1] = fr(a1i + ti);
        spec[o3 + j2] = fr(a1r - tr); spec[o3 + j2 + 1] = fr(a1i - ti);
      }
    } else {
      const o1 = specBase + (s << 1);
      for (let j = 0; j < s; j++) {
        const wr = twRe[s + j], wi = twIm[s + j];
        const r0 = re[j], m0 = im[j], r1 = re[s + j], m1 = im[s + j];
        const tr = fr(fr(wr * r1) - fr(wi * m1)), ti = fr(fr(wr * m1) + fr(wi * r1));
        const j2 = j << 1;
        spec[specBase + j2] = fr(r0 + tr); spec[specBase + j2 + 1] = fr(m0 + ti);
        spec[o1 + j2] = fr(r0 - tr); spec[o1 + j2 + 1] = fr(m0 - ti);
      }
    }
  }

  return spec;
}
