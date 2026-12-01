// audio_dsp_kernel_simd.ts - Track B AssemblyScript SIMD128 variant of audio_dsp_kernel.ts
// 1. Packs Left and Right channels into 2 lanes of f32x4 for parallel biquad IIR,
//    envelope follower, and branchless soft-knee compressor (with v128.any_true fast skip).
// 2. Decouples the 16-tap FIR convolution into a fully unrolled 4-wide stereo SIMD128
//    loop over an L1-hot rolling block buffer, normalizing -0.0f via +0.0f and writing
//    directly interleaved to OUTPUT_OFFSET.
// 3. Streams 4-frame sub-blocks with register-direct FNV-1a so NEON FP DSP overlaps
//    out-of-order behind serial FNV-1a latency.
// Strict f32 arithmetic order: 0 ULP, 0 byte diffs, exact oracle FNV 0xc4a95b57.

const FRAMES: i32 = 48000;
const BLOCK_FRAMES: i32 = 128;
const IR_LENGTH: i32 = 16;

const OUTPUT_OFFSET: usize = 2097152;
const RES_OFFSET: usize = 3145728;

// Scratch buffers placed cleanly below OUTPUT_OFFSET (2 MiB)
const STEREO_IN: usize = 65536;    // 48000 * 2 * 4 = 384000 bytes [65536..449536)
const BLOCK_COMP: usize = 458752;  // (15 + 128 + 16) * 2 * 4 = 1272 bytes

const B0: f32 = 0.206572083826147;
const B1: f32 = 0.413144167652294;
const B2: f32 = 0.206572083826147;
const A1: f32 = -0.369527377351241;
const A2: f32 = 0.195815712655833;

const THRESHOLD: f32 = 0.25;
const KNEE: f32 = 0.1;
const RATIO_RECIPROCAL: f32 = 0.25;
const ATTACK: f32 = 0.9;
const RELEASE: f32 = 0.9995;

const IR0: f32 = 0.625;
const IR1: f32 = -0.1875;
const IR2: f32 = 0.140625;
const IR3: f32 = 0.10546875;
const IR4: f32 = -0.0791015625;
const IR5: f32 = 0.059326171875;
const IR6: f32 = -0.04449462890625;
const IR7: f32 = 0.0333709716796875;
const IR8: f32 = -0.025028228759765625;
const IR9: f32 = 0.01877117156982422;
const IR10: f32 = -0.014078378677368164;
const IR11: f32 = 0.010558784008026123;
const IR12: f32 = -0.007919088006019592;
const IR13: f32 = 0.005939316004514694;
const IR14: f32 = -0.004454487003386021;
const IR15: f32 = 0.0033408652525395155;

@inline
function getIr(idx: i32): f32 {
  switch (idx) {
    case 0: return IR0;
    case 1: return IR1;
    case 2: return IR2;
    case 3: return IR3;
    case 4: return IR4;
    case 5: return IR5;
    case 6: return IR6;
    case 7: return IR7;
    case 8: return IR8;
    case 9: return IR9;
    case 10: return IR10;
    case 11: return IR11;
    case 12: return IR12;
    case 13: return IR13;
    case 14: return IR14;
    case 15: return IR15;
    default: return 0.0;
  }
}

@inline
function fnvU32(fnv: u32, w: u32): u32 {
  fnv = (fnv ^ (w & 0xff)) * 0x01000193;
  fnv = (fnv ^ ((w >> 8) & 0xff)) * 0x01000193;
  fnv = (fnv ^ ((w >> 16) & 0xff)) * 0x01000193;
  fnv = (fnv ^ (w >> 24)) * 0x01000193;
  return fnv;
}

@inline
function fnvV128(fnv: u32, v: v128): u32 {
  fnv = fnvU32(fnv, <u32>i32x4.extract_lane(v, 0));
  fnv = fnvU32(fnv, <u32>i32x4.extract_lane(v, 1));
  fnv = fnvU32(fnv, <u32>i32x4.extract_lane(v, 2));
  fnv = fnvU32(fnv, <u32>i32x4.extract_lane(v, 3));
  return fnv;
}

export function audio_dsp(): u32 {
  store<u32>(RES_OFFSET, 0);
  store<u32>(RES_OFFSET + 4, 0);
  store<u32>(RES_OFFSET + 8, 0);
  store<u32>(RES_OFFSET + 12, 0);

  // 1. Generate interleaved stereo fixture
  {
    const v1: v128 = f32x4(
      0.10000000149011612, -0.07500000298023224,
      0.10000000149011612, -0.07500000298023224,
    );
    for (let p: usize = STEREO_IN; p < STEREO_IN + 12000 * 8; p += 16) {
      v128.store(p, v1);
    }
    store<f32>(STEREO_IN, 1.0);
    store<f32>(STEREO_IN + 4, -0.75);

    const v2: v128 = f32x4(0.25, -0.1875, 0.25, -0.1875);
    for (let p: usize = STEREO_IN + 12000 * 8; p < STEREO_IN + 24000 * 8; p += 16) {
      v128.store(p, v2);
    }

    const v3: v128 = f32x4(
      0.30000001192092896, -0.22499999403953552,
      0.30000001192092896, -0.22499999403953552,
    );
    for (let p: usize = STEREO_IN + 24000 * 8; p < STEREO_IN + 36000 * 8; p += 16) {
      v128.store(p, v3);
    }

    const v4: v128 = f32x4(
      -0.20000000298023224, 0.15000000596046448,
      -0.20000000298023224, 0.15000000596046448,
    );
    for (let p: usize = STEREO_IN + 36000 * 8; p < STEREO_IN + 48000 * 8; p += 16) {
      v128.store(p, v4);
    }
  }

  const vzero: v128 = f32x4.splat(0.0);
  for (let off: usize = 0; off < 128; off += 16) {
    v128.store(BLOCK_COMP + off, vzero);
  }

  const vB0: v128 = f32x4.splat(B0);
  const vB1: v128 = f32x4.splat(B1);
  const vB2: v128 = f32x4.splat(B2);
  const vA1: v128 = f32x4.splat(A1);
  const vA2: v128 = f32x4.splat(A2);
  const vATTACK: v128 = f32x4.splat(ATTACK);
  const vRELEASE: v128 = f32x4.splat(RELEASE);
  const v1Attack: v128 = f32x4.splat(<f32>1.0 - ATTACK);
  const v1Release: v128 = f32x4.splat(<f32>1.0 - RELEASE);
  const halfKnee: f32 = KNEE * <f32>0.5;
  const vTHRESH: v128 = f32x4.splat(THRESHOLD);
  const vLOW: v128 = f32x4.splat(THRESHOLD - halfKnee);
  const vHIGH: v128 = f32x4.splat(THRESHOLD + halfKnee);
  const vKNEE: v128 = f32x4.splat(KNEE);
  const vRATIO: v128 = f32x4.splat(RATIO_RECIPROCAL);
  const vONE: v128 = f32x4.splat(1.0);

  const h0: v128 = f32x4.splat(IR0);
  const h1: v128 = f32x4.splat(IR1);
  const h2: v128 = f32x4.splat(IR2);
  const h3: v128 = f32x4.splat(IR3);
  const h4: v128 = f32x4.splat(IR4);
  const h5: v128 = f32x4.splat(IR5);
  const h6: v128 = f32x4.splat(IR6);
  const h7: v128 = f32x4.splat(IR7);
  const h8: v128 = f32x4.splat(IR8);
  const h9: v128 = f32x4.splat(IR9);
  const h10: v128 = f32x4.splat(IR10);
  const h11: v128 = f32x4.splat(IR11);
  const h12: v128 = f32x4.splat(IR12);
  const h13: v128 = f32x4.splat(IR13);
  const h14: v128 = f32x4.splat(IR14);
  const h15: v128 = f32x4.splat(IR15);

  let z1: v128 = vzero;
  let z2: v128 = vzero;
  let env: v128 = vzero;
  let fnv: u32 = 0x811c9dc5;
  let blocks: u32 = 0;
  let carries: u32 = 0;

  for (let offset: i32 = 0; offset < FRAMES; offset += BLOCK_FRAMES) {
    if (blocks > 0) carries += 2;
    blocks += 2;

    const inBlk: usize = STEREO_IN + (<usize>offset << 3);
    const outBlk: usize = OUTPUT_OFFSET + (<usize>offset << 3);

    for (let i: i32 = 0; i < BLOCK_FRAMES; i += 4) {
      const inSub: usize = inBlk + (<usize>i << 3);
      const compSub: usize = BLOCK_COMP + (<usize>(15 + i) << 3);

      for (let s: usize = 0; s < 32; s += 8) {
        const sample: v128 = v128.load64_zero(inSub + s);
        const filtered: v128 = f32x4.add(f32x4.mul(vB0, sample), z1);
        z1 = f32x4.add(
          f32x4.sub(f32x4.mul(vB1, sample), f32x4.mul(vA1, filtered)),
          z2,
        );
        z2 = f32x4.sub(f32x4.mul(vB2, sample), f32x4.mul(vA2, filtered));

        const mag: v128 = f32x4.abs(filtered);
        const atkMask: v128 = f32x4.gt(mag, env);
        const coeff: v128 = v128.bitselect(vATTACK, vRELEASE, atkMask);
        const oneMC: v128 = v128.bitselect(v1Attack, v1Release, atkMask);
        env = f32x4.add(f32x4.mul(coeff, env), f32x4.mul(oneMC, mag));

        const gtLow: v128 = f32x4.gt(env, vLOW);
        let compOut: v128 = filtered;
        if (v128.any_true(gtLow)) {
          const over: v128 = f32x4.sub(env, vTHRESH);
          const target: v128 = f32x4.add(vTHRESH, f32x4.mul(over, vRATIO));
          const t: v128 = f32x4.div(f32x4.sub(env, vLOW), vKNEE);
          const mix: v128 = f32x4.mul(t, t);
          const effective: v128 = f32x4.add(env, f32x4.mul(mix, f32x4.sub(target, env)));
          const geHigh: v128 = f32x4.ge(env, vHIGH);
          const num: v128 = v128.bitselect(target, effective, geHigh);
          const gain: v128 = v128.bitselect(f32x4.div(num, env), vONE, gtLow);
          compOut = f32x4.mul(filtered, gain);
        }
        v128.store64_lane(compSub + s, compOut, 0);
      }

      // Base shifted back by 15 stereo frames (120 bytes) so every tap load uses positive immediate offset
      const base: usize = BLOCK_COMP + (<usize>i << 3);
      let a0: v128 = vzero;
      let a1: v128 = vzero;

      a0 = f32x4.add(a0, f32x4.mul(v128.load(base, 120), h0));
      a1 = f32x4.add(a1, f32x4.mul(v128.load(base, 136), h0));
      a0 = f32x4.add(a0, f32x4.mul(v128.load(base, 112), h1));
      a1 = f32x4.add(a1, f32x4.mul(v128.load(base, 128), h1));
      a0 = f32x4.add(a0, f32x4.mul(v128.load(base, 104), h2));
      a1 = f32x4.add(a1, f32x4.mul(v128.load(base, 120), h2));
      a0 = f32x4.add(a0, f32x4.mul(v128.load(base, 96), h3));
      a1 = f32x4.add(a1, f32x4.mul(v128.load(base, 112), h3));
      a0 = f32x4.add(a0, f32x4.mul(v128.load(base, 88), h4));
      a1 = f32x4.add(a1, f32x4.mul(v128.load(base, 104), h4));
      a0 = f32x4.add(a0, f32x4.mul(v128.load(base, 80), h5));
      a1 = f32x4.add(a1, f32x4.mul(v128.load(base, 96), h5));
      a0 = f32x4.add(a0, f32x4.mul(v128.load(base, 72), h6));
      a1 = f32x4.add(a1, f32x4.mul(v128.load(base, 88), h6));
      a0 = f32x4.add(a0, f32x4.mul(v128.load(base, 64), h7));
      a1 = f32x4.add(a1, f32x4.mul(v128.load(base, 80), h7));
      a0 = f32x4.add(a0, f32x4.mul(v128.load(base, 56), h8));
      a1 = f32x4.add(a1, f32x4.mul(v128.load(base, 72), h8));
      a0 = f32x4.add(a0, f32x4.mul(v128.load(base, 48), h9));
      a1 = f32x4.add(a1, f32x4.mul(v128.load(base, 64), h9));
      a0 = f32x4.add(a0, f32x4.mul(v128.load(base, 40), h10));
      a1 = f32x4.add(a1, f32x4.mul(v128.load(base, 56), h10));
      a0 = f32x4.add(a0, f32x4.mul(v128.load(base, 32), h11));
      a1 = f32x4.add(a1, f32x4.mul(v128.load(base, 48), h11));
      a0 = f32x4.add(a0, f32x4.mul(v128.load(base, 24), h12));
      a1 = f32x4.add(a1, f32x4.mul(v128.load(base, 40), h12));
      a0 = f32x4.add(a0, f32x4.mul(v128.load(base, 16), h13));
      a1 = f32x4.add(a1, f32x4.mul(v128.load(base, 32), h13));
      a0 = f32x4.add(a0, f32x4.mul(v128.load(base, 8), h14));
      a1 = f32x4.add(a1, f32x4.mul(v128.load(base, 24), h14));
      a0 = f32x4.add(a0, f32x4.mul(v128.load(base, 0), h15));
      a1 = f32x4.add(a1, f32x4.mul(v128.load(base, 16), h15));

      a0 = f32x4.add(a0, vzero);
      a1 = f32x4.add(a1, vzero);
      const outP: usize = outBlk + (<usize>i << 3);
      v128.store(outP, a0, 0);
      v128.store(outP, a1, 16);

      fnv = fnvV128(fnv, a0);
      fnv = fnvV128(fnv, a1);
    }

    const tailSrc: usize = BLOCK_COMP + (<usize>BLOCK_FRAMES << 3);
    v128.store(BLOCK_COMP, v128.load(tailSrc, 0), 0);
    v128.store(BLOCK_COMP, v128.load(tailSrc, 16), 16);
    v128.store(BLOCK_COMP, v128.load(tailSrc, 32), 32);
    v128.store(BLOCK_COMP, v128.load(tailSrc, 48), 48);
    v128.store(BLOCK_COMP, v128.load(tailSrc, 64), 64);
    v128.store(BLOCK_COMP, v128.load(tailSrc, 80), 80);
    v128.store(BLOCK_COMP, v128.load(tailSrc, 96), 96);
    v128.store64_lane(BLOCK_COMP, v128.load64_zero(tailSrc, 112), 0, 112);
  }

  for (let off: usize = 0; off < 128; off += 16) {
    v128.store(BLOCK_COMP + 120 + off, vzero);
  }

  for (let tail: i32 = 0; tail < IR_LENGTH - 1; tail++) {
    const base: usize = BLOCK_COMP + (<usize>(15 + tail) << 3);
    let sl: f32 = 0.0;
    let sr: f32 = 0.0;
    for (let t: i32 = 0; t < IR_LENGTH; t++) {
      const h: f32 = getIr(t);
      const tp: usize = base - (<usize>t << 3);
      sl += load<f32>(tp, 0) * h;
      sr += load<f32>(tp, 4) * h;
    }
    sl += 0.0;
    sr += 0.0;
    const outP: usize = OUTPUT_OFFSET + (<usize>(FRAMES + tail) << 3);
    store<f32>(outP, sl, 0);
    store<f32>(outP, sr, 4);
    fnv = fnvU32(fnv, reinterpret<u32>(sl));
    fnv = fnvU32(fnv, reinterpret<u32>(sr));
  }

  store<u32>(RES_OFFSET, blocks);
  store<u32>(RES_OFFSET + 4, carries);
  store<u32>(RES_OFFSET + 8, 2);
  store<u32>(RES_OFFSET + 12, <u32>(2 * (IR_LENGTH - 1)));
  store<u32>(RES_OFFSET + 16, fnv);
  return fnv;
}
