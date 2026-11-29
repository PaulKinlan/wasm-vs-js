import {
  generateFormActions,
  instantiateFormValidateWasm,
  runFormValidationJSSteps,
  runFormValidationWasmSteps,
} from "./engine.js";

const cachedActions = generateFormActions({ includeInvalidEmails: true });
let cachedWasmPromise = null;

function getWasm() {
  if (!cachedWasmPromise) cachedWasmPromise = instantiateFormValidateWasm();
  return cachedWasmPromise;
}

self.addEventListener("message", (event) => {
  const message = event.data;
  if (!message || message.type !== "run") return;
  const { token, target } = message;

  (async () => {
    let raw;
    if (target === "javascript" || target === "js-controlled") {
      raw = runFormValidationJSSteps(cachedActions);
    } else if (target === "wasm" || target === "wasm-linear-controlled") {
      const instance = await getWasm();
      raw = runFormValidationWasmSteps(cachedActions, instance);
    } else {
      throw new Error(`unknown target: ${target}`);
    }
    const lastMask = raw.steps.length > 0 ? raw.steps[raw.steps.length - 1].errMask : 0;
    const outputDigest =
      `form:${raw.totalValidations}:${raw.totalErrors}:${raw.activeErrorCount}:${lastMask}`;
    self.postMessage({
      type: "complete",
      token,
      result: {
        target,
        actionsProcessed: raw.actionsProcessed,
        totalValidations: raw.totalValidations,
        totalErrors: raw.totalErrors,
        activeErrorCount: raw.activeErrorCount,
        finalValid: raw.finalValid,
        outputDigest,
        checkpoints: cachedActions.length,
      },
    });
  })().catch((error) => {
    self.postMessage({
      type: "error",
      token,
      message: error instanceof Error ? error.message : String(error),
    });
  });
});
