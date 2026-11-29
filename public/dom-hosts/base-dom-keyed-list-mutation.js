// Real-DOM keyed-list host for the iframe orchestration bridge.
// Renders 1,000 initial <li> nodes and applies the 2,000-action mutation trace
// with real DOM APIs (appendChild, removeChild, insertBefore, textContent) and
// verifies every rendered <li> in list.children against the model.

import {
  generateKeyedListActions,
  instantiateKeyedListWasm,
  runKeyedListDomTraceOnce,
  runKeyedListMutationJSSteps,
  runKeyedListMutationWasmSteps,
} from "/benchmarks/dom-keyed-list-mutation/engine.js";
import { runMeasuredTargetLoop, selectSupportedTargets } from "/dom-hosts/dom-host-utils.js";

const WORKLOAD = "dom-keyed-list-mutation";
const SUPPORTED_TARGETS = ["js", "wasm"];

export function createTodomvcHost() {
  return {
    supportedTargets: SUPPORTED_TARGETS,
    run: async ({ iterations = 30, targets = ["js", "wasm"], onProgress = () => {} }) => {
      const { targets: activeTargets, skipped } = selectSupportedTargets(targets, SUPPORTED_TARGETS);
      const actions = generateKeyedListActions();

      const section = document.createElement("section");
      section.id = "wvj-todomvc-host";
      section.setAttribute("data-wvj-dom-host", WORKLOAD);
      section.style.margin = "16px 0";
      section.style.padding = "12px";
      section.style.border = "1px solid #666";
      section.style.borderRadius = "6px";
      section.style.background = "#101014";
      const heading = document.createElement("h2");
      heading.textContent = "Real DOM keyed list (2,000-op mutation trace)";
      heading.style.margin = "0 0 8px";
      heading.style.fontSize = "13px";
      heading.style.color = "#bcd";
      const note = document.createElement("p");
      note.textContent =
        "1,000 keyed <li> nodes: insert, remove, two-node swap, update, and move applied via real DOM APIs with forced layout and full DOM-child verification.";
      note.style.margin = "0 0 10px";
      note.style.fontSize = "11px";
      note.style.color = "#89a";
      const container = document.createElement("div");
      container.dataset.wvjKeyedContainer = "1";
      section.append(heading, note, container);
      document.querySelector("#main")?.prepend(section);

      const wasmInstance = activeTargets.includes("wasm") ? await instantiateKeyedListWasm() : null;

      const runPass = (target, { keep = false } = {}) => {
        if (target === "wasm") {
          return runKeyedListDomTraceOnce({
            actions,
            computeSteps: () => runKeyedListMutationWasmSteps(actions, wasmInstance),
            container,
            keep,
          });
        }
        if (target === "js") {
          return runKeyedListDomTraceOnce({
            actions,
            computeSteps: () => runKeyedListMutationJSSteps(actions),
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
          note: "Timings separate engine compute, DOM patch application, and forced synchronous layout. Every rendered <li> in list.children is checked against the model.",
        },
      };
    },
  };
}
