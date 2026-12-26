// Stages deduplicated Cloudflare Workers Static Assets from the declarative
// public route allowlist (worker/static-routes.manifest.json) and emits
// worker/generated/static-routes.ts.
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildFabricSnapshot } from "./fabric-build.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "../..");
const manifestPath = resolve(repoRoot, "worker/static-routes.manifest.json");

const MAX_ASSET_BYTES = 25 * 1024 * 1024; // 25 MiB Cloudflare Workers Static Assets limit
const MAX_ASSET_FILES = 20_000; // Free-plan Workers Static Assets limit
const FABRIC_FILES = 257; // the /_fabric source snapshot: a manifest and at most 256 groups
const RETIRED_REDIRECT_PATHS = new Set(["/run", "/run/", "/run.html"]);

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function loadRouteManifest() {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const {
    acceptedImplementationCommit,
    sqliteNotebookRuntimeManifestSha256,
    routes,
  } = manifest;

  if (
    typeof acceptedImplementationCommit !== "string" ||
    !/^[a-f0-9]{40}$/.test(acceptedImplementationCommit)
  ) {
    throw new Error("Invalid acceptedImplementationCommit in static-routes.manifest.json");
  }
  if (
    typeof sqliteNotebookRuntimeManifestSha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(sqliteNotebookRuntimeManifestSha256)
  ) {
    throw new Error("Invalid sqliteNotebookRuntimeManifestSha256 in static-routes.manifest.json");
  }
  if (!Array.isArray(routes) || routes.length === 0) {
    throw new Error("Missing or empty routes array in static-routes.manifest.json");
  }

  return {
    acceptedImplementationCommit,
    expectedSqliteManifestSha256: sqliteNotebookRuntimeManifestSha256,
    routes,
  };
}

function verifySqliteNotebookTrustRoot(expectedSha256) {
  const manifestFile = resolve(repoRoot, "public/artifacts/sqlite-notebook/runtime-manifest.json");
  const manifestBytes = readFileSync(manifestFile);
  const actualSha256 = sha256Hex(manifestBytes);
  if (actualSha256 !== expectedSha256) {
    throw new Error(`SQLite notebook runtime manifest trust-root mismatch: ${actualSha256}`);
  }
  const manifest = JSON.parse(manifestBytes.toString("utf8"));
  const entriesById = new Map();
  for (const entry of manifest.files) {
    const fileBytes = readFileSync(resolve(repoRoot, entry.source));
    const fileSha = sha256Hex(fileBytes);
    if (fileSha !== entry.sha256) {
      throw new Error(`SQLite notebook runtime file mismatch: ${entry.source}`);
    }
    entriesById.set(entry.id, entry);
  }
  for (const id of ["page", "runner", "worker"]) {
    if (!entriesById.has(id)) {
      throw new Error(`SQLite notebook runtime manifest is missing ${id}`);
    }
  }
  return {
    schemaVersion: 1,
    runtimeManifestSha256: expectedSha256,
    pageSha256: entriesById.get("page").sha256,
    runnerSha256: entriesById.get("runner").sha256,
  };
}

function main() {
  const {
    acceptedImplementationCommit,
    expectedSqliteManifestSha256,
    routes,
  } = loadRouteManifest();

  const sqliteNotebookTrustRoot = verifySqliteNotebookTrustRoot(expectedSqliteManifestSha256);

  const distAssetsDir = resolve(repoRoot, "dist/assets");
  rmSync(distAssetsDir, { recursive: true, force: true });
  mkdirSync(distAssetsDir, { recursive: true });

  const publicRoutes = [];
  const seenUrlPaths = new Set();
  const uniqueFiles = new Set();

  for (const entry of routes) {
    if (!Array.isArray(entry) || entry.length !== 3) {
      throw new Error(`Malformed route entry in static-routes.manifest.json: ${JSON.stringify(entry)}`);
    }
    const [urlPath, repoRelPath, contentType] = entry;
    if (typeof urlPath !== "string" || !urlPath.startsWith("/")) {
      throw new Error(`Invalid route urlPath: ${JSON.stringify(urlPath)}`);
    }
    if (seenUrlPaths.has(urlPath)) {
      throw new Error(`Duplicate route urlPath in static-routes.manifest.json: ${urlPath}`);
    }
    if (RETIRED_REDIRECT_PATHS.has(urlPath)) {
      throw new Error(`Retired redirect path must not appear in static allowlist: ${urlPath}`);
    }
    seenUrlPaths.add(urlPath);

    const normalizedRel = String(repoRelPath).replace(/^\/+/, "");
    const absSrc = resolve(repoRoot, normalizedRel);
    const relFromRoot = relative(repoRoot, absSrc);
    if (relFromRoot.startsWith("..") || relFromRoot.startsWith("/")) {
      throw new Error(`Route source escapes repository root: ${repoRelPath}`);
    }
    if (!existsSync(absSrc) || !statSync(absSrc).isFile()) {
      throw new Error(`Missing source file for route ${urlPath}: ${normalizedRel}`);
    }

    uniqueFiles.add(normalizedRel);
    const assetPath = `/_files/${normalizedRel}`;
    publicRoutes.push([urlPath, assetPath, contentType]);
  }

  publicRoutes.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  if (uniqueFiles.size + FABRIC_FILES > MAX_ASSET_FILES) {
    throw new Error(
      `Staged asset file count ${uniqueFiles.size + FABRIC_FILES} exceeds Workers limit ${MAX_ASSET_FILES}`,
    );
  }

  let totalBytes = 0;
  let largestFile = { path: "", bytes: 0 };

  for (const relPath of [...uniqueFiles].sort()) {
    const absSrc = resolve(repoRoot, relPath);
    const size = statSync(absSrc).size;
    if (size > MAX_ASSET_BYTES) {
      throw new Error(
        `Asset ${relPath} is ${size} bytes, exceeding 25 MiB Static Assets limit (${MAX_ASSET_BYTES})`,
      );
    }
    totalBytes += size;
    if (size > largestFile.bytes) {
      largestFile = { path: relPath, bytes: size };
    }
    const absDest = resolve(distAssetsDir, "_files", relPath);
    mkdirSync(dirname(absDest), { recursive: true });
    copyFileSync(absSrc, absDest);
  }

  // Defense-in-depth _headers file (Worker middleware sets exact headers on all responses)
  const headersFile = `/*
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Embedder-Policy: require-corp
  Cross-Origin-Resource-Policy: cross-origin
  X-Content-Type-Options: nosniff
  Referrer-Policy: no-referrer
  Permissions-Policy: camera=(), microphone=(), geolocation=()
  Cache-Control: no-store
`;
  writeFileSync(resolve(distAssetsDir, "_headers"), headersFile, "utf8");

  // Read by /_fabric only: the route allowlist has no entry for it.
  buildFabricSnapshot(repoRoot, resolve(distAssetsDir, "_fabric-source"));

  const outDir = resolve(repoRoot, "worker/generated");
  mkdirSync(outDir, { recursive: true });

  const entriesCode = publicRoutes
    .map(
      ([urlPath, assetPath, contentType]) =>
        `  [${JSON.stringify(urlPath)}, [${JSON.stringify(assetPath)}, ${
          JSON.stringify(contentType)
        }]],`,
    )
    .join("\n");

  const staticRoutesTs = `// GENERATED by worker/scripts/build-cf-assets.mjs — do not edit by hand.
// Derived from worker/static-routes.manifest.json (public mode allowlist).

export const ACCEPTED_IMPLEMENTATION_COMMIT = ${JSON.stringify(acceptedImplementationCommit)};

export const SQLITE_NOTEBOOK_TRUST_ROOT = Object.freeze(${
    JSON.stringify(sqliteNotebookTrustRoot, null, 2)
  });

export const STATIC_ROUTES: ReadonlyMap<string, readonly [string, string]> = new Map([
${entriesCode}
]);
`;
  writeFileSync(resolve(outDir, "static-routes.ts"), staticRoutesTs, "utf8");

  console.log(
    `build-cf-assets: staged ${uniqueFiles.size} unique files (${
      (totalBytes / (1024 * 1024)).toFixed(2)
    } MiB) for ${publicRoutes.length} public routes; largest: ${largestFile.path} (${
      (largestFile.bytes / (1024 * 1024)).toFixed(2)
    } MiB)`,
  );
}

main();
