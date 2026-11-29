-- Initial D1 schema for wasm-vs-js M3 reporting API (replaces Deno KV KvRunStore)

CREATE TABLE IF NOT EXISTS runs (
  run_id TEXT PRIMARY KEY,
  payload_sha256 TEXT NOT NULL UNIQUE,
  captured_at TEXT NOT NULL,
  stored_at TEXT NOT NULL,
  benchmark_id TEXT NOT NULL,
  benchmark_version INTEGER NOT NULL,
  benchmark_tier TEXT NOT NULL,
  variant_id TEXT NOT NULL,
  variant_target TEXT NOT NULL,
  variant_track TEXT NOT NULL,
  variant_cache_state TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  payload_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_runs_captured_at ON runs(captured_at);
CREATE INDEX IF NOT EXISTS idx_runs_benchmark_captured ON runs(benchmark_id, captured_at);
CREATE INDEX IF NOT EXISTS idx_runs_target ON runs(variant_target);

CREATE TABLE IF NOT EXISTS run_tombstones (
  run_id TEXT PRIMARY KEY,
  payload_sha256 TEXT NOT NULL UNIQUE,
  deleted_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS rate_limits (
  reporter_key TEXT PRIMARY KEY,
  window_start_ms INTEGER NOT NULL,
  request_count INTEGER NOT NULL
);
