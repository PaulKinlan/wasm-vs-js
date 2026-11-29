// Real-DOM text.gc-document-edit host for the iframe orchestration bridge.
//
// Pre-instantiates the Kotlin WasmGC module ONCE outside the timed loop, then
// times engine compute (JS executeFixture vs Kotlin WasmGC runDocumentFixture),
// real DOM document-tree mutations (10,000 edits), and synchronous forced layout.
// Canonical DOM serialization & byte-for-byte oracle verification run AFTER timing.

import { executeFixture, parseFixture } from "/benchmarks/v1/text-gc-document-edit/workload.js";
import {
  forceStyleAndLayout,
  runMeasuredTargetLoop,
  selectSupportedTargets,
} from "/dom-hosts/dom-host-utils.js";

const WORKLOAD = "text-gc-document-edit-v1";
const FIXTURE_URL = "/artifacts/text-gc-document-edit/fixture.v1.txt";
const WASM_URL = "/artifacts/text-gc-document-edit/text-gc-document-edit.wasm";
const GLUE_URL = "/artifacts/text-gc-document-edit/text-gc-document-edit.mjs";
const IMPORTS_URL = "/artifacts/text-gc-document-edit/text-gc-document-edit.import-object.mjs";
const BUILTINS_URL = "/artifacts/text-gc-document-edit/text-gc-document-edit.js-builtins.mjs";
const SUPPORTED_TARGETS = ["js", "wasm"];

function escapeCanonical(value) {
  return value.replaceAll("\\", "\\\\").replaceAll("(", "\\(").replaceAll(")", "\\)")
    .replaceAll("[", "\\[").replaceAll("]", "\\]").replaceAll(":", "\\:");
}

async function fetchBytes(path) {
  const response = await fetch(path, { cache: "no-store" });
  if (!response.ok) throw new Error(`${path} returned ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

/** Real-DOM document: a tree of labelled nodes driven by the edit stream. */
export function buildDocumentDom({ container, initial }) {
  const rootList = document.createElement("ul");
  rootList.dataset.wvjDocTree = "1";
  rootList.style.margin = "0";
  rootList.style.padding = "0 0 0 14px";
  rootList.style.listStyle = "none";
  rootList.style.maxHeight = "320px";
  rootList.style.overflow = "auto";
  rootList.style.border = "1px solid #555";
  rootList.style.background = "#101015";
  rootList.style.font = "11px ui-monospace, monospace";
  rootList.style.color = "#d8e2f2";

  const byId = new Map();
  const makeLi = (id, label) => {
    const li = document.createElement("li");
    li.dataset.wvjDocNode = "1";
    li.dataset.id = String(id);
    li.dataset.label = label;
    li.style.padding = "1px 6px";
    const span = document.createElement("span");
    span.className = "doc-label";
    span.textContent = label;
    const ul = document.createElement("ul");
    ul.style.margin = "0";
    ul.style.padding = "0 0 0 14px";
    ul.style.listStyle = "none";
    li.append(span, ul);
    return { li, ul };
  };

  for (const item of initial) {
    const node = { id: item.id, label: item.label, ...makeLi(item.id, item.label) };
    byId.set(item.id, node);
  }
  for (const item of initial) {
    const node = byId.get(item.id);
    if (item.parentId === -1) {
      rootList.append(node.li);
    } else {
      byId.get(item.parentId)?.ul.append(node.li);
    }
  }
  container.append(rootList);

  function applyOperation(op, domOpsRef) {
    if (op.kind === "insert") {
      const node = { id: op.id, label: op.label, ...makeLi(op.id, op.label) };
      byId.set(op.id, node);
      const parent = byId.get(op.parentId);
      const before = parent.ul.children[op.position] ?? null;
      parent.ul.insertBefore(node.li, before);
      domOpsRef.n += 1;
    } else if (op.kind === "delete") {
      const node = byId.get(op.id);
      node.li.remove();
      byId.delete(op.id);
      domOpsRef.n += 1;
    } else {
      const node = byId.get(op.id);
      node.li.remove();
      const parent = byId.get(op.parentId);
      const before = parent.ul.children[op.position] ?? null;
      parent.ul.insertBefore(node.li, before);
      domOpsRef.n += 1;
    }
  }

  function serializeCanonical() {
    const render = (ul) => {
      let out = "";
      for (const li of ul.children) {
        const id = li.dataset.id;
        const label = li.dataset.label ?? li.children[0]?.textContent ?? "";
        const childUl = li.children[1];
        out += `(${id}:${escapeCanonical(label)}[${childUl ? render(childUl) : ""}])`;
      }
      return out;
    };
    return render(rootList);
  }

  function verify(finalCanonical, expectedFinalNodes) {
    const serialized = serializeCanonical();
    const ok = serialized === finalCanonical && byId.size === expectedFinalNodes;
    return {
      ok,
      firstBad: ok
        ? ""
        : `rendered canonical != oracle (${serialized.length} vs ${finalCanonical.length} chars, ${byId.size} vs ${expectedFinalNodes} nodes)`,
      serialized,
    };
  }

  return { rootList, applyOperation, verify };
}

/** Instantiate Kotlin WasmGC module ONCE outside the timed loop. */
async function instantiateWasmGcModule() {
  const [wasmBytes, glueBytes, importsBytes, builtinsBytes] = await Promise.all([
    fetchBytes(WASM_URL),
    fetchBytes(GLUE_URL),
    fetchBytes(IMPORTS_URL),
    fetchBytes(BUILTINS_URL),
  ]);
  await WebAssembly.compile(wasmBytes, {
    builtins: ["js-string"],
    importedStringConstants: "'",
  });
  const decoder = new TextDecoder();
  const builtinsUrl = URL.createObjectURL(
    new Blob([builtinsBytes], { type: "text/javascript" }),
  );
  const importsSource = decoder.decode(importsBytes).replace(
    "'./text-gc-document-edit.js-builtins.mjs'",
    JSON.stringify(builtinsUrl),
  );
  const importsUrl = URL.createObjectURL(
    new Blob([importsSource], { type: "text/javascript" }),
  );
  const glueSource = decoder.decode(glueBytes).replace(
    "'./text-gc-document-edit.import-object.mjs'",
    JSON.stringify(importsUrl),
  );
  const glueUrl = URL.createObjectURL(new Blob([glueSource], { type: "text/javascript" }));
  globalThis.__TEXT_GC_DOCUMENT_EDIT_WASM_BYTES__ = wasmBytes;
  try {
    const module = await import(glueUrl);
    if (module.wasmGcFeatureProof() !== "0:array-backed child:1") {
      throw new Error("WasmGC managed-object feature proof failed");
    }
    return module;
  } finally {
    delete globalThis.__TEXT_GC_DOCUMENT_EDIT_WASM_BYTES__;
    URL.revokeObjectURL(glueUrl);
    URL.revokeObjectURL(importsUrl);
    URL.revokeObjectURL(builtinsUrl);
  }
}

export function createTodomvcHost() {
  return {
    supportedTargets: SUPPORTED_TARGETS,
    run: async ({ iterations = 30, targets = ["js", "wasm"], onProgress = () => {} }) => {
      const { targets: activeTargets, skipped } = selectSupportedTargets(targets, SUPPORTED_TARGETS);
      const fixtureText = new TextDecoder().decode(await fetchBytes(FIXTURE_URL));
      const { initial, operations } = parseFixture(fixtureText);

      const section = document.createElement("section");
      section.id = "wvj-todomvc-host";
      section.setAttribute("data-wvj-dom-host", WORKLOAD);
      section.style.margin = "16px 0";
      section.style.padding = "12px";
      section.style.border = "1px solid #666";
      section.style.borderRadius = "6px";
      section.style.background = "#101014";
      const heading = document.createElement("h2");
      heading.textContent = "Real DOM document tree (10,000-edit stream)";
      heading.style.margin = "0 0 8px";
      heading.style.fontSize = "13px";
      heading.style.color = "#bcd";
      const note = document.createElement("p");
      note.textContent =
        "Pre-instantiated JS or Kotlin WasmGC model computes the 10,000-edit document state inside the timer, then applies every edit to a real nested DOM tree, forces layout, and verifies canonical serialization byte-for-byte.";
      note.style.margin = "0 0 10px";
      note.style.fontSize = "11px";
      note.style.color = "#89a";
      const container = document.createElement("div");
      container.dataset.wvjDocContainer = "1";
      section.append(heading, note, container);
      document.querySelector("#main")?.prepend(section);

      const wasmGcModule = activeTargets.includes("wasm") ? await instantiateWasmGcModule() : null;

      const runPass = (target, { keep = false } = {}) => {
        if (target !== "js" && target !== "wasm") {
          throw new Error(`Unsupported target for ${WORKLOAD}: ${target}`);
        }
        const dom = buildDocumentDom({ container, initial });
        const t0 = performance.now();
        const oracle = target === "wasm"
          ? JSON.parse(wasmGcModule.runDocumentFixture(fixtureText))
          : executeFixture(fixtureText, "js-controlled");
        const tComputeEnd = performance.now();
        const ops = { n: 0 };
        for (const op of operations) dom.applyOperation(op, ops);
        const tApplyEnd = performance.now();
        const layoutMs = forceStyleAndLayout(dom.rootList);
        const tEnd = performance.now();
        const verified = dom.verify(oracle.canonical, oracle.counters["final-nodes"]);
        if (!keep) dom.rootList.remove();
        return {
          ms: tEnd - t0,
          phases: {
            computeMs: tComputeEnd - t0,
            domApplyMs: tApplyEnd - tComputeEnd,
            layoutMs,
          },
          verified,
          domOps: ops.n,
        };
      };

      const perTarget = {};
      for (let idx = 0; idx < activeTargets.length; idx++) {
        const target = activeTargets[idx];
        perTarget[target] = await runMeasuredTargetLoop({
          target,
          iterations,
          isLastTarget: idx === activeTargets.length - 1,
          runPass,
          onProgress,
        });
      }

      return {
        perTarget,
        detail: {
          workload: WORKLOAD,
          iterations,
          operations: operations.length,
          skippedTargets: skipped,
          note:
            "Kotlin WasmGC is compiled and instantiated once before timing; each pass times engine compute, 10,000 DOM mutations, and forced synchronous layout.",
        },
      };
    },
  };
}
