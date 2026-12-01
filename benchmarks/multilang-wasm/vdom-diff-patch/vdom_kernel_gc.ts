// vdom_kernel_gc.ts — AssemblyScript (--runtime incremental) managed-GC
// compute core for dom.vdom-diff-patch.v1.
//
// Same ABI and oracle as vdom_kernel.ts / vdom_kernel.c:
//   - Generates a managed 1,000-node treeA of `VNode` objects (each with its
//     own managed `Array<u16>` children list) from SplitMix64 seed 3976273958.
//   - Deep-clones treeA into a second managed 1,000-node treeB (`VNode` +
//     `Array<u16>` clones), then applies 250 frozen edits (100 child reorders
//     allocating rotated child arrays, 100 attr updates, 50 text updates).
//   - Diffs treeA vs treeB, allocating 250 managed `VdomPatch` objects (op1,
//     op2, op6 with cloned childIds arrays), hashes treeB (0x1a95add3) and the
//     patch stream (0x7a3771a0), writes the 6 u32 outputs to RES_OFFSET, and
//     calls `__collect()` once all local object roots are popped.
//
// Memory layout contract (compiled with --memoryBase 65536 --initialMemory 32):
//   - [16384 .. 16408): RES_OFFSET (6 u32s). Adapter caches Uint32Array view!
//   - [65536 .. ):      AS static data + shadow stack + TLSF/ITCMS GC heap
//   - Initial memory of 32 pages (2 MiB) guarantees zero memory.grow().

const NODE_COUNT: i32 = 1000;
const TEXT_THRESHOLD: i32 = 333;
const RES_OFFSET: usize = 16384;

class VNode {
  id: u16;
  tag: i16;
  key: i16;
  attrKey: i16;
  attrVal: i16;
  textId: i16;
  children: Array<u16>;

  constructor(
    id: u16,
    tag: i16,
    key: i16,
    attrKey: i16,
    attrVal: i16,
    textId: i16,
    children: Array<u16>,
  ) {
    this.id = id;
    this.tag = tag;
    this.key = key;
    this.attrKey = attrKey;
    this.attrVal = attrVal;
    this.textId = textId;
    this.children = children;
  }

  clone(): VNode {
    const src = this.children;
    const len = src.length;
    const copy = new Array<u16>(len);
    for (let i = 0; i < len; i++) {
      unchecked(copy[i] = unchecked(src[i]));
    }
    return new VNode(
      this.id,
      this.tag,
      this.key,
      this.attrKey,
      this.attrVal,
      this.textId,
      copy,
    );
  }
}

class VdomPatch {
  op: u8;
  nodeId: u16;
  targetId: i16;
  attrKey: i16;
  attrVal: i16;
  childIds: Array<u16> | null;

  constructor(
    op: u8,
    nodeId: u16,
    targetId: i16,
    attrKey: i16,
    attrVal: i16,
    childIds: Array<u16> | null,
  ) {
    this.op = op;
    this.nodeId = nodeId;
    this.targetId = targetId;
    this.attrKey = attrKey;
    this.attrVal = attrVal;
    this.childIds = childIds;
  }
}

let smState: u64 = 0;
let fnv: u32 = 0;

function nextUint32(): u32 {
  smState = smState + 0x9e3779b97f4a7c15;
  let z = smState;
  z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9;
  z = (z ^ (z >> 27)) * 0x94d049bb133111eb;
  z = z ^ (z >> 31);
  return <u32>(z & 0xffffffff);
}

@inline
function nextIntRange(min: i32, max: i32): i32 {
  const span: u32 = <u32>(max - min + 1);
  return min + <i32>(nextUint32() % span);
}

@inline
function fnvReset(): void {
  fnv = 0x811c9dc5;
}

@inline
function fnvMixByte(b: u8): void {
  fnv ^= <u32>b;
  fnv = fnv * 0x01000193;
}

@inline
function fnvMixU16(v: u16): void {
  fnvMixByte(<u8>(v & 0xff));
  fnvMixByte(<u8>((v >> 8) & 0xff));
}

@inline
function fnvMixI16(v: i16): void {
  const u: u16 = <u16>v;
  fnvMixByte(<u8>(u & 0xff));
  fnvMixByte(<u8>((u >> 8) & 0xff));
}

function generateTreeA(): Array<VNode> {
  const tree = new Array<VNode>(NODE_COUNT);
  unchecked(tree[0] = new VNode(0, 0, -1, 0, 1, -1, new Array<u16>(0)));
  for (let id = 1; id < NODE_COUNT; id++) {
    const parentId = (id - 1) / 3;
    let isText = false;
    if (id > TEXT_THRESHOLD) isText = nextIntRange(0, 4) === 0;
    const tag: i16 = isText ? -1 : <i16>nextIntRange(0, 6);
    const keyGate = nextIntRange(0, 4);
    const key: i16 = keyGate === 0 ? <i16>nextIntRange(100, 999) : -1;
    const attrKey: i16 = isText ? -1 : <i16>nextIntRange(0, 15);
    const attrVal: i16 = isText ? -1 : <i16>nextIntRange(0, 50);
    const textId: i16 = isText ? <i16>nextIntRange(0, 100) : -1;
    const node = new VNode(<u16>id, tag, key, attrKey, attrVal, textId, new Array<u16>(0));
    unchecked(tree[id] = node);
    unchecked(tree[parentId]).children.push(<u16>id);
  }
  return tree;
}

function filterShuffle(treeB: Array<VNode>, predicate: i32, take: i32): Array<u16> {
  const items = new Array<u16>();
  for (let id = 0; id < NODE_COUNT; id++) {
    const n = unchecked(treeB[id]);
    let keep = false;
    if (predicate === 0) keep = n.children.length >= 2;
    else if (predicate === 1) keep = n.tag !== -1;
    else keep = n.tag === -1;
    if (keep) items.push(<u16>id);
  }
  const len = items.length;
  for (let i = len - 1; i > 0; i--) {
    const j = nextIntRange(0, i);
    const t = unchecked(items[i]);
    unchecked(items[i] = unchecked(items[j]));
    unchecked(items[j] = t);
  }
  const limit = take < len ? take : len;
  const chosen = new Array<u16>(limit);
  for (let i = 0; i < limit; i++) {
    unchecked(chosen[i] = unchecked(items[i]));
  }
  return chosen;
}

function mixTreeBDfs(treeB: Array<VNode>, id: i32): void {
  const n = unchecked(treeB[id]);
  fnvMixU16(n.id);
  fnvMixI16(n.tag);
  fnvMixI16(n.key);
  fnvMixI16(n.attrKey);
  fnvMixI16(n.attrVal);
  fnvMixI16(n.textId);
  const children = n.children;
  const cc = children.length;
  fnvMixU16(<u16>cc);
  for (let c = 0; c < cc; c++) {
    fnvMixU16(unchecked(children[c]));
  }
  for (let c = 0; c < cc; c++) {
    mixTreeBDfs(treeB, <i32>unchecked(children[c]));
  }
}

function childrenDiffer(a: Array<u16>, b: Array<u16>): bool {
  const len = b.length;
  if (a.length !== len) return true;
  for (let i = 0; i < len; i++) {
    if (unchecked(a[i]) !== unchecked(b[i])) return true;
  }
  return false;
}

function runVdom(): i32 {
  smState = 3976273958;
  const treeA = generateTreeA();

  // Deep-clone treeA into treeB on the managed GC heap.
  const treeB = new Array<VNode>(NODE_COUNT);
  for (let id = 0; id < NODE_COUNT; id++) {
    unchecked(treeB[id] = unchecked(treeA[id]).clone());
  }

  // Apply 100 reorders (allocating rotated children arrays, dropping old ones).
  const reorderIds = filterShuffle(treeB, 0, 100);
  for (let i = 0; i < reorderIds.length; i++) {
    const n = unchecked(treeB[<i32>unchecked(reorderIds[i])]);
    const oldChildren = n.children;
    const cc = oldChildren.length;
    if (cc >= 2) {
      const rotated = new Array<u16>(cc);
      for (let c = 0; c < cc - 1; c++) {
        unchecked(rotated[c] = unchecked(oldChildren[c + 1]));
      }
      unchecked(rotated[cc - 1] = unchecked(oldChildren[0]));
      n.children = rotated;
    }
  }

  // Apply 100 attribute edits.
  const attrIds = filterShuffle(treeB, 1, 100);
  for (let i = 0; i < attrIds.length; i++) {
    const n = unchecked(treeB[<i32>unchecked(attrIds[i])]);
    n.attrVal = <i16>(((<i32>n.attrVal) + 17) % 100);
  }

  // Apply 50 text edits.
  const textIds = filterShuffle(treeB, 2, 50);
  for (let i = 0; i < textIds.length; i++) {
    const n = unchecked(treeB[<i32>unchecked(textIds[i])]);
    n.textId = <i16>(((<i32>n.textId) + 31) % 100);
  }

  // Diff treeA vs treeB into managed VdomPatch object lists.
  const op1List = new Array<VdomPatch>();
  const op2List = new Array<VdomPatch>();
  const op6List = new Array<VdomPatch>();

  for (let id = 0; id < NODE_COUNT; id++) {
    const na = unchecked(treeA[id]);
    const nb = unchecked(treeB[id]);
    if (nb.tag === -1) {
      if (na.textId !== nb.textId) {
        op1List.push(new VdomPatch(1, nb.id, nb.textId, -1, -1, null));
      }
    } else {
      if (na.attrKey !== nb.attrKey || na.attrVal !== nb.attrVal) {
        op2List.push(new VdomPatch(2, nb.id, -1, nb.attrKey, nb.attrVal, null));
      }
      if (childrenDiffer(na.children, nb.children)) {
        const cc = nb.children.length;
        const idsCopy = new Array<u16>(cc);
        for (let c = 0; c < cc; c++) {
          unchecked(idsCopy[c] = unchecked(nb.children[c]));
        }
        op6List.push(new VdomPatch(6, nb.id, <i16>cc, -1, -1, idsCopy));
      }
    }
  }

  // Hash canonical treeB.
  fnvReset();
  mixTreeBDfs(treeB, 0);
  const treeBFnv = fnv;

  // Hash canonical sorted patch stream (op1 -> op2 -> op6).
  fnvReset();
  for (let i = 0; i < op1List.length; i++) {
    const p = unchecked(op1List[i]);
    fnvMixByte(1);
    fnvMixU16(p.nodeId);
    fnvMixI16(p.targetId);
    fnvMixI16(-1);
    fnvMixI16(-1);
    fnvMixI16(-1);
  }
  for (let i = 0; i < op2List.length; i++) {
    const p = unchecked(op2List[i]);
    fnvMixByte(2);
    fnvMixU16(p.nodeId);
    fnvMixI16(-1);
    fnvMixI16(p.attrKey);
    fnvMixI16(p.attrVal);
    fnvMixI16(-1);
  }
  for (let i = 0; i < op6List.length; i++) {
    const p = unchecked(op6List[i]);
    const cids = changetype<Array<u16>>(p.childIds);
    const cc = cids.length;
    fnvMixByte(6);
    fnvMixU16(p.nodeId);
    fnvMixI16(<i16>cc);
    fnvMixI16(-1);
    fnvMixI16(-1);
    fnvMixI16(<i16>cc);
    fnvMixU16(<u16>cc);
    for (let c = 0; c < cc; c++) {
      fnvMixU16(unchecked(cids[c]));
    }
  }
  const patchFnv = fnv;

  const op1: u32 = <u32>op1List.length;
  const op2: u32 = <u32>op2List.length;
  const op6: u32 = <u32>op6List.length;
  const patches: u32 = op1 + op2 + op6;

  store<u32>(RES_OFFSET, patches);
  store<u32>(RES_OFFSET + 4, op1);
  store<u32>(RES_OFFSET + 8, op2);
  store<u32>(RES_OFFSET + 12, op6);
  store<u32>(RES_OFFSET + 16, treeBFnv);
  store<u32>(RES_OFFSET + 20, patchFnv);
  return <i32>patches;
}

export function vdom_diff_trace(): i32 {
  const patches = runVdom();
  __collect();
  return patches;
}
