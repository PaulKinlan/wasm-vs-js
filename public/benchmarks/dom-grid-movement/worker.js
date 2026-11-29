import {
  generateGridActions,
  instantiateGridWasm,
  runGridMovementJSSteps,
  runGridMovementWasm,
} from "./engine.js";

const cachedActions = generateGridActions();
let cachedWasmPromise = null;

function getWasm() {
  if (!cachedWasmPromise) cachedWasmPromise = instantiateGridWasm();
  return cachedWasmPromise;
}

self.addEventListener("message", (event) => {
  const message = event.data;
  if (!message || message.type !== "run") return;
  const { token, target } = message;

  (async () => {
    let raw;
    if (target === "javascript" || target === "js-controlled") {
      raw = runGridMovementJSSteps(cachedActions);
    } else if (target === "wasm" || target === "wasm-linear-controlled") {
      const instance = await getWasm();
      raw = runGridMovementWasm(cachedActions, instance);
    } else {
      throw new Error(`unknown target: ${target}`);
    }
    const outputDigest = `grid:${raw.totalMoves}:${raw.collisions}:${raw.finalPosSum}`;
    self.postMessage({
      type: "complete",
      token,
      result: {
        target,
        actionsProcessed: raw.actionsProcessed,
        totalMoves: raw.totalMoves,
        collisions: raw.collisions,
        finalPosSum: raw.finalPosSum,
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
