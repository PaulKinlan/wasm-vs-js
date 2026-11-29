// Cloudflare D1-backed run reporting store (replaces Deno KV KvRunStore).
// Preserves atomic idempotent storage, tombstone non-resurrection, durable rate
// limiting, pagination, summary aggregation, headroom stats, and logical export/import.

import { canonicalize, hashCanonicalEnvelope } from "../lib/canonical.ts";
import { validateRun } from "./run-validator.ts";

export const MAX_RUN_BYTES = 256 * 1024;
export const RATE_LIMIT_WINDOW_MS = 60_000;
export const RATE_LIMIT_MAX_REQUESTS = 30;
const TIMESTAMP_MAX_AGE_MS = 5 * 60_000; // 5 min skew tolerance
const RUN_LIST_MAX_LIMIT = 100;
const RUN_LIST_DEFAULT_LIMIT = 50;

export type RunRecord = Record<string, unknown> & {
  runId: string;
  payloadSha256: string;
  capturedAt: string;
  benchmark: { id: string; version: number; tier: string };
  variant: { id: string; target: string; track: string; cacheState: string };
  environment: { pairedBlockId: string; freshLaunchId: string };
  samples: Array<{ iteration: number; phase: string; durationMs: number; valid: boolean }>;
  capabilities?: Record<string, unknown>;
};

export interface PutOptions {
  skipTimestampCheck?: boolean;
}

export interface PutResult {
  runId: string;
  payloadSha256: string;
  created: boolean;
  kvBytes: number;
}

export class D1RunStore {
  readonly db: D1Database;

  constructor(db: D1Database) {
    this.db = db;
  }

  /**
   * Store a run record atomically in D1.
   * Returns { created: false } if a run with the same payloadSha256 already exists (idempotent).
   */
  async put(value: unknown, options: PutOptions = {}): Promise<PutResult> {
    // 1. Schema + semantic validation
    const validation = validateRun(value);
    if (!validation.ok) {
      throw new Error(`run schema denied: ${validation.errors.join("; ")}`);
    }

    const run = value as RunRecord;

    // 2. Canonical hash verification
    const expected = await hashCanonicalEnvelope(run);
    if (run.payloadSha256 !== expected) {
      throw new Error("run payload hash denied");
    }

    // 3. Size limit
    const canonicalJson = canonicalize(run);
    const encoded = new TextEncoder().encode(`${canonicalJson}\n`);
    if (encoded.byteLength > MAX_RUN_BYTES) {
      throw new Error("run record too large");
    }

    // 4. Timestamp bounds
    const capturedMs = Date.parse(run.capturedAt);
    if (!Number.isFinite(capturedMs)) {
      throw new Error("capturedAt is not a valid ISO 8601 timestamp");
    }
    if (!options.skipTimestampCheck) {
      const skew = Math.abs(Date.now() - capturedMs);
      if (skew > TIMESTAMP_MAX_AGE_MS) {
        throw new Error(`capturedAt skew ${skew}ms exceeds ${TIMESTAMP_MAX_AGE_MS}ms tolerance`);
      }
    }

    // 5. Non-resurrection check — reject if payload is tombstoned
    if (await this.isTombstoned(run.payloadSha256)) {
      throw new Error("run payload is tombstoned (non-resurrection)");
    }

    // 6. Idempotency check — return existing if same payloadSha256 already stored
    const existingByHash = await this.db
      .prepare("SELECT run_id FROM runs WHERE payload_sha256 = ?1 LIMIT 1")
      .bind(run.payloadSha256)
      .first<{ run_id: string }>();

    if (existingByHash) {
      return {
        runId: existingByHash.run_id,
        payloadSha256: run.payloadSha256,
        created: false,
        kvBytes: encoded.byteLength,
      };
    }

    // 7. Conflict check — reject duplicate runId with different payload
    const existingById = await this.db
      .prepare("SELECT payload_sha256 FROM runs WHERE run_id = ?1 LIMIT 1")
      .bind(run.runId)
      .first<{ payload_sha256: string }>();

    if (existingById) {
      throw new Error("run already exists");
    }

    // 8. Atomic insert
    const storedAt = new Date().toISOString();
    try {
      await this.db
        .prepare(
          `INSERT INTO runs (
            run_id,
            payload_sha256,
            captured_at,
            stored_at,
            benchmark_id,
            benchmark_version,
            benchmark_tier,
            variant_id,
            variant_target,
            variant_track,
            variant_cache_state,
            byte_size,
            payload_json
          ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)`,
        )
        .bind(
          run.runId,
          run.payloadSha256,
          run.capturedAt,
          storedAt,
          run.benchmark.id,
          run.benchmark.version,
          run.benchmark.tier,
          run.variant.id,
          run.variant.target,
          run.variant.track,
          run.variant.cacheState,
          encoded.byteLength,
          canonicalJson,
        )
        .run();
    } catch (error) {
      // Handle concurrent insert race on UNIQUE(payload_sha256) or PRIMARY KEY(run_id)
      const raceByHash = await this.db
        .prepare("SELECT run_id FROM runs WHERE payload_sha256 = ?1 LIMIT 1")
        .bind(run.payloadSha256)
        .first<{ run_id: string }>();
      if (raceByHash) {
        return {
          runId: raceByHash.run_id,
          payloadSha256: run.payloadSha256,
          created: false,
          kvBytes: encoded.byteLength,
        };
      }
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("UNIQUE") || message.includes("PRIMARY KEY")) {
        throw new Error("run already exists");
      }
      throw error;
    }

    return {
      runId: run.runId,
      payloadSha256: run.payloadSha256,
      created: true,
      kvBytes: encoded.byteLength,
    };
  }

  /** Get a single run by ID. */
  async get(runId: string): Promise<RunRecord | null> {
    const row = await this.db
      .prepare("SELECT payload_json FROM runs WHERE run_id = ?1 LIMIT 1")
      .bind(runId)
      .first<{ payload_json: string }>();
    return row ? (JSON.parse(row.payload_json) as RunRecord) : null;
  }

  /** List newest runs with pagination, sorted ascending by capturedAt. */
  async listPage(
    limit = RUN_LIST_DEFAULT_LIMIT,
  ): Promise<{ runs: RunRecord[]; total: number; truncated: boolean }> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > RUN_LIST_MAX_LIMIT) {
      throw new Error("run limit denied");
    }

    const [countResult, rowsResult] = await this.db.batch([
      this.db.prepare("SELECT COUNT(*) AS total FROM runs"),
      this.db
        .prepare(
          "SELECT payload_json FROM runs ORDER BY captured_at DESC, run_id DESC LIMIT ?1",
        )
        .bind(limit),
    ]);

    const totalRow = (countResult.results as Array<{ total: number }>)[0];
    const total = Number(totalRow?.total ?? 0);
    const rows = (rowsResult.results as Array<{ payload_json: string }>)
      .map((row) => JSON.parse(row.payload_json) as RunRecord)
      .reverse();

    return {
      runs: rows,
      total,
      truncated: total > limit,
    };
  }

  /** List runs filtered by benchmark ID, sorted ascending by capturedAt. */
  async listByBenchmark(
    benchmarkId: string,
    limit = RUN_LIST_DEFAULT_LIMIT,
  ): Promise<{ runs: RunRecord[]; total: number }> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > RUN_LIST_MAX_LIMIT) {
      throw new Error("run limit denied");
    }

    const [countResult, rowsResult] = await this.db.batch([
      this.db
        .prepare("SELECT COUNT(*) AS total FROM runs WHERE benchmark_id = ?1")
        .bind(benchmarkId),
      this.db
        .prepare(
          "SELECT payload_json FROM runs WHERE benchmark_id = ?1 ORDER BY captured_at DESC, run_id DESC LIMIT ?2",
        )
        .bind(benchmarkId, limit),
    ]);

    const totalRow = (countResult.results as Array<{ total: number }>)[0];
    const total = Number(totalRow?.total ?? 0);
    const rows = (rowsResult.results as Array<{ payload_json: string }>)
      .map((row) => JSON.parse(row.payload_json) as RunRecord)
      .reverse();

    return { runs: rows, total };
  }

  /** Durable fixed-window rate limit check in D1. Returns true if allowed. */
  async checkRateLimit(reporterKey: string): Promise<boolean> {
    const now = Date.now();
    const row = await this.db
      .prepare(
        `INSERT INTO rate_limits (reporter_key, window_start_ms, request_count)
         VALUES (?1, ?2, 1)
         ON CONFLICT(reporter_key) DO UPDATE SET
           request_count = CASE
             WHEN (?2 - rate_limits.window_start_ms) > ?3 THEN 1
             ELSE rate_limits.request_count + 1
           END,
           window_start_ms = CASE
             WHEN (?2 - rate_limits.window_start_ms) > ?3 THEN ?2
             ELSE rate_limits.window_start_ms
           END
         RETURNING request_count`,
      )
      .bind(reporterKey, now, RATE_LIMIT_WINDOW_MS)
      .first<{ request_count: number }>();

    return Number(row?.request_count ?? 1) <= RATE_LIMIT_MAX_REQUESTS;
  }

  /** Get summary statistics grouped by benchmark and target. */
  async summary(): Promise<{
    totalRuns: number;
    benchmarkCounts: Record<string, number>;
    targetCounts: Record<string, number>;
  }> {
    const [totalResult, benchmarkResult, targetResult] = await this.db.batch([
      this.db.prepare("SELECT COUNT(*) AS total FROM runs"),
      this.db.prepare(
        "SELECT benchmark_id, COUNT(*) AS cnt FROM runs GROUP BY benchmark_id",
      ),
      this.db.prepare(
        "SELECT variant_target, COUNT(*) AS cnt FROM runs GROUP BY variant_target",
      ),
    ]);

    const totalRuns = Number(
      ((totalResult.results as Array<{ total: number }>)[0]?.total) ?? 0,
    );
    const benchmarkCounts: Record<string, number> = {};
    for (
      const row of benchmarkResult.results as Array<{ benchmark_id: string; cnt: number }>
    ) {
      benchmarkCounts[row.benchmark_id] = Number(row.cnt);
    }
    const targetCounts: Record<string, number> = {};
    for (
      const row of targetResult.results as Array<{ variant_target: string; cnt: number }>
    ) {
      targetCounts[row.variant_target] = Number(row.cnt);
    }

    return { totalRuns, benchmarkCounts, targetCounts };
  }

  /** Health check for D1 connectivity. */
  async health(): Promise<{ ok: boolean; latencyMs: number }> {
    const start = performance.now();
    try {
      await this.db.prepare("SELECT 1 AS ok").first();
      return { ok: true, latencyMs: Math.round(performance.now() - start) };
    } catch {
      return { ok: false, latencyMs: Math.round(performance.now() - start) };
    }
  }

  /** Measure storage headroom: row counts and serialized bytes. */
  async headroom(): Promise<{
    keyCount: number;
    rowCount: number;
    tombstoneCount: number;
    estimatedBytes: number;
    maxRunBytes: number;
    rateLimitMax: number;
    rateLimitWindowMs: number;
  }> {
    const [runsAgg, tombstonesAgg] = await this.db.batch([
      this.db.prepare(
        "SELECT COUNT(*) AS cnt, COALESCE(SUM(byte_size), 0) AS total_bytes FROM runs",
      ),
      this.db.prepare("SELECT COUNT(*) AS cnt FROM run_tombstones"),
    ]);

    const runStats = (runsAgg.results as Array<{ cnt: number; total_bytes: number }>)[0];
    const tombStats = (tombstonesAgg.results as Array<{ cnt: number }>)[0];
    const rowCount = Number(runStats?.cnt ?? 0);
    const tombstoneCount = Number(tombStats?.cnt ?? 0);

    return {
      keyCount: rowCount + tombstoneCount,
      rowCount,
      tombstoneCount,
      estimatedBytes: Number(runStats?.total_bytes ?? 0),
      maxRunBytes: MAX_RUN_BYTES,
      rateLimitMax: RATE_LIMIT_MAX_REQUESTS,
      rateLimitWindowMs: RATE_LIMIT_WINDOW_MS,
    };
  }

  /** Export all runs as a checksummed logical JSON structure. */
  async exportLogical(): Promise<{
    version: number;
    exportedAt: string;
    totalRuns: number;
    runs: RunRecord[];
    checksumSha256: string;
  }> {
    const res = await this.db
      .prepare("SELECT payload_json FROM runs ORDER BY run_id ASC")
      .all<{ payload_json: string }>();

    const runs = res.results.map((row) => JSON.parse(row.payload_json) as RunRecord);
    const raw = JSON.stringify(runs);
    const digest = new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw)),
    );
    const checksumSha256 = Array.from(digest)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");

    return {
      version: 1,
      exportedAt: new Date().toISOString(),
      totalRuns: runs.length,
      runs,
      checksumSha256,
    };
  }

  /** Import runs from a logical export, validating hashes and skipping duplicates. */
  async importLogical(dump: {
    version: number;
    runs: RunRecord[];
    checksumSha256: string;
  }): Promise<{ imported: number; skipped: number; total: number }> {
    if (!dump || dump.version !== 1 || !Array.isArray(dump.runs)) {
      throw new Error("invalid export structure");
    }
    const sorted = [...dump.runs].sort((a, b) => String(a.runId).localeCompare(String(b.runId)));
    const raw = JSON.stringify(sorted);
    const digest = new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw)),
    );
    const expected = Array.from(digest)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    if (dump.checksumSha256 !== expected) {
      throw new Error("export checksum mismatch");
    }

    let imported = 0;
    let skipped = 0;
    for (const run of dump.runs) {
      const res = await this.put(run, { skipTimestampCheck: true });
      if (res.created) imported++;
      else skipped++;
    }
    return { imported, skipped, total: dump.runs.length };
  }

  /**
   * Delete a run and atomically place a non-resurrection tombstone.
   */
  async delete(runId: string): Promise<{ deleted: boolean; tombstoned: boolean }> {
    const existing = await this.db
      .prepare("SELECT payload_sha256 FROM runs WHERE run_id = ?1 LIMIT 1")
      .bind(runId)
      .first<{ payload_sha256: string }>();

    if (!existing) {
      return { deleted: false, tombstoned: false };
    }

    const deletedAt = new Date().toISOString();
    await this.db.batch([
      this.db.prepare("DELETE FROM runs WHERE run_id = ?1").bind(runId),
      this.db
        .prepare(
          "INSERT OR IGNORE INTO run_tombstones (run_id, payload_sha256, deleted_at) VALUES (?1, ?2, ?3)",
        )
        .bind(runId, existing.payload_sha256, deletedAt),
    ]);

    return { deleted: true, tombstoned: true };
  }

  /** Check if a payload hash is tombstoned (non-resurrection check). */
  async isTombstoned(payloadSha256: string): Promise<boolean> {
    const row = await this.db
      .prepare("SELECT 1 AS found FROM run_tombstones WHERE payload_sha256 = ?1 LIMIT 1")
      .bind(payloadSha256)
      .first<{ found: number }>();
    return row !== null;
  }
}

/**
 * Streaming body reader with byte cap.
 * Reads the request body in chunks, cancelling immediately if total exceeds maxBytes.
 */
export async function readBodyWithLimit(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<Uint8Array> {
  if (!body) throw new Error("body required");
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error(`body exceeds ${maxBytes} byte cap`);
    }
    chunks.push(value);
  }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}
