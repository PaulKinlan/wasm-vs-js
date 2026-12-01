// viewer.ts — AssemblyScript multilang kernel for graphics.gltf-viewer.v1.
//
// Exact mirror of benchmarks/base/graphics-gltf-viewer/viewer.c:
// strict RFC-8259 JSON validation + FNV-1a fixture check, 600-frame fixed-point
// animation, triangle backface culling + picking, and 96x96 software
// rasterization writing the full 22,137,712-byte output buffer at output_ptr().
//
// Zero static data segments, zero heap allocations; fixed 48 MiB heap starts
// at 64 KiB inside 64 MiB (1024 pages).

const FRAMES: i32 = 600;
const WIDTH: i32 = 96;
const HEIGHT: i32 = 96;
const RETAINED_FRAMES: u32 = 600;
const HEADER_WORDS: u32 = 28;
const FRAME_WORDS: u32 = 8;
const ROT_SCALE: i32 = 1048576;
const NORMAL_SCALE: i32 = 32767;
const FIXTURE_BYTES: u32 = 3083;
const FIXTURE_FNV1A: u32 = 0xea7d57a4;

const HEAP_SIZE: u32 = 50331648; // 48 MiB
const HEAP_OFF: usize = 65536; // 64 KiB -> ends at 50,397,184 (< 64 MiB)

export function heap_ptr(): u32 {
  return <u32>HEAP_OFF;
}

export function output_ptr(): u32 {
  return <u32>(HEAP_OFF + 8000000);
}

@inline
function divTrunc(v: i64, d: i32): i32 {
  return <i32>(v / <i64>d);
}

@inline
function hashWord(h: u32, v: i32): u32 {
  return (h ^ (<u32>v)) * 16777619;
}

@inline
function edge(ax: i32, ay: i32, bx: i32, by: i32, px: i32, py: i32): i64 {
  return (<i64>(px - ax)) * (<i64>(by - ay)) - (<i64>(py - ay)) * (<i64>(bx - ax));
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

// --- JSON validator (globals, zero allocation) ----------------------------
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
        // 'u'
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
  if (jp < jend && load<u8>(jp) == 93) {
    jp++;
    jdepth--;
    return true;
  }
  while (true) {
    if (!jsonValue()) return false;
    jsonWs();
    if (jp >= jend) return false;
    if (load<u8>(jp) == 93) {
      jp++;
      jdepth--;
      return true;
    }
    if (load<u8>(jp++) != 44) return false;
    jsonWs();
  }
}

function jsonObject(): bool {
  if (jdepth >= 64) return false;
  jdepth++;
  if (jp >= jend || load<u8>(jp++) != 123) return false;
  jsonWs();
  if (jp < jend && load<u8>(jp) == 125) {
    jp++;
    jdepth--;
    return true;
  }
  while (true) {
    if (!jsonString()) return false;
    jsonWs();
    if (jp >= jend || load<u8>(jp++) != 58) return false;
    jsonWs();
    if (!jsonValue()) return false;
    jsonWs();
    if (jp >= jend) return false;
    if (load<u8>(jp) == 125) {
      jp++;
      jdepth--;
      return true;
    }
    if (load<u8>(jp++) != 44) return false;
    jsonWs();
  }
}

function jsonTrue(): bool {
  if (jp + 4 > jend) return false;
  if (
    load<u8>(jp) == 116 &&
    load<u8>(jp + 1) == 114 &&
    load<u8>(jp + 2) == 117 &&
    load<u8>(jp + 3) == 101
  ) {
    jp += 4;
    return true;
  }
  return false;
}

function jsonFalse(): bool {
  if (jp + 5 > jend) return false;
  if (
    load<u8>(jp) == 102 &&
    load<u8>(jp + 1) == 97 &&
    load<u8>(jp + 2) == 108 &&
    load<u8>(jp + 3) == 115 &&
    load<u8>(jp + 4) == 101
  ) {
    jp += 5;
    return true;
  }
  return false;
}

function jsonNull(): bool {
  if (jp + 4 > jend) return false;
  if (
    load<u8>(jp) == 110 &&
    load<u8>(jp + 1) == 117 &&
    load<u8>(jp + 2) == 108 &&
    load<u8>(jp + 3) == 108
  ) {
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
    hash = (hash ^ (<u32>load<u8>(base + <usize>i))) * 16777619;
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
  const frameWords: usize = out + (<usize>HEADER_WORDS) * 4;
  const pixelBase: usize = out + (<usize>(HEADER_WORDS + (<u32>FRAMES) * FRAME_WORDS)) * 4;

  const vcBytes: usize = (<usize>vertex_count) * 4;
  const sx: usize = HEAP_OFF + 5000000;
  const sy: usize = sx + vcBytes;
  const sz: usize = sy + vcBytes;
  const rny: usize = sz + vcBytes;
  const depthbuf: usize = HEAP_OFF + 6000000;
  const framePixels: usize = HEAP_OFF + 6100000;

  let visibleTotal: u32 = 0;
  let pickHits: u32 = 0;
  let transformHash: u32 = 2166136261;
  let drawHash: u32 = 2166136261;
  let rasterized: u32 = 0;
  const triCount: u32 = index_count / 3;

  for (let frame: i32 = 0; frame < FRAMES; frame++) {
    const aOff: usize = anim + (<usize>(frame * 3)) * 4;
    const co: i32 = load<i32>(aOff);
    const si: i32 = load<i32>(aOff + 4);
    const bounce: i32 = load<i32>(aOff + 8);
    let minx: i32 = 2147483647;
    let miny: i32 = 2147483647;
    let maxx: i32 = -2147483648;
    let maxy: i32 = -2147483648;

    for (let i: u32 = 0; i < vertex_count; i++) {
      const p: usize = (<usize>(i * 3)) * 4;
      const x: i32 = -load<i32>(pos + p);
      const y: i32 = -load<i32>(pos + p + 4) + bounce;
      const z: i32 = load<i32>(pos + p + 8);
      const rx: i32 = divTrunc((<i64>x) * (<i64>co) - (<i64>z) * (<i64>si), ROT_SCALE);
      const rz: i32 = divTrunc((<i64>x) * (<i64>si) + (<i64>z) * (<i64>co), ROT_SCALE);
      const depth: i32 = 2000000 + rz;
      const sxi: i32 = 48 + divTrunc((<i64>rx) * 1000, depth);
      const syi: i32 = 58 - divTrunc((<i64>y) * 1000, depth);
      const ioff: usize = (<usize>i) * 4;
      store<i32>(sx + ioff, sxi);
      store<i32>(sy + ioff, syi);
      store<i32>(sz + ioff, depth);
      store<i32>(rny + ioff, -load<i32>(norm + p + 4));
      if (sxi < minx) minx = sxi;
      if (syi < miny) miny = syi;
      if (sxi > maxx) maxx = sxi;
      if (syi > maxy) maxy = syi;
      transformHash = hashWord(transformHash, sxi);
      transformHash = hashWord(transformHash, syi);
      transformHash = hashWord(transformHash, depth);
    }

    let visible: u32 = 0;
    let picked: i32 = -1;
    let bestDepth: i32 = 2147483647;
    const pick: bool = isPick(frame);
    const pickx: i32 = 48 + (((frame / 50) % 3) - 1) * 4;
    const picky: i32 = 70 + ((frame / 50) % 2) * 6;

    for (let tri: u32 = 0; tri < triCount; tri++) {
      const toff: usize = (<usize>(tri * 3)) * 4;
      const a: usize = (<usize>load<u32>(ind + toff)) * 4;
      const b: usize = (<usize>load<u32>(ind + toff + 4)) * 4;
      const c: usize = (<usize>load<u32>(ind + toff + 8)) * 4;
      const ax: i32 = load<i32>(sx + a);
      const ay: i32 = load<i32>(sy + a);
      const bx: i32 = load<i32>(sx + b);
      const by: i32 = load<i32>(sy + b);
      const cx: i32 = load<i32>(sx + c);
      const cy: i32 = load<i32>(sy + c);
      const area: i64 = edge(ax, ay, bx, by, cx, cy);
      if (area >= 0) continue;
      visible++;
      drawHash = hashWord(drawHash, <i32>tri);
      drawHash = hashWord(drawHash, frame);
      if (pick) {
        const e0: i64 = edge(ax, ay, bx, by, pickx, picky);
        const e1: i64 = edge(bx, by, cx, cy, pickx, picky);
        const e2: i64 = edge(cx, cy, ax, ay, pickx, picky);
        if (e0 <= 0 && e1 <= 0 && e2 <= 0) {
          const d: i32 = (load<i32>(sz + a) + load<i32>(sz + b) + load<i32>(sz + c)) / 3;
          if (d < bestDepth) {
            bestDepth = d;
            picked = <i32>tri;
          }
        }
      }
    }

    if (pick && picked >= 0) pickHits++;
    visibleTotal += visible;
    const fo: usize = frameWords + (<usize>((<u32>frame) * FRAME_WORDS)) * 4;
    store<i32>(fo + 0, minx);
    store<i32>(fo + 4, miny);
    store<i32>(fo + 8, maxx);
    store<i32>(fo + 12, maxy);
    store<i32>(fo + 16, <i32>visible);
    store<i32>(fo + 20, picked);
    store<i32>(fo + 24, <i32>transformHash);
    store<i32>(fo + 28, <i32>drawHash);

    for (let i: i32 = 0; i < WIDTH * HEIGHT; i++) {
      const ioff: usize = (<usize>i) * 4;
      store<i32>(depthbuf + ioff, 2147483647);
      store<u32>(framePixels + ioff, 0);
    }

    for (let tri: u32 = 0; tri < triCount; tri++) {
      const toff: usize = (<usize>(tri * 3)) * 4;
      const ai: u32 = load<u32>(ind + toff);
      const bi: u32 = load<u32>(ind + toff + 4);
      const ci: u32 = load<u32>(ind + toff + 8);
      const a: usize = (<usize>ai) * 4;
      const b: usize = (<usize>bi) * 4;
      const c: usize = (<usize>ci) * 4;
      const ax: i32 = load<i32>(sx + a);
      const ay: i32 = load<i32>(sy + a);
      const bx: i32 = load<i32>(sx + b);
      const by: i32 = load<i32>(sy + b);
      const cx: i32 = load<i32>(sx + c);
      const cy: i32 = load<i32>(sy + c);
      const area: i64 = edge(ax, ay, bx, by, cx, cy);
      if (area >= 0) continue;

      let lox: i32 = min3(ax, bx, cx);
      let hix: i32 = max3(ax, bx, cx);
      let loy: i32 = min3(ay, by, cy);
      let hiy: i32 = max3(ay, by, cy);
      if (lox < 0) lox = 0;
      if (hix > 95) hix = 95;
      if (loy < 0) loy = 0;
      if (hiy > 95) hiy = 95;

      const depth: i32 = (load<i32>(sz + a) + load<i32>(sz + b) + load<i32>(sz + c)) / 3;
      const uvA: usize = (<usize>(ai * 2)) * 4;
      let u: i32 = divTrunc((<i64>load<i32>(uv + uvA)) * 63, 65535);
      let v: i32 = divTrunc((<i64>load<i32>(uv + uvA + 4)) * 63, 65535);
      if (u < 0) u = 0;
      if (u > 63) u = 63;
      if (v < 0) v = 0;
      if (v > 63) v = 63;
      const ti: usize = (<usize>(v * 64 + u)) * 4;
      let light: i32 = 128 + divTrunc((<i64>load<i32>(rny + a)) * 127, NORMAL_SCALE);
      if (light < 64) light = 64;
      if (light > 255) light = 255;

      const texR: u32 = <u32>load<u8>(texture + ti);
      const texG: u32 = <u32>load<u8>(texture + ti + 1);
      const texB: u32 = <u32>load<u8>(texture + ti + 2);
      const ulight: u32 = <u32>light;
      const outR: u8 = <u8>((texR * ulight) / 255);
      const outG: u8 = <u8>((texG * ulight) / 255);
      const outB: u8 = <u8>((texB * ulight) / 255);

      for (let y: i32 = loy; y <= hiy; y++) {
        for (let x: i32 = lox; x <= hix; x++) {
          const e0: i64 = edge(ax, ay, bx, by, x, y);
          const e1: i64 = edge(bx, by, cx, cy, x, y);
          const e2: i64 = edge(cx, cy, ax, ay, x, y);
          const pi: usize = (<usize>(y * WIDTH + x)) * 4;
          if (e0 <= 0 && e1 <= 0 && e2 <= 0 && depth < load<i32>(depthbuf + pi)) {
            store<i32>(depthbuf + pi, depth);
            store<u8>(framePixels + pi + 0, outR);
            store<u8>(framePixels + pi + 1, outG);
            store<u8>(framePixels + pi + 2, outB);
            store<u8>(framePixels + pi + 3, 255);
            rasterized++;
          }
        }
      }
    }

    const pixels: usize = pixelBase + (<usize>(frame * WIDTH * HEIGHT * 4));
    const frameBytes: usize = <usize>(WIDTH * HEIGHT * 4);
    for (let i: usize = 0; i < frameBytes; i += 4) {
      store<u32>(pixels + i, load<u32>(framePixels + i));
    }
  }

  store<u32>(out + 0 * 4, 0x474c5446);
  store<u32>(out + 1 * 4, vertex_count);
  store<u32>(out + 2 * 4, index_count);
  store<u32>(out + 3 * 4, <u32>FRAMES);
  store<u32>(out + 4 * 4, visibleTotal);
  store<u32>(out + 5 * 4, pickHits);
  store<u32>(out + 6 * 4, transformHash);
  store<u32>(out + 7 * 4, drawHash);
  store<u32>(out + 8 * 4, rasterized);
  store<u32>(out + 9 * 4, vertex_count * (<u32>FRAMES));
  store<u32>(out + 10 * 4, triCount * (<u32>FRAMES) * 2);
  store<u32>(out + 11 * 4, <u32>FRAMES);
  store<u32>(out + 12 * 4, RETAINED_FRAMES);
  store<u32>(out + 13 * 4, 12);
  store<u32>(out + 14 * 4, decoder_boundaries + 4);
  store<u32>(out + 15 * 4, decoder_allocations + 5);
  store<u32>(out + 16 * 4, vertex_count * 8 * 4 + index_count * 4 + 64 * 64 * 4);
  store<u32>(
    out + 17 * 4,
    HEADER_WORDS * 4 + (<u32>FRAMES) * FRAME_WORDS * 4 + RETAINED_FRAMES * (<u32>(WIDTH * HEIGHT * 4)),
  );
  store<u32>(out + 18 * 4, 1);
  store<u32>(out + 19 * 4, 1);
  store<u32>(out + 20 * 4, decoder_allocations);
  store<u32>(out + 21 * 4, decoder_api_calls);
  store<u32>(out + 22 * 4, decoder_boundaries);
  store<u32>(out + 23 * 4, 4);
  store<u32>(out + 24 * 4, 5);
  store<u32>(out + 25 * 4, <u32>FRAMES);
  store<u32>(out + 26 * 4, <u32>FRAMES);
  store<u32>(out + 27 * 4, 0);
  return 0;
}
