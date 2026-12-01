// Track B JavaScript optimization for game.ecs-frame-update.v1:
// Pre-allocates all SoA entity arrays and grid buffers in a reusable workspace,
// hoists per-frame control velocity updates into a step-by-257 loop (eliminating
// per-entity modulo), fuses movement + wall bounce + grid cell insertion,
// replaces the 16,384-cell full grid clear and empty-cell scan with a 512-word
// (16,384-bit) occupied bitset scanned via Math.clz32(word & -word) with bitmask
// neighbor pruning and immediate in-order head[cell] = -1 reset, and inlines
// signed-int32 FNV-1a canonical state hashing without per-entity array allocations.
// Equivalence class: bit-identical (exact stateDigest, checkpointDigest, and all counters).

const GRID_WIDTH = 128;
const GRID_CELLS = 16384;
const CELL_SHIFT = 9;
const CHECKPOINT_INTERVAL = 100;
const PRIME = 0x01000193;

export function createEcsOptWorkspace(maxEntities = 1024) {
  const head = new Int16Array(GRID_CELLS);
  head.fill(-1);
  return {
    maxEntities,
    xs: new Uint16Array(maxEntities),
    ys: new Uint16Array(maxEntities),
    vxs: new Int8Array(maxEntities),
    vys: new Int8Array(maxEntities),
    animations: new Uint8Array(maxEntities),
    radii: new Uint8Array(maxEntities),
    head,
    next: new Int16Array(maxEntities),
    occ: new Uint32Array(GRID_CELLS >>> 5), // 512 u32 words = 4 words per 128-cell row
  };
}

let defaultWorkspace = null;

function hex(v) {
  return (v >>> 0).toString(16).padStart(8, "0");
}

export function runEcsOpt(fixture, workspace = defaultWorkspace) {
  const view = new DataView(fixture.buffer, fixture.byteOffset, fixture.byteLength);
  const entities = view.getUint32(4, true);
  const frames = view.getUint32(8, true);

  let ws = workspace;
  if (!ws || ws.maxEntities < entities) {
    ws = createEcsOptWorkspace(Math.max(1024, entities));
    if (!workspace) defaultWorkspace = ws;
  }
  const { xs, ys, vxs, vys, animations, radii, head, next, occ } = ws;

  let offset = 16;
  for (let e = 0; e < entities; e++) {
    xs[e] = fixture[offset] | (fixture[offset + 1] << 8);
    ys[e] = fixture[offset + 2] | (fixture[offset + 3] << 8);
    vxs[e] = (fixture[offset + 4] << 24) >> 24;
    vys[e] = (fixture[offset + 5] << 24) >> 24;
    animations[e] = fixture[offset + 6];
    radii[e] = fixture[offset + 7];
    offset += 8;
  }

  const traceOffset = 16 + entities * 8;
  let controlMutations = 0;
  let pairTests = 0;
  let collisions = 0;
  let animationUpdates = 0;
  let stateMutations = 0;
  let checkpointDigest = 0x5f356495 | 0;

  const canonicalState = () => {
    let digest = 0x7f4a7c15 | 0;
    for (let e = 0; e < entities; e++) {
      digest = Math.imul(digest ^ e, PRIME);
      digest = Math.imul(digest ^ xs[e], PRIME);
      digest = Math.imul(digest ^ ys[e], PRIME);
      digest = Math.imul(digest ^ (vxs[e] & 0xff), PRIME);
      digest = Math.imul(digest ^ (vys[e] & 0xff), PRIME);
      digest = Math.imul(digest ^ animations[e], PRIME);
      digest = Math.imul(digest ^ radii[e], PRIME);
    }
    return digest >>> 0;
  };

  for (let frame = 0; frame < frames; frame++) {
    const control = fixture[traceOffset + frame];
    const sel = frame % 257;
    const b0 = control & 3;
    const b1 = (control >>> 2) & 3;
    const cX = b0 === 3 ? 0 : b0 - 1;
    const cY = b1 === 3 ? 0 : b1 - 1;

    // Hoisted control velocity updates (only entities with e % 257 === sel)
    for (let e = sel; e < entities; e += 257) {
      let nvx = vxs[e] + cX;
      if (nvx < -16) nvx = -16;
      else if (nvx > 16) nvx = 16;
      vxs[e] = nvx;
      let nvy = vys[e] + cY;
      if (nvy < -16) nvy = -16;
      else if (nvy > 16) nvy = 16;
      vys[e] = nvy;
      controlMutations += 2;
      stateMutations += 2;
    }

    // Fused movement + bounce + grid cell insertion + occupied bitset mark
    let bounceMutations = 0;
    for (let e = 0; e < entities; e++) {
      let x = xs[e] + vxs[e];
      let y = ys[e] + vys[e];
      if ((x >>> 16) !== 0) {
        if (x < 0) x = -x;
        else x = 0x1fffe - x;
        vxs[e] = -vxs[e];
        bounceMutations++;
      }
      if ((y >>> 16) !== 0) {
        if (y < 0) y = -y;
        else y = 0x1fffe - y;
        vys[e] = -vys[e];
        bounceMutations++;
      }
      xs[e] = x;
      ys[e] = y;
      const cell = ((y >>> CELL_SHIFT) << 7) | (x >>> CELL_SHIFT);
      next[e] = head[cell];
      head[cell] = e;
      occ[cell >>> 5] |= 1 << (cell & 31);
    }
    stateMutations += (entities << 1) + bounceMutations;

    // Sparse bitset broadphase in exact row-major (cy, cx) order
    for (let cy = 0; cy < GRID_WIDTH; cy++) {
      const rowWordBase = cy << 2;
      const w0 = occ[rowWordBase];
      const w1 = occ[rowWordBase + 1];
      const w2 = occ[rowWordBase + 2];
      const w3 = occ[rowWordBase + 3];
      if ((w0 | w1 | w2 | w3) === 0) continue;

      const hasNextRow = cy + 1 < GRID_WIDTH;
      const nextRowWordBase = rowWordBase + 4;
      const nw0 = hasNextRow ? occ[nextRowWordBase] : 0;
      const nw1 = hasNextRow ? occ[nextRowWordBase + 1] : 0;
      const nw2 = hasNextRow ? occ[nextRowWordBase + 2] : 0;
      const nw3 = hasNextRow ? occ[nextRowWordBase + 3] : 0;
      const nextRowNonEmpty = (nw0 | nw1 | nw2 | nw3) !== 0;

      for (let wi = 0; wi < 4; wi++) {
        let word = wi === 0 ? w0 : wi === 1 ? w1 : wi === 2 ? w2 : w3;
        if (word === 0) continue;
        occ[rowWordBase + wi] = 0;

        const baseCell = (rowWordBase + wi) << 5;
        const rightWord = wi < 3 ? (wi === 0 ? w1 : wi === 1 ? w2 : w3) : 0;
        const nCurr = wi === 0 ? nw0 : wi === 1 ? nw1 : wi === 2 ? nw2 : nw3;
        const nLeft = wi > 0 ? (wi === 1 ? nw0 : wi === 2 ? nw1 : nw2) : 0;
        const nRight = wi < 3 ? (wi === 0 ? nw1 : wi === 1 ? nw2 : nw3) : 0;
        // Pre-shift next-row bitmask to test all 3 lower neighbors (cx-1, cx, cx+1) in registers
        const nMaskSelf = nCurr;
        const nMaskLeft = (nCurr << 1) | (nLeft >>> 31);
        const nMaskRight = (nCurr >>> 1) | (nRight << 31);
        const nAnyLower = nMaskSelf | nMaskLeft | nMaskRight;

        while (word !== 0) {
          const lsb = word & -word;
          const bit = 31 - Math.clz32(lsb);
          word ^= lsb;
          const cell = baseCell + bit;
          const headCell = head[cell];

          // Same-cell pairs (skip inner loop if single-entity cell!)
          const firstNext = next[headCell];
          if (firstNext >= 0) {
            for (let l = headCell; l >= 0; l = next[l]) {
              const rl = radii[l], xl = xs[l], yl = ys[l];
              for (let r = next[l]; r >= 0; r = next[r]) {
                pairTests++;
                const reach = rl + radii[r];
                const dx = xl - xs[r];
                const dy = yl - ys[r];
                if (dx >= -reach && dx <= reach && dy >= -reach && dy <= reach) {
                  const lvx = vxs[l], lvy = vys[l];
                  vxs[l] = vxs[r]; vys[l] = vys[r];
                  vxs[r] = lvx; vys[r] = lvy;
                  collisions++;
                  stateMutations += 4;
                }
              }
            }
          }

          // Cross-cell neighbor 1: (cx + 1, cy) -> cell + 1
          const hasRight = bit < 31 ? ((word >>> (bit + 1)) & 1) !== 0 : (rightWord & 1) !== 0;
          if (hasRight) {
            const hr = head[cell + 1];
            for (let l = headCell; l >= 0; l = next[l]) {
              const rl = radii[l], xl = xs[l], yl = ys[l];
              for (let r = hr; r >= 0; r = next[r]) {
                pairTests++;
                const reach = rl + radii[r];
                const dx = xl - xs[r];
                const dy = yl - ys[r];
                if (dx >= -reach && dx <= reach && dy >= -reach && dy <= reach) {
                  const lvx = vxs[l], lvy = vys[l];
                  vxs[l] = vxs[r]; vys[l] = vys[r];
                  vxs[r] = lvx; vys[r] = lvy;
                  collisions++;
                  stateMutations += 4;
                }
              }
            }
          }

          if ((nAnyLower & lsb) !== 0) {
            // Cross-cell neighbor 2: (cx - 1, cy + 1) -> cell + 127
            if ((nMaskLeft & lsb) !== 0) {
              const hr = head[cell + 127];
              for (let l = headCell; l >= 0; l = next[l]) {
                const rl = radii[l], xl = xs[l], yl = ys[l];
                for (let r = hr; r >= 0; r = next[r]) {
                  pairTests++;
                  const reach = rl + radii[r];
                  const dx = xl - xs[r];
                  const dy = yl - ys[r];
                  if (dx >= -reach && dx <= reach && dy >= -reach && dy <= reach) {
                    const lvx = vxs[l], lvy = vys[l];
                    vxs[l] = vxs[r]; vys[l] = vys[r];
                    vxs[r] = lvx; vys[r] = lvy;
                    collisions++;
                    stateMutations += 4;
                  }
                }
              }
            }

            // Cross-cell neighbor 3: (cx, cy + 1) -> cell + 128
            if ((nMaskSelf & lsb) !== 0) {
              const hr = head[cell + 128];
              for (let l = headCell; l >= 0; l = next[l]) {
                const rl = radii[l], xl = xs[l], yl = ys[l];
                for (let r = hr; r >= 0; r = next[r]) {
                  pairTests++;
                  const reach = rl + radii[r];
                  const dx = xl - xs[r];
                  const dy = yl - ys[r];
                  if (dx >= -reach && dx <= reach && dy >= -reach && dy <= reach) {
                    const lvx = vxs[l], lvy = vys[l];
                    vxs[l] = vxs[r]; vys[l] = vys[r];
                    vxs[r] = lvx; vys[r] = lvy;
                    collisions++;
                    stateMutations += 4;
                  }
                }
              }
            }

            // Cross-cell neighbor 4: (cx + 1, cy + 1) -> cell + 129
            if ((nMaskRight & lsb) !== 0) {
              const hr = head[cell + 129];
              for (let l = headCell; l >= 0; l = next[l]) {
                const rl = radii[l], xl = xs[l], yl = ys[l];
                for (let r = hr; r >= 0; r = next[r]) {
                  pairTests++;
                  const reach = rl + radii[r];
                  const dx = xl - xs[r];
                  const dy = yl - ys[r];
                  if (dx >= -reach && dx <= reach && dy >= -reach && dy <= reach) {
                    const lvx = vxs[l], lvy = vys[l];
                    vxs[l] = vxs[r]; vys[l] = vys[r];
                    vxs[r] = lvx; vys[r] = lvy;
                    collisions++;
                    stateMutations += 4;
                  }
                }
              }
            }
          }

          // Immediate in-order reset: cell is never referenced again this frame
          head[cell] = -1;
        }
      }
    }

    // Animation update
    const cAnimPlus1 = ((control >>> 4) & 1) + 1;
    for (let e = 0; e < entities; e++) {
      const vx = vxs[e];
      const vy = vys[e];
      const speed = ((vx < 0 ? -vx : vx) + (vy < 0 ? -vy : vy)) & 3;
      animations[e] = (animations[e] + cAnimPlus1 + speed) & 0xff;
    }
    animationUpdates += entities;
    stateMutations += entities;

    if ((frame + 1) % CHECKPOINT_INTERVAL === 0 || frame + 1 === frames) {
      const sd = canonicalState();
      checkpointDigest = Math.imul(checkpointDigest ^ (frame + 1), PRIME);
      checkpointDigest = Math.imul(checkpointDigest ^ sd, PRIME);
      checkpointDigest = Math.imul(checkpointDigest ^ pairTests, PRIME);
    }
  }

  const stateDigest = canonicalState();
  return {
    stateDigest: hex(stateDigest),
    checkpointDigest: hex(checkpointDigest),
    pairTests,
    collisions,
    animationUpdates,
    controlMutations,
    stateMutations,
  };
}
