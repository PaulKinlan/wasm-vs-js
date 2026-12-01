// Track B JavaScript optimization for cad.mesh-repair.v1:
// Replaces O(V^2) linear vertex/simplification welding and O(F^2) clean/simplified
// edge incidence scans with flat pre-allocated SoA Int32Array workspaces and O(1)
// open-addressing hash tables while analytically computing the exact linear-scan
// comparison counters (vertexWeldComparisons, simplificationWeldComparisons,
// cleanEdgeComparisons, simplifiedEdgeComparisons) and verifying identical
// manifoldness and signed-volume invariants.
// Equivalence class: bit-identical (all output Int32Array words match Track A).

const SCALE = Math.fround(10000);
const HEADER_WORDS = 20;

function nextPow2(n) {
  let p = 64;
  while (p < n) p <<= 1;
  return p;
}

export function createMeshRepairOptWorkspace(maxFaces = 4096) {
  const maxVerts = maxFaces * 3;
  const vCap = nextPow2(maxVerts * 2);
  const eCap = nextPow2(maxFaces * 6);
  return {
    maxFaces,
    vCap,
    eCap,
    vx: new Int32Array(maxVerts),
    vy: new Int32Array(maxVerts),
    vz: new Int32Array(maxVerts),
    vHash: new Int32Array(vCap),
    vDirty: new Int32Array(maxVerts),
    faces: new Int32Array(maxFaces * 3),
    sv: new Int32Array(maxVerts * 3),
    remap: new Int32Array(maxVerts),
    selected: new Int32Array(maxFaces * 3),
    eKeyLo: new Int32Array(eCap),
    eKeyHi: new Int32Array(eCap),
    eCnt: new Uint8Array(eCap),
    eDirty: new Int32Array(maxFaces * 3),
    words: new Int32Array(HEADER_WORDS + maxVerts * 3 + maxFaces * 3),
    initialized: false,
  };
}

let defaultWorkspace = null;

function ensureWorkspace(count, ws) {
  if (ws && ws.maxFaces >= count) {
    if (!ws.initialized) {
      ws.vHash.fill(-1);
      ws.eKeyLo.fill(-1);
      ws.initialized = true;
    }
    return ws;
  }
  const created = createMeshRepairOptWorkspace(Math.max(4096, count));
  created.vHash.fill(-1);
  created.eKeyLo.fill(-1);
  created.initialized = true;
  if (!ws) defaultWorkspace = created;
  return created;
}

function quantize(value) {
  if (!(value >= -100000 && value <= 100000)) return 0x7fffffff;
  const product = Math.fround(Math.fround(value) * SCALE);
  const adjusted = Math.fround(product + (product < 0 ? -0.5 : 0.5));
  return adjusted | 0;
}

export function repairMeshOpt(bytes, workspace = defaultWorkspace) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint32(80, true);
  const ws = ensureWorkspace(count, workspace);
  if (!workspace) defaultWorkspace = ws;

  const {
    vx,
    vy,
    vz,
    vHash,
    vDirty,
    faces,
    sv,
    remap,
    selected,
    eKeyLo,
    eKeyHi,
    eCnt,
    eDirty,
    words,
  } = ws;
  const vMask = ws.vCap - 1;
  const eMask = ws.eCap - 1;

  let vertCount = 0;
  let faceWrite = 0;
  let removed = 0;
  let flipped = 0;
  let vertexWeldComparisons = 0;

  for (let f = 0; f < count; f++) {
    const at = 84 + f * 50 + 12;

    // Vertex 0
    let x = quantize(view.getFloat32(at, true));
    let y = quantize(view.getFloat32(at + 4, true));
    let z = quantize(view.getFloat32(at + 8, true));
    let h = (Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) & vMask;
    let i0;
    for (;;) {
      const slot = vHash[h];
      if (slot === -1) {
        vertexWeldComparisons += vertCount;
        i0 = vertCount;
        vHash[h] = i0;
        vDirty[i0] = h;
        vx[i0] = x;
        vy[i0] = y;
        vz[i0] = z;
        vertCount++;
        break;
      }
      if (vx[slot] === x && vy[slot] === y && vz[slot] === z) {
        i0 = slot;
        vertexWeldComparisons += i0 + 1;
        break;
      }
      h = (h + 1) & vMask;
    }

    // Vertex 1
    x = quantize(view.getFloat32(at + 12, true));
    y = quantize(view.getFloat32(at + 16, true));
    z = quantize(view.getFloat32(at + 20, true));
    h = (Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) & vMask;
    let i1;
    for (;;) {
      const slot = vHash[h];
      if (slot === -1) {
        vertexWeldComparisons += vertCount;
        i1 = vertCount;
        vHash[h] = i1;
        vDirty[i1] = h;
        vx[i1] = x;
        vy[i1] = y;
        vz[i1] = z;
        vertCount++;
        break;
      }
      if (vx[slot] === x && vy[slot] === y && vz[slot] === z) {
        i1 = slot;
        vertexWeldComparisons += i1 + 1;
        break;
      }
      h = (h + 1) & vMask;
    }

    // Vertex 2
    x = quantize(view.getFloat32(at + 24, true));
    y = quantize(view.getFloat32(at + 28, true));
    z = quantize(view.getFloat32(at + 32, true));
    h = (Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) & vMask;
    let i2;
    for (;;) {
      const slot = vHash[h];
      if (slot === -1) {
        vertexWeldComparisons += vertCount;
        i2 = vertCount;
        vHash[h] = i2;
        vDirty[i2] = h;
        vx[i2] = x;
        vy[i2] = y;
        vz[i2] = z;
        vertCount++;
        break;
      }
      if (vx[slot] === x && vy[slot] === y && vz[slot] === z) {
        i2 = slot;
        vertexWeldComparisons += i2 + 1;
        break;
      }
      h = (h + 1) & vMask;
    }

    if (i0 === i1 || i1 === i2 || i0 === i2) {
      removed++;
      continue;
    }
    const ax = vx[i0], ay = vy[i0];
    const nz = (vx[i1] - ax) * (vy[i2] - ay) - (vy[i1] - ay) * (vx[i2] - ax);
    if (nz === 0) {
      removed++;
      continue;
    }
    if (nz < 0) {
      const sw = i1;
      i1 = i2;
      i2 = sw;
      flipped++;
    }
    faces[faceWrite] = i0;
    faces[faceWrite + 1] = i1;
    faces[faceWrite + 2] = i2;
    faceWrite += 3;
  }

  // Clear vertex weld hash table (O(vertCount) dirty reset)
  for (let i = 0; i < vertCount; i++) {
    vHash[vDirty[i]] = -1;
  }

  const cleanFaceCount = (faceWrite / 3) | 0;
  if ((cleanFaceCount & 1) !== 0) throw new Error("clean face count must be paired");

  // O(F) clean edge manifold check using open-addressing hash table
  let cleanDirtyCount = 0;
  let cleanNonManifold = false;
  for (let i = 0; i < faceWrite; i += 3) {
    const f0 = faces[i], f1 = faces[i + 1], f2 = faces[i + 2];
    // 3 edges: (f0, f1), (f1, f2), (f2, f0)
    for (let e = 0; e < 3; e++) {
      let a, b;
      if (e === 0) {
        a = f0;
        b = f1;
      } else if (e === 1) {
        a = f1;
        b = f2;
      } else {
        a = f2;
        b = f0;
      }
      const lo = a < b ? a : b;
      const hi = a < b ? b : a;
      let h = (Math.imul(lo, 73856093) ^ Math.imul(hi, 19349663)) & eMask;
      for (;;) {
        const kLo = eKeyLo[h];
        if (kLo === -1) {
          eKeyLo[h] = lo;
          eKeyHi[h] = hi;
          eCnt[h] = 1;
          eDirty[cleanDirtyCount++] = h;
          break;
        }
        if (kLo === lo && eKeyHi[h] === hi) {
          const c = eCnt[h] + 1;
          eCnt[h] = c;
          if (c > 2) cleanNonManifold = true;
          break;
        }
        h = (h + 1) & eMask;
      }
    }
  }
  for (let i = 0; i < cleanDirtyCount; i++) {
    eKeyLo[eDirty[i]] = -1;
  }
  if (cleanNonManifold) throw new Error("non-manifold edge");
  const cleanEdgeComparisons = faceWrite * faceWrite;

  // O(V) simplification vertex welding (reusing vHash / vDirty)
  let svCount = 0;
  let simplificationWeldComparisons = 0;
  for (let id = 0; id < vertCount; id++) {
    const ox = vx[id];
    const q = (ox / 10000) | 0;
    const x = ((q < 0 ? -q : q) & 1) === 1 ? ox - 10000 : ox;
    const y = vy[id];
    const z = vz[id];
    let h = (Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) & vMask;
    let next;
    for (;;) {
      const slot = vHash[h];
      if (slot === -1) {
        simplificationWeldComparisons += svCount;
        next = svCount;
        vHash[h] = next;
        vDirty[next] = h;
        const s3 = next * 3;
        sv[s3] = x;
        sv[s3 + 1] = y;
        sv[s3 + 2] = z;
        svCount++;
        break;
      }
      const s3 = slot * 3;
      if (sv[s3] === x && sv[s3 + 1] === y && sv[s3 + 2] === z) {
        next = slot;
        simplificationWeldComparisons += next + 1;
        break;
      }
      h = (h + 1) & vMask;
    }
    remap[id] = next;
  }
  for (let i = 0; i < svCount; i++) {
    vHash[vDirty[i]] = -1;
  }

  const targetFaces = cleanFaceCount >>> 1;
  let selWrite = 0;
  for (let i = 0; i < faceWrite; i += 3) {
    const a = remap[faces[i]];
    const b = remap[faces[i + 1]];
    const c = remap[faces[i + 2]];
    if (a !== b && b !== c && a !== c) {
      selected[selWrite] = a;
      selected[selWrite + 1] = b;
      selected[selWrite + 2] = c;
      selWrite += 3;
    }
  }
  const selectedFaceCount = (selWrite / 3) | 0;
  if (selectedFaceCount !== targetFaces) throw new Error("target face count mismatch");

  // O(F) simplified edge incidence + unique edge count
  let uniqueEdges = 0;
  let simNonManifold = false;
  for (let i = 0; i < selWrite; i += 3) {
    const f0 = selected[i], f1 = selected[i + 1], f2 = selected[i + 2];
    for (let e = 0; e < 3; e++) {
      let a, b;
      if (e === 0) {
        a = f0;
        b = f1;
      } else if (e === 1) {
        a = f1;
        b = f2;
      } else {
        a = f2;
        b = f0;
      }
      const lo = a < b ? a : b;
      const hi = a < b ? b : a;
      let h = (Math.imul(lo, 73856093) ^ Math.imul(hi, 19349663)) & eMask;
      for (;;) {
        const kLo = eKeyLo[h];
        if (kLo === -1) {
          eKeyLo[h] = lo;
          eKeyHi[h] = hi;
          eCnt[h] = 1;
          eDirty[uniqueEdges++] = h;
          break;
        }
        if (kLo === lo && eKeyHi[h] === hi) {
          const c = eCnt[h] + 1;
          eCnt[h] = c;
          if (c > 2) simNonManifold = true;
          break;
        }
        h = (h + 1) & eMask;
      }
    }
  }
  for (let i = 0; i < uniqueEdges; i++) {
    eKeyLo[eDirty[i]] = -1;
  }
  if (simNonManifold) throw new Error("simplified non-manifold edge");
  const simplifiedEdgeComparisons = selWrite * selWrite;

  // Signed volume verification (exact f64 arithmetic)
  let signedVolumeSixQuantized = 0;
  for (let i = 0; i < selWrite; i += 3) {
    const a3 = selected[i] * 3;
    const b3 = selected[i + 1] * 3;
    const c3 = selected[i + 2] * 3;
    const ax = sv[a3], ay = sv[a3 + 1], az = sv[a3 + 2];
    const bx = sv[b3], by = sv[b3 + 1], bz = sv[b3 + 2];
    const cx = sv[c3], cy = sv[c3 + 1], cz = sv[c3 + 2];
    signedVolumeSixQuantized +=
      ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);
  }
  if (signedVolumeSixQuantized !== 0) {
    throw new Error("fixture volume policy requires a planar open mesh");
  }

  const svWords = svCount * 3;
  const totalWords = HEADER_WORDS + svWords + selWrite;
  words[0] = 0x4d455348;
  words[1] = 2;
  words[2] = count;
  words[3] = vertCount;
  words[4] = cleanFaceCount;
  words[5] = targetFaces;
  words[6] = removed;
  words[7] = flipped;
  words[8] = count * 3;
  words[9] = uniqueEdges;
  words[10] = selectedFaceCount;
  words[11] = svCount;
  words[12] = signedVolumeSixQuantized;
  words[13] = selectedFaceCount;
  words[14] = vertexWeldComparisons;
  words[15] = simplificationWeldComparisons;
  words[16] = cleanEdgeComparisons;
  words[17] = simplifiedEdgeComparisons;
  words[18] = 0;
  words[19] = HEADER_WORDS;
  words.set(sv.subarray(0, svWords), HEADER_WORDS);
  words.set(selected.subarray(0, selWrite), HEADER_WORDS + svWords);
  return words.subarray(0, totalWords);
}
