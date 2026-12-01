// scripts/build-coverage.mjs
//
// Node-native generator for public/data/coverage.v1.json — what each benchmark
// page actually measures across the 7 target languages and 4 scopes.
//
// Usage:
//   node scripts/build-coverage.mjs
//   node scripts/build-coverage.mjs --check

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isRedirectedDemoRoute } from "../lib/canonical-demo-redirects.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const TARGET_ENGINES = ["js", "wat", "asc", "c", "cpp", "rs", "go", "dart"];
const ENGINE_ALIASES = { as: "asc", assemblyscript: "asc" };

function normaliseEngine(key) {
  return ENGINE_ALIASES[key] ?? key;
}

function readText(filePath) {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function walkIndexPages(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkIndexPages(full, out);
    } else if (entry.name === "index.html") {
      out.push(full);
    }
  }
  return out;
}

function attr(html, name) {
  const m = html.match(new RegExp(`${name}\\s*=\\s*"([^"]*)"`));
  return m ? m[1] : null;
}

function titleOf(html, slug) {
  const m = html.match(/<title>([^<]*)<\/title>/);
  return m ? m[1].split("·")[0].trim() : slug;
}

export function buildCoverage() {
  const pages = [];
  const redirected = [];
  const bodies = new Map();
  const publicDir = path.join(ROOT, "public");
  const files = [
    ...walkIndexPages(path.join(publicDir, "benchmarks")),
    ...walkIndexPages(path.join(publicDir, "demos")),
  ];

  for (const file of files) {
    const html = readText(file);
    if (!html) continue;
    const rel = file.slice(publicDir.length).replace(/\\/g, "/");
    const route = rel.replace(/index\.html$/, "");
    if (route === "/benchmarks/" || route === "/benchmarks/track-b/") continue;
    if (isRedirectedDemoRoute(route)) {
      redirected.push(route);
      continue;
    }
    const pathKey = route.replace(/^\/(benchmarks|demos)\//, "").replace(/\/$/, "");
    const slug = attr(html, "data-workload") ?? attr(html, "data-demo") ?? pathKey;
    if (!slug) continue;

    const manifestPath = attr(html, "data-multilang-manifest");
    let engines = [];
    if (manifestPath) {
      const raw = readText(path.join(publicDir, manifestPath.replace(/^\//, "")));
      if (raw) {
        try {
          const parsed = JSON.parse(raw);
          engines = [
            ...new Set(
              (parsed.engines ?? [])
                .filter((e) => (e.track ?? "A") !== "B")
                .map((e) => normaliseEngine(e.key ?? ""))
                .filter(Boolean),
            ),
          ];
        } catch {
          engines = [];
        }
      }
    }

    const standardRunner = html.includes("/unified-runner.js");
    const measured = standardRunner || /src="[^"]*-runner\.js"/.test(html);
    const domHost = attr(html, "data-dom-host");
    const scopes = [];
    if (measured) {
      scopes.push("delivery", "pipeline");
      if (engines.length > 0) scopes.unshift("kernel");
      if (domHost) scopes.push("domJourney");
    }

    const key = html.trim();
    const identicalTo = bodies.has(key) ? bodies.get(key) : null;
    if (!identicalTo) bodies.set(key, route);
    const samePath = pages.find((existing) => existing.pathKey === pathKey);
    const duplicateOf = identicalTo ?? (samePath ? samePath.route : null);

    pages.push({
      slug,
      pathKey,
      route,
      title: titleOf(html, slug),
      engines,
      missingEngines: engines.length > 0 ? TARGET_ENGINES.filter((e) => !engines.includes(e)) : [],
      manifestPath,
      domHost,
      scopes,
      duplicateOf,
      measured,
      standardRunner,
    });
  }

  pages.sort((a, b) => a.route.localeCompare(b.route));

  const summary = {
    pages: pages.length,
    withMultilang: pages.filter((p) => p.engines.length > 0).length,
    withoutMultilang: pages.filter((p) => p.engines.length === 0).length,
    fullyCovered: pages.filter((p) => p.engines.length > 0 && p.missingEngines.length === 0).length,
    withDomStage: pages.filter((p) => p.domHost).length,
    duplicates: pages.filter((p) => p.duplicateOf).length,
    unmeasuredPages: pages.filter((p) => !p.measured).length,
    bespokeRunnerPages: pages.filter((p) => p.measured && !p.standardRunner).length,
    distinctWorkloads: new Set(pages.map((p) => p.pathKey)).size,
    redirectedRoutes: redirected.length,
  };

  return { generatedAt: null, targetEngines: [...TARGET_ENGINES], pages, summary };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const coverage = buildCoverage();
  const json = JSON.stringify(coverage, null, 2) + "\n";
  const out = path.join(ROOT, "public/data/coverage.v1.json");
  if (process.argv.includes("--check")) {
    const existing = readText(out);
    if (existing !== json) {
      console.error("public/data/coverage.v1.json is stale — run node scripts/build-coverage.mjs");
      process.exit(1);
    }
    console.log(`coverage up to date (${coverage.summary.pages} pages)`);
  } else {
    fs.writeFileSync(out, json);
    console.log(
      `wrote coverage.v1.json: ${coverage.summary.pages} pages, ` +
        `${coverage.summary.withMultilang} with multi-language, ` +
        `${coverage.summary.fullyCovered} with all ${TARGET_ENGINES.length} engines, ` +
        `${coverage.summary.withDomStage} with a real-DOM stage`,
    );
  }
}
