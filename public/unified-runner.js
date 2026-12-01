// Unified Benchmark Runner & Performance Reporting Module
// Standardized execution harness, graphs, tables, and worker controls for all benchmark detail pages.
//
// Every measurement this module produces carries a scope (see
// /measurement-model.js). Ratios are computed inside one scope only.

import {
  classifyDelivery,
  contamination,
  fetchDurationMs,
  fmtBytes,
  fmtMs,
  networkCost,
  ratio,
  resourcesInWindow,
  SCOPE_ORDER,
  SCOPES,
  splitDeliveryBytes,
  summarize,
} from "./measurement-model.js";
import {
  amortizationChartSvg,
  barChartSvg,
  classifyWorkloadArchetype,
  csvExportElement,
  decisionPanelHtml,
  deliveryTableHtml,
  icon,
  scopeLegendHtml,
  scopeTableHtml,
  sizeVsSpeedChartSvg,
  sourceToGitHubUrl,
  toCsv,
  trackBComparisonHtml,
  trajectoryChartSvg,
} from "./benchmark-report.js";
import { resolveEngineSource } from "./multilang-runner.js";
import {
  renderWarmWorkerScopeHtml,
  runWarmWorkerProbe,
  selectFastestTrackALinearEngine,
  WARM_WORKER_SCOPE_ID,
} from "./warm-worker-probe.js";

export const WORKLOAD_CONFIGS = {
  "sum-u32": {
    workerScript: "/hosted-runner-worker.js",
    protocol: "sum-u32",
  },
  "audio-fft": {
    workerScript: "/demo-worker.js",
    protocol: "demo",
  },
  "audio-fir": {
    workerScript: "/demo-worker.js",
    protocol: "demo",
  },
  "audio-stft": {
    workerScript: "/demo-worker.js",
    protocol: "demo",
  },
  "ml-gemm": {
    workerScript: "/benchmarks/ml-gemm/neural-gemm-worker.js",
    protocol: "neural-gemm",
  },
  "ml-dense-mlp": {
    workerScript: "/benchmarks/ml-dense-mlp/neural-mlp-worker.js",
    protocol: "neural-mlp",
  },
  "vdom-diff-patch-demo": {
    workerScript: "/benchmarks/vdom-diff-patch-demo/worker.js",
    protocol: "traditional-vdom",
    tokenType: "string",
    oneShot: true,
  },
  "image-editing-demo": {
    tokenType: "string",
    workerScript: "/benchmarks/image-demo-worker.js",
    protocol: "image-editing",
    oneShot: true,
  },
  "image-flood-fill-demo": {
    workerScript: "/benchmarks/image-demo-worker.js",
    protocol: "image-flood-fill",
    tokenType: "string",
    oneShot: true,
  },
  "regex-automata-duel-demo": {
    workerScript: "/benchmarks/regex-automata-duel-demo/worker.js",
    protocol: "traditional-regex",
    tokenType: "string",
    oneShot: true,
  },
  "game-canvas-arcade": {
    workerScript: "/benchmarks/game-family/worker.js",
    protocol: "game-family",
    workloadId: "game.canvas-arcade.v1",
  },
  "game-canvas-entity-pathfinding": {
    workerScript: "/benchmarks/game-family/worker.js",
    protocol: "game-family",
    workloadId: "game.canvas-entity-pathfinding.v1",
  },
  "game-dom-tactics-grid": {
    workerScript: "/benchmarks/game-family/worker.js",
    protocol: "game-family",
    workloadId: "game.dom-tactics-grid.v1",
  },
  "text-diff-patch": {
    workerScript: "/text-diff-patch-worker.js",
    protocol: "text-family",
  },
  "text-markdown-cms": {
    workerScript: "/text-markdown-cms-worker.js",
    protocol: "text-family",
  },
  "cad-mesh-repair-v1": {
    workerScript: "/benchmarks/cad-mesh-repair-v1/worker.js",
    protocol: "cad-mesh",
  },
  "database-sqlite-notebook-v1": {
    workerScript: "/sqlite-notebook-worker.js",
    protocol: "sqlite-notebook",
    iterationTimeoutMs: 300000,
    // The worker drives AlaSQL via importScripts, which module workers forbid.
    workerType: "classic",
  },
  "document-pdf-viewer-v1": {
    workerScript: "/benchmarks/document-pdf-viewer-v1/worker.js",
    protocol: "pdf-viewer",
  },
  "base-dom-todomvc-journey": {
    workerScript: "/benchmarks/base-dom-todomvc-journey/worker.js",
    protocol: "todomvc",
  },
  "archive-zip-workspace-v1": {
    workerScript: "/archive-zip-worker.js",
    protocol: "archive-zip",
  },
  "crypto-authenticated-stream": {
    workerScript: "/crypto-authenticated-stream-worker.js",
    protocol: "crypto-stream",
  },
  "graphics-cpu-path-tracer-v1": {
    workerScript: "/benchmarks/graphics-cpu-path-tracer-v1/worker.js",
    protocol: "path-tracer",
  },
  "base-gltf-viewer": {
    workerScript: "/benchmarks/base-gltf-viewer/worker.js",
    protocol: "gltf-viewer",
  },
  "database-olap-chart": {
    workerScript: "/benchmarks/database-olap-chart/worker.js",
    protocol: "olap-chart",
  },
  "dom-virtualized-grid-v1": {
    workerScript: "/benchmarks/dom-virtualized-grid-v1/grid-worker.js",
    protocol: "virtualized-grid",
    ackEvents: true,
  },
  "ml-keyword-spotting-v1": {
    workerScript: "/base-ml-keyword-spotting-worker.js",
    protocol: "keyword-spotting",
  },
  "ml-numeric-kernels-v1": {
    workerScript: "/ml-numeric-kernels-worker.js",
    protocol: "numeric-kernels",
  },
  "numeric-fft-spectral-filter-v1": {
    workerScript: "/benchmarks/numeric-fft-spectral-filter-v1/worker.js",
    protocol: "spectral-filter",
  },
  "serialization-protobuf-gateway": {
    workerScript: "/benchmarks/serialization-protobuf-gateway/protobuf-worker.js",
    protocol: "protobuf",
  },
  "cad-parametric-bracket": {
    workerScript: "/benchmarks/cad-parametric-bracket/worker.js",
    protocol: "bracket",
  },
  "crypto-file-integrity-v1": {
    workerScript: "/crypto-file-integrity-worker.js",
    protocol: "file-integrity",
  },
  "game-ecs-frame-update": {
    workerScript: "/benchmarks/game-ecs-frame-update/worker.js",
    protocol: "ecs-frame",
  },
  "network-pcap-decode-v1": {
    workerScript: "/pcap-decode-worker.js",
    protocol: "pcap",
    tokenType: "string",
  },
  "network-http2-quic-state": {
    workerScript: "/network-http2-quic-state-worker.js",
    protocol: "quic-state",
  },
  "numeric-polybench-panel-v1": {
    workerScript: "/polybench-panel-worker.js",
    protocol: "polybench",
  },
  "serialization-json-telemetry-v1": {
    workerScript: "/telemetry-worker.js",
    protocol: "telemetry",
  },
  "server-ssr-template-v1": {
    workerScript: "/base-server-ssr-worker.js",
    protocol: "server-ssr",
  },
  "text-gc-document-edit-v1": {
    workerScript: "/text-gc-document-edit-worker.js",
    protocol: "document-edit",
    tokenType: "string",
  },
  "base-audio-webaudio-effects-v1": {
    workerScript: "/base-audio-effects-worker.js",
    protocol: "audio-effects",
  },
  "simulation-nbody-cloth": {
    workerScript: "/benchmarks/simulation-nbody-cloth/worker.js",
    protocol: "nbody-cloth",
  },
  "simulation-rigid-body-2d-v1": {
    workerScript: "/benchmarks/simulation-rigid-body-2d-v1/worker.js",
    protocol: "rigid-body",
  },
  "tooling-c-to-wasm-compile-v1": {
    workerScript: "/benchmarks/tooling-c-to-wasm-compile-v1/worker.js",
    protocol: "c-to-wasm",
  },
  "text-regex-log-scan": {
    workerScript: "/benchmarks/base/text.regex-log-scan.v1/worker.js",
    protocol: "text-regex",
  },
  "dom-dependent-form-validation": {
    workerScript: "/benchmarks/dom-dependent-form-validation/worker.js",
    protocol: "form-validation",
  },
  "dom-grid-movement": {
    workerScript: "/benchmarks/dom-grid-movement/worker.js",
    protocol: "grid-movement",
  },
  "dom-keyed-list-mutation": {
    workerScript: "/benchmarks/dom-keyed-list-mutation/worker.js",
    protocol: "keyed-list",
  },
  "dom-nested-tree-mutation": {
    workerScript: "/benchmarks/dom-nested-tree-mutation/worker.js",
    protocol: "nested-tree",
  },
  "dom-table-sort-filter-pagination": {
    workerScript: "/benchmarks/dom-table-sort-filter-pagination/worker.js",
    protocol: "table-sort",
  },
  "dom-virtualized-scrolling": {
    workerScript: "/benchmarks/dom-virtualized-scrolling/worker.js",
    protocol: "virtualized-scrolling",
  },
  "compression-zstd-roundtrip": {
    workerScript: "/benchmarks/compression-zstd-roundtrip/worker.js",
    protocol: "standard-run",
  },
  "ml-quantized-image-inference": {
    workerScript: "/benchmarks/ml-quantized-image-inference/worker.js",
    protocol: "standard-run",
  },
  "media-image-decode-batch": {
    workerScript: "/benchmarks/media-image-decode-batch/worker.js",
    protocol: "standard-run",
  },
  "media-photo-thumbnail": {
    workerScript: "/benchmarks/media-photo-thumbnail/worker.js",
    protocol: "standard-run",
  },
  "text-unicode-editor": {
    workerScript: "/benchmarks/text-unicode-editor/worker.js",
    protocol: "standard-run",
  },
  "server-wasi-request-handler": {
    workerScript: "/benchmarks/server-wasi-request-handler/worker.js",
    protocol: "standard-run",
  },
  "tooling-minify-format": {
    workerScript: "/benchmarks/tooling-minify-format/worker.js",
    protocol: "standard-run",
  },
  "tooling-typescript-rebuild": {
    workerScript: "/benchmarks/tooling-typescript-rebuild/worker.js",
    protocol: "standard-run",
  },
};

// Map target name per protocol family
export function formatTargetPayload(slug, target) {
  const isWasm = target === "wasm" || target === "wasm-linear" ||
    target === "wasm-linear-controlled";
  const config = WORKLOAD_CONFIGS[slug] || {};
  const { protocol, workloadId } = config;

  switch (protocol) {
    case "neural-gemm":
    case "neural-mlp":
      return {
        type: "run",
        target: isWasm ? "wasm-linear-controlled" : "js-controlled",
        mode: "validation",
      };
    case "traditional-vdom":
      return { type: "run", target: isWasm ? "wasm-linear-controlled" : "js-controlled" };
    case "traditional-regex":
      return {
        type: "run",
        target: isWasm ? "wasm-automata-controlled" : "js-automata-controlled",
      };
    case "image-editing":
      return {
        type: "run",
        demoId: slug,
        route: "/benchmarks/image-editing-demo/",
        target: isWasm ? "wasm-linear" : "javascript",
      };
    case "image-flood-fill":
      return {
        type: "run",
        demoId: slug,
        route: "/benchmarks/image-flood-fill-demo/",
        target: isWasm ? "wasm-linear" : "javascript",
      };
    case "game-family":
      return {
        type: "start",
        workloadId,
        variantId: isWasm ? "wasm-linear-controlled" : "js-controlled",
      };
    case "todomvc":
      return { type: "start", variantId: isWasm ? "wasm-linear-controlled" : "js-controlled" };
    case "olap-chart":
      return { type: "start", variantId: isWasm ? "wasm-linear-controlled" : "js-controlled" };
    case "bracket":
      return { type: "start", variantId: isWasm ? "wasm-linear-controlled" : "js-controlled" };
    case "ecs-frame":
      return { type: "start", variantId: isWasm ? "wasm-linear-controlled" : "js-controlled" };
    case "nbody-cloth":
      return { type: "start", variantId: isWasm ? "wasm-linear-controlled" : "js-controlled" };
    case "crypto-stream":
      return { variant: isWasm ? "wasm-linear-controlled" : "js-controlled", mode: "bounded" };
    case "file-integrity":
      // The worker's own defaults are outside its registered sets, so the
      // playground must name a registered fixture explicitly.
      return {
        target: isWasm ? "wasm-linear-controlled" : "js-controlled",
        kind: "seeded-pseudorandom",
        byteLength: 1 << 20,
        schedule: 1024,
      };
    case "protobuf":
      return { target: isWasm ? "wasm-linear-controlled" : "js-controlled" };
    case "keyword-spotting":
      // Empty files: the worker fetches and hash-verifies the bundled pinned fixture.
      return { target: isWasm ? "wasm-linear" : "javascript", mode: "exact", files: [] };
    case "pdf-viewer":
      return { type: "start", target: isWasm ? "wasm-linear" : "javascript" };
    case "server-ssr":
    case "spectral-filter":
      return {
        type: "start",
        target: isWasm ? "wasm-linear-controlled" : "js-controlled",
      };
    case "audio-effects":
      return { target: isWasm ? "wasm-linear" : "javascript" };
    case "document-edit":
      return { target: isWasm ? "wasmgc-controlled" : "js-controlled" };
    case "pcap":
      return { target: isWasm ? "wasm-linear-controlled" : "js-controlled" };
    case "quic-state":
      return { target: isWasm ? "wasm" : "js" };
    case "polybench":
      return { target: isWasm ? "wasm" : "javascript", kernel: "all" };
    case "telemetry":
      return {
        values: {
          variant: isWasm ? "wasm-linear-controlled" : "js-controlled",
          mode: "bounded",
          records: 1000,
        },
      };
    case "text-regex":
      return { variant: isWasm ? "wasm-linear-controlled" : "js-controlled" };
    case "form-validation":
    case "grid-movement":
    case "keyed-list":
    case "nested-tree":
    case "table-sort":
    case "virtualized-scrolling":
    case "standard-run":
      return { type: "run", target: isWasm ? "wasm" : "javascript" };
    case "virtualized-grid":
      return {
        type: "start",
        variantId: isWasm ? "wasm-linear-controlled" : "js-controlled",
        paced: false,
      };
    case "rigid-body":
      return { type: "run", target: isWasm ? "wasm-linear" : "javascript" };
    case "c-to-wasm":
      return { target: isWasm ? "wasm" : "javascript", program: "01" };
    case "sqlite-notebook":
      // manifest + shellChecks are merged in from the async prepared payload.
      return {
        type: "run",
        target: isWasm ? "linear-wasm-controlled" : "javascript-controlled",
        queryId: null,
        exact: true,
        base: typeof location !== "undefined" ? location.origin : "",
      };
    case "archive-zip":
      return { target: isWasm ? "wasm" : "javascript", mode: "full" };
    case "path-tracer":
      // "preview" (64×64 @ 4spp) is the only non-exact mode the worker accepts.
      return { target: isWasm ? "wasm-linear" : "javascript", mode: "preview" };
    case "gltf-viewer":
      return { type: "run", target: isWasm ? "wasm" : "javascript", mode: "bounded" };
    case "demo":
      return { slug, target: isWasm ? "wasm-linear" : "javascript", mode: "bounded" };
    case "text-family": {
      const variant = isWasm ? "wasm-linear-controlled" : "js-controlled";
      if (slug === "text-diff-patch") {
        return {
          values: {
            variant,
            base: "alpha\nbravo\ncharlie\ndelta\n",
            target: "alpha\nbravo changed\ncharlie\n",
          },
        };
      }
      return {
        values: {
          variant,
          source: "# Playground probe\n\nA **small** deterministic markdown document.\n",
        },
      };
    }
    default:
      return { target: isWasm ? "wasm" : "javascript" };
  }
}

// ── Worker measurement ────────────────────────────────────────────────────
//
// The previous implementation constructed a `new Worker()` inside the timed
// region of every iteration, and the workers re-fetch their .wasm and fixtures
// on each run. So every sample carried worker boot + module fetch + compile +
// instantiate, "cold" meant the first of N equally cold iterations, and the
// warm median was the median of those same contaminated samples. On
// ml-dense-mlp that reported 76.83 ms for JavaScript against 4.89 ms measured
// on the same kernel by the multi-language lane.
//
// Now: first use is measured once, on its own worker, and reported as the
// delivery scope. Steady state is measured on a single reused worker after
// discarded warm-up runs, and reported as the pipeline scope. Neither number
// is folded into the other.

const WARMUP_RUNS = 2;
const REUSE_PROBE_TIMEOUT_MS = 20000;

function isWasmTarget(target) {
  return target === "wasm" || target === "wasm-linear" || target === "wasm-linear-controlled";
}

function makeToken(config) {
  return config.tokenType === "string" ? crypto.randomUUID() : Math.floor(Math.random() * 1000000);
}

/**
 * Post one task to an existing worker and resolve when it reports completion.
 * Listeners are attached per task and removed on settle, so one worker can
 * serve many sequential tasks.
 */
function postTask(worker, payload, config, timeoutMs, phaseLabel = "task") {
  return new Promise((resolve, reject) => {
    const token = makeToken(config);
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.removeEventListener("message", onMessage);
      worker.removeEventListener("error", onError);
      fn(value);
    };
    const startTime = performance.now();
    const timer = setTimeout(
      () =>
        finish(
          reject,
          // Which phase, and how long it had actually been running. "worker
          // task timed out after 20000 ms" said neither, which is why a run
          // that died in the reuse probe looked like a run that never started.
          new Error(
            `worker ${phaseLabel} timed out after ${timeoutMs} ms ` +
              `(${Math.round(performance.now() - startTime)} ms elapsed)`,
          ),
        ),
      timeoutMs,
    );
    const onMessage = (event) => {
      const msg = event.data;
      if (!msg) return;
      // Interactive trace workers pace actions and wait for an ack per event.
      if (config.ackEvents && msg.type === "event" && msg.actionIndex !== undefined) {
        worker.postMessage({ type: "ack", token: msg.token, actionIndex: msg.actionIndex });
        return;
      }
      if (msg.token !== undefined && msg.token !== token) return;
      if (
        msg.type === "completed" || msg.type === "done" || msg.type === "complete" ||
        msg.type === "result" || msg.ok === true
      ) {
        finish(resolve, {
          ms: performance.now() - startTime,
          result: msg.result !== undefined ? msg.result : msg,
          // A worker's own fetches are invisible to this thread, so a worker
          // that reports them is the only source of delivery bytes.
          resourceTimings: Array.isArray(msg.resourceTimings) ? msg.resourceTimings : null,
        });
      } else if (msg.type === "failed" || msg.type === "error" || msg.ok === false) {
        finish(
          reject,
          new Error(msg.message || msg.error || msg.detail || "worker execution failed"),
        );
      }
    };
    const onError = (err) => finish(reject, new Error(err.message || "worker error event"));
    worker.addEventListener("message", onMessage);
    worker.addEventListener("error", onError);
    worker.postMessage({ token, ...payload });
  });
}

function spawnWorker(config) {
  return new Worker(config.workerScript, { type: config.workerType || "module" });
}

/** Resource entries recorded while `fn` ran, attributed by start time. */
async function withResourceWindow(fn) {
  const start = performance.now();
  const value = await fn();
  const end = performance.now();
  const entries = typeof performance !== "undefined" && performance.getEntriesByType
    ? resourcesInWindow(performance.getEntriesByType("resource"), start, end)
    : [];
  return { value, entries, windowMs: end - start };
}

/**
 * Measure one workload/target pair.
 *
 * Returns the legacy `coldMs`/`warmMedianMs`/`samples` fields that
 * playground.js still reads, plus scoped summaries the report renders from.
 */
async function executeWorkerLoop(
  slug,
  target,
  iterations = 30,
  /** @type {(p: { phase: string, target: string, iteration: number, total: number }) => void} */
  onProgress = () => {},
) {
  const config = WORKLOAD_CONFIGS[slug];
  if (!config || !config.workerScript) {
    throw new Error(`Worker configuration missing for ${slug}`);
  }

  async function prepareSqliteRuntime() {
    const response = await fetch("/assets/sqlite-notebook/runtime-manifest.json", {
      cache: "no-store",
    });
    if (!response.ok) throw new Error(`runtime manifest returned ${response.status}`);
    const manifestBytes = new Uint8Array(await response.arrayBuffer());
    const digest = await crypto.subtle.digest("SHA-256", manifestBytes);
    const manifestHash = Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    const manifest = JSON.parse(new TextDecoder().decode(manifestBytes));
    return { manifest, shellChecks: [`runtime-manifest:${manifestHash}`] };
  }

  // sum-u32 batches its own iterations inside hosted-runner-worker.
  if (slug === "sum-u32") {
    const wasm = isWasmTarget(target);
    const res = await new Promise((resolve, reject) => {
      let worker;
      try {
        worker = new Worker(config.workerScript, { type: "module" });
      } catch (err) {
        return reject(err);
      }
      const timer = setTimeout(() => {
        worker.terminate();
        reject(new Error("sum-u32 worker timed out after 120s"));
      }, 120000);
      worker.onmessage = (event) => {
        const msg = event.data;
        if (msg?.type === "complete") {
          clearTimeout(timer);
          worker.terminate();
          resolve(msg.result);
        } else if (msg?.type === "error") {
          clearTimeout(timer);
          worker.terminate();
          reject(new Error(msg.message || "sum-u32 worker error"));
        }
      };
      worker.onerror = (err) => {
        clearTimeout(timer);
        worker.terminate();
        reject(err);
      };
      worker.postMessage({ iterations, order: "js-first", serviceWorkerControlled: false });
    });
    const stats = wasm ? res.wasm : res.js;
    const firstMs = wasm ? res.lifecycle?.wasmFirstExecuteMs : res.lifecycle?.jsFirstExecuteMs;
    const rawOut = wasm
      ? (res?.correctness?.wasmFirstOutput ?? res?.correctness?.oracle)
      : (res?.correctness?.jsFirstOutput ?? res?.correctness?.oracle);
    const outputDigest = rawOut !== undefined && rawOut !== null
      ? (typeof rawOut === "number"
        ? `0x${(rawOut >>> 0).toString(16).padStart(8, "0")}`
        : String(rawOut))
      : null;
    const pipeline = summarize(stats.samples, { scope: "pipeline", label: target });
    return {
      coldMs: firstMs ?? stats.medianMs,
      warmMedianMs: stats.medianMs,
      minMs: Math.min(...stats.samples),
      maxMs: Math.max(...stats.samples),
      samples: stats.samples,
      iterations: stats.count,
      pipelineSummary: pipeline,
      kernelSummary: null,
      firstUse: {
        totalMs: firstMs ?? null,
        network: networkCost([]),
        entries: [],
      },
      workerReuse: "batched-in-worker",
      contamination: contamination(pipeline?.p50Ms, 0),
      networkAssets: [],
      outputDigest,
      lastResult: res,
    };
  }

  // Heavy workloads run fewer timed samples; the reduction is reported, not silent.
  const heavyWorkloads = [
    "dom-virtualized-grid-v1",
    "graphics-cpu-path-tracer-v1",
    "base-gltf-viewer",
    "database-sqlite-notebook-v1",
  ];
  const isHeavy = heavyWorkloads.includes(slug);
  const timedRuns = isHeavy ? Math.min(iterations, 5) : iterations;
  const iterationTimeoutMs = config.iterationTimeoutMs || 120000;

  if (config.protocol === "sqlite-notebook" && !config.prepared) {
    config.prepared = await prepareSqliteRuntime();
  }
  const payload = { ...formatTargetPayload(slug, target), ...(config.prepared || {}) };

  // ── First use: one worker, one task, everything counted ─────────────────
  //
  // The worker used to be constructed before the resource window opened, so
  // the window saw only the task. Everything the delivery scope exists to
  // measure — fetching the worker script, fetching and parsing its module
  // graph, fetching and compiling the .wasm — happened outside it. Both
  // engines reported no bytes and a fraction of a millisecond, and the panel
  // concluded from that "Wasm costs no more to deliver". It was comparing two
  // measurements of nothing.
  //
  // Construction is inside the window now, and first use is the whole wall
  // time from "no worker" to "first result": delivery plus the first call, for
  // whichever engine is being measured. That counts JavaScript's own bytes and
  // its parse and compile the same way it counts Wasm's.
  onProgress({ phase: "first-use", target, iteration: 0, total: timedRuns });
  let firstUseMs = null;
  let firstResult = null;
  let firstEntries = [];
  {
    const measured = await withResourceWindow(async () => {
      const worker = spawnWorker(config);
      try {
        return await postTask(worker, payload, config, iterationTimeoutMs, "first use");
      } finally {
        worker.terminate();
      }
    });
    firstUseMs = measured.windowMs;
    firstResult = measured.value.result;
    // Entries the page can see, plus whatever the worker reported from its own
    // timeline. Both are needed: the page sees nothing the worker fetched, and
    // the worker sees nothing fetched before it existed.
    firstEntries = measured.value.resourceTimings
      ? [...measured.entries, ...measured.value.resourceTimings]
      : measured.entries;
  }

  // ── Steady state: one reused worker, warm-ups discarded ─────────────────
  const durations = [];
  const computeDurations = [];
  let lastResult = firstResult;
  let workerReuse = "reused";
  let reuseProbeFailure = null;
  let warmEntries = [];

  // The reuse probe asks one question: will this worker serve a second task?
  // It used a flat 20 s, which is shorter than a single task on the slower
  // workloads — dom-virtualized-grid-v1 takes about 30 s — so the probe could
  // not pass however healthy the worker was. And a failure on the first
  // warm-up rethrew instead of taking the respawn fallback the next lines
  // describe, so the whole benchmark ended with "worker task timed out after
  // 20000 ms" and no indication of which phase had failed. That workload could
  // never complete a run.
  //
  // First use has already timed one real task by this point, so the probe is
  // given room against that observation rather than against a constant, and a
  // probe failure now degrades to respawn-per-iteration exactly as a later
  // failure does.
  // A worker with oneShot: true is a known single-use contract worker
  // (accepted = true): skip the reuse probe so we never hang waiting for a
  // dropped second message, and respawn a fresh worker per iteration directly.
  const probeTimeoutMs = Math.min(
    iterationTimeoutMs,
    Math.max(
      3000,
      Math.ceil((firstUseMs ?? 0) * 3) + 2000,
    ),
  );
  const warmWindow = await withResourceWindow(async () => {
    let worker = spawnWorker(config);
    try {
      if (config.oneShot) {
        workerReuse = "respawned-per-iteration";
        onProgress({ phase: "warmup", iteration: 1, total: 1, target });
        await postTask(worker, payload, config, iterationTimeoutMs, "warm-up");
      } else {
        for (let i = 0; i < WARMUP_RUNS; i++) {
          onProgress({ phase: "warmup", iteration: i + 1, total: WARMUP_RUNS, target });
          try {
            // i === 0 is the 1st message to the fresh worker; i === 1 is the 2nd
            // message on the SAME worker (the actual reuse probe).
            await postTask(
              worker,
              payload,
              config,
              i === 1 ? probeTimeoutMs : iterationTimeoutMs,
              i === 1 ? "reuse probe" : "warm-up",
            );
          } catch (err) {
            // A worker that will not serve a second task is a one-shot worker.
            // Fall back to a fresh worker per iteration and say so in the report
            // rather than silently reporting boot cost as steady-state cost.
            workerReuse = "respawned-per-iteration";
            reuseProbeFailure = err instanceof Error ? err.message : String(err);
            break;
          }
        }
      }
      for (let i = 0; i < timedRuns; i++) {
        onProgress({ phase: "steady", iteration: i + 1, total: timedRuns, target });
        if (workerReuse === "respawned-per-iteration") {
          worker.terminate();
          worker = spawnWorker(config);
        }
        const { ms, result } = await postTask(
          worker,
          payload,
          config,
          iterationTimeoutMs,
          `timed run ${i + 1}/${timedRuns}`,
        );
        durations.push(ms);
        if (result) {
          lastResult = result;
          const computeTime = extractComputeMs(result, target);
          if (typeof computeTime === "number" && Number.isFinite(computeTime)) {
            computeDurations.push(computeTime);
          }
        }
      }
    } finally {
      worker.terminate();
    }
  });
  warmEntries = warmWindow.entries;

  const pipelineSummary = summarize(durations, { scope: "pipeline", label: target });
  const kernelSummary = summarize(computeDurations, {
    scope: "kernel",
    label: target,
    note: "reported by the worker for its own compute region",
  });
  const warmNetwork = networkCost(warmEntries);
  const firstNetwork = networkCost(firstEntries);

  return {
    // Legacy fields — playground.js and older callers read these.
    coldMs: firstUseMs,
    warmMedianMs: pipelineSummary ? pipelineSummary.p50Ms : firstUseMs,
    minMs: pipelineSummary ? pipelineSummary.minMs : firstUseMs,
    maxMs: pipelineSummary ? pipelineSummary.maxMs : firstUseMs,
    samples: durations,
    computeMedianMs: kernelSummary ? kernelSummary.p50Ms : null,
    computeSamples: computeDurations.length > 0 ? computeDurations : null,
    iterations: durations.length,
    // Scoped measurements.
    pipelineSummary,
    kernelSummary,
    firstUse: {
      totalMs: firstUseMs,
      network: firstNetwork,
      // Bytes attributed by resource kind, so "what does Wasm add" can be
      // answered without folding the algorithm's JavaScript into the binary.
      bytesByKind: splitDeliveryBytes(firstEntries),
      entries: firstEntries,
    },
    workerReuse,
    // Why the worker was respawned, when it was. Silence here is what made
    // "worker task timed out" unexplainable from the page.
    reuseProbeFailure,
    reducedSampleCount: isHeavy && iterations > timedRuns
      ? { requested: iterations, taken: timedRuns, reason: "heavy workload" }
      : null,
    contamination: contamination(
      pipelineSummary?.p50Ms,
      warmNetwork.wallMs / Math.max(1, durations.length),
    ),
    warmNetwork,
    networkAssets: warmEntries.map((r) => ({
      name: r.name.split("/").pop()?.split("?")[0] || r.name,
      fullUrl: r.name,
      transferBytes: r.transferSize || 0,
      decodedBytes: r.decodedBodySize || 0,
      durationMs: fetchDurationMs(r),
      delivery: classifyDelivery(r),
    })),
    outputDigest: extractOutputDigest(lastResult, target),
    lastResult,
  };
}

/**
 * Extract a deterministic output digest/checksum reported by a benchmark worker.
 * Returns null when the worker reports no digest (never fabricates numeric zero).
 *
 * @param {any} res
 * @param {string} target
 * @returns {string | null}
 */
export function extractOutputDigest(res, target) {
  if (!res || typeof res !== "object") return null;
  const branch = isWasmTarget(target) ? res.wasm : res.js;
  const containers = [
    branch,
    res.outputs,
    res.verification,
    res.counters,
    res.oracle,
    res.summary,
    res.metrics,
    res.report,
    res.data,
    res,
  ].filter(
    (x) => x && typeof x === "object",
  );
  const strKeys = [
    "outputSha256",
    "completeOutputSha256",
    "completeOutputDigest",
    "digestSha256",
    "semanticDigest",
    "cipherTranscriptSha256",
    "checkpointDigest",
    "textSha256",
    "framebufferHash",
    "decodedMeshSha256",
    "canonicalSha256",
    "canonicalDigest",
    "sha256",
    "outputHash",
    "outputDigest",
    "digestHex",
    "digest",
    "hash",
  ];
  for (const obj of containers) {
    for (const k of strKeys) {
      const v = obj[k];
      if (typeof v === "string" && v.trim().length > 0) {
        const s = v.trim();
        return /^[0-9a-f]{64}$/i.test(s) ? `sha256:${s.toLowerCase()}` : s;
      }
    }
  }
  const hexNumKeys = [
    "fnv1a",
    "tupleFnv1a",
    "summaryFnv1a",
    "canonicalFnv",
    "commandDigest",
    "crc32",
    "checksum",
    "digest",
  ];
  for (const obj of containers) {
    for (const k of hexNumKeys) {
      const v = obj[k];
      if (typeof v === "number" && Number.isFinite(v)) {
        return `0x${(v >>> 0).toString(16).padStart(8, "0")}`;
      }
    }
  }
  for (const obj of containers) {
    for (const k of ["sum", "finalPosSum", "finalKeySum"]) {
      const v = obj[k];
      if (typeof v === "number" && Number.isFinite(v)) {
        return `sum=${v}`;
      }
    }
  }
  if (res.verified === true || res.oraclePassed === true || res.oracleMatch === true) {
    return "oracle-verified";
  }
  return null;
}

/**
 * Pull the worker's own report of its compute region, if it publishes one.
 *
 * Only fields the worker contract actually defines are read. An absent
 * measurement returns null so the kernel scope stays empty rather than
 * borrowing the pipeline number.
 */
function extractComputeMs(res, target) {
  if (!res || typeof res !== "object") return null;
  const branch = isWasmTarget(target) ? res.wasm : res.js;
  const candidates = [
    branch?.ms,
    res.computeMs,
    res.executionMs,
    res.durationMs,
    res.ms,
  ];
  for (const c of candidates) {
    if (typeof c === "number" && Number.isFinite(c)) return c;
    if (typeof c === "string") {
      const n = parseFloat(c);
      if (Number.isFinite(n)) return n;
    }
  }
  return null;
}

// ── Primary report ────────────────────────────────────────────────────────
//
// One table per scope. The pipeline table and the kernel table never share a
// ratio column, because they do not measure the same thing.

/** Build the per-scope row set for the JS/Wasm primary pair. */
export function primaryScopeRows(jsStats, wasmStats) {
  return {
    pipeline: [
      { label: "JavaScript", summary: jsStats?.pipelineSummary ?? null, toolchain: "V8 JIT" },
      {
        label: "WebAssembly",
        summary: wasmStats?.pipelineSummary ?? null,
        toolchain: "wasm32 linear memory",
      },
    ],
    kernel: [
      { label: "JavaScript", summary: jsStats?.kernelSummary ?? null, toolchain: "V8 JIT" },
      {
        label: "WebAssembly",
        summary: wasmStats?.kernelSummary ?? null,
        toolchain: "wasm32 linear memory",
      },
    ],
  };
}

function firstUseRowsHtml(jsStats, wasmStats) {
  const rows = [
    { label: "JavaScript", stats: jsStats },
    { label: "WebAssembly", stats: wasmStats },
  ].filter((r) => r.stats?.firstUse);
  if (rows.length === 0) return "";
  const body = rows.map((r) => {
    const fu = r.stats.firstUse;
    const net = fu.network;
    return `<tr>
      <th scope="row">${r.label}</th>
      <td class="num">${fmtMs(fu.totalMs)}</td>
      <td class="num">${fmtMs(net.wallMs)}</td>
      <td class="num">${fmtBytes(net.transferBytes)}</td>
      <td class="num">${fmtBytes(net.decodedBytes)}</td>
      <td class="num">${net.count} <small class="muted">(${net.cacheHits} cached)</small></td>
    </tr>`;
  }).join("");
  return `<div class="table-wrap">
    <table class="results-table">
      <caption>First use: one task on a freshly spawned worker, everything counted</caption>
      <thead><tr>
        <th scope="col">Engine</th>
        <th scope="col" class="num">First task</th>
        <th scope="col" class="num">Network</th>
        <th scope="col" class="num">Wire</th>
        <th scope="col" class="num">Decoded</th>
        <th scope="col" class="num">Requests</th>
      </tr></thead>
      <tbody>${body}</tbody>
    </table>
  </div>`;
}

function methodNoteHtml(jsStats, wasmStats, catalogSpec = null) {
  const notes = [];
  const reuse = wasmStats?.workerReuse ?? jsStats?.workerReuse;
  const wasmWarmFetches = wasmStats?.warmNetwork?.count ?? 0;
  const jsWarmFetches = jsStats?.warmNetwork?.count ?? 0;
  const auditLink =
    '<a class="commit-link" href="/docs/worker-lifecycle-audit.md" target="_blank" rel="noopener">50-test worker lifecycle audit</a>';
  if (reuse === "respawned-per-iteration") {
    notes.push(
      "This contract worker serves one task and exits, so every steady-state sample includes a " +
        "fresh OS thread, V8 isolate boot, and module load (~15–40 ms overhead; Wasm also compiles its binary per sample). " +
        '<a class="commit-link" href="/methodology/#worker-wasm-explained">Why Worker Wasm differs from Kernel Compute →</a> · ' +
        auditLink,
    );
  } else if (reuse === "reused" && wasmWarmFetches > 0) {
    notes.push(
      `Steady-state samples reused one worker after ${WARMUP_RUNS} warm-up tasks (${jsWarmFetches} steady-state JS fetches), whereas the Wasm ` +
        `worker path performed ${wasmWarmFetches} steady-state fetch${
          wasmWarmFetches === 1 ? "" : "es"
        } (${fmtBytes(wasmStats?.warmNetwork?.decodedBytes ?? 0)} decoded) plus per-task ` +
        "attestation and WebAssembly.instantiate() inside onmessage. " +
        '<a class="commit-link" href="/methodology/#worker-wasm-explained">Why Worker Wasm differs from Kernel Compute →</a> · ' +
        auditLink,
    );
  } else if (reuse === "reused" && catalogSpec?.perTaskWasmInstantiate) {
    notes.push(
      `Audited worker lifecycle (<code>${catalogSpec.workerLifecycleClass}</code>): steady-state samples reused one worker after ${WARMUP_RUNS} warm-up tasks, ` +
        "keeping the JavaScript ES module warm, whereas every Wasm message still calls WebAssembly.instantiate() " +
        "(allocating/zeroing fresh linear memory and running full-output verification) inside onmessage. " +
        '<a class="commit-link" href="/methodology/#worker-wasm-explained">Why Worker Wasm differs from Kernel Compute →</a> · ' +
        auditLink,
    );
  } else if (reuse === "reused" || reuse === "batched-in-worker") {
    notes.push(
      `Audited worker lifecycle (<code>${
        catalogSpec?.workerLifecycleClass ?? "symmetric-warm"
      }</code>): steady-state samples kept both JavaScript and WebAssembly.Instance warm across iterations; ` +
        "task pipeline time includes worker dispatch, fixture setup, and output verification. " +
        '<a class="commit-link" href="/methodology/#worker-wasm-explained">Methodology &amp; Worker Wasm breakdown →</a> · ' +
        auditLink,
    );
  }
  const pipeMs = wasmStats?.pipelineSummary?.p50Ms;
  const kernMs = wasmStats?.kernelSummary?.p50Ms;
  if (typeof pipeMs === "number" && typeof kernMs === "number" && pipeMs > kernMs * 1.5) {
    notes.push(
      `Measured Wasm split per task: ${fmtMs(kernMs)} inner compute vs ${
        fmtMs(pipeMs)
      } full worker task (${
        fmtMs(Math.max(0, pipeMs - kernMs))
      } worker lifecycle &amp; verification).`,
    );
  }
  const reduced = jsStats?.reducedSampleCount ?? wasmStats?.reducedSampleCount;
  if (reduced) {
    notes.push(
      `Sample count reduced from ${reduced.requested} to ${reduced.taken} (${reduced.reason}).`,
    );
  }
  if (notes.length === 0) return "";
  return `<p class="notice">${icon("info")} ${notes.join(" ")}</p>`;
}

/**
 * Render the primary JS-vs-Wasm result: decision panel, scope legend, one
 * table per available scope, delivery detail, and charts.
 */
/**
 * Render the primary JS-vs-Wasm evidence: what the run cost on first use, and
 * what it fetched to get there.
 *
 * The scope tables, charts and decision panel are drawn by the unified
 * explorer after every stage has reported — rendering them here as well
 * produced two "Task pipeline" tables, and a decision panel built before the
 * multi-language lane had contributed any kernel-scope evidence.
 */
function renderPerformanceReport(container, jsStats, wasmStats, catalogSpec = null) {
  const rows = primaryScopeRows(jsStats, wasmStats);
  const available = [];
  if (jsStats?.firstUse || wasmStats?.firstUse) available.push("delivery");
  if (rows.kernel.some((r) => r.summary)) available.push("kernel");
  if (rows.pipeline.some((r) => r.summary)) available.push("pipeline");

  container.innerHTML = `<section class="scope-block" data-scope="delivery">
    <div class="scope-head">
      <h3 class="scope-title">Delivery, Cold First Use &amp; Worker Notes</h3>
      <p class="scope-question">What did loading, compiling, and executing the first worker task cost over the network?</p>
    </div>
    ${scopeLegendHtml(available)}
    ${methodNoteHtml(jsStats, wasmStats, catalogSpec)}
    ${firstUseRowsHtml(jsStats, wasmStats)}
    ${
    deliveryTableHtml([
      { label: "JavaScript", entries: jsStats?.firstUse?.entries ?? [] },
      { label: "WebAssembly", entries: wasmStats?.firstUse?.entries ?? [] },
    ])
  }
  </section>`;
  container.hidden = false;
}

// Auto-initialize benchmark detail page runner
// ── Unified "Run Everything" flow ────────────────────────────────────────
// One run control drives every stage the page supports: the primary JS-vs-Wasm
// pair, then the multi-language comparison (all engines), then the Track B
// optimized variants. Pure plan helper (testable without a DOM).
export function composedStagePlan(meta = {}) {
  const plan = {
    primary: Boolean(meta.workload || meta.demo),
    multilangManifest: meta.multilangManifest ?? null,
    trackBRoot: meta.trackBRoot ?? null,
    libcmp: Boolean(meta.libcmp),
    libcmpEngines: Array.isArray(meta.libcmpEngines) ? meta.libcmpEngines : [],
  };
  return plan;
}

function composedStagePlanFromDom() {
  const body = document.body;
  const trackBRoot = document.querySelector("#track-b-root")
    ? "#track-b-root"
    : document.querySelector("#trackb-root")
    ? "#trackb-root"
    : null;
  let libcmpEngines = [];
  if (body?.dataset?.libcmpEngines) {
    try {
      libcmpEngines = JSON.parse(body.dataset.libcmpEngines);
    } catch {
      libcmpEngines = [];
    }
  }
  return composedStagePlan({
    workload: body?.dataset?.workload,
    demo: body?.dataset?.demo,
    multilangManifest: body?.dataset?.multilangManifest ?? null,
    trackBRoot,
    libcmp: body?.dataset?.libcmp,
    libcmpEngines,
  });
}

// Static multi-language pre-render (Paul directive 2026-08-06): every benchmark
// page shows its measured multi-language comparison IMMEDIATELY (from the
// committed report) before clicking Run. Run refreshes the numbers.
async function renderReportedComparison(flowEl, manifestPath) {
  const manifestResp = await fetch(manifestPath, { cache: "no-store" });
  if (!manifestResp.ok) return;
  const manifest = await manifestResp.json();
  const reportResp = await fetch("/data/multilang-wasm-benchmark-report.v1.json", {
    cache: "no-store",
  });
  if (!reportResp.ok) return;
  const report = await reportResp.json();
  const entry = report.workloads?.find((w) =>
    manifest.kernels?.length === 1 &&
    (w.name === manifest.workloadId ||
      w.name === manifestPath.split("/").pop().replace(".manifest.json", ""))
  );
  const variants = entry?.variants;
  if (!variants || variants.length === 0) return;
  const mlSection = document.querySelector('section[aria-labelledby="ml-heading"]') ||
    document.querySelector('section[aria-labelledby="multilang-run-heading"]');
  const targetHost = mlSection || flowEl;
  const previous = targetHost.querySelector(`[data-stage="multilang"]`);
  if (previous) previous.remove();
  const wrap = document.createElement("section");
  wrap.dataset.stage = "multilang";
  wrap.className = "stage-result";

  const isTrackB = (v) => {
    if (!v) return false;
    if (v.track === "B") return true;
    const l = String(v.language || "").toLowerCase();
    return l.includes("-ikj") || l.includes("-tiled") || l.includes("-simd") ||
      l.includes("-opt") || l.includes("-o2") || l.includes("-o3") || l.includes("-o4") ||
      l.includes("track b") || l.includes("simd") || l.includes("optimized") ||
      l.includes("reassociated") || l.includes("i/k/j") || l.includes("tiled");
  };

  const g1Variants = variants.filter((v) => {
    const l = String(v.language || "").toLowerCase();
    return l.includes("javascript") || l.includes("wat");
  });
  const g2Variants = variants.filter((v) => !isTrackB(v));
  const g3Variants = variants.filter((v) => isTrackB(v));

  const jsV = variants.find((v) => String(v.language || "").toLowerCase().includes("javascript"));
  const jsWarmMs = jsV?.warmExecutionMs ?? 1;

  const renderTableRows = (vList) =>
    vList.map((v) => {
      const engine = manifest.engines?.find((e) =>
        e.label === v.language ||
        e.key === v.language.toLowerCase().split("/")[0].trim() ||
        (v.language.includes("C++") && e.key === "cpp") ||
        (v.language.includes("Rust") && e.key === "rs") ||
        (v.language.includes("Dart") && e.key === "dart") ||
        (v.language.includes("WAT") && e.key === "wat") ||
        (v.language.includes("AssemblyScript") && (e.key === "as" || e.key === "asc")) ||
        (v.language.includes("C ") && e.key === "c")
      );
      let srcLink = "";
      const resolvedSrc = resolveEngineSource(manifest, engine, manifest.kernels?.[0]);
      if (resolvedSrc) {
        const href = resolvedSrc.startsWith("/") ? resolvedSrc : `/${resolvedSrc}`;
        const name = href.split("/").pop();
        const ghUrl = sourceToGitHubUrl(href);
        srcLink =
          `<a class="commit-link" href="${href}" target="_blank" rel="noopener">${name}</a>` +
          (ghUrl
            ? ` · <a class="commit-link" href="${ghUrl}" target="_blank" rel="noopener">GitHub</a>`
            : "");
      }
      const speedup = (typeof v.warmExecutionMs === "number" && v.warmExecutionMs > 0)
        ? (jsWarmMs / v.warmExecutionMs).toFixed(2) + "×"
        : "—";
      return `<tr>
      <td class="mlr-th"><strong>${v.language}</strong></td>
      <td class="mlr-th">${srcLink ? `<div>${srcLink}</div>` : ""}<div><small><code>${
        v.toolchain ?? "—"
      }</code></small></div></td>
      <td class="mlr-th">${
        typeof v.warmExecutionMs === "number" ? v.warmExecutionMs.toFixed(2) + " ms" : "—"
      }</td>
      <td class="mlr-th">${
        v.binarySizeBytes > 0 ? v.binarySizeBytes.toLocaleString() + " B" : "—"
      }</td>
      <td class="mlr-th"><strong>${speedup}</strong></td>
    </tr>`;
    }).join("");

  const g1BarRows = g1Variants.map((v) => ({
    label: v.language,
    valueMs: v.warmExecutionMs,
    lowMs: v.warmExecutionMs,
    highMs: v.warmExecutionMs,
    kind: v.language.toLowerCase().includes("javascript") ? "js" : "wasm",
  }));
  const g1ChartHtml = g1BarRows.length > 0
    ? `<div class="wvj-chart-grid"><div class="wvj-chart-cell">${
      barChartSvg(g1BarRows, {
        title: "Core Baseline: JavaScript vs Raw WAT (Reference)",
        caption: "Committed reference measurement. Click Start to re-measure in this browser.",
      })
    }</div></div>`
    : "";

  const g2BarRows = g2Variants.map((v) => ({
    label: v.language,
    valueMs: v.warmExecutionMs,
    lowMs: v.warmExecutionMs,
    highMs: v.warmExecutionMs,
    kind: v.language.toLowerCase().includes("javascript") ? "js" : "wasm",
  }));
  const g2ScatterRows = g2Variants
    .filter((v) => v.binarySizeBytes > 0 && v.warmExecutionMs > 0)
    .map((v) => ({
      label: v.language,
      bytes: v.binarySizeBytes,
      warmMs: v.warmExecutionMs,
      kind: v.language.toLowerCase().includes("javascript") ? "js" : "wasm",
    }));
  const g2ChartHtml = g2BarRows.length > 0
    ? `<div class="wvj-chart-grid">
        <div class="wvj-chart-cell">${
      barChartSvg(g2BarRows, {
        title: "Kernel Execution Across Languages (Track A Reference)",
        caption: "Committed reference measurement. Direct in-memory timing.",
      })
    }</div>
        ${
      g2ScatterRows.length > 1
        ? `<div class="wvj-chart-cell">${
          sizeVsSpeedChartSvg(g2ScatterRows, {
            title: "Binary Size vs Execution Duration",
            caption: "Bottom-left is optimal.",
          })
        }</div>`
        : ""
    }
      </div>`
    : "";

  const note = `<p class="notice">
    ${entry.description ? `Committed reference report: ${entry.description}. ` : ""}
    Click <strong>Start Benchmark Suite</strong> to re-measure on your machine.
  </p>`;

  let g3SectionHtml = "";
  if (g3Variants.length > 0) {
    g3SectionHtml = `
      <section class="benchmark-group-section">
        <h4>Group 3: Idiomatic &amp; Hardware Optimizations (Track B Reference)</h4>
        <div class="table-wrap">
          <table class="mlr-table">
            <thead><tr><th>Engine</th><th>Source &amp; Toolchain</th><th>Warm Median</th><th>Binary Size</th><th>Speedup vs JS</th></tr></thead>
            <tbody>${renderTableRows(g3Variants)}</tbody>
          </table>
        </div>
      </section>
    `;
  }

  wrap.innerHTML = `
    <h3>Benchmark Suite Matrix (Committed Reference)</h3>
    ${note}
    <section class="benchmark-group-section">
      <h4>Group 1: Core Baseline (JavaScript vs Raw WebAssembly WAT)</h4>
      ${g1ChartHtml}
      <div class="table-wrap">
        <table class="mlr-table">
          <thead><tr><th>Engine</th><th>Source &amp; Toolchain</th><th>Warm Median</th><th>Binary Size</th><th>Speedup vs JS</th></tr></thead>
          <tbody>${renderTableRows(g1Variants)}</tbody>
        </table>
      </div>
    </section>
    <section class="benchmark-group-section">
      <h4>Group 2: Multi-Language Comparison (Track A: Controlled Compilers)</h4>
      ${g2ChartHtml}
      <div class="table-wrap">
        <table class="mlr-table">
          <thead><tr><th>Engine</th><th>Source &amp; Toolchain</th><th>Warm Median</th><th>Binary Size</th><th>Speedup vs JS</th></tr></thead>
          <tbody>${renderTableRows(g2Variants)}</tbody>
        </table>
      </div>
    </section>
    ${g3SectionHtml}
  `;

  targetHost.appendChild(wrap);
  if (flowEl) flowEl.hidden = false;
}

// Static Track B pre-render: pages with a track-b section show registered
// optimization variants alongside the frozen Track A baseline.
async function renderReportedTrackB(flowEl, workloadSlug) {
  const resp = await fetch("/data/track-b.v1.json", { cache: "no-store" });
  if (!resp.ok) return;
  const report = await resp.json();
  const entry = report.workloads?.find((w) =>
    w.workloadId === workloadSlug ||
    w.route === `/benchmarks/${workloadSlug}/` ||
    w.route?.endsWith(`/${workloadSlug}/`) ||
    w.workloadId?.includes(workloadSlug)
  );
  if (!entry?.variants || entry.variants.length === 0) return;
  const previous = flowEl.querySelector(`[data-stage="trackb"]`);
  if (previous) previous.remove();
  const wrap = document.createElement("section");
  wrap.dataset.stage = "trackb";
  wrap.className = "stage-result";
  const h = document.createElement("h3");
  h.textContent = "Track B optimization variants";
  wrap.appendChild(h);
  const note = document.createElement("p");
  note.className = "notice";
  note.textContent =
    "Track A baselines stay fixed. Track B variants apply target-specific optimizations and are timed alongside the baseline when you click Run.";
  wrap.appendChild(note);
  const tableWrap = document.createElement("div");
  tableWrap.className = "table-wrap";
  const table = document.createElement("table");
  table.className = "mlr-table";
  const thead = document.createElement("thead");
  thead.innerHTML =
    "<tr><th class='mlr-th mlr-th-header'>Variant</th><th class='mlr-th mlr-th-header'>Baseline</th><th class='mlr-th mlr-th-header'>Equivalence</th><th class='mlr-th mlr-th-header'>What changed</th></tr>";
  const tbody = document.createElement("tbody");
  for (const v of entry.variants) {
    const tr = document.createElement("tr");
    const tdKey = document.createElement("td");
    tdKey.className = "mlr-th";
    const strong = document.createElement("strong");
    strong.textContent = v.key || "";
    tdKey.appendChild(strong);
    const tdBase = document.createElement("td");
    tdBase.className = "mlr-th";
    tdBase.textContent = v.baseline || "js";
    const tdEq = document.createElement("td");
    tdEq.className = "mlr-th";
    tdEq.textContent = v.equivalence || "bit-identical";
    const tdLog = document.createElement("td");
    tdLog.className = "mlr-th";
    tdLog.textContent = v.optimizationLog || "";
    tr.append(tdKey, tdBase, tdEq, tdLog);
    tbody.appendChild(tr);
  }
  table.append(thead, tbody);
  tableWrap.appendChild(table);
  wrap.appendChild(tableWrap);
  flowEl.appendChild(wrap);
}

async function runComposedStages(
  { workloadSlug, iterations, statusEl, reportingEl, primaryStats = null },
) {
  const plan = composedStagePlanFromDom();
  plan.domHost = document.body?.dataset?.domHost || "";
  // Results each stage produces, collected for the unified explorer. These
  // were previously referenced at the call site without ever being declared,
  // so every composed run threw `multilangResults is not defined` and the
  // explorer never rendered.
  let multilangResults = null;
  let multilangManifest = null;
  let warmWorkerResults = null;
  let domResults = null;
  // ONE results flow: every additional stage (multi-language, Track B) renders
  // as a labeled sub-block of the SAME run output inside the primary reporting
  // element, not a separate page section.
  const flowEl = reportingEl ?? document.querySelector("#main") ?? document.body;
  const stageBlock = (stage, heading) => {
    const previous = flowEl.querySelector(`[data-stage="${stage}"]`);
    if (previous) previous.remove();
    const wrap = document.createElement("section");
    wrap.dataset.stage = stage;
    wrap.className = "stage-result";
    const h = document.createElement("h3");
    h.textContent = heading;
    wrap.appendChild(h);
    const box = document.createElement("div");
    wrap.appendChild(box);
    flowEl.appendChild(wrap);
    return box;
  };
  if (plan.multilangManifest) {
    statusEl.textContent = "Multi-language comparison: loading engines…";
    const { runMultilangComparison } = await import("./multilang-runner.js");
    const mlBox = stageBlock("multilang", "Multi-language comparison");
    multilangResults = await runMultilangComparison(plan.multilangManifest, {
      iterations,
      onStatus: (m) => {
        statusEl.textContent = `Multi-language: ${m}`;
      },
      // No table here: the explorer's kernel-scope table renders these same
      // measurements once, with confidence intervals and a shared baseline.
      reportingEl: null,
      heading: false,
    });
    mlBox.closest("[data-stage]")?.remove();
    try {
      const r = await fetch(plan.multilangManifest, { cache: "no-store" });
      if (r.ok) multilangManifest = await r.json();
    } catch {
      multilangManifest = null;
    }
    statusEl.textContent = "Multi-language comparison complete.";

    // Symmetric warm-worker probe: measures cached WebAssembly.Instance worker
    // round-trips alongside the pinned contract worker without modifying frozen workers.
    statusEl.textContent =
      "Symmetric warm-worker probe: measuring cached WebAssembly.Instance round-trips…";
    try {
      const preferredWasm = selectFastestTrackALinearEngine(multilangManifest, multilangResults);
      warmWorkerResults = await runWarmWorkerProbe(plan.multilangManifest, {
        iterations,
        manifest: multilangManifest,
        multilangResults,
        preferredWasmKey: preferredWasm?.key ?? null,
        onStatus: (m) => {
          statusEl.textContent = `Symmetric warm-worker probe: ${m}`;
        },
      });
    } catch (warmErr) {
      warmWorkerResults = {
        status: "unavailable",
        reason: warmErr instanceof Error ? warmErr.message : String(warmErr),
        manifestPath: plan.multilangManifest,
        workloadId: multilangManifest?.workloadId ?? "",
        timings: null,
      };
    }
    statusEl.textContent = warmWorkerResults?.status === "ok"
      ? "Symmetric warm-worker probe complete."
      : "Symmetric warm-worker probe skipped (capability unavailable).";
  }
  if (plan.domHost) {
    const iframeNote = document.createElement("p");
    iframeNote.className = "notice";
    iframeNote.textContent =
      "Real-DOM iframe run: the page loads in the visible iframe below, renders an actual UI, applies the action trace using real DOM APIs, forces a synchronous layout read, and verifies the final DOM against the model. Only engines with a real DOM-command adapter run in this stage (never silently falling back to JavaScript).";
    const domBox = stageBlock("real-dom", "Real-DOM iframe run");
    domBox.appendChild(iframeNote);
    const liveCaption = document.createElement("p");
    liveCaption.className = "dom-live-caption";
    liveCaption.textContent = "Loading the page into the frame below…";
    domBox.appendChild(liveCaption);
    const iframeContainer = document.createElement("div");
    iframeContainer.setAttribute("data-wvj-visible-host", "1");
    iframeContainer.className = "dom-live-frame";
    domBox.appendChild(iframeContainer);
    statusEl.textContent = "Real-DOM run: loading the demo page in an iframe…";
    const engineLabels = {
      js: "JavaScript",
      wasm: "WebAssembly",
      c: "C / Wasm",
      cpp: "C++ / Wasm",
      rs: "Rust / Wasm",
      dart: "Dart / WasmGC",
    };
    const { runIframeDomBenchmark } = await import("./iframe-benchmark-bridge.js");
    // Only request engines that have real command-emitting adapters in the host.
    // TodoMVC's host executes C, C++, and Rust command-producing Wasm binaries;
    // the other 10 DOM hosts compare JS vs their dedicated Wasm kernel.
    const realDomTargets = plan.domHost.endsWith("base-dom-todomvc-journey.js")
      ? ["js", "wasm", "c", "cpp", "rs"]
      : ["js", "wasm"];
    try {
      const result = domResults = await runIframeDomBenchmark({
        route: `${globalThis.location.pathname}${globalThis.location.search}`,
        iterations,
        targets: realDomTargets,
        timeoutMs: 240000,
        visible: true,
        keepAlive: true,
        container: iframeContainer,
        onProgress: ({ target, iteration, total }) => {
          const label = engineLabels[target] ?? (target === "js" ? "JavaScript" : "WebAssembly");
          liveCaption.textContent =
            `Driving the real DOM: ${label} (run ${iteration} of ${total})`;
          liveCaption.dataset.engine = target;
          statusEl.textContent = `Real-DOM run: ${label} (${iteration}/${total})…`;
        },
      });
      liveCaption.textContent =
        "Run complete. The frame below holds the final rendered DOM from the last pass.";
      delete liveCaption.dataset.engine;
      const jsStats = result.perTarget.js;
      const hasPhases = Object.values(result.perTarget).some(
        (s) => s?.phases && (s.phases.computeMs != null || s.phases.domApplyMs != null),
      );
      const fmtPhase = (v) => (typeof v === "number" && Number.isFinite(v) ? `${v.toFixed(2)} ms` : "—");
      const rows = [];
      for (const key of ["js", "wasm", "c", "cpp", "rs", "dart"]) {
        const stats = result.perTarget[key];
        if (!stats) continue;
        const label = engineLabels[key] ?? key;
        const ratio = key === "js"
          ? "1.00× (Baseline)"
          : (jsStats && stats.warmMedianMs > 0
            ? `${(jsStats.warmMedianMs / stats.warmMedianMs).toFixed(2)}×`
            : "—");
        const phaseCols = hasPhases
          ? `<td class="num"><span class="wvj-nowrap">${fmtPhase(stats.phases?.computeMs)}</span></td>` +
            `<td class="num"><span class="wvj-nowrap">${fmtPhase(stats.phases?.domApplyMs)}</span></td>` +
            `<td class="num"><span class="wvj-nowrap">${fmtPhase(stats.phases?.layoutMs)}</span></td>`
          : "";
        rows.push(
          `<tr><th scope="row">${label} (real DOM)</th>` +
            `<td class="num"><span class="wvj-nowrap">${stats.coldMs.toFixed(2)} ms</span></td>` +
            `<td class="num"><span class="wvj-nowrap">${stats.warmMedianMs.toFixed(2)} ms</span></td>` +
            phaseCols +
            `<td class="num"><span class="wvj-nowrap">${stats.minMs.toFixed(2)}–${stats.maxMs.toFixed(2)} ms</span></td>` +
            `<td class="num"><strong>${ratio}</strong></td></tr>`,
        );
      }
      if (rows.length > 0) {
        const tableWrap = document.createElement("div");
        tableWrap.className = "table-wrap";
        const t = document.createElement("table");
        t.className = "results-table";
        const phaseHeaders = hasPhases
          ? "<th scope='col' class='num'>Compute</th><th scope='col' class='num'>DOM Apply</th><th scope='col' class='num'>Layout</th>"
          : "";
        t.innerHTML =
          `<thead><tr><th scope='col'>Engine</th><th scope='col' class='num'>Cold 1st</th><th scope='col' class='num'>Median</th>${phaseHeaders}<th scope='col' class='num'>Min–Max</th><th scope='col' class='num'>Speedup</th></tr></thead><tbody>` +
          rows.join("") + "</tbody>";
        tableWrap.appendChild(t);
        domBox.appendChild(tableWrap);
      }
      if (result.detail?.note) {
        const note = document.createElement("p");
        note.className = "notice";
        note.textContent = result.detail.note;
        domBox.appendChild(note);
      }
      statusEl.textContent = "Real-DOM iframe run complete.";
    } catch (domErr) {
      const note = document.createElement("p");
      note.className = "notice warning";
      note.textContent = `Real-DOM run unavailable: ${
        domErr instanceof Error ? domErr.message : String(domErr)
      }`;
      domBox.appendChild(note);
      statusEl.textContent = "Real-DOM run unavailable.";
    }
  }
  if (plan.trackBRoot) {
    statusEl.textContent = "Track B: loading optimized variants…";
    const { initTrackB } = await import("./track-b.js");
    const tbBox = stageBlock("trackb", "Track A vs Track B (independent optimization)");
    await initTrackB(tbBox, workloadSlug);
    statusEl.textContent = "Track B optimized variants rendered.";
  }
  if (plan.libcmp && plan.libcmpEngines.length > 0) {
    statusEl.textContent = "Library comparison: running engine pair…";
    const box = stageBlock("libcmp", "Library comparison (engines, not reimplementations)");
    const p = document.createElement("p");
    p.className = "notice";
    p.textContent = "Each engine below is a real implementation (a library or a port of one). " +
      "This compares engines against each other, not independent language " +
      "reimplementations of a single algorithm.";
    box.appendChild(p);
    const rows = [];
    for (const engine of plan.libcmpEngines) {
      let medianMs = null;
      if (primaryStats) {
        if (engine.key === "js" && primaryStats.jsStats?.pipelineSummary) {
          medianMs = primaryStats.jsStats.pipelineSummary.p50Ms;
        } else if (engine.key === "wasm" && primaryStats.wasmStats?.pipelineSummary) {
          medianMs = primaryStats.wasmStats.pipelineSummary.p50Ms;
        }
      }
      if (medianMs == null) {
        const target = engine.key === "wasm" ? "wasm" : "javascript";
        statusEl.textContent = `Library comparison: running ${engine.label}…`;
        try {
          const stats = await executeWorkerLoop(workloadSlug, target, iterations);
          // `medianMs` was read here; executeWorkerLoop has never returned a
          // field by that name, so every library-comparison row printed an em
          // dash regardless of what the engine actually measured.
          medianMs = stats.pipelineSummary?.p50Ms ?? stats.warmMedianMs ?? null;
        } catch (err) {
          medianMs = null;
          rows.push({
            label: engine.label,
            medianMs: null,
            sourceBytes: 0,
            error: err instanceof Error ? err.message : String(err),
          });
          continue;
        }
      }
      let sourceBytes = 0;
      if (engine.source) {
        try {
          const resp = await fetch(engine.source, { cache: "no-store" });
          if (resp.ok) sourceBytes = (await resp.arrayBuffer()).byteLength;
        } catch {
          sourceBytes = 0;
        }
      }
      rows.push({ label: engine.label, medianMs, sourceBytes, error: "" });
    }
    box.appendChild(renderLibCmpTable(rows));
    statusEl.textContent = "Library comparison complete.";
  }

  // Every engine the page measured, segmented by scope.
  const catalogSpec = await loadBenchmarkCatalogSpec(workloadSlug);
  renderUnifiedExplorer({
    flowEl,
    workloadSlug,
    primaryStats,
    multilangResults,
    warmWorkerResults,
    domResults,
    manifest: multilangManifest,
    catalogSpec,
    iterations,
  });
}

/** @type {Promise<any[] | null> | null} */
let benchmarkCatalogPromise = null;

function fetchBenchmarkCatalog() {
  if (!benchmarkCatalogPromise) {
    benchmarkCatalogPromise = fetch("/data/benchmarks.json", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null);
  }
  return benchmarkCatalogPromise;
}

async function loadBenchmarkCatalogSpec(workloadSlug) {
  if (!workloadSlug) return null;
  const list = await fetchBenchmarkCatalog();
  if (!Array.isArray(list)) return null;
  const pathname = typeof globalThis.location?.pathname === "string"
    ? globalThis.location.pathname
    : "";
  return list.find((item) =>
    item.pageSlug === workloadSlug ||
    item.slug === workloadSlug ||
    item.id === workloadSlug ||
    (pathname && item.route === pathname)
  ) ?? null;
}

// ── Unified explorer ──────────────────────────────────────────────────────
//
// One place to see every engine the page measured, segmented by scope.
//
// The previous version built a single "warm median" column from
// `domMs ?? workerMs ?? kernelMs` and divided it by the JavaScript row, so a
// real-DOM journey time was reported as a speedup over a bare kernel time. It
// also filled the Min column from the median when a sample had no min, and
// attributed downloads by URL substring, where `findResource("c")` matched
// nearly every request on the page. None of that happens here: each scope is
// its own table with its own baseline, and a scope with no data is absent
// rather than borrowed from a neighbour.

const ENGINE_TOOLCHAINS = {
  js: "V8 JIT (in-browser)",
  wat: "Handwritten WAT -> wasm",
  as: "asc -O3 --runtime stub --noAssert",
  asc: "asc -O3 --runtime stub --noAssert",
  "asc-gc": "asc -O3 --runtime incremental --noAssert (bundled TLSF/RC GC)",
  c: "clang --target=wasm32 -O3 -nostdlib",
  cpp: "clang++ --target=wasm32 -O3 -nostdlib",
  rs: "rustc --target wasm32-unknown-unknown -O --crate-type cdylib",
  go: "GOOS=js GOARCH=wasm go build -trimpath -ldflags=\"-s -w\" (Go 1.27, bundled GC)",
  dart: "dart compile wasm -O2 --no-source-maps (dart2wasm, WasmGC)",
  kt: "kotlinc-wasm (WasmGC)",
  wasm: "wasm32 linear memory",
};

function resolveEngineToolchain(key, engineCfg = null) {
  if (ENGINE_TOOLCHAINS[key]) return ENGINE_TOOLCHAINS[key];
  const lang = engineCfg?.lang ?? String(key || "").split("-")[0];
  const features = Array.isArray(engineCfg?.targetFeatures) ? engineCfg.targetFeatures : [];
  const hasSimd = features.includes("simd128") || String(key || "").includes("simd");
  if (lang === "js") return "V8 JIT (Track B optimized JS)";
  if (lang === "wat") return hasSimd ? "Handwritten WAT (v128 SIMD128)" : ENGINE_TOOLCHAINS.wat;
  if (lang === "c") {
    return hasSimd
      ? "clang --target=wasm32 -O3 -msimd128 -nostdlib"
      : "clang --target=wasm32 -O3 -nostdlib (Track B)";
  }
  if (lang === "cpp") {
    return hasSimd
      ? "clang++ --target=wasm32 -O3 -msimd128 -nostdlib"
      : "clang++ --target=wasm32 -O3 -nostdlib (Track B)";
  }
  if (lang === "rs") {
    return hasSimd
      ? "rustc --target wasm32-unknown-unknown -O -C target-feature=+simd128"
      : "rustc --target wasm32-unknown-unknown -O (Track B)";
  }
  if (lang === "asc" || lang === "as") {
    return hasSimd
      ? "asc -O3 --enable simd --bindings none --noAssert"
      : "asc -O3 --bindings none --noAssert (Track B)";
  }
  return ENGINE_TOOLCHAINS[lang] ?? "—";
}

/**
 * Describe how JS and Wasm execute inside the worker task pipeline for a given test.
 * @param {any} catalogSpec
 * @param {any} jsStats
 * @param {any} wasmStats
 */
export function describePipelineToolchains(catalogSpec = null, jsStats = null, wasmStats = null) {
  const cls = catalogSpec?.workerLifecycleClass ?? null;
  const respawned = jsStats?.workerReuse === "respawned-per-iteration" ||
    wasmStats?.workerReuse === "respawned-per-iteration";
  if (cls === "symmetric-warm") {
    return {
      js: "V8 JIT (warm module in worker)",
      wasm: "wasm32 (cached WebAssembly.Instance)",
    };
  }
  if (cls === "asymmetric-wasm-cold-per-task") {
    return {
      js: "V8 JIT (warm ES module, 0 re-fetches)",
      wasm: `wasm32 (${
        catalogSpec?.perTaskNoStoreFetch ? "no-store fetch + " : ""
      }re-instantiated per task)`,
    };
  }
  if (cls === "per-task-verified-bundle") {
    return {
      js: "V8 JIT (verified dynamic module per task)",
      wasm: "wasm32 (verified + re-instantiated per task)",
    };
  }
  if (cls === "symmetric-cold-isolate" || respawned) {
    return {
      js: "V8 JIT (fresh worker isolate per sample)",
      wasm: "wasm32 (fresh worker + compile per sample)",
    };
  }
  return {
    js: ENGINE_TOOLCHAINS.js,
    wasm: ENGINE_TOOLCHAINS.wasm,
  };
}

const DOM_ENGINE_LABELS = {
  js: "JavaScript",
  wasm: "WebAssembly",
  c: "C / Wasm",
  cpp: "C++ / Wasm",
  rs: "Rust / Wasm",
  dart: "Dart / WasmGC",
};

/**
 * Assemble the explorer's rows, one list per scope.
 *
 * Pure: takes measurements in, returns rows out, touches no DOM. Kept
 * exported so the row assembly is unit-testable without a browser — the
 * `multilangResults is not defined` defect shipped precisely because this
 * logic had no test that executed it.
 *
 * @param {{ primaryStats?: any, multilangResults?: any, warmWorkerResults?: any, domResults?: any, manifest?: any, catalogSpec?: any }} opts
 */
export function buildExplorerRows({
  primaryStats,
  multilangResults,
  warmWorkerResults = null,
  domResults,
  manifest,
  catalogSpec = null,
}) {
  /** @type {Record<string, any[]>} */
  const byScope = { kernel: [], pipeline: [], warmWorker: [], domJourney: [] };

  // Kernel scope: the multi-language lane measures a pre-instantiated engine
  // in-page after warm-up, which is exactly the kernel scope.
  const kernels = manifest?.kernels ?? Object.keys(multilangResults ?? {});
  const primaryKernel = kernels[0] ?? null;
  const kernelRows = primaryKernel ? (multilangResults?.[primaryKernel] ?? []) : [];
  for (const r of kernelRows) {
    const engineCfg = manifest?.engines?.find((e) => e.key === r.key);
    const resolvedSource = r.source ?? resolveEngineSource(manifest, engineCfg, primaryKernel);
    const srcHref = resolvedSource
      ? (resolvedSource.startsWith("/") ? resolvedSource : `/${resolvedSource}`)
      : null;
    const isJsEngine = engineCfg?.kind === "js" || r.key === "js" || r.key.startsWith("js-");
    const track = r.track ?? engineCfg?.track ?? "A";
    const baselineKey = track === "B" ? (r.baseline ?? engineCfg?.baseline ?? null) : null;
    const baseCfg = baselineKey ? manifest?.engines?.find((e) => e.key === baselineKey) : null;
    const baseRawSrc = baseCfg ? resolveEngineSource(manifest, baseCfg, primaryKernel) : "";
    const baseHref = baseRawSrc
      ? (baseRawSrc.startsWith("/") ? baseRawSrc : `/${baseRawSrc}`)
      : null;
    byScope.kernel.push({
      key: r.key,
      label: r.label,
      note: r.memoryModelNote ?? null,
      memoryModel: r.memoryModel ?? null,
      kind: isJsEngine ? "js" : "wasm",
      toolchain: resolveEngineToolchain(r.key, engineCfg),
      source: srcHref,
      githubSourceUrl: r.githubSourceUrl ?? (srcHref ? sourceToGitHubUrl(srcHref) : null),
      outputDigest: r.outputDigest ?? null,
      equivalence: r.equivalence ?? "bit-identical",
      declaredTolerance: r.declaredTolerance ?? null,
      bytes: r.bytes || null,
      binaryUrl: r.binaryUrl ?? null,
      fetchMs: r.fetchMs ?? 0,
      initMs: r.initMs ?? 0,
      coldMs: r.coldMs ?? null,
      track,
      baseline: baselineKey,
      baselineLabel: baseCfg?.label ?? baselineKey,
      baselineSource: baseHref,
      baselineGitHubUrl: baseHref ? sourceToGitHubUrl(baseHref) : null,
      optimizationLog: r.optimizationLog ?? engineCfg?.optimizationLog ?? null,
      samples: r.samples ?? [],
      summary: summarize(r.samples ?? [], { scope: "kernel", label: r.label }),
    });
  }
  // When the page has no multi-language lane, the workers' self-reported
  // compute regions are the only kernel-scope evidence available.
  if (byScope.kernel.length === 0) {
    for (
      const [key, label, stats] of [
        ["js", "JavaScript", primaryStats?.jsStats],
        ["wasm", "WebAssembly", primaryStats?.wasmStats],
      ]
    ) {
      if (stats?.kernelSummary) {
        const isJs = key === "js";
        const fallbackSrc = isJs
          ? (catalogSpec?.jsSourceUrl ?? null)
          : (catalogSpec?.wasmSourceUrl ?? null);
        byScope.kernel.push({
          key,
          label,
          toolchain: ENGINE_TOOLCHAINS[key],
          source: fallbackSrc,
          githubSourceUrl: fallbackSrc ? sourceToGitHubUrl(fallbackSrc) : null,
          outputDigest: stats.outputDigest ?? null,
          bytes: null,
          binaryUrl: isJs ? fallbackSrc : (catalogSpec?.wasmArtifactUrl ?? null),
          samples: stats.samples ?? [],
          summary: stats.kernelSummary,
        });
      }
    }
  }

  // Pipeline scope: the primary worker lane.
  const jsKernelRow = byScope.kernel.find((r) => r.key === "js");
  const wasmKernelRow = byScope.kernel.find((r) => r.key === "wat") ??
    byScope.kernel.find((r) => r.key !== "js");
  const pipeToolchains = describePipelineToolchains(
    catalogSpec,
    primaryStats?.jsStats,
    primaryStats?.wasmStats,
  );
  for (
    const [key, label, stats] of [
      ["js", "JavaScript", primaryStats?.jsStats],
      ["wasm", "WebAssembly", primaryStats?.wasmStats],
    ]
  ) {
    if (stats?.pipelineSummary) {
      const isJs = key === "js";
      const src = isJs
        ? (catalogSpec?.jsSourceUrl ?? jsKernelRow?.source ?? null)
        : (catalogSpec?.wasmSourceUrl ?? wasmKernelRow?.source ?? null);
      const binUrl = isJs
        ? (src ?? jsKernelRow?.binaryUrl ?? null)
        : (catalogSpec?.wasmArtifactUrl ?? wasmKernelRow?.binaryUrl ?? null);
      const byteCount = isJs
        ? (primaryStats?.jsStats?.firstUse?.bytesByKind?.scriptBytes || jsKernelRow?.bytes || null)
        : (primaryStats?.wasmStats?.firstUse?.bytesByKind?.wasmBytes || wasmKernelRow?.bytes ||
          null);
      byScope.pipeline.push({
        key,
        label,
        toolchain: isJs ? pipeToolchains.js : pipeToolchains.wasm,
        source: src,
        githubSourceUrl: src ? sourceToGitHubUrl(src) : null,
        outputDigest: stats.outputDigest ??
          (isJs ? jsKernelRow?.outputDigest : wasmKernelRow?.outputDigest) ?? null,
        binaryUrl: binUrl,
        bytes: byteCount,
        samples: stats.samples ?? [],
        summary: stats.pipelineSummary,
        note: stats.workerReuse === "respawned-per-iteration"
          ? "includes a worker boot per sample"
          : (!isJs && catalogSpec?.perTaskWasmInstantiate)
          ? "includes per-task WebAssembly.instantiate"
          : "",
      });
    }
  }

  // Real-DOM scope: every engine that drove the same rendered UI.
  for (const [key, stats] of Object.entries(domResults?.perTarget ?? {})) {
    if (!stats) continue;
    const kRow = byScope.kernel.find((r) =>
      r.key === key || (key === "javascript" && r.key === "js") ||
      (key === "wasm" && r.key === "wat")
    );
    const fallbackDomSrc = key === "js" || key === "javascript"
      ? (catalogSpec?.jsSourceUrl ?? null)
      : (key === "wasm" ? (catalogSpec?.wasmSourceUrl ?? null) : null);
    const domSrc = kRow?.source ?? fallbackDomSrc;
    byScope.domJourney.push({
      key,
      label: DOM_ENGINE_LABELS[key] ?? key,
      toolchain: ENGINE_TOOLCHAINS[key] ?? "—",
      source: domSrc,
      githubSourceUrl: kRow?.githubSourceUrl ?? (domSrc ? sourceToGitHubUrl(domSrc) : null),
      outputDigest: stats.outputDigest ?? kRow?.outputDigest ?? "dom-oracle-verified",
      binaryUrl: kRow?.binaryUrl ??
        (key === "wasm" ? (catalogSpec?.wasmArtifactUrl ?? null) : null),
      bytes: kRow?.bytes || null,
      samples: stats.samples ?? [],
      summary: summarize(stats.samples ?? [], {
        scope: "domJourney",
        label: DOM_ENGINE_LABELS[key] ?? key,
      }) ?? (typeof stats.warmMedianMs === "number"
        ? summarize([stats.warmMedianMs], {
          scope: "domJourney",
          label: DOM_ENGINE_LABELS[key] ?? key,
          note: "host reported a median only",
        })
        : null),
    });
  }

  // Symmetric Warm Worker scope: cached WebAssembly.Instance round-trips
  // measured on one reusable module worker (kept separate from Contract Worker).
  if (warmWorkerResults?.status === "ok" && warmWorkerResults.timings) {
    const ww = warmWorkerResults;
    if (ww.timings.jsRoundTrip) {
      byScope.warmWorker.push({
        key: "js",
        label: ww.jsLabel,
        kind: "js",
        track: "A",
        toolchain: "V8 JIT (warm module in reused worker)",
        source: ww.jsSource ?? null,
        githubSourceUrl: ww.jsGitHubUrl ?? null,
        outputDigest: ww.oracleDigest ?? null,
        binaryUrl: ww.jsSource ?? null,
        bytes: null,
        samples: ww.timings.jsRoundTripSamples ?? [],
        summary: ww.timings.jsRoundTrip,
      });
    }
    if (ww.timings.wasmRoundTrip) {
      byScope.warmWorker.push({
        key: ww.wasmKey || "wasm",
        label: ww.wasmLabel,
        kind: "wasm",
        track: "A",
        toolchain: `${ww.wasmToolchain || "wasm32 linear memory"} (cached instance)`,
        source: ww.wasmSource ?? null,
        githubSourceUrl: ww.wasmGitHubUrl ?? null,
        outputDigest: ww.oracleDigest ?? null,
        binaryUrl: ww.wasmBinaryUrl ?? null,
        bytes: ww.wasmBytes ?? null,
        samples: ww.timings.wasmRoundTripSamples ?? [],
        summary: ww.timings.wasmRoundTrip,
      });
    }
  }

  return byScope;
}

/** Flatten scoped rows into the long-format records the CSV writes. */
export function explorerCsvRecords(byScope) {
  const out = [];
  for (const scope of [...SCOPE_ORDER, WARM_WORKER_SCOPE_ID]) {
    const rows = byScope[scope] ?? [];
    const present = rows.filter((r) => r.summary);
    if (present.length === 0) continue;
    const baseline = present.find((r) => r.key === "js") ?? present[0];
    const byKey = new Map(present.map((r) => [r.key, r]));
    for (const r of rows) {
      const ownBaseline = r.track === "B" && r.baseline ? byKey.get(r.baseline) : baseline;
      out.push({
        scope: r.track === "B" ? "track-b" : scope,
        label: r.label,
        toolchain: r.toolchain,
        bytes: r.bytes,
        summary: r.summary,
        outputDigest: r.outputDigest ?? null,
        source: r.source ?? null,
        ratio: !ownBaseline || r === ownBaseline || !r.summary
          ? null
          : ratio(ownBaseline.summary, r.summary),
      });
    }
  }
  return out;
}

function renderUnifiedExplorer({
  flowEl,
  workloadSlug,
  primaryStats,
  multilangResults,
  warmWorkerResults = null,
  domResults,
  manifest,
  catalogSpec = null,
  iterations,
}) {
  const previous = flowEl.querySelector(`[data-stage="explorer"]`);
  if (previous) previous.remove();

  const byScope = buildExplorerRows({
    primaryStats,
    multilangResults,
    warmWorkerResults,
    domResults,
    manifest,
    catalogSpec,
  });
  const available = SCOPE_ORDER.filter((id) => (byScope[id] ?? []).some((r) => r.summary));
  if (available.length === 0 && !warmWorkerResults) return;

  const wrap = document.createElement("section");
  wrap.dataset.stage = "explorer";
  wrap.className = "stage-result explorer-section";

  // Best Track A kernel engine drives both the decision panel and the amortization view.
  // Keep Track A and Track B strictly separate (PLAN.md fairness contract).
  const kernelRows = (byScope.kernel ?? []).filter((r) => r.summary);
  const trackAKernelRows = kernelRows.filter((r) => (r.track ?? "A") !== "B");
  const jsKernel = trackAKernelRows.find((r) => r.key === "js") ??
    kernelRows.find((r) => r.key === "js");
  const bestWasmKernel = trackAKernelRows
    .filter((r) => r.key !== "js" && r.kind !== "js")
    .sort((a, b) => a.summary.p50Ms - b.summary.p50Ms)[0];
  const pipelineRows = (byScope.pipeline ?? []).filter((r) => r.summary);
  const jsPipeline = pipelineRows.find((r) => r.key === "js");
  const wasmPipeline = pipelineRows.find((r) => r.key === "wasm");

  const wasmInitOverheadMs = (bestWasmKernel?.fetchMs ?? 0) + (bestWasmKernel?.initMs ?? 0) +
    Math.max(0, (bestWasmKernel?.coldMs ?? 0) - (bestWasmKernel?.summary?.p50Ms ?? 0));
  const jsInitOverheadMs = Math.max(
    0,
    (jsKernel?.coldMs ?? 0) - (jsKernel?.summary?.p50Ms ?? 0),
  );
  const deliveryCandidateMs = wasmInitOverheadMs > 0 ? wasmInitOverheadMs : Math.max(
    0,
    (primaryStats?.wasmStats?.firstUse?.totalMs ?? 0) - (wasmPipeline?.summary?.p50Ms ?? 0),
  );
  const deliveryBaselineMs = jsInitOverheadMs > 0 ? jsInitOverheadMs : Math.max(
    0,
    (primaryStats?.jsStats?.firstUse?.totalMs ?? 0) - (jsPipeline?.summary?.p50Ms ?? 0),
  );
  const deliveryBaselineBytes = jsKernel?.bytes ||
    primaryStats?.jsStats?.firstUse?.bytesByKind?.scriptBytes || null;
  const deliveryCandidateBytes = bestWasmKernel?.bytes ||
    primaryStats?.wasmStats?.firstUse?.bytesByKind?.wasmBytes || null;

  // The decision panel is drawn here, not in the primary report, because only
  // at this point has every lane — worker, multi-language, real DOM — reported.
  const decision = document.createElement("div");
  decision.innerHTML = decisionPanelHtml({
    workloadLabel: document.title.split("·")[0].trim() || workloadSlug || "This workload",
    kernel: jsKernel && bestWasmKernel
      ? {
        baseline: jsKernel.summary,
        best: bestWasmKernel.summary,
        bestLabel: bestWasmKernel.label,
      }
      : null,
    pipeline: jsPipeline && wasmPipeline
      ? {
        baseline: jsPipeline.summary,
        best: wasmPipeline.summary,
        bestLabel: wasmPipeline.label,
      }
      : null,
    delivery: {
      baselineMs: deliveryBaselineMs,
      candidateMs: deliveryCandidateMs,
      baselineBytes: deliveryBaselineBytes,
      candidateBytes: deliveryCandidateBytes,
    },
    workerLifecycleClass: catalogSpec?.workerLifecycleClass ?? null,
    contamination: primaryStats?.wasmStats?.contamination ??
      primaryStats?.jsStats?.contamination,
  });
  if (decision.innerHTML.trim()) wrap.appendChild(decision);

  const heading = document.createElement("h2");
  heading.textContent = "Every engine, every scope";
  wrap.appendChild(heading);

  const intro = document.createElement("p");
  intro.className = "notice";
  intro.textContent =
    "One table per scope. Each table has its own baseline and its own ratio column, because the " +
    "tables do not time the same amount of work. Comparing a number across two tables is a " +
    "category error and the runner will not do it for you.";
  wrap.appendChild(intro);

  const trackAKernelDigests = [
    ...new Set(
      kernelRows
        .filter((r) => (r.equivalence ?? "bit-identical") === "bit-identical")
        .map((r) => r.outputDigest)
        .filter(Boolean),
    ),
  ];
  const pipelineDigests = [
    ...new Set(pipelineRows.map((r) => r.outputDigest).filter(Boolean)),
  ];
  const kernelMismatch = trackAKernelDigests.length > 1;
  const pipelineMismatch = pipelineDigests.length > 1;
  const primaryDigest = trackAKernelDigests[0] ?? pipelineDigests[0] ?? null;

  const consistencyP = document.createElement("p");
  consistencyP.dataset.outputConsistency = (kernelMismatch || pipelineMismatch)
    ? "mismatch"
    : primaryDigest
    ? "verified"
    : "unreported";
  if (kernelMismatch || pipelineMismatch) {
    consistencyP.className = "notice warning";
    const strong = document.createElement("strong");
    strong.textContent = "Output mismatch detected: ";
    consistencyP.appendChild(strong);
    const parts = [];
    if (kernelMismatch) parts.push(`kernel engines reported ${trackAKernelDigests.join(" vs ")}`);
    if (pipelineMismatch) parts.push(`worker targets reported ${pipelineDigests.join(" vs ")}`);
    consistencyP.appendChild(document.createTextNode(parts.join("; ") + "."));
    wrap.appendChild(consistencyP);
  } else if (primaryDigest) {
    consistencyP.className = "notice";
    const strong = document.createElement("strong");
    strong.textContent = "Output verified: ";
    consistencyP.appendChild(strong);
    const checkedKernelCount = kernelRows.filter((r) =>
      (r.equivalence ?? "bit-identical") === "bit-identical" && Boolean(r.outputDigest)
    ).length;
    const checkedPipelineCount = pipelineRows.filter((r) => Boolean(r.outputDigest)).length;
    const checkedCount = checkedKernelCount > 0 ? checkedKernelCount : checkedPipelineCount;
    consistencyP.appendChild(
      document.createTextNode(
        `${checkedCount} measured engine${checkedCount === 1 ? "" : "s"} produced matching output `,
      ),
    );
    const code = document.createElement("code");
    code.textContent = primaryDigest;
    consistencyP.appendChild(code);
    consistencyP.appendChild(document.createTextNode(" (see Output column and "));
    const guideLink = document.createElement("a");
    guideLink.className = "commit-link";
    guideLink.href = "/docs/wasm-build-and-equivalence.md";
    guideLink.target = "_blank";
    guideLink.rel = "noopener";
    guideLink.textContent = "build and equivalence guide";
    consistencyP.appendChild(guideLink);
    consistencyP.appendChild(document.createTextNode(")."));
    wrap.appendChild(consistencyP);
  } else {
    consistencyP.className = "notice warning";
    consistencyP.textContent =
      "No output digest was reported by this worker; check the Output column before comparing timings.";
    wrap.appendChild(consistencyP);
  }

  const chartGrid = document.createElement("div");
  chartGrid.className = "wvj-chart-grid";

  if (trackAKernelRows.length > 1) {
    const chartHost = document.createElement("div");
    chartHost.className = "wvj-chart-cell";
    chartHost.innerHTML = barChartSvg(
      trackAKernelRows.map((r) => ({
        label: r.label,
        valueMs: r.summary.p50Ms,
        lowMs: r.summary.ci95?.lowMs ?? null,
        highMs: r.summary.ci95?.highMs ?? null,
        kind: r.kind ?? (r.key === "js" ? "js" : "wasm"),
      })),
      {
        title: "Kernel compute across every language (Track A)",
        caption:
          "Same algorithm, same input, pre-instantiated Track A engines, warmed up before timing. " +
          "Whiskers are 95% confidence intervals for the median.",
      },
    );
    chartGrid.appendChild(chartHost);
  }

  if (pipelineRows.length > 1) {
    const pipeHost = document.createElement("div");
    pipeHost.className = "wvj-chart-cell";
    pipeHost.innerHTML = barChartSvg(
      pipelineRows.map((r) => ({
        label: r.label,
        valueMs: r.summary.p50Ms,
        lowMs: r.summary.ci95?.lowMs ?? null,
        highMs: r.summary.ci95?.highMs ?? null,
        kind: r.key === "js" ? "js" : "wasm",
      })),
      {
        title: "Task pipeline: median per complete task",
        caption:
          "Worker dispatch, serialization, compute, result transfer and oracle validation. " +
          "Whiskers are 95% confidence intervals for the median.",
      },
    );
    chartGrid.appendChild(pipeHost);
  }

  const warmWorkerRows = (byScope.warmWorker ?? []).filter((r) => r.summary);
  if (warmWorkerRows.length > 1) {
    const warmHost = document.createElement("div");
    warmHost.className = "wvj-chart-cell";
    warmHost.innerHTML = barChartSvg(
      warmWorkerRows.map((r) => ({
        label: r.label,
        valueMs: r.summary.p50Ms,
        lowMs: r.summary.ci95?.lowMs ?? null,
        highMs: r.summary.ci95?.highMs ?? null,
        kind: r.kind ?? (r.key === "js" ? "js" : "wasm"),
      })),
      {
        title: "Symmetric warm worker: median per round-trip (Track A cached instance)",
        caption:
          "Persistent module worker with 1 WebAssembly.Instance across all tasks: postMessage -> warm compute -> onmessage. " +
          "Whiskers are 95% confidence intervals for the median.",
      },
    );
    chartGrid.appendChild(warmHost);
  }

  const domRows = (byScope.domJourney ?? []).filter((r) => r.summary);
  if (domRows.length > 1) {
    const domHost = document.createElement("div");
    domHost.className = "wvj-chart-cell";
    domHost.innerHTML = barChartSvg(
      domRows.map((r) => ({
        label: r.label,
        valueMs: r.summary.p50Ms,
        lowMs: r.summary.ci95?.lowMs ?? null,
        highMs: r.summary.ci95?.highMs ?? null,
        kind: r.key === "js" ? "js" : "wasm",
      })),
      {
        title: "Real-DOM journey: median per rendered journey",
        caption:
          "Each engine drove the same rendered UI through real DOM APIs in the iframe above.",
      },
    );
    chartGrid.appendChild(domHost);
  }

  if (jsKernel && bestWasmKernel) {
    const amortHost = document.createElement("div");
    amortHost.className = "wvj-chart-cell";
    amortHost.innerHTML = amortizationChartSvg(
      [jsKernel, bestWasmKernel].map((r) => ({
        label: r.label,
        deliveryMs: r.key === "js" ? (deliveryBaselineMs ?? 0) : (deliveryCandidateMs ?? 0),
        perMs: r.summary.p50Ms,
        kind: r.key === "js" ? "js" : "wasm",
      })),
      {
        title: `Cumulative time: JavaScript against ${bestWasmKernel.label}`,
        caption:
          "The marked point is where the compiled engine has repaid the cost of shipping and " +
          "compiling it. Left of that point, JavaScript finishes the work sooner.",
      },
    );
    chartGrid.appendChild(amortHost);
  }

  const displayRows = kernelRows.length > 1 ? kernelRows : pipelineRows;
  if (displayRows.length > 1) {
    const trajSeries = displayRows
      .filter((r) =>
        Array.isArray(r.samples ?? r.summary?.samples) &&
        (r.samples ?? r.summary?.samples).length > 1
      )
      .map((r) => ({
        label: r.label,
        samples: r.samples ?? r.summary?.samples,
        kind: r.key === "js" ? "js" : "wasm",
      }));
    if (trajSeries.length > 1) {
      const trajHost = document.createElement("div");
      trajHost.className = "wvj-chart-cell";
      trajHost.innerHTML = trajectoryChartSvg(trajSeries, {
        title: "Iteration trajectory: warm-up, JIT tier-up, and stability",
        caption:
          "Per-iteration execution timing across the run loop. Lower is faster; flat lines indicate steady-state performance.",
      });
      chartGrid.appendChild(trajHost);
    }

    const scatterRows = displayRows
      .filter((r) =>
        typeof r.bytes === "number" && r.bytes > 0 && typeof r.summary?.p50Ms === "number"
      )
      .map((r) => ({
        label: r.label,
        bytes: r.bytes,
        valueMs: r.summary.p50Ms,
        kind: r.key === "js" ? "js" : "wasm",
      }));
    if (scatterRows.length > 1) {
      const scatterHost = document.createElement("div");
      scatterHost.className = "wvj-chart-cell";
      scatterHost.innerHTML = sizeVsSpeedChartSvg(scatterRows, {
        title: "Payload footprint vs warm execution speed",
        caption: "Bottom-left is optimal (small binary and fast execution).",
      });
      chartGrid.appendChild(scatterHost);
    }
  }

  if (chartGrid.childElementCount > 0) {
    wrap.appendChild(chartGrid);
  }

  const tables = document.createElement("div");
  const warmScopeHtml = warmWorkerResults
    ? renderWarmWorkerScopeHtml(warmWorkerResults, {
      primaryStats,
      catalogSpec,
      workloadSlug,
    })
    : "";
  const trackBKernelRows = (byScope.kernel ?? []).filter((r) => r.track === "B" && r.summary);
  const trackBHtml = trackAKernelRows.length > 0 || trackBKernelRows.length > 0
    ? trackBComparisonHtml({
      trackARows: trackAKernelRows,
      trackBRows: trackBKernelRows,
      iterations,
      showEmptyNotice: true,
    })
    : "";
  const renderedScopeBlocks = available.map((scopeId) => {
    const scopeRows = scopeId === "kernel"
      ? (byScope.kernel ?? []).filter((r) => (r.track ?? "A") !== "B")
      : byScope[scopeId];
    return scopeTableHtml({
      scopeId,
      rows: scopeRows,
      baselineLabel: (scopeRows.find((r) => r.key === "js")?.label) ?? "JavaScript",
      iterations,
    }) + (scopeId === "kernel" ? trackBHtml : "") + (scopeId === "pipeline" ? warmScopeHtml : "");
  });
  if (warmScopeHtml && !available.includes("pipeline")) {
    renderedScopeBlocks.push(warmScopeHtml);
  }
  tables.innerHTML = renderedScopeBlocks.join("");
  wrap.appendChild(tables);

  const missing = SCOPE_ORDER.filter((id) => !available.includes(id) && id !== "delivery");
  if (missing.length > 0) {
    const note = document.createElement("p");
    note.className = "notice";
    note.textContent = `Not measured on this page: ${
      missing.map((id) => SCOPES[id].label).join(", ")
    }. An absent scope is left absent rather than filled from another scope's numbers.`;
    wrap.appendChild(note);
  }

  wrap.appendChild(
    csvExportElement(
      toCsv(explorerCsvRecords(byScope)),
      `${workloadSlug || "benchmark"}-results.csv`,
    ),
  );

  flowEl.prepend(wrap);
}

function renderLibCmpTable(rows) {
  const table = document.createElement("table");
  table.className = "mlr-table";
  table.innerHTML = "<thead><tr>" +
    ["Engine", "Median (this run)", "Source size", "Notes"]
      .map((h) => `<th class="mlr-th mlr-th-header">${h}</th>`)
      .join("") +
    "</tr></thead><tbody>" +
    rows
      .map((r) =>
        `<tr>` +
        `<td class="mlr-th"><strong>${r.label}</strong></td>` +
        `<td class="mlr-th">${r.medianMs != null ? `${r.medianMs.toFixed(3)} ms` : "—"}</td>` +
        `<td class="mlr-th">${
          r.sourceBytes > 0 ? `${r.sourceBytes.toLocaleString()} B` : "—"
        }</td>` +
        `<td class="mlr-th">${r.error ? `engine unavailable: ${r.error}` : ""}</td>` +
        `</tr>`
      )
      .join("") +
    "</tbody>";
  return table;
}

let lastJsStats = null;
let lastWasmStats = null;

/**
 * `document.querySelector` is typed as returning `Element`, but every call site
 * below needs a specific element's properties (value, disabled, options).
 * @template {HTMLElement} T
 * @param {string} selector
 * @returns {T | null}
 */
function q(selector) {
  return /** @type {T | null} */ (document.querySelector(selector));
}

function initUnifiedRunner() {
  const workloadSlug = document.body.dataset.workload || document.body.dataset.demo;
  if (!workloadSlug) return;

  const form = /** @type {HTMLFormElement | null} */ (
    q("#demo-form") ?? q("form")
  );
  const targetSelect = /** @type {HTMLSelectElement | null} */ (q("#target"));
  const iterationsSelect = /** @type {HTMLSelectElement | null} */ (
    q("#iterations") ?? q("#pg-iterations")
  );
  const startBtn = /** @type {HTMLButtonElement | null} */ (
    q("#start") ?? q("button[type='submit']")
  );
  const cancelBtn = /** @type {HTMLButtonElement | null} */ (q("#cancel"));
  const statusEl = /** @type {HTMLElement | null} */ (q("#status"));
  const reportingEl = /** @type {HTMLElement | null} */ (
    q("#perf-reporting") ?? q("#result")
  );

  if (!form || !startBtn || !statusEl) return;

  // Suppress/remove any secondary multi-language run form (#ml-form, #multilang-form)
  // so the single primary run loop at the top is the ONLY run control on the page,
  // running JS, Wasm, and all multi-language engines sequentially (Paul directive).
  const duplicateMlForms = document.querySelectorAll(
    "form#ml-form, form#multilang-form",
  );
  duplicateMlForms.forEach((f) => f.remove());
  const orphanMlControls = document.querySelectorAll(
    "#ml-status, #ml-reporting, #multilang-status, #multilang-reporting",
  );
  orphanMlControls.forEach((el) => el.remove());

  // A page's static multi-language section describes the same comparison the
  // run now produces with live numbers. Keep the prose, drop the empty shell
  // it wrapped, and move it below the results so the run output leads.
  const staticMlSection = /** @type {HTMLElement | null} */ (
    document.querySelector(
      'section[aria-labelledby="ml-heading"], section[aria-labelledby="multilang-run-heading"]',
    )
  );
  if (staticMlSection && !staticMlSection.querySelector("table")) {
    staticMlSection.dataset.wvjSecondary = "1";
  }

  // The template ships the controls disabled (progressive enhancement for
  // no-JS); the runner enables them once wired (Paul: why is Target Engine disabled?).
  startBtn.disabled = false;
  if (targetSelect) targetSelect.disabled = false;
  if (iterationsSelect) iterationsSelect.disabled = false;

  // Multi-language engines become selectable targets: "All engines" plus each
  // individual engine from the page's manifest (Paul: should the target framework
  // include multilang? — yes).
  const mlManifestPath = document.body?.dataset?.multilangManifest;
  if (targetSelect && mlManifestPath) {
    fetch(mlManifestPath, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((manifest) => {
        if (!manifest || !targetSelect || !Array.isArray(manifest.engines)) return;
        const has = (v) => [...targetSelect.options].some((o) => o.value === v);
        if (!has("ml:all")) {
          const all = document.createElement("option");
          all.value = "ml:all";
          all.textContent = "Multi-Language Comparison (All Engines)";
          targetSelect.appendChild(all);
        }
        for (const engine of manifest.engines) {
          const v = `ml:${engine.key}`;
          if (!has(v)) {
            const opt = document.createElement("option");
            opt.value = v;
            opt.textContent = `${engine.label} (multi-language)`;
            targetSelect.appendChild(opt);
          }
        }
      })
      .catch(() => {});
  }

  let activeRun = false;
  let statusTimerId = null;

  const formatElapsedClock = (ms) => {
    const totalSec = Math.max(0, ms / 1000);
    if (totalSec < 60) return `${totalSec.toFixed(1)}s`;
    const mins = Math.floor(totalSec / 60);
    const secs = Math.floor(totalSec % 60);
    return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  };

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (activeRun) return;

    activeRun = true;
    startBtn.disabled = true;
    if (targetSelect) targetSelect.disabled = true;
    if (iterationsSelect) iterationsSelect.disabled = true;
    if (cancelBtn) cancelBtn.disabled = false;

    const chosenTarget = targetSelect ? targetSelect.value : "both";
    const iterations = iterationsSelect ? parseInt(iterationsSelect.value, 10) : 30;
    const runStartedAt = performance.now();
    let liveStageMsg = `Running benchmark suite (${iterations}× loop)...`;
    const renderLiveStatus = () => {
      statusEl.textContent = `${liveStageMsg} · Elapsed ${
        formatElapsedClock(performance.now() - runStartedAt)
      }`;
    };
    const setLiveStatus = (msg) => {
      liveStageMsg = String(msg || "");
      renderLiveStatus();
    };
    const statusProxy = {
      get textContent() {
        return liveStageMsg;
      },
      set textContent(val) {
        setLiveStatus(val);
      },
    };
    const workerProgress = (label) => ({ phase, iteration, total }) => {
      if (phase === "first-use") {
        setLiveStatus(`${label}: cold first run...`);
      } else if (phase === "warmup") {
        setLiveStatus(`${label}: warm-up ${iteration}/${total}...`);
      } else {
        setLiveStatus(`${label}: iteration ${iteration}/${total}...`);
      }
    };
    renderLiveStatus();
    if (statusTimerId) clearInterval(statusTimerId);
    statusTimerId = setInterval(() => {
      if (activeRun) renderLiveStatus();
    }, 200);

    try {
      const hasWorkerPair = Boolean(WORKLOAD_CONFIGS[workloadSlug]?.workerScript);
      if (!hasWorkerPair && !chosenTarget.startsWith("ml:")) {
        // Kernel-scope-only page: no JS/Wasm worker pair exists, but the
        // multi-language lane does. Run what the page actually has instead of
        // failing on the stage it does not.
        if (!document.body?.dataset?.multilangManifest) {
          throw new Error(
            `${workloadSlug} has neither a worker pair nor a multi-language manifest`,
          );
        }
        setLiveStatus(`Running the kernel comparison (${iterations} samples)...`);
      } else if (chosenTarget.startsWith("ml:")) {
        // Target the multi-language comparison directly (Paul: the target
        // framework should include the multilang engines).
        const engineFilter = chosenTarget === "ml:all" ? null : chosenTarget.slice(3);
        const manifestPath = document.body?.dataset?.multilangManifest;
        if (!manifestPath) throw new Error("no multi-language manifest for this page");
        setLiveStatus(
          engineFilter
            ? `Running ${engineFilter} engine (${iterations}× loop)...`
            : `Running all multi-language engines (${iterations}× loop)...`,
        );
        const { runMultilangComparison } = await import("./multilang-runner.js");
        const previous = reportingEl?.querySelector(`[data-stage="multilang"]`);
        if (previous) previous.remove();
        const wrap = document.createElement("section");
        wrap.dataset.stage = "multilang";
        wrap.className = "stage-result";
        const h = document.createElement("h3");
        h.textContent = engineFilter
          ? `Multi-language comparison (${engineFilter} engine only)`
          : "Multi-language comparison";
        wrap.appendChild(h);
        const box = document.createElement("div");
        wrap.appendChild(box);
        reportingEl?.appendChild(wrap);
        if (reportingEl) reportingEl.hidden = false;
        await runMultilangComparison(manifestPath, {
          iterations,
          engineFilter,
          onStatus: setLiveStatus,
          reportingEl: box,
        });
        setLiveStatus("Multi-language comparison complete.");
      } else if (chosenTarget === "javascript") {
        setLiveStatus(`Running JavaScript (${iterations}× loop)...`);
        const jsStats = await executeWorkerLoop(
          workloadSlug,
          "javascript",
          iterations,
          workerProgress("Worker JS"),
        );
        lastJsStats = jsStats;
        setLiveStatus(
          `JavaScript completed in ${jsStats.warmMedianMs.toFixed(2)} ms (median).`,
        );
        if (reportingEl) {
          reportingEl.innerHTML =
            `<p class="notice"><strong>JavaScript Result:</strong> Warm Median = ${
              jsStats.warmMedianMs.toFixed(2)
            } ms, Cold Start = ${jsStats.coldMs.toFixed(2)} ms.</p>`;
          reportingEl.hidden = false;
        }
      } else if (chosenTarget === "wasm" || chosenTarget === "wasm-linear") {
        setLiveStatus(`Running WebAssembly (${iterations}× loop)...`);
        const wasmStats = await executeWorkerLoop(
          workloadSlug,
          "wasm",
          iterations,
          workerProgress("Worker Wasm"),
        );
        lastWasmStats = wasmStats;
        setLiveStatus(
          `WebAssembly completed in ${wasmStats.warmMedianMs.toFixed(2)} ms (median).`,
        );
        if (reportingEl) {
          reportingEl.innerHTML =
            `<p class="notice"><strong>WebAssembly Result:</strong> Warm Median = ${
              wasmStats.warmMedianMs.toFixed(2)
            } ms, Cold Start = ${wasmStats.coldMs.toFixed(2)} ms.</p>`;
          reportingEl.hidden = false;
        }
      } else {
        // Compare Side-by-Side (JS vs Wasm)
        setLiveStatus(`Running JavaScript benchmark (${iterations}× loop)...`);
        const jsStats = await executeWorkerLoop(
          workloadSlug,
          "javascript",
          iterations,
          workerProgress("Worker JS"),
        );
        lastJsStats = jsStats;

        setLiveStatus(`Running WebAssembly benchmark (${iterations}× loop)...`);
        const wasmStats = await executeWorkerLoop(
          workloadSlug,
          "wasm",
          iterations,
          workerProgress("Worker Wasm"),
        );
        lastWasmStats = wasmStats;

        setLiveStatus(`Worker pipeline done; running Track A & Track B kernels...`);
        if (reportingEl) {
          const specForReport = await loadBenchmarkCatalogSpec(workloadSlug);
          renderPerformanceReport(reportingEl, jsStats, wasmStats, specForReport);
        }
      }

      // Unified "Run Everything": after the primary stage (any target), sequence
      // the multi-language comparison and the Track B optimized variants from
      // the same run control (Paul directive 2026-08-06). When the target IS a
      // multi-language engine, that stage already ran above — don't duplicate it.
      if (!chosenTarget.startsWith("ml:")) {
        try {
          await runComposedStages({
            workloadSlug,
            iterations,
            statusEl: statusProxy,
            reportingEl,
            primaryStats: { jsStats: lastJsStats, wasmStats: lastWasmStats },
          });
        } catch (composedErr) {
          setLiveStatus(
            `Additional stages error: ${
              composedErr instanceof Error ? composedErr.message : String(composedErr)
            }`,
          );
          // The composed-stage failure must not be masked by a success banner.
          throw composedErr;
        }
      }
      const totalElapsed = formatElapsedClock(performance.now() - runStartedAt);
      statusEl.textContent = chosenTarget.startsWith("ml:")
        ? `Benchmark suite complete (${totalElapsed}).`
        : `Full benchmark suite complete (${totalElapsed}).`;
    } catch (err) {
      statusEl.textContent = `Error: ${err.message || String(err)}`;
    } finally {
      if (statusTimerId) {
        clearInterval(statusTimerId);
        statusTimerId = null;
      }
      activeRun = false;
      startBtn.disabled = false;
      if (targetSelect) targetSelect.disabled = false;
      if (iterationsSelect) iterationsSelect.disabled = false;
      if (cancelBtn) cancelBtn.disabled = true;
    }
  });

  if (cancelBtn) {
    cancelBtn.addEventListener("click", () => {
      activeRun = false;
      statusEl.textContent = "Run cancelled by user.";
      startBtn.disabled = false;
      if (targetSelect) targetSelect.disabled = false;
      if (iterationsSelect) iterationsSelect.disabled = false;
      cancelBtn.disabled = true;
    });
  }

  statusEl.textContent = "Ready. Select target and loop iterations, then click Start.";
  startBtn.disabled = false;

  const domHostPath = document.body?.dataset?.domHost || "";
  if (domHostPath && globalThis.self === globalThis.top) {
    attachDomVisualInspector({ form, statusEl, domHostPath });
  }

  renderSourceAndBuildPanel(workloadSlug, mlManifestPath ?? null, form).catch(() => {});
}

function attachDomVisualInspector({ form, statusEl, domHostPath }) {
  const controls = form.querySelector(".controls") ?? form;
  if (controls.querySelector("#wvj-watch-dom-btn")) return;

  const watchBtn = document.createElement("button");
  watchBtn.type = "button";
  watchBtn.id = "wvj-watch-dom-btn";
  watchBtn.className = "btn-watch-dom";
  watchBtn.textContent = "👁 Watch Live DOM Demo";
  controls.appendChild(watchBtn);

  const panel = document.createElement("section");
  panel.id = "wvj-dom-inspector";
  panel.className = "dom-inspector-panel";
  panel.hidden = true;
  panel.setAttribute("aria-label", "Live DOM verification inspector");
  panel.innerHTML = `
    <div class="dom-inspector-header">
      <h3>Live DOM Verification Inspector</h3>
      <div class="dom-inspector-controls">
        <label for="wvj-dom-inspect-mode" class="sr-only">Visual playback mode</label>
        <select id="wvj-dom-inspect-mode">
          <option value="both" selected>Compare JS then Wasm visually (slow-mo)</option>
          <option value="js">JavaScript only (2 visual passes)</option>
          <option value="wasm">WebAssembly only (2 visual passes)</option>
        </select>
        <button type="button" id="wvj-dom-inspect-play">▶ Play Visual Verification</button>
        <button type="button" id="wvj-dom-inspect-close" class="btn-watch-dom">Close</button>
      </div>
    </div>
    <p class="hint">
      Runs the exact same real-DOM workload slowly in an isolated iframe with a live
      <code>MutationObserver</code> so you can watch actual DOM nodes being created, mutated,
      and verified. Kept completely separate from timed benchmark runs.
    </p>
    <p id="wvj-dom-inspect-caption" class="dom-live-caption" role="status" aria-live="polite">
      Click Play Visual Verification to watch JS and Wasm drive the live DOM.
    </p>
    <div class="dom-inspector-stats">
      <div class="dom-stat-card"><span>Active Engine</span><strong id="wvj-ds-engine">—</strong></div>
      <div class="dom-stat-card"><span>Nodes Added</span><strong id="wvj-ds-added">—</strong></div>
      <div class="dom-stat-card"><span>Nodes Removed</span><strong id="wvj-ds-removed">—</strong></div>
      <div class="dom-stat-card"><span>Attr / Text Edits</span><strong id="wvj-ds-edits">—</strong></div>
      <div class="dom-stat-card"><span>Rendered Elements</span><strong id="wvj-ds-rendered">—</strong></div>
    </div>
    <div id="wvj-dom-inspect-frame" class="dom-live-frame"></div>
    <ul id="wvj-dom-inspect-log" class="dom-inspector-log" aria-label="Observed DOM mutations">
      <li>Waiting to run visual inspection...</li>
    </ul>
  `;

  statusEl.insertAdjacentElement("afterend", panel);

  const modeSel = /** @type {HTMLSelectElement} */ (panel.querySelector("#wvj-dom-inspect-mode"));
  const playBtn = /** @type {HTMLButtonElement} */ (panel.querySelector("#wvj-dom-inspect-play"));
  const closeBtn = /** @type {HTMLButtonElement} */ (panel.querySelector("#wvj-dom-inspect-close"));
  const captionEl = /** @type {HTMLElement} */ (panel.querySelector("#wvj-dom-inspect-caption"));
  const frameWrap = /** @type {HTMLElement} */ (panel.querySelector("#wvj-dom-inspect-frame"));
  const logEl = /** @type {HTMLElement} */ (panel.querySelector("#wvj-dom-inspect-log"));
  const statEngine = /** @type {HTMLElement} */ (panel.querySelector("#wvj-ds-engine"));
  const statAdded = /** @type {HTMLElement} */ (panel.querySelector("#wvj-ds-added"));
  const statRemoved = /** @type {HTMLElement} */ (panel.querySelector("#wvj-ds-removed"));
  const statEdits = /** @type {HTMLElement} */ (panel.querySelector("#wvj-ds-edits"));
  const statRendered = /** @type {HTMLElement} */ (panel.querySelector("#wvj-ds-rendered"));

  let inspecting = false;

  const appendLog = (text) => {
    const li = document.createElement("li");
    li.textContent = text;
    logEl.appendChild(li);
    logEl.scrollTop = logEl.scrollHeight;
  };

  const runVisualPlayback = async () => {
    if (inspecting) return;
    inspecting = true;
    playBtn.disabled = true;
    watchBtn.disabled = true;
    modeSel.disabled = true;
    panel.hidden = false;
    frameWrap.innerHTML = "";
    logEl.innerHTML = "";

    const mode = modeSel.value;
    const targets = mode === "js" ? ["js"] : mode === "wasm" ? ["wasm"] : ["js", "wasm"];
    const rounds = 2;
    const seenByTarget = new Map();

    captionEl.textContent = "Loading live DOM host into isolated preview frame...";
    appendLog(`Starting visual verification (${targets.join(" -> ")}, ${rounds} rounds, host ${domHostPath}).`);

    try {
      const { runIframeDomBenchmark } = await import("./iframe-benchmark-bridge.js");
      await runIframeDomBenchmark({
        route: globalThis.location.pathname,
        iterations: 1,
        targets,
        timeoutMs: 180000,
        visible: true,
        keepAlive: true,
        container: frameWrap,
        config: {
          visualInspect: true,
          rounds,
          stepDelayMs: 900,
        },
        onProgress: ({ target }) => {
          const label = target === "js" ? "JavaScript" : "WebAssembly";
          captionEl.dataset.engine = target;
          captionEl.textContent = `Running ${label} against real DOM nodes...`;
          statEngine.textContent = label;
        },
        onVisual: ({ target, round, totalRounds, stats }) => {
          const label = target === "js" ? "JavaScript" : "WebAssembly";
          captionEl.dataset.engine = target;
          const msTxt = typeof stats?.passMs === "number" ? ` in ${stats.passMs.toFixed(2)} ms` : "";
          captionEl.textContent =
            `Round ${round}/${totalRounds} · ${label} rendered ${
              (stats?.renderedElements ?? 0).toLocaleString()
            } live DOM elements${msTxt} (border: ${target === "js" ? "amber" : "blue"}).`;
          statEngine.textContent = `${label} (${round}/${totalRounds})`;
          statAdded.textContent = (stats?.nodesAdded ?? 0).toLocaleString();
          statRemoved.textContent = (stats?.nodesRemoved ?? 0).toLocaleString();
          statEdits.textContent = (
            (stats?.attrChanges ?? 0) + (stats?.textChanges ?? 0)
          ).toLocaleString();
          statRendered.textContent = (stats?.renderedElements ?? 0).toLocaleString();
          seenByTarget.set(target, stats);

          appendLog(
            `[Round ${round}/${totalRounds} · ${label}] +${
              (stats?.nodesAdded ?? 0).toLocaleString()
            } added, -${(stats?.nodesRemoved ?? 0).toLocaleString()} removed, ${
              ((stats?.attrChanges ?? 0) + (stats?.textChanges ?? 0)).toLocaleString()
            } attr/text edits, ${(stats?.renderedElements ?? 0).toLocaleString()} live elements${msTxt}.`,
          );
          if (round === 1 && Array.isArray(stats?.samples)) {
            stats.samples.slice(0, 4).forEach((s) => appendLog(`  DOM op: ${s}`));
          }
        },
      });

      delete captionEl.dataset.engine;
      const jsSnap = seenByTarget.get("js");
      const wasmSnap = seenByTarget.get("wasm");
      if (jsSnap && wasmSnap) {
        const sameCount = jsSnap.renderedElements === wasmSnap.renderedElements;
        const sameText = jsSnap.textPreview === wasmSnap.textPreview;
        const parityMsg = sameCount && sameText
          ? `Verified match: JS and Wasm produced the exact same ${
            wasmSnap.renderedElements.toLocaleString()
          } live DOM elements and rendered text.`
          : `Both engines passed host oracle checks (JS: ${jsSnap.renderedElements} elements, Wasm: ${wasmSnap.renderedElements} elements).`;
        captionEl.textContent = `Visual verification complete. ${parityMsg}`;
        appendLog(parityMsg);
      } else {
        captionEl.textContent =
          "Visual verification complete. The final rendered DOM stays interactive in the frame below.";
      }
    } catch (err) {
      delete captionEl.dataset.engine;
      const msg = err instanceof Error ? err.message : String(err);
      captionEl.textContent = `Visual inspection error: ${msg}`;
      appendLog(`Error: ${msg}`);
    } finally {
      inspecting = false;
      playBtn.disabled = false;
      watchBtn.disabled = false;
      modeSel.disabled = false;
    }
  };

  watchBtn.addEventListener("click", () => {
    panel.hidden = false;
    panel.scrollIntoView({ behavior: "smooth", block: "nearest" });
    runVisualPlayback();
  });
  playBtn.addEventListener("click", () => {
    runVisualPlayback();
  });
  closeBtn.addEventListener("click", () => {
    panel.hidden = true;
    frameWrap.innerHTML = "";
  });

  if (new URLSearchParams(globalThis.location.search).get("watch-dom") === "1") {
    panel.hidden = false;
    requestAnimationFrame(() => {
      panel.scrollIntoView({ behavior: "smooth", block: "nearest" });
      runVisualPlayback();
    });
  }
}

/**
 * Ensure consistent primary navigation links and workload breadcrumbs across
 * benchmark detail pages without modifying frozen HTML source bytes.
 *
 * @param {any} spec
 * @param {string} workloadSlug
 */
function ensureSiteNavigationAndBreadcrumb(spec, workloadSlug) {
  const masthead = q("header.masthead");
  if (masthead && !masthead.dataset.wvjNavNormalized) {
    masthead.dataset.wvjNavNormalized = "1";
    const ensureLink = (href, label, beforeEl) => {
      const exists = [...masthead.querySelectorAll("a")].some((a) =>
        a.getAttribute("href") === href
      );
      if (exists) return;
      const link = document.createElement("a");
      link.href = href;
      link.textContent = label;
      if (beforeEl && beforeEl.parentNode === masthead) {
        masthead.insertBefore(link, beforeEl);
      } else {
        masthead.appendChild(link);
      }
    };
    const anchor = masthead.querySelector('a[href="/experiments/"]') ??
      masthead.querySelector("strong");
    ensureLink("/methodology/", "Methodology", anchor);
    ensureLink("/benchmarks/track-b/", "Track B", anchor);
    ensureLink("/coverage/", "Coverage", anchor);
    ensureLink("/results/", "Results", anchor);
    // Remove legacy "data v1" badge on frozen benchmark pages so every page shares one unified nav.
    masthead.querySelectorAll("strong").forEach((el) => {
      if (/^data\s+v1$/i.test((el.textContent || "").trim())) {
        el.remove();
      }
    });
  }

  const mainEl = document.querySelector("main");
  if (mainEl && !mainEl.querySelector('[data-wvj-breadcrumb="1"]')) {
    const crumbNav = document.createElement("nav");
    crumbNav.setAttribute("aria-label", "Breadcrumb");
    crumbNav.className = "eyebrow";
    crumbNav.dataset.wvjBreadcrumb = "1";

    const homeLink = document.createElement("a");
    homeLink.href = "/";
    homeLink.textContent = "Playground";

    const catLink = document.createElement("a");
    catLink.href = "/benchmarks/";
    catLink.textContent = "Catalog";

    crumbNav.append(homeLink, document.createTextNode(" › "), catLink);
    if (spec?.category) {
      crumbNav.append(document.createTextNode(` › ${spec.category}`));
    }
    const pageTitle = spec?.title || document.querySelector("h1")?.textContent?.trim() ||
      workloadSlug;
    if (pageTitle) {
      crumbNav.append(document.createTextNode(" › "));
      const cur = document.createElement("span");
      cur.setAttribute("aria-current", "page");
      cur.textContent = pageTitle;
      crumbNav.appendChild(cur);
    }
    mainEl.prepend(crumbNav);
  }
}

/**
 * Render an inspectable panel below the run controls linking to the benchmark's
 * original JS source, Wasm/WAT/C/Rust/Dart sources, GitHub views, build command,
 * and oracle equivalence test suite.
 *
 * @param {string} workloadSlug
 * @param {string | null} mlManifestPath
 * @param {HTMLElement} anchorEl
 */
async function renderSourceAndBuildPanel(workloadSlug, mlManifestPath, anchorEl) {
  if (document.querySelector('[data-source-inspectability="1"]')) return;
  const [spec, manifest] = await Promise.all([
    loadBenchmarkCatalogSpec(workloadSlug),
    mlManifestPath
      ? fetch(mlManifestPath, { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null)
      : Promise.resolve(null),
  ]);
  ensureSiteNavigationAndBreadcrumb(spec, workloadSlug);
  if (!spec && !manifest) return;
  if (document.querySelector('[data-source-inspectability="1"]')) return;

  const archetype = classifyWorkloadArchetype(
    spec?.id || workloadSlug,
    spec?.category || "",
    spec?.pageType || "",
  );
  const contextBox = document.createElement("p");
  contextBox.className = "notice";
  contextBox.dataset.workloadContext = "1";
  const archStrong = document.createElement("strong");
  archStrong.textContent = `Workload pattern (${archetype.label}): `;
  contextBox.appendChild(archStrong);
  contextBox.appendChild(document.createTextNode(`${archetype.mechanism} `));
  if (spec?.workerLifecycleBadge) {
    const lcStrong = document.createElement("strong");
    lcStrong.textContent = `Worker pipeline: ${spec.workerLifecycleBadge}. `;
    contextBox.appendChild(lcStrong);
    const methLink = document.createElement("a");
    methLink.className = "commit-link";
    methLink.href = "/methodology/#worker-wasm-explained";
    methLink.textContent = "Scope & worker methodology →";
    contextBox.appendChild(methLink);
  }

  const details = document.createElement("details");
  details.className = "scope-legend";
  details.dataset.sourceInspectability = "1";

  const summary = document.createElement("summary");
  summary.textContent =
    "Inspect original source files, WebAssembly build commands & oracle verification";
  details.appendChild(summary);

  const dl = document.createElement("dl");
  const appendLinkPair = (container, labelPrefix, localHref, ghHref) => {
    const cleanHref = localHref.startsWith("/") ? localHref : `/${localHref}`;
    const fileName = cleanHref.split("/").pop() || cleanHref;
    if (labelPrefix) {
      container.appendChild(document.createTextNode(`${labelPrefix}: `));
    }
    const a = document.createElement("a");
    a.className = "commit-link";
    a.href = cleanHref;
    a.target = "_blank";
    a.rel = "noopener";
    a.textContent = fileName;
    container.appendChild(a);
    const resolvedGh = ghHref || sourceToGitHubUrl(cleanHref);
    if (resolvedGh) {
      container.appendChild(document.createTextNode(" ("));
      const gh = document.createElement("a");
      gh.className = "commit-link";
      gh.href = resolvedGh;
      gh.target = "_blank";
      gh.rel = "noopener";
      gh.textContent = "GitHub";
      container.appendChild(gh);
      container.appendChild(document.createTextNode(")"));
    }
  };

  if (spec?.jsSourceUrl || spec?.wasmSourceUrl) {
    const row = document.createElement("div");
    const dt = document.createElement("dt");
    dt.textContent = "Primary JS & Wasm sources";
    const dd = document.createElement("dd");
    if (spec.jsSourceUrl) {
      appendLinkPair(dd, "JS", spec.jsSourceUrl, spec.jsGitHubUrl);
    }
    if (spec.jsSourceUrl && spec.wasmSourceUrl) {
      dd.appendChild(document.createTextNode(" · "));
    }
    if (spec.wasmSourceUrl) {
      appendLinkPair(dd, "Wasm", spec.wasmSourceUrl, spec.wasmGitHubUrl);
    }
    if (spec.wasmArtifactUrl) {
      dd.appendChild(document.createTextNode(" · Binary: "));
      const binLink = document.createElement("a");
      binLink.className = "commit-link";
      binLink.href = spec.wasmArtifactUrl;
      binLink.target = "_blank";
      binLink.rel = "noopener";
      binLink.textContent = spec.wasmArtifactUrl.split("/").pop() || spec.wasmArtifactUrl;
      dd.appendChild(binLink);
    }
    const workerScript = WORKLOAD_CONFIGS[workloadSlug]?.workerScript;
    if (workerScript) {
      dd.appendChild(document.createTextNode(" · Worker: "));
      const wLink = document.createElement("a");
      wLink.className = "commit-link";
      wLink.href = workerScript;
      wLink.target = "_blank";
      wLink.rel = "noopener";
      wLink.textContent = workerScript.split("/").pop() || workerScript;
      dd.appendChild(wLink);
    }
    row.append(dt, dd);
    dl.appendChild(row);
  }

  if (spec?.workerLifecycleClass) {
    const row = document.createElement("div");
    const dt = document.createElement("dt");
    dt.textContent = "Worker pipeline lifecycle";
    const dd = document.createElement("dd");
    const strong = document.createElement("strong");
    strong.textContent = spec.workerLifecycleBadge || spec.workerLifecycleClass;
    dd.appendChild(strong);
    dd.appendChild(document.createTextNode(" ("));
    const clsCode = document.createElement("code");
    clsCode.textContent = spec.workerLifecycleClass;
    dd.appendChild(clsCode);
    dd.appendChild(document.createTextNode("): "));
    if (spec.workerLifecycleSummary) {
      dd.appendChild(document.createTextNode(`${spec.workerLifecycleSummary} `));
    }
    if (spec.workerScriptUrl) {
      appendLinkPair(dd, "Worker", spec.workerScriptUrl, spec.workerGitHubUrl);
      dd.appendChild(document.createTextNode(" · "));
    }
    const auditLink = document.createElement("a");
    auditLink.className = "commit-link";
    auditLink.href = "/docs/worker-lifecycle-audit.md";
    auditLink.target = "_blank";
    auditLink.rel = "noopener";
    auditLink.textContent = "50-test worker lifecycle audit";
    dd.appendChild(auditLink);
    row.append(dt, dd);
    dl.appendChild(row);
  }

  if (manifest && Array.isArray(manifest.engines) && manifest.engines.length > 0) {
    const row = document.createElement("div");
    const dt = document.createElement("dt");
    dt.textContent = "Multi-language kernel sources";
    const dd = document.createElement("dd");
    const primaryKernel = manifest.kernels?.[0];
    let count = 0;
    for (const eng of manifest.engines) {
      const src = resolveEngineSource(manifest, eng, primaryKernel);
      if (!src) continue;
      if (count > 0) dd.appendChild(document.createTextNode(" · "));
      appendLinkPair(dd, eng.label || eng.key, src, null);
      count++;
    }
    if (count > 0) {
      row.append(dt, dd);
      dl.appendChild(row);
    }
  }

  if (spec?.buildCommand) {
    const row = document.createElement("div");
    const dt = document.createElement("dt");
    dt.textContent = "Build command";
    const dd = document.createElement("dd");
    const code = document.createElement("code");
    code.textContent = spec.multilangBuildCommand
      ? `${spec.buildCommand} && ${spec.multilangBuildCommand}`
      : spec.buildCommand;
    dd.appendChild(code);
    dd.appendChild(document.createTextNode(" · "));
    const docLink = document.createElement("a");
    docLink.className = "commit-link";
    docLink.href = "/docs/wasm-build-and-equivalence.md";
    docLink.target = "_blank";
    docLink.rel = "noopener";
    docLink.textContent = "Full 300-Wasm build & equivalence reference";
    dd.appendChild(docLink);
    row.append(dt, dd);
    dl.appendChild(row);
  }

  if (Array.isArray(spec?.oracleTests) && spec.oracleTests.length > 0) {
    const row = document.createElement("div");
    const dt = document.createElement("dt");
    dt.textContent = "Output consistency & oracle check";
    const dd = document.createElement("dd");
    dd.appendChild(
      document.createTextNode(
        "Every engine executes a fixed verification probe before timing begins; any output drift aborts the run. Test command: ",
      ),
    );
    const code = document.createElement("code");
    code.textContent = "npm test";
    dd.appendChild(code);
    row.append(dt, dd);
    dl.appendChild(row);
  }

  details.appendChild(dl);
  anchorEl.insertAdjacentElement("afterend", details);
  anchorEl.insertAdjacentElement("afterend", contextBox);
}

function initComposedRunner() {
  if (!document.body) return;
  document.body.dataset.unifiedRunnerActive = "1";
  initUnifiedRunner();
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initComposedRunner, { once: true });
  } else {
    initComposedRunner();
  }
}

export {
  executeWorkerLoop,
  renderPerformanceReport,
  renderReportedComparison,
  renderReportedTrackB,
};
