// photo_thumbnail_simd.ts — Track B AssemblyScript SIMD128 kernel for
// media.photo-thumbnail.v1.
//
// Bit-identical to Track A photo_thumbnail.ts and oracle 0xcf0952d1 (197,203 QOI bytes):
// - Stage 1 EXIF-6: 16x16 cache-blocked 4x4 v128 i32x4.shuffle CW transpose.
// - Stage 2 Horizontal Lanczos-3: sliding-window v128 loads (1 load per 2 output pixels,
//   reusing extended u16x8 pixel pairs) + i32x4.extmul_i16x8_s + saturating narrowing.
// - Stage 3 Vertical Lanczos-3: 16-byte SIMD128 i32x4.extmul_i16x8_s + u8x16 narrowing.
// - Stage 4 Unsharp Mask 3x3: sliding-register 16-byte i16x8 SIMD128 (3 loads/iter instead
//   of 9 via i8x16.shuffle) with saturating u8x16 narrowing.
// - Stage 5 QOI encode + FNV-1a: single u32 pixel loads, v128 index table clear, 4x-unrolled
//   u32 FNV-1a checksum.
// Fits inside 64 Wasm pages (4194304 bytes); zero allocations, zero static data, zero imports.

const MAX_PIXELS: u32 = 640 * 480; // 307200
const MAX_INPUT_BYTES: u32 = MAX_PIXELS * 4; // 1228800
const MAX_HORIZ_BYTES: u32 = (MAX_PIXELS / 2) * 4; // 614400
const MAX_THUMB_BYTES: u32 = (MAX_PIXELS / 4) * 4; // 307200
const MAX_OUTPUT_BYTES: u32 = (MAX_PIXELS / 4) * 5 + 32; // 384032

const L3_W0: i32 = 100;
const L3_W1: i32 = -557;
const L3_W2: i32 = 2505;

// Exact same linear-memory layout as Track A photo_thumbnail.ts.
const INPUT_OFF: usize = 65536;
const ORIENT_OFF: usize = INPUT_OFF + <usize>MAX_INPUT_BYTES; // 1294336
const HORIZ_OFF: usize = ORIENT_OFF + <usize>MAX_INPUT_BYTES; // 2523136
const VERT_OFF: usize = HORIZ_OFF + <usize>MAX_HORIZ_BYTES; // 3137536
const SHARP_OFF: usize = VERT_OFF + <usize>MAX_THUMB_BYTES; // 3444736
const OUTPUT_OFF: usize = SHARP_OFF + <usize>MAX_THUMB_BYTES; // 3751936
const RESULT_OFF: usize = OUTPUT_OFF + <usize>MAX_OUTPUT_BYTES; // 4135968
const QOI_IDX_OFF: usize = RESULT_OFF + 16; // 4135984

let gOw: u32 = 0;
let gOh: u32 = 0;

@inline
function clamp255(v: i32): u8 {
  if (v < 0) return 0;
  if (v > 255) return 255;
  return <u8>v;
}

@inline
function transpose4x4Cw(
  s0: usize,
  s1: usize,
  s2: usize,
  s3: usize,
  dBase: usize,
  owBytes: usize,
): void {
  const r0: v128 = v128.load(s0);
  const r1: v128 = v128.load(s1);
  const r2: v128 = v128.load(s2);
  const r3: v128 = v128.load(s3);

  const t0: v128 = i32x4.shuffle(r3, r2, 0, 4, 1, 5);
  const t1: v128 = i32x4.shuffle(r1, r0, 0, 4, 1, 5);
  const t2: v128 = i32x4.shuffle(r3, r2, 2, 6, 3, 7);
  const t3: v128 = i32x4.shuffle(r1, r0, 2, 6, 3, 7);

  v128.store(dBase, i32x4.shuffle(t0, t1, 0, 1, 4, 5));
  v128.store(dBase + owBytes, i32x4.shuffle(t0, t1, 2, 3, 6, 7));
  v128.store(dBase + (owBytes << 1), i32x4.shuffle(t2, t3, 0, 1, 4, 5));
  v128.store(dBase + owBytes * 3, i32x4.shuffle(t2, t3, 2, 3, 6, 7));
}

function stageExifOrient(width: u32, height: u32, orient: u32): void {
  if (orient == 6) {
    const ow: u32 = height;
    const oh: u32 = width;
    gOw = ow;
    gOh = oh;
    if ((width & 3) == 0 && (height & 3) == 0) {
      const wBytes: usize = (<usize>width) << 2;
      const owBytes: usize = (<usize>ow) << 2;
      if ((width & 15) == 0 && (height & 15) == 0) {
        // 16x16 cache-blocked 4x4 v128 transpose.
        for (let by: u32 = 0; by < height; by += 16) {
          for (let bx: u32 = 0; bx < width; bx += 16) {
            for (let sy: u32 = by; sy < by + 16; sy += 4) {
              const dx0Bytes: usize = (<usize>(height - 4 - sy)) << 2;
              const s0: usize = INPUT_OFF + (<usize>sy) * wBytes;
              const s1: usize = s0 + wBytes;
              const s2: usize = s1 + wBytes;
              const s3: usize = s2 + wBytes;
              for (let sx: u32 = bx; sx < bx + 16; sx += 4) {
                const sxB: usize = (<usize>sx) << 2;
                const dBase: usize = ORIENT_OFF + (<usize>sx) * owBytes + dx0Bytes;
                transpose4x4Cw(s0 + sxB, s1 + sxB, s2 + sxB, s3 + sxB, dBase, owBytes);
              }
            }
          }
        }
      } else {
        for (let sy: u32 = 0; sy < height; sy += 4) {
          const dx0Bytes: usize = (<usize>(height - 4 - sy)) << 2;
          const s0: usize = INPUT_OFF + (<usize>sy) * wBytes;
          const s1: usize = s0 + wBytes;
          const s2: usize = s1 + wBytes;
          const s3: usize = s2 + wBytes;
          for (let sx: u32 = 0; sx < width; sx += 4) {
            const sxB: usize = (<usize>sx) << 2;
            const dBase: usize = ORIENT_OFF + (<usize>sx) * owBytes + dx0Bytes;
            transpose4x4Cw(s0 + sxB, s1 + sxB, s2 + sxB, s3 + sxB, dBase, owBytes);
          }
        }
      }
      return;
    }
    for (let sy: u32 = 0; sy < height; sy++) {
      const dx: u32 = height - 1 - sy;
      const srcRow: u32 = sy * width;
      for (let sx: u32 = 0; sx < width; sx++) {
        store<u32>(
          ORIENT_OFF + (<usize>(sx * ow + dx) << 2),
          load<u32>(INPUT_OFF + (<usize>(srcRow + sx) << 2)),
        );
      }
    }
  } else if (orient == 8) {
    const ow: u32 = height;
    const oh: u32 = width;
    gOw = ow;
    gOh = oh;
    for (let sy: u32 = 0; sy < height; sy++) {
      const srcRow: u32 = sy * width;
      for (let sx: u32 = 0; sx < width; sx++) {
        store<u32>(
          ORIENT_OFF + (<usize>((width - 1 - sx) * ow + sy) << 2),
          load<u32>(INPUT_OFF + (<usize>(srcRow + sx) << 2)),
        );
      }
    }
  } else if (orient == 3) {
    gOw = width;
    gOh = height;
    const total: u32 = width * height;
    for (let i: u32 = 0; i < total; i++) {
      store<u32>(
        ORIENT_OFF + (<usize>(total - 1 - i) << 2),
        load<u32>(INPUT_OFF + (<usize>i << 2)),
      );
    }
  } else {
    gOw = width;
    gOh = height;
    memory.copy(ORIENT_OFF, INPUT_OFF, <usize>(width * height) << 2);
  }
}

@inline
function lanczosPixel32(u01: v128, u23: v128, u45: v128, vW01: v128, vW2: v128, vBias: v128): v128 {
  const u54: v128 = i64x2.shuffle(u45, u45, 1, 0);
  const u32v: v128 = i64x2.shuffle(u23, u23, 1, 0);
  const s01_54: v128 = i16x8.add(u01, u54);
  const s23: v128 = i16x8.add(u23, u32v);
  const t05: v128 = i32x4.extmul_low_i16x8_s(s01_54, vW01);
  const t14: v128 = i32x4.extmul_high_i16x8_s(s01_54, vW01);
  const t23: v128 = i32x4.extmul_low_i16x8_s(s23, vW2);
  return i32x4.shr_s(i32x4.add(i32x4.add(t05, t14), i32x4.add(t23, vBias)), 12);
}

function stageLanczos3Horiz(ow: u32, oh: u32, tw: u32): void {
  const srcStride: usize = (<usize>ow) << 2;
  const dstStride: usize = (<usize>tw) << 2;

  const vW01: v128 = i16x8(100, 100, 100, 100, -557, -557, -557, -557);
  const vW2: v128 = i16x8(2505, 2505, 2505, 2505, 2505, 2505, 2505, 2505);
  const vBias: v128 = i32x4(2048, 2048, 2048, 2048);

  for (let y: u32 = 0; y < oh; y++) {
    const sRow: usize = ORIENT_OFF + (<usize>y) * srcStride;
    const dRow: usize = HORIZ_OFF + (<usize>y) * dstStride;

    // Border x = 0 (clamped left)
    for (let c: usize = 0; c < 4; c++) {
      const s0: i32 = <i32>load<u8>(sRow + c);
      const sum: i32 =
        (s0 + <i32>load<u8>(sRow + 12 + c)) * L3_W0 +
        (s0 + <i32>load<u8>(sRow + 8 + c)) * L3_W1 +
        (s0 + <i32>load<u8>(sRow + 4 + c)) * L3_W2;
      store<u8>(dRow + c, clamp255((sum + 2048) >> 12));
    }

    // Interior x = 1 .. tw - 2 with sliding 16-byte loads (4 output pixels per loop iter).
    let x: u32 = 1;
    const xEnd: u32 = tw - 1;
    if (x + 2 <= xEnd) {
      const first16: v128 = v128.load(sRow, 0); // pixels [0, 1, 2, 3]
      let u01: v128 = i16x8.extend_low_i8x16_u(first16); // [0, 1]
      let u23: v128 = i16x8.extend_high_i8x16_u(first16); // [2, 3]

      for (; x + 4 <= xEnd; x += 4) {
        const baseB: usize = (<usize>(x * 2 + 2)) << 2; // pixel 2x+2 = 4 on x=1
        const vA: v128 = v128.load(sRow + baseB, 0);  // [4, 5, 6, 7]
        const vB: v128 = v128.load(sRow + baseB, 16); // [8, 9, 10, 11]

        const u45: v128 = i16x8.extend_low_i8x16_u(vA);
        const u67: v128 = i16x8.extend_high_i8x16_u(vA);
        const u89: v128 = i16x8.extend_low_i8x16_u(vB);
        const uAB: v128 = i16x8.extend_high_i8x16_u(vB);

        const q0: v128 = lanczosPixel32(u01, u23, u45, vW01, vW2, vBias);
        const q1: v128 = lanczosPixel32(u23, u45, u67, vW01, vW2, vBias);
        const q2: v128 = lanczosPixel32(u45, u67, u89, vW01, vW2, vBias);
        const q3: v128 = lanczosPixel32(u67, u89, uAB, vW01, vW2, vBias);

        const n01: v128 = i16x8.narrow_i32x4_s(q0, q1);
        const n23: v128 = i16x8.narrow_i32x4_s(q2, q3);
        v128.store(dRow + ((<usize>x) << 2), i8x16.narrow_i16x8_u(n01, n23));

        u01 = u89;
        u23 = uAB;
      }
      for (; x + 2 <= xEnd; x += 2) {
        const baseB: usize = (<usize>(x * 2 + 2)) << 2;
        const vA: v128 = v128.load(sRow + baseB, 0);
        const u45: v128 = i16x8.extend_low_i8x16_u(vA);
        const u67: v128 = i16x8.extend_high_i8x16_u(vA);

        const q0: v128 = lanczosPixel32(u01, u23, u45, vW01, vW2, vBias);
        const q1: v128 = lanczosPixel32(u23, u45, u67, vW01, vW2, vBias);
        const n01: v128 = i16x8.narrow_i32x4_s(q0, q1);
        v128.store64_lane(dRow + ((<usize>x) << 2), i8x16.narrow_i16x8_u(n01, n01), 0);

        u01 = u45;
        u23 = u67;
      }
    }
    for (; x < xEnd; x++) {
      const baseB: usize = (<usize>(x * 2 - 2)) << 2;
      const vLo: v128 = v128.load(sRow + baseB, 0);
      const vHi: v128 = v128.load64_zero(sRow + baseB + 16);
      const u01: v128 = i16x8.extend_low_i8x16_u(vLo);
      const u23: v128 = i16x8.extend_high_i8x16_u(vLo);
      const u45: v128 = i16x8.extend_low_i8x16_u(vHi);
      const q0: v128 = lanczosPixel32(u01, u23, u45, vW01, vW2, vBias);
      const n16: v128 = i16x8.narrow_i32x4_s(q0, q0);
      v128.store32_lane(dRow + ((<usize>x) << 2), i8x16.narrow_i16x8_u(n16, n16), 0);
    }

    // Border x = tw - 1 (clamped right)
    {
      const bx: u32 = tw - 1;
      const base: u32 = bx * 2;
      const o0: usize = (<usize>(base - 2)) << 2;
      const o1: usize = (<usize>(base - 1)) << 2;
      const o2: usize = (<usize>base) << 2;
      const o3: usize = (<usize>(base + 1)) << 2;
      const o4: usize = (<usize>(ow - 1)) << 2;
      const dst: usize = dRow + ((<usize>bx) << 2);
      for (let c: usize = 0; c < 4; c++) {
        const s4: i32 = <i32>load<u8>(sRow + o4 + c);
        const sum: i32 =
          (<i32>load<u8>(sRow + o0 + c) + s4) * L3_W0 +
          (<i32>load<u8>(sRow + o1 + c) + s4) * L3_W1 +
          (<i32>load<u8>(sRow + o2 + c) + <i32>load<u8>(sRow + o3 + c)) * L3_W2;
        store<u8>(dst + c, clamp255((sum + 2048) >> 12));
      }
    }
  }
}

function stageLanczos3Vert(tw: u32, oh: u32, th: u32): void {
  const stride: usize = (<usize>tw) << 2;
  const ohI: i32 = <i32>oh;

  const vW0: v128 = i16x8(100, 100, 100, 100, 100, 100, 100, 100);
  const vW1: v128 = i16x8(-557, -557, -557, -557, -557, -557, -557, -557);
  const vW2: v128 = i16x8(2505, 2505, 2505, 2505, 2505, 2505, 2505, 2505);
  const vBias: v128 = i32x4(2048, 2048, 2048, 2048);

  for (let y: u32 = 0; y < th; y++) {
    const base: i32 = <i32>(y * 2);
    const y0: u32 = base - 2 < 0 ? 0 : <u32>(base - 2);
    const y1: u32 = base - 1 < 0 ? 0 : <u32>(base - 1);
    const y2: u32 = <u32>base;
    const y3: u32 = <u32>(base + 1);
    const y4: u32 = base + 2 >= ohI ? <u32>(ohI - 1) : <u32>(base + 2);
    const y5: u32 = base + 3 >= ohI ? <u32>(ohI - 1) : <u32>(base + 3);

    const r0: usize = HORIZ_OFF + (<usize>y0) * stride;
    const r1: usize = HORIZ_OFF + (<usize>y1) * stride;
    const r2: usize = HORIZ_OFF + (<usize>y2) * stride;
    const r3: usize = HORIZ_OFF + (<usize>y3) * stride;
    const r4: usize = HORIZ_OFF + (<usize>y4) * stride;
    const r5: usize = HORIZ_OFF + (<usize>y5) * stride;
    const dst: usize = VERT_OFF + (<usize>y) * stride;

    let i: usize = 0;
    for (; i + 16 <= stride; i += 16) {
      const b0: v128 = v128.load(r0 + i);
      const b1: v128 = v128.load(r1 + i);
      const b2: v128 = v128.load(r2 + i);
      const b3: v128 = v128.load(r3 + i);
      const b4: v128 = v128.load(r4 + i);
      const b5: v128 = v128.load(r5 + i);

      const s05Lo: v128 = i16x8.add(i16x8.extend_low_i8x16_u(b0), i16x8.extend_low_i8x16_u(b5));
      const s14Lo: v128 = i16x8.add(i16x8.extend_low_i8x16_u(b1), i16x8.extend_low_i8x16_u(b4));
      const s23Lo: v128 = i16x8.add(i16x8.extend_low_i8x16_u(b2), i16x8.extend_low_i8x16_u(b3));

      const q0: v128 = i32x4.add(
        i32x4.add(i32x4.extmul_low_i16x8_s(s05Lo, vW0), i32x4.extmul_low_i16x8_s(s14Lo, vW1)),
        i32x4.add(i32x4.extmul_low_i16x8_s(s23Lo, vW2), vBias),
      );
      const q1: v128 = i32x4.add(
        i32x4.add(i32x4.extmul_high_i16x8_s(s05Lo, vW0), i32x4.extmul_high_i16x8_s(s14Lo, vW1)),
        i32x4.add(i32x4.extmul_high_i16x8_s(s23Lo, vW2), vBias),
      );

      const s05Hi: v128 = i16x8.add(i16x8.extend_high_i8x16_u(b0), i16x8.extend_high_i8x16_u(b5));
      const s14Hi: v128 = i16x8.add(i16x8.extend_high_i8x16_u(b1), i16x8.extend_high_i8x16_u(b4));
      const s23Hi: v128 = i16x8.add(i16x8.extend_high_i8x16_u(b2), i16x8.extend_high_i8x16_u(b3));

      const q2: v128 = i32x4.add(
        i32x4.add(i32x4.extmul_low_i16x8_s(s05Hi, vW0), i32x4.extmul_low_i16x8_s(s14Hi, vW1)),
        i32x4.add(i32x4.extmul_low_i16x8_s(s23Hi, vW2), vBias),
      );
      const q3: v128 = i32x4.add(
        i32x4.add(i32x4.extmul_high_i16x8_s(s05Hi, vW0), i32x4.extmul_high_i16x8_s(s14Hi, vW1)),
        i32x4.add(i32x4.extmul_high_i16x8_s(s23Hi, vW2), vBias),
      );

      const lo16: v128 = i16x8.narrow_i32x4_s(i32x4.shr_s(q0, 12), i32x4.shr_s(q1, 12));
      const hi16: v128 = i16x8.narrow_i32x4_s(i32x4.shr_s(q2, 12), i32x4.shr_s(q3, 12));
      v128.store(dst + i, i8x16.narrow_i16x8_u(lo16, hi16));
    }
    for (; i < stride; i++) {
      const sum: i32 =
        (<i32>load<u8>(r0 + i) + <i32>load<u8>(r5 + i)) * L3_W0 +
        (<i32>load<u8>(r1 + i) + <i32>load<u8>(r4 + i)) * L3_W1 +
        (<i32>load<u8>(r2 + i) + <i32>load<u8>(r3 + i)) * L3_W2;
      store<u8>(dst + i, clamp255((sum + 2048) >> 12));
    }
  }
}

function stageUnsharpMask(tw: u32, th: u32): void {
  const stride: usize = (<usize>tw) << 2;
  const vC28: v128 = i16x8(28, 28, 28, 28, 28, 28, 28, 28);
  const vBias8: v128 = i16x8(8, 8, 8, 8, 8, 8, 8, 8);
  const byteEnd: usize = (<usize>(tw - 1)) << 2;

  for (let y: u32 = 0; y < th; y++) {
    const rm1: usize = VERT_OFF + (<usize>(y > 0 ? y - 1 : <u32>0)) * stride;
    const r0: usize = VERT_OFF + (<usize>y) * stride;
    const rp1: usize = VERT_OFF + (<usize>(y + 1 < th ? y + 1 : th - 1)) * stride;
    const dst: usize = SHARP_OFF + (<usize>y) * stride;

    // Left border pixel x = 0
    for (let c: usize = 0; c < 4; c++) {
      const diag: i32 =
        <i32>load<u8>(rm1 + c) + <i32>load<u8>(rm1 + 4 + c) +
        <i32>load<u8>(rp1 + c) + <i32>load<u8>(rp1 + 4 + c);
      const axial: i32 =
        <i32>load<u8>(rm1 + c) + <i32>load<u8>(rp1 + c) +
        <i32>load<u8>(r0 + c) + <i32>load<u8>(r0 + 4 + c);
      const acc: i32 = <i32>load<u8>(r0 + c) * 28 - (axial << 1) - diag;
      store<u8>(dst + c, clamp255((acc + 8) >> 4));
    }

    // Interior SIMD128 with sliding 16-byte row vectors (3 loads/iter instead of 9).
    let i: usize = 4;
    if (i + 16 <= byteEnd) {
      let tPrev: v128 = v128.load(rm1, 0); // bytes [0..15]
      let mPrev: v128 = v128.load(r0, 0);
      let bPrev: v128 = v128.load(rp1, 0);

      for (; i + 16 <= byteEnd; i += 16) {
        const tNext: v128 = v128.load(rm1 + i + 12); // bytes [i+12 .. i+27]
        const mNext: v128 = v128.load(r0 + i + 12);
        const bNext: v128 = v128.load(rp1 + i + 12);

        // tl = [i-4..i+11] = tPrev; tc = [i..i+15] = shuffle(tPrev, tNext); tr = [i+4..i+19] = shuffle(tPrev, tNext)
        const tc: v128 = i32x4.shuffle(tPrev, tNext, 1, 2, 3, 4);
        const tr: v128 = i32x4.shuffle(tPrev, tNext, 2, 3, 4, 5);
        const mc: v128 = i32x4.shuffle(mPrev, mNext, 1, 2, 3, 4);
        const mr: v128 = i32x4.shuffle(mPrev, mNext, 2, 3, 4, 5);
        const bc: v128 = i32x4.shuffle(bPrev, bNext, 1, 2, 3, 4);
        const br: v128 = i32x4.shuffle(bPrev, bNext, 2, 3, 4, 5);

        const diagLo: v128 = i16x8.add(
          i16x8.add(i16x8.extend_low_i8x16_u(tPrev), i16x8.extend_low_i8x16_u(tr)),
          i16x8.add(i16x8.extend_low_i8x16_u(bPrev), i16x8.extend_low_i8x16_u(br)),
        );
        const axialLo: v128 = i16x8.add(
          i16x8.add(i16x8.extend_low_i8x16_u(tc), i16x8.extend_low_i8x16_u(bc)),
          i16x8.add(i16x8.extend_low_i8x16_u(mPrev), i16x8.extend_low_i8x16_u(mr)),
        );
        const accLo: v128 = i16x8.sub(
          i16x8.sub(i16x8.mul(i16x8.extend_low_i8x16_u(mc), vC28), i16x8.shl(axialLo, 1)),
          diagLo,
        );
        const resLo: v128 = i16x8.shr_s(i16x8.add(accLo, vBias8), 4);

        const diagHi: v128 = i16x8.add(
          i16x8.add(i16x8.extend_high_i8x16_u(tPrev), i16x8.extend_high_i8x16_u(tr)),
          i16x8.add(i16x8.extend_high_i8x16_u(bPrev), i16x8.extend_high_i8x16_u(br)),
        );
        const axialHi: v128 = i16x8.add(
          i16x8.add(i16x8.extend_high_i8x16_u(tc), i16x8.extend_high_i8x16_u(bc)),
          i16x8.add(i16x8.extend_high_i8x16_u(mPrev), i16x8.extend_high_i8x16_u(mr)),
        );
        const accHi: v128 = i16x8.sub(
          i16x8.sub(i16x8.mul(i16x8.extend_high_i8x16_u(mc), vC28), i16x8.shl(axialHi, 1)),
          diagHi,
        );
        const resHi: v128 = i16x8.shr_s(i16x8.add(accHi, vBias8), 4);

        v128.store(dst + i, i8x16.narrow_i16x8_u(resLo, resHi));

        tPrev = tNext;
        mPrev = mNext;
        bPrev = bNext;
      }
    }

    // Remaining interior bytes before right border
    for (; i < byteEnd; i++) {
      const diag: i32 =
        <i32>load<u8>(rm1 + i - 4) + <i32>load<u8>(rm1 + i + 4) +
        <i32>load<u8>(rp1 + i - 4) + <i32>load<u8>(rp1 + i + 4);
      const axial: i32 =
        <i32>load<u8>(rm1 + i) + <i32>load<u8>(rp1 + i) +
        <i32>load<u8>(r0 + i - 4) + <i32>load<u8>(r0 + i + 4);
      const acc: i32 = <i32>load<u8>(r0 + i) * 28 - (axial << 1) - diag;
      store<u8>(dst + i, clamp255((acc + 8) >> 4));
    }

    // Right border pixel x = tw - 1
    {
      const x0: usize = (<usize>(tw - 1)) << 2;
      const xm1: usize = (<usize>(tw - 2)) << 2;
      for (let c: usize = 0; c < 4; c++) {
        const diag: i32 =
          <i32>load<u8>(rm1 + xm1 + c) + <i32>load<u8>(rm1 + x0 + c) +
          <i32>load<u8>(rp1 + xm1 + c) + <i32>load<u8>(rp1 + x0 + c);
        const axial: i32 =
          <i32>load<u8>(rm1 + x0 + c) + <i32>load<u8>(rp1 + x0 + c) +
          <i32>load<u8>(r0 + xm1 + c) + <i32>load<u8>(r0 + x0 + c);
        const acc: i32 = <i32>load<u8>(r0 + x0 + c) * 28 - (axial << 1) - diag;
        store<u8>(dst + x0 + c, clamp255((acc + 8) >> 4));
      }
    }
  }
}

function stageQoiEncode(tw: u32, th: u32): u32 {
  store<u32>(OUTPUT_OFF, 0x66696f71); // "qoif"
  store<u8>(OUTPUT_OFF + 4, <u8>((tw >> 24) & 0xff));
  store<u8>(OUTPUT_OFF + 5, <u8>((tw >> 16) & 0xff));
  store<u8>(OUTPUT_OFF + 6, <u8>((tw >> 8) & 0xff));
  store<u8>(OUTPUT_OFF + 7, <u8>(tw & 0xff));
  store<u8>(OUTPUT_OFF + 8, <u8>((th >> 24) & 0xff));
  store<u8>(OUTPUT_OFF + 9, <u8>((th >> 16) & 0xff));
  store<u8>(OUTPUT_OFF + 10, <u8>((th >> 8) & 0xff));
  store<u8>(OUTPUT_OFF + 11, <u8>(th & 0xff));
  store<u8>(OUTPUT_OFF + 12, 4);
  store<u8>(OUTPUT_OFF + 13, 0);
  let pos: usize = OUTPUT_OFF + 14;

  const vZero: v128 = i32x4(0, 0, 0, 0);
  for (let off: usize = 0; off < 256; off += 16) {
    v128.store(QOI_IDX_OFF + off, vZero);
  }

  let pr: u32 = 0;
  let pg: u32 = 0;
  let pb: u32 = 0;
  let pa: u32 = 255;
  let prevPx: u32 = 0xff000000;
  let run: u32 = 0;
  const pixelCount: u32 = tw * th;
  const lastPixel: u32 = pixelCount - 1;

  for (let i: u32 = 0; i < pixelCount; i++) {
    const px: u32 = load<u32>(SHARP_OFF + ((<usize>i) << 2));

    if (px == prevPx) {
      run++;
      if (run == 62 || i == lastPixel) {
        store<u8>(pos, <u8>(0xc0 | (run - 1)));
        pos++;
        run = 0;
      }
    } else {
      if (run > 0) {
        store<u8>(pos, <u8>(0xc0 | (run - 1)));
        pos++;
        run = 0;
      }
      const r: u32 = px & 0xff;
      const g: u32 = (px >> 8) & 0xff;
      const b: u32 = (px >> 16) & 0xff;
      const a: u32 = px >> 24;
      const idx: u32 = (r * 3 + g * 5 + b * 7 + a * 11) & 63;
      const idxPtr: usize = QOI_IDX_OFF + ((<usize>idx) << 2);
      if (load<u32>(idxPtr) == px) {
        store<u8>(pos, <u8>idx);
        pos++;
      } else {
        store<u32>(idxPtr, px);
        if (a == pa) {
          const vr: i32 = <i32><i8>(r - pr);
          const vg: i32 = <i32><i8>(g - pg);
          const vb: i32 = <i32><i8>(b - pb);
          const vgR: i32 = <i32><i8>(vr - vg);
          const vgB: i32 = <i32><i8>(vb - vg);
          if (<u32>(vr + 2) <= 3 && <u32>(vg + 2) <= 3 && <u32>(vb + 2) <= 3) {
            store<u8>(pos, <u8>(0x40 | ((vr + 2) << 4) | ((vg + 2) << 2) | (vb + 2)));
            pos++;
          } else if (<u32>(vg + 32) <= 63 && <u32>(vgR + 8) <= 15 && <u32>(vgB + 8) <= 15) {
            store<u8>(pos, <u8>(0x80 | (vg + 32)));
            store<u8>(pos + 1, <u8>(((vgR + 8) << 4) | (vgB + 8)));
            pos += 2;
          } else {
            store<u8>(pos, 0xfe);
            store<u8>(pos + 1, <u8>r);
            store<u8>(pos + 2, <u8>g);
            store<u8>(pos + 3, <u8>b);
            pos += 4;
          }
        } else {
          store<u8>(pos, 0xff);
          store<u8>(pos + 1, <u8>r);
          store<u8>(pos + 2, <u8>g);
          store<u8>(pos + 3, <u8>b);
          store<u8>(pos + 4, <u8>a);
          pos += 5;
        }
      }
      pr = r;
      pg = g;
      pb = b;
      pa = a;
      prevPx = px;
    }
  }

  store<u32>(pos, 0);
  store<u32>(pos + 4, 0x01000000);
  pos += 8;
  return <u32>(pos - OUTPUT_OFF);
}

export function get_input_ptr(): u32 {
  return <u32>INPUT_OFF;
}

export function get_output_ptr(): u32 {
  return <u32>OUTPUT_OFF;
}

export function get_result_ptr(): u32 {
  return <u32>RESULT_OFF;
}

export function photo_thumbnail(width: u32, height: u32, orient: u32): u32 {
  store<u32>(RESULT_OFF, 0, 0);
  store<u32>(RESULT_OFF, 0, 4);
  store<u32>(RESULT_OFF, 0, 8);
  store<u32>(RESULT_OFF, 0, 12);

  if (width < 4 || height < 4 || (width & 1) != 0 || (height & 1) != 0) return 0;
  if (width * height > MAX_PIXELS) return 0;

  stageExifOrient(width, height, orient);
  const ow: u32 = gOw;
  const oh: u32 = gOh;

  const tw: u32 = ow >> 1;
  const th: u32 = oh >> 1;
  stageLanczos3Horiz(ow, oh, tw);
  stageLanczos3Vert(tw, oh, th);
  stageUnsharpMask(tw, th);

  const encodedBytes: u32 = stageQoiEncode(tw, th);
  let qoiHash: u32 = 0x811c9dc5;
  let i: usize = 0;
  const end4: usize = (<usize>encodedBytes) & ~(<usize>3);
  for (; i < end4; i += 4) {
    const w: u32 = load<u32>(OUTPUT_OFF + i);
    qoiHash = (qoiHash ^ (w & 0xff)) * 0x01000193;
    qoiHash = (qoiHash ^ ((w >> 8) & 0xff)) * 0x01000193;
    qoiHash = (qoiHash ^ ((w >> 16) & 0xff)) * 0x01000193;
    qoiHash = (qoiHash ^ (w >> 24)) * 0x01000193;
  }
  for (; i < <usize>encodedBytes; i++) {
    qoiHash = (qoiHash ^ <u32>load<u8>(OUTPUT_OFF + i)) * 0x01000193;
  }

  store<u32>(RESULT_OFF, tw, 0);
  store<u32>(RESULT_OFF, th, 4);
  store<u32>(RESULT_OFF, encodedBytes, 8);
  store<u32>(RESULT_OFF, qoiHash, 12);
  return qoiHash;
}
