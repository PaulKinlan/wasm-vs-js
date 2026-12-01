// ecs_frame_update.ts — AssemblyScript multilang kernel for
// game.ecs-frame-update.v1.
//
// Exact mirror of ecs_frame_update.c and engine.js runEcsJavaScript:
// per-frame control velocity deltas, wall-bounce movement, 128x128 spatial-grid
// collision (same-cell + 4 cross-cell neighbours), animation speed-class update,
// FNV-1a (PRIME 0x01000193) canonical state + checkpoint digests, and full
// counter set.
//
// Zero static data segments, zero heap allocations; fixed linear-memory layout
// inside 16 MiB (256 pages).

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

const INPUT_OFF: usize = 1024; // 82,000 bytes
const RESULT_OFF: usize = 86016; // 60,128 * 4 = 240,512 bytes
const XS_OFF: usize = 327680; // 10,000 * 2 = 20,000 bytes
const YS_OFF: usize = 348160; // 20,000 bytes
const VXS_OFF: usize = 368640; // 10,000 bytes
const VYS_OFF: usize = 378880; // 10,000 bytes
const ANIM_OFF: usize = 389120; // 10,000 bytes
const RADII_OFF: usize = 399360; // 10,000 bytes
const HEADS_OFF: usize = 409600; // 16,384 * 4 = 65,536 bytes
const NEXT_OFF: usize = 475136; // 10,000 * 4 = 40,000 bytes (ends 515,136)

let pair_tests: u32 = 0;
let collisions: u32 = 0;
let state_mutations: u32 = 0;

export function input_ptr(): u32 {
  return <u32>INPUT_OFF;
}

export function result_ptr(): u32 {
  return <u32>RESULT_OFF;
}

@inline
function read32(at: u32): u32 {
  const p: usize = INPUT_OFF + <usize>at;
  return (<u32>load<u8>(p)) |
    ((<u32>load<u8>(p + 1)) << 8) |
    ((<u32>load<u8>(p + 2)) << 16) |
    ((<u32>load<u8>(p + 3)) << 24);
}

@inline
function mix(hash: u32, value: u32): u32 {
  return (hash ^ value) * PRIME;
}

@inline
function absolute8(value: i8): u32 {
  const v: i32 = <i32>value;
  return v < 0 ? <u32>(-v) : <u32>v;
}

@inline
function clampVelocity(value: i32): i8 {
  if (value < -16) return -16;
  if (value > 16) return 16;
  return <i8>value;
}

@inline
function controlDelta(bits: u32): i32 {
  return bits == 3 ? 0 : (<i32>bits) - 1;
}

function canonicalState(entities: u32, writeState: bool): u32 {
  let digest: u32 = 0x7f4a7c15;
  for (let entity: u32 = 0; entity < entities; entity++) {
    const v0: u32 = <u32>load<u16>(XS_OFF + (<usize>entity) * 2);
    const v1: u32 = <u32>load<u16>(YS_OFF + (<usize>entity) * 2);
    const v2: u32 = <u32>load<u8>(VXS_OFF + <usize>entity);
    const v3: u32 = <u32>load<u8>(VYS_OFF + <usize>entity);
    const v4: u32 = <u32>load<u8>(ANIM_OFF + <usize>entity);
    const v5: u32 = <u32>load<u8>(RADII_OFF + <usize>entity);
    digest = mix(digest, entity);
    digest = mix(digest, v0);
    digest = mix(digest, v1);
    digest = mix(digest, v2);
    digest = mix(digest, v3);
    digest = mix(digest, v4);
    digest = mix(digest, v5);
    if (writeState) {
      const base: usize = RESULT_OFF + (<usize>(RESULT_STATE_OFFSET + entity * 6)) * 4;
      store<u32>(base, v0);
      store<u32>(base + 4, v1);
      store<u32>(base + 8, v2);
      store<u32>(base + 12, v3);
      store<u32>(base + 16, v4);
      store<u32>(base + 20, v5);
    }
  }
  return digest;
}

function processPair(left: u32, right: u32): void {
  pair_tests++;
  const reach: i32 = (<i32>load<u8>(RADII_OFF + <usize>left)) +
    (<i32>load<u8>(RADII_OFF + <usize>right));
  const dx: i32 = (<i32>load<u16>(XS_OFF + (<usize>left) * 2)) -
    (<i32>load<u16>(XS_OFF + (<usize>right) * 2));
  const dy: i32 = (<i32>load<u16>(YS_OFF + (<usize>left) * 2)) -
    (<i32>load<u16>(YS_OFF + (<usize>right) * 2));
  if (dx < -reach || dx > reach || dy < -reach || dy > reach) return;
  const leftVx: i8 = load<i8>(VXS_OFF + <usize>left);
  const leftVy: i8 = load<i8>(VYS_OFF + <usize>left);
  store<i8>(VXS_OFF + <usize>left, load<i8>(VXS_OFF + <usize>right));
  store<i8>(VYS_OFF + <usize>left, load<i8>(VYS_OFF + <usize>right));
  store<i8>(VXS_OFF + <usize>right, leftVx);
  store<i8>(VYS_OFF + <usize>right, leftVy);
  collisions++;
  state_mutations += 4;
}

function processCrossCells(leftCell: u32, rightCell: u32): void {
  let left: i32 = load<i32>(HEADS_OFF + (<usize>leftCell) * 4);
  while (left >= 0) {
    let right: i32 = load<i32>(HEADS_OFF + (<usize>rightCell) * 4);
    while (right >= 0) {
      processPair(<u32>left, <u32>right);
      right = load<i32>(NEXT_OFF + (<usize>right) * 4);
    }
    left = load<i32>(NEXT_OFF + (<usize>left) * 4);
  }
}

export function run(length: u32): i32 {
  if (length < 16 || length > INPUT_CAPACITY || read32(0) != ECS_MAGIC) return 1;
  const entities: u32 = read32(4);
  const frames: u32 = read32(8);
  if (entities < 2 || entities > MAX_ENTITIES || frames < 1 || frames > MAX_FRAMES) return 2;
  if (length != 16 + entities * 8 + frames) return 3;

  for (let index: u32 = 0; index < RESULT_WORDS; index++) {
    store<u32>(RESULT_OFF + (<usize>index) * 4, 0);
  }

  let offset: u32 = 16;
  for (let entity: u32 = 0; entity < entities; entity++) {
    const p: usize = INPUT_OFF + <usize>offset;
    const x: u16 = <u16>((<u32>load<u8>(p)) | ((<u32>load<u8>(p + 1)) << 8));
    const y: u16 = <u16>((<u32>load<u8>(p + 2)) | ((<u32>load<u8>(p + 3)) << 8));
    store<u16>(XS_OFF + (<usize>entity) * 2, x);
    store<u16>(YS_OFF + (<usize>entity) * 2, y);
    store<i8>(VXS_OFF + <usize>entity, load<i8>(p + 4));
    store<i8>(VYS_OFF + <usize>entity, load<i8>(p + 5));
    store<u8>(ANIM_OFF + <usize>entity, load<u8>(p + 6));
    store<u8>(RADII_OFF + <usize>entity, load<u8>(p + 7));
    offset += 8;
  }

  const traceOffset: u32 = 16 + entities * 8;
  let movementUpdates: u32 = 0;
  let controlMutations: u32 = 0;
  let animationUpdates: u32 = 0;
  let checkpointCount: u32 = 0;
  let checkpointDigest: u32 = 0x5f356495;
  pair_tests = 0;
  collisions = 0;
  state_mutations = 0;

  for (let frame: u32 = 0; frame < frames; frame++) {
    const control: u32 = <u32>load<u8>(INPUT_OFF + <usize>(traceOffset + frame));
    const selectedRemainder: u32 = frame % 257;
    const controlX: i32 = controlDelta(control & 3);
    const controlY: i32 = controlDelta((control >>> 2) & 3);

    for (let entity: u32 = 0; entity < entities; entity++) {
      let vx: i8 = load<i8>(VXS_OFF + <usize>entity);
      let vy: i8 = load<i8>(VYS_OFF + <usize>entity);
      if (entity % 257 == selectedRemainder) {
        vx = clampVelocity((<i32>vx) + controlX);
        vy = clampVelocity((<i32>vy) + controlY);
        store<i8>(VXS_OFF + <usize>entity, vx);
        store<i8>(VYS_OFF + <usize>entity, vy);
        controlMutations += 2;
        state_mutations += 2;
      }
      let x: i32 = (<i32>load<u16>(XS_OFF + (<usize>entity) * 2)) + (<i32>vx);
      let y: i32 = (<i32>load<u16>(YS_OFF + (<usize>entity) * 2)) + (<i32>vy);
      if (x < 0) {
        x = -x;
        vx = <i8>(-(<i32>vx));
        store<i8>(VXS_OFF + <usize>entity, vx);
        state_mutations++;
      } else if (x > 65535) {
        x = 131070 - x;
        vx = <i8>(-(<i32>vx));
        store<i8>(VXS_OFF + <usize>entity, vx);
        state_mutations++;
      }
      if (y < 0) {
        y = -y;
        vy = <i8>(-(<i32>vy));
        store<i8>(VYS_OFF + <usize>entity, vy);
        state_mutations++;
      } else if (y > 65535) {
        y = 131070 - y;
        vy = <i8>(-(<i32>vy));
        store<i8>(VYS_OFF + <usize>entity, vy);
        state_mutations++;
      }
      store<u16>(XS_OFF + (<usize>entity) * 2, <u16>x);
      store<u16>(YS_OFF + (<usize>entity) * 2, <u16>y);
      movementUpdates++;
      state_mutations += 2;
    }

    for (let cell: u32 = 0; cell < GRID_CELLS; cell++) {
      store<i32>(HEADS_OFF + (<usize>cell) * 4, -1);
    }
    for (let entity: u32 = 0; entity < entities; entity++) {
      const cell: u32 =
        ((<u32>load<u16>(YS_OFF + (<usize>entity) * 2)) >>> CELL_SHIFT) * GRID_WIDTH +
        ((<u32>load<u16>(XS_OFF + (<usize>entity) * 2)) >>> CELL_SHIFT);
      const cellPtr: usize = HEADS_OFF + (<usize>cell) * 4;
      store<i32>(NEXT_OFF + (<usize>entity) * 4, load<i32>(cellPtr));
      store<i32>(cellPtr, <i32>entity);
    }

    for (let cellY: u32 = 0; cellY < GRID_WIDTH; cellY++) {
      for (let cellX: u32 = 0; cellX < GRID_WIDTH; cellX++) {
        const cell: u32 = cellY * GRID_WIDTH + cellX;
        let left: i32 = load<i32>(HEADS_OFF + (<usize>cell) * 4);
        while (left >= 0) {
          let right: i32 = load<i32>(NEXT_OFF + (<usize>left) * 4);
          while (right >= 0) {
            processPair(<u32>left, <u32>right);
            right = load<i32>(NEXT_OFF + (<usize>right) * 4);
          }
          left = load<i32>(NEXT_OFF + (<usize>left) * 4);
        }
        if (cellX + 1 < GRID_WIDTH) processCrossCells(cell, cell + 1);
        if (cellY + 1 < GRID_WIDTH && cellX > 0) {
          processCrossCells(cell, cell + GRID_WIDTH - 1);
        }
        if (cellY + 1 < GRID_WIDTH) processCrossCells(cell, cell + GRID_WIDTH);
        if (cellY + 1 < GRID_WIDTH && cellX + 1 < GRID_WIDTH) {
          processCrossCells(cell, cell + GRID_WIDTH + 1);
        }
      }
    }

    const controlAnim: u32 = (control >>> 4) & 1;
    for (let entity: u32 = 0; entity < entities; entity++) {
      const speedClass: u32 = (
        absolute8(load<i8>(VXS_OFF + <usize>entity)) +
        absolute8(load<i8>(VYS_OFF + <usize>entity))
      ) & 3;
      const prevAnim: u32 = <u32>load<u8>(ANIM_OFF + <usize>entity);
      store<u8>(ANIM_OFF + <usize>entity, <u8>(prevAnim + 1 + speedClass + controlAnim));
      animationUpdates++;
      state_mutations++;
    }

    if ((frame + 1) % CHECKPOINT_INTERVAL == 0 || frame + 1 == frames) {
      const stateDigest: u32 = canonicalState(entities, false);
      const at: u32 = 64 + checkpointCount * 3;
      store<u32>(RESULT_OFF + (<usize>at) * 4, frame + 1);
      store<u32>(RESULT_OFF + (<usize>(at + 1)) * 4, stateDigest);
      store<u32>(RESULT_OFF + (<usize>(at + 2)) * 4, pair_tests);
      store<u32>(RESULT_OFF + (<usize>(29 + checkpointCount)) * 4, collisions);
      checkpointDigest = mix(checkpointDigest, frame + 1);
      checkpointDigest = mix(checkpointDigest, stateDigest);
      checkpointDigest = mix(checkpointDigest, pair_tests);
      checkpointCount++;
    }
  }

  store<u32>(RESULT_OFF + 0, canonicalState(entities, true));
  store<u32>(RESULT_OFF + 4, checkpointDigest);
  store<u32>(RESULT_OFF + 16 * 4, frames);
  store<u32>(RESULT_OFF + 17 * 4, entities);
  store<u32>(RESULT_OFF + 18 * 4, frames * 3);
  store<u32>(RESULT_OFF + 19 * 4, movementUpdates);
  store<u32>(RESULT_OFF + 20 * 4, frames * GRID_CELLS);
  store<u32>(RESULT_OFF + 21 * 4, frames * GRID_CELLS * 5);
  store<u32>(RESULT_OFF + 22 * 4, frames * entities);
  store<u32>(RESULT_OFF + 23 * 4, pair_tests);
  store<u32>(RESULT_OFF + 24 * 4, collisions);
  store<u32>(RESULT_OFF + 25 * 4, animationUpdates);
  store<u32>(RESULT_OFF + 26 * 4, checkpointCount);
  store<u32>(RESULT_OFF + 27 * 4, controlMutations);
  store<u32>(RESULT_OFF + 28 * 4, state_mutations);
  return 0;
}
