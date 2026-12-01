// fir_simd.ts - Track B AssemblyScript SIMD128 variant of audio-fir/fir.ts
// Output-stationary 32-sample (8 x f32x4) register-blocked direct convolution
// with 4-tap unrolled inner loop and immediate-offset SIMD loads.
// Accumulates every output sample in strict ascending input-sample order
// i = (n - tapsLen + 1) + k (0 ULP deviation, bit-identical to Track A fir.ts).

function firScalarRange(
  input: usize,
  taps: usize,
  output: usize,
  inputLen: u32,
  tapsLen: u32,
  nStart: u32,
  nEnd: u32,
): void {
  for (let n: u32 = nStart; n < nEnd; n++) {
    const iMin: u32 = n >= tapsLen ? n - tapsLen + 1 : 0;
    const iMax: u32 = n < inputLen ? n : inputLen - 1;
    let acc: f32 = 0.0;
    for (let i: u32 = iMin; i <= iMax; i++) {
      acc += load<f32>(input + (<usize>i << 2)) * load<f32>(taps + (<usize>(n - i) << 2));
    }
    store<f32>(output + (<usize>n << 2), acc);
  }
}

export function fir(
  input: usize,
  taps: usize,
  output: usize,
  inputLen: u32,
  tapsLen: u32,
): void {
  if (inputLen == 0 || tapsLen == 0) return;
  const outLen: u32 = inputLen + tapsLen - 1;
  const headEnd: u32 = tapsLen - 1 < outLen ? tapsLen - 1 : outLen;
  firScalarRange(input, taps, output, inputLen, tapsLen, 0, headEnd);

  let n: u32 = headEnd;
  const t4b: usize = <usize>(tapsLen & ~3) << 2;
  const tapsEnd: usize = taps + (<usize>tapsLen << 2);

  if (inputLen > 31) {
    const steadyLimit: u32 = inputLen - 31;
    for (; n < steadyLimit; n += 32) {
      const p: usize = input + (<usize>(n - tapsLen + 1) << 2);
      let a0: v128 = f32x4.splat(0.0);
      let a1: v128 = f32x4.splat(0.0);
      let a2: v128 = f32x4.splat(0.0);
      let a3: v128 = f32x4.splat(0.0);
      let a4: v128 = f32x4.splat(0.0);
      let a5: v128 = f32x4.splat(0.0);
      let a6: v128 = f32x4.splat(0.0);
      let a7: v128 = f32x4.splat(0.0);

      let kb: usize = 0;
      for (; kb < t4b; kb += 16) {
        const tv: v128 = v128.load(tapsEnd - kb - 16);
        const h0: v128 = i32x4.shuffle(tv, tv, 3, 3, 3, 3);
        const h1: v128 = i32x4.shuffle(tv, tv, 2, 2, 2, 2);
        const h2: v128 = i32x4.shuffle(tv, tv, 1, 1, 1, 1);
        const h3: v128 = i32x4.shuffle(tv, tv, 0, 0, 0, 0);
        const pk: usize = p + kb;

        a0 = f32x4.add(a0, f32x4.mul(v128.load(pk, 0), h0));
        a1 = f32x4.add(a1, f32x4.mul(v128.load(pk, 16), h0));
        a2 = f32x4.add(a2, f32x4.mul(v128.load(pk, 32), h0));
        a3 = f32x4.add(a3, f32x4.mul(v128.load(pk, 48), h0));
        a4 = f32x4.add(a4, f32x4.mul(v128.load(pk, 64), h0));
        a5 = f32x4.add(a5, f32x4.mul(v128.load(pk, 80), h0));
        a6 = f32x4.add(a6, f32x4.mul(v128.load(pk, 96), h0));
        a7 = f32x4.add(a7, f32x4.mul(v128.load(pk, 112), h0));

        a0 = f32x4.add(a0, f32x4.mul(v128.load(pk, 4), h1));
        a1 = f32x4.add(a1, f32x4.mul(v128.load(pk, 20), h1));
        a2 = f32x4.add(a2, f32x4.mul(v128.load(pk, 36), h1));
        a3 = f32x4.add(a3, f32x4.mul(v128.load(pk, 52), h1));
        a4 = f32x4.add(a4, f32x4.mul(v128.load(pk, 68), h1));
        a5 = f32x4.add(a5, f32x4.mul(v128.load(pk, 84), h1));
        a6 = f32x4.add(a6, f32x4.mul(v128.load(pk, 100), h1));
        a7 = f32x4.add(a7, f32x4.mul(v128.load(pk, 116), h1));

        a0 = f32x4.add(a0, f32x4.mul(v128.load(pk, 8), h2));
        a1 = f32x4.add(a1, f32x4.mul(v128.load(pk, 24), h2));
        a2 = f32x4.add(a2, f32x4.mul(v128.load(pk, 40), h2));
        a3 = f32x4.add(a3, f32x4.mul(v128.load(pk, 56), h2));
        a4 = f32x4.add(a4, f32x4.mul(v128.load(pk, 72), h2));
        a5 = f32x4.add(a5, f32x4.mul(v128.load(pk, 88), h2));
        a6 = f32x4.add(a6, f32x4.mul(v128.load(pk, 104), h2));
        a7 = f32x4.add(a7, f32x4.mul(v128.load(pk, 120), h2));

        a0 = f32x4.add(a0, f32x4.mul(v128.load(pk, 12), h3));
        a1 = f32x4.add(a1, f32x4.mul(v128.load(pk, 28), h3));
        a2 = f32x4.add(a2, f32x4.mul(v128.load(pk, 44), h3));
        a3 = f32x4.add(a3, f32x4.mul(v128.load(pk, 60), h3));
        a4 = f32x4.add(a4, f32x4.mul(v128.load(pk, 76), h3));
        a5 = f32x4.add(a5, f32x4.mul(v128.load(pk, 92), h3));
        a6 = f32x4.add(a6, f32x4.mul(v128.load(pk, 108), h3));
        a7 = f32x4.add(a7, f32x4.mul(v128.load(pk, 124), h3));
      }

      const tapsBytes: usize = <usize>tapsLen << 2;
      for (; kb < tapsBytes; kb += 4) {
        const h: v128 = v128.load32_splat(tapsEnd - 4 - kb);
        const pk: usize = p + kb;
        a0 = f32x4.add(a0, f32x4.mul(v128.load(pk, 0), h));
        a1 = f32x4.add(a1, f32x4.mul(v128.load(pk, 16), h));
        a2 = f32x4.add(a2, f32x4.mul(v128.load(pk, 32), h));
        a3 = f32x4.add(a3, f32x4.mul(v128.load(pk, 48), h));
        a4 = f32x4.add(a4, f32x4.mul(v128.load(pk, 64), h));
        a5 = f32x4.add(a5, f32x4.mul(v128.load(pk, 80), h));
        a6 = f32x4.add(a6, f32x4.mul(v128.load(pk, 96), h));
        a7 = f32x4.add(a7, f32x4.mul(v128.load(pk, 112), h));
      }

      const outP: usize = output + (<usize>n << 2);
      v128.store(outP, a0, 0);
      v128.store(outP, a1, 16);
      v128.store(outP, a2, 32);
      v128.store(outP, a3, 48);
      v128.store(outP, a4, 64);
      v128.store(outP, a5, 80);
      v128.store(outP, a6, 96);
      v128.store(outP, a7, 112);
    }
  }

  firScalarRange(input, taps, output, inputLen, tapsLen, n, outLen);
}
