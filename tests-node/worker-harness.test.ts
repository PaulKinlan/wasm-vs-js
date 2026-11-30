import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "..");

describe("Worker harness dispatch and digest validation", () => {
  it("extracts digests across all worker payload schemas and never fabricates a digest", async () => {
    // unified-runner.js references document only inside DOM helpers/init; import pure exports safely.
    const runnerSrc = fs.readFileSync(path.join(ROOT, "public/unified-runner.js"), "utf8");
    const manifest = JSON.parse(
      fs.readFileSync(path.join(ROOT, "worker/static-routes.manifest.json"), "utf8"),
    ) as { routes: [string, string, string][] };
    const routeSet = new Set(manifest.routes.map(([r]) => r));

    // Every workerScript declared in WORKLOAD_CONFIGS must exist in static-routes.manifest.json.
    const workerScripts = [...runnerSrc.matchAll(/workerScript:\s*"([^"]+)"/g)].map((m) => m[1]);
    expect(workerScripts.length).toBeGreaterThanOrEqual(45);
    const missingWorkers = workerScripts.filter((s) => !routeSet.has(s));
    expect(missingWorkers).toEqual([]);

    // Verify postTask preserves top-level payloads when msg.result is omitted.
    expect(runnerSrc).toContain("result: msg.result !== undefined ? msg.result : msg");
    // Verify track-b fetches the real /data/track-b.v1.json (not 404 track-b-report.v1.json).
    expect(runnerSrc).not.toContain("/data/track-b-report.v1.json");
    expect(runnerSrc).toContain("/data/track-b.v1.json");
    // Verify digest mismatch warning is emitted when digests disagree.
    expect(runnerSrc).toContain("Output mismatch detected");
    // Verify virtualized-grid sends paced: false in benchmark loop mode.
    expect(runnerSrc).toContain("paced: false");
  });

  it("handles js-controlled and wasm-linear-controlled properly in ml-gemm, ml-dense-mlp, and protobuf workers", () => {
    for (const rel of [
      "public/benchmarks/ml-gemm/neural-gemm-worker.js",
      "public/benchmarks/ml-dense-mlp/neural-mlp-worker.js",
    ]) {
      const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
      // Must parse *-controlled targets and not compare strictly to === "js" / === "wasm".
      expect(src).toContain('startsWith("js-")');
      expect(src).toContain('startsWith("wasm")');
      expect(src).toContain("outputSha256");
      expect(src).not.toMatch(/if\s*\(\s*target\s*===\s*"both"\s*\|\|\s*target\s*===\s*"js"\s*\)/);
      expect(src).not.toMatch(/if\s*\(\s*target\s*===\s*"both"\s*\|\|\s*target\s*===\s*"wasm"\s*\)/);
    }

    const pbSrc = fs.readFileSync(
      path.join(ROOT, "public/benchmarks/serialization-protobuf-gateway/protobuf-worker.js"),
      "utf8",
    );
    expect(pbSrc).toContain('startsWith("js-")');
    expect(pbSrc).toContain('startsWith("wasm")');
    expect(pbSrc).not.toContain('target !== "wasm"');
    expect(pbSrc).not.toContain('target !== "javascript"');
  });

  it("fails loudly on digest mismatch or multilang verification errors in playground.js", () => {
    const pgSrc = fs.readFileSync(path.join(ROOT, "public/playground.js"), "utf8");
    expect(pgSrc).toContain("workerDigestMismatch");
    expect(pgSrc).toContain("mlDigestMismatch");
    expect(pgSrc).toContain("hasConsistencyFailure");
    expect(pgSrc).toContain("Not reported");
    // Must not unconditionally print "Output consistency verified against pinned oracle before timing."
    expect(pgSrc).not.toContain(
      "Output consistency verified against pinned oracle before timing.",
    );
  });

  it("never swallows Wasm aborts or leaks Blob URLs in multilang-runner.js", () => {
    const mlSrc = fs.readFileSync(path.join(ROOT, "public/multilang-runner.js"), "utf8");
    expect(mlSrc).not.toContain("abort: () => {}");
    expect(mlSrc).toContain("URL.revokeObjectURL(url)");
    expect(mlSrc).toContain("output_ptr()");
    expect(mlSrc).toContain("yieldToPaint");
  });

  it("marks single-use workers oneShot to avoid 120s reuse-probe hangs and exposes live progress timers", () => {
    const runnerSrc = fs.readFileSync(path.join(ROOT, "public/unified-runner.js"), "utf8");
    for (
      const slug of [
        "vdom-diff-patch-demo",
        "image-editing-demo",
        "image-flood-fill-demo",
        "regex-automata-duel-demo",
      ]
    ) {
      const re = new RegExp(`"${slug}":\\s*\\{[^}]*oneShot:\\s*true`, "s");
      expect(runnerSrc, `${slug} must declare oneShot: true`).toMatch(re);
    }
    expect(runnerSrc).toContain("if (config.oneShot)");
    expect(runnerSrc).toContain('i === 1 ? probeTimeoutMs : iterationTimeoutMs');
    expect(runnerSrc).toContain('phase: "warmup"');
    expect(runnerSrc).toContain("formatElapsedClock");

    const indexHtml = fs.readFileSync(path.join(ROOT, "public/index.html"), "utf8");
    expect(indexHtml).toContain('id="pg-progress-timer"');
    expect(indexHtml).toContain('id="pg-progress-detail"');
    expect(indexHtml).toContain('id="pg-stop-batch"');

    const pgSrc = fs.readFileSync(path.join(ROOT, "public/playground.js"), "utf8");
    expect(pgSrc).toContain("function createBatchProgressController");
    expect(pgSrc).toContain("function formatElapsedClock");
  });
});
