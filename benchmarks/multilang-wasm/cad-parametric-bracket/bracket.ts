// bracket.ts — AssemblyScript multilang kernel for cad.parametric-bracket.v1.
//
// Exact mirror of bracket_c.c / benchmarks/base/cad-parametric-bracket/engine.js:
// builds the parametric bracket B-rep (box solid, cylinder boolean cuts,
// vertical edge fillets, Euler-Poincare topology validation), extracts face
// loops, runs scan-band tessellation + side-wall extrusion, and writes the
// 256-byte binary header + loops + f64 triangle stream to output_ptr().
//
// Zero heap allocations; only the 256-byte ux/uy trig tables live in static
// data (low memory), and all working buffers live at fixed offsets starting
// at 64 KiB (total footprint ~3.6 MiB inside 8 MiB = 128 pages).

const INPUT_BYTES: u32 = 128;
const OUTPUT_CAPACITY: u32 = 2097152;
const INPUT_MAGIC: u32 = 0x31425243;
const OUTPUT_MAGIC: u32 = 0x314f5242;
const HEADER_BYTES: u32 = 256;
const MAX_LOOPS: u32 = 3;
const MAX_POINTS: u32 = 40;
const MAX_SEGMENTS: u32 = 104;
const MAX_TRIANGLES: u32 = 20000;
const MAX_BREP_VERTICES: u32 = 24;
const MAX_BREP_EDGES: u32 = 36;
const MAX_BREP_FACES: u32 = 16;
const MAX_BREP_LOOPS: u32 = 20;
const MAX_BREP_COEDGES: u32 = 72;
const MAX_FACE_LOOPS: u32 = 3;
const MAX_LOOP_COEDGES: u32 = 8;

const SURFACE_PLANE: u32 = 1;
const SURFACE_CYLINDER: u32 = 2;
const CURVE_LINE: u32 = 1;
const CURVE_CIRCLE: u32 = 2;

const UX_TABLE: usize = memory.data<f64>([
  1.0, 0.9807852804032304, 0.9238795325112867, 0.8314696123025452,
  0.7071067811865476, 0.5555702330196023, 0.38268343236508984, 0.19509032201612833,
  0.0, -0.19509032201612833, -0.38268343236508984, -0.5555702330196023,
  -0.7071067811865476, -0.8314696123025452, -0.9238795325112867, -0.9807852804032304,
  -1.0, -0.9807852804032304, -0.9238795325112867, -0.8314696123025452,
  -0.7071067811865476, -0.5555702330196023, -0.38268343236508984, -0.19509032201612833,
  0.0, 0.19509032201612833, 0.38268343236508984, 0.5555702330196023,
  0.7071067811865476, 0.8314696123025452, 0.9238795325112867, 0.9807852804032304,
]);

const UY_TABLE: usize = memory.data<f64>([
  0.0, 0.19509032201612825, 0.3826834323650898, 0.5555702330196022,
  0.7071067811865475, 0.8314696123025452, 0.9238795325112867, 0.9807852804032304,
  1.0, 0.9807852804032304, 0.9238795325112867, 0.8314696123025452,
  0.7071067811865475, 0.5555702330196022, 0.3826834323650898, 0.19509032201612825,
  0.0, -0.19509032201612825, -0.3826834323650898, -0.5555702330196022,
  -0.7071067811865475, -0.8314696123025452, -0.9238795325112867, -0.9807852804032304,
  -1.0, -0.9807852804032304, -0.9238795325112867, -0.8314696123025452,
  -0.7071067811865475, -0.5555702330196022, -0.3826834323650898, -0.19509032201612825,
]);

// Fixed linear-memory layout (well past low static tables, all inside 8 MiB):
const INPUT_OFF: usize = 65536; // 128 B
const OUTPUT_OFF: usize = 66560; // 2,097,152 B -> ends 2,163,712
const TRIANGLE_DATA_OFF: usize = 2166784; // 20000 * 9 * 8 = 1,440,000 B -> ends 3,606,784
const LOOPS_OFF: usize = 3608576; // 3 * 40 * 16 = 1,920 B
const LOOP_LENGTHS_OFF: usize = 3610624; // 3 * 4 = 12 B
const EDGE_DATA_OFF: usize = 3610880; // 104 * 32 = 3,328 B
const YS_OFF: usize = 3614720; // 104 * 8 = 832 B
const XS_OFF: usize = 3615744; // 104 * 8 = 832 B
const BOTTOM_CUTS_OFF: usize = 3616768; // 106 * 8 = 848 B
const TOP_CUTS_OFF: usize = 3617792; // 106 * 8 = 848 B
const HITS_EDGE_OFF: usize = 3618816; // 104 * 4 = 416 B
const HITS_X_OFF: usize = 3619328; // 104 * 8 = 832 B
const BREP_OFF: usize = 3620864; // 8,192 B -> ends 3,629,056
const TOOL_OFF: usize = 3629056; // 8,192 B -> ends 3,637,248

// Scratch arrays (all small fixed spans):
const SCR_VISITED_OFF: usize = 3637248; // 16 * 4 = 64 B
const SCR_QUEUE_OFF: usize = 3637312; // 16 * 4 = 64 B
const SCR_EDGE_IDS_OFF: usize = 3637376; // 8 * 4 = 32 B
const SCR_ORIENT_OFF: usize = 3637408; // 8 * 4 = 32 B
const SCR_BV_OFF: usize = 3637440; // 8 * 4 = 32 B
const SCR_TV_OFF: usize = 3637472; // 8 * 4 = 32 B
const SCR_BE_OFF: usize = 3637504; // 8 * 4 = 32 B
const SCR_TE_OFF: usize = 3637536; // 8 * 4 = 32 B
const SCR_VE_OFF: usize = 3637568; // 8 * 4 = 32 B
const SCR_SD_OFF: usize = 3637600; // 8 * 4 = 32 B
const SCR_BOX_SIDES_OFF: usize = 3637632; // 4 * 4 = 16 B
const SCR_BOX_BE_OFF: usize = 3637648; // 4 * 4 = 16 B
const SCR_BOX_TE_OFF: usize = 3637664; // 4 * 4 = 16 B
const SCR_BOX_VE_OFF: usize = 3637680; // 4 * 4 = 16 B

// BrepSolid flat layout (5952 bytes < 8192 bytes):
const S_VERTS: usize = 0; // 24 * 24 = 576
const V_STRIDE: usize = 24;
const S_EDGES: usize = 576; // 36 * 56 = 2016
const E_STRIDE: usize = 56;
const S_FACES: usize = 2592; // 16 * 48 = 768
const F_STRIDE: usize = 48;
const S_LOOPS: usize = 3360; // 20 * 40 = 800
const L_STRIDE: usize = 40;
const S_COEDGES: usize = 4160; // 72 * 24 = 1728
const C_STRIDE: usize = 24;
const S_VERTEX_COUNT: usize = 5888;
const S_EDGE_COUNT: usize = 5892;
const S_FACE_COUNT: usize = 5896;
const S_LOOP_COUNT: usize = 5900;
const S_COEDGE_COUNT: usize = 5904;
const S_HOLE_COUNT: usize = 5908;
const S_FEATURE_NODES: usize = 5912;
const S_BOX_SOLIDS: usize = 5920;
const S_CYLINDER_SOLIDS: usize = 5928;
const S_BOOLEAN_CUTS: usize = 5936;
const S_FILLET_EDGES: usize = 5944;

// Out-parameter globals (zero struct allocation)
let gTopoComponents: u32 = 0;
let gTopoShells: u32 = 0;
let gTopoGenus: u32 = 0;
let gTopoEuler: i32 = 0;

let gProfX: f64 = 0.0;
let gProfY: f64 = 0.0;
let gCurveCx: f64 = 0.0;
let gCurveCy: f64 = 0.0;
let gCurveStart: u32 = 0;

let gBooleanTests: u64 = 0;
let gBands: u64 = 0;
let gTests: u64 = 0;
let gComparisons: u64 = 0;
let gTriCount: u32 = 0;

export function input_ptr(): u32 {
  return <u32>INPUT_OFF;
}

export function output_ptr(): u32 {
  return <u32>OUTPUT_OFF;
}

@inline
function uxAt(i: u32): f64 {
  return load<f64>(UX_TABLE + (<usize>i) * 8);
}

@inline
function uyAt(i: u32): f64 {
  return load<f64>(UY_TABLE + (<usize>i) * 8);
}

@inline
function readU32(off: u32): u32 {
  return load<u32>(INPUT_OFF + <usize>off);
}

@inline
function readF64(off: u32): f64 {
  return load<f64>(INPUT_OFF + <usize>off);
}

@inline
function writeU32(off: u32, value: u32): void {
  store<u32>(OUTPUT_OFF + <usize>off, value);
}

@inline
function writeI32(off: u32, value: i32): void {
  store<i32>(OUTPUT_OFF + <usize>off, value);
}

@inline
function writeU64(off: u32, value: u64): void {
  store<u64>(OUTPUT_OFF + <usize>off, value);
}

@inline
function writeF64(off: u32, value: f64): void {
  store<f64>(OUTPUT_OFF + <usize>off, value);
}

@inline
function finiteValue(value: f64): bool {
  return value == value &&
    value <= 1.7976931348623157e308 &&
    value >= -1.7976931348623157e308;
}

@inline
function loopPointPtr(loopIdx: u32, ptIdx: u32): usize {
  return LOOPS_OFF + (<usize>(loopIdx * MAX_POINTS + ptIdx)) * 16;
}

@inline
function segPtr(idx: u32): usize {
  return EDGE_DATA_OFF + (<usize>idx) * 32;
}

@inline
function vertPtr(solid: usize, id: u32): usize {
  return solid + S_VERTS + (<usize>id) * V_STRIDE;
}

@inline
function edgePtr(solid: usize, id: u32): usize {
  return solid + S_EDGES + (<usize>id) * E_STRIDE;
}

@inline
function facePtr(solid: usize, id: u32): usize {
  return solid + S_FACES + (<usize>id) * F_STRIDE;
}

@inline
function loopPtr(solid: usize, id: u32): usize {
  return solid + S_LOOPS + (<usize>id) * L_STRIDE;
}

@inline
function coedgePtr(solid: usize, id: u32): usize {
  return solid + S_COEDGES + (<usize>id) * C_STRIDE;
}

function initSolid(solid: usize): void {
  store<u32>(solid + S_VERTEX_COUNT, 0);
  store<u32>(solid + S_EDGE_COUNT, 0);
  store<u32>(solid + S_FACE_COUNT, 0);
  store<u32>(solid + S_LOOP_COUNT, 0);
  store<u32>(solid + S_COEDGE_COUNT, 0);
  store<u32>(solid + S_HOLE_COUNT, 0);
  store<u64>(solid + S_FEATURE_NODES, 0);
  store<u64>(solid + S_BOX_SOLIDS, 0);
  store<u64>(solid + S_CYLINDER_SOLIDS, 0);
  store<u64>(solid + S_BOOLEAN_CUTS, 0);
  store<u64>(solid + S_FILLET_EDGES, 0);
  for (let i: u32 = 0; i < MAX_BREP_EDGES; i++) {
    store<u32>(edgePtr(solid, i) + 28, 0);
  }
  for (let i: u32 = 0; i < MAX_BREP_FACES; i++) {
    store<u32>(facePtr(solid, i) + 16, 0);
  }
}

function addVertex(solid: usize, x: f64, y: f64, z: f64): u32 {
  const id: u32 = load<u32>(solid + S_VERTEX_COUNT);
  store<u32>(solid + S_VERTEX_COUNT, id + 1);
  const vp: usize = vertPtr(solid, id);
  store<f64>(vp, x);
  store<f64>(vp + 8, y);
  store<f64>(vp + 16, z);
  return id;
}

function addFace(solid: usize, surface: u32, cx: f64, cy: f64, radius: f64): u32 {
  const id: u32 = load<u32>(solid + S_FACE_COUNT);
  store<u32>(solid + S_FACE_COUNT, id + 1);
  const fp: usize = facePtr(solid, id);
  store<u32>(fp, surface);
  store<u32>(fp + 16, 0);
  store<f64>(fp + 24, cx);
  store<f64>(fp + 32, cy);
  store<f64>(fp + 40, radius);
  return id;
}

function configureEdge(
  solid: usize,
  id: u32,
  curve: u32,
  v0: u32,
  v1: u32,
  cx: f64,
  cy: f64,
  radius: f64,
  start: u32,
  steps: u32,
): void {
  const ep: usize = edgePtr(solid, id);
  store<u32>(ep + 0, curve);
  store<u32>(ep + 4, v0);
  store<u32>(ep + 8, v1);
  store<u32>(ep + 12, start);
  store<u32>(ep + 16, steps);
  store<u32>(ep + 28, 0);
  store<f64>(ep + 32, cx);
  store<f64>(ep + 40, cy);
  store<f64>(ep + 48, radius);
}

function addEdge(
  solid: usize,
  curve: u32,
  v0: u32,
  v1: u32,
  cx: f64,
  cy: f64,
  radius: f64,
  start: u32,
  steps: u32,
): u32 {
  const id: u32 = load<u32>(solid + S_EDGE_COUNT);
  store<u32>(solid + S_EDGE_COUNT, id + 1);
  configureEdge(solid, id, curve, v0, v1, cx, cy, radius, start, steps);
  return id;
}

function addLoop(
  solid: usize,
  face: u32,
  edgeIdsPtr: usize,
  orientationsPtr: usize,
  count: u32,
): u32 {
  const loopId: u32 = load<u32>(solid + S_LOOP_COUNT);
  store<u32>(solid + S_LOOP_COUNT, loopId + 1);
  const lp: usize = loopPtr(solid, loopId);
  store<u32>(lp + 0, face);
  store<u32>(lp + 4, count);
  const fp: usize = facePtr(solid, face);
  const flc: u32 = load<u32>(fp + 16);
  store<u32>(fp + 4 + (<usize>flc) * 4, loopId);
  store<u32>(fp + 16, flc + 1);

  for (let i: u32 = 0; i < count; i++) {
    const coedgeId: u32 = load<u32>(solid + S_COEDGE_COUNT);
    store<u32>(solid + S_COEDGE_COUNT, coedgeId + 1);
    const edgeId: u32 = load<u32>(edgeIdsPtr + (<usize>i) * 4);
    const orient: i32 = load<i32>(orientationsPtr + (<usize>i) * 4);
    const cp: usize = coedgePtr(solid, coedgeId);
    store<u32>(cp + 0, edgeId);
    store<u32>(cp + 4, face);
    store<u32>(cp + 8, loopId);
    store<i32>(cp + 20, orient);
    store<u32>(lp + 8 + (<usize>i) * 4, coedgeId);
    const ep: usize = edgePtr(solid, edgeId);
    const ecc: u32 = load<u32>(ep + 28);
    store<u32>(ep + 20 + (<usize>ecc) * 4, coedgeId);
    store<u32>(ep + 28, ecc + 1);
  }
  for (let i: u32 = 0; i < count; i++) {
    const cid: u32 = load<u32>(lp + 8 + (<usize>i) * 4);
    const cp: usize = coedgePtr(solid, cid);
    const prevId: u32 = load<u32>(lp + 8 + (<usize>((i + count - 1) % count)) * 4);
    const nextId: u32 = load<u32>(lp + 8 + (<usize>((i + 1) % count)) * 4);
    store<u32>(cp + 16, prevId);
    store<u32>(cp + 12, nextId);
  }
  return loopId;
}

function resetIncidence(solid: usize): void {
  store<u32>(solid + S_LOOP_COUNT, 0);
  store<u32>(solid + S_COEDGE_COUNT, 0);
  const ec: u32 = load<u32>(solid + S_EDGE_COUNT);
  for (let i: u32 = 0; i < ec; i++) store<u32>(edgePtr(solid, i) + 28, 0);
  const fc: u32 = load<u32>(solid + S_FACE_COUNT);
  for (let i: u32 = 0; i < fc; i++) store<u32>(facePtr(solid, i) + 16, 0);
}

function makeBoxSolid(solid: usize, w: f64, h: f64, depth: f64): void {
  initSolid(solid);
  for (let z: u32 = 0; z < 2; z++) {
    const zv: f64 = z != 0 ? depth : 0.0;
    addVertex(solid, 0.0, 0.0, zv);
    addVertex(solid, w, 0.0, zv);
    addVertex(solid, w, h, zv);
    addVertex(solid, 0.0, h, zv);
  }
  const bottom: u32 = addFace(solid, SURFACE_PLANE, 0.0, 0.0, 0.0);
  const top: u32 = addFace(solid, SURFACE_PLANE, 0.0, 0.0, 0.0);
  for (let i: u32 = 0; i < 4; i++) {
    store<u32>(SCR_BOX_SIDES_OFF + (<usize>i) * 4, addFace(solid, SURFACE_PLANE, 0.0, 0.0, 0.0));
  }
  for (let i: u32 = 0; i < 4; i++) {
    const nxt: u32 = (i + 1) & 3;
    store<u32>(
      SCR_BOX_BE_OFF + (<usize>i) * 4,
      addEdge(solid, CURVE_LINE, i, nxt, 0.0, 0.0, 0.0, 0, 0),
    );
    store<u32>(
      SCR_BOX_TE_OFF + (<usize>i) * 4,
      addEdge(solid, CURVE_LINE, 4 + i, 4 + nxt, 0.0, 0.0, 0.0, 0, 0),
    );
    store<u32>(
      SCR_BOX_VE_OFF + (<usize>i) * 4,
      addEdge(solid, CURVE_LINE, i, 4 + i, 0.0, 0.0, 0.0, 0, 0),
    );
  }
  // bottom loop
  for (let i: u32 = 0; i < 4; i++) {
    store<u32>(SCR_EDGE_IDS_OFF + (<usize>i) * 4, load<u32>(SCR_BOX_BE_OFF + (<usize>(3 - i)) * 4));
    store<i32>(SCR_ORIENT_OFF + (<usize>i) * 4, -1);
  }
  addLoop(solid, bottom, SCR_EDGE_IDS_OFF, SCR_ORIENT_OFF, 4);
  // top loop
  for (let i: u32 = 0; i < 4; i++) {
    store<i32>(SCR_ORIENT_OFF + (<usize>i) * 4, 1);
  }
  addLoop(solid, top, SCR_BOX_TE_OFF, SCR_ORIENT_OFF, 4);
  // 4 side loops
  for (let i: u32 = 0; i < 4; i++) {
    store<u32>(SCR_EDGE_IDS_OFF + 0, load<u32>(SCR_BOX_BE_OFF + (<usize>i) * 4));
    store<u32>(SCR_EDGE_IDS_OFF + 4, load<u32>(SCR_BOX_VE_OFF + (<usize>((i + 1) & 3)) * 4));
    store<u32>(SCR_EDGE_IDS_OFF + 8, load<u32>(SCR_BOX_TE_OFF + (<usize>i) * 4));
    store<u32>(SCR_EDGE_IDS_OFF + 12, load<u32>(SCR_BOX_VE_OFF + (<usize>i) * 4));
    store<i32>(SCR_ORIENT_OFF + 0, 1);
    store<i32>(SCR_ORIENT_OFF + 4, 1);
    store<i32>(SCR_ORIENT_OFF + 8, -1);
    store<i32>(SCR_ORIENT_OFF + 12, -1);
    addLoop(solid, load<u32>(SCR_BOX_SIDES_OFF + (<usize>i) * 4), SCR_EDGE_IDS_OFF, SCR_ORIENT_OFF, 4);
  }
  store<u64>(solid + S_FEATURE_NODES, load<u64>(solid + S_FEATURE_NODES) + 1);
  store<u64>(solid + S_BOX_SOLIDS, load<u64>(solid + S_BOX_SOLIDS) + 1);
}

function makeCylinderSolid(tool: usize, cx: f64, cy: f64, radius: f64, depth: f64): void {
  initSolid(tool);
  const v0: u32 = addVertex(tool, cx + radius, cy, 0.0);
  const v1: u32 = addVertex(tool, cx + radius, cy, depth);
  const bottom: u32 = addFace(tool, SURFACE_PLANE, 0.0, 0.0, 0.0);
  const top: u32 = addFace(tool, SURFACE_PLANE, 0.0, 0.0, 0.0);
  const wall: u32 = addFace(tool, SURFACE_CYLINDER, cx, cy, radius);
  const rim0: u32 = addEdge(tool, CURVE_CIRCLE, v0, v0, cx, cy, radius, 0, 32);
  const rim1: u32 = addEdge(tool, CURVE_CIRCLE, v1, v1, cx, cy, radius, 0, 32);
  const seam: u32 = addEdge(tool, CURVE_LINE, v0, v1, 0.0, 0.0, 0.0, 0, 0);

  store<u32>(SCR_EDGE_IDS_OFF, rim0);
  store<i32>(SCR_ORIENT_OFF, -1);
  addLoop(tool, bottom, SCR_EDGE_IDS_OFF, SCR_ORIENT_OFF, 1);

  store<u32>(SCR_EDGE_IDS_OFF, rim1);
  store<i32>(SCR_ORIENT_OFF, 1);
  addLoop(tool, top, SCR_EDGE_IDS_OFF, SCR_ORIENT_OFF, 1);

  store<u32>(SCR_EDGE_IDS_OFF + 0, rim0);
  store<u32>(SCR_EDGE_IDS_OFF + 4, seam);
  store<u32>(SCR_EDGE_IDS_OFF + 8, rim1);
  store<u32>(SCR_EDGE_IDS_OFF + 12, seam);
  store<i32>(SCR_ORIENT_OFF + 0, 1);
  store<i32>(SCR_ORIENT_OFF + 4, 1);
  store<i32>(SCR_ORIENT_OFF + 8, -1);
  store<i32>(SCR_ORIENT_OFF + 12, -1);
  addLoop(tool, wall, SCR_EDGE_IDS_OFF, SCR_ORIENT_OFF, 4);

  store<u64>(tool + S_FEATURE_NODES, load<u64>(tool + S_FEATURE_NODES) + 1);
  store<u64>(tool + S_CYLINDER_SOLIDS, load<u64>(tool + S_CYLINDER_SOLIDS) + 1);
}

function validateBrep(solid: usize): bool {
  const vertexCount: u32 = load<u32>(solid + S_VERTEX_COUNT);
  const edgeCount: u32 = load<u32>(solid + S_EDGE_COUNT);
  const faceCount: u32 = load<u32>(solid + S_FACE_COUNT);
  const loopCount: u32 = load<u32>(solid + S_LOOP_COUNT);
  const coedgeCount: u32 = load<u32>(solid + S_COEDGE_COUNT);
  if (faceCount == 0) return false;

  for (let edge: u32 = 0; edge < edgeCount; edge++) {
    const ep: usize = edgePtr(solid, edge);
    const v0: u32 = load<u32>(ep + 4);
    const v1: u32 = load<u32>(ep + 8);
    const ecc: u32 = load<u32>(ep + 28);
    if (v0 >= vertexCount || v1 >= vertexCount || ecc != 2) return false;
    const ca: usize = coedgePtr(solid, load<u32>(ep + 20));
    const cb: usize = coedgePtr(solid, load<u32>(ep + 24));
    if (
      load<u32>(ca + 0) != edge ||
      load<u32>(cb + 0) != edge ||
      load<i32>(ca + 20) + load<i32>(cb + 20) != 0
    ) {
      return false;
    }
  }

  for (let face: u32 = 0; face < faceCount; face++) {
    const fp: usize = facePtr(solid, face);
    const flc: u32 = load<u32>(fp + 16);
    if (flc == 0) return false;
    for (let li: u32 = 0; li < flc; li++) {
      const loopId: u32 = load<u32>(fp + 4 + (<usize>li) * 4);
      if (loopId >= loopCount) return false;
      const lp: usize = loopPtr(solid, loopId);
      const lcc: u32 = load<u32>(lp + 4);
      if (load<u32>(lp + 0) != face || lcc == 0) return false;
      for (let i: u32 = 0; i < lcc; i++) {
        const cid: u32 = load<u32>(lp + 8 + (<usize>i) * 4);
        if (cid >= coedgeCount) return false;
        const cp: usize = coedgePtr(solid, cid);
        const expectedPrev: u32 = load<u32>(lp + 8 + (<usize>((i + lcc - 1) % lcc)) * 4);
        const expectedNext: u32 = load<u32>(lp + 8 + (<usize>((i + 1) % lcc)) * 4);
        if (
          load<u32>(cp + 4) != face ||
          load<u32>(cp + 8) != loopId ||
          load<u32>(cp + 16) != expectedPrev ||
          load<u32>(cp + 12) != expectedNext
        ) {
          return false;
        }
      }
    }
  }

  for (let i: u32 = 0; i < MAX_BREP_FACES; i++) {
    store<u32>(SCR_VISITED_OFF + (<usize>i) * 4, 0);
  }
  let components: u32 = 0;
  for (let start: u32 = 0; start < faceCount; start++) {
    if (load<u32>(SCR_VISITED_OFF + (<usize>start) * 4) == 0) {
      let head: u32 = 0;
      let tail: u32 = 0;
      store<u32>(SCR_QUEUE_OFF + (<usize>tail) * 4, start);
      tail++;
      store<u32>(SCR_VISITED_OFF + (<usize>start) * 4, 1);
      components++;
      while (head < tail) {
        const face: u32 = load<u32>(SCR_QUEUE_OFF + (<usize>head) * 4);
        head++;
        for (let edge: u32 = 0; edge < edgeCount; edge++) {
          const ep: usize = edgePtr(solid, edge);
          const a: u32 = load<u32>(coedgePtr(solid, load<u32>(ep + 20)) + 4);
          const b: u32 = load<u32>(coedgePtr(solid, load<u32>(ep + 24)) + 4);
          const next: u32 = a == face ? b : (b == face ? a : MAX_BREP_FACES);
          if (next < faceCount && load<u32>(SCR_VISITED_OFF + (<usize>next) * 4) == 0) {
            store<u32>(SCR_VISITED_OFF + (<usize>next) * 4, 1);
            store<u32>(SCR_QUEUE_OFF + (<usize>tail) * 4, next);
            tail++;
          }
        }
      }
    }
  }

  const euler: i32 = <i32>vertexCount - <i32>edgeCount + <i32>faceCount -
    (<i32>loopCount - <i32>faceCount);
  const twiceGenus: i32 = <i32>(2 * components) - euler;
  if (twiceGenus < 0 || (twiceGenus & 1) != 0) return false;
  gTopoComponents = components;
  gTopoShells = components;
  gTopoEuler = euler;
  gTopoGenus = <u32>(twiceGenus / 2);
  return true;
}

function booleanCut(solid: usize, tool: usize, w: f64, h: f64, fillet: f64): bool {
  if (!validateBrep(tool) || gTopoGenus != 0) return false;
  const cyl: usize = facePtr(tool, 2);
  const cx: f64 = load<f64>(cyl + 24);
  const cy: f64 = load<f64>(cyl + 32);
  const radius: f64 = load<f64>(cyl + 40);
  for (let k: u32 = 0; k < 32; k++) {
    const x: f64 = cx + radius * uxAt(k);
    const y: f64 = cy + radius * uyAt(k);
    const qx: f64 = x < fillet ? fillet - x : (x > w - fillet ? x - (w - fillet) : 0.0);
    const qy: f64 = y < fillet ? fillet - y : (y > h - fillet ? y - (h - fillet) : 0.0);
    gBooleanTests++;
    if (x < 0.0 || x > w || y < 0.0 || y > h || qx * qx + qy * qy > fillet * fillet + 1e-15) {
      return false;
    }
  }
  const tv0: usize = vertPtr(tool, 0);
  const tv1: usize = vertPtr(tool, 1);
  const v0: u32 = addVertex(solid, load<f64>(tv0), load<f64>(tv0 + 8), load<f64>(tv0 + 16));
  const v1: u32 = addVertex(solid, load<f64>(tv1), load<f64>(tv1 + 8), load<f64>(tv1 + 16));
  const wall: u32 = addFace(solid, SURFACE_CYLINDER, cx, cy, radius);
  const rim0: u32 = addEdge(solid, CURVE_CIRCLE, v0, v0, cx, cy, radius, 0, 32);
  const rim1: u32 = addEdge(solid, CURVE_CIRCLE, v1, v1, cx, cy, radius, 0, 32);
  const seam: u32 = addEdge(solid, CURVE_LINE, v0, v1, 0.0, 0.0, 0.0, 0, 0);

  store<u32>(SCR_EDGE_IDS_OFF, rim0);
  store<i32>(SCR_ORIENT_OFF, 1);
  addLoop(solid, 0, SCR_EDGE_IDS_OFF, SCR_ORIENT_OFF, 1);

  store<u32>(SCR_EDGE_IDS_OFF, rim1);
  store<i32>(SCR_ORIENT_OFF, -1);
  addLoop(solid, 1, SCR_EDGE_IDS_OFF, SCR_ORIENT_OFF, 1);

  store<u32>(SCR_EDGE_IDS_OFF + 0, rim0);
  store<u32>(SCR_EDGE_IDS_OFF + 4, seam);
  store<u32>(SCR_EDGE_IDS_OFF + 8, rim1);
  store<u32>(SCR_EDGE_IDS_OFF + 12, seam);
  store<i32>(SCR_ORIENT_OFF + 0, -1);
  store<i32>(SCR_ORIENT_OFF + 4, 1);
  store<i32>(SCR_ORIENT_OFF + 8, 1);
  store<i32>(SCR_ORIENT_OFF + 12, -1);
  addLoop(solid, wall, SCR_EDGE_IDS_OFF, SCR_ORIENT_OFF, 4);

  store<u32>(solid + S_HOLE_COUNT, load<u32>(solid + S_HOLE_COUNT) + 1);
  store<u64>(solid + S_FEATURE_NODES, load<u64>(solid + S_FEATURE_NODES) + 2);
  store<u64>(solid + S_CYLINDER_SOLIDS, load<u64>(solid + S_CYLINDER_SOLIDS) + 1);
  store<u64>(solid + S_BOOLEAN_CUTS, load<u64>(solid + S_BOOLEAN_CUTS) + 1);
  return validateBrep(solid);
}

function profilePoint(i: u32, w: f64, h: f64, r: f64): void {
  if (i == 0) { gProfX = r; gProfY = 0.0; }
  else if (i == 1) { gProfX = w - r; gProfY = 0.0; }
  else if (i == 2) { gProfX = w; gProfY = r; }
  else if (i == 3) { gProfX = w; gProfY = h - r; }
  else if (i == 4) { gProfX = w - r; gProfY = h; }
  else if (i == 5) { gProfX = r; gProfY = h; }
  else if (i == 6) { gProfX = 0.0; gProfY = h - r; }
  else { gProfX = 0.0; gProfY = r; }
}

function profileCurve(i: u32, w: f64, h: f64, r: f64): void {
  gCurveCx = 0.0;
  gCurveCy = 0.0;
  gCurveStart = 0;
  if (i == 1) { gCurveCx = w - r; gCurveCy = r; gCurveStart = 24; }
  else if (i == 3) { gCurveCx = w - r; gCurveCy = h - r; gCurveStart = 0; }
  else if (i == 5) { gCurveCx = r; gCurveCy = h - r; gCurveStart = 8; }
  else if (i == 7) { gCurveCx = r; gCurveCy = r; gCurveStart = 16; }
}

function filletVerticalEdges(solid: usize, w: f64, h: f64, depth: f64, radius: f64): bool {
  if (radius == 0.0) return true;
  const holes: u32 = load<u32>(solid + S_HOLE_COUNT);
  store<u32>(SCR_BV_OFF, 0);
  store<u32>(SCR_TV_OFF, 4);
  for (let i: u32 = 1; i < 8; i++) {
    profilePoint(i, w, h, radius);
    if ((i & 1) == 0) {
      store<u32>(SCR_BV_OFF + (<usize>i) * 4, i >>> 1);
      store<u32>(SCR_TV_OFF + (<usize>i) * 4, 4 + (i >>> 1));
    } else {
      store<u32>(SCR_BV_OFF + (<usize>i) * 4, addVertex(solid, gProfX, gProfY, 0.0));
      store<u32>(SCR_TV_OFF + (<usize>i) * 4, addVertex(solid, gProfX, gProfY, depth));
    }
  }
  for (let i: u32 = 0; i < 8; i += 2) {
    profilePoint(i, w, h, radius);
    const bv: usize = vertPtr(solid, load<u32>(SCR_BV_OFF + (<usize>i) * 4));
    store<f64>(bv, gProfX);
    store<f64>(bv + 8, gProfY);
    store<f64>(bv + 16, 0.0);
    const tv: usize = vertPtr(solid, load<u32>(SCR_TV_OFF + (<usize>i) * 4));
    store<f64>(tv, gProfX);
    store<f64>(tv + 8, gProfY);
    store<f64>(tv + 16, depth);
  }
  for (let i: u32 = 0; i < 8; i++) {
    const next: u32 = (i + 1) & 7;
    profileCurve(i, w, h, radius);
    const curve: u32 = (i & 1) != 0 ? CURVE_CIRCLE : CURVE_LINE;
    const bvi: u32 = load<u32>(SCR_BV_OFF + (<usize>i) * 4);
    const bvn: u32 = load<u32>(SCR_BV_OFF + (<usize>next) * 4);
    const tvi: u32 = load<u32>(SCR_TV_OFF + (<usize>i) * 4);
    const tvn: u32 = load<u32>(SCR_TV_OFF + (<usize>next) * 4);
    if ((i & 1) == 0) {
      const be: u32 = i >>> 1;
      const te: u32 = 4 + (i >>> 1);
      const ve: u32 = 8 + (i >>> 1);
      const sd: u32 = 2 + (i >>> 1);
      store<u32>(SCR_BE_OFF + (<usize>i) * 4, be);
      store<u32>(SCR_TE_OFF + (<usize>i) * 4, te);
      store<u32>(SCR_VE_OFF + (<usize>i) * 4, ve);
      store<u32>(SCR_SD_OFF + (<usize>i) * 4, sd);
      configureEdge(solid, be, curve, bvi, bvn, gCurveCx, gCurveCy, radius, gCurveStart, curve == CURVE_CIRCLE ? 8 : 0);
      configureEdge(solid, te, curve, tvi, tvn, gCurveCx, gCurveCy, radius, gCurveStart, curve == CURVE_CIRCLE ? 8 : 0);
      configureEdge(solid, ve, CURVE_LINE, bvi, tvi, 0.0, 0.0, 0.0, 0, 0);
      store<u32>(facePtr(solid, sd), SURFACE_PLANE);
    } else {
      store<u32>(
        SCR_BE_OFF + (<usize>i) * 4,
        addEdge(solid, curve, bvi, bvn, gCurveCx, gCurveCy, radius, gCurveStart, 8),
      );
      store<u32>(
        SCR_TE_OFF + (<usize>i) * 4,
        addEdge(solid, curve, tvi, tvn, gCurveCx, gCurveCy, radius, gCurveStart, 8),
      );
      store<u32>(
        SCR_VE_OFF + (<usize>i) * 4,
        addEdge(solid, CURVE_LINE, bvi, tvi, 0.0, 0.0, 0.0, 0, 0),
      );
      store<u32>(
        SCR_SD_OFF + (<usize>i) * 4,
        addFace(solid, SURFACE_CYLINDER, gCurveCx, gCurveCy, radius),
      );
      store<u64>(solid + S_FEATURE_NODES, load<u64>(solid + S_FEATURE_NODES) + 1);
      store<u64>(solid + S_FILLET_EDGES, load<u64>(solid + S_FILLET_EDGES) + 1);
    }
  }
  if (
    load<u32>(solid + S_VERTEX_COUNT) != 16 + 2 * holes ||
    load<u32>(solid + S_EDGE_COUNT) != 24 + 3 * holes ||
    load<u32>(solid + S_FACE_COUNT) != 10 + holes
  ) {
    return false;
  }
  resetIncidence(solid);
  for (let i: u32 = 0; i < 8; i++) {
    store<u32>(SCR_EDGE_IDS_OFF + (<usize>i) * 4, load<u32>(SCR_BE_OFF + (<usize>(7 - i)) * 4));
    store<i32>(SCR_ORIENT_OFF + (<usize>i) * 4, -1);
  }
  addLoop(solid, 0, SCR_EDGE_IDS_OFF, SCR_ORIENT_OFF, 8);
  for (let i: u32 = 0; i < 8; i++) {
    store<i32>(SCR_ORIENT_OFF + (<usize>i) * 4, 1);
  }
  addLoop(solid, 1, SCR_TE_OFF, SCR_ORIENT_OFF, 8);
  for (let i: u32 = 0; i < 8; i++) {
    store<u32>(SCR_EDGE_IDS_OFF + 0, load<u32>(SCR_BE_OFF + (<usize>i) * 4));
    store<u32>(SCR_EDGE_IDS_OFF + 4, load<u32>(SCR_VE_OFF + (<usize>((i + 1) & 7)) * 4));
    store<u32>(SCR_EDGE_IDS_OFF + 8, load<u32>(SCR_TE_OFF + (<usize>i) * 4));
    store<u32>(SCR_EDGE_IDS_OFF + 12, load<u32>(SCR_VE_OFF + (<usize>i) * 4));
    store<i32>(SCR_ORIENT_OFF + 0, 1);
    store<i32>(SCR_ORIENT_OFF + 4, 1);
    store<i32>(SCR_ORIENT_OFF + 8, -1);
    store<i32>(SCR_ORIENT_OFF + 12, -1);
    addLoop(solid, load<u32>(SCR_SD_OFF + (<usize>i) * 4), SCR_EDGE_IDS_OFF, SCR_ORIENT_OFF, 4);
  }
  for (let hole: u32 = 0; hole < holes; hole++) {
    const wall: u32 = 6 + hole;
    const edge: u32 = 12 + hole * 3;
    store<u32>(SCR_EDGE_IDS_OFF, edge);
    store<i32>(SCR_ORIENT_OFF, 1);
    addLoop(solid, 0, SCR_EDGE_IDS_OFF, SCR_ORIENT_OFF, 1);

    store<u32>(SCR_EDGE_IDS_OFF, edge + 1);
    store<i32>(SCR_ORIENT_OFF, -1);
    addLoop(solid, 1, SCR_EDGE_IDS_OFF, SCR_ORIENT_OFF, 1);

    store<u32>(SCR_EDGE_IDS_OFF + 0, edge);
    store<u32>(SCR_EDGE_IDS_OFF + 4, edge + 2);
    store<u32>(SCR_EDGE_IDS_OFF + 8, edge + 1);
    store<u32>(SCR_EDGE_IDS_OFF + 12, edge + 2);
    store<i32>(SCR_ORIENT_OFF + 0, -1);
    store<i32>(SCR_ORIENT_OFF + 4, 1);
    store<i32>(SCR_ORIENT_OFF + 8, 1);
    store<i32>(SCR_ORIENT_OFF + 12, -1);
    addLoop(solid, wall, SCR_EDGE_IDS_OFF, SCR_ORIENT_OFF, 4);
  }
  return validateBrep(solid);
}

function constructFaceLoopsFromBrep(solid: usize, face: u32): u32 {
  const fp: usize = facePtr(solid, face);
  const flc: u32 = load<u32>(fp + 16);
  if (flc > MAX_LOOPS) return 0;
  for (let li: u32 = 0; li < flc; li++) {
    const loopId: u32 = load<u32>(fp + 4 + (<usize>li) * 4);
    const lp: usize = loopPtr(solid, loopId);
    const lcc: u32 = load<u32>(lp + 4);
    let cursor: u32 = 0;
    for (let ci: u32 = 0; ci < lcc; ci++) {
      const cp: usize = coedgePtr(solid, load<u32>(lp + 8 + (<usize>ci) * 4));
      const ep: usize = edgePtr(solid, load<u32>(cp + 0));
      const orient: i32 = load<i32>(cp + 20);
      const curve: u32 = load<u32>(ep + 0);
      if (curve == CURVE_LINE) {
        const vertex: u32 = orient > 0 ? load<u32>(ep + 4) : load<u32>(ep + 8);
        const vp: usize = vertPtr(solid, vertex);
        const pt: usize = loopPointPtr(li, cursor++);
        store<f64>(pt, load<f64>(vp));
        store<f64>(pt + 8, load<f64>(vp + 8));
      } else if (orient > 0) {
        const startIdx: u32 = load<u32>(ep + 12);
        const steps: u32 = load<u32>(ep + 16);
        const cx: f64 = load<f64>(ep + 32);
        const cy: f64 = load<f64>(ep + 40);
        const rad: f64 = load<f64>(ep + 48);
        for (let step: u32 = 0; step < steps; step++) {
          const q: u32 = (startIdx + step) & 31;
          const pt: usize = loopPointPtr(li, cursor++);
          store<f64>(pt, cx + rad * uxAt(q));
          store<f64>(pt + 8, cy + rad * uyAt(q));
        }
      } else {
        const startIdx: u32 = load<u32>(ep + 12);
        const steps: u32 = load<u32>(ep + 16);
        const cx: f64 = load<f64>(ep + 32);
        const cy: f64 = load<f64>(ep + 40);
        const rad: f64 = load<f64>(ep + 48);
        for (let step: u32 = steps; step > 0; step--) {
          const q: u32 = (startIdx + step) & 31;
          const pt: usize = loopPointPtr(li, cursor++);
          store<f64>(pt, cx + rad * uxAt(q));
          store<f64>(pt + 8, cy + rad * uyAt(q));
        }
      }
    }
    store<u32>(LOOP_LENGTHS_OFF + (<usize>li) * 4, cursor);
  }
  return flc;
}

@inline
function xAtCoords(ax: f64, ay: f64, bx: f64, by: f64, y: f64): f64 {
  if (ay == by) return ax < bx ? ax : bx;
  return ax + (bx - ax) * ((y - ay) / (by - ay));
}

@inline
function xAtSeg(segIdx: u32, y: f64): f64 {
  const sp: usize = segPtr(segIdx);
  return xAtCoords(load<f64>(sp), load<f64>(sp + 8), load<f64>(sp + 16), load<f64>(sp + 24), y);
}

function addTriangle(
  ax: f64, ay: f64, az: f64,
  bx: f64, by: f64, bz: f64,
  cx: f64, cy: f64, cz: f64,
): void {
  const abx: f64 = bx - ax;
  const aby: f64 = by - ay;
  const abz: f64 = bz - az;
  const acx: f64 = cx - ax;
  const acy: f64 = cy - ay;
  const acz: f64 = cz - az;
  const nx: f64 = aby * acz - abz * acy;
  const ny: f64 = abz * acx - abx * acz;
  const nz: f64 = abx * acy - aby * acx;
  if (nx * nx + ny * ny + nz * nz <= 1e-30 || gTriCount >= MAX_TRIANGLES) return;
  const o: usize = TRIANGLE_DATA_OFF + (<usize>(gTriCount * 9)) * 8;
  store<f64>(o + 0, ax);
  store<f64>(o + 8, ay);
  store<f64>(o + 16, az);
  store<f64>(o + 24, bx);
  store<f64>(o + 32, by);
  store<f64>(o + 40, bz);
  store<f64>(o + 48, cx);
  store<f64>(o + 56, cy);
  store<f64>(o + 64, cz);
  gTriCount++;
}

function tessellateFaces(loopCount: u32, depth: f64): u32 {
  let edgeCount: u32 = 0;
  let yCount: u32 = 0;
  let xCount: u32 = 0;
  for (let l: u32 = 0; l < loopCount; l++) {
    const len: u32 = load<u32>(LOOP_LENGTHS_OFF + (<usize>l) * 4);
    for (let i: u32 = 0; i < len; i++) {
      const pa: usize = loopPointPtr(l, i);
      const pb: usize = loopPointPtr(l, (i + 1) % len);
      const ax: f64 = load<f64>(pa);
      const ay: f64 = load<f64>(pa + 8);
      const sp: usize = segPtr(edgeCount++);
      store<f64>(sp + 0, ax);
      store<f64>(sp + 8, ay);
      store<f64>(sp + 16, load<f64>(pb));
      store<f64>(sp + 24, load<f64>(pb + 8));
      store<f64>(YS_OFF + (<usize>yCount) * 8, ay);
      yCount++;
      store<f64>(XS_OFF + (<usize>xCount) * 8, ax);
      xCount++;
    }
  }

  for (let i: u32 = 1; i < yCount; i++) {
    const value: f64 = load<f64>(YS_OFF + (<usize>i) * 8);
    let j: u32 = i;
    while (j > 0 && load<f64>(YS_OFF + (<usize>(j - 1)) * 8) > value) {
      store<f64>(YS_OFF + (<usize>j) * 8, load<f64>(YS_OFF + (<usize>(j - 1)) * 8));
      j--;
    }
    store<f64>(YS_OFF + (<usize>j) * 8, value);
  }
  let unique: u32 = 0;
  for (let i: u32 = 0; i < yCount; i++) {
    const v: f64 = load<f64>(YS_OFF + (<usize>i) * 8);
    if (i == 0 || v != load<f64>(YS_OFF + (<usize>(i - 1)) * 8)) {
      store<f64>(YS_OFF + (<usize>unique) * 8, v);
      unique++;
    }
  }

  for (let i: u32 = 1; i < xCount; i++) {
    const value: f64 = load<f64>(XS_OFF + (<usize>i) * 8);
    let j: u32 = i;
    while (j > 0 && load<f64>(XS_OFF + (<usize>(j - 1)) * 8) > value) {
      store<f64>(XS_OFF + (<usize>j) * 8, load<f64>(XS_OFF + (<usize>(j - 1)) * 8));
      j--;
    }
    store<f64>(XS_OFF + (<usize>j) * 8, value);
  }
  let uniqueX: u32 = 0;
  for (let i: u32 = 0; i < xCount; i++) {
    const v: f64 = load<f64>(XS_OFF + (<usize>i) * 8);
    if (i == 0 || v != load<f64>(XS_OFF + (<usize>(i - 1)) * 8)) {
      store<f64>(XS_OFF + (<usize>uniqueX) * 8, v);
      uniqueX++;
    }
  }

  gTriCount = 0;
  for (let band: u32 = 0; band + 1 < unique; band++) {
    const y0: f64 = load<f64>(YS_OFF + (<usize>band) * 8);
    const y1: f64 = load<f64>(YS_OFF + (<usize>(band + 1)) * 8);
    if (!(y1 > y0)) continue;
    const mid: f64 = (y0 + y1) * 0.5;
    let hitCount: u32 = 0;
    for (let e: u32 = 0; e < edgeCount; e++) {
      gTests++;
      const sp: usize = segPtr(e);
      const ay: f64 = load<f64>(sp + 8);
      const by: f64 = load<f64>(sp + 24);
      if ((ay <= mid && mid < by) || (by <= mid && mid < ay)) {
        const hx: f64 = xAtSeg(e, mid);
        let j: u32 = hitCount++;
        store<u32>(HITS_EDGE_OFF + (<usize>j) * 4, e);
        store<f64>(HITS_X_OFF + (<usize>j) * 8, hx);
        while (j > 0) {
          gComparisons++;
          const prevX: f64 = load<f64>(HITS_X_OFF + (<usize>(j - 1)) * 8);
          if (prevX <= hx) break;
          store<u32>(HITS_EDGE_OFF + (<usize>j) * 4, load<u32>(HITS_EDGE_OFF + (<usize>(j - 1)) * 4));
          store<f64>(HITS_X_OFF + (<usize>j) * 8, prevX);
          j--;
        }
        store<u32>(HITS_EDGE_OFF + (<usize>j) * 4, e);
        store<f64>(HITS_X_OFF + (<usize>j) * 8, hx);
      }
    }
    if ((hitCount & 1) != 0) return 0;
    gBands++;
    for (let i: u32 = 0; i < hitCount; i += 2) {
      const lEdge: u32 = load<u32>(HITS_EDGE_OFF + (<usize>i) * 4);
      const rEdge: u32 = load<u32>(HITS_EDGE_OFF + (<usize>(i + 1)) * 4);
      const l0: f64 = xAtSeg(lEdge, y0);
      const l1: f64 = xAtSeg(lEdge, y1);
      const r0: f64 = xAtSeg(rEdge, y0);
      const r1: f64 = xAtSeg(rEdge, y1);

      let bottomCount: u32 = 0;
      store<f64>(BOTTOM_CUTS_OFF + (<usize>bottomCount) * 8, l0);
      bottomCount++;
      for (let q: u32 = 0; q < uniqueX; q++) {
        const xv: f64 = load<f64>(XS_OFF + (<usize>q) * 8);
        if (xv > l0 && xv < r0) {
          store<f64>(BOTTOM_CUTS_OFF + (<usize>bottomCount) * 8, xv);
          bottomCount++;
        }
      }
      if (r0 != l0) {
        store<f64>(BOTTOM_CUTS_OFF + (<usize>bottomCount) * 8, r0);
        bottomCount++;
      }

      let topCount: u32 = 0;
      store<f64>(TOP_CUTS_OFF + (<usize>topCount) * 8, l1);
      topCount++;
      for (let q: u32 = 0; q < uniqueX; q++) {
        const xv: f64 = load<f64>(XS_OFF + (<usize>q) * 8);
        if (xv > l1 && xv < r1) {
          store<f64>(TOP_CUTS_OFF + (<usize>topCount) * 8, xv);
          topCount++;
        }
      }
      if (r1 != l1) {
        store<f64>(TOP_CUTS_OFF + (<usize>topCount) * 8, r1);
        topCount++;
      }

      let bi: u32 = 0;
      let ti: u32 = 0;
      while (bi + 1 < bottomCount || ti + 1 < topCount) {
        const bp: f64 = bi + 1 < bottomCount
          ? (load<f64>(BOTTOM_CUTS_OFF + (<usize>(bi + 1)) * 8) - l0) / (r0 - l0)
          : 1.7976931348623157e308;
        const tp: f64 = ti + 1 < topCount
          ? (load<f64>(TOP_CUTS_OFF + (<usize>(ti + 1)) * 8) - l1) / (r1 - l1)
          : 1.7976931348623157e308;
        const bc0: f64 = load<f64>(BOTTOM_CUTS_OFF + (<usize>bi) * 8);
        const tc0: f64 = load<f64>(TOP_CUTS_OFF + (<usize>ti) * 8);
        if (bp <= tp) {
          const bc1: f64 = load<f64>(BOTTOM_CUTS_OFF + (<usize>(bi + 1)) * 8);
          addTriangle(bc0, y0, depth, bc1, y0, depth, tc0, y1, depth);
          addTriangle(bc0, y0, 0.0, tc0, y1, 0.0, bc1, y0, 0.0);
          bi++;
        } else {
          const tc1: f64 = load<f64>(TOP_CUTS_OFF + (<usize>(ti + 1)) * 8);
          addTriangle(bc0, y0, depth, tc1, y1, depth, tc0, y1, depth);
          addTriangle(bc0, y0, 0.0, tc0, y1, 0.0, tc1, y1, 0.0);
          ti++;
        }
      }
    }
  }

  for (let l: u32 = 0; l < loopCount; l++) {
    const len: u32 = load<u32>(LOOP_LENGTHS_OFF + (<usize>l) * 4);
    for (let i: u32 = 0; i < len; i++) {
      const pa: usize = loopPointPtr(l, i);
      const pb: usize = loopPointPtr(l, (i + 1) % len);
      const ax: f64 = load<f64>(pa);
      const ay: f64 = load<f64>(pa + 8);
      const bx: f64 = load<f64>(pb);
      const by: f64 = load<f64>(pb + 8);
      if (ay == by) {
        let have: bool = false;
        let prior: f64 = 0.0;
        if (ax < bx) {
          for (let q: u32 = 0; q < uniqueX; q++) {
            const xv: f64 = load<f64>(XS_OFF + (<usize>q) * 8);
            if (xv >= ax && xv <= bx) {
              if (have) {
                addTriangle(prior, ay, 0.0, xv, ay, 0.0, xv, ay, depth);
                addTriangle(prior, ay, 0.0, xv, ay, depth, prior, ay, depth);
              }
              prior = xv;
              have = true;
            }
          }
        } else {
          for (let q: u32 = uniqueX; q > 0; q--) {
            const xv: f64 = load<f64>(XS_OFF + (<usize>(q - 1)) * 8);
            if (xv <= ax && xv >= bx) {
              if (have) {
                addTriangle(prior, ay, 0.0, xv, ay, 0.0, xv, ay, depth);
                addTriangle(prior, ay, 0.0, xv, ay, depth, prior, ay, depth);
              }
              prior = xv;
              have = true;
            }
          }
        }
      } else if (ay < by) {
        let have: bool = false;
        let prior: f64 = 0.0;
        for (let q: u32 = 0; q < unique; q++) {
          const yv: f64 = load<f64>(YS_OFF + (<usize>q) * 8);
          if (yv >= ay && yv <= by) {
            if (have) {
              const x0: f64 = xAtCoords(ax, ay, bx, by, prior);
              const x1: f64 = xAtCoords(ax, ay, bx, by, yv);
              addTriangle(x0, prior, 0.0, x1, yv, 0.0, x1, yv, depth);
              addTriangle(x0, prior, 0.0, x1, yv, depth, x0, prior, depth);
            }
            prior = yv;
            have = true;
          }
        }
      } else {
        let have: bool = false;
        let prior: f64 = 0.0;
        for (let q: u32 = unique; q > 0; q--) {
          const yv: f64 = load<f64>(YS_OFF + (<usize>(q - 1)) * 8);
          if (yv <= ay && yv >= by) {
            if (have) {
              const x0: f64 = xAtCoords(ax, ay, bx, by, prior);
              const x1: f64 = xAtCoords(ax, ay, bx, by, yv);
              addTriangle(x0, prior, 0.0, x1, yv, 0.0, x1, yv, depth);
              addTriangle(x0, prior, 0.0, x1, yv, depth, x0, prior, depth);
            }
            prior = yv;
            have = true;
          }
        }
      }
    }
  }
  return gTriCount;
}

export function run(): u32 {
  if (
    readU32(0) != INPUT_MAGIC ||
    readU32(4) != 1 ||
    readU32(8) > 2 ||
    readU32(12) != 8 ||
    readU32(16) != 32
  ) {
    return 0;
  }
  const holeCount: u32 = readU32(8);
  const w: f64 = readF64(24);
  const h: f64 = readF64(32);
  const depth: f64 = readF64(40);
  const fillet: f64 = readF64(48);
  const holeR: f64 = readF64(56);
  const minWH: f64 = w < h ? w : h;
  if (
    !finiteValue(w) || !finiteValue(h) || !finiteValue(depth) ||
    !finiteValue(fillet) || !finiteValue(holeR) ||
    !(w > 0.0 && h > 0.0 && depth > 0.0 && fillet >= 0.0 && holeR > 0.0 && fillet * 2.0 < minWH)
  ) {
    return 0;
  }
  for (let hole: u32 = 0; hole < holeCount; hole++) {
    const cx: f64 = readF64(64 + hole * 16);
    const cy: f64 = readF64(72 + hole * 16);
    if (!finiteValue(cx) || !finiteValue(cy)) return 0;
  }
  for (let a: u32 = 0; a < holeCount; a++) {
    for (let b: u32 = a + 1; b < holeCount; b++) {
      const dx: f64 = readF64(64 + a * 16) - readF64(64 + b * 16);
      const dy: f64 = readF64(72 + a * 16) - readF64(72 + b * 16);
      if (dx * dx + dy * dy <= 4.0 * holeR * holeR) return 0;
    }
  }

  makeBoxSolid(BREP_OFF, w, h, depth);
  gBooleanTests = 0;
  for (let hole: u32 = 0; hole < holeCount; hole++) {
    const cx: f64 = readF64(64 + hole * 16);
    const cy: f64 = readF64(72 + hole * 16);
    makeCylinderSolid(TOOL_OFF, cx, cy, holeR, depth);
    if (!booleanCut(BREP_OFF, TOOL_OFF, w, h, fillet)) return 0;
  }
  if (!filletVerticalEdges(BREP_OFF, w, h, depth, fillet)) return 0;
  store<u64>(BREP_OFF + S_FEATURE_NODES, load<u64>(BREP_OFF + S_FEATURE_NODES) + 1);
  if (!validateBrep(BREP_OFF) || gTopoGenus != holeCount) return 0;

  const loopCount: u32 = constructFaceLoopsFromBrep(BREP_OFF, 1);
  if (loopCount == 0) return 0;

  gBands = 0;
  gTests = 0;
  gComparisons = 0;
  const triangleCount: u32 = tessellateFaces(loopCount, depth);
  if (triangleCount == 0) return 0;

  let loopValues: u32 = 0;
  for (let l: u32 = 0; l < loopCount; l++) {
    loopValues += load<u32>(LOOP_LENGTHS_OFF + (<usize>l) * 4) * 2;
  }
  const outputBytes: u32 = HEADER_BYTES + loopValues * 8 + triangleCount * 72;
  if (outputBytes > OUTPUT_CAPACITY) return 0;

  for (let i: u32 = 0; i < HEADER_BYTES; i++) {
    store<u8>(OUTPUT_OFF + <usize>i, 0);
  }
  writeU32(0, OUTPUT_MAGIC);
  writeU32(4, 2);
  writeU32(8, load<u32>(LOOP_LENGTHS_OFF));
  writeU32(12, holeCount);
  writeU32(16, 32);
  writeU32(20, triangleCount);
  writeU32(24, load<u32>(BREP_OFF + S_FACE_COUNT));
  writeU32(28, load<u32>(BREP_OFF + S_EDGE_COUNT));
  writeU32(32, load<u32>(BREP_OFF + S_VERTEX_COUNT));
  writeU32(36, gTopoGenus);
  writeU32(40, load<u32>(BREP_OFF + S_COEDGE_COUNT));
  writeU32(44, load<u32>(BREP_OFF + S_LOOP_COUNT));
  writeI32(48, gTopoEuler);
  writeU32(52, gTopoComponents);
  writeU32(56, gTopoShells);
  writeU32(60, 0);

  writeU64(64 + 0 * 8, load<u64>(BREP_OFF + S_FEATURE_NODES));
  writeU64(64 + 1 * 8, load<u64>(BREP_OFF + S_BOX_SOLIDS));
  writeU64(64 + 2 * 8, load<u64>(BREP_OFF + S_CYLINDER_SOLIDS));
  writeU64(64 + 3 * 8, load<u64>(BREP_OFF + S_BOOLEAN_CUTS));
  writeU64(64 + 4 * 8, load<u64>(BREP_OFF + S_FILLET_EDGES));
  writeU64(64 + 5 * 8, gBooleanTests);
  writeU64(64 + 6 * 8, gBands);
  writeU64(64 + 7 * 8, gTests);
  writeU64(64 + 8 * 8, gComparisons);
  writeU64(64 + 9 * 8, <u64>triangleCount);
  writeU64(64 + 10 * 8, (<u64>triangleCount) * 3);
  writeU64(64 + 11 * 8, <u64>INPUT_BYTES);
  writeU64(64 + 12 * 8, <u64>outputBytes);

  let off: u32 = HEADER_BYTES;
  for (let l: u32 = 0; l < loopCount; l++) {
    const len: u32 = load<u32>(LOOP_LENGTHS_OFF + (<usize>l) * 4);
    for (let i: u32 = 0; i < len; i++) {
      const pt: usize = loopPointPtr(l, i);
      writeF64(off, load<f64>(pt));
      off += 8;
      writeF64(off, load<f64>(pt + 8));
      off += 8;
    }
  }
  const triFloats: u32 = triangleCount * 9;
  for (let i: u32 = 0; i < triFloats; i++) {
    writeF64(off, load<f64>(TRIANGLE_DATA_OFF + (<usize>i) * 8));
    off += 8;
  }
  return outputBytes;
}
