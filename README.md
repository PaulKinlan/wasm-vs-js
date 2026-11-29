# Wasm vs JavaScript

Live deployment: **[wasm-vs-js.com](https://wasm-vs-js.com)**

When does WebAssembly speed up a web application after the browser has paid for transfer, compilation, initialization, JavaScript↔Wasm crossings, memory, rendering, and the complete user task?

This suite compares JavaScript, linear-memory WebAssembly, WasmGC, and hybrid implementations. Results stay grouped by workload, implementation track, lifecycle phase, browser, device, build, and cache state because those conditions change the answer.

## What the suite measures

Each workload can record:

- cold transfer, compile, instantiate, initialize, and first useful output;
- warm-up trajectories, steady runtime, tail latency, and total elapsed time;
- JS↔Wasm calls, copied bytes, strings, references, callbacks, and boundary batching;
- worker startup, message transfer, shared memory, and scaling;
- real DOM updates and complete application journeys;
- source, generated glue, raw, gzip, and Brotli footprints;
- browser-specific memory, GC, and responsiveness diagnostics with explicit scope labels.

Timing begins only after output equivalence and fixed-work counter checks pass. An unsupported or blocked measurement is recorded as `unavailable` or `blocked`—never numeric `0`.

## Fairness tracks

- **Track A — controlled:** equivalent algorithm, data representation, inputs, output contract, asymptotic complexity, call topology, and concurrency. Isolates representation and runtime costs as far as browser code permits.
- **Track B — optimized:** independently optimized, production-plausible implementations (for example SIMD128 vectorization, loop unrolling, or JS workspace reuse). Target-specific techniques are allowed, logged explicitly, and compared against that target's Track A baseline.

Track A and Track B are reported separately.

## Suite inventory and evidence status

- **Frozen v1 catalog (`/benchmarks/`):** 38 proposed workloads (`P0=12`, `P1=12`, `P2=14`), with 23/38 runnable browser demos in the playground and 15 remaining documented proposals.
- **Exploratory expansion:** alongside the frozen 38-workload v1 denominator, 20 v2 proposals (14 runnable demos) and out-of-catalog calibration, DOM, and game suites bring the repository to **50 benchmark specs**, **48 playground suites**, **45 multi-language kernel manifests** (JavaScript, WAT, C, C++, Rust, AssemblyScript, and Dart/WasmGC), **24+ Track B variants**, **11 real-DOM iframe stages**, and **345 `.wasm` artifacts**.
- **Live Browser Runs vs. Logged Reference Profile (`/`):** the overview defaults to **Live Browser Runs** (`0` measured until you click Run). An explicit Data Source toggle lets you inspect the provenance-tagged **Logged Reference Profile** (`/data/reference-snapshot.v1.json`, captured offline in a standalone V8 CLI environment on Apple M4 Pro across 45 multi-language workloads). Offline CLI reference profiles are never pooled with live browser runs or preregistered corpus claims.
- **M1 status:** M1 has one accepted implementation slice (`sum-u32`, commit `9c309c4941d1b8550c15f8549f95a5636a634ef6`) with an exact oracle, reproducible build, and versioned summaries. The preregistered 120-launch owned-Chrome corpus (`/experiments/`) remains uncollected; the project has no accepted performance corpus or performance winner conclusion.

## Cloudflare Workers architecture

The application runs on **Cloudflare Workers** (`wrangler.jsonc`, entrypoint `worker/index.ts`, `nodejs_compat`, Logs and Traces observability enabled) with two bindings:

1. **Workers Static Assets (`ASSETS`, `run_worker_first: true`):**
   - `worker/scripts/build-cf-assets.mjs` reads the closed declarative route allowlist (`worker/static-routes.manifest.json`), validates that every file exists inside the repo and fits within the 25 MiB per-file and 20,000-file caps, and stages **1,337 deduplicated files** (**85.34 MiB** total; largest asset `public/artifacts/base-gltf-viewer/reference-output.bin` at **21.11 MiB**) into `dist/assets/_files/`.
   - Emits `worker/generated/static-routes.ts` mapping **1,648 exact public routes** to staged asset paths and exact `Content-Type` headers (`application/wasm`, `model/gltf+json`, `application/vnd.tcpdump.pcap`, `application/schema+json`, etc.).
   - No wildcard file handler exists: unlisted routes, direct `/_files/*` probes, and path-traversal attempts return `404`.
   - At build time, `build-cf-assets.mjs` verifies the SHA-256 digest of `public/artifacts/sqlite-notebook/runtime-manifest.json` (`dad3247e8acc160c10f2f627b9cb310f71677af805fb28ad1c352aea26790a4a`) and every referenced runtime file, publishing the verified trust root at `/assets/sqlite-notebook/runtime-trust-root.json`.
   - Every response carries cross-origin isolation and strict security headers (reinforced by `dist/assets/_headers`): `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Embedder-Policy: require-corp`, `Cross-Origin-Resource-Policy: cross-origin`, `Content-Security-Policy` (no `'unsafe-inline'`, permits `'wasm-unsafe-eval'` and `blob:` workers), `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Permissions-Policy`, and `Cache-Control: no-store`.

2. **Cloudflare D1 Reporting API (`DB` -> `wasm-vs-js-db`):**
   - Schema defined in `migrations/0001_initial.sql` with three tables: `runs`, `run_tombstones`, and `rate_limits`.
   - Implemented in `worker/reporting-api.ts` and `worker/d1-store.ts`.
   - **Zero-`eval` Ajv standalone validation:** Cloudflare Workers disallow dynamic code generation (`eval` / `new Function`). `worker/scripts/build-validator.mjs` compiles `schemas/run.schema.json` ahead of time into a pure ESM validator module (`worker/generated/run-validator.mjs`) with static imports and zero `require()`/`eval()`.
   - `POST /v1/runs` enforces fail-closed Bearer authentication (constant-time SHA-256 comparison via `crypto.subtle.timingSafeEqual`), durable per-IP D1 rate limiting (`30 req / 60s`), `application/json` content-type validation, a 256 KiB streaming body cap before JSON parsing, JSON Schema + semantic validation, canonical `payloadSha256` verification, ±5 minute `capturedAt` skew rejection, tombstone non-resurrection, and atomic idempotent insertion (`201` created, `200` duplicate `payloadSha256`, `409` conflicting `runId`).

## Routes and API reference

### Public web pages and manifests

| Route | Method | Description |
| --- | --- | --- |
| `/` | `GET` | Interactive benchmark playground (48 suites, 6-archetype Quick Tour, Live vs. Logged Reference toggle) |
| `/benchmarks/` | `GET` | Frozen 38-workload v1 catalog denominator and demo index |
| `/benchmarks/track-b/` | `GET` | Track B optimization comparison matrix |
| `/methodology/` | `GET` | Measurement methodology, scopes, and fairness rules |
| `/coverage/` | `GET` | Suite coverage and multi-language matrix |
| `/results/` | `GET` | Interactive Results Explorer reading `/v1/runs` and `/v1/summaries` from D1 |
| `/experiments/` | `GET` | Preregistered cold/warm M1 protocol (`m1-chrome-sum-u32-v1`) |
| `/evidence/` | `GET` | Accepted M1 implementation evidence and commit-pinned source/build links |
| `/evidence/v2-proposals/` | `GET` | Commit-pinned v2 audio proposal evidence records |
| `/assets/sqlite-notebook/runtime-trust-root.json` | `GET`, `HEAD` | Build-verified SHA-256 trust root for the SQLite notebook runtime |
| `/healthz` | `GET` | Service health, `mode: "public-read-only"`, and `acceptedImplementationCommit` |
| `/api/summary` | `GET` | Public M1 pilot summary (`claimStatus: "no-runs"`, `runCount: 0`) |
| `/run`, `/run/`, `/run.html` | `GET` | `302` redirect to `/#workload-sum-u32` |
| `/demos/*` (legacy aliases) | `GET`, `HEAD` | `301` permanent redirects to canonical `/benchmarks/*` URLs |

### M3 Reporting API (`/v1/*`, Cloudflare D1)

| Route | Method | Auth | Status codes | Description |
| --- | --- | --- | --- | --- |
| `/v1/health` | `GET` | Public | `200`, `405` | D1 connectivity check and query latency (`{ ok, storage: "d1", d1, latencyMs, mode }`) |
| `/v1/runs` | `POST` | Bearer token | `201`, `200`, `400`, `401`, `409`, `413`, `415`, `429`, `503` | Ingest a canonical, schema-validated run record into D1 (`503` if token unset in public mode) |
| `/v1/runs` | `GET` | Public | `200`, `405`, `503` | Paginated run listing (`?limit=1..100`, default `50`; optional `?benchmark=<id>`) |
| `/v1/runs/:id` | `GET` | Public | `200`, `400`, `404`, `405`, `503` | Retrieve a single immutable run record by `runId` |
| `/v1/summaries` | `GET` | Public | `200`, `405`, `503` | Aggregate run counts grouped by benchmark ID and target |
| `/v1/headroom` | `GET` | Public | `200`, `405`, `503` | Row count, tombstone count, serialized bytes, and cap settings |

In `public` mode (`SERVER_MODE="public"`), all non-`GET`/`HEAD` requests outside `/v1/*` return `403`, `/api/runs*` and `/api/corpus/*` return `403`, and unlisted paths return `404`.

## Configuration and secrets

| Variable / Binding | Type | Purpose |
| --- | --- | --- |
| `ASSETS` | Static Assets binding | Serves staged files from `./dist/assets` via `worker/index.ts` |
| `DB` | D1 binding | Bound to `wasm-vs-js-db` (`f956556b-dae4-4928-9aa6-fc8743d2a1ce`) |
| `SERVER_MODE` | Plaintext var (`wrangler.jsonc`) | Defaults to `"public"` (fail-closed read-only outside `/v1/*`) |
| `WASM_VS_JS_REPORTER_TOKEN` | Worker secret | Required Bearer token for `POST /v1/runs` in `public` mode; when unset, `POST /v1/runs` fails closed with `503` |

Configure the production secret with Wrangler (never commit secrets):

```sh
npx wrangler secret put WASM_VS_JS_REPORTER_TOKEN
```

For local development, copy `.dev.vars.example` to `.dev.vars` and set `WASM_VS_JS_REPORTER_TOKEN`.

## Local development, testing, and deployment

Requires Node.js 22+ and npm.

```sh
# 1. Install dependencies
npm install

# 2. Build the zero-eval Ajv standalone validator and stage 1,337 deduplicated static assets
npm run build

# 3. Generate Cloudflare Worker binding types and run strict TypeScript typechecking
npm run cf-typegen
npm run typecheck

# 4. Run the Vitest integration suite inside the Cloudflare workerd runtime (D1 + Static Assets)
npm test

# 5. Apply D1 migrations locally and start the local Workers dev server
npm run db:migrate:local
npm run dev
```

### Deployment

```sh
# Apply D1 schema migrations to production (when migrations change)
npm run db:migrate:remote

# Dry-run bundle and asset check
CI=true npx wrangler deploy --dry-run

# Build and deploy Worker + Static Assets to Cloudflare Workers
npm run deploy
```

## Canonical documentation and schemas

- [Canonical plan](PLAN.md) and [task graph](TASKS.md)
- [Public Cloudflare Workers deployment procedure](docs/public-deployment.md)
- [Frozen 38-workload catalog](catalog/workloads.v1.json) and [closed catalog schema](schemas/workload-catalog.schema.json)
- [Run evidence schema](schemas/run.schema.json) and [benchmark definition schema](schemas/benchmark.schema.json)
- [M1 implementation evidence](public/evidence/v1/acceptance.json) and [source/build inspectability manifest](public/data/sum-u32-inspectability.v1.json)
- [Frozen M1 Chrome preregistration](experiments/m1-chrome-sum-u32-v1/preregistration.json) and [M1 local pilot protocol](docs/m1-local-pilot.md)
- [WebAssembly build reference and 50-test output equivalence guide](docs/wasm-build-and-equivalence.md)
- [50-test worker lifecycle audit](docs/worker-lifecycle-audit.md) and [SIMD128 auto-research log](docs/autoresearch-log.md)
- [Track B optimization spec](docs/track-b-optimizations.md) and [multi-language expansion notes](docs/multilang-expansion.md)

## License

[MIT](LICENSE)
