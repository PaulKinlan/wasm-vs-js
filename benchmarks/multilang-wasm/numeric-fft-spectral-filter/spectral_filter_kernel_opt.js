// Track B optimized JavaScript kernel for numeric.fft-spectral-filter.v1.
//
// 100% bit-identical to runPipelineJs() in benchmarks/base/numeric-fft-spectral-filter/workload.js:
//   - Split real/imag Float32Array (SoA) workspace reused across calls (zero per-call allocation)
//   - Precomputed bit-reversal index table cached per N
//   - Fuses Hann window + forward bit-reversal + first 3 radix-2 stages (len=2, 4, 8) in registers
//     (exact IEEE-754 f32 evaluation order, eliminating 3 full 512 KiB array sweeps)
//   - Fuses spectral gain + conjugate + inverse bit-reversal + first 3 inverse radix-2 stages
//     (len=2, 4, 8) in registers
//   - Pre-splits twiddle cosines/sines into contiguous SoA Float32Arrays and 4x-unrolls butterfly
//     stages len >= 16, fusing final conjugate + 1/N scale directly into the last stage (len=N).

const _cache = new Map();

function getPlan(n, twiddles) {
  let plan = _cache.get(n);
  if (plan && plan.twiddlesRef === twiddles) return plan;

  const bitRev = new Int32Array(n);
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >>> 1;
    while ((j & bit) !== 0) {
      j ^= bit;
      bit >>>= 1;
    }
    j ^= bit;
    bitRev[i] = j;
  }

  const twCount = n - 1;
  const twC = new Float32Array(twCount);
  const twS = new Float32Array(twCount);
  for (let i = 0; i < twCount; i++) {
    twC[i] = twiddles[i << 1];
    twS[i] = twiddles[(i << 1) | 1];
  }

  plan = {
    twiddlesRef: twiddles,
    bitRev,
    twC,
    twS,
    reA: new Float32Array(n),
    imA: new Float32Array(n),
    reB: new Float32Array(n),
    imB: new Float32Array(n),
    out: new Float32Array(n * 2),
  };
  _cache.set(n, plan);
  return plan;
}

// Stages len = 16 .. maxLen (inclusive) over split SoA arrays (re, im).
function fftStagesFrom16(re, im, n, twC, twS, maxLen) {
  const fr = Math.fround;
  let twStart = 7; // 1 + 2 + 4 twiddles consumed by len = 2, 4, 8
  for (let len = 16; len <= maxLen; len <<= 1) {
    const half = len >>> 1;
    for (let start = 0; start < n; start += len) {
      let tw = twStart;
      let e = start;
      const eEnd = start + half;
      while (e < eEnd) {
        const o0 = e + half;
        const wc0 = twC[tw], ws0 = twS[tw];
        const er0 = re[e], ei0 = im[e], or0 = re[o0], oi0 = im[o0];
        const tr0 = fr(fr(wc0 * or0) - fr(ws0 * oi0));
        const ti0 = fr(fr(wc0 * oi0) + fr(ws0 * or0));
        re[e] = fr(er0 + tr0); im[e] = fr(ei0 + ti0);
        re[o0] = fr(er0 - tr0); im[o0] = fr(ei0 - ti0);

        const e1 = e + 1, o1 = o0 + 1;
        const wc1 = twC[tw + 1], ws1 = twS[tw + 1];
        const er1 = re[e1], ei1 = im[e1], or1 = re[o1], oi1 = im[o1];
        const tr1 = fr(fr(wc1 * or1) - fr(ws1 * oi1));
        const ti1 = fr(fr(wc1 * oi1) + fr(ws1 * or1));
        re[e1] = fr(er1 + tr1); im[e1] = fr(ei1 + ti1);
        re[o1] = fr(er1 - tr1); im[o1] = fr(ei1 - ti1);

        const e2 = e + 2, o2 = o0 + 2;
        const wc2 = twC[tw + 2], ws2 = twS[tw + 2];
        const er2 = re[e2], ei2 = im[e2], or2 = re[o2], oi2 = im[o2];
        const tr2 = fr(fr(wc2 * or2) - fr(ws2 * oi2));
        const ti2 = fr(fr(wc2 * oi2) + fr(ws2 * or2));
        re[e2] = fr(er2 + tr2); im[e2] = fr(ei2 + ti2);
        re[o2] = fr(er2 - tr2); im[o2] = fr(ei2 - ti2);

        const e3 = e + 3, o3 = o0 + 3;
        const wc3 = twC[tw + 3], ws3 = twS[tw + 3];
        const er3 = re[e3], ei3 = im[e3], or3 = re[o3], oi3 = im[o3];
        const tr3 = fr(fr(wc3 * or3) - fr(ws3 * oi3));
        const ti3 = fr(fr(wc3 * oi3) + fr(ws3 * or3));
        re[e3] = fr(er3 + tr3); im[e3] = fr(ei3 + ti3);
        re[o3] = fr(er3 - tr3); im[o3] = fr(ei3 - ti3);

        tw += 4;
        e += 4;
      }
    }
    twStart += half;
  }
  return twStart;
}

export function runSpectralFilterOpt(signal, window, twiddles, gains, outArg) {
  const n = signal.length;
  const fr = Math.fround;
  const plan = getPlan(n, twiddles);
  const { bitRev, twC, twS, reA, imA, reB, imB } = plan;
  const out = outArg ?? plan.out;

  // Hoist the 7 twiddle pairs for len = 2 (idx 0), len = 4 (idx 1..2), len = 8 (idx 3..6)
  const w2c0 = twC[0], w2s0 = twS[0];
  const w4c0 = twC[1], w4s0 = twS[1], w4c1 = twC[2], w4s1 = twS[2];
  const w8c0 = twC[3], w8s0 = twS[3], w8c1 = twC[4], w8s1 = twS[4];
  const w8c2 = twC[5], w8s2 = twS[5], w8c3 = twC[6], w8s3 = twS[6];

  // 1. Fused Hann window + forward bit-reversal + radix-2 stages len = 2, 4, 8 in registers
  // Note: bitRev is an involution (bitRev[bitRev[k]] === k), so reading source index bitRev[b+m]
  // populates slot b+m in exact bit-reversed order sequentially!
  for (let b = 0; b < n; b += 8) {
    const s0 = bitRev[b],     s1 = bitRev[b + 1], s2 = bitRev[b + 2], s3 = bitRev[b + 3];
    const s4 = bitRev[b + 4], s5 = bitRev[b + 5], s6 = bitRev[b + 6], s7 = bitRev[b + 7];

    let r0 = fr(signal[s0] * window[s0]), i0 = 0;
    let r1 = fr(signal[s1] * window[s1]), i1 = 0;
    let r2 = fr(signal[s2] * window[s2]), i2 = 0;
    let r3 = fr(signal[s3] * window[s3]), i3 = 0;
    let r4 = fr(signal[s4] * window[s4]), i4 = 0;
    let r5 = fr(signal[s5] * window[s5]), i5 = 0;
    let r6 = fr(signal[s6] * window[s6]), i6 = 0;
    let r7 = fr(signal[s7] * window[s7]), i7 = 0;

    // Stage len = 2
    let tr = fr(fr(w2c0 * r1) - fr(w2s0 * i1)), ti = fr(fr(w2c0 * i1) + fr(w2s0 * r1));
    r1 = fr(r0 - tr); i1 = fr(i0 - ti); r0 = fr(r0 + tr); i0 = fr(i0 + ti);

    tr = fr(fr(w2c0 * r3) - fr(w2s0 * i3)); ti = fr(fr(w2c0 * i3) + fr(w2s0 * r3));
    r3 = fr(r2 - tr); i3 = fr(i2 - ti); r2 = fr(r2 + tr); i2 = fr(i2 + ti);

    tr = fr(fr(w2c0 * r5) - fr(w2s0 * i5)); ti = fr(fr(w2c0 * i5) + fr(w2s0 * r5));
    r5 = fr(r4 - tr); i5 = fr(i4 - ti); r4 = fr(r4 + tr); i4 = fr(i4 + ti);

    tr = fr(fr(w2c0 * r7) - fr(w2s0 * i7)); ti = fr(fr(w2c0 * i7) + fr(w2s0 * r7));
    r7 = fr(r6 - tr); i7 = fr(i6 - ti); r6 = fr(r6 + tr); i6 = fr(i6 + ti);

    // Stage len = 4
    tr = fr(fr(w4c0 * r2) - fr(w4s0 * i2)); ti = fr(fr(w4c0 * i2) + fr(w4s0 * r2));
    r2 = fr(r0 - tr); i2 = fr(i0 - ti); r0 = fr(r0 + tr); i0 = fr(i0 + ti);

    tr = fr(fr(w4c1 * r3) - fr(w4s1 * i3)); ti = fr(fr(w4c1 * i3) + fr(w4s1 * r3));
    r3 = fr(r1 - tr); i3 = fr(i1 - ti); r1 = fr(r1 + tr); i1 = fr(i1 + ti);

    tr = fr(fr(w4c0 * r6) - fr(w4s0 * i6)); ti = fr(fr(w4c0 * i6) + fr(w4s0 * r6));
    r6 = fr(r4 - tr); i6 = fr(i4 - ti); r4 = fr(r4 + tr); i4 = fr(i4 + ti);

    tr = fr(fr(w4c1 * r7) - fr(w4s1 * i7)); ti = fr(fr(w4c1 * i7) + fr(w4s1 * r7));
    r7 = fr(r5 - tr); i7 = fr(i5 - ti); r5 = fr(r5 + tr); i5 = fr(i5 + ti);

    // Stage len = 8
    tr = fr(fr(w8c0 * r4) - fr(w8s0 * i4)); ti = fr(fr(w8c0 * i4) + fr(w8s0 * r4));
    reA[b]     = fr(r0 + tr); imA[b]     = fr(i0 + ti);
    reA[b + 4] = fr(r0 - tr); imA[b + 4] = fr(i0 - ti);

    tr = fr(fr(w8c1 * r5) - fr(w8s1 * i5)); ti = fr(fr(w8c1 * i5) + fr(w8s1 * r5));
    reA[b + 1] = fr(r1 + tr); imA[b + 1] = fr(i1 + ti);
    reA[b + 5] = fr(r1 - tr); imA[b + 5] = fr(i1 - ti);

    tr = fr(fr(w8c2 * r6) - fr(w8s2 * i6)); ti = fr(fr(w8c2 * i6) + fr(w8s2 * r6));
    reA[b + 2] = fr(r2 + tr); imA[b + 2] = fr(i2 + ti);
    reA[b + 6] = fr(r2 - tr); imA[b + 6] = fr(i2 - ti);

    tr = fr(fr(w8c3 * r7) - fr(w8s3 * i7)); ti = fr(fr(w8c3 * i7) + fr(w8s3 * r7));
    reA[b + 3] = fr(r3 + tr); imA[b + 3] = fr(i3 + ti);
    reA[b + 7] = fr(r3 - tr); imA[b + 7] = fr(i3 - ti);
  }

  // 2. Remaining forward FFT stages (len = 16 .. n)
  fftStagesFrom16(reA, imA, n, twC, twS, n);

  // 3. Fused spectral gain + conjugate + inverse bit-reversal + radix-2 stages len = 2, 4, 8
  for (let b = 0; b < n; b += 8) {
    const s0 = bitRev[b],     s1 = bitRev[b + 1], s2 = bitRev[b + 2], s3 = bitRev[b + 3];
    const s4 = bitRev[b + 4], s5 = bitRev[b + 5], s6 = bitRev[b + 6], s7 = bitRev[b + 7];

    const g0 = gains[s0], g1 = gains[s1], g2 = gains[s2], g3 = gains[s3];
    const g4 = gains[s4], g5 = gains[s5], g6 = gains[s6], g7 = gains[s7];

    let r0 = fr(reA[s0] * g0), i0 = fr(-fr(imA[s0] * g0));
    let r1 = fr(reA[s1] * g1), i1 = fr(-fr(imA[s1] * g1));
    let r2 = fr(reA[s2] * g2), i2 = fr(-fr(imA[s2] * g2));
    let r3 = fr(reA[s3] * g3), i3 = fr(-fr(imA[s3] * g3));
    let r4 = fr(reA[s4] * g4), i4 = fr(-fr(imA[s4] * g4));
    let r5 = fr(reA[s5] * g5), i5 = fr(-fr(imA[s5] * g5));
    let r6 = fr(reA[s6] * g6), i6 = fr(-fr(imA[s6] * g6));
    let r7 = fr(reA[s7] * g7), i7 = fr(-fr(imA[s7] * g7));

    // Stage len = 2
    let tr = fr(fr(w2c0 * r1) - fr(w2s0 * i1)), ti = fr(fr(w2c0 * i1) + fr(w2s0 * r1));
    r1 = fr(r0 - tr); i1 = fr(i0 - ti); r0 = fr(r0 + tr); i0 = fr(i0 + ti);

    tr = fr(fr(w2c0 * r3) - fr(w2s0 * i3)); ti = fr(fr(w2c0 * i3) + fr(w2s0 * r3));
    r3 = fr(r2 - tr); i3 = fr(i2 - ti); r2 = fr(r2 + tr); i2 = fr(i2 + ti);

    tr = fr(fr(w2c0 * r5) - fr(w2s0 * i5)); ti = fr(fr(w2c0 * i5) + fr(w2s0 * r5));
    r5 = fr(r4 - tr); i5 = fr(i4 - ti); r4 = fr(r4 + tr); i4 = fr(i4 + ti);

    tr = fr(fr(w2c0 * r7) - fr(w2s0 * i7)); ti = fr(fr(w2c0 * i7) + fr(w2s0 * r7));
    r7 = fr(r6 - tr); i7 = fr(i6 - ti); r6 = fr(r6 + tr); i6 = fr(i6 + ti);

    // Stage len = 4
    tr = fr(fr(w4c0 * r2) - fr(w4s0 * i2)); ti = fr(fr(w4c0 * i2) + fr(w4s0 * r2));
    r2 = fr(r0 - tr); i2 = fr(i0 - ti); r0 = fr(r0 + tr); i0 = fr(i0 + ti);

    tr = fr(fr(w4c1 * r3) - fr(w4s1 * i3)); ti = fr(fr(w4c1 * i3) + fr(w4s1 * r3));
    r3 = fr(r1 - tr); i3 = fr(i1 - ti); r1 = fr(r1 + tr); i1 = fr(i1 + ti);

    tr = fr(fr(w4c0 * r6) - fr(w4s0 * i6)); ti = fr(fr(w4c0 * i6) + fr(w4s0 * r6));
    r6 = fr(r4 - tr); i6 = fr(i4 - ti); r4 = fr(r4 + tr); i4 = fr(i4 + ti);

    tr = fr(fr(w4c1 * r7) - fr(w4s1 * i7)); ti = fr(fr(w4c1 * i7) + fr(w4s1 * r7));
    r7 = fr(r5 - tr); i7 = fr(i5 - ti); r5 = fr(r5 + tr); i5 = fr(i5 + ti);

    // Stage len = 8
    tr = fr(fr(w8c0 * r4) - fr(w8s0 * i4)); ti = fr(fr(w8c0 * i4) + fr(w8s0 * r4));
    reB[b]     = fr(r0 + tr); imB[b]     = fr(i0 + ti);
    reB[b + 4] = fr(r0 - tr); imB[b + 4] = fr(i0 - ti);

    tr = fr(fr(w8c1 * r5) - fr(w8s1 * i5)); ti = fr(fr(w8c1 * i5) + fr(w8s1 * r5));
    reB[b + 1] = fr(r1 + tr); imB[b + 1] = fr(i1 + ti);
    reB[b + 5] = fr(r1 - tr); imB[b + 5] = fr(i1 - ti);

    tr = fr(fr(w8c2 * r6) - fr(w8s2 * i6)); ti = fr(fr(w8c2 * i6) + fr(w8s2 * r6));
    reB[b + 2] = fr(r2 + tr); imB[b + 2] = fr(i2 + ti);
    reB[b + 6] = fr(r2 - tr); imB[b + 6] = fr(i2 - ti);

    tr = fr(fr(w8c3 * r7) - fr(w8s3 * i7)); ti = fr(fr(w8c3 * i7) + fr(w8s3 * r7));
    reB[b + 3] = fr(r3 + tr); imB[b + 3] = fr(i3 + ti);
    reB[b + 7] = fr(r3 - tr); imB[b + 7] = fr(i3 - ti);
  }

  // 4. Inverse stages len = 16 .. n/2
  const halfN = n >>> 1;
  const twLast = fftStagesFrom16(reB, imB, n, twC, twS, halfN);

  // 5. Fused final stage (len = n) + conjugate + 1/N scale directly into interleaved output
  const scale = fr(1 / n);
  for (let j = 0; j < halfN; j++) {
    const wc = twC[twLast + j];
    const ws = twS[twLast + j];
    const er = reB[j], ei = imB[j];
    const or_ = reB[j + halfN], oi = imB[j + halfN];
    const tr = fr(fr(wc * or_) - fr(ws * oi));
    const ti = fr(fr(wc * oi) + fr(ws * or_));
    const eIdx = j << 1;
    const oIdx = (j + halfN) << 1;
    out[eIdx] = fr(fr(er + tr) * scale);
    out[eIdx + 1] = fr(fr(-fr(ei + ti)) * scale);
    out[oIdx] = fr(fr(er - tr) * scale);
    out[oIdx + 1] = fr(fr(-fr(ei - ti)) * scale);
  }

  return out;
}
