// Real-DOM table-sort host for the iframe orchestration bridge.
// Renders a <table> (5,000 logical rows, 50-row page) and applies the 120-action
// sort/filter/paginate/edit trace with compute, DOM apply, and layout timed inside
// each pass and full cell-by-cell DOM verification.

import {
  generateTableActions,
  instantiateTableSortWasm,
  runTableSortDomTraceOnce,
  runTableSortJSSteps,
  runTableSortWasmSteps,
} from "/benchmarks/dom-table-sort-filter-pagination/engine.js";
import { runMeasuredTargetLoop, selectSupportedTargets } from "/dom-hosts/dom-host-utils.js";

const WORKLOAD = "dom-table-sort-filter-pagination";
const SUPPORTED_TARGETS = ["js", "wasm"];

export function createTodomvcHost() {
  return {
    supportedTargets: SUPPORTED_TARGETS,
    run: async ({ iterations = 30, targets = ["js", "wasm"], onProgress = () => {} }) => {
      const { targets: activeTargets, skipped } = selectSupportedTargets(targets, SUPPORTED_TARGETS);
      const actions = generateTableActions();

      const section = document.createElement("section");
      section.id = "wvj-todomvc-host";
      section.setAttribute("data-wvj-dom-host", WORKLOAD);
      section.style.margin = "16px 0";
      section.style.padding = "12px";
      section.style.border = "1px solid #666";
      section.style.borderRadius = "6px";
      section.style.background = "#101014";
      const heading = document.createElement("h2");
      heading.textContent = "Real DOM table (120-op sort, filter, paginate, and edit trace)";
      heading.style.margin = "0 0 8px";
      heading.style.fontSize = "13px";
      heading.style.color = "#bcd";
      const note = document.createElement("p");
      note.textContent =
        "5,000 rows, 50-row page: both JS and Wasm run O(N log N) stable sorting inside the timed pass, rebuild tbody via real DOM APIs, and commit layout.";
      note.style.margin = "0 0 10px";
      note.style.fontSize = "11px";
      note.style.color = "#89a";
      const container = document.createElement("div");
      container.dataset.wvjTableContainer = "1";
      section.append(heading, note, container);
      document.querySelector("#main")?.prepend(section);

      const wasmInstance = activeTargets.includes("wasm") ? await instantiateTableSortWasm() : null;

      const runPass = (target, { keep = false } = {}) => {
        if (target === "wasm") {
          return runTableSortDomTraceOnce({
            actions,
            computeSteps: () => runTableSortWasmSteps(actions, wasmInstance),
            container,
            keep,
          });
        }
        if (target === "js") {
          return runTableSortDomTraceOnce({
            actions,
            computeSteps: () => runTableSortJSSteps(actions),
            container,
            keep,
          });
        }
        throw new Error(`Unsupported target for ${WORKLOAD}: ${target}`);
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
          actions: actions.length,
          skippedTargets: skipped,
          note: "Compute (stable O(N log N) sort/filter/slice), tbody DOM updates, and forced layout are all timed together and broken out by phase.",
        },
      };
    },
  };
}
