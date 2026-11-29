import { createExecutionContext, env, SELF, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import v2Ledger from "../../catalog/v2-proposal-implementation-status.v1.json";
import { hashCanonicalEnvelope } from "../../lib/canonical.ts";
import { CANONICAL_DEMO_REDIRECTS } from "../../lib/canonical-demo-redirects.ts";
import { D1RunStore, MAX_RUN_BYTES, readBodyWithLimit } from "../d1-store.ts";
import worker from "../index.ts";
import { handleReportingRoute } from "../reporting-api.ts";

async function makeValidRun(
  overrides: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const zeroHash = "0".repeat(64);
  const run: Record<string, unknown> = {
    schemaVersion: 1,
    runId: "run_0000000000000001",
    capturedAt: new Date().toISOString(),
    suite: {
      version: "0.1.0-m1-pilot",
      commit: "9c309c4941d1b8550c15f8549f95a5636a634ef6",
      collectorVersion: "0.1.0",
    },
    benchmark: {
      id: "sum-u32",
      version: 1,
      tier: "T2",
      inputManifestSha256: zeroHash,
    },
    variant: {
      id: "js-controlled",
      target: "javascript",
      track: "controlled",
      cacheState: "validation",
    },
    build: {
      sourceRepository: "https://github.com/PaulKinlan/wasm-vs-js",
      sourceCommit: "9c309c4941d1b8550c15f8549f95a5636a634ef6",
      sourceSha256: zeroHash,
      artifacts: [{ name: "benchmarks/sum-u32/workload.js", sha256: zeroHash }],
      lockfiles: [{ name: "package-lock.json", sha256: zeroHash }],
      command: "npm run build",
      toolchains: ["Node 24", "wabt 1.0.37"],
      flags: [],
      footprint: { rawBytes: 662, gzipBytes: 332, brotliBytes: 300, requestCount: 1 },
    },
    environment: {
      browser: {
        name: "Fixture Browser",
        version: "1",
        engine: "Fixture",
        headless: true,
        launchArguments: [],
      },
      os: "Linux",
      kernel: "Linux 6.x",
      architecture: "x86_64",
      hardware: "fixture",
      physicalCores: 4,
      logicalCores: 8,
      ramBytes: 1024,
      automation: "vitest",
      automationProtocol: "none",
      profileId: "profile-1",
      freshLaunchId: "launch-1",
      pairedBlockId: "block-1",
      viewport: { width: 1280, height: 720, dpr: 1 },
      refreshHz: 60,
    },
    conditions: {
      secureContext: true,
      crossOriginIsolated: true,
      serviceWorker: "none",
      network: "fixture",
      throttling: "none",
      profilerEnabled: false,
      randomSeed: "seed-1",
      orderIndex: 0,
    },
    capabilities: {
      pilot: true,
      measurementBatchSize: 1,
      coldProfileAttested: false,
      assetsPrimed: false,
    },
    correctness: {
      status: "passed",
      outputSha256: zeroHash,
      workCounters: { items: 65_536, "boundary-crossings": 1 },
    },
    samples: [
      { iteration: 0, phase: "execute", durationMs: 2.1, valid: true },
      { iteration: 1, phase: "execute", durationMs: 1.4, valid: true },
    ],
    metrics: [
      {
        id: "metric-1",
        metric: "timer-quantum",
        availability: { state: "supported" },
        value: 0.001,
        unit: "ms",
        scope: "window",
        comparability: "cross-browser-with-conditions",
        provenance: { source: "performance-timeline", capturedAt: new Date().toISOString() },
      },
    ],
    failures: [],
    ...overrides,
  };
  run.payloadSha256 = await hashCanonicalEnvelope(run);
  return run;
}

async function fetchWithEnv(
  request: Request,
  envOverrides: Partial<Env> = {},
): Promise<Response> {
  const ctx = createExecutionContext();
  const mergedEnv = { ...env, ...envOverrides } as Env;
  const response = await worker.fetch(request, mergedEnv, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

function assertStandardSecurityHeaders(res: Response): void {
  expect(res.headers.get("cross-origin-opener-policy")).toBe("same-origin");
  expect(res.headers.get("cross-origin-embedder-policy")).toBe("require-corp");
  expect(res.headers.get("cross-origin-resource-policy")).toBe("cross-origin");
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  expect(res.headers.get("permissions-policy")).toBe(
    "camera=(), microphone=(), geolocation=()",
  );
  expect(res.headers.get("cache-control")).toBe("no-store");
  const csp = res.headers.get("content-security-policy") ?? "";
  expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval' blob: 'unsafe-eval'");
  expect(csp).toContain("worker-src 'self' blob:");
  expect(csp).not.toContain("'unsafe-inline'");
  expect(csp).toContain("frame-ancestors 'self' https://aifoc.us https://*.aifoc.us *");
}

describe("Static routes, headers, and MIME types", () => {
  it("serves homepage, catalog, evidence, results, and core pages with COOP/COEP/CSP headers", async () => {
    for (
      const path of [
        "/",
        "/benchmarks",
        "/benchmarks/",
        "/evidence",
        "/evidence/",
        "/evidence/v1/acceptance.json",
        "/evidence/v2-proposals/",
        "/experiments/",
        "/experiments/m1-chrome-sum-u32-v1.json",
        "/results/",
        "/coverage/",
        "/methodology/",
        "/styles.css",
        "/app.js",
        "/results-explorer.js",
        "/unified-runner.js",
        "/multilang-runner.js",
      ]
    ) {
      const res = await SELF.fetch(`https://wasm-vs-js.test${path}`);
      expect(res.status, `GET ${path}`).toBe(200);
      assertStandardSecurityHeaders(res);
      await res.body?.cancel();
    }
  });

  it("serves WASM artifacts with application/wasm MIME and valid magic bytes", async () => {
    for (
      const path of [
        "/artifacts/sum-u32/sum-u32.wasm",
        "/artifacts/v2/ml-gemm/ml-gemm.wasm",
        "/artifacts/audio-fft/audio-fft.wasm",
        "/assets/sqlite-notebook/sqlite3.wasm",
        "/artifacts/multilang-wasm-benchmark/sum_c.wasm",
        "/artifacts/autoresearch/sum-u32_c_simd128.wasm",
      ]
    ) {
      const res = await SELF.fetch(`https://wasm-vs-js.test${path}`);
      expect(res.status, `GET ${path}`).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/wasm");
      assertStandardSecurityHeaders(res);
      const bytes = new Uint8Array(await res.arrayBuffer());
      expect(bytes.slice(0, 4)).toEqual(new Uint8Array([0x00, 0x61, 0x73, 0x6d]));
    }
  });

  it("serves exact specialized Content-Types and non-public repo assets", async () => {
    const cases: Array<[string, string]> = [
      ["/favicon.ico", "image/svg+xml"],
      ["/data/base-workload-implementation.schema.json", "application/schema+json; charset=utf-8"],
      ["/benchmarks/sum-u32/workload.js", "text/javascript; charset=utf-8"],
      ["/benchmarks/v2/ml-gemm/workload.js", "text/javascript; charset=utf-8"],
      ["/benchmarks/multilang-wasm/sum_u32.c", "text/plain; charset=utf-8"],
      ["/benchmarks/multilang-wasm/todomvc_engine.c", "text/plain; charset=utf-8"],
      ["/artifacts/base-gltf-viewer/Avocado.gltf", "model/gltf+json"],
      ["/artifacts/base-network-pcap-decode/fixture.pcap", "application/vnd.tcpdump.pcap"],
      ["/benchmarks/ml-gemm/index.html", "text/html; charset=utf-8"],
    ];

    for (const [path, expectedType] of cases) {
      const res = await SELF.fetch(`https://wasm-vs-js.test${path}`);
      expect(res.status, `GET ${path}`).toBe(200);
      expect(res.headers.get("content-type"), `Content-Type for ${path}`).toBe(expectedType);
      assertStandardSecurityHeaders(res);
      await res.body?.cancel();
    }
  });

  it("serves HEAD requests with 200, security headers, and empty body", async () => {
    const res = await SELF.fetch("https://wasm-vs-js.test/artifacts/sum-u32/sum-u32.wasm", {
      method: "HEAD",
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/wasm");
    assertStandardSecurityHeaders(res);
    expect((await res.arrayBuffer()).byteLength).toBe(0);
  });

  it("serves verified SQLite notebook runtime trust root", async () => {
    const res = await SELF.fetch(
      "https://wasm-vs-js.test/assets/sqlite-notebook/runtime-trust-root.json",
    );
    expect(res.status).toBe(200);
    assertStandardSecurityHeaders(res);
    const body = await res.json() as Record<string, unknown>;
    expect(body.schemaVersion).toBe(1);
    expect(body.runtimeManifestSha256).toBe(
      "dad3247e8acc160c10f2f627b9cb310f71677af805fb28ad1c352aea26790a4a",
    );
    expect(typeof body.pageSha256).toBe("string");
    expect(typeof body.runnerSha256).toBe("string");
  });

  it("resolves every v2 proposal ledger public link with 200 and security headers", async () => {
    const publicPaths = new Set<string>();
    for (const entry of v2Ledger.entries) {
      for (const link of entry.artifacts.publicLinks) publicPaths.add(link.url);
      for (const link of entry.validationResults.publicEvidenceLinks) {
        publicPaths.add(link.url);
      }
    }
    expect(publicPaths.size).toBe(28);
    for (const path of publicPaths) {
      const res = await SELF.fetch(`https://wasm-vs-js.test${path}`);
      expect(res.status, `GET ${path}`).toBe(200);
      assertStandardSecurityHeaders(res);
      await res.body?.cancel();
    }
  });
});

describe("Redirects and public-mode restrictions", () => {
  it("redirects retired /run paths with 302", async () => {
    for (const path of ["/run", "/run/", "/run.html"]) {
      const res = await SELF.fetch(`https://wasm-vs-js.test${path}`, { redirect: "manual" });
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe("/#workload-sum-u32");
    }
  });

  it("redirects every retired /demos/ and alias route permanently to a live canonical benchmark", async () => {
    const targets = new Set<string>();
    for (const [from, to] of CANONICAL_DEMO_REDIRECTS) {
      const res = await SELF.fetch(`https://wasm-vs-js.test${from}`, { redirect: "manual" });
      expect(res.status, `GET ${from}`).toBe(301);
      expect(res.headers.get("location"), `Location for ${from}`).toBe(to);
      targets.add(to);
    }

    for (const target of targets) {
      const res = await SELF.fetch(`https://wasm-vs-js.test${target}`, { redirect: "manual" });
      expect(res.status, `Target ${target}`).toBe(200);
      await res.body?.cancel();
    }
  });

  it("enforces fail-closed read-only public mode and hides local-only routes", async () => {
    const healthRes = await SELF.fetch("https://wasm-vs-js.test/healthz");
    expect(healthRes.status).toBe(200);
    assertStandardSecurityHeaders(healthRes);
    const health = await healthRes.json() as Record<string, unknown>;
    expect(health.status).toBe("ok");
    expect(health.mode).toBe("public-read-only");
    expect(health.acceptedImplementationCommit).toBe(
      "9c309c4941d1b8550c15f8549f95a5636a634ef6",
    );
    expect("localCheckoutCommit" in health).toBe(false);

    const summaryRes = await SELF.fetch("https://wasm-vs-js.test/api/summary");
    expect(summaryRes.status).toBe(200);
    const summary = await summaryRes.json() as Record<string, unknown>;
    expect(summary.claimStatus).toBe("no-runs");
    expect(summary.runCount).toBe(0);

    for (const path of ["/api/runs", "/api/runs/example", "/api/corpus/manifest?token=x"]) {
      const res = await SELF.fetch(`https://wasm-vs-js.test${path}`);
      expect(res.status, `GET ${path}`).toBe(403);
      assertStandardSecurityHeaders(res);
    }

    for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      for (
        const path of ["/styles.css", "/api/runs", "/demos/cad-parametric-bracket", "/unknown"]
      ) {
        const res = await SELF.fetch(`https://wasm-vs-js.test${path}`, { method });
        expect(res.status, `${method} ${path}`).toBe(403);
        assertStandardSecurityHeaders(res);
      }
    }

    for (
      const hidden of [
        "/runner.js",
        "/corpus-run",
        "/corpus-run.js",
        "/benchmarks/audio-fft/benchmark.json",
        "/_files/public/index.html",
        "/source/server.ts",
        "/artifacts/sum-u32/../server.ts",
        "/artifacts/audio-fft/unknown.json",
      ]
    ) {
      const res = await SELF.fetch(`https://wasm-vs-js.test${hidden}`);
      expect(res.status, `GET ${hidden}`).toBe(404);
      assertStandardSecurityHeaders(res);
    }
  });
});

describe("M3 Reporting API and D1RunStore", () => {
  it("reports D1 health via GET /v1/health", async () => {
    const res = await SELF.fetch("https://wasm-vs-js.test/v1/health");
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.storage).toBe("d1");
    expect(body.d1).toBe("connected");
    expect(body.mode).toBe("public");
  });

  it("fails closed on POST /v1/runs in public mode when WASM_VS_JS_REPORTER_TOKEN is unset", async () => {
    const res = await SELF.fetch("https://wasm-vs-js.test/v1/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(503);
    const body = await res.json() as { error: string };
    expect(body.error).toContain("reporter token not configured");
  });

  it("enforces Bearer auth, content-type, byte cap, schema, hash, and timestamp skew on POST /v1/runs", async () => {
    const tokenEnv = { WASM_VS_JS_REPORTER_TOKEN: "test-secret-token" };

    // Missing auth -> 401
    const unauth = await fetchWithEnv(
      new Request("https://wasm-vs-js.test/v1/runs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
      tokenEnv,
    );
    expect(unauth.status).toBe(401);

    // Wrong auth -> 401
    const wrongAuth = await fetchWithEnv(
      new Request("https://wasm-vs-js.test/v1/runs", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer wrong-token",
        },
        body: "{}",
      }),
      tokenEnv,
    );
    expect(wrongAuth.status).toBe(401);

    // Wrong content-type -> 415
    const wrongType = await fetchWithEnv(
      new Request("https://wasm-vs-js.test/v1/runs", {
        method: "POST",
        headers: {
          "content-type": "text/plain",
          authorization: "Bearer test-secret-token",
        },
        body: "hello",
      }),
      tokenEnv,
    );
    expect(wrongType.status).toBe(415);

    // Oversized body -> 413
    const oversized = await fetchWithEnv(
      new Request("https://wasm-vs-js.test/v1/runs", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer test-secret-token",
        },
        body: "x".repeat(MAX_RUN_BYTES + 10),
      }),
      tokenEnv,
    );
    expect(oversized.status).toBe(413);

    // Invalid JSON -> 400
    const badJson = await fetchWithEnv(
      new Request("https://wasm-vs-js.test/v1/runs", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer test-secret-token",
        },
        body: "{not-json",
      }),
      tokenEnv,
    );
    expect(badJson.status).toBe(400);

    // Invalid schema -> 400
    const badSchema = await fetchWithEnv(
      new Request("https://wasm-vs-js.test/v1/runs", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer test-secret-token",
        },
        body: JSON.stringify({ not: "a valid run" }),
      }),
      tokenEnv,
    );
    expect(badSchema.status).toBe(400);
    expect(((await badSchema.json()) as { error: string }).error).toContain("schema denied");

    // Hash mismatch -> 400
    const badHashRun = await makeValidRun({ runId: "run_badhash_00000001" });
    badHashRun.payloadSha256 = "f".repeat(64);
    const badHash = await fetchWithEnv(
      new Request("https://wasm-vs-js.test/v1/runs", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer test-secret-token",
        },
        body: JSON.stringify(badHashRun),
      }),
      tokenEnv,
    );
    expect(badHash.status).toBe(400);
    expect(((await badHash.json()) as { error: string }).error).toContain("hash denied");

    // Future timestamp skew -> 400
    const skewedRun = await makeValidRun({
      runId: "run_skewed_000000001",
      capturedAt: new Date(Date.now() + 600_000).toISOString(),
    });
    const skewed = await fetchWithEnv(
      new Request("https://wasm-vs-js.test/v1/runs", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer test-secret-token",
        },
        body: JSON.stringify(skewedRun),
      }),
      tokenEnv,
    );
    expect(skewed.status).toBe(400);
    expect(((await skewed.json()) as { error: string }).error).toContain("skew");
  });

  it("stores, deduplicates, retrieves, filters, summarizes, and reports headroom in D1", async () => {
    const tokenEnv = { WASM_VS_JS_REPORTER_TOKEN: "test-secret-token" };
    const run1 = await makeValidRun({
      runId: "run_valid_0000000001",
      capturedAt: new Date(Date.now() - 2000).toISOString(),
    });
    const run2 = await makeValidRun({
      runId: "run_valid_0000000002",
      capturedAt: new Date(Date.now() - 1000).toISOString(),
      benchmark: {
        id: "ml-gemm",
        version: 1,
        tier: "T2",
        inputManifestSha256: "0".repeat(64),
      },
      variant: {
        id: "wasm-linear-controlled",
        target: "wasm-linear",
        track: "controlled",
        cacheState: "warm",
      },
    });

    // POST run1 -> 201 created
    const res1 = await fetchWithEnv(
      new Request("https://wasm-vs-js.test/v1/runs", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer test-secret-token",
          "cf-connecting-ip": "203.0.113.10",
        },
        body: JSON.stringify(run1),
      }),
      tokenEnv,
    );
    expect(res1.status).toBe(201);
    const body1 = await res1.json() as { stored: boolean; created: boolean; runId: string };
    expect(body1.stored).toBe(true);
    expect(body1.created).toBe(true);
    expect(body1.runId).toBe("run_valid_0000000001");

    // Idempotent re-POST of run1 -> 200 created=false
    const dupRes = await fetchWithEnv(
      new Request("https://wasm-vs-js.test/v1/runs", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer test-secret-token",
          "cf-connecting-ip": "203.0.113.10",
        },
        body: JSON.stringify(run1),
      }),
      tokenEnv,
    );
    expect(dupRes.status).toBe(200);
    const dupBody = await dupRes.json() as { created: boolean; runId: string };
    expect(dupBody.created).toBe(false);
    expect(dupBody.runId).toBe("run_valid_0000000001");

    // Same runId with modified payload -> 409 Conflict
    const conflictRun = await makeValidRun({
      runId: "run_valid_0000000001",
      capturedAt: new Date().toISOString(),
    });
    const conflictRes = await fetchWithEnv(
      new Request("https://wasm-vs-js.test/v1/runs", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer test-secret-token",
          "cf-connecting-ip": "203.0.113.10",
        },
        body: JSON.stringify(conflictRun),
      }),
      tokenEnv,
    );
    expect(conflictRes.status).toBe(409);

    // POST run2 -> 201
    const res2 = await fetchWithEnv(
      new Request("https://wasm-vs-js.test/v1/runs", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer test-secret-token",
          "cf-connecting-ip": "203.0.113.10",
        },
        body: JSON.stringify(run2),
      }),
      tokenEnv,
    );
    expect(res2.status).toBe(201);

    // GET /v1/runs
    const listRes = await SELF.fetch("https://wasm-vs-js.test/v1/runs?limit=10");
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json() as {
      runs: Array<{ runId: string }>;
      total: number;
      truncated: boolean;
    };
    expect(listBody.total).toBe(2);
    expect(listBody.truncated).toBe(false);
    expect(listBody.runs.map((r) => r.runId)).toEqual([
      "run_valid_0000000001",
      "run_valid_0000000002",
    ]);

    // GET /v1/runs?benchmark=ml-gemm
    const filteredRes = await SELF.fetch("https://wasm-vs-js.test/v1/runs?benchmark=ml-gemm");
    expect(filteredRes.status).toBe(200);
    const filteredBody = await filteredRes.json() as {
      runs: Array<{ runId: string }>;
      total: number;
    };
    expect(filteredBody.total).toBe(1);
    expect(filteredBody.runs[0].runId).toBe("run_valid_0000000002");

    // GET /v1/runs/:id
    const detailRes = await SELF.fetch("https://wasm-vs-js.test/v1/runs/run_valid_0000000001");
    expect(detailRes.status).toBe(200);
    expect(((await detailRes.json()) as { runId: string }).runId).toBe("run_valid_0000000001");

    // Missing run -> 404, invalid ID -> 400
    expect((await SELF.fetch("https://wasm-vs-js.test/v1/runs/missing-id")).status).toBe(404);
    expect((await SELF.fetch("https://wasm-vs-js.test/v1/runs/bad$id")).status).toBe(400);

    // GET /v1/summaries
    const sumRes = await SELF.fetch("https://wasm-vs-js.test/v1/summaries");
    expect(sumRes.status).toBe(200);
    const sumBody = await sumRes.json() as {
      totalRuns: number;
      benchmarkCounts: Record<string, number>;
      targetCounts: Record<string, number>;
    };
    expect(sumBody.totalRuns).toBe(2);
    expect(sumBody.benchmarkCounts["sum-u32"]).toBe(1);
    expect(sumBody.benchmarkCounts["ml-gemm"]).toBe(1);
    expect(sumBody.targetCounts["javascript"]).toBe(1);
    expect(sumBody.targetCounts["wasm-linear"]).toBe(1);

    // GET /v1/headroom
    const headroomRes = await SELF.fetch("https://wasm-vs-js.test/v1/headroom");
    expect(headroomRes.status).toBe(200);
    const headroom = await headroomRes.json() as {
      rowCount: number;
      estimatedBytes: number;
      maxRunBytes: number;
    };
    expect(headroom.rowCount).toBe(2);
    expect(headroom.estimatedBytes).toBeGreaterThan(0);
    expect(headroom.maxRunBytes).toBe(MAX_RUN_BYTES);

    // Unknown /v1/ route falls through
    expect((await SELF.fetch("https://wasm-vs-js.test/v1/unknown")).status).toBe(404);
  });

  it("enforces HTTP 405 on unsupported methods for /v1/* and allows unauthenticated POST in local mode", async () => {
    for (
      const [method, path] of [
        ["POST", "/v1/health"],
        ["DELETE", "/v1/runs"],
        ["POST", "/v1/runs/some-id"],
        ["POST", "/v1/summaries"],
        ["POST", "/v1/headroom"],
      ]
    ) {
      const res = await SELF.fetch(`https://wasm-vs-js.test${path}`, { method });
      expect(res.status, `${method} ${path}`).toBe(405);
    }

    // In local mode without a reporter token, POST /v1/runs bypasses the public auth gate
    const localRun = await makeValidRun({ runId: "run_local_0000000001" });
    const localReq = new Request("https://wasm-vs-js.test/v1/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(localRun),
    });
    const localRes = await handleReportingRoute(
      localReq,
      new URL(localReq.url),
      { store: new D1RunStore(env.DB), reporterToken: null },
      "local",
    );
    expect(localRes?.status).toBe(201);
  });

  it("returns HTTP 429 on POST /v1/runs after exceeding 30 requests per 60s window", async () => {
    const tokenEnv = { WASM_VS_JS_REPORTER_TOKEN: "rate-limit-secret" };
    const ip = "198.51.100.99";

    for (let i = 0; i < 30; i++) {
      const res = await fetchWithEnv(
        new Request("https://wasm-vs-js.test/v1/runs", {
          method: "POST",
          headers: {
            "content-type": "text/plain",
            authorization: "Bearer rate-limit-secret",
            "cf-connecting-ip": ip,
          },
          body: "probe",
        }),
        tokenEnv,
      );
      expect(res.status).toBe(415);
    }

    const throttled = await fetchWithEnv(
      new Request("https://wasm-vs-js.test/v1/runs", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer rate-limit-secret",
          "cf-connecting-ip": ip,
        },
        body: "{}",
      }),
      tokenEnv,
    );
    expect(throttled.status).toBe(429);
    expect(((await throttled.json()) as { error: string }).error).toContain("rate limit");
  });

  it("enforces durable D1 rate limiting, tombstone non-resurrection, and export/import", async () => {
    const store = new D1RunStore(env.DB);

    // Rate limit: 30 requests allowed, 31st blocked; other IP allowed
    for (let i = 0; i < 30; i++) {
      expect(await store.checkRateLimit("198.51.100.1")).toBe(true);
    }
    expect(await store.checkRateLimit("198.51.100.1")).toBe(false);
    expect(await store.checkRateLimit("198.51.100.2")).toBe(true);

    // Tombstone non-resurrection
    const run = await makeValidRun({ runId: "run_tombstone_000001" });
    await store.put(run);
    expect(await store.isTombstoned(String(run.payloadSha256))).toBe(false);

    const del = await store.delete("run_tombstone_000001");
    expect(del).toEqual({ deleted: true, tombstoned: true });
    expect(await store.get("run_tombstone_000001")).toBeNull();
    expect(await store.isTombstoned(String(run.payloadSha256))).toBe(true);

    await expect(store.put(run)).rejects.toThrow("tombstoned");

    // Logical export/import roundtrip
    const liveRun = await makeValidRun({ runId: "run_export_000000001" });
    await store.put(liveRun);
    const dump = await store.exportLogical();
    expect(dump.version).toBe(1);
    expect(dump.totalRuns).toBe(1);
    expect(dump.checksumSha256).toHaveLength(64);

    const reimport = await store.importLogical(dump);
    expect(reimport).toEqual({ imported: 0, skipped: 1, total: 1 });

    // Streaming body cap unit test
    const oversizedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(MAX_RUN_BYTES + 1));
        controller.close();
      },
    });
    await expect(readBodyWithLimit(oversizedStream, MAX_RUN_BYTES)).rejects.toThrow("cap");
  });
});
