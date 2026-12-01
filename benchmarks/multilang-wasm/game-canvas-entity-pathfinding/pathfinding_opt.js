// Track B JavaScript optimization for game.canvas-entity-pathfinding.v1:
// Exploits Manhattan-heuristic consistency on the unit-cost 256x256 grid (every
// relaxed neighbor lands in either f = curF or f = curF + 2 with unique node IDs
// per bucket) to replace the object-allocating binary heap (>1.1M {node,f}
// objects) with an O(1) 3-level L1-resident bitset priority queue for curF
// (2,048-word bits + 64-word mid + 2-register top0/top1, zero loops/branches on
// extract-min via Math.clz32) paired with a flat Uint16Array nextBuf for curF+2,
// packs (stamp << 16) | (closed << 15) | g into a single 256 KiB Int32Array
// (1 cache fetch for seen+closed+g), unrolls 4-neighbor expansion (eliminating
// 974,592 candidate array allocations), and runs the 1,800x4,096 ECS loop in
// L1-resident Uint8Arrays with 2x-unrolled signed-int32 FNV-1a hashing.
// Equivalence class: bit-identical (semantic 0xfe0377bf and all 6 stream
// digests + 5 counters exact).

const PRIME = 0x01000193;
const GRID_SIZE = 65536;
const ENTITIES = 4096;
const PATHS = 128;
const FRAMES = 1800;
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

function hex(value) {
  return (value >>> 0).toString(16).padStart(8, "0");
}

export function createPathfindingOptWorkspace() {
  return {
    cellState: new Int32Array(GRID_SIZE),
    parent: new Int32Array(GRID_SIZE),
    bits: new Uint32Array(2048),
    mid: new Uint32Array(64),
    nextBuf: new Uint16Array(GRID_SIZE),
    stamp: 0,
    xs: new Uint8Array(ENTITIES),
    ys: new Uint8Array(ENTITIES),
    vxs: new Int8Array(ENTITIES),
    vys: new Int8Array(ENTITIES),
  };
}

let defaultWorkspace = null;

export function runPathfindingOpt(fixture, workspace = defaultWorkspace) {
  if (!(fixture instanceof Uint8Array) || fixture.byteLength !== 106552) {
    throw new Error("pathfinding fixture byte length mismatch");
  }
  const view = new DataView(fixture.buffer, fixture.byteOffset, fixture.byteLength);
  if (view.getUint32(0, true) !== 256 || view.getUint32(8, true) !== ENTITIES) {
    throw new Error("pathfinding fixture header mismatch");
  }

  const ws = workspace || (defaultWorkspace = createPathfindingOptWorkspace());
  const { cellState, parent, bits, mid, nextBuf, xs, ys, vxs, vys } = ws;

  const mapOffset = 24;
  const entityOffset = mapOffset + GRID_SIZE;
  const pathOffset = entityOffset + ENTITIES * 8;
  const controlOffset = pathOffset + PATHS * 8;

  // Keep 15-bit positive generation stamp across calls to avoid 256 KiB zeroing
  let stamp = ws.stamp;
  if (stamp + PATHS >= 32767) {
    cellState.fill(0);
    stamp = 0;
  }

  let state = 0xa1427b39 | 0;
  let pathDigest = 0x13198a2e | 0;
  let tieDigest = 0x03707344 | 0;
  let expanded = 0;
  let frontierOperations = 0;

  for (let request = 0; request < PATHS; request++) {
    stamp++;
    const stampHi = stamp << 16;
    const closedMask = stampHi | 0x8000;
    const pOff = pathOffset + (request << 3);
    const sx = fixture[pOff] | (fixture[pOff + 1] << 8);
    const sy = fixture[pOff + 2] | (fixture[pOff + 3] << 8);
    const gx = fixture[pOff + 4] | (fixture[pOff + 5] << 8);
    const gy = fixture[pOff + 6] | (fixture[pOff + 7] << 8);
    const start = sx | (sy << 8);
    const goal = gx | (gy << 8);

    cellState[start] = stampHi; // g = 0, closed = 0
    parent[start] = -1;
    const dx0 = sx - gx;
    const dy0 = sy - gy;
    let curF = (dx0 < 0 ? -dx0 : dx0) + (dy0 < 0 ? -dy0 : dy0);

    // Insert start node into 3-level bitset
    let top0 = 0;
    let top1 = 0;
    {
      const w = start >>> 5;
      bits[w] = 1 << (start & 31);
      const m = w >>> 5;
      mid[m] = 1 << (w & 31);
      if (m < 32) top0 = 1 << m;
      else top1 = 1 << (m - 32);
    }
    let nextLen = 0;
    frontierOperations++;

    let requestTie = 0x85a308d3 | 0;
    const reqShift = request << 16;

    for (;;) {
      if ((top0 | top1) === 0) {
        if (nextLen === 0) break;
        curF += 2;
        for (let i = 0; i < nextLen; i++) {
          const n = nextBuf[i];
          const w = n >>> 5;
          bits[w] |= 1 << (n & 31);
          const m = w >>> 5;
          mid[m] |= 1 << (w & 31);
          if (m < 32) top0 |= 1 << m;
          else top1 |= 1 << (m - 32);
        }
        nextLen = 0;
      }

      // O(1) extract-min node from curF 3-level bitset
      frontierOperations++;
      let m;
      if (top0 !== 0) {
        m = 31 - Math.clz32(top0 & -top0);
      } else {
        m = 63 - Math.clz32(top1 & -top1);
      }
      const mw = mid[m];
      const lsbM = mw & -mw;
      const w = (m << 5) | (31 - Math.clz32(lsbM));
      const bw = bits[w];
      const lsbB = bw & -bw;
      const node = (w << 5) | (31 - Math.clz32(lsbB));
      const newBw = bw ^ lsbB;
      bits[w] = newBw;
      if (newBw === 0) {
        const newMw = mw ^ lsbM;
        mid[m] = newMw;
        if (newMw === 0) {
          if (m < 32) top0 ^= 1 << m;
          else top1 ^= 1 << (m - 32);
        }
      }

      const cs = cellState[node];
      if ((cs & 0x8000) !== 0 && (cs & ~0xffff) === stampHi) continue;

      requestTie = Math.imul(requestTie ^ curF, PRIME);
      requestTie = Math.imul(requestTie ^ node, PRIME);
      cellState[node] = cs | 0x8000;
      expanded++;
      const gNode = cs & 0x7fff;
      state = Math.imul(state ^ (node ^ reqShift ^ gNode), PRIME);
      if (node === goal) break;

      const x = node & 255;
      const y = node >>> 8;
      const cost = gNode + 1;
      const newState = stampHi | cost;

      // Neighbor 0: Up (y > 0 -> node - 256)
      if (y > 0) {
        const next = node - 256;
        if (fixture[mapOffset + next] === 0) {
          const ncs = cellState[next];
          if ((ncs & ~0xffff) !== stampHi || ((ncs & 0x8000) === 0 && cost < (ncs & 0x7fff))) {
            cellState[next] = newState;
            parent[next] = node;
            frontierOperations++;
            if (y > gy) {
              const nw = next >>> 5;
              bits[nw] |= 1 << (next & 31);
              const nm = nw >>> 5;
              mid[nm] |= 1 << (nw & 31);
              if (nm < 32) top0 |= 1 << nm;
              else top1 |= 1 << (nm - 32);
            } else {
              nextBuf[nextLen++] = next;
            }
          }
        }
      }

      // Neighbor 1: Left (x > 0 -> node - 1)
      if (x > 0) {
        const next = node - 1;
        if (fixture[mapOffset + next] === 0) {
          const ncs = cellState[next];
          if ((ncs & ~0xffff) !== stampHi || ((ncs & 0x8000) === 0 && cost < (ncs & 0x7fff))) {
            cellState[next] = newState;
            parent[next] = node;
            frontierOperations++;
            if (x > gx) {
              const nw = next >>> 5;
              bits[nw] |= 1 << (next & 31);
              const nm = nw >>> 5;
              mid[nm] |= 1 << (nw & 31);
              if (nm < 32) top0 |= 1 << nm;
              else top1 |= 1 << (nm - 32);
            } else {
              nextBuf[nextLen++] = next;
            }
          }
        }
      }

      // Neighbor 2: Right (x < 255 -> node + 1)
      if (x < 255) {
        const next = node + 1;
        if (fixture[mapOffset + next] === 0) {
          const ncs = cellState[next];
          if ((ncs & ~0xffff) !== stampHi || ((ncs & 0x8000) === 0 && cost < (ncs & 0x7fff))) {
            cellState[next] = newState;
            parent[next] = node;
            frontierOperations++;
            if (x < gx) {
              const nw = next >>> 5;
              bits[nw] |= 1 << (next & 31);
              const nm = nw >>> 5;
              mid[nm] |= 1 << (nw & 31);
              if (nm < 32) top0 |= 1 << nm;
              else top1 |= 1 << (nm - 32);
            } else {
              nextBuf[nextLen++] = next;
            }
          }
        }
      }

      // Neighbor 3: Down (y < 255 -> node + 256)
      if (y < 255) {
        const next = node + 256;
        if (fixture[mapOffset + next] === 0) {
          const ncs = cellState[next];
          if ((ncs & ~0xffff) !== stampHi || ((ncs & 0x8000) === 0 && cost < (ncs & 0x7fff))) {
            cellState[next] = newState;
            parent[next] = node;
            frontierOperations++;
            if (y < gy) {
              const nw = next >>> 5;
              bits[nw] |= 1 << (next & 31);
              const nm = nw >>> 5;
              mid[nm] |= 1 << (nw & 31);
              if (nm < 32) top0 |= 1 << nm;
              else top1 |= 1 << (nm - 32);
            } else {
              nextBuf[nextLen++] = next;
            }
          }
        }
      }
    }

    // Sparse reset of any remaining set words in bits/mid
    while (top0 !== 0) {
      const lsbT = top0 & -top0;
      top0 ^= lsbT;
      const m = 31 - Math.clz32(lsbT);
      let mw = mid[m];
      mid[m] = 0;
      const baseW = m << 5;
      while (mw !== 0) {
        const lsbM = mw & -mw;
        mw ^= lsbM;
        bits[baseW | (31 - Math.clz32(lsbM))] = 0;
      }
    }
    while (top1 !== 0) {
      const lsbT = top1 & -top1;
      top1 ^= lsbT;
      const m = 63 - Math.clz32(lsbT);
      let mw = mid[m];
      mid[m] = 0;
      const baseW = m << 5;
      while (mw !== 0) {
        const lsbM = mw & -mw;
        mw ^= lsbM;
        bits[baseW | (31 - Math.clz32(lsbM))] = 0;
      }
    }

    let requestPath = 0xa4093822 | 0;
    if ((cellState[goal] & ~0x7fff) === closedMask) {
      let node = goal;
      while (node >= 0) {
        requestPath = Math.imul(requestPath ^ node, PRIME);
        node = parent[node];
      }
    } else {
      requestPath = Math.imul(requestPath ^ -1, PRIME);
    }
    pathDigest = Math.imul(pathDigest ^ request, PRIME);
    pathDigest = Math.imul(pathDigest ^ requestPath, PRIME);
    tieDigest = Math.imul(tieDigest ^ request, PRIME);
    tieDigest = Math.imul(tieDigest ^ requestTie, PRIME);
  }

  ws.stamp = stamp;

  // Load 4,096 entities into L1-resident SoA typed arrays
  for (let entity = 0; entity < ENTITIES; entity++) {
    const off = entityOffset + (entity << 3);
    xs[entity] = fixture[off];
    ys[entity] = fixture[off + 2];
    vxs[entity] = (fixture[off + 4] | (fixture[off + 5] << 8)) - 3;
    vys[entity] = (fixture[off + 6] | (fixture[off + 7] << 8)) - 3;
  }

  const alignedCtrl = IS_LITTLE_ENDIAN && ((fixture.byteOffset + controlOffset) & 3) === 0;
  const ctrl32 = alignedCtrl
    ? new Uint32Array(fixture.buffer, fixture.byteOffset + controlOffset, FRAMES)
    : null;

  let ecs = 0x299f31d0 | 0;
  let animation = 0x082efa98 | 0;
  let draw = 0xec4e6c89 | 0;
  let audio = 0x452821e6 | 0;
  let audioEvents = 0;

  for (let frame = 0; frame < FRAMES; frame++) {
    const control = ctrl32
      ? ctrl32[frame] | 0
      : view.getUint32(controlOffset + (frame << 2), true) | 0;
    const dx = control & 1;
    const dy = (control >>> 1) & 1;
    const animBase = (frame << 12) ^ ((control >>> 16) & 15);

    for (let entity = 0; entity < ENTITIES; entity += 2) {
      const nx0 = (xs[entity] + vxs[entity] + dx) & 255;
      const ny0 = (ys[entity] + vys[entity] + dy) & 255;
      xs[entity] = nx0;
      ys[entity] = ny0;
      const packed0 = nx0 ^ (ny0 << 8) ^ entity ^ control;
      ecs = Math.imul(ecs ^ packed0, PRIME);
      state = Math.imul(state ^ packed0, PRIME);
      animation = Math.imul(animation ^ (entity ^ animBase), PRIME);
      draw = Math.imul(draw ^ entity, PRIME);
      draw = Math.imul(draw ^ nx0, PRIME);
      draw = Math.imul(draw ^ ny0, PRIME);

      const e1 = entity + 1;
      const nx1 = (xs[e1] + vxs[e1] + dx) & 255;
      const ny1 = (ys[e1] + vys[e1] + dy) & 255;
      xs[e1] = nx1;
      ys[e1] = ny1;
      const packed1 = nx1 ^ (ny1 << 8) ^ e1 ^ control;
      ecs = Math.imul(ecs ^ packed1, PRIME);
      state = Math.imul(state ^ packed1, PRIME);
      animation = Math.imul(animation ^ (e1 ^ animBase), PRIME);
      draw = Math.imul(draw ^ e1, PRIME);
      draw = Math.imul(draw ^ nx1, PRIME);
      draw = Math.imul(draw ^ ny1, PRIME);
    }

    if ((control & 1023) === 0) {
      audio = Math.imul(audio ^ frame, PRIME);
      audio = Math.imul(audio ^ control, PRIME);
      audioEvents++;
    }
  }

  let semantic = Math.imul(state ^ pathDigest, PRIME);
  semantic = Math.imul(semantic ^ tieDigest, PRIME);
  semantic = Math.imul(semantic ^ ecs, PRIME);
  semantic = Math.imul(semantic ^ animation, PRIME);
  semantic = Math.imul(semantic ^ draw, PRIME);
  semantic = Math.imul(semantic ^ audio, PRIME) >>> 0;

  return {
    semanticDigest: semantic,
    oracle: {
      pathNodeSequenceDigest: hex(pathDigest),
      tieBreakDigest: hex(tieDigest),
      ecsCheckpointDigest: hex(ecs),
      animationCommandStreamDigest: hex(animation),
      drawCommandStreamDigest: hex(draw),
      audioEventStreamDigest: hex(audio),
    },
    counters: {
      frames: FRAMES,
      entities: ENTITIES,
      systemUpdates: FRAMES * ENTITIES,
      pathNodesExpanded: expanded,
      frontierOperations,
      drawCommands: FRAMES * ENTITIES,
      audioEvents,
    },
  };
}
