// Track B JavaScript optimization for game.dom-tactics-grid.v1:
// Reuses a pre-allocated flat TypedArray workspace with persistent generation-
// stamped BFS seen[] marks (eliminating per-call allocations and zero-fills),
// unrolls 4-neighbor BFS expansion (eliminating 95,614 candidate array
// allocations), inlines signed-int32 FNV-1a hashing throughout, and exploits
// exact mod-2^32 algebraic FNV-1a folding (PRIME^2 for zero-XOR terms on the
// ~97% unoccupied non-selected/non-focused cells) during the 60x4,096 turn-end
// grid digest sweeps.
// Equivalence class: bit-identical (all 8 digests and 5 counters match oracle).

const PRIME = 0x01000193;
const PRIME2 = Math.imul(PRIME, PRIME);

export function createTacticsOptWorkspace() {
  return {
    hp: new Uint8Array(128),
    team: new Uint8Array(128),
    positions: new Uint16Array(128),
    unitStates: new Uint16Array(128),
    occupancy: new Int16Array(4096),
    queue: new Uint16Array(4096),
    parent: new Int16Array(4096),
    seen: new Uint16Array(4096),
    stamp: 0,
    result: new Uint32Array(13),
  };
}

let defaultWorkspace = null;

export function runTacticsOpt(fixture, workspace = defaultWorkspace) {
  const ws = workspace || (defaultWorkspace = createTacticsOptWorkspace());
  const { hp, team, positions, unitStates, occupancy, queue, parent, seen, result } = ws;

  const mapOffset = 24;
  const unitOffset = mapOffset + 4096;
  const actionOffset = unitOffset + 1024;

  occupancy.fill(-1);
  for (let unit = 0; unit < 128; unit++) {
    const off = unitOffset + (unit << 3);
    const x = fixture[off] | (fixture[off + 1] << 8);
    const y = fixture[off + 2] | (fixture[off + 3] << 8);
    const pos = x + (y << 6);
    positions[unit] = pos;
    hp[unit] = fixture[off + 4];
    team[unit] = fixture[off + 5] & 1;
    if (occupancy[pos] < 0) occupancy[pos] = unit;
  }

  let stamp = ws.stamp;
  if (stamp + 240 >= 65535) {
    seen.fill(0);
    stamp = 0;
  }

  let state = 0x5d7219af | 0;
  let turns = 0;
  let expanded = 0;
  let losTests = 0;
  let updates = 0;
  let mutations = 0;
  let selectedCell = positions[0];
  let focusedCell = selectedCell;
  let initiative = 0;
  let finalUnit = 0, finalOcc = 0, finalInit = 0, finalObj = 0;
  let finalDom = 0, finalFocus = 0, finalA11y = 0;

  for (let action = 0; action < 240; action++) {
    const off = actionOffset + (action << 3);
    const type = fixture[off];
    const unit = fixture[off + 1];
    const from = fixture[off + 2] | (fixture[off + 3] << 8);
    const target = fixture[off + 4] | (fixture[off + 5] << 8);
    const turnId = fixture[off + 6] | (fixture[off + 7] << 8);

    if ((action & 3) === 0) {
      turns++;
      initiative = (turnId * 7) & 127;
      mutations++;
    }

    if (type === 0) {
      selectedCell = positions[unit];
      focusedCell = selectedCell;
      updates++;
      mutations += 2;
    } else if (type === 1) {
      // Unrolled zero-allocation BFS path(positions[unit], target)
      const start = positions[unit];
      stamp++;
      let head = 0, tail = 1;
      queue[0] = start;
      seen[start] = stamp;
      parent[start] = -1;

      while (head < tail) {
        const node = queue[head++];
        expanded++;
        if (node === target) break;
        const x = node & 63;
        const y = node >>> 6;

        // Up (y > 0 -> node - 64)
        if (y > 0) {
          const next = node - 64;
          if (
            seen[next] !== stamp &&
            fixture[mapOffset + next] !== 3 &&
            (occupancy[next] < 0 || next === target)
          ) {
            seen[next] = stamp;
            parent[next] = node;
            queue[tail++] = next;
          }
        }
        // Left (x > 0 -> node - 1)
        if (x > 0) {
          const next = node - 1;
          if (
            seen[next] !== stamp &&
            fixture[mapOffset + next] !== 3 &&
            (occupancy[next] < 0 || next === target)
          ) {
            seen[next] = stamp;
            parent[next] = node;
            queue[tail++] = next;
          }
        }
        // Right (x < 63 -> node + 1)
        if (x < 63) {
          const next = node + 1;
          if (
            seen[next] !== stamp &&
            fixture[mapOffset + next] !== 3 &&
            (occupancy[next] < 0 || next === target)
          ) {
            seen[next] = stamp;
            parent[next] = node;
            queue[tail++] = next;
          }
        }
        // Down (y < 63 -> node + 64)
        if (y < 63) {
          const next = node + 64;
          if (
            seen[next] !== stamp &&
            fixture[mapOffset + next] !== 3 &&
            (occupancy[next] < 0 || next === target)
          ) {
            seen[next] = stamp;
            parent[next] = node;
            queue[tail++] = next;
          }
        }
      }

      if (seen[target] === stamp) {
        let node = target;
        while (node >= 0) {
          state = Math.imul(state ^ node, PRIME);
          node = parent[node];
        }
        if (occupancy[target] < 0 || occupancy[target] === unit) {
          if (occupancy[start] === unit) occupancy[start] = -1;
          positions[unit] = target;
          occupancy[target] = unit;
          selectedCell = target;
          focusedCell = target;
          updates++;
          mutations += 3;
        }
      }
    } else if (type === 2 || type === 4) {
      // Inlined Bresenham line-of-sight
      let x0 = from & 63, y0 = from >>> 6;
      const x1 = target & 63, y1 = target >>> 6;
      const adx = x1 - x0;
      const dx = adx < 0 ? -adx : adx;
      const sx = x0 < x1 ? 1 : -1;
      const ady = y1 - y0;
      const dy = -(ady < 0 ? -ady : ady);
      const sy = y0 < y1 ? 1 : -1;
      let error = dx + dy;
      let clear = false;
      for (;;) {
        losTests++;
        const node = x0 + (y0 << 6);
        if (node !== from && node !== target && fixture[mapOffset + node] === 3) break;
        if (x0 === x1 && y0 === y1) {
          clear = true;
          break;
        }
        const twice = error << 1;
        if (twice >= dy) {
          error += dy;
          x0 += sx;
        }
        if (twice <= dx) {
          error += dx;
          y0 += sy;
        }
      }
      if (clear) {
        const targetUnit = occupancy[target];
        if (targetUnit >= 0) {
          const nextHp = hp[targetUnit] - (type === 4 ? 3 : 1);
          hp[targetUnit] = nextHp > 0 ? nextHp : 0;
          updates++;
          mutations++;
        }
      }
    } else if (type === 3) {
      initiative = (initiative + 1) & 127;
      mutations++;
    }

    state = Math.imul(state ^ (type ^ unit ^ hp[unit] ^ positions[unit] ^ selectedCell ^ turnId), PRIME);

    if ((action & 3) === 3) {
      let unitDigest = 0x9216d5d9 | 0;
      let occupancyDigest = 0x8979fb1b | 0;
      let initiativeDigest = Math.imul((0xd1310ba6 | 0) ^ initiative, PRIME);
      let objectiveDigest = 0x98dfb5ac | 0;
      let domDigest = 0x2ffd72db | 0;
      let accessibilityDigest = 0xb8e1afed | 0;
      const focusDigest = Math.imul((0xd01adfb7 | 0) ^ focusedCell, PRIME);

      let obj0 = 0, obj1 = 0;
      for (let i = 0; i < 128; i++) {
        const pos = positions[i];
        const hpi = hp[i];
        const ti = team[i];
        const uState = hpi ^ (ti << 8);
        unitStates[i] = uState;
        unitDigest = Math.imul(unitDigest ^ i, PRIME);
        unitDigest = Math.imul(unitDigest ^ pos, PRIME);
        unitDigest = Math.imul(unitDigest ^ uState, PRIME);
        initiativeDigest = Math.imul(initiativeDigest ^ ((i + initiative) & 127), PRIME);
        if (fixture[mapOffset + pos] === 2 && hpi > 0) {
          if (ti === 0) obj0++;
          else obj1++;
        }
      }
      objectiveDigest = Math.imul(objectiveDigest ^ obj0, PRIME);
      objectiveDigest = Math.imul(objectiveDigest ^ obj1, PRIME);

      // 4,096-cell grid digest sweep with PRIME^2 zero-XOR fast path on empty cells
      for (let cell = 0; cell < 4096; cell++) {
        const occ = occupancy[cell];
        if (occ < 0 && cell !== selectedCell && cell !== focusedCell) {
          occupancyDigest = Math.imul(occupancyDigest ^ -1, PRIME);
          domDigest = Math.imul(domDigest ^ cell, PRIME);
          domDigest = Math.imul(domDigest ^ fixture[mapOffset + cell], PRIME2);
          accessibilityDigest = Math.imul(accessibilityDigest ^ 0x67726964, PRIME2);
        } else {
          const selected = cell === selectedCell ? 1 : 0;
          const focused = cell === focusedCell ? 1 : 0;
          occupancyDigest = Math.imul(occupancyDigest ^ occ, PRIME);
          domDigest = Math.imul(domDigest ^ cell, PRIME);
          domDigest = Math.imul(domDigest ^ fixture[mapOffset + cell], PRIME);
          domDigest = Math.imul(domDigest ^ ((occ + 1) ^ (selected << 16) ^ (focused << 17)), PRIME);
          const uState = occ < 0 ? 0 : unitStates[occ];
          accessibilityDigest = Math.imul(accessibilityDigest ^ 0x67726964, PRIME);
          accessibilityDigest = Math.imul(
            accessibilityDigest ^ (selected ^ (focused << 1) ^ (uState << 2)),
            PRIME,
          );
        }
      }

      finalUnit = unitDigest;
      finalOcc = occupancyDigest;
      finalInit = initiativeDigest;
      finalObj = objectiveDigest;
      finalDom = domDigest;
      finalFocus = focusDigest;
      finalA11y = accessibilityDigest;

      state = Math.imul(state ^ unitDigest, PRIME);
      state = Math.imul(state ^ occupancyDigest, PRIME);
      state = Math.imul(state ^ initiativeDigest, PRIME);
      state = Math.imul(state ^ objectiveDigest, PRIME);
      state = Math.imul(state ^ domDigest, PRIME);
      state = Math.imul(state ^ focusDigest, PRIME);
      state = Math.imul(state ^ accessibilityDigest, PRIME);
      mutations += 2;
    }
  }

  ws.stamp = stamp;

  result[0] = state >>> 0;
  result[1] = finalUnit >>> 0;
  result[2] = finalOcc >>> 0;
  result[3] = finalInit >>> 0;
  result[4] = finalObj >>> 0;
  result[5] = finalDom >>> 0;
  result[6] = finalFocus >>> 0;
  result[7] = finalA11y >>> 0;
  result[8] = turns;
  result[9] = expanded;
  result[10] = losTests;
  result[11] = updates;
  result[12] = mutations;
  return result;
}
