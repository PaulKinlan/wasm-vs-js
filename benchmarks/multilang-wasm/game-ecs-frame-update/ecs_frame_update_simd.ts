// ecs_frame_update_simd.ts - Track B AssemblyScript SIMD128 + sparse bitset ECS kernel
// Bit-identical to Track A ecs_frame_update.ts across all digests, counters, and state words.
// - Hoists per-frame control velocity updates (step by 257, zero per-entity modulo).
// - Fuses 4-entity i32x4 SIMD128 kinematics + unsigned >65535 bounce check + grid insertion.
// - Replaces the 16,384-cell full grid clear and empty-cell scan with a 2 KiB row-oriented
//   128-bit occupied bitset (v128.any_true row skip, register bitmask neighbor pruning before
//   reading compact i16 heads[], immediate in-order heads[cell]=-1 reset).
// - Vectorizes animation updates 16 entities/iter in i8x16 SIMD128.

const MAX_ENTITIES: u32 = 10000;
const MAX_FRAMES: u32 = 1000;
const INPUT_CAPACITY: u32 = 82000;
const GRID_WIDTH: u32 = 128;
const GRID_CELLS: u32 = 16384;
const CELL_SHIFT: u32 = 9;
const CHECKPOINT_INTERVAL: u32 = 100;
const RESULT_STATE_OFFSET: u32 = 128;
const RESULT_WORDS: u32 = RESULT_STATE_OFFSET + MAX_ENTITIES * 6;
const ECS_MAGIC: u32 = 0x31435345;
const PRIME: u32 = 16777619;

const INPUT_OFF: usize = 1024;    // 82,000 bytes
const RESULT_OFF: usize = 86016;  // 60,128 * 4 = 240,512 bytes
const XS_OFF: usize = 327680;     // 10,000 * 2 = 20,000 bytes (padded to 20,480)
const YS_OFF: usize = 348160;     // 20,000 bytes
const VXS_OFF: usize = 368640;    // 10,000 bytes (padded to 10,240)
const VYS_OFF: usize = 378880;    // 10,000 bytes
const ANIM_OFF: usize = 389120;   // 10,000 bytes
const RADII_OFF: usize = 399360;  // 10,000 bytes
// Compact i16 linked lists (32 KiB + 20 KiB) + 2 KiB L1-resident occupied bitset
const HEADS_OFF: usize = 409600;  // 16,384 * 2 = 32,768 bytes
const NEXT_OFF: usize = 442368;   // 10,000 * 2 = 20,000 bytes
const OCC_BITS_OFF: usize = 462848; // 256 * 8 = 2,048 bytes (16-byte aligned)

let pairTests: u32 = 0;
let collisions: u32 = 0;
let stateMutations: u32 = 0;

export function input_ptr(): u32 {
  return <u32>INPUT_OFF;
}

export function result_ptr(): u32 {
  return <u32>RESULT_OFF;
}

@inline
function mix(hash: u32, value: u32): u32 {
  return (hash ^ value) * PRIME;
}

@inline
function clampVelocity(value: i32): i8 {
  if (value < -16) return -16;
  if (value > 16) return 16;
  return <i8>value;
}

@inline
function controlDelta(bits: u32): i32 {
  return bits == 3 ? 0 : <i32>bits - 1;
}

function canonicalState(entities: u32, writeState: bool): u32 {
  let digest: u32 = 0x7f4a7c15;
  if (writeState) {
    let dst: usize = RESULT_OFF + (<usize>RESULT_STATE_OFFSET << 2);
    for (let e: u32 = 0; e < entities; e++) {
      const eu: usize = <usize>e;
      const v0: u32 = <u32>load<u16>(XS_OFF + (eu << 1));
      const v1: u32 = <u32>load<u16>(YS_OFF + (eu << 1));
      const v2: u32 = <u32>load<u8>(VXS_OFF + eu);
      const v3: u32 = <u32>load<u8>(VYS_OFF + eu);
      const v4: u32 = <u32>load<u8>(ANIM_OFF + eu);
      const v5: u32 = <u32>load<u8>(RADII_OFF + eu);
      digest = mix(digest, e);
      digest = mix(digest, v0); store<u32>(dst, v0, 0);
      digest = mix(digest, v1); store<u32>(dst, v1, 4);
      digest = mix(digest, v2); store<u32>(dst, v2, 8);
      digest = mix(digest, v3); store<u32>(dst, v3, 12);
      digest = mix(digest, v4); store<u32>(dst, v4, 16);
      digest = mix(digest, v5); store<u32>(dst, v5, 20);
      dst += 24;
    }
  } else {
    for (let e: u32 = 0; e < entities; e++) {
      const eu: usize = <usize>e;
      digest = mix(digest, e);
      digest = mix(digest, <u32>load<u16>(XS_OFF + (eu << 1)));
      digest = mix(digest, <u32>load<u16>(YS_OFF + (eu << 1)));
      digest = mix(digest, <u32>load<u8>(VXS_OFF + eu));
      digest = mix(digest, <u32>load<u8>(VYS_OFF + eu));
      digest = mix(digest, <u32>load<u8>(ANIM_OFF + eu));
      digest = mix(digest, <u32>load<u8>(RADII_OFF + eu));
    }
  }
  return digest;
}

@inline
function insertCell(e: u32, cell: u32): void {
  const hp: usize = HEADS_OFF + (<usize>cell << 1);
  const prev: i16 = load<i16>(hp);
  if (prev < 0) {
    const bp: usize = OCC_BITS_OFF + (<usize>(cell >> 6) << 3);
    store<u64>(bp, load<u64>(bp) | (<u64>1 << <u64>(cell & 63)));
  }
  store<i16>(NEXT_OFF + (<usize>e << 1), prev);
  store<i16>(hp, <i16>e);
}

@inline
function processCrossCells(leftHead: i32, rightHead: i32): void {
  for (let left: i32 = leftHead; left >= 0; left = <i32>load<i16>(NEXT_OFF + (<usize>left << 1))) {
    const lu: usize = <usize>left;
    const lx: i32 = <i32>load<u16>(XS_OFF + (lu << 1));
    const ly: i32 = <i32>load<u16>(YS_OFF + (lu << 1));
    const lr: i32 = <i32>load<u8>(RADII_OFF + lu);
    for (let right: i32 = rightHead; right >= 0; right = <i32>load<i16>(NEXT_OFF + (<usize>right << 1))) {
      pairTests++;
      const ru: usize = <usize>right;
      const reach: i32 = lr + <i32>load<u8>(RADII_OFF + ru);
      const span: u32 = <u32>(reach << 1);
      if (
        <u32>(lx - <i32>load<u16>(XS_OFF + (ru << 1)) + reach) <= span &&
        <u32>(ly - <i32>load<u16>(YS_OFF + (ru << 1)) + reach) <= span
      ) {
        const lvx: i8 = load<i8>(VXS_OFF + lu);
        const lvy: i8 = load<i8>(VYS_OFF + lu);
        store<i8>(VXS_OFF + lu, load<i8>(VXS_OFF + ru));
        store<i8>(VYS_OFF + lu, load<i8>(VYS_OFF + ru));
        store<i8>(VXS_OFF + ru, lvx);
        store<i8>(VYS_OFF + ru, lvy);
        collisions++;
        stateMutations += 4;
      }
    }
  }
}

@inline
function processSameCell(headC: i32): void {
  let left: i32 = headC;
  const firstNext: i32 = <i32>load<i16>(NEXT_OFF + (<usize>left << 1));
  if (firstNext < 0) return;
  for (; left >= 0; left = <i32>load<i16>(NEXT_OFF + (<usize>left << 1))) {
    const lu: usize = <usize>left;
    const lx: i32 = <i32>load<u16>(XS_OFF + (lu << 1));
    const ly: i32 = <i32>load<u16>(YS_OFF + (lu << 1));
    const lr: i32 = <i32>load<u8>(RADII_OFF + lu);
    for (
      let right: i32 = <i32>load<i16>(NEXT_OFF + (lu << 1));
      right >= 0;
      right = <i32>load<i16>(NEXT_OFF + (<usize>right << 1))
    ) {
      pairTests++;
      const ru: usize = <usize>right;
      const reach: i32 = lr + <i32>load<u8>(RADII_OFF + ru);
      const span: u32 = <u32>(reach << 1);
      if (
        <u32>(lx - <i32>load<u16>(XS_OFF + (ru << 1)) + reach) <= span &&
        <u32>(ly - <i32>load<u16>(YS_OFF + (ru << 1)) + reach) <= span
      ) {
        const lvx: i8 = load<i8>(VXS_OFF + lu);
        const lvy: i8 = load<i8>(VYS_OFF + lu);
        store<i8>(VXS_OFF + lu, load<i8>(VXS_OFF + ru));
        store<i8>(VYS_OFF + lu, load<i8>(VYS_OFF + ru));
        store<i8>(VXS_OFF + ru, lvx);
        store<i8>(VYS_OFF + ru, lvy);
        collisions++;
        stateMutations += 4;
      }
    }
  }
}

export function run(length: u32): i32 {
  if (length < 16 || length > INPUT_CAPACITY || load<u32>(INPUT_OFF, 0) != ECS_MAGIC) return 1;
  const entities: u32 = load<u32>(INPUT_OFF, 4);
  const frames: u32 = load<u32>(INPUT_OFF, 8);
  if (entities < 2 || entities > MAX_ENTITIES || frames < 1 || frames > MAX_FRAMES) return 2;
  if (length != 16 + entities * 8 + frames) return 3;

  // Bulk zero result_words and occ_bits, initialize 32 KiB heads[] = -1 once via SIMD128
  memory.fill(RESULT_OFF, 0, <usize>RESULT_WORDS << 2);
  memory.fill(OCC_BITS_OFF, 0, 2048);
  const vNeg1: v128 = i16x8.splat(-1);
  for (let off: usize = 0; off < 32768; off += 16) {
    v128.store(HEADS_OFF + off, vNeg1);
  }

  let inp: usize = INPUT_OFF + 16;
  for (let e: u32 = 0; e < entities; e++) {
    const eu: usize = <usize>e;
    store<u16>(XS_OFF + (eu << 1), load<u16>(inp, 0));
    store<u16>(YS_OFF + (eu << 1), load<u16>(inp, 2));
    store<i8>(VXS_OFF + eu, load<i8>(inp, 4));
    store<i8>(VYS_OFF + eu, load<i8>(inp, 5));
    store<u8>(ANIM_OFF + eu, load<u8>(inp, 6));
    store<u8>(RADII_OFF + eu, load<u8>(inp, 7));
    inp += 8;
  }

  const traceBase: usize = INPUT_OFF + 16 + (<usize>entities << 3);
  let controlMutations: u32 = 0;
  let checkpointCount: u32 = 0;
  let checkpointDigest: u32 = 0x5f356495;
  pairTests = 0;
  collisions = 0;
  stateMutations = 0;

  const v65535: v128 = i32x4.splat(65535);
  const vMask3: v128 = i8x16.splat(3);

  for (let frame: u32 = 0; frame < frames; frame++) {
    const control: u32 = <u32>load<u8>(traceBase + <usize>frame);
    const selectedRemainder: u32 = frame % 257;
    const controlX: i32 = controlDelta(control & 3);
    const controlY: i32 = controlDelta((control >> 2) & 3);

    // 1. Hoisted control velocity updates (step by 257)
    for (let e: u32 = selectedRemainder; e < entities; e += 257) {
      const eu: usize = <usize>e;
      store<i8>(VXS_OFF + eu, clampVelocity(<i32>load<i8>(VXS_OFF + eu) + controlX));
      store<i8>(VYS_OFF + eu, clampVelocity(<i32>load<i8>(VYS_OFF + eu) + controlY));
      controlMutations += 2;
      stateMutations += 2;
    }

    // 2. Fused SIMD128 i32x4 kinematics + unsigned >65535 bounce check + grid insert
    let e: u32 = 0;
    for (; e + 4 <= entities; e += 4) {
      const eu: usize = <usize>e;
      const vxPos: v128 = v128.load16x4_u(XS_OFF + (eu << 1));
      const vyPos: v128 = v128.load16x4_u(YS_OFF + (eu << 1));
      const vxVel: v128 = i32x4.extend_low_i16x8_s(v128.load8x8_s(VXS_OFF + eu));
      const vyVel: v128 = i32x4.extend_low_i16x8_s(v128.load8x8_s(VYS_OFF + eu));
      const nx: v128 = i32x4.add(vxPos, vxVel);
      const ny: v128 = i32x4.add(vyPos, vyVel);

      const oob: v128 = v128.or(i32x4.gt_u(nx, v65535), i32x4.gt_u(ny, v65535));
      if (!v128.any_true(oob)) {
        const packed: v128 = i16x8.narrow_i32x4_u(nx, ny);
        v128.store64_lane(XS_OFF + (eu << 1), packed, 0);
        v128.store64_lane(YS_OFF + (eu << 1), packed, 1);

        const vcell: v128 = v128.or(
          i32x4.shl(i32x4.shr_u(ny, CELL_SHIFT), 7),
          i32x4.shr_u(nx, CELL_SHIFT),
        );
        insertCell(e, <u32>i32x4.extract_lane(vcell, 0));
        insertCell(e + 1, <u32>i32x4.extract_lane(vcell, 1));
        insertCell(e + 2, <u32>i32x4.extract_lane(vcell, 2));
        insertCell(e + 3, <u32>i32x4.extract_lane(vcell, 3));
      } else {
        for (let k: u32 = e; k < e + 4; k++) {
          const ku: usize = <usize>k;
          let vx: i32 = <i32>load<i8>(VXS_OFF + ku);
          let vy: i32 = <i32>load<i8>(VYS_OFF + ku);
          let x: i32 = <i32>load<u16>(XS_OFF + (ku << 1)) + vx;
          let y: i32 = <i32>load<u16>(YS_OFF + (ku << 1)) + vy;
          if (x < 0) { x = -x; store<i8>(VXS_OFF + ku, <i8>(-vx)); stateMutations++; }
          else if (x > 65535) { x = 131070 - x; store<i8>(VXS_OFF + ku, <i8>(-vx)); stateMutations++; }
          if (y < 0) { y = -y; store<i8>(VYS_OFF + ku, <i8>(-vy)); stateMutations++; }
          else if (y > 65535) { y = 131070 - y; store<i8>(VYS_OFF + ku, <i8>(-vy)); stateMutations++; }
          store<u16>(XS_OFF + (ku << 1), <u16>x);
          store<u16>(YS_OFF + (ku << 1), <u16>y);
          insertCell(k, ((<u32>y >> CELL_SHIFT) << 7) | (<u32>x >> CELL_SHIFT));
        }
      }
    }
    for (; e < entities; e++) {
      const eu: usize = <usize>e;
      const vx: i32 = <i32>load<i8>(VXS_OFF + eu);
      const vy: i32 = <i32>load<i8>(VYS_OFF + eu);
      let x: i32 = <i32>load<u16>(XS_OFF + (eu << 1)) + vx;
      let y: i32 = <i32>load<u16>(YS_OFF + (eu << 1)) + vy;
      if (x < 0) { x = -x; store<i8>(VXS_OFF + eu, <i8>(-vx)); stateMutations++; }
      else if (x > 65535) { x = 131070 - x; store<i8>(VXS_OFF + eu, <i8>(-vx)); stateMutations++; }
      if (y < 0) { y = -y; store<i8>(VYS_OFF + eu, <i8>(-vy)); stateMutations++; }
      else if (y > 65535) { y = 131070 - y; store<i8>(VYS_OFF + eu, <i8>(-vy)); stateMutations++; }
      store<u16>(XS_OFF + (eu << 1), <u16>x);
      store<u16>(YS_OFF + (eu << 1), <u16>y);
      insertCell(e, ((<u32>y >> CELL_SHIFT) << 7) | (<u32>x >> CELL_SHIFT));
    }
    stateMutations += entities * 2;

    // 3. Row-oriented 128-bit bitset broadphase (2 KiB L1-resident)
    for (let row: u32 = 0; row < GRID_WIDTH; row++) {
      const rowP: usize = OCC_BITS_OFF + (<usize>row << 4);
      const vw: v128 = v128.load(rowP);
      if (!v128.any_true(vw)) continue;

      const r0: u64 = load<u64>(rowP, 0);
      const r1: u64 = load<u64>(rowP, 8);
      store<u64>(rowP, 0, 0);
      store<u64>(rowP, 0, 8);

      const n0: u64 = row + 1 < GRID_WIDTH ? load<u64>(rowP, 16) : 0;
      const n1: u64 = row + 1 < GRID_WIDTH ? load<u64>(rowP, 24) : 0;
      const hasNext: bool = (n0 | n1) != 0;
      const rowBase: u32 = row << 7;

      // Left half of row: x = 0..63
      let m: u64 = r0;
      while (m != 0) {
        const bit: u32 = <u32>ctz<u64>(m);
        m &= m - 1;
        const cell: u32 = rowBase | bit;
        const hp: usize = HEADS_OFF + (<usize>cell << 1);
        const hc: i32 = <i32>load<i16>(hp);
        processSameCell(hc);

        if (bit < 63) {
          if ((r0 & (<u64>1 << <u64>(bit + 1))) != 0) processCrossCells(hc, <i32>load<i16>(hp, 2));
        } else {
          if ((r1 & 1) != 0) processCrossCells(hc, <i32>load<i16>(hp, 2));
        }

        if (hasNext) {
          if (bit > 0 && bit < 63) {
            const bmask: u64 = n0 & (<u64>7 << <u64>(bit - 1));
            if (bmask != 0) {
              if ((bmask & (<u64>1 << <u64>(bit - 1))) != 0) processCrossCells(hc, <i32>load<i16>(hp, 254));
              if ((bmask & (<u64>1 << <u64>bit)) != 0) processCrossCells(hc, <i32>load<i16>(hp, 256));
              if ((bmask & (<u64>1 << <u64>(bit + 1))) != 0) processCrossCells(hc, <i32>load<i16>(hp, 258));
            }
          } else if (bit == 0) {
            if ((n0 & 1) != 0) processCrossCells(hc, <i32>load<i16>(hp, 256));
            if ((n0 & 2) != 0) processCrossCells(hc, <i32>load<i16>(hp, 258));
          } else {
            if ((n0 & (<u64>1 << 62)) != 0) processCrossCells(hc, <i32>load<i16>(hp, 254));
            if ((n0 & (<u64>1 << 63)) != 0) processCrossCells(hc, <i32>load<i16>(hp, 256));
            if ((n1 & 1) != 0) processCrossCells(hc, <i32>load<i16>(hp, 258));
          }
        }
        store<i16>(hp, -1);
      }

      // Right half of row: x = 64..127
      m = r1;
      while (m != 0) {
        const bit: u32 = <u32>ctz<u64>(m);
        m &= m - 1;
        const cell: u32 = rowBase | 64 | bit;
        const hp: usize = HEADS_OFF + (<usize>cell << 1);
        const hc: i32 = <i32>load<i16>(hp);
        processSameCell(hc);

        if (bit < 63 && (r1 & (<u64>1 << <u64>(bit + 1))) != 0) {
          processCrossCells(hc, <i32>load<i16>(hp, 2));
        }

        if (hasNext) {
          if (bit > 0 && bit < 63) {
            const bmask: u64 = n1 & (<u64>7 << <u64>(bit - 1));
            if (bmask != 0) {
              if ((bmask & (<u64>1 << <u64>(bit - 1))) != 0) processCrossCells(hc, <i32>load<i16>(hp, 254));
              if ((bmask & (<u64>1 << <u64>bit)) != 0) processCrossCells(hc, <i32>load<i16>(hp, 256));
              if ((bmask & (<u64>1 << <u64>(bit + 1))) != 0) processCrossCells(hc, <i32>load<i16>(hp, 258));
            }
          } else if (bit == 0) {
            if ((n0 & (<u64>1 << 63)) != 0) processCrossCells(hc, <i32>load<i16>(hp, 254));
            if ((n1 & 1) != 0) processCrossCells(hc, <i32>load<i16>(hp, 256));
            if ((n1 & 2) != 0) processCrossCells(hc, <i32>load<i16>(hp, 258));
          } else {
            if ((n1 & (<u64>1 << 62)) != 0) processCrossCells(hc, <i32>load<i16>(hp, 254));
            if ((n1 & (<u64>1 << 63)) != 0) processCrossCells(hc, <i32>load<i16>(hp, 256));
          }
        }
        store<i16>(hp, -1);
      }
    }

    // 4. SIMD128 i8x16 animation speed-class update (16 entities/iter)
    const controlAnim: u32 = (control >> 4) & 1;
    const vBaseInc: v128 = i8x16.splat(<i8>(1 + controlAnim));
    let ae: u32 = 0;
    for (; ae + 16 <= entities; ae += 16) {
      const aeu: usize = <usize>ae;
      const vx: v128 = v128.load(VXS_OFF + aeu);
      const vy: v128 = v128.load(VYS_OFF + aeu);
      const sp: v128 = v128.and(i8x16.add(i8x16.abs(vx), i8x16.abs(vy)), vMask3);
      const an: v128 = i8x16.add(v128.load(ANIM_OFF + aeu), i8x16.add(sp, vBaseInc));
      v128.store(ANIM_OFF + aeu, an);
    }
    for (; ae < entities; ae++) {
      const aeu: usize = <usize>ae;
      const vx: i32 = <i32>load<i8>(VXS_OFF + aeu);
      const vy: i32 = <i32>load<i8>(VYS_OFF + aeu);
      const ax: u32 = vx < 0 ? <u32>(-vx) : <u32>vx;
      const ay: u32 = vy < 0 ? <u32>(-vy) : <u32>vy;
      store<u8>(ANIM_OFF + aeu, <u8>(<u32>load<u8>(ANIM_OFF + aeu) + 1 + ((ax + ay) & 3) + controlAnim));
    }
    stateMutations += entities;

    if ((frame + 1) % CHECKPOINT_INTERVAL == 0 || frame + 1 == frames) {
      const stateDigest: u32 = canonicalState(entities, false);
      const at: usize = RESULT_OFF + (<usize>(64 + checkpointCount * 3) << 2);
      store<u32>(at, frame + 1, 0);
      store<u32>(at, stateDigest, 4);
      store<u32>(at, pairTests, 8);
      store<u32>(RESULT_OFF + (<usize>(29 + checkpointCount) << 2), collisions);
      checkpointDigest = mix(checkpointDigest, frame + 1);
      checkpointDigest = mix(checkpointDigest, stateDigest);
      checkpointDigest = mix(checkpointDigest, pairTests);
      checkpointCount++;
    }
  }

  store<u32>(RESULT_OFF, canonicalState(entities, true), 0);
  store<u32>(RESULT_OFF, checkpointDigest, 4);
  store<u32>(RESULT_OFF, frames, 16 * 4);
  store<u32>(RESULT_OFF, entities, 17 * 4);
  store<u32>(RESULT_OFF, frames * 3, 18 * 4);
  store<u32>(RESULT_OFF, frames * entities, 19 * 4);
  store<u32>(RESULT_OFF, frames * GRID_CELLS, 20 * 4);
  store<u32>(RESULT_OFF, frames * GRID_CELLS * 5, 21 * 4);
  store<u32>(RESULT_OFF, frames * entities, 22 * 4);
  store<u32>(RESULT_OFF, pairTests, 23 * 4);
  store<u32>(RESULT_OFF, collisions, 24 * 4);
  store<u32>(RESULT_OFF, frames * entities, 25 * 4);
  store<u32>(RESULT_OFF, checkpointCount, 26 * 4);
  store<u32>(RESULT_OFF, controlMutations, 27 * 4);
  store<u32>(RESULT_OFF, stateMutations, 28 * 4);
  return 0;
}
