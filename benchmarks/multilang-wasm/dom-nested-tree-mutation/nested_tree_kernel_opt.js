// Track B JavaScript optimization for dom.nested-tree-mutation.v1:
// Replaces Map<id, { id, parentId }> + 500+ JS object allocations + string opcode
// dispatch with a reusable flat Int32Array parent table indexed directly by node ID
// (-2 = absent, -1 = root, >= 0 = parentId) and integer opcodes.
// Equivalence class: bit-identical (exact totalMutations=644, attrUpdates=199,
// finalNodeCount=495, finalNodeIdSum=272047).

const INITIAL_NODES = 500;
const ACTIONS = 1200;
const MAX_NODES = 2000;
const PARENT_MISSING = -2;
const PARENT_ROOT = -1;
const INV_2P32 = 1 / 4294967296;

const PARENT_TABLE = new Int32Array(MAX_NODES);

export function nestedTreeTraceOpt(out = null) {
  const parent = PARENT_TABLE;
  parent.fill(PARENT_MISSING);
  parent[0] = PARENT_ROOT;
  for (let i = 1; i < INITIAL_NODES; i++) {
    parent[i] = ((i - 1) / 3) | 0;
  }

  let seed = 0x5e6f7788 >>> 0;
  let nodeCount = INITIAL_NODES;
  let totalMutations = 0;
  let attrUpdates = 0;

  for (let a = 0; a < ACTIONS; a++) {
    seed = (seed ^ (seed << 13)) >>> 0;
    seed = (seed ^ (seed >> 17)) >>> 0;
    seed = (seed ^ (seed << 5)) >>> 0;
    const op = Math.floor(seed * INV_2P32 * 5);

    seed = (seed ^ (seed << 13)) >>> 0;
    seed = (seed ^ (seed >> 17)) >>> 0;
    seed = (seed ^ (seed << 5)) >>> 0;
    const targetId = Math.floor(seed * INV_2P32 * 400);

    seed = (seed ^ (seed << 13)) >>> 0;
    seed = (seed ^ (seed >> 17)) >>> 0;
    seed = (seed ^ (seed << 5)) >>> 0;
    const parentId = Math.floor(seed * INV_2P32 * 400);

    // Advance PRNG for attrName & attrValue.
    seed = (seed ^ (seed << 13)) >>> 0;
    seed = (seed ^ (seed >> 17)) >>> 0;
    seed = (seed ^ (seed << 5)) >>> 0;
    seed = (seed ^ (seed << 13)) >>> 0;
    seed = (seed ^ (seed >> 17)) >>> 0;
    seed = (seed ^ (seed << 5)) >>> 0;

    const actionId = a + INITIAL_NODES;

    if (op === 0) {
      // insert_child
      if (parent[parentId] !== PARENT_MISSING && parent[actionId] === PARENT_MISSING) {
        parent[actionId] = parentId;
        nodeCount++;
        totalMutations++;
      }
    } else if (op === 1) {
      // remove_node
      if (targetId > 0 && parent[targetId] !== PARENT_MISSING) {
        parent[targetId] = PARENT_MISSING;
        nodeCount--;
        totalMutations++;
      }
    } else if (op === 2) {
      // move_subtree
      if (
        targetId > 0 &&
        parent[targetId] !== PARENT_MISSING &&
        parent[parentId] !== PARENT_MISSING &&
        targetId !== parentId
      ) {
        parent[targetId] = parentId;
        totalMutations++;
      }
    } else if (op === 3) {
      // update_attr
      if (parent[targetId] !== PARENT_MISSING) attrUpdates++;
    } else {
      // replace_node
      if (targetId > 0 && parent[targetId] !== PARENT_MISSING) totalMutations++;
    }
  }

  let idSum = 0;
  for (let i = 0; i < INITIAL_NODES + ACTIONS; i++) {
    if (parent[i] !== PARENT_MISSING) idSum += i;
  }

  if (out) {
    out[0] = totalMutations;
    out[1] = attrUpdates;
    out[2] = nodeCount;
    out[3] = idSum;
  }
  return idSum;
}
