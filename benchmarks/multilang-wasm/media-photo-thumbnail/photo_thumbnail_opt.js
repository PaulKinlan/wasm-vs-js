// Track B JavaScript optimization for media.photo-thumbnail.v1:
// - Stage 1 (EXIF-6 transpose): 16x16 cache-blocked tiled Uint32Array transpose
//   with 4x inner unrolling (eliminating 1,920-byte strided cache misses).
// - Stage 2a (Horizontal Lanczos-3): Border-split sliding 6-pixel register
//   window across all 4 unrolled channels (cutting memory loads 3x: 2 new pixels
//   per output instead of 6, zero inner clamping branches).
// - Stage 2b (Vertical Lanczos-3): 4x unrolled byte loop with hoisted row offsets.
// - Stage 3 (3x3 Unsharp Mask): Border-split sliding 3-column register window
//   reusing vertical column sums across adjacent pixels (cutting memory loads 3x:
//   3 loads per channel instead of 9, exact integer algebra).
// - Stage 4 (QOI + FNV-1a): Single Uint32Array pixel load (skipping channel
//   unpack on runs), cached Uint32Array views, and 4x-unrolled signed-int32 FNV-1a.
// Equivalence class: bit-identical QOI bitstream (197,203 bytes, digest 0xcf0952d1).

const PHOTO_WIDTH = 640;
const PHOTO_HEIGHT = 480;
const PHOTO_ORIENT = 6;
const MAX_PIXELS = PHOTO_WIDTH * PHOTO_HEIGHT;
const FNV_PRIME = 0x01000193;
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

const ORIENT_AB = new ArrayBuffer(MAX_PIXELS * 4);
const ORIENT_U8 = new Uint8Array(ORIENT_AB);
const ORIENT_U32 = new Uint32Array(ORIENT_AB);
const HORIZ_U8 = new Uint8Array((MAX_PIXELS >> 1) * 4);
const VERT_U8 = new Uint8Array((MAX_PIXELS >> 2) * 4);
const SHARP_AB = new ArrayBuffer((MAX_PIXELS >> 2) * 4);
const SHARP_U8 = new Uint8Array(SHARP_AB);
const SHARP_U32 = new Uint32Array(SHARP_AB);
const QOI_OUT_AB = new ArrayBuffer((MAX_PIXELS >> 2) * 5 + 32);
const QOI_OUT_U8 = new Uint8Array(QOI_OUT_AB);
const QOI_OUT_U32 = new Uint32Array(QOI_OUT_AB);
const QOI_INDEX = new Uint32Array(64);

let cachedSrcRgba = null;
let cachedSrc32 = null;

export function runPhotoThumbnailOpt(fixtureInput) {
  let width, height, orient, rgba;
  if (fixtureInput instanceof Uint8Array) {
    width = PHOTO_WIDTH;
    height = PHOTO_HEIGHT;
    orient = PHOTO_ORIENT;
    rgba = fixtureInput;
  } else {
    width = fixtureInput.width;
    height = fixtureInput.height;
    orient = fixtureInput.orient;
    rgba = fixtureInput.rgba;
  }
  if (width * height > MAX_PIXELS || (width & 1) !== 0 || (height & 1) !== 0) {
    throw new Error(`Unsupported dimensions: ${width}x${height}`);
  }

  let src32;
  if (cachedSrcRgba === rgba) {
    src32 = cachedSrc32;
  } else {
    src32 = new Uint32Array(rgba.buffer, rgba.byteOffset, width * height);
    cachedSrcRgba = rgba;
    cachedSrc32 = src32;
  }

  // Stage 1: Cache-blocked 16x16 EXIF auto-orient
  let ow, oh;
  if (orient === 6) {
    ow = height;
    oh = width;
    const TILE = 16;
    for (let by = 0; by < height; by += TILE) {
      const yEnd = by + TILE < height ? by + TILE : height;
      for (let bx = 0; bx < width; bx += TILE) {
        const xEnd = bx + TILE < width ? bx + TILE : width;
        for (let sy = by; sy < yEnd; sy++) {
          const dx = height - 1 - sy;
          const srcRow = sy * width;
          let sx = bx;
          const xEnd4 = xEnd - 3;
          let dstIdx = sx * ow + dx;
          for (; sx < xEnd4; sx += 4) {
            ORIENT_U32[dstIdx] = src32[srcRow + sx];
            dstIdx += ow;
            ORIENT_U32[dstIdx] = src32[srcRow + sx + 1];
            dstIdx += ow;
            ORIENT_U32[dstIdx] = src32[srcRow + sx + 2];
            dstIdx += ow;
            ORIENT_U32[dstIdx] = src32[srcRow + sx + 3];
            dstIdx += ow;
          }
          for (; sx < xEnd; sx++) {
            ORIENT_U32[dstIdx] = src32[srcRow + sx];
            dstIdx += ow;
          }
        }
      }
    }
  } else if (orient === 8) {
    ow = height;
    oh = width;
    for (let sy = 0; sy < height; sy++) {
      const srcRow = sy * width;
      for (let sx = 0; sx < width; sx++) {
        ORIENT_U32[(width - 1 - sx) * ow + sy] = src32[srcRow + sx];
      }
    }
  } else if (orient === 3) {
    ow = width;
    oh = height;
    const total = width * height;
    for (let i = 0; i < total; i++) ORIENT_U32[total - 1 - i] = src32[i];
  } else {
    ow = width;
    oh = height;
    ORIENT_U32.set(src32);
  }

  const tw = ow >> 1;
  const th = oh >> 1;
  const srcStride = ow << 2;
  const horizStride = tw << 2;

  // Stage 2a: Horizontal Lanczos-3 with sliding 6-pixel register window (w = [100, -557, 2505, 2505, -557, 100])
  const lastX = tw - 1;
  for (let y = 0; y < oh; y++) {
    const sRow = y * srcStride;
    let dst = y * horizStride;

    // Seed sliding window for x = 0: taps at [0, 0, 0, 1, 2, 3]
    let r0 = ORIENT_U8[sRow], g0 = ORIENT_U8[sRow + 1], b0 = ORIENT_U8[sRow + 2], a0 = ORIENT_U8[sRow + 3];
    let r1 = r0, g1 = g0, b1 = b0, a1 = a0;
    let r2 = r0, g2 = g0, b2 = b0, a2 = a0;
    let r3 = ORIENT_U8[sRow + 4], g3 = ORIENT_U8[sRow + 5], b3 = ORIENT_U8[sRow + 6], a3 = ORIENT_U8[sRow + 7];
    let r4 = ORIENT_U8[sRow + 8], g4 = ORIENT_U8[sRow + 9], b4 = ORIENT_U8[sRow + 10], a4 = ORIENT_U8[sRow + 11];
    let r5 = ORIENT_U8[sRow + 12], g5 = ORIENT_U8[sRow + 13], b5 = ORIENT_U8[sRow + 14], a5 = ORIENT_U8[sRow + 15];

    let v;
    v = ((r0 + r5) * 100 - (r1 + r4) * 557 + (r2 + r3) * 2505 + 2048) >> 12;
    HORIZ_U8[dst] = v < 0 ? 0 : v > 255 ? 255 : v;
    v = ((g0 + g5) * 100 - (g1 + g4) * 557 + (g2 + g3) * 2505 + 2048) >> 12;
    HORIZ_U8[dst + 1] = v < 0 ? 0 : v > 255 ? 255 : v;
    v = ((b0 + b5) * 100 - (b1 + b4) * 557 + (b2 + b3) * 2505 + 2048) >> 12;
    HORIZ_U8[dst + 2] = v < 0 ? 0 : v > 255 ? 255 : v;
    v = ((a0 + a5) * 100 - (a1 + a4) * 557 + (a2 + a3) * 2505 + 2048) >> 12;
    HORIZ_U8[dst + 3] = v < 0 ? 0 : v > 255 ? 255 : v;
    dst += 4;

    // Interior x = 1 .. tw - 2: advance window by 2 pixels per step (only 2 pixel loads!)
    let sPtr = sRow + 16; // points to pixel 4 (= 2*1 + 2)
    for (let x = 1; x < lastX; x++) {
      r0 = r2; g0 = g2; b0 = b2; a0 = a2;
      r1 = r3; g1 = g3; b1 = b3; a1 = a3;
      r2 = r4; g2 = g4; b2 = b4; a2 = a4;
      r3 = r5; g3 = g5; b3 = b5; a3 = a5;
      r4 = ORIENT_U8[sPtr]; g4 = ORIENT_U8[sPtr + 1]; b4 = ORIENT_U8[sPtr + 2]; a4 = ORIENT_U8[sPtr + 3];
      r5 = ORIENT_U8[sPtr + 4]; g5 = ORIENT_U8[sPtr + 5]; b5 = ORIENT_U8[sPtr + 6]; a5 = ORIENT_U8[sPtr + 7];
      sPtr += 8;

      v = ((r0 + r5) * 100 - (r1 + r4) * 557 + (r2 + r3) * 2505 + 2048) >> 12;
      HORIZ_U8[dst] = v < 0 ? 0 : v > 255 ? 255 : v;
      v = ((g0 + g5) * 100 - (g1 + g4) * 557 + (g2 + g3) * 2505 + 2048) >> 12;
      HORIZ_U8[dst + 1] = v < 0 ? 0 : v > 255 ? 255 : v;
      v = ((b0 + b5) * 100 - (b1 + b4) * 557 + (b2 + b3) * 2505 + 2048) >> 12;
      HORIZ_U8[dst + 2] = v < 0 ? 0 : v > 255 ? 255 : v;
      v = ((a0 + a5) * 100 - (a1 + a4) * 557 + (a2 + a3) * 2505 + 2048) >> 12;
      HORIZ_U8[dst + 3] = v < 0 ? 0 : v > 255 ? 255 : v;
      dst += 4;
    }

    // Right border x = tw - 1: taps at [ow-4, ow-3, ow-2, ow-1, ow-1, ow-1]
    r0 = r2; g0 = g2; b0 = b2; a0 = a2;
    r1 = r3; g1 = g3; b1 = b3; a1 = a3;
    r2 = r4; g2 = g4; b2 = b4; a2 = a4;
    r3 = r5; g3 = g5; b3 = b5; a3 = a5;
    r4 = r5; g4 = g5; b4 = b5; a4 = a5;
    v = ((r0 + r5) * 100 - (r1 + r4) * 557 + (r2 + r3) * 2505 + 2048) >> 12;
    HORIZ_U8[dst] = v < 0 ? 0 : v > 255 ? 255 : v;
    v = ((g0 + g5) * 100 - (g1 + g4) * 557 + (g2 + g3) * 2505 + 2048) >> 12;
    HORIZ_U8[dst + 1] = v < 0 ? 0 : v > 255 ? 255 : v;
    v = ((b0 + b5) * 100 - (b1 + b4) * 557 + (b2 + b3) * 2505 + 2048) >> 12;
    HORIZ_U8[dst + 2] = v < 0 ? 0 : v > 255 ? 255 : v;
    v = ((a0 + a5) * 100 - (a1 + a4) * 557 + (a2 + a3) * 2505 + 2048) >> 12;
    HORIZ_U8[dst + 3] = v < 0 ? 0 : v > 255 ? 255 : v;
  }

  // Stage 2b: Vertical Lanczos-3 (4x unrolled byte loop)
  for (let y = 0; y < th; y++) {
    const base = y << 1;
    const y0 = (base - 2 < 0 ? 0 : base - 2) * horizStride;
    const y1 = (base - 1 < 0 ? 0 : base - 1) * horizStride;
    const y2 = base * horizStride;
    const y3 = (base + 1) * horizStride;
    const y4 = (base + 2 >= oh ? oh - 1 : base + 2) * horizStride;
    const y5 = (base + 3 >= oh ? oh - 1 : base + 3) * horizStride;
    const dRow = y * horizStride;

    for (let i = 0; i < horizStride; i += 4) {
      let v;
      v = ((HORIZ_U8[y0 + i] + HORIZ_U8[y5 + i]) * 100 - (HORIZ_U8[y1 + i] + HORIZ_U8[y4 + i]) * 557 + (HORIZ_U8[y2 + i] + HORIZ_U8[y3 + i]) * 2505 + 2048) >> 12;
      VERT_U8[dRow + i] = v < 0 ? 0 : v > 255 ? 255 : v;
      const i1 = i + 1;
      v = ((HORIZ_U8[y0 + i1] + HORIZ_U8[y5 + i1]) * 100 - (HORIZ_U8[y1 + i1] + HORIZ_U8[y4 + i1]) * 557 + (HORIZ_U8[y2 + i1] + HORIZ_U8[y3 + i1]) * 2505 + 2048) >> 12;
      VERT_U8[dRow + i1] = v < 0 ? 0 : v > 255 ? 255 : v;
      const i2 = i + 2;
      v = ((HORIZ_U8[y0 + i2] + HORIZ_U8[y5 + i2]) * 100 - (HORIZ_U8[y1 + i2] + HORIZ_U8[y4 + i2]) * 557 + (HORIZ_U8[y2 + i2] + HORIZ_U8[y3 + i2]) * 2505 + 2048) >> 12;
      VERT_U8[dRow + i2] = v < 0 ? 0 : v > 255 ? 255 : v;
      const i3 = i + 3;
      v = ((HORIZ_U8[y0 + i3] + HORIZ_U8[y5 + i3]) * 100 - (HORIZ_U8[y1 + i3] + HORIZ_U8[y4 + i3]) * 557 + (HORIZ_U8[y2 + i3] + HORIZ_U8[y3 + i3]) * 2505 + 2048) >> 12;
      VERT_U8[dRow + i3] = v < 0 ? 0 : v > 255 ? 255 : v;
    }
  }

  // Stage 3: 3x3 Unsharp Mask with sliding 3-column register window
  // Kernel: [-1,-2,-1; -2,28,-2; -1,-2,-1] / 16
  // With colDiag(x) = top[x] + bot[x], colAll(x) = colDiag(x) + 2*mid[x]:
  // acc(x) = 28*mid[x] - colAll(x-1) - colAll(x+1) - 2*colDiag(x)
  for (let y = 0; y < th; y++) {
    const ym1 = (y > 0 ? y - 1 : 0) * horizStride;
    const y0 = y * horizStride;
    const yp1 = (y + 1 < th ? y + 1 : th - 1) * horizStride;

    // Seed column 0 (duplicated at x = -1)
    let cmR = VERT_U8[y0], cmG = VERT_U8[y0 + 1], cmB = VERT_U8[y0 + 2], cmA = VERT_U8[y0 + 3];
    let cdR = VERT_U8[ym1] + VERT_U8[yp1];
    let cdG = VERT_U8[ym1 + 1] + VERT_U8[yp1 + 1];
    let cdB = VERT_U8[ym1 + 2] + VERT_U8[yp1 + 2];
    let cdA = VERT_U8[ym1 + 3] + VERT_U8[yp1 + 3];
    let caR = cdR + (cmR << 1), caG = cdG + (cmG << 1), caB = cdB + (cmB << 1), caA = cdA + (cmA << 1);
    let paR = caR, paG = caG, paB = caB, paA = caA;

    let dst = y0;
    for (let x = 0; x < lastX; x++) {
      const nx = (x + 1) << 2;
      const nmR = VERT_U8[y0 + nx], nmG = VERT_U8[y0 + nx + 1], nmB = VERT_U8[y0 + nx + 2], nmA = VERT_U8[y0 + nx + 3];
      const ndR = VERT_U8[ym1 + nx] + VERT_U8[yp1 + nx];
      const ndG = VERT_U8[ym1 + nx + 1] + VERT_U8[yp1 + nx + 1];
      const ndB = VERT_U8[ym1 + nx + 2] + VERT_U8[yp1 + nx + 2];
      const ndA = VERT_U8[ym1 + nx + 3] + VERT_U8[yp1 + nx + 3];
      const naR = ndR + (nmR << 1), naG = ndG + (nmG << 1), naB = ndB + (nmB << 1), naA = ndA + (nmA << 1);

      let v;
      v = (cmR * 28 - paR - naR - (cdR << 1) + 8) >> 4;
      SHARP_U8[dst] = v < 0 ? 0 : v > 255 ? 255 : v;
      v = (cmG * 28 - paG - naG - (cdG << 1) + 8) >> 4;
      SHARP_U8[dst + 1] = v < 0 ? 0 : v > 255 ? 255 : v;
      v = (cmB * 28 - paB - naB - (cdB << 1) + 8) >> 4;
      SHARP_U8[dst + 2] = v < 0 ? 0 : v > 255 ? 255 : v;
      v = (cmA * 28 - paA - naA - (cdA << 1) + 8) >> 4;
      SHARP_U8[dst + 3] = v < 0 ? 0 : v > 255 ? 255 : v;
      dst += 4;

      paR = caR; paG = caG; paB = caB; paA = caA;
      cmR = nmR; cmG = nmG; cmB = nmB; cmA = nmA;
      cdR = ndR; cdG = ndG; cdB = ndB; cdA = ndA;
      caR = naR; caG = naG; caB = naB; caA = naA;
    }

    // Last column x = tw - 1 (right neighbor clamped to x)
    let v;
    v = (cmR * 28 - paR - caR - (cdR << 1) + 8) >> 4;
    SHARP_U8[dst] = v < 0 ? 0 : v > 255 ? 255 : v;
    v = (cmG * 28 - paG - caG - (cdG << 1) + 8) >> 4;
    SHARP_U8[dst + 1] = v < 0 ? 0 : v > 255 ? 255 : v;
    v = (cmB * 28 - paB - caB - (cdB << 1) + 8) >> 4;
    SHARP_U8[dst + 2] = v < 0 ? 0 : v > 255 ? 255 : v;
    v = (cmA * 28 - paA - caA - (cdA << 1) + 8) >> 4;
    SHARP_U8[dst + 3] = v < 0 ? 0 : v > 255 ? 255 : v;
  }

  // Stage 4: Spec-compliant QOI binary encode (single Uint32 pixel read on LE)
  QOI_OUT_U8[0] = 0x71;
  QOI_OUT_U8[1] = 0x6f;
  QOI_OUT_U8[2] = 0x69;
  QOI_OUT_U8[3] = 0x66;
  QOI_OUT_U8[4] = (tw >>> 24) & 0xff;
  QOI_OUT_U8[5] = (tw >>> 16) & 0xff;
  QOI_OUT_U8[6] = (tw >>> 8) & 0xff;
  QOI_OUT_U8[7] = tw & 0xff;
  QOI_OUT_U8[8] = (th >>> 24) & 0xff;
  QOI_OUT_U8[9] = (th >>> 16) & 0xff;
  QOI_OUT_U8[10] = (th >>> 8) & 0xff;
  QOI_OUT_U8[11] = th & 0xff;
  QOI_OUT_U8[12] = 4;
  QOI_OUT_U8[13] = 0;
  let pos = 14;

  QOI_INDEX.fill(0);
  let pr = 0, pg = 0, pb = 0, pa = 255;
  let prevPx = 0xff000000 >>> 0;
  let run = 0;
  const pixelCount = tw * th;
  const lastPixel = pixelCount - 1;

  for (let i = 0; i < pixelCount; i++) {
    const px = IS_LITTLE_ENDIAN
      ? SHARP_U32[i]
      : (SHARP_U8[i << 2] | (SHARP_U8[(i << 2) + 1] << 8) | (SHARP_U8[(i << 2) + 2] << 16) | (SHARP_U8[(i << 2) + 3] << 24)) >>> 0;

    if (px === prevPx) {
      run++;
      if (run === 62 || i === lastPixel) {
        QOI_OUT_U8[pos++] = 0xc0 | (run - 1);
        run = 0;
      }
    } else {
      if (run > 0) {
        QOI_OUT_U8[pos++] = 0xc0 | (run - 1);
        run = 0;
      }
      const r = px & 255;
      const g = (px >>> 8) & 255;
      const b = (px >>> 16) & 255;
      const a = px >>> 24;
      const idx = (r * 3 + g * 5 + b * 7 + a * 11) & 63;
      if (QOI_INDEX[idx] === px) {
        QOI_OUT_U8[pos++] = idx;
      } else {
        QOI_INDEX[idx] = px;
        if (a === pa) {
          const vr = ((r - pr) << 24) >> 24;
          const vg = ((g - pg) << 24) >> 24;
          const vb = ((b - pb) << 24) >> 24;
          if (vr >= -2 && vr <= 1 && vg >= -2 && vg <= 1 && vb >= -2 && vb <= 1) {
            QOI_OUT_U8[pos++] = 0x40 | ((vr + 2) << 4) | ((vg + 2) << 2) | (vb + 2);
          } else {
            const vgR = ((vr - vg) << 24) >> 24;
            const vgB = ((vb - vg) << 24) >> 24;
            if (vg >= -32 && vg <= 31 && vgR >= -8 && vgR <= 7 && vgB >= -8 && vgB <= 7) {
              QOI_OUT_U8[pos++] = 0x80 | (vg + 32);
              QOI_OUT_U8[pos++] = ((vgR + 8) << 4) | (vgB + 8);
            } else {
              QOI_OUT_U8[pos++] = 0xfe;
              QOI_OUT_U8[pos++] = r;
              QOI_OUT_U8[pos++] = g;
              QOI_OUT_U8[pos++] = b;
            }
          }
        } else {
          QOI_OUT_U8[pos++] = 0xff;
          QOI_OUT_U8[pos++] = r;
          QOI_OUT_U8[pos++] = g;
          QOI_OUT_U8[pos++] = b;
          QOI_OUT_U8[pos++] = a;
        }
      }
      pr = r; pg = g; pb = b; pa = a;
      prevPx = px;
    }
  }

  QOI_OUT_U8[pos] = 0; QOI_OUT_U8[pos + 1] = 0; QOI_OUT_U8[pos + 2] = 0; QOI_OUT_U8[pos + 3] = 0;
  QOI_OUT_U8[pos + 4] = 0; QOI_OUT_U8[pos + 5] = 0; QOI_OUT_U8[pos + 6] = 0; QOI_OUT_U8[pos + 7] = 1;
  pos += 8;

  // 4x unrolled signed-int32 FNV-1a digest over encoded QOI bytes
  let qoiHash = 0x811c9dc5 | 0;
  let i = 0;
  if (IS_LITTLE_ENDIAN) {
    const words = pos >>> 2;
    for (let wIdx = 0; wIdx < words; wIdx++) {
      const w = QOI_OUT_U32[wIdx];
      qoiHash = Math.imul(qoiHash ^ (w & 255), FNV_PRIME);
      qoiHash = Math.imul(qoiHash ^ ((w >>> 8) & 255), FNV_PRIME);
      qoiHash = Math.imul(qoiHash ^ ((w >>> 16) & 255), FNV_PRIME);
      qoiHash = Math.imul(qoiHash ^ (w >>> 24), FNV_PRIME);
    }
    i = words << 2;
  }
  for (; i < pos; i++) {
    qoiHash = Math.imul(qoiHash ^ QOI_OUT_U8[i], FNV_PRIME);
  }
  const finalHash = qoiHash >>> 0;

  return {
    thumbWidth: tw,
    thumbHeight: th,
    encodedBytes: pos,
    qoiHash: finalHash,
    digest: `0x${finalHash.toString(16).padStart(8, "0")}`,
  };
}
