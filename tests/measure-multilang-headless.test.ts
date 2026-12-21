// scripts/measure-multilang-headless.ts runs the page's runner outside a
// browser, so that a recorded number comes from the code that produces the
// number on the page. These tests hold what a caller of it relies on: the rows
// are the listed engines of the named kernel, they describe the modules that
// were timed, and a request it cannot serve fails instead of returning less.
//
// Nothing here asserts a duration, only that one was measured.

import { assert, assertEquals, assertRejects } from "./assert.ts";
import { measureKernel } from "../scripts/measure-multilang-headless.ts";

const ROOT = decodeURIComponent(new URL("../", import.meta.url).pathname);
const SCRIPT = `${ROOT}scripts/measure-multilang-headless.ts`;

Deno.test("measureKernel times the listed engines of one kernel with the page runner", async () => {
  const measured = await measureKernel({
    manifest: "sum-u32",
    kernel: "sum",
    engines: ["js", "c"],
    samples: 2,
  });
  assertEquals(measured.workloadId, "multilang-wasm");
  assertEquals(measured.kernel, "sum");
  assertEquals(Object.keys(measured.engines), ["js", "c"]);
  const { js, c } = measured.engines;

  // The runner checked the two against each other and against this value.
  assertEquals(js.outputDigest, "0x1fb74f20");
  assertEquals(c.outputDigest, "0x1fb74f20");

  assertEquals(js.wasmBytes, 0);
  const module = await Deno.stat(`${ROOT}public/artifacts/multilang-wasm-benchmark/sum_c.wasm`);
  assertEquals(c.wasmBytes, module.size);

  assertEquals(js.memoryPages, null);
  // The input is 1,000,000 u32 values: 4 MB, which is more than 61 pages.
  assert(c.memoryPages !== null && c.memoryPages >= 62, `c has ${c.memoryPages} pages`);

  for (const [key, engine] of Object.entries(measured.engines)) {
    assert(Number.isFinite(engine.medianMs) && engine.medianMs > 0, `${key} has no median`);
    assert(engine.minMs <= engine.medianMs && engine.medianMs <= engine.maxMs, `${key} order`);
    assert(engine.warmupRuns >= 3, `${key} warmed up ${engine.warmupRuns} times`);
    assert(engine.callsPerSample >= 1, `${key} calls per sample`);
  }
});

Deno.test("measureKernel fails for an engine the manifest does not have", async () => {
  await assertRejects(
    () =>
      measureKernel({ manifest: "sum-u32", kernel: "sum", engines: ["js", "nope"], samples: 1 }),
    "manifest has no engine nope",
  );
});

Deno.test("measureKernel rejects an empty engine list and a sample count below one", async () => {
  await assertRejects(
    () => measureKernel({ manifest: "sum-u32", kernel: "sum", engines: [], samples: 1 }),
    "names no engine",
  );
  await assertRejects(
    () => measureKernel({ manifest: "sum-u32", kernel: "sum", engines: null, samples: 0 }),
    "positive integer",
  );
});

Deno.test("the command line rejects a flag it does not know", async () => {
  const result = await new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--no-lock",
      "--allow-all",
      SCRIPT,
      "--manifest",
      "sum-u32",
      "--kernel",
      "sum",
      "--engine",
      "js",
    ],
    stdout: "piped",
    stderr: "piped",
  }).output();
  assertEquals(result.code, 2);
  assert(new TextDecoder().decode(result.stderr).includes("unexpected argument --engine"));
});
