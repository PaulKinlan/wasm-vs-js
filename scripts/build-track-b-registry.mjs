// scripts/build-track-b-registry.mjs
//
// Node-native generator for public/data/track-b.v1.json.
// Scans every public/benchmarks/multilang-wasm/*.manifest.json, validates every
// Track B variant's required fields (baseline, equivalence, optimizationLog,
// and numeric deviation bounds for reassociated variants), and writes the
// deterministic registry JSON consumed by /benchmarks/track-b/.
//
// Usage:
//   node scripts/build-track-b-registry.mjs
//   node scripts/build-track-b-registry.mjs --check

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MANIFEST_DIR = path.join(ROOT, "public/benchmarks/multilang-wasm");
const COVERAGE = path.join(ROOT, "public/data/coverage.v1.json");
const BENCHMARKS = path.join(ROOT, "catalog/benchmarks.json");
const OUT = path.join(ROOT, "public/data/track-b.v1.json");

export const EQUIVALENCE_CLASSES = ["bit-identical", "reassociated"];
const REASSOCIATED_REQUIRED = ["maxUlpDeviation", "maxRelativeDeviation", "declaredTolerance"];

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function decodeEntities(text) {
  return String(text)
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

function coverageByManifest() {
  const map = new Map();
  const data = readJson(COVERAGE);
  for (const page of data.pages ?? []) {
    if (!page.manifestPath) continue;
    if (!map.has(page.manifestPath)) map.set(page.manifestPath, page);
  }
  if (fs.existsSync(BENCHMARKS)) {
    for (const bm of readJson(BENCHMARKS)) {
      if (!bm.manifest || !bm.route) continue;
      if (!map.has(bm.manifest)) {
        map.set(bm.manifest, { route: bm.route, title: bm.title, manifestPath: bm.manifest });
      }
    }
  }
  return map;
}

function manifestFiles() {
  return fs
    .readdirSync(MANIFEST_DIR, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".manifest.json"))
    .map((e) => e.name)
    .sort();
}

function toVariant(manifestName, engine) {
  const key = engine.key ?? "(unnamed)";
  const where = `${manifestName} engine "${key}"`;
  const missing = ["baseline", "equivalence", "optimizationLog"].filter((field) => {
    const value = engine[field];
    return typeof value !== "string" || value.trim() === "";
  });
  if (missing.length > 0) {
    throw new Error(`${where}: track "B" requires ${missing.join(", ")}`);
  }
  if (!EQUIVALENCE_CLASSES.includes(engine.equivalence)) {
    throw new Error(
      `${where}: equivalence "${engine.equivalence}" is not one of ${EQUIVALENCE_CLASSES.join(", ")}`,
    );
  }
  if (engine.equivalence === "reassociated") {
    const absent = REASSOCIATED_REQUIRED.filter((f) => typeof engine[f] !== "number");
    if (absent.length > 0) {
      throw new Error(
        `${where}: equivalence "reassociated" requires numeric ${absent.join(", ")}`,
      );
    }
  }
  return {
    key,
    baseline: engine.baseline,
    equivalence: engine.equivalence,
    optimizationLog: engine.optimizationLog,
    maxUlpDeviation: engine.maxUlpDeviation ?? null,
    maxRelativeDeviation: engine.maxRelativeDeviation ?? null,
    declaredTolerance: engine.declaredTolerance ?? null,
  };
}

export function buildRegistry() {
  const pages = coverageByManifest();
  const workloads = [];

  for (const name of manifestFiles()) {
    const manifest = readJson(path.join(MANIFEST_DIR, name));
    const engines = manifest.engines ?? [];
    const baselineEngines = [];
    const variants = [];

    for (const engine of engines) {
      if (!engine.key) continue;
      if ((engine.track ?? "A") === "B") variants.push(toVariant(name, engine));
      else baselineEngines.push(engine.key);
    }

    for (const variant of variants) {
      if (!baselineEngines.includes(variant.baseline)) {
        throw new Error(
          `${name} engine "${variant.key}": baseline "${variant.baseline}" is not a Track A engine in the same manifest`,
        );
      }
    }

    const manifestPath = `/benchmarks/multilang-wasm/${name}`;
    const page = pages.get(manifestPath);
    workloads.push({
      workloadId: manifest.workloadId ?? name.replace(/\.manifest\.json$/, ""),
      manifest: manifestPath,
      route: page?.route ?? null,
      title: page?.title ? decodeEntities(page.title) : null,
      baselineEngines,
      variants,
    });
  }

  workloads.sort((a, b) => a.workloadId.localeCompare(b.workloadId));

  const withVariants = workloads.filter((w) => w.variants.length > 0);
  const summary = {
    workloads: workloads.length,
    baselineEngineRows: workloads.reduce((n, w) => n + w.baselineEngines.length, 0),
    variantRows: workloads.reduce((n, w) => n + w.variants.length, 0),
    workloadsWithVariants: withVariants.length,
    workloadsWithoutVariants: workloads.length - withVariants.length,
    bitIdenticalVariants: workloads.reduce(
      (n, w) => n + w.variants.filter((v) => v.equivalence === "bit-identical").length,
      0,
    ),
    reassociatedVariants: workloads.reduce(
      (n, w) => n + w.variants.filter((v) => v.equivalence === "reassociated").length,
      0,
    ),
    workloadsWithoutRoute: workloads.filter((w) => !w.route).length,
  };

  return {
    generatedAt: null,
    schemaVersion: 1,
    spec: "docs/track-b-optimizations.md",
    equivalenceClasses: [...EQUIVALENCE_CLASSES],
    workloads,
    summary,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const registry = buildRegistry();
  const json = JSON.stringify(registry, null, 2) + "\n";
  if (process.argv.includes("--check")) {
    const existing = fs.existsSync(OUT) ? fs.readFileSync(OUT, "utf8") : null;
    if (existing !== json) {
      console.error("public/data/track-b.v1.json is stale — run node scripts/build-track-b-registry.mjs");
      process.exit(1);
    }
    console.log(
      `track-b registry up to date (${registry.summary.workloads} workloads, ${registry.summary.variantRows} Track B variants)`,
    );
  } else {
    fs.writeFileSync(OUT, json);
    console.log(
      `wrote track-b.v1.json: ${registry.summary.workloads} workloads, ` +
        `${registry.summary.baselineEngineRows} Track A rows, ` +
        `${registry.summary.variantRows} Track B variants ` +
        `(${registry.summary.bitIdenticalVariants} bit-identical, ${registry.summary.reassociatedVariants} reassociated, ` +
        `${registry.summary.workloadsWithVariants}/${registry.summary.workloads} manifests covered)`,
    );
  }
}
