// Deterministic Photo Thumbnail Pipeline engine (JS + Wasm + Track B SIMD128).
//
// Full fixed-point integer pipeline on a 640x480 synthetic RGBA phone photo
// (1,228,800 bytes) with EXIF orientation 6 (90 deg CW rotation):
//   1. EXIF auto-orient (640x480 -> 480x640)
//   2. Separable Q12 fixed-point Lanczos-3 6-tap resize (480x640 -> 240x320)
//   3. 3x3 unsharp-mask sharpen filter (240x320 -> 240x320)
//   4. Spec-compliant QOI binary encoding + 32-bit FNV-1a digest over QOI bytes
//
// Pure integer arithmetic throughout so JavaScript, C, C++, Rust, and C SIMD128
// produce 100% bit-identical QOI bytes and digests.

export const PHOTO_WIDTH = 640;
export const PHOTO_HEIGHT = 480;
export const PHOTO_ORIENT = 6;

export const DEFAULT_WASM_URL =
  "/artifacts/multilang-wasm-benchmark/photo_thumbnail_c.wasm";

// Normalized Q12 6-tap Lanczos-3 weights at x = [-2.5, -1.5, -0.5, +0.5, +1.5, +2.5]
// Exact sum = 100 - 557 + 2505 + 2505 - 557 + 100 = 4096.
export const LANCZOS3_Q12 = new Int32Array([100, -557, 2505, 2505, -557, 100]);

// Reusable scratch buffers for steady-state JS execution (zero per-run GC churn)
const MAX_PIXELS = PHOTO_WIDTH * PHOTO_HEIGHT;
const JS_ORIENT_BUF = new Uint8Array(MAX_PIXELS * 4);
const JS_HORIZ_BUF = new Uint8Array((MAX_PIXELS >> 1) * 4);
const JS_VERT_BUF = new Uint8Array((MAX_PIXELS >> 2) * 4);
const JS_SHARP_BUF = new Uint8Array((MAX_PIXELS >> 2) * 4);
const JS_QOI_OUT = new Uint8Array((MAX_PIXELS >> 2) * 5 + 32);
const JS_QOI_INDEX = new Uint32Array(64);

function clamp255(v) {
  return v < 0 ? 0 : v > 255 ? 255 : v;
}

/**
 * Generates a deterministic 640x480 synthetic RGBA phone photo containing
 * smooth sky gradients, a sun disc, mountain silhouette ridges, sharp
 * architectural edges with lit windows, fine foreground texture, and subtle
 * deterministic sensor grain.
 */
export function generateFixture() {
  const w = PHOTO_WIDTH;
  const h = PHOTO_HEIGHT;
  const rgba = new Uint8Array(w * h * 4);
  let seed = 0x51a7c3d9 >>> 0;

  for (let y = 0; y < h; y++) {
    // Horizon and mountain ridge height vary deterministically with y/x
    for (let x = 0; x < w; x++) {
      // Deterministic xorshift32 sensor noise
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      const noise = ((seed & 7) - 3);

      let r;
      let g;
      let b;

      // Sky gradient (top 55%)
      const ridge =
        230 +
        (((x * 7) % 53) - 26) +
        ((((x * 3 + 17) & 63) < 32) ? ((x * 3 + 17) & 31) : (31 - ((x * 3 + 17) & 31)));

      if (y < ridge) {
        r = 32 + ((y * 170) / 280 | 0);
        g = 86 + ((y * 120) / 280 | 0);
        b = 185 + ((y * 55) / 280 | 0);

        // Sun disc + soft radial halo around (480, 110)
        const dx = x - 480;
        const dy = y - 110;
        const d2 = dx * dx + dy * dy;
        if (d2 < 1296) {
          r = 255;
          g = 248;
          b = 215;
        } else if (d2 < 9000) {
          const boost = ((9000 - d2) * 70) / 9000 | 0;
          r = clamp255(r + boost);
          g = clamp255(g + (boost >> 1));
        }
      } else if (y < 330) {
        // Mountain range & sharp architectural blocks
        r = 46 + (((y - ridge) * 3) >> 2);
        g = 58 + (((y - ridge) * 2) >> 2);
        b = 84 + (((y - ridge) * 2) >> 2);

        // Sharp geometric buildings with crisp high-contrast edges & windows
        if (x >= 90 && x < 210 && y >= 195 && y < 330) {
          r = 44;
          g = 50;
          b = 62;
          if (((x - 96) % 16) < 8 && ((y - 202) % 18) < 10 && x >= 98 && x < 202 && y >= 204) {
            const lit = ((x * 13 + y * 7) & 3) !== 0;
            r = lit ? 242 : 76;
            g = lit ? 214 : 88;
            b = lit ? 132 : 108;
          }
        } else if (x >= 250 && x < 390 && y >= 170 && y < 330) {
          r = 58;
          g = 62;
          b = 74;
          if (((x - 258) % 14) < 7 && ((y - 178) % 16) < 8 && x >= 260 && x < 382 && y >= 180) {
            r = 210;
            g = 228;
            b = 248;
          }
        }
      } else {
        // Foreground textured ground / water reflection with fine diagonal hatch
        const depth = y - 330;
        const hatch = ((x + y * 2) & 7) === 0 ? 18 : (((x * 3 - y) & 15) === 0 ? -14 : 0);
        r = 42 + (depth >> 1) + hatch;
        g = 78 + ((depth * 3) >> 2) + hatch;
        b = 64 + (depth >> 2) - (hatch >> 1);
      }

      // Crisp reference calibration bars in top-left corner (high-contrast Lanczos test)
      if (x >= 24 && x < 88 && y >= 24 && y < 72) {
        const stripe = ((x - 24) >> 2) & 1;
        r = stripe ? 245 : 18;
        g = stripe ? 245 : 18;
        b = stripe ? 245 : 22;
      } else {
        r += noise;
        g += noise;
        b += noise;
      }

      const off = (y * w + x) * 4;
      rgba[off] = clamp255(r);
      rgba[off + 1] = clamp255(g);
      rgba[off + 2] = clamp255(b);
      rgba[off + 3] = 255;
    }
  }

  return { width: w, height: h, orient: PHOTO_ORIENT, rgba };
}

function unpackFixture(fixture) {
  if (fixture instanceof Uint8Array) {
    return { width: PHOTO_WIDTH, height: PHOTO_HEIGHT, orient: PHOTO_ORIENT, rgba: fixture };
  }
  return fixture;
}

export function runJs(fixtureInput) {
  const { width, height, orient, rgba } = unpackFixture(fixtureInput);
  if (width * height > MAX_PIXELS || (width & 1) !== 0 || (height & 1) !== 0) {
    throw new Error(`Unsupported dimensions: ${width}x${height}`);
  }

  // Stage 1: EXIF auto-orient
  const src32 = new Uint32Array(rgba.buffer, rgba.byteOffset, width * height);
  const orient32 = new Uint32Array(JS_ORIENT_BUF.buffer, 0, width * height);
  let ow;
  let oh;

  if (orient === 6) {
    // 90 deg clockwise: (sx, sy) -> (dx = height - 1 - sy, dy = sx)
    ow = height;
    oh = width;
    for (let sy = 0; sy < height; sy++) {
      const dx = height - 1 - sy;
      const srcRow = sy * width;
      for (let sx = 0; sx < width; sx++) {
        orient32[sx * ow + dx] = src32[srcRow + sx];
      }
    }
  } else if (orient === 8) {
    // 90 deg counter-clockwise: (sx, sy) -> (dx = sy, dy = width - 1 - sx)
    ow = height;
    oh = width;
    for (let sy = 0; sy < height; sy++) {
      const srcRow = sy * width;
      for (let sx = 0; sx < width; sx++) {
        orient32[(width - 1 - sx) * ow + sy] = src32[srcRow + sx];
      }
    }
  } else if (orient === 3) {
    // 180 deg rotation
    ow = width;
    oh = height;
    const total = width * height;
    for (let i = 0; i < total; i++) {
      orient32[total - 1 - i] = src32[i];
    }
  } else {
    ow = width;
    oh = height;
    orient32.set(src32);
  }

  const tw = ow >> 1;
  const th = oh >> 1;

  // Stage 2a: Horizontal Lanczos-3 6-tap resize (ow -> tw, height oh)
  const w0 = 100;
  const w1 = -557;
  const w2 = 2505;
  const srcStride = ow * 4;
  const horizStride = tw * 4;

  for (let y = 0; y < oh; y++) {
    const sRow = y * srcStride;
    const dRow = y * horizStride;
    for (let x = 0; x < tw; x++) {
      const base = x * 2;
      const x0 = base - 2 < 0 ? 0 : base - 2;
      const x1 = base - 1 < 0 ? 0 : base - 1;
      const x2 = base;
      const x3 = base + 1;
      const x4 = base + 2 >= ow ? ow - 1 : base + 2;
      const x5 = base + 3 >= ow ? ow - 1 : base + 3;

      const o0 = sRow + x0 * 4;
      const o1 = sRow + x1 * 4;
      const o2 = sRow + x2 * 4;
      const o3 = sRow + x3 * 4;
      const o4 = sRow + x4 * 4;
      const o5 = sRow + x5 * 4;
      const dst = dRow + x * 4;

      for (let c = 0; c < 4; c++) {
        const sum =
          (JS_ORIENT_BUF[o0 + c] + JS_ORIENT_BUF[o5 + c]) * w0 +
          (JS_ORIENT_BUF[o1 + c] + JS_ORIENT_BUF[o4 + c]) * w1 +
          (JS_ORIENT_BUF[o2 + c] + JS_ORIENT_BUF[o3 + c]) * w2;
        const val = (sum + 2048) >> 12;
        JS_HORIZ_BUF[dst + c] = val < 0 ? 0 : val > 255 ? 255 : val;
      }
    }
  }

  // Stage 2b: Vertical Lanczos-3 6-tap resize (oh -> th, width tw)
  for (let y = 0; y < th; y++) {
    const base = y * 2;
    const y0 = (base - 2 < 0 ? 0 : base - 2) * horizStride;
    const y1 = (base - 1 < 0 ? 0 : base - 1) * horizStride;
    const y2 = base * horizStride;
    const y3 = (base + 1) * horizStride;
    const y4 = (base + 2 >= oh ? oh - 1 : base + 2) * horizStride;
    const y5 = (base + 3 >= oh ? oh - 1 : base + 3) * horizStride;
    const dRow = y * horizStride;

    for (let i = 0; i < horizStride; i++) {
      const sum =
        (JS_HORIZ_BUF[y0 + i] + JS_HORIZ_BUF[y5 + i]) * w0 +
        (JS_HORIZ_BUF[y1 + i] + JS_HORIZ_BUF[y4 + i]) * w1 +
        (JS_HORIZ_BUF[y2 + i] + JS_HORIZ_BUF[y3 + i]) * w2;
      const val = (sum + 2048) >> 12;
      JS_VERT_BUF[dRow + i] = val < 0 ? 0 : val > 255 ? 255 : val;
    }
  }

  // Stage 3: 3x3 Unsharp-Mask sharpen filter ([-1,-2,-1; -2,28,-2; -1,-2,-1] / 16)
  for (let y = 0; y < th; y++) {
    const ym1 = (y > 0 ? y - 1 : 0) * horizStride;
    const y0 = y * horizStride;
    const yp1 = (y + 1 < th ? y + 1 : th - 1) * horizStride;

    for (let x = 0; x < tw; x++) {
      const xm1 = (x > 0 ? x - 1 : 0) * 4;
      const x0 = x * 4;
      const xp1 = (x + 1 < tw ? x + 1 : tw - 1) * 4;
      const dst = y0 + x0;

      for (let c = 0; c < 4; c++) {
        const diag =
          JS_VERT_BUF[ym1 + xm1 + c] + JS_VERT_BUF[ym1 + xp1 + c] +
          JS_VERT_BUF[yp1 + xm1 + c] + JS_VERT_BUF[yp1 + xp1 + c];
        const axial =
          JS_VERT_BUF[ym1 + x0 + c] + JS_VERT_BUF[yp1 + x0 + c] +
          JS_VERT_BUF[y0 + xm1 + c] + JS_VERT_BUF[y0 + xp1 + c];
        const center = JS_VERT_BUF[y0 + x0 + c];
        const acc = center * 28 - (axial << 1) - diag;
        const val = (acc + 8) >> 4;
        JS_SHARP_BUF[dst + c] = val < 0 ? 0 : val > 255 ? 255 : val;
      }
    }
  }

  // Stage 4: Spec-compliant QOI binary encode (240x320 RGBA -> JS_QOI_OUT)
  JS_QOI_OUT[0] = 0x71;
  JS_QOI_OUT[1] = 0x6f;
  JS_QOI_OUT[2] = 0x69;
  JS_QOI_OUT[3] = 0x66;
  JS_QOI_OUT[4] = (tw >>> 24) & 0xff;
  JS_QOI_OUT[5] = (tw >>> 16) & 0xff;
  JS_QOI_OUT[6] = (tw >>> 8) & 0xff;
  JS_QOI_OUT[7] = tw & 0xff;
  JS_QOI_OUT[8] = (th >>> 24) & 0xff;
  JS_QOI_OUT[9] = (th >>> 16) & 0xff;
  JS_QOI_OUT[10] = (th >>> 8) & 0xff;
  JS_QOI_OUT[11] = th & 0xff;
  JS_QOI_OUT[12] = 4;
  JS_QOI_OUT[13] = 0;
  let pos = 14;

  JS_QOI_INDEX.fill(0);
  let pr = 0;
  let pg = 0;
  let pb = 0;
  let pa = 255;
  let prevPx = 0xff000000 >>> 0;
  let run = 0;
  const pixelCount = tw * th;

  for (let i = 0; i < pixelCount; i++) {
    const off = i * 4;
    const r = JS_SHARP_BUF[off];
    const g = JS_SHARP_BUF[off + 1];
    const b = JS_SHARP_BUF[off + 2];
    const a = JS_SHARP_BUF[off + 3];
    const px = (r | (g << 8) | (b << 16) | (a << 24)) >>> 0;

    if (px === prevPx) {
      run++;
      if (run === 62 || i === pixelCount - 1) {
        JS_QOI_OUT[pos++] = 0xc0 | (run - 1);
        run = 0;
      }
    } else {
      if (run > 0) {
        JS_QOI_OUT[pos++] = 0xc0 | (run - 1);
        run = 0;
      }
      const idx = (r * 3 + g * 5 + b * 7 + a * 11) & 63;
      if (JS_QOI_INDEX[idx] === px) {
        JS_QOI_OUT[pos++] = idx;
      } else {
        JS_QOI_INDEX[idx] = px;
        if (a === pa) {
          const vr = ((r - pr) << 24) >> 24;
          const vg = ((g - pg) << 24) >> 24;
          const vb = ((b - pb) << 24) >> 24;
          const vgR = ((vr - vg) << 24) >> 24;
          const vgB = ((vb - vg) << 24) >> 24;
          if (vr >= -2 && vr <= 1 && vg >= -2 && vg <= 1 && vb >= -2 && vb <= 1) {
            JS_QOI_OUT[pos++] = 0x40 | ((vr + 2) << 4) | ((vg + 2) << 2) | (vb + 2);
          } else if (vg >= -32 && vg <= 31 && vgR >= -8 && vgR <= 7 && vgB >= -8 && vgB <= 7) {
            JS_QOI_OUT[pos++] = 0x80 | (vg + 32);
            JS_QOI_OUT[pos++] = ((vgR + 8) << 4) | (vgB + 8);
          } else {
            JS_QOI_OUT[pos++] = 0xfe;
            JS_QOI_OUT[pos++] = r;
            JS_QOI_OUT[pos++] = g;
            JS_QOI_OUT[pos++] = b;
          }
        } else {
          JS_QOI_OUT[pos++] = 0xff;
          JS_QOI_OUT[pos++] = r;
          JS_QOI_OUT[pos++] = g;
          JS_QOI_OUT[pos++] = b;
          JS_QOI_OUT[pos++] = a;
        }
      }
      pr = r;
      pg = g;
      pb = b;
      pa = a;
      prevPx = px;
    }
  }

  for (let i = 0; i < 7; i++) JS_QOI_OUT[pos++] = 0;
  JS_QOI_OUT[pos++] = 1;

  // FNV-1a 32-bit digest over all encoded QOI bytes
  let qoiHash = 0x811c9dc5 >>> 0;
  for (let i = 0; i < pos; i++) {
    qoiHash = Math.imul(qoiHash ^ JS_QOI_OUT[i], 0x01000193) >>> 0;
  }

  return {
    thumbWidth: tw,
    thumbHeight: th,
    encodedBytes: pos,
    qoiHash,
    digest: `0x${qoiHash.toString(16).padStart(8, "0")}`,
  };
}

export async function instantiateWasm(wasmBytesOrUrl = DEFAULT_WASM_URL) {
  let bytes;
  if (typeof wasmBytesOrUrl === "string") {
    const response = await fetch(wasmBytesOrUrl, { cache: "no-store" });
    if (!response.ok) {
      throw new Error(`Failed to fetch ${wasmBytesOrUrl}: HTTP ${response.status}`);
    }
    bytes = await response.arrayBuffer();
  } else if (wasmBytesOrUrl instanceof ArrayBuffer) {
    bytes = wasmBytesOrUrl;
  } else if (ArrayBuffer.isView(wasmBytesOrUrl)) {
    bytes = wasmBytesOrUrl.buffer.slice(
      wasmBytesOrUrl.byteOffset,
      wasmBytesOrUrl.byteOffset + wasmBytesOrUrl.byteLength,
    );
  } else {
    throw new Error("instantiateWasm expects a URL string, ArrayBuffer, or TypedArray");
  }
  const { instance } = await WebAssembly.instantiate(bytes, {});
  return instance;
}

export function runWasm(fixtureInput, instance) {
  const { width, height, orient, rgba } = unpackFixture(fixtureInput);
  const inputPtr = instance.exports.get_input_ptr() >>> 0;
  const mem = new Uint8Array(instance.exports.memory.buffer);
  mem.set(rgba, inputPtr);

  const hashRet = instance.exports.photo_thumbnail(width, height, orient) >>> 0;

  const resPtr = instance.exports.get_result_ptr() >>> 0;
  const res = new Uint32Array(instance.exports.memory.buffer, resPtr, 4);
  const thumbWidth = res[0] >>> 0;
  const thumbHeight = res[1] >>> 0;
  const encodedBytes = res[2] >>> 0;
  const qoiHash = res[3] >>> 0;

  if (qoiHash !== hashRet || encodedBytes === 0) {
    throw new Error(
      `Wasm thumbnail mismatch: ${thumbWidth}x${thumbHeight}, bytes=${encodedBytes}, hashRet=0x${hashRet.toString(16)}, resHash=0x${qoiHash.toString(16)}`,
    );
  }

  return {
    thumbWidth,
    thumbHeight,
    encodedBytes,
    qoiHash,
    digest: `0x${qoiHash.toString(16).padStart(8, "0")}`,
  };
}
