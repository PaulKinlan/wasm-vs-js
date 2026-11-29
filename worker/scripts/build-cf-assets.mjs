// Stages deduplicated Cloudflare Workers Static Assets from server.ts's exact
// public route allowlist and emits worker/generated/static-routes.ts.
//
// Keeps server.ts, deploy.ts, deno.json, deno.lock, and public/ untouched so
// existing Deno tests and commit/sha256-pinned provenance manifests remain intact.
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "../..");

const MAX_ASSET_BYTES = 25 * 1024 * 1024; // 25 MiB Cloudflare Workers Static Assets limit
const MAX_ASSET_FILES = 20_000; // Free-plan Workers Static Assets limit

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function loadTsExports(relPath) {
  const fullPath = resolve(repoRoot, relPath);
  const source = readFileSync(fullPath, "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: fullPath,
  });
  const exportsObj = {};
  const moduleObj = { exports: exportsObj };
  const fn = new Function("exports", "module", outputText);
  fn(exportsObj, moduleObj);
  return moduleObj.exports;
}

function extractServerRoutes() {
  const serverSrc = readFileSync(resolve(repoRoot, "server.ts"), "utf8");

  const commitMatch = serverSrc.match(
    /const acceptedImplementationCommit = "([a-f0-9]{40})";/,
  );
  if (!commitMatch) {
    throw new Error("Could not extract acceptedImplementationCommit from server.ts");
  }
  const acceptedImplementationCommit = commitMatch[1];

  const manifestHashMatch = serverSrc.match(
    /const SQLITE_NOTEBOOK_RUNTIME_MANIFEST_SHA256 =\s*"([a-f0-9]{64})";/,
  );
  if (!manifestHashMatch) {
    throw new Error("Could not extract SQLITE_NOTEBOOK_RUNTIME_MANIFEST_SHA256 from server.ts");
  }
  const expectedSqliteManifestSha256 = manifestHashMatch[1];

  const startToken = "const routes = new Map<string, [string, string, boolean?]>([";
  const endToken = "function createHandler(";
  const startIdx = serverSrc.indexOf(startToken);
  const endIdx = serverSrc.indexOf(endToken, startIdx);
  if (startIdx === -1 || endIdx === -1) {
    throw new Error("Could not locate routes table in server.ts");
  }

  const routeBlockTs = `${serverSrc.slice(startIdx, endIdx)}\nreturn routes;\n`;
  const { outputText } = ts.transpileModule(routeBlockTs, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: "server-routes-extract.ts",
  });

  const { GENERATED_ROUTES } = loadTsExports("routes.generated.ts");
  const { IMAGE_DEMO_ROUTES } = loadTsExports("lib/image-demo-registry.ts");
  const { TRADITIONAL_DEMO_ROUTES } = loadTsExports("lib/traditional-demo-registry.ts");
  const { CANONICAL_DEMO_REDIRECTS } = loadTsExports("lib/canonical-demo-redirects.ts");

  const denoShim = {
    readDirSync(dirPath) {
      const entries = readdirSync(resolve(repoRoot, dirPath), { withFileTypes: true });
      return entries.map((entry) => ({
        name: entry.name,
        isFile: entry.isFile(),
        isDirectory: entry.isDirectory(),
        isSymlink: entry.isSymbolicLink(),
      }));
    },
  };

  const existsAtRepo = (relPath) => existsSync(resolve(repoRoot, relPath));

  const runExtract = new Function(
    "existsSync",
    "Deno",
    "GENERATED_ROUTES",
    "IMAGE_DEMO_ROUTES",
    "TRADITIONAL_DEMO_ROUTES",
    outputText,
  );
  const allRoutes = runExtract(
    existsAtRepo,
    denoShim,
    GENERATED_ROUTES,
    IMAGE_DEMO_ROUTES,
    TRADITIONAL_DEMO_ROUTES,
  );

  return {
    allRoutes,
    canonicalRedirects: CANONICAL_DEMO_REDIRECTS,
    acceptedImplementationCommit,
    expectedSqliteManifestSha256,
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
    allRoutes,
    canonicalRedirects,
    acceptedImplementationCommit,
    expectedSqliteManifestSha256,
  } = extractServerRoutes();

  const sqliteNotebookTrustRoot = verifySqliteNotebookTrustRoot(expectedSqliteManifestSha256);

  const distAssetsDir = resolve(repoRoot, "dist/assets");
  rmSync(distAssetsDir, { recursive: true, force: true });
  mkdirSync(distAssetsDir, { recursive: true });

  const publicRoutes = [];
  const uniqueFiles = new Set();
  const missingFiles = [];

  for (const [urlPath, [repoRelPath, contentType, localOnly]] of allRoutes.entries()) {
    if (localOnly) continue;
    if (canonicalRedirects.has(urlPath)) continue;
    if (urlPath === "/run" || urlPath === "/run/" || urlPath === "/run.html") continue;

    const normalizedRel = repoRelPath.replace(/^\/+/, "");
    const absSrc = resolve(repoRoot, normalizedRel);
    if (!existsSync(absSrc) || !statSync(absSrc).isFile()) {
      missingFiles.push({ urlPath, repoRelPath: normalizedRel });
      continue;
    }

    uniqueFiles.add(normalizedRel);
    const assetPath = `/_files/${normalizedRel}`;
    publicRoutes.push([urlPath, assetPath, contentType]);
  }

  publicRoutes.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  if (uniqueFiles.size > MAX_ASSET_FILES) {
    throw new Error(
      `Staged asset file count ${uniqueFiles.size} exceeds Workers limit ${MAX_ASSET_FILES}`,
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
// Derived from server.ts + routes.generated.ts + demo registries (public mode allowlist).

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
  if (missingFiles.length > 0) {
    console.log(
      `build-cf-assets: skipped ${missingFiles.length} route(s) whose source files do not exist on disk`,
    );
  }
}

main();
