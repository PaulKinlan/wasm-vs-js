import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "..");

function loadWasmBytes(relPath: string): Uint8Array {
  return new Uint8Array(fs.readFileSync(path.join(ROOT, relPath)));
}

function fnv1a32(bytes: Uint8Array): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h = Math.imul((h ^ bytes[i]) >>> 0, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

describe("Real WASM vs JavaScript parity suite (Node 25 linear, SIMD128, and WasmGC)", () => {
  it("matches sum-u32 across JS, WAT, C, C++, Rust, and AssemblyScript", () => {
    const n = 4096;
    const data = new Uint32Array(n);
    let expected = 0;
    for (let i = 0; i < n; i++) {
      data[i] = ((i * 2654435761) ^ 0x5a5a5a5a) >>> 0;
      expected = (expected + data[i]) >>> 0;
    }

    const base = "public/artifacts/multilang-wasm-benchmark";
    for (const file of [
      "sum_u32_wat.wasm",
      "sum_u32_c.wasm",
      "sum_u32_cpp.wasm",
      "sum_u32_rs.wasm",
      "sum_u32_asc.wasm",
    ]) {
      const full = path.join(ROOT, base, file);
      if (!fs.existsSync(full)) continue;
      const inst = new WebAssembly.Instance(new WebAssembly.Module(fs.readFileSync(full)), {
        env: { abort: () => { throw new Error("abort"); } },
      });
      const mem = inst.exports.memory as WebAssembly.Memory;
      const off = 4096;
      new Uint32Array(mem.buffer, off, n).set(data);
      const sumFn = (inst.exports.sum_u32 ?? inst.exports.sum) as (p: number, l: number) => number;
      expect(sumFn(off, n) >>> 0, file).toBe(expected);
    }
  });

  it("matches ml-gemm JS vs Wasm against pinned reference.f64 and bounds.f32", async () => {
    const gemm = await import(pathToFileURL(path.join(ROOT, "benchmarks/v2/ml-gemm/workload.js")).href);
    const wasmBytes = loadWasmBytes("artifacts/v2/ml-gemm/ml-gemm.wasm");
    const refBuf = fs.readFileSync(path.join(ROOT, "artifacts/v2/ml-gemm/reference.f64"));
    const bndBuf = fs.readFileSync(path.join(ROOT, "artifacts/v2/ml-gemm/bounds.f32"));
    const reference = new Float64Array(refBuf.buffer, refBuf.byteOffset, refBuf.byteLength / 8);
    const bounds = new Float32Array(bndBuf.buffer, bndBuf.byteOffset, bndBuf.byteLength / 4);

    const BATCH = 4, M = 512, N = 512, K = 512;
    const { a, b, c0 } = gemm.generateInput();

    // Run 1 batch slice in JS and all 4 in Wasm to verify bit-identical agreement + bounds fast!
    const jsC0 = new Float32Array(M * N);
    gemm.gemmMatrixF32(a, b, c0, jsC0, M, N, K, 0, 0, 0, 0);

    const inst = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {});
    const exp = inst.exports as Record<string, any>;
    const GEMM_A_OFF = 0;
    const GEMM_B_OFF = BATCH * M * K * 4;
    const GEMM_C_OFF = GEMM_B_OFF + BATCH * K * N * 4;
    const heap = new Float32Array(exp.memory.buffer);
    heap.set(a, GEMM_A_OFF / 4);
    heap.set(b, GEMM_B_OFF / 4);
    heap.set(c0, GEMM_C_OFF / 4);
    for (let t = 0; t < BATCH; t++) {
      exp.gemm_f32(
        GEMM_A_OFF + t * M * K * 4,
        GEMM_B_OFF + t * K * N * 4,
        GEMM_C_OFF + t * M * N * 4,
        M,
        N,
        K,
      );
    }
    const wasmC = new Float32Array(heap.subarray(GEMM_C_OFF / 4, GEMM_C_OFF / 4 + BATCH * M * N));

    // Bit-identical on batch 0 and within pinned bounds across all 4 batches.
    for (let i = 0; i < M * N; i++) {
      expect(wasmC[i]).toBe(jsC0[i]);
    }
    let violations = 0;
    for (let i = 0; i < wasmC.length; i++) {
      if (Math.abs(wasmC[i] - reference[i]) > bounds[i]) violations++;
    }
    expect(violations).toBe(0);
  });

  it("matches ml-dense-mlp 9-layer JS vs Wasm bit-identically and within pinned bounds", async () => {
    const mlp = await import(
      pathToFileURL(path.join(ROOT, "benchmarks/v2/ml-dense-mlp/workload.js")).href,
    );
    const wasmBytes = loadWasmBytes("artifacts/v2/ml-dense-mlp/ml-dense-mlp.wasm");
    const refBuf = fs.readFileSync(path.join(ROOT, "artifacts/v2/ml-dense-mlp/reference.f64"));
    const bndBuf = fs.readFileSync(path.join(ROOT, "artifacts/v2/ml-dense-mlp/bounds.f32"));
    const reference = new Float64Array(refBuf.buffer, refBuf.byteOffset, refBuf.byteLength / 8);
    const bounds = new Float32Array(bndBuf.buffer, bndBuf.byteOffset, bndBuf.byteLength / 4);

    const MLP_BATCH = 32, WIDTH = 512, LAYERS = 9;
    const LAYER_LEN = MLP_BATCH * WIDTH;
    const { x, w, bias } = mlp.generateInput();

    const jsLayers: Float32Array[] = [];
    const scratchA = new Float32Array(LAYER_LEN);
    const scratchB = new Float32Array(LAYER_LEN);
    const jsY = new Float32Array(LAYER_LEN);
    let jsIn = x;
    for (let layer = 0; layer < LAYERS; layer++) {
      const out = layer === LAYERS - 1 ? jsY : layer % 2 === 0 ? scratchA : scratchB;
      mlp.linearLayerF32(
        jsIn,
        w.subarray(layer * WIDTH * WIDTH, (layer + 1) * WIDTH * WIDTH),
        bias.subarray(layer * WIDTH, (layer + 1) * WIDTH),
        out,
        MLP_BATCH,
        WIDTH,
      );
      if (layer < LAYERS - 1) mlp.geluInPlace(out);
      jsLayers.push(new Float32Array(out));
      jsIn = out;
    }

    const inst = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {});
    const exp = inst.exports as Record<string, any>;
    const MLP_X_OFF = 0;
    const MLP_W_OFF = LAYER_LEN * 4;
    const MLP_BIAS_OFF = MLP_W_OFF + LAYERS * WIDTH * WIDTH * 4;
    const MLP_SCRATCH_A_OFF = MLP_BIAS_OFF + LAYERS * WIDTH * 4;
    const MLP_SCRATCH_B_OFF = MLP_SCRATCH_A_OFF + LAYER_LEN * 4;
    const MLP_Y_OFF = MLP_SCRATCH_B_OFF + LAYER_LEN * 4;
    const heap = new Float32Array(exp.memory.buffer);
    heap.set(x, MLP_X_OFF / 4);
    heap.set(w, MLP_W_OFF / 4);
    heap.set(bias, MLP_BIAS_OFF / 4);

    let inOff = MLP_X_OFF;
    let violations = 0;
    for (let layer = 0; layer < LAYERS; layer++) {
      const outOff = layer === LAYERS - 1
        ? MLP_Y_OFF
        : layer % 2 === 0
        ? MLP_SCRATCH_A_OFF
        : MLP_SCRATCH_B_OFF;
      exp.linear_f32(
        inOff,
        MLP_W_OFF + layer * WIDTH * WIDTH * 4,
        MLP_BIAS_OFF + layer * WIDTH * 4,
        outOff,
        MLP_BATCH,
        WIDTH,
      );
      if (layer < LAYERS - 1) exp.gelu_f32(outOff, LAYER_LEN);
      const wasmOut = heap.subarray(outOff / 4, outOff / 4 + LAYER_LEN);
      for (let i = 0; i < LAYER_LEN; i++) {
        expect(wasmOut[i]).toBe(jsLayers[layer][i]);
        if (Math.abs(wasmOut[i] - reference[layer * LAYER_LEN + i]) > bounds[layer * LAYER_LEN + i]) {
          violations++;
        }
      }
      inOff = outOff;
    }
    expect(violations).toBe(0);
  });

  it("matches serialization-protobuf-gateway JS vs Wasm byte-for-byte", async () => {
    const pb = await import(
      pathToFileURL(path.join(ROOT, "benchmarks/base/serialization-protobuf-gateway/workload.js")).href,
    );
    const fixture = pb.generateFixture();
    const wasmBytes = loadWasmBytes(
      "public/artifacts/serialization-protobuf-gateway/serialization-protobuf-gateway.wasm",
    );
    const js = pb.runJavaScript(fixture);
    const wasm = await pb.runWasm(fixture, wasmBytes);
    expect(wasm.text).toBe(js.text);
    const expectedManifest = JSON.parse(
      fs.readFileSync(
        path.join(ROOT, "public/artifacts/serialization-protobuf-gateway/output-manifest.json"),
        "utf8",
      ),
    );
    const digest = crypto.createHash("sha256").update(wasm.bytes).digest("hex");
    expect(digest).toBe(expectedManifest.sha256);
  });

  it("verifies cad.mesh-repair.v1 output_ptr() word-for-word across WAT, C, C++, and Rust", async () => {
    const cad = await import(
      pathToFileURL(path.join(ROOT, "benchmarks/base/cad-mesh-repair/engine.js")).href,
    );
    const fixture = loadWasmBytes("public/artifacts/cad-mesh-repair-v1/dirty-grid.stl");
    const jsRes = cad.repairMeshJavaScript(fixture);
    const expectedWords = new Int32Array(
      jsRes.bytes.buffer,
      jsRes.bytes.byteOffset,
      jsRes.bytes.byteLength / 4,
    );

    const base = "public/artifacts/multilang-wasm-benchmark";
    for (const lang of ["wat", "c", "cpp", "rs"]) {
      const wasmBytes = loadWasmBytes(path.join(base, `mesh_repair_${lang}.wasm`));
      const inst = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {});
      const exp = inst.exports as Record<string, any>;
      const inPtr = Number(exp.input_ptr());
      new Uint8Array(exp.memory.buffer, inPtr, fixture.length).set(fixture);
      const ret = Number(exp.run(fixture.length));
      expect(ret, lang).toBe(expectedWords.byteLength);
      const outPtr = Number(exp.output_ptr());
      const actualWords = new Int32Array(exp.memory.buffer, outPtr, expectedWords.length);
      expect(Array.from(actualWords), lang).toEqual(Array.from(expectedWords));
    }
  });

  it("matches ml.keyword-spotting.v1 300-hop C Wasm kernel against exact triple FNV oracle", () => {
    const pcm = loadWasmBytes("public/artifacts/base-ml-keyword-spotting/fixture.pcm16le");
    const wasmBytes = loadWasmBytes("public/artifacts/multilang-wasm-benchmark/kws_kernel_c.wasm");
    const inst = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {});
    const exp = inst.exports as Record<string, any>;
    new Uint8Array(exp.memory.buffer).set(pcm.subarray(0, 193280), 1048576);
    expect(Number(exp.kws_run())).toBe(0);
    const fnvs = new Uint32Array(exp.memory.buffer, 6291456 + 3200, 3);
    expect(fnvs[0]).toBe(0x5d815c70);
    expect(fnvs[1]).toBe(0xee979533);
    expect(fnvs[2]).toBe(0x86652900);
  });

  it("verifies rebuilt O(N log N) table_sort_kernel_{c,cpp} and real-diff vdom_kernel_{c,cpp} oracles", async () => {
    const tsEngine = await import(
      pathToFileURL(path.join(ROOT, "public/benchmarks/dom-table-sort-filter-pagination/engine.js")).href,
    );
    const jsTable = tsEngine.runTableSortFilterJS(tsEngine.generateTableActions());
    expect(jsTable.pageScoreSum).toBe(24888);

    for (const lang of ["c", "cpp"]) {
      const tsInst = new WebAssembly.Instance(
        new WebAssembly.Module(
          loadWasmBytes(`public/artifacts/multilang-wasm-benchmark/table_sort_kernel_${lang}.wasm`),
        ),
        {},
      );
      const sum = Number((tsInst.exports.table_sort_trace as () => number)());
      expect(sum, `table_sort_${lang}`).toBe(jsTable.pageScoreSum);

      const vdInst = new WebAssembly.Instance(
        new WebAssembly.Module(
          loadWasmBytes(`public/artifacts/multilang-wasm-benchmark/vdom_kernel_${lang}.wasm`),
        ),
        {},
      );
      const patches = Number((vdInst.exports.vdom_diff_trace as () => number)());
      const vres = new Uint32Array((vdInst.exports.memory as WebAssembly.Memory).buffer, 16384, 6);
      expect(patches, `vdom_${lang}`).toBe(250);
      expect(vres[1], `vdom_${lang} op1`).toBe(50);
      expect(vres[2], `vdom_${lang} op2`).toBe(100);
      expect(vres[3], `vdom_${lang} op6`).toBe(100);
      expect(vres[4], `vdom_${lang} treeB fnv`).toBe(446016979);
      expect(vres[5], `vdom_${lang} patch fnv`).toBe(2050453920);
    }
  });

  it("matches game.dom-tactics-grid.v1 JS vs game-family.wasm", async () => {
    const game = await import(
      pathToFileURL(path.join(ROOT, "benchmarks/v2/game-family/engine.js")).href,
    );
    const fixtures = await import(
      pathToFileURL(path.join(ROOT, "benchmarks/v2/game-family/fixtures.js")).href,
    );
    const fixture = fixtures.generateFixture("game.dom-tactics-grid.v1");
    const wasmExports = await game.instantiateGameWasm(
      loadWasmBytes("public/artifacts/game-v2-controlled-family/game-family.wasm"),
    );
    const js = game.runGameJavaScript("game.dom-tactics-grid.v1", fixture);
    const wasm = game.runGameWasm("game.dom-tactics-grid.v1", wasmExports, fixture);
    expect(wasm.digest).toBe(js.digest);
    expect(wasm.semanticDigest).toBe(js.semanticDigest);
    expect(wasm.oracle.canonicalDomDigest).toBe(js.oracle.canonicalDomDigest);
  });

  it("executes real Kotlin WasmGC text.gc-document-edit.v1 natively in Node 25 and matches JS byte-for-byte", async () => {
    const workload = await import(
      pathToFileURL(path.join(ROOT, "benchmarks/v1/text-gc-document-edit/workload.js")).href,
    );
    const fixtureText = fs.readFileSync(
      path.join(ROOT, "public/artifacts/text-gc-document-edit/fixture.v1.txt"),
      "utf8",
    );
    const jsRes = workload.executeFixture(fixtureText, "js-controlled");

    const wasmBytes = loadWasmBytes("public/artifacts/text-gc-document-edit/text-gc-document-edit.wasm");
    const { importObject, setWasmExports } = await import(
      pathToFileURL(
        path.join(
          ROOT,
          "public/artifacts/text-gc-document-edit/text-gc-document-edit.import-object.mjs",
        ),
      ).href,
    );
    const wasmModule = new WebAssembly.Module(wasmBytes, {
      builtins: ["js-string"],
      importedStringConstants: "'",
    } as any);
    const wasmInstance = new WebAssembly.Instance(wasmModule, importObject);
    const exports = wasmInstance.exports as Record<string, any>;
    setWasmExports(exports);
    exports._start();
    expect(exports.wasmGcFeatureProof()).toBe("0:array-backed child:1");
    const gcRes = JSON.parse(exports.runDocumentFixture(fixtureText));
    expect(gcRes.canonical).toBe(jsRes.canonical);
    expect(gcRes.counters["final-nodes"]).toBe(jsRes.counters["final-nodes"]);
    expect(fnv1a32(new TextEncoder().encode(gcRes.canonical))).toBe(
      fnv1a32(new TextEncoder().encode(jsRes.canonical)),
    );
  });
});
