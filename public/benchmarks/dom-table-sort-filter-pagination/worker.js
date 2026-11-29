import {
  generateTableActions,
  instantiateTableSortWasm,
  runTableSortJSSteps,
  runTableSortWasmSteps,
} from "./engine.js";

const cachedActions = generateTableActions();
let cachedWasmPromise = null;

function getWasm() {
  if (!cachedWasmPromise) cachedWasmPromise = instantiateTableSortWasm();
  return cachedWasmPromise;
}

self.addEventListener("message", (event) => {
  const message = event.data;
  if (!message || message.type !== "run") return;
  const { token, target } = message;

  (async () => {
    let raw;
    if (target === "javascript" || target === "js-controlled") {
      raw = runTableSortJSSteps(cachedActions);
    } else if (target === "wasm" || target === "wasm-linear-controlled") {
      const instance = await getWasm();
      raw = runTableSortWasmSteps(cachedActions, instance);
    } else {
      throw new Error(`unknown target: ${target}`);
    }
    const outputDigest =
      `table:${raw.filteredCount}:${raw.totalSorts}:${raw.totalFilters}:${raw.pageSize}:${raw.pageScoreSum}`;
    self.postMessage({
      type: "complete",
      token,
      result: {
        target,
        actionsProcessed: raw.actionsProcessed,
        filteredCount: raw.filteredCount,
        totalSorts: raw.totalSorts,
        totalFilters: raw.totalFilters,
        pageSize: raw.pageSize,
        pageScoreSum: raw.pageScoreSum,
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
