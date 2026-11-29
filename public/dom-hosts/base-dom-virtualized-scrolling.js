// Real-DOM virtualized-scrolling host for the iframe orchestration bridge.
// Pre-populates the 100k prefixSums table once for BOTH JS and Wasm outside the
// timed loop, then times visible-window calculation + DOM recycling + layout.

import {
  buildPrefixSums,
  computeWindowJS,
  generateScrollActions,
  instantiateVscrollWasm,
  prepareVscrollWasm,
  runDomTraceOnce,
  runVirtualizedScrollingWasm,
  VSCROLL_ROW_COUNT,
} from "/benchmarks/dom-virtualized-scrolling/engine.js";
import { runMeasuredTargetLoop, selectSupportedTargets } from "/dom-hosts/dom-host-utils.js";

const WORKLOAD = "dom-virtualized-scrolling";
const SUPPORTED_TARGETS = ["js", "wasm"];

export function createTodomvcHost() {
  return {
    supportedTargets: SUPPORTED_TARGETS,
    run: async ({ iterations = 30, targets = ["js", "wasm"], onProgress = () => {} }) => {
      const { targets: activeTargets, skipped } = selectSupportedTargets(targets, SUPPORTED_TARGETS);
      const actions = generateScrollActions();
      const prefixSums = buildPrefixSums();

      const section = document.createElement("section");
      section.id = "wvj-todomvc-host";
      section.setAttribute("data-wvj-dom-host", WORKLOAD);
      section.style.margin = "16px 0";
      section.style.padding = "12px";
      section.style.border = "1px solid #666";
      section.style.borderRadius = "6px";
      section.style.background = "#101014";
      const heading = document.createElement("h2");
      heading.textContent = "Real virtualized DOM list (1,800-action scroll trace)";
      heading.style.margin = "0 0 8px";
      heading.style.fontSize = "13px";
      heading.style.color = "#bcd";
      const note = document.createElement("p");
      note.textContent =
        `${VSCROLL_ROW_COUNT.toLocaleString()} logical rows (30 to 90px variable heights): rows are created, recycled, and positioned via real DOM APIs, with every rendered row verified.`;
      note.style.margin = "0 0 10px";
      note.style.fontSize = "11px";
      note.style.color = "#89a";
      const container = document.createElement("div");
      container.dataset.wvjVlistContainer = "1";
      section.append(heading, note, container);
      document.querySelector("#main")?.prepend(section);

      const wasmInstance = activeTargets.includes("wasm")
        ? prepareVscrollWasm(await instantiateVscrollWasm(), prefixSums)
        : null;

      const runPass = (target, { keep = false } = {}) => {
        if (target === "wasm") {
          const computeWindows = () =>
            runVirtualizedScrollingWasm(actions, wasmInstance, { prefixReady: true }).windows;
          return runDomTraceOnce({ actions, computeWindows, container, keep });
        }
        if (target === "js") {
          const computeWindows = () =>
            actions.map((action) =>
              computeWindowJS(prefixSums, action.scrollTop, action.viewportHeight)
            );
          return runDomTraceOnce({ actions, computeWindows, container, keep });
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
          note: "Both JS and Wasm reuse the 100k prefixSums table prepared once at startup; every visible row's index, text, and top offset are verified.",
        },
      };
    },
  };
}
