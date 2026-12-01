// stft_simd.ts - Track B AssemblyScript SIMD128 variant of audio-stft/stft.ts
// 1. Precomputes bit-reversed 8-sample index bases, pre-permutes the window
//    vector into SIMD quads, and deinterleaves twiddles into SoA layout once
//    per stft() call in the top 64 KiB of the 16 MiB linear memory.
// 2. Uses split (SoA) real/imag layout in scratch to eliminate intra-stage shuffles.
// 3. Fuses windowing + bit-reversal + stages 1..3 (half_len = 1, 2, 4) into Pass 1,
//    hoists s=8 radix-4 twiddles into SIMD registers, fuses intermediate stage
//    pairs into radix-4 passes, and fuses the final radix-8/4/2 stage with
//    interleaved v128 stores directly into spectrogram (4 total passes for N=1024).
// Strict IEEE-754 f32 evaluation order: 0 ULP deviation, bit-identical.

// High scratch area in top 64 KiB of 16 MiB linear memory [16711680..16777216)
const BITREV8_BASE: usize = 16711680; // 512 * u16 = 1024 bytes
const TW_RE_BASE: usize = 16712704;   // 4096 * f32 = 16384 bytes
const TW_IM_BASE: usize = 16729088;   // 4096 * f32 = 16384 bytes
const WIN_BR_BASE: usize = 16745472;  // 4096 * f32 = 16384 bytes
let cachedN: u32 = 0;

function fftRadix2Scalar(data: usize, n: u32, twiddle: usize): void {
  for (let i: u32 = 1, j: u32 = 0; i < n; i++) {
    let bit: u32 = n >> 1;
    for (; (j & bit) != 0; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const ri: usize = data + (<usize>i << 3);
      const rj: usize = data + (<usize>j << 3);
      const t0: f32 = load<f32>(ri);
      store<f32>(ri, load<f32>(rj));
      store<f32>(rj, t0);
      const t1: f32 = load<f32>(ri + 4);
      store<f32>(ri + 4, load<f32>(rj + 4));
      store<f32>(rj + 4, t1);
    }
  }
  let twIdx: u32 = 0;
  for (let len: u32 = 2; len <= n; len <<= 1) {
    const halfLen: u32 = len >> 1;
    for (let i: u32 = 0; i < n; i += len) {
      let tw: u32 = twIdx;
      for (let j: u32 = 0; j < halfLen; j++) {
        const wCos: f32 = load<f32>(twiddle + (<usize>tw << 2));
        const wSin: f32 = load<f32>(twiddle + (<usize>(tw + 1) << 2));
        tw += 2;
        const evenIdx: usize = data + (<usize>(i + j) << 3);
        const oddIdx: usize = data + (<usize>(i + j + halfLen) << 3);
        const evenRe: f32 = load<f32>(evenIdx);
        const evenIm: f32 = load<f32>(evenIdx + 4);
        const oddRe: f32 = load<f32>(oddIdx);
        const oddIm: f32 = load<f32>(oddIdx + 4);
        const tRe: f32 = wCos * oddRe - wSin * oddIm;
        const tIm: f32 = wCos * oddIm + wSin * oddRe;
        store<f32>(evenIdx, evenRe + tRe);
        store<f32>(evenIdx + 4, evenIm + tIm);
        store<f32>(oddIdx, evenRe - tRe);
        store<f32>(oddIdx + 4, evenIm - tIm);
      }
    }
    twIdx += halfLen * 2;
  }
}

function prepareTables(window: usize, twiddle: usize, n: u32): void {
  const mCount: u32 = n >> 3;
  if (cachedN != n) {
    let shift: u32 = 0;
    for (let tmp: u32 = mCount; tmp > 1; tmp >>= 1) shift++;
    for (let m: u32 = 0; m < mCount; m++) {
      let x: u32 = m;
      let r: u32 = 0;
      for (let b: u32 = 0; b < shift; b++) {
        r = (r << 1) | (x & 1);
        x >>= 1;
      }
      store<u16>(BITREV8_BASE + (<usize>m << 1), <u16>r);
    }
    cachedN = n;
  }

  const q1b: usize = <usize>(n >> 3) << 2;
  const q2b: usize = <usize>(n >> 2) << 2;
  const q4b: usize = <usize>(n >> 1) << 2;
  for (let m: u32 = 0; m < mCount; m++) {
    const bb: usize = <usize>load<u16>(BITREV8_BASE + (<usize>m << 1)) << 2;
    const dst: usize = WIN_BR_BASE + (<usize>m << 5);
    const w0: usize = window + bb;
    const w4: usize = w0 + q4b;
    store<f32>(dst, load<f32>(w0), 0);
    store<f32>(dst, load<f32>(w0 + q2b), 4);
    store<f32>(dst, load<f32>(w0 + q1b), 8);
    store<f32>(dst, load<f32>(w0 + q1b + q2b), 12);
    store<f32>(dst, load<f32>(w4), 16);
    store<f32>(dst, load<f32>(w4 + q2b), 20);
    store<f32>(dst, load<f32>(w4 + q1b), 24);
    store<f32>(dst, load<f32>(w4 + q1b + q2b), 28);
  }

  store<f32>(TW_RE_BASE + 4, load<f32>(twiddle, 0));
  store<f32>(TW_IM_BASE + 4, load<f32>(twiddle, 4));
  const pairs: u32 = n - 1;
  let p: u32 = 1;
  for (; p + 3 < pairs; p += 4) {
    const tp: usize = twiddle + (<usize>p << 3);
    const a: v128 = v128.load(tp, 0);
    const b: v128 = v128.load(tp, 16);
    const dstOff: usize = <usize>(p + 1) << 2;
    v128.store(TW_RE_BASE + dstOff, i32x4.shuffle(a, b, 0, 2, 4, 6));
    v128.store(TW_IM_BASE + dstOff, i32x4.shuffle(a, b, 1, 3, 5, 7));
  }
  for (; p < pairs; p++) {
    const tp: usize = twiddle + (<usize>p << 3);
    const dstOff: usize = <usize>(p + 1) << 2;
    store<f32>(TW_RE_BASE + dstOff, load<f32>(tp, 0));
    store<f32>(TW_IM_BASE + dstOff, load<f32>(tp, 4));
  }
}

@inline
function storeInterleaved(dst: usize, vr: v128, vi: v128): void {
  v128.store(dst, i32x4.shuffle(vr, vi, 0, 4, 1, 5), 0);
  v128.store(dst, i32x4.shuffle(vr, vi, 2, 6, 3, 7), 16);
}

@inline
function fusedRadix4S8(re: usize, im: usize, nBytes: usize): void {
  const w1r0: v128 = v128.load(TW_RE_BASE, 32);
  const w1i0: v128 = v128.load(TW_IM_BASE, 32);
  const w1r1: v128 = v128.load(TW_RE_BASE, 48);
  const w1i1: v128 = v128.load(TW_IM_BASE, 48);
  const w2r0: v128 = v128.load(TW_RE_BASE, 64);
  const w2i0: v128 = v128.load(TW_IM_BASE, 64);
  const w2r1: v128 = v128.load(TW_RE_BASE, 80);
  const w2i1: v128 = v128.load(TW_IM_BASE, 80);
  const w2r2: v128 = v128.load(TW_RE_BASE, 96);
  const w2i2: v128 = v128.load(TW_IM_BASE, 96);
  const w2r3: v128 = v128.load(TW_RE_BASE, 112);
  const w2i3: v128 = v128.load(TW_IM_BASE, 112);

  for (let ib: usize = 0; ib < nBytes; ib += 128) {
    const rp: usize = re + ib;
    const ip: usize = im + ib;

    // First half (lanes +0, +32, +64, +96 bytes)
    let br: v128 = v128.load(rp, 32);
    let bi: v128 = v128.load(ip, 32);
    let ar: v128 = v128.load(rp, 0);
    let ai: v128 = v128.load(ip, 0);
    let tr: v128 = f32x4.sub(f32x4.mul(w1r0, br), f32x4.mul(w1i0, bi));
    let ti: v128 = f32x4.add(f32x4.mul(w1r0, bi), f32x4.mul(w1i0, br));
    let a0r: v128 = f32x4.add(ar, tr);
    let a0i: v128 = f32x4.add(ai, ti);
    let a1r: v128 = f32x4.sub(ar, tr);
    let a1i: v128 = f32x4.sub(ai, ti);

    br = v128.load(rp, 96);
    bi = v128.load(ip, 96);
    ar = v128.load(rp, 64);
    ai = v128.load(ip, 64);
    tr = f32x4.sub(f32x4.mul(w1r0, br), f32x4.mul(w1i0, bi));
    ti = f32x4.add(f32x4.mul(w1r0, bi), f32x4.mul(w1i0, br));
    let a2r: v128 = f32x4.add(ar, tr);
    let a2i: v128 = f32x4.add(ai, ti);
    let a3r: v128 = f32x4.sub(ar, tr);
    let a3i: v128 = f32x4.sub(ai, ti);

    tr = f32x4.sub(f32x4.mul(w2r0, a2r), f32x4.mul(w2i0, a2i));
    ti = f32x4.add(f32x4.mul(w2r0, a2i), f32x4.mul(w2i0, a2r));
    v128.store(rp, f32x4.add(a0r, tr), 0);
    v128.store(rp, f32x4.sub(a0r, tr), 64);
    v128.store(ip, f32x4.add(a0i, ti), 0);
    v128.store(ip, f32x4.sub(a0i, ti), 64);

    tr = f32x4.sub(f32x4.mul(w2r2, a3r), f32x4.mul(w2i2, a3i));
    ti = f32x4.add(f32x4.mul(w2r2, a3i), f32x4.mul(w2i2, a3r));
    v128.store(rp, f32x4.add(a1r, tr), 32);
    v128.store(rp, f32x4.sub(a1r, tr), 96);
    v128.store(ip, f32x4.add(a1i, ti), 32);
    v128.store(ip, f32x4.sub(a1i, ti), 96);

    // Second half (lanes +16, +48, +80, +112 bytes)
    br = v128.load(rp, 48);
    bi = v128.load(ip, 48);
    ar = v128.load(rp, 16);
    ai = v128.load(ip, 16);
    tr = f32x4.sub(f32x4.mul(w1r1, br), f32x4.mul(w1i1, bi));
    ti = f32x4.add(f32x4.mul(w1r1, bi), f32x4.mul(w1i1, br));
    a0r = f32x4.add(ar, tr);
    a0i = f32x4.add(ai, ti);
    a1r = f32x4.sub(ar, tr);
    a1i = f32x4.sub(ai, ti);

    br = v128.load(rp, 112);
    bi = v128.load(ip, 112);
    ar = v128.load(rp, 80);
    ai = v128.load(ip, 80);
    tr = f32x4.sub(f32x4.mul(w1r1, br), f32x4.mul(w1i1, bi));
    ti = f32x4.add(f32x4.mul(w1r1, bi), f32x4.mul(w1i1, br));
    a2r = f32x4.add(ar, tr);
    a2i = f32x4.add(ai, ti);
    a3r = f32x4.sub(ar, tr);
    a3i = f32x4.sub(ai, ti);

    tr = f32x4.sub(f32x4.mul(w2r1, a2r), f32x4.mul(w2i1, a2i));
    ti = f32x4.add(f32x4.mul(w2r1, a2i), f32x4.mul(w2i1, a2r));
    v128.store(rp, f32x4.add(a0r, tr), 16);
    v128.store(rp, f32x4.sub(a0r, tr), 80);
    v128.store(ip, f32x4.add(a0i, ti), 16);
    v128.store(ip, f32x4.sub(a0i, ti), 80);

    tr = f32x4.sub(f32x4.mul(w2r3, a3r), f32x4.mul(w2i3, a3i));
    ti = f32x4.add(f32x4.mul(w2r3, a3i), f32x4.mul(w2i3, a3r));
    v128.store(rp, f32x4.add(a1r, tr), 48);
    v128.store(rp, f32x4.sub(a1r, tr), 112);
    v128.store(ip, f32x4.add(a1i, ti), 48);
    v128.store(ip, f32x4.sub(a1i, ti), 112);
  }
}

@inline
function fusedRadix4Soa(re: usize, im: usize, nBytes: usize, s: u32): void {
  const sb: usize = <usize>s << 2;
  const s2b: usize = sb << 1;
  const s3b: usize = sb + s2b;
  const blockB: usize = sb << 2;
  const tr1: usize = TW_RE_BASE + sb;
  const ti1: usize = TW_IM_BASE + sb;
  const tr2a: usize = TW_RE_BASE + s2b;
  const ti2a: usize = TW_IM_BASE + s2b;
  const tr2b: usize = TW_RE_BASE + s2b + sb;
  const ti2b: usize = TW_IM_BASE + s2b + sb;

  for (let ib: usize = 0; ib < nBytes; ib += blockB) {
    const r0p: usize = re + ib;
    const r1p: usize = r0p + sb;
    const r2p: usize = r0p + s2b;
    const r3p: usize = r0p + s3b;
    const i0p: usize = im + ib;
    const i1p: usize = i0p + sb;
    const i2p: usize = i0p + s2b;
    const i3p: usize = i0p + s3b;

    for (let jb: usize = 0; jb < sb; jb += 16) {
      const w1r: v128 = v128.load(tr1 + jb);
      const w1i: v128 = v128.load(ti1 + jb);

      let ar: v128 = v128.load(r0p + jb);
      let ai: v128 = v128.load(i0p + jb);
      let br: v128 = v128.load(r1p + jb);
      let bi: v128 = v128.load(i1p + jb);
      let tr: v128 = f32x4.sub(f32x4.mul(w1r, br), f32x4.mul(w1i, bi));
      let ti: v128 = f32x4.add(f32x4.mul(w1r, bi), f32x4.mul(w1i, br));
      const a0r: v128 = f32x4.add(ar, tr);
      const a0i: v128 = f32x4.add(ai, ti);
      const a1r: v128 = f32x4.sub(ar, tr);
      const a1i: v128 = f32x4.sub(ai, ti);

      ar = v128.load(r2p + jb);
      ai = v128.load(i2p + jb);
      br = v128.load(r3p + jb);
      bi = v128.load(i3p + jb);
      tr = f32x4.sub(f32x4.mul(w1r, br), f32x4.mul(w1i, bi));
      ti = f32x4.add(f32x4.mul(w1r, bi), f32x4.mul(w1i, br));
      const a2r: v128 = f32x4.add(ar, tr);
      const a2i: v128 = f32x4.add(ai, ti);
      const a3r: v128 = f32x4.sub(ar, tr);
      const a3i: v128 = f32x4.sub(ai, ti);

      const w2ar: v128 = v128.load(tr2a + jb);
      const w2ai: v128 = v128.load(ti2a + jb);
      tr = f32x4.sub(f32x4.mul(w2ar, a2r), f32x4.mul(w2ai, a2i));
      ti = f32x4.add(f32x4.mul(w2ar, a2i), f32x4.mul(w2ai, a2r));
      v128.store(r0p + jb, f32x4.add(a0r, tr));
      v128.store(r2p + jb, f32x4.sub(a0r, tr));
      v128.store(i0p + jb, f32x4.add(a0i, ti));
      v128.store(i2p + jb, f32x4.sub(a0i, ti));

      const w2br: v128 = v128.load(tr2b + jb);
      const w2bi: v128 = v128.load(ti2b + jb);
      tr = f32x4.sub(f32x4.mul(w2br, a3r), f32x4.mul(w2bi, a3i));
      ti = f32x4.add(f32x4.mul(w2br, a3i), f32x4.mul(w2bi, a3r));
      v128.store(r1p + jb, f32x4.add(a1r, tr));
      v128.store(r3p + jb, f32x4.sub(a1r, tr));
      v128.store(i1p + jb, f32x4.add(a1i, ti));
      v128.store(i3p + jb, f32x4.sub(a1i, ti));
    }
  }
}

@inline
function fusedFinalRadix8Out(re: usize, im: usize, spec: usize, s: u32): void {
  const sb: usize = <usize>s << 2;
  const s2b: usize = sb << 1;
  const s3b: usize = sb + s2b;
  const s4b: usize = sb << 2;
  const s5b: usize = s4b + sb;
  const s6b: usize = s4b + s2b;
  const s7b: usize = s4b + s3b;
  const tr1: usize = TW_RE_BASE + sb;
  const ti1: usize = TW_IM_BASE + sb;
  const tr2a: usize = TW_RE_BASE + s2b;
  const ti2a: usize = TW_IM_BASE + s2b;
  const tr2b: usize = TW_RE_BASE + s2b + sb;
  const ti2b: usize = TW_IM_BASE + s2b + sb;
  const tr4: usize = TW_RE_BASE + s4b;
  const ti4: usize = TW_IM_BASE + s4b;

  for (let jb: usize = 0; jb < sb; jb += 16) {
    const w1r: v128 = v128.load(tr1 + jb);
    const w1i: v128 = v128.load(ti1 + jb);
    const w2ar: v128 = v128.load(tr2a + jb);
    const w2ai: v128 = v128.load(ti2a + jb);
    const w2br: v128 = v128.load(tr2b + jb);
    const w2bi: v128 = v128.load(ti2b + jb);

    let ar: v128 = v128.load(re + jb);
    let ai: v128 = v128.load(im + jb);
    let br: v128 = v128.load(re + sb + jb);
    let bi: v128 = v128.load(im + sb + jb);
    let tr: v128 = f32x4.sub(f32x4.mul(w1r, br), f32x4.mul(w1i, bi));
    let ti: v128 = f32x4.add(f32x4.mul(w1r, bi), f32x4.mul(w1i, br));
    let a0r: v128 = f32x4.add(ar, tr);
    let a0i: v128 = f32x4.add(ai, ti);
    let a1r: v128 = f32x4.sub(ar, tr);
    let a1i: v128 = f32x4.sub(ai, ti);

    ar = v128.load(re + s2b + jb);
    ai = v128.load(im + s2b + jb);
    br = v128.load(re + s3b + jb);
    bi = v128.load(im + s3b + jb);
    tr = f32x4.sub(f32x4.mul(w1r, br), f32x4.mul(w1i, bi));
    ti = f32x4.add(f32x4.mul(w1r, bi), f32x4.mul(w1i, br));
    let a2r: v128 = f32x4.add(ar, tr);
    let a2i: v128 = f32x4.add(ai, ti);
    let a3r: v128 = f32x4.sub(ar, tr);
    let a3i: v128 = f32x4.sub(ai, ti);

    tr = f32x4.sub(f32x4.mul(w2ar, a2r), f32x4.mul(w2ai, a2i));
    ti = f32x4.add(f32x4.mul(w2ar, a2i), f32x4.mul(w2ai, a2r));
    const u0r: v128 = f32x4.add(a0r, tr);
    const u0i: v128 = f32x4.add(a0i, ti);
    const u2r: v128 = f32x4.sub(a0r, tr);
    const u2i: v128 = f32x4.sub(a0i, ti);

    tr = f32x4.sub(f32x4.mul(w2br, a3r), f32x4.mul(w2bi, a3i));
    ti = f32x4.add(f32x4.mul(w2br, a3i), f32x4.mul(w2bi, a3r));
    const u1r: v128 = f32x4.add(a1r, tr);
    const u1i: v128 = f32x4.add(a1i, ti);
    const u3r: v128 = f32x4.sub(a1r, tr);
    const u3i: v128 = f32x4.sub(a1i, ti);

    ar = v128.load(re + s4b + jb);
    ai = v128.load(im + s4b + jb);
    br = v128.load(re + s5b + jb);
    bi = v128.load(im + s5b + jb);
    tr = f32x4.sub(f32x4.mul(w1r, br), f32x4.mul(w1i, bi));
    ti = f32x4.add(f32x4.mul(w1r, bi), f32x4.mul(w1i, br));
    a0r = f32x4.add(ar, tr);
    a0i = f32x4.add(ai, ti);
    a1r = f32x4.sub(ar, tr);
    a1i = f32x4.sub(ai, ti);

    ar = v128.load(re + s6b + jb);
    ai = v128.load(im + s6b + jb);
    br = v128.load(re + s7b + jb);
    bi = v128.load(im + s7b + jb);
    tr = f32x4.sub(f32x4.mul(w1r, br), f32x4.mul(w1i, bi));
    ti = f32x4.add(f32x4.mul(w1r, bi), f32x4.mul(w1i, br));
    a2r = f32x4.add(ar, tr);
    a2i = f32x4.add(ai, ti);
    a3r = f32x4.sub(ar, tr);
    a3i = f32x4.sub(ai, ti);

    tr = f32x4.sub(f32x4.mul(w2ar, a2r), f32x4.mul(w2ai, a2i));
    ti = f32x4.add(f32x4.mul(w2ar, a2i), f32x4.mul(w2ai, a2r));
    const v0r: v128 = f32x4.add(a0r, tr);
    const v0i: v128 = f32x4.add(a0i, ti);
    const v2r: v128 = f32x4.sub(a0r, tr);
    const v2i: v128 = f32x4.sub(a0i, ti);

    tr = f32x4.sub(f32x4.mul(w2br, a3r), f32x4.mul(w2bi, a3i));
    ti = f32x4.add(f32x4.mul(w2br, a3i), f32x4.mul(w2bi, a3r));
    const v1r: v128 = f32x4.add(a1r, tr);
    const v1i: v128 = f32x4.add(a1i, ti);
    const v3r: v128 = f32x4.sub(a1r, tr);
    const v3i: v128 = f32x4.sub(a1i, ti);

    const jb2: usize = jb << 1;

    let w4r: v128 = v128.load(tr4 + jb);
    let w4i: v128 = v128.load(ti4 + jb);
    tr = f32x4.sub(f32x4.mul(w4r, v0r), f32x4.mul(w4i, v0i));
    ti = f32x4.add(f32x4.mul(w4r, v0i), f32x4.mul(w4i, v0r));
    storeInterleaved(spec + jb2, f32x4.add(u0r, tr), f32x4.add(u0i, ti));
    storeInterleaved(spec + (s4b << 1) + jb2, f32x4.sub(u0r, tr), f32x4.sub(u0i, ti));

    w4r = v128.load(tr4 + sb + jb);
    w4i = v128.load(ti4 + sb + jb);
    tr = f32x4.sub(f32x4.mul(w4r, v1r), f32x4.mul(w4i, v1i));
    ti = f32x4.add(f32x4.mul(w4r, v1i), f32x4.mul(w4i, v1r));
    storeInterleaved(spec + (sb << 1) + jb2, f32x4.add(u1r, tr), f32x4.add(u1i, ti));
    storeInterleaved(spec + (s5b << 1) + jb2, f32x4.sub(u1r, tr), f32x4.sub(u1i, ti));

    w4r = v128.load(tr4 + s2b + jb);
    w4i = v128.load(ti4 + s2b + jb);
    tr = f32x4.sub(f32x4.mul(w4r, v2r), f32x4.mul(w4i, v2i));
    ti = f32x4.add(f32x4.mul(w4r, v2i), f32x4.mul(w4i, v2r));
    storeInterleaved(spec + (s2b << 1) + jb2, f32x4.add(u2r, tr), f32x4.add(u2i, ti));
    storeInterleaved(spec + (s6b << 1) + jb2, f32x4.sub(u2r, tr), f32x4.sub(u2i, ti));

    w4r = v128.load(tr4 + s3b + jb);
    w4i = v128.load(ti4 + s3b + jb);
    tr = f32x4.sub(f32x4.mul(w4r, v3r), f32x4.mul(w4i, v3i));
    ti = f32x4.add(f32x4.mul(w4r, v3i), f32x4.mul(w4i, v3r));
    storeInterleaved(spec + (s3b << 1) + jb2, f32x4.add(u3r, tr), f32x4.add(u3i, ti));
    storeInterleaved(spec + (s7b << 1) + jb2, f32x4.sub(u3r, tr), f32x4.sub(u3i, ti));
  }
}

export function stft(
  input: usize,
  inputLen: u32,
  frameSize: u32,
  hopSize: u32,
  window: usize,
  twiddle: usize,
  scratch: usize,
  spectrogram: usize,
): void {
  const numFrames: u32 = 1 + (inputLen - frameSize) / hopSize;

  if (frameSize < 16 || frameSize > 4096 || (frameSize & (frameSize - 1)) != 0) {
    for (let frame: u32 = 0; frame < numFrames; frame++) {
      const offset: u32 = frame * hopSize;
      for (let i: u32 = 0; i < frameSize; i++) {
        const at: usize = scratch + (<usize>i << 3);
        store<f32>(
          at,
          load<f32>(input + (<usize>(offset + i) << 2)) * load<f32>(window + (<usize>i << 2)),
        );
        store<f32>(at + 4, 0.0);
      }
      fftRadix2Scalar(scratch, frameSize, twiddle);
      const specOffset: usize = <usize>(frame * frameSize * 2) << 2;
      for (let i: u32 = 0; i < frameSize * 2; i++) {
        store<f32>(spectrogram + specOffset + (<usize>i << 2), load<f32>(scratch + (<usize>i << 2)));
      }
    }
    return;
  }

  prepareTables(window, twiddle, frameSize);

  const nBytes: usize = <usize>frameSize << 2;
  const re: usize = scratch;
  const im: usize = scratch + nBytes;

  const w1r: v128 = v128.load32_splat(TW_RE_BASE + 4);
  const w1i: v128 = v128.load32_splat(TW_IM_BASE + 4);
  const w2r: v128 = v128.load64_splat(TW_RE_BASE + 8);
  const w2i: v128 = v128.load64_splat(TW_IM_BASE + 8);
  const w4r: v128 = v128.load(TW_RE_BASE + 16);
  const w4i: v128 = v128.load(TW_IM_BASE + 16);
  const vzero: v128 = f32x4.splat(0.0);

  const q1b: usize = <usize>(frameSize >> 3) << 2;
  const q2b: usize = <usize>(frameSize >> 2) << 2;
  const q3b: usize = q1b + q2b;
  const q4b: usize = <usize>(frameSize >> 1) << 2;
  const mCount: u32 = frameSize >> 3;
  const hopBytes: usize = <usize>hopSize << 2;
  const frameSpecBytes: usize = <usize>frameSize << 3;

  for (let frame: u32 = 0; frame < numFrames; frame++) {
    const in0: usize = input + <usize>frame * hopBytes;
    const in4: usize = in0 + q4b;
    const specF: usize = spectrogram + <usize>frame * frameSpecBytes;

    for (let m: u32 = 0; m < mCount; m++) {
      const bb: usize = <usize>load<u16>(BITREV8_BASE + (<usize>m << 1)) << 2;
      const kb: usize = <usize>m << 5;
      const p0: usize = in0 + bb;
      const p4: usize = in4 + bb;
      const wb: usize = WIN_BR_BASE + kb;

      let v0: v128 = v128.load32_splat(p0);
      v0 = f32x4.replace_lane(v0, 1, load<f32>(p0 + q2b));
      v0 = f32x4.replace_lane(v0, 2, load<f32>(p0 + q1b));
      v0 = f32x4.replace_lane(v0, 3, load<f32>(p0 + q3b));
      const ru1: v128 = f32x4.mul(v0, v128.load(wb, 0));

      let v4: v128 = v128.load32_splat(p4);
      v4 = f32x4.replace_lane(v4, 1, load<f32>(p4 + q2b));
      v4 = f32x4.replace_lane(v4, 2, load<f32>(p4 + q1b));
      v4 = f32x4.replace_lane(v4, 3, load<f32>(p4 + q3b));
      const rv1: v128 = f32x4.mul(v4, v128.load(wb, 16));

      const tr1: v128 = f32x4.sub(f32x4.mul(w1r, rv1), f32x4.mul(w1i, vzero));
      const ti1: v128 = f32x4.add(f32x4.mul(w1r, vzero), f32x4.mul(w1i, rv1));
      const rs1: v128 = f32x4.add(ru1, tr1);
      const rd1: v128 = f32x4.sub(ru1, tr1);
      const is1: v128 = f32x4.add(vzero, ti1);
      const id1: v128 = f32x4.sub(vzero, ti1);

      const ru2: v128 = i32x4.shuffle(rs1, rd1, 0, 4, 2, 6);
      const rv2: v128 = i32x4.shuffle(rs1, rd1, 1, 5, 3, 7);
      const iu2: v128 = i32x4.shuffle(is1, id1, 0, 4, 2, 6);
      const iv2: v128 = i32x4.shuffle(is1, id1, 1, 5, 3, 7);
      const tr2: v128 = f32x4.sub(f32x4.mul(w2r, rv2), f32x4.mul(w2i, iv2));
      const ti2: v128 = f32x4.add(f32x4.mul(w2r, iv2), f32x4.mul(w2i, rv2));
      const rs2: v128 = f32x4.add(ru2, tr2);
      const rd2: v128 = f32x4.sub(ru2, tr2);
      const is2: v128 = f32x4.add(iu2, ti2);
      const id2: v128 = f32x4.sub(iu2, ti2);

      const ru4: v128 = i32x4.shuffle(rs2, rd2, 0, 1, 4, 5);
      const rv4: v128 = i32x4.shuffle(rs2, rd2, 2, 3, 6, 7);
      const iu4: v128 = i32x4.shuffle(is2, id2, 0, 1, 4, 5);
      const iv4: v128 = i32x4.shuffle(is2, id2, 2, 3, 6, 7);
      const tr4: v128 = f32x4.sub(f32x4.mul(w4r, rv4), f32x4.mul(w4i, iv4));
      const ti4: v128 = f32x4.add(f32x4.mul(w4r, iv4), f32x4.mul(w4i, rv4));

      v128.store(re + kb, f32x4.add(ru4, tr4), 0);
      v128.store(re + kb, f32x4.sub(ru4, tr4), 16);
      v128.store(im + kb, f32x4.add(iu4, ti4), 0);
      v128.store(im + kb, f32x4.sub(iu4, ti4), 16);
    }

    let s: u32 = 8;
    if ((s << 3) < frameSize) {
      fusedRadix4S8(re, im, nBytes);
      s = 32;
    }
    while ((s << 3) < frameSize) {
      fusedRadix4Soa(re, im, nBytes, s);
      s <<= 2;
    }
    if ((s << 3) == frameSize) {
      fusedFinalRadix8Out(re, im, specF, s);
    } else if ((s << 2) == frameSize) {
      const sb: usize = <usize>s << 2;
      const s2b: usize = sb << 1;
      const s3b: usize = sb + s2b;
      const tr1: usize = TW_RE_BASE + sb;
      const ti1: usize = TW_IM_BASE + sb;
      const tr2a: usize = TW_RE_BASE + s2b;
      const ti2a: usize = TW_IM_BASE + s2b;
      const tr2b: usize = TW_RE_BASE + s2b + sb;
      const ti2b: usize = TW_IM_BASE + s2b + sb;
      for (let jb: usize = 0; jb < sb; jb += 16) {
        const w1r_: v128 = v128.load(tr1 + jb);
        const w1i_: v128 = v128.load(ti1 + jb);
        let ar: v128 = v128.load(re + jb);
        let ai: v128 = v128.load(im + jb);
        let br: v128 = v128.load(re + sb + jb);
        let bi: v128 = v128.load(im + sb + jb);
        let tr: v128 = f32x4.sub(f32x4.mul(w1r_, br), f32x4.mul(w1i_, bi));
        let ti: v128 = f32x4.add(f32x4.mul(w1r_, bi), f32x4.mul(w1i_, br));
        const a0r: v128 = f32x4.add(ar, tr);
        const a0i: v128 = f32x4.add(ai, ti);
        const a1r: v128 = f32x4.sub(ar, tr);
        const a1i: v128 = f32x4.sub(ai, ti);

        ar = v128.load(re + s2b + jb);
        ai = v128.load(im + s2b + jb);
        br = v128.load(re + s3b + jb);
        bi = v128.load(im + s3b + jb);
        tr = f32x4.sub(f32x4.mul(w1r_, br), f32x4.mul(w1i_, bi));
        ti = f32x4.add(f32x4.mul(w1r_, bi), f32x4.mul(w1i_, br));
        const a2r: v128 = f32x4.add(ar, tr);
        const a2i: v128 = f32x4.add(ai, ti);
        const a3r: v128 = f32x4.sub(ar, tr);
        const a3i: v128 = f32x4.sub(ai, ti);

        const jb2: usize = jb << 1;
        let wr: v128 = v128.load(tr2a + jb);
        let wi: v128 = v128.load(ti2a + jb);
        tr = f32x4.sub(f32x4.mul(wr, a2r), f32x4.mul(wi, a2i));
        ti = f32x4.add(f32x4.mul(wr, a2i), f32x4.mul(wi, a2r));
        storeInterleaved(specF + jb2, f32x4.add(a0r, tr), f32x4.add(a0i, ti));
        storeInterleaved(specF + (s2b << 1) + jb2, f32x4.sub(a0r, tr), f32x4.sub(a0i, ti));

        wr = v128.load(tr2b + jb);
        wi = v128.load(ti2b + jb);
        tr = f32x4.sub(f32x4.mul(wr, a3r), f32x4.mul(wi, a3i));
        ti = f32x4.add(f32x4.mul(wr, a3i), f32x4.mul(wi, a3r));
        storeInterleaved(specF + (sb << 1) + jb2, f32x4.add(a1r, tr), f32x4.add(a1i, ti));
        storeInterleaved(specF + (s3b << 1) + jb2, f32x4.sub(a1r, tr), f32x4.sub(a1i, ti));
      }
    } else {
      const sb: usize = <usize>s << 2;
      const trp: usize = TW_RE_BASE + sb;
      const tip: usize = TW_IM_BASE + sb;
      for (let jb: usize = 0; jb < sb; jb += 16) {
        const wr: v128 = v128.load(trp + jb);
        const wi: v128 = v128.load(tip + jb);
        const ar: v128 = v128.load(re + jb);
        const ai: v128 = v128.load(im + jb);
        const br: v128 = v128.load(re + sb + jb);
        const bi: v128 = v128.load(im + sb + jb);
        const tr: v128 = f32x4.sub(f32x4.mul(wr, br), f32x4.mul(wi, bi));
        const ti: v128 = f32x4.add(f32x4.mul(wr, bi), f32x4.mul(wi, br));
        const jb2: usize = jb << 1;
        storeInterleaved(specF + jb2, f32x4.add(ar, tr), f32x4.add(ai, ti));
        storeInterleaved(specF + (sb << 1) + jb2, f32x4.sub(ar, tr), f32x4.sub(ai, ti));
      }
    }
  }
}
