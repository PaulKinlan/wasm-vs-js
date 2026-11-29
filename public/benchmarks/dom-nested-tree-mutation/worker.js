import {
  generateNestedTreeActions,
  instantiateNestedTreeWasm,
  runNestedTreeMutationJSSteps,
  runNestedTreeMutationWasmSteps,
} from "./engine.js";

const cachedActions = generateNestedTreeActions();
let cachedWasmPromise = null;

function getWasm() {
  if (!cachedWasmPromise) cachedWasmPromise = instantiateNestedTreeWasm();
  return cachedWasmPromise;
}

self.addEventListener("message", (event) => {
  const message = event.data;
  if (!message || message.type !== "run") return;
  const { token, target } = message;

  (async () => {
    let raw;
    if (target === "javascript" || target === "js-controlled") {
      raw = runNestedTreeMutationJSSteps(cachedActions);
    } else if (target === "wasm" || target === "wasm-linear-controlled") {
      const instance = await getWasm();
      raw = runNestedTreeMutationWasmSteps(cachedActions, instance);
    } else {
      throw new Error(`unknown target: ${target}`);
    }
    const idSum = raw.nodes.reduce((acc, n) => acc + n.id, 0);
    const outputDigest =
      `tree:${raw.finalNodeCount}:${raw.totalMutations}:${raw.attrUpdates}:${idSum}`;
    self.postMessage({
      type: "complete",
      token,
      result: {
        target,
        actionsProcessed: raw.actionsProcessed,
        finalNodeCount: raw.finalNodeCount,
        totalMutations: raw.totalMutations,
        attrUpdates: raw.attrUpdates,
        nodeIdSum: idSum,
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
