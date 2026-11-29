// vdom_kernel.cpp — multilang compute core for dom.vdom-diff-patch.v1.
//
// Same ABI as vdom_kernel.c: generates the frozen 1,000-node treeA + treeB
// from SplitMix64 seed 3976273958, runs the exact createVDOMPatches diff
// (100 op-6 reorder, 100 op-2 attr-set, 50 op-1 text-update ⇒ 250 patches),
// writes counters + FNV-1a canonical/patch-stream digests to fixed offset
// 16384, returns patchesGenerated.

constexpr int NODE_COUNT = 1000;
constexpr int TEXT_THRESHOLD = 333; // ceil((NODE_COUNT-1)/3)
constexpr int MAX_CHILDREN = 3;
constexpr int RES_OFFSET = 16384;

using u64 = unsigned long long;
using u32 = unsigned int;
using i32 = int;
using u16 = unsigned short;
using i16 = short;
using u8 = unsigned char;

static u64 sm_state;
static u32 next_uint32() {
  sm_state = sm_state + 0x9e3779b97f4a7c15ULL;
  u64 z = sm_state;
  z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9ULL;
  z = (z ^ (z >> 27)) * 0x94d049bb133111ebULL;
  z = z ^ (z >> 31);
  return static_cast<u32>(z & 0xffffffffULL);
}
static i32 next_int_range(i32 min, i32 max) {
  u32 span = static_cast<u32>(max - min + 1);
  return min + static_cast<i32>(next_uint32() % span);
}

static i16 A_tag[NODE_COUNT];
static i16 A_key[NODE_COUNT];
static i16 A_attrKey[NODE_COUNT];
static i16 A_attrVal[NODE_COUNT];
static i16 A_textId[NODE_COUNT];
static u16 A_childCount[NODE_COUNT];
static u16 A_children[NODE_COUNT][MAX_CHILDREN];
static i16 B_tag[NODE_COUNT];
static i16 B_key[NODE_COUNT];
static i16 B_attrKey[NODE_COUNT];
static i16 B_attrVal[NODE_COUNT];
static i16 B_textId[NODE_COUNT];
static u16 B_childCount[NODE_COUNT];
static u16 B_children[NODE_COUNT][MAX_CHILDREN];
static u16 items[NODE_COUNT];
static u16 chosen[NODE_COUNT];

static u32 fnv_state;
static void fnv_reset() { fnv_state = 0x811c9dc5U; }
static void fnv_mix_byte(u8 b) {
  fnv_state ^= static_cast<u32>(b);
  fnv_state *= 0x01000193U;
}
static void fnv_mix_u16(u16 v) {
  fnv_mix_byte(static_cast<u8>(v & 0xff));
  fnv_mix_byte(static_cast<u8>((v >> 8) & 0xff));
}
static void fnv_mix_i16(i16 v) {
  u16 u = static_cast<u16>(v);
  fnv_mix_byte(static_cast<u8>(u & 0xff));
  fnv_mix_byte(static_cast<u8>((u >> 8) & 0xff));
}

static void generate_tree_a() {
  A_tag[0] = 0;
  A_key[0] = -1;
  A_attrKey[0] = 0;
  A_attrVal[0] = 1;
  A_textId[0] = -1;
  A_childCount[0] = 0;
  for (int id = 1; id < NODE_COUNT; id++) {
    const int parentId = (id - 1) / 3;
    int isText = 0;
    if (id > TEXT_THRESHOLD) isText = (next_int_range(0, 4) == 0) ? 1 : 0;
    const i16 tag = isText ? static_cast<i16>(-1) : static_cast<i16>(next_int_range(0, 6));
    const int keyGate = next_int_range(0, 4);
    const i16 key = (keyGate == 0)
      ? static_cast<i16>(next_int_range(100, 999))
      : static_cast<i16>(-1);
    const i16 attrKey = isText ? static_cast<i16>(-1) : static_cast<i16>(next_int_range(0, 15));
    const i16 attrVal = isText ? static_cast<i16>(-1) : static_cast<i16>(next_int_range(0, 50));
    const i16 textId = isText ? static_cast<i16>(next_int_range(0, 100)) : static_cast<i16>(-1);
    A_tag[id] = tag;
    A_key[id] = key;
    A_attrKey[id] = attrKey;
    A_attrVal[id] = attrVal;
    A_textId[id] = textId;
    A_childCount[id] = 0;
    A_children[parentId][A_childCount[parentId]] = static_cast<u16>(id);
    A_childCount[parentId]++;
  }
}

static void shuffle(int len) {
  for (int i = len - 1; i > 0; i--) {
    const int j = next_int_range(0, i);
    const u16 t = items[i];
    items[i] = items[j];
    items[j] = t;
  }
}

static int filter_shuffle(int predicate, int take) {
  int len = 0;
  for (int id = 0; id < NODE_COUNT; id++) {
    int keep = 0;
    if (predicate == 0) keep = (B_childCount[id] >= 2) ? 1 : 0;
    else if (predicate == 1) keep = (B_tag[id] != -1) ? 1 : 0;
    else keep = (B_tag[id] == -1) ? 1 : 0;
    if (keep) items[len++] = static_cast<u16>(id);
  }
  shuffle(len);
  const int limit = take < len ? take : len;
  for (int i = 0; i < limit; i++) chosen[i] = items[i];
  return limit;
}

static void clone_a_to_b() {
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

static void mix_treeB_dfs(int id) {
  fnv_mix_u16(static_cast<u16>(id));
  fnv_mix_i16(B_tag[id]);
  fnv_mix_i16(B_key[id]);
  fnv_mix_i16(B_attrKey[id]);
  fnv_mix_i16(B_attrVal[id]);
  fnv_mix_i16(B_textId[id]);
  const u16 cc = B_childCount[id];
  fnv_mix_u16(cc);
  for (int c = 0; c < cc; c++) fnv_mix_u16(B_children[id][c]);
  for (int c = 0; c < cc; c++) mix_treeB_dfs(static_cast<int>(B_children[id][c]));
}

static int children_differ(int id) {
  if (A_childCount[id] != B_childCount[id]) return 1;
  const u16 cc = B_childCount[id];
  for (int c = 0; c < cc; c++) {
    if (A_children[id][c] != B_children[id][c]) return 1;
  }
  return 0;
}

static void diff_and_mix_patch_stream(u32 *out_op1, u32 *out_op2, u32 *out_op6) {
  u32 op1 = 0, op2 = 0, op6 = 0;
  for (int id = 0; id < NODE_COUNT; id++) {
    if (B_tag[id] == -1 && A_textId[id] != B_textId[id]) {
      op1++;
      fnv_mix_byte(1);
      fnv_mix_u16(static_cast<u16>(id));
      fnv_mix_i16(B_textId[id]);
      fnv_mix_i16(-1);
      fnv_mix_i16(-1);
      fnv_mix_i16(-1);
    }
  }
  for (int id = 0; id < NODE_COUNT; id++) {
    if (B_tag[id] != -1 && (A_attrKey[id] != B_attrKey[id] || A_attrVal[id] != B_attrVal[id])) {
      op2++;
      fnv_mix_byte(2);
      fnv_mix_u16(static_cast<u16>(id));
      fnv_mix_i16(-1);
      fnv_mix_i16(B_attrKey[id]);
      fnv_mix_i16(B_attrVal[id]);
      fnv_mix_i16(-1);
    }
  }
  for (int id = 0; id < NODE_COUNT; id++) {
    if (B_tag[id] != -1 && children_differ(id)) {
      op6++;
      const u16 cc = B_childCount[id];
      fnv_mix_byte(6);
      fnv_mix_u16(static_cast<u16>(id));
      fnv_mix_i16(static_cast<i16>(cc));
      fnv_mix_i16(-1);
      fnv_mix_i16(-1);
      fnv_mix_i16(static_cast<i16>(cc));
      fnv_mix_u16(cc);
      for (int c = 0; c < cc; c++) fnv_mix_u16(B_children[id][c]);
    }
  }
  *out_op1 = op1;
  *out_op2 = op2;
  *out_op6 = op6;
}

extern "C" __attribute__((export_name("vdom_diff_trace")))
int vdom_diff_trace() {
  u32 *results = reinterpret_cast<u32 *>(RES_OFFSET);
  sm_state = 3976273958ULL;
  generate_tree_a();
  clone_a_to_b();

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
    B_attrVal[id] = static_cast<i16>((static_cast<int>(B_attrVal[id]) + 17) % 100);
  }
  const int text_count = filter_shuffle(2, 50);
  for (int i = 0; i < text_count; i++) {
    const int id = chosen[i];
    B_textId[id] = static_cast<i16>((static_cast<int>(B_textId[id]) + 31) % 100);
  }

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
  return static_cast<int>(patches);
}
