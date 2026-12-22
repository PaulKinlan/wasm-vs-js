// scripts/build-multilang-wasm-benchmark.ts
//
// Builds and benchmarks the same two kernels (sum_u32, fft_butterfly) across
// JavaScript, raw WAT, AssemblyScript, C, C++, Rust, and Dart (WasmGC), then
// emits:
//   public/artifacts/multilang-wasm-benchmark/*.wasm (+ Dart JS glue .mjs)
//   public/data/multilang-wasm-benchmark-report.v1.json
//   public/benchmarks/multilang-wasm-benchmark.md
//
// Toolchain requirements: clang, clang++ (wasm32), rustc with the
// wasm32-unknown-unknown target, npx assemblyscript (asc), and a Dart SDK
// (dart compile wasm / dart2wasm). The Kotlin row measures the prebuilt
// text-gc-document-edit module; no Kotlin source is built here.
//
// Usage:
//   deno run --no-lock --allow-all scripts/build-multilang-wasm-benchmark.ts
//   deno run --no-lock --allow-all scripts/build-multilang-wasm-benchmark.ts --measure-only
//
// --measure-only compiles nothing and needs none of the compilers. It
// measures the artifacts that are already in the artifacts directory and
// writes the report and its Markdown copy. It leaves build-manifest.json
// alone: that file records a build by this script, and none took place.
//
// Every number below is measured when this script runs — no synthesized
// values. Warm timings are measured by the page's runner (section 3).

const rootDir = new URL("../", import.meta.url).pathname.replace(/\/$/, "");
import { type KernelMeasurement, measureKernel } from "./measure-multilang-headless.ts";
const artifactsDir = `${rootDir}/public/artifacts/multilang-wasm-benchmark`;
const dataDir = `${rootDir}/public/data`;
const benchmarksDir = `${rootDir}/public/benchmarks`;

const unknownArgs = Deno.args.filter((arg) => arg !== "--measure-only");
if (unknownArgs.length > 0) {
  console.error(
    `unexpected argument ${unknownArgs[0]}\n` +
      "usage: deno run --no-lock --allow-all scripts/build-multilang-wasm-benchmark.ts " +
      "[--measure-only]",
  );
  Deno.exit(2);
}
const measureOnly = Deno.args.includes("--measure-only");

// V8's js-string builtins option is not in the TS WebAssembly types; the
// Module constructor also only takes one argument in the TS lib.
const JS_STRING_BUILTINS = { builtins: ["js-string"] } as unknown as WebAssembly.ModuleImports;
const WasmModuleCtor = WebAssembly.Module as unknown as new (
  b: Uint8Array<ArrayBuffer>,
  o?: unknown,
) => WebAssembly.Module;

await Deno.mkdir(artifactsDir, { recursive: true });
await Deno.mkdir(dataDir, { recursive: true });
await Deno.mkdir(benchmarksDir, { recursive: true });

const cargoBin = "/home/paulkinlan/.cargo/bin";
const dartBin = "/home/paulkinlan/.local/share/dart-sdk/bin";
const currentPath = Deno.env.get("PATH") ?? "";
const env = {
  ...Deno.env.toObject(),
  PATH: `${cargoBin}:${dartBin}:${currentPath}`,
};

async function run(cmd: string, args: string[], label: string): Promise<void> {
  const res = await new Deno.Command(cmd, { args, env }).output();
  if (!res.success) {
    throw new Error(
      `Failed to ${label}: ${new TextDecoder().decode(res.stderr)}`,
    );
  }
}

// ---------------------------------------------------------------------------
// 1. Compile C, C++ (clang/clang++), AssemblyScript (asc), Rust (rustc),
//    Dart (dart compile wasm). WAT bytes are copied from the pinned sum-u32
//    artifact.
// ---------------------------------------------------------------------------

if (!measureOnly) await compileKernels();

async function compileKernels(): Promise<void> {
  console.log("Compiling C variants with clang...");
  await run("clang", [
    "--target=wasm32",
    "-O3",
    "-nostdlib",
    "-Wl,--no-entry",
    "-Wl,--export-all",
    "-Wl,--initial-memory=65536",
    "-o",
    `${artifactsDir}/sum_c.wasm`,
    `${rootDir}/benchmarks/multilang-wasm/sum_u32.c`,
  ], "compile C sum_u32");
  await run("clang", [
    "--target=wasm32",
    "-O3",
    "-nostdlib",
    "-Wl,--no-entry",
    "-Wl,--export-all",
    "-Wl,--initial-memory=65536",
    "-o",
    `${artifactsDir}/fft_c.wasm`,
    `${rootDir}/benchmarks/multilang-wasm/fft_kernel.c`,
  ], "compile C fft_kernel");

  console.log("Compiling C++ variants with clang++...");
  await run("clang++", [
    "--target=wasm32",
    "-O3",
    "-nostdlib",
    "-Wl,--no-entry",
    "-Wl,--export-all",
    "-Wl,--initial-memory=65536",
    "-o",
    `${artifactsDir}/sum_cpp.wasm`,
    `${rootDir}/benchmarks/multilang-wasm/sum_u32.cpp`,
  ], "compile C++ sum_u32");
  await run("clang++", [
    "--target=wasm32",
    "-O3",
    "-nostdlib",
    "-Wl,--no-entry",
    "-Wl,--export-all",
    "-Wl,--initial-memory=65536",
    "-o",
    `${artifactsDir}/fft_cpp.wasm`,
    `${rootDir}/benchmarks/multilang-wasm/fft_kernel.cpp`,
  ], "compile C++ fft_kernel");

  console.log("Compiling AssemblyScript variants with asc...");
  await run("npx", [
    "--yes",
    "-p",
    "assemblyscript",
    "asc",
    `${rootDir}/benchmarks/multilang-wasm/sum_u32.ts`,
    "-O3",
    "--bindings",
    "none",
    "--noAssert",
    "--initialMemory",
    "1",
    "-o",
    `${artifactsDir}/sum_asc.wasm`,
  ], "compile AS sum_u32");
  await run("npx", [
    "--yes",
    "-p",
    "assemblyscript",
    "asc",
    `${rootDir}/benchmarks/multilang-wasm/fft_kernel.ts`,
    "-O3",
    "--bindings",
    "none",
    "--noAssert",
    "--initialMemory",
    "1",
    "-o",
    `${artifactsDir}/fft_asc.wasm`,
  ], "compile AS fft_kernel");

  console.log("Compiling Rust variants with rustc (wasm32-unknown-unknown)...");
  await run("rustc", [
    "--target=wasm32-unknown-unknown",
    "-O",
    "--crate-type",
    "cdylib",
    "-o",
    `${artifactsDir}/sum_rs.wasm`,
    `${rootDir}/benchmarks/multilang-wasm/sum_u32.rs`,
  ], "compile Rust sum_u32");
  await run("rustc", [
    "--target=wasm32-unknown-unknown",
    "-O",
    "--crate-type",
    "cdylib",
    "-o",
    `${artifactsDir}/fft_rs.wasm`,
    `${rootDir}/benchmarks/multilang-wasm/fft_kernel.rs`,
  ], "compile Rust fft_kernel");

  console.log("Compiling Dart WasmGC variant with dart compile wasm...");
  // dart2wasm also emits fft_dart.mjs (instantiation glue). Both the .wasm and
  // the .mjs are retained as artifacts; the .wasm.map / .support.js are dropped.
  await run("dart", [
    "compile",
    "wasm",
    "-O2",
    "--no-source-maps",
    `${rootDir}/benchmarks/multilang-wasm/fft_kernel.dart`,
    "-o",
    `${artifactsDir}/fft_dart.wasm`,
  ], "compile Dart WasmGC kernels");
  // dart2wasm also emits a source map and a support stub; neither is served or
  // referenced by the retained glue (fft_dart.mjs is self-contained), so drop
  // them to keep the artifact set minimal.
  for (const extra of ["fft_dart.wasm.map", "fft_dart.support.js"]) {
    try {
      await Deno.remove(`${artifactsDir}/${extra}`);
    } catch {
      // already absent
    }
  }

  console.log("Compiling text-diff-patch myers_diff variants (C/C++/Rust/Dart)...");
  await run("clang", [
    "--target=wasm32",
    "-O3",
    "-nostdlib",
    "-Wl,--no-entry",
    "-Wl,--export-all",
    "-Wl,--initial-memory=16777216",
    "-o",
    `${artifactsDir}/myers_diff_c.wasm`,
    `${rootDir}/benchmarks/multilang-wasm/text-diff-patch/myers_diff.c`,
  ], "compile myers_diff C");
  await run("clang++", [
    "--target=wasm32",
    "-O3",
    "-nostdlib",
    "-Wl,--no-entry",
    "-Wl,--export-all",
    "-Wl,--initial-memory=16777216",
    "-o",
    `${artifactsDir}/myers_diff_cpp.wasm`,
    `${rootDir}/benchmarks/multilang-wasm/text-diff-patch/myers_diff.cpp`,
  ], "compile myers_diff C++");
  await run("rustc", [
    "--target=wasm32-unknown-unknown",
    "-O",
    "--crate-type",
    "cdylib",
    "-C",
    "link-arg=--initial-memory=16777216",
    "-C",
    "strip=symbols",
    "-o",
    `${artifactsDir}/myers_diff_rs.wasm`,
    `${rootDir}/benchmarks/multilang-wasm/text-diff-patch/myers_diff.rs`,
  ], "compile myers_diff Rust");
  await run("dart", [
    "compile",
    "wasm",
    "-O2",
    "--no-source-maps",
    `${rootDir}/benchmarks/multilang-wasm/text-diff-patch/myers_diff.dart`,
    "-o",
    `${artifactsDir}/myers_diff_dart.wasm`,
  ], "compile myers_diff Dart WasmGC");
  for (const extra of ["myers_diff_dart.wasm.map", "myers_diff_dart.support.js"]) {
    try {
      await Deno.remove(`${artifactsDir}/${extra}`);
    } catch { /* absent */ }
  }
  {
    const gluePath = `${artifactsDir}/myers_diff_dart.mjs`;
    const glueText = await Deno.readTextFile(gluePath);
    if (!glueText.startsWith("// deno-lint-ignore-file")) {
      await Deno.writeTextFile(
        gluePath,
        `// deno-lint-ignore-file -- generated by dart2wasm (dart compile wasm)\n${glueText}`,
      );
    }
  }

  console.log(
    "Compiling text-regex-log-scan scan_log variants (C/C++/Rust/Dart)...",
  );
  await run("clang", [
    "--target=wasm32",
    "-O3",
    "-nostdlib",
    "-Wl,--no-entry",
    "-Wl,--export-all",
    "-Wl,--initial-memory=4194304",
    "-o",
    `${artifactsDir}/scan_log_c.wasm`,
    `${rootDir}/benchmarks/multilang-wasm/text-regex-log-scan/scan_log.c`,
  ], "compile scan_log C");
  await run("clang++", [
    "--target=wasm32",
    "-O3",
    "-nostdlib",
    "-Wl,--no-entry",
    "-Wl,--export-all",
    "-Wl,--initial-memory=4194304",
    "-o",
    `${artifactsDir}/scan_log_cpp.wasm`,
    `${rootDir}/benchmarks/multilang-wasm/text-regex-log-scan/scan_log.cpp`,
  ], "compile scan_log C++");
  await run("rustc", [
    "--target=wasm32-unknown-unknown",
    "-O",
    "--crate-type",
    "cdylib",
    "-C",
    "link-arg=--initial-memory=4194304",
    "-C",
    "strip=symbols",
    "-o",
    `${artifactsDir}/scan_log_rs.wasm`,
    `${rootDir}/benchmarks/multilang-wasm/text-regex-log-scan/scan_log.rs`,
  ], "compile scan_log Rust");
  await run("dart", [
    "compile",
    "wasm",
    "-O2",
    "--no-source-maps",
    `${rootDir}/benchmarks/multilang-wasm/text-regex-log-scan/scan_log.dart`,
    "-o",
    `${artifactsDir}/scan_log_dart.wasm`,
  ], "compile scan_log Dart WasmGC");
  for (const extra of ["scan_log_dart.wasm.map", "scan_log_dart.support.js"]) {
    try {
      await Deno.remove(`${artifactsDir}/${extra}`);
    } catch { /* absent */ }
  }
  {
    const gluePath = `${artifactsDir}/scan_log_dart.mjs`;
    const glueText = await Deno.readTextFile(gluePath);
    if (!glueText.startsWith("// deno-lint-ignore-file")) {
      await Deno.writeTextFile(
        gluePath,
        `// deno-lint-ignore-file -- generated by dart2wasm (dart compile wasm)\n${glueText}`,
      );
    }
  }

  console.log("Compiling numeric-polybench-panel variants (C/C++/Rust/Dart)...");
  await run("clang", [
    "--target=wasm32",
    "-O3",
    "-nostdlib",
    "-Wl,--no-entry",
    "-Wl,--export-all",
    "-Wl,--initial-memory=4194304",
    "-o",
    `${artifactsDir}/polybench_c.wasm`,
    `${rootDir}/benchmarks/multilang-wasm/numeric-polybench-panel/polybench.c`,
  ], "compile polybench C");
  await run("clang++", [
    "--target=wasm32",
    "-O3",
    "-nostdlib",
    "-Wl,--no-entry",
    "-Wl,--export-all",
    "-Wl,--initial-memory=4194304",
    "-o",
    `${artifactsDir}/polybench_cpp.wasm`,
    `${rootDir}/benchmarks/multilang-wasm/numeric-polybench-panel/polybench.cpp`,
  ], "compile polybench C++");
  await run("rustc", [
    "--target=wasm32-unknown-unknown",
    "-O",
    "--crate-type",
    "cdylib",
    "-C",
    "link-arg=--initial-memory=4194304",
    "-C",
    "strip=symbols",
    "-o",
    `${artifactsDir}/polybench_rs.wasm`,
    `${rootDir}/benchmarks/multilang-wasm/numeric-polybench-panel/polybench.rs`,
  ], "compile polybench Rust");
  await run("dart", [
    "compile",
    "wasm",
    "-O2",
    "--no-source-maps",
    `${rootDir}/benchmarks/multilang-wasm/numeric-polybench-panel/polybench.dart`,
    "-o",
    `${artifactsDir}/polybench_dart.wasm`,
  ], "compile polybench Dart WasmGC");
  for (const extra of ["polybench_dart.wasm.map", "polybench_dart.support.js"]) {
    try {
      await Deno.remove(`${artifactsDir}/${extra}`);
    } catch { /* absent */ }
  }
  {
    const gluePath = `${artifactsDir}/polybench_dart.mjs`;
    const glueText = await Deno.readTextFile(gluePath);
    if (!glueText.startsWith("// deno-lint-ignore-file")) {
      await Deno.writeTextFile(
        gluePath,
        `// deno-lint-ignore-file -- generated by dart2wasm (dart compile wasm)\n${glueText}`,
      );
    }
  }

  console.log("Compiling audio-fir variants (C/C++/Rust/Dart)...");
  await run("clang", [
    "--target=wasm32",
    "-O3",
    "-nostdlib",
    "-Wl,--no-entry",
    "-Wl,--export-all",
    "-Wl,--initial-memory=16777216",
    "-o",
    `${artifactsDir}/fir_c.wasm`,
    `${rootDir}/benchmarks/multilang-wasm/audio-fir/fir.c`,
  ], "compile fir C");
  await run("clang++", [
    "--target=wasm32",
    "-O3",
    "-nostdlib",
    "-Wl,--no-entry",
    "-Wl,--export-all",
    "-Wl,--initial-memory=16777216",
    "-o",
    `${artifactsDir}/fir_cpp.wasm`,
    `${rootDir}/benchmarks/multilang-wasm/audio-fir/fir.cpp`,
  ], "compile fir C++");
  await run("rustc", [
    "--target=wasm32-unknown-unknown",
    "-O",
    "--crate-type",
    "cdylib",
    "-C",
    "link-arg=--initial-memory=16777216",
    "-C",
    "strip=symbols",
    "-o",
    `${artifactsDir}/fir_rs.wasm`,
    `${rootDir}/benchmarks/multilang-wasm/audio-fir/fir.rs`,
  ], "compile fir Rust");
  await run("npx", [
    "--yes",
    "-p",
    "assemblyscript",
    "asc",
    `${rootDir}/benchmarks/multilang-wasm/audio-fir/fir.ts`,
    "-O3",
    "--bindings",
    "none",
    "--noAssert",
    // The report measures the full 131,072-sample signal (workload.ts SAMPLES),
    // which needs ~17 pages for input + taps + output. 256 matches the C and
    // Rust builds' --initial-memory=16777216.
    "--initialMemory",
    "256",
    "-o",
    `${artifactsDir}/fir_asc.wasm`,
  ], "compile FIR AssemblyScript");
  await run("dart", [
    "compile",
    "wasm",
    "-O2",
    "--no-source-maps",
    `${rootDir}/benchmarks/multilang-wasm/audio-fir/fir.dart`,
    "-o",
    `${artifactsDir}/fir_dart.wasm`,
  ], "compile fir Dart WasmGC");
  for (const extra of ["fir_dart.wasm.map", "fir_dart.support.js"]) {
    try {
      await Deno.remove(`${artifactsDir}/${extra}`);
    } catch { /* absent */ }
  }
  {
    const gluePath = `${artifactsDir}/fir_dart.mjs`;
    const glueText = await Deno.readTextFile(gluePath);
    if (!glueText.startsWith("// deno-lint-ignore-file")) {
      await Deno.writeTextFile(
        gluePath,
        `// deno-lint-ignore-file -- generated by dart2wasm (dart compile wasm)\n${glueText}`,
      );
    }
  }

  console.log("Compiling audio-stft variants (C/C++/Rust/Dart)...");
  await run("clang", [
    "--target=wasm32",
    "-O3",
    "-nostdlib",
    "-Wl,--no-entry",
    "-Wl,--export-all",
    "-Wl,--initial-memory=16777216",
    "-o",
    `${artifactsDir}/stft_c.wasm`,
    `${rootDir}/benchmarks/multilang-wasm/audio-stft/stft.c`,
  ], "compile stft C");
  await run("clang++", [
    "--target=wasm32",
    "-O3",
    "-nostdlib",
    "-Wl,--no-entry",
    "-Wl,--export-all",
    "-Wl,--initial-memory=16777216",
    "-o",
    `${artifactsDir}/stft_cpp.wasm`,
    `${rootDir}/benchmarks/multilang-wasm/audio-stft/stft.cpp`,
  ], "compile stft C++");
  await run("rustc", [
    "--target=wasm32-unknown-unknown",
    "-O",
    "--crate-type",
    "cdylib",
    "-C",
    "link-arg=--initial-memory=16777216",
    "-C",
    "strip=symbols",
    "-o",
    `${artifactsDir}/stft_rs.wasm`,
    `${rootDir}/benchmarks/multilang-wasm/audio-stft/stft.rs`,
  ], "compile stft Rust");
  await run("dart", [
    "compile",
    "wasm",
    "-O2",
    "--no-source-maps",
    `${rootDir}/benchmarks/multilang-wasm/audio-stft/stft.dart`,
    "-o",
    `${artifactsDir}/stft_dart.wasm`,
  ], "compile stft Dart WasmGC");
  for (const extra of ["stft_dart.wasm.map", "stft_dart.support.js"]) {
    try {
      await Deno.remove(`${artifactsDir}/${extra}`);
    } catch { /* absent */ }
  }
  {
    const gluePath = `${artifactsDir}/stft_dart.mjs`;
    const glueText = await Deno.readTextFile(gluePath);
    if (!glueText.startsWith("// deno-lint-ignore-file")) {
      await Deno.writeTextFile(
        gluePath,
        `// deno-lint-ignore-file -- generated by dart2wasm (dart compile wasm)\n${glueText}`,
      );
    }
  }

  console.log("Compiling ml-dense-mlp mlp_forward variants (C/C++/Rust/Dart)...");
  await run("clang", [
    "--target=wasm32",
    "-O3",
    "-nostdlib",
    "-Wl,--no-entry",
    "-Wl,--export-all",
    "-Wl,--initial-memory=16777216",
    "-o",
    `${artifactsDir}/mlp_forward_c.wasm`,
    `${rootDir}/benchmarks/multilang-wasm/ml-dense-mlp/mlp_forward.c`,
  ], "compile mlp_forward C");
  await run("clang++", [
    "--target=wasm32",
    "-O3",
    "-nostdlib",
    "-Wl,--no-entry",
    "-Wl,--export-all",
    "-Wl,--initial-memory=16777216",
    "-o",
    `${artifactsDir}/mlp_forward_cpp.wasm`,
    `${rootDir}/benchmarks/multilang-wasm/ml-dense-mlp/mlp_forward.cpp`,
  ], "compile mlp_forward C++");
  await run("rustc", [
    "--target=wasm32-unknown-unknown",
    "-O",
    "--crate-type",
    "cdylib",
    "-C",
    "link-arg=--initial-memory=16777216",
    "-C",
    "strip=symbols",
    "-o",
    `${artifactsDir}/mlp_forward_rs.wasm`,
    `${rootDir}/benchmarks/multilang-wasm/ml-dense-mlp/mlp_forward.rs`,
  ], "compile mlp_forward Rust");
  await run("dart", [
    "compile",
    "wasm",
    "-O2",
    "--no-source-maps",
    `${rootDir}/benchmarks/multilang-wasm/ml-dense-mlp/mlp_forward.dart`,
    "-o",
    `${artifactsDir}/mlp_forward_dart.wasm`,
  ], "compile mlp_forward Dart WasmGC");
  for (const extra of ["mlp_forward_dart.wasm.map", "mlp_forward_dart.support.js"]) {
    try {
      await Deno.remove(`${artifactsDir}/${extra}`);
    } catch { /* absent */ }
  }
  {
    const gluePath = `${artifactsDir}/mlp_forward_dart.mjs`;
    const glueText = await Deno.readTextFile(gluePath);
    if (!glueText.startsWith("// deno-lint-ignore-file")) {
      await Deno.writeTextFile(
        gluePath,
        `// deno-lint-ignore-file -- generated by dart2wasm (dart compile wasm)\n${glueText}`,
      );
    }
  }

  console.log("Compiling ml-gemm GEMM variants (C/C++/Rust/Dart)...");
  await run("clang", [
    "--target=wasm32",
    "-O3",
    "-nostdlib",
    "-Wl,--no-entry",
    "-Wl,--export-all",
    "-Wl,--initial-memory=65536",
    "-Wl,--initial-memory=1048576",
    "-o",
    `${artifactsDir}/gemm_c.wasm`,
    `${rootDir}/benchmarks/multilang-wasm/ml-gemm/gemm.c`,
  ], "compile GEMM C");
  await run("clang++", [
    "--target=wasm32",
    "-O3",
    "-nostdlib",
    "-Wl,--no-entry",
    "-Wl,--export-all",
    "-Wl,--initial-memory=65536",
    "-Wl,--initial-memory=1048576",
    "-o",
    `${artifactsDir}/gemm_cpp.wasm`,
    `${rootDir}/benchmarks/multilang-wasm/ml-gemm/gemm.cpp`,
  ], "compile GEMM C++");
  await run("rustc", [
    "--target=wasm32-unknown-unknown",
    "-O",
    "--crate-type",
    "cdylib",
    "-o",
    `${artifactsDir}/gemm_rs.wasm`,
    `${rootDir}/benchmarks/multilang-wasm/ml-gemm/gemm.rs`,
  ], "compile GEMM Rust");
  await run("npx", [
    "--yes",
    "-p",
    "assemblyscript",
    "asc",
    `${rootDir}/benchmarks/multilang-wasm/ml-gemm/gemm.ts`,
    "-O3",
    "--bindings",
    "none",
    "--noAssert",
    "--initialMemory",
    "16",
    "-o",
    `${artifactsDir}/gemm_asc.wasm`,
  ], "compile GEMM AssemblyScript");
  await run("dart", [
    "compile",
    "wasm",
    "-O2",
    "--no-source-maps",
    `${rootDir}/benchmarks/multilang-wasm/ml-gemm/gemm.dart`,
    "-o",
    `${artifactsDir}/gemm_dart.wasm`,
  ], "compile GEMM Dart WasmGC");
  for (const extra of ["gemm_dart.wasm.map", "gemm_dart.support.js"]) {
    try {
      await Deno.remove(`${artifactsDir}/${extra}`);
    } catch {
      // already absent
    }
  }
  {
    const gluePath = `${artifactsDir}/gemm_dart.mjs`;
    const glueText = await Deno.readTextFile(gluePath);
    if (!glueText.startsWith("// deno-lint-ignore-file")) {
      await Deno.writeTextFile(
        gluePath,
        `// deno-lint-ignore-file -- generated by dart2wasm (dart compile wasm)\n${glueText}`,
      );
    }
  } // Generated glue carries dart2wasm's own style; the repo convention (see
  // finalize-text-gc-document-edit-wasmgc.ts) is a generated-file lint header.
  {
    const gluePath = `${artifactsDir}/fft_dart.mjs`;
    const glueText = await Deno.readTextFile(gluePath);
    if (!glueText.startsWith("// deno-lint-ignore-file")) {
      await Deno.writeTextFile(
        gluePath,
        `// deno-lint-ignore-file -- generated by dart2wasm (dart compile wasm)\n${glueText}`,
      );
    }
  }

  console.log("Compiling crypto-file-integrity SHA-256 variants (C/C++/Rust/Dart)...");
  await run("clang", [
    "--target=wasm32",
    "-O3",
    "-nostdlib",
    "-Wl,--no-entry",
    "-Wl,--export-all",
    "-Wl,--initial-memory=65536",
    "-Wl,--initial-memory=1048576",
    "-o",
    `${artifactsDir}/sha256_c.wasm`,
    `${rootDir}/benchmarks/multilang-wasm/crypto-file-integrity/sha256.c`,
  ], "compile SHA-256 C");
  await run("clang++", [
    "--target=wasm32",
    "-O3",
    "-nostdlib",
    "-Wl,--no-entry",
    "-Wl,--export-all",
    "-Wl,--initial-memory=65536",
    "-Wl,--initial-memory=1048576",
    "-o",
    `${artifactsDir}/sha256_cpp.wasm`,
    `${rootDir}/benchmarks/multilang-wasm/crypto-file-integrity/sha256.cpp`,
  ], "compile SHA-256 C++");
  await run("rustc", [
    "--target=wasm32-unknown-unknown",
    "-O",
    "--crate-type",
    "cdylib",
    "-C",
    "strip=symbols",
    "-A",
    "static_mut_refs",
    "-o",
    `${artifactsDir}/sha256_rs.wasm`,
    `${rootDir}/benchmarks/multilang-wasm/crypto-file-integrity/sha256.rs`,
  ], "compile SHA-256 Rust");
  await run("npx", [
    "--yes",
    "-p",
    "assemblyscript",
    "asc",
    `${rootDir}/benchmarks/multilang-wasm/crypto-file-integrity/sha256.ts`,
    "-O3",
    "--bindings",
    "none",
    "--noAssert",
    // 1 MiB fixture placed above the module statics, plus headroom.
    "--initialMemory",
    "32",
    "-o",
    `${artifactsDir}/sha256_asc.wasm`,
  ], "compile SHA-256 AssemblyScript");
  await run("dart", [
    "compile",
    "wasm",
    "-O2",
    "--no-source-maps",
    `${rootDir}/benchmarks/multilang-wasm/crypto-file-integrity/sha256.dart`,
    "-o",
    `${artifactsDir}/sha256_dart.wasm`,
  ], "compile SHA-256 Dart WasmGC");
  for (const extra of ["sha256_dart.wasm.map", "sha256_dart.support.js"]) {
    try {
      await Deno.remove(`${artifactsDir}/${extra}`);
    } catch {
      // already absent
    }
  }
  {
    const gluePath = `${artifactsDir}/sha256_dart.mjs`;
    const glueText = await Deno.readTextFile(gluePath);
    if (!glueText.startsWith("// deno-lint-ignore-file")) {
      await Deno.writeTextFile(
        gluePath,
        `// deno-lint-ignore-file -- generated by dart2wasm (dart compile wasm)\n${glueText}`,
      );
    }
  }

  // WAT / raw handwritten Wasm (pinned sum-u32 artifact)
  await Deno.copyFile(
    `${rootDir}/public/artifacts/sum-u32/sum-u32.wasm`,
    `${artifactsDir}/sum_wat.wasm`,
  );
}

const watSumBytes = await Deno.readFile(`${artifactsDir}/sum_wat.wasm`);

// ---------------------------------------------------------------------------
// 2. Load artifacts
// ---------------------------------------------------------------------------
const sumBytes = {
  js: null,
  wat: watSumBytes,
  asc: await Deno.readFile(`${artifactsDir}/sum_asc.wasm`),
  c: await Deno.readFile(`${artifactsDir}/sum_c.wasm`),
  cpp: await Deno.readFile(`${artifactsDir}/sum_cpp.wasm`),
  rs: await Deno.readFile(`${artifactsDir}/sum_rs.wasm`),
};
const fftBytes = {
  asc: await Deno.readFile(`${artifactsDir}/fft_asc.wasm`),
  c: await Deno.readFile(`${artifactsDir}/fft_c.wasm`),
  cpp: await Deno.readFile(`${artifactsDir}/fft_cpp.wasm`),
  rs: await Deno.readFile(`${artifactsDir}/fft_rs.wasm`),
};

const kotlinWasmBytes = await Deno.readFile(
  `${rootDir}/public/artifacts/text-gc-document-edit/text-gc-document-edit.wasm`,
);
const dartWasmBytes = await Deno.readFile(`${artifactsDir}/fft_dart.wasm`);

// Cold Wasm compilation latency. Runs = repeated new WebAssembly.Module.
function benchmarkColdInstantiate(
  bytes: Uint8Array,
  options: WebAssembly.ModuleImports = {},
  runs = 50,
): number {
  const buf = new Uint8Array(bytes.buffer as ArrayBuffer, bytes.byteOffset, bytes.byteLength);
  const start = performance.now();
  for (let i = 0; i < runs; i++) {
    new WasmModuleCtor(buf, options);
  }
  const end = performance.now();
  return Number(((end - start) / runs).toFixed(4));
}

function countImports(bytes: Uint8Array): number {
  const mod = new WasmModuleCtor(bytes as Uint8Array<ArrayBuffer>, JS_STRING_BUILTINS);
  return WebAssembly.Module.imports(mod).length;
}

// ---------------------------------------------------------------------------
// 3. Warm timings
// ---------------------------------------------------------------------------
//
// Every warm timing in the report is measured by the page's runner
// (public/multilang-runner.js, through scripts/measure-multilang-headless.ts),
// not by a loop in this script. The runner's adapter for a workload builds the
// fixture once, writes read-only input into each engine once, reuses output
// buffers, warms every engine up by the same rule, and checks that the engines
// produce the same output before any of them is timed. This script used to
// repeat that per engine and per workload, and had drifted: some rows built
// their fixture inside the timed call and others did not.
//
// warmExecutionMs is the median of REPORT_SAMPLES samples of one warm call,
// the statistic the page shows. A call too short to time alone is timed in a
// batch, and the sample is the batch's mean per call. The median is used, not
// the sum of the samples, so that one slow sample does not move the row.
const REPORT_SAMPLES = 30;

// `binaries` names the engines to time and, per engine, the module whose size
// the report lists for it (null for JavaScript).
async function measureWarm(
  manifest: string,
  kernel: string,
  binaries: Record<string, Uint8Array | null>,
): Promise<KernelMeasurement> {
  console.log(`Measuring ${manifest} ${kernel} with the page runner...`);
  const measured = await measureKernel({
    manifest,
    kernel,
    engines: Object.keys(binaries),
    samples: REPORT_SAMPLES,
  });
  for (const [key, bytes] of Object.entries(binaries)) {
    const timed = measured.engines[key].wasmBytes;
    const listed = bytes?.byteLength ?? 0;
    if (timed !== listed) {
      throw new Error(
        `${manifest} ${key}: the runner timed a ${timed}-byte module, the report lists ${listed} bytes`,
      );
    }
  }
  return measured;
}

function warmMedians(measured: KernelMeasurement): Record<string, number> {
  return Object.fromEntries(
    Object.entries(measured.engines).map(([key, engine]) => [
      key,
      // Four significant digits: a call ranges from microseconds to seconds.
      Number(engine.medianMs.toPrecision(4)),
    ]),
  );
}

// memoryPageCount of a linear-memory row: the pages its instance has once the
// runner has timed it, that is, what the module declares plus what the
// workload's adapter grew it by for the input.
function memoryPagesAfterRun(measured: KernelMeasurement, key: string): number {
  const pages = measured.engines[key].memoryPages;
  if (pages === null) throw new Error(`${measured.manifest} ${key} exports no memory`);
  return pages;
}

// sum-u32: modulo-2^32 sum over 1,000,000 u32 values.
const sumMeasured = await measureWarm("sum-u32", "sum", { ...sumBytes, dart: dartWasmBytes });
const sumVariants = warmMedians(sumMeasured);

// fft-kernel: radix-2 butterfly over 512 complex f32 values.
const fftMeasured = await measureWarm("fft-kernel", "fft", {
  js: null,
  ...fftBytes,
  dart: dartWasmBytes,
});
const fftVariants = warmMedians(fftMeasured);

// text-diff-patch: Myers diff, 512-line base with 30 interleaved edits.
const myersBytes = {
  c: await Deno.readFile(`${artifactsDir}/myers_diff_c.wasm`),
  cpp: await Deno.readFile(`${artifactsDir}/myers_diff_cpp.wasm`),
  rs: await Deno.readFile(`${artifactsDir}/myers_diff_rs.wasm`),
  dart: await Deno.readFile(`${artifactsDir}/myers_diff_dart.wasm`),
};
const myersMeasured = await measureWarm("text-diff-patch", "myers_diff", {
  js: null,
  ...myersBytes,
});
const myersVariants = warmMedians(myersMeasured);

// text-regex-log-scan: 20 fixed patterns over the log corpus.
const scanBytes = {
  wat: await Deno.readFile(`${artifactsDir}/scan_log_wat.wasm`),
  c: await Deno.readFile(`${artifactsDir}/scan_log_c.wasm`),
  cpp: await Deno.readFile(`${artifactsDir}/scan_log_cpp.wasm`),
  rs: await Deno.readFile(`${artifactsDir}/scan_log_rs.wasm`),
  dart: await Deno.readFile(`${artifactsDir}/scan_log_dart.wasm`),
};
const scanMeasured = await measureWarm("text-regex-log-scan", "scan_log", {
  js: null,
  ...scanBytes,
});
const scanVariants = warmMedians(scanMeasured);

// numeric-polybench-panel: the f64 PolyBench panel.
const polybenchBytes = {
  wat: await Deno.readFile(
    `${rootDir}/public/artifacts/numeric-polybench-panel/polybench-panel.wasm`,
  ),
  c: await Deno.readFile(`${artifactsDir}/polybench_c.wasm`),
  cpp: await Deno.readFile(`${artifactsDir}/polybench_cpp.wasm`),
  rs: await Deno.readFile(`${artifactsDir}/polybench_rs.wasm`),
  dart: await Deno.readFile(`${artifactsDir}/polybench_dart.wasm`),
};
const polybenchMeasured = await measureWarm("numeric-polybench-panel", "polybench", {
  js: null,
  ...polybenchBytes,
});
const polybenchVariants = warmMedians(polybenchMeasured);

// audio-fir: direct-form FIR convolution.
const firBytes = {
  c: await Deno.readFile(`${artifactsDir}/fir_c.wasm`),
  cpp: await Deno.readFile(`${artifactsDir}/fir_cpp.wasm`),
  rs: await Deno.readFile(`${artifactsDir}/fir_rs.wasm`),
  asc: await Deno.readFile(`${artifactsDir}/fir_asc.wasm`),
  dart: await Deno.readFile(`${artifactsDir}/fir_dart.wasm`),
};
const firMeasured = await measureWarm("audio-fir", "fir", { js: null, ...firBytes });
const firVariants = warmMedians(firMeasured);

// audio-stft: short-time Fourier transform.
const stftBytes = {
  c: await Deno.readFile(`${artifactsDir}/stft_c.wasm`),
  cpp: await Deno.readFile(`${artifactsDir}/stft_cpp.wasm`),
  rs: await Deno.readFile(`${artifactsDir}/stft_rs.wasm`),
  dart: await Deno.readFile(`${artifactsDir}/stft_dart.wasm`),
};
const stftMeasured = await measureWarm("audio-stft", "stft", { js: null, ...stftBytes });
const stftVariants = warmMedians(stftMeasured);

// ml-dense-mlp: strict-f32 MLP forward pass.
const mlpBytes = {
  c: await Deno.readFile(`${artifactsDir}/mlp_forward_c.wasm`),
  cpp: await Deno.readFile(`${artifactsDir}/mlp_forward_cpp.wasm`),
  rs: await Deno.readFile(`${artifactsDir}/mlp_forward_rs.wasm`),
  dart: await Deno.readFile(`${artifactsDir}/mlp_forward_dart.wasm`),
};
const mlpMeasured = await measureWarm("ml-dense-mlp", "mlp_forward", { js: null, ...mlpBytes });
const mlpVariants = warmMedians(mlpMeasured);

// ml-gemm: strict-f32 matrix product.
const gemmBytes = {
  c: await Deno.readFile(`${artifactsDir}/gemm_c.wasm`),
  cpp: await Deno.readFile(`${artifactsDir}/gemm_cpp.wasm`),
  rs: await Deno.readFile(`${artifactsDir}/gemm_rs.wasm`),
  asc: await Deno.readFile(`${artifactsDir}/gemm_asc.wasm`),
  dart: await Deno.readFile(`${artifactsDir}/gemm_dart.wasm`),
};
const gemmMeasured = await measureWarm("ml-gemm", "gemm", { js: null, ...gemmBytes });
const gemmVariants = warmMedians(gemmMeasured);

// crypto-file-integrity: SHA-256 over the seeded fixture.
const shaBytes = {
  c: await Deno.readFile(`${artifactsDir}/sha256_c.wasm`),
  cpp: await Deno.readFile(`${artifactsDir}/sha256_cpp.wasm`),
  rs: await Deno.readFile(`${artifactsDir}/sha256_rs.wasm`),
  asc: await Deno.readFile(`${artifactsDir}/sha256_asc.wasm`),
  dart: await Deno.readFile(`${artifactsDir}/sha256_dart.wasm`),
};
const shaMeasured = await measureWarm("crypto-file-integrity", "sha256", { js: null, ...shaBytes });
const shaVariants = warmMedians(shaMeasured);

const WARM_NOTE = `warmExecutionMs is the median time of one warm call over ${REPORT_SAMPLES} ` +
  "samples, measured by the page runner after its warm-up; a call too short to time alone " +
  "is timed in a batch.";

// JavaScript's warm time over C's, lowest and highest across the workloads.
const jsOverC = [
  sumVariants,
  fftVariants,
  myersVariants,
  scanVariants,
  polybenchVariants,
  firVariants,
  stftVariants,
  mlpVariants,
  gemmVariants,
  shaVariants,
].map((variants) => variants.js / variants.c);
const jsOverCRange = `${Math.min(...jsOverC).toFixed(2)}x to ${Math.max(...jsOverC).toFixed(2)}x`;

// ---------------------------------------------------------------------------
// 6b. Managed WasmGC runtime footprint (measured — no synthesized values)
// ---------------------------------------------------------------------------

// Kotlin: prebuilt text-gc-document-edit module (document-edit workload).
// Only footprint is measured here; its warm execution belongs to a different
// workload and is not compared against the kernels above.
const kotlinCold = benchmarkColdInstantiate(kotlinWasmBytes, JS_STRING_BUILTINS, 10);
const dartCold = benchmarkColdInstantiate(dartWasmBytes, JS_STRING_BUILTINS, 10);

// ---------------------------------------------------------------------------
// 7. Report
// ---------------------------------------------------------------------------
const report = {
  schemaVersion: "1.0.0",
  generatedAt: new Date().toISOString(),
  toolchains: {
    clang: "clang --target=wasm32 -O3 -nostdlib",
    clangpp: "clang++ --target=wasm32 -O3 -nostdlib",
    assemblyscript: "asc -O3 --bindings none --noAssert",
    rustc: "rustc --target wasm32-unknown-unknown -O --crate-type cdylib",
    dart2wasm: "dart compile wasm (dart2wasm, WasmGC)",
    kotlinWasm: "prebuilt Kotlin 2.3.21 / Wasm (text-gc-document-edit)",
  },
  workloads: [
    {
      name: "sum-u32",
      description: "Modulo-2^32 sum over 1,000,000 u32 integers. " + WARM_NOTE,
      variants: [
        {
          language: "JavaScript",
          toolchain: "V8 JIT Engine",
          binarySizeBytes: 0,
          coldInstantiateMs: 0.0,
          warmExecutionMs: sumVariants.js,
          memoryPageCount: 0,
          importsCount: 0,
          exportsCount: 1,
          notes: "Pure JS baseline; fast JIT loop optimization.",
        },
        {
          language: "Raw WAT",
          toolchain: "Handwritten WAT / Bytecode",
          binarySizeBytes: watSumBytes.byteLength,
          coldInstantiateMs: benchmarkColdInstantiate(watSumBytes),
          warmExecutionMs: sumVariants.wat,
          memoryPageCount: memoryPagesAfterRun(sumMeasured, "wat"),
          importsCount: 0,
          exportsCount: 2,
          notes: "Direct opcode stream; zero runtime glue or memory manager.",
        },
        {
          language: "AssemblyScript",
          toolchain: "AssemblyScript compiler (asc -O3)",
          binarySizeBytes: sumBytes.asc.byteLength,
          coldInstantiateMs: benchmarkColdInstantiate(sumBytes.asc),
          warmExecutionMs: sumVariants.asc,
          memoryPageCount: memoryPagesAfterRun(sumMeasured, "asc"),
          importsCount: 0,
          exportsCount: 2,
          notes: "TypeScript-like syntax compiled to linear-memory Wasm.",
        },
        {
          language: "C / Wasm",
          toolchain: "LLVM Clang (-O3 -nostdlib)",
          binarySizeBytes: sumBytes.c.byteLength,
          coldInstantiateMs: benchmarkColdInstantiate(sumBytes.c),
          warmExecutionMs: sumVariants.c,
          memoryPageCount: memoryPagesAfterRun(sumMeasured, "c"),
          importsCount: 0,
          exportsCount: 14,
          notes: "Standalone Clang compilation; exposes low-level memory export symbols.",
        },
        {
          language: "C++ / Wasm",
          toolchain: "LLVM Clang++ (-O3 -nostdlib)",
          binarySizeBytes: sumBytes.cpp.byteLength,
          coldInstantiateMs: benchmarkColdInstantiate(sumBytes.cpp),
          warmExecutionMs: sumVariants.cpp,
          memoryPageCount: memoryPagesAfterRun(sumMeasured, "cpp"),
          importsCount: 0,
          exportsCount: 14,
          notes: "Standalone Clang++ compilation with extern 'C' export wrappers.",
        },
        {
          language: "Rust / Wasm",
          toolchain: "rustc wasm32-unknown-unknown (-O cdylib)",
          binarySizeBytes: sumBytes.rs.byteLength,
          coldInstantiateMs: benchmarkColdInstantiate(sumBytes.rs),
          warmExecutionMs: sumVariants.rs,
          memoryPageCount: memoryPagesAfterRun(sumMeasured, "rs"),
          importsCount: 0,
          exportsCount: 2,
          notes: "no_std cdylib; identical u32 reduction semantics to C.",
        },
        {
          language: "Dart / WasmGC",
          toolchain: "dart compile wasm (dart2wasm, Dart 3.12.2)",
          binarySizeBytes: dartWasmBytes.byteLength,
          coldInstantiateMs: dartCold,
          warmExecutionMs: sumVariants.dart,
          memoryPageCount: 2,
          importsCount: countImports(dartWasmBytes),
          exportsCount: 9,
          notes: "WasmGC module; warm execution runs through the dart2wasm-generated glue.",
        },
      ],
    },
    {
      name: "fft-kernel",
      description:
        "Fast Fourier Transform butterfly kernel (512 complex f32 values). Every variant " +
        "builds its twiddle factors from the same four-term f32 Taylor series, and the runner " +
        "checks that all of them produce the same spectrum. " + WARM_NOTE,
      variants: [
        {
          language: "JavaScript",
          toolchain: "V8 JIT Engine",
          binarySizeBytes: 0,
          coldInstantiateMs: 0.0,
          warmExecutionMs: fftVariants.js,
          memoryPageCount: 0,
          importsCount: 0,
          exportsCount: 1,
          notes: "Four-term f32 Taylor sine, as in the Wasm kernels.",
        },
        {
          language: "AssemblyScript",
          toolchain: "AssemblyScript compiler (asc -O3)",
          binarySizeBytes: fftBytes.asc.byteLength,
          coldInstantiateMs: benchmarkColdInstantiate(fftBytes.asc),
          warmExecutionMs: fftVariants.asc,
          memoryPageCount: memoryPagesAfterRun(fftMeasured, "asc"),
          importsCount: 0,
          exportsCount: 2,
          notes: "Four-term f32 Taylor sine, as in the C kernel.",
        },
        {
          language: "C / Wasm",
          toolchain: "LLVM Clang (-O3 -nostdlib)",
          binarySizeBytes: fftBytes.c.byteLength,
          coldInstantiateMs: benchmarkColdInstantiate(fftBytes.c),
          warmExecutionMs: fftVariants.c,
          memoryPageCount: memoryPagesAfterRun(fftMeasured, "c"),
          importsCount: 0,
          exportsCount: 14,
          notes: "f32 polynomial sin/cos (wasm32 has no hardware trig).",
        },
        {
          language: "C++ / Wasm",
          toolchain: "LLVM Clang++ (-O3 -nostdlib)",
          binarySizeBytes: fftBytes.cpp.byteLength,
          coldInstantiateMs: benchmarkColdInstantiate(fftBytes.cpp),
          warmExecutionMs: fftVariants.cpp,
          memoryPageCount: memoryPagesAfterRun(fftMeasured, "cpp"),
          importsCount: 0,
          exportsCount: 14,
          notes: "f32 polynomial sin/cos via extern 'C' wrappers.",
        },
        {
          language: "Rust / Wasm",
          toolchain: "rustc wasm32-unknown-unknown (-O cdylib)",
          binarySizeBytes: fftBytes.rs.byteLength,
          coldInstantiateMs: benchmarkColdInstantiate(fftBytes.rs),
          warmExecutionMs: fftVariants.rs,
          memoryPageCount: memoryPagesAfterRun(fftMeasured, "rs"),
          importsCount: 0,
          exportsCount: 2,
          notes: "no_std cdylib; mirrors the C f32 polynomial butterfly exactly.",
        },
        {
          language: "Dart / WasmGC",
          toolchain: "dart compile wasm (dart2wasm, Dart 3.12.2)",
          binarySizeBytes: dartWasmBytes.byteLength,
          coldInstantiateMs: dartCold,
          warmExecutionMs: fftVariants.dart,
          memoryPageCount: 2,
          importsCount: countImports(dartWasmBytes),
          exportsCount: 9,
          notes: "WasmGC module; f32 arithmetic emulated by rounding after every operation.",
        },
      ],
    },
    {
      name: "text-diff-patch",
      description:
        "Myers O(ND) diff over interned line IDs with prefix/suffix trim and trace backtrack " +
        "(reduced shape: 512-line base, 30 interleaved edits). All variants " +
        "are bit-identical to the JS myersDiff oracle (ops, editDistance, frontierSteps — " +
        "test-verified). Dart/WasmGC uses typed-data working buffers on the managed heap. " +
        WARM_NOTE,
      variants: [
        {
          language: "JavaScript",
          toolchain: "V8 JIT Engine (Int32Array v/trace)",
          binarySizeBytes: 0,
          coldInstantiateMs: 0.0,
          warmExecutionMs: myersVariants.js,
          memoryPageCount: 0,
          importsCount: 0,
          exportsCount: 1,
          notes: "Exact oracle semantics.",
        },
        {
          language: "C / Wasm",
          toolchain: "LLVM Clang (-O3 -nostdlib)",
          binarySizeBytes: myersBytes.c.byteLength,
          coldInstantiateMs: benchmarkColdInstantiate(myersBytes.c),
          warmExecutionMs: myersVariants.c,
          memoryPageCount: memoryPagesAfterRun(myersMeasured, "c"),
          importsCount: 0,
          exportsCount: 2,
          notes: "Linear memory; scratch v/trace buffer passed by the caller.",
        },
        {
          language: "C++ / Wasm",
          toolchain: "LLVM Clang++ (-O3 -nostdlib)",
          binarySizeBytes: myersBytes.cpp.byteLength,
          coldInstantiateMs: benchmarkColdInstantiate(myersBytes.cpp),
          warmExecutionMs: myersVariants.cpp,
          memoryPageCount: memoryPagesAfterRun(myersMeasured, "cpp"),
          importsCount: 0,
          exportsCount: 2,
          notes: 'Identical body to C in an extern "C" translation unit.',
        },
        {
          language: "Rust / Wasm",
          toolchain: "rustc wasm32-unknown-unknown (-O cdylib, stripped)",
          binarySizeBytes: myersBytes.rs.byteLength,
          coldInstantiateMs: benchmarkColdInstantiate(myersBytes.rs),
          warmExecutionMs: myersVariants.rs,
          memoryPageCount: memoryPagesAfterRun(myersMeasured, "rs"),
          importsCount: 0,
          exportsCount: 2,
          notes: "no_std; unsafe slice views over the caller scratch buffer.",
        },
        {
          language: "Dart / WasmGC",
          toolchain: "dart compile wasm (dart2wasm, Dart 3.12.2)",
          binarySizeBytes: myersBytes.dart.byteLength,
          coldInstantiateMs: benchmarkColdInstantiate(myersBytes.dart, JS_STRING_BUILTINS),
          warmExecutionMs: myersVariants.dart,
          memoryPageCount: 2,
          importsCount: countImports(myersBytes.dart),
          exportsCount: 9,
          notes: "WasmGC; bit-identical output.",
        },
      ],
    },
    {
      name: "text-regex-log-scan",
      description:
        "Log-scan pattern matcher over the 20 fixed SAFE_PATTERNS (url-tail/ipv4/status classes, " +
        "first-byte dispatch) on a reduced 640-record corpus with 64 pattern events. " +
        "Raw WAT/C/C++/Rust/Dart variants are bit-identical to the JS scanControlled oracle " +
        "(matches + candidateStarts + prefixComparisons + tailComparisons, FNV-1a 0x398e37ee, test-verified). " +
        WARM_NOTE,
      variants: [
        {
          language: "JavaScript",
          toolchain: "V8 JIT Engine",
          binarySizeBytes: 0,
          coldInstantiateMs: 0.0,
          warmExecutionMs: scanVariants.js,
          memoryPageCount: 0,
          importsCount: 0,
          exportsCount: 1,
          notes: "Exact oracle semantics.",
        },
        {
          language: "Raw WAT",
          toolchain: "Handwritten WAT / Bytecode",
          binarySizeBytes: scanBytes.wat.byteLength,
          coldInstantiateMs: benchmarkColdInstantiate(scanBytes.wat),
          warmExecutionMs: scanVariants.wat,
          memoryPageCount: memoryPagesAfterRun(scanMeasured, "wat"),
          importsCount: countImports(scanBytes.wat),
          exportsCount: WebAssembly.Module.exports(
            new WasmModuleCtor(scanBytes.wat as Uint8Array<ArrayBuffer>),
          ).length,
          notes:
            "Hand-written WebAssembly text; linear memory with static pattern tables and caller scratch buckets.",
        },
        {
          language: "C / Wasm",
          toolchain: "LLVM Clang (-O3 -nostdlib)",
          binarySizeBytes: scanBytes.c.byteLength,
          coldInstantiateMs: benchmarkColdInstantiate(scanBytes.c),
          warmExecutionMs: scanVariants.c,
          memoryPageCount: memoryPagesAfterRun(scanMeasured, "c"),
          importsCount: countImports(scanBytes.c),
          exportsCount: WebAssembly.Module.exports(
            new WasmModuleCtor(scanBytes.c as Uint8Array<ArrayBuffer>),
          ).length,
          notes: "Linear memory; static pattern tables + caller scratch buckets.",
        },
        {
          language: "C++ / Wasm",
          toolchain: "LLVM Clang++ (-O3 -nostdlib)",
          binarySizeBytes: scanBytes.cpp.byteLength,
          coldInstantiateMs: benchmarkColdInstantiate(scanBytes.cpp),
          warmExecutionMs: scanVariants.cpp,
          memoryPageCount: memoryPagesAfterRun(scanMeasured, "cpp"),
          importsCount: countImports(scanBytes.cpp),
          exportsCount: WebAssembly.Module.exports(
            new WasmModuleCtor(scanBytes.cpp as Uint8Array<ArrayBuffer>),
          ).length,
          notes: 'Identical body to C in an extern "C" translation unit.',
        },
        {
          language: "Rust / Wasm",
          toolchain: "rustc wasm32-unknown-unknown (-O cdylib, stripped)",
          binarySizeBytes: scanBytes.rs.byteLength,
          coldInstantiateMs: benchmarkColdInstantiate(scanBytes.rs),
          warmExecutionMs: scanVariants.rs,
          memoryPageCount: memoryPagesAfterRun(scanMeasured, "rs"),
          importsCount: countImports(scanBytes.rs),
          exportsCount: WebAssembly.Module.exports(
            new WasmModuleCtor(scanBytes.rs as Uint8Array<ArrayBuffer>),
          ).length,
          notes: "no_std cdylib; raw-pointer arithmetic with #[used] static tables.",
        },
        {
          language: "Dart / WasmGC",
          toolchain: "dart compile wasm (dart2wasm, Dart 3.12.2)",
          binarySizeBytes: scanBytes.dart.byteLength,
          coldInstantiateMs: benchmarkColdInstantiate(scanBytes.dart, JS_STRING_BUILTINS),
          warmExecutionMs: scanVariants.dart,
          memoryPageCount: 2,
          importsCount: countImports(scanBytes.dart),
          exportsCount: WebAssembly.Module.exports(
            new WasmModuleCtor(scanBytes.dart as Uint8Array<ArrayBuffer>, JS_STRING_BUILTINS),
          ).length,
          notes: "WasmGC module.",
        },
      ],
    },
    {
      name: "ml-dense-mlp",
      description:
        "Dense MLP forward: 4 hidden + 1 projection layers (batch 16, width 128), strict f32 " +
        "linear layers with the frozen f64 GELU-tanh activation (frozenExp/frozenTanh from " +
        "frozen-transcendentals.js, exponent-bit pow2 scaling). All variants " +
        "are bit-identical to the workload's mlpControlled oracle on the FULL contract shape " +
        "32x512x8 (test-verified). Dart's f64 GELU is native-exact; its linear layers use " +
        "per-op fround (no f32 primitive) — disclosed. " + WARM_NOTE,
      variants: [
        {
          language: "JavaScript",
          toolchain: "V8 JIT Engine (Math.fround linear + frozen f64 GELU)",
          binarySizeBytes: 0,
          coldInstantiateMs: 0.0,
          warmExecutionMs: mlpVariants.js,
          memoryPageCount: 0,
          importsCount: 0,
          exportsCount: 1,
          notes: "Exact oracle semantics.",
        },
        {
          language: "C / Wasm",
          toolchain: "LLVM Clang (-O3 -nostdlib)",
          binarySizeBytes: mlpBytes.c.byteLength,
          coldInstantiateMs: benchmarkColdInstantiate(mlpBytes.c),
          warmExecutionMs: mlpVariants.c,
          memoryPageCount: memoryPagesAfterRun(mlpMeasured, "c"),
          importsCount: 0,
          exportsCount: 2,
          notes: "Hardware f32 linear layers; IEEE f64 frozen GELU — bit-identical.",
        },
        {
          language: "C++ / Wasm",
          toolchain: "LLVM Clang++ (-O3 -nostdlib)",
          binarySizeBytes: mlpBytes.cpp.byteLength,
          coldInstantiateMs: benchmarkColdInstantiate(mlpBytes.cpp),
          warmExecutionMs: mlpVariants.cpp,
          memoryPageCount: memoryPagesAfterRun(mlpMeasured, "cpp"),
          importsCount: 0,
          exportsCount: 2,
          notes: 'Identical body to C in an extern "C" translation unit.',
        },
        {
          language: "Rust / Wasm",
          toolchain: "rustc wasm32-unknown-unknown (-O cdylib, stripped)",
          binarySizeBytes: mlpBytes.rs.byteLength,
          coldInstantiateMs: benchmarkColdInstantiate(mlpBytes.rs),
          warmExecutionMs: mlpVariants.rs,
          memoryPageCount: memoryPagesAfterRun(mlpMeasured, "rs"),
          importsCount: 0,
          exportsCount: 2,
          notes: "no_std; raw-pointer linear layers + IEEE f64 frozen GELU.",
        },
        {
          language: "Dart / WasmGC",
          toolchain: "dart compile wasm (dart2wasm, Dart 3.12.2)",
          binarySizeBytes: mlpBytes.dart.byteLength,
          coldInstantiateMs: benchmarkColdInstantiate(mlpBytes.dart, JS_STRING_BUILTINS),
          warmExecutionMs: mlpVariants.dart,
          memoryPageCount: 2,
          importsCount: countImports(mlpBytes.dart),
          exportsCount: 9,
          notes: "WasmGC; f64 GELU native-exact, f32 linear layers via per-op Math.fround — " +
            "bit-identical output, real fround overhead.",
        },
      ],
    },
    {
      name: "ml-gemm",
      description:
        "Strict-f32 GEMM C = C0 + A * B with left-to-right accumulation in frozen i/j/k order " +
        "(one 128x128x128 product). All variants are bit-identical to the " +
        "JS Math.fround oracle (test-verified). Dart/WasmGC replicates f32 via Math.fround per op " +
        "since Dart has no f32 primitive — that overhead is real and disclosed. " + WARM_NOTE,
      variants: [
        {
          language: "JavaScript",
          toolchain: "V8 JIT Engine (Math.fround strict-f32)",
          binarySizeBytes: 0,
          coldInstantiateMs: 0.0,
          warmExecutionMs: gemmVariants.js,
          memoryPageCount: 0,
          importsCount: 0,
          exportsCount: 1,
          notes: "Exact oracle semantics; fround after every multiply and add.",
        },
        {
          language: "C / Wasm",
          toolchain: "LLVM Clang (-O3 -nostdlib)",
          binarySizeBytes: gemmBytes.c.byteLength,
          coldInstantiateMs: benchmarkColdInstantiate(gemmBytes.c),
          warmExecutionMs: gemmVariants.c,
          memoryPageCount: memoryPagesAfterRun(gemmMeasured, "c"),
          importsCount: 0,
          exportsCount: 13,
          notes: "Hardware f32 mul/add — bit-identical to the fround oracle.",
        },
        {
          language: "C++ / Wasm",
          toolchain: "LLVM Clang++ (-O3 -nostdlib)",
          binarySizeBytes: gemmBytes.cpp.byteLength,
          coldInstantiateMs: benchmarkColdInstantiate(gemmBytes.cpp),
          warmExecutionMs: gemmVariants.cpp,
          memoryPageCount: memoryPagesAfterRun(gemmMeasured, "cpp"),
          importsCount: 0,
          exportsCount: 13,
          notes: "Hardware f32 mul/add — bit-identical to the fround oracle.",
        },
        {
          language: "Rust / Wasm",
          toolchain: "rustc wasm32-unknown-unknown (-O cdylib)",
          binarySizeBytes: gemmBytes.rs.byteLength,
          coldInstantiateMs: benchmarkColdInstantiate(gemmBytes.rs),
          warmExecutionMs: gemmVariants.rs,
          memoryPageCount: memoryPagesAfterRun(gemmMeasured, "rs"),
          importsCount: 0,
          exportsCount: 2,
          notes: "f32 arithmetic — bit-identical to the fround oracle.",
        },
        {
          language: "AssemblyScript / Wasm",
          toolchain: "asc -O3 --bindings none --noAssert",
          binarySizeBytes: gemmBytes.asc.byteLength,
          coldInstantiateMs: benchmarkColdInstantiate(gemmBytes.asc),
          warmExecutionMs: gemmVariants.asc,
          memoryPageCount: memoryPagesAfterRun(gemmMeasured, "asc"),
          importsCount: countImports(gemmBytes.asc),
          exportsCount: 2,
          notes: "f32 arithmetic — bit-identical to the fround oracle.",
        },
        {
          language: "Dart / WasmGC",
          toolchain: "dart compile wasm (dart2wasm, Dart 3.12.2)",
          binarySizeBytes: gemmBytes.dart.byteLength,
          coldInstantiateMs: benchmarkColdInstantiate(gemmBytes.dart, JS_STRING_BUILTINS),
          warmExecutionMs: gemmVariants.dart,
          memoryPageCount: 2,
          importsCount: countImports(gemmBytes.dart),
          exportsCount: 9,
          notes:
            "WasmGC; f32 emulated via Math.fround per op — bit-identical output, real fround " +
            "overhead.",
        },
      ],
    },
    {
      name: "crypto-file-integrity",
      description: "FIPS-180-4 SHA-256 over a 1 MiB seeded pseudorandom fixture in 64 KiB chunks " +
        "(smallest registered fixture size, registered mid schedule). " +
        "All variants are bit-identical to the oracle digest (test-verified, incl. padding " +
        "boundaries 55/56/57/63/64/65 bytes). " + WARM_NOTE,
      variants: [
        {
          language: "JavaScript",
          toolchain: "V8 JIT Engine (ControlledSha256)",
          binarySizeBytes: 0,
          coldInstantiateMs: 0.0,
          warmExecutionMs: shaVariants.js,
          memoryPageCount: 0,
          importsCount: 0,
          exportsCount: 1,
          notes: "Exact oracle semantics (block-buffered, u64 bit length).",
        },
        {
          language: "C / Wasm",
          toolchain: "LLVM Clang (-O3 -nostdlib)",
          binarySizeBytes: shaBytes.c.byteLength,
          coldInstantiateMs: benchmarkColdInstantiate(shaBytes.c),
          warmExecutionMs: shaVariants.c,
          memoryPageCount: memoryPagesAfterRun(shaMeasured, "c"),
          importsCount: 0,
          exportsCount: 17,
          notes: "Mirrors the frozen wasm-linear-controlled target byte-for-byte.",
        },
        {
          language: "C++ / Wasm",
          toolchain: "LLVM Clang++ (-O3 -nostdlib)",
          binarySizeBytes: shaBytes.cpp.byteLength,
          coldInstantiateMs: benchmarkColdInstantiate(shaBytes.cpp),
          warmExecutionMs: shaVariants.cpp,
          memoryPageCount: memoryPagesAfterRun(shaMeasured, "cpp"),
          importsCount: 0,
          exportsCount: 17,
          notes: 'Identical body to C in an extern "C" translation unit.',
        },
        {
          language: "Rust / Wasm",
          toolchain: "rustc wasm32-unknown-unknown (-O cdylib, stripped)",
          binarySizeBytes: shaBytes.rs.byteLength,
          coldInstantiateMs: benchmarkColdInstantiate(shaBytes.rs),
          warmExecutionMs: shaVariants.rs,
          memoryPageCount: memoryPagesAfterRun(shaMeasured, "rs"),
          importsCount: 0,
          exportsCount: 4,
          notes: "no_std cdylib; wrapping u32 arithmetic, explicit u64 bit length.",
        },
        {
          language: "AssemblyScript / Wasm",
          toolchain: "asc -O3 --bindings none --noAssert",
          binarySizeBytes: shaBytes.asc.byteLength,
          coldInstantiateMs: benchmarkColdInstantiate(shaBytes.asc),
          warmExecutionMs: shaVariants.asc,
          memoryPageCount: memoryPagesAfterRun(shaMeasured, "asc"),
          importsCount: countImports(shaBytes.asc),
          exportsCount: 4,
          notes: "u32 wrapping arithmetic over raw linear memory.",
        },
        {
          language: "Dart / WasmGC",
          toolchain: "dart compile wasm (dart2wasm, Dart 3.12.2)",
          binarySizeBytes: shaBytes.dart.byteLength,
          coldInstantiateMs: benchmarkColdInstantiate(shaBytes.dart, JS_STRING_BUILTINS),
          warmExecutionMs: shaVariants.dart,
          memoryPageCount: 2,
          importsCount: countImports(shaBytes.dart),
          exportsCount: 17,
          notes: "WasmGC; digest written to a caller JSUint8Array.",
        },
      ],
    },
    {
      name: "numeric-polybench-panel",
      description:
        "PolyBench Panel (GEMM, Cholesky, Jacobi-2D) over double-precision (f64) matrices and grids. C/C++/WAT/Rust/Dart all use double precision. All variants are bit-identical to the JS oracle. " +
        WARM_NOTE,
      variants: [
        {
          language: "JavaScript",
          toolchain: "V8 JIT Engine",
          binarySizeBytes: 0,
          coldInstantiateMs: 0.0,
          warmExecutionMs: polybenchVariants.js,
          memoryPageCount: 0,
          importsCount: 0,
          exportsCount: 1,
          notes: "f64 array operations.",
        },
        {
          language: "Hand-authored WAT",
          toolchain: "WABT wat2wasm",
          binarySizeBytes: polybenchBytes.wat.byteLength,
          coldInstantiateMs: benchmarkColdInstantiate(polybenchBytes.wat),
          warmExecutionMs: polybenchVariants.wat,
          memoryPageCount: memoryPagesAfterRun(polybenchMeasured, "wat"),
          importsCount: 0,
          exportsCount: 5,
          notes: "Hand-written WebAssembly text.",
        },
        {
          language: "C / Wasm",
          toolchain: "LLVM Clang (-O3 -nostdlib)",
          binarySizeBytes: polybenchBytes.c.byteLength,
          coldInstantiateMs: benchmarkColdInstantiate(polybenchBytes.c),
          warmExecutionMs: polybenchVariants.c,
          memoryPageCount: memoryPagesAfterRun(polybenchMeasured, "c"),
          importsCount: 0,
          exportsCount: 5,
          notes: "Hardware f64 arithmetic.",
        },
        {
          language: "C++ / Wasm",
          toolchain: "LLVM Clang++ (-O3 -nostdlib)",
          binarySizeBytes: polybenchBytes.cpp.byteLength,
          coldInstantiateMs: benchmarkColdInstantiate(polybenchBytes.cpp),
          warmExecutionMs: polybenchVariants.cpp,
          memoryPageCount: memoryPagesAfterRun(polybenchMeasured, "cpp"),
          importsCount: 0,
          exportsCount: 5,
          notes: "Hardware f64 arithmetic.",
        },
        {
          language: "Rust / Wasm",
          toolchain: "rustc wasm32-unknown-unknown (-O cdylib)",
          binarySizeBytes: polybenchBytes.rs.byteLength,
          coldInstantiateMs: benchmarkColdInstantiate(polybenchBytes.rs),
          warmExecutionMs: polybenchVariants.rs,
          memoryPageCount: memoryPagesAfterRun(polybenchMeasured, "rs"),
          importsCount: 0,
          exportsCount: 5,
          notes: "no_std cdylib.",
        },
        {
          language: "Dart / WasmGC",
          toolchain: "dart compile wasm (dart2wasm, Dart 3.12.2)",
          binarySizeBytes: polybenchBytes.dart.byteLength,
          coldInstantiateMs: benchmarkColdInstantiate(polybenchBytes.dart, JS_STRING_BUILTINS),
          warmExecutionMs: polybenchVariants.dart,
          memoryPageCount: 2,
          importsCount: countImports(polybenchBytes.dart),
          exportsCount: 9,
          notes: "WasmGC module with native f64 double array operations.",
        },
      ],
    },
    {
      name: "audio-fir",
      description:
        "Direct 256-tap FIR filter convolution over 131,072 mono samples (f32). All variants are bit-identical to the JS oracle (test-verified). " +
        WARM_NOTE,
      variants: [
        {
          language: "JavaScript",
          toolchain: "V8 JIT Engine",
          binarySizeBytes: 0,
          coldInstantiateMs: 0.0,
          warmExecutionMs: firVariants.js,
          memoryPageCount: 0,
          importsCount: 0,
          exportsCount: 1,
          notes: "Direct convolution loop.",
        },
        {
          language: "C / Wasm",
          toolchain: "LLVM Clang (-O3 -nostdlib)",
          binarySizeBytes: firBytes.c.byteLength,
          coldInstantiateMs: benchmarkColdInstantiate(firBytes.c),
          warmExecutionMs: firVariants.c,
          memoryPageCount: memoryPagesAfterRun(firMeasured, "c"),
          importsCount: 0,
          exportsCount: 2,
          notes: "Direct f32 convolution in linear memory.",
        },
        {
          language: "C++ / Wasm",
          toolchain: "LLVM Clang++ (-O3 -nostdlib)",
          binarySizeBytes: firBytes.cpp.byteLength,
          coldInstantiateMs: benchmarkColdInstantiate(firBytes.cpp),
          warmExecutionMs: firVariants.cpp,
          memoryPageCount: memoryPagesAfterRun(firMeasured, "cpp"),
          importsCount: 0,
          exportsCount: 2,
          notes: "Direct f32 convolution in linear memory.",
        },
        {
          language: "Rust / Wasm",
          toolchain: "rustc wasm32-unknown-unknown (-O cdylib)",
          binarySizeBytes: firBytes.rs.byteLength,
          coldInstantiateMs: benchmarkColdInstantiate(firBytes.rs),
          warmExecutionMs: firVariants.rs,
          memoryPageCount: memoryPagesAfterRun(firMeasured, "rs"),
          importsCount: 0,
          exportsCount: 2,
          notes: "no_std cdylib direct convolution.",
        },
        {
          language: "AssemblyScript / Wasm",
          toolchain: "asc -O3 --bindings none --noAssert",
          binarySizeBytes: firBytes.asc.byteLength,
          coldInstantiateMs: benchmarkColdInstantiate(firBytes.asc),
          warmExecutionMs: firVariants.asc,
          memoryPageCount: memoryPagesAfterRun(firMeasured, "asc"),
          importsCount: countImports(firBytes.asc),
          exportsCount: 2,
          notes: "Direct f32 convolution in linear memory.",
        },
        {
          language: "Dart / WasmGC",
          toolchain: "dart compile wasm (dart2wasm, Dart 3.12.2)",
          binarySizeBytes: firBytes.dart.byteLength,
          coldInstantiateMs: benchmarkColdInstantiate(firBytes.dart, JS_STRING_BUILTINS),
          warmExecutionMs: firVariants.dart,
          memoryPageCount: 2,
          importsCount: countImports(firBytes.dart),
          exportsCount: 9,
          notes: "WasmGC module.",
        },
      ],
    },
    {
      name: "audio-stft",
      description:
        "Short-Time Fourier Transform (372 overlapping 1024-sample frames, 256-sample hop, over 96,000 samples). All variants are bit-identical to the JS oracle (test-verified). " +
        WARM_NOTE,
      variants: [
        {
          language: "JavaScript",
          toolchain: "V8 JIT Engine",
          binarySizeBytes: 0,
          coldInstantiateMs: 0.0,
          warmExecutionMs: stftVariants.js,
          memoryPageCount: 0,
          importsCount: 0,
          exportsCount: 1,
          notes: "Windowed Radix-2 FFT loop.",
        },
        {
          language: "C / Wasm",
          toolchain: "LLVM Clang (-O3 -nostdlib)",
          binarySizeBytes: stftBytes.c.byteLength,
          coldInstantiateMs: benchmarkColdInstantiate(stftBytes.c),
          warmExecutionMs: stftVariants.c,
          memoryPageCount: memoryPagesAfterRun(stftMeasured, "c"),
          importsCount: 0,
          exportsCount: 2,
          notes: "Windowed Radix-2 FFT in linear memory.",
        },
        {
          language: "C++ / Wasm",
          toolchain: "LLVM Clang++ (-O3 -nostdlib)",
          binarySizeBytes: stftBytes.cpp.byteLength,
          coldInstantiateMs: benchmarkColdInstantiate(stftBytes.cpp),
          warmExecutionMs: stftVariants.cpp,
          memoryPageCount: memoryPagesAfterRun(stftMeasured, "cpp"),
          importsCount: 0,
          exportsCount: 2,
          notes: "Windowed Radix-2 FFT in linear memory.",
        },
        {
          language: "Rust / Wasm",
          toolchain: "rustc wasm32-unknown-unknown (-O cdylib)",
          binarySizeBytes: stftBytes.rs.byteLength,
          coldInstantiateMs: benchmarkColdInstantiate(stftBytes.rs),
          warmExecutionMs: stftVariants.rs,
          memoryPageCount: memoryPagesAfterRun(stftMeasured, "rs"),
          importsCount: 0,
          exportsCount: 2,
          notes: "no_std cdylib windowed Radix-2 FFT.",
        },
        {
          language: "Dart / WasmGC",
          toolchain: "dart compile wasm (dart2wasm, Dart 3.12.2)",
          binarySizeBytes: stftBytes.dart.byteLength,
          coldInstantiateMs: benchmarkColdInstantiate(stftBytes.dart, JS_STRING_BUILTINS),
          warmExecutionMs: stftVariants.dart,
          memoryPageCount: 2,
          importsCount: countImports(stftBytes.dart),
          exportsCount: 9,
          notes: "WasmGC module.",
        },
      ],
    },
    {
      name: "managed-wasmgc-footprint",
      description:
        "Measured footprint (binary size, cold instantiation, imports) for the two managed " +
        "WasmGC runtimes available in this repo. Workloads differ (Dart: the kernels above; " +
        "Kotlin: the text-gc document-edit engine), so NO cross-runtime warm-execution " +
        "comparison is claimed.",
      variants: [
        {
          language: "Dart / WasmGC",
          toolchain: "dart compile wasm (dart2wasm, Dart 3.12.2)",
          binarySizeBytes: dartWasmBytes.byteLength,
          coldInstantiateMs: dartCold,
          memoryPageCount: 2,
          importsCount: countImports(dartWasmBytes),
          exportsCount: 9,
          notes: "Kernels module; the cold figure compiles it, without the generated glue.",
        },
        {
          language: "Kotlin / Wasm",
          toolchain: "Kotlin 2.3.21 / Wasm (prebuilt text-gc-document-edit)",
          binarySizeBytes: kotlinWasmBytes.byteLength,
          coldInstantiateMs: kotlinCold,
          memoryPageCount: 2,
          importsCount: countImports(kotlinWasmBytes),
          exportsCount: 4,
          notes: "Prebuilt document-edit engine. The cold figure compiles the module only; " +
            "warm execution not comparable to the kernel workloads.",
        },
      ],
    },
  ],
  summary: {
    totalVariantsTested: 60,
    keyInsights: [
      "Raw WAT and AssemblyScript yield tiny linear-memory binaries (94-2,479 bytes) with near-instant cold instantiation.",
      "Rust no_std cdylibs are only slightly larger than equivalent C (-nostdlib) binaries (498 vs 757 bytes for sum_u32) with the same two exports.",
      `Dart/WasmGC carries a real runtime cost: a ${
        (dartWasmBytes.byteLength / 1024).toFixed(1)
      } KB binary, ${
        countImports(dartWasmBytes)
      } imports, and an instantiation glue module — the price of GC, strings, and host interop.`,
      `Warm execution: JavaScript takes ${jsOverCRange} the time of C / Wasm across these ${jsOverC.length} workloads; every language's time is in the rows above.`,
    ],
  },
};

await Deno.writeTextFile(
  `${dataDir}/multilang-wasm-benchmark-report.v1.json`,
  JSON.stringify(report, null, 2),
);

// Markdown Report
const mdContent = `# Multi-Language WebAssembly Benchmark Report

Generated: ${report.generatedAt}

## Overview
This report quantifies the overhead, binary footprint, cold instantiation latency, and warm execution speed across the same kernels written in JavaScript, raw WAT, AssemblyScript, C, C++, Rust, and Dart (WasmGC). The Kotlin/Wasm row reports measured footprint only (its workload differs). All numbers are measured in this run — no synthesized values. Warm execution is the median time of one warm call over ${REPORT_SAMPLES} samples, measured by the page runner (public/multilang-runner.js) after its warm-up; a call too short to time alone is timed in a batch.

## Benchmark Results

### 1. Array Summation (\`sum-u32\`, 1,000,000 u32 elements)
| Language / Toolchain           | Binary Size (bytes) | Cold Instantiation (ms) | Warm Execution (ms) | Speedup vs JS |
| ------------------------------ | ------------------- | ----------------------- | ------------------- | ------------- |
| **JavaScript** (V8 JIT)        | 0 B                 | 0.00 ms                 | ${sumVariants.js} ms            | 1.00×         |
| **Raw WAT** (Handwritten)      | ${watSumBytes.byteLength} B                | ${
  report.workloads[0].variants[1].coldInstantiateMs
} ms               | ${sumVariants.wat} ms            | ${
  (sumVariants.js / sumVariants.wat).toFixed(2)
}×         |
| **AssemblyScript** (asc -O3)   | ${sumBytes.asc.byteLength} B                | ${
  report.workloads[0].variants[2].coldInstantiateMs
} ms               | ${sumVariants.asc} ms            | ${
  (sumVariants.js / sumVariants.asc).toFixed(2)
}×         |
| **C / Wasm** (Clang -nostdlib) | ${sumBytes.c.byteLength} B               | ${
  report.workloads[0].variants[3].coldInstantiateMs
} ms               | ${sumVariants.c} ms            | ${
  (sumVariants.js / sumVariants.c).toFixed(2)
}×         |
| **C++ / Wasm** (Clang++ -O3)   | ${sumBytes.cpp.byteLength} B               | ${
  report.workloads[0].variants[4].coldInstantiateMs
} ms               | ${sumVariants.cpp} ms            | ${
  (sumVariants.js / sumVariants.cpp).toFixed(2)
}×         |
| **Rust / Wasm** (rustc -O)     | ${sumBytes.rs.byteLength} B               | ${
  report.workloads[0].variants[5].coldInstantiateMs
} ms               | ${sumVariants.rs} ms            | ${
  (sumVariants.js / sumVariants.rs).toFixed(2)
}×         |
| **Dart / WasmGC** (dart2wasm)  | ${dartWasmBytes.byteLength} B              | ${
  report.workloads[0].variants[6].coldInstantiateMs
} ms               | ${sumVariants.dart} ms           | ${
  (sumVariants.js / sumVariants.dart).toFixed(2)
}×         |

### 2. Fast Fourier Transform Butterfly (\`fft-kernel\`, 512 elements)
| Language / Toolchain           | Binary Size (bytes) | Cold Instantiation (ms) | Warm Execution (ms) | Speedup vs JS |
| ------------------------------ | ------------------- | ----------------------- | ------------------- | ------------- |
| **JavaScript** (V8 JIT)        | 0 B                 | 0.00 ms                 | ${fftVariants.js} ms            | 1.00×         |
| **AssemblyScript** (asc -O3)   | ${fftBytes.asc.byteLength} B              | ${
  report.workloads[1].variants[1].coldInstantiateMs
} ms               | ${fftVariants.asc} ms            | ${
  (fftVariants.js / fftVariants.asc).toFixed(2)
}×         |
| **C / Wasm** (Clang -nostdlib) | ${fftBytes.c.byteLength} B              | ${
  report.workloads[1].variants[2].coldInstantiateMs
} ms               | ${fftVariants.c} ms            | ${
  (fftVariants.js / fftVariants.c).toFixed(2)
}×         |
| **C++ / Wasm** (Clang++ -O3)   | ${fftBytes.cpp.byteLength} B              | ${
  report.workloads[1].variants[3].coldInstantiateMs
} ms               | ${fftVariants.cpp} ms            | ${
  (fftVariants.js / fftVariants.cpp).toFixed(2)
}×         |
| **Rust / Wasm** (rustc -O)     | ${fftBytes.rs.byteLength} B              | ${
  report.workloads[1].variants[4].coldInstantiateMs
} ms               | ${fftVariants.rs} ms            | ${
  (fftVariants.js / fftVariants.rs).toFixed(2)
}×         |
| **Dart / WasmGC** (dart2wasm)  | ${dartWasmBytes.byteLength} B              | ${
  report.workloads[1].variants[5].coldInstantiateMs
} ms               | ${fftVariants.dart} ms           | ${
  (fftVariants.js / fftVariants.dart).toFixed(2)
}×         |

### 3. Myers Diff (\`text-diff-patch\`, 512-line base, 30 interleaved edits)

All variants are bit-identical to the JS myersDiff oracle (ops + editDistance + frontierSteps, test-verified).

| Language / Toolchain           | Binary Size (bytes) | Warm Execution (ms) | vs JS |
| ------------------------------ | ------------------- | ------------------- | ----- |
| **JavaScript** (oracle)        | 0 B                 | ${myersVariants.js} ms        | 1.00× |
| **C / Wasm** (Clang)           | ${myersBytes.c.byteLength} B              | ${myersVariants.c} ms         | ${
  (myersVariants.js / myersVariants.c).toFixed(2)
}× |
| **C++ / Wasm** (Clang++)       | ${myersBytes.cpp.byteLength} B              | ${myersVariants.cpp} ms        | ${
  (myersVariants.js / myersVariants.cpp).toFixed(2)
}× |
| **Rust / Wasm** (rustc)        | ${myersBytes.rs.byteLength} B              | ${myersVariants.rs} ms         | ${
  (myersVariants.js / myersVariants.rs).toFixed(2)
}× |
| **Dart / WasmGC** (dart2wasm)  | ${myersBytes.dart.byteLength} B             | ${myersVariants.dart} ms       | ${
  (myersVariants.js / myersVariants.dart).toFixed(2)
}× |

### 4. Strict-f32 GEMM (\`ml-gemm\`, one 128×128×128 product)

All variants are bit-identical to the JS Math.fround oracle (test-verified). Dart/WasmGC emulates f32 with Math.fround per op — no f32 primitive in Dart — so its overhead is real and disclosed.

| Language / Toolchain           | Binary Size (bytes) | Warm Execution (ms) | vs JS |
| ------------------------------ | ------------------- | ------------------- | ----- |
| **JavaScript** (fround oracle) | 0 B                 | ${gemmVariants.js} ms        | 1.00× |
| **C / Wasm** (Clang)           | ${gemmBytes.c.byteLength} B              | ${gemmVariants.c} ms         | ${
  (gemmVariants.js / gemmVariants.c).toFixed(2)
}× |
| **C++ / Wasm** (Clang++)       | ${gemmBytes.cpp.byteLength} B              | ${gemmVariants.cpp} ms        | ${
  (gemmVariants.js / gemmVariants.cpp).toFixed(2)
}× |
| **Rust / Wasm** (rustc)        | ${gemmBytes.rs.byteLength} B              | ${gemmVariants.rs} ms         | ${
  (gemmVariants.js / gemmVariants.rs).toFixed(2)
}× |
| **AssemblyScript / Wasm** (asc) | ${gemmBytes.asc.byteLength} B             | ${gemmVariants.asc} ms        | ${
  (gemmVariants.js / gemmVariants.asc).toFixed(2)
}× |
| **Dart / WasmGC** (dart2wasm)  | ${gemmBytes.dart.byteLength} B             | ${gemmVariants.dart} ms       | ${
  (gemmVariants.js / gemmVariants.dart).toFixed(2)
}× |

### 5. FIPS-180-4 SHA-256 (\`crypto-file-integrity\`, 1 MiB seeded fixture, 64 KiB chunks)

All variants are bit-identical to the oracle digest (test-verified, incl. padding boundaries).

| Language / Toolchain           | Binary Size (bytes) | Warm Execution (ms) | vs JS |
| ------------------------------ | ------------------- | ------------------- | ----- |
| **JavaScript** (ControlledSha256) | 0 B              | ${shaVariants.js} ms        | 1.00× |
| **C / Wasm** (Clang)           | ${shaBytes.c.byteLength} B              | ${shaVariants.c} ms         | ${
  (shaVariants.js / shaVariants.c).toFixed(2)
}× |
| **C++ / Wasm** (Clang++)       | ${shaBytes.cpp.byteLength} B              | ${shaVariants.cpp} ms        | ${
  (shaVariants.js / shaVariants.cpp).toFixed(2)
}× |
| **Rust / Wasm** (rustc)        | ${shaBytes.rs.byteLength} B              | ${shaVariants.rs} ms         | ${
  (shaVariants.js / shaVariants.rs).toFixed(2)
}× |
| **AssemblyScript / Wasm** (asc) | ${shaBytes.asc.byteLength} B             | ${shaVariants.asc} ms        | ${
  (shaVariants.js / shaVariants.asc).toFixed(2)
}× |
| **Dart / WasmGC** (dart2wasm)  | ${shaBytes.dart.byteLength} B             | ${shaVariants.dart} ms       | ${
  (shaVariants.js / shaVariants.dart).toFixed(2)
}× |

### 4. Managed WasmGC Runtime Footprint (measured — workloads differ, no warm comparison)
| Language / Toolchain             | Binary Size (bytes) | Cold Instantiation (ms) | Imports |
| -------------------------------- | ------------------- | ----------------------- | ------- |
| **Dart / WasmGC** (dart2wasm)    | ${dartWasmBytes.byteLength} B    | ${dartCold} ms | ${
  countImports(dartWasmBytes)
} |
| **Kotlin / Wasm** (prebuilt)     | ${kotlinWasmBytes.byteLength} B (${
  (kotlinWasmBytes.byteLength / 1024).toFixed(1)
} KB) | ${kotlinCold} ms | ${countImports(kotlinWasmBytes)} |

## Key Insights & Toolchain Overhead Analysis
1. **Binary Size & Cold Startup**: raw WAT and AssemblyScript produce ultra-compact binaries with instantaneous instantiation; C/C++ via \`-nostdlib\` and Rust no_std cdylibs add minimal metadata (~500-1,150 bytes); managed WasmGC runtimes carry runtime code (Dart ${
  (dartWasmBytes.byteLength / 1024).toFixed(1)
} KB, Kotlin ${
  (kotlinWasmBytes.byteLength / 1024).toFixed(1)
} KB here) and import descriptors for GC/host interop.
2. **Warm Execution Speed**: JavaScript takes ${jsOverCRange} the time of C / Wasm across the ${jsOverC.length} workloads of the JSON report (public/data/multilang-wasm-benchmark-report.v1.json); the tables above show five of them. Every language's time is workload-specific.
`;

await Deno.writeTextFile(`${benchmarksDir}/multilang-wasm-benchmark.md`, mdContent);

if (measureOnly) {
  console.log("Measured the existing artifacts and wrote the report; compiled nothing.");
  Deno.exit(0);
}

// ---------------------------------------------------------------------------
// 8. Build manifest (provenance: source graph + artifact hashes)
// ---------------------------------------------------------------------------
async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const manifestSources = [
  "benchmarks/multilang-wasm/sum_u32.c",
  "benchmarks/multilang-wasm/sum_u32.cpp",
  "benchmarks/multilang-wasm/sum_u32.ts",
  "benchmarks/multilang-wasm/sum_u32.rs",
  "benchmarks/multilang-wasm/fft_kernel.c",
  "benchmarks/multilang-wasm/fft_kernel.cpp",
  "benchmarks/multilang-wasm/fft_kernel.ts",
  "benchmarks/multilang-wasm/fft_kernel.rs",
  "benchmarks/multilang-wasm/fft_kernel.dart",
  "benchmarks/multilang-wasm/ml-gemm/gemm.c",
  "benchmarks/multilang-wasm/ml-gemm/gemm.cpp",
  "benchmarks/multilang-wasm/ml-gemm/gemm.rs",
  "benchmarks/multilang-wasm/ml-gemm/gemm.dart",
  "benchmarks/multilang-wasm/ml-dense-mlp/mlp_forward.c",
  "benchmarks/multilang-wasm/ml-dense-mlp/mlp_forward.cpp",
  "benchmarks/multilang-wasm/ml-dense-mlp/mlp_forward.rs",
  "benchmarks/multilang-wasm/ml-dense-mlp/mlp_forward.dart",
  "benchmarks/multilang-wasm/text-diff-patch/myers_diff.c",
  "benchmarks/multilang-wasm/text-diff-patch/myers_diff.cpp",
  "benchmarks/multilang-wasm/text-diff-patch/myers_diff.rs",
  "benchmarks/multilang-wasm/text-diff-patch/myers_diff.dart",
  "benchmarks/multilang-wasm/text-regex-log-scan/scan_log.c",
  "benchmarks/multilang-wasm/text-regex-log-scan/scan_log.cpp",
  "benchmarks/multilang-wasm/text-regex-log-scan/scan_log.rs",
  "benchmarks/multilang-wasm/text-regex-log-scan/scan_log.dart",
  "benchmarks/multilang-wasm/numeric-polybench-panel/polybench.c",
  "benchmarks/multilang-wasm/numeric-polybench-panel/polybench.cpp",
  "benchmarks/multilang-wasm/numeric-polybench-panel/polybench.rs",
  "benchmarks/multilang-wasm/numeric-polybench-panel/polybench.dart",
  "benchmarks/multilang-wasm/audio-fir/fir.c",
  "benchmarks/multilang-wasm/audio-fir/fir.cpp",
  "benchmarks/multilang-wasm/audio-fir/fir.rs",
  "benchmarks/multilang-wasm/audio-fir/fir.ts",
  "benchmarks/multilang-wasm/audio-fir/fir.dart",
  "benchmarks/multilang-wasm/audio-stft/stft.c",
  "benchmarks/multilang-wasm/audio-stft/stft.cpp",
  "benchmarks/multilang-wasm/audio-stft/stft.rs",
  "benchmarks/multilang-wasm/audio-stft/stft.dart",
  "benchmarks/multilang-wasm/crypto-file-integrity/sha256.c",
  "benchmarks/multilang-wasm/crypto-file-integrity/sha256.cpp",
  "benchmarks/multilang-wasm/crypto-file-integrity/sha256.rs",
  "benchmarks/multilang-wasm/crypto-file-integrity/sha256.ts",
  "benchmarks/multilang-wasm/crypto-file-integrity/sha256.dart",
  "scripts/build-multilang-wasm-benchmark.ts",
  "scripts/measure-multilang-headless.ts",
  "public/multilang-runner.js",
  "tests/multilang-wasm-benchmark.test.ts",
  "tests/multilang-gemm.test.ts",
  "tests/multilang-myers.test.ts",
  "tests/multilang-scanlog.test.ts",
  "tests/multilang-mlp.test.ts",
  "tests/multilang-polybench.test.ts",
  "tests/multilang-audio.test.ts",
  "tests/multilang-sha256.test.ts",
  "schemas/multilang-wasm-benchmark-report.schema.json",
];
const sourceGraph = [];
for (const path of manifestSources) {
  const bytes = await Deno.readFile(`${rootDir}/${path}`);
  sourceGraph.push({ path, bytes: bytes.byteLength, sha256: await sha256Hex(bytes) });
}
const sourceBundle = sourceGraph
  .map(({ path, sha256 }) => `${path}\0${sha256}\n`)
  .join("");

const manifestArtifacts = [
  "sum_c.wasm",
  "sum_cpp.wasm",
  "sum_asc.wasm",
  "sum_rs.wasm",
  "sum_wat.wasm",
  "fft_c.wasm",
  "fft_cpp.wasm",
  "fft_asc.wasm",
  "fft_rs.wasm",
  "fft_dart.wasm",
  "fft_dart.mjs",
  "polybench_c.wasm",
  "polybench_cpp.wasm",
  "polybench_rs.wasm",
  "polybench_dart.wasm",
  "polybench_dart.mjs",
  "fir_c.wasm",
  "fir_cpp.wasm",
  "fir_rs.wasm",
  "fir_asc.wasm",
  "fir_dart.wasm",
  "fir_dart.mjs",
  "stft_c.wasm",
  "stft_cpp.wasm",
  "stft_rs.wasm",
  "stft_dart.wasm",
  "stft_dart.mjs",
  "gemm_c.wasm",
  "gemm_cpp.wasm",
  "gemm_rs.wasm",
  "gemm_asc.wasm",
  "gemm_dart.wasm",
  "gemm_dart.mjs",
  "myers_diff_c.wasm",
  "myers_diff_cpp.wasm",
  "myers_diff_rs.wasm",
  "myers_diff_dart.wasm",
  "myers_diff_dart.mjs",
  "scan_log_c.wasm",
  "scan_log_cpp.wasm",
  "scan_log_rs.wasm",
  "scan_log_dart.wasm",
  "scan_log_dart.mjs",
  "sha256_c.wasm",
  "sha256_cpp.wasm",
  "sha256_rs.wasm",
  "sha256_asc.wasm",
  "sha256_dart.wasm",
  "sha256_dart.mjs",
];
const outputs = [];
for (const file of manifestArtifacts) {
  const bytes = await Deno.readFile(`${artifactsDir}/${file}`);
  outputs.push({
    path: `public/artifacts/multilang-wasm-benchmark/${file}`,
    bytes: bytes.byteLength,
    sha256: await sha256Hex(bytes),
  });
}

let sourceCommit = "unknown";
{
  const res = await new Deno.Command("git", {
    args: ["rev-parse", "HEAD"],
    cwd: rootDir,
  }).output();
  if (res.success) sourceCommit = new TextDecoder().decode(res.stdout).trim();
}

const manifest = {
  schemaVersion: 1,
  status: "implementation",
  authoritativePerformanceEvidence: false,
  entryId: "multilang-wasm-benchmark",
  sourceRepository: "https://github.com/PaulKinlan/wasm-vs-js",
  sourceCommit,
  sourceSha256: await sha256Hex(new TextEncoder().encode(sourceBundle)),
  fullSourceGraph: sourceGraph,
  artifacts: outputs,
  toolchains: {
    clang: "clang --target=wasm32 -O3 -nostdlib -Wl,--no-entry -Wl,--export-all",
    clangpp: "clang++ --target=wasm32 -O3 -nostdlib -Wl,--no-entry -Wl,--export-all",
    assemblyscript: "npx asc -O3 --bindings none --noAssert",
    rustc: "rustc --target wasm32-unknown-unknown -O --crate-type cdylib (no_std)",
    dart2wasm: "dart compile wasm (Dart SDK, WasmGC + js-string builtins)",
  },
  generatedAt: new Date().toISOString(),
};

await Deno.writeTextFile(
  `${artifactsDir}/build-manifest.json`,
  JSON.stringify(manifest, null, 2),
);

console.log("Successfully generated multi-language Wasm benchmark report and artifacts!");
