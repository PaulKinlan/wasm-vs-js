// Real-DOM grid-movement host for the iframe orchestration bridge.
// Renders 128 entity cells on a 64x64 DOM grid and applies the 3,600-action
// move trace with real DOM APIs, forced layout, and exact final position verification.

import {
  generateGridActions,
  GRID_ENTITIES,
  instantiateGridWasm,
  runGridDomTraceOnce,
  runGridMovementJSSteps,
  runGridMovementWasm,
} from "/benchmarks/dom-grid-movement/engine.js";
import { runMeasuredTargetLoop, selectSupportedTargets } from "/dom-hosts/dom-host-utils.js";

const WORKLOAD = "dom-grid-movement";
const SUPPORTED_TARGETS = ["js", "wasm"];

export function createTodomvcHost() {
  return {
    supportedTargets: SUPPORTED_TARGETS,
    run: async ({ iterations = 30, targets = ["js", "wasm"], onProgress = () => {} }) => {
      const { targets: activeTargets, skipped } = selectSupportedTargets(targets, SUPPORTED_TARGETS);
      const actions = generateGridActions();

      const section = document.createElement("section");
      section.id = "wvj-todomvc-host";
      section.setAttribute("data-wvj-dom-host", WORKLOAD);
      section.style.margin = "16px 0";
      section.style.padding = "12px";
      section.style.border = "1px solid #666";
      section.style.borderRadius = "6px";
      section.style.background = "#101014";
      const heading = document.createElement("h2");
      heading.textContent = "Real DOM grid movement (3,600-move entity trace)";
      heading.style.margin = "0 0 8px";
      heading.style.fontSize = "13px";
      heading.style.color = "#bcd";
      const note = document.createElement("p");
      note.textContent =
        `${GRID_ENTITIES} entities on a 64x64 grid: each move updates real cell coordinates (style.left/top) followed by a forced layout read and position check.`;
      note.style.margin = "0 0 10px";
      note.style.fontSize = "11px";
      note.style.color = "#89a";
      const container = document.createElement("div");
      container.dataset.wvjGridContainer = "1";
      section.append(heading, note, container);
      document.querySelector("#main")?.prepend(section);

      const wasmInstance = activeTargets.includes("wasm") ? await instantiateGridWasm() : null;

      const runPass = (target, { keep = false } = {}) => {
        if (target === "wasm") {
          return runGridDomTraceOnce({
            actions,
            computeSteps: () => runGridMovementWasm(actions, wasmInstance),
            container,
            keep,
          });
        }
        if (target === "js") {
          return runGridDomTraceOnce({
            actions,
            computeSteps: () => runGridMovementJSSteps(actions),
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
          note: "Initial positions and labels are seeded once per pass; moves mutate only coordinates, followed by a synchronous layout read.",
        },
      };
    },
  };
}
