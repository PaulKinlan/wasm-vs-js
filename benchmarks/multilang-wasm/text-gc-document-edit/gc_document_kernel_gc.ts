// gc_document_kernel_gc.ts — AssemblyScript (--runtime incremental) managed-GC
// compute core for text.gc-document-edit.v1.
//
// Same ABI and oracle as gc_document_kernel.ts / gc_document_kernel.c, and
// mirrors gc_document_kernel.dart's managed object-graph representation:
//   - Each document node is a real managed `DocNode` instance allocated on
//     AssemblyScript's bundled incremental GC heap (TLSF + ITCMS cycle-
//     collecting mark-and-sweep).
//   - Siblings and parents are linked by object references (`parent`,
//     `firstChild`, `prevSibling`, `nextSibling`), NOT parallel index arrays.
//   - Over the frozen 10,000-edit trace this performs 3,590 DocNode
//     allocations (256 initial + 3,334 inserted) and drops 3,333 on delete,
//     then invokes `__collect()` after the trace completes so every run leaves
//     a clean heap with zero growth across repeated iterations.
//
// Memory layout contract (compiled with --memoryBase 655360 --initialMemory 32):
//   - [196608 .. ~452000): adapter copies fixture.v1.txt here (FIXTURE_OFFSET)
//   - [524288 .. 524320):  kernel writes 8 u32 counters/digest (RES_OFFSET)
//   - [655360 .. ):        AS static data + shadow stack + TLSF/ITCMS GC heap

const MAX_SLOTS: i32 = 4096;
const FIXTURE_OFFSET: usize = 196608; // 192 KiB
const RES_OFFSET: usize = 524288; // 512 KiB

class DocNode {
  id: i32;
  labelOff: u32;
  labelHexLen: u16;
  parent: DocNode | null = null;
  firstChild: DocNode | null = null;
  prevSibling: DocNode | null = null;
  nextSibling: DocNode | null = null;
  childCount: u32 = 0;

  constructor(id: i32, labelOff: u32, labelHexLen: u16) {
    this.id = id;
    this.labelOff = labelOff;
    this.labelHexLen = labelHexLen;
  }
}

let fnv: u32 = 0;

// --- FNV-1a 32-bit ---------------------------------------------------------
@inline
function fnvReset(): void {
  fnv = 0x811c9dc5;
}

@inline
function fnvMixByte(b: u8): void {
  fnv = ((fnv ^ (<u32>b)) * 0x01000193) >>> 0;
}

@inline
function fnvMixU32(v: u32): void {
  fnvMixByte(<u8>(v & 0xff));
  fnvMixByte(<u8>((v >>> 8) & 0xff));
  fnvMixByte(<u8>((v >>> 16) & 0xff));
  fnvMixByte(<u8>((v >>> 24) & 0xff));
}

// --- Fixture scanning ------------------------------------------------------
@inline
function fixtureAt(off: u32): u8 {
  return load<u8>(FIXTURE_OFFSET + (<usize>off));
}

@inline
function isDigit(c: u8): bool {
  return c >= 0x30 && c <= 0x39;
}

@inline
function hexVal(c: u8): u8 {
  if (c >= 0x30 && c <= 0x39) return c - 0x30;
  if (c >= 0x61 && c <= 0x66) return c - 0x61 + 10;
  return c - 0x41 + 10;
}

function readInt(offBase: u32, end: u32): u64 {
  let off = offBase;
  let neg = false;
  if (off < end && fixtureAt(off) == 0x2d /* '-' */) {
    neg = true;
    off++;
  }
  let v: i32 = 0;
  while (off < end && isDigit(fixtureAt(off))) {
    v = v * 10 + (<i32>(fixtureAt(off) - 0x30));
    off++;
  }
  if (neg) v = -v;
  return (<u64>off << 32) | (<u64>(<u32>v));
}

function skipLine(offBase: u32, end: u32): u32 {
  let off = offBase;
  while (off < end && fixtureAt(off) != 0x0a /* '\n' */) off++;
  if (off < end) off++;
  return off;
}

function readHeaderCount(offBase: u32, end: u32): u64 {
  let off = offBase;
  while (off < end && fixtureAt(off) != 0x09 /* '\t' */) off++;
  if (off < end) off++;
  const packed = readInt(off, end);
  off = <u32>(packed >>> 32);
  const c = <i32>(packed & 0xffffffff);
  off = skipLine(off, end);
  return (<u64>off << 32) | (<u64>(<u32>c));
}

function readHexSpanEnd(offBase: u32, end: u32): u32 {
  let off = offBase;
  while (
    off < end &&
    fixtureAt(off) != 0x09 /* '\t' */ &&
    fixtureAt(off) != 0x0a /* '\n' */
  ) {
    off++;
  }
  return off;
}

// --- Managed object-graph sibling list maintenance -------------------------
function linkAfter(parent: DocNode, anchor: DocNode | null, node: DocNode): void {
  if (anchor === null) {
    const oldHead = parent.firstChild;
    node.nextSibling = oldHead;
    node.prevSibling = null;
    if (oldHead !== null) oldHead.prevSibling = node;
    parent.firstChild = node;
  } else {
    const oldNext = anchor.nextSibling;
    node.nextSibling = oldNext;
    node.prevSibling = anchor;
    if (oldNext !== null) oldNext.prevSibling = node;
    anchor.nextSibling = node;
  }
  parent.childCount++;
}

function insertAtPosition(parent: DocNode, position: i32, node: DocNode): void {
  if (position == 0) {
    linkAfter(parent, null, node);
    return;
  }
  let cur: DocNode | null = parent.firstChild;
  let k: i32 = 0;
  while (k < position - 1 && cur !== null) {
    cur = cur.nextSibling;
    k++;
  }
  linkAfter(parent, cur, node);
}

function spliceOut(node: DocNode): void {
  const par = changetype<DocNode>(node.parent);
  const p = node.prevSibling;
  const n = node.nextSibling;
  if (p === null) {
    par.firstChild = n;
  } else {
    p.nextSibling = n;
  }
  if (n !== null) n.prevSibling = p;
  node.prevSibling = null;
  node.nextSibling = null;
  par.childCount--;
}

// --- Canonical DFS traversal -----------------------------------------------
function dfsMix(node: DocNode): void {
  fnvMixU32(<u32>node.id);
  const byteLen: u32 = (<u32>node.labelHexLen) >>> 1;
  fnvMixU32(byteLen);
  const off = node.labelOff;
  for (let i: u32 = 0; i < byteLen; i++) {
    const hi = fixtureAt(off + i * 2);
    const lo = fixtureAt(off + i * 2 + 1);
    fnvMixByte(<u8>((hexVal(hi) << 4) | hexVal(lo)));
  }
  fnvMixU32(node.childCount);
  let c: DocNode | null = node.firstChild;
  while (c !== null) {
    dfsMix(c);
    c = c.nextSibling;
  }
}

function runTrace(fixture_len: u32): i32 {
  // Handle table on the managed GC heap: maps dense node IDs to DocNode refs.
  const slots = new Array<DocNode | null>(MAX_SLOTS);
  for (let i: i32 = 0; i < MAX_SLOTS; i++) {
    unchecked(slots[i] = null);
  }

  let off: u32 = 0;
  const end = fixture_len;
  off = skipLine(off, end);
  let hc = readHeaderCount(off, end);
  off = <u32>(hc >>> 32);
  const initialCount = <i32>(hc & 0xffffffff);
  hc = readHeaderCount(off, end);
  off = <u32>(hc >>> 32);

  let childInsertions: u32 = 0;
  let childRemovals: u32 = 0;
  let parentWrites: u32 = 0;
  let nodeCount: u32 = 0;

  // Initial rows: "N\t<id>\t<parentId>\t<position>\t<hexLabel>\n"
  for (let i: i32 = 0; i < initialCount; i++) {
    off += 2; // skip 'N' + '\t'
    let packed = readInt(off, end);
    off = <u32>(packed >>> 32);
    const id = <i32>(packed & 0xffffffff);
    off++;
    packed = readInt(off, end);
    off = <u32>(packed >>> 32);
    const parentId = <i32>(packed & 0xffffffff);
    off++;
    packed = readInt(off, end);
    off = <u32>(packed >>> 32);
    const position = <i32>(packed & 0xffffffff);
    off++;
    const labelOff = off;
    off = readHexSpanEnd(off, end);
    const labelHexLen = <u16>(off - labelOff);
    off = skipLine(off, end);

    const node = new DocNode(id, labelOff, labelHexLen);
    unchecked(slots[id] = node);
    if (parentId != -1) {
      const parent = changetype<DocNode>(unchecked(slots[parentId]));
      node.parent = parent;
      insertAtPosition(parent, position, node);
      childInsertions++;
      parentWrites++;
    }
    nodeCount++;
  }

  let inserts: u32 = 0;
  let deletes: u32 = 0;
  let reparents: u32 = 0;

  while (off < end) {
    const tag = fixtureAt(off);
    if (tag == 0x0a /* '\n' */) {
      off++;
      continue;
    }
    off += 2; // skip tag + '\t'
    if (tag == 0x49 /* 'I' */) {
      let packed = readInt(off, end);
      off = <u32>(packed >>> 32);
      const id = <i32>(packed & 0xffffffff);
      off++;
      packed = readInt(off, end);
      off = <u32>(packed >>> 32);
      const parentId = <i32>(packed & 0xffffffff);
      off++;
      packed = readInt(off, end);
      off = <u32>(packed >>> 32);
      const position = <i32>(packed & 0xffffffff);
      off++;
      const labelOff = off;
      off = readHexSpanEnd(off, end);
      const labelHexLen = <u16>(off - labelOff);
      off = skipLine(off, end);

      const parent = changetype<DocNode>(unchecked(slots[parentId]));
      const node = new DocNode(id, labelOff, labelHexLen);
      node.parent = parent;
      unchecked(slots[id] = node);
      insertAtPosition(parent, position, node);
      inserts++;
      childInsertions++;
      parentWrites++;
      nodeCount++;
    } else if (tag == 0x44 /* 'D' */) {
      const packed = readInt(off, end);
      off = <u32>(packed >>> 32);
      const id = <i32>(packed & 0xffffffff);
      off = skipLine(off, end);

      const node = changetype<DocNode>(unchecked(slots[id]));
      spliceOut(node);
      node.parent = null;
      // Drop last strong reference: DocNode becomes eligible for GC reclamation.
      unchecked(slots[id] = null);
      deletes++;
      childRemovals++;
      parentWrites++;
      nodeCount--;
    } else if (tag == 0x52 /* 'R' */) {
      let packed = readInt(off, end);
      off = <u32>(packed >>> 32);
      const id = <i32>(packed & 0xffffffff);
      off++;
      packed = readInt(off, end);
      off = <u32>(packed >>> 32);
      const parentId = <i32>(packed & 0xffffffff);
      off++;
      packed = readInt(off, end);
      off = <u32>(packed >>> 32);
      const position = <i32>(packed & 0xffffffff);
      off = skipLine(off, end);

      const node = changetype<DocNode>(unchecked(slots[id]));
      const parent = changetype<DocNode>(unchecked(slots[parentId]));
      spliceOut(node);
      node.parent = parent;
      insertAtPosition(parent, position, node);
      reparents++;
      childInsertions++;
      childRemovals++;
      parentWrites++;
    } else {
      off = skipLine(off, end);
    }
  }

  fnvReset();
  dfsMix(changetype<DocNode>(unchecked(slots[0])));
  const canonicalFnv = fnv;

  store<u32>(RES_OFFSET, inserts);
  store<u32>(RES_OFFSET + 4, deletes);
  store<u32>(RES_OFFSET + 8, reparents);
  store<u32>(RES_OFFSET + 12, nodeCount);
  store<u32>(RES_OFFSET + 16, childInsertions);
  store<u32>(RES_OFFSET + 20, childRemovals);
  store<u32>(RES_OFFSET + 24, parentWrites);
  store<u32>(RES_OFFSET + 28, canonicalFnv);
  return <i32>nodeCount;
}

export function gc_document_edit_trace(fixture_len: u32): i32 {
  const finalCount = runTrace(fixture_len);
  // Shadow-stack locals from runTrace are now popped; collect the remaining
  // cyclic DocNode graph so repeated calls have zero heap growth.
  __collect();
  return finalCount;
}
