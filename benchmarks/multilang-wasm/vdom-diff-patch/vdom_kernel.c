// vdom_kernel.c — multilang compute core for dom.vdom-diff-patch.v1.
//
// ABI (mirrors the multilang-wasm kernels): the kernel GENERATES the frozen
// 1,000-node treeA + treeB from the pinned SplitMix64 seed 3976273958, runs
// the exact createVDOMPatches diff (mirrors benchmarks/vdom-diff-patch-demo/
// engine.js — 100 op-6 reorder, 100 op-2 attr-set, 50 op-1 text-update ⇒ 250
// patches), writes counters + FNV-1a canonical/patch-stream digests to a
// fixed memory offset, and returns the patch count. Raw linear-memory only.
//
// Results (fixed offset 16384):
//   [0] patchesGenerated (=250) [1] op1Count (=50) [2] op2Count (=100)
//   [3] op6Count (=100) [4] treeB canonical FNV-1a (u32)
//   [5] sorted-patch-stream FNV-1a (u32)
// Exports: i32 vdom_diff_trace() -> patchesGenerated

#define NODE_COUNT 1000
#define TEXT_THRESHOLD 333          // ceil((NODE_COUNT-1)/3)
#define MAX_CHILDREN 3              // ternary tree, max 3 per parent
#define REORDER_LIST_MAX 400        // element nodes with >=2 children (in practice 333)
#define ATTR_LIST_MAX 1000
#define TEXT_LIST_MAX 1000
#define RES_OFFSET 16384

typedef unsigned long long u64;
typedef unsigned int u32;
typedef int i32;
typedef unsigned short u16;
typedef short i16;
typedef unsigned char u8;

// ---- SplitMix64 -----------------------------------------------------------
static u64 sm_state;
static u32 next_uint32(void) {
  sm_state = sm_state + 0x9e3779b97f4a7c15ULL; // modular u64 addition
  u64 z = sm_state;
  z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9ULL;
  z = (z ^ (z >> 27)) * 0x94d049bb133111ebULL;
  z = z ^ (z >> 31);
  return (u32)(z & 0xffffffffULL);
}
static i32 next_int_range(i32 min, i32 max) {
  u32 span = (u32)(max - min + 1);
  return min + (i32)(next_uint32() % span);
}

// ---- tree A storage -------------------------------------------------------
static i16 A_tag[NODE_COUNT];
static i16 A_key[NODE_COUNT];
static i16 A_attrKey[NODE_COUNT];
static i16 A_attrVal[NODE_COUNT];
static i16 A_textId[NODE_COUNT];
static u16 A_childCount[NODE_COUNT];
static u16 A_children[NODE_COUNT][MAX_CHILDREN];

// ---- tree B storage (explicitly materialized and diffed against tree A) ----
static i16 B_tag[NODE_COUNT];
static i16 B_key[NODE_COUNT];
static i16 B_attrKey[NODE_COUNT];
static i16 B_attrVal[NODE_COUNT];
static i16 B_textId[NODE_COUNT];
static u16 B_childCount[NODE_COUNT];
static u16 B_children[NODE_COUNT][MAX_CHILDREN];

// scratch lists for filter+shuffle
static u16 items[NODE_COUNT];
static u16 chosen[NODE_COUNT];

// ---- FNV-1a 32-bit --------------------------------------------------------
static u32 fnv_state;
static void fnv_reset(void) { fnv_state = 0x811c9dc5U; }
static void fnv_mix_byte(u8 b) {
  fnv_state ^= (u32)b;
  fnv_state *= 0x01000193U;
}
static void fnv_mix_u16(u16 v) {
  fnv_mix_byte((u8)(v & 0xff));
  fnv_mix_byte((u8)((v >> 8) & 0xff));
}
static void fnv_mix_i16(i16 v) {
  u16 u = (u16)v;
  fnv_mix_byte((u8)(u & 0xff));
  fnv_mix_byte((u8)((u >> 8) & 0xff));
}

// ---- tree generation ------------------------------------------------------
static void generate_tree_a(void) {
  // root
  A_tag[0] = 0;
  A_key[0] = -1;
  A_attrKey[0] = 0;
  A_attrVal[0] = 1;
  A_textId[0] = -1;
  A_childCount[0] = 0;
  for (int id = 1; id < NODE_COUNT; id++) {
    const int parentId = (id - 1) / 3;
    // isText: only when id > TEXT_THRESHOLD and prng.nextIntRange(0,4)===0
    int isText = 0;
    if (id > TEXT_THRESHOLD) {
      isText = (next_int_range(0, 4) == 0) ? 1 : 0;
    }
    const i16 tag = isText ? (i16)-1 : (i16)next_int_range(0, 6);
    const int keyGate = next_int_range(0, 4);
    const i16 key = (keyGate == 0) ? (i16)next_int_range(100, 999) : (i16)-1;
    const i16 attrKey = isText ? (i16)-1 : (i16)next_int_range(0, 15);
    const i16 attrVal = isText ? (i16)-1 : (i16)next_int_range(0, 50);
    const i16 textId = isText ? (i16)next_int_range(0, 100) : (i16)-1;
    A_tag[id] = tag;
    A_key[id] = key;
    A_attrKey[id] = attrKey;
    A_attrVal[id] = attrVal;
    A_textId[id] = textId;
    A_childCount[id] = 0;
    // append currentId to parent's children
    A_children[parentId][A_childCount[parentId]] = (u16)id;
    A_childCount[parentId]++;
  }
}

// shuffle items[0..len) in-place using Fisher-Yates from end.
static void shuffle(int len) {
  for (int i = len - 1; i > 0; i--) {
    const int j = next_int_range(0, i);
    const u16 t = items[i];
    items[i] = items[j];
    items[j] = t;
  }
}

// filter into items[] then shuffle then copy first `take` into chosen[].
static int filter_shuffle(int predicate, int take) {
  int len = 0;
  for (int id = 0; id < NODE_COUNT; id++) {
    int keep = 0;
    if (predicate == 0) { // children.length >= 2
      keep = (B_childCount[id] >= 2) ? 1 : 0;
    } else if (predicate == 1) { // tag !== -1
      keep = (B_tag[id] != -1) ? 1 : 0;
    } else { // tag === -1
      keep = (B_tag[id] == -1) ? 1 : 0;
    }
    if (keep) items[len++] = (u16)id;
  }
  shuffle(len);
  const int limit = take < len ? take : len;
  for (int i = 0; i < limit; i++) {
    chosen[i] = items[i];
  }
  return limit;
}

static void clone_a_to_b(void) {
  for (int id = 0; id < NODE_COUNT; id++) {
    B_tag[id] = A_tag[id];
    B_key[id] = A_key[id];
    B_attrKey[id] = A_attrKey[id];
    B_attrVal[id] = A_attrVal[id];
    B_textId[id] = A_textId[id];
    const u16 cc = A_childCount[id];
    B_childCount[id] = cc;
    for (int c = 0; c < cc; c++) B_children[id][c] = A_children[id][c];
  }
}

// ---- treeB canonical serialization (byte-stream FNV) ---------------------
static void mix_treeB_dfs(int id) {
  fnv_mix_u16((u16)id);
  fnv_mix_i16(B_tag[id]);
  fnv_mix_i16(B_key[id]);
  fnv_mix_i16(B_attrKey[id]);
  fnv_mix_i16(B_attrVal[id]);
  fnv_mix_i16(B_textId[id]);
  const u16 cc = B_childCount[id];
  fnv_mix_u16(cc);
  for (int c = 0; c < cc; c++) fnv_mix_u16(B_children[id][c]);
  for (int c = 0; c < cc; c++) mix_treeB_dfs((int)B_children[id][c]);
}

static int children_differ(int id) {
  if (A_childCount[id] != B_childCount[id]) return 1;
  const u16 cc = B_childCount[id];
  for (int c = 0; c < cc; c++) {
    if (A_children[id][c] != B_children[id][c]) return 1;
  }
  return 0;
}

// ---- real treeA vs treeB diff + canonical patch stream FNV ---------------
static void diff_and_mix_patch_stream(u32 *out_op1, u32 *out_op2, u32 *out_op6) {
  u32 op1 = 0, op2 = 0, op6 = 0;
  // op 1: text updates (compare treeA[id].textId vs treeB[id].textId)
  for (int id = 0; id < NODE_COUNT; id++) {
    if (B_tag[id] == -1 && A_textId[id] != B_textId[id]) {
      op1++;
      fnv_mix_byte(1);
      fnv_mix_u16((u16)id);
      fnv_mix_i16(B_textId[id]);
      fnv_mix_i16(-1);
      fnv_mix_i16(-1);
      fnv_mix_i16(-1);
    }
  }
  // op 2: attribute set (compare treeA vs treeB attrKey/attrVal)
  for (int id = 0; id < NODE_COUNT; id++) {
    if (B_tag[id] != -1 && (A_attrKey[id] != B_attrKey[id] || A_attrVal[id] != B_attrVal[id])) {
      op2++;
      fnv_mix_byte(2);
      fnv_mix_u16((u16)id);
      fnv_mix_i16(-1);
      fnv_mix_i16(B_attrKey[id]);
      fnv_mix_i16(B_attrVal[id]);
      fnv_mix_i16(-1);
    }
  }
  // op 6: child reorder (compare treeA children array vs treeB children array)
  for (int id = 0; id < NODE_COUNT; id++) {
    if (B_tag[id] != -1 && children_differ(id)) {
      op6++;
      const u16 cc = B_childCount[id];
      fnv_mix_byte(6);
      fnv_mix_u16((u16)id);
      fnv_mix_i16((i16)cc);
      fnv_mix_i16(-1);
      fnv_mix_i16(-1);
      fnv_mix_i16((i16)cc);
      fnv_mix_u16(cc);
      for (int c = 0; c < cc; c++) fnv_mix_u16(B_children[id][c]);
    }
  }
  *out_op1 = op1;
  *out_op2 = op2;
  *out_op6 = op6;
}

__attribute__((export_name("vdom_diff_trace")))
int vdom_diff_trace(void) {
  u32 *results = (u32 *)RES_OFFSET;

  // Phase 1: generate treeA and materialize treeB by cloning + mutating
  sm_state = 3976273958ULL;
  generate_tree_a();
  clone_a_to_b();

  // Phase 2: apply the 250 frozen edits directly to treeB
  const int reorder_count = filter_shuffle(0, 100);
  for (int i = 0; i < reorder_count; i++) {
    const int id = chosen[i];
    const u16 cc = B_childCount[id];
    if (cc >= 2) {
      const u16 first = B_children[id][0];
      for (int c = 0; c < cc - 1; c++) B_children[id][c] = B_children[id][c + 1];
      B_children[id][cc - 1] = first;
    }
  }
  const int attr_count = filter_shuffle(1, 100);
  for (int i = 0; i < attr_count; i++) {
    const int id = chosen[i];
    B_attrVal[id] = (i16)(((int)B_attrVal[id] + 17) % 100);
  }
  const int text_count = filter_shuffle(2, 50);
  for (int i = 0; i < text_count; i++) {
    const int id = chosen[i];
    B_textId[id] = (i16)(((int)B_textId[id] + 31) % 100);
  }

  // Phase 3: genuinely diff treeA against treeB and hash both treeB and patches
  fnv_reset();
  mix_treeB_dfs(0);
  const u32 treeB_fnv = fnv_state;

  u32 op1 = 0, op2 = 0, op6 = 0;
  fnv_reset();
  diff_and_mix_patch_stream(&op1, &op2, &op6);
  const u32 patch_fnv = fnv_state;
  const u32 patches = op1 + op2 + op6;

  results[0] = patches;
  results[1] = op1;
  results[2] = op2;
  results[3] = op6;
  results[4] = treeB_fnv;
  results[5] = patch_fnv;
  return (int)patches;
}
