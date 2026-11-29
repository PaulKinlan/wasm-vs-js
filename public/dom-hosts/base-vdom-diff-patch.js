// Real-DOM vdom-diff-patch host for the iframe orchestration bridge.
//
// Mounts treeA into a real DOM container BEFORE timing, then times ONLY:
//   1. computeMs: pure VDOM diff (JS createVDOMPatches vs Wasm diffVdomWasmOnly)
//   2. domApplyMs: DOMHostAdapter.applyPatches(patches) on the live DOM tree
//   3. layoutMs: synchronous forced style/layout via getBoundingClientRect()
// Canonical HTML serialization and byte-for-byte treeB verification run AFTER timing.

import {
  createVDOMPatches,
  diffVdomWasmOnly,
  DOMHostAdapter,
  generateVDOMFixture,
  serializeVDOMToCanonicalHTML,
} from "/benchmarks/vdom-diff-patch-demo/engine.js";
import {
  forceStyleAndLayout,
  runMeasuredTargetLoop,
  selectSupportedTargets,
} from "/dom-hosts/dom-host-utils.js";

const WORKLOAD = "vdom-diff-patch-demo";
const WASM_URL = "/artifacts/vdom-diff-patch/vdom-diff-patch.wasm";
const SUPPORTED_TARGETS = ["js", "wasm"];

async function fetchWasm() {
  const response = await fetch(WASM_URL, { credentials: "omit", cache: "no-store" });
  if (!response.ok) throw new Error(`vdom-diff-patch.wasm fetch failed: ${response.status}`);
  return await WebAssembly.instantiate(await WebAssembly.compile(await response.arrayBuffer()), {});
}

export function serializeRenderedDom(mount) {
  const render = (el) => {
    if (el.nodeType === 3) return el.data ?? el.textContent ?? "";
    const tag = el.tagName.toLowerCase();
    const kAttrs = el.getAttributeNames()
      .filter((name) => name.startsWith("k"))
      .sort()
      .map((name) => ` ${name}="${el.getAttribute(name)}"`)
      .join("");
    const keyAttr = el.hasAttribute("data-key") ? ` data-key="${el.getAttribute("data-key")}"` : "";
    const attrs = `${kAttrs}${keyAttr}`;
    const children = [...el.childNodes].map(render).join("");
    return tag === "input" ? `<input${attrs}/>` : `<${tag}${attrs}>${children}</${tag}>`;
  };
  return [...mount.childNodes].map(render).join("");
}

export function createTodomvcHost() {
  return {
    supportedTargets: SUPPORTED_TARGETS,
    run: async ({ iterations = 30, targets = ["js", "wasm"], onProgress = () => {} }) => {
      const { targets: activeTargets, skipped } = selectSupportedTargets(targets, SUPPORTED_TARGETS);
      const fixture = generateVDOMFixture();
      const canonicalHtml = serializeVDOMToCanonicalHTML(fixture.treeB);

      const section = document.createElement("section");
      section.id = "wvj-todomvc-host";
      section.setAttribute("data-wvj-dom-host", WORKLOAD);
      section.style.margin = "16px 0";
      section.style.padding = "12px";
      section.style.border = "1px solid #666";
      section.style.borderRadius = "6px";
      section.style.background = "#101014";
      const heading = document.createElement("h2");
      heading.textContent = "Real DOM tree (1,000-node fixture, 250 diff patches)";
      heading.style.margin = "0 0 8px";
      heading.style.fontSize = "13px";
      heading.style.color = "#bcd";
      const note = document.createElement("p");
      note.textContent =
        "Initial treeA is mounted before timing; each pass times pure VDOM diffing (JS vs Wasm), real DOM patch application, and forced layout, then checks rendered HTML byte-for-byte against treeB.";
      note.style.margin = "0 0 10px";
      note.style.fontSize = "11px";
      note.style.color = "#89a";
      const mount = document.createElement("div");
      mount.dataset.wvjVdomMount = "1";
      mount.style.font = "11px ui-monospace, monospace";
      mount.style.maxHeight = "360px";
      mount.style.overflow = "auto";
      mount.style.border = "1px solid #555";
      mount.style.background = "#101015";
      mount.style.color = "#d8e2f2";
      section.append(heading, note, mount);
      document.querySelector("#main")?.prepend(section);

      const wasmInstance = activeTargets.includes("wasm") ? await fetchWasm() : null;

      const runPass = (target, { keep = false } = {}) => {
        if (target !== "js" && target !== "wasm") {
          throw new Error(`Unsupported target for ${WORKLOAD}: ${target}`);
        }
        // Setup initial rendered treeA BEFORE the timed window (fair VDOM update benchmark).
        mount.replaceChildren();
        const host = new DOMHostAdapter(document, mount);
        host.createTree(fixture.treeA);

        const t0 = performance.now();
        const { patches } = target === "wasm"
          ? diffVdomWasmOnly(fixture, wasmInstance)
          : createVDOMPatches(fixture.treeA, fixture.treeB);
        const tComputeEnd = performance.now();
        host.applyPatches(patches);
        const tApplyEnd = performance.now();
        const layoutMs = forceStyleAndLayout(mount);
        const tEnd = performance.now();

        // Oracle verification runs AFTER timing so serialization never pollutes benchmark time.
        const renderedHtml = serializeRenderedDom(mount);
        if (!keep) mount.replaceChildren();
        const ok = renderedHtml === canonicalHtml;
        return {
          ms: tEnd - t0,
          phases: {
            computeMs: tComputeEnd - t0,
            domApplyMs: tApplyEnd - tComputeEnd,
            layoutMs,
          },
          domOps: host.domMutations,
          verified: {
            ok,
            firstBad: ok
              ? ""
              : `rendered DOM != oracle (${renderedHtml.length} vs ${canonicalHtml.length} chars)`,
          },
        };
      };

      const perTarget = {};
      for (let idx = 0; idx < activeTargets.length; idx++) {
        const target = activeTargets[idx];
        perTarget[target] = await runMeasuredTargetLoop({
          target,
          iterations,
          isLastTarget: idx === activeTargets.length - 1,
          runPass,
          onProgress,
        });
      }

      return {
        perTarget,
        detail: {
          workload: WORKLOAD,
          iterations,
          domMutations: 250,
          skippedTargets: skipped,
          note:
            "treeA mount and post-pass HTML serialization run outside the timer; no MemoryHostAdapter or SHA-256 hashing happens inside the timed real-DOM pass.",
        },
      };
    },
  };
}
