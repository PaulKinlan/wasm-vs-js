// Interactive Benchmark Playground & Master Suite Runner
// Runs JS vs Wasm benchmarks in multi-iteration loops to measure cold vs warm execution performance.

import { executeWorkerLoop, renderPerformanceReport } from "./unified-runner.js";
import {
  barChartSvg,
  classifyWorkloadArchetype,
  groupedBarChartSvg,
  WORKLOAD_ARCHETYPES,
} from "./benchmark-report.js";
import { fmtBytes, fmtMs } from "./measurement-model.js";

const QUICK_TOUR_SLUGS = [
  "sum-u32",
  "ml-gemm",
  "audio-fir",
  "text-markdown-cms",
  "text-gc-document-edit-v1",
  "base-dom-todomvc-journey",
];

const REAL_DOM_SLUGS = new Set([
  "base-dom-todomvc-journey",
  "dom-virtualized-grid-v1",
  "vdom-diff-patch-demo",
  "game-dom-tactics-grid",
  "text-gc-document-edit-v1",
  "dom-keyed-list-mutation",
  "dom-nested-tree-mutation",
  "dom-table-sort-filter-pagination",
  "dom-dependent-form-validation",
  "dom-virtualized-scrolling",
  "dom-grid-movement",
]);

function escHtml(str) {
  return String(str ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
}

function formatDigestHtml(digest) {
  if (!digest) return "";
  const full = String(digest);
  const short = full.length > 18 ? `${full.slice(0, 16)}…` : full;
  return `<code title="Verified output digest: ${escHtml(full)}">${escHtml(short)}</code>`;
}

function formatElapsedClock(ms) {
  const totalSec = Math.max(0, ms / 1000);
  if (totalSec < 60) return `${totalSec.toFixed(1)}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = Math.floor(totalSec % 60);
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function createBatchProgressController({ total, label, iterations }) {
  const progressWrap = document.getElementById("pg-progress-wrap");
  const progressBar = document.getElementById("pg-progress-bar");
  const progressText = document.getElementById("pg-progress-text");
  const progressTimer = document.getElementById("pg-progress-timer");
  const progressDetail = document.getElementById("pg-progress-detail");
  const stopBtn = document.getElementById("pg-stop-batch");

  const suiteStart = performance.now();
  let itemStart = suiteStart;
  let completed = 0;
  let currentSubFraction = 0;
  let cancelled = false;
  let active = true;

  if (progressWrap) progressWrap.hidden = false;
  if (progressBar) progressBar.style.width = "0%";
  if (progressDetail) progressDetail.textContent = "Starting…";

  const onStopClick = () => {
    cancelled = true;
    if (stopBtn) {
      stopBtn.disabled = true;
      stopBtn.textContent = "Stopping…";
    }
    if (progressDetail) {
      progressDetail.textContent = "Stopping after current step…";
    }
  };
  if (stopBtn) {
    stopBtn.hidden = false;
    stopBtn.disabled = false;
    stopBtn.textContent = "Stop";
    stopBtn.addEventListener("click", onStopClick);
  }

  const renderTimer = () => {
    if (!active || !progressTimer) return;
    const now = performance.now();
    progressTimer.textContent = `Elapsed ${formatElapsedClock(now - suiteStart)} · Current ${
      formatElapsedClock(now - itemStart)
    }`;
  };
  const renderBar = () => {
    if (!progressBar || total <= 0) return;
    const frac = Math.min(1, Math.max(0, (completed + currentSubFraction) / total));
    progressBar.style.width = `${(frac * 100).toFixed(1)}%`;
  };

  renderTimer();
  const timerId = setInterval(renderTimer, 200);

  return {
    isCancelled: () => cancelled,
    elapsedText: () => formatElapsedClock(performance.now() - suiteStart),
    startItem(index, title) {
      itemStart = performance.now();
      currentSubFraction = 0;
      if (progressText) {
        progressText.textContent = `${label} ${index} of ${total}: ${title} (${iterations}× loop)`;
      }
      if (progressDetail) {
        progressDetail.textContent = "Starting worker…";
      }
      renderBar();
      renderTimer();
    },
    updateStage({ detail, fraction }) {
      if (typeof fraction === "number" && Number.isFinite(fraction)) {
        currentSubFraction = Math.max(currentSubFraction, Math.min(0.98, fraction));
      }
      if (detail && progressDetail) {
        progressDetail.textContent = detail;
      }
      renderBar();
      renderTimer();
    },
    completeItem(doneCount) {
      completed = doneCount;
      currentSubFraction = 0;
      renderBar();
      renderTimer();
    },
    finish(summaryMessage, detailMessage = "") {
      active = false;
      clearInterval(timerId);
      if (stopBtn) {
        stopBtn.removeEventListener("click", onStopClick);
        stopBtn.hidden = true;
      }
      if (progressText) progressText.textContent = summaryMessage;
      if (progressTimer) {
        progressTimer.textContent = `Total ${formatElapsedClock(performance.now() - suiteStart)}`;
      }
      if (progressDetail) progressDetail.textContent = detailMessage;
    },
  };
}

// Every workload card with a multi-language comparison lane: slug -> manifest.
// Cards absent from this map have no multilang core (vendored/platform/meta).
const MULTILANG_MANIFESTS = {
  "sum-u32": "/benchmarks/multilang-wasm/sum-u32.manifest.json",
  "audio-fft": "/benchmarks/multilang-wasm/audio-fft.manifest.json",
  "audio-fir": "/benchmarks/multilang-wasm/audio-fir.manifest.json",
  "audio-stft": "/benchmarks/multilang-wasm/audio-stft.manifest.json",
  "ml-gemm": "/benchmarks/multilang-wasm/ml-gemm.manifest.json",
  "ml-dense-mlp": "/benchmarks/multilang-wasm/ml-dense-mlp.manifest.json",
  "cad-mesh-repair-v1": "/benchmarks/multilang-wasm/cad-mesh-repair.manifest.json",
  "base-dom-todomvc-journey": "/benchmarks/multilang-wasm/base-dom-todomvc-journey.manifest.json",
  "archive-zip-workspace-v1": "/benchmarks/multilang-wasm/archive-zip-workspace-v1.manifest.json",
  "graphics-cpu-path-tracer-v1":
    "/benchmarks/multilang-wasm/graphics-cpu-path-tracer.manifest.json",
  "database-olap-chart": "/benchmarks/multilang-wasm/database-olap-chart.manifest.json",
  "dom-virtualized-grid-v1": "/benchmarks/multilang-wasm/dom-virtualized-grid-v1.manifest.json",
  "ml-keyword-spotting-v1": "/benchmarks/multilang-wasm/ml-keyword-spotting-v1.manifest.json",
  "ml-numeric-kernels-v1": "/benchmarks/multilang-wasm/ml-numeric-kernels.manifest.json",
  "serialization-protobuf-gateway":
    "/benchmarks/multilang-wasm/serialization-protobuf-gateway.manifest.json",
  "cad-parametric-bracket": "/benchmarks/multilang-wasm/cad-parametric-bracket.manifest.json",
  "crypto-file-integrity-v1": "/benchmarks/multilang-wasm/crypto-file-integrity.manifest.json",
  "game-dom-tactics-grid": "/benchmarks/multilang-wasm/game-dom-tactics-grid.manifest.json",
  "game-ecs-frame-update": "/benchmarks/multilang-wasm/game-ecs-frame-update.manifest.json",
  "serialization-json-telemetry-v1":
    "/benchmarks/multilang-wasm/serialization-json-telemetry.manifest.json",
  "server-ssr-template-v1": "/benchmarks/multilang-wasm/server-ssr-template-v1.manifest.json",
  "text-gc-document-edit-v1": "/benchmarks/multilang-wasm/text-gc-document-edit.manifest.json",
  "base-audio-webaudio-effects-v1":
    "/benchmarks/multilang-wasm/audio-webaudio-effects-v1.manifest.json",
  "vdom-diff-patch-demo": "/benchmarks/multilang-wasm/vdom-diff-patch.manifest.json",
  "image-editing-demo": "/benchmarks/multilang-wasm/image-editing.manifest.json",
  "image-flood-fill-demo": "/benchmarks/multilang-wasm/image-editing.manifest.json",
  "regex-automata-duel-demo": "/benchmarks/multilang-wasm/regex-automata-duel-demo.manifest.json",
  "game-canvas-arcade": "/benchmarks/multilang-wasm/game-canvas-arcade.manifest.json",
  "game-canvas-entity-pathfinding":
    "/benchmarks/multilang-wasm/game-canvas-entity-pathfinding.manifest.json",
  "text-diff-patch": "/benchmarks/multilang-wasm/text-diff-patch.manifest.json",
  "text-markdown-cms": "/benchmarks/multilang-wasm/text-markdown-cms.manifest.json",
  "dom-dependent-form-validation":
    "/benchmarks/multilang-wasm/dom-dependent-form-validation.manifest.json",
  "dom-grid-movement": "/benchmarks/multilang-wasm/dom-grid-movement.manifest.json",
  "dom-keyed-list-mutation": "/benchmarks/multilang-wasm/dom-keyed-list-mutation.manifest.json",
  "dom-nested-tree-mutation": "/benchmarks/multilang-wasm/dom-nested-tree-mutation.manifest.json",
  "dom-table-sort-filter-pagination":
    "/benchmarks/multilang-wasm/dom-table-sort-filter-pagination.manifest.json",
  "text-regex-log-scan": "/benchmarks/multilang-wasm/text-regex-log-scan.manifest.json",
  "simulation-nbody-cloth": "/benchmarks/multilang-wasm/simulation-nbody-cloth.manifest.json",
  "crypto-authenticated-stream":
    "/benchmarks/multilang-wasm/crypto-authenticated-stream.manifest.json",
  "document-pdf-viewer-v1": "/benchmarks/multilang-wasm/document-pdf-viewer.manifest.json",
  "network-pcap-decode-v1": "/benchmarks/multilang-wasm/network-pcap-decode.manifest.json",
  "numeric-polybench-panel-v1": "/benchmarks/multilang-wasm/numeric-polybench-panel.manifest.json",
  "simulation-rigid-body-2d-v1":
    "/benchmarks/multilang-wasm/simulation-rigid-body-2d.manifest.json",
  "base-gltf-viewer": "/benchmarks/multilang-wasm/graphics-gltf-viewer.manifest.json",
  "numeric-fft-spectral-filter-v1":
    "/benchmarks/multilang-wasm/numeric-fft-spectral-filter.manifest.json",
  "dom-virtualized-scrolling":
    "/benchmarks/multilang-wasm/dom-virtualized-scrolling.manifest.json",
  "network-http2-quic-state":
    "/benchmarks/multilang-wasm/network-http2-quic-state.manifest.json",
  "tooling-c-to-wasm-compile-v1":
    "/benchmarks/multilang-wasm/tooling-c-to-wasm-compile.manifest.json",
  "compression-zstd-roundtrip":
    "/benchmarks/multilang-wasm/compression-zstd-roundtrip.manifest.json",
  "ml-quantized-image-inference":
    "/benchmarks/multilang-wasm/ml-quantized-image-inference.manifest.json",
  "media-image-decode-batch": "/benchmarks/multilang-wasm/media-image-decode-batch.manifest.json",
  "media-photo-thumbnail": "/benchmarks/multilang-wasm/media-photo-thumbnail.manifest.json",
  "text-unicode-editor": "/benchmarks/multilang-wasm/text-unicode-editor.manifest.json",
  "server-wasi-request-handler":
    "/benchmarks/multilang-wasm/server-wasi-request-handler.manifest.json",
  "tooling-minify-format": "/benchmarks/multilang-wasm/tooling-minify-format.manifest.json",
  "tooling-typescript-rebuild":
    "/benchmarks/multilang-wasm/tooling-typescript-rebuild.manifest.json",
};

const PLAYGROUND_WORKLOADS = [
  {
    slug: "sum-u32",
    title: "Modulo-2³² Integer Sum",
    category: "Compute Kernel",
    // Every other card links to its benchmark page; this one pointed at
    // "/#workload-sum-u32", which is the id of this very card. "Inspect Demo
    // Details" scrolled the reader to where they already were. The page it
    // should have linked to has existed all along.
    route: "/benchmarks/sum-u32/",
    description: "Sums 1,000,000 integers with 32-bit overflow wrapping.",
    explanation: "Basic 32-bit integer arithmetic loop performance.",
  },
  {
    slug: "audio-fft",
    title: "Radix-2 Complex FFT",
    category: "Digital Signal Processing",
    route: "/benchmarks/audio-fft/",
    description: "Transforms 4,096 audio frequency samples using Fast Fourier Transform.",
    explanation: "Used in audio equalizers, visualization, and spectral filtering.",
  },
  {
    slug: "audio-fir",
    title: "Direct 256-Tap FIR Convolution",
    category: "Digital Signal Processing",
    route: "/benchmarks/audio-fir/",
    description: "Applies a 256-tap Finite Impulse Response filter to an audio stream.",
    explanation: "Heavy inner product multiply-accumulate operations.",
  },
  {
    slug: "audio-stft",
    title: "Short-Time Fourier Transform",
    category: "Digital Signal Processing",
    route: "/benchmarks/audio-stft/",
    description: "Computes audio spectrograms across overlapping window frames.",
    explanation: "Used for real-time speech, audio analysis, and spectrogram rendering.",
  },
  {
    slug: "ml-gemm",
    title: "Batched Matrix Multiply (GEMM)",
    category: "Neural & AI",
    route: "/benchmarks/ml-gemm/",
    description: "Multiplies large 512×512 floating-point matrices in f32.",
    explanation: "Essential for machine learning models, 3D graphics, and physics.",
  },
  {
    slug: "ml-dense-mlp",
    title: "9-Layer Deep Neural Network (MLP)",
    category: "Neural & AI",
    route: "/benchmarks/ml-dense-mlp/",
    description: "Evaluates a 9-layer neural network (147,456 weights) with GELU activation.",
    explanation: "Used in on-device AI inference and deep learning models.",
  },
  {
    slug: "cad-mesh-repair-v1",
    title: "3D Mesh Quantization & Repair",
    category: "CAD & Engineering",
    route: "/benchmarks/cad-mesh-repair-v1/",
    description:
      "Welds, orients, removes degenerate faces, and simplifies a dirty STL mesh to 50%.",
    explanation:
      "Integer quantization and adjacency-map operations common in 3D printing and CAD pipelines.",
  },
  {
    slug: "database-sqlite-notebook-v1",
    title: "SQLite Notebook Analytics",
    category: "Database",
    route: "/benchmarks/database-sqlite-notebook-v1/",
    description:
      "Imports 4,192 CSV rows into a fresh in-memory database, builds indexes, and runs 8 analytical SQL queries (AlaSQL JS vs SQLite 3 Wasm).",
    explanation:
      "Relational table ingestion, index construction, multi-table joins, aggregations, and exact 744-row SHA-256 verification.",
  },
  {
    slug: "document-pdf-viewer-v1",
    title: "PDF Document Parsing & Rendering",
    category: "Document Processing",
    route: "/benchmarks/document-pdf-viewer-v1/",
    description:
      "Opens a 100-page report, searches for a term, and rasterizes five pages to bitmaps.",
    explanation:
      "Cross-reference table traversal, content stream decoding, and pixel rasterization.",
  },
  {
    slug: "base-dom-todomvc-journey",
    title: "TodoMVC User Journey",
    category: "DOM & Web UI",
    route: "/benchmarks/base-dom-todomvc-journey/",
    description:
      "Adds, completes, filters, edits, and removes 100 todos through a full TodoMVC interaction.",
    explanation:
      "DOM mutation, event dispatch, and virtual-dom reconciliation under realistic user interaction.",
  },
  {
    slug: "archive-zip-workspace-v1",
    title: "ZIP Archive Compression Workspace",
    category: "Compression & Archival",
    route: "/benchmarks/archive-zip-workspace-v1/",
    description:
      "Zips 10,000 mixed files, lists entries, and extracts selected paths with SHA-256 verification.",
    explanation: "DEFLATE compression, central-directory parsing, and CRC-32 checksum validation.",
  },
  {
    slug: "crypto-authenticated-stream",
    title: "ChaCha20-Poly1305 Stream Encryption",
    category: "Cryptography",
    route: "/benchmarks/crypto-authenticated-stream/",
    description: "Encrypts, verifies, and decrypts 10,000 deterministic message frames with AEAD.",
    explanation:
      "ChaCha20 keystream generation and Poly1305 MAC computation over structured frames.",
  },
  {
    slug: "graphics-cpu-path-tracer-v1",
    title: "CPU Ray-Tracing Path Tracer",
    category: "Graphics & Rendering",
    route: "/benchmarks/graphics-cpu-path-tracer-v1/",
    description: "Renders a deterministic 512×512 product preview at 64 samples per pixel.",
    explanation: "Ray-scene intersection, BSDF sampling, and Monte Carlo integration on the CPU.",
  },
  {
    slug: "base-gltf-viewer",
    title: "glTF Model Viewer",
    category: "Graphics & Rendering",
    route: "/benchmarks/base-gltf-viewer/",
    description:
      "Loads a product model, decodes Draco compression, animates 600 frames, and picks objects.",
    explanation: "Binary asset parsing, mesh decoding, and matrix-transform animation on the CPU.",
  },
  {
    slug: "database-olap-chart",
    title: "Interactive OLAP Column Scan",
    category: "Database",
    route: "/benchmarks/database-olap-chart/",
    description:
      "Filters, sorts, and aggregates columns while a chart user changes controls interactively.",
    explanation: "Columnar scan, predicate pushdown, and hash aggregation over tabular data.",
  },
  {
    slug: "dom-virtualized-grid-v1",
    title: "Virtualized Data Grid",
    category: "DOM & Web UI",
    route: "/benchmarks/dom-virtualized-grid-v1/",
    description:
      "Scrolls, filters, sorts, and edits 100,000 rows over a recorded interaction trace.",
    explanation:
      "Windowed DOM rendering, sort-index maintenance, and efficient recycle-pool management.",
  },
  {
    slug: "ml-keyword-spotting-v1",
    title: "Keyword Spotting Stream",
    category: "Neural & AI",
    route: "/benchmarks/ml-keyword-spotting-v1/",
    description: "Processes 60 seconds of audio in 20 ms hops and detects spoken commands.",
    explanation: "Convolutional and dense-layer inference over streaming mel-spectrogram features.",
    // The pinned fixture is bundled (CC BY 4.0 with attribution; owner-approved
    // 2026-08-04), so the worker fetches and hash-verifies it automatically.
  },
  {
    slug: "ml-numeric-kernels-v1",
    title: "ML Numeric Kernels",
    category: "Neural & AI",
    route: "/benchmarks/ml-numeric-kernels-v1/",
    description:
      "Exercises inference-runtime inner loops (GEMM, convolution, softmax) over frozen tensors.",
    explanation:
      "Core tensor operations that dominate latency in on-device neural network inference.",
  },
  {
    slug: "numeric-fft-spectral-filter-v1",
    title: "FFT Spectral Filter",
    category: "Numeric & Scientific",
    route: "/benchmarks/numeric-fft-spectral-filter-v1/",
    description:
      "Windows, transforms, filters, and inverse-transforms a multi-channel sensor trace.",
    explanation:
      "Overlap-add FFT convolution and frequency-domain mask application for signal conditioning.",
  },
  {
    slug: "serialization-protobuf-gateway",
    title: "Protobuf Gateway",
    category: "Serialization",
    route: "/benchmarks/serialization-protobuf-gateway/",
    description:
      "Decodes Protocol Buffer messages, filters records, and emits ProtoJSON responses.",
    explanation:
      "Varint decoding, field-tag dispatch, and JSON serialization of nested message types.",
  },
  {
    slug: "cad-parametric-bracket",
    title: "Parametric Bracket Build",
    category: "CAD & Engineering",
    route: "/benchmarks/cad-parametric-bracket/",
    description:
      "Builds boxes, cylinders, boolean holes, fillets, and tessellates a parametric bracket.",
    explanation:
      "CSG boolean operations, edge filleting, and triangle tessellation for manufacturing.",
  },
  {
    slug: "crypto-file-integrity-v1",
    title: "SHA-256 File Integrity",
    category: "Cryptography",
    route: "/benchmarks/crypto.file-integrity.v1/",
    description: "Verifies downloaded assets with SHA-256 using fixed chunk schedules.",
    explanation:
      "Block-level hash compression and streaming digest updates over file-sized inputs.",
  },
  {
    slug: "game-dom-tactics-grid",
    title: "DOM Tactics Grid",
    category: "Game Simulation",
    route: "/benchmarks/game-dom-tactics-grid/",
    description:
      "Runs turn-based movement, range calculation, and AI pathfinding on a tactics grid.",
    explanation: "Grid traversal, BFS flood-fill, and heuristic-based decision trees for game AI.",
  },
  {
    slug: "game-ecs-frame-update",
    title: "Game-Frame ECS Update",
    category: "Game Simulation",
    route: "/benchmarks/game-ecs-frame-update/",
    description:
      "Updates movement, collision broadphase, and animation state for 10,000 entities per frame.",
    explanation:
      "Entity-component-system archetype iteration, AABB broadphase, and skeletal animation.",
  },
  {
    slug: "network-pcap-decode-v1",
    title: "PCAP Protocol Decode",
    category: "Networking",
    route: "/benchmarks/network.pcap-decode.v1/",
    description:
      "Parses Ethernet, IP, TCP, DNS, and HTTP records from a capture into a flow table.",
    explanation:
      "Layered protocol dissection, checksum validation, and connection-state reconstruction.",
  },
  {
    slug: "numeric-polybench-panel-v1",
    title: "PolyBench Numeric Panel",
    category: "Numeric & Scientific",
    route: "/benchmarks/numeric.polybench-panel.v1/",
    description: "Runs GEMM, Cholesky decomposition, stencil, and Jacobi-2D notebook kernels.",
    explanation:
      "Dense linear algebra and iterative stencil solvers from the PolyBench benchmark suite.",
  },
  {
    slug: "serialization-json-telemetry-v1",
    title: "JSON Telemetry Pipeline",
    category: "Serialization",
    route: "/benchmarks/serialization.json-telemetry.v1/",
    description:
      "Parses nested multilingual events, runs fixed aggregates, and serializes a canonical summary.",
    explanation: "Streaming JSON tokenizer, tree construction, and canonical re-serialization.",
  },
  {
    slug: "server-ssr-template-v1",
    title: "Template & SSR Endpoint",
    category: "Server & SSR",
    route: "/benchmarks/server.ssr-template.v1/",
    description: "Renders 1,000 personalized catalog HTML responses from a template engine.",
    explanation:
      "String interpolation, partial composition, and HTML escaping at server-render scale.",
  },
  {
    slug: "text-gc-document-edit-v1",
    title: "GC-Rich Document Editor",
    category: "Text & Parsing",
    route: "/benchmarks/text.gc-document-edit.v1/",
    description: "Parses a tree and executes 10,000 insert, delete, and reparent operations.",
    explanation: "Piece-table or rope-based document model with garbage-collection-aware editing.",
  },
  {
    slug: "base-audio-webaudio-effects-v1",
    title: "WebAudio DSP Effects Chain",
    category: "Digital Signal Processing",
    route: "/benchmarks/base/audio-webaudio-effects-v1/",
    description: "Applies parametric EQ, biquad filtering, and dynamic range compression.",
    explanation: "Real-time audio sample processing and spectral shaping.",
  },
  {
    slug: "vdom-diff-patch-demo",
    title: "Virtual DOM Diff & Patch",
    category: "DOM & Web UI",
    route: "/benchmarks/vdom-diff-patch-demo/",
    description: "Diffs 1,000 tree nodes with 250 edits to calculate DOM update patches.",
    explanation: "Used by modern UI frameworks like React and Vue to update the DOM efficiently.",
  },
  {
    slug: "image-editing-demo",
    title: "Image Gaussian Blur Pipeline",
    category: "Graphics & Media",
    route: "/benchmarks/image-editing-demo/",
    description: "Applies separable Gaussian blur to pixel arrays.",
    explanation: "2D pixel array convolution and image filter processing.",
  },
  {
    slug: "image-flood-fill-demo",
    title: "Span-Stack Image Flood Fill",
    category: "Graphics & Media",
    route: "/benchmarks/image-flood-fill-demo/",
    description: "Fills contiguous pixel regions using span-stack stack operations.",
    explanation: "Used in paint tools (bucket fill) and image segmentation.",
  },
  {
    slug: "regex-automata-duel-demo",
    title: "Regex Automata Duel (JS vs Wasm DFA)",
    category: "Text & Parsing",
    route: "/benchmarks/regex-automata-duel-demo/",
    description: "Scans 1 MB text log matching complex regex patterns.",
    explanation: "Compares JS RegExp engine vs compiled WebAssembly DFA state machine.",
  },
  {
    slug: "game-canvas-arcade",
    title: "Canvas Arcade Game Engine",
    category: "Game Simulation",
    route: "/benchmarks/game-canvas-arcade/",
    description:
      "Simulates arcade game physics, collision detection, and audio state across 60 frames.",
    explanation: "Object state updates and 2D collision detection loops.",
  },
  {
    slug: "game-canvas-entity-pathfinding",
    title: "Canvas Entity Pathfinding",
    category: "Game Simulation",
    route: "/benchmarks/game-canvas-entity-pathfinding/",
    description: "Runs A* pathfinding for 128 game entities on a grid map with ECS updates.",
    explanation: "Priority queue heap operations and grid traversal.",
  },
  {
    slug: "text-diff-patch",
    title: "Unicode Line Diff & Patch",
    category: "Text & Parsing",
    route: "/benchmarks/text.diff-patch.v1/",
    description: "Calculates Myers line-by-line diffs across multi-line text files.",
    explanation: "Dynamic programming matrix allocation and string comparisons.",
  },
  {
    slug: "text-markdown-cms",
    title: "Markdown CMS Render Pipeline",
    category: "Text & Parsing",
    route: "/benchmarks/text.markdown-cms.v1/",
    description: "Parses Markdown documents into sanitized HTML syntax trees.",
    explanation: "Text parsing, character scanning, and string building.",
  },
  {
    slug: "dom-dependent-form-validation",
    title: "Dependent Form Validation Workflow",
    category: "DOM & Web UI",
    route: "/benchmarks/dom-dependent-form-validation/",
    description:
      "Validates a multi-field form with field dependencies, custom regex rules, and cross-field constraints across 240 input actions.",
    explanation:
      "Cross-field dependency graph resolution, constraint checking, and DOM error state updates.",
  },
  {
    slug: "dom-grid-movement",
    title: "DOM Grid Movement Engine",
    category: "DOM & Web UI",
    route: "/benchmarks/dom-grid-movement/",
    description:
      "Executes 3,600 directional movements across an entity grid, updating spatial position and checking collisions.",
    explanation:
      "Grid coordinate transforms, collision/boundary checks, and spatial layout position updates.",
  },
  {
    slug: "dom-keyed-list-mutation",
    title: "Keyed List DOM Mutation Engine",
    category: "DOM & Web UI",
    route: "/benchmarks/dom-keyed-list-mutation/",
    description:
      "Performs 2,000 keyed list insertions, removals, reorders, swaps, and text updates on a dynamic DOM list.",
    explanation:
      "Keyed reconciliation algorithms, DOM node reordering, and text node mutation benchmarks.",
  },
  {
    slug: "dom-nested-tree-mutation",
    title: "Nested DOM Tree Mutation Engine",
    category: "DOM & Web UI",
    route: "/benchmarks/dom-nested-tree-mutation/",
    description:
      "Executes 1,200 subtree insertions, node moves, replacements, attribute updates, and deletions on a nested DOM tree.",
    explanation:
      "Recursive tree traversal, structural node moves, and attribute modification cascades.",
  },
  {
    slug: "dom-table-sort-filter-pagination",
    title: "Table Sort, Filter & Pagination",
    category: "DOM & Web UI",
    route: "/benchmarks/dom-table-sort-filter-pagination/",
    description:
      "Processes 120 interactive sort, filter, pagination, and cell editing actions over 5,000 table rows.",
    explanation:
      "In-memory sorting/filtering pipelines, DOM row recycling, and pagination view rendering.",
  },
  {
    slug: "network-http2-quic-state",
    title: "HTTP/2 & QUIC Protocol State Machine",
    category: "Networking",
    route: "/benchmarks/base/network-http2-quic-state/",
    description:
      "Parses frames and state transitions for HTTP/2, HPACK, QUIC, and QPACK connection streams.",
    explanation:
      "Stream framing, header table compression/decompression, and packet state machine updates.",
  },
  {
    slug: "dom-virtualized-scrolling",
    title: "Virtualized DOM List Scrolling",
    category: "DOM & Web UI",
    route: "/benchmarks/dom-virtualized-scrolling/",
    description:
      "Simulates 1,800 scroll offset and viewport resize events over 100,000 variable-height rows, computing visible item index windows.",
    explanation:
      "Binary search row indexing, variable height calculations, and virtual window DOM recycling.",
  },
  {
    slug: "simulation-rigid-body-2d-v1",
    title: "2D Rigid-Body Physics Engine",
    category: "Simulation",
    route: "/benchmarks/simulation-rigid-body-2d-v1/",
    description:
      "Simulates 18,000 constraint state updates, contacts, and joint anchors in a 2D physics scene.",
    explanation:
      "Impulse-based constraint solver, broadphase collision detection, and numerical integration.",
  },
  {
    slug: "tooling-c-to-wasm-compile-v1",
    title: "C-to-Wasm Compiler Pipeline",
    category: "Tooling & Compilers",
    route: "/benchmarks/tooling-c-to-wasm-compile-v1/",
    description:
      "Compiles C source code fixtures into WebAssembly modules using a lightweight C compiler.",
    explanation:
      "Lexical analysis, AST parsing, symbol resolution, and WebAssembly binary codegen.",
  },
  {
    slug: "text-regex-log-scan",
    title: "100 MB Log File Regex Scan",
    category: "Text & Parsing",
    route: "/benchmarks/base/text.regex-log-scan.v1/",
    description:
      "Scans a 100 MB server log corpus for multi-field timestamp, IP, and status patterns.",
    explanation: "Stream tokenization, character-class matching, and capture group extraction.",
  },
  {
    slug: "simulation-nbody-cloth",
    title: "N-Body Particle & Cloth Simulation",
    category: "Simulation",
    route: "/benchmarks/simulation-nbody-cloth/",
    description:
      "Simulates gravitational N-body particle dynamics (full benchmark suite with performance output and multi-language comparison).",
    explanation:
      "Verlet integration, spring-damper constraint iteration, and pair-wise particle forces.",
  },
  {
    slug: "compression-zstd-roundtrip",
    title: "Zstd-Framed LZ77 Round-Trip",
    category: "Compression & Archival",
    route: "/benchmarks/compression-zstd-roundtrip/",
    description:
      "Compresses a 256 KiB web-IDE source snapshot into Zstd frames, decompresses it, and verifies byte-for-byte restoration.",
    explanation:
      "Hash-chain LZ77 match finding, Zstd frame encoding, and lossless decompression round-trip.",
  },
  {
    slug: "ml-quantized-image-inference",
    title: "Quantized Int8 Image Inference",
    category: "Neural & AI",
    route: "/benchmarks/ml-quantized-image-inference/",
    description:
      "Runs a quantized int8 ResNet-style CNN over 200 16x16x3 images with fixed-point requantization and global average pooling.",
    explanation:
      "Integer convolution, residual skip connections, and int8-to-int32 multiply-accumulate inference.",
  },
  {
    slug: "media-image-decode-batch",
    title: "Mixed Image Decode Batch",
    category: "Media & Image Processing",
    route: "/benchmarks/media-image-decode-batch/",
    description:
      "Decodes a 25-image binary batch (10 PNG, 8 QOI, 7 JPEG-core 8x8 IDCT blocks) into 96x96 RGBA buffers.",
    explanation:
      "DEFLATE bitstream inflation, PNG scanline unfiltering, QOI opcodes, and integer 2D IDCT color conversion.",
  },
  {
    slug: "media-photo-thumbnail",
    title: "Photo Thumbnail Pipeline",
    category: "Media & Image Processing",
    route: "/benchmarks/media-photo-thumbnail/",
    description:
      "Rotates a 640x480 photo by EXIF orientation 6, resizes to 240x320 with 6-tap Lanczos-3, sharpens, and encodes QOI.",
    explanation:
      "Separable polyphase image resampling, 3x3 unsharp mask convolution, and lossless pixel encoding.",
  },
  {
    slug: "text-unicode-editor",
    title: "Unicode Text Editor Pipeline",
    category: "Text & Parsing",
    route: "/benchmarks/text-unicode-editor/",
    description:
      "Runs Unicode 15.1 NFD/NFC normalization, UAX #29 grapheme segmentation, case folding, and multi-needle search on 65,536 code points.",
    explanation:
      "Canonical combining-class sorting, Hangul and table-driven composition, and grapheme boundary detection.",
  },
  {
    slug: "server-wasi-request-handler",
    title: "Signed Edge Request Handler",
    category: "Server & Edge",
    route: "/benchmarks/server-wasi-request-handler/",
    description:
      "Processes 2,000 signed JSON order requests with RFC 2104 HMAC-SHA-256 verification, 256-SKU inventory updates, and canonical JSON responses.",
    explanation:
      "Request parsing, cryptographic signature verification, stateful ledger mutation, and response serialization.",
  },
  {
    slug: "tooling-minify-format",
    title: "JS, CSS & HTML Minifier",
    category: "Tooling & Compilers",
    route: "/benchmarks/tooling-minify-format/",
    description:
      "Lexes, strips comments, and minifies a 72-file (507 KiB) multi-language web bundle across JavaScript, CSS, and HTML.",
    explanation:
      "Byte-level state-machine lexing, string and regex preservation, and whitespace normalization.",
  },
  {
    slug: "tooling-typescript-rebuild",
    title: "TypeScript Incremental Rebuild",
    category: "Tooling & Compilers",
    route: "/benchmarks/tooling-typescript-rebuild/",
    description:
      "Computes reverse-dependency BFS over a 1,000-module TypeScript graph, strips type annotations on 270 affected modules, validates arities, and emits a bundle.",
    explanation:
      "Incremental dependency invalidation, syntax-aware type erasure, symbol table validation, and bundle emission.",
  },
];

const suiteStore = new Map();
const benchmarkSourceMap = new Map();
const benchmarkSourceByHref = new Map();
const trackBByManifest = new Map();

function appendCardSourceLink(parent, label, href) {
  if (!href) return;
  if (parent.childNodes.length > 0) {
    parent.appendChild(document.createTextNode(" · "));
  }
  const link = document.createElement("a");
  link.href = href;
  link.className = "commit-link";
  link.target = "_blank";
  link.rel = "noopener";
  link.textContent = label;
  parent.appendChild(link);
}

function populateCardSourceLinks(card, config) {
  const slot = card.querySelector(".pg-source-links");
  if (!slot) return;
  const meta = benchmarkSourceMap.get(config.slug) || benchmarkSourceByHref.get(config.route);
  const archetype = classifyWorkloadArchetype(
    meta?.id || config.slug,
    config.category,
    meta?.pageType || "",
  );
  slot.textContent = "";
  const archPrefix = document.createElement("strong");
  archPrefix.textContent = "Archetype: ";
  slot.appendChild(archPrefix);
  slot.appendChild(document.createTextNode(`${archetype.label} · `));
  if (!meta) {
    slot.hidden = false;
    return;
  }
  const prefix = document.createElement("strong");
  prefix.textContent = "Track A source: ";
  slot.appendChild(prefix);
  if (meta.jsSourceUrl) {
    const link = document.createElement("a");
    link.href = meta.jsSourceUrl;
    link.className = "commit-link";
    link.target = "_blank";
    link.rel = "noopener";
    link.textContent = "JS source";
    slot.appendChild(link);
  }
  appendCardSourceLink(slot, "Wasm source", meta.wasmSourceUrl);
  appendCardSourceLink(slot, "Worker", meta.workerScriptUrl);
  appendCardSourceLink(slot, "GitHub", meta.wasmGitHubUrl || meta.jsGitHubUrl);
  appendCardSourceLink(slot, "Build & Equivalence", "/docs/wasm-build-and-equivalence.md");
  appendCardSourceLink(slot, "Worker Audit", "/docs/worker-lifecycle-audit.md");
  const mlManifestPath = MULTILANG_MANIFESTS[config.slug] || meta.manifest || "";
  const tbEntry = mlManifestPath ? trackBByManifest.get(mlManifestPath) : null;
  if (tbEntry && Array.isArray(tbEntry.variants) && tbEntry.variants.length > 0) {
    slot.appendChild(document.createElement("br"));
    const tbLabel = document.createElement("strong");
    tbLabel.textContent = "Track B implementations (runs with Track A): ";
    slot.appendChild(tbLabel);
    tbEntry.variants.forEach((v, idx) => {
      if (idx > 0) slot.appendChild(document.createTextNode(" · "));
      const srcHref = v.source || v.githubUrl;
      if (srcHref) {
        const a = document.createElement("a");
        a.href = srcHref;
        a.className = "commit-link";
        a.target = "_blank";
        a.rel = "noopener";
        const fileName = srcHref.split("/").pop();
        a.textContent = fileName ? `${v.key} (${fileName})` : v.key;
        a.title = `Track B ${v.key} vs Track A ${v.baseline}: ${v.optimizationLog || ""}`;
        slot.appendChild(a);
      } else {
        slot.appendChild(document.createTextNode(v.key));
      }
    });
    slot.appendChild(document.createTextNode(" · "));
    const tbIndex = document.createElement("a");
    tbIndex.href = "/benchmarks/track-b/";
    tbIndex.className = "commit-link";
    tbIndex.textContent = "Track A vs Track B guide";
    slot.appendChild(tbIndex);
  }
  if (meta.workerLifecycleBadge) {
    slot.appendChild(document.createElement("br"));
    const wlLabel = document.createElement("strong");
    wlLabel.textContent = "Worker pipeline: ";
    slot.appendChild(wlLabel);
    slot.appendChild(document.createTextNode(meta.workerLifecycleBadge));
    if (meta.workerLifecycleClass) {
      slot.appendChild(document.createTextNode(" ("));
      const code = document.createElement("code");
      code.textContent = meta.workerLifecycleClass;
      slot.appendChild(code);
      slot.appendChild(document.createTextNode(")"));
    }
  }
  slot.hidden = false;
}

async function loadBenchmarkSourceRegistry() {
  try {
    const [resp, tbResp] = await Promise.all([
      fetch("/data/benchmarks.json", { credentials: "omit" }),
      fetch("/data/track-b.v1.json", { credentials: "omit" }).catch(() => null),
    ]);
    if (tbResp && tbResp.ok) {
      const tbData = await tbResp.json();
      for (const w of tbData.workloads ?? []) {
        if (w.manifest) trackBByManifest.set(w.manifest, w);
      }
    }
    if (!resp.ok) return;
    const items = await resp.json();
    if (!Array.isArray(items)) return;
    for (const item of items) {
      if (item.pageSlug) benchmarkSourceMap.set(item.pageSlug, item);
      if (item["slug"] && !benchmarkSourceMap.has(item["slug"])) {
        benchmarkSourceMap.set(item["slug"], item);
      }
      if (item.id && !benchmarkSourceMap.has(item.id)) {
        benchmarkSourceMap.set(item.id, item);
      }
      if (item["route"]) benchmarkSourceByHref.set(item["route"], item);
    }
    const cardsContainer = document.getElementById("playground-cards");
    if (cardsContainer) {
      for (const config of PLAYGROUND_WORKLOADS) {
        const card = cardsContainer.querySelector(`.playground-card[data-slug="${config.slug}"]`);
        if (card) populateCardSourceLinks(card, config);
      }
    }
    renderHolisticOverview();
  } catch {
    // Source links remain optional when offline or unmounted in unit tests.
  }
}

const referenceStore = new Map();
let referenceSnapshotMeta = null;
const DEFAULT_REFERENCE_DISCLAIMER =
  "Showing offline reference numbers from standalone V8 CLI on Apple M4 Pro. These are kept separate from live browser results. Switch back to Live in this browser or click Quick Tour to run on your own machine.";

PLAYGROUND_WORKLOADS.forEach((cfg) => {
  const arch = classifyWorkloadArchetype(cfg.slug, cfg.category, "");
  suiteStore.set(cfg.slug, {
    workKey: cfg.slug,
    title: cfg.title,
    category: cfg.category,
    archetype: arch.id,
    archetypeLabel: arch.label,
    href: cfg.route,
    manual: Boolean(cfg.manual),
    source: "unmeasured",
    pipeline: null,
    engines: {},
    trackBVariants: [],
    refRecord: null,
    multilangBatch: null,
  });
  referenceStore.set(cfg.slug, {
    workKey: cfg.slug,
    title: cfg.title,
    category: cfg.category,
    archetype: arch.id,
    archetypeLabel: arch.label,
    href: cfg.route,
    manual: Boolean(cfg.manual),
    source: "unavailable",
    pipeline: null,
    engines: {},
    refRecord: null,
    multilangBatch: null,
  });
});

async function loadReferenceSnapshot() {
  try {
    const resp = await fetch("/data/reference-snapshot.v1.json", { credentials: "omit" });
    if (!resp.ok) return;
    const snap = await resp.json();
    if (!snap || !Array.isArray(snap.workloads)) return;
    referenceSnapshotMeta = snap.provenance || {
      scope: snap.scope || "standalone-v8-cli-reference",
      cpuModel: snap.cpuModel || "Apple M4 Pro",
      runtime: snap.runtime || "V8 14.9 CLI",
      nonBrowserDisclaimer: snap.nonBrowserDisclaimer || DEFAULT_REFERENCE_DISCLAIMER,
    };
    for (const rec of snap.workloads) {
      const key = rec.pageSlug || rec["slug"];
      const entry = referenceStore.get(key);
      if (!entry) continue;
      entry.refRecord = rec;
      entry.multilangBatch = rec.multilangBatch || null;
      if (rec.referenceStatus === "measured" && rec.kernelTimings) {
        const kt = rec.kernelTimings;
        const trackAKey = kt.wasmTrackAEngine || "c";
        const trackALabel = rec.measuredKernelNote
          ? `${kt.wasmTrackALabel} (${rec.measuredKernel})`
          : kt.wasmTrackALabel;
        const batchEng = rec.multilangBatch?.engines?.[trackAKey] || null;
        entry.source = "reference";
        entry.engines = {
          js: {
            label: "JavaScript (V8 CLI)",
            warmMs: kt.jsWarmMs,
            coldMs: kt.jsColdMs ?? null,
            bytes: 0,
            track: "A",
          },
          [trackAKey]: {
            label: trackALabel,
            warmMs: kt.wasmTrackAWarmMs,
            coldMs: batchEng?.coldInstantiateMs ?? null,
            bytes: batchEng?.binarySizeBytes ?? rec.primaryWasmBytes ?? 0,
            track: "A",
          },
          "c-opt": {
            label: kt.wasmSimdLabel,
            warmMs: kt.wasmSimdWarmMs,
            coldMs: null,
            bytes: rec.simdArtifactBytes ?? 0,
            track: "B",
            baselineKey: trackAKey,
            baselineWarmMs: kt.wasmTrackAWarmMs,
          },
        };
      } else {
        entry.source = "unavailable";
        entry.engines = {};
      }
    }
    renderHolisticOverview();
  } catch {
    // Reference snapshot remains optional when offline or unmounted in unit tests.
  }
}

function isTrackBEngineSelection(targetEngine) {
  return targetEngine === "best-opt" || String(targetEngine || "").endsWith("-opt");
}

function getWorkloadComparison(entry, targetEngine = "best") {
  let jsWarmMs = null;
  let wasmWarmMs = null;
  let wasmColdMs = null;
  let wasmBytes = 0;
  let engineLabel = "Wasm";

  const engines = entry.engines ?? {};
  const kernelJsWarm = engines.js?.warmMs > 0 ? engines.js.warmMs : null;
  const pipelineJsWarm = entry.pipeline?.jsWarmMs > 0 ? entry.pipeline.jsWarmMs : null;

  if (targetEngine === "pipeline") {
    // Strictly compare Worker Task Pipeline JS vs Worker Task Pipeline Wasm (same scope).
    jsWarmMs = pipelineJsWarm;
    if (entry.pipeline?.wasmWarmMs > 0) {
      wasmWarmMs = entry.pipeline.wasmWarmMs;
      wasmColdMs = entry.pipeline.wasmColdMs;
      wasmBytes = entry.pipeline.wasmBytes ?? 0;
      engineLabel = "Worker Wasm";
    }
  } else if (targetEngine === "js-opt") {
    // Track B JavaScript strictly compared against Track A JavaScript baseline.
    const optJs = engines["js-opt"];
    if (optJs?.warmMs > 0 && kernelJsWarm !== null) {
      jsWarmMs = kernelJsWarm;
      wasmWarmMs = optJs.warmMs;
      wasmColdMs = optJs.coldMs ?? null;
      wasmBytes = optJs.bytes ?? 0;
      engineLabel = optJs.label || "JavaScript Track B";
    }
  } else if (targetEngine === "best-opt") {
    // Track B Wasm strictly compared against its own Track A Wasm baseline (never mixed with Track A JS).
    const optCandidates = [];
    for (const [k, e] of Object.entries(engines)) {
      if (
        k !== "js" && k !== "js-opt" && !k.startsWith("js-") &&
        (e.track === "B" || k.endsWith("-opt")) && e.warmMs > 0
      ) {
        const baseKey = e.baselineKey || k.split("-")[0];
        const baseMs = e.baselineWarmMs > 0
          ? e.baselineWarmMs
          : (engines[baseKey]?.warmMs > 0 ? engines[baseKey].warmMs : null);
        if (baseMs !== null) {
          optCandidates.push({
            label: e.label,
            warmMs: e.warmMs,
            coldMs: e.coldMs,
            bytes: e.bytes ?? 0,
            baseMs,
          });
        }
      }
    }
    if (optCandidates.length > 0) {
      optCandidates.sort((a, b) => a.warmMs - b.warmMs);
      jsWarmMs = optCandidates[0].baseMs;
      wasmWarmMs = optCandidates[0].warmMs;
      wasmColdMs = optCandidates[0].coldMs;
      wasmBytes = optCandidates[0].bytes;
      engineLabel = optCandidates[0].label;
    }
  } else if (isTrackBEngineSelection(targetEngine)) {
    // Language-specific Track B Wasm (c-opt, cpp-opt, rs-opt) vs its Track A Wasm baseline.
    const optEng = engines[targetEngine];
    const baseKey = optEng?.baselineKey || targetEngine.replace(/-opt$/, "");
    const baseMs = optEng?.baselineWarmMs > 0
      ? optEng.baselineWarmMs
      : (engines[baseKey]?.warmMs > 0 ? engines[baseKey].warmMs : null);
    if (optEng?.warmMs > 0 && baseMs !== null) {
      jsWarmMs = baseMs;
      wasmWarmMs = optEng.warmMs;
      wasmColdMs = optEng.coldMs;
      wasmBytes = optEng.bytes ?? 0;
      engineLabel = optEng.label;
    }
  } else if (
    targetEngine !== "best" && engines[targetEngine]?.warmMs > 0 && kernelJsWarm !== null
  ) {
    jsWarmMs = kernelJsWarm;
    const e = engines[targetEngine];
    wasmWarmMs = e.warmMs;
    wasmColdMs = e.coldMs;
    wasmBytes = e.bytes ?? 0;
    engineLabel = e.label;
  } else if (
    targetEngine !== "best" &&
    entry.source === "reference" &&
    entry.multilangBatch?.jsBatchWarmMs > 0 &&
    entry.multilangBatch?.engines?.[targetEngine]?.batchWarmMs > 0
  ) {
    const batchEng = entry.multilangBatch.engines[targetEngine];
    jsWarmMs = entry.multilangBatch.jsBatchWarmMs;
    wasmWarmMs = batchEng.batchWarmMs;
    wasmColdMs = batchEng.coldInstantiateMs ?? null;
    wasmBytes = batchEng.binarySizeBytes ?? 0;
    engineLabel = `${batchEng.label} (batch)`;
  } else if (targetEngine === "best") {
    // targetEngine === "best": Prefer Kernel Compute Track A comparison when available;
    // fall back to Worker Task Pipeline comparison only when no kernel lane exists.
    const kernelCandidates = [];
    for (const [k, e] of Object.entries(engines)) {
      if (
        k !== "js" && !k.startsWith("js-") && e.track !== "B" && !k.endsWith("-opt") &&
        e.warmMs > 0
      ) {
        kernelCandidates.push({
          label: e.label,
          warmMs: e.warmMs,
          coldMs: e.coldMs,
          bytes: e.bytes ?? 0,
        });
      }
    }
    if (kernelCandidates.length > 0 && kernelJsWarm !== null) {
      jsWarmMs = kernelJsWarm;
      kernelCandidates.sort((a, b) => a.warmMs - b.warmMs);
      wasmWarmMs = kernelCandidates[0].warmMs;
      wasmColdMs = kernelCandidates[0].coldMs;
      wasmBytes = kernelCandidates[0].bytes;
      engineLabel = kernelCandidates[0].label;
    } else if (entry.pipeline?.wasmWarmMs > 0 && pipelineJsWarm !== null) {
      jsWarmMs = pipelineJsWarm;
      wasmWarmMs = entry.pipeline.wasmWarmMs;
      wasmColdMs = entry.pipeline.wasmColdMs;
      wasmBytes = entry.pipeline.wasmBytes ?? 0;
      engineLabel = "Worker Wasm";
    }
  }

  const speedup = (jsWarmMs > 0 && wasmWarmMs > 0) ? (jsWarmMs / wasmWarmMs) : null;
  return {
    jsWarmMs,
    wasmWarmMs,
    wasmColdMs,
    wasmBytes,
    speedup,
    engineLabel,
    hasData: jsWarmMs !== null && wasmWarmMs !== null,
  };
}

function selectPrimaryKernelRows(slug, mlData) {
  if (!mlData || typeof mlData !== "object") return [];
  if (slug === "image-editing-demo" && Array.isArray(mlData.luma_gaussian_pipeline)) {
    return mlData.luma_gaussian_pipeline;
  }
  if (slug === "image-flood-fill-demo" && Array.isArray(mlData.flood_fill)) {
    return mlData.flood_fill;
  }
  const firstKey = Object.keys(mlData)[0];
  return firstKey && Array.isArray(mlData[firstKey]) ? mlData[firstKey] : [];
}

function getBestTrackBSummary(item) {
  const variants = Array.isArray(item?.trackBVariants) ? item.trackBVariants : [];
  const valid = variants.filter((v) => v.warmMs > 0 && v.baselineWarmMs > 0);
  if (valid.length > 0) {
    const faster = valid.filter((v) => (v.speedup ?? 0) > 1);
    const pool = faster.length > 0 ? faster : valid;
    const sorted = [...pool].sort((a, b) => a.warmMs - b.warmMs);
    return sorted[0];
  }
  // Fallback for reference CLI entries that populate entry.engines
  const opt = getWorkloadComparison(item, "best-opt");
  if (opt.hasData) {
    return {
      key: "best-opt",
      label: opt.engineLabel,
      baselineKey: "track-a",
      baselineLabel: "Track A",
      warmMs: opt.wasmWarmMs,
      baselineWarmMs: opt.jsWarmMs,
      speedup: opt.speedup,
      source: null,
      baselineSource: null,
    };
  }
  return null;
}

function getFastestTrackBWasm(item) {
  const variants = Array.isArray(item?.trackBVariants) ? item.trackBVariants : [];
  const validWasm = variants.filter((v) =>
    v.warmMs > 0 && v.baselineWarmMs > 0 &&
    !String(v.key || "").startsWith("js-") && v.baselineKey !== "js"
  );
  if (validWasm.length > 0) {
    return [...validWasm].sort((a, b) => a.warmMs - b.warmMs)[0];
  }
  // Fallback for reference CLI entries (best-opt already filters out js-opt and sorts by warmMs).
  const opt = getWorkloadComparison(item, "best-opt");
  if (opt.hasData) {
    return {
      key: "best-opt",
      label: opt.engineLabel,
      baselineKey: "track-a",
      baselineLabel: "Track A",
      warmMs: opt.wasmWarmMs,
      baselineWarmMs: opt.jsWarmMs,
      speedup: opt.speedup,
      source: null,
      baselineSource: null,
    };
  }
  return null;
}

const overviewState = {
  dataSource: "live",
  archetype: "all",
  category: "all",
  search: "",
  engine: "best",
  metric: "speedup",
  sort: "speedup-desc",
  view: "all",
};

function geomMean(arr) {
  const valid = arr.filter((x) => typeof x === "number" && x > 0);
  if (valid.length === 0) return 0;
  const sumLogs = valid.reduce((acc, v) => acc + Math.log(v), 0);
  return Math.exp(sumLogs / valid.length);
}

function exportOverviewCsv(list, targetEngine, dataSource) {
  const scopeTag = dataSource === "reference"
    ? "standalone-v8-cli-reference-apple-m4-pro"
    : "live-browser-tab";
  const headers = [
    "Data_Source_Scope",
    "Workload",
    "Category",
    "Baseline_Warm_ms",
    "Target_Warm_ms",
    "Target_Engine",
    "Speedup_Ratio",
    "Wasm_Cold_ms",
    "Wasm_Bytes",
  ];
  const rows = list.map((w) => {
    const cmp = getWorkloadComparison(w, targetEngine);
    return [
      `"${scopeTag}"`,
      `"${w.title.replace(/"/g, '""')}"`,
      `"${w.category}"`,
      cmp.jsWarmMs ? cmp.jsWarmMs.toFixed(4) : "",
      cmp.wasmWarmMs ? cmp.wasmWarmMs.toFixed(4) : "",
      `"${cmp.engineLabel}"`,
      cmp.speedup ? cmp.speedup.toFixed(2) : "",
      cmp.wasmColdMs ? cmp.wasmColdMs.toFixed(4) : "",
      cmp.wasmBytes || "",
    ].join(",");
  });
  const csvContent = [headers.join(","), ...rows].join("\n");
  const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.setAttribute("href", url);
  link.setAttribute("download", `wasm-vs-js-${scopeTag}.csv`);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

let latestOverviewList = [];

function getSortStateForColumn(colKey) {
  const s = overviewState.sort;
  if (colKey === "title") {
    return s === "title-asc" ? "ascending" : s === "title-desc" ? "descending" : "none";
  }
  if (colKey === "category") return s === "category-asc" ? "ascending" : "none";
  if (colKey === "js") {
    return s === "js-asc" ? "ascending" : s === "js-desc" ? "descending" : "none";
  }
  if (colKey === "wasm") {
    return s === "wasm-asc" ? "ascending" : s === "wasm-desc" ? "descending" : "none";
  }
  if (colKey === "speedup") {
    return s === "speedup-asc" ? "ascending" : s === "speedup-desc" ? "descending" : "none";
  }
  if (colKey === "simd") {
    return (s === "simd-desc" || s === "reuse-desc") ? "descending" : "none";
  }
  if (colKey === "cold") {
    return s === "cold-asc" ? "ascending" : s === "cold-desc" ? "descending" : "none";
  }
  if (colKey === "bytes") {
    return s === "bytes-asc" ? "ascending" : s === "bytes-desc" ? "descending" : "none";
  }
  return "none";
}

function sortableHeaderHtml(colKey, label) {
  const ariaSort = getSortStateForColumn(colKey);
  const arrow = ariaSort === "ascending" ? "▲" : ariaSort === "descending" ? "▼" : "↕";
  return `<th class="sortable-th" scope="col" aria-sort="${ariaSort}">` +
    `<button type="button" class="th-sort" data-sort="${colKey}">` +
    `<span>${label}</span><span aria-hidden="true">${arrow}</span>` +
    `</button></th>`;
}

function ensureOverviewShell(container) {
  let toolbarEl = container.querySelector(".overview-toolbar");
  let bodyEl = container.querySelector("#playground-overview-body");
  if (toolbarEl && bodyEl) return { toolbarEl, bodyEl };

  const categories = Array.from(new Set(PLAYGROUND_WORKLOADS.map((w) => w.category))).sort();
  const archOptions = [
    ["all", "All 4 patterns"],
    ["simd", WORKLOAD_ARCHETYPES.simd.label],
    ["stateful", WORKLOAD_ARCHETYPES.stateful.label],
    ["memory", WORKLOAD_ARCHETYPES.memory.label],
    ["dom", WORKLOAD_ARCHETYPES.dom.label],
  ].map(([val, lbl]) => `<option value="${val}">${escHtml(lbl)}</option>`).join("");

  const catOptions = ['<option value="all">All categories</option>']
    .concat(categories.map((c) => `<option value="${escHtml(c)}">${escHtml(c)}</option>`))
    .join("");

  container.innerHTML = `
    <div class="overview-toolbar">
      <div class="ov-control-group">
        <label for="ov-data-source">Data source:
          <select id="ov-data-source">
            <option value="live">Live in this browser</option>
            <option value="reference">Reference CLI snapshot (M4 Pro)</option>
          </select>
        </label>
        <label for="ov-archetype">Pattern:
          <select id="ov-archetype">${archOptions}</select>
        </label>
        <label for="ov-category">Category:
          <select id="ov-category">${catOptions}</select>
        </label>
        <label for="ov-search">Search:
          <input type="search" id="ov-search" placeholder="Filter workloads...">
        </label>
        <label for="ov-engine">Compare engine:
          <select id="ov-engine">
            <optgroup label="Group 1: JS vs Raw WAT">
              <option value="wat">Raw WAT (handwritten)</option>
            </optgroup>
            <optgroup label="Group 2: Track A (Controlled Compilers)">
              <option value="best">Fastest Track A compiler</option>
              <option value="pipeline">Worker pipeline (full task)</option>
              <option value="c">C / Wasm</option>
              <option value="cpp">C++ / Wasm</option>
              <option value="rs">Rust / Wasm</option>
              <option value="asc">AssemblyScript (no GC)</option>
              <option value="asc-gc">AssemblyScript GC (bundled)</option>
              <option value="go">Go / Wasm (bundled GC)</option>
              <option value="dart">Dart / WasmGC</option>
            </optgroup>
            <optgroup label="Group 3: Track B (SIMD &amp; Tuned)">
              <option value="best-opt">Fastest Wasm Track B (SIMD / tiled)</option>
              <option value="js-opt">JavaScript Track B (i/k/j / unrolled)</option>
              <option value="rs-opt">Rust Track B (SIMD / tuned)</option>
              <option value="c-opt">C Track B (SIMD / tuned)</option>
              <option value="cpp-opt">C++ Track B (SIMD / tuned)</option>
            </optgroup>
          </select>
        </label>
        <label for="ov-sort">Sort:
          <select id="ov-sort">
            <option value="speedup-desc">Speedup: High to Low</option>
            <option value="speedup-asc">Speedup: Low to High</option>
            <option value="simd-desc">SIMD128 Speedup: High to Low</option>
            <option value="reuse-desc">Arena Reuse Gain: High to Low</option>
            <option value="wasm-asc">Wasm Time: Fastest First</option>
            <option value="js-desc">JS Time: Slowest First</option>
            <option value="title-asc">Name: A to Z</option>
            <option value="category-asc">Category: A to Z</option>
          </select>
        </label>
      </div>
      <div class="ov-action-group">
        <div class="ov-view-group" role="group" aria-label="Overview layout">
          <button type="button" class="btn-ov-view" data-view="all">All</button>
          <button type="button" class="btn-ov-view" data-view="charts">Charts</button>
          <button type="button" class="btn-ov-view" data-view="table">Table</button>
        </div>
        <button type="button" id="ov-run-tour" class="btn-ov-run">▶ Quick Tour (6 workloads)</button>
        <button type="button" id="ov-run-filtered" class="btn-ov-secondary">▶ Run Filtered</button>
        <button type="button" id="ov-export-csv" class="btn-ov-secondary">Export CSV</button>
      </div>
    </div>
    <div id="playground-overview-body"></div>
  `;

  toolbarEl = container.querySelector(".overview-toolbar");
  bodyEl = container.querySelector("#playground-overview-body");

  toolbarEl.querySelector("#ov-data-source")?.addEventListener("change", (e) => {
    overviewState.dataSource = e.target.value;
    renderHolisticOverview();
  });
  toolbarEl.querySelector("#ov-archetype")?.addEventListener("change", (e) => {
    overviewState.archetype = e.target.value;
    renderHolisticOverview();
  });
  toolbarEl.querySelector("#ov-category")?.addEventListener("change", (e) => {
    overviewState.category = e.target.value;
    renderHolisticOverview();
  });
  toolbarEl.querySelector("#ov-search")?.addEventListener("input", (e) => {
    overviewState.search = e.target.value;
    renderHolisticOverview();
  });
  toolbarEl.querySelector("#ov-engine")?.addEventListener("change", (e) => {
    overviewState.engine = e.target.value;
    renderHolisticOverview();
  });
  toolbarEl.querySelector("#ov-sort")?.addEventListener("change", (e) => {
    overviewState.sort = e.target.value;
    renderHolisticOverview();
  });
  toolbarEl.querySelectorAll(".btn-ov-view").forEach((btn) => {
    btn.addEventListener("click", () => {
      overviewState.view = btn.dataset.view;
      renderHolisticOverview();
    });
  });
  toolbarEl.querySelector("#ov-export-csv")?.addEventListener("click", () => {
    exportOverviewCsv(latestOverviewList, overviewState.engine, overviewState.dataSource);
  });
  const runTourToolbarBtn = toolbarEl.querySelector("#ov-run-tour");
  if (runTourToolbarBtn) {
    runTourToolbarBtn.addEventListener("click", () => {
      runQuickTour(runTourToolbarBtn);
    });
  }
  const runFilteredBtn = toolbarEl.querySelector("#ov-run-filtered");
  if (runFilteredBtn) {
    runFilteredBtn.addEventListener("click", async () => {
      overviewState.dataSource = "live";
      const iterSelect = document.getElementById("pg-iterations");
      const iterations = Number(iterSelect ? iterSelect.value : 30);
      const runnable = latestOverviewList.filter((w) => !w.manual);
      if (runnable.length === 0) return;

      const batchBtns = [
        runFilteredBtn,
        document.getElementById("pg-run-tour"),
        document.getElementById("pg-run-all"),
        document.getElementById("ov-run-tour"),
      ].filter(Boolean);
      batchBtns.forEach((b) => {
        b.disabled = true;
      });

      const progress = createBatchProgressController({
        total: runnable.length,
        label: "Running filtered",
        iterations,
      });
      let completed = 0;
      try {
        for (const item of runnable) {
          if (progress.isCancelled()) break;
          progress.startItem(completed + 1, item.title);
          const cfg = PLAYGROUND_WORKLOADS.find((w) => w.slug === item.workKey);
          const card = document.querySelector(`.playground-card[data-slug="${item.workKey}"]`);
          if (cfg && card) {
            const res = await runBenchmarkForCard(cfg, card, iterations, {
              onStage: (info) => progress.updateStage(info),
              shouldCancel: () => progress.isCancelled(),
            });
            if (res.cancelled) break;
          }
          completed++;
          progress.completeItem(completed);
        }
        progress.finish(
          progress.isCancelled()
            ? `Filtered run stopped after ${completed}/${runnable.length} workloads (${progress.elapsedText()}).`
            : `Filtered run complete: ${completed}/${runnable.length} workloads measured in ${progress.elapsedText()}.`,
        );
      } finally {
        batchBtns.forEach((b) => {
          b.disabled = false;
        });
      }
    });
  }

  return { toolbarEl, bodyEl };
}

function renderHolisticOverview() {
  const container = document.getElementById("playground-overview");
  if (!container) return;

  const { toolbarEl, bodyEl } = ensureOverviewShell(container);

  const isRefMode = overviewState.dataSource === "reference";
  const isTrackBMode = isTrackBEngineSelection(overviewState.engine);
  const activeStore = isRefMode ? referenceStore : suiteStore;

  let list = Array.from(activeStore.values());
  if (overviewState.archetype !== "all") {
    list = list.filter((w) => w.archetype === overviewState.archetype);
  }
  if (overviewState.category !== "all") {
    list = list.filter((w) => w.category === overviewState.category);
  }
  if (overviewState.search) {
    const q = overviewState.search.toLowerCase().trim();
    list = list.filter((w) =>
      w.title.toLowerCase().includes(q) ||
      w.category.toLowerCase().includes(q) ||
      (w.archetypeLabel || "").toLowerCase().includes(q) ||
      w.workKey.toLowerCase().includes(q)
    );
  }

  list.sort((a, b) => {
    const cmpA = getWorkloadComparison(a, overviewState.engine);
    const cmpB = getWorkloadComparison(b, overviewState.engine);
    switch (overviewState.sort) {
      case "speedup-desc": {
        const sA = cmpA.speedup ?? -1;
        const sB = cmpB.speedup ?? -1;
        return sB - sA;
      }
      case "speedup-asc": {
        const sA = cmpA.speedup ?? 999999;
        const sB = cmpB.speedup ?? 999999;
        return sA - sB;
      }
      case "simd-desc": {
        const simdA = a.refRecord?.simdSpeedup ?? -1;
        const simdB = b.refRecord?.simdSpeedup ?? -1;
        return simdB - simdA;
      }
      case "reuse-desc": {
        const rA = a.refRecord?.arenaReuseSpeedup ?? -1;
        const rB = b.refRecord?.arenaReuseSpeedup ?? -1;
        return rB - rA;
      }
      case "wasm-asc": {
        const tA = cmpA.wasmWarmMs ?? 999999;
        const tB = cmpB.wasmWarmMs ?? 999999;
        return tA - tB;
      }
      case "wasm-desc": {
        const tA = cmpA.wasmWarmMs ?? -1;
        const tB = cmpB.wasmWarmMs ?? -1;
        return tB - tA;
      }
      case "js-asc": {
        const jA = cmpA.jsWarmMs ?? 999999;
        const jB = cmpB.jsWarmMs ?? 999999;
        return jA - jB;
      }
      case "js-desc": {
        const jA = cmpA.jsWarmMs ?? -1;
        const jB = cmpB.jsWarmMs ?? -1;
        return jB - jA;
      }
      case "cold-asc": {
        const cA = cmpA.wasmColdMs ?? 999999;
        const cB = cmpB.wasmColdMs ?? 999999;
        return cA - cB;
      }
      case "cold-desc": {
        const cA = cmpA.wasmColdMs ?? -1;
        const cB = cmpB.wasmColdMs ?? -1;
        return cB - cA;
      }
      case "bytes-asc": {
        const bA = cmpA.wasmBytes || 999999999;
        const bB = cmpB.wasmBytes || 999999999;
        return bA - bB;
      }
      case "bytes-desc": {
        const bA = cmpA.wasmBytes || -1;
        const bB = cmpB.wasmBytes || -1;
        return bB - bA;
      }
      case "title-asc":
        return a.title.localeCompare(b.title);
      case "title-desc":
        return b.title.localeCompare(a.title);
      case "category-asc":
        return a.category.localeCompare(b.category) || a.title.localeCompare(b.title);
      default:
        return 0;
    }
  });

  latestOverviewList = list;

  // Sync persistent toolbar controls without destroying focus on #ov-search.
  const dsSel = toolbarEl.querySelector("#ov-data-source");
  if (dsSel && dsSel.value !== overviewState.dataSource) dsSel.value = overviewState.dataSource;
  const archSel = toolbarEl.querySelector("#ov-archetype");
  if (archSel && archSel.value !== overviewState.archetype) archSel.value = overviewState.archetype;
  const catSel = toolbarEl.querySelector("#ov-category");
  if (catSel && catSel.value !== overviewState.category) catSel.value = overviewState.category;
  const engSel = toolbarEl.querySelector("#ov-engine");
  if (engSel && engSel.value !== overviewState.engine) engSel.value = overviewState.engine;
  const sortSel = toolbarEl.querySelector("#ov-sort");
  if (sortSel && sortSel.value !== overviewState.sort) sortSel.value = overviewState.sort;
  const searchEl = toolbarEl.querySelector("#ov-search");
  if (searchEl && document.activeElement !== searchEl && searchEl.value !== overviewState.search) {
    searchEl.value = overviewState.search;
  }
  toolbarEl.querySelectorAll(".btn-ov-view").forEach((btn) => {
    const active = btn.dataset.view === overviewState.view;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", String(active));
  });
  const runFilteredBtn = toolbarEl.querySelector("#ov-run-filtered");
  if (runFilteredBtn) {
    runFilteredBtn.textContent = `▶ Run Filtered (${list.filter((w) => !w.manual).length})`;
  }

  const measured = list.filter((w) => getWorkloadComparison(w, overviewState.engine).hasData);
  const speedups = measured
    .map((w) => getWorkloadComparison(w, overviewState.engine).speedup)
    .sort((a, b) => a - b);
  const medianSpeedup = speedups.length > 0 ? speedups[Math.floor(speedups.length / 2)] : 0;
  const peakItem = measured.reduce((best, w) => {
    const cmp = getWorkloadComparison(w, overviewState.engine);
    return (!best || (cmp.speedup ?? 0) > (best.speedup ?? 0))
      ? { title: w.title, speedup: cmp.speedup }
      : best;
  }, null);
  const wasmFaster =
    measured.filter((w) => (getWorkloadComparison(w, overviewState.engine).speedup ?? 0) >= 1.05)
      .length;
  const jsFaster =
    measured.filter((w) => (getWorkloadComparison(w, overviewState.engine).speedup ?? 0) <= 0.95)
      .length;
  const evenCount = measured.length - wasmFaster - jsFaster;
  const simdOver105Count = isRefMode
    ? list.filter((w) => (w.refRecord?.simdSpeedup ?? 0) >= 1.05).length
    : 0;

  const disclaimerText = referenceSnapshotMeta?.nonBrowserDisclaimer ||
    DEFAULT_REFERENCE_DISCLAIMER;
  const referenceScopeBannerHtml = isRefMode
    ? `<div class="notice" id="ov-reference-scope-banner" role="status">
        <span class="source-badge reference">Reference CLI</span>
        <strong>${escHtml(disclaimerText)}</strong>
        <span class="muted"> Provenance: <code>${escHtml(
      referenceSnapshotMeta?.cpuModel || "Apple M4 Pro",
    )}</code> · <code>V8 CLI (non-browser)</code> · <a class="commit-link" href="/data/reference-snapshot.v1.json" target="_blank" rel="noopener">reference-snapshot.v1.json →</a></span>
      </div>`
    : "";

  const trackBScopeBannerHtml = isTrackBMode
    ? `<p class="notice">
        <strong>Track B optimization view:</strong> Ratios below compare each Track B variant against that same language's Track A baseline, never pooled with Track A cross-language ratios.
      </p>`
    : "";

  // Build KPI Strip (include both Track A default LLM output and Track B optimized Wasm & JS vs JS)
  const trackBMeasured = list
    .map((w) => ({ item: w, best: getBestTrackBSummary(w) }))
    .filter((x) => x.best && x.best.speedup > 0);
  const trackBSpeedups = trackBMeasured.map((x) => x.best.speedup).sort((a, b) => a - b);
  const medianTrackBGain = trackBSpeedups.length > 0
    ? trackBSpeedups[Math.floor(trackBSpeedups.length / 2)]
    : 0;
  const peakTrackB = trackBMeasured.reduce(
    (best, x) => (!best || x.best.speedup > best.best.speedup ? x : best),
    null,
  );

  // Track B Wasm vs Track A JS (for direct Track A vs Track B top-level comparison)
  const trackBVsJsEntries = list
    .map((w) => {
      const jsMs = w.engines?.js?.warmMs > 0 ? w.engines.js.warmMs : null;
      const tbWasm = getFastestTrackBWasm(w);
      if (!jsMs || !tbWasm || !(tbWasm.warmMs > 0)) return null;
      return {
        title: w.title,
        label: tbWasm.label,
        speedup: jsMs / tbWasm.warmMs,
      };
    })
    .filter(Boolean);
  const tbVsJsRatios = trackBVsJsEntries.map((x) => x.speedup).sort((a, b) => a - b);
  const medianTrackBVsJs = tbVsJsRatios.length > 0
    ? tbVsJsRatios[Math.floor(tbVsJsRatios.length / 2)]
    : 0;
  const peakTrackBVsJs = trackBVsJsEntries.reduce(
    (best, x) => (!best || x.speedup > best.speedup ? x : best),
    null,
  );
  const tbWasmFasterVsJs = trackBVsJsEntries.filter((x) => x.speedup >= 1.05).length;

  // Track B JavaScript (js-opt) vs Track A JavaScript
  const trackBJsEntries = list
    .map((w) => {
      const variants = Array.isArray(w.trackBVariants) ? w.trackBVariants : [];
      const jsVar = variants.find((v) =>
        (v.key === "js-opt" || v.baselineKey === "js") && v.warmMs > 0 && v.baselineWarmMs > 0
      );
      if (jsVar) {
        return { title: w.title, speedup: jsVar.speedup, label: jsVar.label };
      }
      const jsOptCmp = getWorkloadComparison(w, "js-opt");
      return jsOptCmp.hasData
        ? { title: w.title, speedup: jsOptCmp.speedup, label: jsOptCmp.engineLabel }
        : null;
    })
    .filter(Boolean);
  const peakTrackBJs = trackBJsEntries.reduce(
    (best, x) => (!best || x.speedup > best.speedup ? x : best),
    null,
  );

  const showDualTrackKpis = !isTrackBMode && overviewState.engine === "best";

  const kpiSubMatched = isRefMode
    ? `${measured.length} offline CLI reference (${trackBVsJsEntries.length} with Track B)`
    : (measured.length === 0
      ? "0 measured in this tab so far"
      : `${measured.length} measured · ${trackBVsJsEntries.length} Track B Wasm${
        trackBJsEntries.length > 0 ? ` · ${trackBJsEntries.length} Track B JS` : ""
      }`);

  const kpiRatioLabel = isTrackBMode
    ? "Median Track B Speedup"
    : showDualTrackKpis
    ? "Median Ratio vs JS"
    : "Median Ratio vs JS";
  const kpiRatioValHtml = showDualTrackKpis
    ? `<strong class="kpi-val kpi-dual">
        <span class="kpi-track-a">${medianSpeedup ? medianSpeedup.toFixed(2) + "×" : "—"}</span>
        <span class="kpi-track-tag">A</span>
        <span aria-hidden="true">/</span>
        <span class="kpi-track-b">${medianTrackBVsJs ? medianTrackBVsJs.toFixed(2) + "×" : "—"}</span>
        <span class="kpi-track-tag">B</span>
      </strong>`
    : `<strong class="kpi-val">${medianSpeedup ? medianSpeedup.toFixed(2) + "×" : "—"}</strong>`;
  const kpiRatioSub = isTrackBMode
    ? "Track B vs own Track A baseline"
    : showDualTrackKpis
    ? `Track A default LLM (n=${measured.length}) · Track B Wasm vs JS (n=${trackBVsJsEntries.length})`
    : overviewState.engine.toUpperCase() + " vs JS";

  const kpiPeakValHtml = showDualTrackKpis
    ? `<strong class="kpi-val kpi-dual">
        <span class="kpi-track-a">${peakItem?.speedup ? peakItem.speedup.toFixed(2) + "×" : "—"}</span>
        <span class="kpi-track-tag">A</span>
        <span aria-hidden="true">/</span>
        <span class="kpi-track-b">${
      peakTrackBVsJs?.speedup ? peakTrackBVsJs.speedup.toFixed(2) + "×" : "—"
    }</span>
        <span class="kpi-track-tag">B</span>
      </strong>`
    : `<strong class="kpi-val">${peakItem?.speedup ? peakItem.speedup.toFixed(2) + "×" : "—"}</strong>`;
  const kpiPeakSub = showDualTrackKpis
    ? (peakItem?.title || peakTrackBVsJs?.title
      ? `A: ${escHtml((peakItem?.title ?? "—").slice(0, 18))} · B: ${
        escHtml((peakTrackBVsJs?.title ?? "—").slice(0, 18))
      }`
      : "Run Quick Tour to populate")
    : (peakItem?.title ? escHtml(peakItem.title.slice(0, 24)) : "Run Quick Tour to populate");

  const kpiSplitLabel = isTrackBMode ? "Track B Gain Split" : "Faster Than JS Split";
  const kpiSplitVal = isTrackBMode
    ? `${wasmFaster} ≥1.05× / ${measured.length - wasmFaster} neutral`
    : showDualTrackKpis && trackBVsJsEntries.length > 0
    ? `${wasmFaster} A / ${tbWasmFasterVsJs} B Wasm`
    : `${wasmFaster} Wasm / ${jsFaster} JS`;
  const kpiSplitSub = isTrackBMode
    ? `${evenCount} within ±5%`
    : showDualTrackKpis && trackBVsJsEntries.length > 0
    ? `Track A: ${wasmFaster} Wasm, ${jsFaster} JS, ${evenCount} ±5% · Track B: ${tbWasmFasterVsJs}/${trackBVsJsEntries.length} ≥1.05×`
    : (isRefMode
      ? `${evenCount} within ±5% · ${simdOver105Count} SIMD ≥1.05×`
      : `${evenCount} within ±5%`);

  const kpiTrackBValHtml = trackBJsEntries.length > 0
    ? `<strong class="kpi-val kpi-dual">
        <span class="kpi-track-b">${medianTrackBGain ? medianTrackBGain.toFixed(2) + "×" : "—"}</span>
        <span class="kpi-track-tag">Wasm</span>
        <span aria-hidden="true">·</span>
        <span>${peakTrackBJs ? peakTrackBJs.speedup.toFixed(2) + "×" : "—"}</span>
        <span class="kpi-track-tag">JS Opt</span>
      </strong>`
    : `<strong class="kpi-val kpi-track-b">${
      medianTrackBGain ? medianTrackBGain.toFixed(2) + "×" : "—"
    }</strong>`;
  const kpiTrackBSub = trackBMeasured.length > 0
    ? `${trackBMeasured.length} vs own Track A (peak ${peakTrackB.best.speedup.toFixed(2)}×)${
      trackBJsEntries.length > 0
        ? ` · ${trackBJsEntries.length} Track B JS`
        : " · 6 js-opt Track B JS exist"
    }`
    : "62 Wasm + 6 JS (js-opt) run with Track A";

  const kpiStripHtml = `
    <div class="overview-kpis">
      <div class="kpi-card">
        <span class="kpi-label">Workloads Matched</span>
        <strong class="kpi-val">${list.length} / ${PLAYGROUND_WORKLOADS.length}</strong>
        <span class="kpi-sub">${kpiSubMatched}</span>
      </div>
      <div class="kpi-card">
        <span class="kpi-label">${kpiRatioLabel}</span>
        ${kpiRatioValHtml}
        <span class="kpi-sub">${kpiRatioSub}</span>
      </div>
      <div class="kpi-card">
        <span class="kpi-label">Peak Ratio vs JS</span>
        ${kpiPeakValHtml}
        <span class="kpi-sub">${kpiPeakSub}</span>
      </div>
      <div class="kpi-card">
        <span class="kpi-label">${kpiSplitLabel}</span>
        <strong class="kpi-val">${kpiSplitVal}</strong>
        <span class="kpi-sub">${kpiSplitSub}</span>
      </div>
      <div class="kpi-card">
        <span class="kpi-label">Track B Gain (vs Own Track A)</span>
        ${kpiTrackBValHtml}
        <span class="kpi-sub">${kpiTrackBSub}</span>
      </div>
    </div>
  `;

  // Build Charts Grid
  let chartsGridHtml = "";
  if (overviewState.view !== "table") {
    if (measured.length === 0) {
      chartsGridHtml = isRefMode && overviewState.engine === "pipeline"
        ? `
        <div class="notice">
          <strong>Worker pipeline numbers require a live browser Web Worker.</strong>
          Offline CLI reference runs measure pre-instantiated kernels without browser worker IPC. Pick <strong>Fastest Track A compiler</strong> above, or switch Data source to <strong>Live in this browser</strong>.
        </div>
      `
        : `
        <div class="notice">
          <strong>0 of ${list.length} workloads measured in this tab so far.</strong>
          Click <strong>▶ Quick Tour (6 workloads)</strong> above to measure 6 representative workloads in ~15 seconds, click <strong>▶ Run</strong> on any row below, or
          <button type="button" id="ov-switch-reference" class="btn-ov-secondary">View Reference CLI Snapshot (45 workloads)</button>
        </div>
      `;
    } else {
      // Chart 1: Paired/grouped workload execution comparison (JS vs Fastest Track A vs Fastest Track B)
      const shortEngineTag = (label) => {
        const s = String(label || "Wasm");
        if (/raw wat|^wat\b/i.test(s)) return "WAT";
        if (/rust/i.test(s)) return "Rust";
        if (/c\+\+/i.test(s)) return "C++";
        if (/assemblyscript.*gc|asc-gc/i.test(s)) return "AS-GC";
        if (/assemblyscript/i.test(s)) return "ASC";
        if (/^go\b|go \/ wasm/i.test(s)) return "Go";
        if (/dart/i.test(s)) return "Dart";
        if (/kotlin/i.test(s)) return "Kotlin";
        if (/^c\b|\bc\s*[\(\/]|^c\s+simd/i.test(s)) return "C";
        if (/js|javascript/i.test(s)) return "JS Opt";
        if (/worker/i.test(s)) return "Wasm";
        return s.length > 6 ? s.slice(0, 6) : s;
      };
      const topWorkloads = measured.slice(0, 10);
      const showThreeSeries = !isTrackBMode && overviewState.engine === "best";
      const baseTag = isTrackBMode ? "Track A" : "JS";
      const baseKind = isTrackBMode && overviewState.engine !== "js-opt" ? "wasm" : "js";
      const candKind = isTrackBMode ? "track-b" : "wasm";
      const groupedRows = topWorkloads.map((w) => {
        const cmp = getWorkloadComparison(w, overviewState.engine);
        const tag = shortEngineTag(cmp.engineLabel);
        const ratioNote = cmp.speedup
          ? (cmp.speedup >= 1.05
            ? `${cmp.speedup.toFixed(1)}× faster`
            : cmp.speedup <= 0.95
            ? `${(1 / cmp.speedup).toFixed(1)}× slower`
            : "~parity")
          : "";
        if (showThreeSeries) {
          const isWorkerOnly = cmp.engineLabel === "Worker Wasm";
          const bestTbWasm = isWorkerOnly ? null : getFastestTrackBWasm(w);
          const tagA = isWorkerOnly ? "Worker" : `A · ${tag}`;
          const bars = [
            {
              tag: "JS",
              label: "JavaScript (Track A)",
              valueMs: cmp.jsWarmMs,
              kind: "js",
            },
            {
              tag: tagA,
              label: isWorkerOnly ? "Worker Wasm" : `${cmp.engineLabel} (Track A)`,
              valueMs: cmp.wasmWarmMs,
              kind: "wasm",
            },
          ];
          let subtitle = isWorkerOnly
            ? (ratioNote ? `Worker · ${ratioNote}` : "Worker Wasm")
            : (cmp.speedup
              ? `A: ${cmp.speedup.toFixed(1)}× vs JS (no Track B)`
              : `Track A · ${tag}`);
          if (bestTbWasm && bestTbWasm.warmMs > 0) {
            const tagB = `B · ${shortEngineTag(bestTbWasm.label)}`;
            bars.push({
              tag: tagB,
              label: `${bestTbWasm.label} (Track B)`,
              valueMs: bestTbWasm.warmMs,
              kind: "track-b",
            });
            if (cmp.jsWarmMs > 0 && cmp.wasmWarmMs > 0) {
              const aVsJs = cmp.jsWarmMs / cmp.wasmWarmMs;
              const bVsJs = cmp.jsWarmMs / bestTbWasm.warmMs;
              subtitle = `A: ${aVsJs.toFixed(1)}× · B: ${bVsJs.toFixed(1)}× vs JS`;
            }
          }
          return {
            title: w.title,
            subtitle,
            bars,
          };
        }
        return {
          title: w.title,
          subtitle: ratioNote ? `vs ${cmp.engineLabel} · ${ratioNote}` : `vs ${cmp.engineLabel}`,
          bars: [
            {
              tag: baseTag,
              label: isTrackBMode ? "Track A Baseline" : "JavaScript",
              valueMs: cmp.jsWarmMs,
              kind: baseKind,
            },
            {
              tag: isTrackBMode ? `B · ${tag}` : (overviewState.engine === "pipeline" ? tag : `A · ${tag}`),
              label: cmp.engineLabel,
              valueMs: cmp.wasmWarmMs,
              kind: candKind,
            },
          ],
        };
      });

      const targetSeriesLabel = isTrackBMode
        ? `Track B (${overviewState.engine.toUpperCase()})`
        : (overviewState.engine === "best"
          ? "Fastest Track A Wasm"
          : overviewState.engine === "pipeline"
          ? "Worker Wasm"
          : `${overviewState.engine.toUpperCase()} (Track A)`);

      const leftChartTitle = isTrackBMode
        ? `Track B Execution: Track A Baseline vs ${overviewState.engine.toUpperCase()}`
        : showThreeSeries
        ? `Workload Execution: JS vs Fastest Track A vs Fastest Track B${
          isRefMode ? " (Reference CLI)" : ""
        }`
        : `Workload Execution: JS vs ${targetSeriesLabel}${isRefMode ? " (Reference CLI)" : ""}`;

      const leftChartLegend = showThreeSeries
        ? [
          { label: "JavaScript", kind: "js" },
          { label: "Fastest Track A Wasm", kind: "wasm" },
          { label: "Fastest Track B Wasm", kind: "track-b" },
        ]
        : [
          { label: isTrackBMode ? "Track A Baseline" : "JavaScript", kind: baseKind },
          { label: targetSeriesLabel, kind: candKind },
        ];

      const leftChartCaption = showThreeSeries
        ? (isRefMode
          ? "Each band compares JS, the fastest Track A Wasm baseline, and the fastest Track B Wasm optimization (when present) on the same workload (standalone V8 CLI on Apple M4 Pro, lower is faster)."
          : "Each band compares JS, the fastest Track A Wasm baseline, and the fastest Track B Wasm optimization (when present) on the same workload (warm median in ms, lower is faster).")
        : (isRefMode
          ? "Each banded pair compares JS against Track A Wasm on the same workload (standalone V8 CLI on Apple M4 Pro, lower is faster)."
          : "Each banded pair compares the baseline against the selected target on the same workload (warm median in ms, lower is faster).");

      const leftChartHtml = groupedRows.length > 0
        ? groupedBarChartSvg(groupedRows, {
          title: leftChartTitle,
          legend: leftChartLegend,
          caption: leftChartCaption,
        })
        : '<p class="notice">No measured workloads match the current filter.</p>';

      // Chart 2: Paired-ratio-normalized cross-language aggregate (strictly Track A).
      const crossLangDefs = [
        { key: "js", label: "JavaScript (V8)", kind: "js" },
        { key: "wat", label: "Raw WAT", kind: "wasm" },
        { key: "c", label: "C / Wasm", kind: "wasm" },
        { key: "cpp", label: "C++ / Wasm", kind: "wasm" },
        { key: "rs", label: "Rust / Wasm", kind: "wasm" },
        { key: "asc", label: "AssemblyScript", kind: "wasm" },
        { key: "asc-gc", label: "AS (Bundled GC)", kind: "wasm" },
        { key: "go", label: "Go (Bundled GC)", kind: "wasm" },
        { key: "dart", label: "Dart / WasmGC", kind: "wasm" },
      ];
      const allMeasuredEntries = list.filter((w) =>
        typeof w.engines?.js?.warmMs === "number" && w.engines.js.warmMs > 0
      );
      const anchorJsMs = geomMean(allMeasuredEntries.map((w) => w.engines.js.warmMs));
      const crossLangRows = [];
      if (anchorJsMs > 0) {
        crossLangRows.push({
          label: `JavaScript (n=${allMeasuredEntries.length})`,
          valueMs: anchorJsMs,
          kind: "js",
        });
        crossLangDefs.filter((d) => d.key !== "js").forEach((d) => {
          const pairedRatios = [];
          allMeasuredEntries.forEach((w) => {
            const jsM = w.engines?.js?.warmMs;
            const engM = w.engines?.[d.key]?.warmMs;
            if (typeof jsM === "number" && jsM > 0 && typeof engM === "number" && engM > 0) {
              pairedRatios.push(jsM / engM);
            } else if (
              isRefMode &&
              typeof w.multilangBatch?.engines?.[d.key]?.pairedRatioVsJs === "number" &&
              w.multilangBatch.engines[d.key].pairedRatioVsJs > 0
            ) {
              pairedRatios.push(w.multilangBatch.engines[d.key].pairedRatioVsJs);
            }
          });
          if (pairedRatios.length > 0) {
            const gRatio = geomMean(pairedRatios);
            crossLangRows.push({
              label: `${d.label} (${gRatio.toFixed(2)}×, n=${pairedRatios.length})`,
              valueMs: anchorJsMs / gRatio,
              kind: d.kind,
            });
          }
        });
      }

      const rightChartHtml = crossLangRows.length > 1
        ? barChartSvg(crossLangRows, {
          title: `Paired Cross-Language Kernel Aggregate (Track A${
            isRefMode ? " · Reference CLI" : ""
          })`,
          caption:
            "Normalized equivalent duration (anchor JS geomMean / paired JS-to-engine geomMean); n shows paired workloads per toolchain so missing cells never skew averages.",
        })
        : '<p class="notice">Cross-language measurements loading...</p>';

      let trackBOverviewChartHtml = "";
      if (!isTrackBMode && trackBMeasured.length > 0) {
        const tbGroups = [...trackBMeasured]
          .sort((a, b) => b.best.speedup - a.best.speedup)
          .slice(0, 12)
          .map(({ item, best }) => ({
            title: item.title,
            subtitle: `${best.label} · ${best.speedup.toFixed(2)}× vs ${best.baselineLabel}`,
            bars: [
              {
                tag: "Track A",
                label: `${best.baselineLabel} (Track A baseline)`,
                valueMs: best.baselineWarmMs,
                kind: best.baselineKey === "js" ? "js" : "wasm",
              },
              {
                tag: "Track B",
                label: `${best.label} (Track B optimized)`,
                valueMs: best.warmMs,
                kind: "track-b",
              },
            ],
          }));
        const hasJsBaselineTb = tbGroups.some((g) => g.bars[0].kind === "js");
        const tbLegend = [
          { label: "Track A (controlled baseline)", kind: "wasm" },
          ...(hasJsBaselineTb ? [{ label: "Track A JS baseline", kind: "js" }] : []),
          { label: "Track B (target-specific optimization)", kind: "track-b" },
        ];
        trackBOverviewChartHtml = `
          <div class="wvj-chart-cell">
            ${
          groupedBarChartSvg(tbGroups, {
            title: `Track A Baseline vs Fastest Track B Optimization (${
              isRefMode ? "Reference CLI" : "Live in This Tab"
            })`,
            legend: tbLegend,
            caption:
              "Each banded pair compares a workload's Track B optimization against that same language's Track A baseline (lower is faster).",
          })
        }
          </div>
        `;
      }

      chartsGridHtml = `
        <div class="wvj-chart-grid">
          <div class="wvj-chart-cell">${leftChartHtml}</div>
          <div class="wvj-chart-cell">${rightChartHtml}</div>
          ${trackBOverviewChartHtml}
        </div>
      `;
    }
  }

  // Build Master Comparison Table
  let tableHtml = "";
  if (overviewState.view !== "charts") {
    const showTrackBCol = !isTrackBMode;
    const colCount = (isRefMode ? 9 : 8) + (showTrackBCol ? 1 : 0);
    const tableRows = list.map((item) => {
      const cmp = getWorkloadComparison(item, overviewState.engine);
      const bestTb = showTrackBCol ? getBestTrackBSummary(item) : null;
      const tbCellHtml = showTrackBCol
        ? (() => {
          if (!bestTb) {
            const mlPath = MULTILANG_MANIFESTS[item.workKey];
            const tbReg = mlPath ? trackBByManifest.get(mlPath) : null;
            const count = tbReg?.variants?.length ?? 0;
            return count > 0
              ? `<td><small class="muted">${count} variant${count === 1 ? "" : "s"} (run to measure)</small></td>`
              : `<td><span class="muted">—</span></td>`;
          }
          const tbGainClass = bestTb.speedup >= 1.2
            ? "wasm-faster"
            : bestTb.speedup <= 0.8
            ? "js-faster"
            : "even";
          const tbSrc = bestTb.source
            ? ` · <a href="${escHtml(bestTb.source)}" class="commit-link" target="_blank" rel="noopener">code</a>`
            : "";
          return `<td>
            ${fmtMs(bestTb.warmMs)} <strong class="speedup-pill ${tbGainClass}">${
            bestTb.speedup.toFixed(2)
          }×</strong>
            <br><small class="muted">${escHtml(bestTb.label)} vs ${
            escHtml(bestTb.baselineLabel)
          }${tbSrc}</small>
          </td>`;
        })()
        : "";
      const speedupStr = cmp.speedup ? `${cmp.speedup.toFixed(2)}×` : "—";
      const speedupClass = cmp.speedup >= 1.2
        ? "wasm-faster"
        : cmp.speedup <= 0.8
        ? "js-faster"
        : "even";

      const sizeStr = cmp.wasmBytes > 0 ? fmtBytes(cmp.wasmBytes) : "—";
      const srcMeta = benchmarkSourceMap.get(item.workKey) || benchmarkSourceByHref.get(item.href);
      const srcLinksHtml = srcMeta
        ? `<div class="muted"><small>` +
          (srcMeta.jsSourceUrl
            ? `<a href="${srcMeta.jsSourceUrl}" class="commit-link" target="_blank" rel="noopener">JS</a>`
            : "") +
          (srcMeta.jsSourceUrl && srcMeta.wasmSourceUrl ? " · " : "") +
          (srcMeta.wasmSourceUrl
            ? `<a href="${srcMeta.wasmSourceUrl}" class="commit-link" target="_blank" rel="noopener">Wasm</a>`
            : "") +
          ((srcMeta.wasmGitHubUrl || srcMeta.jsGitHubUrl)
            ? ` · <a href="${
              srcMeta.wasmGitHubUrl || srcMeta.jsGitHubUrl
            }" class="commit-link" target="_blank" rel="noopener">GitHub</a>`
            : "") +
          `</small></div>`
        : "";

      const sourceBadgeHtml = isRefMode
        ? (item.source === "reference"
          ? `<span class="source-badge reference">Reference CLI</span>`
          : `<span class="source-badge unmeasured">Worker-Only</span>`)
        : (item.source === "live"
          ? `<span class="source-badge live">Live Tab</span>`
          : `<span class="source-badge unmeasured">Unmeasured</span>`);
      const domBadgeHtml = REAL_DOM_SLUGS.has(item.workKey)
        ? ` <span class="pg-scope-badge">Real-DOM</span>`
        : "";

      let refDiagTdHtml = "";
      if (isRefMode) {
        const rr = item.refRecord;
        if (rr && rr.referenceStatus === "measured") {
          const simdTxt = typeof rr.simdSpeedup === "number"
            ? `SIMD <strong>${rr.simdSpeedup.toFixed(2)}×</strong> (${
              rr.v128InstructionCount ?? 0
            } v128)`
            : "SIMD: n/a";
          const reuseTxt = typeof rr.arenaReuseSpeedup === "number"
            ? `Reuse <strong>${rr.arenaReuseSpeedup.toFixed(2)}×</strong>`
            : "Reuse: n/a";
          const wlCode = rr.workerLifecycleClass
            ? ` · <code>${escHtml(rr.workerLifecycleClass)}</code>`
            : "";
          refDiagTdHtml = `<td><small>${simdTxt}<br>${reuseTxt}${wlCode}</small></td>`;
        } else {
          const wlCode = rr?.workerLifecycleClass
            ? `<code>${escHtml(rr.workerLifecycleClass)}</code>`
            : "—";
          refDiagTdHtml =
            `<td><small class="muted">No multilang manifest<br>${wlCode}</small></td>`;
        }
      }

      return `
        <tr>
          <td>
            <a href="#workload-${escHtml(item.workKey)}" class="ov-workload-link"><strong>${escHtml(item.title)}</strong></a>
            <div>${sourceBadgeHtml}${domBadgeHtml}</div>
            ${srcLinksHtml}
          </td>
          <td><span class="pg-cat-badge">${escHtml(item.category)}</span></td>
          <td>${cmp.jsWarmMs > 0 ? fmtMs(cmp.jsWarmMs) : "—"}</td>
          <td>
            ${cmp.wasmWarmMs > 0 ? fmtMs(cmp.wasmWarmMs) : "—"}
            <br><small class="muted">${escHtml(cmp.engineLabel)}${
        overviewState.engine === "pipeline" && srcMeta?.workerLifecycleClass
          ? ` · <code>${escHtml(srcMeta.workerLifecycleClass)}</code>`
          : ""
      }</small>
          </td>
          <td>
            ${
        cmp.speedup ? `<strong class="speedup-pill ${speedupClass}">${speedupStr}</strong>` : "—"
      }
          </td>
          ${tbCellHtml}
          ${refDiagTdHtml}
          <td>${cmp.wasmColdMs > 0 ? fmtMs(cmp.wasmColdMs) : "—"}</td>
          <td>${sizeStr}</td>
          <td>
            <button type="button" class="btn-ov-table-run" data-work-key="${escHtml(item.workKey)}">${
        item.manual ? "Inspect" : "▶ Run"
      }</button>
            <a href="${escHtml(item.href)}" class="btn-pg-link">${
        REAL_DOM_SLUGS.has(item.workKey) ? "Real-DOM →" : "Page →"
      }</a>
          </td>
        </tr>
      `;
    }).join("");

    const baseColTitle = isTrackBMode ? "Track A Base" : "JS Warm";
    const targetColTitle = isTrackBMode
      ? "Track B Warm"
      : (overviewState.engine === "pipeline" ? "Worker Wasm" : "Track A Wasm");
    const ratioColTitle = isTrackBMode
      ? "Track B vs A"
      : (overviewState.engine === "pipeline" ? "Worker vs JS" : "Track A vs JS");
    const refDiagThHtml = isRefMode
      ? sortableHeaderHtml("simd", "SIMD128 &amp; Arena Reuse")
      : "";
    const captionScope = isRefMode
      ? "Reference CLI snapshot (Apple M4 Pro, V8 CLI, non-browser)"
      : "Live in this browser";

    tableHtml = `
      <div class="master-table-wrap">
        <table class="master-table">
          <caption>Suite comparison (${captionScope}): ${list.length} workloads matching filter</caption>
          <thead>
            <tr>
              ${sortableHeaderHtml("title", "Workload")}
              ${sortableHeaderHtml("category", "Category")}
              ${sortableHeaderHtml("js", baseColTitle)}
              ${sortableHeaderHtml("wasm", targetColTitle)}
              ${sortableHeaderHtml("speedup", ratioColTitle)}
              ${showTrackBCol ? `<th scope="col">Best Track B (vs Track A)</th>` : ""}
              ${refDiagThHtml}
              ${sortableHeaderHtml("cold", "Wasm Cold")}
              ${sortableHeaderHtml("bytes", "Size")}
              <th scope="col">Actions</th>
            </tr>
          </thead>
          <tbody>
            ${
      tableRows ||
      `<tr><td colspan="${colCount}" class="notice">No matching workloads found.</td></tr>`
    }
          </tbody>
        </table>
      </div>
    `;
  }

  const pipelineScopeNoticeHtml = overviewState.engine === "pipeline"
    ? `<p class="notice">
        <strong>Worker pipeline note:</strong> Many contract workers re-fetch and re-instantiate
        <code>WebAssembly.Instance</code> inside <code>onmessage</code> on each task for provenance checks, while cached workers reuse one instance across messages.
        Pick <strong>Fastest Track A compiler</strong> above to compare pre-instantiated kernel speed, or read the
        <a class="commit-link" href="/methodology/#worker-wasm-explained">worker lifecycle notes →</a>
      </p>`
    : "";

  bodyEl.innerHTML = referenceScopeBannerHtml + trackBScopeBannerHtml +
    pipelineScopeNoticeHtml + kpiStripHtml + chartsGridHtml + tableHtml;

  const switchRefBtn = bodyEl.querySelector("#ov-switch-reference");
  if (switchRefBtn) {
    switchRefBtn.addEventListener("click", () => {
      overviewState.dataSource = "reference";
      renderHolisticOverview();
    });
  }

  // Wire Table Sort Buttons (keyboard-accessible)
  bodyEl.querySelectorAll(".th-sort[data-sort]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const s = btn.dataset.sort;
      if (s === "title") {
        overviewState.sort = overviewState.sort === "title-asc" ? "title-desc" : "title-asc";
      } else if (s === "category") {
        overviewState.sort = overviewState.sort === "category-asc" ? "title-asc" : "category-asc";
      } else if (s === "js") {
        overviewState.sort = overviewState.sort === "js-desc" ? "js-asc" : "js-desc";
      } else if (s === "wasm") {
        overviewState.sort = overviewState.sort === "wasm-asc" ? "wasm-desc" : "wasm-asc";
      } else if (s === "speedup") {
        overviewState.sort = overviewState.sort === "speedup-desc" ? "speedup-asc" : "speedup-desc";
      } else if (s === "simd") {
        overviewState.sort = overviewState.sort === "simd-desc" ? "reuse-desc" : "simd-desc";
      } else if (s === "cold") {
        overviewState.sort = overviewState.sort === "cold-asc" ? "cold-desc" : "cold-asc";
      } else if (s === "bytes") {
        overviewState.sort = overviewState.sort === "bytes-asc" ? "bytes-desc" : "bytes-asc";
      }
      renderHolisticOverview();
    });
  });

  // Wire Table Quick-Run Buttons
  bodyEl.querySelectorAll(".btn-ov-table-run").forEach((btn) => {
    btn.addEventListener("click", () => {
      overviewState.dataSource = "live";
      const key = btn.dataset.workKey;
      const cfg = PLAYGROUND_WORKLOADS.find((w) => w.slug === key);
      const card = document.querySelector(`.playground-card[data-slug="${key}"]`);
      if (cfg && card) {
        const iterSelect = document.getElementById("pg-iterations");
        const iterations = Number(iterSelect ? iterSelect.value : 30);
        card.scrollIntoView({ behavior: "smooth", block: "center" });
        runBenchmarkForCard(cfg, card, iterations);
      }
    });
  });
}

function isTrackBVariant(label, track) {
  if (track === "B") return true;
  const l = String(label || "").toLowerCase();
  return l.includes("-ikj") || l.includes("-tiled") || l.includes("-simd") ||
    l.includes("-opt") || l.includes("-o2") || l.includes("-o3") || l.includes("-o4") ||
    l.includes("track b") || l.includes("simd") || l.includes("optimized") ||
    l.includes("reassociated") || l.includes("i/k/j") || l.includes("tiled");
}

async function runBenchmarkForCard(
  config,
  cardEl,
  iterations = 30,
  { onStage = null, shouldCancel = () => false } = {},
) {
  const statusEl = cardEl.querySelector(".playground-status");
  const metricsEl = cardEl.querySelector(".playground-metrics");

  if (config.manual) {
    statusEl.textContent = "➜ Manual demo";
    statusEl.className = "playground-status idle";
    metricsEl.innerHTML =
      `<p class="notice">${config.manual} <a href="${config.route}">Open the demo page →</a></p>`;
    return { ["slug"]: config.slug, title: config.title, passed: true, skipped: true };
  }

  const mlManifest = MULTILANG_MANIFESTS[config.slug];
  const totalStages = mlManifest ? 3 : 2;
  const cardStart = performance.now();
  let currentStageText = "Worker JS: starting…";

  const renderCardStatus = () => {
    statusEl.textContent = `${currentStageText} · ${
      formatElapsedClock(performance.now() - cardStart)
    }`;
  };
  const emitStage = (cardText, detailText, fraction) => {
    currentStageText = cardText;
    renderCardStatus();
    if (typeof onStage === "function") {
      onStage({ detail: detailText, fraction });
    }
  };

  statusEl.className = "playground-status running";
  renderCardStatus();
  const cardTimerId = setInterval(renderCardStatus, 200);

  try {
    let jsStats;
    let wasmStats;
    const report = (label, stageIdx, baseFrac, spanFrac) => ({ phase, iteration, total }) => {
      let stepLabel;
      let stepFrac;
      if (phase === "first-use") {
        stepLabel = "cold first run";
        stepFrac = 0.08;
      } else if (phase === "warmup") {
        stepLabel = `warm-up ${iteration}/${total}`;
        stepFrac = 0.1 + 0.15 * (iteration / Math.max(1, total));
      } else {
        stepLabel = `iter ${iteration}/${total}`;
        stepFrac = 0.25 + 0.75 * (iteration / Math.max(1, total));
      }
      emitStage(
        `${label}: ${stepLabel}`,
        `Stage ${stageIdx}/${totalStages} · ${label}: ${stepLabel}`,
        baseFrac + spanFrac * stepFrac,
      );
    };
    const jsSpan = mlManifest ? 0.30 : 0.48;
    const wasmBase = mlManifest ? 0.30 : 0.50;
    const wasmSpan = mlManifest ? 0.30 : 0.48;

    if (shouldCancel()) throw new Error("cancelled");
    if (config.slug === "dom-virtualized-grid-v1") {
      try {
        jsStats = await executeWorkerLoop(
          config.slug,
          "javascript",
          iterations,
          report("Worker JS", 1, 0, jsSpan),
        );
        if (shouldCancel()) throw new Error("cancelled");
        wasmStats = await executeWorkerLoop(
          config.slug,
          "wasm",
          iterations,
          report("Worker Wasm", 2, wasmBase, wasmSpan),
        );
      } catch (err) {
        if (err?.message === "cancelled") throw err;
        jsStats = await executeWorkerLoop(
          config.slug,
          "javascript",
          iterations,
          report("Worker JS", 1, 0, jsSpan),
        );
        if (shouldCancel()) throw new Error("cancelled");
        wasmStats = await executeWorkerLoop(
          config.slug,
          "wasm",
          iterations,
          report("Worker Wasm", 2, wasmBase, wasmSpan),
        );
      }
    } else {
      jsStats = await executeWorkerLoop(
        config.slug,
        "javascript",
        iterations,
        report("Worker JS", 1, 0, jsSpan),
      );
      if (shouldCancel()) throw new Error("cancelled");
      wasmStats = await executeWorkerLoop(
        config.slug,
        "wasm",
        iterations,
        report("Worker Wasm", 2, wasmBase, wasmSpan),
      );
    }

    // Multi-language comparison stage
    let mlResult = { passed: true, skipped: !mlManifest };
    let mlData = null;
    let mlBox = null;

    if (mlManifest) {
      if (shouldCancel()) throw new Error("cancelled");
      const tbMeta = trackBByManifest.get(mlManifest);
      const tbCount = tbMeta?.variants?.length ?? 0;
      const mlStartMsg = tbCount > 0
        ? `Track A & ${tbCount} Track B kernels…`
        : "Track A multi-language kernels…";
      emitStage(mlStartMsg, `Stage 3/${totalStages} · ${mlStartMsg}`, 0.62);
      try {
        mlBox = document.createElement("div");
        mlBox.className = "playground-multilang";
        const mlHeader = document.createElement("h4");
        mlHeader.textContent = "Multi-language comparison";
        mlBox.appendChild(mlHeader);
        const mlReporting = document.createElement("div");
        mlBox.appendChild(mlReporting);
        const { runMultilangComparison } = await import("/multilang-runner.js");
        mlData = await runMultilangComparison(mlManifest, {
          iterations: iterations <= 1 ? 1 : Math.min(iterations, 15),
          shouldCancel,
          onStatus: (m) => {
            const match = String(m || "").match(/\((\d+)\/(\d+)\)/);
            const mlFrac = match
              ? 0.64 + 0.34 * (Number(match[1]) / Math.max(1, Number(match[2])))
              : 0.65;
            emitStage(m, `Stage 3/${totalStages} · Kernels: ${m}`, mlFrac);
          },
          reportingEl: mlReporting,
          heading: false,
          charts: false,
        });
        mlResult = { passed: true, skipped: false };
        const mlRunner = await import("/multilang-runner.js");
        if (typeof mlRunner.clearEngineCache === "function") mlRunner.clearEngineCache();
      } catch (mlErr) {
        if (mlErr?.message === "cancelled") throw mlErr;
        mlResult = { passed: false, skipped: false, error: mlErr.message || String(mlErr) };
      }
    }

    // Extract timing metrics safely across all worker runners
    const jsMed = Number(
      jsStats?.warmMedianMs ??
        jsStats?.pipelineSummary?.p50Ms ??
        jsStats?.kernelSummary?.p50Ms ??
        0,
    );
    const wasmMed = Number(
      wasmStats?.warmMedianMs ??
        wasmStats?.pipelineSummary?.p50Ms ??
        wasmStats?.kernelSummary?.p50Ms ??
        0,
    );
    const jsCold = Number(jsStats?.coldMs ?? jsStats?.firstUse?.totalMs ?? 0);
    const wasmCold = Number(wasmStats?.coldMs ?? wasmStats?.firstUse?.totalMs ?? 0);
    const wasmBytes = Number(
      wasmStats?.firstUse?.network?.transferBytes ??
        wasmStats?.firstUse?.network?.decodedBytes ??
        0,
    );

    // Use ONE consistent primary kernel for both suiteStore (Overview) and the Card
    // so the Overview and Card always report identical numbers (no multi-kernel overwrite).
    const mlRowsRaw = selectPrimaryKernelRows(config.slug, mlData);

    // Update suiteStore with live results (never pooled with referenceStore)
    const entry = suiteStore.get(config.slug);
    if (entry) {
      entry.source = "live";
      entry.pipeline = {
        jsWarmMs: jsMed,
        wasmWarmMs: wasmMed,
        jsColdMs: jsCold,
        wasmColdMs: wasmCold,
        wasmBytes: wasmBytes,
      };
      entry.engines = {};
      entry.trackBVariants = [];
      if (mlRowsRaw.length > 0) {
        const trackAByKey = new Map();
        for (const eng of mlRowsRaw) {
          const isOpt = isTrackBVariant(eng.label, eng.track);
          if (!isOpt) trackAByKey.set(eng.key, eng);
        }
        for (const eng of mlRowsRaw) {
          const isOpt = isTrackBVariant(eng.label, eng.track);
          const langPrefix = String(eng.key).split("-")[0];
          const baseKey = isOpt ? (eng.baseline || langPrefix) : null;
          const baseRow = baseKey ? trackAByKey.get(baseKey) : null;
          const k = isOpt ? (eng.key.endsWith("-opt") ? eng.key : `${eng.key}-opt`) : eng.key;
          const rec = {
            label: eng.label,
            warmMs: eng.medianMs,
            coldMs: eng.coldMs ?? 0,
            bytes: eng.bytes ?? 0,
            track: isOpt ? "B" : "A",
            baselineKey: baseKey,
            baselineWarmMs: baseRow?.medianMs ?? null,
          };
          entry.engines[k] = rec;
          if (isOpt) {
            const bucketKey = `${langPrefix}-opt`;
            const prev = entry.engines[bucketKey];
            if (!prev || (rec.warmMs > 0 && rec.warmMs < prev.warmMs)) {
              entry.engines[bucketKey] = rec;
            }
            const bMs = baseRow?.medianMs ?? 0;
            if (eng.medianMs > 0 && bMs > 0) {
              entry.trackBVariants.push({
                key: eng.key,
                label: eng.label,
                baselineKey: baseKey,
                baselineLabel: eng.baselineLabel || baseRow?.label || baseKey,
                warmMs: eng.medianMs,
                baselineWarmMs: bMs,
                speedup: bMs / eng.medianMs,
                source: eng.source || null,
                githubSourceUrl: eng.githubSourceUrl || null,
                baselineSource: eng.baselineSource || baseRow?.source || null,
                baselineGitHubUrl: eng.baselineGitHubUrl || baseRow?.githubSourceUrl || null,
                equivalence: eng.equivalence || "bit-identical",
                outputDigest: eng.outputDigest || null,
                optimizationLog: eng.optimizationLog || null,
              });
            }
          }
        }
      }
    }
    overviewState.dataSource = "live";
    renderHolisticOverview();

    // Render Compact Card Summary: keep Kernel Compute (Track A), Track B, and Worker Pipeline separate.
    const jsDigest = jsStats?.outputDigest || null;
    const wasmDigest = wasmStats?.outputDigest || null;
    const mlJsRow = mlRowsRaw.find((r) => r.key === "js" && r.medianMs > 0) || null;
    const mlWasmRows = mlRowsRaw.filter((r) =>
      r.key !== "js" && !r.key.startsWith("js-") && !isTrackBVariant(r.label, r.track) &&
      r.medianMs > 0
    );
    const bestMlWasm = mlWasmRows.length > 0
      ? [...mlWasmRows].sort((a, b) => a.medianMs - b.medianMs)[0]
      : null;
    const cardTrackBVariants = entry?.trackBVariants ?? [];
    const bestCardTrackB = cardTrackBVariants.length > 0
      ? (() => {
        const faster = cardTrackBVariants.filter((v) => (v.speedup ?? 0) > 1);
        const pool = faster.length > 0 ? faster : cardTrackBVariants;
        return [...pool].sort((a, b) => a.warmMs - b.warmMs)[0];
      })()
      : null;

    const pipeSpeedup = jsMed > 0 && wasmMed > 0 ? (jsMed / wasmMed) : 1;
    const kernelSpeedup = mlJsRow && bestMlWasm ? (mlJsRow.medianMs / bestMlWasm.medianMs) : null;
    const primarySpeedup = kernelSpeedup ?? pipeSpeedup;
    const speedupClass = primarySpeedup >= 1.2
      ? "wasm-faster"
      : primarySpeedup <= 0.8
      ? "js-faster"
      : "even";

    const trackBKpiHtml = bestCardTrackB
      ? `<div class="pg-kpi"><span>Best Track B (${escHtml(bestCardTrackB.label)})</span><strong><span class="wvj-nowrap">${
        fmtMs(bestCardTrackB.warmMs)
      }</span> <small class="speedup-pill wasm-faster">${
        bestCardTrackB.speedup.toFixed(2)
      }× vs ${escHtml(bestCardTrackB.baselineLabel)}</small></strong></div>`
      : "";

    const kpiRowHtml = mlJsRow && bestMlWasm
      ? `
      <div class="pg-kpi-row">
        <div class="pg-kpi"><span>Kernel JS (Track A)</span><strong><span class="wvj-nowrap">${
        fmtMs(mlJsRow.medianMs)
      }</span></strong></div>
        <div class="pg-kpi"><span>Best Track A (${escHtml(bestMlWasm.label)})</span><strong><span class="wvj-nowrap">${
        fmtMs(bestMlWasm.medianMs)
      }</span></strong></div>
        <div class="pg-kpi"><span>Track A Speedup</span><strong class="speedup-pill ${speedupClass}">${
        primarySpeedup.toFixed(2)
      }×</strong></div>
        ${trackBKpiHtml}
        <div class="pg-kpi"><span>Worker Pipeline (JS / Wasm)</span><strong><span class="wvj-nowrap">${
        fmtMs(jsMed)
      }</span> / <span class="wvj-nowrap">${fmtMs(wasmMed)}</span></strong></div>
      </div>
    `
      : `
      <div class="pg-kpi-row">
        <div class="pg-kpi"><span>Worker JS</span><strong><span class="wvj-nowrap">${
        fmtMs(jsMed)
      }</span></strong></div>
        <div class="pg-kpi"><span>Worker Wasm</span><strong><span class="wvj-nowrap">${
        fmtMs(wasmMed)
      }</span></strong></div>
        <div class="pg-kpi"><span>Pipeline Speedup</span><strong class="speedup-pill ${speedupClass}">${
        pipeSpeedup.toFixed(2)
      }×</strong></div>
        <div class="pg-kpi"><span>Cold First Task</span><strong><span class="wvj-nowrap">${
        wasmCold > 0 ? fmtMs(wasmCold) : "—"
      }</span></strong></div>
      </div>
    `;

    const pipelineRows = [
      {
        label: "Worker JavaScript",
        valueMs: jsMed,
        coldMs: jsCold,
        kind: "js",
        outputDigest: jsDigest,
      },
      {
        label: "Worker Wasm",
        valueMs: wasmMed,
        coldMs: wasmCold,
        kind: "wasm",
        outputDigest: wasmDigest,
      },
    ];

    let kernelSectionHtml = "";
    if (mlJsRow && mlWasmRows.length > 0) {
      const kChartRows = [
        {
          label: "Kernel JavaScript",
          valueMs: mlJsRow.medianMs,
          lowMs: mlJsRow.minMs,
          highMs: mlJsRow.maxMs,
          coldMs: mlJsRow.coldMs ?? 0,
          kind: "js",
          outputDigest: mlJsRow.outputDigest || null,
        },
        ...mlWasmRows.map((r) => ({
          label: r.label,
          valueMs: r.medianMs,
          lowMs: r.minMs,
          highMs: r.maxMs,
          coldMs: r.coldMs ?? 0,
          kind: "wasm",
          outputDigest: r.outputDigest || null,
        })),
      ];
      const kChartHtml = `<div class="pg-compact-chart">${
        barChartSvg(kChartRows, {
          title: "In-Memory Kernel Compute (Track A Baselines)",
          caption: "Pure CPU execution without worker IPC, network fetch, or re-instantiation.",
        })
      }</div>`;
      const kRowsHtml = kChartRows.map((r) => {
        const isJs = r.kind === "js";
        const ratio = r.valueMs > 0 ? (mlJsRow.medianMs / r.valueMs).toFixed(2) + "×" : "—";
        const digestCell = r.outputDigest ? formatDigestHtml(r.outputDigest) : "Not reported";
        return `<tr>
          <td><strong>${escHtml(r.label)}</strong></td>
          <td>${r.coldMs > 0 ? fmtMs(r.coldMs) : "—"}</td>
          <td>${fmtMs(r.valueMs)}</td>
          <td>${isJs ? "1.00× (Kernel Baseline)" : `<strong>${ratio}</strong>`}</td>
          <td>${digestCell}</td>
        </tr>`;
      }).join("");
      kernelSectionHtml = kChartHtml + `
        <div class="table-wrap">
          <table class="results-table">
            <caption>Scope 1: In-Memory Kernel Compute (Track A Baselines)</caption>
            <thead><tr><th>Implementation</th><th>Cold 1st Call</th><th>Median Warm</th><th>Speedup vs Kernel JS</th><th>Output</th></tr></thead>
            <tbody>${kRowsHtml}</tbody>
          </table>
        </div>
      `;
    }

    let trackBSectionHtml = "";
    if (cardTrackBVariants.length > 0) {
      const tbGroups = cardTrackBVariants.map((v) => ({
        title: v.label,
        subtitle: `${v.speedup.toFixed(2)}× vs ${v.baselineLabel}`,
        bars: [
          {
            tag: "Track A",
            label: `${v.baselineLabel} (Track A baseline)`,
            valueMs: v.baselineWarmMs,
            kind: v.baselineKey === "js" ? "js" : "wasm",
          },
          {
            tag: "Track B",
            label: `${v.label} (Track B optimized)`,
            valueMs: v.warmMs,
            kind: "track-b",
          },
        ],
      }));
      const hasJsBaselineCardTb = tbGroups.some((g) => g.bars[0].kind === "js");
      const cardTbLegend = [
        { label: "Track A (controlled baseline)", kind: "wasm" },
        ...(hasJsBaselineCardTb ? [{ label: "Track A JS baseline", kind: "js" }] : []),
        { label: "Track B (target-specific optimization)", kind: "track-b" },
      ];
      const tbChartHtml = `<div class="pg-compact-chart">${
        groupedBarChartSvg(tbGroups, {
          title: "Track B Optimizations vs Own Track A Baseline",
          legend: cardTbLegend,
          caption:
            "Measured in the same run; each Track B variant is compared directly against its own Track A baseline.",
        })
      }</div>`;
      const tbRowsHtml = cardTrackBVariants.map((v) => {
        const tbSrcLink = v.source
          ? `<a class="commit-link" href="${escHtml(v.source)}" target="_blank" rel="noopener">${
            escHtml(v.source.split("/").pop())
          }</a>`
          : "";
        const baseSrcLink = v.baselineSource
          ? `<a class="commit-link" href="${escHtml(v.baselineSource)}" target="_blank" rel="noopener">${
            escHtml(v.baselineSource.split("/").pop())
          }</a>`
          : "";
        const gainCls = v.speedup >= 1.2 ? "wasm-faster" : v.speedup <= 0.8 ? "js-faster" : "even";
        return `<tr class="track-b-row">
          <td><strong>${escHtml(v.label)}</strong>${tbSrcLink ? `<br><small>Track B: ${tbSrcLink}</small>` : ""}</td>
          <td>${escHtml(v.baselineLabel)}${baseSrcLink ? `<br><small>Track A: ${baseSrcLink}</small>` : ""}</td>
          <td>${fmtMs(v.baselineWarmMs)}</td>
          <td>${fmtMs(v.warmMs)}</td>
          <td><strong class="speedup-pill ${gainCls}">${v.speedup.toFixed(2)}×</strong></td>
          <td>${v.outputDigest ? formatDigestHtml(v.outputDigest) : "Verified"}</td>
        </tr>`;
      }).join("");
      trackBSectionHtml = tbChartHtml + `
        <div class="table-wrap">
          <table class="results-table">
            <caption>Track B Optimizations (Measured Automatically with Track A)</caption>
            <thead><tr><th>Track B Variant</th><th>Track A Baseline</th><th>Track A Warm</th><th>Track B Warm</th><th>Gain vs Track A</th><th>Output</th></tr></thead>
            <tbody>${tbRowsHtml}</tbody>
          </table>
        </div>
      `;
    } else if (mlJsRow) {
      trackBSectionHtml = `<p class="notice">
        <strong>Track B: none for this workload (Track A baselines only).</strong>
        No bit-identical Track B optimization is registered here.
        <a class="commit-link" href="/benchmarks/track-b/">Browse all Track B implementations →</a>
      </p>`;
    }

    const pipeChartHtml = `<div class="pg-compact-chart">${
      barChartSvg(pipelineRows, {
        title: "Web Worker Task Pipeline",
        caption:
          "Includes postMessage dispatch, worker setup, compute, and output verification.",
      })
    }</div>`;

    const pipeRowsHtml = pipelineRows.map((r) => {
      const isJs = r.kind === "js";
      const rSpeedup = r.valueMs > 0 ? (jsMed / r.valueMs).toFixed(2) + "×" : "—";
      const digestCell = r.outputDigest ? formatDigestHtml(r.outputDigest) : "Not reported";
      return `<tr>
        <td><strong>${escHtml(r.label)}</strong></td>
        <td>${r.coldMs > 0 ? fmtMs(r.coldMs) : "—"}</td>
        <td>${fmtMs(r.valueMs)}</td>
        <td>${isJs ? "1.00× (Worker Baseline)" : `<strong>${rSpeedup}</strong>`}</td>
        <td>${digestCell}</td>
      </tr>`;
    }).join("");

    const wasmSteadyFetches = wasmStats?.warmNetwork?.count ?? 0;
    const cardMeta = benchmarkSourceMap.get(config.slug) || benchmarkSourceByHref.get(config.route);
    const workerScopeNoteHtml = `<p class="notice">
      <strong>Why does Worker Wasm differ from Kernel Compute?</strong>
      ${
      cardMeta?.workerLifecycleSummary
        ? `${escHtml(cardMeta.workerLifecycleSummary)}`
        : wasmStats?.workerReuse === "respawned-per-iteration"
        ? "This worker exits after one run, so each sample starts a fresh worker thread and V8 isolate."
        : wasmSteadyFetches > 0
        ? `Worker JS imports its module once at startup, whereas this Wasm worker ran ${wasmSteadyFetches} no-store fetch and instantiate cycle${
          wasmSteadyFetches === 1 ? "" : "s"
        } plus output verification inside onmessage.`
        : "Task Pipeline includes postMessage dispatch, fixture setup, and output verification on each iteration."
    }
      <a class="commit-link" href="/methodology/#worker-wasm-explained">Methodology →</a>
    </p>`;

    const summaryTableHtml = (mlJsRow ? "" : pipeChartHtml) + `
      <div class="table-wrap">
        <table class="results-table">
          <caption>Scope ${mlJsRow ? "2" : "1"}: Web Worker Task Pipeline</caption>
          <thead><tr><th>Implementation</th><th>First Task</th><th>Median Task</th><th>Speedup vs Worker JS</th><th>Output</th></tr></thead>
          <tbody>${pipeRowsHtml}</tbody>
        </table>
      </div>
    ` + workerScopeNoteHtml;

    const workerDigestMismatch = Boolean(jsDigest && wasmDigest && jsDigest !== wasmDigest);
    const bitIdenticalMlDigests = [
      ...new Set(
        mlRowsRaw
          .filter((r) => (r.equivalence ?? "bit-identical") === "bit-identical")
          .map((r) => r.outputDigest)
          .filter(Boolean),
      ),
    ];
    const mlDigestMismatch = bitIdenticalMlDigests.length > 1;
    const hasConsistencyFailure = workerDigestMismatch || mlDigestMismatch || !mlResult.passed;

    const consistencyBanner = document.createElement("p");
    consistencyBanner.className = hasConsistencyFailure ? "notice warning" : "notice";
    if (workerDigestMismatch) {
      consistencyBanner.innerHTML =
        `Output mismatch: Worker JS (${formatDigestHtml(jsDigest)}) and Worker Wasm (${
          formatDigestHtml(wasmDigest)
        }) disagreed.`;
    } else if (mlDigestMismatch) {
      consistencyBanner.innerHTML =
        `Multi-language output mismatch: bit-identical kernels reported ${
          bitIdenticalMlDigests.map((d) => formatDigestHtml(d)).join(" vs ")
        }.`;
    } else if (!mlResult.passed) {
      consistencyBanner.textContent =
        `Multi-language verification failed: ${mlResult.error}`;
    } else if (jsDigest && wasmDigest && jsDigest === wasmDigest) {
      consistencyBanner.innerHTML =
        `Output verified: JS and Wasm produced matching output (${formatDigestHtml(jsDigest)}).`;
    } else if (mlJsRow?.outputDigest) {
      consistencyBanner.innerHTML =
        `Kernel output verified (${
          formatDigestHtml(mlJsRow.outputDigest)
        }); worker did not report a separate cross-target digest.`;
    } else if (jsDigest || wasmDigest) {
      consistencyBanner.innerHTML =
        `Single-target digest reported (${
          formatDigestHtml(jsDigest || wasmDigest)
        }); cross-target comparison was not reported.`;
    } else {
      consistencyBanner.className = "notice warning";
      consistencyBanner.textContent =
        "No output digest was reported by this worker; verify on the full benchmark page.";
    }

    // Collapsible deep diagnostic details
    const deepDetails = document.createElement("details");
    deepDetails.className = "pg-deep-details";
    deepDetails.innerHTML =
      `<summary>Inspect full pipeline, delivery &amp; language tables</summary><div class="pg-deep-content"></div>`;
    const deepContent = deepDetails.querySelector(".pg-deep-content");
    renderPerformanceReport(deepContent, jsStats, wasmStats, iterations);
    if (mlBox) deepContent.appendChild(mlBox);
    if (mlResult.error) {
      const errEl = document.createElement("p");
      errEl.className = "notice warning";
      errEl.textContent = `Multi-language run error: ${mlResult.error}`;
      deepContent.appendChild(errEl);
    }

    metricsEl.innerHTML = kpiRowHtml + kernelSectionHtml + trackBSectionHtml + summaryTableHtml;
    metricsEl.prepend(consistencyBanner);
    metricsEl.appendChild(deepDetails);

    const elapsedLabel = formatElapsedClock(performance.now() - cardStart);
    if (hasConsistencyFailure) {
      statusEl.textContent = workerDigestMismatch || mlDigestMismatch
        ? `✕ Output mismatch (${elapsedLabel})`
        : `✕ Verification failed (${elapsedLabel})`;
      statusEl.className = "playground-status failed";
    } else {
      statusEl.textContent = `Complete (${elapsedLabel})`;
      statusEl.className = "playground-status passed";
    }

    return {
      ["slug"]: config.slug,
      title: config.title,
      passed: !hasConsistencyFailure,
      error: workerDigestMismatch
        ? `Worker digest mismatch: JS=${jsDigest}, Wasm=${wasmDigest}`
        : mlDigestMismatch
        ? `Multi-language digest mismatch: ${bitIdenticalMlDigests.join(" vs ")}`
        : mlResult.error || null,
      jsStats,
      wasmStats,
      mlResult,
    };
  } catch (err) {
    if (err?.message === "cancelled") {
      statusEl.textContent = "Stopped";
      statusEl.className = "playground-status idle";
      return {
        ["slug"]: config.slug,
        title: config.title,
        passed: false,
        cancelled: true,
      };
    }
    console.error(`Benchmark error [${config.slug}]:`, err);
    statusEl.textContent = "✕ Error";
    statusEl.className = "playground-status failed";
    metricsEl.innerHTML = `<p class="notice warning">Run error: ${err.message || String(err)}</p>`;
    return {
      ["slug"]: config.slug,
      title: config.title,
      passed: false,
      error: err.message || String(err),
    };
  } finally {
    clearInterval(cardTimerId);
  }
}

async function runQuickTour(triggerBtn) {
  const container = document.getElementById("playground-cards");
  const iterSelect = document.getElementById("pg-iterations");
  if (!container) return;

  const iterations = Number(iterSelect ? iterSelect.value : 10);
  const tourBtns = [
    triggerBtn,
    document.getElementById("pg-run-tour"),
    document.getElementById("pg-run-all"),
    document.getElementById("ov-run-tour"),
    document.getElementById("ov-run-filtered"),
  ].filter(Boolean);
  tourBtns.forEach((b) => {
    b.disabled = true;
  });

  const tourConfigs = QUICK_TOUR_SLUGS
    .map((slug) => PLAYGROUND_WORKLOADS.find((w) => w.slug === slug))
    .filter(Boolean);

  const progress = createBatchProgressController({
    total: tourConfigs.length,
    label: "Quick Tour",
    iterations,
  });

  let completed = 0;
  let passedCount = 0;
  try {
    for (const cfg of tourConfigs) {
      if (progress.isCancelled()) break;
      progress.startItem(completed + 1, cfg.title);
      const card = container.querySelector(`[data-slug="${cfg.slug}"]`);
      if (card) {
        const res = await runBenchmarkForCard(cfg, card, iterations, {
          onStage: (info) => progress.updateStage(info),
          shouldCancel: () => progress.isCancelled(),
        });
        if (res.cancelled) break;
        if (res.passed && res.mlResult?.passed !== false) passedCount++;
      }
      completed++;
      progress.completeItem(completed);
    }

    overviewState.archetype = "all";
    overviewState.category = "all";
    renderHolisticOverview();

    progress.finish(
      progress.isCancelled()
        ? `Quick Tour stopped after ${completed}/${tourConfigs.length} workloads (${progress.elapsedText()}).`
        : `Quick Tour complete: ${passedCount}/${tourConfigs.length} workloads measured across ${iterations} iterations in ${progress.elapsedText()}.`,
      progress.isCancelled() ? "" : "Scroll down to inspect the updated charts and table.",
    );

    if (!progress.isCancelled()) {
      const overviewEl = document.getElementById("playground-overview");
      if (overviewEl) {
        overviewEl.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    }
  } finally {
    tourBtns.forEach((b) => {
      b.disabled = false;
    });
  }
}

function initPlaygroundUI() {
  const container = document.getElementById("playground-cards");
  const runTourBtn = document.getElementById("pg-run-tour");
  const runAllBtn = document.getElementById("pg-run-all");
  const iterSelect = document.getElementById("pg-iterations");

  if (!container) return;

  container.innerHTML = "";
  container.className = "playground-cards-grid";

  PLAYGROUND_WORKLOADS.forEach((config) => {
    const card = document.createElement("div");
    card.className = "playground-card";
    card.id = `workload-${config.slug}`;
    card.dataset.slug = config.slug;
    const isDomStage = REAL_DOM_SLUGS.has(config.slug);

    card.innerHTML = `
      <div class="pg-card-header">
        <div class="pg-badge-row">
          <span class="pg-cat-badge">${escHtml(config.category)}</span>
          ${isDomStage ? '<span class="pg-scope-badge">Real-DOM Stage</span>' : ""}
        </div>
        <span class="playground-status idle">${config.manual ? "Manual demo" : "Idle"}</span>
      </div>
      <h3>${escHtml(config.title)}</h3>
      <p class="pg-desc"><strong>What it does:</strong> ${escHtml(config.description)}</p>
      <p class="pg-expl"><strong>Why compare:</strong> ${escHtml(config.explanation)}</p>
      <p class="pg-source-links muted" hidden></p>
      <div class="playground-metrics">${
      config.manual
        ? `<p class="notice">${escHtml(config.manual)} <a href="${escHtml(config.route)}">Open the demo page →</a></p>`
        : `<p class="muted">${
          isDomStage
            ? "Runs worker compute and kernel benchmarks here; open the Real-DOM page to drive live DOM nodes."
            : 'Pick an iteration count and click "Run Benchmark" to measure JS vs Wasm.'
        }</p>`
    }</div>
      <div class="pg-card-actions">
        <button type="button" class="btn-pg-run"${config.manual ? ' data-manual="true"' : ""}>${
      config.manual ? "Show Demo Info" : `Run Benchmark (${iterSelect ? iterSelect.value : 10}×)`
    }</button>
        ${
      isDomStage
        ? `<a href="${escHtml(config.route)}?watch-dom=1" class="btn-pg-link">👁 Watch Live DOM →</a>`
        : ""
    }
        <a href="${escHtml(config.route)}" class="btn-pg-link">${
      isDomStage ? "Open Real-DOM Page →" : "Open Full Benchmark →"
    }</a>
      </div>
    `;

    populateCardSourceLinks(card, config);

    card.querySelector(".btn-pg-run").addEventListener("click", () => {
      const iterations = Number(iterSelect ? iterSelect.value : 30);
      runBenchmarkForCard(config, card, iterations);
    });

    container.appendChild(card);
  });

  if (iterSelect) {
    iterSelect.addEventListener("change", () => {
      const iter = iterSelect.value;
      container.querySelectorAll(".btn-pg-run:not([data-manual])").forEach((btn) => {
        btn.textContent = `Run Benchmark (${iter}×)`;
      });
    });
  }

  // Deep-link: scroll to a workload card (e.g. /#workload-sum-u32).
  if (location.hash) {
    const target = document.getElementById(location.hash.slice(1));
    if (target) {
      requestAnimationFrame(() => target.scrollIntoView({ block: "start" }));
    }
  }

  if (runTourBtn) {
    runTourBtn.addEventListener("click", () => {
      runQuickTour(runTourBtn);
    });
  }

  if (runAllBtn) {
    runAllBtn.addEventListener("click", async () => {
      const iterations = Number(iterSelect ? iterSelect.value : 30);
      const batchBtns = [
        runAllBtn,
        runTourBtn,
        document.getElementById("ov-run-tour"),
        document.getElementById("ov-run-filtered"),
      ].filter(Boolean);
      batchBtns.forEach((b) => {
        b.disabled = true;
      });

      const progress = createBatchProgressController({
        total: PLAYGROUND_WORKLOADS.length,
        label: "Running benchmark",
        iterations,
      });

      let completed = 0;
      let passedCount = 0;
      let skippedCount = 0;

      try {
        for (const config of PLAYGROUND_WORKLOADS) {
          if (progress.isCancelled()) break;
          progress.startItem(completed + 1, config.title);
          const card = container.querySelector(`[data-slug="${config.slug}"]`);
          const res = await runBenchmarkForCard(config, card, iterations, {
            onStage: (info) => progress.updateStage(info),
            shouldCancel: () => progress.isCancelled(),
          });
          if (res.cancelled) break;

          if (res.skipped) skippedCount++;
          else if (res.passed && res.mlResult?.passed !== false) passedCount++;
          completed++;
          progress.completeItem(completed);
        }

        progress.finish(
          progress.isCancelled()
            ? `Benchmark suite stopped after ${completed} / ${PLAYGROUND_WORKLOADS.length} workloads (${passedCount} passed, ${progress.elapsedText()}).`
            : `Full Benchmark Suite Complete: ${passedCount} / ${PLAYGROUND_WORKLOADS.length} workloads executed across ${iterations} iterations in ${progress.elapsedText()}` +
              (skippedCount > 0 ? ` (${skippedCount} manual-only demo skipped)` : "") + ".",
        );
      } finally {
        batchBtns.forEach((b) => {
          b.disabled = false;
        });
      }
    });
  }

  renderHolisticOverview();
  loadBenchmarkSourceRegistry();
  loadReferenceSnapshot();
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initPlaygroundUI);
} else {
  initPlaygroundUI();
}
