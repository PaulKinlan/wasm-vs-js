// Deterministic Keyed List Mutation Engine (JS vs Wasm)

export function generateKeyedListActions() {
  const actions = [];
  const ops = ["insert", "remove", "swap", "update", "move"];
  let seed = 0x1a2b3c4d;
  function rand() {
    seed = (seed ^ (seed << 13)) >>> 0;
    seed = (seed ^ (seed >> 17)) >>> 0;
    seed = (seed ^ (seed << 5)) >>> 0;
    return seed / 4294967296;
  }

  for (let i = 0; i < 2000; i++) {
    const op = ops[Math.floor(rand() * ops.length)];
    actions.push({
      id: i,
      op,
      key: Math.floor(rand() * 1000),
      targetKey: Math.floor(rand() * 1000),
      text: `Item ${Math.floor(rand() * 10000)}`,
    });
  }
  return actions;
}

export function runKeyedListMutationJS(actions) {
  const items = new Array(1000).fill(0).map((_, i) => ({ key: i, text: `Item ${i}` }));
  let patchesCount = 0;
  let textMutations = 0;

  for (const action of actions) {
    if (action.op === "insert") {
      items.push({ key: action.key, text: action.text });
      patchesCount++;
    } else if (action.op === "remove") {
      const idx = items.findIndex((item) => item.key === action.key);
      if (idx !== -1) {
        items.splice(idx, 1);
        patchesCount++;
      }
    } else if (action.op === "swap" && items.length >= 2) {
      const idx1 = action.key % items.length;
      const idx2 = action.targetKey % items.length;
      if (idx1 !== idx2) {
        const temp = items[idx1];
        items[idx1] = items[idx2];
        items[idx2] = temp;
        patchesCount += 2;
      }
    } else if (action.op === "update") {
      const idx = items.findIndex((item) => item.key === action.key);
      if (idx !== -1) {
        items[idx].text = action.text;
        textMutations++;
      }
    } else if (action.op === "move" && items.length >= 2) {
      const idx = items.findIndex((item) => item.key === action.key);
      if (idx !== -1) {
        const [moved] = items.splice(idx, 1);
        const targetIdx = action.targetKey % items.length;
        items.splice(targetIdx, 0, moved);
        patchesCount++;
      }
    }
  }

  const finalKeySum = items.reduce((acc, item) => acc + item.key, 0);
  return {
    actionsProcessed: actions.length,
    finalItemCount: items.length,
    patchesCount,
    textMutations,
    finalKeySum,
  };
}

export function runKeyedListMutationWasm() {
  throw new Error(
    "Fake JS simulation removed: use instantiateKeyedListWasm() + runKeyedListMutationWasmSteps().",
  );
}

// ── REAL Wasm kernel + REAL DOM list ─────────────────────────────────────────

export const KL_ITEMS_B = 0; // i32[1 + 3*4900]
export const KL_ACT_B = 4 + 3 * 4900 * 4; // u32[2000]
export const KL_STP_B = KL_ACT_B + 2000 * 4;
export const KL_RES_B = KL_STP_B + 4 * 2000 * 4;

/** Fetch + instantiate the REAL Wasm kernel. */
export async function instantiateKeyedListWasm() {
  const response = await fetch(
    "/artifacts/dom-keyed-list-mutation/dom_keyed_list.wasm",
    { cache: "no-store" },
  );
  if (!response.ok) throw new Error(`dom_keyed_list.wasm fetch failed: ${response.status}`);
  const { instance } = await WebAssembly.instantiate(await response.arrayBuffer(), {});
  return instance;
}

const opsValue = { insert: 0, remove: 1, swap: 2, update: 3, move: 4 };

/** Pack one action for the kernel (textId derived deterministically). */
function packAction(action, index) {
  const textId = index % 32;
  return ((opsValue[action.op] & 0x7) |
    ((action.key & 0xfff) << 3) |
    ((action.targetKey & 0xfff) << 15) |
    ((textId & 0x1f) << 27)) >>> 0;
}

function itemText(textId) {
  return `Item ${1000 + textId * 7 + 3}`;
}

/** Run the REAL Wasm kernel over the frozen trace; returns totals + steps. */
export function runKeyedListMutationWasmSteps(actions, instance) {
  const mem32 = new Int32Array(instance.exports.memory.buffer);
  const mem8 = new Uint8Array(instance.exports.memory.buffer);
  mem32[0] = 1000;
  for (let i = 0; i < 1000; i++) {
    mem32[1 + i * 3] = i;
    mem32[1 + i * 3 + 1] = -1; // key-derived initial text, not textId 0
    mem32[1 + i * 3 + 2] = 3;
  }
  const actView = new Uint32Array(mem8.buffer, KL_ACT_B, actions.length);
  for (let i = 0; i < actions.length; i++) actView[i] = packAction(actions[i], i);
  const stepCount = instance.exports.run_trace(
    KL_ITEMS_B,
    KL_ACT_B,
    actions.length,
    KL_STP_B,
    KL_RES_B,
  );
  const steps = [];
  for (let i = 0; i < stepCount; i++) {
    const base = (KL_STP_B / 4) + i * 4;
    const op = ["insert", "remove", "swap", "update", "move"][mem32[base]];
    const a1 = mem32[base + 1];
    const a2 = mem32[base + 2];
    const a3 = mem32[base + 3];
    if (op === "insert") {
      steps.push({ op, key: a1, idx: -1, targetIdx: -1, textId: a3 });
    } else if (op === "remove") {
      steps.push({ op, idx: a1, key: a2, targetIdx: -1, textId: 0 });
    } else if (op === "swap") {
      steps.push({ op, idx: a1, targetIdx: a2, key: 0, textId: 0 });
    } else if (op === "update") {
      steps.push({ op, idx: a1, key: a2, targetIdx: -1, textId: a3 });
    } else {
      steps.push({ op, idx: a1, targetIdx: a2, key: a3, textId: 0 });
    }
  }
  const items = [];
  const count = mem32[KL_RES_B / 4 + 2];
  for (let i = 0; i < count; i++) {
    const key = mem32[1 + i * 3];
    const textId = mem32[1 + i * 3 + 1];
    items.push({ key, text: textId < 0 ? `Item ${key}` : itemText(textId) });
  }
  return {
    actionsProcessed: actions.length,
    finalItemCount: mem32[KL_RES_B / 4 + 2],
    patchesCount: mem32[KL_RES_B / 4],
    textMutations: mem32[KL_RES_B / 4 + 1],
    finalKeySum: mem32[KL_RES_B / 4 + 3],
    steps,
    items,
  };
}

/** JS model run with the same resolved-index step log + textId rule (mirrors the kernel). */
export function runKeyedListMutationJSSteps(actions) {
  const items = new Array(1000).fill(0).map((_, i) => ({ key: i, text: `Item ${i}` }));
  const steps = [];
  let patchesCount = 0;
  let textMutations = 0;
  for (let i = 0; i < actions.length; i++) {
    const action = actions[i];
    const textId = i % 32;
    const text = itemText(textId);
    if (action.op === "insert") {
      items.push({ key: action.key, text });
      patchesCount++;
      steps.push({ op: "insert", key: action.key, idx: -1, targetIdx: -1, textId });
    } else if (action.op === "remove") {
      const idx = items.findIndex((item) => item.key === action.key);
      if (idx !== -1) {
        items.splice(idx, 1);
        patchesCount++;
        steps.push({ op: "remove", idx, key: action.key, targetIdx: -1, textId: 0 });
      }
    } else if (action.op === "swap" && items.length >= 2) {
      const idx1 = action.key % items.length;
      const idx2 = action.targetKey % items.length;
      if (idx1 !== idx2) {
        const temp = items[idx1];
        items[idx1] = items[idx2];
        items[idx2] = temp;
        patchesCount += 2;
        steps.push({ op: "swap", idx: idx1, targetIdx: idx2, key: 0, textId: 0 });
      }
    } else if (action.op === "update") {
      const idx = items.findIndex((item) => item.key === action.key);
      if (idx !== -1) {
        items[idx].text = text;
        textMutations++;
        steps.push({ op: "update", idx, key: action.key, targetIdx: -1, textId });
      }
    } else if (action.op === "move" && items.length >= 2) {
      const idx = items.findIndex((item) => item.key === action.key);
      if (idx !== -1) {
        const [moved] = items.splice(idx, 1);
        const targetIdx = action.targetKey % items.length;
        items.splice(targetIdx, 0, moved);
        patchesCount++;
        steps.push({ op: "move", idx, targetIdx, key: action.key, textId: 0 });
      }
    }
  }
  return {
    actionsProcessed: actions.length,
    finalItemCount: items.length,
    patchesCount,
    textMutations,
    finalKeySum: items.reduce((acc, item) => acc + item.key, 0),
    steps,
    items,
  };
}

/** Build a REAL DOM list and apply resolved-index mutation steps with real DOM APIs. */
export function buildKeyedListDom({ container }) {
  const list = document.createElement("ul");
  list.dataset.wvjKeyedList = "1";
  list.style.margin = "0";
  list.style.padding = "0";
  list.style.listStyle = "none";
  list.style.maxHeight = "320px";
  list.style.overflow = "auto";
  list.style.border = "1px solid #555";
  list.style.background = "#101015";
  const order = [];

  function makeLi(key, text) {
    const li = document.createElement("li");
    li.dataset.wvjKeyedItem = "1";
    li.dataset.key = String(key);
    li.textContent = text;
    li.style.padding = "2px 8px";
    li.style.font = "11px ui-monospace, monospace";
    li.style.color = "#d8e2f2";
    li.style.borderBottom = "1px solid rgba(255,255,255,0.06)";
    return li;
  }

  for (let i = 0; i < 1000; i++) {
    const li = makeLi(i, `Item ${i}`);
    list.append(li);
    order.push({ key: i, text: `Item ${i}`, li });
  }
  container.append(list);

  function textFor(textId) {
    return itemText(textId);
  }

  function applyStep(step, domOpsRef) {
    const { op, key, idx, targetIdx, textId } = step;
    if (op === "insert") {
      const text = textFor(textId);
      const li = makeLi(key, text);
      list.append(li);
      order.push({ key, text, li });
      domOpsRef.n += 1;
    } else if (op === "remove") {
      if (idx >= 0 && idx < order.length) {
        const [removed] = order.splice(idx, 1);
        list.removeChild(removed.li);
        domOpsRef.n += 1;
      }
    } else if (op === "swap") {
      if (idx !== targetIdx && idx >= 0 && targetIdx >= 0 && idx < order.length && targetIdx < order.length) {
        const a = order[idx];
        const b = order[targetIdx];
        order[idx] = b;
        order[targetIdx] = a;
        // True two-node DOM swap (handles adjacent and non-adjacent siblings).
        const aNext = a.li.nextSibling;
        const bNext = b.li.nextSibling;
        if (aNext === b.li) {
          list.insertBefore(b.li, a.li);
        } else if (bNext === a.li) {
          list.insertBefore(a.li, b.li);
        } else {
          list.insertBefore(a.li, bNext);
          list.insertBefore(b.li, aNext);
        }
        domOpsRef.n += 2;
      }
    } else if (op === "update") {
      if (idx >= 0 && idx < order.length) {
        const text = textFor(textId);
        order[idx].text = text;
        order[idx].li.textContent = text;
        domOpsRef.n += 1;
      }
    } else if (op === "move") {
      if (idx >= 0 && idx < order.length && order.length >= 2) {
        const [moved] = order.splice(idx, 1);
        order.splice(targetIdx, 0, moved);
        if (targetIdx >= order.length - 1) {
          list.append(moved.li);
        } else {
          list.insertBefore(moved.li, order[targetIdx + 1].li);
        }
        domOpsRef.n += 1;
      }
    }
  }

  function verifyFinal(items) {
    // Inspect the ACTUAL rendered DOM children (list.children), never a shadow array.
    const domChildren = list.children;
    let ok = domChildren.length === items.length;
    let firstBad = ok ? "" : `length: dom=${domChildren.length} model=${items.length}`;
    if (ok) {
      for (let i = 0; i < domChildren.length; i++) {
        const li = domChildren[i];
        const domKey = Number(li.dataset.key);
        const domText = li.textContent;
        if (domKey !== items[i].key || domText !== items[i].text) {
          ok = false;
          firstBad = `pos ${i}: dom=${domKey}/${domText} model=${items[i].key}/${items[i].text}`;
          break;
        }
      }
    }
    return { ok, firstBad, items: domChildren.length };
  }

  return { list, applyStep, verifyFinal };
}

/** One full trace pass over the real DOM with phase breakdown + layout commit. */
export function runKeyedListDomTraceOnce({
  computeSteps, // () => { steps, items }
  container,
  keep = false,
}) {
  const dom = buildKeyedListDom({ container });
  const t0 = performance.now();
  const { steps, items } = computeSteps();
  const tComputeEnd = performance.now();
  const ops = { n: 0 };
  for (const step of steps) dom.applyStep(step, ops);
  const tApplyEnd = performance.now();
  if (typeof dom.list.getBoundingClientRect === "function") {
    dom.list.getBoundingClientRect();
  }
  const tEnd = performance.now();
  const verified = dom.verifyFinal(items);
  if (!keep) dom.list.remove();
  return {
    ms: tEnd - t0,
    phases: {
      computeMs: tComputeEnd - t0,
      domApplyMs: tApplyEnd - tComputeEnd,
      layoutMs: tEnd - tApplyEnd,
    },
    domOps: ops.n,
    verified,
    list: keep ? dom.list : null,
    steps: steps.length,
  };
}
