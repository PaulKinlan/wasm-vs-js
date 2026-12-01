// Track B JavaScript optimization for audio.fft.v1 / fft-kernel / multilang-wasm:
// 1. Lazily caches the exact four-term f32 Taylor twiddle recurrence in flat
//    Float32Arrays for stages step = 1..256 (0 ULP drift vs Track A).
// 2. Fuses stages step = 1, 2, 4 into a single 8-element register-resident pass.
// 3. Fuses stage pairs (8, 16), (32, 64), (128, 256) into radix-4 passes,
//    collapsing 9 memory passes over 512 floats into 4 passes.
// 4. Also provides sumU32Opt (8-way unrolled modulo-2^32 sum) for multilang-wasm.
// Equivalence class: bit-identical (0 ULP deviation, exact FNV-1a digest 0x9244318b).

const fr = Math.fround;
const F32_PI = fr(3.14159265358979323846);
const F32_HALF_PI = fr(1.57079632679489661923);
const F32_TWO_PI = fr(2 * F32_PI);

function taylorSinF32(x) {
  while (x > F32_PI) x = fr(x - F32_TWO_PI);
  while (x < -F32_PI) x = fr(x + F32_TWO_PI);
  const x2 = fr(x * x);
  const x3 = fr(x * x2);
  const x5 = fr(x3 * x2);
  const x7 = fr(x5 * x2);
  return fr(fr(fr(x - fr(x3 / fr(6))) + fr(x5 / fr(120))) - fr(x7 / fr(5040)));
}

function taylorCosF32(x) {
  return taylorSinF32(fr(x + F32_HALF_PI));
}

const MAX_CACHED_STEP = 256;
const twRe = new Float32Array(MAX_CACHED_STEP * 2);
const twIm = new Float32Array(MAX_CACHED_STEP * 2);
let twReady = false;

function initTwiddles() {
  for (let step = 1; step <= MAX_CACHED_STEP; step <<= 1) {
    const angle = fr(-F32_PI / fr(step));
    const wReal = taylorCosF32(angle);
    const wImag = taylorSinF32(angle);
    let cwR = fr(1);
    let cwI = fr(0);
    for (let j = 0; j < step; j++) {
      twRe[step + j] = cwR;
      twIm[step + j] = cwI;
      const nwR = fr(fr(cwR * wReal) - fr(cwI * wImag));
      const nwI = fr(fr(cwR * wImag) + fr(cwI * wReal));
      cwR = nwR;
      cwI = nwI;
    }
  }
  twReady = true;
}

function fusedRadix4Stage(real, imag, len, s) {
  const s2 = s << 1;
  const s3 = s + s2;
  const block = s << 2;
  const t1 = s;
  const t2a = s2;
  const t2b = s2 + s;
  for (let i = 0; i < len; i += block) {
    const i0 = i;
    const i1 = i + s;
    const i2 = i + s2;
    const i3 = i + s3;
    for (let j = 0; j < s; j++) {
      const w1r = twRe[t1 + j];
      const w1i = twIm[t1 + j];
      const p0 = i0 + j;
      const p1 = i1 + j;
      const p2 = i2 + j;
      const p3 = i3 + j;

      const r0 = real[p0];
      const m0 = imag[p0];
      const r1 = real[p1];
      const m1 = imag[p1];
      let tr = fr(fr(r1 * w1r) - fr(m1 * w1i));
      let ti = fr(fr(r1 * w1i) + fr(m1 * w1r));
      const a0r = fr(r0 + tr);
      const a0i = fr(m0 + ti);
      const a1r = fr(r0 - tr);
      const a1i = fr(m0 - ti);

      const r2 = real[p2];
      const m2 = imag[p2];
      const r3 = real[p3];
      const m3 = imag[p3];
      tr = fr(fr(r3 * w1r) - fr(m3 * w1i));
      ti = fr(fr(r3 * w1i) + fr(m3 * w1r));
      const a2r = fr(r2 + tr);
      const a2i = fr(m2 + ti);
      const a3r = fr(r2 - tr);
      const a3i = fr(m2 - ti);

      const w2ar = twRe[t2a + j];
      const w2ai = twIm[t2a + j];
      tr = fr(fr(a2r * w2ar) - fr(a2i * w2ai));
      ti = fr(fr(a2r * w2ai) + fr(a2i * w2ar));
      real[p0] = fr(a0r + tr);
      imag[p0] = fr(a0i + ti);
      real[p2] = fr(a0r - tr);
      imag[p2] = fr(a0i - ti);

      const w2br = twRe[t2b + j];
      const w2bi = twIm[t2b + j];
      tr = fr(fr(a3r * w2br) - fr(a3i * w2bi));
      ti = fr(fr(a3r * w2bi) + fr(a3i * w2br));
      real[p1] = fr(a1r + tr);
      imag[p1] = fr(a1i + ti);
      real[p3] = fr(a1r - tr);
      imag[p3] = fr(a1i - ti);
    }
  }
}

export function fftButterflyOptF32(real, imag, length) {
  if (length < 2) return;
  if (!twReady) initTwiddles();

  let step = 1;
  if (length >= 8 && (length & 7) === 0) {
    const w2r1 = twRe[3];
    const w2i1 = twIm[3];
    const w4r1 = twRe[5];
    const w4i1 = twIm[5];
    const w4r2 = twRe[6];
    const w4i2 = twIm[6];
    const w4r3 = twRe[7];
    const w4i3 = twIm[7];

    // Pass 1: Fused stages step = 1, 2, 4 in registers (8 elements per group)
    for (let i = 0; i < length; i += 8) {
      let r0 = real[i], m0 = imag[i];
      let r1 = real[i + 1], m1 = imag[i + 1];
      let r2 = real[i + 2], m2 = imag[i + 2];
      let r3 = real[i + 3], m3 = imag[i + 3];
      let r4 = real[i + 4], m4 = imag[i + 4];
      let r5 = real[i + 5], m5 = imag[i + 5];
      let r6 = real[i + 6], m6 = imag[i + 6];
      let r7 = real[i + 7], m7 = imag[i + 7];

      // Stage step = 1 (twiddle = 1 + 0i; preserve exact f32 signed-zero ops)
      let tr = fr(r1 - fr(m1 * 0));
      let ti = fr(fr(r1 * 0) + m1);
      let a0r = fr(r0 + tr), a0i = fr(m0 + ti);
      let a1r = fr(r0 - tr), a1i = fr(m0 - ti);

      tr = fr(r3 - fr(m3 * 0));
      ti = fr(fr(r3 * 0) + m3);
      let a2r = fr(r2 + tr), a2i = fr(m2 + ti);
      let a3r = fr(r2 - tr), a3i = fr(m2 - ti);

      tr = fr(r5 - fr(m5 * 0));
      ti = fr(fr(r5 * 0) + m5);
      let a4r = fr(r4 + tr), a4i = fr(m4 + ti);
      let a5r = fr(r4 - tr), a5i = fr(m4 - ti);

      tr = fr(r7 - fr(m7 * 0));
      ti = fr(fr(r7 * 0) + m7);
      let a6r = fr(r6 + tr), a6i = fr(m6 + ti);
      let a7r = fr(r6 - tr), a7i = fr(m6 - ti);

      // Stage step = 2 (j=0: 1+0i, j=1: w2r1 + i*w2i1)
      tr = fr(a2r - fr(a2i * 0));
      ti = fr(fr(a2r * 0) + a2i);
      const b0r = fr(a0r + tr), b0i = fr(a0i + ti);
      const b2r = fr(a0r - tr), b2i = fr(a0i - ti);

      tr = fr(fr(a3r * w2r1) - fr(a3i * w2i1));
      ti = fr(fr(a3r * w2i1) + fr(a3i * w2r1));
      const b1r = fr(a1r + tr), b1i = fr(a1i + ti);
      const b3r = fr(a1r - tr), b3i = fr(a1i - ti);

      tr = fr(a6r - fr(a6i * 0));
      ti = fr(fr(a6r * 0) + a6i);
      const b4r = fr(a4r + tr), b4i = fr(a4i + ti);
      const b6r = fr(a4r - tr), b6i = fr(a4i - ti);

      tr = fr(fr(a7r * w2r1) - fr(a7i * w2i1));
      ti = fr(fr(a7r * w2i1) + fr(a7i * w2r1));
      const b5r = fr(a5r + tr), b5i = fr(a5i + ti);
      const b7r = fr(a5r - tr), b7i = fr(a5i - ti);

      // Stage step = 4 (j=0: 1+0i, j=1..3: w4r1..3)
      tr = fr(b4r - fr(b4i * 0));
      ti = fr(fr(b4r * 0) + b4i);
      real[i] = fr(b0r + tr);
      imag[i] = fr(b0i + ti);
      real[i + 4] = fr(b0r - tr);
      imag[i + 4] = fr(b0i - ti);

      tr = fr(fr(b5r * w4r1) - fr(b5i * w4i1));
      ti = fr(fr(b5r * w4i1) + fr(b5i * w4r1));
      real[i + 1] = fr(b1r + tr);
      imag[i + 1] = fr(b1i + ti);
      real[i + 5] = fr(b1r - tr);
      imag[i + 5] = fr(b1i - ti);

      tr = fr(fr(b6r * w4r2) - fr(b6i * w4i2));
      ti = fr(fr(b6r * w4i2) + fr(b6i * w4r2));
      real[i + 2] = fr(b2r + tr);
      imag[i + 2] = fr(b2i + ti);
      real[i + 6] = fr(b2r - tr);
      imag[i + 6] = fr(b2i - ti);

      tr = fr(fr(b7r * w4r3) - fr(b7i * w4i3));
      ti = fr(fr(b7r * w4i3) + fr(b7i * w4r3));
      real[i + 3] = fr(b3r + tr);
      imag[i + 3] = fr(b3i + ti);
      real[i + 7] = fr(b3r - tr);
      imag[i + 7] = fr(b3i - ti);
    }
    step = 8;

    // Fused radix-4 pairs: (8, 16), (32, 64), (128, 256)
    while ((step << 2) <= length && (step << 1) <= MAX_CACHED_STEP && (length & ((step << 2) - 1)) === 0) {
      fusedRadix4Stage(real, imag, length, step);
      step <<= 2;
    }

    // Remaining single cached stage <= 256
    for (; step < length && step <= MAX_CACHED_STEP; step <<= 1) {
      const tBase = step;
      for (let i = 0; i < length; i += step << 1) {
        const iStep = i + step;
        for (let j = 0; j < step; j++) {
          const u = i + j;
          const v = iStep + j;
          const wr = twRe[tBase + j];
          const wi = twIm[tBase + j];
          const rv = real[v];
          const mv = imag[v];
          const tr = fr(fr(rv * wr) - fr(mv * wi));
          const ti = fr(fr(rv * wi) + fr(mv * wr));
          const ru = real[u];
          const mu = imag[u];
          real[v] = fr(ru - tr);
          imag[v] = fr(mu - ti);
          real[u] = fr(ru + tr);
          imag[u] = fr(mu + ti);
        }
      }
    }
  }

  // Fallback for arbitrary lengths > 512
  for (; step < length; step <<= 1) {
    const angle = fr(-F32_PI / fr(step));
    const wReal = taylorCosF32(angle);
    const wImag = taylorSinF32(angle);
    for (let i = 0; i < length; i += step << 1) {
      let cwR = fr(1);
      let cwI = fr(0);
      for (let j = 0; j < step; j++) {
        const u = i + j;
        const v = i + j + step;
        const rv = real[v];
        const mv = imag[v];
        const tr = fr(fr(rv * cwR) - fr(mv * cwI));
        const ti = fr(fr(rv * cwI) + fr(mv * cwR));
        const ru = real[u];
        const mu = imag[u];
        real[v] = fr(ru - tr);
        imag[v] = fr(mu - ti);
        real[u] = fr(ru + tr);
        imag[u] = fr(mu + ti);
        const nwR = fr(fr(cwR * wReal) - fr(cwI * wImag));
        const nwI = fr(fr(cwR * wImag) + fr(cwI * wReal));
        cwR = nwR;
        cwI = nwI;
      }
    }
  }
}

export function sumU32Opt(data) {
  const len = data.length;
  let s0 = 0, s1 = 0, s2 = 0, s3 = 0;
  let s4 = 0, s5 = 0, s6 = 0, s7 = 0;
  const n = len & ~7;
  for (let i = 0; i < n; i += 8) {
    s0 = (s0 + data[i]) | 0;
    s1 = (s1 + data[i + 1]) | 0;
    s2 = (s2 + data[i + 2]) | 0;
    s3 = (s3 + data[i + 3]) | 0;
    s4 = (s4 + data[i + 4]) | 0;
    s5 = (s5 + data[i + 5]) | 0;
    s6 = (s6 + data[i + 6]) | 0;
    s7 = (s7 + data[i + 7]) | 0;
  }
  let total = (((s0 + s1) | 0) + ((s2 + s3) | 0) + ((s4 + s5) | 0) + ((s6 + s7) | 0)) | 0;
  for (let i = n; i < len; i++) total = (total + data[i]) | 0;
  return total >>> 0;
}
