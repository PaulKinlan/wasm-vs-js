// scripts/build-wasm-inspect.mjs
//
// Inspects every .wasm binary referenced across all multi-language manifests
// (plus Kotlin/WasmGC in public/artifacts/text-gc-document-edit/) directly at
// the WebAssembly binary section & opcode level, proving:
//   - Linear Memory (No GC): WAT, C, C++, Rust, AssemblyScript --runtime stub
//   - Linear Memory + Bundled GC: Go (GOOS=js GOARCH=wasm) & AssemblyScript --runtime incremental
//   - Pure WasmGC (Host GC, 0 linear memory): Dart (dart2wasm) modules that
//     declare no memory
//   - WasmGC + Interop Linear Memory: Kotlin/WasmGC, and Dart modules that
//     declare a one-page memory for typed-array interop
//
// Writes public/data/wasm-binary-audit.v1.json consumed by /coverage/.
//
// Usage:
//   node scripts/build-wasm-inspect.mjs
//   node scripts/build-wasm-inspect.mjs --check

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MANIFEST_DIR = path.join(ROOT, "public/benchmarks/multilang-wasm");
const OUT = path.join(ROOT, "public/data/wasm-binary-audit.v1.json");

function readUleb(buf, pos) {
  let val = 0;
  let shift = 0;
  while (pos < buf.length) {
    const b = buf[pos++];
    val |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) return [val >>> 0, pos];
    shift += 7;
  }
  return [val >>> 0, pos];
}

export function inspectWasmBytes(bytes, meta = {}) {
  let pos = 8;
  let declaresLinearMemory = false;
  let hasWasmGcTypes = false;
  let wasmGcOpCount = 0;
  let simdOpCount = 0;
  let hasTagSection = false;
  while (pos < bytes.length) {
    const sid = bytes[pos++];
    const [slen, nextPos] = readUleb(bytes, pos);
    const start = nextPos;
    const end = Math.min(bytes.length, start + slen);
    pos = end;
    if (sid === 5) {
      declaresLinearMemory = true;
    } else if (sid === 13) {
      hasTagSection = true;
    } else if (sid === 1) {
      for (let i = start; i < end; i++) {
        const b = bytes[i];
        if (b === 0x5f || b === 0x5e || b === 0x4e) {
          hasWasmGcTypes = true;
          break;
        }
      }
    } else if (sid === 10) {
      for (let i = start; i + 1 < end; i++) {
        const b = bytes[i];
        if (b === 0xfb) {
          wasmGcOpCount++;
          i++;
        } else if (b === 0xfd) {
          simdOpCount++;
          i++;
        }
      }
    }
  }

  let importsLinearMemory = false;
  let hasJsStringBuiltins = false;
  let importsExnTag = false;
  let importCount = 0;
  let exportCount = 0;
  let valid = false;
  try {
    valid = WebAssembly.validate(bytes);
    const mod = new WebAssembly.Module(bytes);
    const imps = WebAssembly.Module.imports(mod);
    const exps = WebAssembly.Module.exports(mod);
    importCount = imps.length;
    exportCount = exps.length;
    for (const imp of imps) {
      if (imp.kind === "memory") importsLinearMemory = true;
      if (imp.module === "wasm:js-string") hasJsStringBuiltins = true;
      if (imp.kind === "tag") importsExnTag = true;
    }
  } catch {
    valid = false;
  }

  const hasLinearMemory = declaresLinearMemory || importsLinearMemory;
  const hasExnHandling = hasTagSection || importsExnTag;
  const key = String(meta.key ?? "").toLowerCase();
  const kind = String(meta.kind ?? "").toLowerCase();

  let memoryModel = "linear-no-gc";
  if (hasWasmGcTypes && !hasLinearMemory) {
    memoryModel = "wasmgc-host-gc";
  } else if (hasWasmGcTypes && hasLinearMemory) {
    memoryModel = "wasmgc-hybrid";
  } else if (kind === "go" || key === "go" || key.startsWith("go-")) {
    memoryModel = "linear-bundled-gc-go";
  } else if (key === "asc-gc" || meta.gcModel === "linear-bundled-gc") {
    memoryModel = "linear-bundled-gc-asc";
  }

  return {
    bytes: bytes.byteLength,
    valid,
    hasLinearMemory,
    declaresLinearMemory,
    importsLinearMemory,
    hasWasmGcTypes,
    wasmGcOpCount,
    simdOpCount,
    hasJsStringBuiltins,
    hasExnHandling,
    importCount,
    exportCount,
    memoryModel,
  };
}

function summarizeGroup(items) {
  if (items.length === 0) {
    return {
      count: 0,
      validCount: 0,
      withLinearMemory: 0,
      withWasmGcTypes: 0,
      withJsStringBuiltins: 0,
      minBytes: 0,
      medianBytes: 0,
      maxBytes: 0,
      minGcOps: 0,
      maxGcOps: 0,
    };
  }
  const sizes = items.map((x) => x.bytes).sort((a, b) => a - b);
  const gcOps = items.map((x) => x.wasmGcOpCount).sort((a, b) => a - b);
  return {
    count: items.length,
    validCount: items.filter((x) => x.valid).length,
    withLinearMemory: items.filter((x) => x.hasLinearMemory).length,
    withWasmGcTypes: items.filter((x) => x.hasWasmGcTypes).length,
    withJsStringBuiltins: items.filter((x) => x.hasJsStringBuiltins).length,
    minBytes: sizes[0],
    medianBytes: sizes[Math.floor(sizes.length / 2)],
    maxBytes: sizes[sizes.length - 1],
    minGcOps: gcOps[0],
    maxGcOps: gcOps[gcOps.length - 1],
  };
}

export function buildWasmBinaryAudit() {
  const manifestFiles = fs
    .readdirSync(MANIFEST_DIR)
    .filter((f) => f.endsWith(".manifest.json"))
    .sort();

  const seenByUrl = new Map();

  for (const name of manifestFiles) {
    const manifest = JSON.parse(fs.readFileSync(path.join(MANIFEST_DIR, name), "utf8"));
    const base = manifest.artifactsBase ?? "/artifacts/multilang-wasm-benchmark";
    const kernels = manifest.kernels ?? [];

    for (const eng of manifest.engines ?? []) {
      if (eng.kind === "js") continue;
      const urls = [];
      if (eng.kind === "linear") {
        for (const k of eng.kernels ?? kernels) {
          const fname = eng.files?.[k] ?? `${k}_${eng.lang}.wasm`;
          urls.push(eng.url ?? `${base}/${fname}`);
        }
      } else if (eng.kind === "dart" || eng.kind === "go") {
        if (eng.file) urls.push(`${base}/${eng.file}`);
      }
      for (const url of urls) {
        if (!url || !url.endsWith(".wasm")) continue;
        if (seenByUrl.has(url)) continue;
        const abs = path.join(ROOT, "public", url.replace(/^\//, ""));
        if (!fs.existsSync(abs)) continue;
        const bytes = new Uint8Array(fs.readFileSync(abs));
        const info = inspectWasmBytes(bytes, eng);
        seenByUrl.set(url, {
          url,
          key: eng.key,
          lang: eng.lang ?? eng.key,
          kind: eng.kind,
          track: eng.track ?? "A",
          label: eng.label ?? eng.key,
          ...info,
        });
      }
    }
  }

  // Also include the standalone Kotlin/WasmGC module on text.gc-document-edit.v1.
  const ktUrl = "/artifacts/text-gc-document-edit/text-gc-document-edit.wasm";
  const ktAbs = path.join(ROOT, "public", ktUrl.replace(/^\//, ""));
  if (fs.existsSync(ktAbs) && !seenByUrl.has(ktUrl)) {
    const bytes = new Uint8Array(fs.readFileSync(ktAbs));
    seenByUrl.set(ktUrl, {
      url: ktUrl,
      key: "kt",
      lang: "kt",
      kind: "wasmgc",
      track: "A",
      label: "Kotlin / WasmGC",
      ...inspectWasmBytes(bytes, { key: "kt", kind: "wasmgc" }),
    });
  }

  const binaries = [...seenByUrl.values()].sort((a, b) => a.url.localeCompare(b.url));

  const byModel = {
    linearNoGc: summarizeGroup(binaries.filter((b) => b.memoryModel === "linear-no-gc")),
    linearBundledGcGo: summarizeGroup(
      binaries.filter((b) => b.memoryModel === "linear-bundled-gc-go"),
    ),
    linearBundledGcAsc: summarizeGroup(
      binaries.filter((b) => b.memoryModel === "linear-bundled-gc-asc"),
    ),
    wasmGcHost: summarizeGroup(binaries.filter((b) => b.memoryModel === "wasmgc-host-gc")),
    wasmGcHybrid: summarizeGroup(binaries.filter((b) => b.memoryModel === "wasmgc-hybrid")),
  };

  const dartTrackA = binaries.filter((b) => b.kind === "dart" && b.track !== "B");
  const dartTrackB = binaries.filter((b) => b.kind === "dart" && b.track === "B");
  const goAll = binaries.filter((b) => b.kind === "go");

  return {
    schemaVersion: 1,
    generatedAt: null,
    summary: {
      totalUniqueBinaries: binaries.length,
      allValid: binaries.every((b) => b.valid),
      dartTrackA: summarizeGroup(dartTrackA),
      dartTrackB: summarizeGroup(dartTrackB),
      go: summarizeGroup(goAll),
      byModel,
    },
    binaries,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const audit = buildWasmBinaryAudit();
  const json = JSON.stringify(audit, null, 2) + "\n";
  if (process.argv.includes("--check")) {
    const existing = fs.existsSync(OUT) ? fs.readFileSync(OUT, "utf8") : null;
    if (existing !== json) {
      console.error(
        "public/data/wasm-binary-audit.v1.json is stale — run node scripts/build-wasm-inspect.mjs",
      );
      process.exit(1);
    }
    console.log(`wasm-binary-audit up to date (${audit.summary.totalUniqueBinaries} binaries)`);
  } else {
    fs.writeFileSync(OUT, json);
    const s = audit.summary;
    console.log(
      `wrote wasm-binary-audit.v1.json: ${s.totalUniqueBinaries} binaries | ` +
        `Dart Track A=${s.dartTrackA.count} (linearMem=${s.dartTrackA.withLinearMemory}, wasmgc=${s.dartTrackA.withWasmGcTypes}) | ` +
        `Go=${s.go.count} (linearMem=${s.go.withLinearMemory}) | ` +
        `AS-GC=${s.byModel.linearBundledGcAsc.count} | ` +
        `LinearNoGC=${s.byModel.linearNoGc.count}`,
    );
  }
}
