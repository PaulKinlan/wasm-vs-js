// mesh_repair_gc.ts — AssemblyScript (--runtime incremental) managed-GC kernel
// for cad.mesh-repair.v1.
//
// Same ABI and bit-identical oracle (FNV-1a 0x5e7613ec across all 4,775 Int32
// output words) as mesh_repair.ts / mesh_repair.c, using managed heap geometry
// objects:
//   - Allocates `Vertex3i` (~1,089 welded + ~561 simplified) and `Face3i`
//     (2,048 clean + 1,024 simplified) class instances inside managed `Array`s
//     plus a managed `Int32Array` vertex remap table on AssemblyScript's
//     TLSF/ITCMS incremental GC heap (~4,722 geometry object allocations/run).
//   - Runs the identical quantize, O(V^2) weld, degenerate/zero-area removal,
//     orientation flip, O(F^2) clean manifold check, simplification weld, O(F^2)
//     simplified manifold/unique-edge scan, and signed-volume invariant check.
//   - Serializes the output header + vertices + faces to OUTPUT_OFF, pops local
//     roots, and calls `__collect()`.
//
// Memory layout contract (compiled with --memoryBase 393216 --initialMemory 32):
//   - [1024 .. 121024):   INPUT_OFF (adapter writes 105,684-byte STL fixture)
//   - [122880 .. 322880): OUTPUT_OFF (kernel writes 19,100-byte repaired mesh)
//   - [393216 .. ):       AS static data + shadow stack + TLSF/ITCMS GC heap
//   - 32 pages = 2 MiB (~1.6 MiB clean GC heap, zero memory.grow()).

const MAXF: i32 = 4096;
const MAXV: i32 = 4096;
const HEADER_WORDS: i32 = 20;

const INPUT_OFF: usize = 1024;
const OUTPUT_OFF: usize = 122880;

class Vertex3i {
  x: i32;
  y: i32;
  z: i32;

  constructor(x: i32, y: i32, z: i32) {
    this.x = x;
    this.y = y;
    this.z = z;
  }
}

class Face3i {
  a: i32;
  b: i32;
  c: i32;

  constructor(a: i32, b: i32, c: i32) {
    this.a = a;
    this.b = b;
    this.c = c;
  }
}

@inline
function readU32(ptr: usize): u32 {
  return (<u32>load<u8>(ptr)) |
    ((<u32>load<u8>(ptr + 1)) << 8) |
    ((<u32>load<u8>(ptr + 2)) << 16) |
    ((<u32>load<u8>(ptr + 3)) << 24);
}

@inline
function readF32(ptr: usize): f32 {
  return reinterpret<f32>(readU32(ptr));
}

@inline
function quant(x: f32): i32 {
  if (x != x || x > <f32>100000.0 || x < <f32>-100000.0) return 0x7fffffff;
  const product: f32 = x * <f32>10000.0;
  const adjusted: f32 = product + (product < <f32>0.0 ? <f32>-0.5 : <f32>0.5);
  return <i32>adjusted;
}

@inline
function sameEdge(a: i32, b: i32, c: i32, d: i32): bool {
  return (a == c && b == d) || (a == d && b == c);
}

@inline
function faceVert(f: Face3i, idx: i32): i32 {
  return idx == 0 ? f.a : (idx == 1 ? f.b : f.c);
}

export function input_ptr(): i32 {
  return <i32>INPUT_OFF;
}

export function output_ptr(): i32 {
  return <i32>OUTPUT_OFF;
}

function runImpl(len: i32): i32 {
  if (len < 84) return -1;
  const n: i32 = <i32>readU32(INPUT_OFF + 80);
  if (n < 1 || n > MAXF || len != 84 + n * 50) return -2;

  const vertices = new Array<Vertex3i>();
  const faces = new Array<Face3i>();

  let removed: i32 = 0;
  let flipped: i32 = 0;
  let vertex_weld_comparisons: i32 = 0;

  for (let f: i32 = 0; f < n; f++) {
    const p: usize = INPUT_OFF + <usize>(84 + f * 50 + 12);
    let id0: i32 = 0;
    let id1: i32 = 0;
    let id2: i32 = 0;
    for (let j: i32 = 0; j < 3; j++) {
      const vp: usize = p + (<usize>j) * 12;
      const x: i32 = quant(readF32(vp));
      const y: i32 = quant(readF32(vp + 4));
      const z: i32 = quant(readF32(vp + 8));
      if (x == 0x7fffffff || y == 0x7fffffff || z == 0x7fffffff) return -3;

      const vc = vertices.length;
      let vid: i32 = -1;
      for (let i: i32 = 0; i < vc; i++) {
        vertex_weld_comparisons++;
        const v = unchecked(vertices[i]);
        if (v.x == x && v.y == y && v.z == z) {
          vid = i;
          break;
        }
      }
      if (vid < 0) {
        if (vc >= MAXV) return -4;
        vid = vc;
        vertices.push(new Vertex3i(x, y, z));
      }
      if (j == 0) id0 = vid;
      else if (j == 1) id1 = vid;
      else id2 = vid;
    }
    if (id0 == id1 || id1 == id2 || id0 == id2) {
      removed++;
      continue;
    }
    const va = unchecked(vertices[id0]);
    const vb = unchecked(vertices[id1]);
    const vc = unchecked(vertices[id2]);
    const nz: i64 = (<i64>(vb.x - va.x)) * (<i64>(vc.y - va.y)) -
      (<i64>(vb.y - va.y)) * (<i64>(vc.x - va.x));
    if (nz == 0) {
      removed++;
      continue;
    }
    if (nz < 0) {
      const t: i32 = id1;
      id1 = id2;
      id2 = t;
      flipped++;
    }
    faces.push(new Face3i(id0, id1, id2));
  }

  const vcount: i32 = vertices.length;
  const fcount: i32 = faces.length;
  if ((fcount & 1) != 0) return -5;

  let clean_edge_comparisons: i32 = 0;
  for (let i: i32 = 0; i < fcount; i++) {
    const fi = unchecked(faces[i]);
    for (let e: i32 = 0; e < 3; e++) {
      const a: i32 = faceVert(fi, e);
      const b: i32 = faceVert(fi, e == 2 ? 0 : e + 1);
      let incidence: i32 = 0;
      for (let j: i32 = 0; j < fcount; j++) {
        const fj = unchecked(faces[j]);
        const ja = fj.a;
        const jb = fj.b;
        const jc = fj.c;
        clean_edge_comparisons += 3;
        if (sameEdge(a, b, ja, jb)) incidence++;
        if (sameEdge(a, b, jb, jc)) incidence++;
        if (sameEdge(a, b, jc, ja)) incidence++;
      }
      if (incidence > 2) return -6;
    }
  }

  const simplifiedVertices = new Array<Vertex3i>();
  const remap = new Int32Array(vcount);
  let simplification_weld_comparisons: i32 = 0;

  for (let i: i32 = 0; i < vcount; i++) {
    const v = unchecked(vertices[i]);
    let x: i32 = v.x;
    const vy: i32 = v.y;
    const vz: i32 = v.z;
    let unit: i32 = x / 10000;
    if (unit < 0) unit = -unit;
    if ((unit & 1) != 0) x -= 10000;
    const svLen = simplifiedVertices.length;
    let found: i32 = -1;
    for (let j: i32 = 0; j < svLen; j++) {
      simplification_weld_comparisons++;
      const s = unchecked(simplifiedVertices[j]);
      if (s.x == x && s.y == vy && s.z == vz) {
        found = j;
        break;
      }
    }
    if (found < 0) {
      found = svLen;
      simplifiedVertices.push(new Vertex3i(x, vy, vz));
    }
    unchecked(remap[i] = found);
  }

  const sv: i32 = simplifiedVertices.length;
  const target: i32 = fcount / 2;
  const selected = new Array<Face3i>();
  for (let i: i32 = 0; i < fcount; i++) {
    const fi = unchecked(faces[i]);
    const a: i32 = unchecked(remap[fi.a]);
    const b: i32 = unchecked(remap[fi.b]);
    const c: i32 = unchecked(remap[fi.c]);
    if (a != b && b != c && a != c) {
      selected.push(new Face3i(a, b, c));
    }
  }

  const sc: i32 = selected.length;
  if (sc != target) return -7;

  let unique_edges: i32 = 0;
  let simplified_edge_comparisons: i32 = 0;
  for (let i: i32 = 0; i < sc; i++) {
    const fi = unchecked(selected[i]);
    for (let e: i32 = 0; e < 3; e++) {
      const a: i32 = faceVert(fi, e);
      const b: i32 = faceVert(fi, e == 2 ? 0 : e + 1);
      let seen: bool = false;
      let incidence: i32 = 0;
      for (let j: i32 = 0; j < sc; j++) {
        const fj = unchecked(selected[j]);
        const ja = fj.a;
        const jb = fj.b;
        const jc = fj.c;
        simplified_edge_comparisons += 3;
        if (sameEdge(a, b, ja, jb)) {
          incidence++;
          if (j < i || (j == i && 0 < e)) seen = true;
        }
        if (sameEdge(a, b, jb, jc)) {
          incidence++;
          if (j < i || (j == i && 1 < e)) seen = true;
        }
        if (sameEdge(a, b, jc, ja)) {
          incidence++;
          if (j < i || (j == i && 2 < e)) seen = true;
        }
      }
      if (incidence > 2) return -8;
      if (!seen) unique_edges++;
    }
  }

  let volume6: i64 = 0;
  for (let i: i32 = 0; i < sc; i++) {
    const f = unchecked(selected[i]);
    const va = unchecked(simplifiedVertices[f.a]);
    const vb = unchecked(simplifiedVertices[f.b]);
    const vc = unchecked(simplifiedVertices[f.c]);
    const ax: i64 = <i64>va.x, ay: i64 = <i64>va.y, az: i64 = <i64>va.z;
    const bx: i64 = <i64>vb.x, by: i64 = <i64>vb.y, bz: i64 = <i64>vb.z;
    const cx: i64 = <i64>vc.x, cy: i64 = <i64>vc.y, cz: i64 = <i64>vc.z;
    volume6 += ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);
  }
  if (volume6 != 0) return -9;

  store<i32>(OUTPUT_OFF + 0, 0x4d455348);
  store<i32>(OUTPUT_OFF + 4, 2);
  store<i32>(OUTPUT_OFF + 8, n);
  store<i32>(OUTPUT_OFF + 12, vcount);
  store<i32>(OUTPUT_OFF + 16, fcount);
  store<i32>(OUTPUT_OFF + 20, target);
  store<i32>(OUTPUT_OFF + 24, removed);
  store<i32>(OUTPUT_OFF + 28, flipped);
  store<i32>(OUTPUT_OFF + 32, n * 3);
  store<i32>(OUTPUT_OFF + 36, unique_edges);
  store<i32>(OUTPUT_OFF + 40, sc);
  store<i32>(OUTPUT_OFF + 44, sv);
  store<i32>(OUTPUT_OFF + 48, <i32>volume6);
  store<i32>(OUTPUT_OFF + 52, sc);
  store<i32>(OUTPUT_OFF + 56, vertex_weld_comparisons);
  store<i32>(OUTPUT_OFF + 60, simplification_weld_comparisons);
  store<i32>(OUTPUT_OFF + 64, clean_edge_comparisons);
  store<i32>(OUTPUT_OFF + 68, simplified_edge_comparisons);
  store<i32>(OUTPUT_OFF + 72, 0);
  store<i32>(OUTPUT_OFF + 76, HEADER_WORDS);

  let off: i32 = HEADER_WORDS * 4;
  for (let i: i32 = 0; i < sv; i++) {
    const v = unchecked(simplifiedVertices[i]);
    store<i32>(OUTPUT_OFF + <usize>off, v.x);
    store<i32>(OUTPUT_OFF + <usize>(off + 4), v.y);
    store<i32>(OUTPUT_OFF + <usize>(off + 8), v.z);
    off += 12;
  }
  for (let i: i32 = 0; i < sc; i++) {
    const f = unchecked(selected[i]);
    store<i32>(OUTPUT_OFF + <usize>off, f.a);
    store<i32>(OUTPUT_OFF + <usize>(off + 4), f.b);
    store<i32>(OUTPUT_OFF + <usize>(off + 8), f.c);
    off += 12;
  }
  return off;
}

export function run(len: i32): i32 {
  const bytes = runImpl(len);
  __collect();
  return bytes;
}
