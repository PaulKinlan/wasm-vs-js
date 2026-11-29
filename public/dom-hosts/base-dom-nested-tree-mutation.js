// Real-DOM nested-tree host for the iframe orchestration bridge.
// Renders 500 initial nested <ul>/<li> nodes (with <span class="node-label"> + <ul>)
// and applies the 1,200-op mutation trace with real DOM APIs, cycle prevention,
// cascading subtree deletion, forced layout, and recursive DOM hierarchy verification.

import {
  generateNestedTreeActions,
  instantiateNestedTreeWasm,
  runNestedTreeDomTraceOnce,
  runNestedTreeMutationJSSteps,
  runNestedTreeMutationWasmSteps,
} from "/benchmarks/dom-nested-tree-mutation/engine.js";
import { runMeasuredTargetLoop, selectSupportedTargets } from "/dom-hosts/dom-host-utils.js";

const WORKLOAD = "dom-nested-tree-mutation";
const SUPPORTED_TARGETS = ["js", "wasm"];

export function createTodomvcHost() {
  return {
    supportedTargets: SUPPORTED_TARGETS,
    run: async ({ iterations = 30, targets = ["js", "wasm"], onProgress = () => {} }) => {
      const { targets: activeTargets, skipped } = selectSupportedTargets(targets, SUPPORTED_TARGETS);
      const actions = generateNestedTreeActions();

      const section = document.createElement("section");
      section.id = "wvj-todomvc-host";
      section.setAttribute("data-wvj-dom-host", WORKLOAD);
      section.style.margin = "16px 0";
      section.style.padding = "12px";
      section.style.border = "1px solid #666";
      section.style.borderRadius = "6px";
      section.style.background = "#101014";
      const heading = document.createElement("h2");
      heading.textContent = "Real DOM nested tree (1,200-op mutation trace)";
      heading.style.margin = "0 0 8px";
      heading.style.fontSize = "13px";
      heading.style.color = "#bcd";
      const note = document.createElement("p");
      note.textContent =
        "500-node nested tree: insert, cascading remove, acyclic subtree move, attribute update, and label replace applied with real DOM APIs and recursive DOM verification.";
      note.style.margin = "0 0 10px";
      note.style.fontSize = "11px";
      note.style.color = "#89a";
      const container = document.createElement("div");
      container.dataset.wvjNestedContainer = "1";
      section.append(heading, note, container);
      document.querySelector("#main")?.prepend(section);

      const wasmInstance = activeTargets.includes("wasm") ? await instantiateNestedTreeWasm() : null;

      const runPass = (target, { keep = false } = {}) => {
        if (target === "wasm") {
          return runNestedTreeDomTraceOnce({
            actions,
            computeSteps: () => runNestedTreeMutationWasmSteps(actions, wasmInstance),
            container,
            keep,
          });
        }
        if (target === "js") {
          return runNestedTreeDomTraceOnce({
            actions,
            computeSteps: () => runNestedTreeMutationJSSteps(actions),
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
          note: "Both JS and Wasm enforce acyclic moves and cascading subtree removal; the full rendered DOM tree is walked recursively after every pass.",
        },
      };
    },
  };
}
