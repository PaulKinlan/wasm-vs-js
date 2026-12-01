// Track B JavaScript optimization for graphics.gltf-viewer.v1:
// Precomputes frame-invariant per-vertex shaded packed RGBA32 colors and SoA
// positions once before the 600-frame loop, fuses backface culling, picking,
// and rasterization into a single triangle pass, eliminates per-frame 36 KiB
// scratch buffer clear+copy by writing RGBA32 words directly into a reusable
// output workspace with dirty-bbox reset for both framebuffer and depthBuffer,
// uses exact 2^-20 f64 scaling for fixed-point rotation, and steps incremental
// 32-bit edge functions with branchless sign-bit tests (((e0-1)&(e1-1)&(e2-1))<0).
// Equivalence class: bit-identical across all 22,137,712 output bytes (raw and
// normalized).

const FRAMES = 600;
const VIEWPORT_W = 96;
const VIEWPORT_H = 96;
const VIEWPORT_PIXELS = VIEWPORT_W * VIEWPORT_H;
const OUTPUT_HEADER_WORDS = 28;
const FRAME_WORDS = 8;
const FRAME_PIXEL_BYTES = VIEWPORT_PIXELS * 4;
const PIXELS_OFFSET_U32 = OUTPUT_HEADER_WORDS + FRAMES * FRAME_WORDS;
export const OUTPUT_BYTES = PIXELS_OFFSET_U32 * 4 + FRAMES * FRAME_PIXEL_BYTES;

const INV_ROT_SCALE = 1 / 1_048_576; // exact 2^-20 in IEEE-754 f64
const FNV_PRIME = 16777619;
const MAX_I32 = 2_147_483_647;
const MIN_I32 = -2_147_483_648;

export function createGltfViewerOptWorkspace(maxVertices = 512) {
  const outBuf = new ArrayBuffer(OUTPUT_BYTES);
  const depthBuffer = new Int32Array(VIEWPORT_PIXELS);
  depthBuffer.fill(MAX_I32);
  const frameDirty = new Int32Array(FRAMES * 4);
  for (let f = 0; f < FRAMES; f++) {
    frameDirty[f * 4] = 96;
    frameDirty[f * 4 + 1] = -1;
    frameDirty[f * 4 + 2] = 96;
    frameDirty[f * 4 + 3] = -1;
  }
  return {
    maxVertices,
    outU8: new Uint8Array(outBuf),
    outU32: new Uint32Array(outBuf),
    outI32: new Int32Array(outBuf),
    depthBuffer,
    frameDirty,
    px: new Int32Array(maxVertices),
    py: new Int32Array(maxVertices),
    pz: new Int32Array(maxVertices),
    vColor: new Uint32Array(maxVertices),
    sx: new Int32Array(maxVertices),
    sy: new Int32Array(maxVertices),
    sz: new Int32Array(maxVertices),
  };
}

let defaultWorkspace = null;

export function runGltfViewerOpt(
  mesh,
  texture,
  animation,
  decoderMetrics = { allocations: 18, apiCalls: 6002, wasmBoundaryCrossings: 0 },
  workspace = defaultWorkspace,
) {
  const { positions, normals, texcoords, indices, vertexCount } = mesh;
  if (!(texture instanceof Uint8Array) || texture.length !== 64 * 64 * 4) {
    throw new Error("64x64 RGBA texture required");
  }
  if (!(animation instanceof Int32Array) || animation.length !== FRAMES * 3) {
    throw new Error("animation table mismatch");
  }

  let ws = workspace;
  if (!ws || ws.maxVertices < vertexCount) {
    ws = createGltfViewerOptWorkspace(Math.max(512, vertexCount));
    if (!workspace) defaultWorkspace = ws;
  }

  const { outU8, outU32, outI32, depthBuffer, frameDirty, px, py, pz, vColor, sx, sy, sz } = ws;

  // Precompute frame-invariant negated SoA positions and packed RGBA32 shaded colors
  for (let i = 0; i < vertexCount; i++) {
    const p = i * 3;
    px[i] = -positions[p];
    py[i] = -positions[p + 1];
    pz[i] = positions[p + 2];

    const uRaw = ((texcoords[i * 2] * 63) / 65535) | 0;
    const vRaw = ((texcoords[i * 2 + 1] * 63) / 65535) | 0;
    const u = uRaw < 0 ? 0 : uRaw > 63 ? 63 : uRaw;
    const v = vRaw < 0 ? 0 : vRaw > 63 ? 63 : vRaw;
    const ti = ((v << 6) | u) << 2;

    const rny = -normals[p + 1];
    const lightRaw = 128 + (((rny * 127) / 32767) | 0);
    const light = lightRaw < 64 ? 64 : lightRaw > 255 ? 255 : lightRaw;

    const r = ((texture[ti] * light) / 255) | 0;
    const g = ((texture[ti + 1] * light) / 255) | 0;
    const b = ((texture[ti + 2] * light) / 255) | 0;
    vColor[i] = (r | (g << 8) | (b << 16) | 0xff000000) >>> 0;
  }

  const indexLen = indices.length;
  const triCount = (indexLen / 3) | 0;
  let visibleTotal = 0;
  let pickHits = 0;
  let transformHash = 2166136261 | 0;
  let drawHash = 2166136261 | 0;
  let rasterizedPixels = 0;

  // Track depthBuffer dirty rectangle from previous frame
  let prevDepthLoX = 96, prevDepthHiX = -1, prevDepthLoY = 96, prevDepthHiY = -1;

  for (let frame = 0; frame < FRAMES; frame++) {
    const aOff = frame * 3;
    const cos = animation[aOff];
    const sin = animation[aOff + 1];
    const bounce = animation[aOff + 2];

    let minX = MAX_I32, minY = MAX_I32, maxX = MIN_I32, maxY = MIN_I32;

    for (let i = 0; i < vertexCount; i++) {
      const x = px[i];
      const y = py[i] + bounce;
      const z = pz[i];
      const rx = ((x * cos - z * sin) * INV_ROT_SCALE) | 0;
      const rz = ((x * sin + z * cos) * INV_ROT_SCALE) | 0;
      const depth = 2_000_000 + rz;
      const vx = 48 + (((rx * 1000) / depth) | 0);
      const vy = 58 - (((y * 1000) / depth) | 0);
      sx[i] = vx;
      sy[i] = vy;
      sz[i] = depth;
      if (vx < minX) minX = vx;
      if (vx > maxX) maxX = vx;
      if (vy < minY) minY = vy;
      if (vy > maxY) maxY = vy;
      transformHash = Math.imul(transformHash ^ vx, FNV_PRIME);
      transformHash = Math.imul(transformHash ^ vy, FNV_PRIME);
      transformHash = Math.imul(transformHash ^ depth, FNV_PRIME);
    }

    const framePixBase = PIXELS_OFFSET_U32 + frame * VIEWPORT_PIXELS;

    // Clear previous run's dirty pixels for this frame (0 work on first run)
    const fdOff = frame << 2;
    const oldLoX = frameDirty[fdOff];
    const oldHiX = frameDirty[fdOff + 1];
    if (oldLoX <= oldHiX) {
      const oldLoY = frameDirty[fdOff + 2];
      const oldHiY = frameDirty[fdOff + 3];
      for (let y = oldLoY; y <= oldHiY; y++) {
        let p = framePixBase + y * 96 + oldLoX;
        const pEnd = framePixBase + y * 96 + oldHiX;
        for (; p <= pEnd; p++) outU32[p] = 0;
      }
    }

    // Reset previous frame's dirty depthBuffer rectangle
    if (prevDepthLoX <= prevDepthHiX) {
      for (let y = prevDepthLoY; y <= prevDepthHiY; y++) {
        let p = y * 96 + prevDepthLoX;
        const pEnd = y * 96 + prevDepthHiX;
        for (; p <= pEnd; p++) depthBuffer[p] = MAX_I32;
      }
    }

    const curLoX = minX < 0 ? 0 : minX;
    const curHiX = maxX > 95 ? 95 : maxX;
    const curLoY = minY < 0 ? 0 : minY;
    const curHiY = maxY > 95 ? 95 : maxY;
    frameDirty[fdOff] = curLoX;
    frameDirty[fdOff + 1] = curHiX;
    frameDirty[fdOff + 2] = curLoY;
    frameDirty[fdOff + 3] = curHiY;
    prevDepthLoX = curLoX;
    prevDepthHiX = curHiX;
    prevDepthLoY = curLoY;
    prevDepthHiY = curHiY;

    let visible = 0;
    let picked = -1;
    let bestPickDepth = MAX_I32;
    const pick = frame >= 25 && frame <= 575 && (frame - 25) % 50 === 0;
    const pickStep = (frame / 50) | 0;
    const pickX = 48 + ((pickStep % 3) - 1) * 4;
    const pickY = 70 + (pickStep & 1) * 6;

    // Fused single triangle pass: culling + drawHash + pick + incremental edge rasterization
    for (let tri = 0, idx = 0; tri < triCount; tri++, idx += 3) {
      const a = indices[idx];
      const b = indices[idx + 1];
      const c = indices[idx + 2];
      const ax = sx[a], ay = sy[a];
      const bx = sx[b], by = sy[b];
      const cx = sx[c], cy = sy[c];
      const dy01 = by - ay;
      const dx01 = bx - ax;
      const area = (cx - ax) * dy01 - (cy - ay) * dx01;
      if (area >= 0) continue;

      visible++;
      drawHash = Math.imul(drawHash ^ tri, FNV_PRIME);
      drawHash = Math.imul(drawHash ^ frame, FNV_PRIME);

      const dy12 = cy - by;
      const dx12 = cx - bx;
      const dy20 = ay - cy;
      const dx20 = ax - cx;
      const avgDepth = ((sz[a] + sz[b] + sz[c]) / 3) | 0;

      if (pick) {
        const pe0 = (pickX - ax) * dy01 - (pickY - ay) * dx01;
        const pe1 = (pickX - bx) * dy12 - (pickY - by) * dx12;
        const pe2 = (pickX - cx) * dy20 - (pickY - cy) * dx20;
        if (((pe0 - 1) & (pe1 - 1) & (pe2 - 1)) < 0 && avgDepth < bestPickDepth) {
          bestPickDepth = avgDepth;
          picked = tri;
        }
      }

      let loX = ax < bx ? ax : bx;
      if (cx < loX) loX = cx;
      if (loX < 0) loX = 0;
      let hiX = ax > bx ? ax : bx;
      if (cx > hiX) hiX = cx;
      if (hiX > 95) hiX = 95;
      if (loX > hiX) continue;

      let loY = ay < by ? ay : by;
      if (cy < loY) loY = cy;
      if (loY < 0) loY = 0;
      let hiY = ay > by ? ay : by;
      if (cy > hiY) hiY = cy;
      if (hiY > 95) hiY = 95;
      if (loY > hiY) continue;

      const color = vColor[a];
      let rowE0 = (loX - ax) * dy01 - (loY - ay) * dx01;
      let rowE1 = (loX - bx) * dy12 - (loY - by) * dx12;
      let rowE2 = (loX - cx) * dy20 - (loY - cy) * dx20;

      for (let y = loY; y <= hiY; y++) {
        let e0 = rowE0;
        let e1 = rowE1;
        let e2 = rowE2;
        let pi = y * 96 + loX;
        const piEnd = y * 96 + hiX;
        for (; pi <= piEnd; pi++) {
          if (((e0 - 1) & (e1 - 1) & (e2 - 1)) < 0 && avgDepth < depthBuffer[pi]) {
            depthBuffer[pi] = avgDepth;
            outU32[framePixBase + pi] = color;
            rasterizedPixels++;
          }
          e0 += dy01;
          e1 += dy12;
          e2 += dy20;
        }
        rowE0 -= dx01;
        rowE1 -= dx12;
        rowE2 -= dx20;
      }
    }

    if (pick && picked >= 0) pickHits++;
    visibleTotal += visible;

    const fo = OUTPUT_HEADER_WORDS + frame * FRAME_WORDS;
    outI32[fo] = minX;
    outI32[fo + 1] = minY;
    outI32[fo + 2] = maxX;
    outI32[fo + 3] = maxY;
    outI32[fo + 4] = visible;
    outI32[fo + 5] = picked;
    outI32[fo + 6] = transformHash;
    outI32[fo + 7] = drawHash;
  }

  // Clear last frame's dirty depthBuffer rectangle so workspace is clean for next call
  if (prevDepthLoX <= prevDepthHiX) {
    const span = prevDepthHiX - prevDepthLoX + 1;
    for (let y = prevDepthLoY; y <= prevDepthHiY; y++) {
      const rowStart = y * 96 + prevDepthLoX;
      depthBuffer.fill(MAX_I32, rowStart, rowStart + span);
    }
  }

  // Write exact 28-word header matching runJavaScript
  outU32[0] = 0x474c5446;
  outU32[1] = vertexCount;
  outU32[2] = indexLen;
  outU32[3] = FRAMES;
  outU32[4] = visibleTotal;
  outU32[5] = pickHits;
  outU32[6] = transformHash >>> 0;
  outU32[7] = drawHash >>> 0;
  outU32[8] = rasterizedPixels;
  outU32[9] = vertexCount * FRAMES;
  outU32[10] = triCount * FRAMES * 2;
  outU32[11] = FRAMES;
  outU32[12] = FRAMES;
  outU32[13] = 12; // CONTRACT.pickFrames.length
  outU32[14] = decoderMetrics.wasmBoundaryCrossings;
  outU32[15] = decoderMetrics.allocations + 9;
  outU32[16] =
    positions.byteLength +
    normals.byteLength +
    texcoords.byteLength +
    indices.byteLength +
    texture.byteLength;
  outU32[17] = OUTPUT_BYTES;
  outU32[18] = 1;
  outU32[19] = 0;
  outU32[20] = decoderMetrics.allocations;
  outU32[21] = decoderMetrics.apiCalls;
  outU32[22] = decoderMetrics.wasmBoundaryCrossings;
  outU32[23] = 0;
  outU32[24] = 9;
  outU32[25] = FRAMES;
  outU32[26] = FRAMES;
  outU32[27] = 0;

  return outU8;
}
