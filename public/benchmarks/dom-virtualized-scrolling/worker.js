import {
  buildPrefixSums,
  generateScrollActions,
  instantiateVscrollWasm,
  prepareVscrollWasm,
  runVirtualizedScrollingJS,
  runVirtualizedScrollingWasm,
} from "./engine.js";

const cachedActions = generateScrollActions();
const cachedPrefixSums = buildPrefixSums();
let cachedWasmPromise = null;

function getWasm() {
  if (!cachedWasmPromise) {
    cachedWasmPromise = instantiateVscrollWasm().then((inst) =>
      prepareVscrollWasm(inst, cachedPrefixSums)
    );
  }
  return cachedWasmPromise;
}

self.addEventListener("message", (event) => {
  const message = event.data;
  if (!message || message.type !== "run") return;
  const { token, target } = message;

  (async () => {
    let raw;
    if (target === "javascript" || target === "js-controlled") {
      raw = runVirtualizedScrollingJS(cachedActions, cachedPrefixSums);
    } else if (target === "wasm" || target === "wasm-linear-controlled") {
      const instance = await getWasm();
      raw = runVirtualizedScrollingWasm(cachedActions, instance, { prefixReady: true });
    } else {
      throw new Error(`unknown target: ${target}`);
    }
    const lastWin = raw.windows[raw.windows.length - 1];
    const outputDigest =
      `vscroll:${raw.totalVisibleItems}:${raw.totalRecycled}:${lastWin.startIndex}:${lastWin.endIndex}`;
    self.postMessage({
      type: "complete",
      token,
      result: {
        target,
        actionsProcessed: raw.actionsProcessed,
        rowCount: raw.rowCount,
        totalVisibleItems: raw.totalVisibleItems,
        totalRecycled: raw.totalRecycled,
        totalHeightPx: raw.totalHeightPx,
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
