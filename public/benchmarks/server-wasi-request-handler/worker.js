import {
  DEFAULT_WASM_URL,
  generateFixture,
  instantiateWasm,
  runJs,
  runWasm,
} from "./engine.js";

const cachedFixture = generateFixture();
let cachedWasmPromise = null;

function getWasm() {
  if (!cachedWasmPromise) {
    cachedWasmPromise = instantiateWasm(DEFAULT_WASM_URL);
  }
  return cachedWasmPromise;
}

function deliveredResources() {
  try {
    if (typeof performance?.getEntriesByType !== "function") return [];
    return performance.getEntriesByType("resource").map((entry) => ({
      name: entry.name,
      startTime: entry.startTime,
      responseEnd: entry.responseEnd,
      duration: entry.duration,
      transferSize: entry.transferSize,
      encodedBodySize: entry.encodedBodySize,
      decodedBodySize: entry.decodedBodySize,
      deliveryType: entry.deliveryType,
      initiatorType: entry.initiatorType,
    }));
  } catch {
    return [];
  }
}

self.addEventListener("message", (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== "object") return;
  if (msg.type && msg.type !== "run" && msg.type !== "start") return;
  const { token, target = "javascript" } = msg;

  (async () => {
    let res;
    let computeMs;
    if (target === "javascript" || target === "js" || target === "js-controlled") {
      const t0 = performance.now();
      res = runJs(cachedFixture);
      computeMs = performance.now() - t0;
    } else if (
      target === "wasm" || target === "wasm-linear" || target === "wasm-linear-controlled"
    ) {
      const instance = await getWasm();
      const t0 = performance.now();
      res = runWasm(cachedFixture, instance);
      computeMs = performance.now() - t0;
    } else {
      throw new Error(`Unknown target: ${target}`);
    }

    self.postMessage({
      type: "complete",
      token,
      result: {
        target,
        outputDigest: res.digest,
        totalReqs: res.totalReqs,
        okCount: res.okCount,
        authFailCount: res.authFailCount,
        oosCount: res.oosCount,
        revenueCentsLo: res.revenueCentsLo,
        responseHash: res.responseHash,
        computeMs,
      },
      resourceTimings: deliveredResources(),
    });
  })().catch((error) => {
    self.postMessage({
      type: "error",
      token,
      message: error instanceof Error ? error.message : String(error),
    });
  });
});
