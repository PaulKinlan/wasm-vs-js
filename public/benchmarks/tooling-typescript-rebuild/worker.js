// Web Worker for TypeScript Incremental Rebuild benchmark (tooling.typescript-rebuild.v1)
// Caches deterministic 1,000-module fixture and instantiated Wasm module across messages.

import {
  generateFixture,
  instantiateWasm,
  runJs,
  runWasm,
} from "./engine.js";

const WASM_URL = "/artifacts/multilang-wasm-benchmark/ts_rebuild_c.wasm";

let cachedFixture = null;
let cachedInstance = null;
let reportedResources = false;

function getFixture() {
  if (!cachedFixture) {
    cachedFixture = generateFixture();
  }
  return cachedFixture;
}

async function getWasmInstance() {
  if (!cachedInstance) {
    cachedInstance = await instantiateWasm(WASM_URL);
  }
  return cachedInstance;
}

function collectResourceTimings() {
  if (reportedResources || typeof performance === "undefined" || !performance.getEntriesByType) {
    return null;
  }
  const entries = performance.getEntriesByType("resource");
  if (!entries || entries.length === 0) return null;
  reportedResources = true;
  return entries.map((e) => ({
    name: e.name,
    deliveryType: e.deliveryType || "",
    startTime: e.startTime,
    duration: e.duration,
    transferSize: e.transferSize || 0,
    decodedBodySize: e.decodedBodySize || 0,
  }));
}

self.addEventListener("message", async (event) => {
  const data = event.data || {};
  const { token, target = "javascript" } = data;
  try {
    const norm = String(target).toLowerCase();
    const wantJs = norm === "both" || norm === "all" || norm === "js" ||
      norm === "javascript" || norm.startsWith("js-");
    const wantWasm = norm === "both" || norm === "all" || norm === "wasm" ||
      norm.startsWith("wasm");
    if (!wantJs && !wantWasm) {
      throw new Error(`Unsupported target for tooling-typescript-rebuild: ${target}`);
    }

    const fixture = getFixture();
    const instance = wantWasm ? await getWasmInstance() : null;

    let jsRes = null;
    let jsMs = null;
    if (wantJs) {
      const t0 = performance.now();
      jsRes = runJs(fixture);
      jsMs = performance.now() - t0;
    }

    let wasmRes = null;
    let wasmMs = null;
    if (wantWasm) {
      const t0 = performance.now();
      wasmRes = runWasm(fixture, instance);
      wasmMs = performance.now() - t0;
    }

    if (jsRes && wasmRes && jsRes.digest !== wasmRes.digest) {
      throw new Error(
        `Cross-target digest mismatch: js=${jsRes.digest} vs wasm=${wasmRes.digest}`,
      );
    }

    const res = wasmRes || jsRes;
    const computeMs = wasmMs !== null ? wasmMs : jsMs;
    const resourceTimings = collectResourceTimings();

    const payload = {
      type: "complete",
      token,
      result: {
        target,
        outputDigest: res.digest,
        moduleCount: res.moduleCount,
        rebuiltModules: res.rebuiltModules,
        strippedDecls: res.strippedDecls,
        exportedSymbols: res.exportedSymbols,
        bundleBytes: res.bundleBytes,
        computeMs,
        ...(jsRes ? { js: { ms: jsMs, outputDigest: jsRes.digest } } : {}),
        ...(wasmRes ? { wasm: { ms: wasmMs, outputDigest: wasmRes.digest } } : {}),
      },
    };
    if (resourceTimings) {
      payload.resourceTimings = resourceTimings;
    }
    self.postMessage(payload);
  } catch (err) {
    self.postMessage({
      type: "error",
      token,
      message: err instanceof Error ? err.message : String(err),
    });
  }
});
