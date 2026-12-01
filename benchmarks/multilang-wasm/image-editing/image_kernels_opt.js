// Track B JavaScript optimization for image-editing.v1 (flood_fill +
// luma_gaussian_pipeline):
// - flood_fill: reuses a pre-allocated workspace with generation-stamped
//   Uint16Array visited marks (eliminating per-call allocation and visited.fill),
//   copies & fills pixels as packed Uint32Array words, stores packed (y<<16)|x
//   coordinates on the stack (zero div/mod), replaces closure calls and Math.abs
//   chains with inlined unsigned range checks (((c - lo) >>> 0) <= span).
// - luma_gaussian_pipeline: reuses pre-allocated output/horizontal buffers,
//   fuses RGB->luma and horizontal [1,2,1] blur into a single sliding-register
//   row pass (zero intermediate luma buffer traffic, zero % / Math.floor), and
//   packs vertical [1,2,1] blur + source alpha into Uint32Array pixel writes.
// Equivalence class: bit-identical (flood_fill 0x6cc3bbf1, luma_gaussian_pipeline
// 0x39c67cac).

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

export function createImageEditingOptWorkspace(
  floodW = 64,
  floodH = 48,
  pipeW = 40,
  pipeH = 30,
) {
  const floodPixels = floodW * floodH;
  const pipePixels = pipeW * pipeH;
  const floodOutBuf = new ArrayBuffer(floodPixels * 4);
  const pipeOutBuf = new ArrayBuffer(pipePixels * 4);
  return {
    floodPixels,
    floodOut: new Uint8Array(floodOutBuf),
    floodOut32: new Uint32Array(floodOutBuf),
    visited: new Uint16Array(floodPixels),
    stamp: 0,
    stackIdx: new Int32Array(floodPixels),
    stackXY: new Int32Array(floodPixels),
    lastFloodSrc: null,
    lastFloodSrc32: null,

    pipePixels,
    pipeOut: new Uint8Array(pipeOutBuf),
    pipeOut32: new Uint32Array(pipeOutBuf),
    horizontal: new Uint16Array(pipePixels),
    lastPipeSrc: null,
    lastPipeSrc32: null,
  };
}

let defaultWorkspace = null;

export function floodFillOpt(
  src,
  width = 64,
  height = 48,
  seedX = 10,
  seedY = 12,
  fillR = 34,
  fillG = 139,
  fillB = 230,
  fillA = 191,
  threshold = 12,
  workspace = defaultWorkspace,
) {
  const pixels = width * height;
  let ws = workspace;
  if (!ws || ws.floodPixels < pixels) {
    ws = createImageEditingOptWorkspace(width, height, 40, 30);
    if (!workspace) defaultWorkspace = ws;
  }

  const out = ws.floodOut.length === pixels * 4 ? ws.floodOut : ws.floodOut.subarray(0, pixels * 4);
  const out32 = ws.floodOut32;
  const visited = ws.visited;
  const stackIdx = ws.stackIdx;
  const stackXY = ws.stackXY;

  // Bulk 32-bit copy when 4-byte aligned on LE (cached Uint32Array view)
  let src32 = null;
  if (IS_LITTLE_ENDIAN && (src.byteOffset & 3) === 0) {
    if (ws.lastFloodSrc === src) {
      src32 = ws.lastFloodSrc32;
    } else {
      src32 = new Uint32Array(src.buffer, src.byteOffset, pixels);
      ws.lastFloodSrc = src;
      ws.lastFloodSrc32 = src32;
    }
  }
  if (src32) {
    out32.set(src32);
  } else {
    out.set(src);
  }

  const seedIndex = seedY * width + seedX;
  const so = seedIndex << 2;
  const seedR = src[so];
  const seedG = src[so + 1];
  const seedB = src[so + 2];
  const seedA = src[so + 3];
  if (seedR === fillR && seedG === fillG && seedB === fillB && seedA === fillA) {
    return out;
  }

  // Advance generation stamp instead of zeroing visited array
  let stamp = (ws.stamp + 1) & 0xffff;
  if (stamp === 0) {
    visited.fill(0, 0, pixels);
    stamp = 1;
  }
  ws.stamp = stamp;

  const loR = seedR - threshold;
  const loG = seedG - threshold;
  const loB = seedB - threshold;
  const loA = seedA - threshold;
  const span = threshold << 1;
  const fillWord = (fillR | (fillG << 8) | (fillB << 16) | (fillA << 24)) >>> 0;
  const maxX = width - 1;
  const maxY = height - 1;

  visited[seedIndex] = stamp;
  stackIdx[0] = seedIndex;
  stackXY[0] = (seedY << 16) | seedX;
  let sp = 1;

  if (src32) {
    while (sp !== 0) {
      sp--;
      const index = stackIdx[sp];
      const px = src32[index];
      if (
        (((px & 255) - loR) >>> 0) <= span &&
        ((((px >>> 8) & 255) - loG) >>> 0) <= span &&
        ((((px >>> 16) & 255) - loB) >>> 0) <= span &&
        (((px >>> 24) - loA) >>> 0) <= span
      ) {
        out32[index] = fillWord;
        const xy = stackXY[sp];
        const x = xy & 0xffff;
        const y = xy >>> 16;
        if (y > 0) {
          const ni = index - width;
          if (visited[ni] !== stamp) {
            visited[ni] = stamp;
            stackIdx[sp] = ni;
            stackXY[sp] = xy - 0x10000;
            sp++;
          }
        }
        if (x < maxX) {
          const ni = index + 1;
          if (visited[ni] !== stamp) {
            visited[ni] = stamp;
            stackIdx[sp] = ni;
            stackXY[sp] = xy + 1;
            sp++;
          }
        }
        if (y < maxY) {
          const ni = index + width;
          if (visited[ni] !== stamp) {
            visited[ni] = stamp;
            stackIdx[sp] = ni;
            stackXY[sp] = xy + 0x10000;
            sp++;
          }
        }
        if (x > 0) {
          const ni = index - 1;
          if (visited[ni] !== stamp) {
            visited[ni] = stamp;
            stackIdx[sp] = ni;
            stackXY[sp] = xy - 1;
            sp++;
          }
        }
      }
    }
  } else {
    while (sp !== 0) {
      sp--;
      const index = stackIdx[sp];
      const o = index << 2;
      if (
        ((src[o] - loR) >>> 0) <= span &&
        ((src[o + 1] - loG) >>> 0) <= span &&
        ((src[o + 2] - loB) >>> 0) <= span &&
        ((src[o + 3] - loA) >>> 0) <= span
      ) {
        out[o] = fillR;
        out[o + 1] = fillG;
        out[o + 2] = fillB;
        out[o + 3] = fillA;
        const xy = stackXY[sp];
        const x = xy & 0xffff;
        const y = xy >>> 16;
        if (y > 0) {
          const ni = index - width;
          if (visited[ni] !== stamp) {
            visited[ni] = stamp;
            stackIdx[sp] = ni;
            stackXY[sp] = xy - 0x10000;
            sp++;
          }
        }
        if (x < maxX) {
          const ni = index + 1;
          if (visited[ni] !== stamp) {
            visited[ni] = stamp;
            stackIdx[sp] = ni;
            stackXY[sp] = xy + 1;
            sp++;
          }
        }
        if (y < maxY) {
          const ni = index + width;
          if (visited[ni] !== stamp) {
            visited[ni] = stamp;
            stackIdx[sp] = ni;
            stackXY[sp] = xy + 0x10000;
            sp++;
          }
        }
        if (x > 0) {
          const ni = index - 1;
          if (visited[ni] !== stamp) {
            visited[ni] = stamp;
            stackIdx[sp] = ni;
            stackXY[sp] = xy - 1;
            sp++;
          }
        }
      }
    }
  }

  return out;
}

export function lumaGaussianPipelineOpt(
  src,
  width = 40,
  height = 30,
  workspace = defaultWorkspace,
) {
  const pixels = width * height;
  let ws = workspace;
  if (!ws || ws.pipePixels < pixels) {
    ws = createImageEditingOptWorkspace(64, 48, width, height);
    if (!workspace) defaultWorkspace = ws;
  }

  const out = ws.pipeOut.length === pixels * 4 ? ws.pipeOut : ws.pipeOut.subarray(0, pixels * 4);
  const out32 = ws.pipeOut32;
  const horiz = ws.horizontal;
  const maxX = width - 1;
  const maxY = height - 1;

  // Fused Pass 1 + Pass 2: RGB -> luma + horizontal [1, 2, 1] blur in registers
  for (let y = 0; y < height; y++) {
    const row = y * width;
    let o = row << 2;
    let l0 = (77 * src[o] + 150 * src[o + 1] + 29 * src[o + 2] + 128) >> 8;
    if (width === 1) {
      horiz[row] = l0 << 2;
      continue;
    }
    o += 4;
    let l1 = (77 * src[o] + 150 * src[o + 1] + 29 * src[o + 2] + 128) >> 8;
    horiz[row] = l0 * 3 + l1;
    for (let x = 1; x < maxX; x++) {
      o += 4;
      const l2 = (77 * src[o] + 150 * src[o + 1] + 29 * src[o + 2] + 128) >> 8;
      horiz[row + x] = l0 + (l1 << 1) + l2;
      l0 = l1;
      l1 = l2;
    }
    horiz[row + maxX] = l0 + l1 * 3;
  }

  // Pass 3: vertical [1, 2, 1] blur + packed RGBA32 write preserving source alpha
  if (IS_LITTLE_ENDIAN && (src.byteOffset & 3) === 0) {
    let src32;
    if (ws.lastPipeSrc === src) {
      src32 = ws.lastPipeSrc32;
    } else {
      src32 = new Uint32Array(src.buffer, src.byteOffset, pixels);
      ws.lastPipeSrc = src;
      ws.lastPipeSrc32 = src32;
    }
    // Top row (y = 0)
    const r0Next = height > 1 ? width : 0;
    for (let x = 0; x < width; x++) {
      const val = (horiz[x] * 3 + horiz[r0Next + x] + 8) >> 4;
      out32[x] = (Math.imul(val, 0x00010101) | (src32[x] & 0xff000000)) >>> 0;
    }
    // Interior rows (1 .. height - 2)
    for (let y = 1; y < maxY; y++) {
      const row = y * width;
      const top = row - width;
      const bot = row + width;
      for (let x = 0; x < width; x++) {
        const idx = row + x;
        const val = (horiz[top + x] + (horiz[idx] << 1) + horiz[bot + x] + 8) >> 4;
        out32[idx] = (Math.imul(val, 0x00010101) | (src32[idx] & 0xff000000)) >>> 0;
      }
    }
    // Bottom row (y = height - 1)
    if (height > 1) {
      const row = maxY * width;
      const top = row - width;
      for (let x = 0; x < width; x++) {
        const idx = row + x;
        const val = (horiz[top + x] + horiz[idx] * 3 + 8) >> 4;
        out32[idx] = (Math.imul(val, 0x00010101) | (src32[idx] & 0xff000000)) >>> 0;
      }
    }
  } else {
    for (let y = 0; y < height; y++) {
      const row = y * width;
      const top = y === 0 ? row : row - width;
      const bot = y === maxY ? row : row + width;
      for (let x = 0; x < width; x++) {
        const idx = row + x;
        const val = (horiz[top + x] + (horiz[idx] << 1) + horiz[bot + x] + 8) >> 4;
        const o = idx << 2;
        out[o] = val;
        out[o + 1] = val;
        out[o + 2] = val;
        out[o + 3] = src[o + 3];
      }
    }
  }

  return out;
}
