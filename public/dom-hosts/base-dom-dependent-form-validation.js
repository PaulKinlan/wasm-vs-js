// Real-DOM form-validation host for the iframe orchestration bridge.
// Renders 10 labelled inputs + ARIA invalid states + per-rule alert messages and
// applies the 240-action trace (including invalid email inputs so all 5 rules fire).

import {
  generateFormActions,
  instantiateFormValidateWasm,
  runFormDomTraceOnce,
  runFormValidationJSSteps,
  runFormValidationWasmSteps,
} from "/benchmarks/dom-dependent-form-validation/engine.js";
import { runMeasuredTargetLoop, selectSupportedTargets } from "/dom-hosts/dom-host-utils.js";

const WORKLOAD = "dom-dependent-form-validation";
const SUPPORTED_TARGETS = ["js", "wasm"];

export function createTodomvcHost() {
  return {
    supportedTargets: SUPPORTED_TARGETS,
    run: async ({ iterations = 30, targets = ["js", "wasm"], onProgress = () => {} }) => {
      const { targets: activeTargets, skipped } = selectSupportedTargets(targets, SUPPORTED_TARGETS);
      const actions = generateFormActions({ includeInvalidEmails: true });

      const section = document.createElement("section");
      section.id = "wvj-todomvc-host";
      section.setAttribute("data-wvj-dom-host", WORKLOAD);
      section.style.margin = "16px 0";
      section.style.padding = "12px";
      section.style.border = "1px solid #666";
      section.style.borderRadius = "6px";
      section.style.background = "#101014";
      const heading = document.createElement("h2");
      heading.textContent = "Real DOM form (240-op input and blur validation trace)";
      heading.style.margin = "0 0 8px";
      heading.style.fontSize = "13px";
      heading.style.color = "#bcd";
      const note = document.createElement("p");
      note.textContent =
        "10 dependent fields: every step updates input.value, aria-invalid, and role=alert error banners via real DOM APIs, exercising all 5 validation rules.";
      note.style.margin = "0 0 10px";
      note.style.fontSize = "11px";
      note.style.color = "#89a";
      const container = document.createElement("div");
      container.dataset.wvjFormContainer = "1";
      section.append(heading, note, container);
      document.querySelector("#main")?.prepend(section);

      const wasmInstance = activeTargets.includes("wasm")
        ? await instantiateFormValidateWasm()
        : null;

      const runPass = (target, { keep = false } = {}) => {
        if (target === "wasm") {
          return runFormDomTraceOnce({
            actions,
            computeSteps: () => runFormValidationWasmSteps(actions, wasmInstance),
            container,
            keep,
          });
        }
        if (target === "js") {
          return runFormDomTraceOnce({
            actions,
            computeSteps: () => runFormValidationJSSteps(actions),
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
          note: "Wasm zeroes field memory at the start of every run; every pass verifies all 10 input values, aria-invalid attributes, and error masks.",
        },
      };
    },
  };
}
