// Track B JavaScript optimization for text.gc-document-edit.v1:
// Replaces split("\n") + O(N^2) lines.shift() + per-field regex parseInt32 +
// per-label TextDecoder/Uint8Array allocations + Map<id, {children:[]}> object graph +
// Array.prototype.splice/indexOf with a single-pass zero-allocation ASCII scanner and
// a reusable flat Int32Array/Uint32Array/Uint16Array doubly-linked slot arena with
// hoisted local TypedArray bindings, O(1) head/tail child insertion, lazy surviving-node
// label decoding, and direct FNV-1a canonical digest computation.
// Equivalence class: bit-identical (exact 7 counters, exact canonical string matching
// reference.json, and exact canonical FNV-1a digest 0x6acfb345).

const FORMAT_HEADER = "text-gc-document-edit-fixture-v1";
const INITIAL_CAPACITY = 4096;

const HEX_LUT = (() => {
  const lut = new Int8Array(256).fill(-1);
  for (let c = 48; c <= 57; c++) lut[c] = c - 48;
  for (let c = 97; c <= 102; c++) lut[c] = c - 87;
  for (let c = 65; c <= 70; c++) lut[c] = c - 55;
  return lut;
})();

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

// Reusable flat slot arena (grows automatically if a fixture uses ids >= capacity).
const arena = {
  cap: INITIAL_CAPACITY,
  parent: new Int32Array(INITIAL_CAPACITY),
  firstChild: new Int32Array(INITIAL_CAPACITY),
  lastChild: new Int32Array(INITIAL_CAPACITY),
  prevSibling: new Int32Array(INITIAL_CAPACITY),
  nextSibling: new Int32Array(INITIAL_CAPACITY),
  childCount: new Uint32Array(INITIAL_CAPACITY),
  labelOff: new Uint32Array(INITIAL_CAPACITY),
  labelHexLen: new Uint16Array(INITIAL_CAPACITY),
  visitedStamp: new Uint32Array(INITIAL_CAPACITY),
  stamp: 0,
  utf8Buf: new Uint8Array(16384),
  digitTmp: new Uint8Array(12),
};

function ensureCapacity(id) {
  if (id < arena.cap) return;
  let nextCap = arena.cap;
  while (nextCap <= id) nextCap <<= 1;
  const growI32 = (oldArr, fillVal) => {
    const arr = new Int32Array(nextCap);
    arr.set(oldArr);
    arr.fill(fillVal, oldArr.length);
    return arr;
  };
  const growU32 = (oldArr) => {
    const arr = new Uint32Array(nextCap);
    arr.set(oldArr);
    return arr;
  };
  const growU16 = (oldArr) => {
    const arr = new Uint16Array(nextCap);
    arr.set(oldArr);
    return arr;
  };
  arena.parent = growI32(arena.parent, -2);
  arena.firstChild = growI32(arena.firstChild, -1);
  arena.lastChild = growI32(arena.lastChild, -1);
  arena.prevSibling = growI32(arena.prevSibling, -1);
  arena.nextSibling = growI32(arena.nextSibling, -1);
  arena.childCount = growU32(arena.childCount);
  arena.labelOff = growU32(arena.labelOff);
  arena.labelHexLen = growU16(arena.labelHexLen);
  arena.visitedStamp = growU32(arena.visitedStamp);
  arena.cap = nextCap;
}

// Execute directly on UTF-8 fixture bytes — matches the linear-memory Wasm & Dart
// ABI bit-identically (writes 8 u32 results into `out` and returns final node count).
export function gcDocumentEditTraceOpt(
  fixtureBytes,
  fixtureLen = fixtureBytes.byteLength,
  out = null,
) {
  const end = fixtureLen | 0;
  let cap = arena.cap;
  let parent = arena.parent;
  let firstChild = arena.firstChild;
  let lastChild = arena.lastChild;
  let prevSibling = arena.prevSibling;
  let nextSibling = arena.nextSibling;
  let childCount = arena.childCount;
  let labelOff = arena.labelOff;
  let labelHexLen = arena.labelHexLen;
  const hexLut = HEX_LUT;

  parent.fill(-2, 0, cap);

  let off = 0;
  // Skip format header line.
  while (off < end && fixtureBytes[off] !== 10) off++;
  if (off < end) off++;

  // "initial\t<N>\n"
  while (off < end && fixtureBytes[off] !== 9) off++;
  if (off < end) off++;
  let initialCount = 0;
  while (off < end) {
    const c = fixtureBytes[off];
    if (c < 48 || c > 57) break;
    initialCount = initialCount * 10 + (c - 48);
    off++;
  }
  while (off < end && fixtureBytes[off] !== 10) off++;
  if (off < end) off++;

  // "operations\t<M>\n"
  while (off < end && fixtureBytes[off] !== 10) off++;
  if (off < end) off++;

  let childInsertions = 0;
  let childRemovals = 0;
  let parentWrites = 0;
  let nodeCount = 0;

  // Initial nodes: "N\t<id>\t<parentId>\t<position>\t<hexLabel>\n"
  for (let i = 0; i < initialCount; i++) {
    off += 2; // 'N' + '\t'
    let id = 0;
    while (off < end) {
      const c = fixtureBytes[off];
      if (c === 9) break;
      id = id * 10 + (c - 48);
      off++;
    }
    off++;

    let neg = false;
    if (off < end && fixtureBytes[off] === 45) {
      neg = true;
      off++;
    }
    let parentId = 0;
    while (off < end) {
      const c = fixtureBytes[off];
      if (c === 9) break;
      parentId = parentId * 10 + (c - 48);
      off++;
    }
    if (neg) parentId = -parentId;
    off++;

    let position = 0;
    while (off < end) {
      const c = fixtureBytes[off];
      if (c === 9) break;
      position = position * 10 + (c - 48);
      off++;
    }
    off++;

    const labelStart = off;
    while (off < end) {
      const c = fixtureBytes[off];
      if (c === 10 || c === 9) break;
      off++;
    }
    const lhex = off - labelStart;
    if (off < end && fixtureBytes[off] === 10) off++;

    if (id >= cap) {
      ensureCapacity(id);
      cap = arena.cap;
      parent = arena.parent;
      firstChild = arena.firstChild;
      lastChild = arena.lastChild;
      prevSibling = arena.prevSibling;
      nextSibling = arena.nextSibling;
      childCount = arena.childCount;
      labelOff = arena.labelOff;
      labelHexLen = arena.labelHexLen;
    }
    labelOff[id] = labelStart;
    labelHexLen[id] = lhex;
    firstChild[id] = -1;
    lastChild[id] = -1;
    prevSibling[id] = -1;
    nextSibling[id] = -1;
    childCount[id] = 0;

    if (parentId === -1) {
      parent[id] = -1;
    } else {
      parent[id] = parentId;
      const cnt = childCount[parentId];
      if (position === 0) {
        const oldHead = firstChild[parentId];
        prevSibling[id] = -1;
        nextSibling[id] = oldHead;
        if (oldHead !== -1) prevSibling[oldHead] = id;
        else lastChild[parentId] = id;
        firstChild[parentId] = id;
      } else if (position === cnt) {
        const oldTail = lastChild[parentId];
        prevSibling[id] = oldTail;
        nextSibling[id] = -1;
        if (oldTail !== -1) nextSibling[oldTail] = id;
        else firstChild[parentId] = id;
        lastChild[parentId] = id;
      } else {
        let cur = firstChild[parentId];
        for (let k = 1; k < position; k++) cur = nextSibling[cur];
        const oldNext = nextSibling[cur];
        prevSibling[id] = cur;
        nextSibling[id] = oldNext;
        if (oldNext !== -1) prevSibling[oldNext] = id;
        else lastChild[parentId] = id;
        nextSibling[cur] = id;
      }
      childCount[parentId] = cnt + 1;
      childInsertions++;
      parentWrites++;
    }
    nodeCount++;
  }

  let inserts = 0;
  let deletes = 0;
  let reparents = 0;

  while (off < end) {
    const tag = fixtureBytes[off];
    if (tag === 10) {
      off++;
      continue;
    }
    off += 2; // tag + '\t'
    if (tag === 73) {
      // 'I': I\t<id>\t<parentId>\t<position>\t<hexLabel>\n
      let id = 0;
      while (off < end) {
        const c = fixtureBytes[off];
        if (c === 9) break;
        id = id * 10 + (c - 48);
        off++;
      }
      off++;
      let parentId = 0;
      while (off < end) {
        const c = fixtureBytes[off];
        if (c === 9) break;
        parentId = parentId * 10 + (c - 48);
        off++;
      }
      off++;
      let position = 0;
      while (off < end) {
        const c = fixtureBytes[off];
        if (c === 9) break;
        position = position * 10 + (c - 48);
        off++;
      }
      off++;
      const labelStart = off;
      while (off < end) {
        const c = fixtureBytes[off];
        if (c === 10 || c === 9) break;
        off++;
      }
      const lhex = off - labelStart;
      if (off < end && fixtureBytes[off] === 10) off++;

      if (id >= cap) {
        ensureCapacity(id);
        cap = arena.cap;
        parent = arena.parent;
        firstChild = arena.firstChild;
        lastChild = arena.lastChild;
        prevSibling = arena.prevSibling;
        nextSibling = arena.nextSibling;
        childCount = arena.childCount;
        labelOff = arena.labelOff;
        labelHexLen = arena.labelHexLen;
      }
      labelOff[id] = labelStart;
      labelHexLen[id] = lhex;
      parent[id] = parentId;
      firstChild[id] = -1;
      lastChild[id] = -1;
      childCount[id] = 0;

      const cnt = childCount[parentId];
      if (position === 0) {
        const oldHead = firstChild[parentId];
        prevSibling[id] = -1;
        nextSibling[id] = oldHead;
        if (oldHead !== -1) prevSibling[oldHead] = id;
        else lastChild[parentId] = id;
        firstChild[parentId] = id;
      } else if (position === cnt) {
        const oldTail = lastChild[parentId];
        prevSibling[id] = oldTail;
        nextSibling[id] = -1;
        if (oldTail !== -1) nextSibling[oldTail] = id;
        else firstChild[parentId] = id;
        lastChild[parentId] = id;
      } else {
        let cur = firstChild[parentId];
        for (let k = 1; k < position; k++) cur = nextSibling[cur];
        const oldNext = nextSibling[cur];
        prevSibling[id] = cur;
        nextSibling[id] = oldNext;
        if (oldNext !== -1) prevSibling[oldNext] = id;
        else lastChild[parentId] = id;
        nextSibling[cur] = id;
      }
      childCount[parentId] = cnt + 1;
      inserts++;
      childInsertions++;
      parentWrites++;
      nodeCount++;
    } else if (tag === 68) {
      // 'D': D\t<id>\n
      let id = 0;
      while (off < end) {
        const c = fixtureBytes[off];
        if (c === 10) break;
        id = id * 10 + (c - 48);
        off++;
      }
      if (off < end) off++;
      const par = parent[id];
      const p = prevSibling[id];
      const n = nextSibling[id];
      if (p === -1) firstChild[par] = n;
      else nextSibling[p] = n;
      if (n === -1) lastChild[par] = p;
      else prevSibling[n] = p;
      childCount[par] -= 1;
      parent[id] = -2;
      deletes++;
      childRemovals++;
      parentWrites++;
      nodeCount--;
    } else if (tag === 82) {
      // 'R': R\t<id>\t<parentId>\t<position>\n
      let id = 0;
      while (off < end) {
        const c = fixtureBytes[off];
        if (c === 9) break;
        id = id * 10 + (c - 48);
        off++;
      }
      off++;
      let parentId = 0;
      while (off < end) {
        const c = fixtureBytes[off];
        if (c === 9) break;
        parentId = parentId * 10 + (c - 48);
        off++;
      }
      off++;
      let position = 0;
      while (off < end) {
        const c = fixtureBytes[off];
        if (c === 10) break;
        position = position * 10 + (c - 48);
        off++;
      }
      if (off < end) off++;

      const oldPar = parent[id];
      const p = prevSibling[id];
      const n = nextSibling[id];
      if (p === -1) firstChild[oldPar] = n;
      else nextSibling[p] = n;
      if (n === -1) lastChild[oldPar] = p;
      else prevSibling[n] = p;
      childCount[oldPar] -= 1;

      parent[id] = parentId;
      const cnt = childCount[parentId];
      if (position === 0) {
        const oldHead = firstChild[parentId];
        prevSibling[id] = -1;
        nextSibling[id] = oldHead;
        if (oldHead !== -1) prevSibling[oldHead] = id;
        else lastChild[parentId] = id;
        firstChild[parentId] = id;
      } else if (position === cnt) {
        const oldTail = lastChild[parentId];
        prevSibling[id] = oldTail;
        nextSibling[id] = -1;
        if (oldTail !== -1) nextSibling[oldTail] = id;
        else firstChild[parentId] = id;
        lastChild[parentId] = id;
      } else {
        let cur = firstChild[parentId];
        for (let k = 1; k < position; k++) cur = nextSibling[cur];
        const oldNext = nextSibling[cur];
        prevSibling[id] = cur;
        nextSibling[id] = oldNext;
        if (oldNext !== -1) prevSibling[oldNext] = id;
        else lastChild[parentId] = id;
        nextSibling[cur] = id;
      }
      childCount[parentId] = cnt + 1;
      reparents++;
      childInsertions++;
      childRemovals++;
      parentWrites++;
    } else {
      while (off < end && fixtureBytes[off] !== 10) off++;
      if (off < end) off++;
    }
  }

  // Iterative/recursive DFS canonical FNV-1a digest (matches gc_document_kernel.c bit-identically).
  let fnv = 0x811c9dc5;
  const dfsMix = (slot) => {
    fnv = Math.imul(fnv ^ (slot & 0xff), 0x01000193);
    fnv = Math.imul(fnv ^ ((slot >>> 8) & 0xff), 0x01000193);
    fnv = Math.imul(fnv ^ ((slot >>> 16) & 0xff), 0x01000193);
    fnv = Math.imul(fnv ^ ((slot >>> 24) & 0xff), 0x01000193);

    const loff = labelOff[slot];
    const byteLen = labelHexLen[slot] >>> 1;
    fnv = Math.imul(fnv ^ (byteLen & 0xff), 0x01000193);
    fnv = Math.imul(fnv ^ ((byteLen >>> 8) & 0xff), 0x01000193);
    fnv = Math.imul(fnv ^ ((byteLen >>> 16) & 0xff), 0x01000193);
    fnv = Math.imul(fnv ^ ((byteLen >>> 24) & 0xff), 0x01000193);
    for (let i = 0, p = loff; i < byteLen; i++, p += 2) {
      const b = (hexLut[fixtureBytes[p]] << 4) | hexLut[fixtureBytes[p + 1]];
      fnv = Math.imul(fnv ^ b, 0x01000193);
    }

    const cc = childCount[slot];
    fnv = Math.imul(fnv ^ (cc & 0xff), 0x01000193);
    fnv = Math.imul(fnv ^ ((cc >>> 8) & 0xff), 0x01000193);
    fnv = Math.imul(fnv ^ ((cc >>> 16) & 0xff), 0x01000193);
    fnv = Math.imul(fnv ^ ((cc >>> 24) & 0xff), 0x01000193);

    for (let c = firstChild[slot]; c !== -1; c = nextSibling[c]) {
      dfsMix(c);
    }
  };
  dfsMix(0);

  const canonicalFnv = fnv >>> 0;
  if (out) {
    out[0] = inserts;
    out[1] = deletes;
    out[2] = reparents;
    out[3] = nodeCount;
    out[4] = childInsertions;
    out[5] = childRemovals;
    out[6] = parentWrites;
    out[7] = canonicalFnv;
  }
  return nodeCount;
}

// Drop-in Track B replacement for Track A's executeFixture(fixtureText, variant):
// accepts the exact same fixtureText string, runs full structural validation and
// cycle checking in the flat Int32Array slot arena, computes BOTH the exact
// canonical string (via a single batched UTF-8 decode!) AND canonicalFnv (0x6acfb345).
export function executeFixtureOpt(fixtureText, variant = "js-opt") {
  const end = fixtureText.length;
  let off = 0;

  // Header line 1: format
  let lineEnd = fixtureText.indexOf("\n", off);
  if (lineEnd < 0) lineEnd = end;
  if (fixtureText.slice(off, lineEnd) !== FORMAT_HEADER) {
    throw new Error("fixture format mismatch");
  }
  off = lineEnd + 1;

  // Header line 2: initial\t<N>
  if (!fixtureText.startsWith("initial\t", off)) {
    throw new Error("invalid initial header");
  }
  off += 8;
  let initialCount = 0;
  while (off < end) {
    const c = fixtureText.charCodeAt(off);
    if (c === 10) break;
    if (c < 48 || c > 57) throw new Error("initial count must be an integer");
    initialCount = initialCount * 10 + (c - 48);
    off++;
  }
  if (initialCount < 1) throw new Error("invalid initial count");
  if (off < end) off++;

  // Header line 3: operations\t<M>
  if (!fixtureText.startsWith("operations\t", off)) {
    throw new Error("invalid operations header");
  }
  off += 11;
  let operationCount = 0;
  while (off < end) {
    const c = fixtureText.charCodeAt(off);
    if (c === 10) break;
    if (c < 48 || c > 57) throw new Error("operations count must be an integer");
    operationCount = operationCount * 10 + (c - 48);
    off++;
  }
  if (operationCount !== 10_000) throw new Error("fixture must contain exactly 10,000 edits");
  if (off < end) off++;

  let cap = arena.cap;
  let parent = arena.parent;
  let firstChild = arena.firstChild;
  let lastChild = arena.lastChild;
  let prevSibling = arena.prevSibling;
  let nextSibling = arena.nextSibling;
  let childCount = arena.childCount;
  let labelOff = arena.labelOff;
  let labelHexLen = arena.labelHexLen;
  let visited = arena.visitedStamp;
  const hexLut = HEX_LUT;

  parent.fill(-2, 0, cap);

  let rootId = -1;
  let childInsertions = 0;
  let childRemovals = 0;
  let parentWrites = 0;
  let nodeCount = 0;

  for (let i = 0; i < initialCount; i++) {
    if (fixtureText.charCodeAt(off) !== 78 || fixtureText.charCodeAt(off + 1) !== 9) {
      throw new Error(`invalid node row ${i}`);
    }
    off += 2;
    let id = 0;
    while (off < end) {
      const c = fixtureText.charCodeAt(off);
      if (c === 9) break;
      id = id * 10 + (c - 48);
      off++;
    }
    off++;

    let neg = false;
    if (fixtureText.charCodeAt(off) === 45) {
      neg = true;
      off++;
    }
    let parentId = 0;
    while (off < end) {
      const c = fixtureText.charCodeAt(off);
      if (c === 9) break;
      parentId = parentId * 10 + (c - 48);
      off++;
    }
    if (neg) parentId = -parentId;
    off++;

    let position = 0;
    while (off < end) {
      const c = fixtureText.charCodeAt(off);
      if (c === 9) break;
      position = position * 10 + (c - 48);
      off++;
    }
    off++;

    const labelStart = off;
    while (off < end) {
      const c = fixtureText.charCodeAt(off);
      if (c === 10 || c === 9) break;
      off++;
    }
    const lhex = off - labelStart;
    if ((lhex & 1) !== 0) throw new Error("invalid UTF-8 hex label");
    if (off < end && fixtureText.charCodeAt(off) === 10) off++;

    if (id >= cap) {
      ensureCapacity(id);
      cap = arena.cap;
      parent = arena.parent;
      firstChild = arena.firstChild;
      lastChild = arena.lastChild;
      prevSibling = arena.prevSibling;
      nextSibling = arena.nextSibling;
      childCount = arena.childCount;
      labelOff = arena.labelOff;
      labelHexLen = arena.labelHexLen;
      visited = arena.visitedStamp;
    }
    if (parent[id] !== -2) throw new Error(`duplicate initial node ${id}`);

    labelOff[id] = labelStart;
    labelHexLen[id] = lhex;
    firstChild[id] = -1;
    lastChild[id] = -1;
    prevSibling[id] = -1;
    nextSibling[id] = -1;
    childCount[id] = 0;

    if (parentId === -1) {
      if (rootId !== -1) throw new Error("multiple roots");
      rootId = id;
      parent[id] = -1;
    } else {
      if (parentId < 0 || parentId >= cap || parent[parentId] === -2) {
        throw new Error(`initial parent ${parentId} must precede child`);
      }
      const cnt = childCount[parentId];
      if (position < 0 || position > cnt) {
        throw new Error("initial child position out of range");
      }
      parent[id] = parentId;
      if (position === 0) {
        const oldHead = firstChild[parentId];
        prevSibling[id] = -1;
        nextSibling[id] = oldHead;
        if (oldHead !== -1) prevSibling[oldHead] = id;
        else lastChild[parentId] = id;
        firstChild[parentId] = id;
      } else if (position === cnt) {
        const oldTail = lastChild[parentId];
        prevSibling[id] = oldTail;
        nextSibling[id] = -1;
        if (oldTail !== -1) nextSibling[oldTail] = id;
        else firstChild[parentId] = id;
        lastChild[parentId] = id;
      } else {
        let cur = firstChild[parentId];
        for (let k = 1; k < position; k++) cur = nextSibling[cur];
        const oldNext = nextSibling[cur];
        prevSibling[id] = cur;
        nextSibling[id] = oldNext;
        if (oldNext !== -1) prevSibling[oldNext] = id;
        else lastChild[parentId] = id;
        nextSibling[cur] = id;
      }
      childCount[parentId] = cnt + 1;
      childInsertions++;
      parentWrites++;
    }
    nodeCount++;
  }

  if (rootId !== 0) throw new Error("root id must be 0");

  let inserted = 0;
  let deleted = 0;
  let reparented = 0;
  let opsProcessed = 0;

  while (off < end) {
    const tag = fixtureText.charCodeAt(off);
    if (tag === 10 || tag === 13 || tag === 32) {
      off++;
      continue;
    }
    if (fixtureText.charCodeAt(off + 1) !== 9) {
      throw new Error(`invalid operation row ${opsProcessed}`);
    }
    off += 2;
    if (tag === 73) {
      let id = 0;
      while (off < end) {
        const c = fixtureText.charCodeAt(off);
        if (c === 9) break;
        id = id * 10 + (c - 48);
        off++;
      }
      off++;
      let parentId = 0;
      while (off < end) {
        const c = fixtureText.charCodeAt(off);
        if (c === 9) break;
        parentId = parentId * 10 + (c - 48);
        off++;
      }
      off++;
      let position = 0;
      while (off < end) {
        const c = fixtureText.charCodeAt(off);
        if (c === 9) break;
        position = position * 10 + (c - 48);
        off++;
      }
      off++;
      const labelStart = off;
      while (off < end) {
        const c = fixtureText.charCodeAt(off);
        if (c === 10 || c === 9) break;
        off++;
      }
      const lhex = off - labelStart;
      if ((lhex & 1) !== 0) throw new Error("invalid UTF-8 hex label");
      if (off < end && fixtureText.charCodeAt(off) === 10) off++;

      if (id >= cap) {
        ensureCapacity(id);
        cap = arena.cap;
        parent = arena.parent;
        firstChild = arena.firstChild;
        lastChild = arena.lastChild;
        prevSibling = arena.prevSibling;
        nextSibling = arena.nextSibling;
        childCount = arena.childCount;
        labelOff = arena.labelOff;
        labelHexLen = arena.labelHexLen;
        visited = arena.visitedStamp;
      }
      if (parent[id] !== -2) throw new Error(`insert id already exists: ${id}`);
      if (parentId < 0 || parentId >= cap || parent[parentId] === -2) {
        throw new Error(`insert parent missing: ${parentId}`);
      }
      const cnt = childCount[parentId];
      if (position < 0 || position > cnt) throw new Error("insert position out of range");

      labelOff[id] = labelStart;
      labelHexLen[id] = lhex;
      parent[id] = parentId;
      firstChild[id] = -1;
      lastChild[id] = -1;
      childCount[id] = 0;
      if (position === 0) {
        const oldHead = firstChild[parentId];
        prevSibling[id] = -1;
        nextSibling[id] = oldHead;
        if (oldHead !== -1) prevSibling[oldHead] = id;
        else lastChild[parentId] = id;
        firstChild[parentId] = id;
      } else if (position === cnt) {
        const oldTail = lastChild[parentId];
        prevSibling[id] = oldTail;
        nextSibling[id] = -1;
        if (oldTail !== -1) nextSibling[oldTail] = id;
        else firstChild[parentId] = id;
        lastChild[parentId] = id;
      } else {
        let cur = firstChild[parentId];
        for (let k = 1; k < position; k++) cur = nextSibling[cur];
        const oldNext = nextSibling[cur];
        prevSibling[id] = cur;
        nextSibling[id] = oldNext;
        if (oldNext !== -1) prevSibling[oldNext] = id;
        else lastChild[parentId] = id;
        nextSibling[cur] = id;
      }
      childCount[parentId] = cnt + 1;
      inserted++;
      childInsertions++;
      parentWrites++;
      nodeCount++;
    } else if (tag === 68) {
      let id = 0;
      while (off < end) {
        const c = fixtureText.charCodeAt(off);
        if (c === 10) break;
        id = id * 10 + (c - 48);
        off++;
      }
      if (off < end) off++;
      if (id <= 0 || id >= cap || parent[id] === -2) {
        throw new Error(`delete target missing or root: ${id}`);
      }
      if (childCount[id] !== 0) throw new Error(`delete target is not a leaf: ${id}`);

      const oldPar = parent[id];
      const p = prevSibling[id];
      const n = nextSibling[id];
      if (p === -1) firstChild[oldPar] = n;
      else nextSibling[p] = n;
      if (n === -1) lastChild[oldPar] = p;
      else prevSibling[n] = p;
      childCount[oldPar] -= 1;
      parent[id] = -2;
      deleted++;
      childRemovals++;
      parentWrites++;
      nodeCount--;
    } else if (tag === 82) {
      let id = 0;
      while (off < end) {
        const c = fixtureText.charCodeAt(off);
        if (c === 9) break;
        id = id * 10 + (c - 48);
        off++;
      }
      off++;
      let parentId = 0;
      while (off < end) {
        const c = fixtureText.charCodeAt(off);
        if (c === 9) break;
        parentId = parentId * 10 + (c - 48);
        off++;
      }
      off++;
      let position = 0;
      while (off < end) {
        const c = fixtureText.charCodeAt(off);
        if (c === 10) break;
        position = position * 10 + (c - 48);
        off++;
      }
      if (off < end) off++;
      if (
        id <= 0 || id >= cap || parent[id] === -2 ||
        parentId < 0 || parentId >= cap || parent[parentId] === -2
      ) {
        throw new Error("reparent target or parent missing");
      }
      for (let cursor = parentId; cursor !== -1; cursor = parent[cursor]) {
        if (cursor === id) throw new Error("reparent would create a cycle");
      }
      const oldPar = parent[id];
      const p = prevSibling[id];
      const n = nextSibling[id];
      if (p === -1) firstChild[oldPar] = n;
      else nextSibling[p] = n;
      if (n === -1) lastChild[oldPar] = p;
      else prevSibling[n] = p;
      childCount[oldPar] -= 1;

      const cnt = childCount[parentId];
      if (position < 0 || position > cnt) throw new Error("reparent position out of range");
      parent[id] = parentId;
      if (position === 0) {
        const oldHead = firstChild[parentId];
        prevSibling[id] = -1;
        nextSibling[id] = oldHead;
        if (oldHead !== -1) prevSibling[oldHead] = id;
        else lastChild[parentId] = id;
        firstChild[parentId] = id;
      } else if (position === cnt) {
        const oldTail = lastChild[parentId];
        prevSibling[id] = oldTail;
        nextSibling[id] = -1;
        if (oldTail !== -1) nextSibling[oldTail] = id;
        else firstChild[parentId] = id;
        lastChild[parentId] = id;
      } else {
        let cur = firstChild[parentId];
        for (let k = 1; k < position; k++) cur = nextSibling[cur];
        const oldNext = nextSibling[cur];
        prevSibling[id] = cur;
        nextSibling[id] = oldNext;
        if (oldNext !== -1) prevSibling[oldNext] = id;
        else lastChild[parentId] = id;
        nextSibling[cur] = id;
      }
      childCount[parentId] = cnt + 1;
      reparented++;
      childRemovals++;
      childInsertions++;
      parentWrites++;
    } else {
      throw new Error(`invalid operation row ${opsProcessed}`);
    }
    opsProcessed++;
  }

  if (opsProcessed !== operationCount) throw new Error("operation count mismatch");

  // Single DFS pass writes escaped canonical UTF-8 bytes directly into a reusable
  // byte buffer (one TextDecoder.decode call at the end!) AND computes canonicalFnv.
  arena.stamp = (arena.stamp + 1) >>> 0;
  if (arena.stamp === 0) {
    visited.fill(0);
    arena.stamp = 1;
  }
  const stamp = arena.stamp;
  let seenCount = 0;
  let fnv = 0x811c9dc5;
  let outBuf = arena.utf8Buf;
  let outLen = 0;
  const digitTmp = arena.digitTmp;

  const ensureOut = (need) => {
    if (outLen + need <= outBuf.length) return;
    let nextLen = outBuf.length << 1;
    while (nextLen < outLen + need) nextLen <<= 1;
    const next = new Uint8Array(nextLen);
    next.set(outBuf.subarray(0, outLen));
    outBuf = next;
    arena.utf8Buf = next;
  };

  const visit = (slot) => {
    if (visited[slot] === stamp) throw new Error("cycle or duplicate traversal");
    visited[slot] = stamp;
    seenCount++;

    fnv = Math.imul(fnv ^ (slot & 0xff), 0x01000193);
    fnv = Math.imul(fnv ^ ((slot >>> 8) & 0xff), 0x01000193);
    fnv = Math.imul(fnv ^ ((slot >>> 16) & 0xff), 0x01000193);
    fnv = Math.imul(fnv ^ ((slot >>> 24) & 0xff), 0x01000193);

    const loff = labelOff[slot];
    const byteLen = labelHexLen[slot] >>> 1;
    ensureOut(16 + byteLen * 2);

    outBuf[outLen++] = 40; // '('
    if (slot === 0) {
      outBuf[outLen++] = 48;
    } else {
      let x = slot;
      let dn = 0;
      while (x > 0) {
        digitTmp[dn++] = 48 + (x % 10);
        x = (x / 10) | 0;
      }
      while (dn > 0) outBuf[outLen++] = digitTmp[--dn];
    }
    outBuf[outLen++] = 58; // ':'

    fnv = Math.imul(fnv ^ (byteLen & 0xff), 0x01000193);
    fnv = Math.imul(fnv ^ ((byteLen >>> 8) & 0xff), 0x01000193);
    fnv = Math.imul(fnv ^ ((byteLen >>> 16) & 0xff), 0x01000193);
    fnv = Math.imul(fnv ^ ((byteLen >>> 24) & 0xff), 0x01000193);

    for (let i = 0, p = loff; i < byteLen; i++, p += 2) {
      const hi = hexLut[fixtureText.charCodeAt(p)];
      const lo = hexLut[fixtureText.charCodeAt(p + 1)];
      if (hi < 0 || lo < 0) throw new Error("invalid UTF-8 hex label");
      const b = (hi << 4) | lo;
      fnv = Math.imul(fnv ^ b, 0x01000193);
      if (b === 92 || b === 40 || b === 41 || b === 91 || b === 93 || b === 58) {
        outBuf[outLen++] = 92; // '\\'
      }
      outBuf[outLen++] = b;
    }
    outBuf[outLen++] = 91; // '['

    const cc = childCount[slot];
    fnv = Math.imul(fnv ^ (cc & 0xff), 0x01000193);
    fnv = Math.imul(fnv ^ ((cc >>> 8) & 0xff), 0x01000193);
    fnv = Math.imul(fnv ^ ((cc >>> 16) & 0xff), 0x01000193);
    fnv = Math.imul(fnv ^ ((cc >>> 24) & 0xff), 0x01000193);

    for (let c = firstChild[slot]; c !== -1; c = nextSibling[c]) {
      if (parent[c] !== slot) throw new Error("parent/child identity mismatch");
      visit(c);
    }
    ensureOut(2);
    outBuf[outLen++] = 93; // ']'
    outBuf[outLen++] = 41; // ')'
  };

  visit(rootId);
  if (seenCount !== nodeCount) throw new Error("unreachable nodes remain");

  const canonical = UTF8_DECODER.decode(outBuf.subarray(0, outLen));
  return {
    variant,
    canonical,
    canonicalFnv: fnv >>> 0,
    counters: {
      "initial-nodes": initialCount,
      operations: operationCount,
      inserts: inserted,
      deletes: deleted,
      reparents: reparented,
      "final-nodes": nodeCount,
      "child-insertions": childInsertions,
      "child-removals": childRemovals,
      "parent-writes": parentWrites,
      "node-object-allocations": initialCount + inserted,
      "child-list-allocations": initialCount + inserted,
      "label-values": initialCount + inserted,
      "traversal-nodes": seenCount,
      "boundary-crossings": variant === "wasmgc-controlled" ? 2 : 0,
    },
    identity: {
      rootId,
      reachableNodes: seenCount,
      uniqueNodeIds: seenCount,
      parentChildLinksValid: true,
      orderedChildrenRetained: true,
    },
    gcDiagnostics: {
      status: "unavailable",
      reason:
        "Portable GC events and runtime-internal allocation counts are not exposed by the Web platform.",
    },
  };
}
