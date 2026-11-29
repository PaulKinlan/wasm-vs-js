# Public Cloudflare Workers deployment

`wasm-vs-js` deploys to Cloudflare Workers with Workers Static Assets and Cloudflare D1.

The hosted surface publishes the benchmark playground, catalog, evidence manifests, 345 `.wasm` binaries, 45 multi-language kernel comparisons, 11 real-DOM iframe stages, and the authenticated M3 Reporting API (`/v1/*`). Live browser runs execute inside same-origin module workers, verify fetched JavaScript and Wasm bytes against manifests where configured, and keep scored work off the UI thread. Exact host CPU/RAM and Chrome/CDP process diagnostics remain unavailable in hosted browser runs and belong to separate controlled diagnostic launches.

## Production identity

- Primary live URL: `https://wasm-vs-js.com` (Cloudflare Workers Custom Domain)
- `workers.dev` preview URL: `https://wasm-vs-js.kinlan-test.workers.dev`
- Worker name: `wasm-vs-js`
- Configuration: `wrangler.jsonc` (`compatibility_date: "2026-11-29"`, `compatibility_flags: ["nodejs_compat"]`)
- Entrypoint: `worker/index.ts`
- Static assets binding: `ASSETS` (`./dist/assets`, `run_worker_first: true`, `html_handling: "none"`, `not_found_handling: "none"`)
- D1 database binding: `DB` -> `wasm-vs-js-db` (`f956556b-dae4-4928-9aa6-fc8743d2a1ce`, migrations in `migrations/`)
- Default mode var: `SERVER_MODE="public"`

## Evidence identity and build-time trust roots

- `GET /healthz` returns the reviewed source constant `acceptedImplementationCommit: "9c309c4941d1b8550c15f8549f95a5636a634ef6"` alongside `mode: "public-read-only"`. Public mode never echoes an operator-supplied Git label.
- During `npm run build`, `worker/scripts/build-cf-assets.mjs` verifies the SHA-256 digest of `public/artifacts/sqlite-notebook/runtime-manifest.json` (`dad3247e8acc160c10f2f627b9cb310f71677af805fb28ad1c352aea26790a4a`) and every referenced runtime file before staging assets. The verified digest object is emitted into `worker/generated/static-routes.ts` and served at `/assets/sqlite-notebook/runtime-trust-root.json`.
- A Cloudflare Workers version/deployment ID is not a Git object ID. Record the Wrangler deployment Version ID alongside the exact source commit SHA, then verify `/healthz`, `/v1/health`, `/evidence/v1/acceptance.json`, `/artifacts/sum-u32/build-manifest.json`, `/artifacts/sum-u32/sum-u32.wasm`, and `/assets/sqlite-notebook/runtime-trust-root.json` against that checkout.

## Static asset allowlist and security headers

`worker/scripts/build-cf-assets.mjs` reads the closed declarative route table in `worker/static-routes.manifest.json`, checks that every listed source file exists inside the repository root and stays below Cloudflare's 25 MiB per-file limit and 20,000-file cap, stages **1,337 deduplicated files** (**85.34 MiB**; largest file `public/artifacts/base-gltf-viewer/reference-output.bin` at **21.11 MiB**) under `dist/assets/_files/`, writes defense-in-depth `dist/assets/_headers`, and generates `worker/generated/static-routes.ts` (**1,648 exact public routes**).

Because `run_worker_first: true` routes every request through `worker/index.ts`, unlisted paths, `/_files/*` direct probes, and path traversal attempts return `404` with no wildcard handler. Every Worker response sets:

- `Cross-Origin-Opener-Policy: same-origin`
- `Cross-Origin-Embedder-Policy: require-corp`
- `Cross-Origin-Resource-Policy: cross-origin`
- `Content-Security-Policy` (disallows `'unsafe-inline'`; allows `'wasm-unsafe-eval'`, `blob:` module workers, and `frame-ancestors 'self' https://aifoc.us https://*.aifoc.us *`)
- `X-Content-Type-Options: nosniff`
- `Referrer-Policy: no-referrer`
- `Permissions-Policy: camera=(), microphone=(), geolocation=()`
- `Cache-Control: no-store`

## Fail-closed public mode and Reporting API guards

- Outside `/v1/*`, any method other than `GET` or `HEAD` returns `403` before route handling.
- `/api/runs`, `/api/runs/*`, and `/api/corpus/*` return `403` in public mode.
- `POST /v1/runs` fails closed with `503` in public mode whenever `WASM_VS_JS_REPORTER_TOKEN` is unset.
- When `WASM_VS_JS_REPORTER_TOKEN` is configured, `POST /v1/runs` enforces:
  1. Constant-time Bearer token verification (`SHA-256` + `crypto.subtle.timingSafeEqual`) -> `401`.
  2. Durable per-IP fixed-window rate limiting in D1 (`rate_limits`, 30 requests per 60 seconds) -> `429`.
  3. Strict `application/json` content-type check -> `415`.
  4. Streaming 256 KiB byte cap before JSON parsing -> `413`.
  5. Zero-`eval` Ajv standalone JSON Schema validation (`worker/generated/run-validator.mjs`, compiled from `schemas/run.schema.json`) + semantic invariants -> `400`.
  6. Canonical `payloadSha256` verification, ±5 minute `capturedAt` skew bound, and `run_tombstones` non-resurrection check -> `400`.
  7. Atomic idempotent D1 insertion (`payload_sha256` match -> `200`, `run_id` collision -> `409`, new record -> `201`).

## Local verification

From a clean reviewed checkout:

```sh
npm install
npm run build
npm run cf-typegen
npm run typecheck
npm test
```

`npm test` runs the Vitest suite inside `@cloudflare/vitest-pool-workers` (the `workerd` runtime) with D1 migrations applied automatically and tests static routes, MIME types, Wasm magic bytes, security headers, 301/302 redirects, fail-closed public mode, `/v1/*` Reporting API validation, rate limiting, tombstones, and logical export/import.

To inspect locally with Wrangler:

```sh
npm run db:migrate:local
npm run dev
```

Expected surface:

- `GET /`, `/benchmarks/`, `/evidence/`, `/evidence/v1/acceptance.json`, `/results/`, `/experiments/`, `/coverage/`, `/methodology/`, `/benchmarks/sum-u32/benchmark.json`, `/artifacts/sum-u32/build-manifest.json`, `/artifacts/sum-u32/sum-u32.wasm`: `200` with COOP/COEP/CORP/CSP headers;
- `GET /healthz`: `200` with `mode: "public-read-only"` and `acceptedImplementationCommit: "9c309c4941d1b8550c15f8549f95a5636a634ef6"`;
- `GET /v1/health`: `200` with `ok: true`, `storage: "d1"`, `d1: "connected"`;
- `GET /api/summary`: `200` with `claimStatus: "no-runs"` and `runCount: 0`;
- `GET /run`, `/run/`, `/run.html`: `302` -> `/#workload-sum-u32`;
- `GET /demos/*` legacy paths: `301` -> canonical `/benchmarks/*` routes;
- `GET /_files/*`, `/runner.js`, `/corpus-run`, and traversal paths: `404`;
- `GET /api/runs`, `/api/runs/*`, `/api/corpus/*`: `403`;
- Non-`GET`/`HEAD` requests outside `/v1/*`: `403`.

## Production deployment procedure

1. Confirm a clean checkout and record the full Git commit SHA.
2. Run the full verification pipeline:
   ```sh
   npm run build && npm run cf-typegen && npm run typecheck && npm test
   CI=true npx wrangler deploy --dry-run
   ```
3. Apply any pending D1 schema migrations against the production database:
   ```sh
   npm run db:migrate:remote
   ```
4. If enabling authenticated run ingestion, set the reporter token secret without printing or committing it:
   ```sh
   npx wrangler secret put WASM_VS_JS_REPORTER_TOKEN
   ```
5. Deploy to Cloudflare Workers:
   ```sh
   npm run deploy
   ```
6. Record the Wrangler deployment Version ID alongside the source commit SHA and verify live endpoints:
   - `GET https://wasm-vs-js.com/` -> `200` (with COOP/COEP/CORP/CSP headers)
   - `GET https://wasm-vs-js.com/healthz` -> `200`
   - `GET https://wasm-vs-js.com/v1/health` -> `200` (`storage: "d1"`, `d1: "connected"`)
   - `GET https://wasm-vs-js.com/v1/summaries` -> `200`
   - `GET https://wasm-vs-js.com/evidence/v1/acceptance.json` -> `200`
   - `GET https://wasm-vs-js.com/assets/sqlite-notebook/runtime-trust-root.json` -> `200`
   - `GET https://wasm-vs-js.com/artifacts/sum-u32/sum-u32.wasm` -> `200` (`application/wasm`)
   - `POST https://wasm-vs-js.com/styles.css` -> `403`
