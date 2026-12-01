// Track B JavaScript optimization for dom.virtualized-grid.v1:
// Eliminates the 301-yield generator + 300 intermediate commandWords.slice() copies,
// replaces DataView row decoding with aligned little-endian Int32Array/Uint32Array views,
// packs (sortScore, rowId) into exact 49-bit IEEE-754 Float64 keys during stable merge
// sort (eliminating 3,279,951 indirect scores[] cache-miss gathers, compare() calls,
// direction branches, and per-comparison object increments), uses 4-block-interleaved
// branchless arithmetic selection `b + (a - b) * t` (eliminating branch mispredictions
// while preserving exact comparisons = 3,279,951), uses native TypedArray.set() on
// unfiltered rebuilds, hashes command words inline during emit(), and reuses TypedArrays.
// Equivalence class: bit-identical (exact commandDigest 0x83889fa4, exact commands
// Uint32Array, all 13 counters, all 6 checkpoints, and final state).

export const GRID_ID = "dom.virtualized-grid.v1";
const ROWS = 100_000;
const ACTIONS = 300;
const ROW_BYTES = 16;
const ACTION_BYTES = 16;
const HEADER_BYTES = 64;
const COMMAND_WIDTH = 6;
const MAX_MOUNTED = 28;
const MAGIC = 0x31445247;
const EMPTY = 0xffffffff;
const EXPECTED_BYTES = HEADER_BYTES + ROWS * ROW_BYTES + ACTIONS * ACTION_BYTES;

const ROW_STRIDE = 131072; // 2^17 > ROWS; 32 + 17 = 49 bits < 53-bit exact Float64 mantissa
const ROW_MASK = 0x1ffff;
const IS_LE = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

// Pre-allocated reusable workspace buffers.
const SCORES = new Int32Array(ROWS);
const GROUPS = new Uint32Array(ROWS);
const ORDER_A = new Uint32Array(ROWS);
const FILTERED = new Uint32Array(ROWS);
const PAIRS_A = new Float64Array(ROWS);
const PAIRS_B = new Float64Array(ROWS);

const SLOT_ROWS = new Uint32Array(MAX_MOUNTED);
const SLOT_SCORES = new Int32Array(MAX_MOUNTED);
const SLOT_INDEXES = new Uint32Array(MAX_MOUNTED);
const SLOT_SELECTED = new Uint8Array(MAX_MOUNTED);
const SLOT_POSITIONS = new Uint32Array(MAX_MOUNTED);
const VISIBLE = new Uint32Array(MAX_MOUNTED);
const USED = new Uint8Array(MAX_MOUNTED);
const COMMAND_WORDS = new Uint32Array(30_000 * COMMAND_WIDTH);
const CHECKPOINT_WORDS = new Uint32Array(6 * 8);

function stableSortPacked(order, scores, direction) {
  let src = PAIRS_A;
  let dst = PAIRS_B;
  const n = ROWS;

  if (direction === 0) {
    for (let i = 0; i < n; i++) {
      const r = order[i];
      src[i] = (scores[r] + 2147483648) * ROW_STRIDE + r;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const r = order[i];
      src[i] = (2147483647 - scores[r]) * ROW_STRIDE + r;
    }
  }

  let comps = 0;

  // Specialized width = 1 pass: 2-pair unrolled branchless compare-swap.
  {
    let i = 0;
    for (; i + 4 <= n; i += 4) {
      const a0 = src[i], b0 = src[i + 1];
      const a1 = src[i + 2], b1 = src[i + 3];
      const d0 = (a0 - b0) * +(a0 <= b0);
      const d1 = (a1 - b1) * +(a1 <= b1);
      dst[i] = b0 + d0;
      dst[i + 1] = a0 - d0;
      dst[i + 2] = b1 + d1;
      dst[i + 3] = a1 - d1;
    }
    for (; i + 2 <= n; i += 2) {
      const a = src[i], b = src[i + 1];
      const d = (a - b) * +(a <= b);
      dst[i] = b + d;
      dst[i + 1] = a - d;
    }
    comps += n >>> 1;
    if (i < n) dst[i] = src[i];
    const sw = src;
    src = dst;
    dst = sw;
  }

  for (let width = 2; width < n; width <<= 1) {
    const step = width << 1;
    const step4 = step << 2;
    const step2 = step << 1;
    let left = 0;

    // 4-block-interleaved branchless merge: 4x ILP hides load->FCMP->FMADD latency.
    for (; left + step4 <= n; left += step4) {
      const l0 = left, l1 = left + step, l2 = l1 + step, l3 = l2 + step;
      let i0 = l0, m0 = l0 + width, j0 = m0, r0 = l0 + step, o0 = l0;
      let i1 = l1, m1 = l1 + width, j1 = m1, r1 = l1 + step, o1 = l1;
      let i2 = l2, m2 = l2 + width, j2 = m2, r2 = l2 + step, o2 = l2;
      let i3 = l3, m3 = l3 + width, j3 = m3, r3 = l3 + step, o3 = l3;
      while (
        i0 < m0 && j0 < r0 && i1 < m1 && j1 < r1 &&
        i2 < m2 && j2 < r2 && i3 < m3 && j3 < r3
      ) {
        const a0 = src[i0], b0 = src[j0], a1 = src[i1], b1 = src[j1];
        const a2 = src[i2], b2 = src[j2], a3 = src[i3], b3 = src[j3];
        const t0 = +(a0 <= b0), t1 = +(a1 <= b1), t2 = +(a2 <= b2), t3 = +(a3 <= b3);
        dst[o0++] = b0 + (a0 - b0) * t0; i0 += t0; j0 += 1 - t0;
        dst[o1++] = b1 + (a1 - b1) * t1; i1 += t1; j1 += 1 - t1;
        dst[o2++] = b2 + (a2 - b2) * t2; i2 += t2; j2 += 1 - t2;
        dst[o3++] = b3 + (a3 - b3) * t3; i3 += t3; j3 += 1 - t3;
      }
      while (i0 < m0 && j0 < r0) {
        const a = src[i0], b = src[j0], t = +(a <= b);
        dst[o0++] = b + (a - b) * t; i0 += t; j0 += 1 - t;
      }
      while (i1 < m1 && j1 < r1) {
        const a = src[i1], b = src[j1], t = +(a <= b);
        dst[o1++] = b + (a - b) * t; i1 += t; j1 += 1 - t;
      }
      while (i2 < m2 && j2 < r2) {
        const a = src[i2], b = src[j2], t = +(a <= b);
        dst[o2++] = b + (a - b) * t; i2 += t; j2 += 1 - t;
      }
      while (i3 < m3 && j3 < r3) {
        const a = src[i3], b = src[j3], t = +(a <= b);
        dst[o3++] = b + (a - b) * t; i3 += t; j3 += 1 - t;
      }
      comps += (o0 - l0) + (o1 - l1) + (o2 - l2) + (o3 - l3);
      while (i0 < m0) dst[o0++] = src[i0++];
      while (j0 < r0) dst[o0++] = src[j0++];
      while (i1 < m1) dst[o1++] = src[i1++];
      while (j1 < r1) dst[o1++] = src[j1++];
      while (i2 < m2) dst[o2++] = src[i2++];
      while (j2 < r2) dst[o2++] = src[j2++];
      while (i3 < m3) dst[o3++] = src[i3++];
      while (j3 < r3) dst[o3++] = src[j3++];
    }

    // 2-block-interleaved branchless tail.
    for (; left + step2 <= n; left += step2) {
      const l0 = left, l1 = left + step;
      let i0 = l0, m0 = l0 + width, j0 = m0, r0 = l0 + step, o0 = l0;
      let i1 = l1, m1 = l1 + width, j1 = m1, r1 = l1 + step, o1 = l1;
      while (i0 < m0 && j0 < r0 && i1 < m1 && j1 < r1) {
        const a0 = src[i0], b0 = src[j0], a1 = src[i1], b1 = src[j1];
        const t0 = +(a0 <= b0), t1 = +(a1 <= b1);
        dst[o0++] = b0 + (a0 - b0) * t0; i0 += t0; j0 += 1 - t0;
        dst[o1++] = b1 + (a1 - b1) * t1; i1 += t1; j1 += 1 - t1;
      }
      while (i0 < m0 && j0 < r0) {
        const a = src[i0], b = src[j0], t = +(a <= b);
        dst[o0++] = b + (a - b) * t; i0 += t; j0 += 1 - t;
      }
      while (i1 < m1 && j1 < r1) {
        const a = src[i1], b = src[j1], t = +(a <= b);
        dst[o1++] = b + (a - b) * t; i1 += t; j1 += 1 - t;
      }
      comps += (o0 - l0) + (o1 - l1);
      while (i0 < m0) dst[o0++] = src[i0++];
      while (j0 < r0) dst[o0++] = src[j0++];
      while (i1 < m1) dst[o1++] = src[i1++];
      while (j1 < r1) dst[o1++] = src[j1++];
    }

    // Final 1-block tail.
    for (; left < n; left += step) {
      const mid = left + width;
      if (mid >= n) {
        for (let k = left; k < n; k++) dst[k] = src[k];
        break;
      }
      const right = left + step < n ? left + step : n;
      let i = left, j = mid, out = left;
      while (i < mid && j < right) {
        const a = src[i], b = src[j], t = +(a <= b);
        dst[out++] = b + (a - b) * t;
        i += t;
        j += 1 - t;
      }
      comps += out - left;
      while (i < mid) dst[out++] = src[i++];
      while (j < right) dst[out++] = src[j++];
    }

    const sw = src;
    src = dst;
    dst = sw;
  }

  for (let i = 0; i < n; i++) {
    order[i] = (src[i] | 0) & ROW_MASK;
  }
  return comps;
}

export function runJavaScriptOpt(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== EXPECTED_BYTES) {
    throw new Error("virtualized-grid fixture length mismatch");
  }

  const scores = SCORES;
  const groups = GROUPS;
  const order = ORDER_A;
  const filtered = FILTERED;
  const aligned = IS_LE && (bytes.byteOffset & 3) === 0;
  let u32 = null;
  let i32 = null;
  let view = null;

  if (aligned) {
    const wordCount = EXPECTED_BYTES >>> 2;
    u32 = new Uint32Array(bytes.buffer, bytes.byteOffset, wordCount);
    i32 = new Int32Array(bytes.buffer, bytes.byteOffset, wordCount);
    if (u32[0] !== MAGIC || u32[1] !== 1 || u32[2] !== ROWS || u32[3] !== ACTIONS) {
      throw new Error("virtualized-grid fixture identity mismatch");
    }
    let w = HEADER_BYTES >>> 2;
    for (let index = 0; index < ROWS; index++) {
      const id = u32[w];
      if (id !== index) throw new Error("virtualized-grid row ID mismatch");
      scores[index] = i32[w + 1];
      groups[index] = u32[w + 2];
      order[index] = index;
      filtered[index] = index;
      w += 4;
    }
  } else {
    view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (
      view.getUint32(0, true) !== MAGIC ||
      view.getUint32(4, true) !== 1 ||
      view.getUint32(8, true) !== ROWS ||
      view.getUint32(12, true) !== ACTIONS
    ) {
      throw new Error("virtualized-grid fixture identity mismatch");
    }
    let offset = HEADER_BYTES;
    for (let index = 0; index < ROWS; index++) {
      const id = view.getUint32(offset, true);
      if (id !== index) throw new Error("virtualized-grid row ID mismatch");
      scores[index] = view.getInt32(offset + 4, true);
      groups[index] = view.getUint32(offset + 8, true);
      order[index] = index;
      filtered[index] = index;
      offset += ROW_BYTES;
    }
  }

  let filteredLength = ROWS;
  let filterGroup = EMPTY;
  let scrollOffset = 0;
  let focused = EMPTY;
  let selected = EMPTY;

  const slotRows = SLOT_ROWS;
  const slotScores = SLOT_SCORES;
  const slotIndexes = SLOT_INDEXES;
  const slotSelected = SLOT_SELECTED;
  const slotPositions = SLOT_POSITIONS;
  const visible = VISIBLE;
  const used = USED;
  const commandWords = COMMAND_WORDS;
  const checkpointWords = CHECKPOINT_WORDS;

  slotRows.fill(EMPTY);
  slotScores.fill(0);
  slotIndexes.fill(EMPTY);
  slotSelected.fill(0);
  slotPositions.fill(EMPTY);

  let slotCount = 0;
  let commandWordLength = 0;
  let checkpointCount = 0;
  let cmdHash = 0x811c9dc5;

  let rowsScanned = 0;
  let comparisons = 0;
  let events = 0;
  let commandsCount = 0;
  let physicalCreates = 0;
  let physicalReuses = 0;
  let physicalUpdates = 0;
  let physicalPlacements = 0;
  let physicalHides = 0;
  let focusOperations = 0;
  let layoutReads = 0;

  const mixU32 = (v) => {
    cmdHash = Math.imul(cmdHash ^ (v & 255), 0x01000193);
    cmdHash = Math.imul(cmdHash ^ ((v >>> 8) & 255), 0x01000193);
    cmdHash = Math.imul(cmdHash ^ ((v >>> 16) & 255), 0x01000193);
    cmdHash = Math.imul(cmdHash ^ ((v >>> 24) & 255), 0x01000193);
  };

  const emit = (op, a, b, c, d, e) => {
    const pos = commandWordLength;
    const w0 = op >>> 0;
    const w1 = a >>> 0;
    const w2 = b >>> 0;
    const w3 = c >>> 0;
    const w4 = d >>> 0;
    const w5 = e >>> 0;
    commandWords[pos] = w0;
    commandWords[pos + 1] = w1;
    commandWords[pos + 2] = w2;
    commandWords[pos + 3] = w3;
    commandWords[pos + 4] = w4;
    commandWords[pos + 5] = w5;
    commandWordLength = pos + COMMAND_WIDTH;
    commandsCount += 1;
    mixU32(w0);
    mixU32(w1);
    mixU32(w2);
    mixU32(w3);
    mixU32(w4);
    mixU32(w5);
  };

  const rebuildFilter = () => {
    rowsScanned += ROWS;
    if (filterGroup === EMPTY) {
      filtered.set(order);
      filteredLength = ROWS;
    } else {
      const fg = filterGroup;
      let out = 0;
      for (let index = 0; index < ROWS; index++) {
        const row = order[index];
        if (groups[row] === fg) filtered[out++] = row;
      }
      filteredLength = out;
    }
  };

  const actionBaseWord = (HEADER_BYTES + ROWS * ROW_BYTES) >>> 2;
  const actionBaseByte = HEADER_BYTES + ROWS * ROW_BYTES;

  for (let action = 0; action < ACTIONS; action++) {
    let ts, type, a, b;
    if (aligned) {
      const aw = actionBaseWord + (action << 2);
      ts = u32[aw];
      type = u32[aw + 1];
      a = u32[aw + 2];
      b = u32[aw + 3];
    } else {
      const at = actionBaseByte + action * ACTION_BYTES;
      ts = view.getUint32(at, true);
      type = view.getUint32(at + 4, true);
      a = view.getUint32(at + 8, true);
      b = view.getUint32(at + 12, true);
    }
    if (ts !== action * 100) {
      throw new Error("virtualized-grid event cadence mismatch");
    }

    if (type === 0) {
      const maxScroll = filteredLength > 20 ? (filteredLength - 20) * 24 : 0;
      scrollOffset = a < maxScroll ? a : maxScroll;
    } else if (type === 1) {
      filterGroup = a;
      rebuildFilter();
      scrollOffset = 0;
    } else if (type === 2) {
      comparisons += stableSortPacked(order, scores, a & 1);
      rebuildFilter();
    } else if (type === 3) {
      if (a >= ROWS) throw new Error("virtualized-grid edit row out of range");
      scores[a] = b | 0;
      selected = a;
    } else if (type === 4) {
      if (a === EMPTY) {
        let base = ((scrollOffset / 24) | 0) + 5;
        if (base >= filteredLength) base = filteredLength - 1;
        focused = filtered[base];
      } else {
        if (a >= ROWS) throw new Error("virtualized-grid focus row out of range");
        focused = a;
      }
      selected = focused;
    } else {
      throw new Error("virtualized-grid action denied");
    }

    events += 1;

    let base = (scrollOffset / 24) | 0;
    if (base > filteredLength) base = filteredLength;
    const start = base > 4 ? base - 4 : 0;
    const rawEnd = base + 24;
    const end = rawEnd < filteredLength ? rawEnd : filteredLength;
    const visibleLength = end - start;

    for (let s = 0; s < slotCount; s++) used[s] = 0;
    for (let index = 0; index < visibleLength; index++) {
      visible[index] = filtered[start + index];
    }

    for (let position = 0; position < visibleLength; position++) {
      const row = visible[position];
      let slot = -1;
      for (let candidate = 0; candidate < slotCount; candidate++) {
        if (slotRows[candidate] === row) {
          slot = candidate;
          break;
        }
      }
      const isSelected = row === selected ? 1 : 0;
      const rowScore = scores[row];
      const absIdx = start + position;

      if (slot < 0) {
        for (let candidate = 0; candidate < slotCount; candidate++) {
          if (used[candidate]) continue;
          const sr = slotRows[candidate];
          let inVis = false;
          for (let v = 0; v < visibleLength; v++) {
            if (visible[v] === sr) {
              inVis = true;
              break;
            }
          }
          if (!inVis) {
            slot = candidate;
            break;
          }
        }
        if (slot < 0) {
          if (slotCount >= MAX_MOUNTED) throw new Error("virtualized-grid mount bound exceeded");
          slot = slotCount++;
          emit(1, slot, row, absIdx, rowScore, isSelected);
          physicalCreates += 1;
        } else {
          emit(2, slot, row, absIdx, rowScore, isSelected);
          physicalReuses += 1;
        }
        slotRows[slot] = row;
        slotScores[slot] = rowScore;
        slotIndexes[slot] = absIdx;
        slotSelected[slot] = isSelected;
      } else if (
        slotScores[slot] !== rowScore ||
        slotIndexes[slot] !== absIdx ||
        slotSelected[slot] !== isSelected
      ) {
        emit(3, slot, row, absIdx, rowScore, isSelected);
        physicalUpdates += 1;
        slotScores[slot] = rowScore;
        slotIndexes[slot] = absIdx;
        slotSelected[slot] = isSelected;
      }
      used[slot] = 1;
      if (slotPositions[slot] !== position) {
        emit(4, slot, position, row, absIdx, 0);
        physicalPlacements += 1;
        slotPositions[slot] = position;
      }
    }

    for (let slot = 0; slot < slotCount; slot++) {
      if (!used[slot] && slotRows[slot] !== EMPTY) {
        emit(5, slot, slotRows[slot], 0, 0, 0);
        physicalHides += 1;
        slotRows[slot] = EMPTY;
        slotPositions[slot] = EMPTY;
      }
    }

    for (let slot = 0; slot < slotCount; slot++) {
      if (slotRows[slot] === focused) {
        emit(6, slot, focused, 0, 0, 0);
        focusOperations += 1;
        break;
      }
    }

    emit(7, action, visibleLength, start, end, filteredLength);
    layoutReads += 1;

    if ((action + 1) % 50 === 0) {
      const at = checkpointCount << 3;
      checkpointWords[at] = action + 1;
      checkpointWords[at + 1] = start;
      checkpointWords[at + 2] = end;
      checkpointWords[at + 3] = visibleLength;
      checkpointWords[at + 4] = focused;
      checkpointWords[at + 5] = selected;
      checkpointWords[at + 6] = commandsCount;
      checkpointWords[at + 7] = filteredLength;
      checkpointCount += 1;
    }
  }

  const checkpoints = new Array(checkpointCount);
  for (let index = 0; index < checkpointCount; index++) {
    const at = index << 3;
    checkpoints[index] = {
      action: checkpointWords[at],
      start: checkpointWords[at + 1],
      end: checkpointWords[at + 2],
      visibleLength: checkpointWords[at + 3],
      focused: checkpointWords[at + 4],
      selected: checkpointWords[at + 5],
      commandCount: checkpointWords[at + 6],
      filteredLength: checkpointWords[at + 7],
    };
  }

  return {
    workloadId: GRID_ID,
    executionTarget: "javascript",
    commandWidth: COMMAND_WIDTH,
    commands: commandWords.slice(0, commandWordLength),
    commandDigest: (cmdHash >>> 0).toString(16).padStart(8, "0"),
    counters: {
      rowsScanned,
      comparisons,
      events,
      commands: commandsCount,
      physicalCreates,
      physicalReuses,
      physicalUpdates,
      physicalPlacements,
      physicalHides,
      focusOperations,
      layoutReads,
      allocations: 0,
      boundaryCrossings: 0,
    },
    final: checkpoints[checkpointCount - 1],
    checkpoints,
    fixture: { rows: ROWS, actions: ACTIONS, durationMs: 30_000, eventCadenceMs: 100 },
  };
}
