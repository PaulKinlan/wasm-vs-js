// nested_tree_kernel_gc.ts — AssemblyScript (--runtime incremental) managed-GC
// compute core for dom.nested-tree-mutation.v1.
//
// Same ABI and oracle as nested_tree_kernel.ts / nested_tree_kernel.c, while
// mirroring the JavaScript reference's managed `Map<i32, TreeNode>` object-
// graph representation:
//   - Allocates 500 initial managed `TreeNode` instances stored in an
//     AssemblyScript `Map<i32, TreeNode>` on the TLSF/ITCMS GC heap.
//   - Executes the 1,200 frozen actions from seed 0x5e6f7788: `insert_child`
//     allocates a new `TreeNode`, `remove_node` deletes it from the Map
//     (dropping references), `move_subtree` mutates `.parent` object refs,
//     `update_attr` mutates `.attrVersion`, and `replace_node` allocates a
//     replacement `TreeNode` (dropping the old node).
//   - Writes [totalMutations=644, attrUpdates=199, nodeCount=495, idSum=272047]
//     to RESULTS_OFFSET, pops local roots, and invokes `__collect()`.
//
// Memory layout contract (compiled with --memoryBase 65536 --initialMemory 16):
//   - [16384 .. 16400): RESULTS_OFFSET (4 u32s). Adapter caches Int32Array view!
//   - [65536 .. ):      AS static data + shadow stack + TLSF/ITCMS GC heap
//   - Initial memory of 16 pages (1 MiB) guarantees zero memory.grow().

const INITIAL_NODES: i32 = 500;
const ACTIONS: i32 = 1200;
const RESULTS_OFFSET: usize = 16384;

class TreeNode {
  id: i32;
  parent: TreeNode | null;
  attrVersion: u32 = 0;

  constructor(id: i32, parent: TreeNode | null) {
    this.id = id;
    this.parent = parent;
  }
}

let seed: u32 = 0x5e6f7788;

@inline
function randNext(): f64 {
  seed ^= seed << 13;
  // Replicate JS engine's rand(): >> 17 is arithmetic sign-extending on i32.
  seed ^= (<i32>seed >> 17) as u32;
  seed ^= seed << 5;
  return (<f64>seed) / 4294967296.0;
}

function runTrace(): i32 {
  const nodes = new Map<i32, TreeNode>();
  nodes.set(0, new TreeNode(0, null));
  for (let i: i32 = 1; i < INITIAL_NODES; i++) {
    const parentId: i32 = (i - 1) / 3;
    nodes.set(i, new TreeNode(i, nodes.get(parentId)));
  }

  let nodeCount: i32 = INITIAL_NODES;
  seed = 0x5e6f7788;
  let totalMutations: u32 = 0;
  let attrUpdates: u32 = 0;

  for (let a: i32 = 0; a < ACTIONS; a++) {
    const op: u32 = <u32>(randNext() * 5.0);
    const targetId: i32 = <i32>(randNext() * 400.0);
    const parentId: i32 = <i32>(randNext() * 400.0);
    randNext();
    randNext();
    const actionId: i32 = a + 500;

    if (op === 0) {
      // insert_child
      if (nodes.has(parentId) && !nodes.has(actionId)) {
        nodes.set(actionId, new TreeNode(actionId, nodes.get(parentId)));
        nodeCount += 1;
        totalMutations += 1;
      }
    } else if (op === 1) {
      // remove_node
      if (targetId > 0 && nodes.has(targetId)) {
        nodes.delete(targetId);
        nodeCount -= 1;
        totalMutations += 1;
      }
    } else if (op === 2) {
      // move_subtree
      if (targetId > 0 && targetId !== parentId && nodes.has(targetId) && nodes.has(parentId)) {
        nodes.get(targetId).parent = nodes.get(parentId);
        totalMutations += 1;
      }
    } else if (op === 3) {
      // update_attr
      if (nodes.has(targetId)) {
        nodes.get(targetId).attrVersion += 1;
        attrUpdates += 1;
      }
    } else if (op === 4) {
      // replace_node
      if (targetId > 0 && nodes.has(targetId)) {
        const old = nodes.get(targetId);
        nodes.set(targetId, new TreeNode(targetId, old.parent));
        totalMutations += 1;
      }
    }
  }

  let idSum: u32 = 0;
  const liveNodes = nodes.values();
  for (let i: i32 = 0; i < liveNodes.length; i++) {
    idSum += <u32>unchecked(liveNodes[i]).id;
  }

  store<u32>(RESULTS_OFFSET, totalMutations);
  store<u32>(RESULTS_OFFSET + 4, attrUpdates);
  store<u32>(RESULTS_OFFSET + 8, <u32>nodeCount);
  store<u32>(RESULTS_OFFSET + 12, idSum);
  return <i32>idSum;
}

export function nested_tree_trace(): i32 {
  const idSum = runTrace();
  __collect();
  return idSum;
}
