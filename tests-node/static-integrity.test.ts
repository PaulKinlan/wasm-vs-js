import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "..");

function walkFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else out.push(full);
  }
  return out;
}

describe("Static manifest, WASM binaries, catalog, and link integrity", () => {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(ROOT, "worker/static-routes.manifest.json"), "utf8"),
  ) as { routes: [string, string, string][] };
  const routeSet = new Set(manifest.routes.map(([route]) => route));

  it("maps every static route to an existing file on disk (and non-empty for wasm/html/json)", () => {
    expect(manifest.routes.length).toBeGreaterThan(1600);
    const missing: string[] = [];
    for (const [route, relPath] of manifest.routes) {
      const full = path.join(ROOT, relPath);
      if (!fs.existsSync(full)) {
        missing.push(`MISSING: ${route} -> ${relPath}`);
      } else if (/\.(wasm|html|json)$/i.test(relPath) && fs.statSync(full).size === 0) {
        missing.push(`EMPTY: ${route} -> ${relPath}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it("validates every public .wasm binary with WebAssembly.validate()", () => {
    const wasmFiles = walkFiles(path.join(ROOT, "public")).filter((f) => f.endsWith(".wasm"));
    expect(wasmFiles.length).toBeGreaterThan(300);
    const invalid: string[] = [];
    for (const file of wasmFiles) {
      const bytes = fs.readFileSync(file);
      const hasMagic =
        bytes[0] === 0x00 && bytes[1] === 0x61 && bytes[2] === 0x73 && bytes[3] === 0x6d;
      if (!hasMagic || !WebAssembly.validate(bytes)) {
        invalid.push(path.relative(ROOT, file));
      }
    }
    expect(invalid).toEqual([]);
  });

  it("verifies all 45 multi-language manifests reference existing served artifacts", () => {
    const mlDir = path.join(ROOT, "public/benchmarks/multilang-wasm");
    const manifests = fs.readdirSync(mlDir).filter((f) => f.endsWith(".manifest.json"));
    expect(manifests.length).toBeGreaterThanOrEqual(45);
    const errors: string[] = [];
    for (const file of manifests) {
      const data = JSON.parse(fs.readFileSync(path.join(mlDir, file), "utf8"));
      const base = data.artifactsBase as string;
      const kernels = (data.kernels ?? []) as string[];
      for (const eng of data.engines ?? []) {
        if (eng.kind === "linear") {
          for (const k of eng.kernels ?? kernels) {
            const fname = eng.files?.[k] ?? `${k}_${eng.lang}.wasm`;
            const url = eng.url ?? `${base}/${fname}`;
            if (!routeSet.has(url)) errors.push(`${file} (${eng.key}/${k}): missing route ${url}`);
          }
        } else if (eng.kind === "dart") {
          for (const rel of [eng.file, eng.glue].filter(Boolean)) {
            const url = `${base}/${rel}`;
            if (!routeSet.has(url)) errors.push(`${file} (dart): missing route ${url}`);
          }
        } else if (eng.kind === "go") {
          for (const rel of [eng.file, "wasm_exec.js"].filter(Boolean)) {
            const url = `${base}/${rel}`;
            if (!routeSet.has(url)) errors.push(`${file} (go): missing route ${url}`);
          }
        }
      }
    }
    expect(errors).toEqual([]);
  });

  it("keeps catalog/benchmarks.json and public/data/benchmarks.json in sync with valid routes", () => {
    const catalogRaw = fs.readFileSync(path.join(ROOT, "catalog/benchmarks.json"), "utf8");
    const publicRaw = fs.readFileSync(path.join(ROOT, "public/data/benchmarks.json"), "utf8");
    expect(publicRaw).toBe(catalogRaw);
    const catalog = JSON.parse(catalogRaw) as Array<Record<string, unknown>>;
    expect(catalog.length).toBeGreaterThanOrEqual(48);

    const broken: string[] = [];
    for (const entry of catalog) {
      for (const field of ["route", "domHost", "workerScriptUrl", "wasmArtifactUrl", "manifest"]) {
        const val = entry[field];
        if (typeof val === "string" && val.length > 0 && !routeSet.has(val)) {
          broken.push(`${entry.slug}.${field} -> ${val}`);
        }
      }
    }
    expect(broken).toEqual([]);
  });

  it("has zero broken internal links/assets across all public HTML pages", () => {
    const htmlFiles = walkFiles(path.join(ROOT, "public")).filter((f) => f.endsWith(".html"));
    expect(htmlFiles.length).toBeGreaterThan(50);
    const dynamicPrefixes = ["/run", "/api/", "/v1/", "/demos/", "/healthz", "/_fabric"];
    const broken: string[] = [];

    for (const file of htmlFiles) {
      const html = fs.readFileSync(file, "utf8");
      const matches = html.matchAll(/(?:href|src)="(\/[^"#?]*)/g);
      for (const match of matches) {
        const target = match[1];
        if (target === "/" || routeSet.has(target)) continue;
        if (dynamicPrefixes.some((p) => target === p || target.startsWith(p))) continue;
        broken.push(`${path.relative(ROOT, file)} -> ${target}`);
      }
    }
    expect(broken).toEqual([]);
  });

  it("contains zero stray .tmp/.o artifacts and zero legacy Deno root files", () => {
    const legacyDenoFiles = [
      "deno.json",
      "deno.lock",
      "deno.corpus.json",
      "deno.polybench.json",
      "server.ts",
      "routes.generated.ts",
    ];
    for (const f of legacyDenoFiles) {
      expect(fs.existsSync(path.join(ROOT, f))).toBe(false);
    }

    const strayArtifacts = [
      "artifacts/v2/ml-gemm/ml-gemm.wasm.tmp-3955638",
      "public/artifacts/cad-mesh-repair-v1/mesh-repair-69a72d58.o.tmp",
      "public/artifacts/cad-mesh-repair-v1/mesh-repair-7dbe0e2d.o.tmp",
      "public/artifacts/multilang-wasm-benchmark/grid_kernel_rs.grid_kernel.2b43a8dbe7fcd09a-cgu.0.rcgu.o",
      "tests/tmp-read-revocation-probe.ts",
    ];
    for (const f of strayArtifacts) {
      expect(fs.existsSync(path.join(ROOT, f))).toBe(false);
    }
  });
});
