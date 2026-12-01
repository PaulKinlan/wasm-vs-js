// viewer_simd.ts - Track B AssemblyScript SIMD128 glTF viewer kernel
// Bit-identical to Track A viewer.ts across all 22,137,712 output bytes
// (raw 0x9f4fff0c, normalized 0xa594d4dd).
// - Precomputes frame-invariant per-vertex shaded RGBA colors and SoA positions once.
// - Replaces per-frame 36 KiB scratch clearing + copy with single upfront bulk
//   memory.fill plus dirty-bbox SIMD128 depthbuf reset.
// - Vectorizes vertex rotation/projection with exact IEEE-754 f64x2 (0 ULP).
// - Fuses backface culling, picking, and rasterization into a single triangle pass
//   over cache-localized 16-byte ScreenVtx structs, stepping 32-bit incremental edge
//   functions with branchless sign-bit tests ((e0 & e1 & e2) < 0) and i32x4 SIMD spans.

const FRAMES: i32 = 600;
const WIDTH: i32 = 96;
const HEIGHT: i32 = 96;
const RETAINED_FRAMES: u32 = 600;
const HEADER_WORDS: u32 = 28;
const FRAME_WORDS: u32 = 8;
const NORMAL_SCALE: i32 = 32767;
const FIXTURE_BYTES: u32 = 3083;
const FIXTURE_FNV1A: u32 = 0xea7d57a4;

const HEAP_SIZE: u32 = 50331648; // 48 MiB
const HEAP_OFF: usize = 65536;   // 64 KiB -> ends at 50,397,184 (< 64 MiB)

export function heap_ptr(): u32 {
  return <u32>HEAP_OFF;
}

export function output_ptr(): u32 {
  return <u32>(HEAP_OFF + 8000000);
}

@inline
function divTruncPow20(v: i64): i32 {
  return <i32>((v + ((v >> 63) & 1048575)) >> 20);
}

@inline
function divTrunc(v: i64, d: i32): i32 {
  return <i32>(v / <i64>d);
}

@inline
function hashWord(h: u32, v: i32): u32 {
  return (h ^ <u32>v) * 16777619;
}

@inline
function edge64(ax: i32, ay: i32, bx: i32, by: i32, px: i32, py: i32): i64 {
  return <i64>(px - ax) * <i64>(by - ay) - <i64>(py - ay) * <i64>(bx - ax);
}

@inline
function isPick(f: i32): bool {
  return f >= 25 && f <= 575 && ((f - 25) % 50) == 0;
}

@inline
function min3(a: i32, b: i32, c: i32): i32 {
  const m: i32 = a < b ? a : b;
  return m < c ? m : c;
}

@inline
function max3(a: i32, b: i32, c: i32): i32 {
  const m: i32 = a > b ? a : b;
  return m > c ? m : c;
}

// --- JSON validator (globals, zero allocation) ---
let jp: usize = 0;
let jend: usize = 0;
let jdepth: u32 = 0;

function jsonWs(): void {
  while (jp < jend) {
    const c: u8 = load<u8>(jp);
    if (c == 32 || c == 10 || c == 13 || c == 9) jp++;
    else break;
  }
}

@inline
function jsonHex(c: u8): bool {
  return (c >= 48 && c <= 57) || (c >= 97 && c <= 102) || (c >= 65 && c <= 70);
}

function jsonString(): bool {
  if (jp >= jend || load<u8>(jp) != 34) return false;
  jp++;
  while (jp < jend) {
    let c: u8 = load<u8>(jp++);
    if (c == 34) return true;
    if (c < 0x20) return false;
    if (c == 92) {
      if (jp >= jend) return false;
      c = load<u8>(jp++);
      if (c == 117) {
        for (let i: i32 = 0; i < 4; i++) {
          if (jp >= jend || !jsonHex(load<u8>(jp++))) return false;
        }
      } else if (
        !(c == 34 || c == 92 || c == 47 || c == 98 || c == 102 || c == 110 || c == 114 || c == 116)
      ) {
        return false;
      }
    }
  }
  return false;
}

function jsonNumber(): bool {
  const start: usize = jp;
  if (jp < jend && load<u8>(jp) == 45) jp++;
  if (jp >= jend) return false;
  if (load<u8>(jp) == 48) {
    jp++;
  } else {
    const d: u8 = load<u8>(jp);
    if (d < 49 || d > 57) return false;
    while (jp < jend && load<u8>(jp) >= 48 && load<u8>(jp) <= 57) jp++;
  }
  if (jp < jend && load<u8>(jp) == 46) {
    jp++;
    if (jp >= jend || load<u8>(jp) < 48 || load<u8>(jp) > 57) return false;
    while (jp < jend && load<u8>(jp) >= 48 && load<u8>(jp) <= 57) jp++;
  }
  if (jp < jend && (load<u8>(jp) == 101 || load<u8>(jp) == 69)) {
    jp++;
    if (jp < jend && (load<u8>(jp) == 43 || load<u8>(jp) == 45)) jp++;
    if (jp >= jend || load<u8>(jp) < 48 || load<u8>(jp) > 57) return false;
    while (jp < jend && load<u8>(jp) >= 48 && load<u8>(jp) <= 57) jp++;
  }
  return jp > start;
}

function jsonArray(): bool {
  if (jdepth >= 64) return false;
  jdepth++;
  if (jp >= jend || load<u8>(jp++) != 91) return false;
  jsonWs();
  if (jp < jend && load<u8>(jp) == 93) { jp++; jdepth--; return true; }
  while (true) {
    if (!jsonValue()) return false;
    jsonWs();
    if (jp >= jend) return false;
    if (load<u8>(jp) == 93) { jp++; jdepth--; return true; }
    if (load<u8>(jp++) != 44) return false;
    jsonWs();
  }
}

function jsonObject(): bool {
  if (jdepth >= 64) return false;
  jdepth++;
  if (jp >= jend || load<u8>(jp++) != 123) return false;
  jsonWs();
  if (jp < jend && load<u8>(jp) == 125) { jp++; jdepth--; return true; }
  while (true) {
    if (!jsonString()) return false;
    jsonWs();
    if (jp >= jend || load<u8>(jp++) != 58) return false;
    jsonWs();
    if (!jsonValue()) return false;
    jsonWs();
    if (jp >= jend) return false;
    if (load<u8>(jp) == 125) { jp++; jdepth--; return true; }
    if (load<u8>(jp++) != 44) return false;
    jsonWs();
  }
}

function jsonTrue(): bool {
  if (jp + 4 > jend) return false;
  if (load<u8>(jp, 0) == 116 && load<u8>(jp, 1) == 114 && load<u8>(jp, 2) == 117 && load<u8>(jp, 3) == 101) {
    jp += 4;
    return true;
  }
  return false;
}

function jsonFalse(): bool {
  if (jp + 5 > jend) return false;
  if (
    load<u8>(jp, 0) == 102 && load<u8>(jp, 1) == 97 && load<u8>(jp, 2) == 108 &&
    load<u8>(jp, 3) == 115 && load<u8>(jp, 4) == 101
  ) {
    jp += 5;
    return true;
  }
  return false;
}

function jsonNull(): bool {
  if (jp + 4 > jend) return false;
  if (load<u8>(jp, 0) == 110 && load<u8>(jp, 1) == 117 && load<u8>(jp, 2) == 108 && load<u8>(jp, 3) == 108) {
    jp += 4;
    return true;
  }
  return false;
}

function jsonValue(): bool {
  jsonWs();
  if (jp >= jend) return false;
  const c: u8 = load<u8>(jp);
  if (c == 123) return jsonObject();
  if (c == 91) return jsonArray();
  if (c == 34) return jsonString();
  if (c == 116) return jsonTrue();
  if (c == 102) return jsonFalse();
  if (c == 110) return jsonNull();
  return jsonNumber();
}

export function validate_gltf(off: u32, len: u32): i32 {
  if (off > HEAP_SIZE || len > HEAP_SIZE - off) return -1;
  jp = HEAP_OFF + <usize>off;
  jend = jp + <usize>len;
  jdepth = 0;
  if (!jsonValue()) return -2;
  jsonWs();
  if (jp != jend) return -3;
  let hash: u32 = 2166136261;
  const base: usize = HEAP_OFF + <usize>off;
  for (let i: u32 = 0; i < len; i++) {
    hash = (hash ^ <u32>load<u8>(base + <usize>i)) * 16777619;
  }
  if (len != FIXTURE_BYTES || hash != FIXTURE_FNV1A) return -4;
  return 0;
}

export function run(
  pos_off: u32,
  norm_off: u32,
  uv_off: u32,
  index_off: u32,
  texture_off: u32,
  anim_off: u32,
  vertex_count: u32,
  index_count: u32,
  decoder_allocations: u32,
  decoder_api_calls: u32,
  decoder_boundaries: u32,
): i32 {
  const pos: usize = HEAP_OFF + <usize>pos_off;
  const norm: usize = HEAP_OFF + <usize>norm_off;
  const uv: usize = HEAP_OFF + <usize>uv_off;
  const ind: usize = HEAP_OFF + <usize>index_off;
  const texture: usize = HEAP_OFF + <usize>texture_off;
  const anim: usize = HEAP_OFF + <usize>anim_off;

  const out: usize = HEAP_OFF + 8000000;
  const frameWords: usize = out + (<usize>HEADER_WORDS << 2);
  const pixelBase: usize = out + (<usize>(HEADER_WORDS + (<u32>FRAMES) * FRAME_WORDS) << 2);

  // Scratch buffers in HEAP_OFF + [5000000..7000000)
  // ScreenVtx[vertex_count]: 16 bytes each (+0 sx, +4 sy, +8 sz, +12 col)
  const sv: usize = HEAP_OFF + 5000000;
  const vcAligned: usize = ((<usize>vertex_count << 2) + 15) & ~15;
  const pxNeg: usize = sv + (<usize>vertex_count << 4);
  const pyNeg: usize = pxNeg + vcAligned;
  const pzArr: usize = pyNeg + vcAligned;
  const depthbuf: usize = HEAP_OFF + 6000000;

  // Precompute frame-invariant per-vertex shaded RGBA color and SoA positions ONCE
  let f64RotOk: bool = true;
  for (let i: u32 = 0; i < vertex_count; i++) {
    const p: usize = <usize>(i * 3) << 2;
    const x: i32 = -load<i32>(pos + p, 0);
    const y: i32 = -load<i32>(pos + p, 4);
    const z: i32 = load<i32>(pos + p, 8);
    const i4: usize = <usize>i << 2;
    store<i32>(pxNeg + i4, x);
    store<i32>(pyNeg + i4, y);
    store<i32>(pzArr + i4, z);
    if (x < -33554432 || x > 33554432 || z < -33554432 || z > 33554432) f64RotOk = false;

    const uvOff: usize = <usize>i << 3;
    let u: i32 = divTrunc(<i64>load<i32>(uv + uvOff, 0) * 63, 65535);
    let v: i32 = divTrunc(<i64>load<i32>(uv + uvOff, 4) * 63, 65535);
    if (u < 0) u = 0; else if (u > 63) u = 63;
    if (v < 0) v = 0; else if (v > 63) v = 63;
    const ti: usize = <usize>(v * 64 + u) << 2;
    let light: i32 = 128 + divTrunc(<i64>(-load<i32>(norm + p, 4)) * 127, NORMAL_SCALE);
    if (light < 64) light = 64; else if (light > 255) light = 255;
    const r: u32 = (<u32>load<u8>(texture + ti, 0) * <u32>light) / 255;
    const g: u32 = (<u32>load<u8>(texture + ti, 1) * <u32>light) / 255;
    const b: u32 = (<u32>load<u8>(texture + ti, 2) * <u32>light) / 255;
    store<u32>(sv + (<usize>i << 4), r | (g << 8) | (b << 16) | 0xff000000, 12);
  }

  // Initialize depth buffer once to INT32_MAX via SIMD128; afterwards only dirty bbox rows are reset
  const vinf: v128 = i32x4.splat(2147483647);
  for (let off: usize = 0; off < <usize>(WIDTH * HEIGHT * 4); off += 16) {
    v128.store(depthbuf + off, vinf);
  }

  // Zero entire retained pixel block once via Wasm bulk memory.fill
  memory.fill(pixelBase, 0, <usize>FRAMES * <usize>(WIDTH * HEIGHT * 4));

  const triCount: u32 = index_count / 3;
  let visibleTotal: u32 = 0;
  let pickHits: u32 = 0;
  let transformHash: u32 = 2166136261;
  let drawHash: u32 = 2166136261;
  let rasterized: u32 = 0;
  const v0123: v128 = i32x4(0, 1, 2, 3);
  const fInvRot: v128 = f64x2.splat(1.0 / 1048576.0);
  const f2m: v128 = f64x2.splat(2000000.0);
  const f1000: v128 = f64x2.splat(1000.0);
  const v48: v128 = i32x4.splat(48);
  const v58: v128 = i32x4.splat(58);
  const vMinInit: v128 = i32x4.splat(2147483647);
  const vMaxInit: v128 = i32x4.splat(-2147483648);

  for (let frame: i32 = 0; frame < FRAMES; frame++) {
    const aOff: usize = anim + (<usize>(frame * 3) << 2);
    const co: i32 = load<i32>(aOff, 0);
    const si: i32 = load<i32>(aOff, 4);
    const bounce: i32 = load<i32>(aOff, 8);
    let minx: i32 = 2147483647, miny: i32 = 2147483647;
    let maxx: i32 = -2147483648, maxy: i32 = -2147483648;

    if (f64RotOk) {
      const fco: v128 = f64x2.splat(<f64>co);
      const fsi: v128 = f64x2.splat(<f64>si);
      const vbounce: v128 = i32x4.splat(bounce);
      let vminx: v128 = vMinInit;
      let vminy: v128 = vMinInit;
      let vmaxx: v128 = vMaxInit;
      let vmaxy: v128 = vMaxInit;

      let i: u32 = 0;
      for (; i + 4 <= vertex_count; i += 4) {
        const i4: usize = <usize>i << 2;
        const vx: v128 = v128.load(pxNeg + i4);
        const vy: v128 = i32x4.add(v128.load(pyNeg + i4), vbounce);
        const vz: v128 = v128.load(pzArr + i4);

        const fx0: v128 = f64x2.convert_low_i32x4_s(vx);
        const fx1: v128 = f64x2.convert_low_i32x4_s(i32x4.shuffle(vx, vx, 2, 3, 2, 3));
        const fy0: v128 = f64x2.convert_low_i32x4_s(vy);
        const fy1: v128 = f64x2.convert_low_i32x4_s(i32x4.shuffle(vy, vy, 2, 3, 2, 3));
        const fz0: v128 = f64x2.convert_low_i32x4_s(vz);
        const fz1: v128 = f64x2.convert_low_i32x4_s(i32x4.shuffle(vz, vz, 2, 3, 2, 3));

        const rx0: v128 = f64x2.trunc(f64x2.mul(f64x2.sub(f64x2.mul(fx0, fco), f64x2.mul(fz0, fsi)), fInvRot));
        const rx1: v128 = f64x2.trunc(f64x2.mul(f64x2.sub(f64x2.mul(fx1, fco), f64x2.mul(fz1, fsi)), fInvRot));
        const fd0: v128 = f64x2.add(f2m, f64x2.trunc(f64x2.mul(f64x2.add(f64x2.mul(fx0, fsi), f64x2.mul(fz0, fco)), fInvRot)));
        const fd1: v128 = f64x2.add(f2m, f64x2.trunc(f64x2.mul(f64x2.add(f64x2.mul(fx1, fsi), f64x2.mul(fz1, fco)), fInvRot)));

        const qx0: v128 = i32x4.trunc_sat_f64x2_s_zero(f64x2.div(f64x2.mul(rx0, f1000), fd0));
        const qx1: v128 = i32x4.trunc_sat_f64x2_s_zero(f64x2.div(f64x2.mul(rx1, f1000), fd1));
        const qy0: v128 = i32x4.trunc_sat_f64x2_s_zero(f64x2.div(f64x2.mul(fy0, f1000), fd0));
        const qy1: v128 = i32x4.trunc_sat_f64x2_s_zero(f64x2.div(f64x2.mul(fy1, f1000), fd1));
        const id0: v128 = i32x4.trunc_sat_f64x2_s_zero(fd0);
        const id1: v128 = i32x4.trunc_sat_f64x2_s_zero(fd1);

        const vsx: v128 = i32x4.add(v48, i32x4.shuffle(qx0, qx1, 0, 1, 4, 5));
        const vsy: v128 = i32x4.sub(v58, i32x4.shuffle(qy0, qy1, 0, 1, 4, 5));
        const vd: v128 = i32x4.shuffle(id0, id1, 0, 1, 4, 5);

        vminx = i32x4.min_s(vminx, vsx);
        vminy = i32x4.min_s(vminy, vsy);
        vmaxx = i32x4.max_s(vmaxx, vsx);
        vmaxy = i32x4.max_s(vmaxy, vsy);

        const sx0: i32 = i32x4.extract_lane(vsx, 0), sy0: i32 = i32x4.extract_lane(vsy, 0), d0: i32 = i32x4.extract_lane(vd, 0);
        const sx1: i32 = i32x4.extract_lane(vsx, 1), sy1: i32 = i32x4.extract_lane(vsy, 1), d1: i32 = i32x4.extract_lane(vd, 1);
        const sx2: i32 = i32x4.extract_lane(vsx, 2), sy2: i32 = i32x4.extract_lane(vsy, 2), d2: i32 = i32x4.extract_lane(vd, 2);
        const sx3: i32 = i32x4.extract_lane(vsx, 3), sy3: i32 = i32x4.extract_lane(vsy, 3), d3: i32 = i32x4.extract_lane(vd, 3);

        const svp: usize = sv + (<usize>i << 4);
        store<i32>(svp, sx0, 0);  store<i32>(svp, sy0, 4);  store<i32>(svp, d0, 8);
        store<i32>(svp, sx1, 16); store<i32>(svp, sy1, 20); store<i32>(svp, d1, 24);
        store<i32>(svp, sx2, 32); store<i32>(svp, sy2, 36); store<i32>(svp, d2, 40);
        store<i32>(svp, sx3, 48); store<i32>(svp, sy3, 52); store<i32>(svp, d3, 56);

        transformHash = hashWord(hashWord(hashWord(transformHash, sx0), sy0), d0);
        transformHash = hashWord(hashWord(hashWord(transformHash, sx1), sy1), d1);
        transformHash = hashWord(hashWord(hashWord(transformHash, sx2), sy2), d2);
        transformHash = hashWord(hashWord(hashWord(transformHash, sx3), sy3), d3);
      }

      let t: v128 = i32x4.min_s(vminx, i32x4.shuffle(vminx, vminx, 2, 3, 0, 1));
      t = i32x4.min_s(t, i32x4.shuffle(t, t, 1, 0, 3, 2));
      minx = i32x4.extract_lane(t, 0);
      t = i32x4.min_s(vminy, i32x4.shuffle(vminy, vminy, 2, 3, 0, 1));
      t = i32x4.min_s(t, i32x4.shuffle(t, t, 1, 0, 3, 2));
      miny = i32x4.extract_lane(t, 0);
      t = i32x4.max_s(vmaxx, i32x4.shuffle(vmaxx, vmaxx, 2, 3, 0, 1));
      t = i32x4.max_s(t, i32x4.shuffle(t, t, 1, 0, 3, 2));
      maxx = i32x4.extract_lane(t, 0);
      t = i32x4.max_s(vmaxy, i32x4.shuffle(vmaxy, vmaxy, 2, 3, 0, 1));
      t = i32x4.max_s(t, i32x4.shuffle(t, t, 1, 0, 3, 2));
      maxy = i32x4.extract_lane(t, 0);

      for (; i < vertex_count; i++) {
        const i4: usize = <usize>i << 2;
        const x: i32 = load<i32>(pxNeg + i4);
        const y: i32 = load<i32>(pyNeg + i4) + bounce;
        const z: i32 = load<i32>(pzArr + i4);
        const rx: i32 = divTruncPow20(<i64>x * <i64>co - <i64>z * <i64>si);
        const rz: i32 = divTruncPow20(<i64>x * <i64>si + <i64>z * <i64>co);
        const depth: i32 = 2000000 + rz;
        const sxi: i32 = 48 + divTrunc(<i64>rx * 1000, depth);
        const syi: i32 = 58 - divTrunc(<i64>y * 1000, depth);
        const svp: usize = sv + (<usize>i << 4);
        store<i32>(svp, sxi, 0); store<i32>(svp, syi, 4); store<i32>(svp, depth, 8);
        if (sxi < minx) minx = sxi; if (syi < miny) miny = syi;
        if (sxi > maxx) maxx = sxi; if (syi > maxy) maxy = syi;
        transformHash = hashWord(hashWord(hashWord(transformHash, sxi), syi), depth);
      }
    } else {
      for (let i: u32 = 0; i < vertex_count; i++) {
        const i4: usize = <usize>i << 2;
        const x: i32 = load<i32>(pxNeg + i4);
        const y: i32 = load<i32>(pyNeg + i4) + bounce;
        const z: i32 = load<i32>(pzArr + i4);
        const rx: i32 = divTruncPow20(<i64>x * <i64>co - <i64>z * <i64>si);
        const rz: i32 = divTruncPow20(<i64>x * <i64>si + <i64>z * <i64>co);
        const depth: i32 = 2000000 + rz;
        const sxi: i32 = 48 + divTrunc(<i64>rx * 1000, depth);
        const syi: i32 = 58 - divTrunc(<i64>y * 1000, depth);
        const svp: usize = sv + (<usize>i << 4);
        store<i32>(svp, sxi, 0); store<i32>(svp, syi, 4); store<i32>(svp, depth, 8);
        if (sxi < minx) minx = sxi; if (syi < miny) miny = syi;
        if (sxi > maxx) maxx = sxi; if (syi > maxy) maxy = syi;
        transformHash = hashWord(hashWord(hashWord(transformHash, sxi), syi), depth);
      }
    }

    let visible: u32 = 0;
    let picked: i32 = -1;
    let bestDepth: i32 = 2147483647;
    const pick: bool = isPick(frame);
    const pixels32: usize = pixelBase + <usize>frame * <usize>(WIDTH * HEIGHT * 4);

    const inScreen: bool = minx >= 0 && maxx <= 95 && miny >= 0 && maxy <= 95;
    const edge32Ok: bool =
      inScreen || (minx >= -10000 && maxx <= 10000 && miny >= -10000 && maxy <= 10000);

    if (inScreen && !pick) {
      let toff: usize = ind;
      for (let tri: u32 = 0; tri < triCount; tri++, toff += 12) {
        const va: usize = sv + (<usize>load<u32>(toff, 0) << 4);
        const vb: usize = sv + (<usize>load<u32>(toff, 4) << 4);
        const vc: usize = sv + (<usize>load<u32>(toff, 8) << 4);
        const ax: i32 = load<i32>(va, 0), ay: i32 = load<i32>(va, 4);
        const bx: i32 = load<i32>(vb, 0), by: i32 = load<i32>(vb, 4);
        const cx: i32 = load<i32>(vc, 0), cy: i32 = load<i32>(vc, 4);
        const dx0: i32 = by - ay, dy0: i32 = ax - bx;
        const area: i32 = (cx - ax) * dx0 + (cy - ay) * dy0;
        if (area >= 0) continue;

        visible++;
        drawHash = hashWord(hashWord(drawHash, <i32>tri), frame);

        const dx1: i32 = cy - by, dy1: i32 = bx - cx;
        const dx2: i32 = ay - cy, dy2: i32 = cx - ax;
        const depth: i32 = <i32>(<u32>(load<i32>(va, 8) + load<i32>(vb, 8) + load<i32>(vc, 8)) / 3);
        const col: u32 = load<u32>(va, 12);

        const lox: i32 = min3(ax, bx, cx), hix: i32 = max3(ax, bx, cx);
        const loy: i32 = min3(ay, by, cy), hiy: i32 = max3(ay, by, cy);

        // Pre-subtract 1 so (e <= 0) <=> (e - 1 < 0) <=> sign bit == 1
        let e0Row: i32 = (lox - ax) * dx0 + (loy - ay) * dy0 - 1;
        let e1Row: i32 = (lox - bx) * dx1 + (loy - by) * dy1 - 1;
        let e2Row: i32 = (lox - cx) * dx2 + (loy - cy) * dy2 - 1;

        if (hix - lox >= 7) {
          const vstep0: v128 = i32x4.mul(i32x4.splat(dx0), v0123);
          const vstep1: v128 = i32x4.mul(i32x4.splat(dx1), v0123);
          const vstep2: v128 = i32x4.mul(i32x4.splat(dx2), v0123);
          const vdx0_4: v128 = i32x4.splat(dx0 * 4);
          const vdx1_4: v128 = i32x4.splat(dx1 * 4);
          const vdx2_4: v128 = i32x4.splat(dx2 * 4);
          const vdepth: v128 = i32x4.splat(depth);
          const vcol: v128 = i32x4.splat(<i32>col);
          for (let y: i32 = loy; y <= hiy; y++) {
            let ve0: v128 = i32x4.add(i32x4.splat(e0Row), vstep0);
            let ve1: v128 = i32x4.add(i32x4.splat(e1Row), vstep1);
            let ve2: v128 = i32x4.add(i32x4.splat(e2Row), vstep2);
            let x: i32 = lox;
            const rowBase: usize = <usize>(y * WIDTH) << 2;
            for (; x + 3 <= hix; x += 4) {
              const inside: v128 = i32x4.shr_s(v128.and(v128.and(ve0, ve1), ve2), 31);
              if (v128.any_true(inside)) {
                const pib: usize = rowBase + (<usize>x << 2);
                const curD: v128 = v128.load(depthbuf + pib);
                const pass: v128 = v128.and(inside, i32x4.lt_s(vdepth, curD));
                const bm: u32 = <u32>i32x4.bitmask(pass);
                if (bm != 0) {
                  v128.store(depthbuf + pib, v128.bitselect(vdepth, curD, pass));
                  v128.store(pixels32 + pib, v128.bitselect(vcol, v128.load(pixels32 + pib), pass));
                  rasterized += popcnt<u32>(bm);
                }
              }
              ve0 = i32x4.add(ve0, vdx0_4);
              ve1 = i32x4.add(ve1, vdx1_4);
              ve2 = i32x4.add(ve2, vdx2_4);
            }
            if (x <= hix) {
              let e0: i32 = e0Row + (x - lox) * dx0;
              let e1: i32 = e1Row + (x - lox) * dx1;
              let e2: i32 = e2Row + (x - lox) * dx2;
              let pib: usize = rowBase + (<usize>x << 2);
              for (; x <= hix; x++, pib += 4) {
                if ((e0 & e1 & e2) < 0 && depth < load<i32>(depthbuf + pib)) {
                  store<i32>(depthbuf + pib, depth);
                  store<u32>(pixels32 + pib, col);
                  rasterized++;
                }
                e0 += dx0; e1 += dx1; e2 += dx2;
              }
            }
            e0Row += dy0; e1Row += dy1; e2Row += dy2;
          }
        } else {
          for (let y: i32 = loy; y <= hiy; y++) {
            let e0: i32 = e0Row, e1: i32 = e1Row, e2: i32 = e2Row;
            let pib: usize = <usize>(y * WIDTH + lox) << 2;
            for (let x: i32 = lox; x <= hix; x++, pib += 4) {
              if ((e0 & e1 & e2) < 0 && depth < load<i32>(depthbuf + pib)) {
                store<i32>(depthbuf + pib, depth);
                store<u32>(pixels32 + pib, col);
                rasterized++;
              }
              e0 += dx0; e1 += dx1; e2 += dx2;
            }
            e0Row += dy0; e1Row += dy1; e2Row += dy2;
          }
        }
      }
    } else if (edge32Ok) {
      const pickx: i32 = 48 + (((frame / 50) % 3) - 1) * 4;
      const picky: i32 = 70 + ((frame / 50) % 2) * 6;
      let toff: usize = ind;
      for (let tri: u32 = 0; tri < triCount; tri++, toff += 12) {
        const va: usize = sv + (<usize>load<u32>(toff, 0) << 4);
        const vb: usize = sv + (<usize>load<u32>(toff, 4) << 4);
        const vc: usize = sv + (<usize>load<u32>(toff, 8) << 4);
        const ax: i32 = load<i32>(va, 0), ay: i32 = load<i32>(va, 4);
        const bx: i32 = load<i32>(vb, 0), by: i32 = load<i32>(vb, 4);
        const cx: i32 = load<i32>(vc, 0), cy: i32 = load<i32>(vc, 4);
        const dx0: i32 = by - ay, dy0: i32 = ax - bx;
        const area: i32 = (cx - ax) * dx0 + (cy - ay) * dy0;
        if (area >= 0) continue;

        visible++;
        drawHash = hashWord(hashWord(drawHash, <i32>tri), frame);

        const dx1: i32 = cy - by, dy1: i32 = bx - cx;
        const dx2: i32 = ay - cy, dy2: i32 = cx - ax;
        const depth: i32 = (load<i32>(va, 8) + load<i32>(vb, 8) + load<i32>(vc, 8)) / 3;

        if (pick) {
          const pe0: i32 = (pickx - ax) * dx0 + (picky - ay) * dy0 - 1;
          const pe1: i32 = (pickx - bx) * dx1 + (picky - by) * dy1 - 1;
          const pe2: i32 = (pickx - cx) * dx2 + (picky - cy) * dy2 - 1;
          if ((pe0 & pe1 & pe2) < 0 && depth < bestDepth) {
            bestDepth = depth;
            picked = <i32>tri;
          }
        }

        let lox: i32 = min3(ax, bx, cx), hix: i32 = max3(ax, bx, cx);
        let loy: i32 = min3(ay, by, cy), hiy: i32 = max3(ay, by, cy);
        if (lox < 0) lox = 0; if (hix > 95) hix = 95;
        if (loy < 0) loy = 0; if (hiy > 95) hiy = 95;
        if (lox > hix || loy > hiy) continue;

        const col: u32 = load<u32>(va, 12);
        let e0Row: i32 = (lox - ax) * dx0 + (loy - ay) * dy0 - 1;
        let e1Row: i32 = (lox - bx) * dx1 + (loy - by) * dy1 - 1;
        let e2Row: i32 = (lox - cx) * dx2 + (loy - cy) * dy2 - 1;
        for (let y: i32 = loy; y <= hiy; y++) {
          let e0: i32 = e0Row, e1: i32 = e1Row, e2: i32 = e2Row;
          let pib: usize = <usize>(y * WIDTH + lox) << 2;
          for (let x: i32 = lox; x <= hix; x++, pib += 4) {
            if ((e0 & e1 & e2) < 0 && depth < load<i32>(depthbuf + pib)) {
              store<i32>(depthbuf + pib, depth);
              store<u32>(pixels32 + pib, col);
              rasterized++;
            }
            e0 += dx0; e1 += dx1; e2 += dx2;
          }
          e0Row += dy0; e1Row += dy1; e2Row += dy2;
        }
      }
    } else {
      const pickx: i32 = 48 + (((frame / 50) % 3) - 1) * 4;
      const picky: i32 = 70 + ((frame / 50) % 2) * 6;
      let toff: usize = ind;
      for (let tri: u32 = 0; tri < triCount; tri++, toff += 12) {
        const va: usize = sv + (<usize>load<u32>(toff, 0) << 4);
        const vb: usize = sv + (<usize>load<u32>(toff, 4) << 4);
        const vc: usize = sv + (<usize>load<u32>(toff, 8) << 4);
        const ax: i32 = load<i32>(va, 0), ay: i32 = load<i32>(va, 4);
        const bx: i32 = load<i32>(vb, 0), by: i32 = load<i32>(vb, 4);
        const cx: i32 = load<i32>(vc, 0), cy: i32 = load<i32>(vc, 4);
        if (edge64(ax, ay, bx, by, cx, cy) >= 0) continue;
        visible++;
        drawHash = hashWord(hashWord(drawHash, <i32>tri), frame);
        const depth: i32 = (load<i32>(va, 8) + load<i32>(vb, 8) + load<i32>(vc, 8)) / 3;
        if (pick) {
          if (
            edge64(ax, ay, bx, by, pickx, picky) <= 0 &&
            edge64(bx, by, cx, cy, pickx, picky) <= 0 &&
            edge64(cx, cy, ax, ay, pickx, picky) <= 0 &&
            depth < bestDepth
          ) {
            bestDepth = depth;
            picked = <i32>tri;
          }
        }
        let lox: i32 = min3(ax, bx, cx), hix: i32 = max3(ax, bx, cx);
        let loy: i32 = min3(ay, by, cy), hiy: i32 = max3(ay, by, cy);
        if (lox < 0) lox = 0; if (hix > 95) hix = 95;
        if (loy < 0) loy = 0; if (hiy > 95) hiy = 95;
        const col: u32 = load<u32>(va, 12);
        for (let y: i32 = loy; y <= hiy; y++) {
          for (let x: i32 = lox; x <= hix; x++) {
            const pib: usize = <usize>(y * WIDTH + x) << 2;
            if (
              edge64(ax, ay, bx, by, x, y) <= 0 &&
              edge64(bx, by, cx, cy, x, y) <= 0 &&
              edge64(cx, cy, ax, ay, x, y) <= 0 &&
              depth < load<i32>(depthbuf + pib)
            ) {
              store<i32>(depthbuf + pib, depth);
              store<u32>(pixels32 + pib, col);
              rasterized++;
            }
          }
        }
      }
    }

    if (pick && picked >= 0) pickHits++;
    visibleTotal += visible;
    const fo: usize = frameWords + (<usize>(<u32>frame * FRAME_WORDS) << 2);
    store<i32>(fo, minx, 0);
    store<i32>(fo, miny, 4);
    store<i32>(fo, maxx, 8);
    store<i32>(fo, maxy, 12);
    store<i32>(fo, <i32>visible, 16);
    store<i32>(fo, picked, 20);
    store<i32>(fo, <i32>transformHash, 24);
    store<i32>(fo, <i32>drawHash, 28);

    // Reset only the frame's dirty depthbuf bounding box back to INT32_MAX
    const cx0: i32 = minx < 0 ? 0 : minx;
    const cx1: i32 = maxx > 95 ? 95 : maxx;
    const cy0: i32 = miny < 0 ? 0 : miny;
    const cy1: i32 = maxy > 95 ? 95 : maxy;
    if (cx0 <= cx1 && cy0 <= cy1) {
      for (let y: i32 = cy0; y <= cy1; y++) {
        const drow: usize = depthbuf + (<usize>(y * WIDTH) << 2);
        let x: i32 = cx0;
        for (; x + 3 <= cx1; x += 4) v128.store(drow + (<usize>x << 2), vinf);
        for (; x <= cx1; x++) store<i32>(drow + (<usize>x << 2), 2147483647);
      }
    }
  }

  store<u32>(out, 0x474c5446, 0);
  store<u32>(out, vertex_count, 4);
  store<u32>(out, index_count, 8);
  store<u32>(out, <u32>FRAMES, 12);
  store<u32>(out, visibleTotal, 16);
  store<u32>(out, pickHits, 20);
  store<u32>(out, transformHash, 24);
  store<u32>(out, drawHash, 28);
  store<u32>(out, rasterized, 32);
  store<u32>(out, vertex_count * <u32>FRAMES, 36);
  store<u32>(out, triCount * <u32>FRAMES * 2, 40);
  store<u32>(out, <u32>FRAMES, 44);
  store<u32>(out, RETAINED_FRAMES, 48);
  store<u32>(out, 12, 52);
  store<u32>(out, decoder_boundaries + 4, 56);
  store<u32>(out, decoder_allocations + 5, 60);
  store<u32>(out, vertex_count * 8 * 4 + index_count * 4 + 64 * 64 * 4, 64);
  store<u32>(out, HEADER_WORDS * 4 + <u32>FRAMES * FRAME_WORDS * 4 + RETAINED_FRAMES * <u32>(WIDTH * HEIGHT * 4), 68);
  store<u32>(out, 1, 72);
  store<u32>(out, 1, 76);
  store<u32>(out, decoder_allocations, 80);
  store<u32>(out, decoder_api_calls, 84);
  store<u32>(out, decoder_boundaries, 88);
  store<u32>(out, 4, 92);
  store<u32>(out, 5, 96);
  store<u32>(out, <u32>FRAMES, 100);
  store<u32>(out, <u32>FRAMES, 104);
  store<u32>(out, 0, 108);
  return 0;
}
