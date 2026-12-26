// Cloudflare Worker entrypoint for wasm-vs-js.
// Serves the exact public static route allowlist via Workers Static Assets and
// provides the M3 Reporting API (/v1/*) backed by Cloudflare D1.

import { CANONICAL_DEMO_REDIRECTS } from "../lib/canonical-demo-redirects.ts";
import { D1RunStore } from "./d1-store.ts";
import { FABRIC_LINK, handleFabric, isFabricPath } from "./fabric.ts";
import { WASM_VS_JS_FABRIC } from "./fabric-site.ts";
import {
  ACCEPTED_IMPLEMENTATION_COMMIT,
  SQLITE_NOTEBOOK_TRUST_ROOT,
  STATIC_ROUTES,
} from "./generated/static-routes.ts";
import { handleReportingRoute, type ReportingConfig } from "./reporting-api.ts";

export const SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-embedder-policy": "require-corp",
  "cross-origin-resource-policy": "cross-origin",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
  "content-security-policy":
    "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' blob: 'unsafe-eval'; worker-src 'self' blob:; style-src 'self'; img-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'self' https://aifoc.us https://*.aifoc.us *; form-action 'self'",
});

function withSecurityHeaders(body: BodyInit | null, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    headers.set(name, value);
  }
  return new Response(body, { ...init, headers });
}

function jsonResponse(value: unknown, status = 200): Response {
  return withSecurityHeaders(JSON.stringify(value), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function resolveServerMode(raw: string | undefined): "local" | "public" {
  return raw === "local" ? "local" : "public";
}

async function handleRequest(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const serverMode = resolveServerMode(env.SERVER_MODE);

  // M3 reporting API: handle /v1/ routes before the public read-only block.
  // POST /v1/runs is the only non-GET allowed in public mode (token-authenticated + schema-validated).
  if (url.pathname.startsWith("/v1/")) {
    const reportingConfig: ReportingConfig = {
      store: env.DB ? new D1RunStore(env.DB) : null,
      reporterToken: env.WASM_VS_JS_REPORTER_TOKEN ?? null,
    };
    const reportingResponse = await handleReportingRoute(
      request,
      url,
      reportingConfig,
      serverMode,
    );
    if (reportingResponse) return reportingResponse;
  }

  // Fabric: reading the source, and leaving a change or a message for the owner. Before the
  // read-only guard, because the last two are POSTs. They touch only the fabric_* tables.
  if (env.DB && isFabricPath(url.pathname)) {
    return handleFabric(request, WASM_VS_JS_FABRIC, {
      db: env.DB,
      asset: (path) => env.ASSETS.fetch(new URL(`/_fabric-source/${path}`, url.origin)),
      peer: request.headers.get("cf-connecting-ip"),
      ownerToken: env.FABRIC_OWNER_TOKEN,
    });
  }

  // Fail-closed read-only public service guard
  if (serverMode === "public" && request.method !== "GET" && request.method !== "HEAD") {
    return jsonResponse({ error: "public service is permanently read-only" }, 403);
  }

  // Health endpoint
  if (url.pathname === "/healthz") {
    if (request.method !== "GET") {
      return jsonResponse({ error: "method denied" }, 405);
    }
    return jsonResponse({
      status: "ok",
      mode: serverMode === "public" ? "public-read-only" : "local-m1-pilot",
      schemaVersion: 1,
      acceptedImplementationCommit: ACCEPTED_IMPLEMENTATION_COMMIT,
    });
  }

  // SQLite notebook runtime trust-root digest (verified at build time)
  if (url.pathname === "/assets/sqlite-notebook/runtime-trust-root.json") {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return jsonResponse({ error: "method denied" }, 405);
    }
    const payload = `${JSON.stringify(SQLITE_NOTEBOOK_TRUST_ROOT)}\n`;
    return withSecurityHeaders(request.method === "HEAD" ? null : payload, {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      },
    });
  }

  // Local-only corpus API (hidden / forbidden in public mode)
  if (url.pathname.startsWith("/api/corpus/")) {
    return jsonResponse(
      { error: "corpus collector is local-only" },
      serverMode === "public" ? 403 : 404,
    );
  }

  // Public summary API (matches lib/summary.ts generateSummary([]))
  if (url.pathname === "/api/summary") {
    if (request.method !== "GET") {
      return jsonResponse({ error: "method denied" }, 405);
    }
    return jsonResponse({
      schemaVersion: 1,
      algorithmVersion: "m1-pilot-1",
      claimStatus: "no-runs",
      runCount: 0,
      sourceRunCount: 0,
      truncated: false,
      pairedBlockCount: 0,
      cells: [],
      runs: [],
    });
  }

  // Local-only raw runs API (forbidden in public mode)
  if (url.pathname === "/api/runs" || url.pathname.startsWith("/api/runs/")) {
    return jsonResponse(
      { error: "run records are not exposed by the public service" },
      403,
    );
  }

  // Retired /run/ runner -> homepage sum-u32 card
  if (
    url.pathname === "/run" ||
    url.pathname === "/run/" ||
    url.pathname === "/run.html"
  ) {
    return new Response(null, {
      status: 302,
      headers: { location: "/#workload-sum-u32" },
    });
  }

  // Permanent 301 redirects for retired /demos/ routes and clean benchmark aliases
  const canonical = CANONICAL_DEMO_REDIRECTS.get(url.pathname);
  if (canonical) {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return jsonResponse({ error: "method denied" }, 405);
    }
    return new Response(null, {
      status: 301,
      headers: { location: canonical },
    });
  }

  // Exact static allowlist lookup -> stream from Cloudflare Workers Static Assets binding
  const route = STATIC_ROUTES.get(url.pathname);
  if (!route) {
    return jsonResponse({ error: "not found" }, 404);
  }

  if (request.method !== "GET" && request.method !== "HEAD") {
    return jsonResponse({ error: "method denied" }, 405);
  }

  const [assetPath, contentType] = route;
  const assetUrl = new URL(assetPath, url.origin);
  const assetResponse = await env.ASSETS.fetch(
    new Request(assetUrl, { method: request.method }),
  );

  if (!assetResponse.ok) {
    console.error(
      JSON.stringify({
        event: "asset_fetch_failed",
        pathname: url.pathname,
        assetPath,
        status: assetResponse.status,
      }),
    );
    return jsonResponse({ error: "not found" }, 404);
  }

  const headers = new Headers();
  headers.set("content-type", contentType);
  headers.set("cache-control", "no-store");
  const contentLength = assetResponse.headers.get("content-length");
  if (contentLength) {
    headers.set("content-length", contentLength);
  }
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    headers.set(name, value);
  }
  if (contentType.startsWith("text/html")) headers.set("link", FABRIC_LINK);

  return new Response(request.method === "HEAD" ? null : assetResponse.body, {
    status: 200,
    headers,
  });
}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    try {
      return await handleRequest(request, env);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(
        JSON.stringify({
          event: "unhandled_error",
          method: request.method,
          pathname: new URL(request.url).pathname,
          error: message,
        }),
      );
      return jsonResponse({ error: "internal server error" }, 500);
    }
  },
} satisfies ExportedHandler<Env>;
