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

  it("verifies all 8 newly added multi-language benchmarks bit-identically across JS, C, C++, Rust, and Track B SIMD", async () => {
    const cases: Array<{
      slug: string;
      expectedDigest: string;
      wasmFiles: string[];
    }> = [
      {
        slug: "compression-zstd-roundtrip",
        expectedDigest: "0x5407d0ad",
        wasmFiles: ["zstd_roundtrip_c.wasm", "zstd_roundtrip_cpp.wasm", "zstd_roundtrip_rs.wasm"],
      },
      {
        slug: "ml-quantized-image-inference",
        expectedDigest: "0x41786798",
        wasmFiles: [
          "int8_resnet_infer_c.wasm",
          "int8_resnet_infer_cpp.wasm",
          "int8_resnet_infer_rs.wasm",
          "int8_resnet_infer_c_simd.wasm",
        ],
      },
      {
        slug: "media-image-decode-batch",
        expectedDigest: "0x2a729c6a",
        wasmFiles: [
          "image_decode_batch_c.wasm",
          "image_decode_batch_cpp.wasm",
          "image_decode_batch_rs.wasm",
        ],
      },
      {
        slug: "media-photo-thumbnail",
        expectedDigest: "0xcf0952d1",
        wasmFiles: [
          "photo_thumbnail_c.wasm",
          "photo_thumbnail_cpp.wasm",
          "photo_thumbnail_rs.wasm",
          "photo_thumbnail_c_simd.wasm",
        ],
      },
      {
        slug: "text-unicode-editor",
        expectedDigest: "unicode:70437:63279:51988:64410:1508:0xf63237de",
        wasmFiles: ["unicode_editor_c.wasm", "unicode_editor_cpp.wasm", "unicode_editor_rs.wasm"],
      },
      {
        slug: "server-wasi-request-handler",
        expectedDigest: "wasi-req:2000:1108:208:684:11644885:0x919b1f4d",
        wasmFiles: [
          "request_handler_c.wasm",
          "request_handler_cpp.wasm",
          "request_handler_rs.wasm",
        ],
      },
      {
        slug: "tooling-minify-format",
        expectedDigest: "0x30152841",
        wasmFiles: ["minify_source_c.wasm", "minify_source_cpp.wasm", "minify_source_rs.wasm"],
      },
      {
        slug: "tooling-typescript-rebuild",
        expectedDigest: "0x09e2b833",
        wasmFiles: ["ts_rebuild_c.wasm", "ts_rebuild_cpp.wasm", "ts_rebuild_rs.wasm"],
      },
    ];

    for (const tc of cases) {
      const mod = await import(
        pathToFileURL(path.join(ROOT, `public/benchmarks/${tc.slug}/engine.js`)).href,
      );
      const fixture = mod.generateFixture();
      const js1 = mod.runJs(fixture);
      const js2 = mod.runJs(fixture);
      expect(js1.digest, `${tc.slug} JS iter1`).toBe(tc.expectedDigest);
      expect(js2.digest, `${tc.slug} JS iter2`).toBe(tc.expectedDigest);

      for (const file of tc.wasmFiles) {
        const bytes = loadWasmBytes(`public/artifacts/multilang-wasm-benchmark/${file}`);
        expect(WebAssembly.validate(bytes), `${tc.slug}/${file} validate`).toBe(true);
        const inst = await mod.instantiateWasm(bytes);
        const w1 = mod.runWasm(fixture, inst);
        const w2 = mod.runWasm(fixture, inst);
        expect(w1.digest, `${tc.slug}/${file} iter1`).toBe(tc.expectedDigest);
        expect(w2.digest, `${tc.slug}/${file} iter2`).toBe(tc.expectedDigest);
      }
    }
  });

  it("validates every Track B linear .wasm binary across all 53 manifests and matches Track A exports", () => {
    const manifestDir = path.join(ROOT, "public/benchmarks/multilang-wasm");
    const files = fs.readdirSync(manifestDir).filter((f) => f.endsWith(".manifest.json")).sort();
    let validatedCount = 0;
    for (const file of files) {
      const m = JSON.parse(fs.readFileSync(path.join(manifestDir, file), "utf8"));
      const base = (m.artifactsBase || "/artifacts/multilang-wasm-benchmark").replace(/^\//, "");
      const trackAByKey = new Map<string, any>();
      for (const eng of m.engines || []) {
        if ((eng.track ?? "A") !== "B") trackAByKey.set(eng.key, eng);
      }
      for (const eng of m.engines || []) {
        if (eng.track !== "B" || eng.kind !== "linear") continue;
        const baseEng = trackAByKey.get(eng.baseline);
        expect(baseEng, `${file}/${eng.key} baseline ${eng.baseline}`).toBeTruthy();
        const kernels = eng.kernels || m.kernels || [];
        for (const k of kernels) {
          const wasmName = eng.files?.[k] ?? `${k}_${eng.lang}.wasm`;
          const rel = `public/${base}/${wasmName}`;
          const bytes = loadWasmBytes(rel);
          expect(WebAssembly.validate(bytes), `${file}/${eng.key}/${k} validate`).toBe(true);
          const inst = new WebAssembly.Instance(new WebAssembly.Module(bytes), {
            env: { abort: () => { throw new Error("abort"); } },
          });
          expect(inst.exports.memory, `${file}/${eng.key}/${k} memory`).toBeInstanceOf(
            WebAssembly.Memory,
          );
          validatedCount++;
        }
      }
    }
    expect(validatedCount).toBeGreaterThanOrEqual(55);
  });

  it("matches Track B SIMD128 / optimized Wasm outputs bit-identically against Track A baselines across Shards A, B, and C", () => {
    const base = "public/artifacts/multilang-wasm-benchmark";
    const instantiate = (name: string) =>
      new WebAssembly.Instance(new WebAssembly.Module(loadWasmBytes(`${base}/${name}`)), {});

    // Shard A: sum-u32 (c-simd, rs-simd)
    {
      const n = 4096;
      const data = new Uint32Array(n);
      let expected = 0;
      for (let i = 0; i < n; i++) {
        data[i] = ((i * 2654435761) ^ 0x5a5a5a5a) >>> 0;
        expected = (expected + data[i]) >>> 0;
      }
      for (const f of ["sum_c_simd.wasm", "sum_rs_simd.wasm"]) {
        const inst = instantiate(f);
        const mem = inst.exports.memory as WebAssembly.Memory;
        new Uint32Array(mem.buffer, 1024, n).set(data);
        expect((inst.exports.sum_u32 as (p: number, l: number) => number)(1024, n) >>> 0, f).toBe(
          expected,
        );
      }
    }

    // Shard A: audio-fir (c-simd, cpp-simd, rs-simd) vs Track A c
    {
      const N = 2048, T = 256, OUT = N + T - 1;
      const sig = new Float32Array(N);
      const taps = new Float32Array(T);
      for (let i = 0; i < N; i++) sig[i] = Math.fround(Math.sin(i * 0.03));
      for (let i = 0; i < T; i++) taps[i] = Math.fround(Math.cos(i * 0.07) * 0.01);
      const runFir = (f: string) => {
        const inst = instantiate(f);
        const mem = inst.exports.memory as WebAssembly.Memory;
        const inOff = 0, tapsOff = N * 4, outOff = tapsOff + T * 4;
        new Float32Array(mem.buffer, inOff, N).set(sig);
        new Float32Array(mem.buffer, tapsOff, T).set(taps);
        (inst.exports.fir as Function)(inOff, tapsOff, outOff, N, T);
        return fnv1a32(new Uint8Array(mem.buffer, outOff, OUT * 4));
      };
      const expected = runFir("fir_c.wasm");
      for (const f of ["fir_c_simd.wasm", "fir_cpp_simd.wasm", "fir_rs_simd.wasm"]) {
        expect(runFir(f), f).toBe(expected);
      }
    }

    // Shard A: audio-fft (c-simd, rs-simd) vs Track A c
    {
      const LEN = 512;
      const real = new Float32Array(LEN);
      const imag = new Float32Array(LEN);
      for (let i = 0; i < LEN; i++) {
        real[i] = Math.fround(Math.sin(i * 0.1));
        imag[i] = Math.fround(Math.cos(i * 0.1));
      }
      const runFft = (f: string) => {
        const inst = instantiate(f);
        const mem = inst.exports.memory as WebAssembly.Memory;
        new Float32Array(mem.buffer, 1024, LEN).set(real);
        new Float32Array(mem.buffer, 1024 + LEN * 4, LEN).set(imag);
        (inst.exports.fft_butterfly as Function)(1024, 1024 + LEN * 4, LEN);
        return fnv1a32(new Uint8Array(mem.buffer, 1024, LEN * 8));
      };
      const expected = runFft("fft_c.wasm");
      for (const f of ["fft_c_simd.wasm", "fft_rs_simd.wasm"]) {
        expect(runFft(f), f).toBe(expected);
      }
    }

    // Shard B: ml-keyword-spotting-v1 (c-simd, rs-simd) against exact triple FNV oracle
    {
      const pcm = loadWasmBytes("public/artifacts/base-ml-keyword-spotting/fixture.pcm16le");
      for (const f of ["kws_kernel_c_simd.wasm", "kws_kernel_rs_simd.wasm"]) {
        const inst = instantiate(f);
        const exp = inst.exports as Record<string, any>;
        new Uint8Array(exp.memory.buffer).set(pcm.subarray(0, 193280), 1048576);
        expect(Number(exp.kws_run()), f).toBe(0);
        const fnvs = new Uint32Array(exp.memory.buffer, 6291456 + 3200, 3);
        expect(fnvs[0], `${f} fnv0`).toBe(0x5d815c70);
        expect(fnvs[1], `${f} fnv1`).toBe(0xee979533);
        expect(fnvs[2], `${f} fnv2`).toBe(0x86652900);
      }
    }

    // Shard B: ml-dense-mlp (c-simd, cpp-simd, rs-simd) vs Track A c
    {
      const B = 8, W = 64, HIDDEN = 2, LAYERS = HIDDEN + 1;
      const x = new Float32Array(B * W);
      const w = new Float32Array(LAYERS * W * W);
      const bias = new Float32Array(LAYERS * W);
      let s = 1234567;
      const next = () => {
        s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
        return Math.fround((s / 4294967296) * 2 - 1);
      };
      for (let i = 0; i < x.length; i++) x[i] = next();
      for (let i = 0; i < w.length; i++) w[i] = Math.fround(next() * 0.0625);
      for (let i = 0; i < bias.length; i++) bias[i] = Math.fround(next() * 0.25);
      const runMlp = (f: string) => {
        const inst = instantiate(f);
        const mem = inst.exports.memory as WebAssembly.Memory;
        const xOff = 0, wOff = B * W * 4, biasOff = wOff + LAYERS * W * W * 4;
        const sAOff = biasOff + LAYERS * W * 4, sBOff = sAOff + B * W * 4, yOff = sBOff + B * W * 4;
        new Float32Array(mem.buffer, xOff, B * W).set(x);
        new Float32Array(mem.buffer, wOff, LAYERS * W * W).set(w);
        new Float32Array(mem.buffer, biasOff, LAYERS * W).set(bias);
        (inst.exports.mlp_forward as Function)(xOff, wOff, biasOff, sAOff, sBOff, yOff, B, W, HIDDEN);
        return fnv1a32(new Uint8Array(mem.buffer, yOff, B * W * 4));
      };
      const expected = runMlp("mlp_forward_c.wasm");
      for (const f of ["mlp_forward_c_simd.wasm", "mlp_forward_cpp_simd.wasm", "mlp_forward_rs_simd.wasm"]) {
        expect(runMlp(f), f).toBe(expected);
      }
    }

    // Shard C: graphics-cpu-path-tracer (c-simd, rs-simd) vs Track A c & frozen oracle 0x509d4baf (16x16x4)
    {
      const renderHash = (f: string, w: number, h: number, spp: number) => {
        const inst = instantiate(f);
        const exp = inst.exports as Record<string, any>;
        expect(Number(exp.render(w, h, spp)), `${f} ${w}x${h}x${spp}`).toBe(0);
        return fnv1a32(new Uint8Array(exp.memory.buffer, Number(exp.framebuffer_ptr()), w * h * 4));
      };
      const expected64 = renderHash("path_tracer_c.wasm", 64, 64, 4);
      for (const f of ["path_tracer_c_simd.wasm", "path_tracer_rs_simd.wasm"]) {
        expect(renderHash(f, 16, 16, 4), `${f} 16x16x4`).toBe(0x509d4baf);
        expect(renderHash(f, 64, 64, 4), `${f} 64x64x4`).toBe(expected64);
      }
    }

    // Shard C: crypto-file-integrity SHA-256 (c-opt, rs-opt) vs Node crypto
    {
      const payload = new Uint8Array(4096);
      for (let i = 0; i < payload.length; i++) payload[i] = (i * 37 + 13) & 0xff;
      const expectedHex = crypto.createHash("sha256").update(payload).digest("hex");
      for (const f of ["sha256_c_opt.wasm", "sha256_rs_opt.wasm"]) {
        const inst = instantiate(f);
        const exp = inst.exports as Record<string, any>;
        exp.sha256_reset();
        const baseOff = Math.ceil((Number(exp.sha256_finish()) + 64) / 65536) * 65536;
        if (exp.memory.buffer.byteLength < baseOff + payload.length) {
          exp.memory.grow(Math.ceil((baseOff + payload.length - exp.memory.buffer.byteLength) / 65536));
        }
        new Uint8Array(exp.memory.buffer, baseOff, payload.length).set(payload);
        exp.sha256_reset();
        exp.sha256_update(baseOff, payload.length);
        const out = new Uint8Array(exp.memory.buffer, Number(exp.sha256_finish()), 32);
        const gotHex = Array.from(out, (b) => b.toString(16).padStart(2, "0")).join("");
        expect(gotHex, f).toBe(expectedHex);
      }
    }
  });

  it("matches 3-way GC architectures on text.gc-document-edit (Go bundled GC, AS incremental GC, Dart -O2 pure WasmGC)", async () => {
    const base = path.join(ROOT, "public/artifacts/multilang-wasm-benchmark");
    const fixtureBytes = new Uint8Array(
      fs.readFileSync(path.join(ROOT, "public/artifacts/text-gc-document-edit/fixture.v1.txt")),
    );
    const expectedCounters = [3334, 3333, 3333, 257, 6922, 6666, 10255, 0x6acfb345];

    // 1. AssemblyScript --runtime incremental (linear memory + bundled TLSF/ITCMS GC)
    {
      const ascGcBytes = fs.readFileSync(path.join(base, "gc_document_kernel_asc_gc.wasm"));
      const inst = new WebAssembly.Instance(new WebAssembly.Module(ascGcBytes), {
        env: { abort: () => { throw new Error("asc-gc abort"); } },
      });
      const mem = inst.exports.memory as WebAssembly.Memory;
      new Uint8Array(mem.buffer, 196608, fixtureBytes.byteLength).set(fixtureBytes);
      const ret = Number((inst.exports.gc_document_edit_trace as Function)(fixtureBytes.byteLength));
      expect(ret).toBe(257);
      const res = Array.from(new Uint32Array(mem.buffer, 524288, 8), (x) => x >>> 0);
      expect(res).toEqual(expectedCounters);
    }

    // 2. Go (GOOS=js GOARCH=wasm, linear memory + bundled Go runtime GC)
    {
      await import(pathToFileURL(path.join(base, "wasm_exec.js")).href);
      const GoCtor = (globalThis as any).Go;
      expect(typeof GoCtor).toBe("function");
      const go = new GoCtor();
      const goBytes = fs.readFileSync(path.join(base, "gc_document_kernel_go.wasm"));
      const mod = await WebAssembly.compile(goBytes);
      const inst = await WebAssembly.instantiate(mod, go.importObject);
      (globalThis as any).goKernels = null;
      const runPromise = go.run(inst);
      const kernels = (globalThis as any).goKernels;
      expect(kernels).toBeTruthy();
      try {
        const out = new Uint32Array(8);
        const ret = Number(kernels.gc_document_edit_trace(fixtureBytes, fixtureBytes.byteLength, out));
        expect(ret).toBe(257);
        expect(Array.from(out, (x) => x >>> 0)).toEqual(expectedCounters);
      } finally {
        kernels.__dispose?.();
        await runPromise;
      }
    }

    // 3. Dart -O2 (pure WasmGC, 0 linear memory, browser host GC)
    {
      const dartBytes = fs.readFileSync(path.join(base, "gc_document_kernel_dart.wasm"));
      const dartMod = new WebAssembly.Module(dartBytes);
      expect(WebAssembly.Module.imports(dartMod).some((i) => i.kind === "memory")).toBe(false);
      expect(WebAssembly.Module.exports(dartMod).some((e) => e.kind === "memory")).toBe(false);
      const glue = await import(pathToFileURL(path.join(base, "gc_document_kernel_dart.mjs")).href);
      const app = await glue.compile(dartBytes);
      const inst = await app.instantiate({});
      (globalThis as any).dartKernels = null;
      inst.invokeMain();
      const kernels = (globalThis as any).dartKernels;
      const out = new Uint32Array(8);
      const ret = Number(kernels.gc_document_edit_trace(fixtureBytes, fixtureBytes.byteLength, out));
      expect(ret).toBe(257);
      expect(Array.from(out, (x) => x >>> 0)).toEqual(expectedCounters);
    }
  });
});
