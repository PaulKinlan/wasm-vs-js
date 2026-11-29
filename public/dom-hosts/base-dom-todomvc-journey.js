// Real-DOM TodoMVC benchmark host for the iframe orchestration bridge.
//
// Pre-instantiates JS, linear Wasm (todomvc.wasm), and optional multi-language
// command-producing Wasm engines (C, C++, Rust) ONCE outside the timed loop.
// Every iteration runs the selected engine, consumes its ACTUAL emitted 150
// typed commands (never ignoring engine output), applies them to a real TodoMVC
// DOM (with checkboxes, labels, .wvj-edit inputs, destroy buttons, and filter
// visibility), forces synchronous layout, and verifies every rendered item.

import { planDomOperations, summarizePlan } from "./todomvc-ops.js";
import {
  forceStyleAndLayout,
  runMeasuredTargetLoop,
  selectSupportedTargets,
} from "/dom-hosts/dom-host-utils.js";

const WORKLOAD = "base-dom-todomvc-journey";
const REGISTRATION_ROUTE = `/data/${WORKLOAD}.v1.json`;
const SUPPORTED_TARGETS = ["js", "wasm", "c", "cpp", "rs"];
const MULTILANG_WASM_URLS = Object.freeze({
  c: "/artifacts/multilang-wasm-benchmark/todomvc_engine_c.wasm",
  cpp: "/artifacts/multilang-wasm-benchmark/todomvc_engine_cpp.wasm",
  rs: "/artifacts/multilang-wasm-benchmark/todomvc_engine_rs.wasm",
});
const REQUIRED_ROUTES = Object.freeze([
  "/data/workloads.v1.json",
  "/benchmarks/base/dom-todomvc-journey/engine.js",
  "/benchmarks/base/dom-todomvc-journey/fixture.js",
  "/artifacts/base-dom-todomvc-journey/runtime.js",
  "/artifacts/base-dom-todomvc-journey/todomvc.wasm",
  "/artifacts/base-dom-todomvc-journey/fixture.json",
  "/artifacts/base-dom-todomvc-journey/output-manifest.json",
  "/artifacts/base-dom-todomvc-journey/build-manifest.json",
]);

async function sha256(bytes) {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
    .map((value) => value.toString(16).padStart(2, "0")).join("");
}

async function fetchBytes(route) {
  const response = await fetch(route, { cache: "no-store" });
  if (!response.ok) throw new Error(`${route} returned ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

async function loadExactPackage() {
  const registrationBytes = await fetchBytes(REGISTRATION_ROUTE);
  const registration = JSON.parse(new TextDecoder().decode(registrationBytes));
  const byRoute = new Map(registration.artifacts.map((artifact) => [artifact.route, artifact]));
  byRoute.set(registration.fixture.route, registration.fixture);
  byRoute.set(registration.oracle.route, registration.oracle);
  const fetched = new Map();
  for (const route of REQUIRED_ROUTES) {
    const expected = route === "/data/workloads.v1.json"
      ? { sha256: registration.frozenCatalog.sha256 }
      : byRoute.get(route);
    if (!expected) throw new Error(`registration omits ${route}`);
    const bytes = await fetchBytes(route);
    if (await sha256(bytes) !== expected.sha256) {
      throw new Error(`raw byte hash mismatch: ${route}`);
    }
    fetched.set(route, bytes);
  }
  const build = JSON.parse(new TextDecoder().decode(
    fetched.get("/artifacts/base-dom-todomvc-journey/build-manifest.json"),
  ));
  if (build.sourceCommit !== registration.sourceCommit || build.sourceCommit.length !== 40) {
    throw new Error("accepted source root mismatch");
  }
  return { fetched, registration };
}

async function importModule(bytes) {
  const url = URL.createObjectURL(new Blob([bytes], { type: "text/javascript" }));
  try {
    return await import(url);
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function createTodomvcHost() {
  const { fetched } = await loadExactPackage();
  const runtime = await importModule(fetched.get("/artifacts/base-dom-todomvc-journey/runtime.js"));
  const fixture = await importModule(
    fetched.get("/benchmarks/base/dom-todomvc-journey/fixture.js"),
  );
  const encoded = runtime.encodeActionTrace();
  const labels = fixture.generateLabels();
  const editedLabels = fixture.editedLabels ?? {};
  const todomvcWasmBytes = fetched.get("/artifacts/base-dom-todomvc-journey/todomvc.wasm");

  // Compute expected final item state from the authoritative JS engine once for oracle verification.
  const referenceRun = runtime.runJavaScript(encoded);
  const expectedAliveIds = [];
  const expectedCompletedIds = new Set();
  for (let id = 0; id < 100; id++) {
    if (referenceRun.flags[id] & 1) {
      expectedAliveIds.push(id);
      if (referenceRun.flags[id] & 2) expectedCompletedIds.add(id);
    }
  }

  function createUi() {
    const root = document.createElement("div");
    root.id = "wvj-todomvc-host";
    root.className = "wvj-todomvc-app";
    const input = document.createElement("input");
    input.id = "wvj-todo-input";
    input.setAttribute("type", "text");
    root.append(input);
    const list = document.createElement("ul");
    list.id = "wvj-todo-list";
    root.append(list);
    const footer = document.createElement("div");
    footer.id = "wvj-todo-footer";
    const filterAll = document.createElement("a");
    filterAll.id = "wvj-filter-all";
    filterAll.href = "#/";
    filterAll.textContent = "All";
    const filterActive = document.createElement("a");
    filterActive.id = "wvj-filter-active";
    filterActive.href = "#/active";
    filterActive.textContent = "Active";
    const filterCompleted = document.createElement("a");
    filterCompleted.id = "wvj-filter-completed";
    filterCompleted.href = "#/completed";
    filterCompleted.textContent = "Completed";
    footer.append(filterAll, filterActive, filterCompleted);
    root.append(footer);
    document.body.append(root);
    root.style.position = "fixed";
    root.style.top = "0";
    root.style.left = "0";
    root.style.right = "0";
    root.style.zIndex = "9999";
    root.style.background = "#fff";
    root.style.color = "#111";
    root.style.padding = "12px";
    root.style.borderBottom = "1px solid #ccc";
    return { root, list, filterAll, filterActive, filterCompleted };
  }

  function selectFilter(ui, filterState) {
    ui.filterAll.classList.remove("selected");
    ui.filterActive.classList.remove("selected");
    ui.filterCompleted.classList.remove("selected");
    if (filterState === 0) ui.filterAll.classList.add("selected");
    else if (filterState === 1) ui.filterActive.classList.add("selected");
    else ui.filterCompleted.classList.add("selected");
    ui.root.dataset.filter = String(filterState);
  }

  function resetUi(ui, filterState) {
    ui.list.replaceChildren();
    selectFilter(ui, filterState);
  }

  function applyOp(ui, item, byId) {
    const { op, id } = item;
    if (op === "add") {
      const li = document.createElement("li");
      li.className = "wvj-todo";
      li.dataset.id = String(id);
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.className = "wvj-toggle";
      checkbox.setAttribute("aria-label", `Toggle ${item.label}`);
      const label = document.createElement("label");
      label.className = "wvj-label";
      label.textContent = item.label;
      const edit = document.createElement("input");
      edit.type = "text";
      edit.className = "wvj-edit";
      edit.value = item.label;
      edit.hidden = true;
      const destroy = document.createElement("button");
      destroy.type = "button";
      destroy.className = "wvj-destroy";
      destroy.setAttribute("aria-label", `Remove ${item.label}`);
      li.append(checkbox, label, edit, destroy);
      ui.list.append(li);
      byId.set(id, { li, checkbox, label, edit });
      return;
    }
    if (op === "filter") {
      selectFilter(ui, item.value);
      for (const { li } of byId.values()) {
        const completed = li.classList.contains("completed");
        const shouldHide = (item.value === 1 && completed) || (item.value === 2 && !completed);
        li.classList.toggle("wvj-hidden", shouldHide);
        li.hidden = shouldHide;
      }
      return;
    }
    const entry = byId.get(id);
    if (!entry) return;
    if (op === "toggle") {
      entry.li.classList.toggle("completed", item.value);
      entry.checkbox.checked = item.value;
      return;
    }
    if (op === "edit") {
      entry.label.textContent = item.label;
      entry.edit.value = item.label;
      if (item.focus === 1) {
        entry.edit.hidden = false;
        if (typeof entry.edit.focus === "function") entry.edit.focus();
        ui.root.dataset.focusedId = String(id);
      }
      return;
    }
    if (op === "remove") {
      entry.li.remove();
      byId.delete(id);
    }
  }

  function verifyRenderedDom(ui, plan) {
    const summary = summarizePlan(plan);
    if (
      summary.add !== 100 || summary.toggle !== 34 || summary.filter !== 3 ||
      summary.remove !== 10 || summary.edit !== 3
    ) {
      return { ok: false, firstBad: `plan shape drifted: ${JSON.stringify(summary)}` };
    }
    const items = [...ui.list.querySelectorAll("li[data-id]")];
    if (items.length !== expectedAliveIds.length) {
      return { ok: false, firstBad: `alive count ${items.length} !== ${expectedAliveIds.length}` };
    }
    let completedCount = 0;
    for (let i = 0; i < items.length; i++) {
      const li = items[i];
      const id = Number(li.dataset.id);
      if (id !== expectedAliveIds[i]) {
        return { ok: false, firstBad: `item[${i}] id=${id} expected=${expectedAliveIds[i]}` };
      }
      const expectedCompleted = expectedCompletedIds.has(id);
      const isCompleted = li.classList.contains("completed");
      if (isCompleted !== expectedCompleted) {
        return { ok: false, firstBad: `item ${id} completed=${isCompleted}` };
      }
      if (isCompleted) completedCount++;
      const expectedLabel = referenceRun.versions[id] === 1
        ? (editedLabels[id] ?? labels[id])
        : labels[id];
      const labelEl = li.querySelector(".wvj-label");
      if (!labelEl || labelEl.textContent !== expectedLabel) {
        return {
          ok: false,
          firstBad: `item ${id} label="${labelEl?.textContent}" expected="${expectedLabel}"`,
        };
      }
      if (li.hidden || li.classList.contains("wvj-hidden")) {
        return { ok: false, firstBad: `item ${id} unexpectedly hidden under ALL filter` };
      }
    }
    if (completedCount !== 30) {
      return { ok: false, firstBad: `completed count ${completedCount} !== 30` };
    }
    if (ui.root.dataset.filter !== "0" || !ui.filterAll.classList.contains("selected")) {
      return { ok: false, firstBad: `filter state drifted: ${ui.root.dataset.filter}` };
    }
    if (ui.root.dataset.focusedId !== "95") {
      return { ok: false, firstBad: `focused id drifted: ${ui.root.dataset.focusedId}` };
    }
    return { ok: true, firstBad: "", alive: items.length, completed: completedCount };
  }

  function runMultilangCommandEngine(inst) {
    const mem = inst.exports.memory;
    const count = encoded.length / 4;
    const inOff = 0;
    const cmdOff = encoded.byteLength + 1024;
    const stateOff = cmdOff + encoded.byteLength + 1024;
    const need = stateOff + 256;
    if (mem.buffer.byteLength < need) {
      mem.grow(Math.ceil((need - mem.buffer.byteLength) / 65536));
    }
    new Int32Array(mem.buffer, inOff, encoded.length).set(encoded);
    const ret = Number(inst.exports.run(count, inOff, cmdOff, stateOff));
    if (ret !== count) throw new Error(`todomvc multilang engine returned ${ret}/${count}`);
    return new Int32Array(mem.buffer, cmdOff, encoded.length).slice();
  }

  async function run({ iterations = 30, targets = ["js", "wasm"], onProgress = () => {} }) {
    const { targets: activeTargets, skipped } = selectSupportedTargets(targets, SUPPORTED_TARGETS);
    const ui = createUi();
    // Pre-instantiate every requested Wasm engine ONCE outside the timed loop.
    const todomvcWasm = activeTargets.includes("wasm")
      ? await runtime.instantiateTodoWasm(todomvcWasmBytes)
      : null;
    const multilangInstances = new Map();
    for (const key of ["c", "cpp", "rs"]) {
      if (!activeTargets.includes(key)) continue;
      const bytes = await fetchBytes(MULTILANG_WASM_URLS[key]);
      const { instance } = await WebAssembly.instantiate(bytes, {});
      multilangInstances.set(key, instance);
    }

    const consoleErrors = [];
    const onError = (event) => {
      if (event && (event.message || event.error)) {
        consoleErrors.push(event.message || String(event.error));
      }
    };
    globalThis.addEventListener("error", onError);

    const runPass = (target) => {
      resetUi(ui, 0);
      delete ui.root.dataset.focusedId;
      const t0 = performance.now();
      let emittedCommands;
      if (target === "js") {
        emittedCommands = runtime.runJavaScript(encoded).commands;
      } else if (target === "wasm") {
        emittedCommands = runtime.runWasm(todomvcWasm, encoded).commands;
      } else if (multilangInstances.has(target)) {
        emittedCommands = runMultilangCommandEngine(multilangInstances.get(target));
      } else {
        throw new Error(`Unsupported target for ${WORKLOAD}: ${target}`);
      }
      // Always decode the ACTUAL command stream returned by the engine under test.
      const plan = planDomOperations(emittedCommands, labels, editedLabels);
      const tComputeEnd = performance.now();
      const byId = new Map();
      for (const item of plan) applyOp(ui, item, byId);
      const tApplyEnd = performance.now();
      const layoutMs = forceStyleAndLayout(ui.root);
      const tEnd = performance.now();
      const verified = verifyRenderedDom(ui, plan);
      return {
        ms: tEnd - t0,
        phases: {
          computeMs: tComputeEnd - t0,
          domApplyMs: tApplyEnd - tComputeEnd,
          layoutMs,
        },
        verified,
      };
    };

    const perTarget = {};
    try {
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
    } finally {
      globalThis.removeEventListener("error", onError);
    }

    return {
      perTarget,
      consoleErrors,
      detail: {
        workload: WORKLOAD,
        mode: "real-dom-iframe",
        renderedDom: true,
        skippedTargets: skipped,
        note:
          "Each pre-instantiated engine computes and emits the 150-command TodoMVC stream; the host decodes those emitted commands, mutates the real DOM, forces layout, and verifies all 90 final items.",
      },
    };
  }

  return { run, supportedTargets: SUPPORTED_TARGETS };
}
