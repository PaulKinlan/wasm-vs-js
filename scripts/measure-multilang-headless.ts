// scripts/measure-multilang-headless.ts
//
// Times one kernel of one multi-language manifest with the page's own runner
// (public/multilang-runner.js) outside a browser, and prints the result as one
// line of JSON.
//
// Usage:
//   deno run --no-lock --allow-all scripts/measure-multilang-headless.ts \
//     --manifest sum-u32 --kernel sum [--engines js,c,dart] [--samples 30]
//
// Other scripts import measureKernel() from this file.
//
// The adapters in the runner decide what a timed call contains: which inputs
// are written into an engine once, which buffers are reused, how long an
// engine warms up, and that the engines agree on their output before any of
// them is timed. A script that times kernels with loops of its own has to
// repeat all of that per engine and drifts from the page. This one calls
// runWorkload(), so a number recorded offline is produced by the code that
// produces the number on the page.
//
// The runner is written for the site: it fetches manifests and binaries by
// site path and imports kernel modules by site path. The measurement
// therefore serves the repository on loopback with the deployed route table
// (worker/static-routes.manifest.json) and imports the runner from there.
//
// It does so in a process of its own, with an empty module cache that is
// deleted afterwards (DENO_DIR). Deno caches a module imported over HTTP
// under its URL and ignores Cache-Control, so with the user's cache a port
// that an earlier run happened to use would yield that run's copy of the
// runner, and every run would leave its copy behind. A process per
// measurement also means no workload is timed in a heap that another
// workload, or a build step of the calling script, has already filled.

// A file URL percent-encodes spaces and non-ASCII characters of the path.
const ROOT_DIR = decodeURIComponent(new URL("../", import.meta.url).pathname).replace(/\/$/, "");
const THIS_SCRIPT = decodeURIComponent(new URL(import.meta.url).pathname);
const CANARY_ROUTE = "/__measure-multilang-headless-canary.js";
// Internal: measure in this process and write the result to the named file.
const RESULT_FLAG = "--write-result";
const FLAGS = new Set(["--manifest", "--kernel", "--engines", "--samples", RESULT_FLAG]);
const DEFAULT_SAMPLES = 30;

/** One engine's row. Times are milliseconds per call unless named otherwise. */
export interface EngineMeasurement {
  label: string;
  track: string;
  medianMs: number;
  minMs: number;
  maxMs: number;
  /** The engine's first call, before anything else had run it. */
  firstCallMs: number;
  warmupRuns: number;
  /** Calls per sample; above 1 when one call is too short to time alone. */
  callsPerSample: number;
  outputDigest: string | null;
  /** Size of the module that was timed; 0 for a JavaScript engine. */
  wasmBytes: number;
  /** Linear memory after the run, in 64 KiB pages; null if none is exported. */
  memoryPages: number | null;
}

export interface KernelMeasurement {
  manifest: string;
  workloadId: string;
  kernel: string;
  samples: number;
  engines: Record<string, EngineMeasurement>;
}

if (import.meta.main) await main();

async function main(): Promise<void> {
  const { options, resultFile } = parseArgs(Deno.args);
  if (resultFile !== null) {
    await Deno.writeTextFile(resultFile, JSON.stringify(await measureInThisProcess(options)));
  } else {
    console.log(JSON.stringify(await measureKernel(options)));
  }
  // A Go module keeps its event loop alive until it is disposed.
  Deno.exit(0);
}

/** Runs this script in a child process with a throwaway module cache. */
export async function measureKernel(options: MeasureOptions): Promise<KernelMeasurement> {
  requireValidOptions(options);
  const workDir = await Deno.makeTempDir({ prefix: "measure-multilang-" });
  try {
    // A file, not the child's stdout: an engine may print there.
    const resultFile = `${workDir}/result.json`;
    const args = [
      "run",
      "--no-lock",
      "--quiet",
      "--allow-all",
      THIS_SCRIPT,
      RESULT_FLAG,
      resultFile,
      "--manifest",
      options.manifest,
      "--kernel",
      options.kernel,
      "--samples",
      String(options.samples),
    ];
    if (options.engines !== null) args.push("--engines", options.engines.join(","));
    const child = await new Deno.Command(Deno.execPath(), {
      args,
      env: { DENO_DIR: `${workDir}/deno-dir`, ...loopbackWithoutProxy() },
      stdout: "piped",
      stderr: "piped",
    }).output();
    if (!child.success) {
      const stderr = new TextDecoder().decode(child.stderr);
      throw new Error(`measuring ${options.manifest} ${options.kernel} failed:\n${stderr}`);
    }
    return JSON.parse(await Deno.readTextFile(resultFile));
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
}

async function measureInThisProcess(
  { manifest: slug, kernel, engines, samples }: MeasureOptions,
): Promise<KernelMeasurement> {
  const site = serveSite();
  const restoreFetch = resolveSitePathsInFetch(site.origin);
  try {
    await requireUncachedImports(site);
    const runner = await import(`${site.origin}/multilang-runner.js`);
    const manifestPath = `/benchmarks/multilang-wasm/${slug}.manifest.json`;
    const response = await fetch(manifestPath);
    if (!response.ok) throw new Error(`no manifest at ${manifestPath}`);
    const manifest = await response.json();
    manifest._path = manifestPath;
    if (engines !== null) {
      const known = new Set(manifest.engines.map((e: { key: string }) => e.key));
      const unknown = engines.filter((key) => !known.has(key));
      if (unknown.length > 0) {
        throw new Error(`${slug}: manifest has no engine ${unknown.join(", ")}`);
      }
      // Only the listed engines are loaded, checked against each other and timed.
      manifest.engines = manifest.engines.filter((e: { key: string }) => engines.includes(e.key));
    }
    const rows: RunnerRow[] = await runner.runWorkload(manifest, kernel, samples, () => {});
    const measured = new Map(rows.map((row) => [row.key, row]));
    const missing = (engines ?? []).filter((key) => !measured.has(key));
    if (missing.length > 0) {
      throw new Error(`${slug} ${kernel}: the runner timed no call for ${missing.join(", ")}`);
    }
    // Cached by the runner: these are the instances that were just timed.
    const loaded = await runner.loadEngines(manifest);
    return {
      manifest: slug,
      workloadId: manifest.workloadId,
      kernel,
      samples,
      engines: Object.fromEntries(rows.map((row) => {
        const memory = loaded.engines[row.key]?.instances?.[kernel]?.instance?.exports?.memory;
        return [row.key, toEngineMeasurement(row, memory)];
      })),
    };
  } finally {
    restoreFetch();
    site.close();
  }
}

export interface MeasureOptions {
  manifest: string;
  kernel: string;
  /** Engine keys to measure; null measures every engine of the manifest. */
  engines: string[] | null;
  samples: number;
}

/** The fields of a runWorkload() row this script reads. */
interface RunnerRow {
  key: string;
  label: string;
  track: string;
  coldMs: number;
  medianMs: number;
  minMs: number;
  maxMs: number;
  warmupRuns: number;
  batchReps: number;
  outputDigest: string | null;
  wasmBytes: number;
}

interface Site {
  origin: string;
  canary: string;
  close(): void;
}

function parseArgs(argv: string[]): { options: MeasureOptions; resultFile: string | null } {
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    if (!FLAGS.has(argv[i]) || argv[i + 1] === undefined) usage(`unexpected argument ${argv[i]}`);
    values.set(argv[i], argv[i + 1]);
  }
  const manifest = values.get("--manifest");
  const kernel = values.get("--kernel");
  if (manifest === undefined || kernel === undefined) usage("--manifest and --kernel are required");
  const options = {
    manifest,
    kernel,
    engines: values.get("--engines")?.split(",") ?? null,
    samples: Number(values.get("--samples") ?? DEFAULT_SAMPLES),
  };
  try {
    requireValidOptions(options);
  } catch (error) {
    usage((error as Error).message);
  }
  return { options, resultFile: values.get(RESULT_FLAG) ?? null };
}

function requireValidOptions({ manifest, kernel, engines, samples }: MeasureOptions): void {
  if (manifest.length === 0 || kernel.length === 0) {
    throw new Error("the manifest and the kernel must be named");
  }
  if (!Number.isInteger(samples) || samples < 1) {
    throw new Error(`samples must be a positive integer, not ${samples}`);
  }
  if (engines !== null && (engines.length === 0 || engines.some((key) => key.length === 0))) {
    throw new Error("the engine list names no engine, or an empty one");
  }
}

function usage(problem: string): never {
  console.error(
    `${problem}\n` +
      "usage: deno run --no-lock --allow-all scripts/measure-multilang-headless.ts " +
      "--manifest <slug> --kernel <name> [--engines <key,key,...>] [--samples <n>]",
  );
  Deno.exit(2);
}

/**
 * The child fetches from its own loopback server. With HTTP_PROXY set, Deno
 * would send those requests to the proxy.
 */
function loopbackWithoutProxy(): Record<string, string> {
  const inherited = Deno.env.get("NO_PROXY") ?? Deno.env.get("no_proxy");
  const value = inherited ? `${inherited},127.0.0.1` : "127.0.0.1";
  return { NO_PROXY: value, no_proxy: value };
}

/** Serves the repository the way the deployed Worker does, on a free loopback port. */
function serveSite(): Site {
  const table: { routes: Array<[string, string, string]> } = JSON.parse(
    Deno.readTextFileSync(`${ROOT_DIR}/worker/static-routes.manifest.json`),
  );
  const routes = new Map(table.routes.map(([route, file, type]) => [route, { file, type }]));
  const canary = crypto.randomUUID();
  const stop = new AbortController();
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, signal: stop.signal, onListen: () => {} },
    async (request) => {
      const route = decodeURIComponent(new URL(request.url).pathname);
      if (route === CANARY_ROUTE) {
        return new Response(`export default ${JSON.stringify(canary)};\n`, {
          headers: { "content-type": "text/javascript; charset=utf-8" },
        });
      }
      const entry = routes.get(route);
      if (!entry) return new Response(`no route ${route}`, { status: 404 });
      try {
        const bytes = await Deno.readFile(`${ROOT_DIR}/${entry.file}`);
        return new Response(bytes, { headers: { "content-type": entry.type } });
      } catch {
        return new Response(`route ${route} names a missing file`, { status: 404 });
      }
    },
  );
  return {
    origin: `http://127.0.0.1:${server.addr.port}`,
    canary,
    // Not server.shutdown(): that waits for every response body to be read,
    // and the runner leaves some unread.
    close: () => stop.abort(),
  };
}

/** The runner passes site paths to fetch(); outside a page they have no base. */
function resolveSitePathsInFetch(origin: string): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    if (typeof input === "string" && input.startsWith("/")) {
      return original(`${origin}${input}`, init);
    }
    return original(input, init);
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

/** Fails if Deno answered an import from a module cache instead of this run's server. */
async function requireUncachedImports(site: Site): Promise<void> {
  const imported = (await import(`${site.origin}${CANARY_ROUTE}`)).default;
  if (imported !== site.canary) {
    throw new Error(
      "Deno answered an import from its module cache, so the runner it would load " +
        "may be a stale copy. Run this script without " + RESULT_FLAG + ".",
    );
  }
}

function toEngineMeasurement(
  row: RunnerRow,
  memory: WebAssembly.Memory | undefined,
): EngineMeasurement {
  return {
    label: row.label,
    track: row.track,
    medianMs: row.medianMs,
    minMs: row.minMs,
    maxMs: row.maxMs,
    firstCallMs: row.coldMs,
    warmupRuns: row.warmupRuns,
    callsPerSample: row.batchReps,
    outputDigest: row.outputDigest ?? null,
    wasmBytes: row.wasmBytes,
    memoryPages: memory instanceof WebAssembly.Memory ? memory.buffer.byteLength / 65536 : null,
  };
}
