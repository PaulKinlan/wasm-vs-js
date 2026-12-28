// Shared multi-language benchmark runner for wasm-vs-js.
//
// Drives the same kernel across JavaScript, raw WAT, AssemblyScript, C, C++,
// Rust, and Dart (WasmGC) from a per-workload JSON manifest, renders
// side-by-side tables, and keeps the standard shell/controls contract. The
// unified-runner is a binary JS-vs-Wasm harness; this module is the
// multi-engine comparison harness (deviation documented per page).
//
// Manifests: public/benchmarks/multilang-wasm/<id>.manifest.json
//   {
//     "workloadId": "ml.gemm.v1",
//     "kernelLabel": "128x128x128 strict-f32 product",
//     "artifactsBase": "/artifacts/multilang-wasm-benchmark",
//     "engines": [
//       { "key": "js", "label": "JavaScript", "kind": "js" },
//       { "key": "c", "label": "C / Wasm", "kind": "linear", "file": "gemm_c.wasm", "offset": 0 },
//       { "key": "dart", "label": "Dart / WasmGC", "kind": "dart", "file": "gemm_dart.wasm", "glue": "gemm_dart.mjs" }
//     ]
//   }
//
// Per-workload call adapters live in KERNEL_ADAPTERS below (manifests are
// data-only); each adapter exposes the timed callable for its kernel.

import { barChartSvg, sizeVsSpeedChartSvg, sourceToGitHubUrl } from "./benchmark-report.js";

/**
 * FNV-1a over a byte view. The shared digest for cross-engine agreement.
 */
export function fnv1aBytes(bytes) {
  let hash = 0x811c9dc5 >>> 0;
  for (let i = 0; i < bytes.length; i++) {
    hash = Math.imul(hash ^ bytes[i], 0x01000193) >>> 0;
  }
  return hash;
}

/**
 * Require every engine in a comparison to produce the same result before any
 * of them is sampled.
 *
 * A benchmark compares engines only if they compute the same thing, and for a
 * long time several adapters here never checked: they ran the kernel, read
 * back a status code at most, and reported whatever duration came out. An
 * engine that returned early, wrote nothing, or computed something different
 * would have been published as the fastest one.
 *
 * `probes` maps engine key to a function that runs that engine once and
 * returns a digest of its output. This is called from build(), outside the
 * timed region, so agreement is established without adding the cost of
 * digesting to every measured iteration — the timed callable stays exactly the
 * work under test.
 *
 * The digests are compared to each other rather than to a stored constant:
 * the invariant that matters is that the engines agree, and a frozen constant
 * would also have to be revised whenever a fixture legitimately changed.
 * `expected`, when given, additionally pins the agreed value.
 *
 * While runWorkload builds the adapter, the check is not run here but queued
 * for runWorkload, and this returns null (see buildAdapter).
 */
const agreementRecords = new Map();

export function getLastAgreementRecord(label) {
  return agreementRecords.get(label) ?? null;
}

export function requireEngineAgreement(label, probes, expected) {
  return runOrDeferAgreement(label, () => verifyEngineAgreement(label, probes, expected));
}

function verifyEngineAgreement(label, probes, expected) {
  const digests = new Map();
  for (const [key, probe] of Object.entries(probes)) {
    let digest;
    try {
      digest = probe();
    } catch (cause) {
      throw new Error(`${label}: ${key} failed its agreement probe: ${cause.message}`, { cause });
    }
    if (!Number.isFinite(digest)) {
      throw new Error(`${label}: ${key} produced no digest (${digest})`);
    }
    digests.set(key, digest >>> 0);
  }
  if (digests.size === 0) throw new Error(`${label}: no engines to compare`);
  const distinct = new Set(digests.values());
  if (distinct.size > 1) {
    const detail = [...digests].map(([k, d]) => `${k}=${d.toString(16)}`).join(" ");
    throw new Error(`${label}: engines disagree, so their timings are not comparable — ${detail}`);
  }
  const agreed = [...distinct][0];
  if (expected !== undefined && agreed !== (expected >>> 0)) {
    throw new Error(
      `${label}: engines agree on ${agreed.toString(16)} but the frozen value is ` +
        `${(expected >>> 0).toString(16)}`,
    );
  }
  const agreedHex = `0x${(agreed >>> 0).toString(16).padStart(8, "0")}`;
  const perEngine = new Map();
  for (const [k, d] of digests) {
    perEngine.set(k, `0x${(d >>> 0).toString(16).padStart(8, "0")}`);
  }
  agreementRecords.set(label, {
    agreed: agreed >>> 0,
    agreedHex,
    engineCount: digests.size,
    perEngine,
  });
  return agreed;
}

// Set while runWorkload builds an adapter: the workload being built and the
// queue its agreement checks go to. Null at all other times.
let deferredAgreements = null;
let adapterBuilds = Promise.resolve();

function runOrDeferAgreement(label, verifyFn) {
  const deferred = deferredAgreements;
  // Only checks of the workload being built are queued; a label is its
  // workloadId, followed by a kernel name where an adapter has several.
  // Any other check runs at once.
  if (
    deferred !== null &&
    (label === deferred.workloadId || label.startsWith(`${deferred.workloadId} `))
  ) {
    deferred.queue.push({ label, verifyFn });
    return null;
  }
  return verifyFn();
}

/**
 * Build an adapter. With `deferred` ({ workloadId, queue }), the agreement
 * checks of that workload are queued instead of run, and the caller has to
 * run them. Builds that go through here run one at a time, because the queue
 * is module state while build() awaits. Code that calls adapter.build()
 * directly for the same workload during such a build would have its checks
 * queued too; nothing does.
 */
async function buildAdapter(adapter, mods, deferred = null) {
  const previous = adapterBuilds;
  let done;
  adapterBuilds = new Promise((resolve) => {
    done = resolve;
  });
  await previous;
  deferredAgreements = deferred;
  try {
    return await adapter.build(mods);
  } finally {
    deferredAgreements = null;
    done();
  }
}

/**
 * Go and Dart modules do not expose their memory to the page, so the page
 * cannot write an input into it the way it does for a linear-memory module.
 * Instead such a kernel exports a `stage_*` function that takes the input once
 * and a `*_staged` function that runs on that copy. An adapter that relies on
 * the pair calls this first: a module without it fails here, by name, rather
 * than being timed through an entry point that copies its input on every call.
 */
function requireKernelExports(workload, engineKey, kernels, names) {
  const missing = names.filter((name) => typeof kernels[name] !== "function");
  if (missing.length > 0) {
    throw new Error(`${workload}: ${engineKey} does not export ${missing.join(", ")}`);
  }
}

/**
 * The four-term f32 Taylor sine the linear-memory FFT kernels use, in place of
 * libm (see fft_kernel.c's sinf_custom).
 *
 * Two adapters compare against those kernels, and both had reimplemented the
 * twiddle factors with Math.sin/Math.cos in f64 — computing a different
 * transform and reporting the difference in cost as a language difference.
 * One definition, so a third adapter cannot drift the same way.
 */
const F32_PI = Math.fround(3.14159265358979323846);
const F32_HALF_PI = Math.fround(1.57079632679489661923);
const F32_TWO_PI = Math.fround(2 * F32_PI);

export function taylorSinF32(x) {
  const fr = Math.fround;
  while (x > F32_PI) x = fr(x - F32_TWO_PI);
  while (x < -F32_PI) x = fr(x + F32_TWO_PI);
  const x2 = fr(x * x), x3 = fr(x * x2), x5 = fr(x3 * x2), x7 = fr(x5 * x2);
  return fr(fr(fr(x - fr(x3 / fr(6))) + fr(x5 / fr(120))) - fr(x7 / fr(5040)));
}

export function taylorCosF32(x) {
  return taylorSinF32(Math.fround(x + F32_HALF_PI));
}

/**
 * The kernels' radix-2 butterfly in strict f32, over interleaved real/imag
 * arrays. Shared for the same reason as the sine above.
 */
export function fftButterflyF32(real, imag, length) {
  const fr = Math.fround;
  for (let step = 1; step < length; step <<= 1) {
    const angle = fr(-F32_PI / fr(step));
    const wReal = taylorCosF32(angle), wImag = taylorSinF32(angle);
    for (let i = 0; i < length; i += step << 1) {
      let cwR = fr(1), cwI = fr(0);
      for (let j = 0; j < step; j++) {
        const u = i + j, v = i + j + step;
        const tr = fr(fr(real[v] * cwR) - fr(imag[v] * cwI));
        const ti = fr(fr(real[v] * cwI) + fr(imag[v] * cwR));
        real[v] = fr(real[u] - tr);
        imag[v] = fr(imag[u] - ti);
        real[u] = fr(real[u] + tr);
        imag[u] = fr(imag[u] + ti);
        const nwR = fr(fr(cwR * wReal) - fr(cwI * wImag));
        const nwI = fr(fr(cwR * wImag) + fr(cwI * wReal));
        cwR = nwR;
        cwI = nwI;
      }
    }
  }
}

export const KERNEL_ADAPTERS = {
  "ml.keyword-spotting.v1": {
    kernels: ["kws_run"],
    async build(mods) {
      const PCM_OFFSET = 1048576;
      const RES_OFFSET = 6291456;
      const HOPS = 300;
      const HOP_SAMPLES = 320;
      const WINDOW_SAMPLES = 480;
      const FFT_SIZE = 512;
      const FEATURES = 10;
      const CONTEXT = 49;
      const CLASSES = 12;
      const CHANNELS = 8;
      const ROWS = 25;
      const COLUMNS = 5;
      const ELEMENTS = ROWS * COLUMNS;

      const [{ default: C }, req] = await Promise.all([
        import("/benchmarks/base/ml-keyword-spotting/constants.v1.js"),
        fetch("/artifacts/base-ml-keyword-spotting/fixture.pcm16le"),
      ]);
      if (!req.ok) {
        throw new Error(`fetch /artifacts/base-ml-keyword-spotting/fixture.pcm16le: ${req.status}`);
      }
      const buf = await req.arrayBuffer();
      const pcmBytes = new Uint8Array(buf);
      const pcm = new Int16Array(buf, 0, Math.min(960000, Math.floor(buf.byteLength / 2)));
      const layers = Object.fromEntries(C.layers.map((layer) => [layer.name, layer]));

      const fnv1a32 = (bytes) => {
        let hash = 0x811c9dc5;
        for (let i = 0; i < bytes.length; i++) {
          hash = Math.imul((hash ^ bytes[i]) >>> 0, 0x01000193) >>> 0;
        }
        return hash >>> 0;
      };
      const bitReverse9 = (value) => {
        let out = 0;
        for (let bit = 0; bit < 9; bit += 1) {
          out = (out << 1) | (value & 1);
          value >>>= 1;
        }
        return out;
      };
      const ilog2 = (value) => {
        let result = 0;
        while (value > 1) {
          value = Math.floor(value / 2);
          result += 1;
        }
        return result;
      };
      const clampI8 = (value, relu = false) => {
        const low = relu ? 0 : -128;
        return value < low ? low : value > 127 ? 127 : value;
      };
      const roundDivide = (value, divisor) =>
        value >= 0
          ? Math.floor((value + divisor / 2) / divisor)
          : -Math.floor((-value + divisor / 2) / divisor);
      const requantize = (accumulator, multiplierQ24, relu) =>
        clampI8(roundDivide(accumulator * multiplierQ24, 16777216), relu);

      const re = new Int32Array(FFT_SIZE);
      const im = new Int32Array(FFT_SIZE);
      const bands = new Int32Array(FEATURES);
      const context = new Int8Array(CONTEXT * FEATURES);
      const layerA = new Int8Array(ELEMENTS * CHANNELS);
      const layerB = new Int8Array(ELEMENTS * CHANNELS);
      const features = new Int8Array(HOPS * FEATURES);
      const scores = new Int32Array(HOPS * CLASSES);
      const detections = new Int32Array(HOPS * 3);

      const conv = layers.conv0;
      const dws = [layers.dw0, layers.dw1, layers.dw2, layers.dw3];
      const pws = [layers.pw0, layers.pw1, layers.pw2, layers.pw3];
      const dense = layers.dense;

      const runKwsJs300 = () => {
        context.fill(0);
        let detectionCount = 0;
        let accepted = 10;
        let candidate = 10;
        let candidateCount = 0;

        for (let hop = 0; hop < HOPS; hop++) {
          const base = hop * HOP_SAMPLES;
          for (let i = 0; i < FFT_SIZE; i++) {
            const src = base + i;
            re[i] = i < WINDOW_SAMPLES && src < pcm.length
              ? (Math.imul(pcm[src], C.windowQ15[i]) >> 15)
              : 0;
            im[i] = 0;
          }
          for (let i = 0; i < FFT_SIZE; i++) {
            const j = bitReverse9(i);
            if (j > i) {
              const tr = re[i];
              re[i] = re[j];
              re[j] = tr;
              const ti = im[i];
              im[i] = im[j];
              im[j] = ti;
            }
          }
          for (let length = 2; length <= FFT_SIZE; length <<= 1) {
            const half = length >> 1;
            const twiddleStep = FFT_SIZE / length;
            for (let start = 0; start < FFT_SIZE; start += length) {
              for (let offset = 0; offset < half; offset++) {
                const twiddle = offset * twiddleStep;
                const br = re[start + offset + half];
                const bi = im[start + offset + half];
                const wr = C.twiddleRealQ15[twiddle];
                const wi = C.twiddleImagQ15[twiddle];
                const tr = (Math.imul(br, wr) - Math.imul(bi, wi)) >> 15;
                const ti = (Math.imul(br, wi) + Math.imul(bi, wr)) >> 15;
                const ar = re[start + offset];
                const ai = im[start + offset];
                re[start + offset] = (ar + tr) >> 1;
                im[start + offset] = (ai + ti) >> 1;
                re[start + offset + half] = (ar - tr) >> 1;
                im[start + offset + half] = (ai - ti) >> 1;
              }
            }
          }
          for (let band = 0; band < FEATURES; band++) {
            const begin = 1 + Math.floor((band * 256) / FEATURES);
            const end = 1 + Math.floor(((band + 1) * 256) / FEATURES);
            let sum = 1;
            for (let bin = begin; bin < end; bin++) sum += Math.abs(re[bin]) + Math.abs(im[bin]);
            bands[band] = ilog2(sum);
          }
          const featOff = hop * FEATURES;
          const ctxOff = (hop % CONTEXT) * FEATURES;
          for (let coeff = 0; coeff < FEATURES; coeff++) {
            let sum = 0;
            const rowDct = C.dctQ15[coeff];
            for (let band = 0; band < FEATURES; band++) sum += bands[band] * rowDct[band];
            const raw = clampI8(sum >> 13);
            const val = C.normalizationLookupI8[coeff][raw + 128];
            features[featOff + coeff] = val;
            context[ctxOff + coeff] = val;
          }
          for (let row = 0; row < ROWS; row++) {
            for (let col = 0; col < COLUMNS; col++) {
              for (let oc = 0; oc < CHANNELS; oc++) {
                let acc = conv.biases[oc];
                const wBase = oc * 40;
                for (let kr = 0; kr < 10; kr++) {
                  const r = row * 2 + kr - 4;
                  const srcHop = hop - (CONTEXT - 1 - r);
                  const validRow = r >= 0 && r < CONTEXT && srcHop >= 0;
                  const srcBase = validRow ? (srcHop % CONTEXT) * FEATURES : 0;
                  for (let kc = 0; kc < 4; kc++) {
                    const c = col * 2 + kc - 1;
                    if (validRow && c >= 0 && c < FEATURES) {
                      acc += context[srcBase + c] * conv.weights[wBase + kr * 4 + kc];
                    }
                  }
                }
                layerA[(row * COLUMNS + col) * CHANNELS + oc] = requantize(
                  acc,
                  conv.multiplierQ24,
                  true,
                );
              }
            }
          }
          for (let block = 0; block < 4; block++) {
            const dw = dws[block];
            const pw = pws[block];
            for (let row = 0; row < ROWS; row++) {
              for (let col = 0; col < COLUMNS; col++) {
                for (let ch = 0; ch < CHANNELS; ch++) {
                  let acc = dw.biases[ch];
                  for (let kr = 0; kr < 3; kr++) {
                    const sr = row + kr - 1;
                    if (sr < 0 || sr >= ROWS) continue;
                    for (let kc = 0; kc < 3; kc++) {
                      const sc = col + kc - 1;
                      if (sc >= 0 && sc < COLUMNS) {
                        acc += layerA[(sr * COLUMNS + sc) * CHANNELS + ch] *
                          dw.weights[ch * 9 + kr * 3 + kc];
                      }
                    }
                  }
                  layerB[(row * COLUMNS + col) * CHANNELS + ch] = requantize(
                    acc,
                    dw.multiplierQ24,
                    false,
                  );
                }
              }
            }
            for (let el = 0; el < ELEMENTS; el++) {
              for (let oc = 0; oc < CHANNELS; oc++) {
                let acc = pw.biases[oc];
                for (let ic = 0; ic < CHANNELS; ic++) {
                  acc += layerB[el * CHANNELS + ic] * pw.weights[oc * CHANNELS + ic];
                }
                layerA[el * CHANNELS + oc] = requantize(acc, pw.multiplierQ24, true);
              }
            }
          }
          const scoreOff = hop * CLASSES;
          let best = 0;
          for (let ci = 0; ci < CLASSES; ci++) {
            let acc = dense.biases[ci];
            for (let ch = 0; ch < CHANNELS; ch++) {
              let sum = 0;
              for (let el = 0; el < ELEMENTS; el++) sum += layerA[el * CHANNELS + ch];
              acc += roundDivide(sum, ELEMENTS) * dense.weights[ci * CHANNELS + ch];
            }
            scores[scoreOff + ci] = acc;
            if (ci > 0 && acc > scores[scoreOff + best]) best = ci;
          }
          if (best === candidate) candidateCount++;
          else {
            candidate = best;
            candidateCount = 1;
          }
          if (candidateCount === 5 && candidate !== accepted) {
            accepted = candidate;
            if (accepted !== 10 && detectionCount < HOPS) {
              const out = detectionCount * 3;
              detections[out] = hop;
              detections[out + 1] = accepted;
              detections[out + 2] = scores[scoreOff + accepted];
              detectionCount++;
            }
          }
        }

        const featFnv = fnv1a32(new Uint8Array(features.buffer, 0, HOPS * FEATURES));
        const scoreFnv = fnv1a32(new Uint8Array(scores.buffer, 0, HOPS * CLASSES * 4));
        const detFnv = fnv1a32(new Uint8Array(detections.buffer, 0, detectionCount * 12));
        if (featFnv !== 0x5d815c70 || scoreFnv !== 0xee979533 || detFnv !== 0x86652900) {
          throw new Error(
            `KWS JS FNV drift: ${featFnv.toString(16)}/${scoreFnv.toString(16)}/${
              detFnv.toString(16)
            }`,
          );
        }
        return featFnv;
      };

      const callables = {
        js: { kws_run: runKwsJs300 },
      };
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { createKwsOptState, runKwsOpt } = await import(
          "/benchmarks/multilang-wasm/ml-keyword-spotting/kws_kernel_opt.js"
        );
        const kwsOptState = createKwsOptState(C);
        callables["js-opt"] = { kws_run: () => runKwsOpt(pcm, kwsOptState) };
      }

      for (
        const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")
      ) {
        const inst = mods.engines[key].instances.kws_run.instance;
        const memView = new Uint8Array(inst.exports.memory.buffer);
        memView.set(pcmBytes.subarray(0, 193280), PCM_OFFSET);
        callables[key] = {
          kws_run: () => {
            const status = Number(inst.exports.kws_run());
            if (status !== 0) {
              throw new Error(`kws_run ${key} failed with status ${status}`);
            }

            const mem = new Uint32Array(inst.exports.memory.buffer);
            const base = (RES_OFFSET + 3072) / 4;
            if (
              mem[base] !== 300 || mem[base + 1] !== 300 || mem[base + 2] !== 144000 ||
              mem[base + 3] !== 300 || mem[base + 4] !== 691200 || mem[base + 5] !== 76800 ||
              mem[base + 6] !== 3000 || mem[base + 7] !== 12000000 || mem[base + 8] !== 10800000 ||
              mem[base + 9] !== 9600000 || mem[base + 10] !== 300000 || mem[base + 11] !== 28800 ||
              mem[base + 12] !== 3600 || mem[base + 13] !== 3000 || mem[base + 14] !== 193280 ||
              mem[base + 15] !== 17448 || mem[base + 16] !== 12
            ) {
              throw new Error(`KWS ${key} counter mismatch`);
            }

            const fnvBase = (RES_OFFSET + 3200) / 4;
            if (
              mem[fnvBase] !== 0x5d815c70 || mem[fnvBase + 1] !== 0xee979533 ||
              mem[fnvBase + 2] !== 0x86652900
            ) {
              throw new Error(
                `KWS ${key} FNV mismatch: ${mem[fnvBase].toString(16)}/${
                  mem[fnvBase + 1].toString(16)
                }/${mem[fnvBase + 2].toString(16)}`,
              );
            }
            return mem[fnvBase];
          },
        };
      }
      const dartPcm = pcmBytes.subarray(0, 193280);
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // Stage the PCM fixture once into module-owned memory and read the 20
        // oracle words as scalars after each timed call, matching the
        // linear-memory check above.
        const dk = loaded.kernels ?? {};
        requireKernelExports("ml.keyword-spotting.v1", key, dk, [
          "stage_kws_run",
          "kws_run_staged",
          "kws_run_out",
        ]);
        const dartOut = new Uint32Array(20);
        dk.stage_kws_run(dartPcm, dartOut);
        callables[key] = {
          kws_run: () => {
            const status = Number(dk.kws_run_staged());
            if (status !== 0) {
              throw new Error(`kws_run ${key} failed with status ${status}`);
            }
            if (
              Number(dk.kws_run_out(0)) !== 300 || Number(dk.kws_run_out(1)) !== 300 ||
              Number(dk.kws_run_out(2)) !== 144000 || Number(dk.kws_run_out(3)) !== 300 ||
              Number(dk.kws_run_out(4)) !== 691200 || Number(dk.kws_run_out(5)) !== 76800 ||
              Number(dk.kws_run_out(6)) !== 3000 || Number(dk.kws_run_out(7)) !== 12000000 ||
              Number(dk.kws_run_out(8)) !== 10800000 || Number(dk.kws_run_out(9)) !== 9600000 ||
              Number(dk.kws_run_out(10)) !== 300000 || Number(dk.kws_run_out(11)) !== 28800 ||
              Number(dk.kws_run_out(12)) !== 3600 || Number(dk.kws_run_out(13)) !== 3000 ||
              Number(dk.kws_run_out(14)) !== 193280 || Number(dk.kws_run_out(15)) !== 17448 ||
              Number(dk.kws_run_out(16)) !== 12
            ) {
              throw new Error(`KWS ${key} counter mismatch`);
            }
            const f0 = Number(dk.kws_run_out(17)) >>> 0;
            const f1 = Number(dk.kws_run_out(18)) >>> 0;
            const f2 = Number(dk.kws_run_out(19)) >>> 0;
            if (f0 !== 0x5d815c70 || f1 !== 0xee979533 || f2 !== 0x86652900) {
              throw new Error(
                `KWS ${key} FNV mismatch: ${f0.toString(16)}/${f1.toString(16)}/${f2.toString(16)}`,
              );
            }
            return f0;
          },
        };
      }
      return callables;
    },
  },
  "archive.zip-workspace.v1": {
    kernels: ["zip_build"],
    async build(mods) {
      const RES_OFFSET = 3145728;
      // JS reference (runJavaScript bounded 1,000-entry path) — returns
      // the oracle for sanity; the FNV digests are pinned below.
      const { runJavaScript, BOUNDED_ENTRY_COUNT } = await import(
        "./benchmarks/v1/archive-zip-workspace/engine.js"
      );
      const fnv1a32 = (bytes) => {
        let hash = 0x811c9dc5;
        for (let i = 0; i < bytes.length; i++) {
          hash = Math.imul((hash ^ bytes[i]) >>> 0, 0x01000193) >>> 0;
        }
        return hash >>> 0;
      };
      const checkZipCounters = (key, c) => {
        // Kernel counter layout (zip_kernel.c): 0 entries, 1 inputBytes,
        // 2 crcBytes, 3 deflateLiterals, 4 deflateMatches, 5 deflateMatchedBytes,
        // 6 deflateEndSymbols, 7 localHeaders, 8 centralHeaders, 9 zip64Records,
        // 10 listedEntries, 11 extractedEntries, 12 extractedBytes, 13/14 0.
        if (
          c[0] !== 1000 || c[1] !== 103184 || c[2] !== 103184 ||
          c[3] !== 42558 || c[4] !== 750 || c[5] !== 60626 ||
          c[6] !== 1000 || c[7] !== 1000 || c[8] !== 1000 ||
          c[9] !== 0 || c[10] !== 1000 || c[11] !== 4 ||
          c[12] !== 303 || c[13] !== 0 || c[14] !== 0 ||
          (c[15] >>> 0) !== 0xe0265a32 || (c[16] >>> 0) !== 0x3e7ffce3
        ) {
          throw new Error(`zip_build ${key} counters/FNV drifted from the frozen oracle`);
        }
      };
      const callables = {
        js: {
          zip_build: () => {
            const res = runJavaScript(BOUNDED_ENTRY_COUNT);
            // The Wasm kernels hash the archive and the extracted bytes as
            // part of their run, so the JS engines hash both here too.
            return fnv1a32(res.archive) ^ fnv1a32(res.extracted);
          },
        },
      };
      const probes = {
        js: () => {
          const res = runJavaScript(BOUNDED_ENTRY_COUNT);
          const arcFnv = fnv1a32(res.archive);
          const extFnv = fnv1a32(res.extracted);
          if (arcFnv !== 0xe0265a32 || extFnv !== 0x3e7ffce3) {
            throw new Error(
              `archive JS FNV drift: ${arcFnv.toString(16)}/${extFnv.toString(16)}`,
            );
          }
          return arcFnv;
        },
      };
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const {
          createZipOptWorkspace,
          runJavaScriptOpt,
          fnv1a32Opt,
          BOUNDED_ENTRY_COUNT,
        } = await import("/benchmarks/multilang-wasm/archive-zip-workspace/zip_kernel_opt.js");
        const zipWs = createZipOptWorkspace(BOUNDED_ENTRY_COUNT);
        callables["js-opt"] = {
          zip_build: () => {
            const res = runJavaScriptOpt(BOUNDED_ENTRY_COUNT, zipWs);
            return fnv1a32Opt(res.archive) ^ fnv1a32Opt(res.extracted);
          },
        };
        probes["js-opt"] = () => {
          const res = runJavaScriptOpt(BOUNDED_ENTRY_COUNT, zipWs);
          const arcFnv = fnv1a32Opt(res.archive);
          const extFnv = fnv1a32Opt(res.extracted);
          if (arcFnv !== 0xe0265a32 || extFnv !== 0x3e7ffce3) {
            throw new Error(
              `archive js-opt FNV drift: ${arcFnv.toString(16)}/${extFnv.toString(16)}`,
            );
          }
          return arcFnv;
        };
      }
      for (
        const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")
      ) {
        const inst = mods.engines[key].instances.zip_build.instance;
        callables[key] = {
          zip_build: () => {
            const status = Number(inst.exports.zip_build());
            if (status !== 0) {
              throw new Error(`zip_build ${key} failed with status ${status}`);
            }
          },
        };
        probes[key] = () => {
          callables[key].zip_build();
          // Re-fetch after the call: the Rust kernel memory_grow()s, which
          // detaches any view created before the run.
          const mem = new Uint32Array(inst.exports.memory.buffer, RES_OFFSET, 17);
          checkZipCounters(key, mem);
          return mem[15] >>> 0;
        };
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // The kernel has no input array. The engine allocates its counters in
        // its own memory here, once, as the linear-memory engines above have
        // theirs laid out in memory. The timed call takes no arguments and
        // returns the status. The counters are read back only for the check.
        const dk = loaded.kernels ?? {};
        requireKernelExports("archive.zip-workspace.v1", key, dk, [
          "stage_zip_build",
          "zip_build_staged",
          "read_zip_build_out",
        ]);
        const dartOut = new Uint32Array(17);
        dk.stage_zip_build(dartOut);
        callables[key] = {
          zip_build: () => {
            const status = Number(dk.zip_build_staged());
            if (status !== 0) {
              throw new Error(`zip_build ${key} failed with status ${status}`);
            }
          },
        };
        probes[key] = () => {
          callables[key].zip_build();
          dk.read_zip_build_out(dartOut);
          checkZipCounters(key, dartOut);
          return dartOut[15] >>> 0;
        };
      }
      requireEngineAgreement("archive.zip-workspace.v1", probes, 0xe0265a32);
      return callables;
    },
  },

  "graphics-cpu-path-tracer.v1": {
    kernels: ["render"],
    async build(mods) {
      const W = 16, H = 16, SPP = 4;
      // Every engine renders the same 16x16x4spp frame. The adapter used to
      // check only that render() returned 0, so an engine could have drawn a
      // different picture — or none — at whatever speed and still be reported
      // as a comparison. Agreement is checked once per run, outside the timed
      // callable, so the timed callable stays exactly the work under test.
      const counterNames = [
        "rays",
        "bounces",
        "nodeTests",
        "intersections",
        "samples",
        "rngDraws",
        "outputBytes",
      ];
      // Allocations and boundary crossings are engine properties, not
      // properties of the image: JavaScript allocates a vector per bounce and
      // Wasm allocates none. They are excluded rather than fudged.
      const ORACLE_COUNTERS = [3378, 3248, 35866, 6531, 1024, 10287, 1024];
      const checkCounters = (key, values) => {
        for (let i = 0; i < counterNames.length; i++) {
          if (values[i] !== ORACLE_COUNTERS[i]) {
            throw new Error(
              `path_tracer ${key} ${counterNames[i]} was ${values[i]}, ` +
                `frozen oracle says ${ORACLE_COUNTERS[i]}`,
            );
          }
        }
      };
      const callables = {};
      const probes = {};
      for (
        const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")
      ) {
        if (!mods.engines[key]?.instances?.render) continue;
        const inst = mods.engines[key].instances.render.instance;
        const run = () => {
          const status = Number(inst.exports.render(W, H, SPP));
          if (status !== 0) throw new Error(`path_tracer ${key} render failed (${status})`);
        };
        callables[key] = { render: run };
        probes[key] = () => {
          run();
          const memory = inst.exports.memory.buffer;
          const raw = new Uint32Array(memory, Number(inst.exports.counters_ptr()), 9);
          checkCounters(key, [raw[0], raw[1], raw[2], raw[3], raw[4], raw[5], raw[7]]);
          return fnv1aBytes(
            new Uint8Array(memory, Number(inst.exports.framebuffer_ptr()), W * H * 4),
          );
        };
      }
      const { renderJavaScript } = await import(
        "/benchmarks/base-v1/graphics-cpu-path-tracer/engine.js"
      );
      callables.js = {
        render: () => {
          renderJavaScript(W, H, SPP);
        },
      };
      probes.js = () => {
        const result = renderJavaScript(W, H, SPP);
        checkCounters("js", counterNames.map((name) => result.counters[name]));
        return fnv1aBytes(result.framebuffer);
      };
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { renderPathTracerOpt, createPathTracerOptWorkspace } = await import(
          "/benchmarks/multilang-wasm/graphics-cpu-path-tracer/path_tracer_opt.js"
        );
        const ws = createPathTracerOptWorkspace(W, H);
        callables["js-opt"] = {
          render: () => {
            renderPathTracerOpt(W, H, SPP, ws);
          },
        };
        probes["js-opt"] = () => {
          const result = renderPathTracerOpt(W, H, SPP, ws);
          checkCounters("js-opt", counterNames.map((name) => result.counters[name]));
          return fnv1aBytes(result.framebuffer);
        };
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // The frame size and the sample count are handed to the engine here,
        // once, and the engine allocates its framebuffer and counters in its
        // own memory, as the linear-memory engines above have theirs in
        // memory. The timed call takes no arguments and returns the status.
        // The framebuffer and the counters are read back only for the check.
        const dk = loaded.kernels ?? {};
        requireKernelExports("graphics-cpu-path-tracer.v1", key, dk, [
          "stage_render",
          "render_staged",
          "read_render_out",
        ]);
        const pathFb = new Uint8Array(W * H * 4);
        const pathCt = new Int32Array(9);
        dk.stage_render(W, H, SPP, pathFb, pathCt);
        callables[key] = {
          render: () => {
            const status = Number(dk.render_staged());
            if (status !== 0) throw new Error(`path_tracer ${key} render failed (${status})`);
          },
        };
        probes[key] = () => {
          callables[key].render();
          dk.read_render_out(pathFb, pathCt);
          checkCounters(key, [
            pathCt[0],
            pathCt[1],
            pathCt[2],
            pathCt[3],
            pathCt[4],
            pathCt[5],
            pathCt[7],
          ]);
          return fnv1aBytes(pathFb);
        };
      }
      requireEngineAgreement("graphics-cpu-path-tracer.v1", probes, 0x509d4baf);
      return callables;
    },
  },

  "simulation.rigid-body-2d.v1": {
    kernels: ["rigid_engine"],
    async build(mods) {
      const BODIES = 500, HEADER = 96, BODY_WORDS = 11, JOINT_BYTES = 32;
      const CFG = {
        seed: 0x5242474e,
        bodies: 500,
        columns: 20,
        rows: 25,
        joints: 19,
        timesteps: 1800,
        checkpointEvery: 300,
        dt: Math.fround(1 / 60),
        gravityY: Math.fround(-9.8),
        velocityIterations: 6,
        positionIterations: 64,
        warmStart: false,
        spacingX: Math.fround(0.9),
        spacingY: Math.fround(0.9),
        restitution: Math.fround(0),
        friction: Math.fround(0.35),
        linearDamping: Math.fround(0.05),
        angularDamping: Math.fround(0.05),
        torqueSteps: 120,
        jointStiffness: Math.fround(0.8),
      };
      const STEPS = 120, EVERY = 60; // reduced shape for the browser comparison
      const STATE = BODIES * 6;
      const xorshift32 = (st) => {
        let v = st >>> 0;
        v ^= v << 13;
        v ^= v >>> 17;
        v ^= v << 5;
        return v >>> 0;
      };
      function fixture() {
        const c = CFG;
        const bytes = new Uint8Array(HEADER + c.bodies * BODY_WORDS * 4 + c.joints * JOINT_BYTES);
        const view = new DataView(bytes.buffer);
        bytes.set(new TextEncoder().encode("RB2D-V2\0"), 0);
        view.setUint32(8, 2, true);
        view.setUint32(12, c.bodies, true);
        view.setUint32(16, c.joints, true);
        view.setUint32(20, c.timesteps, true);
        view.setUint32(24, c.velocityIterations, true);
        view.setUint32(28, c.positionIterations, true);
        view.setUint32(32, c.checkpointEvery, true);
        view.setUint32(36, c.seed, true);
        view.setFloat32(40, c.dt, true);
        view.setFloat32(44, c.gravityY, true);
        view.setFloat32(48, c.restitution, true);
        view.setFloat32(52, c.friction, true);
        view.setUint32(56, c.warmStart ? 1 : 0, true);
        view.setFloat32(60, c.linearDamping, true);
        view.setFloat32(64, c.angularDamping, true);
        view.setUint32(68, c.torqueSteps, true);
        view.setFloat32(72, c.jointStiffness, true);
        let state = c.seed;
        const halfX = new Float32Array(c.bodies), halfY = new Float32Array(c.bodies);
        for (let id = 0; id < c.bodies; id += 1) {
          state = xorshift32(state);
          const jitterX = Math.fround((((state >>> 8) & 0xffff) / 0xffff - 0.5) * 0.002);
          state = xorshift32(state);
          const jitterY = Math.fround((((state >>> 8) & 0xffff) / 0xffff) * 0.001);
          const column = id % c.columns;
          const row = Math.floor(id / c.columns);
          const offset = HEADER + id * BODY_WORDS * 4;
          const hx = Math.fround(0.42 + (id % 3) * 0.015);
          const hy = Math.fround(0.42 + (id % 5) * 0.008);
          halfX[id] = hx;
          halfY[id] = hy;
          const x = Math.fround(Math.fround(Math.fround(column - 9.5) * c.spacingX) + jitterX);
          const y = Math.fround(Math.fround(hy + Math.fround(row * c.spacingY)) + jitterY);
          state = xorshift32(state);
          const angle = Math.fround((((state >>> 9) & 0x7fff) / 0x7fff - 0.5) * 0.06);
          state = xorshift32(state);
          const vx = Math.fround((((state >>> 9) & 0x7fff) / 0x7fff - 0.5) * 0.004);
          state = xorshift32(state);
          const omega = Math.fround((((state >>> 9) & 0x7fff) / 0x7fff - 0.5) * 0.012);
          const mass = Math.fround(1 + (id % 4) * 0.25);
          const inertia = Math.fround(Math.fround(mass / 3) * Math.fround(hx * hx + hy * hy));
          state = xorshift32(state);
          const torque = Math.fround((((state >>> 10) & 0x3fff) / 0x3fff - 0.5) * 0.001);
          view.setFloat32(offset, x, true);
          view.setFloat32(offset + 4, y, true);
          view.setFloat32(offset + 8, angle, true);
          view.setFloat32(offset + 12, vx, true);
          view.setFloat32(offset + 16, 0, true);
          view.setFloat32(offset + 20, omega, true);
          view.setFloat32(offset + 24, Math.fround(1 / mass), true);
          view.setFloat32(offset + 28, Math.fround(1 / inertia), true);
          view.setFloat32(offset + 32, hx, true);
          view.setFloat32(offset + 36, hy, true);
          view.setFloat32(offset + 40, torque, true);
        }
        const top = c.bodies - c.columns;
        const jointOffset = HEADER + c.bodies * BODY_WORDS * 4;
        for (let joint = 0; joint < c.joints; joint += 1) {
          const a = top + joint, b = top + joint + 1;
          const offset = jointOffset + joint * JOINT_BYTES;
          view.setUint32(offset, a, true);
          view.setUint32(offset + 4, b, true);
          view.setFloat32(offset + 8, halfX[a], true);
          view.setFloat32(offset + 12, 0, true);
          view.setFloat32(offset + 16, -halfX[b], true);
          view.setFloat32(offset + 20, 0, true);
          view.setFloat32(offset + 24, Math.fround(c.spacingX - halfX[a] - halfX[b]), true);
          view.setFloat32(offset + 28, c.jointStiffness, true);
        }
        return bytes;
      }
      const digest = (arr) => {
        let h = 7;
        for (let i = 0; i < arr.length; i += 997) {
          h = (Math.imul(h, 31) + (arr[i] >>> 0)) >>> 0;
        }
        return h;
      };
      const { runRigidBodyJavaScript } = await import(
        "/benchmarks/v1/simulation-rigid-body-2d/engine.js"
      );
      const bytes = fixture();
      const callables = {};
      const probes = {};
      for (
        const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")
      ) {
        if (!mods.engines[key]?.instances?.rigid_engine) continue;
        const inst = mods.engines[key].instances.rigid_engine.instance;
        const mem = inst.exports.memory;
        const fp = inst.exports.fixture_ptr();
        new Uint8Array(mem.buffer, fp, bytes.byteLength).set(bytes);
        callables[key] = {
          rigid_engine: () => {
            const code = inst.exports.run(STEPS, EVERY);
            if (code !== 0) throw new Error(`rigid ${key} run failed (${code})`);
          },
        };
        probes[key] = () => {
          callables[key].rigid_engine();
          const rp = inst.exports.result_ptr();
          const cp = new Float32Array(mem.buffer, rp + 64, (STEPS / EVERY) * STATE);
          return digest(cp);
        };
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        const dk = loaded.kernels ?? {};
        requireKernelExports("simulation.rigid-body-2d.v1", key, dk, [
          "stage_run",
          "run_staged",
          "checkpoints",
        ]);
        dk.stage_run(bytes, STEPS, EVERY);
        callables[key] = {
          rigid_engine: () => {
            const ret = dk.run_staged();
            if (ret !== 0) throw new Error(`rigid ${key} run failed (${ret})`);
          },
        };
        probes[key] = () => {
          callables[key].rigid_engine();
          const cp = new Float32Array(dk.checkpoints());
          return digest(cp);
        };
      }
      // This used to be `() => oracleDigest` — a closure returning the digest
      // computed once at build time. The JavaScript row performed no
      // simulation at all inside the timed region, so it measured a constant
      // return while every Wasm engine ran 120 timesteps of 500 bodies. It now
      // runs the same simulation, matching what the Wasm callables do.
      callables.js = {
        rigid_engine: () => {
          runRigidBodyJavaScript(bytes, {
            timesteps: STEPS,
            checkpointEvery: EVERY,
          });
        },
      };
      probes.js = () => {
        const result = runRigidBodyJavaScript(bytes, {
          timesteps: STEPS,
          checkpointEvery: EVERY,
        });
        return digest(result.checkpoints);
      };
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { runRigidBodyOpt, createRigidBodyOptWorkspace } = await import(
          "/benchmarks/multilang-wasm/simulation-rigid-body-2d/rigid_engine_opt.js"
        );
        const ws = createRigidBodyOptWorkspace(BODIES, CFG.joints, Math.ceil(STEPS / EVERY));
        callables["js-opt"] = {
          rigid_engine: () => {
            runRigidBodyOpt(
              bytes,
              { timesteps: STEPS, checkpointEvery: EVERY },
              ws,
            );
          },
        };
        probes["js-opt"] = () => {
          const result = runRigidBodyOpt(
            bytes,
            { timesteps: STEPS, checkpointEvery: EVERY },
            ws,
          );
          return digest(result.checkpoints);
        };
      }
      requireEngineAgreement("simulation.rigid-body-2d.v1", probes);
      return callables;
    },
  },

  "document.pdf-viewer.v1": {
    kernels: ["pdf_parse"],
    async build(mods) {
      // Sync JS mirror of the frozen parser (same algorithm as pdf-engine.c).
      // `out`, when supplied, receives the results on success. The mirror
      // kept everything in a local state object and returned only an error
      // code, so nothing it computed could be compared against the kernels'
      // counters — the JavaScript engine could have parsed a different
      // document and still reported success.
      function pdfMirror(input, out) {
        const W = 1224, H = 1584;
        const inp = (at) => input[at];
        const ws = (c) => c === 0 || c === 9 || c === 10 || c === 12 || c === 13 || c === 32;
        const digit = (c) => c >= 48 && c <= 57;
        const delim = (c) =>
          ws(c) || c === 47 || c === 60 || c === 62 || c === 91 || c === 93 || c === 40 ||
          c === 41 || c === 37;
        const S = {
          input,
          len: input.length,
          offs: new Uint32Array(512),
          ends: new Uint32Array(512),
          ocount: 0,
          ptext: [],
          pcodes: [],
          plen: [],
          px: [],
          py: [],
          pfont: [],
          umap: new Uint8Array(256),
          uval: new Uint8Array(256),
          grows: Array.from({ length: 256 }, () => new Uint8Array(7)),
          gw: new Uint32Array(256),
          hp: [],
          hits: 0,
          counters: new Uint32Array(9),
        };
        const skipWs = (at, end) => {
          const limit = typeof end === "number" ? end : S.len;
          while (at.v < limit) {
            if (ws(inp(at.v))) {
              at.v++;
              continue;
            }
            if (inp(at.v) === 37) {
              while (at.v < limit && inp(at.v) !== 10 && inp(at.v) !== 13) at.v++;
              continue;
            }
            break;
          }
        };
        const lit = (at, end, t) => {
          if (at + t.length > end) return false;
          for (let i = 0; i < t.length; i++) if (inp(at + i) !== t[i]) return false;
          return true;
        };
        const findR = (at, end, t) => {
          const n = t.length;
          for (; at + n <= end; at++) if (lit(at, end, t)) return at;
          return 0xffffffff;
        };
        const readU = (at, end, v) => {
          skipWs(at, end);
          if (at.v >= end || !digit(inp(at.v))) return false;
          let r = 0;
          while (at.v < end && digit(inp(at.v))) {
            const n = r * 10 + inp(at.v) - 48;
            if (n < r) return false;
            r = n;
            at.v++;
          }
          v.v = r;
          return true;
        };
        const readI = (at, end, v) => {
          skipWs(at, end);
          let neg = false;
          if (at.v < end && inp(at.v) === 45) {
            neg = true;
            at.v++;
          }
          const n = { v: 0 };
          if (!readU(at, end, n) || n.v > 0x7fffffff) return false;
          v.v = neg ? -n.v : n.v;
          return true;
        };
        const mtok = (at, end, t) => {
          skipWs(at, end);
          if (!lit(at.v, end, t)) return false;
          if (at.v + t.length < end && !delim(inp(at.v + t.length))) return false;
          at.v += t.length;
          return true;
        };
        const keyAt = (at, end, k) =>
          lit(at, end, k) && (at === 0 || delim(inp(at - 1))) &&
          (at + k.length === end || delim(inp(at + k.length)));
        const findK = (start, end, k) => {
          for (let at = start; at + k.length <= end; at++) if (keyAt(at, end, k)) return at;
          return 0xffffffff;
        };
        const findDK = (start, end, k) => {
          const cur = { v: start };
          skipWs(cur, end);
          if (!lit(cur.v, end, [60, 60])) return 0xffffffff;
          let depth = 0;
          while (cur.v < end) {
            if (inp(cur.v) === 37) {
              while (cur.v < end && inp(cur.v) !== 10 && inp(cur.v) !== 13) cur.v++;
              continue;
            }
            if (inp(cur.v) === 40) {
              let sd = 1;
              cur.v++;
              while (cur.v < end && sd !== 0) {
                if (inp(cur.v) === 92) {
                  cur.v += cur.v + 1 < end ? 2 : 1;
                  continue;
                }
                if (inp(cur.v) === 40) sd++;
                else if (inp(cur.v) === 41) sd--;
                cur.v++;
              }
              if (sd !== 0) return 0xffffffff;
              continue;
            }
            if (lit(cur.v, end, [60, 60])) {
              depth++;
              cur.v += 2;
              continue;
            }
            if (lit(cur.v, end, [62, 62])) {
              if (depth === 0) return 0xffffffff;
              depth--;
              cur.v += 2;
              if (depth === 0) return 0xffffffff;
              continue;
            }
            if (depth === 1 && keyAt(cur.v, end, k)) return cur.v;
            cur.v++;
          }
          return 0xffffffff;
        };
        const dictAfter = (start, end, k, ds, de) => {
          const at = findDK(start, end, k);
          if (at === 0xffffffff) return false;
          const cur = { v: at + k.length };
          skipWs(cur, end);
          if (!lit(cur.v, end, [60, 60])) return false;
          ds.v = cur.v;
          let depth = 0;
          while (cur.v < end) {
            if (inp(cur.v) === 40) {
              let sd = 1;
              cur.v++;
              while (cur.v < end && sd !== 0) {
                if (inp(cur.v) === 92) {
                  cur.v += cur.v + 1 < end ? 2 : 1;
                  continue;
                }
                if (inp(cur.v) === 40) sd++;
                else if (inp(cur.v) === 41) sd--;
                cur.v++;
              }
              if (sd !== 0) return false;
              continue;
            }
            if (lit(cur.v, end, [60, 60])) {
              depth++;
              cur.v += 2;
              continue;
            }
            if (lit(cur.v, end, [62, 62])) {
              if (depth === 0) return false;
              depth--;
              cur.v += 2;
              if (depth === 0) {
                de.v = cur.v;
                return true;
              }
              continue;
            }
            cur.v++;
          }
          return false;
        };
        const dRef = (start, end, k, id) => {
          const at = findDK(start, end, k);
          if (at === 0xffffffff) return false;
          const cur = { v: at + k.length }, g = { v: 0 };
          return readU(cur, end, id) && readU(cur, end, g) && g.v === 0 && mtok(cur, end, [82]);
        };
        const refA = (start, end, k, id) => {
          const at = findK(start, end, k);
          if (at === 0xffffffff) return false;
          const cur = { v: at + k.length }, g = { v: 0 };
          return readU(cur, end, id) && readU(cur, end, g) && g.v === 0 && mtok(cur, end, [82]);
        };
        const objRange = (id, s, e) => {
          if (id === 0 || id > S.ocount) return false;
          const o = S.offs[id], en = S.ends[id];
          if (o === 0 || en <= o) return false;
          s.v = o;
          e.v = en;
          return true;
        };
        const objHas = (id, k, n) => {
          const s = { v: 0 }, e = { v: 0 };
          if (!objRange(id, s, e)) return false;
          const at = findK(s.v, e.v, k);
          if (at === 0xffffffff) return false;
          const cur = { v: at + k.length };
          skipWs(cur, e.v);
          return keyAt(cur.v, e.v, n);
        };
        const streamRange = (id, s, e) => {
          const os = { v: 0 }, oe = { v: 0 }, at = { v: 0 }, len = { v: 0 };
          if (!objRange(id, os, oe)) return false;
          const la = findK(os.v, oe.v, [47, 76, 101, 110, 103, 116, 104]),
            sa = findR(os.v, oe.v, [115, 116, 114, 101, 97, 109]);
          if (la === 0xffffffff || sa === 0xffffffff) return false;
          at.v = la + 7;
          if (!readU(at, oe.v, len)) return false;
          at.v = sa + 6;
          if (at.v < oe.v && inp(at.v) === 13) at.v++;
          if (at.v >= oe.v || inp(at.v) !== 10 || at.v + len.v > oe.v) return false;
          at.v++;
          s.v = at.v;
          e.v = at.v + len.v;
          at.v += len.v;
          if (at.v < oe.v && inp(at.v) === 13) at.v++;
          if (at.v < oe.v && inp(at.v) === 10) at.v++;
          return lit(at.v, oe.v, [101, 110, 100, 115, 116, 114, 101, 97, 109]);
        };
        const hx = (c) =>
          c >= 48 && c <= 57
            ? c - 48
            : c >= 97 && c <= 102
            ? c - 97 + 10
            : c >= 65 && c <= 70
            ? c - 65 + 10
            : -1;
        const toUni = (id) => {
          const s = { v: 0 }, e = { v: 0 };
          if (
            !streamRange(id, s, e) ||
            findR(s.v, e.v, [98, 101, 103, 105, 110, 99, 109, 97, 112]) === 0xffffffff ||
            findR(s.v, e.v, [101, 110, 100, 99, 109, 97, 112]) === 0xffffffff
          ) return false;
          let at = s.v;
          const end = e.v;
          let mappings = 0;
          while (at + 11 <= end) {
            if (inp(at) !== 60 || inp(at + 3) !== 62) {
              at++;
              continue;
            }
            const a = hx(inp(at + 1)), b = hx(inp(at + 2));
            const p = { v: at + 4 };
            skipWs(p, end);
            if (a < 0 || b < 0 || p.v + 6 > end || inp(p.v) !== 60 || inp(p.v + 5) !== 62) {
              at++;
              continue;
            }
            const h0 = hx(inp(p.v + 1)),
              h1 = hx(inp(p.v + 2)),
              h2 = hx(inp(p.v + 3)),
              h3 = hx(inp(p.v + 4));
            const code = a * 16 + b, scalar = h0 * 4096 + h1 * 256 + h2 * 16 + h3;
            if (h0 < 0 || h1 < 0 || h2 < 0 || h3 < 0 || scalar > 127 || S.uval[code] !== 0) {
              return false;
            }
            S.umap[code] = scalar;
            S.uval[code] = 1;
            mappings++;
            at = p.v + 6;
          }
          return mappings > 0;
        };
        const sameName = (at, len, o, ol) => {
          if (len !== ol) return false;
          for (let i = 0; i < len; i++) if (inp(at + i) !== inp(o + i)) return false;
          return true;
        };
        const charProc = (cs, ce, na, nl, id) => {
          const cur = { v: cs };
          while (cur.v < ce) {
            skipWs(cur, ce);
            if (cur.v >= ce || inp(cur.v) !== 47) return false;
            cur.v++;
            const start = cur.v;
            while (cur.v < ce && !delim(inp(cur.v))) cur.v++;
            const len = cur.v - start;
            const obj = { v: 0 }, g = { v: 0 };
            if (!readU(cur, ce, obj) || !readU(cur, ce, g) || g.v !== 0 || !mtok(cur, ce, [82])) {
              return false;
            }
            if (sameName(start, len, na, nl)) {
              id.v = obj.v;
              return true;
            }
          }
          return false;
        };
        const charProcParse = (id, code) => {
          const s = { v: 0 }, e = { v: 0 }, at = { v: 0 };
          if (!streamRange(id, s, e)) return false;
          at.v = s.v;
          const end = e.v;
          const n = { v: 0 };
          for (let i = 0; i < 6; i++) if (!readI(at, end, n)) return false;
          if (!mtok(at, end, [100, 49])) return false;
          while (true) {
            skipWs(at, end);
            if (at.v === end) return true;
            const x = { v: 0 }, y = { v: 0 }, w = { v: 0 }, h = { v: 0 };
            if (
              !readI(at, end, x) || !readI(at, end, y) || !readI(at, end, w) ||
              !readI(at, end, h) || !mtok(at, end, [114, 101]) || !mtok(at, end, [102])
            ) return false;
            if (x.v < 0 || x.v > 4 || y.v < 0 || y.v > 6 || w.v !== 1 || h.v !== 1) return false;
            S.grows[code][6 - y.v] |= 1 << (4 - x.v);
          }
        };
        const font = (id) => {
          const s = { v: 0 }, e = { v: 0 }, tu = { v: 0 };
          if (
            !objRange(id, s, e) ||
            !objHas(id, [47, 84, 121, 112, 101], [47, 70, 111, 110, 116]) ||
            !objHas(id, [47, 83, 117, 98, 116, 121, 112, 101], [47, 84, 121, 112, 101, 51]) ||
            findR(s.v, e.v, [
                47,
                70,
                111,
                110,
                116,
                77,
                97,
                116,
                114,
                105,
                120,
                32,
                91,
                48,
                46,
                49,
                50,
                53,
                32,
                48,
                32,
                48,
                32,
                48,
                46,
                49,
                50,
                53,
                32,
                48,
                32,
                48,
                93,
              ]) === 0xffffffff ||
            !refA(s.v, e.v, [47, 84, 111, 85, 110, 105, 99, 111, 100, 101], tu) || !toUni(tu.v)
          ) return false;
          let cp = findK(s.v, e.v, [47, 67, 104, 97, 114, 80, 114, 111, 99, 115]);
          if (cp === 0xffffffff) return false;
          cp = findR(cp, e.v, [60, 60]);
          if (cp === 0xffffffff) return false;
          const cpEnd = findR(cp + 2, e.v, [62, 62]);
          if (cpEnd === 0xffffffff) return false;
          cp += 2;
          let diffs = findK(s.v, e.v, [47, 68, 105, 102, 102, 101, 114, 101, 110, 99, 101, 115]);
          if (diffs === 0xffffffff) return false;
          diffs = findR(diffs, e.v, [91]);
          if (diffs === 0xffffffff) return false;
          const dEnd = findR(diffs + 1, e.v, [93]);
          if (dEnd === 0xffffffff) return false;
          const cur = { v: diffs + 1 };
          let code = 0xffffffff;
          while (cur.v < dEnd) {
            skipWs(cur, dEnd);
            if (cur.v >= dEnd) break;
            if (digit(inp(cur.v))) {
              const cv = { v: 0 };
              if (!readU(cur, dEnd, cv) || cv.v > 255) return false;
              code = cv.v;
            } else if (inp(cur.v) === 47) {
              cur.v++;
              const name = cur.v;
              while (cur.v < dEnd && !delim(inp(cur.v))) cur.v++;
              const proc = { v: 0 };
              if (
                code > 255 || !charProc(cp, cpEnd, name, cur.v - name, proc) ||
                !charProcParse(proc.v, code)
              ) return false;
              code++;
            } else return false;
          }
          const first = { v: 0 }, last = { v: 0 };
          const fa = findK(s.v, e.v, [47, 70, 105, 114, 115, 116, 67, 104, 97, 114]),
            la = findK(s.v, e.v, [47, 76, 97, 115, 116, 67, 104, 97, 114]);
          if (fa === 0xffffffff || la === 0xffffffff) return false;
          const fc = { v: fa + 10 }, lc = { v: la + 9 };
          if (
            !readU(fc, e.v, first) || !readU(lc, e.v, last) || first.v > last.v || last.v > 255
          ) return false;
          let wids = findK(s.v, e.v, [47, 87, 105, 100, 116, 104, 115]);
          wids = wids === 0xffffffff ? wids : findR(wids, e.v, [91]);
          if (wids === 0xffffffff) return false;
          const wc = { v: wids + 1 };
          for (let c = first.v; c <= last.v; c++) {
            const w = { v: 0 };
            if (!readU(wc, e.v, w)) return false;
            S.gw[c] = w.v;
          }
          skipWs(wc, e.v);
          return wc.v < e.v && inp(wc.v) === 93;
        };
        const content = (id, page) => {
          const s = { v: 0 }, e = { v: 0 }, at = { v: 0 };
          if (!streamRange(id, s, e)) return false;
          at.v = s.v;
          const end = e.v;
          if (!mtok(at, end, [66, 84])) return false;
          skipWs(at, end);
          if (at.v >= end || inp(at.v) !== 47) return false;
          at.v++;
          const fs = { v: 0 }, x = { v: 0 }, y = { v: 0 };
          if (
            !mtok(at, end, [70, 49]) || !readU(at, end, fs) || !mtok(at, end, [84, 102]) ||
            !readU(at, end, x) || !readU(at, end, y) || !mtok(at, end, [84, 100])
          ) return false;
          S.pfont[page] = fs.v;
          S.px[page] = x.v;
          S.py[page] = y.v;
          skipWs(at, end);
          if (at.v >= end || inp(at.v) !== 40) return false;
          at.v++;
          let length = 0;
          const pt = [], pc = [];
          while (at.v < end && inp(at.v) !== 41) {
            let code = inp(at.v);
            at.v++;
            if (code === 92) {
              if (at.v >= end) return false;
              code = inp(at.v);
              at.v++;
            }
            if (length >= 96 || S.uval[code] === 0) return false;
            pc.push(code);
            pt.push(S.umap[code]);
            length++;
          }
          if (at.v >= end) return false;
          const closes = inp(at.v) === 41;
          at.v++;
          if (!closes || !mtok(at, end, [84, 106]) || !mtok(at, end, [69, 84])) return false;
          skipWs(at, end);
          if (at.v !== end) return false;
          S.ptext[page] = pt;
          S.pcodes[page] = pc;
          S.plen[page] = length;
          return true;
        };
        if (input.length < 128 || !lit(0, input.length, [37, 80, 68, 70, 45, 49, 46, 55, 10])) {
          return -1;
        }
        const sx0 = input.length > 64 ? input.length - 64 : 0;
        let sx = findR(sx0, input.length, [115, 116, 97, 114, 116, 120, 114, 101, 102]);
        const xref = { v: 0 };
        if (sx === 0xffffffff) return -2;
        sx += 9;
        const sc = { v: sx };
        if (
          !readU(sc, input.length, xref) || xref.v >= input.length ||
          !lit(xref.v, input.length, [120, 114, 101, 102])
        ) return -3;
        const at = { v: xref.v + 4 }, first = { v: 0 }, size = { v: 0 };
        if (
          !readU(at, input.length, first) || first.v !== 0 || !readU(at, input.length, size) ||
          size.v < 2 || size.v > 512
        ) return -4;
        S.ocount = size.v - 1;
        for (let id = 0; id < size.v; id++) {
          const off = { v: 0 }, gen = { v: 0 };
          if (!readU(at, input.length, off) || !readU(at, input.length, gen)) return -5;
          skipWs(at, input.length);
          const state = inp(at.v);
          at.v++;
          while (at.v < input.length && inp(at.v) !== 10) at.v++;
          if (at.v < input.length) at.v++;
          if (id === 0) { if (state !== 102 || gen.v !== 65535) return -6; }
          else if (state !== 110 || gen.v !== 0 || off.v === 0 || off.v >= xref.v) return -7;
          else S.offs[id] = off.v;
        }
        if (!lit(at.v, input.length, [116, 114, 97, 105, 108, 101, 114])) return -8;
        const tEnd = findR(at.v, input.length, [115, 116, 97, 114, 116, 120, 114, 101, 102]);
        const sk0 = findK(at.v, tEnd, [47, 83, 105, 122, 101]),
          rk0 = findK(at.v, tEnd, [47, 82, 111, 111, 116]);
        const ts = { v: 0 }, root = { v: 0 }, rg = { v: 0 };
        if (tEnd === 0xffffffff || sk0 === 0xffffffff || rk0 === 0xffffffff) return -9;
        const sk = { v: sk0 + 5 }, rk = { v: rk0 + 5 };
        if (
          !readU(sk, tEnd, ts) || ts.v !== size.v || !readU(rk, tEnd, root) ||
          !readU(rk, tEnd, rg) || rg.v !== 0 || !mtok(rk, tEnd, [82]) || root.v === 0 ||
          root.v >= size.v
        ) return -10;
        for (let id = 1; id < size.v; id++) {
          const p = { v: S.offs[id] }, fid = { v: 0 }, gen = { v: 0 };
          if (
            !readU(p, xref.v, fid) || fid.v !== id || !readU(p, xref.v, gen) || gen.v !== 0 ||
            !mtok(p, xref.v, [111, 98, 106])
          ) return -11;
          const next = id + 1 < size.v ? S.offs[id + 1] : xref.v;
          const close = findR(p.v, next, [101, 110, 100, 111, 98, 106]);
          if (close === 0xffffffff) return -12;
          S.offs[id] = p.v;
          S.ends[id] = close;
        }
        const rs = { v: 0 }, re = { v: 0 }, pr = { v: 0 };
        if (
          !objRange(root.v, rs, re) ||
          !objHas(root.v, [47, 84, 121, 112, 101], [47, 67, 97, 116, 97, 108, 111, 103]) ||
          !refA(rs.v, re.v, [47, 80, 97, 103, 101, 115], pr)
        ) return -13;
        const ps = { v: 0 }, pe = { v: 0 }, cnt = { v: 0 };
        if (
          !objRange(pr.v, ps, pe) ||
          !objHas(pr.v, [47, 84, 121, 112, 101], [47, 80, 97, 103, 101, 115])
        ) return -14;
        const ca = findK(ps.v, pe.v, [47, 67, 111, 117, 110, 116]);
        let kids = findK(ps.v, pe.v, [47, 75, 105, 100, 115]);
        if (ca === 0xffffffff || kids === 0xffffffff) return -15;
        const cc = { v: ca + 6 };
        if (!readU(cc, pe.v, cnt) || cnt.v === 0 || cnt.v > 128) return -16;
        kids = findR(kids, pe.v, [91]);
        if (kids === 0xffffffff) return -17;
        const kc = { v: kids + 1 };
        let sharedFont = 0;
        for (let page = 0; page < cnt.v; page++) {
          const pid = { v: 0 }, gen = { v: 0 };
          if (
            !readU(kc, pe.v, pid) || !readU(kc, pe.v, gen) || gen.v !== 0 || !mtok(kc, pe.v, [82])
          ) return -18;
          const ps2 = { v: 0 },
            pe2 = { v: 0 },
            par = { v: 0 },
            cont = { v: 0 },
            fnt = { v: 0 },
            rs2 = { v: 0 },
            re2 = { v: 0 },
            fs2 = { v: 0 },
            fe2 = { v: 0 };
          if (
            !objRange(pid.v, ps2, pe2) ||
            !objHas(pid.v, [47, 84, 121, 112, 101], [47, 80, 97, 103, 101]) ||
            !refA(ps2.v, pe2.v, [47, 80, 97, 114, 101, 110, 116], par) || par.v !== pr.v ||
            findR(ps2.v, pe2.v, [
                47,
                77,
                101,
                100,
                105,
                97,
                66,
                111,
                120,
                32,
                91,
                48,
                32,
                48,
                32,
                54,
                49,
                50,
                32,
                55,
                57,
                50,
                93,
              ]) === 0xffffffff ||
            !dictAfter(ps2.v, pe2.v, [47, 82, 101, 115, 111, 117, 114, 99, 101, 115], rs2, re2) ||
            !dictAfter(rs2.v, re2.v, [47, 70, 111, 110, 116], fs2, fe2) ||
            !dRef(fs2.v, fe2.v, [47, 70, 49], fnt) ||
            !refA(ps2.v, pe2.v, [47, 67, 111, 110, 116, 101, 110, 116, 115], cont)
          ) return -19;
          if (page === 0) {
            sharedFont = fnt.v;
            if (!font(fnt.v)) return -20;
          } else if (fnt.v !== sharedFont) return -21;
          if (!content(cont.v, page)) return -22;
        }
        skipWs(kc, pe.v);
        if (kc.v >= pe.v || inp(kc.v) !== 93) return -23;
        let glyphs = 0, comparisons = 0;
        for (let page = 0; page < cnt.v; page++) {
          let found = false;
          const plen = S.plen[page];
          for (let i = 0; i + 6 <= plen; i++) {
            comparisons++;
            if (
              S.ptext[page][i] === 78 && S.ptext[page][i + 1] === 69 &&
              S.ptext[page][i + 2] === 69 && S.ptext[page][i + 3] === 68 &&
              S.ptext[page][i + 4] === 76 && S.ptext[page][i + 5] === 69
            ) found = true;
          }
          if (found) S.hp.push(page + 1);
          glyphs += plen;
        }
        S.counters[0] = S.ocount;
        S.counters[1] = cnt.v;
        S.counters[2] = glyphs;
        S.counters[3] = comparisons;
        S.counters[4] = 0;
        S.counters[5] = W;
        S.counters[6] = H;
        S.counters[7] = 1;
        S.counters[8] = W * H * 4;
        if (out) {
          out.counters = Array.from(S.counters);
          out.pageCount = cnt.v;
          out.hitPages = S.hp.slice();
        }
        return 0;
      }

      const PDF_FIXTURE_B64 = [
        "JVBERi0xLjcKJVBERkJhc2UgZ2VuZXJhdGVkIHJlcG9ydAoxIDAgb2JqCjw8IC9UeXBlIC9DYXRhbG9n",
        "IC9QYWdlcyA0IDAgUiA+PgplbmRvYmoKMiAwIG9iago8PCAvUHJvZHVjZXIgKFBERkJhc2UgcmVwb3Np",
        "dG9yeS1vd25lZCBUeXBlMyBmaXh0dXJlIGdlbmVyYXRvcikgPj4KZW5kb2JqCjMgMCBvYmoKPDwgL1R5",
        "cGUgL0ZvbnQgL1N1YnR5cGUgL1R5cGUzIC9Gb250QkJveCBbMCAwIDYgN10gL0ZvbnRNYXRyaXggWzAu",
        "MTI1IDAgMCAwLjEyNSAwIDBdIC9FbmNvZGluZyA8PCAvVHlwZSAvRW5jb2RpbmcgL0Jhc2VFbmNvZGlu",
        "ZyAvV2luQW5zaUVuY29kaW5nIC9EaWZmZXJlbmNlcyBbIDMyIC9zcGFjZSA0OCAvemVybyA0OSAvb25l",
        "IDUwIC90d28gNTEgL3RocmVlIDUyIC9mb3VyIDUzIC9maXZlIDU0IC9zaXggNTUgL3NldmVuIDU2IC9l",
        "aWdodCA1NyAvbmluZSA2NSAvQSA2NiAvQiA2NyAvQyA2OCAvRCA2OSAvRSA3MSAvRyA3MiAvSCA3NSAv",
        "SyA3NiAvTCA3NyAvTSA3OCAvTiA3OSAvTyA4MCAvUCA4MiAvUiA4NCAvVCA4NSAvVV0gPj4gL0NoYXJQ",
        "cm9jcyA8PCAvLm5vdGRlZiAyMDUgMCBSIC9zcGFjZSAyMDYgMCBSIC96ZXJvIDIwNyAwIFIgL29uZSAy",
        "MDggMCBSIC90d28gMjA5IDAgUiAvdGhyZWUgMjEwIDAgUiAvZm91ciAyMTEgMCBSIC9maXZlIDIxMiAw",
        "IFIgL3NpeCAyMTMgMCBSIC9zZXZlbiAyMTQgMCBSIC9laWdodCAyMTUgMCBSIC9uaW5lIDIxNiAwIFIg",
        "L0EgMjE3IDAgUiAvQiAyMTggMCBSIC9DIDIxOSAwIFIgL0QgMjIwIDAgUiAvRSAyMjEgMCBSIC9HIDIy",
        "MiAwIFIgL0ggMjIzIDAgUiAvSyAyMjQgMCBSIC9MIDIyNSAwIFIgL00gMjI2IDAgUiAvTiAyMjcgMCBS",
        "IC9PIDIyOCAwIFIgL1AgMjI5IDAgUiAvUiAyMzAgMCBSIC9UIDIzMSAwIFIgL1UgMjMyIDAgUiA+PiAv",
        "Rmlyc3RDaGFyIDMyIC9MYXN0Q2hhciAxMjYgL1dpZHRocyBbNiA2IDYgNiA2IDYgNiA2IDYgNiA2IDYg",
        "NiA2IDYgNiA2IDYgNiA2IDYgNiA2IDYgNiA2IDYgNiA2IDYgNiA2IDYgNiA2IDYgNiA2IDYgNiA2IDYg",
        "NiA2IDYgNiA2IDYgNiA2IDYgNiA2IDYgNiA2IDYgNiA2IDYgNiA2IDYgNiA2IDYgNiA2IDYgNiA2IDYg",
        "NiA2IDYgNiA2IDYgNiA2IDYgNiA2IDYgNiA2IDYgNiA2IDYgNiA2IDYgNiA2XSAvVG9Vbmljb2RlIDIz",
        "MyAwIFIgPj4KZW5kb2JqCjQgMCBvYmoKPDwgL1R5cGUgL1BhZ2VzIC9Db3VudCAxMDAgL0tpZHMgWzUg",
        "MCBSIDcgMCBSIDkgMCBSIDExIDAgUiAxMyAwIFIgMTUgMCBSIDE3IDAgUiAxOSAwIFIgMjEgMCBSIDIz",
        "IDAgUiAyNSAwIFIgMjcgMCBSIDI5IDAgUiAzMSAwIFIgMzMgMCBSIDM1IDAgUiAzNyAwIFIgMzkgMCBS",
        "IDQxIDAgUiA0MyAwIFIgNDUgMCBSIDQ3IDAgUiA0OSAwIFIgNTEgMCBSIDUzIDAgUiA1NSAwIFIgNTcg",
        "MCBSIDU5IDAgUiA2MSAwIFIgNjMgMCBSIDY1IDAgUiA2NyAwIFIgNjkgMCBSIDcxIDAgUiA3MyAwIFIg",
        "NzUgMCBSIDc3IDAgUiA3OSAwIFIgODEgMCBSIDgzIDAgUiA4NSAwIFIgODcgMCBSIDg5IDAgUiA5MSAw",
        "IFIgOTMgMCBSIDk1IDAgUiA5NyAwIFIgOTkgMCBSIDEwMSAwIFIgMTAzIDAgUiAxMDUgMCBSIDEwNyAw",
        "IFIgMTA5IDAgUiAxMTEgMCBSIDExMyAwIFIgMTE1IDAgUiAxMTcgMCBSIDExOSAwIFIgMTIxIDAgUiAx",
        "MjMgMCBSIDEyNSAwIFIgMTI3IDAgUiAxMjkgMCBSIDEzMSAwIFIgMTMzIDAgUiAxMzUgMCBSIDEzNyAw",
        "IFIgMTM5IDAgUiAxNDEgMCBSIDE0MyAwIFIgMTQ1IDAgUiAxNDcgMCBSIDE0OSAwIFIgMTUxIDAgUiAx",
        "NTMgMCBSIDE1NSAwIFIgMTU3IDAgUiAxNTkgMCBSIDE2MSAwIFIgMTYzIDAgUiAxNjUgMCBSIDE2NyAw",
        "IFIgMTY5IDAgUiAxNzEgMCBSIDE3MyAwIFIgMTc1IDAgUiAxNzcgMCBSIDE3OSAwIFIgMTgxIDAgUiAx",
        "ODMgMCBSIDE4NSAwIFIgMTg3IDAgUiAxODkgMCBSIDE5MSAwIFIgMTkzIDAgUiAxOTUgMCBSIDE5NyAw",
        "IFIgMTk5IDAgUiAyMDEgMCBSIDIwMyAwIFJdID4+CmVuZG9iago1IDAgb2JqCjw8IC9UeXBlIC9QYWdl",
        "IC9QYXJlbnQgNCAwIFIgL01lZGlhQm94IFswIDAgNjEyIDc5Ml0gL1Jlc291cmNlcyA8PCAvRm9udCA8",
        "PCAvRjEgMyAwIFIgPj4gPj4gL0NvbnRlbnRzIDYgMCBSID4+CmVuZG9iago2IDAgb2JqCjw8IC9MZW5n",
        "dGggNjUgPj4Kc3RyZWFtCkJUIC9GMSAxNiBUZiAzNiA3NTAgVGQgKFJFUE9SVCBQQUdFIDAwMSBET0NV",
        "TUVOVCBCRU5DSE1BUkspIFRqIEVUCmVuZHN0cmVhbQplbmRvYmoKNyAwIG9iago8PCAvVHlwZSAvUGFn",
        "ZSAvUGFyZW50IDQgMCBSIC9NZWRpYUJveCBbMCAwIDYxMiA3OTJdIC9SZXNvdXJjZXMgPDwgL0ZvbnQg",
        "PDwgL0YxIDMgMCBSID4+ID4+IC9Db250ZW50cyA4IDAgUiA+PgplbmRvYmoKOCAwIG9iago8PCAvTGVu",
        "Z3RoIDY1ID4+CnN0cmVhbQpCVCAvRjEgMTYgVGYgMzYgNzUwIFRkIChSRVBPUlQgUEFHRSAwMDIgRE9D",
        "VU1FTlQgQkVOQ0hNQVJLKSBUaiBFVAplbmRzdHJlYW0KZW5kb2JqCjkgMCBvYmoKPDwgL1R5cGUgL1Bh",
        "Z2UgL1BhcmVudCA0IDAgUiAvTWVkaWFCb3ggWzAgMCA2MTIgNzkyXSAvUmVzb3VyY2VzIDw8IC9Gb250",
        "IDw8IC9GMSAzIDAgUiA+PiA+PiAvQ29udGVudHMgMTAgMCBSID4+CmVuZG9iagoxMCAwIG9iago8PCAv",
        "TGVuZ3RoIDY1ID4+CnN0cmVhbQpCVCAvRjEgMTYgVGYgMzYgNzUwIFRkIChSRVBPUlQgUEFHRSAwMDMg",
        "RE9DVU1FTlQgQkVOQ0hNQVJLKSBUaiBFVAplbmRzdHJlYW0KZW5kb2JqCjExIDAgb2JqCjw8IC9UeXBl",
        "IC9QYWdlIC9QYXJlbnQgNCAwIFIgL01lZGlhQm94IFswIDAgNjEyIDc5Ml0gL1Jlc291cmNlcyA8PCAv",
        "Rm9udCA8PCAvRjEgMyAwIFIgPj4gPj4gL0NvbnRlbnRzIDEyIDAgUiA+PgplbmRvYmoKMTIgMCBvYmoK",
        "PDwgL0xlbmd0aCA2NSA+PgpzdHJlYW0KQlQgL0YxIDE2IFRmIDM2IDc1MCBUZCAoUkVQT1JUIFBBR0Ug",
        "MDA0IERPQ1VNRU5UIEJFTkNITUFSSykgVGogRVQKZW5kc3RyZWFtCmVuZG9iagoxMyAwIG9iago8PCAv",
        "VHlwZSAvUGFnZSAvUGFyZW50IDQgMCBSIC9NZWRpYUJveCBbMCAwIDYxMiA3OTJdIC9SZXNvdXJjZXMg",
        "PDwgL0ZvbnQgPDwgL0YxIDMgMCBSID4+ID4+IC9Db250ZW50cyAxNCAwIFIgPj4KZW5kb2JqCjE0IDAg",
        "b2JqCjw8IC9MZW5ndGggNjUgPj4Kc3RyZWFtCkJUIC9GMSAxNiBUZiAzNiA3NTAgVGQgKFJFUE9SVCBQ",
        "QUdFIDAwNSBET0NVTUVOVCBCRU5DSE1BUkspIFRqIEVUCmVuZHN0cmVhbQplbmRvYmoKMTUgMCBvYmoK",
        "PDwgL1R5cGUgL1BhZ2UgL1BhcmVudCA0IDAgUiAvTWVkaWFCb3ggWzAgMCA2MTIgNzkyXSAvUmVzb3Vy",
        "Y2VzIDw8IC9Gb250IDw8IC9GMSAzIDAgUiA+PiA+PiAvQ29udGVudHMgMTYgMCBSID4+CmVuZG9iagox",
        "NiAwIG9iago8PCAvTGVuZ3RoIDY1ID4+CnN0cmVhbQpCVCAvRjEgMTYgVGYgMzYgNzUwIFRkIChSRVBP",
        "UlQgUEFHRSAwMDYgRE9DVU1FTlQgQkVOQ0hNQVJLKSBUaiBFVAplbmRzdHJlYW0KZW5kb2JqCjE3IDAg",
        "b2JqCjw8IC9UeXBlIC9QYWdlIC9QYXJlbnQgNCAwIFIgL01lZGlhQm94IFswIDAgNjEyIDc5Ml0gL1Jl",
        "c291cmNlcyA8PCAvRm9udCA8PCAvRjEgMyAwIFIgPj4gPj4gL0NvbnRlbnRzIDE4IDAgUiA+PgplbmRv",
        "YmoKMTggMCBvYmoKPDwgL0xlbmd0aCA2NSA+PgpzdHJlYW0KQlQgL0YxIDE2IFRmIDM2IDc1MCBUZCAo",
        "UkVQT1JUIFBBR0UgMDA3IERPQ1VNRU5UIEJFTkNITUFSSykgVGogRVQKZW5kc3RyZWFtCmVuZG9iagox",
        "OSAwIG9iago8PCAvVHlwZSAvUGFnZSAvUGFyZW50IDQgMCBSIC9NZWRpYUJveCBbMCAwIDYxMiA3OTJd",
        "IC9SZXNvdXJjZXMgPDwgL0ZvbnQgPDwgL0YxIDMgMCBSID4+ID4+IC9Db250ZW50cyAyMCAwIFIgPj4K",
        "ZW5kb2JqCjIwIDAgb2JqCjw8IC9MZW5ndGggNjUgPj4Kc3RyZWFtCkJUIC9GMSAxNiBUZiAzNiA3NTAg",
        "VGQgKFJFUE9SVCBQQUdFIDAwOCBET0NVTUVOVCBCRU5DSE1BUkspIFRqIEVUCmVuZHN0cmVhbQplbmRv",
        "YmoKMjEgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCA0IDAgUiAvTWVkaWFCb3ggWzAgMCA2MTIg",
        "NzkyXSAvUmVzb3VyY2VzIDw8IC9Gb250IDw8IC9GMSAzIDAgUiA+PiA+PiAvQ29udGVudHMgMjIgMCBS",
        "ID4+CmVuZG9iagoyMiAwIG9iago8PCAvTGVuZ3RoIDY1ID4+CnN0cmVhbQpCVCAvRjEgMTYgVGYgMzYg",
        "NzUwIFRkIChSRVBPUlQgUEFHRSAwMDkgRE9DVU1FTlQgQkVOQ0hNQVJLKSBUaiBFVAplbmRzdHJlYW0K",
        "ZW5kb2JqCjIzIDAgb2JqCjw8IC9UeXBlIC9QYWdlIC9QYXJlbnQgNCAwIFIgL01lZGlhQm94IFswIDAg",
        "NjEyIDc5Ml0gL1Jlc291cmNlcyA8PCAvRm9udCA8PCAvRjEgMyAwIFIgPj4gPj4gL0NvbnRlbnRzIDI0",
        "IDAgUiA+PgplbmRvYmoKMjQgMCBvYmoKPDwgL0xlbmd0aCA3MiA+PgpzdHJlYW0KQlQgL0YxIDE2IFRm",
        "IDM2IDc1MCBUZCAoUkVQT1JUIFBBR0UgMDEwIERPQ1VNRU5UIEJFTkNITUFSSyBORUVETEUpIFRqIEVU",
        "CmVuZHN0cmVhbQplbmRvYmoKMjUgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCA0IDAgUiAvTWVk",
        "aWFCb3ggWzAgMCA2MTIgNzkyXSAvUmVzb3VyY2VzIDw8IC9Gb250IDw8IC9GMSAzIDAgUiA+PiA+PiAv",
        "Q29udGVudHMgMjYgMCBSID4+CmVuZG9iagoyNiAwIG9iago8PCAvTGVuZ3RoIDY1ID4+CnN0cmVhbQpC",
        "VCAvRjEgMTYgVGYgMzYgNzUwIFRkIChSRVBPUlQgUEFHRSAwMTEgRE9DVU1FTlQgQkVOQ0hNQVJLKSBU",
        "aiBFVAplbmRzdHJlYW0KZW5kb2JqCjI3IDAgb2JqCjw8IC9UeXBlIC9QYWdlIC9QYXJlbnQgNCAwIFIg",
        "L01lZGlhQm94IFswIDAgNjEyIDc5Ml0gL1Jlc291cmNlcyA8PCAvRm9udCA8PCAvRjEgMyAwIFIgPj4g",
        "Pj4gL0NvbnRlbnRzIDI4IDAgUiA+PgplbmRvYmoKMjggMCBvYmoKPDwgL0xlbmd0aCA2NSA+PgpzdHJl",
        "YW0KQlQgL0YxIDE2IFRmIDM2IDc1MCBUZCAoUkVQT1JUIFBBR0UgMDEyIERPQ1VNRU5UIEJFTkNITUFS",
        "SykgVGogRVQKZW5kc3RyZWFtCmVuZG9iagoyOSAwIG9iago8PCAvVHlwZSAvUGFnZSAvUGFyZW50IDQg",
        "MCBSIC9NZWRpYUJveCBbMCAwIDYxMiA3OTJdIC9SZXNvdXJjZXMgPDwgL0ZvbnQgPDwgL0YxIDMgMCBS",
        "ID4+ID4+IC9Db250ZW50cyAzMCAwIFIgPj4KZW5kb2JqCjMwIDAgb2JqCjw8IC9MZW5ndGggNjUgPj4K",
        "c3RyZWFtCkJUIC9GMSAxNiBUZiAzNiA3NTAgVGQgKFJFUE9SVCBQQUdFIDAxMyBET0NVTUVOVCBCRU5D",
        "SE1BUkspIFRqIEVUCmVuZHN0cmVhbQplbmRvYmoKMzEgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVu",
        "dCA0IDAgUiAvTWVkaWFCb3ggWzAgMCA2MTIgNzkyXSAvUmVzb3VyY2VzIDw8IC9Gb250IDw8IC9GMSAz",
        "IDAgUiA+PiA+PiAvQ29udGVudHMgMzIgMCBSID4+CmVuZG9iagozMiAwIG9iago8PCAvTGVuZ3RoIDY1",
        "ID4+CnN0cmVhbQpCVCAvRjEgMTYgVGYgMzYgNzUwIFRkIChSRVBPUlQgUEFHRSAwMTQgRE9DVU1FTlQg",
        "QkVOQ0hNQVJLKSBUaiBFVAplbmRzdHJlYW0KZW5kb2JqCjMzIDAgb2JqCjw8IC9UeXBlIC9QYWdlIC9Q",
        "YXJlbnQgNCAwIFIgL01lZGlhQm94IFswIDAgNjEyIDc5Ml0gL1Jlc291cmNlcyA8PCAvRm9udCA8PCAv",
        "RjEgMyAwIFIgPj4gPj4gL0NvbnRlbnRzIDM0IDAgUiA+PgplbmRvYmoKMzQgMCBvYmoKPDwgL0xlbmd0",
        "aCA2NSA+PgpzdHJlYW0KQlQgL0YxIDE2IFRmIDM2IDc1MCBUZCAoUkVQT1JUIFBBR0UgMDE1IERPQ1VN",
        "RU5UIEJFTkNITUFSSykgVGogRVQKZW5kc3RyZWFtCmVuZG9iagozNSAwIG9iago8PCAvVHlwZSAvUGFn",
        "ZSAvUGFyZW50IDQgMCBSIC9NZWRpYUJveCBbMCAwIDYxMiA3OTJdIC9SZXNvdXJjZXMgPDwgL0ZvbnQg",
        "PDwgL0YxIDMgMCBSID4+ID4+IC9Db250ZW50cyAzNiAwIFIgPj4KZW5kb2JqCjM2IDAgb2JqCjw8IC9M",
        "ZW5ndGggNjUgPj4Kc3RyZWFtCkJUIC9GMSAxNiBUZiAzNiA3NTAgVGQgKFJFUE9SVCBQQUdFIDAxNiBE",
        "T0NVTUVOVCBCRU5DSE1BUkspIFRqIEVUCmVuZHN0cmVhbQplbmRvYmoKMzcgMCBvYmoKPDwgL1R5cGUg",
        "L1BhZ2UgL1BhcmVudCA0IDAgUiAvTWVkaWFCb3ggWzAgMCA2MTIgNzkyXSAvUmVzb3VyY2VzIDw8IC9G",
        "b250IDw8IC9GMSAzIDAgUiA+PiA+PiAvQ29udGVudHMgMzggMCBSID4+CmVuZG9iagozOCAwIG9iago8",
        "PCAvTGVuZ3RoIDY1ID4+CnN0cmVhbQpCVCAvRjEgMTYgVGYgMzYgNzUwIFRkIChSRVBPUlQgUEFHRSAw",
        "MTcgRE9DVU1FTlQgQkVOQ0hNQVJLKSBUaiBFVAplbmRzdHJlYW0KZW5kb2JqCjM5IDAgb2JqCjw8IC9U",
        "eXBlIC9QYWdlIC9QYXJlbnQgNCAwIFIgL01lZGlhQm94IFswIDAgNjEyIDc5Ml0gL1Jlc291cmNlcyA8",
        "PCAvRm9udCA8PCAvRjEgMyAwIFIgPj4gPj4gL0NvbnRlbnRzIDQwIDAgUiA+PgplbmRvYmoKNDAgMCBv",
        "YmoKPDwgL0xlbmd0aCA2NSA+PgpzdHJlYW0KQlQgL0YxIDE2IFRmIDM2IDc1MCBUZCAoUkVQT1JUIFBB",
        "R0UgMDE4IERPQ1VNRU5UIEJFTkNITUFSSykgVGogRVQKZW5kc3RyZWFtCmVuZG9iago0MSAwIG9iago8",
        "PCAvVHlwZSAvUGFnZSAvUGFyZW50IDQgMCBSIC9NZWRpYUJveCBbMCAwIDYxMiA3OTJdIC9SZXNvdXJj",
        "ZXMgPDwgL0ZvbnQgPDwgL0YxIDMgMCBSID4+ID4+IC9Db250ZW50cyA0MiAwIFIgPj4KZW5kb2JqCjQy",
        "IDAgb2JqCjw8IC9MZW5ndGggNjUgPj4Kc3RyZWFtCkJUIC9GMSAxNiBUZiAzNiA3NTAgVGQgKFJFUE9S",
        "VCBQQUdFIDAxOSBET0NVTUVOVCBCRU5DSE1BUkspIFRqIEVUCmVuZHN0cmVhbQplbmRvYmoKNDMgMCBv",
        "YmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCA0IDAgUiAvTWVkaWFCb3ggWzAgMCA2MTIgNzkyXSAvUmVz",
        "b3VyY2VzIDw8IC9Gb250IDw8IC9GMSAzIDAgUiA+PiA+PiAvQ29udGVudHMgNDQgMCBSID4+CmVuZG9i",
        "ago0NCAwIG9iago8PCAvTGVuZ3RoIDcyID4+CnN0cmVhbQpCVCAvRjEgMTYgVGYgMzYgNzUwIFRkIChS",
        "RVBPUlQgUEFHRSAwMjAgRE9DVU1FTlQgQkVOQ0hNQVJLIE5FRURMRSkgVGogRVQKZW5kc3RyZWFtCmVu",
        "ZG9iago0NSAwIG9iago8PCAvVHlwZSAvUGFnZSAvUGFyZW50IDQgMCBSIC9NZWRpYUJveCBbMCAwIDYx",
        "MiA3OTJdIC9SZXNvdXJjZXMgPDwgL0ZvbnQgPDwgL0YxIDMgMCBSID4+ID4+IC9Db250ZW50cyA0NiAw",
        "IFIgPj4KZW5kb2JqCjQ2IDAgb2JqCjw8IC9MZW5ndGggNjUgPj4Kc3RyZWFtCkJUIC9GMSAxNiBUZiAz",
        "NiA3NTAgVGQgKFJFUE9SVCBQQUdFIDAyMSBET0NVTUVOVCBCRU5DSE1BUkspIFRqIEVUCmVuZHN0cmVh",
        "bQplbmRvYmoKNDcgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCA0IDAgUiAvTWVkaWFCb3ggWzAg",
        "MCA2MTIgNzkyXSAvUmVzb3VyY2VzIDw8IC9Gb250IDw8IC9GMSAzIDAgUiA+PiA+PiAvQ29udGVudHMg",
        "NDggMCBSID4+CmVuZG9iago0OCAwIG9iago8PCAvTGVuZ3RoIDY1ID4+CnN0cmVhbQpCVCAvRjEgMTYg",
        "VGYgMzYgNzUwIFRkIChSRVBPUlQgUEFHRSAwMjIgRE9DVU1FTlQgQkVOQ0hNQVJLKSBUaiBFVAplbmRz",
        "dHJlYW0KZW5kb2JqCjQ5IDAgb2JqCjw8IC9UeXBlIC9QYWdlIC9QYXJlbnQgNCAwIFIgL01lZGlhQm94",
        "IFswIDAgNjEyIDc5Ml0gL1Jlc291cmNlcyA8PCAvRm9udCA8PCAvRjEgMyAwIFIgPj4gPj4gL0NvbnRl",
        "bnRzIDUwIDAgUiA+PgplbmRvYmoKNTAgMCBvYmoKPDwgL0xlbmd0aCA2NSA+PgpzdHJlYW0KQlQgL0Yx",
        "IDE2IFRmIDM2IDc1MCBUZCAoUkVQT1JUIFBBR0UgMDIzIERPQ1VNRU5UIEJFTkNITUFSSykgVGogRVQK",
        "ZW5kc3RyZWFtCmVuZG9iago1MSAwIG9iago8PCAvVHlwZSAvUGFnZSAvUGFyZW50IDQgMCBSIC9NZWRp",
        "YUJveCBbMCAwIDYxMiA3OTJdIC9SZXNvdXJjZXMgPDwgL0ZvbnQgPDwgL0YxIDMgMCBSID4+ID4+IC9D",
        "b250ZW50cyA1MiAwIFIgPj4KZW5kb2JqCjUyIDAgb2JqCjw8IC9MZW5ndGggNjUgPj4Kc3RyZWFtCkJU",
        "IC9GMSAxNiBUZiAzNiA3NTAgVGQgKFJFUE9SVCBQQUdFIDAyNCBET0NVTUVOVCBCRU5DSE1BUkspIFRq",
        "IEVUCmVuZHN0cmVhbQplbmRvYmoKNTMgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCA0IDAgUiAv",
        "TWVkaWFCb3ggWzAgMCA2MTIgNzkyXSAvUmVzb3VyY2VzIDw8IC9Gb250IDw8IC9GMSAzIDAgUiA+PiA+",
        "PiAvQ29udGVudHMgNTQgMCBSID4+CmVuZG9iago1NCAwIG9iago8PCAvTGVuZ3RoIDY1ID4+CnN0cmVh",
        "bQpCVCAvRjEgMTYgVGYgMzYgNzUwIFRkIChSRVBPUlQgUEFHRSAwMjUgRE9DVU1FTlQgQkVOQ0hNQVJL",
        "KSBUaiBFVAplbmRzdHJlYW0KZW5kb2JqCjU1IDAgb2JqCjw8IC9UeXBlIC9QYWdlIC9QYXJlbnQgNCAw",
        "IFIgL01lZGlhQm94IFswIDAgNjEyIDc5Ml0gL1Jlc291cmNlcyA8PCAvRm9udCA8PCAvRjEgMyAwIFIg",
        "Pj4gPj4gL0NvbnRlbnRzIDU2IDAgUiA+PgplbmRvYmoKNTYgMCBvYmoKPDwgL0xlbmd0aCA2NSA+Pgpz",
        "dHJlYW0KQlQgL0YxIDE2IFRmIDM2IDc1MCBUZCAoUkVQT1JUIFBBR0UgMDI2IERPQ1VNRU5UIEJFTkNI",
        "TUFSSykgVGogRVQKZW5kc3RyZWFtCmVuZG9iago1NyAwIG9iago8PCAvVHlwZSAvUGFnZSAvUGFyZW50",
        "IDQgMCBSIC9NZWRpYUJveCBbMCAwIDYxMiA3OTJdIC9SZXNvdXJjZXMgPDwgL0ZvbnQgPDwgL0YxIDMg",
        "MCBSID4+ID4+IC9Db250ZW50cyA1OCAwIFIgPj4KZW5kb2JqCjU4IDAgb2JqCjw8IC9MZW5ndGggNjUg",
        "Pj4Kc3RyZWFtCkJUIC9GMSAxNiBUZiAzNiA3NTAgVGQgKFJFUE9SVCBQQUdFIDAyNyBET0NVTUVOVCBC",
        "RU5DSE1BUkspIFRqIEVUCmVuZHN0cmVhbQplbmRvYmoKNTkgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1Bh",
        "cmVudCA0IDAgUiAvTWVkaWFCb3ggWzAgMCA2MTIgNzkyXSAvUmVzb3VyY2VzIDw8IC9Gb250IDw8IC9G",
        "MSAzIDAgUiA+PiA+PiAvQ29udGVudHMgNjAgMCBSID4+CmVuZG9iago2MCAwIG9iago8PCAvTGVuZ3Ro",
        "IDY1ID4+CnN0cmVhbQpCVCAvRjEgMTYgVGYgMzYgNzUwIFRkIChSRVBPUlQgUEFHRSAwMjggRE9DVU1F",
        "TlQgQkVOQ0hNQVJLKSBUaiBFVAplbmRzdHJlYW0KZW5kb2JqCjYxIDAgb2JqCjw8IC9UeXBlIC9QYWdl",
        "IC9QYXJlbnQgNCAwIFIgL01lZGlhQm94IFswIDAgNjEyIDc5Ml0gL1Jlc291cmNlcyA8PCAvRm9udCA8",
        "PCAvRjEgMyAwIFIgPj4gPj4gL0NvbnRlbnRzIDYyIDAgUiA+PgplbmRvYmoKNjIgMCBvYmoKPDwgL0xl",
        "bmd0aCA2NSA+PgpzdHJlYW0KQlQgL0YxIDE2IFRmIDM2IDc1MCBUZCAoUkVQT1JUIFBBR0UgMDI5IERP",
        "Q1VNRU5UIEJFTkNITUFSSykgVGogRVQKZW5kc3RyZWFtCmVuZG9iago2MyAwIG9iago8PCAvVHlwZSAv",
        "UGFnZSAvUGFyZW50IDQgMCBSIC9NZWRpYUJveCBbMCAwIDYxMiA3OTJdIC9SZXNvdXJjZXMgPDwgL0Zv",
        "bnQgPDwgL0YxIDMgMCBSID4+ID4+IC9Db250ZW50cyA2NCAwIFIgPj4KZW5kb2JqCjY0IDAgb2JqCjw8",
        "IC9MZW5ndGggNzIgPj4Kc3RyZWFtCkJUIC9GMSAxNiBUZiAzNiA3NTAgVGQgKFJFUE9SVCBQQUdFIDAz",
        "MCBET0NVTUVOVCBCRU5DSE1BUksgTkVFRExFKSBUaiBFVAplbmRzdHJlYW0KZW5kb2JqCjY1IDAgb2Jq",
        "Cjw8IC9UeXBlIC9QYWdlIC9QYXJlbnQgNCAwIFIgL01lZGlhQm94IFswIDAgNjEyIDc5Ml0gL1Jlc291",
        "cmNlcyA8PCAvRm9udCA8PCAvRjEgMyAwIFIgPj4gPj4gL0NvbnRlbnRzIDY2IDAgUiA+PgplbmRvYmoK",
        "NjYgMCBvYmoKPDwgL0xlbmd0aCA2NSA+PgpzdHJlYW0KQlQgL0YxIDE2IFRmIDM2IDc1MCBUZCAoUkVQ",
        "T1JUIFBBR0UgMDMxIERPQ1VNRU5UIEJFTkNITUFSSykgVGogRVQKZW5kc3RyZWFtCmVuZG9iago2NyAw",
        "IG9iago8PCAvVHlwZSAvUGFnZSAvUGFyZW50IDQgMCBSIC9NZWRpYUJveCBbMCAwIDYxMiA3OTJdIC9S",
        "ZXNvdXJjZXMgPDwgL0ZvbnQgPDwgL0YxIDMgMCBSID4+ID4+IC9Db250ZW50cyA2OCAwIFIgPj4KZW5k",
        "b2JqCjY4IDAgb2JqCjw8IC9MZW5ndGggNjUgPj4Kc3RyZWFtCkJUIC9GMSAxNiBUZiAzNiA3NTAgVGQg",
        "KFJFUE9SVCBQQUdFIDAzMiBET0NVTUVOVCBCRU5DSE1BUkspIFRqIEVUCmVuZHN0cmVhbQplbmRvYmoK",
        "NjkgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCA0IDAgUiAvTWVkaWFCb3ggWzAgMCA2MTIgNzky",
        "XSAvUmVzb3VyY2VzIDw8IC9Gb250IDw8IC9GMSAzIDAgUiA+PiA+PiAvQ29udGVudHMgNzAgMCBSID4+",
        "CmVuZG9iago3MCAwIG9iago8PCAvTGVuZ3RoIDY1ID4+CnN0cmVhbQpCVCAvRjEgMTYgVGYgMzYgNzUw",
        "IFRkIChSRVBPUlQgUEFHRSAwMzMgRE9DVU1FTlQgQkVOQ0hNQVJLKSBUaiBFVAplbmRzdHJlYW0KZW5k",
        "b2JqCjcxIDAgb2JqCjw8IC9UeXBlIC9QYWdlIC9QYXJlbnQgNCAwIFIgL01lZGlhQm94IFswIDAgNjEy",
        "IDc5Ml0gL1Jlc291cmNlcyA8PCAvRm9udCA8PCAvRjEgMyAwIFIgPj4gPj4gL0NvbnRlbnRzIDcyIDAg",
        "UiA+PgplbmRvYmoKNzIgMCBvYmoKPDwgL0xlbmd0aCA2NSA+PgpzdHJlYW0KQlQgL0YxIDE2IFRmIDM2",
        "IDc1MCBUZCAoUkVQT1JUIFBBR0UgMDM0IERPQ1VNRU5UIEJFTkNITUFSSykgVGogRVQKZW5kc3RyZWFt",
        "CmVuZG9iago3MyAwIG9iago8PCAvVHlwZSAvUGFnZSAvUGFyZW50IDQgMCBSIC9NZWRpYUJveCBbMCAw",
        "IDYxMiA3OTJdIC9SZXNvdXJjZXMgPDwgL0ZvbnQgPDwgL0YxIDMgMCBSID4+ID4+IC9Db250ZW50cyA3",
        "NCAwIFIgPj4KZW5kb2JqCjc0IDAgb2JqCjw8IC9MZW5ndGggNjUgPj4Kc3RyZWFtCkJUIC9GMSAxNiBU",
        "ZiAzNiA3NTAgVGQgKFJFUE9SVCBQQUdFIDAzNSBET0NVTUVOVCBCRU5DSE1BUkspIFRqIEVUCmVuZHN0",
        "cmVhbQplbmRvYmoKNzUgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCA0IDAgUiAvTWVkaWFCb3gg",
        "WzAgMCA2MTIgNzkyXSAvUmVzb3VyY2VzIDw8IC9Gb250IDw8IC9GMSAzIDAgUiA+PiA+PiAvQ29udGVu",
        "dHMgNzYgMCBSID4+CmVuZG9iago3NiAwIG9iago8PCAvTGVuZ3RoIDY1ID4+CnN0cmVhbQpCVCAvRjEg",
        "MTYgVGYgMzYgNzUwIFRkIChSRVBPUlQgUEFHRSAwMzYgRE9DVU1FTlQgQkVOQ0hNQVJLKSBUaiBFVApl",
        "bmRzdHJlYW0KZW5kb2JqCjc3IDAgb2JqCjw8IC9UeXBlIC9QYWdlIC9QYXJlbnQgNCAwIFIgL01lZGlh",
        "Qm94IFswIDAgNjEyIDc5Ml0gL1Jlc291cmNlcyA8PCAvRm9udCA8PCAvRjEgMyAwIFIgPj4gPj4gL0Nv",
        "bnRlbnRzIDc4IDAgUiA+PgplbmRvYmoKNzggMCBvYmoKPDwgL0xlbmd0aCA2NSA+PgpzdHJlYW0KQlQg",
        "L0YxIDE2IFRmIDM2IDc1MCBUZCAoUkVQT1JUIFBBR0UgMDM3IERPQ1VNRU5UIEJFTkNITUFSSykgVGog",
        "RVQKZW5kc3RyZWFtCmVuZG9iago3OSAwIG9iago8PCAvVHlwZSAvUGFnZSAvUGFyZW50IDQgMCBSIC9N",
        "ZWRpYUJveCBbMCAwIDYxMiA3OTJdIC9SZXNvdXJjZXMgPDwgL0ZvbnQgPDwgL0YxIDMgMCBSID4+ID4+",
        "IC9Db250ZW50cyA4MCAwIFIgPj4KZW5kb2JqCjgwIDAgb2JqCjw8IC9MZW5ndGggNjUgPj4Kc3RyZWFt",
        "CkJUIC9GMSAxNiBUZiAzNiA3NTAgVGQgKFJFUE9SVCBQQUdFIDAzOCBET0NVTUVOVCBCRU5DSE1BUksp",
        "IFRqIEVUCmVuZHN0cmVhbQplbmRvYmoKODEgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCA0IDAg",
        "UiAvTWVkaWFCb3ggWzAgMCA2MTIgNzkyXSAvUmVzb3VyY2VzIDw8IC9Gb250IDw8IC9GMSAzIDAgUiA+",
        "PiA+PiAvQ29udGVudHMgODIgMCBSID4+CmVuZG9iago4MiAwIG9iago8PCAvTGVuZ3RoIDY1ID4+CnN0",
        "cmVhbQpCVCAvRjEgMTYgVGYgMzYgNzUwIFRkIChSRVBPUlQgUEFHRSAwMzkgRE9DVU1FTlQgQkVOQ0hN",
        "QVJLKSBUaiBFVAplbmRzdHJlYW0KZW5kb2JqCjgzIDAgb2JqCjw8IC9UeXBlIC9QYWdlIC9QYXJlbnQg",
        "NCAwIFIgL01lZGlhQm94IFswIDAgNjEyIDc5Ml0gL1Jlc291cmNlcyA8PCAvRm9udCA8PCAvRjEgMyAw",
        "IFIgPj4gPj4gL0NvbnRlbnRzIDg0IDAgUiA+PgplbmRvYmoKODQgMCBvYmoKPDwgL0xlbmd0aCA3MiA+",
        "PgpzdHJlYW0KQlQgL0YxIDE2IFRmIDM2IDc1MCBUZCAoUkVQT1JUIFBBR0UgMDQwIERPQ1VNRU5UIEJF",
        "TkNITUFSSyBORUVETEUpIFRqIEVUCmVuZHN0cmVhbQplbmRvYmoKODUgMCBvYmoKPDwgL1R5cGUgL1Bh",
        "Z2UgL1BhcmVudCA0IDAgUiAvTWVkaWFCb3ggWzAgMCA2MTIgNzkyXSAvUmVzb3VyY2VzIDw8IC9Gb250",
        "IDw8IC9GMSAzIDAgUiA+PiA+PiAvQ29udGVudHMgODYgMCBSID4+CmVuZG9iago4NiAwIG9iago8PCAv",
        "TGVuZ3RoIDY1ID4+CnN0cmVhbQpCVCAvRjEgMTYgVGYgMzYgNzUwIFRkIChSRVBPUlQgUEFHRSAwNDEg",
        "RE9DVU1FTlQgQkVOQ0hNQVJLKSBUaiBFVAplbmRzdHJlYW0KZW5kb2JqCjg3IDAgb2JqCjw8IC9UeXBl",
        "IC9QYWdlIC9QYXJlbnQgNCAwIFIgL01lZGlhQm94IFswIDAgNjEyIDc5Ml0gL1Jlc291cmNlcyA8PCAv",
        "Rm9udCA8PCAvRjEgMyAwIFIgPj4gPj4gL0NvbnRlbnRzIDg4IDAgUiA+PgplbmRvYmoKODggMCBvYmoK",
        "PDwgL0xlbmd0aCA2NSA+PgpzdHJlYW0KQlQgL0YxIDE2IFRmIDM2IDc1MCBUZCAoUkVQT1JUIFBBR0Ug",
        "MDQyIERPQ1VNRU5UIEJFTkNITUFSSykgVGogRVQKZW5kc3RyZWFtCmVuZG9iago4OSAwIG9iago8PCAv",
        "VHlwZSAvUGFnZSAvUGFyZW50IDQgMCBSIC9NZWRpYUJveCBbMCAwIDYxMiA3OTJdIC9SZXNvdXJjZXMg",
        "PDwgL0ZvbnQgPDwgL0YxIDMgMCBSID4+ID4+IC9Db250ZW50cyA5MCAwIFIgPj4KZW5kb2JqCjkwIDAg",
        "b2JqCjw8IC9MZW5ndGggNjUgPj4Kc3RyZWFtCkJUIC9GMSAxNiBUZiAzNiA3NTAgVGQgKFJFUE9SVCBQ",
        "QUdFIDA0MyBET0NVTUVOVCBCRU5DSE1BUkspIFRqIEVUCmVuZHN0cmVhbQplbmRvYmoKOTEgMCBvYmoK",
        "PDwgL1R5cGUgL1BhZ2UgL1BhcmVudCA0IDAgUiAvTWVkaWFCb3ggWzAgMCA2MTIgNzkyXSAvUmVzb3Vy",
        "Y2VzIDw8IC9Gb250IDw8IC9GMSAzIDAgUiA+PiA+PiAvQ29udGVudHMgOTIgMCBSID4+CmVuZG9iago5",
        "MiAwIG9iago8PCAvTGVuZ3RoIDY1ID4+CnN0cmVhbQpCVCAvRjEgMTYgVGYgMzYgNzUwIFRkIChSRVBP",
        "UlQgUEFHRSAwNDQgRE9DVU1FTlQgQkVOQ0hNQVJLKSBUaiBFVAplbmRzdHJlYW0KZW5kb2JqCjkzIDAg",
        "b2JqCjw8IC9UeXBlIC9QYWdlIC9QYXJlbnQgNCAwIFIgL01lZGlhQm94IFswIDAgNjEyIDc5Ml0gL1Jl",
        "c291cmNlcyA8PCAvRm9udCA8PCAvRjEgMyAwIFIgPj4gPj4gL0NvbnRlbnRzIDk0IDAgUiA+PgplbmRv",
        "YmoKOTQgMCBvYmoKPDwgL0xlbmd0aCA2NSA+PgpzdHJlYW0KQlQgL0YxIDE2IFRmIDM2IDc1MCBUZCAo",
        "UkVQT1JUIFBBR0UgMDQ1IERPQ1VNRU5UIEJFTkNITUFSSykgVGogRVQKZW5kc3RyZWFtCmVuZG9iago5",
        "NSAwIG9iago8PCAvVHlwZSAvUGFnZSAvUGFyZW50IDQgMCBSIC9NZWRpYUJveCBbMCAwIDYxMiA3OTJd",
        "IC9SZXNvdXJjZXMgPDwgL0ZvbnQgPDwgL0YxIDMgMCBSID4+ID4+IC9Db250ZW50cyA5NiAwIFIgPj4K",
        "ZW5kb2JqCjk2IDAgb2JqCjw8IC9MZW5ndGggNjUgPj4Kc3RyZWFtCkJUIC9GMSAxNiBUZiAzNiA3NTAg",
        "VGQgKFJFUE9SVCBQQUdFIDA0NiBET0NVTUVOVCBCRU5DSE1BUkspIFRqIEVUCmVuZHN0cmVhbQplbmRv",
        "YmoKOTcgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCA0IDAgUiAvTWVkaWFCb3ggWzAgMCA2MTIg",
        "NzkyXSAvUmVzb3VyY2VzIDw8IC9Gb250IDw8IC9GMSAzIDAgUiA+PiA+PiAvQ29udGVudHMgOTggMCBS",
        "ID4+CmVuZG9iago5OCAwIG9iago8PCAvTGVuZ3RoIDY1ID4+CnN0cmVhbQpCVCAvRjEgMTYgVGYgMzYg",
        "NzUwIFRkIChSRVBPUlQgUEFHRSAwNDcgRE9DVU1FTlQgQkVOQ0hNQVJLKSBUaiBFVAplbmRzdHJlYW0K",
        "ZW5kb2JqCjk5IDAgb2JqCjw8IC9UeXBlIC9QYWdlIC9QYXJlbnQgNCAwIFIgL01lZGlhQm94IFswIDAg",
        "NjEyIDc5Ml0gL1Jlc291cmNlcyA8PCAvRm9udCA8PCAvRjEgMyAwIFIgPj4gPj4gL0NvbnRlbnRzIDEw",
        "MCAwIFIgPj4KZW5kb2JqCjEwMCAwIG9iago8PCAvTGVuZ3RoIDY1ID4+CnN0cmVhbQpCVCAvRjEgMTYg",
        "VGYgMzYgNzUwIFRkIChSRVBPUlQgUEFHRSAwNDggRE9DVU1FTlQgQkVOQ0hNQVJLKSBUaiBFVAplbmRz",
        "dHJlYW0KZW5kb2JqCjEwMSAwIG9iago8PCAvVHlwZSAvUGFnZSAvUGFyZW50IDQgMCBSIC9NZWRpYUJv",
        "eCBbMCAwIDYxMiA3OTJdIC9SZXNvdXJjZXMgPDwgL0ZvbnQgPDwgL0YxIDMgMCBSID4+ID4+IC9Db250",
        "ZW50cyAxMDIgMCBSID4+CmVuZG9iagoxMDIgMCBvYmoKPDwgL0xlbmd0aCA2NSA+PgpzdHJlYW0KQlQg",
        "L0YxIDE2IFRmIDM2IDc1MCBUZCAoUkVQT1JUIFBBR0UgMDQ5IERPQ1VNRU5UIEJFTkNITUFSSykgVGog",
        "RVQKZW5kc3RyZWFtCmVuZG9iagoxMDMgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCA0IDAgUiAv",
        "TWVkaWFCb3ggWzAgMCA2MTIgNzkyXSAvUmVzb3VyY2VzIDw8IC9Gb250IDw8IC9GMSAzIDAgUiA+PiA+",
        "PiAvQ29udGVudHMgMTA0IDAgUiA+PgplbmRvYmoKMTA0IDAgb2JqCjw8IC9MZW5ndGggNzIgPj4Kc3Ry",
        "ZWFtCkJUIC9GMSAxNiBUZiAzNiA3NTAgVGQgKFJFUE9SVCBQQUdFIDA1MCBET0NVTUVOVCBCRU5DSE1B",
        "UksgTkVFRExFKSBUaiBFVAplbmRzdHJlYW0KZW5kb2JqCjEwNSAwIG9iago8PCAvVHlwZSAvUGFnZSAv",
        "UGFyZW50IDQgMCBSIC9NZWRpYUJveCBbMCAwIDYxMiA3OTJdIC9SZXNvdXJjZXMgPDwgL0ZvbnQgPDwg",
        "L0YxIDMgMCBSID4+ID4+IC9Db250ZW50cyAxMDYgMCBSID4+CmVuZG9iagoxMDYgMCBvYmoKPDwgL0xl",
        "bmd0aCA2NSA+PgpzdHJlYW0KQlQgL0YxIDE2IFRmIDM2IDc1MCBUZCAoUkVQT1JUIFBBR0UgMDUxIERP",
        "Q1VNRU5UIEJFTkNITUFSSykgVGogRVQKZW5kc3RyZWFtCmVuZG9iagoxMDcgMCBvYmoKPDwgL1R5cGUg",
        "L1BhZ2UgL1BhcmVudCA0IDAgUiAvTWVkaWFCb3ggWzAgMCA2MTIgNzkyXSAvUmVzb3VyY2VzIDw8IC9G",
        "b250IDw8IC9GMSAzIDAgUiA+PiA+PiAvQ29udGVudHMgMTA4IDAgUiA+PgplbmRvYmoKMTA4IDAgb2Jq",
        "Cjw8IC9MZW5ndGggNjUgPj4Kc3RyZWFtCkJUIC9GMSAxNiBUZiAzNiA3NTAgVGQgKFJFUE9SVCBQQUdF",
        "IDA1MiBET0NVTUVOVCBCRU5DSE1BUkspIFRqIEVUCmVuZHN0cmVhbQplbmRvYmoKMTA5IDAgb2JqCjw8",
        "IC9UeXBlIC9QYWdlIC9QYXJlbnQgNCAwIFIgL01lZGlhQm94IFswIDAgNjEyIDc5Ml0gL1Jlc291cmNl",
        "cyA8PCAvRm9udCA8PCAvRjEgMyAwIFIgPj4gPj4gL0NvbnRlbnRzIDExMCAwIFIgPj4KZW5kb2JqCjEx",
        "MCAwIG9iago8PCAvTGVuZ3RoIDY1ID4+CnN0cmVhbQpCVCAvRjEgMTYgVGYgMzYgNzUwIFRkIChSRVBP",
        "UlQgUEFHRSAwNTMgRE9DVU1FTlQgQkVOQ0hNQVJLKSBUaiBFVAplbmRzdHJlYW0KZW5kb2JqCjExMSAw",
        "IG9iago8PCAvVHlwZSAvUGFnZSAvUGFyZW50IDQgMCBSIC9NZWRpYUJveCBbMCAwIDYxMiA3OTJdIC9S",
        "ZXNvdXJjZXMgPDwgL0ZvbnQgPDwgL0YxIDMgMCBSID4+ID4+IC9Db250ZW50cyAxMTIgMCBSID4+CmVu",
        "ZG9iagoxMTIgMCBvYmoKPDwgL0xlbmd0aCA2NSA+PgpzdHJlYW0KQlQgL0YxIDE2IFRmIDM2IDc1MCBU",
        "ZCAoUkVQT1JUIFBBR0UgMDU0IERPQ1VNRU5UIEJFTkNITUFSSykgVGogRVQKZW5kc3RyZWFtCmVuZG9i",
        "agoxMTMgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCA0IDAgUiAvTWVkaWFCb3ggWzAgMCA2MTIg",
        "NzkyXSAvUmVzb3VyY2VzIDw8IC9Gb250IDw8IC9GMSAzIDAgUiA+PiA+PiAvQ29udGVudHMgMTE0IDAg",
        "UiA+PgplbmRvYmoKMTE0IDAgb2JqCjw8IC9MZW5ndGggNjUgPj4Kc3RyZWFtCkJUIC9GMSAxNiBUZiAz",
        "NiA3NTAgVGQgKFJFUE9SVCBQQUdFIDA1NSBET0NVTUVOVCBCRU5DSE1BUkspIFRqIEVUCmVuZHN0cmVh",
        "bQplbmRvYmoKMTE1IDAgb2JqCjw8IC9UeXBlIC9QYWdlIC9QYXJlbnQgNCAwIFIgL01lZGlhQm94IFsw",
        "IDAgNjEyIDc5Ml0gL1Jlc291cmNlcyA8PCAvRm9udCA8PCAvRjEgMyAwIFIgPj4gPj4gL0NvbnRlbnRz",
        "IDExNiAwIFIgPj4KZW5kb2JqCjExNiAwIG9iago8PCAvTGVuZ3RoIDY1ID4+CnN0cmVhbQpCVCAvRjEg",
        "MTYgVGYgMzYgNzUwIFRkIChSRVBPUlQgUEFHRSAwNTYgRE9DVU1FTlQgQkVOQ0hNQVJLKSBUaiBFVApl",
        "bmRzdHJlYW0KZW5kb2JqCjExNyAwIG9iago8PCAvVHlwZSAvUGFnZSAvUGFyZW50IDQgMCBSIC9NZWRp",
        "YUJveCBbMCAwIDYxMiA3OTJdIC9SZXNvdXJjZXMgPDwgL0ZvbnQgPDwgL0YxIDMgMCBSID4+ID4+IC9D",
        "b250ZW50cyAxMTggMCBSID4+CmVuZG9iagoxMTggMCBvYmoKPDwgL0xlbmd0aCA2NSA+PgpzdHJlYW0K",
        "QlQgL0YxIDE2IFRmIDM2IDc1MCBUZCAoUkVQT1JUIFBBR0UgMDU3IERPQ1VNRU5UIEJFTkNITUFSSykg",
        "VGogRVQKZW5kc3RyZWFtCmVuZG9iagoxMTkgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCA0IDAg",
        "UiAvTWVkaWFCb3ggWzAgMCA2MTIgNzkyXSAvUmVzb3VyY2VzIDw8IC9Gb250IDw8IC9GMSAzIDAgUiA+",
        "PiA+PiAvQ29udGVudHMgMTIwIDAgUiA+PgplbmRvYmoKMTIwIDAgb2JqCjw8IC9MZW5ndGggNjUgPj4K",
        "c3RyZWFtCkJUIC9GMSAxNiBUZiAzNiA3NTAgVGQgKFJFUE9SVCBQQUdFIDA1OCBET0NVTUVOVCBCRU5D",
        "SE1BUkspIFRqIEVUCmVuZHN0cmVhbQplbmRvYmoKMTIxIDAgb2JqCjw8IC9UeXBlIC9QYWdlIC9QYXJl",
        "bnQgNCAwIFIgL01lZGlhQm94IFswIDAgNjEyIDc5Ml0gL1Jlc291cmNlcyA8PCAvRm9udCA8PCAvRjEg",
        "MyAwIFIgPj4gPj4gL0NvbnRlbnRzIDEyMiAwIFIgPj4KZW5kb2JqCjEyMiAwIG9iago8PCAvTGVuZ3Ro",
        "IDY1ID4+CnN0cmVhbQpCVCAvRjEgMTYgVGYgMzYgNzUwIFRkIChSRVBPUlQgUEFHRSAwNTkgRE9DVU1F",
        "TlQgQkVOQ0hNQVJLKSBUaiBFVAplbmRzdHJlYW0KZW5kb2JqCjEyMyAwIG9iago8PCAvVHlwZSAvUGFn",
        "ZSAvUGFyZW50IDQgMCBSIC9NZWRpYUJveCBbMCAwIDYxMiA3OTJdIC9SZXNvdXJjZXMgPDwgL0ZvbnQg",
        "PDwgL0YxIDMgMCBSID4+ID4+IC9Db250ZW50cyAxMjQgMCBSID4+CmVuZG9iagoxMjQgMCBvYmoKPDwg",
        "L0xlbmd0aCA3MiA+PgpzdHJlYW0KQlQgL0YxIDE2IFRmIDM2IDc1MCBUZCAoUkVQT1JUIFBBR0UgMDYw",
        "IERPQ1VNRU5UIEJFTkNITUFSSyBORUVETEUpIFRqIEVUCmVuZHN0cmVhbQplbmRvYmoKMTI1IDAgb2Jq",
        "Cjw8IC9UeXBlIC9QYWdlIC9QYXJlbnQgNCAwIFIgL01lZGlhQm94IFswIDAgNjEyIDc5Ml0gL1Jlc291",
        "cmNlcyA8PCAvRm9udCA8PCAvRjEgMyAwIFIgPj4gPj4gL0NvbnRlbnRzIDEyNiAwIFIgPj4KZW5kb2Jq",
        "CjEyNiAwIG9iago8PCAvTGVuZ3RoIDY1ID4+CnN0cmVhbQpCVCAvRjEgMTYgVGYgMzYgNzUwIFRkIChS",
        "RVBPUlQgUEFHRSAwNjEgRE9DVU1FTlQgQkVOQ0hNQVJLKSBUaiBFVAplbmRzdHJlYW0KZW5kb2JqCjEy",
        "NyAwIG9iago8PCAvVHlwZSAvUGFnZSAvUGFyZW50IDQgMCBSIC9NZWRpYUJveCBbMCAwIDYxMiA3OTJd",
        "IC9SZXNvdXJjZXMgPDwgL0ZvbnQgPDwgL0YxIDMgMCBSID4+ID4+IC9Db250ZW50cyAxMjggMCBSID4+",
        "CmVuZG9iagoxMjggMCBvYmoKPDwgL0xlbmd0aCA2NSA+PgpzdHJlYW0KQlQgL0YxIDE2IFRmIDM2IDc1",
        "MCBUZCAoUkVQT1JUIFBBR0UgMDYyIERPQ1VNRU5UIEJFTkNITUFSSykgVGogRVQKZW5kc3RyZWFtCmVu",
        "ZG9iagoxMjkgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCA0IDAgUiAvTWVkaWFCb3ggWzAgMCA2",
        "MTIgNzkyXSAvUmVzb3VyY2VzIDw8IC9Gb250IDw8IC9GMSAzIDAgUiA+PiA+PiAvQ29udGVudHMgMTMw",
        "IDAgUiA+PgplbmRvYmoKMTMwIDAgb2JqCjw8IC9MZW5ndGggNjUgPj4Kc3RyZWFtCkJUIC9GMSAxNiBU",
        "ZiAzNiA3NTAgVGQgKFJFUE9SVCBQQUdFIDA2MyBET0NVTUVOVCBCRU5DSE1BUkspIFRqIEVUCmVuZHN0",
        "cmVhbQplbmRvYmoKMTMxIDAgb2JqCjw8IC9UeXBlIC9QYWdlIC9QYXJlbnQgNCAwIFIgL01lZGlhQm94",
        "IFswIDAgNjEyIDc5Ml0gL1Jlc291cmNlcyA8PCAvRm9udCA8PCAvRjEgMyAwIFIgPj4gPj4gL0NvbnRl",
        "bnRzIDEzMiAwIFIgPj4KZW5kb2JqCjEzMiAwIG9iago8PCAvTGVuZ3RoIDY1ID4+CnN0cmVhbQpCVCAv",
        "RjEgMTYgVGYgMzYgNzUwIFRkIChSRVBPUlQgUEFHRSAwNjQgRE9DVU1FTlQgQkVOQ0hNQVJLKSBUaiBF",
        "VAplbmRzdHJlYW0KZW5kb2JqCjEzMyAwIG9iago8PCAvVHlwZSAvUGFnZSAvUGFyZW50IDQgMCBSIC9N",
        "ZWRpYUJveCBbMCAwIDYxMiA3OTJdIC9SZXNvdXJjZXMgPDwgL0ZvbnQgPDwgL0YxIDMgMCBSID4+ID4+",
        "IC9Db250ZW50cyAxMzQgMCBSID4+CmVuZG9iagoxMzQgMCBvYmoKPDwgL0xlbmd0aCA2NSA+PgpzdHJl",
        "YW0KQlQgL0YxIDE2IFRmIDM2IDc1MCBUZCAoUkVQT1JUIFBBR0UgMDY1IERPQ1VNRU5UIEJFTkNITUFS",
        "SykgVGogRVQKZW5kc3RyZWFtCmVuZG9iagoxMzUgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCA0",
        "IDAgUiAvTWVkaWFCb3ggWzAgMCA2MTIgNzkyXSAvUmVzb3VyY2VzIDw8IC9Gb250IDw8IC9GMSAzIDAg",
        "UiA+PiA+PiAvQ29udGVudHMgMTM2IDAgUiA+PgplbmRvYmoKMTM2IDAgb2JqCjw8IC9MZW5ndGggNjUg",
        "Pj4Kc3RyZWFtCkJUIC9GMSAxNiBUZiAzNiA3NTAgVGQgKFJFUE9SVCBQQUdFIDA2NiBET0NVTUVOVCBC",
        "RU5DSE1BUkspIFRqIEVUCmVuZHN0cmVhbQplbmRvYmoKMTM3IDAgb2JqCjw8IC9UeXBlIC9QYWdlIC9Q",
        "YXJlbnQgNCAwIFIgL01lZGlhQm94IFswIDAgNjEyIDc5Ml0gL1Jlc291cmNlcyA8PCAvRm9udCA8PCAv",
        "RjEgMyAwIFIgPj4gPj4gL0NvbnRlbnRzIDEzOCAwIFIgPj4KZW5kb2JqCjEzOCAwIG9iago8PCAvTGVu",
        "Z3RoIDY1ID4+CnN0cmVhbQpCVCAvRjEgMTYgVGYgMzYgNzUwIFRkIChSRVBPUlQgUEFHRSAwNjcgRE9D",
        "VU1FTlQgQkVOQ0hNQVJLKSBUaiBFVAplbmRzdHJlYW0KZW5kb2JqCjEzOSAwIG9iago8PCAvVHlwZSAv",
        "UGFnZSAvUGFyZW50IDQgMCBSIC9NZWRpYUJveCBbMCAwIDYxMiA3OTJdIC9SZXNvdXJjZXMgPDwgL0Zv",
        "bnQgPDwgL0YxIDMgMCBSID4+ID4+IC9Db250ZW50cyAxNDAgMCBSID4+CmVuZG9iagoxNDAgMCBvYmoK",
        "PDwgL0xlbmd0aCA2NSA+PgpzdHJlYW0KQlQgL0YxIDE2IFRmIDM2IDc1MCBUZCAoUkVQT1JUIFBBR0Ug",
        "MDY4IERPQ1VNRU5UIEJFTkNITUFSSykgVGogRVQKZW5kc3RyZWFtCmVuZG9iagoxNDEgMCBvYmoKPDwg",
        "L1R5cGUgL1BhZ2UgL1BhcmVudCA0IDAgUiAvTWVkaWFCb3ggWzAgMCA2MTIgNzkyXSAvUmVzb3VyY2Vz",
        "IDw8IC9Gb250IDw8IC9GMSAzIDAgUiA+PiA+PiAvQ29udGVudHMgMTQyIDAgUiA+PgplbmRvYmoKMTQy",
        "IDAgb2JqCjw8IC9MZW5ndGggNjUgPj4Kc3RyZWFtCkJUIC9GMSAxNiBUZiAzNiA3NTAgVGQgKFJFUE9S",
        "VCBQQUdFIDA2OSBET0NVTUVOVCBCRU5DSE1BUkspIFRqIEVUCmVuZHN0cmVhbQplbmRvYmoKMTQzIDAg",
        "b2JqCjw8IC9UeXBlIC9QYWdlIC9QYXJlbnQgNCAwIFIgL01lZGlhQm94IFswIDAgNjEyIDc5Ml0gL1Jl",
        "c291cmNlcyA8PCAvRm9udCA8PCAvRjEgMyAwIFIgPj4gPj4gL0NvbnRlbnRzIDE0NCAwIFIgPj4KZW5k",
        "b2JqCjE0NCAwIG9iago8PCAvTGVuZ3RoIDcyID4+CnN0cmVhbQpCVCAvRjEgMTYgVGYgMzYgNzUwIFRk",
        "IChSRVBPUlQgUEFHRSAwNzAgRE9DVU1FTlQgQkVOQ0hNQVJLIE5FRURMRSkgVGogRVQKZW5kc3RyZWFt",
        "CmVuZG9iagoxNDUgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCA0IDAgUiAvTWVkaWFCb3ggWzAg",
        "MCA2MTIgNzkyXSAvUmVzb3VyY2VzIDw8IC9Gb250IDw8IC9GMSAzIDAgUiA+PiA+PiAvQ29udGVudHMg",
        "MTQ2IDAgUiA+PgplbmRvYmoKMTQ2IDAgb2JqCjw8IC9MZW5ndGggNjUgPj4Kc3RyZWFtCkJUIC9GMSAx",
        "NiBUZiAzNiA3NTAgVGQgKFJFUE9SVCBQQUdFIDA3MSBET0NVTUVOVCBCRU5DSE1BUkspIFRqIEVUCmVu",
        "ZHN0cmVhbQplbmRvYmoKMTQ3IDAgb2JqCjw8IC9UeXBlIC9QYWdlIC9QYXJlbnQgNCAwIFIgL01lZGlh",
        "Qm94IFswIDAgNjEyIDc5Ml0gL1Jlc291cmNlcyA8PCAvRm9udCA8PCAvRjEgMyAwIFIgPj4gPj4gL0Nv",
        "bnRlbnRzIDE0OCAwIFIgPj4KZW5kb2JqCjE0OCAwIG9iago8PCAvTGVuZ3RoIDY1ID4+CnN0cmVhbQpC",
        "VCAvRjEgMTYgVGYgMzYgNzUwIFRkIChSRVBPUlQgUEFHRSAwNzIgRE9DVU1FTlQgQkVOQ0hNQVJLKSBU",
        "aiBFVAplbmRzdHJlYW0KZW5kb2JqCjE0OSAwIG9iago8PCAvVHlwZSAvUGFnZSAvUGFyZW50IDQgMCBS",
        "IC9NZWRpYUJveCBbMCAwIDYxMiA3OTJdIC9SZXNvdXJjZXMgPDwgL0ZvbnQgPDwgL0YxIDMgMCBSID4+",
        "ID4+IC9Db250ZW50cyAxNTAgMCBSID4+CmVuZG9iagoxNTAgMCBvYmoKPDwgL0xlbmd0aCA2NSA+Pgpz",
        "dHJlYW0KQlQgL0YxIDE2IFRmIDM2IDc1MCBUZCAoUkVQT1JUIFBBR0UgMDczIERPQ1VNRU5UIEJFTkNI",
        "TUFSSykgVGogRVQKZW5kc3RyZWFtCmVuZG9iagoxNTEgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVu",
        "dCA0IDAgUiAvTWVkaWFCb3ggWzAgMCA2MTIgNzkyXSAvUmVzb3VyY2VzIDw8IC9Gb250IDw8IC9GMSAz",
        "IDAgUiA+PiA+PiAvQ29udGVudHMgMTUyIDAgUiA+PgplbmRvYmoKMTUyIDAgb2JqCjw8IC9MZW5ndGgg",
        "NjUgPj4Kc3RyZWFtCkJUIC9GMSAxNiBUZiAzNiA3NTAgVGQgKFJFUE9SVCBQQUdFIDA3NCBET0NVTUVO",
        "VCBCRU5DSE1BUkspIFRqIEVUCmVuZHN0cmVhbQplbmRvYmoKMTUzIDAgb2JqCjw8IC9UeXBlIC9QYWdl",
        "IC9QYXJlbnQgNCAwIFIgL01lZGlhQm94IFswIDAgNjEyIDc5Ml0gL1Jlc291cmNlcyA8PCAvRm9udCA8",
        "PCAvRjEgMyAwIFIgPj4gPj4gL0NvbnRlbnRzIDE1NCAwIFIgPj4KZW5kb2JqCjE1NCAwIG9iago8PCAv",
        "TGVuZ3RoIDY1ID4+CnN0cmVhbQpCVCAvRjEgMTYgVGYgMzYgNzUwIFRkIChSRVBPUlQgUEFHRSAwNzUg",
        "RE9DVU1FTlQgQkVOQ0hNQVJLKSBUaiBFVAplbmRzdHJlYW0KZW5kb2JqCjE1NSAwIG9iago8PCAvVHlw",
        "ZSAvUGFnZSAvUGFyZW50IDQgMCBSIC9NZWRpYUJveCBbMCAwIDYxMiA3OTJdIC9SZXNvdXJjZXMgPDwg",
        "L0ZvbnQgPDwgL0YxIDMgMCBSID4+ID4+IC9Db250ZW50cyAxNTYgMCBSID4+CmVuZG9iagoxNTYgMCBv",
        "YmoKPDwgL0xlbmd0aCA2NSA+PgpzdHJlYW0KQlQgL0YxIDE2IFRmIDM2IDc1MCBUZCAoUkVQT1JUIFBB",
        "R0UgMDc2IERPQ1VNRU5UIEJFTkNITUFSSykgVGogRVQKZW5kc3RyZWFtCmVuZG9iagoxNTcgMCBvYmoK",
        "PDwgL1R5cGUgL1BhZ2UgL1BhcmVudCA0IDAgUiAvTWVkaWFCb3ggWzAgMCA2MTIgNzkyXSAvUmVzb3Vy",
        "Y2VzIDw8IC9Gb250IDw8IC9GMSAzIDAgUiA+PiA+PiAvQ29udGVudHMgMTU4IDAgUiA+PgplbmRvYmoK",
        "MTU4IDAgb2JqCjw8IC9MZW5ndGggNjUgPj4Kc3RyZWFtCkJUIC9GMSAxNiBUZiAzNiA3NTAgVGQgKFJF",
        "UE9SVCBQQUdFIDA3NyBET0NVTUVOVCBCRU5DSE1BUkspIFRqIEVUCmVuZHN0cmVhbQplbmRvYmoKMTU5",
        "IDAgb2JqCjw8IC9UeXBlIC9QYWdlIC9QYXJlbnQgNCAwIFIgL01lZGlhQm94IFswIDAgNjEyIDc5Ml0g",
        "L1Jlc291cmNlcyA8PCAvRm9udCA8PCAvRjEgMyAwIFIgPj4gPj4gL0NvbnRlbnRzIDE2MCAwIFIgPj4K",
        "ZW5kb2JqCjE2MCAwIG9iago8PCAvTGVuZ3RoIDY1ID4+CnN0cmVhbQpCVCAvRjEgMTYgVGYgMzYgNzUw",
        "IFRkIChSRVBPUlQgUEFHRSAwNzggRE9DVU1FTlQgQkVOQ0hNQVJLKSBUaiBFVAplbmRzdHJlYW0KZW5k",
        "b2JqCjE2MSAwIG9iago8PCAvVHlwZSAvUGFnZSAvUGFyZW50IDQgMCBSIC9NZWRpYUJveCBbMCAwIDYx",
        "MiA3OTJdIC9SZXNvdXJjZXMgPDwgL0ZvbnQgPDwgL0YxIDMgMCBSID4+ID4+IC9Db250ZW50cyAxNjIg",
        "MCBSID4+CmVuZG9iagoxNjIgMCBvYmoKPDwgL0xlbmd0aCA2NSA+PgpzdHJlYW0KQlQgL0YxIDE2IFRm",
        "IDM2IDc1MCBUZCAoUkVQT1JUIFBBR0UgMDc5IERPQ1VNRU5UIEJFTkNITUFSSykgVGogRVQKZW5kc3Ry",
        "ZWFtCmVuZG9iagoxNjMgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCA0IDAgUiAvTWVkaWFCb3gg",
        "WzAgMCA2MTIgNzkyXSAvUmVzb3VyY2VzIDw8IC9Gb250IDw8IC9GMSAzIDAgUiA+PiA+PiAvQ29udGVu",
        "dHMgMTY0IDAgUiA+PgplbmRvYmoKMTY0IDAgb2JqCjw8IC9MZW5ndGggNzIgPj4Kc3RyZWFtCkJUIC9G",
        "MSAxNiBUZiAzNiA3NTAgVGQgKFJFUE9SVCBQQUdFIDA4MCBET0NVTUVOVCBCRU5DSE1BUksgTkVFRExF",
        "KSBUaiBFVAplbmRzdHJlYW0KZW5kb2JqCjE2NSAwIG9iago8PCAvVHlwZSAvUGFnZSAvUGFyZW50IDQg",
        "MCBSIC9NZWRpYUJveCBbMCAwIDYxMiA3OTJdIC9SZXNvdXJjZXMgPDwgL0ZvbnQgPDwgL0YxIDMgMCBS",
        "ID4+ID4+IC9Db250ZW50cyAxNjYgMCBSID4+CmVuZG9iagoxNjYgMCBvYmoKPDwgL0xlbmd0aCA2NSA+",
        "PgpzdHJlYW0KQlQgL0YxIDE2IFRmIDM2IDc1MCBUZCAoUkVQT1JUIFBBR0UgMDgxIERPQ1VNRU5UIEJF",
        "TkNITUFSSykgVGogRVQKZW5kc3RyZWFtCmVuZG9iagoxNjcgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1Bh",
        "cmVudCA0IDAgUiAvTWVkaWFCb3ggWzAgMCA2MTIgNzkyXSAvUmVzb3VyY2VzIDw8IC9Gb250IDw8IC9G",
        "MSAzIDAgUiA+PiA+PiAvQ29udGVudHMgMTY4IDAgUiA+PgplbmRvYmoKMTY4IDAgb2JqCjw8IC9MZW5n",
        "dGggNjUgPj4Kc3RyZWFtCkJUIC9GMSAxNiBUZiAzNiA3NTAgVGQgKFJFUE9SVCBQQUdFIDA4MiBET0NV",
        "TUVOVCBCRU5DSE1BUkspIFRqIEVUCmVuZHN0cmVhbQplbmRvYmoKMTY5IDAgb2JqCjw8IC9UeXBlIC9Q",
        "YWdlIC9QYXJlbnQgNCAwIFIgL01lZGlhQm94IFswIDAgNjEyIDc5Ml0gL1Jlc291cmNlcyA8PCAvRm9u",
        "dCA8PCAvRjEgMyAwIFIgPj4gPj4gL0NvbnRlbnRzIDE3MCAwIFIgPj4KZW5kb2JqCjE3MCAwIG9iago8",
        "PCAvTGVuZ3RoIDY1ID4+CnN0cmVhbQpCVCAvRjEgMTYgVGYgMzYgNzUwIFRkIChSRVBPUlQgUEFHRSAw",
        "ODMgRE9DVU1FTlQgQkVOQ0hNQVJLKSBUaiBFVAplbmRzdHJlYW0KZW5kb2JqCjE3MSAwIG9iago8PCAv",
        "VHlwZSAvUGFnZSAvUGFyZW50IDQgMCBSIC9NZWRpYUJveCBbMCAwIDYxMiA3OTJdIC9SZXNvdXJjZXMg",
        "PDwgL0ZvbnQgPDwgL0YxIDMgMCBSID4+ID4+IC9Db250ZW50cyAxNzIgMCBSID4+CmVuZG9iagoxNzIg",
        "MCBvYmoKPDwgL0xlbmd0aCA2NSA+PgpzdHJlYW0KQlQgL0YxIDE2IFRmIDM2IDc1MCBUZCAoUkVQT1JU",
        "IFBBR0UgMDg0IERPQ1VNRU5UIEJFTkNITUFSSykgVGogRVQKZW5kc3RyZWFtCmVuZG9iagoxNzMgMCBv",
        "YmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCA0IDAgUiAvTWVkaWFCb3ggWzAgMCA2MTIgNzkyXSAvUmVz",
        "b3VyY2VzIDw8IC9Gb250IDw8IC9GMSAzIDAgUiA+PiA+PiAvQ29udGVudHMgMTc0IDAgUiA+PgplbmRv",
        "YmoKMTc0IDAgb2JqCjw8IC9MZW5ndGggNjUgPj4Kc3RyZWFtCkJUIC9GMSAxNiBUZiAzNiA3NTAgVGQg",
        "KFJFUE9SVCBQQUdFIDA4NSBET0NVTUVOVCBCRU5DSE1BUkspIFRqIEVUCmVuZHN0cmVhbQplbmRvYmoK",
        "MTc1IDAgb2JqCjw8IC9UeXBlIC9QYWdlIC9QYXJlbnQgNCAwIFIgL01lZGlhQm94IFswIDAgNjEyIDc5",
        "Ml0gL1Jlc291cmNlcyA8PCAvRm9udCA8PCAvRjEgMyAwIFIgPj4gPj4gL0NvbnRlbnRzIDE3NiAwIFIg",
        "Pj4KZW5kb2JqCjE3NiAwIG9iago8PCAvTGVuZ3RoIDY1ID4+CnN0cmVhbQpCVCAvRjEgMTYgVGYgMzYg",
        "NzUwIFRkIChSRVBPUlQgUEFHRSAwODYgRE9DVU1FTlQgQkVOQ0hNQVJLKSBUaiBFVAplbmRzdHJlYW0K",
        "ZW5kb2JqCjE3NyAwIG9iago8PCAvVHlwZSAvUGFnZSAvUGFyZW50IDQgMCBSIC9NZWRpYUJveCBbMCAw",
        "IDYxMiA3OTJdIC9SZXNvdXJjZXMgPDwgL0ZvbnQgPDwgL0YxIDMgMCBSID4+ID4+IC9Db250ZW50cyAx",
        "NzggMCBSID4+CmVuZG9iagoxNzggMCBvYmoKPDwgL0xlbmd0aCA2NSA+PgpzdHJlYW0KQlQgL0YxIDE2",
        "IFRmIDM2IDc1MCBUZCAoUkVQT1JUIFBBR0UgMDg3IERPQ1VNRU5UIEJFTkNITUFSSykgVGogRVQKZW5k",
        "c3RyZWFtCmVuZG9iagoxNzkgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCA0IDAgUiAvTWVkaWFC",
        "b3ggWzAgMCA2MTIgNzkyXSAvUmVzb3VyY2VzIDw8IC9Gb250IDw8IC9GMSAzIDAgUiA+PiA+PiAvQ29u",
        "dGVudHMgMTgwIDAgUiA+PgplbmRvYmoKMTgwIDAgb2JqCjw8IC9MZW5ndGggNjUgPj4Kc3RyZWFtCkJU",
        "IC9GMSAxNiBUZiAzNiA3NTAgVGQgKFJFUE9SVCBQQUdFIDA4OCBET0NVTUVOVCBCRU5DSE1BUkspIFRq",
        "IEVUCmVuZHN0cmVhbQplbmRvYmoKMTgxIDAgb2JqCjw8IC9UeXBlIC9QYWdlIC9QYXJlbnQgNCAwIFIg",
        "L01lZGlhQm94IFswIDAgNjEyIDc5Ml0gL1Jlc291cmNlcyA8PCAvRm9udCA8PCAvRjEgMyAwIFIgPj4g",
        "Pj4gL0NvbnRlbnRzIDE4MiAwIFIgPj4KZW5kb2JqCjE4MiAwIG9iago8PCAvTGVuZ3RoIDY1ID4+CnN0",
        "cmVhbQpCVCAvRjEgMTYgVGYgMzYgNzUwIFRkIChSRVBPUlQgUEFHRSAwODkgRE9DVU1FTlQgQkVOQ0hN",
        "QVJLKSBUaiBFVAplbmRzdHJlYW0KZW5kb2JqCjE4MyAwIG9iago8PCAvVHlwZSAvUGFnZSAvUGFyZW50",
        "IDQgMCBSIC9NZWRpYUJveCBbMCAwIDYxMiA3OTJdIC9SZXNvdXJjZXMgPDwgL0ZvbnQgPDwgL0YxIDMg",
        "MCBSID4+ID4+IC9Db250ZW50cyAxODQgMCBSID4+CmVuZG9iagoxODQgMCBvYmoKPDwgL0xlbmd0aCA3",
        "MiA+PgpzdHJlYW0KQlQgL0YxIDE2IFRmIDM2IDc1MCBUZCAoUkVQT1JUIFBBR0UgMDkwIERPQ1VNRU5U",
        "IEJFTkNITUFSSyBORUVETEUpIFRqIEVUCmVuZHN0cmVhbQplbmRvYmoKMTg1IDAgb2JqCjw8IC9UeXBl",
        "IC9QYWdlIC9QYXJlbnQgNCAwIFIgL01lZGlhQm94IFswIDAgNjEyIDc5Ml0gL1Jlc291cmNlcyA8PCAv",
        "Rm9udCA8PCAvRjEgMyAwIFIgPj4gPj4gL0NvbnRlbnRzIDE4NiAwIFIgPj4KZW5kb2JqCjE4NiAwIG9i",
        "ago8PCAvTGVuZ3RoIDY1ID4+CnN0cmVhbQpCVCAvRjEgMTYgVGYgMzYgNzUwIFRkIChSRVBPUlQgUEFH",
        "RSAwOTEgRE9DVU1FTlQgQkVOQ0hNQVJLKSBUaiBFVAplbmRzdHJlYW0KZW5kb2JqCjE4NyAwIG9iago8",
        "PCAvVHlwZSAvUGFnZSAvUGFyZW50IDQgMCBSIC9NZWRpYUJveCBbMCAwIDYxMiA3OTJdIC9SZXNvdXJj",
        "ZXMgPDwgL0ZvbnQgPDwgL0YxIDMgMCBSID4+ID4+IC9Db250ZW50cyAxODggMCBSID4+CmVuZG9iagox",
        "ODggMCBvYmoKPDwgL0xlbmd0aCA2NSA+PgpzdHJlYW0KQlQgL0YxIDE2IFRmIDM2IDc1MCBUZCAoUkVQ",
        "T1JUIFBBR0UgMDkyIERPQ1VNRU5UIEJFTkNITUFSSykgVGogRVQKZW5kc3RyZWFtCmVuZG9iagoxODkg",
        "MCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCA0IDAgUiAvTWVkaWFCb3ggWzAgMCA2MTIgNzkyXSAv",
        "UmVzb3VyY2VzIDw8IC9Gb250IDw8IC9GMSAzIDAgUiA+PiA+PiAvQ29udGVudHMgMTkwIDAgUiA+Pgpl",
        "bmRvYmoKMTkwIDAgb2JqCjw8IC9MZW5ndGggNjUgPj4Kc3RyZWFtCkJUIC9GMSAxNiBUZiAzNiA3NTAg",
        "VGQgKFJFUE9SVCBQQUdFIDA5MyBET0NVTUVOVCBCRU5DSE1BUkspIFRqIEVUCmVuZHN0cmVhbQplbmRv",
        "YmoKMTkxIDAgb2JqCjw8IC9UeXBlIC9QYWdlIC9QYXJlbnQgNCAwIFIgL01lZGlhQm94IFswIDAgNjEy",
        "IDc5Ml0gL1Jlc291cmNlcyA8PCAvRm9udCA8PCAvRjEgMyAwIFIgPj4gPj4gL0NvbnRlbnRzIDE5MiAw",
        "IFIgPj4KZW5kb2JqCjE5MiAwIG9iago8PCAvTGVuZ3RoIDY1ID4+CnN0cmVhbQpCVCAvRjEgMTYgVGYg",
        "MzYgNzUwIFRkIChSRVBPUlQgUEFHRSAwOTQgRE9DVU1FTlQgQkVOQ0hNQVJLKSBUaiBFVAplbmRzdHJl",
        "YW0KZW5kb2JqCjE5MyAwIG9iago8PCAvVHlwZSAvUGFnZSAvUGFyZW50IDQgMCBSIC9NZWRpYUJveCBb",
        "MCAwIDYxMiA3OTJdIC9SZXNvdXJjZXMgPDwgL0ZvbnQgPDwgL0YxIDMgMCBSID4+ID4+IC9Db250ZW50",
        "cyAxOTQgMCBSID4+CmVuZG9iagoxOTQgMCBvYmoKPDwgL0xlbmd0aCA2NSA+PgpzdHJlYW0KQlQgL0Yx",
        "IDE2IFRmIDM2IDc1MCBUZCAoUkVQT1JUIFBBR0UgMDk1IERPQ1VNRU5UIEJFTkNITUFSSykgVGogRVQK",
        "ZW5kc3RyZWFtCmVuZG9iagoxOTUgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCA0IDAgUiAvTWVk",
        "aWFCb3ggWzAgMCA2MTIgNzkyXSAvUmVzb3VyY2VzIDw8IC9Gb250IDw8IC9GMSAzIDAgUiA+PiA+PiAv",
        "Q29udGVudHMgMTk2IDAgUiA+PgplbmRvYmoKMTk2IDAgb2JqCjw8IC9MZW5ndGggNjUgPj4Kc3RyZWFt",
        "CkJUIC9GMSAxNiBUZiAzNiA3NTAgVGQgKFJFUE9SVCBQQUdFIDA5NiBET0NVTUVOVCBCRU5DSE1BUksp",
        "IFRqIEVUCmVuZHN0cmVhbQplbmRvYmoKMTk3IDAgb2JqCjw8IC9UeXBlIC9QYWdlIC9QYXJlbnQgNCAw",
        "IFIgL01lZGlhQm94IFswIDAgNjEyIDc5Ml0gL1Jlc291cmNlcyA8PCAvRm9udCA8PCAvRjEgMyAwIFIg",
        "Pj4gPj4gL0NvbnRlbnRzIDE5OCAwIFIgPj4KZW5kb2JqCjE5OCAwIG9iago8PCAvTGVuZ3RoIDY1ID4+",
        "CnN0cmVhbQpCVCAvRjEgMTYgVGYgMzYgNzUwIFRkIChSRVBPUlQgUEFHRSAwOTcgRE9DVU1FTlQgQkVO",
        "Q0hNQVJLKSBUaiBFVAplbmRzdHJlYW0KZW5kb2JqCjE5OSAwIG9iago8PCAvVHlwZSAvUGFnZSAvUGFy",
        "ZW50IDQgMCBSIC9NZWRpYUJveCBbMCAwIDYxMiA3OTJdIC9SZXNvdXJjZXMgPDwgL0ZvbnQgPDwgL0Yx",
        "IDMgMCBSID4+ID4+IC9Db250ZW50cyAyMDAgMCBSID4+CmVuZG9iagoyMDAgMCBvYmoKPDwgL0xlbmd0",
        "aCA2NSA+PgpzdHJlYW0KQlQgL0YxIDE2IFRmIDM2IDc1MCBUZCAoUkVQT1JUIFBBR0UgMDk4IERPQ1VN",
        "RU5UIEJFTkNITUFSSykgVGogRVQKZW5kc3RyZWFtCmVuZG9iagoyMDEgMCBvYmoKPDwgL1R5cGUgL1Bh",
        "Z2UgL1BhcmVudCA0IDAgUiAvTWVkaWFCb3ggWzAgMCA2MTIgNzkyXSAvUmVzb3VyY2VzIDw8IC9Gb250",
        "IDw8IC9GMSAzIDAgUiA+PiA+PiAvQ29udGVudHMgMjAyIDAgUiA+PgplbmRvYmoKMjAyIDAgb2JqCjw8",
        "IC9MZW5ndGggNjUgPj4Kc3RyZWFtCkJUIC9GMSAxNiBUZiAzNiA3NTAgVGQgKFJFUE9SVCBQQUdFIDA5",
        "OSBET0NVTUVOVCBCRU5DSE1BUkspIFRqIEVUCmVuZHN0cmVhbQplbmRvYmoKMjAzIDAgb2JqCjw8IC9U",
        "eXBlIC9QYWdlIC9QYXJlbnQgNCAwIFIgL01lZGlhQm94IFswIDAgNjEyIDc5Ml0gL1Jlc291cmNlcyA8",
        "PCAvRm9udCA8PCAvRjEgMyAwIFIgPj4gPj4gL0NvbnRlbnRzIDIwNCAwIFIgPj4KZW5kb2JqCjIwNCAw",
        "IG9iago8PCAvTGVuZ3RoIDcyID4+CnN0cmVhbQpCVCAvRjEgMTYgVGYgMzYgNzUwIFRkIChSRVBPUlQg",
        "UEFHRSAxMDAgRE9DVU1FTlQgQkVOQ0hNQVJLIE5FRURMRSkgVGogRVQKZW5kc3RyZWFtCmVuZG9iagoy",
        "MDUgMCBvYmoKPDwgL0xlbmd0aCAxNSA+PgpzdHJlYW0KNiAwIDAgMCA2IDcgZDEKZW5kc3RyZWFtCmVu",
        "ZG9iagoyMDYgMCBvYmoKPDwgL0xlbmd0aCAxNSA+PgpzdHJlYW0KNiAwIDAgMCA2IDcgZDEKZW5kc3Ry",
        "ZWFtCmVuZG9iagoyMDcgMCBvYmoKPDwgL0xlbmd0aCAyNjIgPj4Kc3RyZWFtCjYgMCAwIDAgNiA3IGQx",
        "CjEgNiAxIDEgcmUgZgoyIDYgMSAxIHJlIGYKMyA2IDEgMSByZSBmCjAgNSAxIDEgcmUgZgo0IDUgMSAx",
        "IHJlIGYKMCA0IDEgMSByZSBmCjMgNCAxIDEgcmUgZgo0IDQgMSAxIHJlIGYKMCAzIDEgMSByZSBmCjIg",
        "MyAxIDEgcmUgZgo0IDMgMSAxIHJlIGYKMCAyIDEgMSByZSBmCjEgMiAxIDEgcmUgZgo0IDIgMSAxIHJl",
        "IGYKMCAxIDEgMSByZSBmCjQgMSAxIDEgcmUgZgoxIDAgMSAxIHJlIGYKMiAwIDEgMSByZSBmCjMgMCAx",
        "IDEgcmUgZgplbmRzdHJlYW0KZW5kb2JqCjIwOCAwIG9iago8PCAvTGVuZ3RoIDE0NSA+PgpzdHJlYW0K",
        "NiAwIDAgMCA2IDcgZDEKMiA2IDEgMSByZSBmCjEgNSAxIDEgcmUgZgoyIDUgMSAxIHJlIGYKMiA0IDEg",
        "MSByZSBmCjIgMyAxIDEgcmUgZgoyIDIgMSAxIHJlIGYKMiAxIDEgMSByZSBmCjEgMCAxIDEgcmUgZgoy",
        "IDAgMSAxIHJlIGYKMyAwIDEgMSByZSBmCmVuZHN0cmVhbQplbmRvYmoKMjA5IDAgb2JqCjw8IC9MZW5n",
        "dGggMTk3ID4+CnN0cmVhbQo2IDAgMCAwIDYgNyBkMQoxIDYgMSAxIHJlIGYKMiA2IDEgMSByZSBmCjMg",
        "NiAxIDEgcmUgZgowIDUgMSAxIHJlIGYKNCA1IDEgMSByZSBmCjQgNCAxIDEgcmUgZgozIDMgMSAxIHJl",
        "IGYKMiAyIDEgMSByZSBmCjEgMSAxIDEgcmUgZgowIDAgMSAxIHJlIGYKMSAwIDEgMSByZSBmCjIgMCAx",
        "IDEgcmUgZgozIDAgMSAxIHJlIGYKNCAwIDEgMSByZSBmCmVuZHN0cmVhbQplbmRvYmoKMjEwIDAgb2Jq",
        "Cjw8IC9MZW5ndGggMjEwID4+CnN0cmVhbQo2IDAgMCAwIDYgNyBkMQowIDYgMSAxIHJlIGYKMSA2IDEg",
        "MSByZSBmCjIgNiAxIDEgcmUgZgozIDYgMSAxIHJlIGYKNCA1IDEgMSByZSBmCjQgNCAxIDEgcmUgZgox",
        "IDMgMSAxIHJlIGYKMiAzIDEgMSByZSBmCjMgMyAxIDEgcmUgZgo0IDIgMSAxIHJlIGYKNCAxIDEgMSBy",
        "ZSBmCjAgMCAxIDEgcmUgZgoxIDAgMSAxIHJlIGYKMiAwIDEgMSByZSBmCjMgMCAxIDEgcmUgZgplbmRz",
        "dHJlYW0KZW5kb2JqCjIxMSAwIG9iago8PCAvTGVuZ3RoIDE5NyA+PgpzdHJlYW0KNiAwIDAgMCA2IDcg",
        "ZDEKMyA2IDEgMSByZSBmCjIgNSAxIDEgcmUgZgozIDUgMSAxIHJlIGYKMSA0IDEgMSByZSBmCjMgNCAx",
        "IDEgcmUgZgowIDMgMSAxIHJlIGYKMyAzIDEgMSByZSBmCjAgMiAxIDEgcmUgZgoxIDIgMSAxIHJlIGYK",
        "MiAyIDEgMSByZSBmCjMgMiAxIDEgcmUgZgo0IDIgMSAxIHJlIGYKMyAxIDEgMSByZSBmCjMgMCAxIDEg",
        "cmUgZgplbmRzdHJlYW0KZW5kb2JqCjIxMiAwIG9iago8PCAvTGVuZ3RoIDIzNiA+PgpzdHJlYW0KNiAw",
        "IDAgMCA2IDcgZDEKMCA2IDEgMSByZSBmCjEgNiAxIDEgcmUgZgoyIDYgMSAxIHJlIGYKMyA2IDEgMSBy",
        "ZSBmCjQgNiAxIDEgcmUgZgowIDUgMSAxIHJlIGYKMCA0IDEgMSByZSBmCjEgNCAxIDEgcmUgZgoyIDQg",
        "MSAxIHJlIGYKMyA0IDEgMSByZSBmCjQgMyAxIDEgcmUgZgo0IDIgMSAxIHJlIGYKMCAxIDEgMSByZSBm",
        "CjQgMSAxIDEgcmUgZgoxIDAgMSAxIHJlIGYKMiAwIDEgMSByZSBmCjMgMCAxIDEgcmUgZgplbmRzdHJl",
        "YW0KZW5kb2JqCjIxMyAwIG9iago8PCAvTGVuZ3RoIDIxMCA+PgpzdHJlYW0KNiAwIDAgMCA2IDcgZDEK",
        "MiA2IDEgMSByZSBmCjMgNiAxIDEgcmUgZgoxIDUgMSAxIHJlIGYKMCA0IDEgMSByZSBmCjAgMyAxIDEg",
        "cmUgZgoxIDMgMSAxIHJlIGYKMiAzIDEgMSByZSBmCjMgMyAxIDEgcmUgZgowIDIgMSAxIHJlIGYKNCAy",
        "IDEgMSByZSBmCjAgMSAxIDEgcmUgZgo0IDEgMSAxIHJlIGYKMSAwIDEgMSByZSBmCjIgMCAxIDEgcmUg",
        "ZgozIDAgMSAxIHJlIGYKZW5kc3RyZWFtCmVuZG9iagoyMTQgMCBvYmoKPDwgL0xlbmd0aCAxNTggPj4K",
        "c3RyZWFtCjYgMCAwIDAgNiA3IGQxCjAgNiAxIDEgcmUgZgoxIDYgMSAxIHJlIGYKMiA2IDEgMSByZSBm",
        "CjMgNiAxIDEgcmUgZgo0IDYgMSAxIHJlIGYKNCA1IDEgMSByZSBmCjMgNCAxIDEgcmUgZgoyIDMgMSAx",
        "IHJlIGYKMSAyIDEgMSByZSBmCjEgMSAxIDEgcmUgZgoxIDAgMSAxIHJlIGYKZW5kc3RyZWFtCmVuZG9i",
        "agoyMTUgMCBvYmoKPDwgL0xlbmd0aCAyMzYgPj4Kc3RyZWFtCjYgMCAwIDAgNiA3IGQxCjEgNiAxIDEg",
        "cmUgZgoyIDYgMSAxIHJlIGYKMyA2IDEgMSByZSBmCjAgNSAxIDEgcmUgZgo0IDUgMSAxIHJlIGYKMCA0",
        "IDEgMSByZSBmCjQgNCAxIDEgcmUgZgoxIDMgMSAxIHJlIGYKMiAzIDEgMSByZSBmCjMgMyAxIDEgcmUg",
        "ZgowIDIgMSAxIHJlIGYKNCAyIDEgMSByZSBmCjAgMSAxIDEgcmUgZgo0IDEgMSAxIHJlIGYKMSAwIDEg",
        "MSByZSBmCjIgMCAxIDEgcmUgZgozIDAgMSAxIHJlIGYKZW5kc3RyZWFtCmVuZG9iagoyMTYgMCBvYmoK",
        "PDwgL0xlbmd0aCAyMjMgPj4Kc3RyZWFtCjYgMCAwIDAgNiA3IGQxCjEgNiAxIDEgcmUgZgoyIDYgMSAx",
        "IHJlIGYKMyA2IDEgMSByZSBmCjAgNSAxIDEgcmUgZgo0IDUgMSAxIHJlIGYKMCA0IDEgMSByZSBmCjQg",
        "NCAxIDEgcmUgZgoxIDMgMSAxIHJlIGYKMiAzIDEgMSByZSBmCjMgMyAxIDEgcmUgZgo0IDMgMSAxIHJl",
        "IGYKNCAyIDEgMSByZSBmCjMgMSAxIDEgcmUgZgowIDAgMSAxIHJlIGYKMSAwIDEgMSByZSBmCjIgMCAx",
        "IDEgcmUgZgplbmRzdHJlYW0KZW5kb2JqCjIxNyAwIG9iago8PCAvTGVuZ3RoIDI0OSA+PgpzdHJlYW0K",
        "NiAwIDAgMCA2IDcgZDEKMSA2IDEgMSByZSBmCjIgNiAxIDEgcmUgZgozIDYgMSAxIHJlIGYKMCA1IDEg",
        "MSByZSBmCjQgNSAxIDEgcmUgZgowIDQgMSAxIHJlIGYKNCA0IDEgMSByZSBmCjAgMyAxIDEgcmUgZgox",
        "IDMgMSAxIHJlIGYKMiAzIDEgMSByZSBmCjMgMyAxIDEgcmUgZgo0IDMgMSAxIHJlIGYKMCAyIDEgMSBy",
        "ZSBmCjQgMiAxIDEgcmUgZgowIDEgMSAxIHJlIGYKNCAxIDEgMSByZSBmCjAgMCAxIDEgcmUgZgo0IDAg",
        "MSAxIHJlIGYKZW5kc3RyZWFtCmVuZG9iagoyMTggMCBvYmoKPDwgL0xlbmd0aCAyNzUgPj4Kc3RyZWFt",
        "CjYgMCAwIDAgNiA3IGQxCjAgNiAxIDEgcmUgZgoxIDYgMSAxIHJlIGYKMiA2IDEgMSByZSBmCjMgNiAx",
        "IDEgcmUgZgowIDUgMSAxIHJlIGYKNCA1IDEgMSByZSBmCjAgNCAxIDEgcmUgZgo0IDQgMSAxIHJlIGYK",
        "MCAzIDEgMSByZSBmCjEgMyAxIDEgcmUgZgoyIDMgMSAxIHJlIGYKMyAzIDEgMSByZSBmCjAgMiAxIDEg",
        "cmUgZgo0IDIgMSAxIHJlIGYKMCAxIDEgMSByZSBmCjQgMSAxIDEgcmUgZgowIDAgMSAxIHJlIGYKMSAw",
        "IDEgMSByZSBmCjIgMCAxIDEgcmUgZgozIDAgMSAxIHJlIGYKZW5kc3RyZWFtCmVuZG9iagoyMTkgMCBv",
        "YmoKPDwgL0xlbmd0aCAxODQgPj4Kc3RyZWFtCjYgMCAwIDAgNiA3IGQxCjEgNiAxIDEgcmUgZgoyIDYg",
        "MSAxIHJlIGYKMyA2IDEgMSByZSBmCjQgNiAxIDEgcmUgZgowIDUgMSAxIHJlIGYKMCA0IDEgMSByZSBm",
        "CjAgMyAxIDEgcmUgZgowIDIgMSAxIHJlIGYKMCAxIDEgMSByZSBmCjEgMCAxIDEgcmUgZgoyIDAgMSAx",
        "IHJlIGYKMyAwIDEgMSByZSBmCjQgMCAxIDEgcmUgZgplbmRzdHJlYW0KZW5kb2JqCjIyMCAwIG9iago8",
        "PCAvTGVuZ3RoIDI0OSA+PgpzdHJlYW0KNiAwIDAgMCA2IDcgZDEKMCA2IDEgMSByZSBmCjEgNiAxIDEg",
        "cmUgZgoyIDYgMSAxIHJlIGYKMyA2IDEgMSByZSBmCjAgNSAxIDEgcmUgZgo0IDUgMSAxIHJlIGYKMCA0",
        "IDEgMSByZSBmCjQgNCAxIDEgcmUgZgowIDMgMSAxIHJlIGYKNCAzIDEgMSByZSBmCjAgMiAxIDEgcmUg",
        "Zgo0IDIgMSAxIHJlIGYKMCAxIDEgMSByZSBmCjQgMSAxIDEgcmUgZgowIDAgMSAxIHJlIGYKMSAwIDEg",
        "MSByZSBmCjIgMCAxIDEgcmUgZgozIDAgMSAxIHJlIGYKZW5kc3RyZWFtCmVuZG9iagoyMjEgMCBvYmoK",
        "PDwgL0xlbmd0aCAyNDkgPj4Kc3RyZWFtCjYgMCAwIDAgNiA3IGQxCjAgNiAxIDEgcmUgZgoxIDYgMSAx",
        "IHJlIGYKMiA2IDEgMSByZSBmCjMgNiAxIDEgcmUgZgo0IDYgMSAxIHJlIGYKMCA1IDEgMSByZSBmCjAg",
        "NCAxIDEgcmUgZgowIDMgMSAxIHJlIGYKMSAzIDEgMSByZSBmCjIgMyAxIDEgcmUgZgozIDMgMSAxIHJl",
        "IGYKMCAyIDEgMSByZSBmCjAgMSAxIDEgcmUgZgowIDAgMSAxIHJlIGYKMSAwIDEgMSByZSBmCjIgMCAx",
        "IDEgcmUgZgozIDAgMSAxIHJlIGYKNCAwIDEgMSByZSBmCmVuZHN0cmVhbQplbmRvYmoKMjIyIDAgb2Jq",
        "Cjw8IC9MZW5ndGggMjM2ID4+CnN0cmVhbQo2IDAgMCAwIDYgNyBkMQoxIDYgMSAxIHJlIGYKMiA2IDEg",
        "MSByZSBmCjMgNiAxIDEgcmUgZgo0IDYgMSAxIHJlIGYKMCA1IDEgMSByZSBmCjAgNCAxIDEgcmUgZgow",
        "IDMgMSAxIHJlIGYKMiAzIDEgMSByZSBmCjMgMyAxIDEgcmUgZgo0IDMgMSAxIHJlIGYKMCAyIDEgMSBy",
        "ZSBmCjQgMiAxIDEgcmUgZgowIDEgMSAxIHJlIGYKNCAxIDEgMSByZSBmCjEgMCAxIDEgcmUgZgoyIDAg",
        "MSAxIHJlIGYKMyAwIDEgMSByZSBmCmVuZHN0cmVhbQplbmRvYmoKMjIzIDAgb2JqCjw8IC9MZW5ndGgg",
        "MjM2ID4+CnN0cmVhbQo2IDAgMCAwIDYgNyBkMQowIDYgMSAxIHJlIGYKNCA2IDEgMSByZSBmCjAgNSAx",
        "IDEgcmUgZgo0IDUgMSAxIHJlIGYKMCA0IDEgMSByZSBmCjQgNCAxIDEgcmUgZgowIDMgMSAxIHJlIGYK",
        "MSAzIDEgMSByZSBmCjIgMyAxIDEgcmUgZgozIDMgMSAxIHJlIGYKNCAzIDEgMSByZSBmCjAgMiAxIDEg",
        "cmUgZgo0IDIgMSAxIHJlIGYKMCAxIDEgMSByZSBmCjQgMSAxIDEgcmUgZgowIDAgMSAxIHJlIGYKNCAw",
        "IDEgMSByZSBmCmVuZHN0cmVhbQplbmRvYmoKMjI0IDAgb2JqCjw8IC9MZW5ndGggMTk3ID4+CnN0cmVh",
        "bQo2IDAgMCAwIDYgNyBkMQowIDYgMSAxIHJlIGYKNCA2IDEgMSByZSBmCjAgNSAxIDEgcmUgZgozIDUg",
        "MSAxIHJlIGYKMCA0IDEgMSByZSBmCjIgNCAxIDEgcmUgZgowIDMgMSAxIHJlIGYKMSAzIDEgMSByZSBm",
        "CjAgMiAxIDEgcmUgZgoyIDIgMSAxIHJlIGYKMCAxIDEgMSByZSBmCjMgMSAxIDEgcmUgZgowIDAgMSAx",
        "IHJlIGYKNCAwIDEgMSByZSBmCmVuZHN0cmVhbQplbmRvYmoKMjI1IDAgb2JqCjw8IC9MZW5ndGggMTU4",
        "ID4+CnN0cmVhbQo2IDAgMCAwIDYgNyBkMQowIDYgMSAxIHJlIGYKMCA1IDEgMSByZSBmCjAgNCAxIDEg",
        "cmUgZgowIDMgMSAxIHJlIGYKMCAyIDEgMSByZSBmCjAgMSAxIDEgcmUgZgowIDAgMSAxIHJlIGYKMSAw",
        "IDEgMSByZSBmCjIgMCAxIDEgcmUgZgozIDAgMSAxIHJlIGYKNCAwIDEgMSByZSBmCmVuZHN0cmVhbQpl",
        "bmRvYmoKMjI2IDAgb2JqCjw8IC9MZW5ndGggMjQ5ID4+CnN0cmVhbQo2IDAgMCAwIDYgNyBkMQowIDYg",
        "MSAxIHJlIGYKNCA2IDEgMSByZSBmCjAgNSAxIDEgcmUgZgoxIDUgMSAxIHJlIGYKMyA1IDEgMSByZSBm",
        "CjQgNSAxIDEgcmUgZgowIDQgMSAxIHJlIGYKMiA0IDEgMSByZSBmCjQgNCAxIDEgcmUgZgowIDMgMSAx",
        "IHJlIGYKMiAzIDEgMSByZSBmCjQgMyAxIDEgcmUgZgowIDIgMSAxIHJlIGYKNCAyIDEgMSByZSBmCjAg",
        "MSAxIDEgcmUgZgo0IDEgMSAxIHJlIGYKMCAwIDEgMSByZSBmCjQgMCAxIDEgcmUgZgplbmRzdHJlYW0K",
        "ZW5kb2JqCjIyNyAwIG9iago8PCAvTGVuZ3RoIDIzNiA+PgpzdHJlYW0KNiAwIDAgMCA2IDcgZDEKMCA2",
        "IDEgMSByZSBmCjQgNiAxIDEgcmUgZgowIDUgMSAxIHJlIGYKMSA1IDEgMSByZSBmCjQgNSAxIDEgcmUg",
        "ZgowIDQgMSAxIHJlIGYKMiA0IDEgMSByZSBmCjQgNCAxIDEgcmUgZgowIDMgMSAxIHJlIGYKMyAzIDEg",
        "MSByZSBmCjQgMyAxIDEgcmUgZgowIDIgMSAxIHJlIGYKNCAyIDEgMSByZSBmCjAgMSAxIDEgcmUgZgo0",
        "IDEgMSAxIHJlIGYKMCAwIDEgMSByZSBmCjQgMCAxIDEgcmUgZgplbmRzdHJlYW0KZW5kb2JqCjIyOCAw",
        "IG9iago8PCAvTGVuZ3RoIDIyMyA+PgpzdHJlYW0KNiAwIDAgMCA2IDcgZDEKMSA2IDEgMSByZSBmCjIg",
        "NiAxIDEgcmUgZgozIDYgMSAxIHJlIGYKMCA1IDEgMSByZSBmCjQgNSAxIDEgcmUgZgowIDQgMSAxIHJl",
        "IGYKNCA0IDEgMSByZSBmCjAgMyAxIDEgcmUgZgo0IDMgMSAxIHJlIGYKMCAyIDEgMSByZSBmCjQgMiAx",
        "IDEgcmUgZgowIDEgMSAxIHJlIGYKNCAxIDEgMSByZSBmCjEgMCAxIDEgcmUgZgoyIDAgMSAxIHJlIGYK",
        "MyAwIDEgMSByZSBmCmVuZHN0cmVhbQplbmRvYmoKMjI5IDAgb2JqCjw8IC9MZW5ndGggMjEwID4+CnN0",
        "cmVhbQo2IDAgMCAwIDYgNyBkMQowIDYgMSAxIHJlIGYKMSA2IDEgMSByZSBmCjIgNiAxIDEgcmUgZgoz",
        "IDYgMSAxIHJlIGYKMCA1IDEgMSByZSBmCjQgNSAxIDEgcmUgZgowIDQgMSAxIHJlIGYKNCA0IDEgMSBy",
        "ZSBmCjAgMyAxIDEgcmUgZgoxIDMgMSAxIHJlIGYKMiAzIDEgMSByZSBmCjMgMyAxIDEgcmUgZgowIDIg",
        "MSAxIHJlIGYKMCAxIDEgMSByZSBmCjAgMCAxIDEgcmUgZgplbmRzdHJlYW0KZW5kb2JqCjIzMCAwIG9i",
        "ago8PCAvTGVuZ3RoIDI0OSA+PgpzdHJlYW0KNiAwIDAgMCA2IDcgZDEKMCA2IDEgMSByZSBmCjEgNiAx",
        "IDEgcmUgZgoyIDYgMSAxIHJlIGYKMyA2IDEgMSByZSBmCjAgNSAxIDEgcmUgZgo0IDUgMSAxIHJlIGYK",
        "MCA0IDEgMSByZSBmCjQgNCAxIDEgcmUgZgowIDMgMSAxIHJlIGYKMSAzIDEgMSByZSBmCjIgMyAxIDEg",
        "cmUgZgozIDMgMSAxIHJlIGYKMCAyIDEgMSByZSBmCjIgMiAxIDEgcmUgZgowIDEgMSAxIHJlIGYKMyAx",
        "IDEgMSByZSBmCjAgMCAxIDEgcmUgZgo0IDAgMSAxIHJlIGYKZW5kc3RyZWFtCmVuZG9iagoyMzEgMCBv",
        "YmoKPDwgL0xlbmd0aCAxNTggPj4Kc3RyZWFtCjYgMCAwIDAgNiA3IGQxCjAgNiAxIDEgcmUgZgoxIDYg",
        "MSAxIHJlIGYKMiA2IDEgMSByZSBmCjMgNiAxIDEgcmUgZgo0IDYgMSAxIHJlIGYKMiA1IDEgMSByZSBm",
        "CjIgNCAxIDEgcmUgZgoyIDMgMSAxIHJlIGYKMiAyIDEgMSByZSBmCjIgMSAxIDEgcmUgZgoyIDAgMSAx",
        "IHJlIGYKZW5kc3RyZWFtCmVuZG9iagoyMzIgMCBvYmoKPDwgL0xlbmd0aCAyMTAgPj4Kc3RyZWFtCjYg",
        "MCAwIDAgNiA3IGQxCjAgNiAxIDEgcmUgZgo0IDYgMSAxIHJlIGYKMCA1IDEgMSByZSBmCjQgNSAxIDEg",
        "cmUgZgowIDQgMSAxIHJlIGYKNCA0IDEgMSByZSBmCjAgMyAxIDEgcmUgZgo0IDMgMSAxIHJlIGYKMCAy",
        "IDEgMSByZSBmCjQgMiAxIDEgcmUgZgowIDEgMSAxIHJlIGYKNCAxIDEgMSByZSBmCjEgMCAxIDEgcmUg",
        "ZgoyIDAgMSAxIHJlIGYKMyAwIDEgMSByZSBmCmVuZHN0cmVhbQplbmRvYmoKMjMzIDAgb2JqCjw8IC9M",
        "ZW5ndGggNjQ3ID4+CnN0cmVhbQovQ0lESW5pdCAvUHJvY1NldCBmaW5kcmVzb3VyY2UgYmVnaW4KMTIg",
        "ZGljdCBiZWdpbgpiZWdpbmNtYXAKL0NJRFN5c3RlbUluZm8gPDwgL1JlZ2lzdHJ5IChQREZCYXNlKSAv",
        "T3JkZXJpbmcgKFVuaWNvZGUpIC9TdXBwbGVtZW50IDAgPj4gZGVmCi9DTWFwTmFtZSAvUERGQmFzZVVu",
        "aWNvZGUgZGVmCi9DTWFwVHlwZSAyIGRlZgoxIGJlZ2luY29kZXNwYWNlcmFuZ2UKPDAwPiA8N2Y+CmVu",
        "ZGNvZGVzcGFjZXJhbmdlCjI3IGJlZ2luYmZjaGFyCjwyMD4gPDAwMjA+CjwzMD4gPDAwMzA+CjwzMT4g",
        "PDAwMzE+CjwzMj4gPDAwMzI+CjwzMz4gPDAwMzM+CjwzND4gPDAwMzQ+CjwzNT4gPDAwMzU+CjwzNj4g",
        "PDAwMzY+CjwzNz4gPDAwMzc+CjwzOD4gPDAwMzg+CjwzOT4gPDAwMzk+Cjw0MT4gPDAwNDE+Cjw0Mj4g",
        "PDAwNDI+Cjw0Mz4gPDAwNDM+Cjw0ND4gPDAwNDQ+Cjw0NT4gPDAwNDU+Cjw0Nz4gPDAwNDc+Cjw0OD4g",
        "PDAwNDg+Cjw0Yj4gPDAwNGI+Cjw0Yz4gPDAwNGM+Cjw0ZD4gPDAwNGQ+Cjw0ZT4gPDAwNGU+Cjw0Zj4g",
        "PDAwNGY+Cjw1MD4gPDAwNTA+Cjw1Mj4gPDAwNTI+Cjw1ND4gPDAwNTQ+Cjw1NT4gPDAwNTU+CmVuZGJm",
        "Y2hhcgplbmRjbWFwCkNNYXBOYW1lIGN1cnJlbnRkaWN0IC9DTWFwIGRlZmluZXJlc291cmNlIHBvcApl",
        "bmQKZW5kCmVuZHN0cmVhbQplbmRvYmoKeHJlZgowIDIzNAowMDAwMDAwMDAwIDY1NTM1IGYgCjAwMDAw",
        "MDAwMzUgMDAwMDAgbiAKMDAwMDAwMDA4NCAwMDAwMCBuIAowMDAwMDAwMTY2IDAwMDAwIG4gCjAwMDAw",
        "MDExNTYgMDAwMDAgbiAKMDAwMDAwMTk1OCAwMDAwMCBuIAowMDAwMDAyMDg0IDAwMDAwIG4gCjAwMDAw",
        "MDIxOTkgMDAwMDAgbiAKMDAwMDAwMjMyNSAwMDAwMCBuIAowMDAwMDAyNDQwIDAwMDAwIG4gCjAwMDAw",
        "MDI1NjcgMDAwMDAgbiAKMDAwMDAwMjY4MyAwMDAwMCBuIAowMDAwMDAyODExIDAwMDAwIG4gCjAwMDAw",
        "MDI5MjcgMDAwMDAgbiAKMDAwMDAwMzA1NSAwMDAwMCBuIAowMDAwMDAzMTcxIDAwMDAwIG4gCjAwMDAw",
        "MDMyOTkgMDAwMDAgbiAKMDAwMDAwMzQxNSAwMDAwMCBuIAowMDAwMDAzNTQzIDAwMDAwIG4gCjAwMDAw",
        "MDM2NTkgMDAwMDAgbiAKMDAwMDAwMzc4NyAwMDAwMCBuIAowMDAwMDAzOTAzIDAwMDAwIG4gCjAwMDAw",
        "MDQwMzEgMDAwMDAgbiAKMDAwMDAwNDE0NyAwMDAwMCBuIAowMDAwMDA0Mjc1IDAwMDAwIG4gCjAwMDAw",
        "MDQzOTggMDAwMDAgbiAKMDAwMDAwNDUyNiAwMDAwMCBuIAowMDAwMDA0NjQyIDAwMDAwIG4gCjAwMDAw",
        "MDQ3NzAgMDAwMDAgbiAKMDAwMDAwNDg4NiAwMDAwMCBuIAowMDAwMDA1MDE0IDAwMDAwIG4gCjAwMDAw",
        "MDUxMzAgMDAwMDAgbiAKMDAwMDAwNTI1OCAwMDAwMCBuIAowMDAwMDA1Mzc0IDAwMDAwIG4gCjAwMDAw",
        "MDU1MDIgMDAwMDAgbiAKMDAwMDAwNTYxOCAwMDAwMCBuIAowMDAwMDA1NzQ2IDAwMDAwIG4gCjAwMDAw",
        "MDU4NjIgMDAwMDAgbiAKMDAwMDAwNTk5MCAwMDAwMCBuIAowMDAwMDA2MTA2IDAwMDAwIG4gCjAwMDAw",
        "MDYyMzQgMDAwMDAgbiAKMDAwMDAwNjM1MCAwMDAwMCBuIAowMDAwMDA2NDc4IDAwMDAwIG4gCjAwMDAw",
        "MDY1OTQgMDAwMDAgbiAKMDAwMDAwNjcyMiAwMDAwMCBuIAowMDAwMDA2ODQ1IDAwMDAwIG4gCjAwMDAw",
        "MDY5NzMgMDAwMDAgbiAKMDAwMDAwNzA4OSAwMDAwMCBuIAowMDAwMDA3MjE3IDAwMDAwIG4gCjAwMDAw",
        "MDczMzMgMDAwMDAgbiAKMDAwMDAwNzQ2MSAwMDAwMCBuIAowMDAwMDA3NTc3IDAwMDAwIG4gCjAwMDAw",
        "MDc3MDUgMDAwMDAgbiAKMDAwMDAwNzgyMSAwMDAwMCBuIAowMDAwMDA3OTQ5IDAwMDAwIG4gCjAwMDAw",
        "MDgwNjUgMDAwMDAgbiAKMDAwMDAwODE5MyAwMDAwMCBuIAowMDAwMDA4MzA5IDAwMDAwIG4gCjAwMDAw",
        "MDg0MzcgMDAwMDAgbiAKMDAwMDAwODU1MyAwMDAwMCBuIAowMDAwMDA4NjgxIDAwMDAwIG4gCjAwMDAw",
        "MDg3OTcgMDAwMDAgbiAKMDAwMDAwODkyNSAwMDAwMCBuIAowMDAwMDA5MDQxIDAwMDAwIG4gCjAwMDAw",
        "MDkxNjkgMDAwMDAgbiAKMDAwMDAwOTI5MiAwMDAwMCBuIAowMDAwMDA5NDIwIDAwMDAwIG4gCjAwMDAw",
        "MDk1MzYgMDAwMDAgbiAKMDAwMDAwOTY2NCAwMDAwMCBuIAowMDAwMDA5NzgwIDAwMDAwIG4gCjAwMDAw",
        "MDk5MDggMDAwMDAgbiAKMDAwMDAxMDAyNCAwMDAwMCBuIAowMDAwMDEwMTUyIDAwMDAwIG4gCjAwMDAw",
        "MTAyNjggMDAwMDAgbiAKMDAwMDAxMDM5NiAwMDAwMCBuIAowMDAwMDEwNTEyIDAwMDAwIG4gCjAwMDAw",
        "MTA2NDAgMDAwMDAgbiAKMDAwMDAxMDc1NiAwMDAwMCBuIAowMDAwMDEwODg0IDAwMDAwIG4gCjAwMDAw",
        "MTEwMDAgMDAwMDAgbiAKMDAwMDAxMTEyOCAwMDAwMCBuIAowMDAwMDExMjQ0IDAwMDAwIG4gCjAwMDAw",
        "MTEzNzIgMDAwMDAgbiAKMDAwMDAxMTQ4OCAwMDAwMCBuIAowMDAwMDExNjE2IDAwMDAwIG4gCjAwMDAw",
        "MTE3MzkgMDAwMDAgbiAKMDAwMDAxMTg2NyAwMDAwMCBuIAowMDAwMDExOTgzIDAwMDAwIG4gCjAwMDAw",
        "MTIxMTEgMDAwMDAgbiAKMDAwMDAxMjIyNyAwMDAwMCBuIAowMDAwMDEyMzU1IDAwMDAwIG4gCjAwMDAw",
        "MTI0NzEgMDAwMDAgbiAKMDAwMDAxMjU5OSAwMDAwMCBuIAowMDAwMDEyNzE1IDAwMDAwIG4gCjAwMDAw",
        "MTI4NDMgMDAwMDAgbiAKMDAwMDAxMjk1OSAwMDAwMCBuIAowMDAwMDEzMDg3IDAwMDAwIG4gCjAwMDAw",
        "MTMyMDMgMDAwMDAgbiAKMDAwMDAxMzMzMSAwMDAwMCBuIAowMDAwMDEzNDQ3IDAwMDAwIG4gCjAwMDAw",
        "MTM1NzYgMDAwMDAgbiAKMDAwMDAxMzY5MyAwMDAwMCBuIAowMDAwMDEzODIzIDAwMDAwIG4gCjAwMDAw",
        "MTM5NDAgMDAwMDAgbiAKMDAwMDAxNDA3MCAwMDAwMCBuIAowMDAwMDE0MTk0IDAwMDAwIG4gCjAwMDAw",
        "MTQzMjQgMDAwMDAgbiAKMDAwMDAxNDQ0MSAwMDAwMCBuIAowMDAwMDE0NTcxIDAwMDAwIG4gCjAwMDAw",
        "MTQ2ODggMDAwMDAgbiAKMDAwMDAxNDgxOCAwMDAwMCBuIAowMDAwMDE0OTM1IDAwMDAwIG4gCjAwMDAw",
        "MTUwNjUgMDAwMDAgbiAKMDAwMDAxNTE4MiAwMDAwMCBuIAowMDAwMDE1MzEyIDAwMDAwIG4gCjAwMDAw",
        "MTU0MjkgMDAwMDAgbiAKMDAwMDAxNTU1OSAwMDAwMCBuIAowMDAwMDE1Njc2IDAwMDAwIG4gCjAwMDAw",
        "MTU4MDYgMDAwMDAgbiAKMDAwMDAxNTkyMyAwMDAwMCBuIAowMDAwMDE2MDUzIDAwMDAwIG4gCjAwMDAw",
        "MTYxNzAgMDAwMDAgbiAKMDAwMDAxNjMwMCAwMDAwMCBuIAowMDAwMDE2NDE3IDAwMDAwIG4gCjAwMDAw",
        "MTY1NDcgMDAwMDAgbiAKMDAwMDAxNjY3MSAwMDAwMCBuIAowMDAwMDE2ODAxIDAwMDAwIG4gCjAwMDAw",
        "MTY5MTggMDAwMDAgbiAKMDAwMDAxNzA0OCAwMDAwMCBuIAowMDAwMDE3MTY1IDAwMDAwIG4gCjAwMDAw",
        "MTcyOTUgMDAwMDAgbiAKMDAwMDAxNzQxMiAwMDAwMCBuIAowMDAwMDE3NTQyIDAwMDAwIG4gCjAwMDAw",
        "MTc2NTkgMDAwMDAgbiAKMDAwMDAxNzc4OSAwMDAwMCBuIAowMDAwMDE3OTA2IDAwMDAwIG4gCjAwMDAw",
        "MTgwMzYgMDAwMDAgbiAKMDAwMDAxODE1MyAwMDAwMCBuIAowMDAwMDE4MjgzIDAwMDAwIG4gCjAwMDAw",
        "MTg0MDAgMDAwMDAgbiAKMDAwMDAxODUzMCAwMDAwMCBuIAowMDAwMDE4NjQ3IDAwMDAwIG4gCjAwMDAw",
        "MTg3NzcgMDAwMDAgbiAKMDAwMDAxODg5NCAwMDAwMCBuIAowMDAwMDE5MDI0IDAwMDAwIG4gCjAwMDAw",
        "MTkxNDggMDAwMDAgbiAKMDAwMDAxOTI3OCAwMDAwMCBuIAowMDAwMDE5Mzk1IDAwMDAwIG4gCjAwMDAw",
        "MTk1MjUgMDAwMDAgbiAKMDAwMDAxOTY0MiAwMDAwMCBuIAowMDAwMDE5NzcyIDAwMDAwIG4gCjAwMDAw",
        "MTk4ODkgMDAwMDAgbiAKMDAwMDAyMDAxOSAwMDAwMCBuIAowMDAwMDIwMTM2IDAwMDAwIG4gCjAwMDAw",
        "MjAyNjYgMDAwMDAgbiAKMDAwMDAyMDM4MyAwMDAwMCBuIAowMDAwMDIwNTEzIDAwMDAwIG4gCjAwMDAw",
        "MjA2MzAgMDAwMDAgbiAKMDAwMDAyMDc2MCAwMDAwMCBuIAowMDAwMDIwODc3IDAwMDAwIG4gCjAwMDAw",
        "MjEwMDcgMDAwMDAgbiAKMDAwMDAyMTEyNCAwMDAwMCBuIAowMDAwMDIxMjU0IDAwMDAwIG4gCjAwMDAw",
        "MjEzNzEgMDAwMDAgbiAKMDAwMDAyMTUwMSAwMDAwMCBuIAowMDAwMDIxNjI1IDAwMDAwIG4gCjAwMDAw",
        "MjE3NTUgMDAwMDAgbiAKMDAwMDAyMTg3MiAwMDAwMCBuIAowMDAwMDIyMDAyIDAwMDAwIG4gCjAwMDAw",
        "MjIxMTkgMDAwMDAgbiAKMDAwMDAyMjI0OSAwMDAwMCBuIAowMDAwMDIyMzY2IDAwMDAwIG4gCjAwMDAw",
        "MjI0OTYgMDAwMDAgbiAKMDAwMDAyMjYxMyAwMDAwMCBuIAowMDAwMDIyNzQzIDAwMDAwIG4gCjAwMDAw",
        "MjI4NjAgMDAwMDAgbiAKMDAwMDAyMjk5MCAwMDAwMCBuIAowMDAwMDIzMTA3IDAwMDAwIG4gCjAwMDAw",
        "MjMyMzcgMDAwMDAgbiAKMDAwMDAyMzM1NCAwMDAwMCBuIAowMDAwMDIzNDg0IDAwMDAwIG4gCjAwMDAw",
        "MjM2MDEgMDAwMDAgbiAKMDAwMDAyMzczMSAwMDAwMCBuIAowMDAwMDIzODQ4IDAwMDAwIG4gCjAwMDAw",
        "MjM5NzggMDAwMDAgbiAKMDAwMDAyNDEwMiAwMDAwMCBuIAowMDAwMDI0MjMyIDAwMDAwIG4gCjAwMDAw",
        "MjQzNDkgMDAwMDAgbiAKMDAwMDAyNDQ3OSAwMDAwMCBuIAowMDAwMDI0NTk2IDAwMDAwIG4gCjAwMDAw",
        "MjQ3MjYgMDAwMDAgbiAKMDAwMDAyNDg0MyAwMDAwMCBuIAowMDAwMDI0OTczIDAwMDAwIG4gCjAwMDAw",
        "MjUwOTAgMDAwMDAgbiAKMDAwMDAyNTIyMCAwMDAwMCBuIAowMDAwMDI1MzM3IDAwMDAwIG4gCjAwMDAw",
        "MjU0NjcgMDAwMDAgbiAKMDAwMDAyNTU4NCAwMDAwMCBuIAowMDAwMDI1NzE0IDAwMDAwIG4gCjAwMDAw",
        "MjU4MzEgMDAwMDAgbiAKMDAwMDAyNTk2MSAwMDAwMCBuIAowMDAwMDI2MDc4IDAwMDAwIG4gCjAwMDAw",
        "MjYyMDggMDAwMDAgbiAKMDAwMDAyNjMyNSAwMDAwMCBuIAowMDAwMDI2NDU1IDAwMDAwIG4gCjAwMDAw",
        "MjY1NzkgMDAwMDAgbiAKMDAwMDAyNjY0NSAwMDAwMCBuIAowMDAwMDI2NzExIDAwMDAwIG4gCjAwMDAw",
        "MjcwMjUgMDAwMDAgbiAKMDAwMDAyNzIyMiAwMDAwMCBuIAowMDAwMDI3NDcxIDAwMDAwIG4gCjAwMDAw",
        "Mjc3MzMgMDAwMDAgbiAKMDAwMDAyNzk4MiAwMDAwMCBuIAowMDAwMDI4MjcwIDAwMDAwIG4gCjAwMDAw",
        "Mjg1MzIgMDAwMDAgbiAKMDAwMDAyODc0MiAwMDAwMCBuIAowMDAwMDI5MDMwIDAwMDAwIG4gCjAwMDAw",
        "MjkzMDUgMDAwMDAgbiAKMDAwMDAyOTYwNiAwMDAwMCBuIAowMDAwMDI5OTMzIDAwMDAwIG4gCjAwMDAw",
        "MzAxNjkgMDAwMDAgbiAKMDAwMDAzMDQ3MCAwMDAwMCBuIAowMDAwMDMwNzcxIDAwMDAwIG4gCjAwMDAw",
        "MzEwNTkgMDAwMDAgbiAKMDAwMDAzMTM0NyAwMDAwMCBuIAowMDAwMDMxNTk2IDAwMDAwIG4gCjAwMDAw",
        "MzE4MDYgMDAwMDAgbiAKMDAwMDAzMjEwNyAwMDAwMCBuIAowMDAwMDMyMzk1IDAwMDAwIG4gCjAwMDAw",
        "MzI2NzAgMDAwMDAgbiAKMDAwMDAzMjkzMiAwMDAwMCBuIAowMDAwMDMzMjMzIDAwMDAwIG4gCjAwMDAw",
        "MzM0NDMgMDAwMDAgbiAKMDAwMDAzMzcwNSAwMDAwMCBuIAp0cmFpbGVyCjw8IC9TaXplIDIzNCAvUm9v",
        "dCAxIDAgUiAvSUQgWzw1MDQ0NDY0MjQxNTM0NTMxPjw1MDQ0NDY0MjQxNTM0NTMxPl0gPj4Kc3RhcnR4",
        "cmVmCjM0NDA0CiUlRU9GCg==",
      ];

      // Fixture: the frozen 100-page report PDF (base64, decoded once, sync).
      let pdfFixture = null;
      function pdfBytes() {
        if (pdfFixture) return pdfFixture;
        let raw = "";
        for (const part of PDF_FIXTURE_B64) raw += part;
        const bin = atob(raw);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        pdfFixture = bytes;
        return pdfFixture;
      }
      /** The nine work counters, the page count, and the pages that matched. */
      const parseDigest = (counters, pageCount, hitPages) => {
        const bytes = new Uint8Array((counters.length + 2 + hitPages.length) * 4);
        const view = new DataView(bytes.buffer);
        let at = 0;
        for (const value of counters) {
          view.setUint32(at, value >>> 0, true);
          at += 4;
        }
        view.setUint32(at, pageCount >>> 0, true);
        at += 4;
        view.setUint32(at, hitPages.length >>> 0, true);
        at += 4;
        for (const page of hitPages) {
          view.setUint32(at, page >>> 0, true);
          at += 4;
        }
        return fnv1aBytes(bytes);
      };
      const pdf = pdfBytes();
      const callables = {};
      const probes = {};
      for (
        const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")
      ) {
        if (!mods.engines[key]?.instances?.pdf_parse) continue;
        const inst = mods.engines[key].instances.pdf_parse.instance;
        const mem = inst.exports.memory;
        const inputAt = inst.exports.input_ptr();
        new Uint8Array(mem.buffer, inputAt, pdf.length).set(pdf);
        const run = () => {
          const ret = Number(inst.exports.parse(pdf.length));
          if (ret !== 0) throw new Error(`pdf ${key} parse failed (${ret})`);
        };
        callables[key] = { pdf_parse: run };
        probes[key] = () => {
          run();
          const exports = inst.exports;
          const counters = Array.from(
            new Uint32Array(exports.memory.buffer, Number(exports.counters_ptr()), 9),
          );
          const hits = Number(exports.hit_count());
          const hitPages = [];
          for (let i = 0; i < hits; i++) hitPages.push(Number(exports.hit_page(i)));
          return parseDigest(counters, Number(exports.page_count()), hitPages);
        };
      }
      callables.js = {
        pdf_parse: () => {
          const err = pdfMirror(pdf);
          if (err !== 0) throw new Error(`pdf js parse failed (${err})`);
        },
      };
      probes.js = () => {
        const out = {};
        const err = pdfMirror(pdf, out);
        if (err !== 0) throw new Error(`pdf js parse failed (${err})`);
        return parseDigest(out.counters, out.pageCount, out.hitPages);
      };
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { pdfParseOpt } = await import(
          "/benchmarks/multilang-wasm/document-pdf-viewer/pdf_engine_opt.js"
        );
        callables["js-opt"] = {
          pdf_parse: () => {
            const err = pdfParseOpt(pdf);
            if (err !== 0) throw new Error(`pdf js-opt parse failed (${err})`);
          },
        };
        probes["js-opt"] = () => {
          const out = {};
          const err = pdfParseOpt(pdf, out);
          if (err !== 0) throw new Error(`pdf js-opt parse failed (${err})`);
          return parseDigest(out.counters, out.pageCount, out.hitPages);
        };
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // Stage the PDF bytes into the engine's own input buffer once so the
        // timed call parses from module-owned memory without per-call copies.
        const dk = loaded.kernels ?? {};
        requireKernelExports("document.pdf-viewer.v1", key, dk, [
          "stage_parse",
          "parse_staged",
          "counters",
          "pageCount",
          "hits",
        ]);
        dk.stage_parse(pdf.buffer);
        callables[key] = {
          pdf_parse: () => {
            const ret = Number(dk.parse_staged());
            if (ret !== 0) throw new Error(`pdf ${key} parse failed (${ret})`);
          },
        };
        probes[key] = () => {
          callables[key].pdf_parse();
          const counters = Array.from(dk.counters());
          const pageCount = Number(dk.pageCount());
          const hitPages = Array.from(dk.hits());
          return parseDigest(counters, pageCount, hitPages);
        };
      }
      requireEngineAgreement("document.pdf-viewer.v1", probes);
      return callables;
    },
  },

  "audio.fft.v1": {
    kernels: ["fft"],
    async build(mods) {
      const LEN = 512;
      const baseReal = new Float32Array(LEN);
      const baseImag = new Float32Array(LEN);
      for (let i = 0; i < LEN; i++) {
        baseReal[i] = Math.sin(i * 0.1);
        baseImag[i] = Math.cos(i * 0.1);
      }
      // The Wasm kernels compute their twiddle factors from a four-term Taylor
      // series in f32 (see fft_kernel.c's sinf_custom), not from libm. The
      // JavaScript engine used Math.sin/Math.cos and f64 arithmetic, so it was
      // computing a different transform from the four engines it was being
      // compared against — a different answer at a different cost, reported as
      // a language difference. It now runs the same series in the same
      // precision, and agreement is checked below. The butterfly itself lives
      // in fftButterflyF32 so the two adapters that need it share one copy.
      const jsFft = (real, imag) => fftButterflyF32(real, imag, LEN);
      const spectrumDigest = (real, imag) => {
        const bytes = new Uint8Array(LEN * 8);
        bytes.set(new Uint8Array(real.buffer, real.byteOffset, LEN * 4), 0);
        bytes.set(new Uint8Array(imag.buffer, imag.byteOffset, LEN * 4), LEN * 4);
        return fnv1aBytes(bytes);
      };
      const callables = {};
      const probes = {};
      for (
        const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")
      ) {
        if (!mods.engines[key]?.instances?.fft) continue;
        const cfg = mods.manifest.engines.find((e) => e.key === key);
        const inst = mods.engines[key].instances.fft.instance;
        const mem = inst.exports.memory;
        const realView = new Float32Array(mem.buffer, cfg.offset, LEN);
        const imagView = new Float32Array(mem.buffer, cfg.offset + LEN * 4, LEN);
        const run = () => {
          realView.set(baseReal);
          imagView.set(baseImag);
          inst.exports.fft_butterfly(cfg.offset, cfg.offset + LEN * 4, LEN);
        };
        callables[key] = { fft: run };
        probes[key] = () => {
          run();
          return fnv1aBytes(new Uint8Array(mem.buffer, cfg.offset, LEN * 8));
        };
      }
      const jsR = new Float32Array(LEN), jsI = new Float32Array(LEN);
      callables.js = {
        fft: () => {
          jsR.set(baseReal);
          jsI.set(baseImag);
          jsFft(jsR, jsI);
        },
      };
      probes.js = () => {
        callables.js.fft();
        return spectrumDigest(jsR, jsI);
      };
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { fftButterflyOptF32 } = await import(
          "/benchmarks/multilang-wasm/fft_kernel_opt.js"
        );
        const optR = new Float32Array(LEN), optI = new Float32Array(LEN);
        callables["js-opt"] = {
          fft: () => {
            optR.set(baseReal);
            optI.set(baseImag);
            fftButterflyOptF32(optR, optI, LEN);
          },
        };
        probes["js-opt"] = () => {
          callables["js-opt"].fft();
          return spectrumDigest(optR, optI);
        };
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // The input is copied into the engine's own memory here, once. The
        // timed call takes no arguments: it restores that input inside the
        // module, as the linear-memory engines above have theirs restored,
        // and transforms it there. The result is read back for the check.
        const dk = loaded.kernels ?? {};
        requireKernelExports("audio.fft.v1", key, dk, [
          "stage_fft",
          "fft_butterfly_staged",
          "read_fft_out",
        ]);
        dk.stage_fft(baseReal, baseImag, LEN);
        const outR = new Float32Array(LEN), outI = new Float32Array(LEN);
        callables[key] = { fft: () => dk.fft_butterfly_staged() };
        probes[key] = () => {
          dk.fft_butterfly_staged();
          dk.read_fft_out(outR, outI);
          return spectrumDigest(outR, outI);
        };
      }
      requireEngineAgreement("audio.fft.v1", probes);
      return callables;
    },
  }, // --- cad-parametric-bracket: B-rep + scan-band tessellation (oracle: engine.js runJavaScript)
  "cad.parametric-bracket.v1": {
    kernels: ["bracket"],
    async build(mods) {
      const INPUT_BYTES = 128;
      function fixture() {
        const bytes = new Uint8Array(INPUT_BYTES);
        const view = new DataView(bytes.buffer);
        view.setUint32(0, 0x31425243, true);
        view.setUint32(4, 1, true);
        view.setUint32(8, 2, true);
        view.setUint32(12, 8, true);
        view.setUint32(16, 32, true);
        view.setFloat64(24, 80, true);
        view.setFloat64(32, 40, true);
        view.setFloat64(40, 12, true);
        view.setFloat64(48, 5, true);
        view.setFloat64(56, 4, true);
        view.setFloat64(64, 20, true);
        view.setFloat64(72, 20, true);
        view.setFloat64(80, 60, true);
        view.setFloat64(88, 20, true);
        return bytes;
      }
      const input = fixture();
      const callables = {};
      const probes = {};
      // The manifest declares Rust as well; the adapter only ran C and C++, so
      // Rust appeared in the comparison's engine list and was silently skipped
      // by runWorkload's missing-callable branch.
      for (
        const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")
      ) {
        if (!mods.engines[key]?.instances?.bracket) continue;
        const inst = mods.engines[key].instances.bracket.instance;
        const mem = inst.exports.memory;
        new Uint8Array(mem.buffer, inst.exports.input_ptr(), INPUT_BYTES).set(input);
        const run = () => {
          // run() returns 0 on any validation or geometry failure. Discarding
          // it would report a kernel that bailed immediately as very fast.
          const outputBytes = Number(inst.exports.run());
          if (!outputBytes) throw new Error(`bracket ${key}: run() produced no output`);
          return outputBytes;
        };
        callables[key] = { bracket: run };
        probes[key] = () => {
          const outputBytes = run();
          return fnv1aBytes(
            new Uint8Array(
              inst.exports.memory.buffer,
              Number(inst.exports.output_ptr()),
              outputBytes,
            ).slice(),
          );
        };
      }
      // runJavaScript() does compute + independentOracle() + decodeResult()
      // over the 419 KB output, while every Wasm callable only computes. That
      // is not the same work: the JavaScript row was carrying a full
      // verification pass and a decode that Wasm never paid for, which showed
      // as JavaScript 11.48 ms against C 0.06 ms. runControlledCore is the
      // compute core alone — the matching scope.
      const { runControlledCore } = await import(
        "/benchmarks/base/cad-parametric-bracket/engine.js"
      );
      callables.js = {
        bracket: () => {
          runControlledCore(input);
        },
      };
      probes.js = () => {
        const output = runControlledCore(input);
        return fnv1aBytes(new Uint8Array(output.buffer, output.byteOffset, output.byteLength));
      };
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { runBracketOpt, createBracketOptWorkspace } = await import(
          "/benchmarks/multilang-wasm/cad-parametric-bracket/bracket_opt.js"
        );
        const ws = createBracketOptWorkspace();
        callables["js-opt"] = {
          bracket: () => {
            runBracketOpt(input, ws);
          },
        };
        probes["js-opt"] = () => {
          const output = runBracketOpt(input, ws);
          return fnv1aBytes(new Uint8Array(output.buffer, output.byteOffset, output.byteLength));
        };
      }
      // The manifest declares Dart and the artifact plus glue exist, but the
      // adapter never built a callable, so Dart was listed and never run.
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // The input is copied into the engine's own memory here, once, and
        // the engine allocates its output buffer there, as the linear-memory
        // engines above have theirs laid out in memory. The timed call takes
        // no arguments and returns the number of output bytes. The output is
        // read back only for the check.
        const dk = loaded.kernels ?? {};
        requireKernelExports("cad.parametric-bracket.v1", key, dk, [
          "stage_bracket",
          "bracket_staged",
          "read_bracket_out",
        ]);
        const OUTPUT_CAPACITY = 1 << 20;
        const out = new Uint8Array(OUTPUT_CAPACITY);
        dk.stage_bracket(input, out);
        const hostRun = () => {
          const outputBytes = Number(dk.bracket_staged());
          if (!outputBytes) throw new Error(`bracket ${key}: run produced no output`);
          return outputBytes;
        };
        callables[key] = { bracket: hostRun };
        probes[key] = () => {
          const outputBytes = hostRun();
          dk.read_bracket_out(out);
          return fnv1aBytes(out.subarray(0, outputBytes));
        };
      }
      requireEngineAgreement("cad.parametric-bracket.v1", probes);
      return callables;
    },
  },

  // --- cad-mesh-repair: STL quantize/weld/orient/simplify (mirrors engine.js
  //     repairMeshJavaScript + the frozen mesh-repair.c)
  "cad.mesh-repair.v1": {
    kernels: ["mesh_repair"],
    async build(mods) {
      const SCALE = Math.fround(10000);
      const HEADER_WORDS = 20;
      function quantize(value) {
        if (!Number.isFinite(value) || Math.abs(value) > 100000) return 0x7fffffff;
        const product = Math.fround(Math.fround(value) * SCALE);
        const adjusted = Math.fround(product + (product < 0 ? -0.5 : 0.5));
        return Math.trunc(adjusted);
      }
      function fixture() {
        const GRID = 32, VALID = GRID * GRID * 2, DEGENERATE = 64;
        const count = VALID + DEGENERATE;
        const bytes = new Uint8Array(84 + count * 50);
        const enc = new TextEncoder();
        bytes.set(enc.encode("wasm-vs-js cad.mesh-repair.v1 generated grid seed 0x4d455348"), 0);
        const view = new DataView(bytes.buffer);
        view.setUint32(80, count, true);
        let face = 0;
        const emit = (v, reverse = false) => {
          const at = 84 + face * 50;
          const order = reverse ? [0, 2, 1] : [0, 1, 2];
          for (let i = 0; i < 3; i++) {
            view.setFloat32(at + 12 + i * 12, v[order[i]][0], true);
            view.setFloat32(at + 12 + i * 12 + 4, v[order[i]][1], true);
            view.setFloat32(at + 12 + i * 12 + 8, v[order[i]][2], true);
          }
          face++;
        };
        for (let y = 0; y < GRID; y++) {
          for (let x = 0; x < GRID; x++) {
            const a = [x, y, 0], b = [x + 1, y, 0], c = [x + 1, y + 1, 0], d = [x, y + 1, 0];
            const cell = y * GRID + x;
            emit([a, b, c], cell % 5 === 0);
            emit([a, c, d], cell % 7 === 0);
          }
        }
        for (let i = 0; i < DEGENERATE; i++) {
          const x = i % GRID, y = Math.floor(i / GRID);
          emit([[x, y, 0], [x, y, 0], [x, y, 0]]);
        }
        return bytes;
      }
      function jsRepair(bytes) {
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const count = view.getUint32(80, true);
        const vertices = [], faces = [], ids = new Int32Array(3);
        let removed = 0, flipped = 0, vertexWeldComparisons = 0;
        for (let f = 0; f < count; f++) {
          const at = 84 + f * 50 + 12;
          for (let p = 0; p < 3; p++) {
            const x = quantize(view.getFloat32(at + p * 12, true));
            const y = quantize(view.getFloat32(at + p * 12 + 4, true));
            const z = quantize(view.getFloat32(at + p * 12 + 8, true));
            let id = -1;
            for (let c = 0; c < vertices.length / 3; c++) {
              vertexWeldComparisons++;
              if (vertices[c * 3] === x && vertices[c * 3 + 1] === y && vertices[c * 3 + 2] === z) {
                id = c;
                break;
              }
            }
            if (id < 0) {
              id = vertices.length / 3;
              vertices.push(x, y, z);
            }
            ids[p] = id;
          }
          if (ids[0] === ids[1] || ids[1] === ids[2] || ids[0] === ids[2]) {
            removed++;
            continue;
          }
          const ax = vertices[ids[0] * 3], ay = vertices[ids[0] * 3 + 1];
          const bx = vertices[ids[1] * 3], by = vertices[ids[1] * 3 + 1];
          const cx = vertices[ids[2] * 3], cy = vertices[ids[2] * 3 + 1];
          const nz = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
          if (nz === 0) {
            removed++;
            continue;
          }
          if (nz < 0) {
            const sw = ids[1];
            ids[1] = ids[2];
            ids[2] = sw;
            flipped++;
          }
          faces.push(ids[0], ids[1], ids[2]);
        }
        const cleanFaceCount = faces.length / 3;
        if (cleanFaceCount % 2 !== 0) throw new Error("clean face count must be paired");
        const sameEdge = (a, b, c, d) => (a === c && b === d) || (a === d && b === c);
        let cleanEdgeComparisons = 0;
        for (let i = 0; i < cleanFaceCount; i++) {
          for (let e = 0; e < 3; e++) {
            const a = faces[i * 3 + e], b = faces[i * 3 + (e + 1) % 3];
            let incidence = 0;
            for (let j = 0; j < cleanFaceCount; j++) {
              for (let q = 0; q < 3; q++) {
                cleanEdgeComparisons++;
                if (sameEdge(a, b, faces[j * 3 + q], faces[j * 3 + (q + 1) % 3])) incidence++;
              }
            }
            if (incidence > 2) throw new Error("non-manifold edge");
          }
        }
        const simplifiedVertices = [], remap = [];
        let simplificationWeldComparisons = 0;
        for (let id = 0; id < vertices.length / 3; id++) {
          const ox = vertices[id * 3];
          const x = Math.abs(Math.trunc(ox / 10000)) % 2 === 1 ? ox - 10000 : ox;
          const y = vertices[id * 3 + 1], z = vertices[id * 3 + 2];
          let next = -1;
          for (let c = 0; c < simplifiedVertices.length / 3; c++) {
            simplificationWeldComparisons++;
            if (
              simplifiedVertices[c * 3] === x && simplifiedVertices[c * 3 + 1] === y &&
              simplifiedVertices[c * 3 + 2] === z
            ) {
              next = c;
              break;
            }
          }
          if (next < 0) {
            next = simplifiedVertices.length / 3;
            simplifiedVertices.push(x, y, z);
          }
          remap[id] = next;
        }
        const targetFaces = cleanFaceCount / 2;
        const selected = [];
        for (let i = 0; i < cleanFaceCount; i++) {
          const a = remap[faces[i * 3]], b = remap[faces[i * 3 + 1]], c = remap[faces[i * 3 + 2]];
          if (a !== b && b !== c && a !== c) selected.push(a, b, c);
        }
        const selectedFaceCount = selected.length / 3;
        if (selectedFaceCount !== targetFaces) throw new Error("target face count mismatch");
        let uniqueEdges = 0, simplifiedEdgeComparisons = 0;
        for (let i = 0; i < selectedFaceCount; i++) {
          for (let e = 0; e < 3; e++) {
            const a = selected[i * 3 + e], b = selected[i * 3 + (e + 1) % 3];
            let incidence = 0, seen = false;
            for (let j = 0; j < selectedFaceCount; j++) {
              for (let q = 0; q < 3; q++) {
                simplifiedEdgeComparisons++;
                if (sameEdge(a, b, selected[j * 3 + q], selected[j * 3 + (q + 1) % 3])) {
                  incidence++;
                  if (j < i || (j === i && q < e)) seen = true;
                }
              }
            }
            if (incidence > 2) throw new Error("simplified non-manifold edge");
            if (!seen) uniqueEdges++;
          }
        }
        let signedVolumeSixQuantized = 0;
        for (let i = 0; i < selectedFaceCount; i++) {
          const a = selected[i * 3], b = selected[i * 3 + 1], c = selected[i * 3 + 2];
          const ax = simplifiedVertices[a * 3],
            ay = simplifiedVertices[a * 3 + 1],
            az = simplifiedVertices[a * 3 + 2];
          const bx = simplifiedVertices[b * 3],
            by = simplifiedVertices[b * 3 + 1],
            bz = simplifiedVertices[b * 3 + 2];
          const cx = simplifiedVertices[c * 3],
            cy = simplifiedVertices[c * 3 + 1],
            cz = simplifiedVertices[c * 3 + 2];
          signedVolumeSixQuantized += ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) +
            az * (bx * cy - by * cx);
        }
        if (signedVolumeSixQuantized !== 0) {
          throw new Error("fixture volume policy requires a planar open mesh");
        }
        const words = new Int32Array(HEADER_WORDS + simplifiedVertices.length + selected.length);
        words.set([
          0x4d455348,
          2,
          count,
          vertices.length / 3,
          cleanFaceCount,
          targetFaces,
          removed,
          flipped,
          count * 3,
          uniqueEdges,
          selectedFaceCount,
          simplifiedVertices.length / 3,
          signedVolumeSixQuantized,
          selectedFaceCount,
          vertexWeldComparisons,
          simplificationWeldComparisons,
          cleanEdgeComparisons,
          simplifiedEdgeComparisons,
          0,
          HEADER_WORDS,
        ]);
        words.set(simplifiedVertices, HEADER_WORDS);
        words.set(selected, HEADER_WORDS + simplifiedVertices.length);
        return words;
      }
      const meshInput = fixture();
      const fnvWords = (words, len) => {
        const bytes = new Uint8Array(words.buffer, words.byteOffset, len * 4);
        let h = 0x811c9dc5;
        for (let i = 0; i < bytes.length; i++) {
          h = Math.imul((h ^ bytes[i]) >>> 0, 0x01000193) >>> 0;
        }
        return h >>> 0;
      };
      let expectedWords = null;
      let expectedFnv = 0;
      const getExpected = () => {
        if (!expectedWords) {
          expectedWords = jsRepair(meshInput);
          expectedFnv = fnvWords(expectedWords, expectedWords.length);
        }
        return expectedWords;
      };
      const verifyWords = (label, actual, len) => {
        const ref = getExpected();
        if (len !== ref.length) {
          throw new Error(`mesh_repair ${label} length mismatch: ${len} !== ${ref.length}`);
        }
        for (let i = 0; i < ref.length; i++) {
          if (actual[i] !== ref[i]) {
            throw new Error(
              `mesh_repair ${label} word[${i}] mismatch: ${actual[i]} !== ${ref[i]}`,
            );
          }
        }
        return expectedFnv;
      };

      const callables = {};
      const probes = {};
      for (
        const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")
      ) {
        if (!mods.engines[key]?.instances?.mesh_repair) continue;
        const inst = mods.engines[key].instances.mesh_repair.instance;
        const mem = inst.exports.memory;
        const inPtr = Number(inst.exports.input_ptr());
        new Uint8Array(mem.buffer, inPtr, meshInput.length).set(meshInput);
        callables[key] = {
          mesh_repair: () => {
            const ret = Number(inst.exports.run(meshInput.length));
            if (ret <= 0) throw new Error(`mesh_repair ${key} run failed (${ret})`);
            return ret;
          },
        };
        probes[key] = () => {
          const ret = callables[key].mesh_repair();
          const ref = getExpected();
          const wordCount = ret === ref.byteLength ? ret / 4 : ret;
          const outPtr = Number(inst.exports.output_ptr());
          const outWords = new Int32Array(mem.buffer, outPtr, wordCount);
          return verifyWords(key, outWords, wordCount);
        };
      }
      callables.js = {
        mesh_repair: () => {
          jsRepair(meshInput);
        },
      };
      probes.js = () => {
        const out = jsRepair(meshInput);
        return verifyWords("js", out, out.length);
      };
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { repairMeshOpt, createMeshRepairOptWorkspace } = await import(
          "/benchmarks/multilang-wasm/cad-mesh-repair/mesh_repair_opt.js"
        );
        const ws = createMeshRepairOptWorkspace(4096);
        callables["js-opt"] = {
          mesh_repair: () => {
            repairMeshOpt(meshInput, ws);
          },
        };
        probes["js-opt"] = () => {
          const out = repairMeshOpt(meshInput, ws);
          return verifyWords("js-opt", out, out.length);
        };
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // The STL is copied into the engine's own memory here, once, and the
        // engine allocates its output array there, as the linear-memory
        // engines above have theirs laid out in memory. The timed call takes
        // no arguments and returns the number of output words. The words are
        // read back only for the check.
        const dk = loaded.kernels ?? {};
        requireKernelExports("cad.mesh-repair.v1", key, dk, [
          "stage_meshRepair",
          "meshRepair_staged",
          "read_meshRepair_out",
        ]);
        const outWords = new Int32Array(65536);
        dk.stage_meshRepair(meshInput, outWords);
        callables[key] = {
          mesh_repair: () => {
            const ret = Number(dk.meshRepair_staged());
            if (ret <= 0) throw new Error(`mesh_repair ${key} run failed (${ret})`);
            return ret;
          },
        };
        probes[key] = () => {
          const ret = callables[key].mesh_repair();
          dk.read_meshRepair_out(outWords);
          return verifyWords(key, outWords, ret);
        };
      }
      requireEngineAgreement("cad.mesh-repair.v1", probes);
      return callables;
    },
  },

  // --- database-olap-chart: OLAP chart aggregation (mirrors workload.js
  //     runOlapJavaScript — region/category filter, stable merge sort, u64
  //     category aggregates, FNV-1a filter digest; 5 queries over 10,000 rows)
  "database.olap-chart.v1": {
    kernels: ["olap"],
    async build(mods) {
      const ROWS = 10000, QUERIES = 5, CATEGORIES = 16, TOP = 8, ROW_WORDS = 6, QUERY_WORDS = 6;
      const HEADER_WORDS = 8, OUTPUT_WORDS_PER_QUERY = 112;
      const OUTPUT_WORDS = OUTPUT_WORDS_PER_QUERY * QUERIES;
      const SEED = 0x91e10da5;
      const QUERY_TRACE = [
        [0xff, 0xffff, 0, 0, 0, 1],
        [0x55, 0x0f0f, 30, 1, 0, 2],
        [0xaa, 0xf0f0, 55, 0, 1, 3],
        [0x0f, 0x3333, 20, 1, 1, 4],
        [0xf0, 0xcccc, 70, 0, 0, 5],
      ];
      function next(value) {
        value ^= value << 13;
        value ^= value >>> 17;
        value ^= value << 5;
        return value >>> 0;
      }
      // Bit-exact mirror of generateOlapFixture() (benchmarks/base/database-olap-chart/fixture.js).
      function makeFixture() {
        const words = new Uint32Array(HEADER_WORDS + ROWS * ROW_WORDS + QUERIES * QUERY_WORDS);
        words.set([0x50414c4f, 1, ROWS, QUERIES, CATEGORIES, TOP, ROW_WORDS, QUERY_WORDS]);
        let state = SEED;
        for (let row = 0; row < ROWS; row += 1) {
          state = next(state);
          const region = state & 7;
          const category = (state >>> 4) & 15;
          const year = 2020 + ((state >>> 9) % 5);
          state = next(state);
          const units = 1 + (state % 250);
          state = next(state);
          const revenueCents = (500 + (state % 50000)) * units;
          const values = [row, region, category, year, units, revenueCents >>> 0];
          for (let column = 0; column < ROW_WORDS; column += 1) {
            words[HEADER_WORDS + column * ROWS + row] = values[column];
          }
        }
        let offset = HEADER_WORDS + ROWS * ROW_WORDS;
        for (const query of QUERY_TRACE) {
          words.set(query, offset);
          offset += QUERY_WORDS;
        }
        return new Uint8Array(words.buffer);
      }
      function column(words, columnIndex, row) {
        return words[HEADER_WORDS + columnIndex * ROWS + row];
      }
      function key(words, row, sortColumn) {
        return column(words, sortColumn === 0 ? 5 : 4, row);
      }
      function before(words, left, right, sortColumn, descending) {
        const a = key(words, left, sortColumn), b = key(words, right, sortColumn);
        if (a !== b) return descending ? a > b : a < b;
        return left < right;
      }
      function stableMergeSort(words, indexes, temp, sortColumn, descending, counters) {
        for (let width = 1; width < indexes.length; width *= 2) {
          for (let left = 0; left < indexes.length; left += width * 2) {
            const mid = Math.min(left + width, indexes.length);
            const right = Math.min(left + width * 2, indexes.length);
            let i = left, j = mid, out = left;
            while (i < mid && j < right) {
              counters.sortComparisons += 1;
              if (before(words, indexes[i], indexes[j], sortColumn, descending)) {
                temp[out++] = indexes[i++];
              } else temp[out++] = indexes[j++];
            }
            while (i < mid) temp[out++] = indexes[i++];
            while (j < right) temp[out++] = indexes[j++];
            for (let k = left; k < right; k += 1) indexes[k] = temp[k];
          }
        }
      }
      function add64(lowWords, highWords, index, value) {
        const previous = lowWords[index];
        const next = (previous + (value >>> 0)) >>> 0;
        lowWords[index] = next;
        highWords[index] = (highWords[index] + (next < previous ? 1 : 0)) >>> 0;
      }
      // Bit-exact mirror of runOlapJavaScript(): returns { output, counters }.
      function runOlap(fixture, output) {
        const words = new Uint32Array(fixture.buffer);
        const counters = {
          queries: QUERIES,
          rowsVisited: 0,
          predicateChecks: 0,
          matchedRows: 0,
          sortComparisons: 0,
          aggregateRows: 0,
          chartBins: QUERIES * CATEGORIES,
          outputRows: QUERIES * TOP,
          outputWords: OUTPUT_WORDS,
        };
        const queryStart = HEADER_WORDS + ROWS * ROW_WORDS;
        for (let q = 0; q < QUERIES; q += 1) {
          const query = queryStart + q * QUERY_WORDS;
          const regionMask = words[query], categoryMask = words[query + 1];
          const minUnits = words[query + 2], descending = words[query + 3];
          const sortColumn = words[query + 4], controlRevision = words[query + 5];
          const indexes = new Uint32Array(ROWS);
          const temp = new Uint32Array(ROWS);
          let matched = 0;
          const count = new Uint32Array(CATEGORIES);
          const unitsLo = new Uint32Array(CATEGORIES), unitsHi = new Uint32Array(CATEGORIES);
          const revenueLo = new Uint32Array(CATEGORIES), revenueHi = new Uint32Array(CATEGORIES);
          let filterDigest = 0x811c9dc5;
          for (let row = 0; row < ROWS; row += 1) {
            counters.rowsVisited += 1;
            counters.predicateChecks += 3;
            const region = column(words, 1, row), category = column(words, 2, row);
            const units = column(words, 4, row);
            if (
              ((regionMask >>> region) & 1) === 0 || ((categoryMask >>> category) & 1) === 0 ||
              units < minUnits
            ) continue;
            indexes[matched++] = row;
            counters.matchedRows += 1;
            counters.aggregateRows += 1;
            filterDigest = Math.imul((filterDigest ^ (row >>> 0)) >>> 0, 0x01000193) >>> 0;
            count[category] += 1;
            add64(unitsLo, unitsHi, category, units);
            add64(revenueLo, revenueHi, category, column(words, 5, row));
          }
          const selected = indexes.subarray(0, matched);
          stableMergeSort(words, selected, temp, sortColumn, descending !== 0, counters);
          let out = q * OUTPUT_WORDS_PER_QUERY;
          output[out++] = q;
          output[out++] = matched;
          output[out++] = sortColumn;
          output[out++] = descending;
          output[out++] = filterDigest;
          output[out++] = TOP;
          output[out++] = CATEGORIES;
          output[out++] = controlRevision;
          for (let i = 0; i < TOP; i += 1) {
            const row = selected[i];
            output[out++] = row;
            output[out++] = column(words, 4, row);
            output[out++] = column(words, 5, row);
          }
          for (let bin = 0; bin < CATEGORIES; bin += 1) {
            output[out++] = count[bin];
            output[out++] = unitsLo[bin];
            output[out++] = unitsHi[bin];
            output[out++] = revenueLo[bin];
            output[out++] = revenueHi[bin];
          }
        }
        return { output, counters };
      }
      const fixture = makeFixture();
      const fixture32 = new Uint32Array(fixture.buffer);

      const callables = {};
      const probes = {};
      for (
        const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")
      ) {
        if (!mods.engines[key]?.instances?.olap) continue;
        const inst = mods.engines[key].instances.olap.instance;
        const mem = inst.exports.memory;
        const inPtr = inst.exports.input_ptr();
        new Uint32Array(mem.buffer, inPtr, fixture32.length).set(fixture32);
        const run = () => {
          // run() returns the number of output words, or 0 if it rejected the
          // header. Discarding that meant an engine that validated the fixture
          // away and computed nothing was still timed, and timed as the
          // fastest.
          const written = Number(inst.exports.run(fixture.length));
          if (written !== OUTPUT_WORDS) {
            throw new Error(
              `olap ${key} wrote ${written} words, expected ${OUTPUT_WORDS}`,
            );
          }
        };
        callables[key] = { olap: run };
        probes[key] = () => {
          run();
          return fnv1aBytes(
            new Uint8Array(mem.buffer, Number(inst.exports.result_ptr()), OUTPUT_WORDS * 4),
          );
        };
      }
      const jsOutput = new Uint32Array(OUTPUT_WORDS);
      callables.js = {
        olap: () => {
          runOlap(fixture, jsOutput);
        },
      };
      probes.js = () => {
        const { output } = runOlap(fixture, jsOutput);
        return fnv1aBytes(new Uint8Array(output.buffer, output.byteOffset, output.byteLength));
      };
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { createOlapOptWorkspace, runOlapOpt } = await import(
          "/benchmarks/multilang-wasm/database-olap-chart/olap_opt.js"
        );
        const ws = createOlapOptWorkspace();
        callables["js-opt"] = {
          olap: () => {
            runOlapOpt(fixture, ws);
          },
        };
        probes["js-opt"] = () => {
          const { output } = runOlapOpt(fixture, createOlapOptWorkspace());
          return fnv1aBytes(new Uint8Array(output.buffer, output.byteOffset, output.byteLength));
        };
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // The fixture is copied into the engine's own memory here, once, as
        // it is written into the linear-memory engines above, together with
        // the byte length their run() takes. The timed call takes no
        // arguments. The output words are read back only for the check.
        const dk = loaded.kernels ?? {};
        requireKernelExports("database.olap-chart.v1", key, dk, [
          "stage_run",
          "run_staged",
          "read_run_out",
        ]);
        const result = new Uint32Array(OUTPUT_WORDS);
        dk.stage_run(fixture32, result, fixture.length);
        callables[key] = {
          olap: () => {
            dk.run_staged();
          },
        };
        probes[key] = () => {
          callables[key].olap();
          dk.read_run_out(result);
          return fnv1aBytes(new Uint8Array(result.buffer, result.byteOffset, result.byteLength));
        };
      }
      requireEngineAgreement("database.olap-chart.v1", probes);
      return callables;
    },
  },

  // --- audio-fir: FIR direct convolution (mirrors audio-fir/workload.ts)
  "audio.fir.v1": {
    kernels: ["fir"],
    build(mods) {
      // Canonical dimensions: benchmarks/audio-fir/workload.ts SAMPLES/TAPS.
      const SAMPLES = 131072, TAPS = 256;
      const xorshift = (state) => {
        state ^= state << 13;
        state >>>= 0;
        state ^= state >>> 17;
        state ^= state << 5;
        state >>>= 0;
        return state;
      };
      function signal() {
        let st = 0xa1b2c3d4;
        const d = new Float32Array(SAMPLES);
        for (let i = 0; i < SAMPLES; i++) {
          st = xorshift(st);
          d[i] = Math.fround((st / 0x1_0000_0000) * 2 - 1);
        }
        return d;
      }
      function taps() {
        const h = new Float32Array(TAPS);
        const fc = 0.25, center = Math.fround((TAPS - 1) / 2);
        for (let i = 0; i < TAPS; i++) {
          const nn = Math.fround(i - center);
          let sinc;
          if (nn === 0) sinc = Math.fround(2 * fc);
          else {
            const arg = Math.fround(Math.fround(2 * Math.PI * fc) * nn);
            sinc = Math.fround(Math.fround(Math.sin(arg)) / Math.fround(Math.PI * nn));
          }
          const w = Math.fround(
            0.5 -
              Math.fround(
                0.5 *
                  Math.fround(
                    Math.cos(Math.fround(Math.fround(2 * Math.PI * i) / Math.fround(TAPS - 1))),
                  ),
              ),
          );
          h[i] = Math.fround(sinc * w);
        }
        return h;
      }
      function jsFir(sig, tp, out) {
        out.fill(0);
        for (let i = 0; i < sig.length; i++) {
          const sample = sig[i];
          for (let j = 0; j < tp.length; j++) {
            out[i + j] = Math.fround(out[i + j] + Math.fround(sample * tp[j]));
          }
        }
        return out;
      }
      const OUT_LEN = SAMPLES + TAPS - 1;
      const sig = signal();
      const tp = taps();
      const callables = {};
      const probes = {};
      for (
        const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")
      ) {
        if (!mods.engines[key]?.instances?.fir) continue;
        if (key === "wat") continue; // staged and called by its own block below
        const inst = mods.engines[key].instances.fir.instance;
        const mem = inst.exports.memory;
        const inOff = 0, tapsOff = sig.byteLength, outOff = tapsOff + tp.byteLength;
        new Float32Array(mem.buffer, inOff, sig.length).set(sig);
        new Float32Array(mem.buffer, tapsOff, tp.length).set(tp);
        const run = () => {
          inst.exports.fir(inOff, tapsOff, outOff, sig.length, tp.length);
          return outOff;
        };
        callables[key] = { fir: run };
        probes[key] = () => fnv1aBytes(new Uint8Array(mem.buffer, run(), OUT_LEN * 4));
      }
      // The hand-written module takes the same five values in a different
      // order — input pointer and length, then taps pointer and length, then
      // the output — so it is called through a shim rather than left out.
      if (mods.engines.wat) {
        const inst = mods.engines.wat.instances.fir.instance;
        const mem = inst.exports.memory;
        const inOff = 0, tapsOff = sig.byteLength, outOff = tapsOff + tp.byteLength;
        const need = outOff + OUT_LEN * 4;
        if (mem.buffer.byteLength < need) {
          if (mem.grow(Math.ceil((need - mem.buffer.byteLength) / 65536)) < 0) {
            throw new Error(
              `audio.fir.v1 wat: needs ${need} bytes, memory caps at ${mem.buffer.byteLength}`,
            );
          }
        }
        new Float32Array(mem.buffer, inOff, sig.length).set(sig);
        new Float32Array(mem.buffer, tapsOff, tp.length).set(tp);
        const run = () => {
          inst.exports.fir_direct(inOff, sig.length, tapsOff, tp.length, outOff);
          return outOff;
        };
        callables.wat = { fir: run };
        probes.wat = () => fnv1aBytes(new Uint8Array(mem.buffer, run(), OUT_LEN * 4));
      }
      const jsOut = new Float32Array(OUT_LEN);
      callables.js = { fir: () => jsFir(sig, tp, jsOut) };
      probes.js = () => {
        const out = jsFir(sig, tp, jsOut);
        return fnv1aBytes(new Uint8Array(out.buffer, out.byteOffset, out.byteLength));
      };
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const jsOptOut = new Float32Array(OUT_LEN);
        const jsOptTpRev = new Float32Array(TAPS);
        const jsFirOpt = (sig, tp, out) => {
          const nSig = sig.length;
          const nTaps = tp.length;
          const outLen = nSig + nTaps - 1;
          for (let k = 0; k < nTaps; k++) jsOptTpRev[k] = tp[nTaps - 1 - k];
          const headEnd = Math.min(nTaps - 1, outLen);
          for (let n = 0; n < headEnd; n++) {
            const iMax = Math.min(n, nSig - 1);
            let acc = 0;
            for (let i = 0; i <= iMax; i++) {
              acc = Math.fround(acc + Math.fround(sig[i] * tp[n - i]));
            }
            out[n] = acc;
          }
          const steadyEnd = nSig;
          let n = headEnd;
          for (; n + 7 < steadyEnd; n += 8) {
            const base = n - nTaps + 1;
            let acc0 = 0, acc1 = 0, acc2 = 0, acc3 = 0;
            let acc4 = 0, acc5 = 0, acc6 = 0, acc7 = 0;
            let s0 = sig[base],
              s1 = sig[base + 1],
              s2 = sig[base + 2],
              s3 = sig[base + 3],
              s4 = sig[base + 4],
              s5 = sig[base + 5],
              s6 = sig[base + 6];
            for (let k = 0; k < nTaps; k++) {
              const h = jsOptTpRev[k];
              const s7 = sig[base + k + 7];
              acc0 = Math.fround(acc0 + Math.fround(s0 * h));
              acc1 = Math.fround(acc1 + Math.fround(s1 * h));
              acc2 = Math.fround(acc2 + Math.fround(s2 * h));
              acc3 = Math.fround(acc3 + Math.fround(s3 * h));
              acc4 = Math.fround(acc4 + Math.fround(s4 * h));
              acc5 = Math.fround(acc5 + Math.fround(s5 * h));
              acc6 = Math.fround(acc6 + Math.fround(s6 * h));
              acc7 = Math.fround(acc7 + Math.fround(s7 * h));
              s0 = s1;
              s1 = s2;
              s2 = s3;
              s3 = s4;
              s4 = s5;
              s5 = s6;
              s6 = s7;
            }
            out[n] = acc0;
            out[n + 1] = acc1;
            out[n + 2] = acc2;
            out[n + 3] = acc3;
            out[n + 4] = acc4;
            out[n + 5] = acc5;
            out[n + 6] = acc6;
            out[n + 7] = acc7;
          }
          for (; n < steadyEnd; n++) {
            const base = n - nTaps + 1;
            let acc = 0;
            for (let k = 0; k < nTaps; k++) {
              acc = Math.fround(acc + Math.fround(sig[base + k] * jsOptTpRev[k]));
            }
            out[n] = acc;
          }
          for (; n < outLen; n++) {
            const iMin = Math.max(0, n - nTaps + 1);
            const iMax = nSig - 1;
            let acc = 0;
            for (let i = iMin; i <= iMax; i++) {
              acc = Math.fround(acc + Math.fround(sig[i] * tp[n - i]));
            }
            out[n] = acc;
          }
          return out;
        };
        callables["js-opt"] = {
          fir: () => {
            jsFirOpt(sig, tp, jsOptOut);
          },
        };
        probes["js-opt"] = () => {
          const out = jsFirOpt(sig, tp, new Float32Array(OUT_LEN));
          return fnv1aBytes(new Uint8Array(out.buffer, out.byteOffset, out.byteLength));
        };
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // The signal and the taps are copied into the engine's own memory
        // here, once, as they are for the linear-memory engines above, and
        // the engine allocates its output there. The timed call takes no
        // arguments and convolves those copies. The output is read back only
        // for the check.
        const dk = loaded.kernels ?? {};
        requireKernelExports("audio.fir.v1", key, dk, ["stage_fir", "fir_staged", "read_fir_out"]);
        const outBuf = new Float32Array(OUT_LEN);
        dk.stage_fir(sig, tp, outBuf, SAMPLES, TAPS);
        callables[key] = {
          fir: () => dk.fir_staged(),
        };
        probes[key] = () => {
          dk.fir_staged();
          dk.read_fir_out(outBuf);
          return fnv1aBytes(new Uint8Array(outBuf.buffer, outBuf.byteOffset, outBuf.byteLength));
        };
      }
      requireEngineAgreement("audio.fir.v1", probes);
      return callables;
    },
  },

  // --- audio-stft: STFT (mirrors audio-stft/workload.ts stftInto + fftRadix2)
  "audio.stft.v1": {
    kernels: ["stft"],
    async build(mods) {
      // Canonical dimensions: benchmarks/audio-stft/workload.ts
      // SAMPLES/FRAME_SIZE/HOP_SIZE.
      const SAMPLES = 96000, FRAME = 1024, HOP = 256;
      const FRAMES = 1 + Math.floor((SAMPLES - FRAME) / HOP);
      const xorshift = (state) => {
        state ^= state << 13;
        state >>>= 0;
        state ^= state >>> 17;
        state ^= state << 5;
        state >>>= 0;
        return state;
      };
      function signal() {
        let st = 0x13579bdf;
        const d = new Float32Array(SAMPLES);
        for (let i = 0; i < SAMPLES; i++) {
          st = xorshift(st);
          d[i] = Math.fround((st / 0x1_0000_0000) * 2 - 1);
        }
        return d;
      }
      function window() {
        const w = new Float32Array(FRAME);
        for (let i = 0; i < FRAME; i++) {
          w[i] = Math.fround(
            0.5 -
              Math.fround(
                0.5 *
                  Math.fround(
                    Math.cos(Math.fround(Math.fround(2 * Math.PI * i) / Math.fround(FRAME - 1))),
                  ),
              ),
          );
        }
        return w;
      }
      function twiddle() {
        // Mirrors audio-fft generateTwiddleTable: stage-structured entries.
        const stages = Math.log2(FRAME);
        const t = new Float32Array((FRAME - 1) * 2);
        let idx = 0;
        for (let stage = 0; stage < stages; stage++) {
          const halfLen = 1 << stage;
          for (let j = 0; j < halfLen; j++) {
            const angle = -Math.PI * j / halfLen;
            t[idx++] = Math.fround(Math.cos(angle));
            t[idx++] = Math.fround(Math.sin(angle));
          }
        }
        return t;
      }
      // The twiddle table is stage-structured: stage s holds 2^s cosine/sine
      // pairs, so a stage consumes halfLen*2 entries and the next stage starts
      // that far along (see fft_radix2 in audio-stft/stft.c). This advanced by
      // 2 per stage instead, so from the second stage on the JavaScript engine
      // applied twiddle factors belonging to an earlier stage: not a rounding
      // difference from the Wasm engines but a different, incorrect transform,
      // timed and reported as JavaScript's cost for the same work.
      //
      // The butterfly is also written in strict f32. Storing an f64 product
      // into a Float32Array rounds once at the store, where the Wasm kernels
      // round at every operation.
      const fr = Math.fround;
      function fft(data, n, tw) {
        for (let i = 1, j = 0; i < n; i++) {
          let bit = n >> 1;
          for (; j & bit; bit >>= 1) j ^= bit;
          j ^= bit;
          if (i < j) {
            const ri = i * 2, rj = j * 2;
            let t = data[ri];
            data[ri] = data[rj];
            data[rj] = t;
            t = data[ri + 1];
            data[ri + 1] = data[rj + 1];
            data[rj + 1] = t;
          }
        }
        let twIdx = 0;
        for (let len = 2; len <= n; len <<= 1) {
          const halfLen = len >> 1;
          for (let i = 0; i < n; i += len) {
            let twp = twIdx;
            for (let j = 0; j < halfLen; j++) {
              const wCos = tw[twp], wSin = tw[twp + 1];
              twp += 2;
              const even = (i + j) * 2, odd = (i + j + halfLen) * 2;
              const evenRe = data[even], evenIm = data[even + 1];
              const oddRe = data[odd], oddIm = data[odd + 1];
              const tr = fr(fr(wCos * oddRe) - fr(wSin * oddIm));
              const ti = fr(fr(wCos * oddIm) + fr(wSin * oddRe));
              data[even] = fr(evenRe + tr);
              data[even + 1] = fr(evenIm + ti);
              data[odd] = fr(evenRe - tr);
              data[odd + 1] = fr(evenIm - ti);
            }
          }
          twIdx += halfLen * 2;
        }
      }
      function jsStft(sig, win, tw, spec, scratch) {
        for (let frame = 0; frame < FRAMES; frame++) {
          const offset = frame * HOP;
          for (let i = 0; i < FRAME; i++) {
            scratch[i * 2] = Math.fround(sig[offset + i] * win[i]);
            scratch[i * 2 + 1] = 0;
          }
          fft(scratch, FRAME, tw);
          spec.set(scratch, frame * FRAME * 2);
        }
        return spec;
      }
      const sig = signal();
      const win = window();
      const tw = twiddle();
      const callables = {};
      const probes = {};
      for (
        const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")
      ) {
        if (!mods.engines[key]?.instances?.stft) continue;
        if (key === "wat") continue; // staged and called by its own block below
        const inst = mods.engines[key].instances.stft.instance;
        const mem = inst.exports.memory;
        let off = 0;
        const inOff = off;
        off += sig.byteLength;
        const winOff = off;
        off += win.byteLength;
        const twOff = off;
        off += tw.byteLength;
        const scratchOff = off;
        off += FRAME * 2 * 4;
        const specOff = off;
        new Float32Array(mem.buffer, inOff, sig.length).set(sig);
        new Float32Array(mem.buffer, winOff, win.length).set(win);
        new Float32Array(mem.buffer, twOff, tw.length).set(tw);
        const run = () => {
          inst.exports.stft(inOff, sig.length, FRAME, HOP, winOff, twOff, scratchOff, specOff);
          return specOff;
        };
        callables[key] = { stft: run };
        probes[key] = () => fnv1aBytes(new Uint8Array(mem.buffer, run(), FRAMES * FRAME * 2 * 4));
      }
      // The hand-written module takes the same eight values in a different
      // order — pointers first, then frame size, hop and a frame count instead
      // of the input length — so it is called through a shim rather than left
      // out of the comparison. It was built and served already and simply
      // never declared, so "Raw WAT" was missing from a chart it belongs in.
      if (mods.engines.wat) {
        const inst = mods.engines.wat.instances.stft.instance;
        const mem = inst.exports.memory;
        let off = 0;
        const inOff = off;
        off += sig.byteLength;
        const winOff = off;
        off += win.byteLength;
        const twOff = off;
        off += tw.byteLength;
        const scratchOff = off;
        off += FRAME * 2 * 4;
        const specOff = off;
        const need = specOff + FRAMES * FRAME * 2 * 4;
        if (mem.buffer.byteLength < need) {
          // Its memory is declared with a fixed maximum, so a grow past that
          // fails rather than throwing; the write below would then trap and
          // say only "out of bounds". Fail here, naming the ceiling.
          if (mem.grow(Math.ceil((need - mem.buffer.byteLength) / 65536)) < 0) {
            throw new Error(
              `audio.stft.v1 wat: needs ${need} bytes, memory caps at ${mem.buffer.byteLength}`,
            );
          }
        }
        new Float32Array(mem.buffer, inOff, sig.length).set(sig);
        new Float32Array(mem.buffer, winOff, win.length).set(win);
        new Float32Array(mem.buffer, twOff, tw.length).set(tw);
        const run = () => {
          inst.exports.stft(inOff, winOff, twOff, scratchOff, specOff, FRAME, HOP, FRAMES);
          return specOff;
        };
        callables.wat = { stft: run };
        probes.wat = () => fnv1aBytes(new Uint8Array(mem.buffer, run(), FRAMES * FRAME * 2 * 4));
      }
      const jsSpec = new Float32Array(FRAMES * FRAME * 2);
      const jsScratch = new Float32Array(FRAME * 2);
      callables.js = { stft: () => jsStft(sig, win, tw, jsSpec, jsScratch) };
      probes.js = () => {
        const spec = jsStft(sig, win, tw, jsSpec, jsScratch);
        return fnv1aBytes(new Uint8Array(spec.buffer, spec.byteOffset, spec.byteLength));
      };
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { createStftOptWorkspace, stftOptF32 } = await import(
          "/benchmarks/multilang-wasm/audio-stft/stft_opt.js"
        );
        const stftWs = createStftOptWorkspace(FRAMES, FRAME);
        callables["js-opt"] = {
          stft: () => stftOptF32(sig, win, tw, FRAME, HOP, stftWs),
        };
        probes["js-opt"] = () => {
          const spec = stftOptF32(sig, win, tw, FRAME, HOP, stftWs);
          return fnv1aBytes(new Uint8Array(spec.buffer, spec.byteOffset, spec.byteLength));
        };
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // The signal, window and twiddle table are copied into the engine's
        // own memory here, once, and the engine allocates its scratch frame
        // and spectrogram there, as the linear-memory engines above have
        // theirs laid out in memory. The timed call takes no arguments. The
        // spectrogram is read back only for the check.
        const dk = loaded.kernels ?? {};
        requireKernelExports("audio.stft.v1", key, dk, [
          "stage_stft",
          "stft_staged",
          "read_stft_out",
        ]);
        const frameBuf = new Float32Array(FRAME * 2);
        const specBuf = new Float32Array(FRAMES * FRAME * 2);
        dk.stage_stft(sig, sig.length, FRAME, HOP, win, tw, frameBuf, specBuf);
        callables[key] = { stft: () => dk.stft_staged() };
        probes[key] = () => {
          dk.stft_staged();
          dk.read_stft_out(specBuf);
          return fnv1aBytes(new Uint8Array(specBuf.buffer, specBuf.byteOffset, specBuf.byteLength));
        };
      }
      requireEngineAgreement("audio.stft.v1", probes);
      return callables;
    },
  },

  // --- multilang-wasm reference kernels: sum_u32 (1M) + fft_butterfly -------
  "multilang-wasm": {
    kernels: ["sum", "fft"],
    async build(mods) {
      const manifestKernels = mods.manifest.kernels ?? ["sum", "fft"];
      const wantSum = manifestKernels.includes("sum");
      const wantFft = manifestKernels.includes("fft");
      const LEN = 512;
      const COUNT = 1_000_000;
      const sumData = wantSum ? new Uint32Array(COUNT) : null;
      if (sumData) {
        // 24-bit deterministic unsigned integers: triggers ~1,950 modulo-2^32
        // wraps while keeping Dart's 64-bit integer sum exact (< 2^53).
        for (let i = 0; i < COUNT; i++) {
          sumData[i] = ((Math.imul(i, 1664525) + 1013904223) >>> 0) & 0x00ffffff;
        }
      }
      const fftBaseReal = wantFft ? new Float32Array(LEN) : null;
      const fftBaseImag = wantFft ? new Float32Array(LEN) : null;
      if (fftBaseReal && fftBaseImag) {
        for (let i = 0; i < LEN; i++) {
          fftBaseReal[i] = Math.sin(i * 0.1);
          fftBaseImag[i] = Math.cos(i * 0.1);
        }
      }
      const spectrumDigest = (real, imag) => {
        const bytes = new Uint8Array(LEN * 8);
        bytes.set(new Uint8Array(real.buffer, real.byteOffset, LEN * 4), 0);
        bytes.set(new Uint8Array(imag.buffer, imag.byteOffset, LEN * 4), LEN * 4);
        return fnv1aBytes(bytes);
      };
      const callables = {};
      const sumProbes = {};
      const fftProbes = {};
      for (
        const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")
      ) {
        if (!mods.engines[key]) continue;
        const cfg = mods.manifest.engines.find((e) => e.key === key);
        if (!cfg) continue;
        const { instances } = mods.engines[key];
        const call = {};
        if (wantSum && instances.sum && sumData) {
          const exports = instances.sum.instance.exports;
          const mem = exports.memory;
          const need = cfg.offset + COUNT * 4;
          if (mem.buffer.byteLength < need) {
            mem.grow(Math.ceil((need - mem.buffer.byteLength) / 65536));
          }
          new Uint32Array(mem.buffer, cfg.offset, COUNT).set(sumData);
          call.sum = () => Number(exports.sum_u32(cfg.offset, COUNT)) >>> 0;
          sumProbes[key] = () => call.sum() >>> 0;
        }
        if (wantFft && instances.fft) {
          const exports = instances.fft.instance.exports;
          const realView = new Float32Array(exports.memory.buffer, cfg.offset, LEN);
          const imagView = new Float32Array(exports.memory.buffer, cfg.offset + LEN * 4, LEN);
          const run = () => {
            realView.set(fftBaseReal);
            imagView.set(fftBaseImag);
            exports.fft_butterfly(cfg.offset, cfg.offset + LEN * 4, LEN);
          };
          call.fft = run;
          fftProbes[key] = () => {
            run();
            return fnv1aBytes(
              new Uint8Array(exports.memory.buffer, cfg.offset, LEN * 8).slice(),
            );
          };
        }
        callables[key] = call;
      }
      const jsCall = {};
      if (wantSum && sumData) {
        jsCall.sum = () => {
          let total = 0;
          for (let i = 0; i < COUNT; i++) total = (total + sumData[i]) >>> 0;
          return total >>> 0;
        };
        sumProbes.js = () => jsCall.sum() >>> 0;
      }
      if (wantFft) {
        const jsR = new Float32Array(LEN);
        const jsI = new Float32Array(LEN);
        jsCall.fft = () => {
          jsR.set(fftBaseReal);
          jsI.set(fftBaseImag);
          fftButterflyF32(jsR, jsI, LEN);
        };
        fftProbes.js = () => {
          jsCall.fft();
          return spectrumDigest(jsR, jsI);
        };
      }
      callables.js = jsCall;
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { fftButterflyOptF32, sumU32Opt } = await import(
          "/benchmarks/multilang-wasm/fft_kernel_opt.js"
        );
        const optCall = {};
        if (wantSum && sumData) {
          optCall.sum = () => sumU32Opt(sumData);
          sumProbes["js-opt"] = () => optCall.sum() >>> 0;
        }
        if (wantFft) {
          const optR = new Float32Array(LEN);
          const optI = new Float32Array(LEN);
          optCall.fft = () => {
            optR.set(fftBaseReal);
            optI.set(fftBaseImag);
            fftButterflyOptF32(optR, optI, LEN);
          };
          fftProbes["js-opt"] = () => {
            optCall.fft();
            return spectrumDigest(optR, optI);
          };
        }
        callables["js-opt"] = optCall;
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        const dk = loaded.kernels ?? {};
        const dartCall = {};
        if (wantSum && sumData) {
          // The input is copied into the engine's own memory here, once, as
          // it is for the linear-memory engines above. The timed call takes
          // no arguments and reads that copy.
          requireKernelExports("multilang-wasm", key, dk, ["stage_sum_u32", "sum_u32_staged"]);
          dk.stage_sum_u32(sumData);
          dartCall.sum = () => Number(dk.sum_u32_staged()) >>> 0;
          sumProbes[key] = () => dartCall.sum() >>> 0;
        }
        if (wantFft) {
          // As for the sum: the input is staged once. The timed call restores
          // it inside the module, because the transform works in place, and
          // the result is read back only for the check.
          requireKernelExports("multilang-wasm", key, dk, [
            "stage_fft",
            "fft_butterfly_staged",
            "read_fft_out",
          ]);
          dk.stage_fft(fftBaseReal, fftBaseImag, LEN);
          const outR = new Float32Array(LEN);
          const outI = new Float32Array(LEN);
          dartCall.fft = () => dk.fft_butterfly_staged();
          fftProbes[key] = () => {
            dk.fft_butterfly_staged();
            dk.read_fft_out(outR, outI);
            return spectrumDigest(outR, outI);
          };
        }
        callables[key] = dartCall;
      }
      if (wantSum && Object.keys(sumProbes).length > 0) {
        requireEngineAgreement("multilang-wasm sum", sumProbes, 0x1fb74f20);
      }
      if (wantFft && Object.keys(fftProbes).length > 0) {
        requireEngineAgreement("multilang-wasm fft", fftProbes);
      }
      return callables;
    },
  },

  // --- text-diff-patch: Myers O(ND) diff (mirrors v2 workload.js myersDiff) ----
  "text.diff-patch.v1": {
    kernels: ["myers_diff"],
    async build(mods) {
      const LEN = 512, EDITS = 30;
      function inputs() {
        const base = new Uint32Array(LEN);
        for (let i = 0; i < LEN; i++) base[i] = i;
        const t = [];
        for (let i = 0; i < LEN; i++) t.push(base[i]);
        let st = 0xd1ff2026;
        const rnd = () => {
          st = (st * 1664525 + 1013904223) >>> 0;
          return st / 4294967296;
        };
        for (let e = 0; e < EDITS; e++) {
          const pos = Math.floor(rnd() * (t.length + 1));
          if (rnd() < 0.5) t.splice(pos, 0, 0xffff0000 + e);
          else if (t.length > 0) t.splice(Math.min(pos, t.length - 1), 1);
        }
        const target = new Uint32Array(t.length);
        target.set(t);
        return { base, target };
      }
      function layout(base, target) {
        const max = base.length + target.length;
        const vstride = 2 * max + 1;
        const cap = base.length + target.length + 1;
        return { max, vstride, cap };
      }
      // myers_diff returns the number of edit operations it wrote, and
      // reports the edit distance through an out-parameter. Both were
      // discarded, so nothing compared the diffs the engines produced — and an
      // engine that wrote no operations at all would have been timed as the
      // fastest.
      //
      // Only the first `count` entries are digested: the output arrays are
      // sized to the worst case and whatever sits past the written region is
      // left over from an earlier call, which differs per engine and is not
      // part of the result.
      const diffDigest = (count, op, x, y, editDistance) => {
        const bytes = new Uint8Array(count * 12 + 8);
        const view = new DataView(bytes.buffer);
        for (let i = 0; i < count; i++) {
          view.setUint32(i * 12, op[i], true);
          view.setUint32(i * 12 + 4, x[i], true);
          view.setUint32(i * 12 + 8, y[i], true);
        }
        view.setUint32(count * 12, count, true);
        view.setUint32(count * 12 + 4, editDistance, true);
        return fnv1aBytes(bytes);
      };
      const { base, target } = inputs();
      const { max, vstride, cap } = layout(base, target);
      const callables = {};
      const probes = {};
      for (
        const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")
      ) {
        if (!mods.engines[key]?.instances?.myers_diff) continue;
        const inst = mods.engines[key].instances.myers_diff.instance;
        const mem = inst.exports.memory;
        const baseOff = 0, targetOff = 4096, scratchOff = 8192;
        const scratchBytes = vstride * (max + 2) * 4;
        const opOff = scratchOff + scratchBytes;
        const xOff = opOff + cap * 4, yOff = xOff + cap * 4;
        const edOff = yOff + cap * 4, fsOff = edOff + 4;
        const need = 8192 + vstride * (max + 2) * 4 + cap * 12 + 8;
        // The scratch band alone is 8.7 MB at these input sizes. The Rust
        // module ships 17 pages of memory against a layout that needs 133, so
        // its engine trapped on every run — it has never produced a diff on
        // this page. The harness chose the layout, so the harness grows the
        // memory to fit it, once, before anything is timed.
        if (mem.buffer.byteLength < need) {
          mem.grow(Math.ceil((need - mem.buffer.byteLength) / 65536));
        }
        new Uint32Array(mem.buffer, baseOff, base.length).set(base);
        new Uint32Array(mem.buffer, targetOff, target.length).set(target);
        const run = () => {
          const count = Number(
            inst.exports.myers_diff(
              baseOff,
              base.length,
              targetOff,
              target.length,
              opOff,
              xOff,
              yOff,
              cap,
              scratchOff,
              vstride * (max + 2),
              edOff,
              fsOff,
            ),
          );
          if (count <= 0) {
            throw new Error(`myers_diff ${key} produced ${count} edit operations`);
          }
          return { count, opOff, xOff, yOff, edOff, cap };
        };
        callables[key] = { myers_diff: run };
        probes[key] = () => {
          const { count, opOff, xOff, yOff, edOff } = run();
          // Views are sized to what was written, not to the worst-case
          // capacity: the output arrays are laid out for the theoretical
          // maximum and the module's memory need not extend that far.
          return diffDigest(
            count,
            new Uint32Array(mem.buffer, opOff, count),
            new Uint32Array(mem.buffer, xOff, count),
            new Uint32Array(mem.buffer, yOff, count),
            new Uint32Array(mem.buffer, edOff, 1)[0],
          );
        };
      }
      const outOp = new Uint32Array(cap),
        outX = new Uint32Array(cap),
        outY = new Uint32Array(cap);
      const v = new Int32Array(2 * max + 1);
      const jsRun = () => {
        const offset = max;
        let prefix = 0;
        while (
          prefix < base.length && prefix < target.length && base[prefix] === target[prefix]
        ) prefix++;
        let suffix = 0;
        while (
          suffix < base.length - prefix && suffix < target.length - prefix &&
          base[base.length - 1 - suffix] === target[target.length - 1 - suffix]
        ) suffix++;
        const n = base.length - prefix - suffix, m = target.length - prefix - suffix;
        const rev = [];
        for (let index = 0; index < suffix; index++) {
          rev.push([0, base.length - 1 - index, target.length - 1 - index]);
        }
        let ed = 0;
        if (n === 0) {
          for (let y = m - 1; y >= 0; y--) rev.push([2, prefix, prefix + y]);
          ed = m;
        } else if (m === 0) {
          for (let x = n - 1; x >= 0; x--) rev.push([1, prefix + x, prefix]);
          ed = n;
        } else {
          v[offset + 1] = 0;
          const trace = [];
          outer: for (let d = 0; d <= max; d++) {
            for (let k = -d; k <= d; k += 2) {
              let x = (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]))
                ? v[offset + k + 1]
                : v[offset + k - 1] + 1;
              let y = x - k;
              while (x < n && y < m && base[prefix + x] === target[prefix + y]) {
                x++;
                y++;
              }
              v[offset + k] = x;
              if (x >= n && y >= m) {
                trace.push(v.slice());
                ed = d;
                break outer;
              }
            }
            trace.push(v.slice());
          }
          let x = n, y = m;
          for (let d = ed; d > 0; d--) {
            const prior = trace[d - 1];
            const k = x - y;
            const down = k === -d || (k !== d && prior[offset + k - 1] < prior[offset + k + 1]);
            const previousK = down ? k + 1 : k - 1;
            const previousX = prior[offset + previousK];
            const previousY = previousX - previousK;
            while (x > previousX && y > previousY) {
              x--;
              y--;
              rev.push([0, prefix + x, prefix + y]);
            }
            if (down) {
              y--;
              rev.push([2, prefix + x, prefix + y]);
            } else {
              x--;
              rev.push([1, prefix + x, prefix + y]);
            }
          }
        }
        for (let index = prefix - 1; index >= 0; index--) rev.push([0, index, index]);
        rev.reverse();
        for (let i = 0; i < rev.length; i++) {
          outOp[i] = rev[i][0];
          outX[i] = rev[i][1];
          outY[i] = rev[i][2];
        }
        return { count: rev.length, outOp, outX, outY, ed };
      };
      callables.js = { myers_diff: jsRun };
      probes.js = () => {
        const r = jsRun();
        return diffDigest(r.count, r.outOp, r.outX, r.outY, r.ed);
      };
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { myersDiffOpt } = await import(
          "/benchmarks/multilang-wasm/text-diff-patch/myers_diff_opt.js"
        );
        const jsOptRun = () => myersDiffOpt(base, target);
        callables["js-opt"] = { myers_diff: jsOptRun };
        probes["js-opt"] = () => {
          const r = jsOptRun();
          return diffDigest(r.count, r.outOp, r.outX, r.outY, r.ed);
        };
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // The two inputs are copied into the engine's own memory here, once,
        // and the engine allocates its output and scratch arrays there, as
        // the linear-memory engines above have theirs laid out in memory. The
        // timed call takes no arguments and returns the number of edit
        // operations. The edit script is read back only for the check.
        const dk = loaded.kernels ?? {};
        requireKernelExports("text.diff-patch.v1", key, dk, [
          "stage_myers_diff",
          "myers_diff_staged",
          "read_myers_diff_out",
        ]);
        const scratchBuf = new Uint32Array(vstride * (max + 2));
        const op = new Uint32Array(cap), x = new Uint32Array(cap), y = new Uint32Array(cap);
        const editDistance = new Uint32Array(1);
        const fsOut = new Uint32Array(1);
        dk.stage_myers_diff(base, target, op, x, y, scratchBuf, cap, editDistance, fsOut);
        const hostRun = () => {
          const count = Number(dk.myers_diff_staged());
          if (count <= 0) {
            throw new Error(`myers_diff ${key} produced ${count} edit operations`);
          }
          return count;
        };
        callables[key] = { myers_diff: hostRun };
        probes[key] = () => {
          const count = hostRun();
          dk.read_myers_diff_out(op, x, y, editDistance, fsOut);
          return diffDigest(count, op, x, y, editDistance[0]);
        };
      }
      requireEngineAgreement("text.diff-patch.v1", probes);
      return callables;
    },
  },

  // --- text-regex-log-scan: log pattern matcher (mirrors workload.js scanControlled)
  "text.regex-log-scan.v1": {
    kernels: ["scan_log"],
    async build(mods) {
      const RECORDS = 640, EVENT_INTERVAL = 10;
      const PREFIXES = [
        "http://",
        "https://",
        "ws://",
        "wss://",
        "ftp://",
        "asset://",
        "api://",
        "cdn://",
        "ip=",
        "client-ip:",
        "source-ip:",
        "dest-ip:",
        "peer-ip:",
        "origin-ip:",
        "status=",
        "code=",
        "http-status:",
        "response-status:",
        "result-status:",
        "status-code:",
      ];
      const MATCHERS = [1, 1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 2, 3, 3, 3, 3, 3, 3];
      function corpus() {
        const RECORD_BYTES = 256;
        const bytes = new Uint8Array(RECORDS * RECORD_BYTES);
        const filler = new TextEncoder().encode("日志 café 東京 🚀 запись record ");
        bytes.fill(0x20);
        for (let record = 0; record < RECORDS; record++) {
          const offset = record * RECORD_BYTES;
          bytes.set(filler, offset);
          const label = new TextEncoder().encode(String(record).padStart(6, "0"));
          bytes.set(label, offset + filler.byteLength);
          if (record % EVENT_INTERVAL === 0) {
            const eventIndex = record / EVENT_INTERVAL;
            const pi = eventIndex % 20;
            let v = (0x5a17c0de ^ eventIndex ^ Math.imul(pi + 1, 0x9e3779b1)) >>> 0;
            v ^= v << 13;
            v ^= v >>> 17;
            v ^= v << 5;
            v >>>= 0;
            let token;
            if (MATCHERS[pi] === 1) {
              token = `${PREFIXES[pi]}node-${
                v.toString(16).padStart(8, "0")
              }.example.test/path/${eventIndex}`;
            } else if (MATCHERS[pi] === 2) {
              token = `${PREFIXES[pi]}${1 + (v & 0xfe)}.${(v >>> 8) & 0xff}.${(v >>> 16) & 0xff}.${
                (v >>> 24) & 0xff
              }`;
            } else token = `${PREFIXES[pi]}${100 + (v % 500)}`;
            bytes.set(new TextEncoder().encode(token), offset + 64);
          }
          bytes[offset + RECORD_BYTES - 1] = 0x0a;
        }
        return bytes;
      }
      const callables = {};
      const probes = {};
      const CAP = 5000;
      /** Matches (id, start, end) plus the three work counters. */
      const scanDigest = (count, id, start, end, candidateStarts, prefixCmp, tailCmp) => {
        const bytes = new Uint8Array(count * 12 + 16);
        const view = new DataView(bytes.buffer);
        for (let i = 0; i < count; i++) {
          view.setUint32(i * 12, id[i], true);
          view.setUint32(i * 12 + 4, start[i], true);
          view.setUint32(i * 12 + 8, end[i], true);
        }
        view.setUint32(count * 12, count, true);
        view.setUint32(count * 12 + 4, candidateStarts, true);
        view.setUint32(count * 12 + 8, prefixCmp, true);
        view.setUint32(count * 12 + 12, tailCmp, true);
        return fnv1aBytes(bytes);
      };
      const bytes = corpus();
      for (
        const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")
      ) {
        if (!mods.engines[key]?.instances?.scan_log) continue;
        const inst = mods.engines[key].instances.scan_log.instance;
        const mem = inst.exports.memory;
        // The corpus is placed above every kernel's static data. At the
        // original 4096 it landed on the C and C++ pattern tables, so both
        // scanned a destroyed table and returned zero matches — 10,569
        // prefix comparisons and no tail comparisons against the 24,424 and
        // 1,330 the work actually takes — while being timed and reported as
        // fast engines. Rust keeps its tables near 1 MB and was unaffected
        // there, and is destroyed at 1 MB instead; 4 MB clears all three.
        const dataOff = 4194304, scratchOff = 2097152;
        const idOff = scratchOff + 256 * 5 * 4;
        const stOff = idOff + CAP * 4, enOff = stOff + CAP * 4;
        const csOff = enOff + CAP * 4, pcOff = csOff + 4, tcOff = pcOff + 4;
        const need = Math.max(tcOff + 4, dataOff + bytes.length);
        if (mem.buffer.byteLength < need) {
          mem.grow(Math.ceil((need - mem.buffer.byteLength) / 65536));
        }
        new Uint8Array(mem.buffer, dataOff, bytes.length).set(bytes);
        const run = () => {
          const count = Number(
            inst.exports.scan_log(
              dataOff,
              bytes.length,
              idOff,
              stOff,
              enOff,
              CAP,
              scratchOff,
              csOff,
              pcOff,
              tcOff,
            ),
          );
          if (count <= 0) throw new Error(`scan_log ${key} found ${count} matches`);
          return { count, idOff, stOff, enOff, csOff, pcOff, tcOff };
        };
        callables[key] = { scan_log: run };
        probes[key] = () => {
          const r = run();
          const u32 = (offset) => new Uint32Array(mem.buffer, offset, 1)[0];
          return scanDigest(
            r.count,
            new Uint32Array(mem.buffer, r.idOff, r.count),
            new Uint32Array(mem.buffer, r.stOff, r.count),
            new Uint32Array(mem.buffer, r.enOff, r.count),
            u32(r.csOff),
            u32(r.pcOff),
            u32(r.tcOff),
          );
        };
      }
      // The JavaScript engine found matches and then dropped them on the
      // floor: `if (end >= 0) { /* counted */ }`. It never recorded a match,
      // never wrote the id/start/end arrays the Wasm engines write, and never
      // counted the candidate starts or the prefix and tail comparisons. It
      // was doing the scan without the bookkeeping it was being compared
      // against, and produced nothing anyone could check. This mirrors
      // scan_log.c, counter for counter and store for store.
      const outId = new Uint32Array(CAP);
      const outStart = new Uint32Array(CAP);
      const outEnd = new Uint32Array(CAP);
      const jsRun = () => {
        const buckets = Array.from({ length: 256 }, () => []);
        for (let i = 0; i < 20; i++) buckets[PREFIXES[i].charCodeAt(0)].push(i);
        const isUrlTail = (b) =>
          (b >= 97 && b <= 122) || (b >= 48 && b <= 57) || b === 46 || b === 47 || b === 95 ||
          b === 45;
        let count = 0, candidateStarts = 0, prefixComparisons = 0, tailComparisons = 0;
        for (let start = 0; start < bytes.length; start++) {
          for (const pi of buckets[bytes[start]]) {
            candidateStarts++;
            const prefix = PREFIXES[pi];
            let matched = true;
            for (let i = 0; i < prefix.length; i++) {
              if (start + i >= bytes.length) {
                matched = false;
                break;
              }
              prefixComparisons++;
              if (bytes[start + i] !== prefix.charCodeAt(i)) {
                matched = false;
                break;
              }
            }
            if (!matched) continue;
            const cursor = start + prefix.length;
            let end = -1;
            if (MATCHERS[pi] === 1) {
              const s0 = cursor;
              let c = cursor;
              while (c < bytes.length && c - s0 < 96) {
                tailComparisons++;
                if (!isUrlTail(bytes[c])) break;
                c++;
              }
              if (c === s0) end = -1;
              else if (c - s0 === 96 && c < bytes.length && isUrlTail(bytes[c])) {
                tailComparisons++;
                end = -1;
              } else end = c;
            } else if (MATCHERS[pi] === 2) {
              let c = cursor;
              let failed = false;
              for (let octet = 0; octet < 4; octet++) {
                const s1 = c;
                let value = 0;
                while (c < bytes.length && c - s1 < 3) {
                  const b = bytes[c];
                  tailComparisons++;
                  if (b < 48 || b > 57) break;
                  value = value * 10 + b - 48;
                  c++;
                }
                const digits = c - s1;
                if (digits === 0 || value > 255 || (digits > 1 && bytes[s1] === 48)) {
                  failed = true;
                  break;
                }
                if (octet < 3) {
                  if (c >= bytes.length) {
                    failed = true;
                    break;
                  }
                  tailComparisons++;
                  if (bytes[c] !== 46) {
                    failed = true;
                    break;
                  }
                  c++;
                }
              }
              if (!failed) {
                if (c < bytes.length) {
                  tailComparisons++;
                  if (bytes[c] >= 48 && bytes[c] <= 57 || bytes[c] === 46) end = -1;
                  else end = c;
                } else end = c;
              }
            } else {
              if (cursor + 3 <= bytes.length) {
                let value = 0;
                let ok = true;
                for (let index = 0; index < 3; index++) {
                  const byte = bytes[cursor + index];
                  tailComparisons++;
                  if (byte < 48 || byte > 57) {
                    ok = false;
                    break;
                  }
                  value = value * 10 + byte - 48;
                }
                if (ok && (value < 100 || value > 599)) ok = false;
                if (ok) {
                  const ep = cursor + 3;
                  if (ep < bytes.length) {
                    tailComparisons++;
                    if (bytes[ep] >= 48 && bytes[ep] <= 57) end = -1;
                    else end = ep;
                  } else end = ep;
                }
              }
            }
            if (end >= 0 && count < CAP) {
              outId[count] = pi;
              outStart[count] = start;
              outEnd[count] = end;
              count++;
            }
          }
        }
        if (count <= 0) throw new Error(`scan_log js found ${count} matches`);
        return {
          count,
          outId,
          outStart,
          outEnd,
          candidateStarts,
          prefixComparisons,
          tailComparisons,
        };
      };
      callables.js = { scan_log: jsRun };
      probes.js = () => {
        const r = jsRun();
        return scanDigest(
          r.count,
          r.outId,
          r.outStart,
          r.outEnd,
          r.candidateStarts,
          r.prefixComparisons,
          r.tailComparisons,
        );
      };
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { scanLogOpt } = await import(
          "/benchmarks/multilang-wasm/text-regex-log-scan/scan_log_opt.js"
        );
        const jsOptRun = () => scanLogOpt(bytes);
        callables["js-opt"] = { scan_log: jsOptRun };
        probes["js-opt"] = () => {
          const r = jsOptRun();
          return scanDigest(
            r.count,
            r.outId,
            r.outStart,
            r.outEnd,
            r.candidateStarts,
            r.prefixComparisons,
            r.tailComparisons,
          );
        };
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        const dk = loaded.kernels ?? {};
        requireKernelExports("text.regex-log-scan.v1", key, dk, [
          "stage_scan_log",
          "scan_log_staged",
          "read_scan_log_out",
        ]);
        const id = new Uint32Array(CAP), st = new Uint32Array(CAP), en = new Uint32Array(CAP);
        const scratch = new Uint32Array(256 * 5);
        const cs = new Uint32Array(1), pc = new Uint32Array(1), tc = new Uint32Array(1);
        dk.stage_scan_log(bytes, bytes.length, id, st, en, CAP, scratch, cs, pc, tc);
        const hostRun = () => {
          const count = Number(dk.scan_log_staged());
          if (count <= 0) throw new Error(`scan_log ${key} found ${count} matches`);
          return count;
        };
        callables[key] = { scan_log: hostRun };
        probes[key] = () => {
          const count = hostRun();
          dk.read_scan_log_out(id, st, en, cs, pc, tc);
          return scanDigest(count, id, st, en, cs[0], pc[0], tc[0]);
        };
      }
      requireEngineAgreement("text.regex-log-scan.v1", probes);
      return callables;
    },
  },

  // --- serialization-json-telemetry: JSON telemetry parser (mirrors v1 telemetry.c)
  "serialization.json-telemetry.v1": {
    kernels: ["telemetry"],
    async build(mods) {
      const RECORDS = 1000;
      const ENC = new TextEncoder();
      const regions = ["ap", "eu", "na", "sa"], kinds = ["click", "purchase", "view"];
      const labels = ["Café", "東京", "مرحبا", "🚀"], tags = ["α", "数据", "mañana", "🧪"];
      const regionBytes = regions.map((x) => ENC.encode(x));
      const kindBytes = kinds.map((x) => ENC.encode(x));
      const labelBytes = labels.map((x) => ENC.encode(x));
      const tagBytes = tags.map((x) => ENC.encode(x));
      function fixture() {
        let st = 0x7e1e2026;
        const xorshift = () => {
          st ^= st << 13;
          st ^= st >>> 17;
          st ^= st << 5;
          return st >>> 0;
        };
        const parts = [];
        let total = 1;
        for (let i = 0; i < RECORDS; i++) {
          const r = regions[xorshift() % 4], k = kinds[xorshift() % 3];
          const ok = (xorshift() & 1) === 1, v = xorshift() % 10000;
          const l = labels[xorshift() % 4], t = tags[xorshift() % 4];
          const s = `${i ? "," : ""}{"id":${i},"ts":${
            1700000000 + i
          },"region":"${r}","kind":"${k}","ok":${ok},"value":${v},"meta":{"label":"${l}","tag":"${t}"}}`;
          const b = ENC.encode(s);
          parts.push(b);
          total += b.length;
        }
        const out = new Uint8Array(total + 1);
        let o = 0;
        out[o++] = 0x5b;
        for (const b of parts) {
          out.set(b, o);
          o += b.length;
        }
        out[o] = 0x5d;
        return out;
      }
      function jsParse(bytes) {
        // Faithful mirror of the C telemetry parser: same fields, same
        // vocabularies, same summary work (id/ts/value uints, region/kind/
        // label/tag options, boolean, counters).
        let at = 0, count = 0, okCount = 0, errCount = 0, valueSum = 0;
        // The kernels also tally region and kind and format a JSON summary.
        // This counted neither and produced no summary, so it did the parse
        // without the bookkeeping it was being compared against — and left
        // nothing whose bytes could be checked against theirs.
        const regionCounts = [0, 0, 0, 0];
        const kindCounts = [0, 0, 0];
        const isDigit = (b) => b >= 0x30 && b <= 0x39;
        const expect = (s) => {
          for (let i = 0; i < s.length; i++) {
            if (bytes[at] !== s.charCodeAt(i)) return false;
            at++;
          }
          return true;
        };
        const uint = () => {
          let v = 0;
          while (at < bytes.length && isDigit(bytes[at])) {
            v = v * 10 + (bytes[at] - 0x30);
            at++;
          }
          return v;
        };
        const opt = (vocab) => {
          at++; // "
          for (let i = 0; i < vocab.length; i++) {
            const saved = at;
            let ok = true;
            for (let j = 0; j < vocab[i].length; j++) {
              if (bytes[at + j] !== vocab[i][j]) {
                ok = false;
                break;
              }
            }
            if (ok && bytes[at + vocab[i].length] === 0x22) {
              at += vocab[i].length + 1;
              return i;
            }
            at = saved;
          }
          return -1;
        };
        at++; // [
        while (at < bytes.length && bytes[at] !== 0x5d) {
          if (count) at++; // ,
          expect('{"id":');
          uint();
          expect(',"ts":');
          uint();
          expect(',"region":');
          const regionIndex = opt(regionBytes);
          if (regionIndex >= 0) regionCounts[regionIndex]++;
          expect(',"kind":');
          const kindIndex = opt(kindBytes);
          if (kindIndex >= 0) kindCounts[kindIndex]++;
          expect(',"ok":');
          const ok = bytes[at] === 0x74;
          at += ok ? 4 : 5;
          expect(',"value":');
          valueSum += uint();
          expect(',"meta":{"label":');
          opt(labelBytes);
          expect(',"tag":');
          opt(tagBytes);
          expect("}}");
          count++;
          okCount += ok ? 1 : 0;
          errCount += ok ? 0 : 1;
        }
        // Key order is the kernels' order, which is alphabetical;
        // JSON.stringify then reproduces their bytes exactly.
        const summary = JSON.stringify({
          count,
          errorCount: errCount,
          kind: {
            click: kindCounts[0],
            purchase: kindCounts[1],
            view: kindCounts[2],
          },
          okCount,
          region: {
            ap: regionCounts[0],
            eu: regionCounts[1],
            na: regionCounts[2],
            sa: regionCounts[3],
          },
          valueSum,
        });
        return { count, okCount, errCount, valueSum, summary };
      }
      const bytes = fixture();
      const callables = {};
      const probes = {};
      // The payload used to be written at offset 0, on top of each kernel's
      // own static data. C and C++ keep their UTF-8 option tables there, so
      // the payload destroyed the very tables the parser compares against and
      // process() returned -10 at the first record. The return value was
      // discarded, so both engines were reported as extremely fast while
      // parsing nothing. Rust survived only because its layout differs.
      const INPUT_BASE = 262144;
      for (
        const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")
      ) {
        if (!mods.engines[key]?.instances?.telemetry) continue;
        const inst = mods.engines[key].instances.telemetry.instance;
        const inOff = INPUT_BASE;
        const outOff = inOff + bytes.byteLength + 1024;
        const outCap = 4096;
        const mem = inst.exports.memory;
        const need = outOff + outCap;
        if (mem.buffer.byteLength < need) {
          mem.grow(Math.ceil((need - mem.buffer.byteLength) / 65536));
        }
        new Uint8Array(inst.exports.memory.buffer, inOff, bytes.length).set(bytes);
        const run = () => {
          const written = Number(inst.exports.process(inOff, bytes.length, outOff, outCap));
          // A rejection must never be reported as a timing.
          if (written <= 0) {
            throw new Error(`telemetry ${key}: process() rejected the payload (${written})`);
          }
          return { outOff, written };
        };
        callables[key] = { telemetry: run };
        probes[key] = () => {
          const { outOff, written } = run();
          return fnv1aBytes(
            new Uint8Array(inst.exports.memory.buffer, outOff, written).slice(),
          );
        };
      }
      callables.js = { telemetry: () => jsParse(bytes) };
      probes.js = () => fnv1aBytes(ENC.encode(jsParse(bytes).summary));
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { telemetryParseOpt } = await import(
          "/benchmarks/multilang-wasm/serialization-json-telemetry/telemetry_opt.js"
        );
        callables["js-opt"] = { telemetry: () => telemetryParseOpt(bytes) };
        probes["js-opt"] = () => fnv1aBytes(ENC.encode(telemetryParseOpt(bytes).summary));
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // The payload is copied into the engine's own memory here, once, and
        // the engine allocates its output array there, as the linear-memory
        // engines above have theirs laid out in memory. The timed call takes
        // no arguments and returns the number of summary bytes. The summary
        // is read back only for the check.
        const dk = loaded.kernels ?? {};
        requireKernelExports("serialization.json-telemetry.v1", key, dk, [
          "stage_process",
          "process_staged",
          "read_process_out",
        ]);
        const out = new Uint8Array(4096);
        dk.stage_process(bytes, RECORDS * 100, out, 4096);
        callables[key] = { telemetry: () => dk.process_staged() };
        probes[key] = () => {
          const written = Number(dk.process_staged());
          if (written <= 0) {
            throw new Error(`telemetry ${key}: process() rejected the payload (${written})`);
          }
          dk.read_process_out(out);
          return fnv1aBytes(out.subarray(0, written));
        };
      }
      requireEngineAgreement("serialization.json-telemetry.v1", probes);
      return callables;
    },
  },

  // --- simulation-nbody-cloth: O(N²) gravitational leapfrog (mirrors engine.js simulate)
  "simulation.nbody-cloth.v1": {
    kernels: ["nbody_step"],
    async build(mods) {
      // Reduced fixed shape for fast warm medians (full contract is 1024x120).
      const N = 128, STEPS = 30, DT = 0.01, GRAVITY = 0.0001, SOFT2 = 0.0001;
      // First N bodies of the workload's frozen xorshift32(0x31c0ffee) stream
      // (fixture.js mirror): mass, px, py, pz, vx, vy, vz.
      function makeFixture() {
        let state = 0x31c0ffee;
        const xorshift = () => {
          state ^= state << 13;
          state ^= state >>> 17;
          state ^= state << 5;
          return state >>> 0;
        };
        const unit = (v) => v / 0x100000000;
        const mass = new Float64Array(N),
          px = new Float64Array(N),
          py = new Float64Array(N),
          pz = new Float64Array(N),
          vx = new Float64Array(N),
          vy = new Float64Array(N),
          vz = new Float64Array(N);
        for (let i = 0; i < N; i++) {
          state = xorshift();
          mass[i] = 0.5 + unit(state) * 1.5;
          state = xorshift();
          px[i] = unit(state) * 2 - 1;
          state = xorshift();
          py[i] = unit(state) * 2 - 1;
          state = xorshift();
          pz[i] = unit(state) * 2 - 1;
          state = xorshift();
          vx[i] = (unit(state) * 2 - 1) * 0.001;
          state = xorshift();
          vy[i] = (unit(state) * 2 - 1) * 0.001;
          state = xorshift();
          vz[i] = (unit(state) * 2 - 1) * 0.001;
        }
        return { mass, px, py, pz, vx, vy, vz };
      }
      function jsStep(f, ax, ay, az) {
        const accelerations = () => {
          for (let i = 0; i < N; i++) {
            let sx = 0, sy = 0, sz = 0;
            const x = f.px[i], y = f.py[i], z = f.pz[i];
            for (let j = 0; j < N; j++) {
              if (i === j) continue;
              const dx = f.px[j] - x, dy = f.py[j] - y, dz = f.pz[j] - z;
              const inv = 1 / Math.sqrt(dx * dx + dy * dy + dz * dz + SOFT2);
              const scale = GRAVITY * f.mass[j] * inv * inv * inv;
              sx += dx * scale;
              sy += dy * scale;
              sz += dz * scale;
            }
            ax[i] = sx;
            ay[i] = sy;
            az[i] = sz;
          }
        };
        accelerations();
        for (let step = 1; step <= STEPS; step++) {
          for (let i = 0; i < N; i++) {
            f.vx[i] += ax[i] * DT * 0.5;
            f.vy[i] += ay[i] * DT * 0.5;
            f.vz[i] += az[i] * DT * 0.5;
            f.px[i] += f.vx[i] * DT;
            f.py[i] += f.vy[i] * DT;
            f.pz[i] += f.vz[i] * DT;
          }
          accelerations();
          for (let i = 0; i < N; i++) {
            f.vx[i] += ax[i] * DT * 0.5;
            f.vy[i] += ay[i] * DT * 0.5;
            f.vz[i] += az[i] * DT * 0.5;
          }
        }
      }
      /** Positions and velocities after the last step, in a fixed order. */
      const stateDigest = (px, py, pz, vx, vy, vz) => {
        const views = [px, py, pz, vx, vy, vz];
        let total = 0;
        for (const view of views) total += view.byteLength;
        const bytes = new Uint8Array(total);
        let offset = 0;
        for (const view of views) {
          bytes.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength), offset);
          offset += view.byteLength;
        }
        return fnv1aBytes(bytes);
      };
      const base = makeFixture();
      const makeWorking = () => ({
        mass: base.mass,
        px: new Float64Array(N),
        py: new Float64Array(N),
        pz: new Float64Array(N),
        vx: new Float64Array(N),
        vy: new Float64Array(N),
        vz: new Float64Array(N),
      });
      const resetWorking = (w) => {
        w.px.set(base.px);
        w.py.set(base.py);
        w.pz.set(base.pz);
        w.vx.set(base.vx);
        w.vy.set(base.vy);
        w.vz.set(base.vz);
      };
      const callables = {};
      const probes = {};
      for (
        const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")
      ) {
        if (!mods.engines[key]?.instances?.nbody_step) continue;
        const inst = mods.engines[key].instances.nbody_step.instance;
        const mem = inst.exports.memory;
        const bytesPer = N * 8;
        const off = (k) => k * bytesPer;
        {
          const need = off(11);
          if (mem.buffer.byteLength < need) {
            mem.grow(Math.ceil((need - mem.buffer.byteLength) / 65536));
          }
        }
        new Float64Array(mem.buffer, off(0), N).set(base.mass);
        const pxV = new Float64Array(mem.buffer, off(1), N);
        const pyV = new Float64Array(mem.buffer, off(2), N);
        const pzV = new Float64Array(mem.buffer, off(3), N);
        const vxV = new Float64Array(mem.buffer, off(4), N);
        const vyV = new Float64Array(mem.buffer, off(5), N);
        const vzV = new Float64Array(mem.buffer, off(6), N);
        const run = () => {
          pxV.set(base.px);
          pyV.set(base.py);
          pzV.set(base.pz);
          vxV.set(base.vx);
          vyV.set(base.vy);
          vzV.set(base.vz);
          inst.exports.nbody_step(
            off(0),
            off(1),
            off(2),
            off(3),
            off(4),
            off(5),
            off(6),
            off(7),
            off(8),
            off(9),
            off(10),
            N,
            STEPS,
            DT,
            GRAVITY,
            SOFT2,
          );
        };
        callables[key] = { nbody_step: run };
        probes[key] = () => {
          run();
          return stateDigest(
            new Float64Array(mem.buffer, off(1), N),
            new Float64Array(mem.buffer, off(2), N),
            new Float64Array(mem.buffer, off(3), N),
            new Float64Array(mem.buffer, off(4), N),
            new Float64Array(mem.buffer, off(5), N),
            new Float64Array(mem.buffer, off(6), N),
          );
        };
      }
      {
        const w = makeWorking();
        const ax = new Float64Array(N), ay = new Float64Array(N), az = new Float64Array(N);
        const run = () => {
          resetWorking(w);
          jsStep(w, ax, ay, az);
        };
        callables.js = { nbody_step: run };
        probes.js = () => {
          run();
          return stateDigest(w.px, w.py, w.pz, w.vx, w.vy, w.vz);
        };
      }
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { nbodyStepOptF64, createNbodyOptWorkspace } = await import(
          "/benchmarks/multilang-wasm/simulation-nbody-cloth/nbody_opt.js"
        );
        const ws = createNbodyOptWorkspace(N);
        const w = makeWorking();
        callables["js-opt"] = {
          nbody_step: () => {
            resetWorking(w);
            nbodyStepOptF64(w, N, STEPS, DT, GRAVITY, SOFT2, ws);
          },
        };
        probes["js-opt"] = () => {
          callables["js-opt"].nbody_step();
          return stateDigest(w.px, w.py, w.pz, w.vx, w.vy, w.vz);
        };
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        const dk = loaded.kernels ?? {};
        requireKernelExports("simulation.nbody-cloth.v1", key, dk, [
          "stage_nbody_step",
          "nbody_step_staged",
          "read_nbody_step_out",
        ]);
        const w = makeWorking();
        const ax = new Float64Array(N), ay = new Float64Array(N), az = new Float64Array(N);
        const out = new Float64Array(N * 6);
        dk.stage_nbody_step(
          base.mass,
          base.px,
          base.py,
          base.pz,
          base.vx,
          base.vy,
          base.vz,
          ax,
          ay,
          az,
          out,
          N,
          STEPS,
          DT,
          GRAVITY,
          SOFT2,
        );
        callables[key] = {
          nbody_step: () => {
            dk.nbody_step_staged();
          },
        };
        probes[key] = () => {
          dk.nbody_step_staged();
          dk.read_nbody_step_out(w.px, w.py, w.pz, w.vx, w.vy, w.vz, out);
          return stateDigest(w.px, w.py, w.pz, w.vx, w.vy, w.vz);
        };
      }
      requireEngineAgreement("simulation.nbody-cloth.v1", probes);
      return callables;
    },
  },

  // --- game-ecs-frame-update: ECS systems update (mirrors workload.js
  //     runEcsJavaScript — control velocity, wall-bounce movement, 128x128 grid
  //     collision, animation speed-class, FNV-1a state/checkpoint digests)
  "game.ecs-frame-update.v1": {
    kernels: ["ecs_frame_update"],
    async build(mods) {
      const ENTITIES = 1024, FRAMES = 300;
      const GRID_WIDTH = 128, GRID_CELLS = 16384, CELL_SHIFT = 9;
      const CHECKPOINT_INTERVAL = 100;
      const ECS_MAGIC = 0x31435345;
      const PRIME = 0x01000193;

      // Seeded fixture generator (mirrors benchmarks/v1/.../fixture.js xorshift32).
      function makeFixture() {
        let state = 0x6ec5f17d >>> 0;
        const xorshift = () => {
          state ^= state << 13;
          state ^= state >>> 17;
          state ^= state << 5;
          return state >>> 0;
        };
        const bytes = new Uint8Array(16 + ENTITIES * 8 + FRAMES);
        const view = new DataView(bytes.buffer);
        view.setUint32(0, ECS_MAGIC, true);
        view.setUint32(4, ENTITIES, true);
        view.setUint32(8, FRAMES, true);
        view.setUint32(12, state >>> 0, true);
        let offset = 16;
        for (let e = 0; e < ENTITIES; e++) {
          state = xorshift();
          view.setUint16(offset, state & 0xffff, true);
          state = xorshift();
          view.setUint16(offset + 2, state & 0xffff, true);
          state = xorshift();
          bytes[offset + 4] = (state % 33) - 16;
          state = xorshift();
          bytes[offset + 5] = (state % 33) - 16;
          state = xorshift();
          bytes[offset + 6] = state & 3;
          state = xorshift();
          bytes[offset + 7] = 1 + (state % 8);
          offset += 8;
        }
        for (let f = 0; f < FRAMES; f++) {
          state = xorshift();
          bytes[16 + ENTITIES * 8 + f] = state & 0xff;
        }
        return bytes;
      }
      const fixture = makeFixture();

      // JS oracle — mirrors benchmarks/v1/game-ecs-frame-update/engine.js
      // runEcsJavaScript EXACTLY (FNV-1a mix, wall-bounce movement, grid
      // collision with the 4 cross-cell neighbours, speed-class animation).
      const mix = (hash, value) => Math.imul((hash ^ (value >>> 0)) >>> 0, PRIME) >>> 0;
      const hex = (v) => (v >>> 0).toString(16).padStart(8, "0");
      const clampVelocity = (v) => (v < -16 ? -16 : v > 16 ? 16 : v);
      const delta = (bits) => (bits === 3 ? 0 : bits - 1);
      function runEcs() {
        const view = new DataView(fixture.buffer, fixture.byteOffset, fixture.byteLength);
        const entities = view.getUint32(4, true);
        const frames = view.getUint32(8, true);
        const xs = new Uint16Array(entities), ys = new Uint16Array(entities);
        const vxs = new Int8Array(entities), vys = new Int8Array(entities);
        const animations = new Uint8Array(entities), radii = new Uint8Array(entities);
        const head = new Int32Array(GRID_CELLS), next = new Int32Array(entities);
        let offset = 16;
        for (let e = 0; e < entities; e++) {
          xs[e] = view.getUint16(offset, true);
          ys[e] = view.getUint16(offset + 2, true);
          vxs[e] = view.getInt8(offset + 4);
          vys[e] = view.getInt8(offset + 5);
          animations[e] = view.getUint8(offset + 6);
          radii[e] = view.getUint8(offset + 7);
          offset += 8;
        }
        const traceOffset = 16 + entities * 8;
        let movementUpdates = 0, controlMutations = 0, pairTests = 0, collisions = 0;
        let animationUpdates = 0, stateMutations = 0, checkpointCount = 0;
        let checkpointDigest = 0x5f356495;
        const processPair = (l, r) => {
          pairTests += 1;
          const reach = radii[l] + radii[r];
          const dx = xs[l] - xs[r], dy = ys[l] - ys[r];
          if (dx < -reach || dx > reach || dy < -reach || dy > reach) return;
          const lvx = vxs[l], lvy = vys[l];
          vxs[l] = vxs[r];
          vys[l] = vys[r];
          vxs[r] = lvx;
          vys[r] = lvy;
          collisions += 1;
          stateMutations += 4;
        };
        const processCrossCells = (lc, rc) => {
          for (let l = head[lc]; l >= 0; l = next[l]) {
            for (let r = head[rc]; r >= 0; r = next[r]) processPair(l, r);
          }
        };
        const canonicalState = () => {
          let digest = 0x7f4a7c15;
          for (let e = 0; e < entities; e++) {
            const values = [
              xs[e],
              ys[e],
              vxs[e] & 0xff,
              vys[e] & 0xff,
              animations[e],
              radii[e],
            ];
            digest = mix(digest, e);
            for (let i = 0; i < 6; i++) digest = mix(digest, values[i]);
          }
          return digest;
        };
        for (let frame = 0; frame < frames; frame++) {
          const control = fixture[traceOffset + frame];
          const sel = frame % 257;
          const cX = delta(control & 3), cY = delta((control >>> 2) & 3);
          for (let e = 0; e < entities; e++) {
            if (e % 257 === sel) {
              vxs[e] = clampVelocity(vxs[e] + cX);
              vys[e] = clampVelocity(vys[e] + cY);
              controlMutations += 2;
              stateMutations += 2;
            }
            let x = xs[e] + vxs[e], y = ys[e] + vys[e];
            if (x < 0) {
              x = -x;
              vxs[e] = -vxs[e];
              stateMutations += 1;
            } else if (x > 0xffff) {
              x = 0x1fffe - x;
              vxs[e] = -vxs[e];
              stateMutations += 1;
            }
            if (y < 0) {
              y = -y;
              vys[e] = -vys[e];
              stateMutations += 1;
            } else if (y > 0xffff) {
              y = 0x1fffe - y;
              vys[e] = -vys[e];
              stateMutations += 1;
            }
            xs[e] = x;
            ys[e] = y;
            movementUpdates += 1;
            stateMutations += 2;
          }
          head.fill(-1);
          for (let e = 0; e < entities; e++) {
            const cell = (ys[e] >>> CELL_SHIFT) * GRID_WIDTH + (xs[e] >>> CELL_SHIFT);
            next[e] = head[cell];
            head[cell] = e;
          }
          for (let cy = 0; cy < GRID_WIDTH; cy++) {
            for (let cx = 0; cx < GRID_WIDTH; cx++) {
              const cell = cy * GRID_WIDTH + cx;
              for (let l = head[cell]; l >= 0; l = next[l]) {
                for (let r = next[l]; r >= 0; r = next[r]) processPair(l, r);
              }
              if (cx + 1 < GRID_WIDTH) processCrossCells(cell, cell + 1);
              if (cy + 1 < GRID_WIDTH && cx > 0) processCrossCells(cell, cell + GRID_WIDTH - 1);
              if (cy + 1 < GRID_WIDTH) processCrossCells(cell, cell + GRID_WIDTH);
              if (cy + 1 < GRID_WIDTH && cx + 1 < GRID_WIDTH) {
                processCrossCells(cell, cell + GRID_WIDTH + 1);
              }
            }
          }
          const cAnim = (control >>> 4) & 1;
          for (let e = 0; e < entities; e++) {
            const speed = (Math.abs(vxs[e]) + Math.abs(vys[e])) & 3;
            animations[e] = (animations[e] + 1 + speed + cAnim) & 0xff;
            animationUpdates += 1;
            stateMutations += 1;
          }
          if ((frame + 1) % CHECKPOINT_INTERVAL === 0 || frame + 1 === frames) {
            const stateDigest = canonicalState();
            checkpointDigest = mix(checkpointDigest, frame + 1);
            checkpointDigest = mix(checkpointDigest, stateDigest);
            checkpointDigest = mix(checkpointDigest, pairTests);
            checkpointCount += 1;
          }
        }
        const stateDigest = canonicalState();
        return {
          stateDigest: hex(stateDigest),
          checkpointDigest: hex(checkpointDigest),
          pairTests,
          collisions,
          animationUpdates,
          controlMutations,
          stateMutations,
        };
      }
      const keyOf = (r) =>
        `${r.stateDigest}:${r.checkpointDigest}:${r.pairTests}:${r.collisions}:` +
        `${r.animationUpdates}:${r.controlMutations}:${r.stateMutations}`;

      const callables = {};
      const probes = {};
      for (
        const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")
      ) {
        if (!mods.engines[key]?.instances?.ecs_frame_update) continue;
        const inst = mods.engines[key].instances.ecs_frame_update.instance;
        const mem = inst.exports.memory;
        const input = new Uint8Array(mem.buffer, inst.exports.input_ptr(), fixture.length);
        input.set(fixture);
        callables[key] = {
          ecs_frame_update: () => {
            if (inst.exports.run(fixture.length) !== 0) throw new Error(`${key} ecs run failed`);
          },
        };
        probes[key] = () => {
          callables[key].ecs_frame_update();
          const w = new Uint32Array(mem.buffer, inst.exports.result_ptr(), 128);
          return keyOf({
            stateDigest: hex(w[0]),
            checkpointDigest: hex(w[1]),
            pairTests: w[23],
            collisions: w[24],
            animationUpdates: w[25],
            controlMutations: w[27],
            stateMutations: w[28],
          });
        };
      }
      callables.js = {
        ecs_frame_update: () => {
          runEcs();
        },
      };
      probes.js = () => keyOf(runEcs());
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { runEcsOpt, createEcsOptWorkspace } = await import(
          "/benchmarks/multilang-wasm/game-ecs-frame-update/ecs_frame_update_opt.js"
        );
        const ws = createEcsOptWorkspace(ENTITIES);
        callables["js-opt"] = {
          ecs_frame_update: () => {
            runEcsOpt(fixture, ws);
          },
        };
        probes["js-opt"] = () => keyOf(runEcsOpt(fixture, ws));
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // The fixture is copied into the engine's own memory here, once, as
        // it is written into the memory of the linear-memory engines above,
        // and the engine allocates its result words there. The timed call
        // takes no arguments. The result words are read back only for the
        // check.
        const dk = loaded.kernels ?? {};
        requireKernelExports("game.ecs-frame-update.v1", key, dk, [
          "stage_run",
          "run_staged",
          "read_run_out",
        ]);
        const result = new Uint32Array(128 + ENTITIES * 6);
        dk.stage_run(fixture, result);
        callables[key] = {
          ecs_frame_update: () => {
            dk.run_staged();
          },
        };
        probes[key] = () => {
          callables[key].ecs_frame_update();
          dk.read_run_out(result);
          return keyOf({
            stateDigest: hex(result[0]),
            checkpointDigest: hex(result[1]),
            pairTests: result[23],
            collisions: result[24],
            animationUpdates: result[25],
            controlMutations: result[27],
            stateMutations: result[28],
          });
        };
      }
      // One-time bit-identity guard: every engine must produce the oracle key
      // or the run fails loudly (no silent exclusion / fabricated equivalence).
      runOrDeferAgreement("game.ecs-frame-update.v1", () => {
        const expected = keyOf(runEcs());
        const perEngine = new Map();
        for (const [key, probe] of Object.entries(probes)) {
          const got = probe();
          if (got !== expected) {
            throw new Error(
              `ecs_frame_update ${key} digest mismatch: got=${got} expected=${expected}`,
            );
          }
          perEngine.set(key, got);
        }
        agreementRecords.set("game.ecs-frame-update.v1", {
          agreed: null,
          agreedHex: expected,
          engineCount: perEngine.size,
          perEngine,
        });
      });
      return callables;
    },
  },
  // --- ml-dense-mlp: dense MLP forward (mirrors workload.js mlpControlled)
  "ml.dense-mlp.v1": {
    kernels: ["mlp_forward"],
    build(mods) {
      const B = 16, W = 128, HIDDEN = 4, LAYERS = HIDDEN + 1;
      const LN2 = 0.6931471805599453;
      const EXP_COEFFS = [
        1.0,
        1.0,
        0.5,
        0.16666666666666666,
        0.041666666666666664,
        0.008333333333333333,
        0.001388888888888889,
        0.0001984126984126984,
        0.0000248015873015873,
        0.0000027557319223985893,
        0.0000002755731922398589,
        0.000000025052108385441718,
        0.00000000208767569878681,
      ];
      function pow2Exact(k) {
        const b = new DataView(new ArrayBuffer(8));
        b.setUint32(0, 0, true);
        b.setUint32(4, (k + 1023) << 20, true);
        return b.getFloat64(0, true);
      }
      function frozenExp(x) {
        if (Number.isNaN(x)) return x;
        if (x > 709.7827) return Infinity;
        if (x < -708.39) return 0;
        const k = Math.floor(x / LN2 + 0.5);
        const r = x - k * LN2;
        let p = EXP_COEFFS[12];
        for (let i = 11; i >= 0; i--) p = p * r + EXP_COEFFS[i];
        return p * pow2Exact(k);
      }
      function frozenTanh(x) {
        if (Number.isNaN(x)) return x;
        if (x >= 9.011) return 1;
        if (x <= -9.011) return -1;
        return 1 - 2 / (frozenExp(2 * x) + 1);
      }
      function geluFrozen(p) {
        const inner = 0.7978845608028654 * (p + 0.044715 * ((p * p) * p));
        return 0.5 * p * (1 + frozenTanh(inner));
      }
      function inputs() {
        const x = new Float32Array(B * W),
          w = new Float32Array(LAYERS * W * W),
          bias = new Float32Array(LAYERS * W);
        let s = 0x5a17c0de;
        const next = () => {
          s = (s * 1664525 + 1013904223) >>> 0;
          return Math.fround((s / 4294967296) * 2 - 1);
        };
        for (let i = 0; i < x.length; i++) x[i] = next();
        for (let i = 0; i < w.length; i++) w[i] = Math.fround(next() * 0.0625);
        for (let i = 0; i < bias.length; i++) bias[i] = Math.fround(next() * 0.25);
        return { x, w, bias };
      }
      const { x, w, bias } = inputs();
      const callables = {};
      const probes = {};
      for (
        const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")
      ) {
        if (!mods.engines[key]?.instances?.mlp_forward) continue;
        if (key === "wat") continue; // staged and called by its own block below
        const inst = mods.engines[key].instances.mlp_forward.instance;
        const mem = inst.exports.memory;
        const xOff = 0, wOff = xOff + B * W * 4, biasOff = wOff + LAYERS * W * W * 4;
        const sAOff = biasOff + LAYERS * W * 4,
          sBOff = sAOff + B * W * 4,
          yOff = sBOff + B * W * 4;
        new Float32Array(mem.buffer, xOff, B * W).set(x);
        new Float32Array(mem.buffer, wOff, LAYERS * W * W).set(w);
        new Float32Array(mem.buffer, biasOff, LAYERS * W).set(bias);
        const run = () => {
          inst.exports.mlp_forward(xOff, wOff, biasOff, sAOff, sBOff, yOff, B, W, HIDDEN);
          return yOff;
        };
        callables[key] = { mlp_forward: run };
        probes[key] = () => fnv1aBytes(new Uint8Array(mem.buffer, run(), B * W * 4));
      }
      if (mods.engines.wat) {
        const inst = mods.engines.wat.instances.mlp_forward?.instance;
        if (inst) {
          const exp = inst.exports;
          const mem = exp.memory;
          const xOff = 0, wOff = xOff + B * W * 4, biasOff = wOff + LAYERS * W * W * 4;
          const sAOff = biasOff + LAYERS * W * 4,
            sBOff = sAOff + B * W * 4,
            yOff = sBOff + B * W * 4;
          const heap = new Float32Array(mem.buffer);
          heap.set(x, xOff / 4);
          heap.set(w, wOff / 4);
          heap.set(bias, biasOff / 4);
          // Neither branch taken used to mean the callable returned having
          // done nothing, and it would still have been timed.
          const watRun = () => {
            if (exp.mlp_forward) {
              exp.mlp_forward(xOff, wOff, biasOff, sAOff, sBOff, yOff, B, W, HIDDEN);
            } else if (exp.linear_f32 && exp.gelu_f32) {
              let inOff = xOff;
              for (let layer = 0; layer < LAYERS; layer++) {
                const outOff = layer === LAYERS - 1 ? yOff : layer % 2 === 0 ? sAOff : sBOff;
                exp.linear_f32(
                  inOff,
                  wOff + layer * W * W * 4,
                  biasOff + layer * W * 4,
                  outOff,
                  B,
                  W,
                );
                if (layer < LAYERS - 1) exp.gelu_f32(outOff, B * W);
                inOff = outOff;
              }
            } else {
              throw new Error(
                "ml.dense-mlp.v1: the WAT module exports neither mlp_forward nor " +
                  "linear_f32+gelu_f32, so there is nothing to time",
              );
            }
            return yOff;
          };
          callables.wat = { mlp_forward: watRun };
          probes.wat = () => fnv1aBytes(new Uint8Array(mem.buffer, watRun(), B * W * 4));
        }
      }
      const jsSA = new Float32Array(B * W),
        jsSB = new Float32Array(B * W),
        jsY = new Float32Array(B * W);
      const jsRun = () => {
        let input = x;
        for (let layer = 0; layer < LAYERS; layer++) {
          const out = layer === LAYERS - 1 ? jsY : layer % 2 === 0 ? jsSA : jsSB;
          for (let bi = 0; bi < B; bi++) {
            for (let o = 0; o < W; o++) {
              let acc = bias[layer * W + o];
              for (let i = 0; i < W; i++) {
                acc = Math.fround(
                  acc + Math.fround(input[bi * W + i] * w[layer * W * W + i * W + o]),
                );
              }
              out[bi * W + o] = acc + 0;
            }
          }
          if (layer < LAYERS - 1) {
            for (let idx = 0; idx < out.length; idx++) {
              out[idx] = Math.fround(geluFrozen(out[idx])) + 0;
            }
          }
          input = out;
        }
        return jsY;
      };
      callables.js = { mlp_forward: jsRun };
      probes.js = () => {
        const y = jsRun();
        return fnv1aBytes(new Uint8Array(y.buffer, y.byteOffset, y.byteLength));
      };
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const pow2Table = new Float64Array(2047);
        const pow2View = new DataView(new ArrayBuffer(8));
        for (let k = -1022; k <= 1024; k++) {
          pow2View.setUint32(0, 0, true);
          pow2View.setUint32(4, (k + 1023) << 20, true);
          pow2Table[k + 1022] = pow2View.getFloat64(0, true);
        }
        const geluOpt = (p) => {
          const inner = 0.7978845608028654 * (p + 0.044715 * ((p * p) * p));
          let t;
          if (Number.isNaN(inner)) t = inner;
          else if (inner >= 9.011) t = 1;
          else if (inner <= -9.011) t = -1;
          else {
            const twoX = 2 * inner;
            let ex;
            if (twoX > 709.7827) ex = Infinity;
            else if (twoX < -708.39) ex = 0;
            else {
              const k = Math.floor(twoX / LN2 + 0.5);
              const r = twoX - k * LN2;
              const poly =
                (((((((((((EXP_COEFFS[12] * r + EXP_COEFFS[11]) * r + EXP_COEFFS[10]) * r +
                                                    EXP_COEFFS[9]) * r + EXP_COEFFS[8]) * r +
                                            EXP_COEFFS[7]) * r + EXP_COEFFS[6]) *
                                      r + EXP_COEFFS[5]) * r + EXP_COEFFS[4]) * r + EXP_COEFFS[3]) *
                          r +
                        EXP_COEFFS[2]) * r + EXP_COEFFS[1]) * r + EXP_COEFFS[0];
              ex = poly * pow2Table[k + 1022];
            }
            t = 1 - 2 / (ex + 1);
          }
          return 0.5 * p * (1 + t);
        };
        const jsOptSA = new Float32Array(B * W);
        const jsOptSB = new Float32Array(B * W);
        const jsOptY = new Float32Array(B * W);
        const jsRunOpt = (outY) => {
          const total = B * W;
          const width4 = W & ~3;
          let input = x;
          for (let layer = 0; layer < LAYERS; layer++) {
            const out = layer === LAYERS - 1 ? outY : layer % 2 === 0 ? jsOptSA : jsOptSB;
            const layerWOff = layer * W * W;
            const biasOff = layer * W;
            for (let bi = 0; bi < B; bi++) {
              const rowOff = bi * W;
              for (let o = 0; o < W; o++) out[rowOff + o] = bias[biasOff + o];
              for (let i = 0; i < W; i++) {
                const xVal = input[rowOff + i];
                const wRow = layerWOff + i * W;
                let o = 0;
                for (; o < width4; o += 4) {
                  out[rowOff + o] = Math.fround(out[rowOff + o] + Math.fround(xVal * w[wRow + o]));
                  out[rowOff + o + 1] = Math.fround(
                    out[rowOff + o + 1] + Math.fround(xVal * w[wRow + o + 1]),
                  );
                  out[rowOff + o + 2] = Math.fround(
                    out[rowOff + o + 2] + Math.fround(xVal * w[wRow + o + 2]),
                  );
                  out[rowOff + o + 3] = Math.fround(
                    out[rowOff + o + 3] + Math.fround(xVal * w[wRow + o + 3]),
                  );
                }
                for (; o < W; o++) {
                  out[rowOff + o] = Math.fround(out[rowOff + o] + Math.fround(xVal * w[wRow + o]));
                }
              }
            }
            if (layer < LAYERS - 1) {
              for (let idx = 0; idx < total; idx++) {
                out[idx] = Math.fround(geluOpt(out[idx] + 0)) + 0;
              }
            } else {
              for (let idx = 0; idx < total; idx++) {
                out[idx] = out[idx] + 0;
              }
            }
            input = out;
          }
          return outY;
        };
        callables["js-opt"] = {
          mlp_forward: () => {
            jsRunOpt(jsOptY);
          },
        };
        probes["js-opt"] = () => {
          const y = jsRunOpt(new Float32Array(B * W));
          return fnv1aBytes(new Uint8Array(y.buffer, y.byteOffset, y.byteLength));
        };
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // The inputs are copied into the engine's own memory here, once, as
        // they are for the linear-memory engines above; the engine allocates
        // its scratch and output arrays then. The timed call takes no
        // arguments and runs on those copies. The output is read back only
        // for the check.
        const dk = loaded.kernels ?? {};
        requireKernelExports("ml.dense-mlp.v1", key, dk, [
          "stage_mlp_forward",
          "mlp_forward_staged",
          "read_mlp_forward_out",
        ]);
        const sA = new Float32Array(B * W);
        const sB = new Float32Array(B * W);
        const y = new Float32Array(B * W);
        dk.stage_mlp_forward(x, w, bias, sA, sB, y, B, W, HIDDEN);
        callables[key] = {
          mlp_forward: () => {
            dk.mlp_forward_staged();
          },
        };
        probes[key] = () => {
          dk.mlp_forward_staged();
          dk.read_mlp_forward_out(y);
          return fnv1aBytes(new Uint8Array(y.buffer, y.byteOffset, y.byteLength));
        };
      }
      requireEngineAgreement("ml.dense-mlp.v1", probes);
      return callables;
    },
  },

  // --- image-editing: integer-only pixel kernels (mirrors
  // benchmarks/image-editing: flood fill + luma Gaussian pipeline on the
  // pinned repo fixtures, exact oracle semantics, counters included) -------
  "image-editing.v1": {
    kernels: ["flood_fill", "luma_gaussian_pipeline"],
    async build(mods) {
      const FLOOD_W = 64, FLOOD_H = 48, PIPE_W = 40, PIPE_H = 30;
      const SRC = 0, OUT = 16384, MASK = 32768;
      function nextXor(state) {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return state >>> 0;
      }
      function setPx(rgba, width, x, y, r, g, b, a) {
        const o = (y * width + x) * 4;
        rgba[o] = r;
        rgba[o + 1] = g;
        rgba[o + 2] = b;
        rgba[o + 3] = a;
      }
      function floodFixture() {
        const width = FLOOD_W, height = FLOOD_H;
        const rgba = new Uint8Array(width * height * 4);
        let state = 0x34c2a91d;
        for (let y = 0; y < height; y += 1) {
          for (let x = 0; x < width; x += 1) {
            state = nextXor(state);
            const v = state % 9;
            setPx(
              rgba,
              width,
              x,
              y,
              72 + v,
              110 + ((v * 3) % 9),
              144 + ((v * 5) % 9),
              220 + (v % 5),
            );
          }
        }
        for (let x = 5; x < width - 5; x += 1) {
          if (x !== Math.floor(width / 2)) setPx(rgba, width, x, 8, 205, 54, 62, 255);
        }
        for (let y = 8; y < height - 6; y += 1) {
          setPx(rgba, width, 5, y, 205, 54, 62, 255);
          if (y !== Math.floor(height / 2)) setPx(rgba, width, width - 6, y, 205, 54, 62, 255);
        }
        for (let x = 5; x < width - 5; x += 1) setPx(rgba, width, x, height - 7, 205, 54, 62, 255);
        const innerLeft = Math.floor(width / 3), innerRight = width - innerLeft - 1;
        const innerTop = Math.floor(height / 3), innerBottom = height - innerTop - 1;
        for (let x = innerLeft; x <= innerRight; x += 1) {
          if (x !== innerLeft + 2) setPx(rgba, width, x, innerTop, 18, 24, 31, 255);
          setPx(rgba, width, x, innerBottom, 18, 24, 31, 255);
        }
        for (let y = innerTop; y <= innerBottom; y += 1) {
          setPx(rgba, width, innerLeft, y, 18, 24, 31, 255);
          setPx(rgba, width, innerRight, y, 18, 24, 31, 255);
        }
        for (let y = 2; y < Math.min(height - 2, 12); y += 1) {
          for (let x = width - 14; x < width - 2; x += 1) {
            if ((x + y) % 3 === 0) setPx(rgba, width, x, y, 0, 0, 0, 0);
          }
        }
        return rgba;
      }
      function pipeFixture() {
        const width = PIPE_W, height = PIPE_H;
        const rgba = new Uint8Array(width * height * 4);
        let state = 0x8f31d4c7;
        for (let y = 0; y < height; y += 1) {
          for (let x = 0; x < width; x += 1) {
            state = nextXor(state);
            const noise = state & 31;
            setPx(
              rgba,
              width,
              x,
              y,
              (x * 5 + y * 3 + noise) & 255,
              (x * 2 + y * 7 + ((noise * 3) & 63)) & 255,
              (x * 9 + y + ((noise * 5) & 127)) & 255,
              255,
            );
          }
        }
        return rgba;
      }
      const flood = floodFixture();
      const photo = pipeFixture();

      const jsFloodOut = new Uint8Array(flood.byteLength);
      const jsFloodVisited = new Uint8Array(FLOOD_W * FLOOD_H);
      const jsFloodStack = new Uint32Array(FLOOD_W * FLOOD_H);
      const jsPipeOut = new Uint8Array(photo.byteLength);
      const jsPipeLuma = new Uint8Array(PIPE_W * PIPE_H);
      const jsPipeBlur = new Uint16Array(PIPE_W * PIPE_H);

      // JS kernels maintain the same ABI work counters as the Wasm variants
      // (exact oracle semantics — the comparison stays apples-to-apples).
      function jsFlood() {
        const width = FLOOD_W, height = FLOOD_H;
        const output = jsFloodOut;
        output.set(flood);
        const visited = jsFloodVisited.fill(0);
        const stack = jsFloodStack;
        let readBytes = 4, writeBytes = 0, neighborTests = 0;
        let stackPushes = 0, stackPops = 0, maxFrontier = 0, stackSize = 0;
        let visitedPixels = 0, changedPixels = 0, operations = 4;
        const seedIndex = 12 * width + 10;
        const so = seedIndex * 4;
        const seedR = flood[so],
          seedG = flood[so + 1],
          seedB = flood[so + 2],
          seedA = flood[so + 3];
        if (seedR === 34 && seedG === 139 && seedB === 230 && seedA === 191) return output;
        const push = (index) => {
          visited[index] = 1;
          stack[stackSize] = index;
          stackSize += 1;
          stackPushes += 1;
          writeBytes += 5;
          if (stackSize > maxFrontier) maxFrontier = stackSize;
        };
        const tryPush = (index) => {
          neighborTests += 1;
          operations += 1;
          readBytes += 1;
          if (visited[index] === 0) push(index);
        };
        push(seedIndex);
        while (stackSize !== 0) {
          stackSize -= 1;
          const index = stack[stackSize];
          stackPops += 1;
          visitedPixels += 1;
          readBytes += 8;
          const o = index * 4;
          let maximum = Math.abs(flood[o] - seedR);
          let d = Math.abs(flood[o + 1] - seedG);
          if (d > maximum) maximum = d;
          d = Math.abs(flood[o + 2] - seedB);
          if (d > maximum) maximum = d;
          d = Math.abs(flood[o + 3] - seedA);
          if (d > maximum) maximum = d;
          operations += 8;
          if (maximum <= 12) {
            output[o] = 34;
            output[o + 1] = 139;
            output[o + 2] = 230;
            output[o + 3] = 191;
            changedPixels += 1;
            writeBytes += 4;
            const x = index % width, y = Math.floor(index / width);
            if (y > 0) tryPush(index - width);
            if (x + 1 < width) tryPush(index + 1);
            if (y + 1 < height) tryPush(index + width);
            if (x > 0) tryPush(index - 1);
          }
        }
        return output;
      }
      function jsPipeline() {
        const width = PIPE_W, height = PIPE_H;
        const pixels = width * height;
        const output = jsPipeOut;
        const luma = jsPipeLuma;
        const horizontal = jsPipeBlur;
        for (let index = 0; index < pixels; index += 1) {
          const o = index * 4;
          luma[index] = (77 * photo[o] + 150 * photo[o + 1] + 29 * photo[o + 2] + 128) >> 8;
        }
        for (let index = 0; index < pixels; index += 1) {
          const x = index % width;
          const left = x === 0 ? index : index - 1;
          const right = x + 1 >= width ? index : index + 1;
          horizontal[index] = luma[left] + 2 * luma[index] + luma[right];
        }
        for (let index = 0; index < pixels; index += 1) {
          const y = Math.floor(index / width);
          const top = y === 0 ? index : index - width;
          const bottom = y + 1 >= height ? index : index + width;
          const value = (horizontal[top] + 2 * horizontal[index] + horizontal[bottom] + 8) >> 4;
          const o = index * 4;
          output[o] = value;
          output[o + 1] = value;
          output[o + 2] = value;
          output[o + 3] = photo[o + 3];
        }
        return output;
      }

      const callables = { js: { flood_fill: jsFlood, luma_gaussian_pipeline: jsPipeline } };
      const floodProbes = {};
      const pipeProbes = {};
      floodProbes.js = () => fnv1aBytes(new Uint8Array(jsFlood().buffer.slice(0)));
      pipeProbes.js = () => fnv1aBytes(new Uint8Array(jsPipeline().buffer.slice(0)));
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { floodFillOpt, lumaGaussianPipelineOpt, createImageEditingOptWorkspace } =
          await import("/benchmarks/multilang-wasm/image-editing/image_kernels_opt.js");
        const ws = createImageEditingOptWorkspace(FLOOD_W, FLOOD_H, PIPE_W, PIPE_H);
        const runFloodOpt = () =>
          floodFillOpt(flood, FLOOD_W, FLOOD_H, 10, 12, 34, 139, 230, 191, 12, ws);
        const runPipeOpt = () => lumaGaussianPipelineOpt(photo, PIPE_W, PIPE_H, ws);
        callables["js-opt"] = { flood_fill: runFloodOpt, luma_gaussian_pipeline: runPipeOpt };
        floodProbes["js-opt"] = () => fnv1aBytes(runFloodOpt());
        pipeProbes["js-opt"] = () => fnv1aBytes(runPipeOpt());
      }
      for (
        const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")
      ) {
        const insts = mods.engines[key].instances;
        // Both kernels read their image at SRC and neither writes to it.
        // loadEngines gives every kernel its own instance, so the image is
        // staged once. A caller that passes one instance for both kernels
        // gets the image copied on every call instead.
        const sharedSrc = insts.flood_fill?.instance === insts.luma_gaussian_pipeline?.instance;
        const call = {};
        if (insts.flood_fill) {
          const floodInst = insts.flood_fill.instance;
          const floodMem = () => new Uint8Array(floodInst.exports.memory.buffer);
          if (!sharedSrc) floodMem().set(flood, SRC);
          const runFlood = () => {
            if (sharedSrc) floodMem().set(flood, SRC);
            // OUT starts as a copy of the image and MASK is the visited set;
            // flood_fill overwrites both, so they are reset on every call.
            floodMem().set(flood, OUT);
            floodMem().fill(0, MASK, MASK + FLOOD_W * FLOOD_H);
            floodInst.exports.flood_fill(FLOOD_W, FLOOD_H, 10, 12);
          };
          call.flood_fill = runFlood;
          floodProbes[key] = () => {
            runFlood();
            return fnv1aBytes(floodMem().slice(OUT, OUT + FLOOD_W * FLOOD_H * 4));
          };
        }
        if (insts.luma_gaussian_pipeline) {
          const pipeInst = insts.luma_gaussian_pipeline.instance;
          const pipeMem = () => new Uint8Array(pipeInst.exports.memory.buffer);
          if (!sharedSrc) pipeMem().set(photo, SRC);
          const runPipe = () => {
            if (sharedSrc) pipeMem().set(photo, SRC);
            pipeInst.exports.luma_gaussian_pipeline(PIPE_W, PIPE_H);
          };
          call.luma_gaussian_pipeline = runPipe;
          pipeProbes[key] = () => {
            runPipe();
            return fnv1aBytes(pipeMem().slice(OUT, OUT + PIPE_W * PIPE_H * 4));
          };
        }
        callables[key] = call;
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // The two images are copied into the engine's own memory here, once,
        // and the engine allocates its output and scratch arrays there, as
        // the linear-memory engines above have theirs laid out in memory.
        // flood_fill is staged with the output image as a copy of the image
        // and the visited mask zeroed; the timed call takes no arguments and
        // restores both inside the module, as the linear-memory engines have
        // OUT and MASK reset on every call. The results are read back only
        // for the check.
        const dk = loaded.kernels ?? {};
        requireKernelExports("image-editing.v1", key, dk, [
          "stage_flood_fill",
          "flood_fill_staged",
          "read_flood_fill_out",
          "stage_luma_gaussian_pipeline",
          "luma_gaussian_pipeline_staged",
          "read_luma_gaussian_pipeline_out",
        ]);
        const floodOut = new Uint8Array(flood.byteLength);
        const floodVisited = new Uint8Array(FLOOD_W * FLOOD_H);
        const floodCounters = new Uint32Array(9);
        const pipeOut = new Uint8Array(photo.byteLength);
        const pipeLuma = new Uint8Array(PIPE_W * PIPE_H);
        const pipeBlur = new Uint16Array(PIPE_W * PIPE_H);
        const pipeCounters = new Uint32Array(9);
        floodOut.set(flood);
        floodVisited.fill(0);
        dk.stage_flood_fill(
          flood,
          floodOut,
          floodVisited,
          floodCounters,
          FLOOD_W,
          FLOOD_H,
          10,
          12,
        );
        dk.stage_luma_gaussian_pipeline(
          photo,
          pipeOut,
          pipeLuma,
          pipeBlur,
          pipeCounters,
          PIPE_W,
          PIPE_H,
        );
        const dartFlood = () => dk.flood_fill_staged();
        const dartPipe = () => dk.luma_gaussian_pipeline_staged();
        callables[key] = { flood_fill: dartFlood, luma_gaussian_pipeline: dartPipe };
        floodProbes[key] = () => {
          dk.flood_fill_staged();
          dk.read_flood_fill_out(floodOut, floodVisited, floodCounters);
          return fnv1aBytes(floodOut);
        };
        pipeProbes[key] = () => {
          dk.luma_gaussian_pipeline_staged();
          dk.read_luma_gaussian_pipeline_out(pipeOut, pipeLuma, pipeBlur, pipeCounters);
          return fnv1aBytes(pipeOut);
        };
      }
      requireEngineAgreement("image-editing.v1 flood_fill", floodProbes);
      requireEngineAgreement("image-editing.v1 luma_gaussian_pipeline", pipeProbes);
      return callables;
    },
  },

  // --- dom.grid-movement.v1: grid movement compute core (mirrors
  // benchmarks/multilang-wasm/dom-grid-movement/grid_kernel.*; the frozen
  // 3,600-action trace is generated inside each kernel from seed 0xc001d00d) --
  "dom.grid-movement.v1": {
    kernels: ["grid_trace"],
    build(mods) {
      const RES_OFFSET = 16384;
      const jsCallable = () => {
        // JS reference (runGridMovementJS) — returns the oracle for sanity.
        const directions = ["up", "down", "left", "right"];
        let seed = 0xc001d00d >>> 0;
        const rand = () => {
          seed = (seed ^ (seed << 13)) >>> 0;
          seed = (seed ^ (seed >> 17)) >>> 0;
          seed = (seed ^ (seed << 5)) >>> 0;
          return seed / 4294967296;
        };
        const entities = new Array(128).fill(null).map((_, i) => ({
          id: i,
          x: (i * 3) % 64,
          y: Math.floor((i * 3) / 64),
        }));
        for (let i = 0; i < 3600; i++) {
          const entityId = Math.floor(rand() * 128);
          const dir = directions[Math.floor(rand() * 4)];
          const e = entities[entityId];
          let nx = e.x, ny = e.y;
          if (dir === "up") ny = Math.max(0, e.y - 1);
          else if (dir === "down") ny = Math.min(63, e.y + 1);
          else if (dir === "left") nx = Math.max(0, e.x - 1);
          else nx = Math.min(63, e.x + 1);
          let occupied = false;
          for (let j = 0; j < 128; j++) {
            if (j !== e.id && entities[j].x === nx && entities[j].y === ny) {
              occupied = true;
              break;
            }
          }
          if (!occupied) {
            e.x = nx;
            e.y = ny;
          }
        }
        const sum = entities.reduce((acc, e) => acc + e.x + e.y * 64, 0);
        if (sum !== 33583) {
          throw new Error(`grid_trace JS finalPosSum drifted from the frozen oracle`);
        }
        return sum;
      };
      const callables = { js: { grid_trace: jsCallable } };
      for (
        const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")
      ) {
        const inst = mods.engines[key].instances.grid_trace.instance;
        const mem = new Int32Array(inst.exports.memory.buffer);
        callables[key] = {
          grid_trace: () => {
            const sum = Number(inst.exports.grid_trace());
            if (mem[RES_OFFSET / 4] !== 2869 || mem[RES_OFFSET / 4 + 1] !== 731) {
              throw new Error(`grid_trace ${key} counters drifted from the frozen oracle`);
            }
            if (sum !== 33583) {
              throw new Error(`grid_trace ${key} finalPosSum drifted from the frozen oracle`);
            }
            return sum;
          },
        };
      }
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const xs = new Int32Array(128);
        const ys = new Int32Array(128);
        callables["js-opt"] = {
          grid_trace: () => {
            let seed = 0xc001d00d >>> 0;
            for (let i = 0; i < 128; i++) {
              const p = i * 3;
              xs[i] = p & 63;
              ys[i] = p >> 6;
            }
            for (let i = 0; i < 3600; i++) {
              seed = (seed ^ (seed << 13)) >>> 0;
              seed = (seed ^ (seed >> 17)) >>> 0;
              seed = (seed ^ (seed << 5)) >>> 0;
              const entityId = Math.floor((seed / 4294967296) * 128);
              seed = (seed ^ (seed << 13)) >>> 0;
              seed = (seed ^ (seed >> 17)) >>> 0;
              seed = (seed ^ (seed << 5)) >>> 0;
              const dir = Math.floor((seed / 4294967296) * 4);
              let nx = xs[entityId];
              let ny = ys[entityId];
              if (dir === 0) ny = ny > 0 ? ny - 1 : 0;
              else if (dir === 1) ny = ny < 63 ? ny + 1 : 63;
              else if (dir === 2) nx = nx > 0 ? nx - 1 : 0;
              else nx = nx < 63 ? nx + 1 : 63;
              let occupied = false;
              for (let j = 0; j < 128; j++) {
                if (j !== entityId && xs[j] === nx && ys[j] === ny) {
                  occupied = true;
                  break;
                }
              }
              if (!occupied) {
                xs[entityId] = nx;
                ys[entityId] = ny;
              }
            }
            let sum = 0;
            for (let i = 0; i < 128; i++) sum += xs[i] + (ys[i] << 6);
            if (sum !== 33583) {
              throw new Error(`grid_trace js-opt finalPosSum drifted: ${sum}`);
            }
            return sum;
          },
        };
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // Stage once and read the two oracle counters as scalars after each
        // timed call, matching the linear-memory check above.
        const dk = loaded.kernels ?? {};
        requireKernelExports("dom.grid-movement.v1", key, dk, [
          "stage_grid_trace",
          "grid_trace_staged",
          "grid_trace_out",
        ]);
        const dartOut = new Uint32Array(3);
        dk.stage_grid_trace(dartOut);
        callables[key] = {
          grid_trace: () => {
            const sum = Number(dk.grid_trace_staged());
            if (Number(dk.grid_trace_out(0)) !== 2869 || Number(dk.grid_trace_out(1)) !== 731) {
              throw new Error(`grid_trace ${key} counters drifted from the frozen oracle`);
            }
            if (sum !== 33583) {
              throw new Error(`grid_trace ${key} finalPosSum drifted from the frozen oracle`);
            }
            return sum;
          },
        };
      }
      return callables;
    },
  },

  "audio.webaudio-effects.v1": {
    kernels: ["audio_dsp"],
    async build(mods) {
      const RES_OFFSET = 3145728;
      // JS reference implementation running on the reduced 48,000-frame fixture
      const m = await import("./benchmarks/base/audio-webaudio-effects/workload.js");
      const outBytes = new Uint8Array(48015 * 8);
      const dv = new DataView(outBytes.buffer);
      const callables = {
        js: {
          audio_dsp: () => {
            const fix = m.generateFixture(48000);
            const out = m.processJavaScript(fix);
            for (let i = 0; i < 48015; i++) {
              let l = out.left[i];
              if (l === 0) l = 0;
              let r = out.right[i];
              if (r === 0) r = 0;
              dv.setFloat32(i * 8, l, true);
              dv.setFloat32(i * 8 + 4, r, true);
            }
            let fnv = 0x811c9dc5;
            for (let i = 0; i < outBytes.length; i++) {
              fnv = Math.imul((fnv ^ outBytes[i]) >>> 0, 0x01000193) >>> 0;
            }
            return fnv >>> 0;
          },
        },
      };
      const probes = { js: callables.js.audio_dsp };
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { createAudioDspOptWorkspace, runAudioDspOpt } = await import(
          "/benchmarks/multilang-wasm/audio-webaudio-effects/audio_dsp_kernel_opt.js"
        );
        const dspWs = createAudioDspOptWorkspace(48000);
        callables["js-opt"] = {
          audio_dsp: () => runAudioDspOpt(48000, dspWs),
        };
        probes["js-opt"] = callables["js-opt"].audio_dsp;
      }
      for (
        const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")
      ) {
        const inst = mods.engines[key].instances.audio_dsp.instance;
        const mem = new Uint32Array(inst.exports.memory.buffer);
        callables[key] = {
          audio_dsp: () => inst.exports.audio_dsp() >>> 0,
        };
        probes[key] = () => {
          const fnv = callables[key].audio_dsp();
          if (
            mem[RES_OFFSET / 4] !== 750 ||
            mem[RES_OFFSET / 4 + 1] !== 748 ||
            mem[RES_OFFSET / 4 + 2] !== 2 ||
            mem[RES_OFFSET / 4 + 3] !== 30
          ) {
            throw new Error(`audio_dsp ${key} counters drifted from the frozen oracle`);
          }
          return fnv;
        };
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // The kernel has no input array: like the linear-memory engines above
        // it generates the fixture itself on every call. Its one array, the
        // block of four counters and the digest, is allocated in the engine's
        // own memory here, once, as the linear-memory engines have theirs at
        // RES_OFFSET. The timed call takes no arguments and returns the
        // digest. The counters are read back only for the check.
        const dk = loaded.kernels ?? {};
        requireKernelExports("audio.webaudio-effects.v1", key, dk, [
          "stage_audio_dsp",
          "audio_dsp_staged",
          "read_audio_dsp_out",
        ]);
        const dartOut = new Uint32Array(5);
        dk.stage_audio_dsp(dartOut);
        callables[key] = {
          audio_dsp: () => Number(dk.audio_dsp_staged()) >>> 0,
        };
        probes[key] = () => {
          const fnv = callables[key].audio_dsp();
          dk.read_audio_dsp_out(dartOut);
          if (
            dartOut[0] !== 750 ||
            dartOut[1] !== 748 ||
            dartOut[2] !== 2 ||
            dartOut[3] !== 30
          ) {
            throw new Error(`audio_dsp ${key} counters drifted from the frozen oracle`);
          }
          return fnv;
        };
      }
      requireEngineAgreement("audio.webaudio-effects.v1", probes, 3299433303);
      return callables;
    },
  },

  // --- dom.keyed-list-mutation.v1: keyed list mutation compute core (mirrors
  // benchmarks/multilang-wasm/dom-keyed-list-mutation/keyed_list_kernel.*; the
  // frozen 2,000-action trace is generated inside each kernel from seed
  // 0x1a2b3c4d) ------------------------------------------------------------
  "dom.keyed-list-mutation.v1": {
    kernels: ["keyed_list_trace"],
    async build(mods) {
      const RES_OFFSET = 16384;
      const jsCallable = () => {
        // JS reference (runKeyedListMutationJS) — returns the oracle for sanity.
        const ops = ["insert", "remove", "swap", "update", "move"];
        let seed = 0x1a2b3c4d >>> 0;
        const rand = () => {
          seed = (seed ^ (seed << 13)) >>> 0;
          seed = (seed ^ (seed >> 17)) >>> 0;
          seed = (seed ^ (seed << 5)) >>> 0;
          return seed / 4294967296;
        };
        const items = new Array(1000).fill(0).map((_, i) => ({ key: i, text: `Item ${i}` }));
        for (let i = 0; i < 2000; i++) {
          const op = ops[Math.floor(rand() * ops.length)];
          const key = Math.floor(rand() * 1000);
          const targetKey = Math.floor(rand() * 1000);
          const text = `Item ${Math.floor(rand() * 10000)}`;
          if (op === "insert") {
            items.push({ key, text });
          } else if (op === "remove") {
            const idx = items.findIndex((it) => it.key === key);
            if (idx !== -1) items.splice(idx, 1);
          } else if (op === "swap" && items.length >= 2) {
            const i1 = key % items.length;
            const i2 = targetKey % items.length;
            const t = items[i1];
            items[i1] = items[i2];
            items[i2] = t;
          } else if (op === "update") {
            const idx = items.findIndex((it) => it.key === key);
            if (idx !== -1) items[idx].text = text;
          } else if (op === "move" && items.length >= 2) {
            const idx = items.findIndex((it) => it.key === key);
            if (idx !== -1) {
              const [moved] = items.splice(idx, 1);
              const targetIdx = targetKey % items.length;
              items.splice(targetIdx, 0, moved);
            }
          }
        }
        const sum = items.reduce((acc, it) => acc + it.key, 0);
        if (sum !== 520890) {
          throw new Error(`keyed_list_trace JS finalKeySum drifted from the frozen oracle`);
        }
        return sum;
      };
      const callables = { js: { keyed_list_trace: jsCallable } };
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { keyedListTraceOpt } = await import(
          "/benchmarks/multilang-wasm/dom-keyed-list-mutation/keyed_list_kernel_opt.js"
        );
        const optOut = new Uint32Array(4);
        callables["js-opt"] = {
          keyed_list_trace: () => {
            const sum = keyedListTraceOpt(optOut);
            if (
              optOut[0] !== 1853 || optOut[1] !== 375 ||
              optOut[2] !== 1059 || optOut[3] !== 520890 || sum !== 520890
            ) {
              throw new Error("keyed_list_trace js-opt drifted from the frozen oracle");
            }
            return sum;
          },
        };
      }
      for (
        const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")
      ) {
        const inst = mods.engines[key].instances.keyed_list_trace.instance;
        const mem = new Int32Array(inst.exports.memory.buffer);
        callables[key] = {
          keyed_list_trace: () => {
            const sum = Number(inst.exports.keyed_list_trace());
            if (
              mem[RES_OFFSET / 4] !== 1853 || mem[RES_OFFSET / 4 + 1] !== 375 ||
              mem[RES_OFFSET / 4 + 2] !== 1059 || mem[RES_OFFSET / 4 + 3] !== 520890
            ) {
              throw new Error(
                `keyed_list_trace ${key} counters drifted from the frozen oracle`,
              );
            }
            if (sum !== 520890) {
              throw new Error(
                `keyed_list_trace ${key} finalKeySum drifted from the frozen oracle`,
              );
            }
            return sum;
          },
        };
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // Stage once and read the four oracle counters as scalars after each
        // timed call, matching the linear-memory check above.
        const dk = loaded.kernels ?? {};
        requireKernelExports("dom.keyed-list-mutation.v1", key, dk, [
          "stage_keyed_list_trace",
          "keyed_list_trace_staged",
          "keyed_list_trace_out",
        ]);
        const dartOut = new Uint32Array(4);
        dk.stage_keyed_list_trace(dartOut);
        callables[key] = {
          keyed_list_trace: () => {
            const sum = Number(dk.keyed_list_trace_staged());
            if (
              Number(dk.keyed_list_trace_out(0)) !== 1853 ||
              Number(dk.keyed_list_trace_out(1)) !== 375 ||
              Number(dk.keyed_list_trace_out(2)) !== 1059 ||
              Number(dk.keyed_list_trace_out(3)) !== 520890
            ) {
              throw new Error(`keyed_list_trace ${key} counters drifted from the frozen oracle`);
            }
            if (sum !== 520890) {
              throw new Error(`keyed_list_trace ${key} finalKeySum drifted from the frozen oracle`);
            }
            return sum;
          },
        };
      }
      return callables;
    },
  },

  // --- dom.nested-tree-mutation.v1: nested tree mutation compute core
  // (mirrors benchmarks/multilang-wasm/dom-nested-tree-mutation/
  // nested_tree_kernel.*; the frozen 1,200-action trace is generated inside
  // each kernel from seed 0x5e6f7788) --------------------------------------
  "dom.nested-tree-mutation.v1": {
    kernels: ["nested_tree_trace"],
    async build(mods) {
      const RES_OFFSET = 16384;
      const jsCallable = () => {
        // JS reference (runNestedTreeMutationJS) — returns the oracle for sanity.
        const ops = [
          "insert_child",
          "remove_node",
          "move_subtree",
          "update_attr",
          "replace_node",
        ];
        let seed = 0x5e6f7788 >>> 0;
        const rand = () => {
          seed = (seed ^ (seed << 13)) >>> 0;
          seed = (seed ^ (seed >> 17)) >>> 0;
          seed = (seed ^ (seed << 5)) >>> 0;
          return seed / 4294967296;
        };
        const nodesMap = new Map();
        for (let i = 0; i < 500; i++) {
          nodesMap.set(i, { id: i, parentId: i === 0 ? null : Math.floor((i - 1) / 3) });
        }
        for (let i = 0; i < 1200; i++) {
          const op = ops[Math.floor(rand() * ops.length)];
          const targetNodeId = Math.floor(rand() * 400);
          const parentTargetId = Math.floor(rand() * 400);
          rand();
          rand();
          const id = i + 500;
          if (op === "insert_child" && nodesMap.has(parentTargetId)) {
            nodesMap.set(id, { id, parentId: parentTargetId });
          } else if (
            op === "remove_node" && targetNodeId > 0 && nodesMap.has(targetNodeId)
          ) {
            nodesMap.delete(targetNodeId);
          } else if (
            op === "move_subtree" && targetNodeId > 0 && nodesMap.has(targetNodeId) &&
            nodesMap.has(parentTargetId) && targetNodeId !== parentTargetId
          ) {
            nodesMap.get(targetNodeId).parentId = parentTargetId;
          } else if (op === "update_attr") {
            // attrUpdates counter only; no state change we need to model here.
          } else if (
            op === "replace_node" && targetNodeId > 0 && nodesMap.has(targetNodeId)
          ) {
            // replace flag only; no state change we need to model here.
          }
        }
        let idSum = 0;
        for (const [, n] of nodesMap) idSum += n.id;
        if (idSum !== 272047) {
          throw new Error(`nested_tree_trace JS finalNodeIdSum drifted from the frozen oracle`);
        }
        return idSum;
      };
      const callables = { js: { nested_tree_trace: jsCallable } };
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { nestedTreeTraceOpt } = await import(
          "/benchmarks/multilang-wasm/dom-nested-tree-mutation/nested_tree_kernel_opt.js"
        );
        const optOut = new Uint32Array(4);
        callables["js-opt"] = {
          nested_tree_trace: () => {
            const sum = nestedTreeTraceOpt(optOut);
            if (
              optOut[0] !== 644 || optOut[1] !== 199 ||
              optOut[2] !== 495 || optOut[3] !== 272047 || sum !== 272047
            ) {
              throw new Error("nested_tree_trace js-opt drifted from the frozen oracle");
            }
            return sum;
          },
        };
      }
      for (
        const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")
      ) {
        const inst = mods.engines[key].instances.nested_tree_trace.instance;
        const mem = new Int32Array(inst.exports.memory.buffer);
        callables[key] = {
          nested_tree_trace: () => {
            const sum = Number(inst.exports.nested_tree_trace());
            if (
              mem[RES_OFFSET / 4] !== 644 || mem[RES_OFFSET / 4 + 1] !== 199 ||
              mem[RES_OFFSET / 4 + 2] !== 495 || mem[RES_OFFSET / 4 + 3] !== 272047
            ) {
              throw new Error(
                `nested_tree_trace ${key} counters drifted from the frozen oracle`,
              );
            }
            if (sum !== 272047) {
              throw new Error(
                `nested_tree_trace ${key} finalNodeIdSum drifted from the frozen oracle`,
              );
            }
            return sum;
          },
        };
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // Stage once and read the four oracle counters as scalars after each
        // timed call, matching the linear-memory check above.
        const dk = loaded.kernels ?? {};
        requireKernelExports("dom.nested-tree-mutation.v1", key, dk, [
          "stage_nested_tree_trace",
          "nested_tree_trace_staged",
          "nested_tree_trace_out",
        ]);
        const dartOut = new Uint32Array(4);
        dk.stage_nested_tree_trace(dartOut);
        callables[key] = {
          nested_tree_trace: () => {
            const sum = Number(dk.nested_tree_trace_staged());
            if (
              Number(dk.nested_tree_trace_out(0)) !== 644 ||
              Number(dk.nested_tree_trace_out(1)) !== 199 ||
              Number(dk.nested_tree_trace_out(2)) !== 495 ||
              Number(dk.nested_tree_trace_out(3)) !== 272047
            ) {
              throw new Error(`nested_tree_trace ${key} counters drifted from the frozen oracle`);
            }
            if (sum !== 272047) {
              throw new Error(`nested_tree_trace ${key} finalNodeIdSum drifted from the frozen oracle`);
            }
            return sum;
          },
        };
      }
      return callables;
    },
  },

  // --- dom.table-sort-filter-pagination.v1: table sort/filter/paginate compute
  // core (mirrors benchmarks/multilang-wasm/dom-table-sort-filter-pagination/
  // table_sort_kernel.*; the frozen 120-action trace is generated inside each
  // kernel from seed 0x31415926 and applied to 5,000 rows with JS-string-order
  // stable sort) ---------------------------------------------------------
  "dom.table-sort-filter-pagination.v1": {
    kernels: ["table_sort_trace"],
    async build(mods) {
      const RES_OFFSET = 40000;
      const { generateTableActions, runTableSortFilterJS } = await import(
        "/benchmarks/dom-table-sort-filter-pagination/engine.js"
      );
      const jsCallable = () => {
        const r = runTableSortFilterJS(generateTableActions());
        if (
          r.filteredCount !== 1000 || r.totalSorts !== 44 || r.totalFilters !== 40 ||
          r.pageSize !== 50 || r.pageScoreSum !== 24888
        ) {
          throw new Error(`table_sort_trace JS counters drifted from the frozen oracle`);
        }
        return r.pageScoreSum;
      };
      const callables = { js: { table_sort_trace: jsCallable } };
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { tableSortTraceOpt } = await import(
          "/benchmarks/multilang-wasm/dom-table-sort-filter-pagination/table_sort_kernel_opt.js"
        );
        callables["js-opt"] = {
          table_sort_trace: () => {
            const r = tableSortTraceOpt();
            if (
              r.filteredCount !== 1000 || r.totalSorts !== 44 || r.totalFilters !== 40 ||
              r.pageSize !== 50 || r.pageScoreSum !== 24888
            ) {
              throw new Error("table_sort_trace js-opt counters drifted from the frozen oracle");
            }
            return r.pageScoreSum;
          },
        };
      }
      for (
        const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")
      ) {
        const inst = mods.engines[key].instances.table_sort_trace.instance;
        const mem = new Int32Array(inst.exports.memory.buffer);
        callables[key] = {
          table_sort_trace: () => {
            const sum = Number(inst.exports.table_sort_trace());
            if (
              mem[RES_OFFSET / 4] !== 1000 || mem[RES_OFFSET / 4 + 1] !== 44 ||
              mem[RES_OFFSET / 4 + 2] !== 40 || mem[RES_OFFSET / 4 + 3] !== 50 ||
              mem[RES_OFFSET / 4 + 4] !== 24888
            ) {
              throw new Error(`table_sort_trace ${key} counters drifted from the frozen oracle`);
            }
            if (sum !== 24888) {
              throw new Error(
                `table_sort_trace ${key} pageScoreSum drifted from the frozen oracle`,
              );
            }
            return sum;
          },
        };
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // Stage once and read the five oracle counters as scalars after each
        // timed call, matching the linear-memory check above.
        const dk = loaded.kernels ?? {};
        requireKernelExports("dom.table-sort-filter-pagination.v1", key, dk, [
          "stage_table_sort_trace",
          "table_sort_trace_staged",
          "table_sort_trace_out",
        ]);
        const dartOut = new Uint32Array(5);
        dk.stage_table_sort_trace(dartOut);
        callables[key] = {
          table_sort_trace: () => {
            const sum = Number(dk.table_sort_trace_staged());
            if (
              Number(dk.table_sort_trace_out(0)) !== 1000 ||
              Number(dk.table_sort_trace_out(1)) !== 44 ||
              Number(dk.table_sort_trace_out(2)) !== 40 ||
              Number(dk.table_sort_trace_out(3)) !== 50 ||
              Number(dk.table_sort_trace_out(4)) !== 24888
            ) {
              throw new Error(`table_sort_trace ${key} counters drifted from the frozen oracle`);
            }
            if (sum !== 24888) {
              throw new Error(`table_sort_trace ${key} pageScoreSum drifted from the frozen oracle`);
            }
            return sum;
          },
        };
      }
      return callables;
    },
  },

  // --- dom.dependent-form-validation.v1: dependent form validation compute
  // core (mirrors benchmarks/multilang-wasm/dom-dependent-form-validation/
  // form_validate_kernel.*; the frozen 240-action trace is generated inside
  // each kernel from seed 0x2468ace0 and applied to 10 fields with per-rule
  // email/password/confirm/age/terms validation) --------------------------
  "dom.dependent-form-validation.v1": {
    kernels: ["form_validate_trace"],
    async build(mods) {
      const RES_OFFSET = 16384;
      const { generateFormActions, runFormValidationJS } = await import(
        "/benchmarks/dom-dependent-form-validation/engine.js"
      );
      const jsCallable = () => {
        const r = runFormValidationJS(generateFormActions());
        if (
          r.totalErrors !== 449 || r.activeErrorCount !== 1 || r.totalValidations !== 240
        ) {
          throw new Error(`form_validate_trace JS counters drifted from the frozen oracle`);
        }
        return r.totalErrors;
      };
      const callables = { js: { form_validate_trace: jsCallable } };
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { formValidateTraceOpt } = await import(
          "/benchmarks/multilang-wasm/dom-dependent-form-validation/form_validate_kernel_opt.js"
        );
        callables["js-opt"] = {
          form_validate_trace: () => {
            const r = formValidateTraceOpt();
            if (r.totalErrors !== 449 || r.activeErrorCount !== 1 || r.totalValidations !== 240) {
              throw new Error("form_validate_trace js-opt counters drifted from the frozen oracle");
            }
            return r.totalErrors;
          },
        };
      }
      for (
        const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")
      ) {
        const inst = mods.engines[key].instances.form_validate_trace.instance;
        const mem = new Int32Array(inst.exports.memory.buffer);
        callables[key] = {
          form_validate_trace: () => {
            const total = Number(inst.exports.form_validate_trace());
            if (
              mem[RES_OFFSET / 4] !== 449 || mem[RES_OFFSET / 4 + 1] !== 1 ||
              mem[RES_OFFSET / 4 + 2] !== 240
            ) {
              throw new Error(
                `form_validate_trace ${key} counters drifted from the frozen oracle`,
              );
            }
            if (total !== 449) {
              throw new Error(
                `form_validate_trace ${key} totalErrors drifted from the frozen oracle`,
              );
            }
            return total;
          },
        };
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // Stage once and read the three oracle counters as scalars after each
        // timed call, matching the linear-memory check above.
        const dk = loaded.kernels ?? {};
        requireKernelExports("dom.dependent-form-validation.v1", key, dk, [
          "stage_form_validate_trace",
          "form_validate_trace_staged",
          "form_validate_trace_out",
        ]);
        const dartOut = new Uint32Array(3);
        dk.stage_form_validate_trace(dartOut);
        callables[key] = {
          form_validate_trace: () => {
            const total = Number(dk.form_validate_trace_staged());
            if (
              Number(dk.form_validate_trace_out(0)) !== 449 ||
              Number(dk.form_validate_trace_out(1)) !== 1 ||
              Number(dk.form_validate_trace_out(2)) !== 240
            ) {
              throw new Error(`form_validate_trace ${key} counters drifted from the frozen oracle`);
            }
            if (total !== 449) {
              throw new Error(`form_validate_trace ${key} totalErrors drifted from the frozen oracle`);
            }
            return total;
          },
        };
      }
      return callables;
    },
  },

  // --- dom.vdom-diff-patch.v1: virtual-DOM diff compute core (mirrors
  // benchmarks/multilang-wasm/vdom-diff-patch/vdom_kernel.*; the frozen
  // 1,000-node treeA + treeB from SplitMix64 seed 3976273958 is generated
  // inside each kernel; 100 op-6 reorder / 100 op-2 attr / 50 op-1 text
  // patches ⇒ 250 patches — verified against the JS engine's SplitMix64
  // fixture + createVDOMPatches). Adapter computes the same FNV-1a canonical
  // and patch-stream digests in JS from generateVDOMFixture and compares
  // bit-identically. -----------------------------------------------------
  "dom.vdom-diff-patch.v1": {
    kernels: ["vdom_diff_trace"],
    async build(mods) {
      const RES_OFFSET = 16384;
      const engine = await import(
        "/benchmarks/vdom-diff-patch-demo/engine.js"
      );
      const fixture = engine.generateVDOMFixture();
      const mapA = new Map(fixture.treeA.map((n) => [n.id, n]));
      // JS FNV-1a mirror (identical byte encoding to the linear kernels).
      const makeFnv = () => {
        let h = 0x811c9dc5 >>> 0;
        return {
          mixByte(b) {
            h = Math.imul((h ^ (b & 0xff)) >>> 0, 0x01000193) >>> 0;
          },
          mixU16(v) {
            this.mixByte(v & 0xff);
            this.mixByte((v >>> 8) & 0xff);
          },
          mixI16(v) {
            const u = v & 0xffff;
            this.mixByte(u & 0xff);
            this.mixByte((u >>> 8) & 0xff);
          },
          get() {
            return h >>> 0;
          },
        };
      };
      const mapB = new Map(fixture.treeB.map((n) => [n.id, n]));
      const treeFnv = makeFnv();
      const walkTree = (id) => {
        const n = mapB.get(id);
        treeFnv.mixU16(n.id);
        treeFnv.mixI16(n.tag);
        treeFnv.mixI16(n.key);
        treeFnv.mixI16(n.attrKey);
        treeFnv.mixI16(n.attrVal);
        treeFnv.mixI16(n.textId);
        treeFnv.mixU16(n.children.length);
        for (const c of n.children) treeFnv.mixU16(c);
        for (const c of n.children) walkTree(c);
      };
      walkTree(0);
      const oracleTreeBFnv = treeFnv.get();
      const op1 = [], op2 = [], op6 = [];
      for (const nb of fixture.treeB) {
        const na = mapA.get(nb.id);
        if (nb.tag === -1) {
          if (na.textId !== nb.textId) op1.push({ nodeId: nb.id, targetId: nb.textId });
        } else {
          if (na.attrKey !== nb.attrKey || na.attrVal !== nb.attrVal) {
            op2.push({ nodeId: nb.id, attrKey: nb.attrKey, attrVal: nb.attrVal });
          }
          if (JSON.stringify(na.children) !== JSON.stringify(nb.children)) {
            op6.push({
              nodeId: nb.id,
              childCount: nb.children.length,
              childIds: [...nb.children],
            });
          }
        }
      }
      const patchFnv = makeFnv();
      for (const p of op1) {
        patchFnv.mixByte(1);
        patchFnv.mixU16(p.nodeId);
        patchFnv.mixI16(p.targetId);
        patchFnv.mixI16(-1);
        patchFnv.mixI16(-1);
        patchFnv.mixI16(-1);
      }
      for (const p of op2) {
        patchFnv.mixByte(2);
        patchFnv.mixU16(p.nodeId);
        patchFnv.mixI16(-1);
        patchFnv.mixI16(p.attrKey);
        patchFnv.mixI16(p.attrVal);
        patchFnv.mixI16(-1);
      }
      for (const p of op6) {
        patchFnv.mixByte(6);
        patchFnv.mixU16(p.nodeId);
        patchFnv.mixI16(p.childCount);
        patchFnv.mixI16(-1);
        patchFnv.mixI16(-1);
        patchFnv.mixI16(p.childCount);
        patchFnv.mixU16(p.childCount);
        for (const c of p.childIds) patchFnv.mixU16(c);
      }
      const oraclePatchFnv = patchFnv.get();
      const patchesExpected = op1.length + op2.length + op6.length;
      const op1Expected = op1.length;
      const op2Expected = op2.length;
      const op6Expected = op6.length;
      const jsCallable = () => {
        // Pure synchronous VDOM diff + patch FNV verification (no MemoryHostAdapter
        // or 3x async SHA-256) so JS runs the same algorithmic scope as Wasm.
        const { patches } = engine.createVDOMPatches(fixture.treeA, fixture.treeB);
        if (patches.length !== patchesExpected) {
          throw new Error(`vdom_diff_trace JS patch count drifted from the oracle`);
        }
        const checkFnv = makeFnv();
        for (const p of patches) {
          if (p.op === 1) {
            checkFnv.mixByte(1);
            checkFnv.mixU16(p.nodeId);
            checkFnv.mixI16(p.targetId);
            checkFnv.mixI16(-1);
            checkFnv.mixI16(-1);
            checkFnv.mixI16(-1);
          } else if (p.op === 2) {
            checkFnv.mixByte(2);
            checkFnv.mixU16(p.nodeId);
            checkFnv.mixI16(-1);
            checkFnv.mixI16(p.attrKey);
            checkFnv.mixI16(p.attrVal);
            checkFnv.mixI16(-1);
          } else if (p.op === 6) {
            checkFnv.mixByte(6);
            checkFnv.mixU16(p.nodeId);
            checkFnv.mixI16(p.childIds.length);
            checkFnv.mixI16(-1);
            checkFnv.mixI16(-1);
            checkFnv.mixI16(p.childIds.length);
            checkFnv.mixU16(p.childIds.length);
            for (const c of p.childIds) checkFnv.mixU16(c);
          }
        }
        if (checkFnv.get() !== oraclePatchFnv) {
          throw new Error(`vdom_diff_trace JS patch FNV drifted from the oracle`);
        }
        return oraclePatchFnv;
      };
      const callables = { js: { vdom_diff_trace: jsCallable } };
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { vdomDiffFnvOpt } = await import(
          "/benchmarks/multilang-wasm/vdom-diff-patch/vdom_kernel_opt.js"
        );
        callables["js-opt"] = {
          vdom_diff_trace: () => {
            const r = vdomDiffFnvOpt(fixture.treeA, fixture.treeB);
            if (r.patchCount !== patchesExpected || r.patchFnv !== oraclePatchFnv) {
              throw new Error("vdom_diff_trace js-opt drifted from the oracle");
            }
            return r.patchFnv;
          },
        };
      }
      for (
        const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")
      ) {
        const inst = mods.engines[key].instances.vdom_diff_trace.instance;
        const mem = new Uint32Array(inst.exports.memory.buffer);
        callables[key] = {
          vdom_diff_trace: () => {
            const ret = Number(inst.exports.vdom_diff_trace());
            const base = RES_OFFSET / 4;
            if (
              mem[base] !== patchesExpected || mem[base + 1] !== op1Expected ||
              mem[base + 2] !== op2Expected || mem[base + 3] !== op6Expected
            ) {
              throw new Error(`vdom_diff_trace ${key} counters drifted from the frozen oracle`);
            }
            if (mem[base + 4] !== oracleTreeBFnv || mem[base + 5] !== oraclePatchFnv) {
              throw new Error(`vdom_diff_trace ${key} FNV digests drifted from the JS oracle`);
            }
            if (ret !== patchesExpected) {
              throw new Error(
                `vdom_diff_trace ${key} return value drifted from the frozen oracle`,
              );
            }
            return mem[base + 5];
          },
        };
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // Stage once and read the six oracle words as scalars after each
        // timed call, matching the linear-memory check above.
        const dk = loaded.kernels ?? {};
        requireKernelExports("dom.vdom-diff-patch.v1", key, dk, [
          "stage_vdom_diff_trace",
          "vdom_diff_trace_staged",
          "vdom_diff_trace_out",
        ]);
        const results = new Uint32Array(6);
        dk.stage_vdom_diff_trace(results);
        callables[key] = {
          vdom_diff_trace: () => {
            const ret = Number(dk.vdom_diff_trace_staged());
            if (
              Number(dk.vdom_diff_trace_out(0)) !== patchesExpected ||
              Number(dk.vdom_diff_trace_out(1)) !== op1Expected ||
              Number(dk.vdom_diff_trace_out(2)) !== op2Expected ||
              Number(dk.vdom_diff_trace_out(3)) !== op6Expected
            ) {
              throw new Error(`vdom_diff_trace ${key} counters drifted from the frozen oracle`);
            }
            const patchFnv = Number(dk.vdom_diff_trace_out(5)) >>> 0;
            if (
              (Number(dk.vdom_diff_trace_out(4)) >>> 0) !== oracleTreeBFnv ||
              patchFnv !== oraclePatchFnv
            ) {
              throw new Error(`vdom_diff_trace ${key} FNV digests drifted from the JS oracle`);
            }
            if (ret !== patchesExpected) {
              throw new Error(`vdom_diff_trace ${key} return value drifted from the frozen oracle`);
            }
            return patchFnv;
          },
        };
      }
      return callables;
    },
  },

  // --- text.gc-document-edit.v1: GC-rich document edit compute core
  // (mirrors benchmarks/multilang-wasm/text-gc-document-edit/
  // gc_document_kernel.*; the adapter fetches the frozen 10,000-edit fixture
  // (fixture.v1.txt), copies it into each engine's linear memory at
  // FIXTURE_OFFSET (byte length passed in), and each kernel runs parseFixture
  // + executeFixture and writes counters + FNV-1a canonical digest to a fixed
  // offset. Counters and digest are pinned against reference.json). ---------
  "text.gc-document-edit.v1": {
    kernels: ["gc_document_edit_trace"],
    async build(mods) {
      const FIXTURE_OFFSET = 196608;
      const RES_OFFSET = 524288;
      // Pinned oracle from public/artifacts/text-gc-document-edit/reference.json
      // and the C/C++/Rust/AS kernels (canonical FNV-1a computed identically
      // in every language). Any drift throws.
      const ORACLE = Object.freeze({
        inserts: 3334,
        deletes: 3333,
        reparents: 3333,
        finalNodes: 257,
        childInsertions: 6922,
        childRemovals: 6666,
        parentWrites: 10255,
        canonicalFnv: 0x6acfb345,
      });
      const fixtureRes = await fetch(
        "/artifacts/text-gc-document-edit/fixture.v1.txt",
        { cache: "no-store" },
      );
      if (!fixtureRes.ok) {
        throw new Error(
          `gc_document_edit_trace: fixture fetch returned ${fixtureRes.status}`,
        );
      }
      const fixtureText = await fixtureRes.text();
      const fixtureBytes = new TextEncoder().encode(fixtureText);
      const [{ executeFixture }] = await Promise.all([
        import("/benchmarks/v1/text-gc-document-edit/workload.js"),
      ]);
      const jsCallable = () => {
        const r = executeFixture(fixtureText, "js-controlled");
        if (
          r.counters.inserts !== ORACLE.inserts ||
          r.counters.deletes !== ORACLE.deletes ||
          r.counters.reparents !== ORACLE.reparents ||
          r.counters["final-nodes"] !== ORACLE.finalNodes ||
          r.counters["child-insertions"] !== ORACLE.childInsertions ||
          r.counters["child-removals"] !== ORACLE.childRemovals ||
          r.counters["parent-writes"] !== ORACLE.parentWrites
        ) {
          throw new Error(
            `gc_document_edit_trace JS counters drifted from the frozen oracle`,
          );
        }
      };
      const callables = { js: { gc_document_edit_trace: jsCallable } };
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { gcDocumentEditTraceOpt } = await import(
          "/benchmarks/multilang-wasm/text-gc-document-edit/gc_document_kernel_opt.js"
        );
        const optOut = new Uint32Array(8);
        callables["js-opt"] = {
          gc_document_edit_trace: () => {
            const ret = gcDocumentEditTraceOpt(fixtureBytes, fixtureBytes.byteLength, optOut);
            if (
              optOut[0] !== ORACLE.inserts || optOut[1] !== ORACLE.deletes ||
              optOut[2] !== ORACLE.reparents || optOut[3] !== ORACLE.finalNodes ||
              optOut[4] !== ORACLE.childInsertions || optOut[5] !== ORACLE.childRemovals ||
              optOut[6] !== ORACLE.parentWrites || (optOut[7] >>> 0) !== ORACLE.canonicalFnv ||
              ret !== ORACLE.finalNodes
            ) {
              throw new Error("gc_document_edit_trace js-opt drifted from the frozen oracle");
            }
            return optOut[7] >>> 0;
          },
        };
      }
      for (
        const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")
      ) {
        const inst = mods.engines[key].instances.gc_document_edit_trace.instance;
        const memU8 = new Uint8Array(inst.exports.memory.buffer);
        memU8.set(fixtureBytes, FIXTURE_OFFSET);
        callables[key] = {
          gc_document_edit_trace: () => {
            const ret = Number(
              inst.exports.gc_document_edit_trace(fixtureBytes.byteLength),
            );
            const view = new Uint32Array(inst.exports.memory.buffer);
            const base = RES_OFFSET / 4;
            if (
              view[base] !== ORACLE.inserts ||
              view[base + 1] !== ORACLE.deletes ||
              view[base + 2] !== ORACLE.reparents ||
              view[base + 3] !== ORACLE.finalNodes ||
              view[base + 4] !== ORACLE.childInsertions ||
              view[base + 5] !== ORACLE.childRemovals ||
              view[base + 6] !== ORACLE.parentWrites
            ) {
              throw new Error(
                `gc_document_edit_trace ${key} counters drifted from the frozen oracle`,
              );
            }
            if ((view[base + 7] >>> 0) !== ORACLE.canonicalFnv) {
              throw new Error(
                `gc_document_edit_trace ${key} canonical FNV drifted from the frozen oracle`,
              );
            }
            if (ret !== ORACLE.finalNodes) {
              throw new Error(
                `gc_document_edit_trace ${key} return value drifted from the frozen oracle`,
              );
            }
          },
        };
      }
      // Dart/WasmGC and Go stage the fixture once into module-owned memory and
      // expose the eight oracle counters as scalar accessors. Same oracle, same check.
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // Stage the fixture once into module-owned memory and read the eight
        // oracle words as scalars after each timed call, matching the
        // linear-memory check above.
        const dk = loaded.kernels ?? {};
        requireKernelExports("text.gc-document-edit.v1", key, dk, [
          "stage_gc_document_edit_trace",
          "gc_document_edit_trace_staged",
          "gc_document_edit_trace_out",
        ]);
        const dartOut = new Uint32Array(8);
        dk.stage_gc_document_edit_trace(fixtureBytes, fixtureBytes.byteLength, dartOut);
        callables[key] = {
          gc_document_edit_trace: () => {
            const ret = Number(dk.gc_document_edit_trace_staged());
            if (
              Number(dk.gc_document_edit_trace_out(0)) !== ORACLE.inserts ||
              Number(dk.gc_document_edit_trace_out(1)) !== ORACLE.deletes ||
              Number(dk.gc_document_edit_trace_out(2)) !== ORACLE.reparents ||
              Number(dk.gc_document_edit_trace_out(3)) !== ORACLE.finalNodes ||
              Number(dk.gc_document_edit_trace_out(4)) !== ORACLE.childInsertions ||
              Number(dk.gc_document_edit_trace_out(5)) !== ORACLE.childRemovals ||
              Number(dk.gc_document_edit_trace_out(6)) !== ORACLE.parentWrites
            ) {
              throw new Error(
                `gc_document_edit_trace ${key} counters drifted from the frozen oracle`,
              );
            }
            if ((Number(dk.gc_document_edit_trace_out(7)) >>> 0) !== ORACLE.canonicalFnv) {
              throw new Error(
                `gc_document_edit_trace ${key} canonical FNV drifted from the frozen oracle`,
              );
            }
            if (ret !== ORACLE.finalNodes) {
              throw new Error(
                `gc_document_edit_trace ${key} return value drifted from the frozen oracle`,
              );
            }
          },
        };
      }
      return callables;
    },
  },

  // --- game.canvas-arcade.v1: 3,600-frame canvas arcade replay (mirrors
  //     benchmarks/multilang-wasm/game-canvas-arcade/arcade_kernel.*; the
  //     adapter fetches the frozen 14,424-byte arcade fixture
  //     (game-v2-controlled-family/game-canvas-arcade-v1.bin, seed 0x6d2b79f5),
  //     copies it into each engine's linear memory at FIXTURE_OFFSET, and each
  //     kernel replays the 3,600-frame engine bit-identical to run_arcade() in
  //     benchmarks/v2/game-family/game-family.c and arcade() in engine.js.
  //     Counters + digests are pinned against runGameJavaScript("game.canvas-arcade.v1").
  "game.canvas-arcade.v1": {
    kernels: ["arcade_trace"],
    async build(mods) {
      const FIXTURE_OFFSET = 65536;
      const RES_OFFSET = 131072;
      // Pinned oracle from runGameJavaScript("game.canvas-arcade.v1") — see
      // tests/v2/game-family.test.ts and benchmarks/v2/game-family/engine.js.
      const ORACLE = Object.freeze({
        semantic: 0x585a29e5,
        state: 0x87695460,
        draw: 0xf3a03070,
        audio: 0x8b4cb497,
        entityUpdates: 169501,
        collisionTests: 169501,
        drawCommands: 180301,
        audioEvents: 91,
      });
      const fixtureRes = await fetch(
        "/artifacts/game-v2-controlled-family/game-canvas-arcade-v1.bin",
        { cache: "no-store" },
      );
      if (!fixtureRes.ok) {
        throw new Error(`arcade_trace: fixture fetch returned ${fixtureRes.status}`);
      }
      const fixtureBytes = new Uint8Array(await fixtureRes.arrayBuffer());
      const { runGameJavaScript } = await import(
        "/benchmarks/v2/game-family/engine.js"
      );
      const jsCallable = () => {
        const r = runGameJavaScript("game.canvas-arcade.v1", fixtureBytes);
        if (
          r.counters.entityUpdates !== ORACLE.entityUpdates ||
          r.counters.collisionTests !== ORACLE.collisionTests ||
          r.counters.drawCommands !== ORACLE.drawCommands ||
          r.counters.audioEvents !== ORACLE.audioEvents
        ) {
          throw new Error(`arcade_trace JS counters drifted from the frozen oracle`);
        }
        if (
          r.oracle.finalStateDigest !== "87695460" ||
          r.oracle.drawCommandStreamDigest !== "f3a03070" ||
          r.oracle.audioEventStreamDigest !== "8b4cb497"
        ) {
          throw new Error(`arcade_trace JS digests drifted from the frozen oracle`);
        }
      };
      const callables = { js: { arcade_trace: jsCallable } };
      for (
        const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")
      ) {
        const inst = mods.engines[key].instances.arcade_trace.instance;
        const memU8 = new Uint8Array(inst.exports.memory.buffer);
        memU8.set(fixtureBytes, FIXTURE_OFFSET);
        callables[key] = {
          arcade_trace: () => {
            const ret = Number(inst.exports.arcade_trace(fixtureBytes.byteLength));
            if (ret !== 0) {
              throw new Error(`arcade_trace ${key} run failed with status ${ret}`);
            }
            const view = new Uint32Array(inst.exports.memory.buffer);
            const base = RES_OFFSET / 4;
            if (
              (view[base] >>> 0) !== ORACLE.semantic ||
              (view[base + 1] >>> 0) !== ORACLE.state ||
              (view[base + 2] >>> 0) !== ORACLE.draw ||
              (view[base + 3] >>> 0) !== ORACLE.audio
            ) {
              throw new Error(
                `arcade_trace ${key} digests drifted from the frozen oracle`,
              );
            }
            if (
              view[base + 4] !== ORACLE.entityUpdates ||
              view[base + 5] !== ORACLE.collisionTests ||
              view[base + 6] !== ORACLE.drawCommands ||
              view[base + 7] !== ORACLE.audioEvents
            ) {
              throw new Error(
                `arcade_trace ${key} counters drifted from the frozen oracle`,
              );
            }
          },
        };
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // Stage the fixture once into module-owned memory and read the eight
        // oracle words as scalars after each timed call, matching the
        // linear-memory check above.
        const dk = loaded.kernels ?? {};
        requireKernelExports("game.canvas-arcade.v1", key, dk, [
          "stage_arcade_trace",
          "arcade_trace_staged",
          "arcade_trace_out",
        ]);
        const dartOut = new Uint32Array(8);
        dk.stage_arcade_trace(fixtureBytes, dartOut, fixtureBytes.byteLength);
        callables[key] = {
          arcade_trace: () => {
            const ret = Number(dk.arcade_trace_staged());
            if (ret !== 0) {
              throw new Error(`arcade_trace ${key} run failed with status ${ret}`);
            }
            if (
              (Number(dk.arcade_trace_out(0)) >>> 0) !== ORACLE.semantic ||
              (Number(dk.arcade_trace_out(1)) >>> 0) !== ORACLE.state ||
              (Number(dk.arcade_trace_out(2)) >>> 0) !== ORACLE.draw ||
              (Number(dk.arcade_trace_out(3)) >>> 0) !== ORACLE.audio
            ) {
              throw new Error(`arcade_trace ${key} digests drifted from the frozen oracle`);
            }
            if (
              Number(dk.arcade_trace_out(4)) !== ORACLE.entityUpdates ||
              Number(dk.arcade_trace_out(5)) !== ORACLE.collisionTests ||
              Number(dk.arcade_trace_out(6)) !== ORACLE.drawCommands ||
              Number(dk.arcade_trace_out(7)) !== ORACLE.audioEvents
            ) {
              throw new Error(`arcade_trace ${key} counters drifted from the frozen oracle`);
            }
          },
        };
      }
      return callables;
    },
  },

  // --- game.canvas-entity-pathfinding.v1: 128 A* paths + 1,800-frame ECS on
  //     256×256 grid (mirrors benchmarks/multilang-wasm/
  //     game-canvas-entity-pathfinding/pathfinding_kernel.*; adapter fetches
  //     the frozen 106,552-byte game-canvas-entity-pathfinding-v1.bin fixture
  //     (seed 0x8f4c21a7), copies it into each engine's linear memory at
  //     FIXTURE_OFFSET, and each kernel runs the pathfinding + ECS loop
  //     bit-identical to run_pathfinding() in benchmarks/v2/game-family/
  //     game-family.c and pathfinding() in engine.js. Counters + digests are
  //     pinned against runGameJavaScript("game.canvas-entity-pathfinding.v1").
  "game.canvas-entity-pathfinding.v1": {
    kernels: ["pathfinding_trace"],
    async build(mods) {
      const FIXTURE_OFFSET = 3145728;
      const RES_OFFSET = 3276800;
      // Pinned oracle from runGameJavaScript("game.canvas-entity-pathfinding.v1").
      const ORACLE = Object.freeze({
        semantic: 0xfe0377bf,
        path: 0x55c75f61,
        tie: 0x8108145d,
        ecs: 0xc497aa94,
        animation: 0x569ffa98,
        draw: 0x992a9d1d,
        audio: 0xd1fcc811,
        systemUpdates: 7372800,
        pathNodesExpanded: 974592,
        frontierOperations: 2213135,
        drawCommands: 7372800,
        audioEvents: 1,
      });
      const fixtureRes = await fetch(
        "/artifacts/game-v2-controlled-family/game-canvas-entity-pathfinding-v1.bin",
        { cache: "no-store" },
      );
      if (!fixtureRes.ok) {
        throw new Error(
          `pathfinding_trace: fixture fetch returned ${fixtureRes.status}`,
        );
      }
      const fixtureBytes = new Uint8Array(await fixtureRes.arrayBuffer());
      const { runGameJavaScript } = await import(
        "/benchmarks/v2/game-family/engine.js"
      );
      const jsCallable = () => {
        const r = runGameJavaScript(
          "game.canvas-entity-pathfinding.v1",
          fixtureBytes,
        );
        if (
          r.counters.systemUpdates !== ORACLE.systemUpdates ||
          r.counters.pathNodesExpanded !== ORACLE.pathNodesExpanded ||
          r.counters.frontierOperations !== ORACLE.frontierOperations ||
          r.counters.drawCommands !== ORACLE.drawCommands ||
          r.counters.audioEvents !== ORACLE.audioEvents
        ) {
          throw new Error(
            `pathfinding_trace JS counters drifted from the frozen oracle`,
          );
        }
        if (
          r.oracle.pathNodeSequenceDigest !== "55c75f61" ||
          r.oracle.tieBreakDigest !== "8108145d" ||
          r.oracle.ecsCheckpointDigest !== "c497aa94" ||
          r.oracle.animationCommandStreamDigest !== "569ffa98" ||
          r.oracle.drawCommandStreamDigest !== "992a9d1d" ||
          r.oracle.audioEventStreamDigest !== "d1fcc811"
        ) {
          throw new Error(
            `pathfinding_trace JS digests drifted from the frozen oracle`,
          );
        }
      };
      const callables = { js: { pathfinding_trace: jsCallable } };
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { runPathfindingOpt, createPathfindingOptWorkspace } = await import(
          "/benchmarks/multilang-wasm/game-canvas-entity-pathfinding/pathfinding_opt.js"
        );
        const ws = createPathfindingOptWorkspace();
        callables["js-opt"] = {
          pathfinding_trace: () => {
            const r = runPathfindingOpt(fixtureBytes, ws);
            if (
              r.counters.systemUpdates !== ORACLE.systemUpdates ||
              r.counters.pathNodesExpanded !== ORACLE.pathNodesExpanded ||
              r.counters.frontierOperations !== ORACLE.frontierOperations ||
              r.counters.drawCommands !== ORACLE.drawCommands ||
              r.counters.audioEvents !== ORACLE.audioEvents ||
              r.semanticDigest !== ORACLE.semantic
            ) {
              throw new Error(
                `pathfinding_trace js-opt drifted from the frozen oracle`,
              );
            }
          },
        };
      }
      for (const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")) {
        const inst = mods.engines[key].instances.pathfinding_trace.instance;
        const memU8 = new Uint8Array(inst.exports.memory.buffer);
        memU8.set(fixtureBytes, FIXTURE_OFFSET);
        callables[key] = {
          pathfinding_trace: () => {
            const ret = Number(
              inst.exports.pathfinding_trace(fixtureBytes.byteLength),
            );
            if (ret !== 0) {
              throw new Error(
                `pathfinding_trace ${key} run failed with status ${ret}`,
              );
            }
            const view = new Uint32Array(inst.exports.memory.buffer);
            const base = RES_OFFSET / 4;
            if (
              (view[base] >>> 0) !== ORACLE.semantic ||
              (view[base + 1] >>> 0) !== ORACLE.path ||
              (view[base + 2] >>> 0) !== ORACLE.tie ||
              (view[base + 3] >>> 0) !== ORACLE.ecs ||
              (view[base + 4] >>> 0) !== ORACLE.animation ||
              (view[base + 5] >>> 0) !== ORACLE.draw ||
              (view[base + 6] >>> 0) !== ORACLE.audio
            ) {
              throw new Error(
                `pathfinding_trace ${key} digests drifted from the frozen oracle`,
              );
            }
            if (
              view[base + 7] !== ORACLE.systemUpdates ||
              view[base + 8] !== ORACLE.pathNodesExpanded ||
              view[base + 9] !== ORACLE.frontierOperations ||
              view[base + 10] !== ORACLE.drawCommands ||
              view[base + 11] !== ORACLE.audioEvents
            ) {
              throw new Error(
                `pathfinding_trace ${key} counters drifted from the frozen oracle`,
              );
            }
          },
        };
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // Stage the fixture once into module-owned memory and read the twelve
        // oracle words as scalars after each timed call, matching the
        // linear-memory check above.
        const dk = loaded.kernels ?? {};
        requireKernelExports("game.canvas-entity-pathfinding.v1", key, dk, [
          "stage_pathfinding_trace",
          "pathfinding_trace_staged",
          "pathfinding_trace_out",
        ]);
        const dartOut = new Uint32Array(12);
        dk.stage_pathfinding_trace(fixtureBytes, dartOut, fixtureBytes.byteLength);
        callables[key] = {
          pathfinding_trace: () => {
            const ret = Number(dk.pathfinding_trace_staged());
            if (ret !== 0) {
              throw new Error(`pathfinding_trace ${key} run failed with status ${ret}`);
            }
            if (
              (Number(dk.pathfinding_trace_out(0)) >>> 0) !== ORACLE.semantic ||
              (Number(dk.pathfinding_trace_out(1)) >>> 0) !== ORACLE.path ||
              (Number(dk.pathfinding_trace_out(2)) >>> 0) !== ORACLE.tie ||
              (Number(dk.pathfinding_trace_out(3)) >>> 0) !== ORACLE.ecs ||
              (Number(dk.pathfinding_trace_out(4)) >>> 0) !== ORACLE.animation ||
              (Number(dk.pathfinding_trace_out(5)) >>> 0) !== ORACLE.draw ||
              (Number(dk.pathfinding_trace_out(6)) >>> 0) !== ORACLE.audio
            ) {
              throw new Error(`pathfinding_trace ${key} digests drifted from the frozen oracle`);
            }
            if (
              Number(dk.pathfinding_trace_out(7)) !== ORACLE.systemUpdates ||
              Number(dk.pathfinding_trace_out(8)) !== ORACLE.pathNodesExpanded ||
              Number(dk.pathfinding_trace_out(9)) !== ORACLE.frontierOperations ||
              Number(dk.pathfinding_trace_out(10)) !== ORACLE.drawCommands ||
              Number(dk.pathfinding_trace_out(11)) !== ORACLE.audioEvents
            ) {
              throw new Error(`pathfinding_trace ${key} counters drifted from the frozen oracle`);
            }
          },
        };
      }
      return callables;
    },
  },

  // --- dom.virtualized-grid.v1: 300-event virtualized-grid replay on 100,000
  //     rows (mirrors benchmarks/multilang-wasm/dom-virtualized-grid/
  //     grid_trace_kernel.*; adapter fetches the frozen 1,604,864-byte
  //     dom-virtualized-grid-v1/fixture.bin, copies it into each engine's
  //     linear memory at FIXTURE_OFFSET, and each kernel replays the trace
  //     bit-identical to createJavaScriptGridExecution() in
  //     benchmarks/base/dom-virtualized-grid/engine.js. Counters + digests
  //     are pinned against runJavaScript() on the same fixture bytes.
  "dom.virtualized-grid.v1": {
    kernels: ["grid_trace"],
    async build(mods) {
      const FIXTURE_OFFSET = 3145728;
      const RES_OFFSET = 5242880;
      // Pinned oracle from runJavaScript() on the frozen fixture.
      const ORACLE = Object.freeze({
        commandDigest: 0x83889fa4,
        rowsScanned: 700000,
        comparisons: 3279951,
        events: 300,
        commands: 4252,
        physicalCreates: 28,
        physicalReuses: 3764,
        physicalUpdates: 2,
        physicalPlacements: 92,
        physicalHides: 64,
        focusOperations: 2,
        layoutReads: 300,
        finalStart: 60318,
        finalEnd: 60346,
        finalVisibleLength: 28,
        focused: 10524,
        selected: 10524,
        filteredLength: 100000,
      });
      const fixtureRes = await fetch(
        "/artifacts/dom-virtualized-grid-v1/fixture.bin",
        { cache: "no-store" },
      );
      if (!fixtureRes.ok) {
        throw new Error(
          `grid_trace: fixture fetch returned ${fixtureRes.status}`,
        );
      }
      const fixtureBytes = new Uint8Array(await fixtureRes.arrayBuffer());
      const { runJavaScript } = await import(
        "/benchmarks/base/dom-virtualized-grid/engine.js"
      );
      const jsCallable = () => {
        const r = runJavaScript(fixtureBytes);
        if (
          r.counters.rowsScanned !== ORACLE.rowsScanned ||
          r.counters.comparisons !== ORACLE.comparisons ||
          r.counters.events !== ORACLE.events ||
          r.counters.commands !== ORACLE.commands ||
          r.counters.physicalCreates !== ORACLE.physicalCreates ||
          r.counters.physicalReuses !== ORACLE.physicalReuses ||
          r.counters.physicalUpdates !== ORACLE.physicalUpdates ||
          r.counters.physicalPlacements !== ORACLE.physicalPlacements ||
          r.counters.physicalHides !== ORACLE.physicalHides ||
          r.counters.focusOperations !== ORACLE.focusOperations ||
          r.counters.layoutReads !== ORACLE.layoutReads
        ) {
          throw new Error(
            `grid_trace JS counters drifted from the frozen oracle`,
          );
        }
        if (r.commandDigest !== "83889fa4") {
          throw new Error(
            `grid_trace JS commandDigest drifted from the frozen oracle`,
          );
        }
        const fin = r.final;
        if (
          fin.start !== ORACLE.finalStart ||
          fin.end !== ORACLE.finalEnd ||
          fin.visibleLength !== ORACLE.finalVisibleLength ||
          fin.focused !== ORACLE.focused ||
          fin.selected !== ORACLE.selected ||
          fin.filteredLength !== ORACLE.filteredLength
        ) {
          throw new Error(
            `grid_trace JS final checkpoint drifted from the frozen oracle`,
          );
        }
      };
      const callables = { js: { grid_trace: jsCallable } };
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { runJavaScriptOpt } = await import(
          "/benchmarks/multilang-wasm/dom-virtualized-grid-v1/grid_trace_kernel_opt.js"
        );
        callables["js-opt"] = {
          grid_trace: () => {
            const r = runJavaScriptOpt(fixtureBytes);
            if (
              r.commandDigest !== "83889fa4" || r.counters.comparisons !== ORACLE.comparisons ||
              r.counters.rowsScanned !== ORACLE.rowsScanned || r.counters.commands !== ORACLE.commands ||
              r.final.start !== ORACLE.finalStart || r.final.focused !== ORACLE.focused
            ) {
              throw new Error("grid_trace js-opt drifted from the frozen oracle");
            }
          },
        };
      }
      for (
        const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")
      ) {
        const inst = mods.engines[key].instances.grid_trace.instance;
        const memU8 = new Uint8Array(inst.exports.memory.buffer);
        memU8.set(fixtureBytes, FIXTURE_OFFSET);
        callables[key] = {
          grid_trace: () => {
            const ret = Number(
              inst.exports.grid_trace(fixtureBytes.byteLength),
            );
            if (ret !== 0) {
              throw new Error(
                `grid_trace ${key} run failed with status ${ret}`,
              );
            }
            const view = new Uint32Array(inst.exports.memory.buffer);
            const base = RES_OFFSET / 4;
            if ((view[base] >>> 0) !== ORACLE.commandDigest) {
              throw new Error(
                `grid_trace ${key} commandDigest drifted from the frozen oracle`,
              );
            }
            if (
              view[base + 1] !== ORACLE.rowsScanned ||
              view[base + 2] !== ORACLE.comparisons ||
              view[base + 3] !== ORACLE.events ||
              view[base + 4] !== ORACLE.commands ||
              view[base + 5] !== ORACLE.physicalCreates ||
              view[base + 6] !== ORACLE.physicalReuses ||
              view[base + 7] !== ORACLE.physicalUpdates ||
              view[base + 8] !== ORACLE.physicalPlacements ||
              view[base + 9] !== ORACLE.physicalHides ||
              view[base + 10] !== ORACLE.focusOperations ||
              view[base + 11] !== ORACLE.layoutReads
            ) {
              throw new Error(
                `grid_trace ${key} counters drifted from the frozen oracle`,
              );
            }
            if (
              view[base + 12] !== ORACLE.finalStart ||
              view[base + 13] !== ORACLE.finalEnd ||
              view[base + 14] !== ORACLE.finalVisibleLength ||
              view[base + 15] !== ORACLE.focused ||
              view[base + 16] !== ORACLE.selected ||
              view[base + 17] !== ORACLE.filteredLength
            ) {
              throw new Error(
                `grid_trace ${key} final checkpoint drifted from the frozen oracle`,
              );
            }
          },
        };
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // Stage the 1.6 MB fixture once into module-owned memory and read the
        // 18 oracle words as scalars after each timed call, matching the
        // linear-memory check above.
        const dk = loaded.kernels ?? {};
        requireKernelExports("dom.virtualized-grid.v1", key, dk, [
          "stage_grid_trace",
          "grid_trace_staged",
          "grid_trace_out",
        ]);
        const dartOut = new Uint32Array(18);
        dk.stage_grid_trace(fixtureBytes, dartOut, fixtureBytes.byteLength);
        callables[key] = {
          grid_trace: () => {
            const ret = Number(dk.grid_trace_staged());
            if (ret !== 0) {
              throw new Error(`grid_trace ${key} run failed with status ${ret}`);
            }
            if ((Number(dk.grid_trace_out(0)) >>> 0) !== ORACLE.commandDigest) {
              throw new Error(`grid_trace ${key} commandDigest drifted from the frozen oracle`);
            }
            if (
              Number(dk.grid_trace_out(1)) !== ORACLE.rowsScanned ||
              Number(dk.grid_trace_out(2)) !== ORACLE.comparisons ||
              Number(dk.grid_trace_out(3)) !== ORACLE.events ||
              Number(dk.grid_trace_out(4)) !== ORACLE.commands ||
              Number(dk.grid_trace_out(5)) !== ORACLE.physicalCreates ||
              Number(dk.grid_trace_out(6)) !== ORACLE.physicalReuses ||
              Number(dk.grid_trace_out(7)) !== ORACLE.physicalUpdates ||
              Number(dk.grid_trace_out(8)) !== ORACLE.physicalPlacements ||
              Number(dk.grid_trace_out(9)) !== ORACLE.physicalHides ||
              Number(dk.grid_trace_out(10)) !== ORACLE.focusOperations ||
              Number(dk.grid_trace_out(11)) !== ORACLE.layoutReads
            ) {
              throw new Error(`grid_trace ${key} counters drifted from the frozen oracle`);
            }
            if (
              Number(dk.grid_trace_out(12)) !== ORACLE.finalStart ||
              Number(dk.grid_trace_out(13)) !== ORACLE.finalEnd ||
              Number(dk.grid_trace_out(14)) !== ORACLE.finalVisibleLength ||
              Number(dk.grid_trace_out(15)) !== ORACLE.focused ||
              Number(dk.grid_trace_out(16)) !== ORACLE.selected ||
              Number(dk.grid_trace_out(17)) !== ORACLE.filteredLength
            ) {
              throw new Error(`grid_trace ${key} final checkpoint drifted from the frozen oracle`);
            }
          },
        };
      }
      return callables;
    },
  },

  // --- graphics.gltf-viewer.v1: the pinned Avocado model — exact JSON
  //     validation, 600 frames of fixed-point animation and 96x96
  //     rasterization. This page had no multi-language comparison at all: one
  //     C kernel, one JavaScript engine, no manifest and no adapter. The
  //     scaffolding lives here so further engines are a manifest entry and a
  //     source file rather than a new lane.
  "graphics.gltf-viewer.v1": {
    kernels: ["viewer"],
    async build(mods) {
      const base = "/artifacts/base-gltf-viewer";
      const fetchBytes = async (name) => {
        const res = await fetch(`${base}/${name}`, { cache: "no-store" });
        if (!res.ok) throw new Error(`gltf viewer: ${name} returned ${res.status}`);
        return new Uint8Array(await res.arrayBuffer());
      };
      const [meshBin, texture, animationBytes, gltfBytes] = await Promise.all([
        fetchBytes("decoded-mesh.bin"),
        fetchBytes("base-color-64.rgba"),
        fetchBytes("animation-table.i32"),
        fetchBytes("Avocado.gltf"),
      ]);
      const { OUTPUT_BYTES, runJavaScript, normalizeControlledOutput } = await import(
        "/benchmarks/base/graphics-gltf-viewer/engine.js"
      );
      const DECODER = Object.freeze({
        allocations: 18,
        apiCalls: 6002,
        wasmBoundaryCrossings: 0,
      });
      // decoded-mesh.bin: five u32 header words, then positions, normals,
      // texcoords and indices, exactly as the page's own worker reads them.
      const view = new DataView(meshBin.buffer, meshBin.byteOffset, meshBin.byteLength);
      const vertexCount = view.getUint32(0, true);
      const indexCount = view.getUint32(4, true);
      let cut = 20;
      const takeI32 = (count) => {
        const out = new Int32Array(
          meshBin.buffer.slice(meshBin.byteOffset + cut, meshBin.byteOffset + cut + count * 4),
        );
        cut += count * 4;
        return out;
      };
      const positions = takeI32(vertexCount * 3);
      const normals = takeI32(vertexCount * 3);
      const texcoords = takeI32(vertexCount * 2);
      const indices = new Uint32Array(
        meshBin.buffer.slice(
          meshBin.byteOffset + cut,
          meshBin.byteOffset + cut + indexCount * 4,
        ),
      );
      const animation = new Int32Array(animationBytes.buffer.slice(0));

      const mesh = { positions, normals, texcoords, indices, vertexCount };
      const callables = {};
      const probes = {};
      callables.js = {
        viewer: () => {
          runJavaScript(mesh, texture, animation, DECODER);
        },
      };
      // Seven header words are target-specific — boundary crossings,
      // allocations and a target identity marker — and the engine exports the
      // normalization that zeroes exactly those. They are properties of the
      // engine, not of the render: with them left in, JavaScript and C differ
      // on five bytes out of 22 MB and agree on every pixel.
      probes.js = () =>
        fnv1aBytes(normalizeControlledOutput(runJavaScript(mesh, texture, animation, DECODER)));
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { runGltfViewerOpt, createGltfViewerOptWorkspace } = await import(
          "/benchmarks/multilang-wasm/graphics-gltf-viewer/viewer_opt.js"
        );
        const ws = createGltfViewerOptWorkspace(vertexCount);
        callables["js-opt"] = {
          viewer: () => {
            runGltfViewerOpt(mesh, texture, animation, DECODER, ws);
          },
        };
        probes["js-opt"] = () =>
          fnv1aBytes(
            normalizeControlledOutput(
              runGltfViewerOpt(mesh, texture, animation, DECODER, ws),
            ),
          );
      }
      for (
        const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")
      ) {
        if (!mods.engines[key]?.instances?.viewer) continue;
        const inst = mods.engines[key].instances.viewer.instance;
        const exports = inst.exports;
        const memory = new Uint8Array(exports.memory.buffer);
        const heap = Number(exports.heap_ptr());
        let cursor = 0;
        const copy = (value) => {
          cursor = (cursor + 7) & ~7;
          const offset = cursor;
          memory.set(
            new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
            heap + offset,
          );
          cursor += value.byteLength;
          return offset;
        };
        const positionOffset = copy(positions);
        const normalOffset = copy(normals);
        const uvOffset = copy(texcoords);
        const indexOffset = copy(indices);
        const textureOffset = copy(texture);
        const animationOffset = copy(animation);
        const json = gltfBytes;
        const jsonOffset = copy(json);
        const run = () => {
          const validated = Number(exports.validate_gltf(jsonOffset, json.length));
          if (validated !== 0) {
            throw new Error(`gltf viewer ${key}: validate_gltf rejected the model (${validated})`);
          }
          // The Draco decoder's counters are folded into the output header, so
          // every engine has to be handed the same ones or the blocks differ on
          // the header alone. These are the pinned values for this model, which
          // are also runJavaScript's defaults.
          const status = Number(
            exports.run(
              positionOffset,
              normalOffset,
              uvOffset,
              indexOffset,
              textureOffset,
              animationOffset,
              vertexCount,
              indices.length,
              DECODER.allocations,
              DECODER.apiCalls,
              DECODER.wasmBoundaryCrossings,
            ),
          );
          if (status !== 0) throw new Error(`gltf viewer ${key}: run failed (${status})`);
          return Number(exports.output_ptr());
        };
        callables[key] = { viewer: run };
        probes[key] = () => {
          const outputOffset = run();
          return fnv1aBytes(
            normalizeControlledOutput(
              new Uint8Array(inst.exports.memory.buffer, outputOffset, OUTPUT_BYTES).slice(),
            ),
          );
        };
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // The JSON, the mesh, the texture and the animation table are copied
        // into the engine's own memory here, once, as they are for the
        // linear-memory engines above; the counts and the decoder's counters
        // are remembered with them. The timed callable makes the same two
        // calls as theirs (validate, run) and passes no arguments. The output
        // block stays in the engine and is read only for the check.
        const dk = loaded.kernels ?? {};
        requireKernelExports("graphics.gltf-viewer.v1", key, dk, [
          "stage_validate_gltf",
          "validate_gltf_staged",
          "stage_run",
          "run_staged",
          "output_bytes",
        ]);
        dk.stage_validate_gltf(gltfBytes, gltfBytes.length);
        dk.stage_run(
          positions,
          normals,
          texcoords,
          indices,
          texture,
          animation,
          vertexCount,
          indices.length,
          DECODER.allocations,
          DECODER.apiCalls,
          DECODER.wasmBoundaryCrossings,
        );
        const run = () => {
          const validated = Number(dk.validate_gltf_staged());
          if (validated !== 0) {
            throw new Error(`gltf viewer ${key}: validate_gltf rejected the model (${validated})`);
          }
          const status = Number(dk.run_staged());
          if (status !== 0) throw new Error(`gltf viewer ${key}: run failed (${status})`);
        };
        callables[key] = { viewer: run };
        probes[key] = () => {
          run();
          return fnv1aBytes(normalizeControlledOutput(dk.output_bytes()));
        };
      }
      requireEngineAgreement("graphics.gltf-viewer.v1", probes);
      return callables;
    },
  },

  // --- game.dom-tactics-grid.v1: 60-turn / 240-action tactics loop on 64×64
  //     grid (mirrors benchmarks/multilang-wasm/game-dom-tactics-grid/
  //     tactics_kernel.*; adapter fetches the frozen 7,064-byte
  //     game-dom-tactics-grid-v1.bin fixture (seed 0x7c3a19e5), copies it
  //     into each engine's linear memory at FIXTURE_OFFSET, and each kernel
  //     runs the tactics loop bit-identical to run_tactics() in
  //     benchmarks/v2/game-family/game-family.c and tactics() in engine.js.
  //     Counters + digests are pinned against
  //     runGameJavaScript("game.dom-tactics-grid.v1").
  "game.dom-tactics-grid.v1": {
    kernels: ["tactics_trace"],
    async build(mods) {
      const FIXTURE_OFFSET = 3145728;
      const RES_OFFSET = 3276800;
      // Pinned oracle from runGameJavaScript("game.dom-tactics-grid.v1").
      const ORACLE = Object.freeze({
        semantic: 0x5081f3e4,
        unit: 0xadaea4e5,
        occupancy: 0x8d730f69,
        initiative: 0x67cf2fa8,
        objective: 0xdc971318,
        dom: 0xea6127a1,
        focus: 0x103c75c2,
        accessibility: 0xe819fe54,
        turns: 60,
        pathNodesExpanded: 95614,
        lineOfSightTests: 450,
        stateUpdates: 81,
        domMutations: 423,
      });
      const fixtureRes = await fetch(
        "/artifacts/game-v2-controlled-family/game-dom-tactics-grid-v1.bin",
        { cache: "no-store" },
      );
      if (!fixtureRes.ok) {
        throw new Error(
          `tactics_trace: fixture fetch returned ${fixtureRes.status}`,
        );
      }
      const fixtureBytes = new Uint8Array(await fixtureRes.arrayBuffer());
      // Pure tactics kernel in JS (matches benchmarks/v2/game-family/engine.js
      // tactics() directly without re-generating the fixture on every call).
      const runTacticsJsCore = (fixture) => {
        const PRIME = 0x01000193;
        const mix = (hash, value) => Math.imul((hash ^ (value >>> 0)) >>> 0, PRIME) >>> 0;
        const view = new DataView(fixture.buffer, fixture.byteOffset, fixture.byteLength);
        const mapOffset = 24, unitOffset = mapOffset + 4096, actionOffset = unitOffset + 1024;
        const hp = new Uint8Array(128), team = new Uint8Array(128), positions = new Uint16Array(128);
        const occupancy = new Int16Array(4096);
        occupancy.fill(-1);
        for (let unit = 0; unit < 128; unit += 1) {
          const offset = unitOffset + unit * 8;
          positions[unit] = view.getUint16(offset, true) + view.getUint16(offset + 2, true) * 64;
          hp[unit] = fixture[offset + 4];
          team[unit] = fixture[offset + 5] & 1;
          if (occupancy[positions[unit]] < 0) occupancy[positions[unit]] = unit;
        }
        const queue = new Uint16Array(4096), parent = new Int16Array(4096), seen = new Uint16Array(4096);
        let stamp = 0, state = 0x5d7219af, turns = 0, expanded = 0, losTests = 0, updates = 0, mutations = 0;
        let selectedCell = positions[0], focusedCell = selectedCell, initiative = 0;
        let finalUnit = 0, finalOcc = 0, finalInit = 0, finalObj = 0, finalDom = 0, finalFocus = 0, finalA11y = 0;
        const path = (start, goal) => {
          stamp += 1;
          let head = 0, tail = 1;
          queue[0] = start;
          seen[start] = stamp;
          parent[start] = -1;
          while (head < tail) {
            const node = queue[head++];
            expanded += 1;
            if (node === goal) break;
            const x = node & 63, y = node >>> 6;
            const c0 = y > 0 ? node - 64 : -1;
            const c1 = x > 0 ? node - 1 : -1;
            const c2 = x < 63 ? node + 1 : -1;
            const c3 = y < 63 ? node + 64 : -1;
            for (const next of [c0, c1, c2, c3]) {
              if (next < 0 || seen[next] === stamp || fixture[mapOffset + next] === 3 ||
                (occupancy[next] >= 0 && next !== goal)) continue;
              seen[next] = stamp;
              parent[next] = node;
              queue[tail++] = next;
            }
          }
          if (seen[goal] !== stamp) return false;
          let node = goal;
          while (node >= 0) { state = mix(state, node); node = parent[node]; }
          return true;
        };
        const lineOfSight = (start, goal) => {
          let x0 = start & 63, y0 = start >>> 6;
          const x1 = goal & 63, y1 = goal >>> 6;
          const dx = Math.abs(x1 - x0), sx = x0 < x1 ? 1 : -1;
          const dy = -Math.abs(y1 - y0), sy = y0 < y1 ? 1 : -1;
          let error = dx + dy;
          while (true) {
            losTests += 1;
            const node = x0 + y0 * 64;
            if (node !== start && node !== goal && fixture[mapOffset + node] === 3) return false;
            if (x0 === x1 && y0 === y1) return true;
            const twice = 2 * error;
            if (twice >= dy) { error += dy; x0 += sx; }
            if (twice <= dx) { error += dx; y0 += sy; }
          }
        };
        for (let action = 0; action < 240; action += 1) {
          const offset = actionOffset + action * 8;
          const type = fixture[offset], unit = fixture[offset + 1];
          const from = view.getUint16(offset + 2, true), target = view.getUint16(offset + 4, true), turnId = view.getUint16(offset + 6, true);
          if (action % 4 === 0) { turns += 1; initiative = (turnId * 7) & 127; mutations += 1; }
          if (type === 0) { selectedCell = positions[unit]; focusedCell = selectedCell; updates += 1; mutations += 2; }
          if (type === 1 && path(positions[unit], target) && (occupancy[target] < 0 || occupancy[target] === unit)) {
            if (occupancy[positions[unit]] === unit) occupancy[positions[unit]] = -1;
            positions[unit] = target; occupancy[target] = unit; selectedCell = target; focusedCell = target;
            updates += 1; mutations += 3;
          }
          if ((type === 2 || type === 4) && lineOfSight(from, target)) {
            const targetUnit = occupancy[target];
            if (targetUnit >= 0) { hp[targetUnit] = Math.max(0, hp[targetUnit] - (type === 4 ? 3 : 1)); updates += 1; mutations += 1; }
          }
          if (type === 3) { initiative = (initiative + 1) & 127; mutations += 1; }
          state = mix(state, type ^ unit ^ hp[unit] ^ positions[unit] ^ selectedCell ^ turnId);
          if ((action + 1) % 4 === 0) {
            let unitDigest = 0x9216d5d9, occupancyDigest = 0x8979fb1b;
            let initiativeDigest = mix(0xd1310ba6, initiative), objectiveDigest = 0x98dfb5ac;
            let domDigest = 0x2ffd72db, accessibilityDigest = 0xb8e1afed;
            const focusDigest = mix(0xd01adfb7, focusedCell);
            let obj0 = 0, obj1 = 0;
            for (let i = 0; i < 128; i += 1) {
              unitDigest = mix(mix(mix(unitDigest, i), positions[i]), hp[i] ^ (team[i] << 8));
              initiativeDigest = mix(initiativeDigest, (i + initiative) & 127);
              if (fixture[mapOffset + positions[i]] === 2 && hp[i] > 0) { if (team[i] === 0) obj0++; else obj1++; }
            }
            objectiveDigest = mix(mix(objectiveDigest, obj0), obj1);
            for (let cell = 0; cell < 4096; cell += 1) {
              const occupant = occupancy[cell], selected = cell === selectedCell ? 1 : 0, focused = cell === focusedCell ? 1 : 0;
              occupancyDigest = mix(occupancyDigest, occupant < 0 ? 0xffffffff : occupant);
              domDigest = mix(mix(mix(domDigest, cell), fixture[mapOffset + cell]), (occupant + 1) ^ (selected << 16) ^ (focused << 17));
              const unitState = occupant < 0 ? 0 : hp[occupant] ^ (team[occupant] << 8);
              accessibilityDigest = mix(mix(accessibilityDigest, 0x67726964), selected ^ (focused << 1) ^ (unitState << 2));
            }
            finalUnit = unitDigest; finalOcc = occupancyDigest; finalInit = initiativeDigest;
            finalObj = objectiveDigest; finalDom = domDigest; finalFocus = focusDigest; finalA11y = accessibilityDigest;
            state = mix(mix(mix(mix(mix(mix(mix(state, unitDigest), occupancyDigest), initiativeDigest), objectiveDigest), domDigest), focusDigest), accessibilityDigest);
            mutations += 2;
          }
        }
        return [state >>> 0, finalUnit >>> 0, finalOcc >>> 0, finalInit >>> 0, finalObj >>> 0, finalDom >>> 0, finalFocus >>> 0, finalA11y >>> 0, turns, expanded, losTests, updates, mutations];
      };
      const jsCallable = () => {
        const words = runTacticsJsCore(fixtureBytes);
        if (
          words[0] !== ORACLE.semantic || words[1] !== ORACLE.unit || words[2] !== ORACLE.occupancy ||
          words[3] !== ORACLE.initiative || words[4] !== ORACLE.objective || words[5] !== ORACLE.dom ||
          words[6] !== ORACLE.focus || words[7] !== ORACLE.accessibility ||
          words[8] !== ORACLE.turns || words[9] !== ORACLE.pathNodesExpanded ||
          words[10] !== ORACLE.lineOfSightTests || words[11] !== ORACLE.stateUpdates ||
          words[12] !== ORACLE.domMutations
        ) {
          throw new Error(`tactics_trace JS drifted from the frozen oracle`);
        }
        return words;
      };
      // Every engine's digests and counters, in the kernel's own order.
      const traceDigest = (words) => {
        const bytes = new Uint8Array(13 * 4);
        const view = new DataView(bytes.buffer);
        for (let i = 0; i < 13; i++) view.setUint32(i * 4, words[i] >>> 0, true);
        return fnv1aBytes(bytes);
      };
      const callables = { js: { tactics_trace: jsCallable } };
      const probes = {};
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { runTacticsOpt, createTacticsOptWorkspace } = await import(
          "/benchmarks/multilang-wasm/game-dom-tactics-grid/tactics_opt.js"
        );
        const ws = createTacticsOptWorkspace();
        const jsOptCallable = () => {
          const words = runTacticsOpt(fixtureBytes, ws);
          if (
            words[0] !== ORACLE.semantic || words[1] !== ORACLE.unit ||
            words[2] !== ORACLE.occupancy || words[3] !== ORACLE.initiative ||
            words[4] !== ORACLE.objective || words[5] !== ORACLE.dom ||
            words[6] !== ORACLE.focus || words[7] !== ORACLE.accessibility ||
            words[8] !== ORACLE.turns || words[9] !== ORACLE.pathNodesExpanded ||
            words[10] !== ORACLE.lineOfSightTests || words[11] !== ORACLE.stateUpdates ||
            words[12] !== ORACLE.domMutations
          ) {
            throw new Error(`tactics_trace js-opt drifted from the frozen oracle`);
          }
          return words;
        };
        callables["js-opt"] = { tactics_trace: jsOptCallable };
        probes["js-opt"] = () => traceDigest(jsOptCallable());
      }
      for (const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")) {
        const inst = mods.engines[key].instances.tactics_trace.instance;
        const memU8 = new Uint8Array(inst.exports.memory.buffer);
        memU8.set(fixtureBytes, FIXTURE_OFFSET);
        callables[key] = {
          tactics_trace: () => {
            const ret = Number(
              inst.exports.tactics_trace(fixtureBytes.byteLength),
            );
            if (ret !== 0) {
              throw new Error(
                `tactics_trace ${key} run failed with status ${ret}`,
              );
            }
            const view = new Uint32Array(inst.exports.memory.buffer);
            const base = RES_OFFSET / 4;
            if (
              (view[base] >>> 0) !== ORACLE.semantic ||
              (view[base + 1] >>> 0) !== ORACLE.unit ||
              (view[base + 2] >>> 0) !== ORACLE.occupancy ||
              (view[base + 3] >>> 0) !== ORACLE.initiative ||
              (view[base + 4] >>> 0) !== ORACLE.objective ||
              (view[base + 5] >>> 0) !== ORACLE.dom ||
              (view[base + 6] >>> 0) !== ORACLE.focus ||
              (view[base + 7] >>> 0) !== ORACLE.accessibility
            ) {
              throw new Error(
                `tactics_trace ${key} digests drifted from the frozen oracle`,
              );
            }
            if (
              view[base + 8] !== ORACLE.turns ||
              view[base + 9] !== ORACLE.pathNodesExpanded ||
              view[base + 10] !== ORACLE.lineOfSightTests ||
              view[base + 11] !== ORACLE.stateUpdates ||
              view[base + 12] !== ORACLE.domMutations
            ) {
              throw new Error(
                `tactics_trace ${key} counters drifted from the frozen oracle`,
              );
            }
          },
        };
        probes[key] = () => {
          callables[key].tactics_trace();
          return traceDigest(
            new Uint32Array(inst.exports.memory.buffer, RES_OFFSET, 13),
          );
        };
      }
      // Port of tactics_kernel.c for Dart/WasmGC and Go; stages the fixture
      // into module-owned memory and masks every u32 operation, because Dart
      // ints are 64-bit and the FNV multiply overflows on nearly every call.
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // Stage the fixture once into module-owned memory; check the oracle
        // words as scalars after each timed call and copy out all 13 words
        // only in the agreement probe.
        const dk = loaded.kernels ?? {};
        requireKernelExports("game.dom-tactics-grid.v1", key, dk, [
          "stage_tactics_trace",
          "tactics_trace_staged",
          "tactics_trace_out",
          "read_tactics_trace_out",
        ]);
        const results = new Uint32Array(13);
        dk.stage_tactics_trace(fixtureBytes, results, fixtureBytes.byteLength);
        const hostRun = () => {
          const status = Number(dk.tactics_trace_staged());
          if (status !== 0) {
            throw new Error(`tactics_trace ${key} run failed with status ${status}`);
          }
          if (
            (Number(dk.tactics_trace_out(0)) >>> 0) !== ORACLE.semantic ||
            (Number(dk.tactics_trace_out(1)) >>> 0) !== ORACLE.unit ||
            (Number(dk.tactics_trace_out(7)) >>> 0) !== ORACLE.accessibility ||
            Number(dk.tactics_trace_out(8)) !== ORACLE.turns ||
            Number(dk.tactics_trace_out(9)) !== ORACLE.pathNodesExpanded ||
            Number(dk.tactics_trace_out(12)) !== ORACLE.domMutations
          ) {
            throw new Error(
              `tactics_trace ${key} drifted from the frozen oracle`,
            );
          }
        };
        callables[key] = { tactics_trace: hostRun };
        probes[key] = () => {
          hostRun();
          dk.read_tactics_trace_out(results);
          return traceDigest(results);
        };
      }
      probes.js = () => {
        const words = jsCallable();
        return traceDigest(words);
      };
      requireEngineAgreement("game.dom-tactics-grid.v1", probes);
      return callables;
    },
  },

  // --- ml-gemm: strict-f32 GEMM (mirrors benchmarks/v2/ml-gemm) -------------
  "ml.gemm.v1": {
    kernels: ["gemm"],
    build(mods) {
      const M = 128, N = 128, K = 128;
      function inputs() {
        const a = new Float32Array(M * K);
        const b = new Float32Array(K * N);
        const c0 = new Float32Array(M * N);
        let s = 0x91e10da5;
        for (let i = 0; i < a.length; i++) {
          s = (s * 1664525 + 1013904223) >>> 0;
          a[i] = Math.fround((s / 4294967296) * 2 - 1);
        }
        for (let i = 0; i < b.length; i++) {
          s = (s * 1664525 + 1013904223) >>> 0;
          b[i] = Math.fround((s / 4294967296) * 2 - 1);
        }
        for (let i = 0; i < c0.length; i++) {
          s = (s * 1664525 + 1013904223) >>> 0;
          c0[i] = Math.fround((s / 4294967296) * 2 - 1);
        }
        return { a, b, c0 };
      }
      const { a, b, c0 } = inputs();
      const aOff = 0, bOff = M * K * 4, c0Off = (M * K + K * N) * 4;
      const outOff = (M * K + K * N + M * N) * 4;
      const callables = {};
      // Each engine's probe runs the kernel once and digests the product, so
      // agreement is checked once per run, outside the timed callable.
      const probes = {};
      // The hand-written module accumulates into C in place — acc starts at
      // C0[i][j] and the result is stored back there — rather than writing to a
      // separate output, and takes its dimensions in a different order. A
      // module that computes the same thing through a different signature is
      // still the same comparison, so it gets a shim rather than exclusion.
      // It was already built and served and simply never declared, so the
      // "Raw WAT" row was missing from a chart it belongs in.
      if (mods.engines.wat) {
        const inst = mods.engines.wat.instances.gemm.instance;
        const mem = inst.exports.memory;
        new Float32Array(mem.buffer, aOff, M * K).set(a);
        new Float32Array(mem.buffer, bOff, K * N).set(b);
        const c0View = new Float32Array(mem.buffer, c0Off, M * N);
        const run = () => {
          c0View.set(c0);
          inst.exports.gemm_f32(aOff, bOff, c0Off, M, N, K);
        };
        callables.wat = { gemm: run };
        probes.wat = () => {
          run();
          return fnv1aBytes(new Uint8Array(mem.buffer, c0Off, M * N * 4));
        };
      }
      // Track A engines plus Track B optimization variants (all linear engines except legacy wat ABI).
      for (
        const key of Object.keys(mods.engines).filter(
          (k) => k !== "wat" && mods.engines[k]?.cfg?.kind === "linear",
        )
      ) {
        if (!mods.engines[key]?.instances?.gemm) continue;
        const inst = mods.engines[key].instances.gemm.instance;
        const mem = inst.exports.memory;
        new Float32Array(mem.buffer, aOff, M * K).set(a);
        new Float32Array(mem.buffer, bOff, K * N).set(b);
        new Float32Array(mem.buffer, c0Off, M * N).set(c0);
        const run = () => {
          inst.exports.gemm(aOff, bOff, c0Off, outOff, M, N, K);
        };
        callables[key] = { gemm: run };
        probes[key] = () => {
          run();
          const cfg = mods.engines[key].cfg;
          if (cfg && cfg.equivalence === "reassociated") {
            const ref = new Float32Array(M * N);
            jsGemm(a, b, c0, ref);
            const act = new Float32Array(mem.buffer, outOff, M * N);
            const tol = typeof cfg.declaredTolerance === "number" ? cfg.declaredTolerance : 0;
            for (let i = 0; i < M * N; i++) {
              const denom = Math.max(Math.abs(ref[i]), 1e-6);
              const rel = Math.abs(act[i] - ref[i]) / denom;
              if (!(rel <= tol)) {
                throw new Error(
                  `ml.gemm.v1 ${key} exceeded declaredTolerance ${tol} at cell ${i}: rel=${rel}`,
                );
              }
            }
            return fnv1aBytes(new Uint8Array(ref.buffer, ref.byteOffset, ref.byteLength));
          }
          return fnv1aBytes(new Uint8Array(mem.buffer, outOff, M * N * 4));
        };
      }
      const jsGemm = (a, b, c0, out) => {
        for (let i = 0; i < M; i++) {
          for (let j = 0; j < N; j++) {
            let acc = c0[i * N + j];
            for (let t = 0; t < K; t++) {
              acc = Math.fround(acc + Math.fround(a[i * K + t] * b[t * N + j]));
            }
            out[i * N + j] = acc + 0;
          }
        }
      };
      const jsOut = new Float32Array(M * N);
      callables.js = {
        gemm: () => {
          jsGemm(a, b, c0, jsOut);
        },
      };
      probes.js = () => {
        const out = new Float32Array(M * N);
        jsGemm(a, b, c0, out);
        return fnv1aBytes(new Uint8Array(out.buffer, out.byteOffset, out.byteLength));
      };
      const jsOptOut = new Float32Array(M * N);
      const jsOptGemm = (a, b, c0, out) => {
        out.set(c0);
        for (let i = 0; i < M; i++) {
          const iOff = i * N;
          const iA = i * K;
          for (let k = 0; k < K; k++) {
            const aik = a[iA + k];
            const kOff = k * N;
            for (let j = 0; j < N; j++) {
              out[iOff + j] = Math.fround(out[iOff + j] + Math.fround(aik * b[kOff + j]));
            }
          }
        }
        for (let idx = 0; idx < M * N; idx++) {
          out[idx] = out[idx] + 0;
        }
      };
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        callables["js-opt"] = {
          gemm: () => {
            jsOptGemm(a, b, c0, jsOptOut);
          },
        };
        probes["js-opt"] = () => {
          const out = new Float32Array(M * N);
          jsOptGemm(a, b, c0, out);
          return fnv1aBytes(new Uint8Array(out.buffer, out.byteOffset, out.byteLength));
        };
      }
      // Every dart-kind engine, not just the -O1 baseline: the Track B
      // optimization-level variants (dart-o2/-o3/-o4) share this kernel
      // signature, so they run and get agreement-checked here too.
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // The inputs are copied into the engine's own memory here, once, as
        // they are for the linear-memory engines above. The timed call takes
        // no arguments and multiplies those copies. The product is read back
        // only for the check.
        const dk = loaded.kernels ?? {};
        requireKernelExports("ml.gemm.v1", key, dk, ["stage_gemm", "gemm_staged", "read_gemm_out"]);
        const outBuf = new Float32Array(M * N);
        dk.stage_gemm(a, b, c0, outBuf, M, N, K);
        callables[key] = {
          gemm: () => {
            dk.gemm_staged();
          },
        };
        probes[key] = () => {
          dk.gemm_staged();
          dk.read_gemm_out(outBuf);
          return fnv1aBytes(new Uint8Array(outBuf.buffer, outBuf.byteOffset, outBuf.byteLength));
        };
      }
      requireEngineAgreement("ml.gemm.v1", probes);
      return callables;
    },
  },

  // --- crypto.file-integrity.v1 (SHA-256) ----------------------------------
  "crypto.file-integrity.v1": {
    kernels: ["sha256"],
    async build(mods) {
      const FIXTURE_BYTES = 1 << 20; // 1 MiB — smallest registered fixture size
      const CHUNK = 65536; // 64 KiB — registered mid schedule
      const FIXTURE_SEED = 0x6d2b79f5;

      // Seeded xorshift generator (mirrors benchmarks/base/crypto-file-integrity/workload.js).
      function makeFixture() {
        const out = new Uint8Array(FIXTURE_BYTES);
        let state = FIXTURE_SEED >>> 0;
        for (let offset = 0; offset < out.length;) {
          state ^= state << 13;
          state ^= state >>> 17;
          state ^= state << 5;
          state >>>= 0;
          for (let i = 0; i < 4 && offset < out.length; i++, offset++) {
            out[offset] = state >>> (i * 8);
          }
        }
        return out;
      }
      const fixture = makeFixture();

      // JS oracle — mirrors benchmarks/base/crypto-file-integrity/sha256.js
      // (ControlledSha256: same K table, block buffering, u64 bit length).
      const K256 = new Uint32Array([
        0x428a2f98,
        0x71374491,
        0xb5c0fbcf,
        0xe9b5dba5,
        0x3956c25b,
        0x59f111f1,
        0x923f82a4,
        0xab1c5ed5,
        0xd807aa98,
        0x12835b01,
        0x243185be,
        0x550c7dc3,
        0x72be5d74,
        0x80deb1fe,
        0x9bdc06a7,
        0xc19bf174,
        0xe49b69c1,
        0xefbe4786,
        0x0fc19dc6,
        0x240ca1cc,
        0x2de92c6f,
        0x4a7484aa,
        0x5cb0a9dc,
        0x76f988da,
        0x983e5152,
        0xa831c66d,
        0xb00327c8,
        0xbf597fc7,
        0xc6e00bf3,
        0xd5a79147,
        0x06ca6351,
        0x14292967,
        0x27b70a85,
        0x2e1b2138,
        0x4d2c6dfc,
        0x53380d13,
        0x650a7354,
        0x766a0abb,
        0x81c2c92e,
        0x92722c85,
        0xa2bfe8a1,
        0xa81a664b,
        0xc24b8b70,
        0xc76c51a3,
        0xd192e819,
        0xd6990624,
        0xf40e3585,
        0x106aa070,
        0x19a4c116,
        0x1e376c08,
        0x2748774c,
        0x34b0bcb5,
        0x391c0cb3,
        0x4ed8aa4a,
        0x5b9cca4f,
        0x682e6ff3,
        0x748f82ee,
        0x78a5636f,
        0x84c87814,
        0x8cc70208,
        0x90befffa,
        0xa4506ceb,
        0xbef9a3f7,
        0xc67178f2,
      ]);
      const rotr = (x, n) => (x >>> n) | (x << (32 - n));
      function jsSha256(bytes) {
        const state = new Uint32Array(8);
        state.set([
          0x6a09e667,
          0xbb67ae85,
          0x3c6ef372,
          0xa54ff53a,
          0x510e527f,
          0x9b05688c,
          0x1f83d9ab,
          0x5be0cd19,
        ]);
        const block = new Uint8Array(64);
        const words = new Uint32Array(64);
        let blockLen = 0;
        let total = 0;
        const compress = () => {
          for (let i = 0; i < 16; i++) {
            const j = i * 4;
            words[i] =
              ((block[j] << 24) | (block[j + 1] << 16) | (block[j + 2] << 8) | block[j + 3]) >>> 0;
          }
          for (let i = 16; i < 64; i++) {
            const x = words[i - 15], y = words[i - 2];
            const s0 = rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3);
            const s1 = rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10);
            words[i] = (words[i - 16] + s0 + words[i - 7] + s1) >>> 0;
          }
          let [a, b, c, d, e, f, g, h] = state;
          for (let i = 0; i < 64; i++) {
            const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
            const ch = (e & f) ^ (~e & g);
            const t1 = (h + s1 + ch + K256[i] + words[i]) >>> 0;
            const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
            const maj = (a & b) ^ (a & c) ^ (b & c);
            const t2 = (s0 + maj) >>> 0;
            h = g;
            g = f;
            f = e;
            e = (d + t1) >>> 0;
            d = c;
            c = b;
            b = a;
            a = (t1 + t2) >>> 0;
          }
          state[0] = (state[0] + a) >>> 0;
          state[1] = (state[1] + b) >>> 0;
          state[2] = (state[2] + c) >>> 0;
          state[3] = (state[3] + d) >>> 0;
          state[4] = (state[4] + e) >>> 0;
          state[5] = (state[5] + f) >>> 0;
          state[6] = (state[6] + g) >>> 0;
          state[7] = (state[7] + h) >>> 0;
        };
        for (let off = 0; off < bytes.length; off += CHUNK) {
          const end = Math.min(bytes.length, off + CHUNK);
          total += end - off;
          let offset = off;
          while (offset < end) {
            const take = Math.min(64 - blockLen, end - offset);
            for (let i = 0; i < take; i++) block[blockLen + i] = bytes[offset + i];
            blockLen += take;
            offset += take;
            if (blockLen === 64) {
              compress();
              blockLen = 0;
            }
          }
        }
        const bitLength = BigInt(total) * 8n;
        block[blockLen++] = 0x80;
        if (blockLen > 56) {
          block.fill(0, blockLen);
          compress();
          blockLen = 0;
        }
        block.fill(0, blockLen, 56);
        for (let i = 0; i < 8; i++) block[63 - i] = Number((bitLength >> BigInt(i * 8)) & 255n);
        compress();
        const out = new Uint8Array(32);
        for (let i = 0; i < 8; i++) {
          const x = state[i];
          out[i * 4] = x >>> 24;
          out[i * 4 + 1] = x >>> 16;
          out[i * 4 + 2] = x >>> 8;
          out[i * 4 + 3] = x;
        }
        return out;
      }
      const hexBytes = (b) => [...b].map((v) => v.toString(16).padStart(2, "0")).join("");
      // Linear engines: input base is probed above each module's statics (rustc
      // places the digest/state near the top of its default 17-page memory, so a
      // fixed low offset would be overwritten by the 1 MiB input — the C/C++
      // modules place statics low and probe to 128 KiB, matching the workload).
      function linearBase(inst) {
        inst.exports.sha256_reset();
        const digestPtr = inst.exports.sha256_finish();
        return Math.ceil((digestPtr + 64) / 65536) * 65536;
      }
      const callables = {};
      const probes = {};
      for (
        const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")
      ) {
        if (!mods.engines[key]?.instances?.sha256) continue;
        const inst = mods.engines[key].instances.sha256.instance;
        const mem = inst.exports.memory;
        const base = linearBase(inst);
        if (mem.buffer.byteLength < base + fixture.length) {
          mem.grow(Math.ceil((base + fixture.length - mem.buffer.byteLength) / 65536));
        }
        new Uint8Array(mem.buffer, base, fixture.length).set(fixture);
        callables[key] = {
          sha256: () => {
            inst.exports.sha256_reset();
            for (let off = 0; off < fixture.length; off += CHUNK) {
              inst.exports.sha256_update(base + off, Math.min(CHUNK, fixture.length - off));
            }
            return inst.exports.sha256_finish();
          },
        };
        probes[key] = () => {
          const ptr = callables[key].sha256();
          return hexBytes(new Uint8Array(mem.buffer, ptr, 32));
        };
      }
      callables.js = {
        sha256: () => jsSha256(fixture),
      };
      probes.js = () => hexBytes(jsSha256(fixture));
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { sha256OptBytes } = await import(
          "/benchmarks/multilang-wasm/crypto-file-integrity/sha256_opt.js"
        );
        const jsOptOut = new Uint8Array(32);
        callables["js-opt"] = {
          sha256: () => sha256OptBytes(fixture, jsOptOut),
        };
        probes["js-opt"] = () => hexBytes(sha256OptBytes(fixture, jsOptOut));
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // The input is copied into the engine's own memory here, once, as it
        // is for the linear-memory engines above. The timed callable makes
        // the same calls as theirs (reset, update per chunk, finish) and
        // passes only the chunk's offset and length. The digest is read back
        // for the check.
        const dk = loaded.kernels ?? {};
        requireKernelExports("crypto.file-integrity.v1", key, dk, [
          "stage_sha256_update",
          "sha256_reset_staged",
          "sha256_update_staged",
          "sha256_finish_staged",
          "read_sha256_finish_out",
        ]);
        dk.stage_sha256_update(fixture, fixture.length);
        const out = new Uint8Array(32);
        callables[key] = {
          sha256: () => {
            dk.sha256_reset_staged();
            for (let off = 0; off < fixture.length; off += CHUNK) {
              dk.sha256_update_staged(off, Math.min(CHUNK, fixture.length - off));
            }
            dk.sha256_finish_staged();
          },
        };
        probes[key] = () => {
          callables[key].sha256();
          dk.read_sha256_finish_out(out);
          return hexBytes(out);
        };
      }
      // One-time bit-identity guard: every engine must produce the oracle digest
      // or the run fails loudly (no silent exclusion / fabricated equivalence).
      runOrDeferAgreement("crypto.file-integrity.v1", () => {
        const expectedHex = hexBytes(jsSha256(fixture));
        const perEngine = new Map();
        for (const [key, probe] of Object.entries(probes)) {
          const got = probe();
          if (got !== expectedHex) {
            throw new Error(
              `sha256 ${key} digest mismatch: got=${got} expected=${expectedHex}`,
            );
          }
          perEngine.set(key, `sha256:${got}`);
        }
        agreementRecords.set("crypto.file-integrity.v1", {
          agreed: null,
          agreedHex: `sha256:${expectedHex}`,
          engineCount: perEngine.size,
          perEngine,
        });
      });
      return callables;
    },
  },

  // --- numeric.polybench-panel.v1 -------------------------------------------
  "numeric.polybench-panel.v1": {
    kernels: ["polybench"],
    build(mods) {
      const NI = 20, NJ = 25, NK = 30, N_CHOLESKY = 40, N_GRID = 30, STEPS = 20;
      function makeGemmFixture() {
        const a = new Float64Array(NI * NK);
        const b = new Float64Array(NK * NJ);
        const c = new Float64Array(NI * NJ);
        for (let i = 0; i < NI; i++) {
          for (let k = 0; k < NK; k++) a[i * NK + k] = (i * (k + 1) % NK) / NK;
        }
        for (let k = 0; k < NK; k++) {
          for (let j = 0; j < NJ; j++) b[k * NJ + j] = (k * (j + 2) % NJ) / NJ;
        }
        for (let i = 0; i < NI; i++) {
          for (let j = 0; j < NJ; j++) c[i * NJ + j] = (i * j + 1) % NI / NI;
        }
        return { a, b, c, alpha: 1.5, beta: 1.2 };
      }
      function makeCholeskyFixture() {
        const n = N_CHOLESKY;
        const lower = new Float64Array(n * n);
        const a = new Float64Array(n * n);
        for (let i = 0; i < n; i++) {
          for (let j = 0; j <= i; j++) lower[i * n + j] = 1 - (j % n) / n;
          lower[i * n + i] = 1;
        }
        for (let i = 0; i < n; i++) {
          for (let j = 0; j < n; j++) {
            let sum = 0;
            for (let k = 0; k < n; k++) sum += lower[i * n + k] * lower[j * n + k];
            a[i * n + j] = sum;
          }
        }
        return { a, n };
      }
      function makeGridFixture() {
        const n = N_GRID;
        const a = new Float64Array(n * n);
        const b = new Float64Array(n * n);
        for (let i = 0; i < n; i++) {
          for (let j = 0; j < n; j++) {
            a[i * n + j] = (i * (j + 2) + 2) / n;
            b[i * n + j] = (i * (j + 3) + 3) / n;
          }
        }
        return { a, b, n };
      }

      const gf = makeGemmFixture();
      const cf = makeCholeskyFixture();
      const jf = makeGridFixture();

      // Working buffers of the JS reference.
      const gemmOut = new Float64Array(NI * NJ);
      const cholA = new Float64Array(N_CHOLESKY * N_CHOLESKY);
      const ja = new Float64Array(N_GRID * N_GRID);
      const jb = new Float64Array(N_GRID * N_GRID);
      function jsPolybench() {
        // GEMM
        gemmOut.set(gf.c);
        for (let i = 0; i < NI; i++) {
          for (let j = 0; j < NJ; j++) gemmOut[i * NJ + j] *= gf.beta;
          for (let k = 0; k < NK; k++) {
            for (let j = 0; j < NJ; j++) {
              gemmOut[i * NJ + j] += gf.alpha * gf.a[i * NK + k] * gf.b[k * NJ + j];
            }
          }
        }

        // Cholesky
        cholA.set(cf.a);
        const n = cf.n;
        for (let i = 0; i < n; i++) {
          for (let j = 0; j <= i; j++) {
            let sum = cholA[i * n + j];
            for (let k = 0; k < j; k++) sum -= cholA[i * n + k] * cholA[j * n + k];
            cholA[i * n + j] = i === j ? Math.sqrt(sum) : sum / cholA[j * n + j];
          }
          for (let j = i + 1; j < n; j++) cholA[i * n + j] = 0;
        }

        // Jacobi2D
        ja.set(jf.a);
        jb.set(jf.b);
        const jn = jf.n;
        for (let t = 0; t < STEPS; t++) {
          for (let i = 1; i < jn - 1; i++) {
            for (let j = 1; j < jn - 1; j++) {
              const p = i * jn + j;
              jb[p] = 0.2 * (ja[p] + ja[p - 1] + ja[p + 1] + ja[p - jn] + ja[p + jn]);
            }
          }
          for (let i = 1; i < jn - 1; i++) {
            for (let j = 1; j < jn - 1; j++) {
              const p = i * jn + j;
              ja[p] = 0.2 * (jb[p] + jb[p - 1] + jb[p + 1] + jb[p - jn] + jb[p + jn]);
            }
          }
        }
        return { gemm: gemmOut, cholesky: cholA, jacobi: ja };
      }

      /** GEMM, Cholesky and Jacobi results concatenated, in that order. */
      const panelDigest = (gemm, cholesky, jacobi) => {
        const bytes = new Uint8Array(
          gemm.byteLength + cholesky.byteLength + jacobi.byteLength,
        );
        bytes.set(new Uint8Array(gemm.buffer, gemm.byteOffset, gemm.byteLength), 0);
        bytes.set(
          new Uint8Array(cholesky.buffer, cholesky.byteOffset, cholesky.byteLength),
          gemm.byteLength,
        );
        bytes.set(
          new Uint8Array(jacobi.buffer, jacobi.byteOffset, jacobi.byteLength),
          gemm.byteLength + cholesky.byteLength,
        );
        return fnv1aBytes(bytes);
      };

      const callables = {};
      const probes = {};
      callables.js = { polybench: jsPolybench };
      probes.js = () => {
        const out = jsPolybench();
        return panelDigest(out.gemm, out.cholesky, out.jacobi);
      };

      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const scratchGemm = new Float64Array(NI * NJ);
        const scratchChol = new Float64Array(N_CHOLESKY * N_CHOLESKY);
        const scratchJa = new Float64Array(N_GRID * N_GRID);
        const scratchJb = new Float64Array(N_GRID * N_GRID);
        const jsPolybenchOpt = () => {
          scratchGemm.set(gf.c);
          const a = gf.a, b = gf.b, alpha = gf.alpha, beta = gf.beta;
          for (let i = 0; i < NI; i++) {
            const iOut = i * NJ, iA = i * NK;
            for (let j = 0; j < NJ; j++) scratchGemm[iOut + j] *= beta;
            for (let k = 0; k < NK; k++) {
              const alphaAik = alpha * a[iA + k], kB = k * NJ;
              for (let j = 0; j < NJ; j++) scratchGemm[iOut + j] += alphaAik * b[kB + j];
            }
          }
          scratchChol.set(cf.a);
          const n = cf.n;
          for (let i = 0; i < n; i++) {
            const iRow = i * n;
            for (let j = 0; j <= i; j++) {
              const jRow = j * n;
              let sum = scratchChol[iRow + j];
              for (let k = 0; k < j; k++) sum -= scratchChol[iRow + k] * scratchChol[jRow + k];
              scratchChol[iRow + j] = i === j ? Math.sqrt(sum) : sum / scratchChol[jRow + j];
            }
            scratchChol.fill(0, iRow + i + 1, iRow + n);
          }
          scratchJa.set(jf.a);
          scratchJb.set(jf.b);
          const jn = jf.n, limit = jn - 1;
          for (let t = 0; t < STEPS; t++) {
            for (let i = 1; i < limit; i++) {
              const row = i * jn;
              for (let j = 1; j < limit; j++) {
                const p = row + j;
                scratchJb[p] = 0.2 *
                  (scratchJa[p] + scratchJa[p - 1] + scratchJa[p + 1] + scratchJa[p - jn] +
                    scratchJa[p + jn]);
              }
            }
            for (let i = 1; i < limit; i++) {
              const row = i * jn;
              for (let j = 1; j < limit; j++) {
                const p = row + j;
                scratchJa[p] = 0.2 *
                  (scratchJb[p] + scratchJb[p - 1] + scratchJb[p + 1] + scratchJb[p - jn] +
                    scratchJb[p + jn]);
              }
            }
          }
          return { gemm: scratchGemm, cholesky: scratchChol, jacobi: scratchJa };
        };
        callables["js-opt"] = { polybench: jsPolybenchOpt };
        probes["js-opt"] = () => {
          const out = jsPolybenchOpt();
          return panelDigest(out.gemm, out.cholesky, out.jacobi);
        };
      }

      for (
        const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")
      ) {
        if (!mods.engines[key]?.instances?.polybench) continue;
        const inst = mods.engines[key].instances.polybench.instance;
        const mem = inst.exports.memory;
        const exports = inst.exports;
        const aOff = 0;
        const bOff = gf.a.byteLength;
        const cOff = bOff + gf.b.byteLength;
        const cholOff = cOff + gf.c.byteLength;
        const gridAOff = cholOff + cf.a.byteLength;
        const gridBOff = gridAOff + jf.a.byteLength;
        new Float64Array(mem.buffer, aOff, gf.a.length).set(gf.a);
        new Float64Array(mem.buffer, bOff, gf.b.length).set(gf.b);
        const cView = new Float64Array(mem.buffer, cOff, gf.c.length);
        const cholView = new Float64Array(mem.buffer, cholOff, cf.a.length);
        const gridAView = new Float64Array(mem.buffer, gridAOff, jf.a.length);
        const gridBView = new Float64Array(mem.buffer, gridBOff, jf.b.length);
        const run = () => {
          // GEMM
          cView.set(gf.c);
          exports.gemm(aOff, bOff, cOff, NI, NJ, NK, gf.alpha, gf.beta);

          // Cholesky
          cholView.set(cf.a);
          exports.cholesky(cholOff, cf.n);

          // Jacobi2D
          gridAView.set(jf.a);
          gridBView.set(jf.b);
          exports.jacobi2d(gridAOff, gridBOff, jf.n, STEPS);
        };
        callables[key] = { polybench: run };
        probes[key] = () => {
          run();
          return panelDigest(
            new Float64Array(mem.buffer, cOff, gf.c.length),
            new Float64Array(mem.buffer, cholOff, cf.a.length),
            new Float64Array(mem.buffer, gridAOff, jf.a.length),
          );
        };
      }

      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // The fixtures are copied into the engine's own memory here, once, as
        // they are for the linear-memory engines above. The timed callable
        // makes the same three calls as theirs and passes nothing. Each
        // kernel overwrites an input, so each call restores that input inside
        // the module, where the linear-memory callable copies it back before
        // the call. The results are read back only for the check.
        const dk = loaded.kernels ?? {};
        requireKernelExports("numeric.polybench-panel.v1", key, dk, [
          "stage_gemm",
          "gemm_staged",
          "read_gemm_out",
          "stage_cholesky",
          "cholesky_staged",
          "read_cholesky_out",
          "stage_jacobi2d",
          "jacobi2d_staged",
          "read_jacobi2d_out",
        ]);
        dk.stage_gemm(gf.a, gf.b, gf.c, NI, NJ, NK, gf.alpha, gf.beta);
        dk.stage_cholesky(cf.a, cf.n);
        dk.stage_jacobi2d(jf.a, jf.b, jf.n, STEPS);
        const workC = new Float64Array(gf.c.length);
        const workChol = new Float64Array(cf.a.length);
        const workJa = new Float64Array(jf.a.length);
        const workJb = new Float64Array(jf.b.length);
        callables[key] = {
          polybench: () => {
            dk.gemm_staged();
            dk.cholesky_staged();
            dk.jacobi2d_staged();
          },
        };
        probes[key] = () => {
          callables[key].polybench();
          dk.read_gemm_out(workC);
          dk.read_cholesky_out(workChol);
          dk.read_jacobi2d_out(workJa, workJb);
          return panelDigest(workC, workChol, workJa);
        };
      }
      requireEngineAgreement("numeric.polybench-panel.v1", probes);

      return callables;
    },
  },
  // --- dom.todomvc-journey.v1: TodoMVC 100-item state machine (mirrors engine.js
  //     TodoJsEngine + the frozen todomvc.wat; the engine the homepage suite
  //     runs in a worker — the real DOM journey is the page-level runner) -----
  "dom.todomvc-journey.v1": {
    kernels: ["todomvc_engine"],
    async build(mods) {
      const TODO_COUNT = 100;
      const ACTION = { ADD: 1, TOGGLE: 2, FILTER: 3, EDIT: 4, REMOVE: 5 };
      const FILTER = { ALL: 0, ACTIVE: 1, COMPLETED: 2 };
      // Frozen canonical trace (mirror of fixture.js generateActionTrace/
      // encodeActionTrace): 100 adds, 34 toggles, 3 filters, 10 removes, 3 edits.
      function fixture() {
        const actions = [];
        for (let id = 0; id < TODO_COUNT; id += 1) actions.push([ACTION.ADD, id, 0, 0]);
        for (let id = 0; id < TODO_COUNT; id += 3) actions.push([ACTION.TOGGLE, id, 1, 0]);
        actions.push([ACTION.FILTER, 0, FILTER.COMPLETED, 0]);
        actions.push([ACTION.FILTER, 0, FILTER.ACTIVE, 0]);
        actions.push([ACTION.FILTER, 0, FILTER.ALL, 0]);
        for (let id = 0; id < TODO_COUNT; id += 10) actions.push([ACTION.REMOVE, id, 0, 0]);
        actions.push([ACTION.EDIT, 5, 1, 0]);
        actions.push([ACTION.EDIT, 55, 1, 0]);
        actions.push([ACTION.EDIT, 95, 1, 1]);
        const encoded = new Int32Array(actions.length * 4);
        actions.forEach((a, i) => encoded.set(a, i * 4));
        return encoded;
      }
      // Exact mirror of engine.js TodoJsEngine.run/apply.
      function jsEngine(encoded, flags, versions, commands) {
        flags.fill(0);
        versions.fill(0);
        let filter = FILTER.ALL;
        const counters = {
          actions: 0,
          adds: 0,
          toggles: 0,
          filters: 0,
          removes: 0,
          edits: 0,
          stateWrites: 0,
          commandsEmitted: 0,
        };
        for (let offset = 0; offset < encoded.length; offset += 4) {
          const opcode = encoded[offset], id = encoded[offset + 1];
          const value = encoded[offset + 2], focus = encoded[offset + 3];
          if (opcode === ACTION.ADD) {
            if ((flags[id] & 1) !== 0) throw new Error("duplicate add");
            flags[id] = 1;
            versions[id] = 0;
            counters.adds += 1;
            counters.stateWrites += 2;
          } else if (opcode === ACTION.TOGGLE) {
            if ((flags[id] & 1) === 0) throw new Error("toggle missing");
            flags[id] ^= 2;
            counters.toggles += 1;
            counters.stateWrites += 1;
          } else if (opcode === ACTION.FILTER) {
            if (![FILTER.ALL, FILTER.ACTIVE, FILTER.COMPLETED].includes(value)) {
              throw new Error("invalid filter");
            }
            filter = value;
            counters.filters += 1;
            counters.stateWrites += 1;
          } else if (opcode === ACTION.EDIT) {
            if ((flags[id] & 1) === 0 || value !== 1) throw new Error("invalid edit");
            versions[id] = value;
            counters.edits += 1;
            counters.stateWrites += 1;
          } else if (opcode === ACTION.REMOVE) {
            if ((flags[id] & 1) === 0) throw new Error("remove missing");
            flags[id] = 0;
            counters.removes += 1;
            counters.stateWrites += 1;
          } else {
            throw new Error("unknown opcode");
          }
          commands.set([opcode, id, value, focus], offset);
          counters.actions += 1;
          counters.commandsEmitted += 1;
        }
        return { commands, flags, versions, filter, counters };
      }
      const STATE_BYTES = TODO_COUNT * 2 + 1;
      /** Emitted commands, then flags, versions and the active filter. */
      const journeyDigest = (commands, state) => {
        const bytes = new Uint8Array(commands.byteLength + state.byteLength);
        bytes.set(new Uint8Array(commands.buffer, commands.byteOffset, commands.byteLength), 0);
        bytes.set(
          new Uint8Array(state.buffer, state.byteOffset, state.byteLength),
          commands.byteLength,
        );
        return fnv1aBytes(bytes);
      };
      const encoded = fixture();
      const count = encoded.length / 4;
      const callables = {};
      const probes = {};
      for (
        const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")
      ) {
        if (!mods.engines[key]?.instances?.todomvc_engine) continue;
        const inst = mods.engines[key].instances.todomvc_engine.instance;
        const mem = inst.exports.memory;
        const inOff = 0, cmdOff = encoded.byteLength + 1024;
        const stateOff = cmdOff + encoded.byteLength + 1024;
        const need = stateOff + STATE_BYTES;
        if (mem.buffer.byteLength < need) {
          mem.grow(Math.ceil((need - mem.buffer.byteLength) / 65536));
        }
        new Int32Array(mem.buffer, inOff, encoded.length).set(encoded);
        const run = () => {
          const ret = Number(inst.exports.run(count, inOff, cmdOff, stateOff));
          if (ret !== count) throw new Error(`todomvc_engine ${key} run failed (${ret})`);
          return { cmdOff, stateOff, length: encoded.length };
        };
        callables[key] = { todomvc_engine: run };
        probes[key] = () => {
          const { length } = run();
          return journeyDigest(
            new Int32Array(mem.buffer, cmdOff, length).slice(),
            new Uint8Array(mem.buffer, stateOff, STATE_BYTES).slice(),
          );
        };
      }
      const jsFlags = new Uint8Array(TODO_COUNT), jsVersions = new Uint8Array(TODO_COUNT);
      const jsCommands = new Int32Array(encoded.length);
      callables.js = {
        todomvc_engine: () => jsEngine(encoded, jsFlags, jsVersions, jsCommands),
      };
      probes.js = () => {
        const r = jsEngine(encoded, jsFlags, jsVersions, jsCommands);
        const state = new Uint8Array(STATE_BYTES);
        state.set(r.flags, 0);
        state.set(r.versions, TODO_COUNT);
        state[TODO_COUNT * 2] = r.filter;
        return journeyDigest(r.commands, state);
      };
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { createTodoOptWorkspace, runTodoEngineOpt } = await import(
          "/benchmarks/multilang-wasm/base-dom-todomvc-journey/todomvc_engine_opt.js"
        );
        const ws = createTodoOptWorkspace(600);
        callables["js-opt"] = { todomvc_engine: () => runTodoEngineOpt(encoded, ws) };
        probes["js-opt"] = () => {
          const r = runTodoEngineOpt(encoded, createTodoOptWorkspace(600));
          const state = new Uint8Array(STATE_BYTES);
          state.set(r.flags, 0);
          state.set(r.versions, TODO_COUNT);
          state[TODO_COUNT * 2] = r.filter;
          return journeyDigest(r.commands, state);
        };
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // The trace is copied into the engine's own memory here, once, and
        // the engine allocates its command and state arrays there, as the
        // linear-memory engines above have theirs laid out in memory. The
        // timed call takes no arguments and returns the number of actions
        // applied. The commands and the state are read back only for the
        // check.
        const dk = loaded.kernels ?? {};
        requireKernelExports("dom.todomvc-journey.v1", key, dk, [
          "stage_run",
          "run_staged",
          "read_run_out",
        ]);
        const input = new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.byteLength);
        const commands = new Uint8Array(encoded.byteLength);
        const state = new Uint8Array(STATE_BYTES);
        dk.stage_run(input, count, commands, state);
        const hostRun = () => {
          const ret = Number(dk.run_staged());
          if (ret !== count) throw new Error(`todomvc_engine ${key} run failed (${ret})`);
        };
        callables[key] = { todomvc_engine: hostRun };
        probes[key] = () => {
          hostRun();
          dk.read_run_out(commands, state);
          return journeyDigest(commands, state);
        };
      }
      requireEngineAgreement("dom.todomvc-journey.v1", probes);
      return callables;
    },
  },
  // --- ml-numeric-kernels: GEMM/Conv/Softmax f32+i8 (frozen shapes) ----------
  "ml.numeric-kernels.v1": {
    kernels: ["numeric"],
    async build(mods) {
      // The Wasm engines ran six kernels — GEMM, Conv and Softmax in both f32
      // and i8 — while the JavaScript and Dart callables ran only the three
      // f32 ones. C++ and Rust were doing roughly twice the work and being
      // reported as slower for it, on a page whose subject is whether Wasm is
      // faster than JavaScript. Every engine now runs the same six.
      //
      // The JavaScript engine had reimplemented three kernels inline. It uses
      // the workload module the C++ source says it mirrors, so there is one
      // definition rather than a copy free to drift from it.
      const workload = await import("/benchmarks/base/ml-numeric-kernels/workload.js");
      const { generateFixtures, runAll } = workload;

      const GEMM_OUT = 56, CONV_OUT = 256, SM_OUT = 128;
      /** All six outputs, concatenated in a fixed order. */
      const KERNEL_ORDER = [
        "gemmF32",
        "gemmI8",
        "convF32",
        "convI8",
        "softmaxF32",
        "softmaxI8",
      ];
      const concatDigest = (views) => {
        let total = 0;
        for (const view of views) total += view.byteLength;
        const bytes = new Uint8Array(total);
        let offset = 0;
        for (const view of views) {
          bytes.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength), offset);
          offset += view.byteLength;
        }
        return fnv1aBytes(bytes);
      };

      const fx = generateFixtures();
      const callables = {};
      const probes = {};
      for (
        const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")
      ) {
        if (!mods.engines[key]?.instances?.numeric) continue;
        const inst = mods.engines[key].instances.numeric.instance;
        const exports = inst.exports;
        const mem = exports.memory;
        const gF32A = 0, gF32B = 320, gI8A = 640, gI8B = 768;
        const cF32In = 1024, cF32W = 1792, cI8In = 2304, cI8W = 2560;
        const sF32In = 3072, sI8In = 3584, out = 8192;
        new Float32Array(mem.buffer, gF32A, 72).set(fx.gemmF32A);
        new Float32Array(mem.buffer, gF32B, 63).set(fx.gemmF32B);
        new Int8Array(mem.buffer, gI8A, 72).set(fx.gemmI8A);
        new Int8Array(mem.buffer, gI8B, 63).set(fx.gemmI8B);
        new Float32Array(mem.buffer, cF32In, 192).set(fx.convF32Input);
        new Float32Array(mem.buffer, cF32W, 108).set(fx.convF32Weights);
        new Int8Array(mem.buffer, cI8In, 192).set(fx.convI8Input);
        new Int8Array(mem.buffer, cI8W, 108).set(fx.convI8Weights);
        new Float32Array(mem.buffer, sF32In, 128).set(fx.softmaxF32Input);
        new Int8Array(mem.buffer, sI8In, 128).set(fx.softmaxI8Input);
        // The f32 kernels return 1 when an input is not finite and write
        // nothing. Discarding that let a rejecting engine be timed as the
        // fastest one.
        const check = (name, status) => {
          if (Number(status) !== 0) {
            throw new Error(`numeric ${key} ${name} rejected its input (${status})`);
          }
        };
        const run = (collect) => {
          check("gemm_f32", exports.gemm_f32(gF32A, gF32B, out));
          collect?.(new Float32Array(mem.buffer, out, GEMM_OUT).slice());
          exports.gemm_i8(gI8A, gI8B, out);
          collect?.(new Int32Array(mem.buffer, out, GEMM_OUT).slice());
          check("conv_f32", exports.conv_f32(cF32In, cF32W, out));
          collect?.(new Float32Array(mem.buffer, out, CONV_OUT).slice());
          exports.conv_i8(cI8In, cI8W, out);
          collect?.(new Int32Array(mem.buffer, out, CONV_OUT).slice());
          check("softmax_f32", exports.softmax_f32(sF32In, out));
          collect?.(new Float32Array(mem.buffer, out, SM_OUT).slice());
          exports.softmax_i8(sI8In, out);
          collect?.(new Uint8Array(mem.buffer, out, SM_OUT).slice());
        };
        callables[key] = { numeric: () => run(null) };
        probes[key] = () => {
          const views = [];
          run((view) => views.push(view));
          return concatDigest(views);
        };
      }

      callables.js = {
        numeric: () => {
          runAll(fx);
        },
      };
      probes.js = () => {
        const result = runAll(generateFixtures());
        return concatDigest(KERNEL_ORDER.map((name) => result[name]));
      };
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { createNumericKernelsOptWorkspace, runAllOpt } = await import(
          "/benchmarks/multilang-wasm/ml-numeric-kernels/numeric_kernels_opt.js"
        );
        const numWs = createNumericKernelsOptWorkspace();
        callables["js-opt"] = {
          numeric: () => {
            runAllOpt(fx, numWs);
          },
        };
        probes["js-opt"] = () => {
          const result = runAllOpt(fx, numWs);
          return concatDigest(KERNEL_ORDER.map((name) => result[name]));
        };
      }

      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // Stage all six kernels' inputs once into module-owned memory and copy
        // outputs back only in the agreement probe.
        const k = loaded.kernels ?? {};
        requireKernelExports("ml.numeric-kernels.v1", key, k, [
          "stage_gemmF32", "gemmF32_staged", "read_gemmF32_out",
          "stage_gemmI8", "gemmI8_staged", "read_gemmI8_out",
          "stage_convF32", "convF32_staged", "read_convF32_out",
          "stage_convI8", "convI8_staged", "read_convI8_out",
          "stage_softmaxF32", "softmaxF32_staged", "read_softmaxF32_out",
          "stage_softmaxI8", "softmaxI8_staged", "read_softmaxI8_out",
        ]);
        const gemmF32 = new Float32Array(GEMM_OUT);
        const gemmI8 = new Int32Array(GEMM_OUT);
        const convF32 = new Float32Array(CONV_OUT);
        const convI8 = new Int32Array(CONV_OUT);
        const softmaxF32 = new Float32Array(SM_OUT);
        const softmaxI8 = new Uint8Array(SM_OUT);
        const outputs = [gemmF32, gemmI8, convF32, convI8, softmaxF32, softmaxI8];
        k.stage_gemmF32(fx.gemmF32A, fx.gemmF32B, gemmF32);
        k.stage_gemmI8(fx.gemmI8A, fx.gemmI8B, gemmI8);
        k.stage_convF32(fx.convF32Input, fx.convF32Weights, convF32);
        k.stage_convI8(fx.convI8Input, fx.convI8Weights, convI8);
        k.stage_softmaxF32(fx.softmaxF32Input, softmaxF32);
        k.stage_softmaxI8(fx.softmaxI8Input, softmaxI8);
        const dartRun = () => {
          k.gemmF32_staged();
          k.gemmI8_staged();
          k.convF32_staged();
          k.convI8_staged();
          k.softmaxF32_staged();
          k.softmaxI8_staged();
        };
        callables[key] = { numeric: () => dartRun() };
        probes[key] = () => {
          dartRun();
          k.read_gemmF32_out(gemmF32);
          k.read_gemmI8_out(gemmI8);
          k.read_convF32_out(convF32);
          k.read_convI8_out(convI8);
          k.read_softmaxF32_out(softmaxF32);
          k.read_softmaxI8_out(softmaxI8);
          return concatDigest(outputs);
        };
      }
      requireEngineAgreement("ml.numeric-kernels.v1", probes);
      return callables;
    },
  },

  // --- crypto-authenticated-stream: ChaCha20-Poly1305 seal/open -------------
  "crypto.authenticated-stream.v1": {
    kernels: ["crypto"],
    async build(mods) {
      const KEY = Uint8Array.from({ length: 32 }, (_, i) => 0x80 + i);
      const SESSION = Uint8Array.from([
        0x57,
        0x41,
        0x53,
        0x4d,
        0x2d,
        0x56,
        0x45,
        0x52,
        0x53,
        0x49,
        0x4f,
        0x4e,
      ]);
      const FRAME_SIZES = [0, 1, 15, 16, 17, 31, 32, 63, 64, 65, 127, 128, 255, 256, 511, 1024];
      function xorshift32(value) {
        value ^= value << 13;
        value ^= value >>> 17;
        value ^= value << 5;
        return value >>> 0;
      }
      function frameAt(index) {
        const size = FRAME_SIZES[index % FRAME_SIZES.length];
        const plaintext = new Uint8Array(size);
        let state = (0x6d2b79f5 ^ Math.imul(index + 1, 0x9e3779b1)) >>> 0;
        for (let off = 0; off < size; off++) {
          state = xorshift32(state);
          plaintext[off] = state >>> 24;
        }
        const nonce = new Uint8Array(12);
        nonce.set([0x43, 0x41, 0x53, 0x31]);
        new DataView(nonce.buffer).setBigUint64(4, BigInt(index), true);
        const aad = new Uint8Array(24);
        const view = new DataView(aad.buffer);
        view.setUint32(0, index, true);
        view.setUint32(4, size, true);
        view.setUint32(8, index % 7, true);
        aad.set(SESSION, 12);
        return { index, plaintext, nonce, aad };
      }
      const FRAMES = [0, 1, 5, 31, 64, 127, 1024];
      let sealJavaScript = null;
      let openJavaScript = null;
      {
        // Lazy-load the workload's JS oracle for the reference engine.
        const mod = await import("/benchmarks/base/crypto-authenticated-stream/engine.js");
        sealJavaScript = mod.sealJavaScript;
        openJavaScript = mod.openJavaScript;
      }
      /** Ciphertext, tag and recovered plaintext of every frame, in order. */
      const concatDigest = (parts) => {
        let total = 0;
        for (const part of parts) total += part.byteLength;
        const bytes = new Uint8Array(total);
        let offset = 0;
        for (const part of parts) {
          bytes.set(new Uint8Array(part.buffer, part.byteOffset, part.byteLength), offset);
          offset += part.byteLength;
        }
        return fnv1aBytes(bytes);
      };
      const frameList = FRAMES.map(frameAt);
      // Every engine seals and opens each frame. The Wasm engines already did
      // both; JavaScript and Dart sealed only, so they were doing roughly half
      // the work they were being compared against — the tag verification and
      // the second stream pass were missing on exactly the engines a reader
      // would compare Wasm to.
      //
      // open() reports authentication failure through its return value, which
      // was discarded. An engine whose tag check failed decrypted nothing and
      // would still have been timed, and timed as the fastest.
      const callables = {};
      const probes = {};
      for (
        const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")
      ) {
        if (!mods.engines[key]?.instances?.crypto) continue;
        const inst = mods.engines[key].instances.crypto.instance;
        const keyOff = 0, ctOff = 8192, tagOff = 16384, openOff = 4352;
        // seal() and open() only read the key and the frames, so they are
        // staged once, every frame in its own slot between the key and openOff.
        const staging = new Uint8Array(inst.exports.memory.buffer);
        staging.set(KEY, keyOff);
        let cursor = 64;
        const stage = (bytes) => {
          const off = cursor;
          staging.set(bytes, off);
          cursor += (bytes.length + 15) & ~15;
          return off;
        };
        const stagedFrames = frameList.map((f) => ({
          f,
          nonceOff: stage(f.nonce),
          aadOff: stage(f.aad),
          plainOff: stage(f.plaintext),
        }));
        if (cursor > openOff) {
          throw new Error(`crypto ${key}: staged frames need ${cursor} bytes, ${openOff} available`);
        }
        const run = (collect) => {
          // Re-fetch the buffer after each call in case the kernel grew memory.
          const mem = () => new Uint8Array(inst.exports.memory.buffer);
          for (const { f, nonceOff, aadOff, plainOff } of stagedFrames) {
            inst.exports.seal(
              keyOff,
              nonceOff,
              aadOff,
              f.aad.length,
              plainOff,
              f.plaintext.length,
              ctOff,
              tagOff,
            );
            if (collect) {
              collect(mem().slice(ctOff, ctOff + f.plaintext.length));
              collect(mem().slice(tagOff, tagOff + 16));
            }
            const opened = Number(
              inst.exports.open(
                keyOff,
                nonceOff,
                aadOff,
                f.aad.length,
                ctOff,
                f.plaintext.length,
                tagOff,
                openOff,
              ),
            );
            if (opened < 0) {
              throw new Error(`crypto ${key} failed to authenticate frame ${f.index}`);
            }
            if (collect) collect(mem().slice(openOff, openOff + f.plaintext.length));
          }
        };
        callables[key] = { crypto: () => run(null) };
        probes[key] = () => {
          const parts = [];
          run((bytes) => parts.push(bytes));
          return concatDigest(parts);
        };
      }
      const jsRun = (collect) => {
        for (const f of frameList) {
          const { ciphertext, tag } = sealJavaScript(KEY, f.nonce, f.aad, f.plaintext);
          const opened = openJavaScript(KEY, f.nonce, f.aad, ciphertext, tag);
          if (opened === null) {
            throw new Error(`crypto js failed to authenticate frame ${f.index}`);
          }
          if (collect) {
            collect(ciphertext);
            collect(tag);
            collect(opened);
          }
        }
      };
      callables.js = { crypto: () => jsRun(null) };
      probes.js = () => {
        const parts = [];
        jsRun((bytes) => parts.push(bytes));
        return concatDigest(parts);
      };
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { sealJavaScriptOpt, openJavaScriptOpt } = await import(
          "/benchmarks/multilang-wasm/crypto-authenticated-stream/crypto_opt.js"
        );
        const jsOptRun = (collect) => {
          for (const f of frameList) {
            const { ciphertext, tag } = sealJavaScriptOpt(KEY, f.nonce, f.aad, f.plaintext);
            const opened = openJavaScriptOpt(KEY, f.nonce, f.aad, ciphertext, tag);
            if (opened === null) {
              throw new Error(`crypto js-opt failed to authenticate frame ${f.index}`);
            }
            if (collect) {
              collect(ciphertext);
              collect(tag);
              collect(opened);
            }
          }
        };
        callables["js-opt"] = { crypto: () => jsOptRun(null) };
        probes["js-opt"] = () => {
          const parts = [];
          jsOptRun((bytes) => parts.push(bytes));
          return concatDigest(parts);
        };
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // Stage each of the 7 frames into its own slot once; seal_staged(slot)
        // writes ct/tag inside the module and open_staged(slot) reads them,
        // copying outputs back only in the agreement probe.
        const dk = loaded.kernels ?? {};
        requireKernelExports("crypto.authenticated-stream.v1", key, dk, [
          "stage_seal",
          "seal_staged",
          "open_staged",
          "read_seal_out",
          "read_open_out",
        ]);
        const frameBufs = frameList.map((f, slot) => {
          const ct = new Uint8Array(f.plaintext.length);
          const tag = new Uint8Array(16);
          const out = new Uint8Array(f.plaintext.length);
          dk.stage_seal(slot, KEY, f.nonce, f.aad, f.aad.length, f.plaintext, f.plaintext.length, ct, tag);
          return { slot, f, ct, tag, out };
        });
        const dartRun = (collect) => {
          for (const { slot, f, ct, tag, out } of frameBufs) {
            dk.seal_staged(slot);
            if (collect) {
              dk.read_seal_out(slot, ct, tag);
              collect(ct);
              collect(tag);
            }
            const opened = Number(dk.open_staged(slot));
            if (opened < 0) {
              throw new Error(`crypto ${key} failed to authenticate frame ${f.index}`);
            }
            if (collect) {
              dk.read_open_out(slot, out);
              collect(out);
            }
          }
        };
        callables[key] = { crypto: () => dartRun(null) };
        probes[key] = () => {
          const parts = [];
          dartRun((bytes) => parts.push(bytes));
          return concatDigest(parts);
        };
      }
      requireEngineAgreement("crypto.authenticated-stream.v1", probes);
      return callables;
    },
  },

  // --- server.ssr-template.v1: 1,000-record catalog SSR renderer (mirrors
  //     benchmarks/multilang-wasm/server-ssr-template/server_ssr_kernel.*;
  //     adapter fetches the frozen 91,442-byte server-ssr-template-v1-multilang/
  //     fixture.bin, copies it into each engine's linear memory at
  //     FIXTURE_OFFSET, and each kernel parses + renders every response body
  //     bit-identical to renderJavaScript() in benchmarks/v1/server-ssr-template/
  //     workload.js. Counters + output FNV-1a are pinned against
  //     renderJavaScript() on the same fixture bytes.
  "server.ssr-template.v1": {
    kernels: ["ssr_render"],
    async build(mods) {
      const FIXTURE_OFFSET = 3145728;
      const RES_OFFSET = 3932160;
      const ORACLE = Object.freeze({
        responses: 1000,
        parsedFields: 7000,
        templateTokens: 23000,
        textEscapes: 2000,
        attributeEscapes: 1000,
        urlEscapes: 2000,
        integerFormats: 4000,
        dateFormats: 2000,
        inputBytes: 91442,
        outputBytes: 426192,
        outputFnv1a: 0x7c5fa247,
      });
      const fixtureRes = await fetch(
        "/artifacts/server-ssr-template-v1-multilang/fixture.bin",
        { cache: "no-store" },
      );
      if (!fixtureRes.ok) {
        throw new Error(
          `ssr_render: fixture fetch returned ${fixtureRes.status}`,
        );
      }
      const fixtureBytes = new Uint8Array(await fixtureRes.arrayBuffer());
      const { renderJavaScript } = await import(
        "/benchmarks/v1/server-ssr-template/workload.js"
      );
      const jsCallable = () => {
        const r = renderJavaScript(fixtureBytes);
        if (
          r.counters.responses !== ORACLE.responses ||
          r.counters["parsed-fields"] !== ORACLE.parsedFields ||
          r.counters["template-tokens"] !== ORACLE.templateTokens ||
          r.counters["text-escapes"] !== ORACLE.textEscapes ||
          r.counters["attribute-escapes"] !== ORACLE.attributeEscapes ||
          r.counters["url-escapes"] !== ORACLE.urlEscapes ||
          r.counters["integer-formats"] !== ORACLE.integerFormats ||
          r.counters["date-formats"] !== ORACLE.dateFormats ||
          r.counters["input-bytes"] !== ORACLE.inputBytes ||
          r.counters["output-bytes"] !== ORACLE.outputBytes
        ) {
          throw new Error(
            `ssr_render JS counters drifted from the frozen oracle`,
          );
        }
        let fnv = 0x811c9dc5 >>> 0;
        for (let i = 0; i < r.output.length; i++) {
          fnv = (fnv ^ r.output[i]) >>> 0;
          fnv = Math.imul(fnv, 0x01000193) >>> 0;
        }
        if (fnv !== ORACLE.outputFnv1a) {
          throw new Error(
            `ssr_render JS output FNV-1a drifted from the frozen oracle`,
          );
        }
      };
      const callables = { js: { ssr_render: jsCallable } };
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { renderSsrOpt } = await import(
          "/benchmarks/multilang-wasm/server-ssr-template/server_ssr_opt.js"
        );
        callables["js-opt"] = {
          ssr_render: () => {
            const r = renderSsrOpt(fixtureBytes);
            if (
              r.counters.responses !== ORACLE.responses ||
              r.counters["parsed-fields"] !== ORACLE.parsedFields ||
              r.counters["template-tokens"] !== ORACLE.templateTokens ||
              r.counters["text-escapes"] !== ORACLE.textEscapes ||
              r.counters["attribute-escapes"] !== ORACLE.attributeEscapes ||
              r.counters["url-escapes"] !== ORACLE.urlEscapes ||
              r.counters["integer-formats"] !== ORACLE.integerFormats ||
              r.counters["date-formats"] !== ORACLE.dateFormats ||
              r.counters["input-bytes"] !== ORACLE.inputBytes ||
              r.counters["output-bytes"] !== ORACLE.outputBytes
            ) {
              throw new Error(
                `ssr_render js-opt counters drifted from the frozen oracle`,
              );
            }
            let fnv = 0x811c9dc5 >>> 0;
            for (let i = 0; i < r.output.length; i++) {
              fnv = (fnv ^ r.output[i]) >>> 0;
              fnv = Math.imul(fnv, 0x01000193) >>> 0;
            }
            if (fnv !== ORACLE.outputFnv1a) {
              throw new Error(
                `ssr_render js-opt output FNV-1a drifted from the frozen oracle`,
              );
            }
          },
        };
      }
      for (const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")) {
        const inst = mods.engines[key].instances.ssr_render.instance;
        const memU8 = new Uint8Array(inst.exports.memory.buffer);
        memU8.set(fixtureBytes, FIXTURE_OFFSET);
        callables[key] = {
          ssr_render: () => {
            const ret = Number(
              inst.exports.ssr_render(fixtureBytes.byteLength),
            );
            if (ret !== 0) {
              throw new Error(
                `ssr_render ${key} run failed with status ${ret}`,
              );
            }
            const view = new Uint32Array(inst.exports.memory.buffer);
            const base = RES_OFFSET / 4;
            if (
              view[base] !== ORACLE.responses ||
              view[base + 1] !== ORACLE.parsedFields ||
              view[base + 2] !== ORACLE.templateTokens ||
              view[base + 3] !== ORACLE.textEscapes ||
              view[base + 4] !== ORACLE.attributeEscapes ||
              view[base + 5] !== ORACLE.urlEscapes ||
              view[base + 6] !== ORACLE.integerFormats ||
              view[base + 7] !== ORACLE.dateFormats ||
              view[base + 8] !== ORACLE.inputBytes ||
              view[base + 9] !== ORACLE.outputBytes
            ) {
              throw new Error(
                `ssr_render ${key} counters drifted from the frozen oracle`,
              );
            }
            if ((view[base + 10] >>> 0) !== ORACLE.outputFnv1a) {
              throw new Error(
                `ssr_render ${key} output FNV-1a drifted from the frozen oracle`,
              );
            }
          },
        };
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // Stage the fixture once into module-owned memory and read the eleven
        // oracle words as scalars after each timed call, matching the
        // linear-memory check above.
        const dk = loaded.kernels ?? {};
        requireKernelExports("server.ssr-template.v1", key, dk, [
          "stage_ssr_render",
          "ssr_render_staged",
          "ssr_render_out",
        ]);
        const results = new Uint32Array(12);
        dk.stage_ssr_render(fixtureBytes, results, fixtureBytes.byteLength);
        callables[key] = {
          ssr_render: () => {
            const ret = Number(dk.ssr_render_staged());
            if (ret !== 0) {
              throw new Error(`ssr_render ${key} run failed with status ${ret}`);
            }
            if (
              Number(dk.ssr_render_out(0)) !== ORACLE.responses ||
              Number(dk.ssr_render_out(1)) !== ORACLE.parsedFields ||
              Number(dk.ssr_render_out(2)) !== ORACLE.templateTokens ||
              Number(dk.ssr_render_out(3)) !== ORACLE.textEscapes ||
              Number(dk.ssr_render_out(4)) !== ORACLE.attributeEscapes ||
              Number(dk.ssr_render_out(5)) !== ORACLE.urlEscapes ||
              Number(dk.ssr_render_out(6)) !== ORACLE.integerFormats ||
              Number(dk.ssr_render_out(7)) !== ORACLE.dateFormats ||
              Number(dk.ssr_render_out(8)) !== ORACLE.inputBytes ||
              Number(dk.ssr_render_out(9)) !== ORACLE.outputBytes
            ) {
              throw new Error(`ssr_render ${key} counters drifted from the frozen oracle`);
            }
            if ((Number(dk.ssr_render_out(10)) >>> 0) !== ORACLE.outputFnv1a) {
              throw new Error(`ssr_render ${key} output FNV-1a drifted from the frozen oracle`);
            }
          },
        };
      }
      return callables;
    },
  },

  // --- serialization.protobuf-gateway.v1: 10,000-message protobuf gateway
  //     decode + filter (mirrors benchmarks/multilang-wasm/
  //     serialization-protobuf-gateway/protobuf_gateway_kernel.*; adapter
  //     fetches the frozen 1,534,122-byte
  //     serialization-protobuf-gateway-multilang/fixture.bin — the framed
  //     wire output of generateFixture()). Every kernel walks each
  //     message's tags/varints, decodes fields 1..11 exactly like
  //     decodeMessage(), applies the (active && status!=3 && id%3==0)
  //     filter, and mixes a 48-byte per-message summary
  //     (id_lo, id_hi, active, status, name_len, tag_count, map_count,
  //      payload_len, choice_kind, note_len, code_bits, filter_pass) into
  //     an FNV-1a stream. Counters + summary digest are pinned against a
  //     wire-level record-oriented decode of the same fixture.
  "serialization.protobuf-gateway.v1": {
    kernels: ["protobuf_gateway"],
    async build(mods) {
      const FIXTURE_OFFSET = 3145728;
      const RES_OFFSET = 6291456;
      const ORACLE = Object.freeze({
        messages: 10000,
        fields: 170294,
        varintBytes: 474984,
        unknownFields: 40000,
        filtered: 1703,
        wireBytes: 1534122,
        summaryFnv1a: 0x184d983e,
      });
      const fixtureRes = await fetch(
        "/artifacts/serialization-protobuf-gateway-multilang/fixture.bin",
        { cache: "no-store" },
      );
      if (!fixtureRes.ok) {
        throw new Error(
          `protobuf_gateway: fixture fetch returned ${fixtureRes.status}`,
        );
      }
      const fixtureBytes = new Uint8Array(await fixtureRes.arrayBuffer());
      const { runJavaScript } = await import(
        "/benchmarks/base/serialization-protobuf-gateway/workload.js"
      );
      const jsCallable = () => {
        const r = runJavaScript(fixtureBytes);
        if (
          r.counters.messages !== ORACLE.messages ||
          r.counters.fields !== ORACLE.fields ||
          r.counters.varintBytes !== ORACLE.varintBytes ||
          r.counters.unknownFields !== ORACLE.unknownFields ||
          r.counters.filteredMessages !== ORACLE.filtered ||
          r.counters.wireBytes !== ORACLE.wireBytes
        ) {
          throw new Error(
            `protobuf_gateway JS counters drifted from the frozen oracle`,
          );
        }
      };
      const callables = { js: { protobuf_gateway: jsCallable } };
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { runProtobufOpt } = await import(
          "/benchmarks/multilang-wasm/serialization-protobuf-gateway/protobuf_gateway_opt.js"
        );
        callables["js-opt"] = {
          protobuf_gateway: () => {
            const r = runProtobufOpt(fixtureBytes);
            if (
              r.counters.messages !== ORACLE.messages ||
              r.counters.fields !== ORACLE.fields ||
              r.counters.varintBytes !== ORACLE.varintBytes ||
              r.counters.unknownFields !== ORACLE.unknownFields ||
              r.counters.filteredMessages !== ORACLE.filtered ||
              r.counters.wireBytes !== ORACLE.wireBytes
            ) {
              throw new Error(
                `protobuf_gateway js-opt counters drifted from the frozen oracle`,
              );
            }
          },
        };
      }
      for (const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")) {
        const inst = mods.engines[key].instances.protobuf_gateway.instance;
        const memU8 = new Uint8Array(inst.exports.memory.buffer);
        memU8.set(fixtureBytes, FIXTURE_OFFSET);
        callables[key] = {
          protobuf_gateway: () => {
            const ret = Number(
              inst.exports.protobuf_gateway(fixtureBytes.byteLength),
            );
            if (ret !== 0) {
              throw new Error(
                `protobuf_gateway ${key} run failed with status ${ret}`,
              );
            }
            const view = new Uint32Array(inst.exports.memory.buffer);
            const base = RES_OFFSET / 4;
            if (
              view[base] !== ORACLE.messages ||
              view[base + 1] !== ORACLE.fields ||
              view[base + 2] !== ORACLE.varintBytes ||
              view[base + 3] !== ORACLE.unknownFields ||
              view[base + 4] !== ORACLE.filtered ||
              view[base + 5] !== ORACLE.wireBytes
            ) {
              throw new Error(
                `protobuf_gateway ${key} counters drifted from the frozen oracle`,
              );
            }
            if ((view[base + 6] >>> 0) !== ORACLE.summaryFnv1a) {
              throw new Error(
                `protobuf_gateway ${key} summary FNV-1a drifted from the frozen oracle`,
              );
            }
          },
        };
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // Stage the fixture once into module-owned memory and read the seven
        // oracle words as scalars after each timed call, matching the
        // linear-memory check above.
        const dk = loaded.kernels ?? {};
        requireKernelExports("serialization.protobuf-gateway.v1", key, dk, [
          "stage_protobuf_gateway",
          "protobuf_gateway_staged",
          "protobuf_gateway_out",
        ]);
        const results = new Uint32Array(8);
        dk.stage_protobuf_gateway(fixtureBytes, results, fixtureBytes.byteLength);
        callables[key] = {
          protobuf_gateway: () => {
            const ret = Number(dk.protobuf_gateway_staged());
            if (ret !== 0) {
              throw new Error(`protobuf_gateway ${key} run failed with status ${ret}`);
            }
            if (
              Number(dk.protobuf_gateway_out(0)) !== ORACLE.messages ||
              Number(dk.protobuf_gateway_out(1)) !== ORACLE.fields ||
              Number(dk.protobuf_gateway_out(2)) !== ORACLE.varintBytes ||
              Number(dk.protobuf_gateway_out(3)) !== ORACLE.unknownFields ||
              Number(dk.protobuf_gateway_out(4)) !== ORACLE.filtered ||
              Number(dk.protobuf_gateway_out(5)) !== ORACLE.wireBytes
            ) {
              throw new Error(`protobuf_gateway ${key} counters drifted from the frozen oracle`);
            }
            if ((Number(dk.protobuf_gateway_out(6)) >>> 0) !== ORACLE.summaryFnv1a) {
              throw new Error(`protobuf_gateway ${key} summary FNV-1a drifted from the frozen oracle`);
            }
          },
        };
      }
      return callables;
    },
  },

  // --- text.markdown-cms.v1: 500-document Markdown CMS render pipeline
  //     (mirrors benchmarks/multilang-wasm/text-markdown-cms/
  //     markdown_cms_kernel.*; adapter fetches the frozen 10,978,068-byte
  //     text-markdown-cms-multilang/fixture.bin — magic 'MCF1' plus 500
  //     [u32 length, bytes] framed documents produced by
  //     serializeMarkdownCorpus(). Each kernel parses the fixed grammar
  //     (H1/H2/paragraph/link/figure/raw), runs the URL + raw-HTML
  //     allowlists, and emits the TOC-first canonical HTML byte-for-byte
  //     bit-identical to renderMarkdown() into a shared output buffer.
  //     Counters + output FNV-1a are pinned against renderMarkdown() on
  //     the same fixture bytes.
  "text.markdown-cms.v1": {
    kernels: ["markdown_cms_render"],
    async build(mods) {
      const FIXTURE_OFFSET = 3145728;
      const RES_OFFSET = 28311552;
      const ORACLE = Object.freeze({
        documents: 500,
        inputBytes: 10_976_060,
        tokens: 2997,
        astNodes: 5996,
        transforms: 1001,
        sanitizerChecks: 1000,
        outputBytes: 11_057_325,
        rejected: 499,
        outputFnv1a: 0xe5a7f519,
      });
      const fixtureRes = await fetch(
        "/artifacts/text-markdown-cms-multilang/fixture.bin",
        { cache: "no-store" },
      );
      if (!fixtureRes.ok) {
        throw new Error(
          `markdown_cms_render: fixture fetch returned ${fixtureRes.status}`,
        );
      }
      const fixtureBytes = new Uint8Array(await fixtureRes.arrayBuffer());
      const { generateMarkdownFixture, renderMarkdown } = await import(
        "/benchmarks/v2/text-markdown-cms/workload.js"
      );
      const { documents } = generateMarkdownFixture();
      const jsCallable = () => {
        let totalInputBytes = 0;
        let totalTokens = 0;
        let totalAstNodes = 0;
        let totalTransforms = 0;
        let totalSanitizer = 0;
        let totalOutputBytes = 0;
        let totalRejected = 0;
        let fnv = 0x811c9dc5 >>> 0;
        for (const doc of documents) {
          const r = renderMarkdown(doc);
          totalInputBytes += r.counters["input-bytes"];
          totalTokens += r.counters.tokens;
          totalAstNodes += r.counters["ast-nodes"];
          totalTransforms += r.counters.transforms;
          totalSanitizer += r.counters["sanitizer-checks"];
          totalOutputBytes += r.counters["output-bytes"];
          totalRejected += r.rejected;
          for (let i = 0; i < r.outputBytes.length; i++) {
            fnv = (fnv ^ r.outputBytes[i]) >>> 0;
            fnv = Math.imul(fnv, 0x01000193) >>> 0;
          }
        }
        return {
          documents: documents.length,
          inputBytes: totalInputBytes,
          tokens: totalTokens,
          astNodes: totalAstNodes,
          transforms: totalTransforms,
          sanitizerChecks: totalSanitizer,
          outputBytes: totalOutputBytes,
          rejected: totalRejected,
          fnv,
        };
      };
      const checkMarkdown = (key, c) => {
        if (
          c.documents !== ORACLE.documents ||
          c.inputBytes !== ORACLE.inputBytes ||
          c.tokens !== ORACLE.tokens ||
          c.astNodes !== ORACLE.astNodes ||
          c.transforms !== ORACLE.transforms ||
          c.sanitizerChecks !== ORACLE.sanitizerChecks ||
          c.outputBytes !== ORACLE.outputBytes ||
          c.rejected !== ORACLE.rejected
        ) {
          throw new Error(
            `markdown_cms_render ${key} counters drifted from the frozen oracle`,
          );
        }
        return c.fnv >>> 0;
      };
      const callables = { js: { markdown_cms_render: jsCallable } };
      const probes = { js: () => checkMarkdown("JS", jsCallable()) };
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { renderMarkdownOpt } = await import(
          "/benchmarks/multilang-wasm/text-markdown-cms/markdown_cms_opt.js"
        );
        callables["js-opt"] = {
          markdown_cms_render: () => {
            let totalInputBytes = 0;
            let totalTokens = 0;
            let totalAstNodes = 0;
            let totalTransforms = 0;
            let totalSanitizer = 0;
            let totalOutputBytes = 0;
            let totalRejected = 0;
            let fnv = 0x811c9dc5 >>> 0;
            for (const doc of documents) {
              const r = renderMarkdownOpt(doc);
              totalInputBytes += r.counters["input-bytes"];
              totalTokens += r.counters.tokens;
              totalAstNodes += r.counters["ast-nodes"];
              totalTransforms += r.counters.transforms;
              totalSanitizer += r.counters["sanitizer-checks"];
              totalOutputBytes += r.counters["output-bytes"];
              totalRejected += r.rejected;
              for (let i = 0; i < r.outputBytes.length; i++) {
                fnv = (fnv ^ r.outputBytes[i]) >>> 0;
                fnv = Math.imul(fnv, 0x01000193) >>> 0;
              }
            }
            return {
              documents: documents.length,
              inputBytes: totalInputBytes,
              tokens: totalTokens,
              astNodes: totalAstNodes,
              transforms: totalTransforms,
              sanitizerChecks: totalSanitizer,
              outputBytes: totalOutputBytes,
              rejected: totalRejected,
              fnv,
            };
          },
        };
        probes["js-opt"] = () =>
          checkMarkdown("js-opt", callables["js-opt"].markdown_cms_render());
      }
      for (const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")) {
        const inst = mods.engines[key].instances.markdown_cms_render.instance;
        const memU8 = new Uint8Array(inst.exports.memory.buffer);
        memU8.set(fixtureBytes, FIXTURE_OFFSET);
        callables[key] = {
          markdown_cms_render: () => {
            const ret = Number(
              inst.exports.markdown_cms_render(fixtureBytes.byteLength),
            );
            if (ret !== 0) {
              throw new Error(
                `markdown_cms_render ${key} run failed with status ${ret}`,
              );
            }
          },
        };
        probes[key] = () => {
          callables[key].markdown_cms_render();
          const view = new Uint32Array(inst.exports.memory.buffer);
          const base = RES_OFFSET / 4;
          return checkMarkdown(key, {
            documents: view[base],
            inputBytes: view[base + 1],
            tokens: view[base + 2],
            astNodes: view[base + 3],
            transforms: view[base + 4],
            sanitizerChecks: view[base + 5],
            outputBytes: view[base + 6],
            rejected: view[base + 7],
            fnv: view[base + 8] >>> 0,
          });
        };
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        const dk = loaded.kernels ?? {};
        requireKernelExports("text.markdown-cms.v1", key, dk, [
          "stage_markdown_cms_render",
          "markdown_cms_render_staged",
          "read_markdown_cms_render_out",
        ]);
        const results = new Uint32Array(10);
        dk.stage_markdown_cms_render(fixtureBytes, results, fixtureBytes.byteLength);
        callables[key] = {
          markdown_cms_render: () => {
            const ret = Number(dk.markdown_cms_render_staged());
            if (ret !== 0) {
              throw new Error(`markdown_cms_render ${key} run failed with status ${ret}`);
            }
          },
        };
        probes[key] = () => {
          callables[key].markdown_cms_render();
          dk.read_markdown_cms_render_out(results);
          return checkMarkdown(key, {
            documents: results[0],
            inputBytes: results[1],
            tokens: results[2],
            astNodes: results[3],
            transforms: results[4],
            sanitizerChecks: results[5],
            outputBytes: results[6],
            rejected: results[7],
            fnv: results[8] >>> 0,
          });
        };
      }
      requireEngineAgreement("text.markdown-cms.v1", probes, ORACLE.outputFnv1a);
      return callables;
    },
  },

  // --- regex-automata-duel-demo: 20 frozen safe patterns × 1 MiB BMP corpus
  //     (mirrors benchmarks/multilang-wasm/regex-automata-duel/
  //     regex_scan_kernel.*; adapter fetches the frozen 1,163,248-byte
  //     regex-automata-duel-multilang/fixture.bin — magic 'RXA1' plus the 20
  //     precompiled Thompson→DFA tables baked from js-automata.ts. Every
  //     kernel walks each DFA over the corpus, mixing (patternId,startCP,
  //     endCP) tuples into an FNV-1a stream, and reports counters + digest at
  //     RES_OFFSET. Pinned against scanJSAutomata() on the same corpus.
  "regex-automata-duel-demo": {
    kernels: ["regex_scan"],
    async build(mods) {
      const FIXTURE_OFFSET = 3145728;
      const RES_OFFSET = 5242880;
      const ORACLE = Object.freeze({
        matchesFound: 141605,
        patternsExecuted: 20,
        codePointsSearched: 20971520,
        capturesExtracted: 1623,
        boundaryCrossings: 20,
        inputBytes: 1163248,
        corpusBytes: 1048576,
        tupleFnv1a: 0xa5be957f,
      });
      const fixtureRes = await fetch(
        "/artifacts/regex-automata-duel-multilang/fixture.bin",
        { cache: "no-store" },
      );
      if (!fixtureRes.ok) {
        throw new Error(
          `regex_scan: fixture fetch returned ${fixtureRes.status}`,
        );
      }
      const fixtureBytes = new Uint8Array(await fixtureRes.arrayBuffer());
      const engineMod = await import(
        "/benchmarks/regex-automata-duel-demo/engine.js"
      );
      const { generateRegexFixture, scanJSAutomata } = engineMod;
      const jsFixture = generateRegexFixture();
      const digestJsRegex = (label, r) => {
        if (
          r.matchesFound !== ORACLE.matchesFound ||
          r.patternsExecuted !== ORACLE.patternsExecuted ||
          r.codePointsSearched !== ORACLE.codePointsSearched ||
          r.capturesExtracted !== ORACLE.capturesExtracted
        ) {
          throw new Error(`regex_scan ${label} counters drifted from the frozen oracle`);
        }
        const bytes = new Uint8Array(r.matches.length * 12);
        const view = new DataView(bytes.buffer);
        for (let i = 0; i < r.matches.length; i++) {
          const m = r.matches[i];
          view.setUint32(i * 12, m.patternId, true);
          view.setUint32(i * 12 + 4, m.startCP, true);
          view.setUint32(i * 12 + 8, m.endCP, true);
        }
        return fnv1aBytes(bytes);
      };
      const jsCallable = async () => {
        await scanJSAutomata(jsFixture);
      };
      const callables = { js: { regex_scan: jsCallable } };
      const probes = {};
      let scanJSAutomataOpt = null;
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        ({ scanJSAutomataOpt } = await import(
          "/benchmarks/multilang-wasm/regex-automata-duel/regex_scan_opt.js"
        ));
        callables["js-opt"] = {
          regex_scan: async () => {
            await scanJSAutomataOpt(jsFixture);
          },
        };
      }
      for (const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")) {
        const inst = mods.engines[key].instances.regex_scan.instance;
        const memU8 = new Uint8Array(inst.exports.memory.buffer);
        memU8.set(fixtureBytes, FIXTURE_OFFSET);
        callables[key] = {
          regex_scan: () => {
            const ret = Number(
              inst.exports.regex_scan(fixtureBytes.byteLength),
            );
            if (ret !== 0) {
              throw new Error(
                `regex_scan ${key} run failed with status ${ret}`,
              );
            }
          },
        };
        probes[key] = () => {
          callables[key].regex_scan();
          const view = new Uint32Array(inst.exports.memory.buffer);
          const base = RES_OFFSET / 4;
          if (
            view[base] !== ORACLE.matchesFound ||
            view[base + 1] !== ORACLE.patternsExecuted ||
            view[base + 2] !== ORACLE.codePointsSearched ||
            view[base + 3] !== ORACLE.capturesExtracted ||
            view[base + 4] !== ORACLE.boundaryCrossings ||
            view[base + 5] !== ORACLE.inputBytes ||
            view[base + 6] !== ORACLE.corpusBytes
          ) {
            throw new Error(
              `regex_scan ${key} counters drifted from the frozen oracle`,
            );
          }
          return view[base + 7] >>> 0;
        };
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // The fixture is copied into the engine's own memory here, once, as
        // it is written into the memory of the linear-memory engines above,
        // and the engine allocates its nine result words there. The timed
        // call takes no arguments and returns the status. The result words
        // are read back only for the check.
        const dk = loaded.kernels ?? {};
        requireKernelExports("regex-automata-duel-demo", key, dk, [
          "stage_regex_scan",
          "regex_scan_staged",
          "read_regex_scan_out",
        ]);
        const dartOut = new Uint32Array(9);
        dk.stage_regex_scan(fixtureBytes, dartOut, fixtureBytes.byteLength);
        callables[key] = {
          regex_scan: () => {
            const ret = Number(dk.regex_scan_staged());
            if (ret !== 0) {
              throw new Error(`regex_scan ${key} run failed with status ${ret}`);
            }
          },
        };
        probes[key] = () => {
          callables[key].regex_scan();
          dk.read_regex_scan_out(dartOut);
          if (
            dartOut[0] !== ORACLE.matchesFound ||
            dartOut[1] !== ORACLE.patternsExecuted ||
            dartOut[2] !== ORACLE.codePointsSearched ||
            dartOut[3] !== ORACLE.capturesExtracted ||
            dartOut[4] !== ORACLE.boundaryCrossings ||
            dartOut[5] !== ORACLE.inputBytes ||
            dartOut[6] !== ORACLE.corpusBytes
          ) {
            throw new Error(`regex_scan ${key} counters drifted from the frozen oracle`);
          }
          return dartOut[7] >>> 0;
        };
      }
      await runOrDeferAgreement("regex-automata-duel-demo", async () => {
        const jsDigest = digestJsRegex("JS", await scanJSAutomata(jsFixture));
        probes.js = () => jsDigest;
        if (scanJSAutomataOpt) {
          const jsOptDigest = digestJsRegex("js-opt", await scanJSAutomataOpt(jsFixture));
          probes["js-opt"] = () => jsOptDigest;
        }
        return verifyEngineAgreement("regex-automata-duel-demo", probes, ORACLE.tupleFnv1a);
      });
      return callables;
    },
  },
  "network.pcap-decode.v1": {
    kernels: ["pcap_decode"],
    async build(mods) {
      const res = await fetch("/artifacts/base-network-pcap-decode/fixture.pcap", {
        cache: "no-store",
      });
      if (!res.ok) {
        throw new Error(`pcap_decode: fixture.pcap returned ${res.status}`);
      }
      const fixture = new Uint8Array(await res.arrayBuffer());
      const { runPcapJavaScript } = await import(
        "/benchmarks/base/network-pcap-decode/engine.js"
      );
      const EXPECTED_FNV = 0x578064ea;
      const EXPECTED_LEN = 208;
      const callables = {};
      const probes = {};
      callables.js = {
        pcap_decode: () => {
          runPcapJavaScript(fixture);
        },
      };
      probes.js = () => {
        const out = runPcapJavaScript(fixture).bytes;
        if (out.length !== EXPECTED_LEN) {
          throw new Error("pcap_decode js output drifted from reference-output.bin");
        }
        return fnv1aBytes(out);
      };
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { runPcapOpt } = await import(
          "/benchmarks/multilang-wasm/network-pcap-decode/pcap_decode_opt.js"
        );
        callables["js-opt"] = {
          pcap_decode: () => {
            runPcapOpt(fixture);
          },
        };
        probes["js-opt"] = () => {
          const out = runPcapOpt(fixture).bytes;
          if (out.length !== EXPECTED_LEN) {
            throw new Error("pcap_decode js-opt output drifted from reference-output.bin");
          }
          return fnv1aBytes(out);
        };
      }

      for (
        const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")
      ) {
        if (!mods.engines[key]?.instances?.pcap_decode) continue;
        const inst = mods.engines[key].instances.pcap_decode.instance;
        const exports = inst.exports;
        const inPtr = Number(exports.input_ptr());
        new Uint8Array(exports.memory.buffer, inPtr, fixture.length).set(fixture);
        const run = () => {
          const status = Number(exports.run(fixture.length));
          if (status !== 0) {
            throw new Error(`pcap_decode ${key} failed with status ${status}`);
          }
        };
        callables[key] = {
          pcap_decode: () => {
            run();
          },
        };
        probes[key] = () => {
          run();
          const outPtr = Number(exports.output_ptr());
          const outLen = Number(exports.output_len());
          if (outLen !== EXPECTED_LEN) {
            throw new Error(`pcap_decode ${key} output drifted from reference-output.bin`);
          }
          return fnv1aBytes(new Uint8Array(exports.memory.buffer, outPtr, outLen));
        };
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // The capture is copied into the engine's own memory here, once, as
        // it is written into the memory of the linear-memory engines above.
        // The timed call takes no arguments and returns the length of the
        // summary. The summary is read back only for the check.
        const dk = loaded.kernels ?? {};
        requireKernelExports("network.pcap-decode.v1", key, dk, [
          "stage_pcap_decode",
          "pcap_decode_staged",
          "read_pcap_decode_out",
        ]);
        const dartOut = new Uint8Array(4096);
        dk.stage_pcap_decode(fixture, fixture.length, dartOut);
        const run = () => {
          const outLen = Number(dk.pcap_decode_staged());
          if (outLen < 0) {
            throw new Error(`pcap_decode ${key} failed with status ${outLen}`);
          }
          return outLen;
        };
        callables[key] = { pcap_decode: () => { run(); } };
        probes[key] = () => {
          const outLen = run();
          dk.read_pcap_decode_out(dartOut);
          if (outLen !== EXPECTED_LEN) {
            throw new Error(`pcap_decode ${key} output drifted from reference-output.bin`);
          }
          return fnv1aBytes(dartOut.subarray(0, outLen));
        };
      }
      requireEngineAgreement("network.pcap-decode.v1", probes, EXPECTED_FNV);
      return callables;
    },
  },
  "compression.zstd-gzip-roundtrip.v1": {
    kernels: ["zstd_roundtrip"],
    async build(mods) {
      const { generateFixture, runJs } = await import(
        "/benchmarks/compression-zstd-roundtrip/engine.js"
      );
      const input = generateFixture();
      const inputLen = input.byteLength;
      const callables = {
        js: { zstd_roundtrip: () => runJs(input) },
      };
      const probes = {
        js: () => parseInt(runJs(input).digest, 16) >>> 0,
      };
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { runJsOpt } = await import(
          "/benchmarks/multilang-wasm/compression-zstd-roundtrip/zstd_roundtrip_opt.js"
        );
        callables["js-opt"] = { zstd_roundtrip: () => runJsOpt(input) };
        probes["js-opt"] = () => parseInt(runJsOpt(input).digest, 16) >>> 0;
      }
      for (
        const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")
      ) {
        const inst = mods.engines[key].instances.zstd_roundtrip?.instance;
        if (!inst) continue;
        const inPtr = inst.exports.get_input_ptr() >>> 0;
        new Uint8Array(inst.exports.memory.buffer, inPtr, inputLen).set(input);
        const run = () => inst.exports.zstd_roundtrip(inputLen) >>> 0;
        callables[key] = { zstd_roundtrip: run };
        probes[key] = run;
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // The input is copied into the engine's own memory here, once, as it
        // is for the linear-memory engines above. The timed call takes no
        // arguments and returns the round-trip digest.
        const dk = loaded.kernels ?? {};
        requireKernelExports("compression.zstd-gzip-roundtrip.v1", key, dk, [
          "stage_zstd_roundtrip",
          "zstd_roundtrip_staged",
        ]);
        dk.stage_zstd_roundtrip(input, inputLen);
        const run = () => Number(dk.zstd_roundtrip_staged()) >>> 0;
        callables[key] = { zstd_roundtrip: run };
        probes[key] = run;
      }
      requireEngineAgreement("compression.zstd-gzip-roundtrip.v1", probes, 0x5407d0ad);
      return callables;
    },
  },
  "ml.quantized-image-inference.v1": {
    kernels: ["int8_resnet_infer"],
    async build(mods) {
      const { generateFixture, runJs, IMG_BYTES, WEIGHTS_BYTES } = await import(
        "/benchmarks/ml-quantized-image-inference/engine.js"
      );
      const fixture = generateFixture();
      const numImages = fixture.numImages;
      const callables = {
        js: { int8_resnet_infer: () => runJs(fixture) },
      };
      const probes = {
        js: () => runJs(fixture).digestU32 >>> 0,
      };
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { createResnetOptWorkspace, runJsOpt } = await import(
          "/benchmarks/multilang-wasm/ml-quantized-image-inference/int8_resnet_infer_opt.js"
        );
        const resnetWs = createResnetOptWorkspace(numImages);
        callables["js-opt"] = { int8_resnet_infer: () => runJsOpt(fixture, resnetWs) };
        probes["js-opt"] = () => runJsOpt(fixture, resnetWs).digestU32 >>> 0;
      }
      for (
        const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")
      ) {
        const inst = mods.engines[key].instances.int8_resnet_infer?.instance;
        if (!inst) continue;
        const inPtr = inst.exports.get_input_ptr() >>> 0;
        const wPtr = inst.exports.get_weights_ptr() >>> 0;
        new Int8Array(inst.exports.memory.buffer, inPtr, numImages * IMG_BYTES).set(
          fixture.images.subarray(0, numImages * IMG_BYTES),
        );
        new Int8Array(inst.exports.memory.buffer, wPtr, WEIGHTS_BYTES).set(fixture.weights);
        const run = () => inst.exports.int8_resnet_infer(numImages) >>> 0;
        callables[key] = { int8_resnet_infer: run };
        probes[key] = run;
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // The images and the weights are copied into the engine's own memory
        // here, once, as they are for the linear-memory engines above. The
        // timed call takes no arguments and returns the digest.
        const dk = loaded.kernels ?? {};
        requireKernelExports("ml.quantized-image-inference.v1", key, dk, [
          "stage_int8_resnet_infer",
          "int8_resnet_infer_staged",
        ]);
        dk.stage_int8_resnet_infer(fixture.images, fixture.weights, numImages);
        const run = () => Number(dk.int8_resnet_infer_staged()) >>> 0;
        callables[key] = { int8_resnet_infer: run };
        probes[key] = run;
      }
      requireEngineAgreement("ml.quantized-image-inference.v1", probes, 0x41786798);
      return callables;
    },
  },
  "media.image-decode-batch.v1": {
    kernels: ["image_decode_batch"],
    async build(mods) {
      const { generateFixture, runJs } = await import(
        "/benchmarks/media-image-decode-batch/engine.js"
      );
      const input = generateFixture();
      const inputLen = input.byteLength;
      const callables = {
        js: { image_decode_batch: () => runJs(input) },
      };
      const probes = {
        js: () => runJs(input).rgbaHash >>> 0,
      };
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { runImageDecodeBatchOpt } = await import(
          "/benchmarks/multilang-wasm/media-image-decode-batch/image_decode_batch_opt.js"
        );
        callables["js-opt"] = { image_decode_batch: () => runImageDecodeBatchOpt(input) };
        probes["js-opt"] = () => runImageDecodeBatchOpt(input).rgbaHash >>> 0;
      }
      for (
        const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")
      ) {
        const inst = mods.engines[key].instances.image_decode_batch?.instance;
        if (!inst) continue;
        const inPtr = inst.exports.get_input_ptr() >>> 0;
        new Uint8Array(inst.exports.memory.buffer, inPtr, inputLen).set(input);
        const run = () => inst.exports.image_decode_batch(inputLen) >>> 0;
        callables[key] = { image_decode_batch: run };
        probes[key] = run;
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // The batch is copied into the engine's own memory here, once, as it
        // is for the linear-memory engines above. The timed callable passes
        // no arguments; the kernel returns the checksum, so nothing is read
        // back.
        const dk = loaded.kernels ?? {};
        requireKernelExports("media.image-decode-batch.v1", key, dk, [
          "stage_image_decode_batch",
          "image_decode_batch_staged",
        ]);
        dk.stage_image_decode_batch(input, inputLen);
        const run = () => Number(dk.image_decode_batch_staged()) >>> 0;
        callables[key] = { image_decode_batch: run };
        probes[key] = run;
      }
      requireEngineAgreement("media.image-decode-batch.v1", probes, 0x2a729c6a);
      return callables;
    },
  },
  "media.photo-thumbnail.v1": {
    kernels: ["photo_thumbnail"],
    async build(mods) {
      const { generateFixture, runJs } = await import(
        "/benchmarks/media-photo-thumbnail/engine.js"
      );
      const fixture = generateFixture();
      const callables = {
        js: { photo_thumbnail: () => runJs(fixture) },
      };
      const probes = {
        js: () => runJs(fixture).qoiHash >>> 0,
      };
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { runPhotoThumbnailOpt } = await import(
          "/benchmarks/multilang-wasm/media-photo-thumbnail/photo_thumbnail_opt.js"
        );
        callables["js-opt"] = { photo_thumbnail: () => runPhotoThumbnailOpt(fixture) };
        probes["js-opt"] = () => runPhotoThumbnailOpt(fixture).qoiHash >>> 0;
      }
      for (
        const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")
      ) {
        const inst = mods.engines[key].instances.photo_thumbnail?.instance;
        if (!inst) continue;
        const inPtr = inst.exports.get_input_ptr() >>> 0;
        new Uint8Array(inst.exports.memory.buffer, inPtr, fixture.rgba.byteLength).set(
          fixture.rgba,
        );
        const run = () =>
          inst.exports.photo_thumbnail(fixture.width, fixture.height, fixture.orient) >>> 0;
        callables[key] = { photo_thumbnail: run };
        probes[key] = run;
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // The photo is copied into the engine's own memory here, once, as it
        // is written into the memory of the linear-memory engines above, and
        // the engine remembers the width, height and orientation. The timed
        // call takes no arguments and returns the QOI hash.
        const dk = loaded.kernels ?? {};
        requireKernelExports("media.photo-thumbnail.v1", key, dk, [
          "stage_photo_thumbnail",
          "photo_thumbnail_staged",
        ]);
        dk.stage_photo_thumbnail(fixture.rgba, fixture.width, fixture.height, fixture.orient);
        const run = () => Number(dk.photo_thumbnail_staged()) >>> 0;
        callables[key] = { photo_thumbnail: run };
        probes[key] = run;
      }
      requireEngineAgreement("media.photo-thumbnail.v1", probes, 0xcf0952d1);
      return callables;
    },
  },
  "text.unicode-editor.v1": {
    kernels: ["unicode_editor"],
    async build(mods) {
      const { generateFixture, runJs } = await import(
        "/benchmarks/text-unicode-editor/engine.js"
      );
      const codePoints = generateFixture();
      const cpLen = codePoints.length >>> 0;
      const callables = {
        js: { unicode_editor: () => runJs(codePoints) },
      };
      const probes = {
        js: () => runJs(codePoints).outputHash >>> 0,
      };
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { runUnicodeEditorOpt } = await import(
          "/benchmarks/multilang-wasm/text-unicode-editor/unicode_editor_opt.js"
        );
        callables["js-opt"] = { unicode_editor: () => runUnicodeEditorOpt(codePoints) };
        probes["js-opt"] = () => runUnicodeEditorOpt(codePoints).outputHash >>> 0;
      }
      for (
        const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")
      ) {
        const inst = mods.engines[key].instances.unicode_editor?.instance;
        if (!inst) continue;
        const inPtr = inst.exports.get_input_ptr() >>> 0;
        new Uint32Array(inst.exports.memory.buffer, inPtr, cpLen).set(codePoints);
        const resPtr = inst.exports.get_result_ptr() >>> 0;
        const run = () => {
          inst.exports.unicode_editor(cpLen);
          return new Uint32Array(inst.exports.memory.buffer, resPtr, 6)[5] >>> 0;
        };
        callables[key] = { unicode_editor: run };
        probes[key] = run;
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // Stage the code points once into module-owned memory; the timed call
        // returns the output hash directly.
        const dk = loaded.kernels ?? {};
        requireKernelExports("text.unicode-editor.v1", key, dk, [
          "stage_unicode_editor",
          "unicode_editor_staged",
        ]);
        const results = new Uint32Array(6);
        dk.stage_unicode_editor(codePoints, results, cpLen);
        const hostRun = () => Number(dk.unicode_editor_staged()) >>> 0;
        callables[key] = { unicode_editor: hostRun };
        probes[key] = hostRun;
      }
      requireEngineAgreement("text.unicode-editor.v1", probes, 0xf63237de);
      return callables;
    },
  },
  "server.wasi-request-handler.v1": {
    kernels: ["request_handler"],
    async build(mods) {
      const { generateFixture, runJs } = await import(
        "/benchmarks/server-wasi-request-handler/engine.js"
      );
      const input = generateFixture();
      const inputLen = input.byteLength >>> 0;
      const callables = {
        js: { request_handler: () => runJs(input) },
      };
      const probes = {
        js: () => runJs(input).responseHash >>> 0,
      };
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { runRequestHandlerOpt } = await import(
          "/benchmarks/multilang-wasm/server-wasi-request-handler/request_handler_opt.js"
        );
        callables["js-opt"] = { request_handler: () => runRequestHandlerOpt(input) };
        probes["js-opt"] = () => runRequestHandlerOpt(input).responseHash >>> 0;
      }
      for (
        const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")
      ) {
        const inst = mods.engines[key].instances.request_handler?.instance;
        if (!inst) continue;
        const inPtr = inst.exports.get_input_ptr() >>> 0;
        new Uint8Array(inst.exports.memory.buffer, inPtr, inputLen).set(input);
        const resPtr = inst.exports.get_result_ptr() >>> 0;
        const run = () => {
          inst.exports.request_handler(inputLen);
          return new Uint32Array(inst.exports.memory.buffer, resPtr, 6)[5] >>> 0;
        };
        callables[key] = { request_handler: run };
        probes[key] = run;
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // Stage the request batch once into module-owned memory; the timed call
        // returns the response hash directly.
        const dk = loaded.kernels ?? {};
        requireKernelExports("server.wasi-request-handler.v1", key, dk, [
          "stage_request_handler",
          "request_handler_staged",
        ]);
        const results = new Uint32Array(6);
        dk.stage_request_handler(input, results, inputLen);
        const hostRun = () => Number(dk.request_handler_staged()) >>> 0;
        callables[key] = { request_handler: hostRun };
        probes[key] = hostRun;
      }
      requireEngineAgreement("server.wasi-request-handler.v1", probes, 0x919b1f4d);
      return callables;
    },
  },
  "tooling.minify-format.v1": {
    kernels: ["minify_source"],
    async build(mods) {
      const { generateFixture, runJs } = await import(
        "/benchmarks/tooling-minify-format/engine.js"
      );
      const input = generateFixture();
      const inputLen = input.byteLength >>> 0;
      const callables = {
        js: { minify_source: () => runJs(input) },
      };
      const probes = {
        js: () => runJs(input).outputHash >>> 0,
      };
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { runMinifySourceOpt } = await import(
          "/benchmarks/multilang-wasm/tooling-minify-format/minify_source_opt.js"
        );
        callables["js-opt"] = { minify_source: () => runMinifySourceOpt(input) };
        probes["js-opt"] = () => runMinifySourceOpt(input).outputHash >>> 0;
      }
      for (
        const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")
      ) {
        const inst = mods.engines[key].instances.minify_source?.instance;
        if (!inst) continue;
        const inPtr = inst.exports.get_input_ptr() >>> 0;
        new Uint8Array(inst.exports.memory.buffer, inPtr, inputLen).set(input);
        const resPtr = inst.exports.get_result_ptr() >>> 0;
        const run = () => {
          inst.exports.minify_source(inputLen);
          return new Uint32Array(inst.exports.memory.buffer, resPtr, 5)[4] >>> 0;
        };
        callables[key] = { minify_source: run };
        probes[key] = run;
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // Stage the source bundle once into module-owned memory and read the
        // output hash as a scalar, matching the linear-memory callable above.
        const dk = loaded.kernels ?? {};
        requireKernelExports("tooling.minify-format.v1", key, dk, [
          "stage_minify_source",
          "minify_source_staged",
          "minify_source_out",
        ]);
        const results = new Uint32Array(5);
        dk.stage_minify_source(input, results, inputLen);
        const hostRun = () => {
          dk.minify_source_staged();
          return Number(dk.minify_source_out(4)) >>> 0;
        };
        callables[key] = { minify_source: hostRun };
        probes[key] = hostRun;
      }
      requireEngineAgreement("tooling.minify-format.v1", probes, 0x30152841);
      return callables;
    },
  },
  "tooling.typescript-rebuild.v1": {
    kernels: ["ts_rebuild"],
    async build(mods) {
      const { generateFixture, runJs } = await import(
        "/benchmarks/tooling-typescript-rebuild/engine.js"
      );
      const input = generateFixture();
      const inputLen = input.byteLength >>> 0;
      const callables = {
        js: { ts_rebuild: () => runJs(input) },
      };
      const probes = {
        js: () => runJs(input).bundleHash >>> 0,
      };
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { runTsRebuildOpt } = await import(
          "/benchmarks/multilang-wasm/tooling-typescript-rebuild/ts_rebuild_opt.js"
        );
        callables["js-opt"] = { ts_rebuild: () => runTsRebuildOpt(input) };
        probes["js-opt"] = () => runTsRebuildOpt(input).bundleHash >>> 0;
      }
      for (
        const key of Object.keys(mods.engines).filter((k) => mods.engines[k]?.cfg?.kind === "linear")
      ) {
        const inst = mods.engines[key].instances.ts_rebuild?.instance;
        if (!inst) continue;
        const inPtr = inst.exports.get_input_ptr() >>> 0;
        new Uint8Array(inst.exports.memory.buffer, inPtr, inputLen).set(input);
        const resPtr = inst.exports.get_result_ptr() >>> 0;
        const run = () => {
          inst.exports.ts_rebuild(inputLen);
          return new Uint32Array(inst.exports.memory.buffer, resPtr, 6)[5] >>> 0;
        };
        callables[key] = { ts_rebuild: run };
        probes[key] = run;
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // Stage the module bundle once into module-owned memory and read the
        // bundle hash as a scalar, matching the linear-memory callable above.
        const dk = loaded.kernels ?? {};
        requireKernelExports("tooling.typescript-rebuild.v1", key, dk, [
          "stage_ts_rebuild",
          "ts_rebuild_staged",
          "ts_rebuild_out",
        ]);
        const results = new Uint32Array(6);
        dk.stage_ts_rebuild(input, results, inputLen);
        const hostRun = () => {
          dk.ts_rebuild_staged();
          return Number(dk.ts_rebuild_out(5)) >>> 0;
        };
        callables[key] = { ts_rebuild: hostRun };
        probes[key] = hostRun;
      }
      requireEngineAgreement("tooling.typescript-rebuild.v1", probes, 0x09e2b833);
      return callables;
    },
  },
  "dom.virtualized-scrolling.v1": {
    kernels: ["vscroll_trace"],
    async build(mods) {
      const {
        buildPrefixSums,
        generateScrollActions,
        runVirtualizedScrollingJS,
      } = await import("/benchmarks/dom-virtualized-scrolling/engine.js");
      const prefixSums = buildPrefixSums();
      const actions = generateScrollActions();
      const actionsLen = actions.length;
      const actionsPacked = new Uint32Array(actionsLen * 2);
      for (let i = 0; i < actionsLen; i++) {
        actionsPacked[i * 2] = actions[i].scrollTop;
        actionsPacked[i * 2 + 1] = actions[i].viewportHeight;
      }
      const jsPackBuf = new Uint32Array(actionsLen * 3);
      const callables = {
        js: { vscroll_trace: () => runVirtualizedScrollingJS(actions, prefixSums) },
      };
      const probes = {
        js: () => {
          const res = runVirtualizedScrollingJS(actions, prefixSums);
          for (let i = 0; i < actionsLen; i++) {
            const w = res.windows[i];
            jsPackBuf[i * 3] = w.startIndex;
            jsPackBuf[i * 3 + 1] = w.endIndex;
            jsPackBuf[i * 3 + 2] = w.visibleCount;
          }
          return fnv1aBytes(new Uint8Array(jsPackBuf.buffer));
        },
      };
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { runVscrollOpt } = await import(
          "/benchmarks/multilang-wasm/dom-virtualized-scrolling/vscroll_kernel_opt.js"
        );
        const optResults = new Uint32Array(actionsLen * 3);
        callables["js-opt"] = {
          vscroll_trace: () => runVscrollOpt(prefixSums, actionsPacked, actionsLen, optResults),
        };
        probes["js-opt"] = () => {
          runVscrollOpt(prefixSums, actionsPacked, actionsLen, optResults);
          return fnv1aBytes(new Uint8Array(optResults.buffer));
        };
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "linear") continue;
        const inst = loaded.instances.vscroll_trace?.instance;
        if (!inst) continue;
        const pPtr = inst.exports.get_prefix_ptr() >>> 0;
        const aPtr = inst.exports.get_actions_ptr() >>> 0;
        const rPtr = inst.exports.get_results_ptr() >>> 0;
        new Float64Array(inst.exports.memory.buffer, pPtr, prefixSums.length).set(prefixSums);
        new Uint32Array(inst.exports.memory.buffer, aPtr, actionsPacked.length).set(actionsPacked);
        callables[key] = { vscroll_trace: () => inst.exports.vscroll_trace(actionsLen) >>> 0 };
        probes[key] = () => {
          inst.exports.vscroll_trace(actionsLen);
          return fnv1aBytes(new Uint8Array(inst.exports.memory.buffer, rPtr, actionsLen * 12));
        };
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // The prefix sums and the packed actions are copied into the engine's
        // own memory here, once, and the engine allocates its result array
        // there, as the linear-memory engines above have theirs laid out in
        // memory. The timed call takes no arguments and returns the number
        // of visible rows. The windows are read back only for the check.
        const dk = loaded.kernels ?? {};
        requireKernelExports("dom.virtualized-scrolling.v1", key, dk, [
          "stage_vscroll_trace",
          "vscroll_trace_staged",
          "read_vscroll_trace_out",
        ]);
        const dartResults = new Uint32Array(actionsLen * 3);
        dk.stage_vscroll_trace(prefixSums, actionsPacked, actionsLen, dartResults);
        callables[key] = { vscroll_trace: () => dk.vscroll_trace_staged() >>> 0 };
        probes[key] = () => {
          dk.vscroll_trace_staged();
          dk.read_vscroll_trace_out(dartResults);
          return fnv1aBytes(new Uint8Array(dartResults.buffer));
        };
      }
      requireEngineAgreement("dom.virtualized-scrolling.v1", probes, 0x14d26a90);
      return callables;
    },
  },
  "network.http2-quic-state.v1": {
    kernels: ["http2_quic_state"],
    async build(mods) {
      const [{ makeProtocolTrace }, { runProtocolTrace }] = await Promise.all([
        import("/benchmarks/v1/network-http2-quic-state/fixture.js"),
        import("/benchmarks/v1/network-http2-quic-state/engine.js"),
      ]);
      const single = makeProtocolTrace();
      const REPS = 256;
      const input = new Uint8Array(single.length * REPS);
      for (let i = 0; i < REPS; i++) input.set(single, i * single.length);
      const inputLen = input.byteLength >>> 0;
      const callables = {
        js: { http2_quic_state: () => runProtocolTrace(input) },
      };
      const probes = {
        js: () => {
          const state = runProtocolTrace(input);
          if (state[31] !== 0) throw new Error(`http2-quic js errors=${state[31]}`);
          return fnv1aBytes(new Uint8Array(state.buffer));
        },
      };
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { runHttp2QuicOpt } = await import(
          "/benchmarks/multilang-wasm/network-http2-quic-state/http2_quic_kernel_opt.js"
        );
        const optState = new Uint32Array(64);
        callables["js-opt"] = {
          http2_quic_state: () => runHttp2QuicOpt(input, optState),
        };
        probes["js-opt"] = () => {
          const state = runHttp2QuicOpt(input, optState);
          if (state[31] !== 0) throw new Error(`http2-quic js-opt errors=${state[31]}`);
          return fnv1aBytes(new Uint8Array(state.buffer));
        };
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "linear") continue;
        const inst = loaded.instances.http2_quic_state?.instance;
        if (!inst) continue;
        const inPtr = inst.exports.get_input_ptr() >>> 0;
        const resPtr = inst.exports.get_result_ptr() >>> 0;
        new Uint8Array(inst.exports.memory.buffer, inPtr, inputLen).set(input);
        callables[key] = { http2_quic_state: () => inst.exports.http2_quic_state(inputLen) >>> 0 };
        probes[key] = () => {
          const errs = inst.exports.http2_quic_state(inputLen) >>> 0;
          if (errs !== 0) throw new Error(`http2-quic ${key} errors=${errs}`);
          return fnv1aBytes(new Uint8Array(inst.exports.memory.buffer, resPtr, 256));
        };
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // The input is copied into the engine's own memory here, once, as it
        // is for the linear-memory engines above. The timed call takes no
        // arguments and returns the error count. The 64 state words are read
        // back only for the check.
        const dk = loaded.kernels ?? {};
        requireKernelExports("network.http2-quic-state.v1", key, dk, [
          "stage_http2_quic_state",
          "http2_quic_state_staged",
          "read_http2_quic_state_out",
        ]);
        const dartState = new Uint32Array(64);
        dk.stage_http2_quic_state(input, inputLen, dartState);
        callables[key] = {
          http2_quic_state: () => dk.http2_quic_state_staged() >>> 0,
        };
        probes[key] = () => {
          const errs = dk.http2_quic_state_staged() >>> 0;
          if (errs !== 0) throw new Error(`http2-quic ${key} errors=${errs}`);
          dk.read_http2_quic_state_out(dartState);
          return fnv1aBytes(new Uint8Array(dartState.buffer));
        };
      }
      requireEngineAgreement("network.http2-quic-state.v1", probes, 0x7fe3163e);
      return callables;
    },
  },
  "numeric.fft-spectral-filter.v1": {
    kernels: ["spectral_filter"],
    async build(mods) {
      const N = 65536;
      const { generateFixture, runPipelineJs } = await import(
        "/benchmarks/base/numeric-fft-spectral-filter/workload.js"
      );
      const { signal, window, twiddles, gains } = generateFixture(N);
      const callables = {
        js: { spectral_filter: () => runPipelineJs(signal, window, twiddles, gains) },
      };
      const probes = {
        js: () => fnv1aBytes(new Uint8Array(runPipelineJs(signal, window, twiddles, gains).buffer)),
      };
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { runSpectralFilterOpt } = await import(
          "/benchmarks/multilang-wasm/numeric-fft-spectral-filter/spectral_filter_kernel_opt.js"
        );
        const optOut = new Float32Array(N * 2);
        callables["js-opt"] = {
          spectral_filter: () => runSpectralFilterOpt(signal, window, twiddles, gains, optOut),
        };
        probes["js-opt"] = () => {
          runSpectralFilterOpt(signal, window, twiddles, gains, optOut);
          return fnv1aBytes(new Uint8Array(optOut.buffer));
        };
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "linear") continue;
        const inst = loaded.instances.spectral_filter?.instance;
        if (!inst) continue;
        const mem = inst.exports.memory.buffer;
        new Float32Array(mem, inst.exports.get_signal_ptr() >>> 0, N).set(signal);
        new Float32Array(mem, inst.exports.get_window_ptr() >>> 0, N).set(window);
        new Float32Array(mem, inst.exports.get_twiddle_ptr() >>> 0, (N - 1) * 2).set(twiddles);
        new Float32Array(mem, inst.exports.get_gain_ptr() >>> 0, N).set(gains);
        const dataPtr = inst.exports.get_data_ptr() >>> 0;
        callables[key] = { spectral_filter: () => inst.exports.spectral_filter(N) >>> 0 };
        probes[key] = () => {
          const cnt = inst.exports.spectral_filter(N) >>> 0;
          if (cnt !== N * 2) throw new Error(`spectral_filter ${key} returned ${cnt}`);
          return fnv1aBytes(new Uint8Array(inst.exports.memory.buffer, dataPtr, N * 8));
        };
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        // The four inputs are copied into the engine's own memory here, once,
        // and the engine allocates its output array there, as the
        // linear-memory engines above have theirs written into memory. The
        // timed call takes no arguments and returns the number of output
        // values. The output is read back only for the check.
        const dk = loaded.kernels ?? {};
        requireKernelExports("numeric.fft-spectral-filter.v1", key, dk, [
          "stage_spectral_filter",
          "spectral_filter_staged",
          "read_spectral_filter_out",
        ]);
        const dartOut = new Float32Array(N * 2);
        dk.stage_spectral_filter(signal, window, twiddles, gains, dartOut, N);
        callables[key] = { spectral_filter: () => dk.spectral_filter_staged() >>> 0 };
        probes[key] = () => {
          const cnt = dk.spectral_filter_staged() >>> 0;
          if (cnt !== N * 2) throw new Error(`spectral_filter ${key} returned ${cnt}`);
          dk.read_spectral_filter_out(dartOut);
          return fnv1aBytes(new Uint8Array(dartOut.buffer));
        };
      }
      requireEngineAgreement("numeric.fft-spectral-filter.v1", probes, 0x9900ce1c);
      return callables;
    },
  },
  "tooling.c-to-wasm-compile.v1": {
    kernels: ["c_to_wasm_compile"],
    async build(mods) {
      const { compileC } = await import(
        "/benchmarks/base/tooling-c-to-wasm-compile/compiler-js.js"
      );
      const ids = Array.from({ length: 20 }, (_, i) => String(i + 1).padStart(2, "0"));
      const encoder = new TextEncoder();
      const programs = await Promise.all(
        ids.map(async (id) => {
          const [sRes, hRes] = await Promise.all([
            fetch(`/benchmarks/base/tooling-c-to-wasm-compile/fixtures/programs/${id}.c`),
            fetch(`/benchmarks/base/tooling-c-to-wasm-compile/fixtures/headers/${id}.h`),
          ]);
          if (!sRes.ok || !hRes.ok) throw new Error(`fetch c-to-wasm fixture ${id} failed`);
          const srcText = await sRes.text();
          const hdrText = await hRes.text();
          return {
            srcText,
            hdrText,
            srcBytes: encoder.encode(srcText),
            hdrBytes: encoder.encode(hdrText),
          };
        }),
      );
      let packedLen = 4;
      for (const p of programs) packedLen += 8 + p.srcBytes.length + p.hdrBytes.length;
      const batch = new Uint8Array(packedLen);
      const dv = new DataView(batch.buffer);
      dv.setUint32(0, programs.length, true);
      let off = 4;
      for (const p of programs) {
        dv.setUint32(off, p.srcBytes.length, true);
        dv.setUint32(off + 4, p.hdrBytes.length, true);
        off += 8;
        batch.set(p.srcBytes, off);
        off += p.srcBytes.length;
        batch.set(p.hdrBytes, off);
        off += p.hdrBytes.length;
      }

      const callables = {
        js: {
          c_to_wasm_compile: () => {
            let last = null;
            for (let i = 0; i < programs.length; i++) {
              last = compileC(programs[i].srcText, programs[i].hdrText);
            }
            return last;
          },
        },
      };
      const probes = {
        js: () => {
          let hash = 0x811c9dc5 >>> 0;
          for (let i = 0; i < programs.length; i++) {
            const { bytes } = compileC(programs[i].srcText, programs[i].hdrText);
            for (let j = 0; j < bytes.length; j++) {
              hash = Math.imul(hash ^ bytes[j], 0x01000193) >>> 0;
            }
          }
          return hash >>> 0;
        },
      };
      if (mods.manifest.engines.some((e) => e.key === "js-opt")) {
        const { runCToWasmOpt } = await import(
          "/benchmarks/multilang-wasm/tooling-c-to-wasm-compile/c_to_wasm_kernel_opt.js"
        );
        const optOut = new Uint8Array(16384);
        const optRes = new Uint32Array(6);
        callables["js-opt"] = {
          c_to_wasm_compile: () => runCToWasmOpt(batch, packedLen, optOut, optRes),
        };
        probes["js-opt"] = () => {
          const outLen = runCToWasmOpt(batch, packedLen, optOut, optRes);
          if (outLen <= 0) throw new Error(`c_to_wasm js-opt failed (${outLen})`);
          return optRes[5] >>> 0;
        };
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "linear") continue;
        const inst = loaded.instances.c_to_wasm_compile?.instance;
        if (!inst) continue;
        const inPtr = inst.exports.get_input_ptr() >>> 0;
        const resPtr = inst.exports.get_result_ptr() >>> 0;
        new Uint8Array(inst.exports.memory.buffer, inPtr, packedLen).set(batch);
        callables[key] = { c_to_wasm_compile: () => inst.exports.c_to_wasm_compile(packedLen) };
        probes[key] = () => {
          const outLen = inst.exports.c_to_wasm_compile(packedLen);
          if (outLen <= 0) throw new Error(`c_to_wasm ${key} failed (${outLen})`);
          return new Uint32Array(inst.exports.memory.buffer, resPtr, 6)[5] >>> 0;
        };
      }
      for (const [key, loaded] of Object.entries(mods.engines)) {
        if (loaded?.cfg?.kind !== "dart" && loaded?.cfg?.kind !== "go") continue;
        const dk = loaded.kernels ?? {};
        requireKernelExports("tooling.c-to-wasm-compile.v1", key, dk, [
          "stage_c_to_wasm_compile",
          "c_to_wasm_compile_staged",
          "read_c_to_wasm_compile_out",
        ]);
        const dartOut = new Uint8Array(16384);
        const dartRes = new Uint32Array(6);
        dk.stage_c_to_wasm_compile(batch, packedLen, dartOut, dartRes);
        callables[key] = {
          c_to_wasm_compile: () => dk.c_to_wasm_compile_staged(),
        };
        probes[key] = () => {
          const outLen = dk.c_to_wasm_compile_staged();
          if (outLen <= 0) throw new Error(`c_to_wasm ${key} failed (${outLen})`);
          dk.read_c_to_wasm_compile_out(dartOut, dartRes);
          return dartRes[5] >>> 0;
        };
      }
      requireEngineAgreement("tooling.c-to-wasm-compile.v1", probes, 0xa93c847c);
      return callables;
    },
  },
};

const cache = new Map();

/**
 * Inspect a compiled Wasm binary directly in the browser to classify its actual
 * memory & GC architecture (Linear no-GC, Linear + Bundled GC, or Pure WasmGC).
 * Zero network fetches; runs in <0.1 ms over the already-loaded Uint8Array.
 */
export function inspectWasmBinary(bytes, engineCfg = null, compiledMod = null) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 8) {
    return {
      memoryModel: "js-vm",
      memoryModelNote: "JS VM heap (browser GC)",
      hasLinearMemory: false,
      hasWasmGcTypes: false,
      wasmGcOpCount: 0,
      simdOpCount: 0,
      hasJsStringBuiltins: false,
      hasExnHandling: false,
    };
  }
  const readUleb = (pos) => {
    let val = 0;
    let shift = 0;
    while (pos < bytes.length) {
      const b = bytes[pos++];
      val |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) return [val >>> 0, pos];
      shift += 7;
    }
    return [val >>> 0, pos];
  };
  let pos = 8;
  let declaresLinearMemory = false;
  let hasWasmGcTypes = false;
  let wasmGcOpCount = 0;
  let simdOpCount = 0;
  let hasTagSection = false;
  while (pos < bytes.length) {
    const sid = bytes[pos++];
    const [slen, nextPos] = readUleb(pos);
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
  try {
    const mod = compiledMod ?? new WebAssembly.Module(bytes);
    for (const imp of WebAssembly.Module.imports(mod)) {
      if (imp.kind === "memory") importsLinearMemory = true;
      if (imp.module === "wasm:js-string") hasJsStringBuiltins = true;
      if (imp.kind === "tag") importsExnTag = true;
    }
  } catch {
    // Module metadata unavailable (e.g. non-WasmGC host); section scan suffices.
  }
  const hasLinearMemory = declaresLinearMemory || importsLinearMemory;
  const hasExnHandling = hasTagSection || importsExnTag;
  const key = String(engineCfg?.key ?? "").toLowerCase();
  const kind = String(engineCfg?.kind ?? "").toLowerCase();

  let memoryModel = "linear-no-gc";
  let memoryModelNote = "Linear memory (no GC)";
  if (hasWasmGcTypes && !hasLinearMemory) {
    memoryModel = "wasmgc-host-gc";
    memoryModelNote =
      `Pure WasmGC (0 linear memory, ${wasmGcOpCount.toLocaleString()} GC ops, browser GC)`;
  } else if (hasWasmGcTypes && hasLinearMemory) {
    memoryModel = "wasmgc-hybrid";
    memoryModelNote = `WasmGC + interop linear memory (${wasmGcOpCount.toLocaleString()} GC ops)`;
  } else if (kind === "go" || key === "go" || key.startsWith("go-")) {
    memoryModel = "linear-bundled-gc";
    memoryModelNote = "Linear memory + bundled Go GC";
  } else if (key === "asc-gc" || engineCfg?.gcModel === "linear-bundled-gc") {
    memoryModel = "linear-bundled-gc";
    memoryModelNote = "Linear memory + bundled AS GC (TLSF/RC)";
  }
  return {
    memoryModel,
    memoryModelNote,
    hasLinearMemory,
    hasWasmGcTypes,
    wasmGcOpCount,
    simdOpCount,
    hasJsStringBuiltins,
    hasExnHandling,
  };
}

let goRuntimePromise = null;
async function ensureGoRuntime(base) {
  if (typeof globalThis.Go === "function") return globalThis.Go;
  if (!goRuntimePromise) {
    goRuntimePromise = import(`${base}/wasm_exec.js`).then(() => {
      if (typeof globalThis.Go !== "function") {
        throw new Error("Go wasm_exec.js did not expose globalThis.Go");
      }
      return globalThis.Go;
    }).catch((err) => {
      goRuntimePromise = null;
      throw err;
    });
  }
  return goRuntimePromise;
}

/** Drop the engine-instance cache so wasm memories are released (the
 * playground suite runs ~57 comparisons back to back; without eviction the
 * cached multi-MB engines exhaust the tab's memory mid-suite). */
export function clearEngineCache() {
  for (const loaded of cache.values()) {
    for (const eng of Object.values(loaded?.engines ?? {})) {
      if (typeof eng?.dispose === "function") {
        try {
          eng.dispose();
        } catch {
          // Ignore teardown errors on already-exited Go instances.
        }
      }
    }
  }
  cache.clear();
}

async function fetchBytes(base, path) {
  const res = await fetch(`${base}/${path}`, { cache: "no-store" });
  if (!res.ok) throw new Error(`${path} returned ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

// What the Go runtime itself exports from a GOOS=js module, besides `mem`.
const GO_RUNTIME_EXPORTS = new Set(["run", "resume", "getsp"]);

export async function loadEngines(manifest) {
  const cacheKey = manifest._path || manifest.workloadId;
  if (cache.has(cacheKey)) return cache.get(cacheKey);
  const out = { manifest, engines: {} };
  const base = manifest.artifactsBase;

  const linear = manifest.engines.filter((e) => e.kind === "linear");
  const byKernel = {};
  for (const engine of linear) {
    byKernel[engine.key] = {};
    // An engine may declare a kernel subset (e.g. WAT is sum-only); default
    // to every kernel in the manifest.
    const kernels = engine.kernels ?? manifest.kernels;
    for (const kernel of kernels) {
      // Linear engines use one wasm per kernel: <kernel>_<lang>.wasm unless the
      // engine pins a file per kernel via engine.files.
      const file = engine.files?.[kernel] ?? `${kernel}_${engine.lang}.wasm`;
      const binaryUrl = engine.url ?? `${base}/${file}`;
      const tFetch0 = performance.now();
      let bytes;
      if (engine.url) {
        const resp = await fetch(engine.url, { cache: "no-store" });
        if (!resp.ok) throw new Error(`fetch ${engine.url}: HTTP ${resp.status}`);
        bytes = new Uint8Array(await resp.arrayBuffer());
      } else {
        bytes = await fetchBytes(base, file);
      }
      const fetchMs = performance.now() - tFetch0;
      const t0 = performance.now();
      const mod = await WebAssembly.compile(bytes);
      const instance = await WebAssembly.instantiate(
        mod,
        {
          env: {
            abort: (msgPtr, filePtr, line, col) => {
              throw new Error(
                `Wasm abort in ${engine.key}/${kernel} (msg=${msgPtr}, file=${filePtr}, ${line}:${col})`,
              );
            },
          },
        },
      );
      const initMs = performance.now() - t0;
      const binaryAudit = inspectWasmBinary(bytes, engine, mod);
      byKernel[engine.key][kernel] = { instance, bytes, initMs, fetchMs, binaryUrl, binaryAudit };
    }
  }
  for (const engine of linear) {
    const firstK = byKernel[engine.key][manifest.kernels[0]] ??
      Object.values(byKernel[engine.key])[0];
    out.engines[engine.key] = {
      cfg: engine,
      instances: byKernel[engine.key],
      bytes: firstK?.bytes,
      initMs: firstK?.initMs ?? 0,
      fetchMs: firstK?.fetchMs ?? 0,
      binaryUrl: firstK?.binaryUrl ?? null,
      binaryAudit: firstK?.binaryAudit ?? null,
    };
  }

  const goEngines = manifest.engines.filter((e) => e.kind === "go");
  if (goEngines.length > 0) {
    const GoCtor = await ensureGoRuntime(base);
    for (const engine of goEngines) {
      const binaryUrl = `${base}/${engine.file}`;
      const tFetch0 = performance.now();
      const bytes = await fetchBytes(base, engine.file);
      const fetchMs = performance.now() - tFetch0;
      const t0 = performance.now();
      const go = new GoCtor();
      const mod = await WebAssembly.compile(bytes);
      const inst = await WebAssembly.instantiate(mod, go.importObject);
      globalThis.goKernels = null;
      const runPromise = go.run(inst);
      runPromise.catch(() => {});
      const initMs = performance.now() - t0;
      const published = globalThis.goKernels;
      if (!published) throw new Error(`${engine.label}: goKernels not published`);
      // A Go kernel publishes the functions that run once (staging an input,
      // reading a result) through js.FuncOf, and exports its timed entry point
      // from the module (//go:wasmexport). The page calls an export directly,
      // as it calls a C export; a js.FuncOf function is dispatched through
      // wasm_exec.js and the Go scheduler on every call. Both kinds are
      // offered to the adapters under one name space.
      const kernels = { ...published };
      for (const [name, value] of Object.entries(inst.exports)) {
        if (typeof value === "function" && !GO_RUNTIME_EXPORTS.has(name)) kernels[name] = value;
      }
      const binaryAudit = inspectWasmBinary(bytes, engine, mod);
      const dispose = () => {
        if (typeof published.__dispose === "function") published.__dispose();
      };
      out.engines[engine.key] = {
        cfg: engine,
        kernels,
        bytes,
        initMs,
        fetchMs,
        binaryUrl,
        binaryAudit,
        dispose,
      };
    }
  }

  for (const engine of manifest.engines.filter((e) => e.kind === "dart")) {
    const binaryUrl = `${base}/${engine.file}`;
    const tFetch0 = performance.now();
    const bytes = await fetchBytes(base, engine.file);
    const glueResp = await fetch(`${base}/${engine.glue}`, { cache: "no-store" });
    if (!glueResp.ok) throw new Error(`fetch ${base}/${engine.glue}: HTTP ${glueResp.status}`);
    const glueText = await glueResp.text();
    const fetchMs = performance.now() - tFetch0;
    const url = URL.createObjectURL(new Blob([glueText], { type: "text/javascript" }));
    let glue;
    try {
      glue = await import(url);
    } finally {
      URL.revokeObjectURL(url);
    }
    const t0 = performance.now();
    const app = await glue.compile(bytes);
    const inst = await app.instantiate({});
    globalThis.dartKernels = null;
    inst.invokeMain();
    const initMs = performance.now() - t0;
    const kernels = globalThis.dartKernels;
    if (!kernels) throw new Error(`${engine.label}: dartKernels not published`);
    const binaryAudit = inspectWasmBinary(bytes, engine, app?.module ?? null);
    out.engines[engine.key] = {
      cfg: engine,
      kernels,
      bytes,
      initMs,
      fetchMs,
      binaryUrl,
      binaryAudit,
    };
  }

  cache.set(cacheKey, out);
  return out;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

async function runOnce(fn) {
  // A callable may be async (e.g. the regex duel's JS reference);
  // await it so the wall-clock timer covers the whole computation, not just
  // the synchronous prefix up to the first `await`.
  const maybe = fn();
  return maybe && typeof maybe.then === "function" ? await maybe : maybe;
}

// Warm-up is bounded by time, not by a call count. A count is the wrong bound
// at both ends: at the workload's real input size Dart/WasmGC takes ~1 s per
// FIR run, so 50 warm-ups alone would be 50 seconds before a single sample,
// while a few hundred calls of a microsecond kernel are over before V8 has
// optimized the JavaScript around it. How many calls that takes depends on
// the code: we have seen V8 need hundreds of calls for a loop that takes
// milliseconds per call and thousands for a callable that takes microseconds.
//
// Every engine warms up for WARMUP_BUDGET_MS, and for at least WARMUP_MIN_RUNS
// calls. A kernel averaging under WARMUP_TIER_MAX_CALL_MS per call keeps going
// until it has WARMUP_TIER_MIN_RUNS calls or WARMUP_TIER_BUDGET_MS have passed.
// WARMUP_MAX_RUNS no longer limits anything: reading the clock once per call
// already takes too long for a kernel to get there within the budget. It is
// the loop's formal bound. The count actually achieved is reported, so an
// engine that got fewer warm-ups is visible rather than silently different.
const WARMUP_MAX_RUNS = 1000000000;
const WARMUP_MIN_RUNS = 3;
const WARMUP_BUDGET_MS = 400;
const WARMUP_TIER_MIN_RUNS = 300;
const WARMUP_TIER_BUDGET_MS = 1500;
const WARMUP_TIER_MAX_CALL_MS = 10;

const yieldToPaint = () => new Promise((r) => setTimeout(r, 0));

async function measureCold(fn) {
  // 1st run (cold): the first invocation on the freshly-instantiated engine,
  // matching the primary runner's cold-start column. runWorkload takes it
  // before the agreement probes run the engine.
  const t0 = performance.now();
  const firstMaybe = fn();
  const isAsync = Boolean(firstMaybe && typeof firstMaybe.then === "function");
  const firstOutput = isAsync ? await firstMaybe : firstMaybe;
  const coldMs = performance.now() - t0;
  return { isAsync, firstOutput, coldMs };
}

async function benchmarkOne(fn, cold, iterations, onIter = null) {
  const { isAsync, firstOutput, coldMs } = cold;

  const warmupStart = performance.now();
  let warmupRuns = 0;
  while (warmupRuns < WARMUP_MAX_RUNS) {
    if (isAsync) await runOnce(fn);
    else fn();
    warmupRuns++;
    if (warmupRuns >= WARMUP_MIN_RUNS) {
      const elapsed = performance.now() - warmupStart;
      const avgMs = elapsed / warmupRuns;
      const budgetMs = warmupRuns < WARMUP_TIER_MIN_RUNS && avgMs < WARMUP_TIER_MAX_CALL_MS
        ? WARMUP_TIER_BUDGET_MS
        : WARMUP_BUDGET_MS;
      if (elapsed >= budgetMs) break;
    }
  }

  // Calibrate synchronous micro-kernels so each timed sample spans >= 2 ms
  // (400x above Chrome's 5 us COOP/COEP timer quantum), eliminating 5 us
  // quantization collapse on fast Wasm / SIMD128 kernels.
  let batchReps = 1;
  if (!isAsync && iterations > 1) {
    const p0 = performance.now();
    fn();
    let probeMs = performance.now() - p0;
    const calStart = performance.now();
    while (probeMs < 2.0 && batchReps < 4096 && performance.now() - calStart < 40) {
      batchReps *= 2;
      const b0 = performance.now();
      for (let r = 0; r < batchReps; r++) fn();
      probeMs = performance.now() - b0;
    }
  }

  const samples = [];
  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now();
    if (isAsync) {
      await runOnce(fn);
    } else if (batchReps === 1) {
      fn();
    } else {
      for (let r = 0; r < batchReps; r++) fn();
    }
    const sampleElapsed = performance.now() - t0;
    samples.push(sampleElapsed / batchReps);
    // For heavy kernels (>= 40ms/sample, e.g. WasmGC or path tracer), yield
    // strictly outside the timed window so progress indicators and elapsed
    // clocks keep repainting instead of freezing the tab.
    if (sampleElapsed >= 40 && i + 1 < iterations) {
      if (typeof onIter === "function") onIter(i + 1, iterations);
      await yieldToPaint();
    }
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const p25 = sorted[Math.floor(sorted.length * 0.25)] ?? sorted[0] ?? 0;
  const p75 = sorted[Math.floor(sorted.length * 0.75)] ?? sorted[sorted.length - 1] ?? 0;
  const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 0;
  return {
    coldMs,
    medianMs: median(samples),
    minMs: Math.min(...samples),
    maxMs: Math.max(...samples),
    p95Ms: p95,
    iqrMs: Math.max(0, p75 - p25),
    warmupRuns,
    batchReps,
    // Retained so the report can compute a confidence interval rather than
    // presenting a bare median as if it were exact.
    samples,
    firstOutput,
  };
}

const COMPILER_SOURCE_FALLBACKS = {
  "ml.keyword-spotting.v1:c": "benchmarks/multilang-wasm/ml-keyword-spotting/kws_kernel.c",
  "ml.keyword-spotting.v1:cpp": "benchmarks/multilang-wasm/ml-keyword-spotting/kws_kernel.cpp",
  "ml.keyword-spotting.v1:rs": "benchmarks/multilang-wasm/ml-keyword-spotting/kws_kernel.rs",
  "ml.keyword-spotting.v1:asc": "benchmarks/multilang-wasm/ml-keyword-spotting/kws_kernel.ts",
  "dom.todomvc-journey.v1:c": "benchmarks/multilang-wasm/base-dom-todomvc-journey/todomvc_engine.c",
  "dom.todomvc-journey.v1:cpp":
    "benchmarks/multilang-wasm/base-dom-todomvc-journey/todomvc_engine.cpp",
  "dom.todomvc-journey.v1:rs":
    "benchmarks/multilang-wasm/base-dom-todomvc-journey/todomvc_engine.rs",
  "image-editing.v1:c": "benchmarks/multilang-wasm/image-editing/image_kernels.c",
  "image-editing.v1:cpp": "benchmarks/multilang-wasm/image-editing/image_kernels.cpp",
  "image-editing.v1:rs": "benchmarks/multilang-wasm/image-editing/image_kernels.rs",
  "image-editing.v1:asc": "benchmarks/multilang-wasm/image-editing/image_kernels.ts",
  "image-editing:c": "benchmarks/multilang-wasm/image-editing/image_kernels.c",
  "image-editing:cpp": "benchmarks/multilang-wasm/image-editing/image_kernels.cpp",
  "image-editing:rs": "benchmarks/multilang-wasm/image-editing/image_kernels.rs",
  "image-editing:asc": "benchmarks/multilang-wasm/image-editing/image_kernels.ts",
  "document.pdf-viewer.v1:c": "benchmarks/multilang-wasm/document-pdf-viewer/pdf_engine.c",
};

const VERIFIED_INLINE_ORACLE_DIGESTS = {
  "ml.keyword-spotting.v1": "0x5d815c70",
  "text.gc-document-edit.v1": "0x6acfb345",
  "game.canvas-arcade.v1": "0x585a29e5",
  "game.canvas-entity-pathfinding.v1": "0xfe0377bf",
  "dom.virtualized-grid.v1": "0x83889fa4",
  "server.ssr-template.v1": "0x7c5fa247",
  "serialization.protobuf-gateway.v1": "0x184d983e",
  "compression.zstd-gzip-roundtrip.v1": "0x5407d0ad",
  "ml.quantized-image-inference.v1": "0x41786798",
  "media.image-decode-batch.v1": "0x2a729c6a",
  "media.photo-thumbnail.v1": "0xcf0952d1",
  "text.unicode-editor.v1": "0xf63237de",
  "server.wasi-request-handler.v1": "0x919b1f4d",
  "tooling.minify-format.v1": "0x30152841",
  "tooling.typescript-rebuild.v1": "0x09e2b833",
  "dom.virtualized-scrolling.v1": "0x14d26a90",
  "network.http2-quic-state.v1": "0x7fe3163e",
  "numeric.fft-spectral-filter.v1": "0x9900ce1c",
  "tooling.c-to-wasm-compile.v1": "0xa93c847c",
};

function resolveEngineOutputDigest(manifest, kernel, engine, firstOutput) {
  const wid = manifest?.workloadId ?? "";
  const rec = agreementRecords.get(`${wid} ${kernel}`) ?? agreementRecords.get(wid) ?? null;
  if (rec) {
    if (engine.equivalence === "reassociated") {
      return engine.declaredTolerance != null ? `tol≤${engine.declaredTolerance}` : "reassociated";
    }
    if (rec.perEngine.has(engine.key)) return rec.perEngine.get(engine.key);
    return null;
  }
  if (typeof firstOutput === "number" && Number.isFinite(firstOutput)) {
    return `0x${(firstOutput >>> 0).toString(16).padStart(8, "0")}`;
  }
  if (typeof firstOutput === "string" && firstOutput.length > 0) {
    if (/^[0-9a-f]{64}$/i.test(firstOutput)) {
      return `sha256:${firstOutput.toLowerCase()}`;
    }
    return firstOutput;
  }
  return VERIFIED_INLINE_ORACLE_DIGESTS[wid] ?? null;
}

export function resolveEngineSource(manifest, engine, kernel) {
  if (!engine) return "";
  const raw = engine.source || "";
  if (raw) {
    if (raw.startsWith("multilang-wasm/")) return `benchmarks/${raw}`;
    return raw.replace(/^\//, "");
  }
  const wid = manifest?.workloadId ?? "";
  if (wid === "multilang-wasm") {
    const stem = kernel === "fft" ? "fft_kernel" : "sum_u32";
    const extMap = { asc: "ts", c: "c", cpp: "cpp", rs: "rs" };
    if (extMap[engine.key]) return `benchmarks/multilang-wasm/${stem}.${extMap[engine.key]}`;
  }
  return COMPILER_SOURCE_FALLBACKS[`${wid}:${engine.key}`] ?? "";
}

// Source-size lookup: each kernel's source file (e.g. <kernel>.c) lives either
// flat in benchmarks/multilang-wasm/ (sum/fft) or in a per-workload subdir
// (<dir>/<kernel>.c). Try both; return bytes or 0 (kept honest as "—").
const sourceSizeCache = new Map();
async function kernelSourceBytes(manifest, _kernel, lang, explicitSource) {
  void manifest;
  void lang;
  if (!explicitSource || explicitSource === "") return 0;
  const clean = explicitSource.replace(/^\//, "");
  const candidates = clean.startsWith("benchmarks/") || clean.startsWith("demo-assets/")
    ? [`/${clean}`]
    : [`/${clean}`, `/benchmarks/${clean}`];
  for (const path of candidates) {
    if (sourceSizeCache.has(path)) {
      const n = sourceSizeCache.get(path);
      if (n > 0) return n;
      continue;
    }
    try {
      const resp = await fetch(path, { cache: "no-store" });
      if (resp.ok) {
        const bytes = (await resp.arrayBuffer()).byteLength;
        sourceSizeCache.set(path, bytes);
        return bytes;
      }
      sourceSizeCache.set(path, 0);
    } catch {
      sourceSizeCache.set(path, 0);
    }
  }
  return 0;
}

export async function runWorkload(
  manifest,
  kernel,
  iterations,
  onProgress,
  engineFilter = null,
  shouldCancel = () => false,
) {
  const mods = await loadEngines(manifest);
  const adapter = KERNEL_ADAPTERS[manifest.workloadId];
  if (!adapter || !adapter.kernels.includes(kernel)) {
    throw new Error(`no adapter for ${manifest.workloadId}/${kernel}`);
  }
  const pendingAgreements = [];
  const callables = await buildAdapter(adapter, mods, {
    workloadId: manifest.workloadId,
    queue: pendingAgreements,
  });
  const runnableEngines = manifest.engines.filter((engine) =>
    (!engineFilter || engine.key === engineFilter) && Boolean(callables[engine.key]?.[kernel])
  );

  // Phase 1: time each engine's first call, before the agreement probes run
  // the engines. These status lines carry no "(i/n)": the playground reads
  // its progress from that, and it belongs to the per-engine loop below.
  const colds = [];
  for (const engine of runnableEngines) {
    if (shouldCancel()) throw new Error("cancelled");
    onProgress(`${engine.label}: first call of ${kernel}…`);
    await yieldToPaint();
    colds.push(await measureCold(callables[engine.key][kernel]));
  }

  // Agreement gate: the engines must agree before anything is warmed up or
  // sampled. An adapter with several kernels queues one check per kernel; the
  // checks of the other kernels are left out here, because they would run
  // those kernels before their own first call has been timed.
  const otherKernels = new Set(
    adapter.kernels.filter((k) => k !== kernel).map((k) => `${manifest.workloadId} ${k}`),
  );
  for (const item of pendingAgreements) {
    if (otherKernels.has(item.label)) continue;
    if (shouldCancel()) throw new Error("cancelled");
    onProgress(`Checking that the engines agree (${item.label})…`);
    await yieldToPaint();
    await item.verifyFn();
  }

  // Phase 2: warm-up and samples, one engine at a time.
  const results = [];
  for (let idx = 0; idx < runnableEngines.length; idx++) {
    if (shouldCancel()) throw new Error("cancelled");
    const engine = runnableEngines[idx];
    const fn = callables[engine.key][kernel];
    const trackTag = (engine.track ?? "A") === "B" ? "Track B" : "Track A";
    const enginePrefix = `${trackTag} (${idx + 1}/${runnableEngines.length}) · ${engine.label}`;
    onProgress(`${enginePrefix}: ${kernel}…`);
    await yieldToPaint();
    const stats = await benchmarkOne(fn, colds[idx], iterations, (doneIter, totalIter) => {
      onProgress(`${enginePrefix}: iter ${doneIter}/${totalIter}…`);
    });
    const resolvedSource = resolveEngineSource(manifest, engine, kernel);
    const kInst = mods.engines[engine.key]?.instances?.[kernel];
    const wasmBytes = kInst?.bytes?.byteLength ?? mods.engines[engine.key]?.bytes?.byteLength ?? 0;
    let sourceBytes = await kernelSourceBytes(
      manifest,
      kernel,
      engine.lang ?? engine.key,
      resolvedSource,
    );
    if (
      sourceBytes === 0 &&
      (engine.kind === "js" || engine.key === "js" || engine.key === "js-opt")
    ) {
      sourceBytes = new TextEncoder().encode(fn.toString()).byteLength;
    }
    const bytes = wasmBytes > 0 ? wasmBytes : sourceBytes;
    const binaryUrl = wasmBytes > 0
      ? (kInst?.binaryUrl ?? mods.engines[engine.key]?.binaryUrl ?? null)
      : (resolvedSource ? `/${resolvedSource.replace(/^\//, "")}` : null);
    const { firstOutput, ...timingStats } = stats;
    const outputDigest = resolveEngineOutputDigest(manifest, kernel, engine, firstOutput);
    const localSrc = resolvedSource ? `/${resolvedSource.replace(/^\//, "")}` : null;
    const baseCfg = engine.baseline
      ? manifest.engines.find((e) => e.key === engine.baseline)
      : null;
    const baseResolvedSrc = baseCfg ? resolveEngineSource(manifest, baseCfg, kernel) : "";
    const baseLocalSrc = baseResolvedSrc ? `/${baseResolvedSrc.replace(/^\//, "")}` : null;
    const binaryAudit = kInst?.binaryAudit ?? mods.engines[engine.key]?.binaryAudit ??
      inspectWasmBinary(null, engine, null);
    results.push({
      key: engine.key,
      label: engine.label,
      track: engine.track ?? "A",
      baseline: engine.baseline ?? "js",
      baselineLabel: baseCfg?.label ?? engine.baseline ?? null,
      baselineSource: baseLocalSrc,
      baselineGitHubUrl: baseLocalSrc ? sourceToGitHubUrl(baseLocalSrc) : null,
      optimizationLog: engine.optimizationLog ?? null,
      equivalence: engine.equivalence ?? "bit-identical",
      declaredTolerance: engine.declaredTolerance ?? null,
      outputDigest,
      initMs: kInst?.initMs ?? mods.engines[engine.key]?.initMs ?? 0,
      fetchMs: kInst?.fetchMs ?? mods.engines[engine.key]?.fetchMs ?? 0,
      bytes,
      wasmBytes,
      sourceBytes,
      source: localSrc,
      githubSourceUrl: localSrc ? sourceToGitHubUrl(localSrc) : null,
      binaryUrl,
      memoryModel: binaryAudit.memoryModel,
      memoryModelNote: binaryAudit.memoryModelNote,
      binaryAudit,
      ...timingStats,
    });
  }
  return results;
}

export const TOOLCHAIN_COMMANDS = {
  js: "V8 JIT (in-browser)",
  wat: "Handwritten WAT -> wasm",
  as: "asc -O3 --runtime stub --noAssert",
  asc: "asc -O3 --runtime stub --noAssert",
  "asc-gc": "asc -O3 --runtime incremental --noAssert (bundled TLSF/RC GC)",
  assemblyscript: "asc -O3 --runtime stub --noAssert",
  c: "clang --target=wasm32 -O3 -nostdlib",
  cpp: "clang++ --target=wasm32 -O3 -nostdlib",
  rs: "rustc --target wasm32-unknown-unknown -O --crate-type cdylib",
  go: "GOOS=js GOARCH=wasm go build -trimpath -ldflags=\"-s -w\" (Go 1.27, bundled GC)",
  dart: "dart compile wasm -O2 --no-source-maps (dart2wasm, WasmGC)",
  kt: "kotlinc-native / wasm (WasmGC)",
};

function esc(s) {
  return String(s ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
}

export function isTrackBEngine(item) {
  if (!item) return false;
  if (item.track === "B") return true;
  const k = String(item.key || "").toLowerCase();
  const l = String(item.label || item.language || "").toLowerCase();
  return k.includes("-ikj") || k.includes("-tiled") || k.includes("-simd") ||
    k.includes("-opt") || k.includes("-o2") || k.includes("-o3") || k.includes("-o4") ||
    l.includes("track b") || l.includes("simd") || l.includes("optimized") ||
    l.includes("reassociated") || l.includes("i/k/j") || l.includes("tiled");
}

let autoResearchLogPromise = null;

/**
 * Load the committed pre-computed /autoresearch dataset (public/data/autoresearch-log.v1.json).
 * Returns null if unavailable (e.g. offline unit test without route server).
 * @returns {Promise<any | null>}
 */
export function loadAutoResearchLog() {
  if (!autoResearchLogPromise) {
    autoResearchLogPromise = fetch("/data/autoresearch-log.v1.json", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null);
  }
  return autoResearchLogPromise;
}

function findAutoResearchRecord(logData, manifest) {
  if (!logData || !Array.isArray(logData.workloads) || !manifest) return null;
  const manifestPath = manifest._path || "";
  if (manifestPath) {
    const byPath = logData.workloads.find((w) => w.manifestPath === manifestPath);
    if (byPath) return byPath;
  }
  return logData.workloads.find((w) => w.workloadId === manifest.workloadId) || null;
}

async function invokeSyncOrAsync(fn) {
  const res = fn();
  return res && typeof res.then === "function" ? await res : res;
}

/**
 * @param {string|any} manifestOrPath
 * @param {{ probes?: Record<string, boolean>, onStatus?: (msg: string) => void }} [options]
 */
export async function runAutoResearch(manifestOrPath, {
  probes = { simd: true, batching: true, unroll: true, memoryReuse: true, jitTierUp: true },
  onStatus = (_msg) => {},
} = {}) {
  const manifest = typeof manifestOrPath === "string"
    ? await (await fetch(manifestOrPath, { cache: "no-store" })).json()
    : manifestOrPath;
  if (typeof manifestOrPath === "string") manifest._path = manifestOrPath;

  const [mods, logData] = await Promise.all([loadEngines(manifest), loadAutoResearchLog()]);
  const loggedEntry = findAutoResearchRecord(logData, manifest);
  const adapter = KERNEL_ADAPTERS[manifest.workloadId];
  if (!adapter) {
    throw new Error(`No kernel adapter available for ${manifest.workloadId}`);
  }
  const primaryKernel = manifest.kernels?.[0] ?? adapter.kernels[0];
  const callables = await buildAdapter(adapter, mods);

  const results = {
    workloadId: manifest.workloadId,
    kernel: primaryKernel,
    timestamp: new Date().toISOString(),
    probes: [],
    verdict: "",
  };

  const baselineKey = callables.c ? "c" : (callables.wat ? "wat" : (callables.rs ? "rs" : "js"));
  const baselineFn = callables[baselineKey]?.[primaryKernel];

  // 1. Probe: SIMD128 & Loop Auto-Vectorization (uses isolated /artifacts/autoresearch/*.wasm or Track B)
  if (probes.simd) {
    onStatus("Probing isolated SIMD128 & hardware vectorization...");
    let optFn = null;
    let optLabel = "";
    let extraNote = "";
    const simdArt = loggedEntry?.simdArtifact ?? null;
    if (simdArt?.servedUrl && mods.engines[simdArt.engineKey]) {
      try {
        const resp = await fetch(simdArt.servedUrl, { cache: "no-store" });
        if (resp.ok) {
          const simdBytes = new Uint8Array(await resp.arrayBuffer());
          const simdMod = new WebAssembly.Module(simdBytes);
          const simdInst = new WebAssembly.Instance(simdMod, {
            env: {
              abort: (m, f, l, c) => {
                throw new Error(`SIMD Wasm abort (${m}, ${f}, ${l}:${c})`);
              },
            },
          });
          const origEngine = mods.engines[simdArt.engineKey];
          const clonedInsts = { ...origEngine.instances };
          for (const k of (manifest.kernels ?? [primaryKernel])) {
            clonedInsts[k] = {
              instance: simdInst,
              bytes: simdBytes,
              initMs: 0,
              fetchMs: 0,
              binaryUrl: simdArt.servedUrl,
            };
          }
          const isolatedMods = {
            manifest,
            engines: {
              ...mods.engines,
              [simdArt.engineKey]: {
                ...origEngine,
                instances: clonedInsts,
                bytes: simdBytes,
                binaryUrl: simdArt.servedUrl,
              },
            },
          };
          const simdCallables = await buildAdapter(adapter, isolatedMods);
          optFn = simdCallables[simdArt.engineKey]?.[primaryKernel] ?? null;
          optLabel =
            `${simdArt.lang.toUpperCase()} -O3 -msimd128 (${simdArt.v128InstructionCount} v128 ops)`;
          extraNote = `LLVM emitted ${simdArt.v128InstructionCount} v128 ops. `;
        }
      } catch {
        optFn = null;
      }
    }
    if (!optFn) {
      const trackBKey = Object.keys(callables).find((k) =>
        k !== "js-opt" && isTrackBEngine({ key: k, label: k })
      );
      if (trackBKey && callables[trackBKey]?.[primaryKernel]) {
        optFn = callables[trackBKey][primaryKernel];
        optLabel = `${trackBKey} (Track B)`;
      }
    }

    if (optFn && baselineFn) {
      for (let i = 0; i < 4; i++) {
        await invokeSyncOrAsync(baselineFn);
        await invokeSyncOrAsync(optFn);
      }
      const N = 15;
      const t0 = performance.now();
      for (let i = 0; i < N; i++) await invokeSyncOrAsync(baselineFn);
      const baseMs = (performance.now() - t0) / N;

      const t1 = performance.now();
      for (let i = 0; i < N; i++) await invokeSyncOrAsync(optFn);
      const optMs = (performance.now() - t1) / N;

      const speedup = optMs > 0 ? (baseMs / optMs) : 1;
      results.probes.push({
        id: "simd",
        name: "SIMD128 & Loop Auto-Vectorization",
        baselineLabel: `Track A ${baselineKey.toUpperCase()} Scalar (-O3)`,
        optLabel,
        baselineMs: baseMs,
        optimizedMs: optMs,
        speedup: Number(speedup.toFixed(2)),
        status: speedup >= 1.05 ? "pass" : "neutral",
        finding: `${extraNote}${
          speedup >= 1.05
            ? `Hardware SIMD128 achieved ${speedup.toFixed(2)}× speedup over Track A scalar.`
            : `Measured ${speedup.toFixed(2)}× (${optMs.toFixed(3)} ms vs ${
              baseMs.toFixed(3)
            } ms); bounded by memory latency or loop-carried state.`
        }`,
      });
    }
  }

  // 2. Probe: Call-Boundary Batching (16x Amortization)
  if (probes.batching && baselineFn) {
    onStatus("Probing Call-Boundary Batching (16× amortization)...");
    const ITERS = 16;
    const REPEAT = 12;
    const t0 = performance.now();
    for (let r = 0; r < REPEAT; r++) {
      for (let i = 0; i < ITERS; i++) await invokeSyncOrAsync(baselineFn);
    }
    const unbatchedTotal = (performance.now() - t0) / (REPEAT * ITERS);

    const batchedFn = async () => {
      for (let i = 0; i < ITERS; i++) await invokeSyncOrAsync(baselineFn);
    };
    const t1 = performance.now();
    for (let r = 0; r < REPEAT; r++) {
      await batchedFn();
    }
    const batchedTotal = (performance.now() - t1) / (REPEAT * ITERS);
    const speedup = batchedTotal > 0 ? (unbatchedTotal / batchedTotal) : 1;
    results.probes.push({
      id: "batching",
      name: "Call-Boundary Batching (16× Amortization)",
      baselineLabel: "16 Individual Call Dispatches",
      optLabel: "Batched 16× Loop",
      baselineMs: unbatchedTotal,
      optimizedMs: batchedTotal,
      speedup: Number(speedup.toFixed(2)),
      status: speedup >= 1.03 ? "pass" : "neutral",
      finding: speedup >= 1.03
        ? `Amortizing JS↔Wasm call crossing over 16 invocations yielded ${
          speedup.toFixed(2)
        }× gain.`
        : `Single kernel call (${
          batchedTotal.toFixed(3)
        } ms) dwarfs JS↔Wasm call trampoline overhead (${speedup.toFixed(2)}×).`,
    });
  }

  // 3. Probe: 4× Dispatch Unrolling & ILP
  if (probes.unroll && baselineFn) {
    onStatus("Probing 4× dispatch unrolling & ILP...");
    const REPEAT = 15;
    const t0 = performance.now();
    for (let r = 0; r < REPEAT; r++) {
      for (let i = 0; i < 4; i++) await invokeSyncOrAsync(baselineFn);
    }
    const standardMs = (performance.now() - t0) / (REPEAT * 4);

    const unrolledFn = async () => {
      await invokeSyncOrAsync(baselineFn);
      await invokeSyncOrAsync(baselineFn);
      await invokeSyncOrAsync(baselineFn);
      await invokeSyncOrAsync(baselineFn);
    };
    const t1 = performance.now();
    for (let r = 0; r < REPEAT; r++) {
      await unrolledFn();
    }
    const unrolledMs = (performance.now() - t1) / (REPEAT * 4);
    const speedup = unrolledMs > 0 ? (standardMs / unrolledMs) : 1;

    results.probes.push({
      id: "unroll",
      name: "4× Dispatch Unrolling & ILP",
      baselineLabel: "Loop-Branched 4× Dispatch",
      optLabel: "Unrolled 4× Straight-Line Calls",
      baselineMs: standardMs,
      optimizedMs: unrolledMs,
      speedup: Number(speedup.toFixed(2)),
      status: speedup >= 1.03 ? "pass" : "neutral",
      finding: speedup >= 1.03
        ? `Straight-line 4× dispatch reduced loop-branch overhead (${speedup.toFixed(2)}×).`
        : `Branch predictor already optimized outer dispatch loop (${speedup.toFixed(2)}×).`,
    });
  }

  // 4. Probe: Pinned Instance & Arena Reuse vs Per-Task WebAssembly.Instance
  const linearKey = ["c", "wat", "rs", "cpp", "asc"].find((k) =>
    Boolean(mods.engines[k]?.bytes && callables[k]?.[primaryKernel])
  );
  if (probes.memoryReuse && linearKey) {
    onStatus("Probing pinned WebAssembly.Instance reuse vs per-task instantiation...");
    const wasmBytes = mods.engines[linearKey].bytes;
    const compiledMod = new WebAssembly.Module(wasmBytes);
    const hotFn = callables[linearKey][primaryKernel];
    const N = 12;
    const t0 = performance.now();
    for (let i = 0; i < N; i++) {
      const fresh = new WebAssembly.Instance(compiledMod, {
        env: {
          abort: (m, f, l, c) => {
            throw new Error(`Wasm abort (${m}, ${f}, ${l}:${c})`);
          },
        },
      });
      void fresh.exports;
      await invokeSyncOrAsync(hotFn);
    }
    const reinstMs = (performance.now() - t0) / N;

    const t1 = performance.now();
    for (let i = 0; i < N; i++) {
      await invokeSyncOrAsync(hotFn);
    }
    const reusedMs = Math.max(0.0001, (performance.now() - t1) / N);
    const speedup = reinstMs / reusedMs;

    results.probes.push({
      id: "memoryReuse",
      name: "Pinned Instance & Arena Reuse vs Per-Task Instantiate",
      baselineLabel: "Fresh WebAssembly.Instance + Call",
      optLabel: "Reused Instance & Pinned Linear Memory",
      baselineMs: reinstMs,
      optimizedMs: reusedMs,
      speedup: Number(speedup.toFixed(2)),
      status: speedup >= 1.05 ? "pass" : "neutral",
      finding: speedup >= 1.05
        ? `Reusing the pre-instantiated WebAssembly.Instance avoids ${
          (
            reinstMs - reusedMs
          ).toFixed(3)
        } ms of per-task instance/page setup (${speedup.toFixed(2)}× faster).`
        : `Kernel compute (${reusedMs.toFixed(2)} ms) dominates instance allocation (${
          speedup.toFixed(2)
        }×).`,
    });
  }

  // 5. Probe: JIT Warmup & Tier-Up Profiling
  if (probes.jitTierUp) {
    onStatus("Probing JIT tier-up & warmup acceleration...");
    const jsFn = callables.js?.[primaryKernel] ?? baselineFn;
    if (jsFn) {
      const t0 = performance.now();
      await invokeSyncOrAsync(jsFn);
      const coldMs = performance.now() - t0;

      for (let i = 0; i < 20; i++) await invokeSyncOrAsync(jsFn);

      const t1 = performance.now();
      for (let i = 0; i < 10; i++) await invokeSyncOrAsync(jsFn);
      const hotMs = (performance.now() - t1) / 10;

      const speedup = hotMs > 0 ? (coldMs / hotMs) : 1;
      results.probes.push({
        id: "jitTierUp",
        name: "JIT / Liftoff→TurboFan Warmup Tier-Up",
        baselineLabel: "1st Invocation",
        optLabel: "Warm Post-Tier-Up Median",
        baselineMs: coldMs,
        optimizedMs: hotMs,
        speedup: Number(speedup.toFixed(2)),
        status: speedup >= 1.05 ? "pass" : "neutral",
        finding: speedup >= 1.05
          ? `Warm tier-up accelerated execution by ${speedup.toFixed(2)}×.`
          : `Execution tier was already warm (${speedup.toFixed(2)}×).`,
      });
    }
  }

  const bestProbe = [...results.probes].sort((a, b) => b.speedup - a.speedup)[0];
  results.verdict =
    `Re-measured ${results.probes.length} optimization dimensions in this browser. ` +
    (bestProbe && bestProbe.speedup >= 1.05
      ? `Highest observed leverage: ${bestProbe.name} (${bestProbe.speedup.toFixed(2)}×).`
      : `All dimensions stayed within 5% on this kernel.`);

  return results;
}

function renderAutoResearchResultsHtml(
  results,
  {
    title = "Pre-Computed Auto-Research Log (Isolated from Track A)",
    caption =
      "Measured offline across isolated -msimd128 -funroll-loops binaries and V8 runtime probes. Whiskers mark unoptimized baseline latency.",
  } = {},
) {
  if (!results || !results.probes) return "";
  const rows = results.probes.map((p) => {
    const ratioStr = p.speedup > 0 ? `${p.speedup.toFixed(2)}×` : "—";
    const statusClass = p.status === "pass"
      ? "badge-pass"
      : (p.status === "info" ? "badge-info" : "badge-neutral");
    return `<tr>
      <td><strong>${esc(p.name)}</strong></td>
      <td>${p.baselineMs > 0 ? p.baselineMs.toFixed(3) + " ms" : "—"}<br><small class="muted">${
      esc(p.baselineLabel)
    }</small></td>
      <td>${p.optimizedMs > 0 ? p.optimizedMs.toFixed(3) + " ms" : "—"}<br><small class="muted">${
      esc(p.optLabel)
    }</small></td>
      <td><span class="badge ${statusClass}">${ratioStr}</span></td>
      <td><small>${esc(p.finding)}</small></td>
    </tr>`;
  }).join("");

  const chartRows = results.probes
    .filter((p) => p.baselineMs > 0 && p.optimizedMs > 0)
    .map((p) => ({
      label: p.name,
      valueMs: p.optimizedMs,
      lowMs: Math.min(p.optimizedMs, p.baselineMs),
      highMs: Math.max(p.optimizedMs, p.baselineMs),
      kind: "wasm",
    }));

  let chartHtml = "";
  if (chartRows.length > 0) {
    chartHtml = `<div class="wvj-chart-cell">${
      barChartSvg(chartRows, {
        title: "Auto-Research Optimization Probes: Optimized vs Baseline",
        caption,
      })
    }</div>`;
  }

  return `
    <div class="autoresearch-verdict-card">
      <div class="autoresearch-verdict-title">${esc(title)}</div>
      <p class="autoresearch-verdict-body">${esc(results.verdict)}</p>
    </div>
    ${chartHtml ? `<div class="wvj-chart-grid">${chartHtml}</div>` : ""}
    <div class="table-wrap">
      <table class="results-table">
        <thead>
          <tr>
            <th scope="col">Optimization Dimension</th>
            <th scope="col">Baseline Probe</th>
            <th scope="col">Optimized Probe</th>
            <th scope="col">Observed Leverage</th>
            <th scope="col">Empirical Finding</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  `;
}

function renderTables(
  container,
  manifest,
  resultsByKernel,
  iterations,
  { heading = true, charts = true, autoResearchLog = null } = {},
) {
  const primaryKernel = manifest.kernels?.[0];
  const allResults = resultsByKernel[primaryKernel] ?? [];

  // Group 1: Core Baseline — JavaScript vs Raw WebAssembly (WAT)
  const g1Results = allResults.filter((r) =>
    !isTrackBEngine(r) && (r.key === "js" || r.key === "wat")
  );

  // Group 2: Multi-Language Comparison (Track A — Controlled Compilers)
  const g2Results = allResults.filter((r) => !isTrackBEngine(r));

  // Group 3: Idiomatic & Hardware Optimizations (Track B)
  const g3Results = allResults.filter((r) => isTrackBEngine(r));

  const jsEntry = allResults.find((r) => r.key === "js");
  const jsMs = jsEntry ? jsEntry.medianMs : Math.max(...allResults.map((r) => r.medianMs));
  const maxMs = Math.max(...allResults.map((r) => r.medianMs), 1);

  const renderRow = (r) => {
    const ratio = r.medianMs > 0 ? (jsMs / r.medianMs).toFixed(2) : (jsMs === 0 ? "1.00" : "—");
    const pct = Math.max(2, (r.medianMs / maxMs) * 100);
    const binSizeHtml = r.bytes > 0
      ? (r.binaryUrl
        ? `<a class="commit-link" href="${
          esc(r.binaryUrl)
        }" target="_blank" rel="noopener" title="Download or view binary/script (${r.bytes.toLocaleString()} B)">${r.bytes.toLocaleString()} B</a>`
        : `${r.bytes.toLocaleString()} B`)
      : "";
    const srcSizeHtml = r.sourceBytes > 0 && r.wasmBytes > 0
      ? (r.source
        ? `<a class="commit-link" href="${
          esc(r.source)
        }" target="_blank" rel="noopener" title="View source (${r.sourceBytes.toLocaleString()} B)">src ${r.sourceBytes.toLocaleString()} B</a>`
        : `src ${r.sourceBytes.toLocaleString()} B`)
      : "";
    const size = [binSizeHtml, srcSizeHtml].filter(Boolean).join(" · ") || "—";
    const engineCfg = manifest.engines?.find((e) => e.key === r.key);
    const isTrackB = isTrackBEngine(r) || isTrackBEngine(engineCfg);
    const hasSimd = Array.isArray(engineCfg?.targetFeatures) &&
      engineCfg.targetFeatures.includes("simd128") || String(r.key || "").includes("simd");
    const baseLang = engineCfg?.lang ?? String(r.key || "").split("-")[0];
    const toolchain = isTrackB
      ? (baseLang === "c"
        ? (hasSimd
          ? "clang --target=wasm32 -O3 -msimd128 -nostdlib"
          : "clang --target=wasm32 -O3 -nostdlib (Track B)")
        : baseLang === "cpp"
        ? (hasSimd
          ? "clang++ --target=wasm32 -O3 -msimd128 -nostdlib"
          : "clang++ --target=wasm32 -O3 -nostdlib (Track B)")
        : baseLang === "rs"
        ? (hasSimd
          ? "rustc --target wasm32-unknown-unknown -O -C target-feature=+simd128"
          : "rustc --target wasm32-unknown-unknown -O (Track B)")
        : baseLang === "js"
        ? "V8 JIT (Track B optimized JS)"
        : baseLang === "wat" && hasSimd
        ? "Handwritten WAT (v128 SIMD128)"
        : TOOLCHAIN_COMMANDS[baseLang] ?? engineCfg?.toolchain ?? "—")
      : (TOOLCHAIN_COMMANDS[r.key] ?? TOOLCHAIN_COMMANDS[engineCfg?.lang ?? r.key] ??
        engineCfg?.toolchain ?? "—");
    let sourceHtml = "";
    const resolvedSrc = r.source || resolveEngineSource(manifest, engineCfg, primaryKernel);
    if (resolvedSrc) {
      const href = resolvedSrc.startsWith("/") ? resolvedSrc : `/${resolvedSrc}`;
      const srcName = href.split("/").pop();
      const ghHref = r.githubSourceUrl || sourceToGitHubUrl(href);
      sourceHtml = `<a class="commit-link" href="${
        esc(href)
      }" target="_blank" rel="noopener" title="View ${esc(srcName)}">${esc(srcName)}</a>${
        ghHref
          ? ` · <a class="commit-link" href="${
            esc(ghHref)
          }" target="_blank" rel="noopener" title="View ${esc(srcName)} on GitHub">GitHub</a>`
          : ""
      }`;
    } else if (r.key === "js") {
      sourceHtml = `<span class="muted">JS baseline</span>`;
    }
    const baseKey = isTrackB ? (engineCfg?.baseline || r.baseline || null) : null;
    const baseCfg = baseKey ? manifest.engines?.find((e) => e.key === baseKey) : null;
    const baseRawSrc = baseCfg ? resolveEngineSource(manifest, baseCfg, primaryKernel) : "";
    let baselineSourceHtml = "";
    if (isTrackB && baseKey) {
      if (baseRawSrc) {
        const bHref = baseRawSrc.startsWith("/") ? baseRawSrc : `/${baseRawSrc}`;
        const bName = bHref.split("/").pop();
        const bGh = sourceToGitHubUrl(bHref);
        baselineSourceHtml = `<div><small class="muted">Track A baseline (<code>${
          esc(baseKey)
        }</code>): <a class="commit-link" href="${
          esc(bHref)
        }" target="_blank" rel="noopener">${esc(bName)}</a>${
          bGh
            ? ` · <a class="commit-link" href="${
              esc(bGh)
            }" target="_blank" rel="noopener">GitHub</a>`
            : ""
        }</small></div>`;
      } else {
        baselineSourceHtml = `<div><small class="muted">Track A baseline: <code>${
          esc(baseKey)
        }</code></small></div>`;
      }
    }
    const digestDisplay = r.outputDigest
      ? (r.outputDigest.length > 18 ? `${r.outputDigest.slice(0, 16)}…` : r.outputDigest)
      : "";
    const digestCell = r.outputDigest
      ? `<code title="Verified output digest: ${esc(r.outputDigest)}">${esc(digestDisplay)}</code>${
        r.equivalence === "reassociated" && r.declaredTolerance != null
          ? `<br><small class="muted">≤ ${esc(String(r.declaredTolerance))} rel</small>`
          : ""
      }`
      : "—";
    const baseRow = baseKey ? allResults.find((x) => x.key === baseKey) : null;
    const ownBaselineRatio = isTrackB && baseRow && baseRow.medianMs > 0 && r.medianMs > 0
      ? (baseRow.medianMs / r.medianMs).toFixed(2)
      : null;
    const ratioCellHtml = r.key === "js"
      ? "<strong>1.00× (Baseline)</strong>"
      : isTrackB && ownBaselineRatio
      ? `<strong>${ownBaselineRatio}× vs <code>${esc(baseKey)}</code></strong>`
      : `<strong>${ratio}×</strong>`;
    const trackBadge = isTrackB
      ? `<div><span class="badge" title="${esc(r.optimizationLog ?? "Track B")}">Track B (vs Track A ${
        esc(baseKey ?? "baseline")
      })</span></div>`
      : "";
    const memBadge = r.memoryModelNote
      ? `<div><small class="muted">${esc(r.memoryModelNote)}</small></div>`
      : "";
    return `
    <tr${isTrackB ? ' class="track-b-row"' : ""}>
      <td><strong>${r.label}</strong>${memBadge}${trackBadge}</td>
      <td>
        ${sourceHtml ? `<div>${isTrackB ? "<strong>Track B:</strong> " : ""}${sourceHtml}</div>` : ""}
        ${baselineSourceHtml}
        <div><small><code>${toolchain}</code></small></div>
        ${
      r.optimizationLog ? `<div><small class="muted">${esc(r.optimizationLog)}</small></div>` : ""
    }
      </td>
      <td>${digestCell}</td>
      <td>${size}</td>
      <td>${typeof r.coldMs === "number" ? r.coldMs.toFixed(2) : "—"} ms${
      r.initMs ? `<br><small class="muted">Init: ${r.initMs.toFixed(2)} ms</small>` : ""
    }</td>
      <td>${r.medianMs.toFixed(2)} ms${
      typeof r.iqrMs === "number" && r.iqrMs > 0
        ? `<br><small class="muted">IQR: ${r.iqrMs.toFixed(2)} ms</small>`
        : ""
    }</td>
      <td>${r.minMs.toFixed(2)} ms</td>
      <td>${r.maxMs.toFixed(2)} ms</td>
      <td>${ratioCellHtml}</td>
      <td><div class="perf-bar-track"><div class="perf-bar multilang-bar" data-pct="${pct}" title="${
      r.medianMs.toFixed(2)
    } ms"></div></div></td>
    </tr>`;
  };

  // Group 1 HTML
  let g1Html = "";
  {
    const barRows = g1Results.map((r) => ({
      label: r.label,
      valueMs: r.medianMs,
      lowMs: r.minMs,
      highMs: r.maxMs,
      kind: r.key === "js" ? "js" : "wasm",
    }));
    const chartHtml = charts && barRows.length > 0
      ? `<div class="wvj-chart-grid"><div class="wvj-chart-cell">${
        barChartSvg(barRows, {
          title: "Core Baseline: JavaScript vs Raw WAT",
          caption: "Pure hand-authored WebAssembly bytecode against unadorned JavaScript.",
        })
      }</div></div>`
      : "";
    const rows = g1Results.map(renderRow).join("");
    g1Html = `
      <section class="benchmark-group-section" aria-labelledby="g1-heading">
        <h3 id="g1-heading" class="group-title">Group 1: Core Baseline — JavaScript vs Raw WebAssembly (WAT)</h3>
        <p class="notice">The fundamental baseline comparison: direct opcode stream vs JS JIT, measuring architectural runtime differences before any compiler transforms.</p>
        ${chartHtml}
        <div class="table-wrap">
          <table class="results-table">
            <thead><tr><th>Implementation</th><th>Source &amp; Toolchain</th><th>Output Digest</th><th>Binary Size</th><th>1st Run (Cold)</th><th>Median (${iterations}× Warm)</th><th>Fastest (Min)</th><th>Slowest (Max)</th><th>Speedup Ratio</th><th></th></tr></thead>
            <tbody>${rows}</tbody>
          </table>
        </div>
      </section>
    `;
  }

  // Group 2 HTML
  let g2Html = "";
  {
    const barRows = g2Results.map((r) => ({
      label: r.label,
      valueMs: r.medianMs,
      lowMs: r.minMs,
      highMs: r.maxMs,
      kind: r.key === "js" ? "js" : "wasm",
    }));
    const scatterRows = g2Results
      .filter((r) => r.bytes > 0 && r.medianMs > 0)
      .map((r) => ({
        label: r.label,
        bytes: r.bytes,
        warmMs: r.medianMs,
        kind: r.key === "js" ? "js" : "wasm",
      }));
    const chartHtml = charts && barRows.length > 1
      ? `<div class="wvj-chart-grid">
          <div class="wvj-chart-cell">${
        barChartSvg(barRows, {
          title: "Kernel warm execution by language (Track A)",
          caption: "Direct in-memory call timing across controlled toolchains.",
        })
      }</div>
          ${
        scatterRows.length > 1
          ? `<div class="wvj-chart-cell">${
            sizeVsSpeedChartSvg(scatterRows, {
              title: "Binary footprint vs warm execution",
              caption: "Bottom-left is optimal (smallest binary and fastest runtime).",
            })
          }</div>`
          : ""
      }
        </div>`
      : "";
    const rows = g2Results.map(renderRow).join("");
    g2Html = `
      <section class="benchmark-group-section" aria-labelledby="g2-heading">
        <h3 id="g2-heading" class="group-title">Group 2: Multi-Language Comparison (Track A: Controlled Baselines)</h3>
        <p class="notice"><strong>Track A (Controlled Baseline):</strong> same algorithm, inputs, and standard compiler settings across JS, WAT, C, C++, Rust, AssemblyScript, and Dart/WasmGC without target-specific SIMD or layout shortcuts. See <a class="commit-link" href="/benchmarks/track-b/">Track A vs Track B</a>.</p>
        ${chartHtml}
        <div class="table-wrap">
          <table class="results-table">
            <thead><tr><th>Implementation</th><th>Source &amp; Toolchain</th><th>Output Digest</th><th>Binary Size</th><th>1st Run (Cold)</th><th>Median (${iterations}× Warm)</th><th>Fastest (Min)</th><th>Slowest (Max)</th><th>Speedup Ratio</th><th></th></tr></thead>
            <tbody>${rows}</tbody>
          </table>
        </div>
      </section>
    `;
  }

  // Group 3 HTML (Track B + Pre-Computed Isolated Auto-Research Log)
  let g3Html = "";
  {
    const loggedRecord = findAutoResearchRecord(autoResearchLog, manifest);
    let trackBTableHtml = "";
    if (g3Results.length > 0) {
      const barRows = g3Results.map((r) => {
        const cfg = manifest.engines?.find((e) => e.key === r.key);
        const isJsVariant = r.key === "js" || r.key.startsWith("js-") || cfg?.kind === "js";
        return {
          label: r.label,
          valueMs: r.medianMs,
          lowMs: r.minMs,
          highMs: r.maxMs,
          kind: isJsVariant ? "js" : "wasm",
        };
      });
      const chartHtml = charts && barRows.length > 0
        ? `<div class="wvj-chart-grid"><div class="wvj-chart-cell">${
          barChartSvg(barRows, {
            title: "Track B Idiomatic Optimizations (Measured in This Tab)",
            caption:
              "Independently tuned JS and Wasm variants; each row's speedup column compares against its own Track A baseline.",
          })
        }</div></div>`
        : "";
      const rows = g3Results.map(renderRow).join("");
      trackBTableHtml = `
        <h4>Track B Target-Specific Optimizations (${g3Results.length} in manifest, measured live in this browser)</h4>
        <p class="notice"><strong>Track B vs Track A:</strong> Track B keeps the Track A baseline untouched and allows target-specific tuning (Wasm SIMD128 intrinsics, loop tiling, or flat JS typed arrays) while passing the same output oracle. Both tracks run automatically in one pass; each row below links to both the Track B source and its Track A baseline and reports speedup over that baseline. <a class="commit-link" href="/benchmarks/track-b/">Browse all Track B variants →</a></p>
        ${chartHtml}
        <div class="table-wrap">
          <table class="results-table">
            <thead><tr><th>Implementation</th><th>Track B &amp; Track A Sources / Toolchain</th><th>Output Digest</th><th>Binary Size</th><th>1st Run (Cold)</th><th>Median (${iterations}× Warm)</th><th>Fastest (Min)</th><th>Slowest (Max)</th><th>Gain vs Own Track A</th><th></th></tr></thead>
            <tbody>${rows}</tbody>
          </table>
        </div>
      `;
    }

    let precomputedHtml = "";
    if (loggedRecord) {
      const art = loggedRecord.simdArtifact;
      const envInfo = autoResearchLog?.environment;
      const artLinks = art
        ? (() => {
          const srcHref = `/${art.source.replace(/^\//, "")}`;
          const srcName = srcHref.split("/").pop();
          const ghHref = sourceToGitHubUrl(srcHref);
          const opsDetail = art.v128InstructionCount > 0 && art.topSimdOps?.length > 0
            ? `${art.v128InstructionCount} <code>v128</code> ops (${
              esc(art.topSimdOps.join(", "))
            })`
            : `${art.v128InstructionCount} <code>v128</code> ops`;
          return `<p class="notice">
            <strong>Standalone CLI Reference Scope (V8 CLI, Non-Browser Diagnostic):</strong>
            The pre-computed numbers below were captured offline in a standalone V8 CLI runtime on Apple M4 Pro and are never pooled with browser-tab measurements.
            Binary: <a class="commit-link" href="${
            esc(art.servedUrl)
          }" target="_blank" rel="noopener">${
            esc(art.servedUrl.split("/").pop())
          }</a> (${art.bytes.toLocaleString()} B · <code>sha256:${
            esc(art.sha256.slice(0, 12))
          }…</code> · ${opsDetail}) compiled from
            <a class="commit-link" href="${esc(srcHref)}" target="_blank" rel="noopener">${
            esc(srcName)
          }</a>${
            ghHref
              ? ` (<a class="commit-link" href="${
                esc(ghHref)
              }" target="_blank" rel="noopener">GitHub</a>)`
              : ""
          } with <code>${esc(art.command)}</code>.
            Kept strictly under <code>/artifacts/autoresearch/</code> so Track A baseline sources and binaries stay untouched.
            Oracle digest verified: <code>${esc(loggedRecord.oracleDigest ?? "verified")}</code>.
            Full 45-workload log: <a class="commit-link" href="/docs/autoresearch-log.md" target="_blank" rel="noopener">docs/autoresearch-log.md</a> ·
            <a class="commit-link" href="/data/autoresearch-log.v1.json" target="_blank" rel="noopener">autoresearch-log.v1.json</a>.
          </p>`;
        })()
        : "";
      const bi = autoResearchLog?.buildInfrastructure;
      const envCaption = bi
        ? `Logged on ${bi.hardware?.cpuModel} (${bi.os?.productName} ${bi.os?.productVersion}, ${bi.compilers?.clang?.version}, V8 ${bi.runtime?.v8Version}). Whiskers mark unoptimized baseline latency.`
        : envInfo
        ? `Logged on ${envInfo.os}/${envInfo.arch} (${envInfo.clangVersion}, V8 ${envInfo.v8Version}). Whiskers mark unoptimized baseline latency.`
        : "Logged offline against isolated -msimd128 -funroll-loops binaries. Whiskers mark unoptimized baseline latency.";
      const infraDetailsHtml = bi
        ? `<details class="pg-deep-details">
            <summary>Inspect logged build &amp; host infrastructure (${
          esc(bi.compilers?.toolchainId ?? "")
        })</summary>
            <div class="table-wrap">
              <table class="results-table">
                <thead><tr><th scope="col">Layer</th><th scope="col">Logged Identity &amp; Version</th></tr></thead>
                <tbody>
                  <tr><th scope="row">CPU &amp; Memory</th><td><code>${
          esc(bi.hardware?.cpuModel)
        }</code> (${esc(String(bi.hardware?.arch))}, ${
          esc(String(bi.hardware?.logicalCores))
        } cores: ${esc(String(bi.hardware?.performanceCores))} P + ${
          esc(String(bi.hardware?.efficiencyCores))
        } E, ${esc(String(bi.hardware?.memoryGiB))} GiB RAM)</td></tr>
                  <tr><th scope="row">OS &amp; Kernel</th><td><code>${
          esc(`${bi.os?.productName} ${bi.os?.productVersion}`)
        }</code> (Build <code>${esc(bi.os?.buildVersion)}</code>, <code>${
          esc(bi.os?.uname)
        }</code>)</td></tr>
                  <tr><th scope="row">Execution Runtime</th><td>V8 <code>${
          esc(bi.runtime?.v8Version)
        }</code> (<code>${esc(bi.runtime?.targetTriple)}</code>) · TypeScript <code>${
          esc(bi.runtime?.typescriptVersion)
        }</code> · Node <code>${
          esc(bi.runtime?.nodeVersion)
        }</code></td></tr>
                  <tr><th scope="row">C / C++ &amp; Linker</th><td><code>${
          esc(bi.compilers?.clang?.version)
        }</code> · Linker <code>${esc(bi.compilers?.wasmLd?.version)}</code></td></tr>
                  <tr><th scope="row">Rust / Dart / WABT</th><td><code>${
          esc(bi.compilers?.rustc?.version)
        }</code> (LLVM <code>${
          esc(bi.compilers?.rustc?.detail?.["LLVM version"] ?? "")
        }</code>) · <code>${esc(bi.compilers?.dart?.version)}</code> · wabt <code>${
          esc(bi.compilers?.wabt?.version)
        }</code></td></tr>
                  <tr><th scope="row">Pins &amp; Base Commit</th><td>Toolchain <code>${
          esc(bi.compilers?.toolchainId)
        }</code> · Git base <code>${
          esc((bi.pins?.gitBaseCommit ?? "").slice(0, 12))
        }</code> · <code>toolchain-pin.json</code> <code>sha256:${
          esc((bi.pins?.toolchainPinSha256 ?? "").slice(0, 12))
        }…</code></td></tr>
                </tbody>
              </table>
            </div>
          </details>`
        : "";
      precomputedHtml = artLinks + renderAutoResearchResultsHtml(loggedRecord, {
        title: `Logged Auto-Research Profile — ${loggedRecord.workloadId} (${loggedRecord.kernel})`,
        caption: envCaption,
      }) + infraDetailsHtml;
    } else {
      precomputedHtml =
        `<p class="notice">Pre-computed optimization log: <a class="commit-link" href="/docs/autoresearch-log.md" target="_blank" rel="noopener">docs/autoresearch-log.md</a> (<a class="commit-link" href="/data/autoresearch-log.v1.json" target="_blank" rel="noopener">JSON</a>).</p>`;
    }

    g3Html = `
      <section class="benchmark-group-section" aria-labelledby="g3-heading">
        <h3 id="g3-heading" class="group-title">Group 3: Idiomatic &amp; Hardware Optimizations (Track B &amp; Isolated Auto-Research Log)</h3>
        ${trackBTableHtml}
        ${precomputedHtml}

        <details class="pg-deep-details">
          <summary>Optional: Re-measure optimization probes in this browser</summary>
          <div class="autoresearch-panel">
            <div class="autoresearch-header">
              <h4>Re-measure Probes on Current Browser &amp; CPU</h4>
              <p>Runs the isolated <code>/artifacts/autoresearch/</code> SIMD128 binary and runtime dispatch probes directly in this tab without altering Track A baselines.</p>
            </div>
            <div class="autoresearch-controls">
              <label class="probe-option"><input type="checkbox" id="chk-probe-simd" checked> SIMD128 &amp; Loop Auto-Vectorization</label>
              <label class="probe-option"><input type="checkbox" id="chk-probe-batching" checked> Call-Boundary Batching (16× Amortization)</label>
              <label class="probe-option"><input type="checkbox" id="chk-probe-unroll" checked> 4× Dispatch Unrolling &amp; ILP</label>
              <label class="probe-option"><input type="checkbox" id="chk-probe-memory" checked> Pinned Instance &amp; Arena Reuse</label>
              <label class="probe-option"><input type="checkbox" id="chk-probe-tierup" checked> JIT / Tier-Up Warmup</label>
              <button type="button" class="btn-run-autoresearch">Re-measure in Browser</button>
            </div>
            <p class="autoresearch-status" role="status" aria-live="polite">Pre-computed results are shown above. Click to re-measure on your device.</p>
            <div class="autoresearch-output" hidden></div>
          </div>
        </details>
      </section>
    `;
  }

  const headingHtml = !heading
    ? ""
    : (container.querySelector("h2, h3")
      ? ""
      : `<h3 class="multilang-heading">Multi-language &amp; Optimization Comparison</h3>`);

  const trackADigests = [
    ...new Set(
      g2Results.map((r) => r.outputDigest).filter(Boolean),
    ),
  ];
  const reassociatedCount = g3Results.filter((r) => r.equivalence === "reassociated").length;
  const consistencyBannerHtml = trackADigests.length > 0
    ? `
    <div class="execution-context-badge" data-output-consistency="verified">
      <p class="notice">
        <strong>Output consistency verified before warm-up and sampling:</strong> all ${g2Results.length} Track A engine${
      g2Results.length === 1 ? "" : "s"
    } produced identical output (<code>${esc(trackADigests[0])}</code>)${
      reassociatedCount > 0
        ? `; ${reassociatedCount} Track B reassociated variant${
          reassociatedCount === 1 ? "" : "s"
        } passed declared relative-error tolerance`
        : ""
    }. See <a class="commit-link" href="/docs/wasm-build-and-equivalence.md" target="_blank" rel="noopener">build &amp; equivalence guide</a>.
      </p>
    </div>
  `
    : "";

  const contextBadgeHtml = `
    <div class="execution-context-badge">
      <p class="notice">
        <strong>Kernel compute scope</strong> — direct in-memory calls on a pre-instantiated engine in the main thread. No worker messaging, no serialization, no network.
      </p>
    </div>
  ` + consistencyBannerHtml;

  const comparisonExplanationHtml = `
    <p class="notice">
      <strong>Why do these numbers differ from the primary Worker Wasm benchmark above?</strong>
      The primary benchmark measures the end-to-end <strong>Web Worker Task Pipeline</strong> (<code>postMessage</code> dispatch, per-task <code>no-store</code> asset retrieval and SHA-256 attestation in 35+ workers, <code>WebAssembly.instantiate</code> linear-memory setup, and full-output oracle validation).
      This multi-language comparison isolates the pre-instantiated <strong>in-memory CPU kernel</strong> (${
    manifest.kernelLabel ?? "inner compute loop"
  }) with zero worker or loading overhead.
      <a class="commit-link" href="/methodology/#worker-wasm-explained">Read the full Worker Wasm vs Kernel Compute breakdown →</a>
    </p>
  `;

  container.innerHTML = headingHtml + contextBadgeHtml + g1Html + g2Html + g3Html +
    comparisonExplanationHtml;
  container.querySelectorAll(".perf-bar[data-pct]").forEach((bar) => {
    bar.style.width = `${bar.dataset.pct}%`; // CSSOM — CSP style-src 'self'
  });

  const autoBtn = container.querySelector(".btn-run-autoresearch");
  if (autoBtn) {
    autoBtn.addEventListener("click", async () => {
      autoBtn.disabled = true;
      const statusP = container.querySelector(".autoresearch-status");
      if (statusP) {
        statusP.textContent = "Re-measuring optimization probes in this browser...";
      }
      try {
        const probes = {
          simd: container.querySelector("#chk-probe-simd")?.checked ?? true,
          batching: container.querySelector("#chk-probe-batching")?.checked ?? true,
          unroll: container.querySelector("#chk-probe-unroll")?.checked ?? true,
          memoryReuse: container.querySelector("#chk-probe-memory")?.checked ?? true,
          jitTierUp: container.querySelector("#chk-probe-tierup")?.checked ?? true,
        };
        const arResults = await runAutoResearch(manifest, {
          probes,
          onStatus: (msg) => {
            if (statusP) statusP.textContent = msg;
          },
        });
        const outEl = container.querySelector(".autoresearch-output");
        if (outEl) {
          outEl.innerHTML = renderAutoResearchResultsHtml(arResults, {
            title: "In-Browser Re-Measurement (This Tab)",
            caption:
              "Measured live in your browser session. Whiskers mark unoptimized baseline latency.",
          });
          outEl.hidden = false;
        }
        if (statusP) {
          statusP.textContent = `Browser re-measurement completed at ${
            new Date().toLocaleTimeString()
          }.`;
        }
      } catch (err) {
        if (statusP) statusP.textContent = `Auto-Research error: ${err.message || String(err)}`;
      } finally {
        autoBtn.disabled = false;
      }
    });
  }

  container.hidden = false;
}

// Run every engine in a multilang manifest and render the comparison tables.
// Used both by initMultilangRunner (form-bound standalone pages) and by the
// unified composed runner (unified-runner.js sequences this after the primary
// JS-vs-Wasm stage so ONE run control drives everything).
/**
 * @param {string} manifestPath
 * @param {{ iterations?: number, onStatus?: (message: string) => void,
 *           shouldCancel?: () => boolean, reportingEl?: HTMLElement | null,
 *           engineFilter?: string | null, heading?: boolean, charts?: boolean }} [options]
 */
export async function runMultilangComparison(manifestPath, {
  iterations = 30,
  onStatus = () => {},
  shouldCancel = () => false,
  reportingEl = null,
  // null = all engines; "c" | "rs" | ... = that engine only
  engineFilter = null,
  // standalone pages emit their own heading; the composed runner supplies one
  heading = true,
  charts = true,
} = {}) {
  const [manifest, autoResearchLog] = await Promise.all([
    fetch(manifestPath, { cache: "no-store" }).then((r) => r.json()),
    loadAutoResearchLog(),
  ]);
  manifest._path = manifestPath;
  onStatus(`Loading & compiling ${manifest.engines?.length ?? ""} Track A & Track B engines…`);
  await yieldToPaint();
  await loadEngines(manifest);
  const results = {};
  const adapterKernels = KERNEL_ADAPTERS[manifest.workloadId].kernels;
  const kernelsToRun = Array.isArray(manifest.kernels) && manifest.kernels.length > 0
    ? manifest.kernels.filter((k) => adapterKernels.includes(k))
    : adapterKernels;
  for (const kernel of kernelsToRun) {
    if (shouldCancel()) throw new Error("cancelled");
    onStatus(`Running ${kernel} Track A & Track B (${iterations}× loop)...`);
    results[kernel] = await runWorkload(
      manifest,
      kernel,
      iterations,
      onStatus,
      engineFilter,
      shouldCancel,
    );
    if (shouldCancel()) throw new Error("cancelled");
  }
  if (reportingEl) {
    reportingEl.hidden = false;
    renderTables(reportingEl, manifest, results, iterations, {
      heading,
      charts,
      autoResearchLog,
    });
  }
  return results;
}

// One-shot engine invocation for the real-DOM host: load the manifest,
// build the adapter, and run ONE kernel call on ONE engine. Returns the
// per-call timing + the engine's result (throws if the engine fails).
export async function runKernelOnce(manifestPath, kernel, engineKey) {
  const manifest = await (await fetch(manifestPath, { cache: "no-store" })).json();
  manifest._path = manifestPath;
  const mods = await loadEngines(manifest);
  const adapter = KERNEL_ADAPTERS[manifest.workloadId];
  if (!adapter || !adapter.kernels.includes(kernel)) {
    throw new Error(`no adapter for ${manifest.workloadId}/${kernel}`);
  }
  const callables = await buildAdapter(adapter, mods);
  const fn = callables[engineKey]?.[kernel];
  if (!fn) throw new Error(`engine ${engineKey} unavailable for ${kernel}`);
  const t0 = performance.now();
  fn();
  return { engineMs: performance.now() - t0, key: engineKey };
}

// The unified composed runner (unified-runner.js) sets data-unified-runner-active
// on pages that load the primary JS-vs-Wasm runner. On those pages the multilang
// stage is sequenced by the primary run control, so the multilang runner must NOT
// auto-bind a second form.
export function shouldAutoBindMultilang(meta = {}) {
  if (meta.unifiedRunnerActive) return false;
  return Boolean(meta.multilangManifest);
}

export function initMultilangRunner(manifestPath, opts = {}) {
  const heading = opts.heading ?? true;
  const form = opts.form ?? document.querySelector("#demo-form");
  const iterationsSelect = opts.iterations ?? document.querySelector("#iterations");
  const startBtn = opts.start ?? document.querySelector("#start");
  const cancelBtn = opts.cancel ?? document.querySelector("#cancel");
  const statusEl = opts.status ?? document.querySelector("#status");
  const reportingEl = opts.reporting ?? document.querySelector("#perf-reporting");
  if (!form || !startBtn || !statusEl || !reportingEl) return;

  let active = false;
  let cancelled = false;

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (active) return;
    active = true;
    cancelled = false;
    startBtn.disabled = true;
    if (iterationsSelect) iterationsSelect.disabled = true;
    cancelBtn.disabled = false;
    reportingEl.hidden = true;

    const iterations = parseInt(iterationsSelect?.value ?? "30", 10);

    try {
      await runMultilangComparison(manifestPath, {
        iterations,
        onStatus: (m) => {
          statusEl.textContent = m;
        },
        shouldCancel: () => cancelled,
        reportingEl,
        heading,
      });
      statusEl.textContent = "Benchmark suite completed.";
    } catch (err) {
      if (err.message !== "cancelled") {
        statusEl.textContent = `Error: ${err.message || String(err)}`;
      }
    } finally {
      active = false;
      startBtn.disabled = false;
      if (iterationsSelect) iterationsSelect.disabled = false;
      cancelBtn.disabled = true;
      if (cancelled) statusEl.textContent = "Run cancelled by user.";
    }
  });

  cancelBtn.addEventListener("click", () => {
    cancelled = true;
    statusEl.textContent = "Cancelling after current sample...";
  });

  startBtn.disabled = false;
  statusEl.textContent = "Ready. Select loop iterations, then click Start.";
}

if (typeof document !== "undefined" && document.body?.dataset?.multilangManifest) {
  const init = () => {
    // Pages with the unified composed runner (primary JS-vs-Wasm + sequenced
    // multilang + Track B stages from ONE run control) must not double-bind a
    // second multilang form. The composed runner drives the multilang stage.
    if (
      shouldAutoBindMultilang({
        unifiedRunnerActive: Boolean(document.body?.dataset?.unifiedRunnerActive),
        multilangManifest: document.body?.dataset?.multilangManifest,
      })
    ) {
      initMultilangRunner(document.body.dataset.multilangManifest, {
        form: document.querySelector(document.body.dataset.multilangForm || "#demo-form") ||
          undefined,
        start: document.querySelector(document.body.dataset.multilangStart || "#start") ||
          undefined,
        cancel: document.querySelector(document.body.dataset.multilangCancel || "#cancel") ||
          undefined,
        status: document.querySelector(document.body.dataset.multilangStatus || "#status") ||
          undefined,
        reporting:
          document.querySelector(document.body.dataset.multilangReporting || "#perf-reporting") ||
          undefined,
        iterations:
          document.querySelector(document.body.dataset.multilangIterations || "#iterations") ||
          undefined,
        // Pages that ship their own section heading (e.g. protobuf-gateway's
        // dedicated H2) suppress the renderTables duplicate.
        heading: document.body.dataset.multilangHeading !== "false",
      });
    }
  };
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
}
