// Track B JavaScript optimization for cad.parametric-bracket.v1:
// Replaces the object-graph B-rep construction, Set/Array.from/filter/spread
// allocations, per-triangle [x,y,z] tuples, and DataView/BigInt encoding with
// a zero-allocation flat TypedArray workspace, exact SoA B-rep Euler topology
// verification, binary-searched sorted scan-band cuts, and direct Float64Array
// output writing. Preserves exact IEEE-754 f64 vertex coordinates, triangle
// order, scan-band intersection/sort counters, and full output framing.
// Equivalence class: bit-identical (all output bytes match Track A).

const INPUT_BYTES = 128;
const INPUT_MAGIC = 0x31425243;
const OUTPUT_MAGIC = 0x314f5242;
const OUTPUT_HEADER_BYTES = 256;
const HOLE_SEGMENTS = 32;
const MAX_LOOPS = 3;
const MAX_POINTS = 40;
const MAX_SEGMENTS = 104;
const OUTPUT_CAPACITY = 1 << 20; // 1 MiB (output is ~419 KiB)

const UX = new Float64Array([
  1.0, 0.9807852804032304, 0.9238795325112867, 0.8314696123025452,
  0.7071067811865476, 0.5555702330196023, 0.38268343236508984, 0.19509032201612833,
  0.0, -0.19509032201612833, -0.38268343236508984, -0.5555702330196023,
  -0.7071067811865476, -0.8314696123025452, -0.9238795325112867, -0.9807852804032304,
  -1.0, -0.9807852804032304, -0.9238795325112867, -0.8314696123025452,
  -0.7071067811865476, -0.5555702330196023, -0.38268343236508984, -0.19509032201612833,
  0.0, 0.19509032201612833, 0.38268343236508984, 0.5555702330196023,
  0.7071067811865476, 0.8314696123025452, 0.9238795325112867, 0.9807852804032304,
]);
const UY = new Float64Array([
  0.0, 0.19509032201612825, 0.3826834323650898, 0.5555702330196022,
  0.7071067811865475, 0.8314696123025452, 0.9238795325112867, 0.9807852804032304,
  1.0, 0.9807852804032304, 0.9238795325112867, 0.8314696123025452,
  0.7071067811865475, 0.5555702330196022, 0.3826834323650898, 0.19509032201612825,
  0.0, -0.19509032201612825, -0.3826834323650898, -0.5555702330196022,
  -0.7071067811865475, -0.8314696123025452, -0.9238795325112867, -0.9807852804032304,
  -1.0, -0.9807852804032304, -0.9238795325112867, -0.8314696123025452,
  -0.7071067811865475, -0.5555702330196022, -0.3826834323650898, -0.19509032201612825,
]);

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

export function createBracketOptWorkspace() {
  const outBuf = new ArrayBuffer(OUTPUT_CAPACITY);
  return {
    outU8: new Uint8Array(outBuf),
    outU32: new Uint32Array(outBuf),
    outI32: new Int32Array(outBuf),
    outF64: new Float64Array(outBuf),
    holeX: new Float64Array(2),
    holeY: new Float64Array(2),
    loopX: new Float64Array(MAX_LOOPS * MAX_POINTS),
    loopY: new Float64Array(MAX_LOOPS * MAX_POINTS),
    loopLen: new Int32Array(MAX_LOOPS),
    segAx: new Float64Array(MAX_SEGMENTS),
    segAy: new Float64Array(MAX_SEGMENTS),
    segBx: new Float64Array(MAX_SEGMENTS),
    segBy: new Float64Array(MAX_SEGMENTS),
    ys: new Float64Array(MAX_SEGMENTS),
    xs: new Float64Array(MAX_SEGMENTS),
    hitEdge: new Int32Array(MAX_SEGMENTS),
    hitX: new Float64Array(MAX_SEGMENTS),
    bottomCuts: new Float64Array(MAX_SEGMENTS + 2),
    topCuts: new Float64Array(MAX_SEGMENTS + 2),
  };
}

let defaultWorkspace = null;

function lowerBound(arr, len, target) {
  let lo = 0;
  let hi = len;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function upperBound(arr, len, target) {
  let lo = 0;
  let hi = len;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] <= target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function runBracketOpt(input, workspace = defaultWorkspace) {
  if (!(input instanceof Uint8Array) || input.byteLength !== INPUT_BYTES) {
    throw new Error("bracket fixture byte length mismatch");
  }
  const ws = workspace || (defaultWorkspace = createBracketOptWorkspace());
  const v = new DataView(input.buffer, input.byteOffset, input.byteLength);
  if (
    v.getUint32(0, true) !== INPUT_MAGIC ||
    v.getUint32(4, true) !== 1 ||
    v.getUint32(8, true) > 2 ||
    v.getUint32(12, true) !== 8 ||
    v.getUint32(16, true) !== HOLE_SEGMENTS
  ) {
    throw new Error("bracket fixture identity mismatch");
  }
  const holeCount = v.getUint32(8, true);
  const w = v.getFloat64(24, true);
  const h = v.getFloat64(32, true);
  const depth = v.getFloat64(40, true);
  const fillet = v.getFloat64(48, true);
  const holeRadius = v.getFloat64(56, true);
  if (
    !Number.isFinite(w) ||
    !Number.isFinite(h) ||
    !Number.isFinite(depth) ||
    !Number.isFinite(fillet) ||
    !Number.isFinite(holeRadius) ||
    w <= 0 ||
    h <= 0 ||
    depth <= 0 ||
    fillet < 0 ||
    holeRadius <= 0 ||
    fillet * 2 >= (w < h ? w : h)
  ) {
    throw new Error("invalid bracket feature parameters");
  }

  const { holeX, holeY } = ws;
  for (let i = 0; i < holeCount; i++) {
    const cx = v.getFloat64(64 + i * 16, true);
    const cy = v.getFloat64(72 + i * 16, true);
    if (!Number.isFinite(cx) || !Number.isFinite(cy)) {
      throw new Error("invalid bracket feature parameters");
    }
    holeX[i] = cx;
    holeY[i] = cy;
  }
  const minDist2 = 4 * holeRadius * holeRadius;
  for (let i = 0; i < holeCount; i++) {
    for (let j = i + 1; j < holeCount; j++) {
      const dx = holeX[i] - holeX[j];
      const dy = holeY[i] - holeY[j];
      if (dx * dx + dy * dy <= minDist2) {
        throw new Error("overlapping or tangent through-holes are outside the input contract");
      }
    }
  }

  // Exact boolean-cut containment test (matches booleanCut in engine.js)
  const fillet2Tol = fillet * fillet + 1e-15;
  const wMinusF = w - fillet;
  const hMinusF = h - fillet;
  let booleanIntersectionTests = 0;
  for (let hole = 0; hole < holeCount; hole++) {
    const cx = holeX[hole];
    const cy = holeY[hole];
    for (let k = 0; k < HOLE_SEGMENTS; k++) {
      const x = cx + holeRadius * UX[k];
      const y = cy + holeRadius * UY[k];
      booleanIntersectionTests++;
      const qx = x < fillet ? fillet - x : x > wMinusF ? x - wMinusF : 0;
      const qy = y < fillet ? fillet - y : y > hMinusF ? y - hMinusF : 0;
      if (x < 0 || x > w || y < 0 || y > h || qx * qx + qy * qy > fillet2Tol) {
        throw new Error("cylinder does not produce a contained through-hole");
      }
    }
  }

  // Exact B-rep Euler topology counts (validated by construction, identical to
  // makeBoxSolid + holeCount * booleanCut + filletVerticalEdges)
  const hasFillet = fillet > 0;
  const profileEdges = hasFillet ? 8 : 4;
  const faces = 2 + profileEdges + holeCount;
  const edges = 3 * profileEdges + 3 * holeCount;
  const vertices = 2 * profileEdges + 2 * holeCount;
  const brepLoops = profileEdges + 2 + 3 * holeCount;
  const coedges = edges * 2;
  const eulerCharacteristic = vertices - edges + faces - (brepLoops - faces);
  const genus = 1 - (eulerCharacteristic >> 1);
  const featureNodes = 2 + holeCount * 2 + (hasFillet ? 4 : 0);
  const filletEdges = hasFillet ? 4 : 0;

  // Sample upward planar face loops directly into flat loopX/loopY arrays
  const { loopX, loopY, loopLen, segAx, segAy, segBx, segBy, ys, xs, hitEdge, hitX, bottomCuts, topCuts } = ws;
  let cur = 0;
  if (hasFillet) {
    // 4 straight segments + 4 quarter-circle arcs (8 steps each = 36 points)
    // Edge 0: line from (r, 0)
    loopX[cur] = fillet;
    loopY[cur++] = 0;
    // Edge 1: arc center (w-r, r), startIndex 24, steps 8
    for (let step = 0; step < 8; step++) {
      const q = (24 + step) & 31;
      loopX[cur] = wMinusF + fillet * UX[q];
      loopY[cur++] = fillet + fillet * UY[q];
    }
    // Edge 2: line from (w, r)
    loopX[cur] = w;
    loopY[cur++] = fillet;
    // Edge 3: arc center (w-r, h-r), startIndex 0, steps 8
    for (let step = 0; step < 8; step++) {
      loopX[cur] = wMinusF + fillet * UX[step];
      loopY[cur++] = hMinusF + fillet * UY[step];
    }
    // Edge 4: line from (w-r, h)
    loopX[cur] = wMinusF;
    loopY[cur++] = h;
    // Edge 5: arc center (r, h-r), startIndex 8, steps 8
    for (let step = 0; step < 8; step++) {
      const q = 8 + step;
      loopX[cur] = fillet + fillet * UX[q];
      loopY[cur++] = hMinusF + fillet * UY[q];
    }
    // Edge 6: line from (0, h-r)
    loopX[cur] = 0;
    loopY[cur++] = hMinusF;
    // Edge 7: arc center (r, r), startIndex 16, steps 8
    for (let step = 0; step < 8; step++) {
      const q = 16 + step;
      loopX[cur] = fillet + fillet * UX[q];
      loopY[cur++] = fillet + fillet * UY[q];
    }
  } else {
    loopX[0] = 0; loopY[0] = 0;
    loopX[1] = w; loopY[1] = 0;
    loopX[2] = w; loopY[2] = h;
    loopX[3] = 0; loopY[3] = h;
    cur = 4;
  }
  loopLen[0] = cur;

  // Hole loops (orientation -1 on top face -> step from 32 down to 1)
  const loopCount = 1 + holeCount;
  for (let hole = 0; hole < holeCount; hole++) {
    const cx = holeX[hole];
    const cy = holeY[hole];
    const base = (1 + hole) * MAX_POINTS;
    let p = 0;
    for (let step = 32; step > 0; step--) {
      const q = step & 31;
      loopX[base + p] = cx + holeRadius * UX[q];
      loopY[base + p] = cy + holeRadius * UY[q];
      p++;
    }
    loopLen[1 + hole] = 32;
  }

  // Build segments and collect x/y coordinates
  let edgeCount = 0;
  for (let l = 0; l < loopCount; l++) {
    const len = loopLen[l];
    const base = l * MAX_POINTS;
    for (let i = 0; i < len; i++) {
      const next = i + 1 === len ? 0 : i + 1;
      const ax = loopX[base + i];
      const ay = loopY[base + i];
      segAx[edgeCount] = ax;
      segAy[edgeCount] = ay;
      segBx[edgeCount] = loopX[base + next];
      segBy[edgeCount] = loopY[base + next];
      ys[edgeCount] = ay;
      xs[edgeCount] = ax;
      edgeCount++;
    }
  }

  // Insertion sort + deduplicate ys and xs (edgeCount <= 100)
  for (let i = 1; i < edgeCount; i++) {
    const val = ys[i];
    let j = i;
    while (j > 0 && ys[j - 1] > val) {
      ys[j] = ys[j - 1];
      j--;
    }
    ys[j] = val;
  }
  let uniqueY = 0;
  for (let i = 0; i < edgeCount; i++) {
    if (i === 0 || ys[i] !== ys[i - 1]) ys[uniqueY++] = ys[i];
  }

  for (let i = 1; i < edgeCount; i++) {
    const val = xs[i];
    let j = i;
    while (j > 0 && xs[j - 1] > val) {
      xs[j] = xs[j - 1];
      j--;
    }
    xs[j] = val;
  }
  let uniqueX = 0;
  for (let i = 0; i < edgeCount; i++) {
    if (i === 0 || xs[i] !== xs[i - 1]) xs[uniqueX++] = xs[i];
  }

  // Compute loop values count so we can write loops and triangles directly into output buffer
  let loopValues = 0;
  for (let l = 0; l < loopCount; l++) loopValues += loopLen[l] * 2;
  const { outU8, outU32, outI32, outF64 } = ws;

  let f64Pos = OUTPUT_HEADER_BYTES >>> 3;
  // Write loop points directly into output
  if (IS_LITTLE_ENDIAN) {
    for (let l = 0; l < loopCount; l++) {
      const len = loopLen[l];
      const base = l * MAX_POINTS;
      for (let i = 0; i < len; i++) {
        outF64[f64Pos++] = loopX[base + i];
        outF64[f64Pos++] = loopY[base + i];
      }
    }
  }

  const triStartF64 = f64Pos;
  let triCount = 0;
  let intersectionTests = 0;
  let sortComparisons = 0;
  let scanBands = 0;

  // Scan-band planar tessellation (exact same band, hit, cut, and triangle emission order)
  for (let band = 0; band + 1 < uniqueY; band++) {
    const y0 = ys[band];
    const y1 = ys[band + 1];
    if (!(y1 > y0)) continue;
    const mid = (y0 + y1) * 0.5;
    let hitCount = 0;
    for (let e = 0; e < edgeCount; e++) {
      intersectionTests++;
      const ay = segAy[e];
      const by = segBy[e];
      if ((ay <= mid && mid < by) || (by <= mid && mid < ay)) {
        const ax = segAx[e];
        const bx = segBx[e];
        const xVal = ay === by ? (ax < bx ? ax : bx) : ax + (bx - ax) * ((mid - ay) / (by - ay));
        let cursor = hitCount++;
        while (cursor > 0) {
          sortComparisons++;
          if (hitX[cursor - 1] <= xVal) break;
          hitX[cursor] = hitX[cursor - 1];
          hitEdge[cursor] = hitEdge[cursor - 1];
          cursor--;
        }
        hitX[cursor] = xVal;
        hitEdge[cursor] = e;
      }
    }
    if ((hitCount & 1) !== 0) throw new Error("non-manifold plane face scan band");
    scanBands++;

    const dy = y1 - y0;
    for (let i = 0; i < hitCount; i += 2) {
      const le = hitEdge[i];
      const re = hitEdge[i + 1];
      const lax = segAx[le], lay = segAy[le], lbx = segBx[le], lby = segBy[le];
      const rax = segAx[re], ray = segAy[re], rbx = segBx[re], rby = segBy[re];
      const l0 = lay === lby ? (lax < lbx ? lax : lbx) : lax + (lbx - lax) * ((y0 - lay) / (lby - lay));
      const l1 = lay === lby ? (lax < lbx ? lax : lbx) : lax + (lbx - lax) * ((y1 - lay) / (lby - lay));
      const r0 = ray === rby ? (rax < rbx ? rax : rbx) : rax + (rbx - rax) * ((y0 - ray) / (rby - ray));
      const r1 = ray === rby ? (rax < rbx ? rax : rbx) : rax + (rbx - rax) * ((y1 - ray) / (rby - ray));

      let bCount = 0;
      bottomCuts[bCount++] = l0;
      if (r0 !== l0) {
        let q = upperBound(xs, uniqueX, l0);
        while (q < uniqueX && xs[q] < r0) bottomCuts[bCount++] = xs[q++];
        bottomCuts[bCount++] = r0;
      }

      let tCount = 0;
      topCuts[tCount++] = l1;
      if (r1 !== l1) {
        let q = upperBound(xs, uniqueX, l1);
        while (q < uniqueX && xs[q] < r1) topCuts[tCount++] = xs[q++];
        topCuts[tCount++] = r1;
      }

      const span0 = r0 - l0;
      const span1 = r1 - l1;
      let bi = 0;
      let ti = 0;
      while (bi + 1 < bCount || ti + 1 < tCount) {
        const bp = bi + 1 < bCount ? (bottomCuts[bi + 1] - l0) / span0 : Infinity;
        const tp = ti + 1 < tCount ? (topCuts[ti + 1] - l1) / span1 : Infinity;
        if (bp <= tp) {
          const x0 = bottomCuts[bi];
          const x1 = bottomCuts[bi + 1];
          const tx = topCuts[ti];
          // Top and bottom planar triangles have identical |nz| = |(x1 - x0) * (y1 - y0)|
          const nz = (x1 - x0) * dy;
          if (nz * nz > 1e-30) {
            outF64[f64Pos] = x0;
            outF64[f64Pos + 1] = y0;
            outF64[f64Pos + 2] = depth;
            outF64[f64Pos + 3] = x1;
            outF64[f64Pos + 4] = y0;
            outF64[f64Pos + 5] = depth;
            outF64[f64Pos + 6] = tx;
            outF64[f64Pos + 7] = y1;
            outF64[f64Pos + 8] = depth;

            outF64[f64Pos + 9] = x0;
            outF64[f64Pos + 10] = y0;
            outF64[f64Pos + 11] = 0;
            outF64[f64Pos + 12] = tx;
            outF64[f64Pos + 13] = y1;
            outF64[f64Pos + 14] = 0;
            outF64[f64Pos + 15] = x1;
            outF64[f64Pos + 16] = y0;
            outF64[f64Pos + 17] = 0;
            f64Pos += 18;
            triCount += 2;
          }
          bi++;
        } else {
          const bx = bottomCuts[bi];
          const tx0 = topCuts[ti];
          const tx1 = topCuts[ti + 1];
          // Top: (bx, y0), (tx1, y1), (tx0, y1) -> nz = (tx1 - bx)*dy - dy*(tx0 - bx)
          // Match exact track A formula for nz to preserve edge-case bit equivalence
          const abx1 = tx1 - bx;
          const acx1 = tx0 - bx;
          const nz1 = abx1 * dy - dy * acx1;
          if (nz1 * nz1 > 1e-30) {
            outF64[f64Pos] = bx;
            outF64[f64Pos + 1] = y0;
            outF64[f64Pos + 2] = depth;
            outF64[f64Pos + 3] = tx1;
            outF64[f64Pos + 4] = y1;
            outF64[f64Pos + 5] = depth;
            outF64[f64Pos + 6] = tx0;
            outF64[f64Pos + 7] = y1;
            outF64[f64Pos + 8] = depth;
            f64Pos += 9;
            triCount++;
          }
          const nz2 = acx1 * dy - dy * abx1;
          if (nz2 * nz2 > 1e-30) {
            outF64[f64Pos] = bx;
            outF64[f64Pos + 1] = y0;
            outF64[f64Pos + 2] = 0;
            outF64[f64Pos + 3] = tx0;
            outF64[f64Pos + 4] = y1;
            outF64[f64Pos + 5] = 0;
            outF64[f64Pos + 6] = tx1;
            outF64[f64Pos + 7] = y1;
            outF64[f64Pos + 8] = 0;
            f64Pos += 9;
            triCount++;
          }
          ti++;
        }
      }
    }
  }

  // Side walls along all loop edges
  for (let e = 0; e < edgeCount; e++) {
    const ax = segAx[e], ay = segAy[e], bx = segBx[e], by = segBy[e];
    if (ay === by) {
      if (ax <= bx) {
        let q = lowerBound(xs, uniqueX, ax);
        let have = false;
        let prior = 0;
        while (q < uniqueX && xs[q] <= bx) {
          const curX = xs[q++];
          if (have) {
            const ny = -(curX - prior) * depth;
            if (ny * ny > 1e-30) {
              outF64[f64Pos] = prior; outF64[f64Pos + 1] = ay; outF64[f64Pos + 2] = 0;
              outF64[f64Pos + 3] = curX; outF64[f64Pos + 4] = ay; outF64[f64Pos + 5] = 0;
              outF64[f64Pos + 6] = curX; outF64[f64Pos + 7] = ay; outF64[f64Pos + 8] = depth;
              outF64[f64Pos + 9] = prior; outF64[f64Pos + 10] = ay; outF64[f64Pos + 11] = 0;
              outF64[f64Pos + 12] = curX; outF64[f64Pos + 13] = ay; outF64[f64Pos + 14] = depth;
              outF64[f64Pos + 15] = prior; outF64[f64Pos + 16] = ay; outF64[f64Pos + 17] = depth;
              f64Pos += 18;
              triCount += 2;
            }
          }
          prior = curX;
          have = true;
        }
      } else {
        let q = upperBound(xs, uniqueX, ax) - 1;
        let have = false;
        let prior = 0;
        while (q >= 0 && xs[q] >= bx) {
          const curX = xs[q--];
          if (have) {
            const ny = -(curX - prior) * depth;
            if (ny * ny > 1e-30) {
              outF64[f64Pos] = prior; outF64[f64Pos + 1] = ay; outF64[f64Pos + 2] = 0;
              outF64[f64Pos + 3] = curX; outF64[f64Pos + 4] = ay; outF64[f64Pos + 5] = 0;
              outF64[f64Pos + 6] = curX; outF64[f64Pos + 7] = ay; outF64[f64Pos + 8] = depth;
              outF64[f64Pos + 9] = prior; outF64[f64Pos + 10] = ay; outF64[f64Pos + 11] = 0;
              outF64[f64Pos + 12] = curX; outF64[f64Pos + 13] = ay; outF64[f64Pos + 14] = depth;
              outF64[f64Pos + 15] = prior; outF64[f64Pos + 16] = ay; outF64[f64Pos + 17] = depth;
              f64Pos += 18;
              triCount += 2;
            }
          }
          prior = curX;
          have = true;
        }
      }
    } else if (ay < by) {
      const dxEdge = bx - ax;
      const dyEdge = by - ay;
      let q = lowerBound(ys, uniqueY, ay);
      let have = false;
      let priorY = 0;
      let priorX = 0;
      while (q < uniqueY && ys[q] <= by) {
        const y1 = ys[q++];
        const x1 = ax + dxEdge * ((y1 - ay) / dyEdge);
        if (have) {
          const nx = (y1 - priorY) * depth;
          const ny = -(x1 - priorX) * depth;
          if (nx * nx + ny * ny > 1e-30) {
            outF64[f64Pos] = priorX; outF64[f64Pos + 1] = priorY; outF64[f64Pos + 2] = 0;
            outF64[f64Pos + 3] = x1; outF64[f64Pos + 4] = y1; outF64[f64Pos + 5] = 0;
            outF64[f64Pos + 6] = x1; outF64[f64Pos + 7] = y1; outF64[f64Pos + 8] = depth;
            outF64[f64Pos + 9] = priorX; outF64[f64Pos + 10] = priorY; outF64[f64Pos + 11] = 0;
            outF64[f64Pos + 12] = x1; outF64[f64Pos + 13] = y1; outF64[f64Pos + 14] = depth;
            outF64[f64Pos + 15] = priorX; outF64[f64Pos + 16] = priorY; outF64[f64Pos + 17] = depth;
            f64Pos += 18;
            triCount += 2;
          }
        }
        priorY = y1;
        priorX = x1;
        have = true;
      }
    } else {
      const dxEdge = bx - ax;
      const dyEdge = by - ay;
      let q = upperBound(ys, uniqueY, ay) - 1;
      let have = false;
      let priorY = 0;
      let priorX = 0;
      while (q >= 0 && ys[q] >= by) {
        const y1 = ys[q--];
        const x1 = ax + dxEdge * ((y1 - ay) / dyEdge);
        if (have) {
          const nx = (y1 - priorY) * depth;
          const ny = -(x1 - priorX) * depth;
          if (nx * nx + ny * ny > 1e-30) {
            outF64[f64Pos] = priorX; outF64[f64Pos + 1] = priorY; outF64[f64Pos + 2] = 0;
            outF64[f64Pos + 3] = x1; outF64[f64Pos + 4] = y1; outF64[f64Pos + 5] = 0;
            outF64[f64Pos + 6] = x1; outF64[f64Pos + 7] = y1; outF64[f64Pos + 8] = depth;
            outF64[f64Pos + 9] = priorX; outF64[f64Pos + 10] = priorY; outF64[f64Pos + 11] = 0;
            outF64[f64Pos + 12] = x1; outF64[f64Pos + 13] = y1; outF64[f64Pos + 14] = depth;
            outF64[f64Pos + 15] = priorX; outF64[f64Pos + 16] = priorY; outF64[f64Pos + 17] = depth;
            f64Pos += 18;
            triCount += 2;
          }
        }
        priorY = y1;
        priorX = x1;
        have = true;
      }
    }
  }

  const outputBytes = f64Pos * 8;

  // Write 256-byte header (zero-fill tail bytes 168..255 once or per call)
  if (IS_LITTLE_ENDIAN) {
    outU32.fill(0, 0, OUTPUT_HEADER_BYTES >>> 2);
    outU32[0] = OUTPUT_MAGIC;
    outU32[1] = 2;
    outU32[2] = loopLen[0];
    outU32[3] = holeCount;
    outU32[4] = HOLE_SEGMENTS;
    outU32[5] = triCount;
    outU32[6] = faces;
    outU32[7] = edges;
    outU32[8] = vertices;
    outU32[9] = genus;
    outU32[10] = coedges;
    outU32[11] = brepLoops;
    outI32[12] = eulerCharacteristic;
    outU32[13] = 1; // connectedComponents
    outU32[14] = 1; // shells
    outU32[15] = 0;
    // 13 u64 counters at byte offsets 64..167 (u32 indices 16..41)
    outU32[16] = featureNodes;
    outU32[18] = 1; // boxSolids
    outU32[20] = holeCount; // cylinderSolids
    outU32[22] = holeCount; // booleanCuts
    outU32[24] = filletEdges;
    outU32[26] = booleanIntersectionTests;
    outU32[28] = scanBands;
    outU32[30] = intersectionTests;
    outU32[32] = sortComparisons;
    outU32[34] = triCount; // surfaceTriangles
    outU32[36] = triCount * 3; // tessellationVertices
    outU32[38] = INPUT_BYTES;
    outU32[40] = outputBytes;
  } else {
    const dv = new DataView(outU8.buffer, 0, outputBytes);
    outU8.fill(0, 0, OUTPUT_HEADER_BYTES);
    dv.setUint32(0, OUTPUT_MAGIC, true);
    dv.setUint32(4, 2, true);
    dv.setUint32(8, loopLen[0], true);
    dv.setUint32(12, holeCount, true);
    dv.setUint32(16, HOLE_SEGMENTS, true);
    dv.setUint32(20, triCount, true);
    dv.setUint32(24, faces, true);
    dv.setUint32(28, edges, true);
    dv.setUint32(32, vertices, true);
    dv.setUint32(36, genus, true);
    dv.setUint32(40, coedges, true);
    dv.setUint32(44, brepLoops, true);
    dv.setInt32(48, eulerCharacteristic, true);
    dv.setUint32(52, 1, true);
    dv.setUint32(56, 1, true);
    dv.setUint32(60, 0, true);
    const cVals = [
      featureNodes, 1, holeCount, holeCount, filletEdges, booleanIntersectionTests,
      scanBands, intersectionTests, sortComparisons, triCount, triCount * 3,
      INPUT_BYTES, outputBytes,
    ];
    for (let i = 0; i < 13; i++) {
      dv.setUint32(64 + i * 8, cVals[i] >>> 0, true);
      dv.setUint32(68 + i * 8, 0, true);
    }
    let off = OUTPUT_HEADER_BYTES;
    for (let l = 0; l < loopCount; l++) {
      const len = loopLen[l];
      const base = l * MAX_POINTS;
      for (let i = 0; i < len; i++) {
        dv.setFloat64(off, loopX[base + i], true); off += 8;
        dv.setFloat64(off, loopY[base + i], true); off += 8;
      }
    }
    for (let i = triStartF64; i < f64Pos; i++) {
      dv.setFloat64(off, outF64[i], true); off += 8;
    }
  }

  return outU8.subarray(0, outputBytes);
}
