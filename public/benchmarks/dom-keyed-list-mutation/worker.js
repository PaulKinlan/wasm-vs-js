import {
  generateKeyedListActions,
  instantiateKeyedListWasm,
  runKeyedListMutationJSSteps,
  runKeyedListMutationWasmSteps,
} from "./engine.js";

const cachedActions = generateKeyedListActions();
let cachedWasmPromise = null;

function getWasm() {
  if (!cachedWasmPromise) cachedWasmPromise = instantiateKeyedListWasm();
  return cachedWasmPromise;
}

self.addEventListener("message", (event) => {
  const message = event.data;
  if (!message || message.type !== "run") return;
  const { token, target } = message;

  (async () => {
    let raw;
    if (target === "javascript" || target === "js-controlled") {
      raw = runKeyedListMutationJSSteps(cachedActions);
    } else if (target === "wasm" || target === "wasm-linear-controlled") {
      const instance = await getWasm();
      raw = runKeyedListMutationWasmSteps(cachedActions, instance);
    } else {
      throw new Error(`unknown target: ${target}`);
    }
    const outputDigest =
      `keyed:${raw.finalItemCount}:${raw.patchesCount}:${raw.textMutations}:${raw.finalKeySum}`;
    self.postMessage({
      type: "complete",
      token,
      result: {
        target,
        actionsProcessed: raw.actionsProcessed,
        finalItemCount: raw.finalItemCount,
        patchesCount: raw.patchesCount,
        textMutations: raw.textMutations,
        finalKeySum: raw.finalKeySum,
        stepCount: raw.steps.length,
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
