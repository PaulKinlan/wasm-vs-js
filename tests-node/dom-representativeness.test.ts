import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MockDocument } from "./helpers/mock-dom";

const ROOT = path.resolve(__dirname, "..");

function instantiateLocalWasm(relPath: string): WebAssembly.Instance {
  const bytes = fs.readFileSync(path.join(ROOT, relPath));
  return new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
}

describe("All 11 real-DOM benchmarks: representativeness, JS-vs-WASM DOM parity, and iteration-2 safety", () => {
  let mockDoc: MockDocument;
  const origDocument = (globalThis as any).document;

  beforeEach(() => {
    mockDoc = new MockDocument();
    (globalThis as any).document = mockDoc;
  });

  afterEach(() => {
    (globalThis as any).document = origDocument;
  });

  it("0. dom-host-utils rejects silent JS fallback and excludes cold run from warmMedianMs", async () => {
    const utils = await import(
      pathToFileURL(path.join(ROOT, "public/dom-hosts/dom-host-utils.js")).href,
    );
    const { targets, skipped } = utils.selectSupportedTargets(
      ["js", "wasm", "c", "cpp", "rs", "dart"],
      ["js", "wasm"],
    );
    expect(targets).toEqual(["js", "wasm"]);
    expect(skipped).toEqual(["c", "cpp", "rs", "dart"]);

    const summary = utils.summarizeDomRuns(
      { ms: 50, phases: { computeMs: 30, domApplyMs: 15, layoutMs: 5 } },
      [
        { ms: 10, phases: { computeMs: 4, domApplyMs: 4, layoutMs: 2 } },
        { ms: 12, phases: { computeMs: 5, domApplyMs: 5, layoutMs: 2 } },
        { ms: 14, phases: { computeMs: 6, domApplyMs: 6, layoutMs: 2 } },
      ],
    );
    expect(summary.coldMs).toBe(50);
    expect(summary.warmMedianMs).toBe(12);
    expect(summary.minMs).toBe(10);
    expect(summary.maxMs).toBe(14);
    expect(summary.phases).toEqual({ computeMs: 5, domApplyMs: 5, layoutMs: 2 });
  });

  it("1. dom-keyed-list-mutation: true 2-node swap, 100% real list.children parity JS vs Wasm", async () => {
    const mod = await import(
      pathToFileURL(path.join(ROOT, "public/benchmarks/dom-keyed-list-mutation/engine.js")).href,
    );
    const actions = mod.generateKeyedListActions();
    const wasmInst = instantiateLocalWasm("public/artifacts/dom-keyed-list-mutation/dom_keyed_list.wasm");

    const jsPass = mod.runKeyedListDomTraceOnce({
      computeSteps: () => mod.runKeyedListMutationJSSteps(actions),
      container: mockDoc.main,
      keep: true,
    });
    const wasmPass1 = mod.runKeyedListDomTraceOnce({
      computeSteps: () => mod.runKeyedListMutationWasmSteps(actions, wasmInst),
      container: mockDoc.main,
      keep: true,
    });
    const wasmPass2 = mod.runKeyedListDomTraceOnce({
      computeSteps: () => mod.runKeyedListMutationWasmSteps(actions, wasmInst),
      container: mockDoc.main,
      keep: false,
    });

    expect(jsPass.verified.ok, jsPass.verified.firstBad).toBe(true);
    expect(wasmPass1.verified.ok, wasmPass1.verified.firstBad).toBe(true);
    expect(wasmPass2.verified.ok, wasmPass2.verified.firstBad).toBe(true);
    expect(jsPass.list.children.length).toBeGreaterThan(900);
    expect(wasmPass1.list.children.length).toBe(jsPass.list.children.length);
    for (let i = 0; i < jsPass.list.children.length; i++) {
      expect(wasmPass1.list.children[i].dataset.key).toBe(jsPass.list.children[i].dataset.key);
      expect(wasmPass1.list.children[i].textContent).toBe(jsPass.list.children[i].textContent);
    }
    expect(mockDoc.layoutReads).toBeGreaterThanOrEqual(3);
  });

  it("2. dom-nested-tree-mutation: preserves child <ul>s on replace_node, acyclic + cascading delete parity", async () => {
    const mod = await import(
      pathToFileURL(path.join(ROOT, "public/benchmarks/dom-nested-tree-mutation/engine.js")).href,
    );
    const actions = mod.generateNestedTreeActions();
    const wasmInst = instantiateLocalWasm(
      "public/artifacts/dom-nested-tree-mutation/dom_nested_tree.wasm",
    );

    const jsPass = mod.runNestedTreeDomTraceOnce({
      computeSteps: () => mod.runNestedTreeMutationJSSteps(actions),
      container: mockDoc.main,
      keep: true,
    });
    const wasmPass1 = mod.runNestedTreeDomTraceOnce({
      computeSteps: () => mod.runNestedTreeMutationWasmSteps(actions, wasmInst),
      container: mockDoc.main,
      keep: true,
    });
    const wasmPass2 = mod.runNestedTreeDomTraceOnce({
      computeSteps: () => mod.runNestedTreeMutationWasmSteps(actions, wasmInst),
      container: mockDoc.main,
      keep: false,
    });

    expect(jsPass.verified.ok, jsPass.verified.firstBad).toBe(true);
    expect(wasmPass1.verified.ok, wasmPass1.verified.firstBad).toBe(true);
    expect(wasmPass2.verified.ok, wasmPass2.verified.firstBad).toBe(true);
    expect(wasmPass1.verified.nodes).toBe(jsPass.verified.nodes);
    expect(jsPass.verified.nodes).toBeGreaterThan(20);
    expect(mockDoc.layoutReads).toBeGreaterThanOrEqual(3);
  });

  it("3. dom-table-sort-filter-pagination: O(N log N) merge sort + fixed cat_rank + timed compute", async () => {
    const mod = await import(
      pathToFileURL(path.join(ROOT, "public/benchmarks/dom-table-sort-filter-pagination/engine.js")).href,
    );
    const actions = mod.generateTableActions();
    const wasmInst = instantiateLocalWasm(
      "public/artifacts/dom-table-sort-filter-pagination/dom_table_sort.wasm",
    );

    const jsSteps = mod.runTableSortJSSteps(actions);
    const wasmSteps = mod.runTableSortWasmSteps(actions, wasmInst);
    expect(wasmSteps.filteredCount).toBe(jsSteps.filteredCount);
    expect(wasmSteps.pageScoreSum).toBe(jsSteps.pageScoreSum);
    expect(wasmSteps.slices).toEqual(jsSteps.slices);

    const jsPass = mod.runTableSortDomTraceOnce({
      computeSteps: () => mod.runTableSortJSSteps(actions),
      container: mockDoc.main,
      keep: false,
    });
    const wasmPass = mod.runTableSortDomTraceOnce({
      computeSteps: () => mod.runTableSortWasmSteps(actions, wasmInst),
      container: mockDoc.main,
      keep: false,
    });
    expect(jsPass.verified.ok, jsPass.verified.firstBad).toBe(true);
    expect(wasmPass.verified.ok, wasmPass.verified.firstBad).toBe(true);
    expect(jsPass.phases.computeMs).toBeGreaterThan(0);
    expect(wasmPass.phases.computeMs).toBeGreaterThan(0);
    expect(mockDoc.layoutReads).toBeGreaterThanOrEqual(2);
  });

  it("4. dom-dependent-form-validation: zero iter-2 memory leak, email rule fires, aria-invalid verified", async () => {
    const mod = await import(
      pathToFileURL(path.join(ROOT, "public/benchmarks/dom-dependent-form-validation/engine.js")).href,
    );
    const actions = mod.generateFormActions({ includeInvalidEmails: true });
    const wasmInst = instantiateLocalWasm(
      "public/artifacts/dom-dependent-form-validation/dom_form_validate.wasm",
    );

    const jsRes = mod.runFormValidationJSSteps(actions);
    const wasmRes1 = mod.runFormValidationWasmSteps(actions, wasmInst);
    const wasmRes2 = mod.runFormValidationWasmSteps(actions, wasmInst);

    // Must exercise email rule (bit 0) at least once!
    expect(jsRes.steps.some((s: any) => (s.errMask & 1) !== 0)).toBe(true);
    // Iteration 1 AND Iteration 2 must match JS identically (regression test for fields[] leak!).
    expect(wasmRes1.totalErrors).toBe(jsRes.totalErrors);
    expect(wasmRes2.totalErrors).toBe(jsRes.totalErrors);
    expect(wasmRes2.steps).toEqual(jsRes.steps);

    const domPass = mod.runFormDomTraceOnce({
      actions,
      computeSteps: () => mod.runFormValidationWasmSteps(actions, wasmInst),
      container: mockDoc.main,
      keep: false,
    });
    expect(domPass.verified.ok, domPass.verified.firstBad).toBe(true);
    expect(mockDoc.layoutReads).toBeGreaterThanOrEqual(1);
  });

  it("5. dom-virtualized-scrolling: pre-populated prefixSums parity and full row verification", async () => {
    const mod = await import(
      pathToFileURL(path.join(ROOT, "public/benchmarks/dom-virtualized-scrolling/engine.js")).href,
    );
    const actions = mod.generateScrollActions();
    const prefixSums = mod.buildPrefixSums();
    const wasmInst = mod.prepareVscrollWasm(
      instantiateLocalWasm("public/artifacts/dom-virtualized-scrolling/dom_vscroll.wasm"),
      prefixSums,
    );

    const jsPass = mod.runDomTraceOnce({
      actions,
      computeWindows: () =>
        actions.map((a: any) => mod.computeWindowJS(prefixSums, a.scrollTop, a.viewportHeight)),
      container: mockDoc.main,
      keep: false,
    });
    const wasmPass = mod.runDomTraceOnce({
      actions,
      computeWindows: () =>
        mod.runVirtualizedScrollingWasm(actions, wasmInst, { prefixReady: true }).windows,
      container: mockDoc.main,
      keep: false,
    });

    expect(jsPass.verified.ok, jsPass.verified.firstBad).toBe(true);
    expect(wasmPass.verified.ok, wasmPass.verified.firstBad).toBe(true);
    expect(wasmPass.domOps).toBe(jsPass.domOps);
    expect(mockDoc.layoutReads).toBeGreaterThanOrEqual(2);
  });

  it("6. dom-virtualized-grid-v1: .virtual-grid class, exact counters, and identical canonicalDom JS vs Wasm", async () => {
    const gridEngine = await import(
      pathToFileURL(path.join(ROOT, "benchmarks/base/dom-virtualized-grid/engine.js")).href,
    );
    const hostMod = await import(
      pathToFileURL(path.join(ROOT, "public/dom-hosts/base-dom-virtualized-grid.js")).href,
    );
    const fixture = new Uint8Array(
      fs.readFileSync(path.join(ROOT, "public/artifacts/dom-virtualized-grid-v1/fixture.bin")),
    );
    const wasmInst = await gridEngine.instantiateGridWasm(
      fs.readFileSync(path.join(ROOT, "public/artifacts/dom-virtualized-grid-v1/grid.wasm")),
    );

    const runOne = (target: "js" | "wasm") => {
      const dom = hostMod.createGridDom({ container: mockDoc.main });
      expect(dom.grid.className).toContain("virtual-grid");
      const exec = target === "wasm"
        ? gridEngine.createWasmGridExecution(wasmInst, fixture)
        : gridEngine.createJavaScriptGridExecution(fixture);
      for (let i = 0; i < gridEngine.ACTIONS; i++) {
        const step = exec.next();
        expect(step.done).toBe(false);
        dom.applyCommands(step.value.commands);
      }
      const done = exec.next();
      expect(done.done).toBe(true);
      const verified = dom.verify(done.value.counters, done.value.final);
      dom.grid.remove();
      return verified;
    };

    const jsV = runOne("js");
    const wasmV = runOne("wasm");
    expect(jsV.ok, jsV.firstBad).toBe(true);
    expect(wasmV.ok, wasmV.firstBad).toBe(true);
    expect(wasmV.canonical).toEqual(jsV.canonical);
    expect(mockDoc.layoutReads).toBe(600);
  });

  it("7. base-dom-todomvc-journey: ADD uses initial labels and JS/Wasm/C/C++/Rust emit identical commands", async () => {
    const ops = await import(pathToFileURL(path.join(ROOT, "public/dom-hosts/todomvc-ops.js")).href);
    const runtime = await import(
      pathToFileURL(path.join(ROOT, "public/artifacts/base-dom-todomvc-journey/runtime.js")).href,
    );
    const fixture = await import(
      pathToFileURL(path.join(ROOT, "benchmarks/base/dom-todomvc-journey/fixture.js")).href,
    );
    const encoded = runtime.encodeActionTrace();
    const labels = fixture.generateLabels();
    const editedLabels = fixture.editedLabels;

    const jsRes = runtime.runJavaScript(encoded);
    const todomvcWasm = await runtime.instantiateTodoWasm(
      fs.readFileSync(path.join(ROOT, "public/artifacts/base-dom-todomvc-journey/todomvc.wasm")),
    );
    const wasmRes = runtime.runWasm(todomvcWasm, encoded);
    expect(wasmRes.commands).toEqual(jsRes.commands);

    // ADD for id=5 MUST use initial labels[5], NOT future editedLabels[5]!
    const plan = ops.planDomOperations(wasmRes.commands, labels, editedLabels);
    const add5 = plan.find((p: any) => p.op === "add" && p.id === 5);
    const edit5 = plan.find((p: any) => p.op === "edit" && p.id === 5);
    expect(add5.label).toBe(labels[5]);
    expect(edit5.label).toBe(editedLabels[5]);

    // Verify multilang C, C++, Rust command-emitting engines match byte-for-byte too!
    for (const lang of ["c", "cpp", "rs"]) {
      const inst = instantiateLocalWasm(
        `public/artifacts/multilang-wasm-benchmark/todomvc_engine_${lang}.wasm`,
      );
      const mem = inst.exports.memory as WebAssembly.Memory;
      const inOff = 0;
      const cmdOff = encoded.byteLength + 1024;
      const stateOff = cmdOff + encoded.byteLength + 1024;
      new Int32Array(mem.buffer, inOff, encoded.length).set(encoded);
      const count = encoded.length / 4;
      expect(Number((inst.exports.run as any)(count, inOff, cmdOff, stateOff)), lang).toBe(count);
      const emitted = Array.from(new Int32Array(mem.buffer, cmdOff, encoded.length));
      expect(emitted, lang).toEqual(jsRes.commands);
    }
  });

  it("8. vdom-diff-patch-demo: pure JS vs Wasm diff applied to mounted treeA matches treeB HTML byte-for-byte", async () => {
    const engine = await import(
      pathToFileURL(path.join(ROOT, "public/benchmarks/vdom-diff-patch-demo/engine.js")).href,
    );
    const hostMod = await import(
      pathToFileURL(path.join(ROOT, "public/dom-hosts/base-vdom-diff-patch.js")).href,
    );
    const fixture = engine.generateVDOMFixture();
    const expectedHtml = engine.serializeVDOMToCanonicalHTML(fixture.treeB);
    const wasmInst = instantiateLocalWasm("public/artifacts/vdom-diff-patch/vdom-diff-patch.wasm");

    const jsPatches = engine.createVDOMPatches(fixture.treeA, fixture.treeB).patches;
    const wasmPatches = engine.diffVdomWasmOnly(fixture, wasmInst).patches;
    expect(wasmPatches).toEqual(jsPatches);

    const mount = mockDoc.createElement("div");
    mockDoc.main.append(mount);
    const adapter = new engine.DOMHostAdapter(mockDoc, mount);
    adapter.createTree(fixture.treeA);
    adapter.applyPatches(wasmPatches);
    const renderedHtml = hostMod.serializeRenderedDom(mount);
    expect(renderedHtml).toBe(expectedHtml);
  });

  it("9. game-dom-tactics-grid: renders 96 cells + 24 unit tokens + HP bars across 60 turns", async () => {
    const game = await import(
      pathToFileURL(path.join(ROOT, "benchmarks/v2/game-family/engine.js")).href,
    );
    const fixtures = await import(
      pathToFileURL(path.join(ROOT, "benchmarks/v2/game-family/fixtures.js")).href,
    );
    const hostMod = await import(
      pathToFileURL(path.join(ROOT, "public/dom-hosts/base-game-dom-tactics-grid.js")).href,
    );
    const fixture = fixtures.generateFixture("game.dom-tactics-grid.v1");
    const result = game.runGameJavaScript("game.dom-tactics-grid.v1", fixture);
    const dom = hostMod.buildTacticsGridDom({ container: mockDoc.main });
    const ops = { n: 0 };
    for (let i = 0; i < result.replay.length; i++) dom.applyTurn(result.replay[i], ops, i);
    const verified = dom.verifyFinal(result.visual);
    expect(verified.ok, verified.firstBad).toBe(true);
    expect(verified.cells).toBe(96);
  });

  it("10. dom-grid-movement: non-cumulative domOps === steps.length and exact JS vs Wasm DOM parity", async () => {
    const mod = await import(
      pathToFileURL(path.join(ROOT, "public/benchmarks/dom-grid-movement/engine.js")).href,
    );
    const actions = mod.generateGridActions();
    const wasmInst = instantiateLocalWasm("public/artifacts/dom-grid-movement/dom_grid.wasm");

    const jsPass = mod.runGridDomTraceOnce({
      computeSteps: () => mod.runGridMovementJSSteps(actions),
      container: mockDoc.main,
      keep: false,
    });
    const wasmPass = mod.runGridDomTraceOnce({
      computeSteps: () => mod.runGridMovementWasm(actions, wasmInst),
      container: mockDoc.main,
      keep: false,
    });

    expect(jsPass.verified.ok, jsPass.verified.firstBad).toBe(true);
    expect(wasmPass.verified.ok, wasmPass.verified.firstBad).toBe(true);
    // Regression check: domOps must equal step count (NOT 4,117,015 cumulative triangular sum!).
    expect(jsPass.domOps).toBe(jsPass.steps);
    expect(wasmPass.domOps).toBe(jsPass.domOps);
    expect(mockDoc.layoutReads).toBeGreaterThanOrEqual(2);
  });

  it("11. text-gc-document-edit-v1: real DOM applies all 10,000 edits and matches canonical oracle byte-for-byte", async () => {
    const workload = await import(
      pathToFileURL(path.join(ROOT, "benchmarks/v1/text-gc-document-edit/workload.js")).href,
    );
    const hostMod = await import(
      pathToFileURL(path.join(ROOT, "public/dom-hosts/base-text-gc-document-edit.js")).href,
    );
    const fixtureText = fs.readFileSync(
      path.join(ROOT, "public/artifacts/text-gc-document-edit/fixture.v1.txt"),
      "utf8",
    );
    const { initial, operations } = workload.parseFixture(fixtureText);
    const oracle = workload.executeFixture(fixtureText, "js-controlled");

    const dom = hostMod.buildDocumentDom({ container: mockDoc.main, initial });
    const ops = { n: 0 };
    for (const op of operations) dom.applyOperation(op, ops);
    const verified = dom.verify(oracle.canonical, oracle.counters["final-nodes"]);
    expect(verified.ok, verified.firstBad).toBe(true);
    expect(ops.n).toBe(10_000);
  });
});
