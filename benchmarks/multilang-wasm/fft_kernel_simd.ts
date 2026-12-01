// fft_kernel_simd.ts - Track B AssemblyScript SIMD128 variant of fft_kernel.ts
// 1. Lazily caches the exact four-term Taylor f32 twiddle recurrence for stages
//    step = 1..256 at the high end of page 0 (0 ULP drift vs Track A, compatible
//    with both offset = 0 and offset = 1024 callers).
// 2. Fuses stages 1+2+3 (step = 1, 2, 4) into a single 8-element SIMD128 pass.
// 3. Fuses remaining stage pairs ((8,16), (32,64), (128,256)) into contiguous
//    4-wide f32x4 radix-4 passes, collapsing a 9-stage 512-point FFT into 4
//    memory passes. Scalar fallback preserves arbitrary len support.

const PI: f32 = 3.14159265358979323846;
const TWO_PI: f32 = 2.0 * 3.14159265358979323846;
const HALF_PI: f32 = 1.57079632679489661923;

// High scratch area inside initial 64 KiB page (compatible with offset=0 and offset=1024)
const TW_RE_BASE: usize = 57344; // 512 * 4 = 2048 bytes [57344..59392)
const TW_IM_BASE: usize = 59392; // 512 * 4 = 2048 bytes [59392..61440)
let twInitialized: i32 = 0;

function sinCustom(x0: f32): f32 {
  let x: f32 = x0;
  while (x > PI) x -= TWO_PI;
  while (x < -PI) x += TWO_PI;
  const x2: f32 = x * x;
  const x3: f32 = x * x2;
  const x5: f32 = x3 * x2;
  const x7: f32 = x5 * x2;
  return x - (x3 / <f32>6.0) + (x5 / <f32>120.0) - (x7 / <f32>5040.0);
}

function cosCustom(x: f32): f32 {
  return sinCustom(x + HALF_PI);
}

function initTwiddles(): void {
  for (let step: u32 = 1; step <= 256; step <<= 1) {
    const angle: f32 = -PI / <f32>step;
    const wReal: f32 = cosCustom(angle);
    const wImag: f32 = sinCustom(angle);
    let curR: f32 = 1.0;
    let curI: f32 = 0.0;
    for (let j: u32 = 0; j < step; j++) {
      const off: usize = <usize>(step + j) << 2;
      store<f32>(TW_RE_BASE + off, curR);
      store<f32>(TW_IM_BASE + off, curI);
      const nr: f32 = curR * wReal - curI * wImag;
      const ni: f32 = curR * wImag + curI * wReal;
      curR = nr;
      curI = ni;
    }
  }
  twInitialized = 1;
}

@inline
function fusedRadix4Stage(realPtr: usize, imagPtr: usize, lenBytes: usize, s: u32): void {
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

  for (let ib: usize = 0; ib < lenBytes; ib += blockB) {
    const r0p: usize = realPtr + ib;
    const r1p: usize = r0p + sb;
    const r2p: usize = r0p + s2b;
    const r3p: usize = r0p + s3b;
    const i0p: usize = imagPtr + ib;
    const i1p: usize = i0p + sb;
    const i2p: usize = i0p + s2b;
    const i3p: usize = i0p + s3b;

    for (let jb: usize = 0; jb < sb; jb += 16) {
      const w1r: v128 = v128.load(tr1 + jb);
      const w1i: v128 = v128.load(ti1 + jb);

      const r0: v128 = v128.load(r0p + jb);
      const i0: v128 = v128.load(i0p + jb);
      const r1: v128 = v128.load(r1p + jb);
      const i1: v128 = v128.load(i1p + jb);
      let tr: v128 = f32x4.sub(f32x4.mul(r1, w1r), f32x4.mul(i1, w1i));
      let ti: v128 = f32x4.add(f32x4.mul(r1, w1i), f32x4.mul(i1, w1r));
      const a0r: v128 = f32x4.add(r0, tr);
      const a0i: v128 = f32x4.add(i0, ti);
      const a1r: v128 = f32x4.sub(r0, tr);
      const a1i: v128 = f32x4.sub(i0, ti);

      const r2: v128 = v128.load(r2p + jb);
      const i2: v128 = v128.load(i2p + jb);
      const r3: v128 = v128.load(r3p + jb);
      const i3: v128 = v128.load(i3p + jb);
      tr = f32x4.sub(f32x4.mul(r3, w1r), f32x4.mul(i3, w1i));
      ti = f32x4.add(f32x4.mul(r3, w1i), f32x4.mul(i3, w1r));
      const a2r: v128 = f32x4.add(r2, tr);
      const a2i: v128 = f32x4.add(i2, ti);
      const a3r: v128 = f32x4.sub(r2, tr);
      const a3i: v128 = f32x4.sub(i2, ti);

      const w2ar: v128 = v128.load(tr2a + jb);
      const w2ai: v128 = v128.load(ti2a + jb);
      tr = f32x4.sub(f32x4.mul(a2r, w2ar), f32x4.mul(a2i, w2ai));
      ti = f32x4.add(f32x4.mul(a2r, w2ai), f32x4.mul(a2i, w2ar));
      v128.store(r0p + jb, f32x4.add(a0r, tr));
      v128.store(r2p + jb, f32x4.sub(a0r, tr));
      v128.store(i0p + jb, f32x4.add(a0i, ti));
      v128.store(i2p + jb, f32x4.sub(a0i, ti));

      const w2br: v128 = v128.load(tr2b + jb);
      const w2bi: v128 = v128.load(ti2b + jb);
      tr = f32x4.sub(f32x4.mul(a3r, w2br), f32x4.mul(a3i, w2bi));
      ti = f32x4.add(f32x4.mul(a3r, w2bi), f32x4.mul(a3i, w2br));
      v128.store(r1p + jb, f32x4.add(a1r, tr));
      v128.store(r3p + jb, f32x4.sub(a1r, tr));
      v128.store(i1p + jb, f32x4.add(a1i, ti));
      v128.store(i3p + jb, f32x4.sub(a1i, ti));
    }
  }
}

export function fft_butterfly(realPtr: usize, imagPtr: usize, len: u32): void {
  if (len < 2) return;
  const lenBytes: usize = <usize>len << 2;
  const canUseCache: bool =
    realPtr + lenBytes <= TW_RE_BASE && imagPtr + lenBytes <= TW_RE_BASE;

  let step: u32 = 1;
  if (canUseCache && len >= 8 && (len & 7) == 0) {
    if (twInitialized == 0) initTwiddles();

    const vOne: v128 = f32x4.splat(1.0);
    const vZero: v128 = f32x4.splat(0.0);
    // tw_re[2]=1.0, tw_re[3]=tw2_r1; load64_splat packs [tw[2], tw[3], tw[2], tw[3]]
    const tw2R: v128 = v128.load64_splat(TW_RE_BASE + 8);
    const tw2I: v128 = v128.load64_splat(TW_IM_BASE + 8);
    const tw4R: v128 = v128.load(TW_RE_BASE + 16);
    const tw4I: v128 = v128.load(TW_IM_BASE + 16);

    // Pass 1: Fused stages step = 1, 2, 4 in one 8-element SIMD128 pass
    for (let ib: usize = 0; ib < lenBytes; ib += 32) {
      const rp: usize = realPtr + ib;
      const ip: usize = imagPtr + ib;
      const r0: v128 = v128.load(rp, 0);
      const r1: v128 = v128.load(rp, 16);
      const i0: v128 = v128.load(ip, 0);
      const i1: v128 = v128.load(ip, 16);

      const ru1: v128 = i32x4.shuffle(r0, r1, 0, 2, 4, 6);
      const rv1: v128 = i32x4.shuffle(r0, r1, 1, 3, 5, 7);
      const iu1: v128 = i32x4.shuffle(i0, i1, 0, 2, 4, 6);
      const iv1: v128 = i32x4.shuffle(i0, i1, 1, 3, 5, 7);

      const tr1: v128 = f32x4.sub(f32x4.mul(rv1, vOne), f32x4.mul(iv1, vZero));
      const ti1: v128 = f32x4.add(f32x4.mul(rv1, vZero), f32x4.mul(iv1, vOne));
      const rs1: v128 = f32x4.add(ru1, tr1);
      const rd1: v128 = f32x4.sub(ru1, tr1);
      const is1: v128 = f32x4.add(iu1, ti1);
      const id1: v128 = f32x4.sub(iu1, ti1);

      const ru2: v128 = i32x4.shuffle(rs1, rd1, 0, 4, 2, 6);
      const rv2: v128 = i32x4.shuffle(rs1, rd1, 1, 5, 3, 7);
      const iu2: v128 = i32x4.shuffle(is1, id1, 0, 4, 2, 6);
      const iv2: v128 = i32x4.shuffle(is1, id1, 1, 5, 3, 7);

      const tr2: v128 = f32x4.sub(f32x4.mul(rv2, tw2R), f32x4.mul(iv2, tw2I));
      const ti2: v128 = f32x4.add(f32x4.mul(rv2, tw2I), f32x4.mul(iv2, tw2R));
      const rs2: v128 = f32x4.add(ru2, tr2);
      const rd2: v128 = f32x4.sub(ru2, tr2);
      const is2: v128 = f32x4.add(iu2, ti2);
      const id2: v128 = f32x4.sub(iu2, ti2);

      const ru4: v128 = i32x4.shuffle(rs2, rd2, 0, 1, 4, 5);
      const rv4: v128 = i32x4.shuffle(rs2, rd2, 2, 3, 6, 7);
      const iu4: v128 = i32x4.shuffle(is2, id2, 0, 1, 4, 5);
      const iv4: v128 = i32x4.shuffle(is2, id2, 2, 3, 6, 7);

      const tr4: v128 = f32x4.sub(f32x4.mul(rv4, tw4R), f32x4.mul(iv4, tw4I));
      const ti4: v128 = f32x4.add(f32x4.mul(rv4, tw4I), f32x4.mul(iv4, tw4R));
      v128.store(rp, f32x4.add(ru4, tr4), 0);
      v128.store(rp, f32x4.sub(ru4, tr4), 16);
      v128.store(ip, f32x4.add(iu4, ti4), 0);
      v128.store(ip, f32x4.sub(iu4, ti4), 16);
    }
    step = 8;

    // Fused radix-4 pairs: (8,16), (32,64), (128,256)
    while ((step << 2) <= len && (step << 1) <= 256 && (len & ((step << 2) - 1)) == 0) {
      fusedRadix4Stage(realPtr, imagPtr, lenBytes, step);
      step <<= 2;
    }

    // Any remaining single SIMD stage <= 256
    for (; step < len && step <= 256; step <<= 1) {
      const sb: usize = <usize>step << 2;
      const trTab: usize = TW_RE_BASE + sb;
      const tiTab: usize = TW_IM_BASE + sb;
      for (let ib: usize = 0; ib < lenBytes; ib += sb << 1) {
        const rup: usize = realPtr + ib;
        const rvp: usize = rup + sb;
        const iup: usize = imagPtr + ib;
        const ivp: usize = iup + sb;
        for (let jb: usize = 0; jb < sb; jb += 16) {
          const twR: v128 = v128.load(trTab + jb);
          const twI: v128 = v128.load(tiTab + jb);
          const ru: v128 = v128.load(rup + jb);
          const rv: v128 = v128.load(rvp + jb);
          const iu: v128 = v128.load(iup + jb);
          const iv: v128 = v128.load(ivp + jb);
          const tr: v128 = f32x4.sub(f32x4.mul(rv, twR), f32x4.mul(iv, twI));
          const ti: v128 = f32x4.add(f32x4.mul(rv, twI), f32x4.mul(iv, twR));
          v128.store(rup + jb, f32x4.add(ru, tr));
          v128.store(rvp + jb, f32x4.sub(ru, tr));
          v128.store(iup + jb, f32x4.add(iu, ti));
          v128.store(ivp + jb, f32x4.sub(iu, ti));
        }
      }
    }
  }

  for (; step < len; step <<= 1) {
    const angle: f32 = -PI / <f32>step;
    const wReal: f32 = cosCustom(angle);
    const wImag: f32 = sinCustom(angle);
    for (let i: u32 = 0; i < len; i += step << 1) {
      let curWReal: f32 = 1.0;
      let curWImag: f32 = 0.0;
      for (let j: u32 = 0; j < step; j++) {
        const u: usize = <usize>(i + j) << 2;
        const v: usize = <usize>(i + j + step) << 2;
        const rv: f32 = load<f32>(realPtr + v);
        const iv: f32 = load<f32>(imagPtr + v);
        const tr: f32 = rv * curWReal - iv * curWImag;
        const ti: f32 = rv * curWImag + iv * curWReal;
        const ru: f32 = load<f32>(realPtr + u);
        const iu: f32 = load<f32>(imagPtr + u);
        store<f32>(realPtr + v, ru - tr);
        store<f32>(imagPtr + v, iu - ti);
        store<f32>(realPtr + u, ru + tr);
        store<f32>(imagPtr + u, iu + ti);
        const nextWReal: f32 = curWReal * wReal - curWImag * wImag;
        const nextWImag: f32 = curWReal * wImag + curWImag * wReal;
        curWReal = nextWReal;
        curWImag = nextWImag;
      }
    }
  }
}
