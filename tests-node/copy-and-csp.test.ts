import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(__dirname, "..");
const PUBLIC_ROOT = join(REPO_ROOT, "public");

const TOP_LEVEL_HTML = [
  "public/index.html",
  "public/benchmarks/index.html",
  "public/benchmarks/track-b/index.html",
  "public/methodology/index.html",
  "public/coverage/index.html",
  "public/results/index.html",
  "public/experiments/index.html",
  "public/evidence/index.html",
  "public/evidence/v2-proposals/index.html",
];

const UI_SCRIPTS = [
  "public/playground.js",
  "public/results-explorer.js",
  "public/benchmark-report.js",
  "public/unified-runner.js",
  "public/workload-catalog.js",
  "public/coverage.js",
  "public/benchmarks/track-b/track-b.js",
];

const BANNED_LEAKS = [
  /\bdeno\b/i,
  /\bv2 proposals?\b/i,
  /\bv1 (catalog|workload) specs?\b/i,
  /parent attestation/i,
  /MCP page/i,
  /template-only-not-consumed/i,
  /deno task/i,
  /Paul['’]s explicit request/i,
  /Paul directive/i,
  /Empirical Synthesis/i,
  /Mechanistic Taxonomy/i,
  /frozen denominator/i,
  /exact denominator/i,
  /\bf2f58de5\b/i,
];

function walkHtml(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkHtml(full));
    else if (entry.name.endsWith(".html")) out.push(full);
  }
  return out.sort();
}

describe("Copy quality, accessibility, and CSP guardrails", () => {
  it("top-level pages and README contain zero prose em-dashes and zero internal/LLM jargon leaks", () => {
    const violations: string[] = [];
    for (const rel of [...TOP_LEVEL_HTML, "README.md"]) {
      const text = readFileSync(join(REPO_ROOT, rel), "utf8");
      if (text.includes("—")) {
        violations.push(`${rel}: contains prose em-dash (—)`);
      }
      for (const rx of BANNED_LEAKS) {
        const match = text.match(rx);
        if (match) {
          violations.push(`${rel}: contains banned leak "${match[0]}"`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("UI scripts contain zero prose em-dashes in rendered strings (only standalone placeholder dashes allowed)", () => {
    const violations: string[] = [];
    for (const rel of UI_SCRIPTS) {
      const lines = readFileSync(join(REPO_ROOT, rel), "utf8").split(/\r?\n/);
      lines.forEach((line, idx) => {
        const trimmed = line.trim();
        if (trimmed.startsWith("//") || trimmed.startsWith("*")) return;
        // Allow standalone empty-cell placeholder "—" or >—<, disallow prose " — "
        if (line.includes(" — ") || /[A-Za-z0-9]—[A-Za-z0-9]/.test(line)) {
          violations.push(`${rel}:${idx + 1}: ${trimmed.slice(0, 120)}`);
        }
        for (const rx of BANNED_LEAKS) {
          const m = line.match(rx);
          if (m) violations.push(`${rel}:${idx + 1}: banned phrase "${m[0]}"`);
        }
      });
    }
    expect(violations).toEqual([]);
  });

  it("all 9 top-level pages share unified navigation, color-scheme, skip link, and valid heading hierarchy", () => {
    for (const rel of TOP_LEVEL_HTML) {
      const html = readFileSync(join(REPO_ROOT, rel), "utf8");
      expect(html, `${rel} color-scheme`).toContain('<meta name="color-scheme" content="light dark">');
      expect(html, `${rel} skip link`).toContain('class="skip"');
      expect(html, `${rel} primary nav`).toContain('<nav aria-label="Primary">');
      expect(html, `${rel} aria-current`).toContain('aria-current="page"');

      // Ensure static HTML headings never skip levels (e.g. h2 -> h4)
      const levels = [...html.matchAll(/<h([1-6])\b/gi)].map((m) => Number(m[1]));
      expect(levels[0], `${rel} starts with h1`).toBe(1);
      for (let i = 1; i < levels.length; i++) {
        expect(
          levels[i] - levels[i - 1],
          `${rel} heading jump h${levels[i - 1]} -> h${levels[i]}`,
        ).toBeLessThanOrEqual(1);
      }
    }
  });

  it("all HTML pages under public/ comply with strict CSP (no executable inline scripts, <style>, or style= attributes)", () => {
    const htmlFiles = walkHtml(PUBLIC_ROOT);
    expect(htmlFiles.length).toBeGreaterThanOrEqual(70);
    const violations: string[] = [];

    for (const file of htmlFiles) {
      const raw = readFileSync(file, "utf8");
      // Strip <textarea> contents since markdown fixtures intentionally contain raw HTML strings.
      const stripped = raw.replace(/<textarea\b[^>]*>[\s\S]*?<\/textarea>/gi, "");
      const rel = relative(REPO_ROOT, file);

      for (const m of stripped.matchAll(/<script\b([^>]*)>/gi)) {
        const attrs = m[1];
        const hasSrc = /\bsrc\s*=/i.test(attrs);
        const isJsonData = /\btype\s*=\s*["']application\/json["']/i.test(attrs);
        if (!hasSrc && !isJsonData) {
          violations.push(`${rel}: inline executable <script${attrs}>`);
        }
      }
      if (/<style\b/i.test(stripped)) {
        violations.push(`${rel}: inline <style> tag`);
      }
      if (/\sstyle\s*=\s*["']/i.test(stripped)) {
        violations.push(`${rel}: inline style= attribute`);
      }
    }

    expect(violations).toEqual([]);
  });

  it("enforces interactive UI & CSS fixes (persistent search toolbar, escaped errors, dialog inspector, CSS tokens)", () => {
    const playground = readFileSync(join(REPO_ROOT, "public/playground.js"), "utf8");
    expect(playground).toContain("function ensureOverviewShell(");
    expect(playground).toContain("playground-overview-body");
    expect(playground).toContain('class="th-sort"');
    expect(playground).toContain("aria-sort=");
    expect(playground).toContain("function selectPrimaryKernelRows(");
    expect(playground).toContain("Best Track B (vs Track A)");
    expect(playground).toContain("Track A Baseline vs Fastest Track B Optimization");
    expect(playground).toContain("trackBSectionHtml");

    const multilang = readFileSync(join(REPO_ROOT, "public/multilang-runner.js"), "utf8");
    expect(multilang).toContain("const COUNT = 1_000_000;");
    expect(multilang).toContain("const cacheKey = manifest._path || manifest.workloadId;");
    expect(multilang).toContain("const kernelsToRun = Array.isArray(manifest.kernels)");
    expect(multilang).toContain("batchReps");

    const explorer = readFileSync(join(REPO_ROOT, "public/results-explorer.js"), "utf8");
    expect(explorer).toContain("${escapeHtml(msg)}");
    expect(explorer).toContain("pairCounts");
    expect(explorer).toContain('document.getElementById("detail-dialog")');

    const resultsHtml = readFileSync(join(REPO_ROOT, "public/results/index.html"), "utf8");
    expect(resultsHtml).toContain('<dialog id="detail-dialog"');

    const css = readFileSync(join(REPO_ROOT, "public/styles.css"), "utf8");
    expect(css).toContain("--border:");
    expect(css).toContain("--text-muted:");
    expect(css).toContain("--surface-hover:");
    expect(css).toContain("--accent-ink:");
    expect(css).toContain(".muted {");
    expect(css).toContain(".metric-grid");
    expect(css).toContain(".detail-card");
    expect(css).toContain(".wvj-hidden");
    expect(css).toContain(".wvj-group-sep");
    expect(css).toContain(".wvj-chart-legend");
    expect(css).not.toMatch(/\.run-row:focus\s*\{[^}]*outline:\s*none/);
  });

  it("renders grouped paired workload charts with separators, legend, and clean log-axis ticks (no '0 ms' collapse)", async () => {
    const { barChartSvg, groupedBarChartSvg } = await import("/benchmark-report.js");

    const svg = groupedBarChartSvg(
      [
        {
          title: "GC-Rich Document Editor",
          subtitle: "vs Raw WAT · 27.4× faster",
          bars: [
            { tag: "JS", label: "JavaScript", valueMs: 4.38, kind: "js" },
            { tag: "WAT", label: "Raw WAT", valueMs: 0.16, kind: "wasm" },
          ],
        },
        {
          title: "Modulo-2³² Integer Sum",
          subtitle: "vs C / Wasm · 10.0× faster",
          bars: [
            { tag: "JS", label: "JavaScript", valueMs: 0.05, kind: "js" },
            { tag: "C", label: "C / Wasm", valueMs: 0.005, kind: "wasm" },
          ],
        },
        {
          title: "Markdown CMS Render Pipeline",
          subtitle: "vs Rust / Wasm · 2.7× faster",
          bars: [
            { tag: "JS", label: "JavaScript", valueMs: 56.12, kind: "js" },
            { tag: "Rust", label: "Rust / Wasm", valueMs: 21.16, kind: "wasm" },
          ],
        },
      ],
      {
        title: "Workload Execution: JS vs Fastest Track A Wasm",
        legend: [
          { label: "JavaScript", kind: "js" },
          { label: "Fastest Track A Wasm", kind: "wasm" },
        ],
      },
    );

    expect(svg).toContain('class="wvj-chart-legend"');
    expect(svg).toContain('class="wvj-group-band"');
    expect((svg.match(/class="wvj-group-sep"/g) ?? []).length).toBe(2);
    expect((svg.match(/class="wvj-bar-group"/g) ?? []).length).toBe(3);
    // Log ticks across 0.005 ms .. 56.12 ms must show µs and ms cleanly, never "0 ms"
    expect(svg).toContain(">1 µs<");
    expect(svg).toContain(">10 µs<");
    expect(svg).toContain(">100 µs<");
    expect(svg).toContain(">1 ms<");
    expect(svg).toContain(">10 ms<");
    expect(svg).not.toContain(">0 ms<");

    // Plain barChartSvg log scale must also never emit "0 ms"
    const flatSvg = barChartSvg([
      { label: "Fast", valueMs: 0.005, kind: "wasm" },
      { label: "Slow", valueMs: 56.12, kind: "js" },
    ]);
    expect(flatSvg).toContain(">10 µs<");
    expect(flatSvg).toContain(">100 µs<");
    expect(flatSvg).not.toContain(">0 ms<");
  });

  it("unified public/data/catalog.json reconciles 1-to-1 with all 57 playground benchmarks plus 2 excluded workloads", () => {
    const catalog = JSON.parse(readFileSync(join(REPO_ROOT, "public/data/catalog.json"), "utf8"));
    const pgSrc = readFileSync(join(REPO_ROOT, "public/playground.js"), "utf8");
    const pgBlock = pgSrc.match(/const PLAYGROUND_WORKLOADS = \[([\s\S]*?)\n\];/)?.[1] ?? "";
    const pgSlugs = [...pgBlock.matchAll(/slug:\s*"([^"]+)"/g)].map((m) => m[1]);

    expect(catalog.summary).toEqual({
      total: 59,
      runnable: 57,
      excluded: 2,
      planned: 0,
      withMultilang: 56,
      withRealDom: 11,
    });
    expect(catalog.entries.length).toBe(59);

    const runnableSlugs = catalog.entries
      .filter((e: { status: string }) => e.status === "runnable")
      .map((e: { slug: string }) => e.slug);
    expect(runnableSlugs).toEqual(pgSlugs);

    for (const entry of catalog.entries) {
      if (entry.status === "runnable") {
        expect(typeof entry.route).toBe("string");
        expect(entry.route.startsWith("/benchmarks/")).toBe(true);
      } else {
        expect(entry.status).toBe("excluded");
        expect(typeof entry.exclusionReason).toBe("string");
        expect(entry.exclusionReason.length).toBeGreaterThan(20);
      }
    }
  });

  it("public/data/track-b.v1.json matches all 53 manifests with validated Track B variants and side-by-side Track A/B source links", async () => {
    const { buildRegistry } = await import("../scripts/build-track-b-registry.mjs");
    const built = buildRegistry();
    const committed = JSON.parse(
      readFileSync(join(REPO_ROOT, "public/data/track-b.v1.json"), "utf8"),
    );
    expect(committed).toEqual(built);
    expect(committed.summary.workloads).toBe(57);
    expect(committed.summary.workloadsWithVariants).toBe(56);
    expect(committed.summary.variantRows).toBe(206);
    expect(committed.summary.workloadsWithoutRoute).toBe(0);

    const staticManifest = JSON.parse(
      readFileSync(join(REPO_ROOT, "worker/static-routes.manifest.json"), "utf8"),
    );
    const routeSet = new Set(staticManifest.routes.map((r: [string, string, string]) => r[0]));

    for (const w of committed.workloads) {
      for (const v of w.variants) {
        expect(typeof v.source, `${w.workloadId}/${v.key} source`).toBe("string");
        expect(typeof v.githubUrl, `${w.workloadId}/${v.key} githubUrl`).toBe("string");
        expect(typeof v.baselineSource, `${w.workloadId}/${v.key} baselineSource`).toBe("string");
        expect(typeof v.baselineGithubUrl, `${w.workloadId}/${v.key} baselineGithubUrl`).toBe(
          "string",
        );
        if (v.key === "js-opt" && v.source.startsWith("/benchmarks/multilang-wasm/")) {
          expect(routeSet.has(v.source), `${v.source} must be in static-routes.manifest.json`).toBe(
            true,
          );
        }
      }
    }

    // Verify detail-page Track B comparison renders paired Track A vs Track B chart + source links
    const { trackBComparisonHtml } = await import("/benchmark-report.js");
    const { summarize } = await import("/measurement-model.js");
    const html = trackBComparisonHtml({
      trackARows: [
        {
          key: "c",
          label: "C / Wasm",
          source: "/benchmarks/multilang-wasm/audio-fir/fir.c",
          githubSourceUrl:
            "https://github.com/PaulKinlan/wasm-vs-js/blob/main/benchmarks/multilang-wasm/audio-fir/fir.c",
          summary: summarize([7.6, 7.7, 7.65, 7.68, 7.72], { scope: "kernel", label: "C / Wasm" }),
        },
      ],
      trackBRows: [
        {
          key: "c-simd",
          label: "C SIMD128 (4-tap unrolled)",
          baseline: "c",
          baselineLabel: "C / Wasm",
          baselineSource: "/benchmarks/multilang-wasm/audio-fir/fir.c",
          baselineGitHubUrl:
            "https://github.com/PaulKinlan/wasm-vs-js/blob/main/benchmarks/multilang-wasm/audio-fir/fir.c",
          source: "/benchmarks/multilang-wasm/audio-fir/fir_simd.c",
          githubSourceUrl:
            "https://github.com/PaulKinlan/wasm-vs-js/blob/main/benchmarks/multilang-wasm/audio-fir/fir_simd.c",
          toolchain: "clang --target=wasm32 -O3 -msimd128 -nostdlib",
          equivalence: "bit-identical",
          outputDigest: "0x8a9a963f",
          bytes: 2436,
          optimizationLog: "32-wide 4-tap unrolled f32x4 SIMD",
          summary: summarize([1.1, 1.11, 1.1, 1.12, 1.09], {
            scope: "kernel",
            label: "C SIMD128 (4-tap unrolled)",
          }),
        },
      ],
      iterations: 5,
    });
    expect(html).toContain('data-scope="track-b"');
    expect(html).toContain("Track A Baseline vs Track B Optimized");
    expect(html).toContain("wvj-bar-track-b");
    expect(html).toContain("wvj-swatch-track-b");
    expect(html).toContain("fir_simd.c");
    expect(html).toContain("fir.c");
    expect(html).toContain("/benchmarks/track-b/");
    expect(html).toContain("vs C / Wasm");

    const emptyHtml = trackBComparisonHtml({
      trackARows: [],
      trackBRows: [],
      iterations: 5,
      showEmptyNotice: true,
    });
    expect(emptyHtml).toContain("Track B: none for this workload");
    expect(emptyHtml).toContain("/benchmarks/track-b/");
  });

  it("groupedBarChartSvg supports mixed 2-bar and 3-bar JS/Track A/Track B series and styles prevent SHA-256 overflow", async () => {
    const { groupedBarChartSvg } = await import("/benchmark-report.js");
    const svgHtml = groupedBarChartSvg(
      [
        {
          title: "Batched Matrix Multiply (GEMM)",
          subtitle: "A: 1.4× · B: 11.4× vs JS",
          bars: [
            { tag: "JS", label: "JavaScript (Track A)", valueMs: 5.14, kind: "js" },
            { tag: "A · Rust", label: "Rust / Wasm (Track A)", valueMs: 3.59, kind: "wasm" },
            { tag: "B · C", label: "C (i-k-j + SIMD128) (Track B)", valueMs: 0.45, kind: "track-b" },
          ],
        },
        {
          title: "Markdown CMS Render",
          subtitle: "A: 2.6× vs JS (no Track B)",
          bars: [
            { tag: "JS", label: "JavaScript (Track A)", valueMs: 56.12, kind: "js" },
            { tag: "A · Rust", label: "Rust / Wasm (Track A)", valueMs: 21.16, kind: "wasm" },
          ],
        },
      ],
      {
        title: "Workload Execution: JS vs Fastest Track A vs Fastest Track B",
        legend: [
          { label: "JavaScript", kind: "js" },
          { label: "Fastest Track A Wasm", kind: "wasm" },
          { label: "Fastest Track B Wasm", kind: "track-b" },
        ],
      },
    );
    expect(svgHtml).toContain("wvj-bar-js");
    expect(svgHtml).toContain("wvj-bar-wasm");
    expect(svgHtml).toContain("wvj-bar-track-b");
    expect(svgHtml).toContain("wvj-swatch-track-b");
    expect(svgHtml).toContain("A · Rust");
    expect(svgHtml).toContain("B · C");
    expect(svgHtml).toContain("Fastest Track B Wasm");

    const css = readFileSync(join(REPO_ROOT, "public/styles.css"), "utf8");
    expect(css).toContain("--series-track-b:");
    expect(css).toContain(".wvj-bar-track-b");
    expect(css).toContain(".wvj-swatch-track-b");
    expect(css).toContain(".wvj-nowrap");
    expect(css).toMatch(/\.notice\s*\{[^}]*overflow-wrap:\s*anywhere/s);

    const pg = readFileSync(join(REPO_ROOT, "public/playground.js"), "utf8");
    expect(pg).toContain("function formatDigestHtml");
    expect(pg).toContain("function getFastestTrackBWasm");
    expect(pg).toContain("Workload Execution: JS vs Fastest Track A vs Fastest Track B");
  });

  it("keeps #perf-reporting single-column across all benchmark detail pages, renders collision-free scatter legends, and keeps tables compact", async () => {
    const css = readFileSync(join(REPO_ROOT, "public/styles.css"), "utf8");
    expect(css).toContain(
      ".detail-grid:not(#perf-reporting):not(#multilang-reporting):not(.perf-reporting .detail-grid)",
    );
    expect(css).toMatch(/#perf-reporting,\s*#perf-reporting\.detail-grid[\s\S]*?flex-direction:\s*column/s);
    expect(css).toContain("@media print");

    const { sizeVsSpeedChartSvg, scopeTableHtml } = await import("/benchmark-report.js");
    const { summarize } = await import("/measurement-model.js");
    const scatterHtml = sizeVsSpeedChartSvg(
      [
        { label: "JavaScript", bytes: 8200, valueMs: 4.74, kind: "js" },
        { label: "Raw WAT", bytes: 5100, valueMs: 0.14, kind: "wasm" },
        { label: "C / Wasm", bytes: 5200, valueMs: 0.14, kind: "wasm" },
        { label: "C++ / Wasm", bytes: 5300, valueMs: 0.15, kind: "wasm" },
        { label: "AssemblyScript", bytes: 5400, valueMs: 0.20, kind: "wasm" },
      ],
      { title: "Payload footprint vs warm execution speed" },
    );
    expect(scatterHtml).toContain("wvj-scatter-dot");
    expect(scatterHtml).toContain("wvj-scatter-num");
    expect(scatterHtml).toContain("wvj-scatter-legend");
    expect(scatterHtml).toContain("Raw WAT");
    expect(scatterHtml).toContain("AssemblyScript");

    const tableHtml = scopeTableHtml({
      scopeId: "kernel",
      rows: [
        {
          label: "JavaScript",
          summary: summarize([4.7, 4.74, 4.8], { scope: "kernel", label: "JavaScript" }),
          source: "/benchmarks/v1/text-gc-document-edit/workload.js",
          outputDigest: "0x6acfb345",
          bytes: 8200,
        },
        {
          label: "Raw WAT",
          summary: summarize([0.14, 0.14, 0.15], { scope: "kernel", label: "Raw WAT" }),
          source: "/benchmarks/multilang-wasm/text-gc-document-edit/gc_document_edit_trace.wat",
          outputDigest: "0x6acfb345",
          bytes: 5100,
        },
      ],
      baselineLabel: "JavaScript",
      iterations: 3,
    });
    const thCount = (tableHtml.match(/<th scope="col"/g) ?? []).length;
    expect(thCount).toBe(6);
    expect(tableHtml).toContain("vs JavaScript");
    expect(tableHtml).toContain('class="wvj-digest"');
  });

  it("explains Track A (default LLM output) vs Track B (Wasm + JS) on homepage, reports Track B in top KPIs, and wires Live DOM visual verification", () => {
    const indexHtml = readFileSync(join(REPO_ROOT, "public/index.html"), "utf8");
    expect(indexHtml).toContain("Track A: Default LLM / First-Pass Output");
    expect(indexHtml).toContain("Track B: Target-Optimized (Wasm &amp; JS)");
    expect(indexHtml).toContain("js-opt");
    expect(indexHtml).not.toContain("Four things that decide JS vs Wasm speed");

    const pg = readFileSync(join(REPO_ROOT, "public/playground.js"), "utf8");
    expect(pg).toContain("medianTrackBVsJs");
    expect(pg).toContain("peakTrackBVsJs");
    expect(pg).toContain("trackBJsEntries");
    expect(pg).toContain("?watch-dom=1");
    expect(pg).toContain("Watch Live DOM");

    const bridge = readFileSync(join(REPO_ROOT, "public/iframe-benchmark-bridge.js"), "utf8");
    expect(bridge).toContain("runVisualInspection");
    expect(bridge).toContain("wvj-benchmark-visual");
    expect(bridge).toContain("MutationObserver");

    const runner = readFileSync(join(REPO_ROOT, "public/unified-runner.js"), "utf8");
    expect(runner).toContain("attachDomVisualInspector");
    expect(runner).toContain("Live DOM Verification Inspector");
    expect(runner).toContain("wvj-watch-dom-btn");

    const coverage = JSON.parse(readFileSync(join(REPO_ROOT, "public/data/coverage.v1.json"), "utf8"));
    expect(coverage.targetEngines).toEqual(["js", "wat", "asc", "c", "cpp", "rs", "go", "dart"]);
    expect(coverage.summary.withMultilang).toBe(57);
    expect(coverage.summary.fullyCovered).toBe(57);
  });

  it("verifies Wasm memory & GC binary audit (Dart WasmGC with or without interop memory, 54 Go bundled-GC, 8 AS-GC)", async () => {
    const { buildWasmBinaryAudit } = await import("../scripts/build-wasm-inspect.mjs");
    const built = buildWasmBinaryAudit();
    const committed = JSON.parse(
      readFileSync(join(REPO_ROOT, "public/data/wasm-binary-audit.v1.json"), "utf8"),
    );
    expect(committed).toEqual(built);
    expect(committed.summary.allValid).toBe(true);
    expect(committed.summary.dartTrackA.count).toBe(54);
    expect(committed.summary.dartTrackA.withWasmGcTypes).toBe(54);
    expect(committed.summary.dartTrackB.withWasmGcTypes).toBe(committed.summary.dartTrackB.count);
    // dart2wasm gives some modules one fixed page of linear memory for
    // typed-array interop. Such a module is WasmGC + interop memory; a Dart
    // module without it is pure WasmGC. Nothing else is allowed.
    const dart = committed.binaries.filter((b: { kind: string }) => b.kind === "dart");
    expect(dart.length).toBe(
      committed.summary.dartTrackA.count + committed.summary.dartTrackB.count,
    );
    for (const b of dart) {
      expect(b.hasWasmGcTypes).toBe(true);
      expect(b.importsLinearMemory).toBe(false);
      expect(b.memoryModel).toBe(b.hasLinearMemory ? "wasmgc-hybrid" : "wasmgc-host-gc");
      if (b.hasLinearMemory) {
        // Enforce the "one fixed 64 KiB page" claim: memory section (id 5) must
        // declare exactly 1 memory with limits flags=1 (has max), min=1, max=1.
        const wasmBytes = readFileSync(join(REPO_ROOT, "public", b.url));
        let pos = 8;
        let memSection: Uint8Array | null = null;
        while (pos < wasmBytes.length) {
          const sid = wasmBytes[pos++];
          let slen = 0;
          let shift = 0;
          while (pos < wasmBytes.length) {
            const byte = wasmBytes[pos++];
            slen |= (byte & 0x7f) << shift;
            if ((byte & 0x80) === 0) break;
            shift += 7;
          }
          if (sid === 5) {
            memSection = wasmBytes.subarray(pos, pos + slen);
            break;
          }
          pos += slen;
        }
        expect(memSection, `${b.url}: missing memory section`).not.toBeNull();
        expect([...memSection!], `${b.url}: expected single fixed 1-page memory`).toEqual([1, 1, 1, 1]);
      }
    }
    expect(
      committed.summary.dartTrackA.withLinearMemory + committed.summary.dartTrackB.withLinearMemory,
    ).toBe(dart.filter((b: { hasLinearMemory: boolean }) => b.hasLinearMemory).length);
    expect(committed.summary.go.count).toBe(54);
    expect(committed.summary.go.withLinearMemory).toBe(54);
    expect(committed.summary.byModel.linearBundledGcAsc.count).toBe(8);
    expect(committed.summary.byModel.linearBundledGcAsc.withLinearMemory).toBe(8);
  });
});
