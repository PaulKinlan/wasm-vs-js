// M3 reporting API routes for Cloudflare Workers backed by D1:
// POST/GET /v1/runs, GET /v1/runs/:id, GET /v1/summaries, GET /v1/health, GET /v1/headroom.

import { D1RunStore, MAX_RUN_BYTES, readBodyWithLimit } from "./d1-store.ts";

export type ReportingConfig = {
  store: D1RunStore | null;
  reporterToken: string | null;
};

/**
 * Constant-time Bearer token comparison using Web Crypto SHA-256 + timingSafeEqual.
 * Hashing both inputs to 32 bytes prevents length-leak timing side channels.
 */
async function verifyBearerToken(provided: string | null, token: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [providedHash, expectedHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided ?? "")),
    crypto.subtle.digest("SHA-256", encoder.encode(`Bearer ${token}`)),
  ]);
  return crypto.subtle.timingSafeEqual(providedHash, expectedHash);
}

function json(data: unknown, status = 200): Response {
  return new Response(`${JSON.stringify(data)}\n`, {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

export async function handleReportingRoute(
  request: Request,
  url: URL,
  config: ReportingConfig,
  serverMode: "local" | "public",
): Promise<Response | null> {
  const path = url.pathname;

  // ── GET /v1/health ──
  if (path === "/v1/health") {
    if (request.method !== "GET") {
      return json({ error: "method denied" }, 405);
    }
    if (config.store) {
      const health = await config.store.health();
      return json({
        ok: health.ok,
        storage: "d1",
        d1: health.ok ? "connected" : "error",
        latencyMs: health.latencyMs,
        mode: serverMode,
      });
    }
    return json({
      ok: true,
      storage: "d1",
      d1: "unavailable",
      mode: serverMode,
    });
  }

  // ── /v1/runs (POST = create, GET = list) ──
  if (path === "/v1/runs") {
    if (request.method === "POST") {
      return await handlePostRuns(request, config, serverMode);
    }
    if (request.method === "GET") {
      return await handleGetRuns(url, config);
    }
    return json({ error: "method denied" }, 405);
  }

  // ── GET /v1/runs/:id ──
  if (path.startsWith("/v1/runs/") && path.length > "/v1/runs/".length) {
    if (request.method !== "GET") {
      return json({ error: "method denied" }, 405);
    }
    if (!config.store) {
      return json({ error: "D1 store unavailable" }, 503);
    }

    const runId = path.slice("/v1/runs/".length);
    if (!/^[A-Za-z0-9._-]+$/.test(runId)) {
      return json({ error: "invalid run ID" }, 400);
    }

    const run = await config.store.get(runId);
    if (!run) return json({ error: "run not found" }, 404);
    return json(run);
  }

  // ── GET /v1/summaries ──
  if (path === "/v1/summaries") {
    if (request.method !== "GET") {
      return json({ error: "method denied" }, 405);
    }
    if (!config.store) {
      return json({ error: "D1 store unavailable" }, 503);
    }
    const summary = await config.store.summary();
    return json(summary);
  }

  // ── GET /v1/headroom ──
  if (path === "/v1/headroom") {
    if (request.method !== "GET") {
      return json({ error: "method denied" }, 405);
    }
    if (!config.store) {
      return json({ error: "D1 store unavailable" }, 503);
    }
    const headroom = await config.store.headroom();
    return json(headroom);
  }

  return null;
}

async function handlePostRuns(
  request: Request,
  config: ReportingConfig,
  serverMode: "local" | "public",
): Promise<Response> {
  // Reporter authorization — FAIL CLOSED (wasm-vs-js-a37).
  // In public mode an absent reporter token refuses ingestion with 503.
  if (serverMode === "public" && !config.reporterToken) {
    return json(
      { error: "reporter token not configured — public ingestion refuses to serve without one" },
      503,
    );
  }
  if (config.reporterToken) {
    const auth = request.headers.get("authorization");
    if (!(await verifyBearerToken(auth, config.reporterToken))) {
      return json({ error: "reporter not authorized" }, 401);
    }
  }

  if (!config.store) {
    return json({ error: "D1 store unavailable" }, 503);
  }

  // Durable rate limiting by client IP
  const clientIp = request.headers.get("cf-connecting-ip")?.trim() ||
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    "127.0.0.1";
  if (!(await config.store.checkRateLimit(clientIp))) {
    return json({ error: "rate limit exceeded" }, 429);
  }

  // Content-type check
  const contentType = request.headers.get("content-type")?.split(";")[0]?.trim();
  if (contentType !== "application/json") {
    return json({ error: "content-type must be application/json" }, 415);
  }

  // Declared content-length fast reject before reading stream
  const declaredLength = Number(request.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_RUN_BYTES) {
    return json({ error: `body exceeds ${MAX_RUN_BYTES} byte cap` }, 413);
  }

  // Streaming byte cap before JSON parsing
  let bodyBytes: Uint8Array;
  try {
    bodyBytes = await readBodyWithLimit(request.body, MAX_RUN_BYTES);
  } catch (error) {
    const msg = error instanceof Error ? error.message : "body read failed";
    return json({ error: msg }, msg.includes("cap") ? 413 : 400);
  }

  // Parse JSON after byte cap
  let value: unknown;
  try {
    value = JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bodyBytes),
    );
  } catch {
    return json({ error: "invalid JSON" }, 400);
  }

  // Store atomically in D1
  try {
    const result = await config.store.put(value);
    console.log(
      JSON.stringify({
        event: "run_ingested",
        runId: result.runId,
        created: result.created,
        bytes: result.kvBytes,
      }),
    );
    return json({ stored: true, ...result }, result.created ? 201 : 200);
  } catch (error) {
    const msg = error instanceof Error ? error.message : "run denied";
    const status = msg.includes("schema denied") ||
        msg.includes("hash denied") ||
        msg.includes("too large") ||
        msg.includes("skew") ||
        msg.includes("tombstoned") ||
        msg.includes("ISO 8601")
      ? 400
      : msg.includes("already exists")
      ? 409
      : 500;
    if (status === 500) {
      console.error(JSON.stringify({ event: "run_ingest_error", error: msg }));
    }
    return json({ error: msg }, status);
  }
}

async function handleGetRuns(
  url: URL,
  config: ReportingConfig,
): Promise<Response> {
  if (!config.store) {
    return json({ error: "D1 store unavailable" }, 503);
  }

  const rawLimit = Number(url.searchParams.get("limit") ?? 50);
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(1, Math.trunc(rawLimit)), 100) : 50;
  const benchmarkId = url.searchParams.get("benchmark") ?? null;

  if (benchmarkId) {
    const { runs, total } = await config.store.listByBenchmark(benchmarkId, limit);
    return json({ runs, total, limit });
  }

  const { runs, total, truncated } = await config.store.listPage(limit);
  return json({ runs, total, truncated, limit });
}
