// mesh_repair.ts — AssemblyScript multilang kernel for cad.mesh-repair.v1.
//
// Exact mirror of mesh_repair.c / benchmarks/base/cad-mesh-repair/engine.js:
// STL binary parse -> f32 quantize (x10000 round-half-away-from-zero) ->
// O(V^2) vertex welding -> degenerate/zero-area removal + orientation flip ->
// O(F^2) manifold check -> simplification weld -> O(F^2) simplified manifold +
// unique edge count -> signed volume check -> header + vertices + faces output.
//
// Zero static data segments, zero heap allocations; fixed linear-memory layout
// comfortably fits inside 1 MiB (16 pages).

const MAXF: i32 = 4096;
const MAXV: i32 = 4096;
const HEADER_WORDS: i32 = 20;

const INPUT_OFF: usize = 1024; // 120,000 bytes
const OUTPUT_OFF: usize = 122880; // 200,000 bytes
const VERTS_OFF: usize = 327680; // 4096 * 3 * 4 = 49,152 bytes
const FACES_OFF: usize = 376832; // 49,152 bytes
const SELECTED_OFF: usize = 425984; // 49,152 bytes
const SIMPVERTS_OFF: usize = 475136; // 49,152 bytes
const REMAP_OFF: usize = 524288; // 4096 * 4 = 16,384 bytes (ends 540,672)

let vcount: i32 = 0;
let fcount: i32 = 0;
let removed: i32 = 0;
let flipped: i32 = 0;
let vertex_weld_comparisons: i32 = 0;
let unique_edges: i32 = 0;
let simplification_weld_comparisons: i32 = 0;
let clean_edge_comparisons: i32 = 0;
let simplified_edge_comparisons: i32 = 0;

@inline
function getI32(base: usize, idx: i32): i32 {
  return load<i32>(base + (<usize>idx) * 4);
}

@inline
function setI32(base: usize, idx: i32, val: i32): void {
  store<i32>(base + (<usize>idx) * 4, val);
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

function addVertex(x: i32, y: i32, z: i32): i32 {
  for (let i: i32 = 0; i < vcount; i++) {
    vertex_weld_comparisons++;
    const base: usize = VERTS_OFF + (<usize>(i * 3)) * 4;
    if (
      load<i32>(base) == x &&
      load<i32>(base + 4) == y &&
      load<i32>(base + 8) == z
    ) {
      return i;
    }
  }
  if (vcount >= MAXV) return -1;
  const base: usize = VERTS_OFF + (<usize>(vcount * 3)) * 4;
  store<i32>(base, x);
  store<i32>(base + 4, y);
  store<i32>(base + 8, z);
  const id: i32 = vcount;
  vcount++;
  return id;
}

@inline
function sameEdge(a: i32, b: i32, c: i32, d: i32): bool {
  return (a == c && b == d) || (a == d && b == c);
}

export function input_ptr(): i32 {
  return <i32>INPUT_OFF;
}

export function output_ptr(): i32 {
  return <i32>OUTPUT_OFF;
}

export function run(len: i32): i32 {
  if (len < 84) return -1;
  const n: i32 = <i32>readU32(INPUT_OFF + 80);
  if (n < 1 || n > MAXF || len != 84 + n * 50) return -2;

  vcount = 0;
  fcount = 0;
  removed = 0;
  flipped = 0;
  vertex_weld_comparisons = 0;
  unique_edges = 0;
  simplification_weld_comparisons = 0;
  clean_edge_comparisons = 0;
  simplified_edge_comparisons = 0;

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
      const vid: i32 = addVertex(x, y, z);
      if (vid < 0) return -4;
      if (j == 0) id0 = vid;
      else if (j == 1) id1 = vid;
      else id2 = vid;
    }
    if (id0 == id1 || id1 == id2 || id0 == id2) {
      removed++;
      continue;
    }
    const ax: i32 = getI32(VERTS_OFF, id0 * 3);
    const ay: i32 = getI32(VERTS_OFF, id0 * 3 + 1);
    const bx: i32 = getI32(VERTS_OFF, id1 * 3);
    const by: i32 = getI32(VERTS_OFF, id1 * 3 + 1);
    const cx: i32 = getI32(VERTS_OFF, id2 * 3);
    const cy: i32 = getI32(VERTS_OFF, id2 * 3 + 1);
    const nz: i64 = (<i64>(bx - ax)) * (<i64>(cy - ay)) - (<i64>(by - ay)) * (<i64>(cx - ax));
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
    const fbase: usize = FACES_OFF + (<usize>(fcount * 3)) * 4;
    store<i32>(fbase, id0);
    store<i32>(fbase + 4, id1);
    store<i32>(fbase + 8, id2);
    fcount++;
  }

  if ((fcount & 1) != 0) return -5;

  for (let i: i32 = 0; i < fcount; i++) {
    const i3: i32 = i * 3;
    for (let e: i32 = 0; e < 3; e++) {
      const a: i32 = getI32(FACES_OFF, i3 + e);
      const b: i32 = getI32(FACES_OFF, i3 + (e == 2 ? 0 : e + 1));
      let incidence: i32 = 0;
      for (let j: i32 = 0; j < fcount; j++) {
        const j3: i32 = j * 3;
        for (let q: i32 = 0; q < 3; q++) {
          clean_edge_comparisons++;
          if (
            sameEdge(
              a,
              b,
              getI32(FACES_OFF, j3 + q),
              getI32(FACES_OFF, j3 + (q == 2 ? 0 : q + 1)),
            )
          ) {
            incidence++;
          }
        }
      }
      if (incidence > 2) return -6;
    }
  }

  let sv: i32 = 0;
  for (let i: i32 = 0; i < vcount; i++) {
    const vbase: usize = VERTS_OFF + (<usize>(i * 3)) * 4;
    let x: i32 = load<i32>(vbase);
    const vy: i32 = load<i32>(vbase + 4);
    const vz: i32 = load<i32>(vbase + 8);
    let unit: i32 = x / 10000;
    if (unit < 0) unit = -unit;
    if ((unit & 1) != 0) x -= 10000;
    let found: i32 = -1;
    for (let j: i32 = 0; j < sv; j++) {
      simplification_weld_comparisons++;
      const sbase: usize = SIMPVERTS_OFF + (<usize>(j * 3)) * 4;
      if (
        load<i32>(sbase) == x &&
        load<i32>(sbase + 4) == vy &&
        load<i32>(sbase + 8) == vz
      ) {
        found = j;
        break;
      }
    }
    if (found < 0) {
      found = sv;
      const sbase: usize = SIMPVERTS_OFF + (<usize>(sv * 3)) * 4;
      store<i32>(sbase, x);
      store<i32>(sbase + 4, vy);
      store<i32>(sbase + 8, vz);
      sv++;
    }
    setI32(REMAP_OFF, i, found);
  }

  const target: i32 = fcount / 2;
  let sc: i32 = 0;
  for (let i: i32 = 0; i < fcount; i++) {
    const i3: i32 = i * 3;
    const a: i32 = getI32(REMAP_OFF, getI32(FACES_OFF, i3));
    const b: i32 = getI32(REMAP_OFF, getI32(FACES_OFF, i3 + 1));
    const c: i32 = getI32(REMAP_OFF, getI32(FACES_OFF, i3 + 2));
    if (a != b && b != c && a != c) {
      const sbase: usize = SELECTED_OFF + (<usize>(sc * 3)) * 4;
      store<i32>(sbase, a);
      store<i32>(sbase + 4, b);
      store<i32>(sbase + 8, c);
      sc++;
    }
  }

  if (sc != target) return -7;

  unique_edges = 0;
  for (let i: i32 = 0; i < sc; i++) {
    const i3: i32 = i * 3;
    for (let e: i32 = 0; e < 3; e++) {
      const a: i32 = getI32(SELECTED_OFF, i3 + e);
      const b: i32 = getI32(SELECTED_OFF, i3 + (e == 2 ? 0 : e + 1));
      let seen: bool = false;
      let incidence: i32 = 0;
      for (let j: i32 = 0; j < sc; j++) {
        const j3: i32 = j * 3;
        for (let q: i32 = 0; q < 3; q++) {
          simplified_edge_comparisons++;
          if (
            sameEdge(
              a,
              b,
              getI32(SELECTED_OFF, j3 + q),
              getI32(SELECTED_OFF, j3 + (q == 2 ? 0 : q + 1)),
            )
          ) {
            incidence++;
            if (j < i || (j == i && q < e)) seen = true;
          }
        }
      }
      if (incidence > 2) return -8;
      if (!seen) unique_edges++;
    }
  }

  let volume6: i64 = 0;
  for (let i: i32 = 0; i < sc; i++) {
    const i3: i32 = i * 3;
    const a: i32 = getI32(SELECTED_OFF, i3);
    const b: i32 = getI32(SELECTED_OFF, i3 + 1);
    const c: i32 = getI32(SELECTED_OFF, i3 + 2);
    const ax: i64 = <i64>getI32(SIMPVERTS_OFF, a * 3);
    const ay: i64 = <i64>getI32(SIMPVERTS_OFF, a * 3 + 1);
    const az: i64 = <i64>getI32(SIMPVERTS_OFF, a * 3 + 2);
    const bx: i64 = <i64>getI32(SIMPVERTS_OFF, b * 3);
    const by: i64 = <i64>getI32(SIMPVERTS_OFF, b * 3 + 1);
    const bz: i64 = <i64>getI32(SIMPVERTS_OFF, b * 3 + 2);
    const cx: i64 = <i64>getI32(SIMPVERTS_OFF, c * 3);
    const cy: i64 = <i64>getI32(SIMPVERTS_OFF, c * 3 + 1);
    const cz: i64 = <i64>getI32(SIMPVERTS_OFF, c * 3 + 2);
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
  const sv3: i32 = sv * 3;
  for (let i: i32 = 0; i < sv3; i++) {
    store<i32>(OUTPUT_OFF + <usize>off, getI32(SIMPVERTS_OFF, i));
    off += 4;
  }
  const sc3: i32 = sc * 3;
  for (let i: i32 = 0; i < sc3; i++) {
    store<i32>(OUTPUT_OFF + <usize>off, getI32(SELECTED_OFF, i));
    off += 4;
  }
  return off;
}
