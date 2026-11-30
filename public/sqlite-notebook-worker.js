async function sha256(bytes) {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
    .map((value) => value.toString(16).padStart(2, "0")).join("");
}

// Blob workers have no page origin; the runner may pass it so absolute paths resolve.
let FETCH_BASE = "";
async function fetchBytes(path) {
  const url = FETCH_BASE ? new URL(path, FETCH_BASE).href : path;
  const response = await fetch(url, { cache: "no-store" });
  if (!response.ok) throw new Error(`${path} returned ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

async function verifiedRuntimeFiles(exact, manifest, shellChecks) {
  const shellIds = new Set(["page", "runner", "worker"]);
  const bytesById = new Map();
  const checks = [...shellChecks];
  for (const entry of manifest.files) {
    if (shellIds.has(entry.id)) continue;
    const bytes = await fetchBytes(entry.path);
    const actual = await sha256(bytes);
    if (exact && actual !== entry.sha256) throw new Error(`${entry.path} SHA-256 mismatch`);
    bytesById.set(entry.id, bytes);
    checks.push(`${entry.id}:${actual}`);
  }
  for (
    const id of [
      "contract",
      "engine",
      "javascript-engine",
      "sqlite-glue",
      "sqlite-wasm",
      "customers",
      "products",
      "sales",
      "reference",
    ]
  ) {
    if (!bytesById.has(id)) throw new Error(`Runtime manifest is missing ${id}`);
  }
  return { bytesById, checks };
}

function blobUrl(bytes, type = "text/javascript") {
  return URL.createObjectURL(new Blob([bytes], { type }));
}

let cachedRuntimePromise = null;
let cachedSqlitePromise = null;
let alasqlLoaded = false;

async function getPreparedRuntime(exact, manifest, shellChecks) {
  if (!cachedRuntimePromise) {
    cachedRuntimePromise = (async () => {
      const { bytesById, checks } = await verifiedRuntimeFiles(exact, manifest, shellChecks);
      const decoder = new TextDecoder();
      const contractUrl = blobUrl(bytesById.get("contract"));
      const engineUrl = blobUrl(bytesById.get("engine"));
      try {
        const contract = await import(contractUrl);
        const engine = await import(engineUrl);
        engine.bindContract(contract);
        const fixture = {};
        for (const table of contract.IMPORT_ORDER) {
          fixture[table] = engine.parseCsv(decoder.decode(bytesById.get(table)), table);
        }
        const reference = JSON.parse(decoder.decode(bytesById.get("reference")));
        return { bytesById, checks, contract, engine, fixture, reference };
      } finally {
        URL.revokeObjectURL(contractUrl);
        URL.revokeObjectURL(engineUrl);
      }
    })().catch((err) => {
      cachedRuntimePromise = null;
      throw err;
    });
  }
  return cachedRuntimePromise;
}

async function getSqlite3(bytesById) {
  if (!cachedSqlitePromise) {
    cachedSqlitePromise = (async () => {
      const glueUrl = blobUrl(bytesById.get("sqlite-glue"));
      try {
        const { default: sqlite3InitModule } = await import(glueUrl);
        return await sqlite3InitModule({
          wasmBinary: bytesById.get("sqlite-wasm"),
          locateFile: (path) => {
            if (path === "sqlite3.wasm") return "verified:sqlite3.wasm";
            throw new Error(`Unexpected SQLite runtime file: ${path}`);
          },
          print: () => {},
          printErr: () => {},
        });
      } finally {
        URL.revokeObjectURL(glueUrl);
      }
    })().catch((err) => {
      cachedSqlitePromise = null;
      throw err;
    });
  }
  return cachedSqlitePromise;
}

self.addEventListener("message", async (message) => {
  if (message.data?.type !== "run") return;
  const { token, target, queryId, exact, manifest, shellChecks, base } = message.data;
  FETCH_BASE = base || FETCH_BASE;
  const progress = (value, label) => self.postMessage({ type: "progress", token, value, label });
  try {
    progress(1, "Verifying fixture, reference, source and engine bytes...");
    const { bytesById, checks, engine, fixture, reference } = await getPreparedRuntime(
      Boolean(exact),
      manifest,
      shellChecks || [],
    );

    progress(2, "Creating a fresh in-memory database and importing 4,192 rows...");
    let output;
    let computeMs;
    if (target === "javascript-controlled" || target === "javascript") {
      if (!alasqlLoaded) {
        const alasqlUrl = blobUrl(bytesById.get("javascript-engine"));
        try {
          importScripts(alasqlUrl);
        } finally {
          URL.revokeObjectURL(alasqlUrl);
        }
        if (typeof self.alasql !== "function") throw new Error("AlaSQL did not initialize");
        alasqlLoaded = true;
      }
      const t0 = performance.now();
      output = await engine.runAlaSql(self.alasql, fixture, queryId);
      computeMs = performance.now() - t0;
    } else if (target === "linear-wasm-controlled" || target === "wasm") {
      const sqlite3 = await getSqlite3(bytesById);
      const t0 = performance.now();
      output = await engine.runSqlite(sqlite3, fixture, queryId);
      computeMs = performance.now() - t0;
    } else {
      throw new Error(`Unknown target: ${target}`);
    }

    progress(3, "Checking every returned value against the independent SQL reference...");
    const expectedResults = queryId
      ? reference.results.filter((entry) => entry.id === queryId)
      : reference.results;
    if (expectedResults.length !== output.results.length) {
      throw new Error("Reference query count mismatch");
    }
    const expected = await engine.canonicalResults(expectedResults);
    if (output.canonical !== expected.canonical || output.sha256 !== expected.sha256) {
      throw new Error(
        `Complete SQL output mismatch: expected ${expected.sha256}, received ${output.sha256}`,
      );
    }
    const expectedAllHash = "fae41d80865456365118c98ee8dd74a502fb359ace69878190edca22e4f6572d";
    if (!queryId && output.sha256 !== expectedAllHash) {
      throw new Error("Frozen full-oracle hash mismatch");
    }
    output.exactChecks = checks;
    output.computeMs = computeMs;
    delete output.canonical;
    const resourceTimings = typeof performance?.getEntriesByType === "function"
      ? performance.getEntriesByType("resource").map((entry) => ({
        name: entry.name,
        startTime: entry.startTime,
        responseEnd: entry.responseEnd,
        duration: entry.duration,
        transferSize: entry.transferSize,
        encodedBodySize: entry.encodedBodySize,
        decodedBodySize: entry.decodedBodySize,
        deliveryType: entry.deliveryType,
        initiatorType: entry.initiatorType,
      }))
      : [];
    self.postMessage({ type: "result", token, result: output, resourceTimings });
  } catch (error) {
    self.postMessage({
      type: "error",
      token,
      message: error instanceof Error ? error.message : String(error),
    });
  }
});
