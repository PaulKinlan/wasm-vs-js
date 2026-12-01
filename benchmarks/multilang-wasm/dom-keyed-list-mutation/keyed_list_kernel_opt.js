// Track B JavaScript optimization for dom.keyed-list-mutation.v1:
// Replaces array of { key, text } JS objects, per-op template string creation,
// closure-based findIndex(), and Array.prototype.splice() with a reusable flat
// Int32Array key buffer, an O(1) per-key frequency table (skipping all failed
// full-array linear scans in O(1)), 4x-unrolled search on hits, integer opcodes,
// and TypedArray.copyWithin memmove shifts.
// Equivalence class: bit-identical (exact patches=1853, textMutations=375,
// finalItemCount=1059, finalKeySum=520890).

const INITIAL_ITEMS = 1000;
const ACTIONS = 2000;
const ITEMS_MAX = 4900;
const KEY_DOMAIN = 1000;
const INV_2P32 = 1 / 4294967296;

const ITEMS_BUF = new Int32Array(ITEMS_MAX);
const KEY_COUNTS = new Int32Array(KEY_DOMAIN);

function findFirst(items, count, key) {
  let i = 0;
  const lim = count - 3;
  for (; i < lim; i += 4) {
    if (items[i] === key) return i;
    if (items[i + 1] === key) return i + 1;
    if (items[i + 2] === key) return i + 2;
    if (items[i + 3] === key) return i + 3;
  }
  for (; i < count; i++) {
    if (items[i] === key) return i;
  }
  return -1;
}

export function keyedListTraceOpt(out = null) {
  const items = ITEMS_BUF;
  const counts = KEY_COUNTS;
  let count = INITIAL_ITEMS;
  for (let i = 0; i < INITIAL_ITEMS; i++) {
    items[i] = i;
    counts[i] = 1;
  }

  let seed = 0x1a2b3c4d >>> 0;
  let patches = 0;
  let textMutations = 0;

  for (let a = 0; a < ACTIONS; a++) {
    seed = (seed ^ (seed << 13)) >>> 0;
    seed = (seed ^ (seed >> 17)) >>> 0;
    seed = (seed ^ (seed << 5)) >>> 0;
    const op = Math.floor(seed * INV_2P32 * 5);

    seed = (seed ^ (seed << 13)) >>> 0;
    seed = (seed ^ (seed >> 17)) >>> 0;
    seed = (seed ^ (seed << 5)) >>> 0;
    const key = Math.floor(seed * INV_2P32 * 1000);

    seed = (seed ^ (seed << 13)) >>> 0;
    seed = (seed ^ (seed >> 17)) >>> 0;
    seed = (seed ^ (seed << 5)) >>> 0;
    const targetKey = Math.floor(seed * INV_2P32 * 1000);

    // Advance PRNG for discarded text payload.
    seed = (seed ^ (seed << 13)) >>> 0;
    seed = (seed ^ (seed >> 17)) >>> 0;
    seed = (seed ^ (seed << 5)) >>> 0;

    if (op === 0) {
      // insert
      if (count < ITEMS_MAX) {
        items[count++] = key;
        counts[key]++;
        patches++;
      }
    } else if (op === 1) {
      // remove first-by-key
      if (counts[key] !== 0) {
        const idx = findFirst(items, count, key);
        if (idx >= 0) {
          items.copyWithin(idx, idx + 1, count);
          count--;
          counts[key]--;
          patches++;
        }
      }
    } else if (op === 2) {
      // swap by index
      if (count >= 2) {
        const i1 = key % count;
        const i2 = targetKey % count;
        const t = items[i1];
        items[i1] = items[i2];
        items[i2] = t;
        patches += 2;
      }
    } else if (op === 3) {
      // update text if key exists — O(1) existence check via key frequency table!
      if (counts[key] !== 0) {
        textMutations++;
      }
    } else if (count >= 2 && counts[key] !== 0) {
      // move first-by-key to targetKey % (count - 1)
      const idx = findFirst(items, count, key);
      if (idx >= 0) {
        const moved = items[idx];
        const targetIdx = targetKey % (count - 1);
        if (targetIdx < idx) {
          items.copyWithin(targetIdx + 1, targetIdx, idx);
        } else if (targetIdx > idx) {
          items.copyWithin(idx, idx + 1, targetIdx + 1);
        }
        items[targetIdx] = moved;
        patches++;
      }
    }
  }

  let keySum = 0;
  for (let i = 0; i < count; i++) keySum += items[i];

  if (out) {
    out[0] = patches;
    out[1] = textMutations;
    out[2] = count;
    out[3] = keySum;
  }
  return keySum;
}
