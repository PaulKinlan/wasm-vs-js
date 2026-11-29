// Real-DOM virtualized-grid host for the iframe orchestration bridge.
//
// Runs the 300-event model execution (JS or grid.wasm), applies every typed
// command batch to a real .virtual-grid DOM element with real DOM APIs,
// verifies physical counters AND canonical DOM row state, and reports
// compute, DOM-apply, and layout timings separately.

import {
  ACTION_BYTES,
  ACTIONS,
  createJavaScriptGridExecution,
  createWasmGridExecution,
  GRID_TRACE_LIFECYCLE,
  HEADER_BYTES,
  instantiateGridWasm,
  ROW_BYTES,
  ROWS,
} from "/benchmarks/base/dom-virtualized-grid/engine.js";
import { runMeasuredTargetLoop, selectSupportedTargets } from "/dom-hosts/dom-host-utils.js";

const ACTION_OFFSET = HEADER_BYTES + ROWS * ROW_BYTES;
const WORKLOAD = "dom-virtualized-grid-v1";
const FIXTURE_URL = "/artifacts/dom-virtualized-grid-v1/fixture.bin";
const WASM_URL = "/artifacts/dom-virtualized-grid-v1/grid.wasm";
const MAX_MOUNTED = 28;
const SUPPORTED_TARGETS = ["js", "wasm"];

async function fetchBytes(path) {
  const response = await fetch(path, { cache: "no-store" });
  if (!response.ok) throw new Error(`${path} returned ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

function rowText(rowId, score, rowIndex) {
  return `Row ${rowId} · score ${score} · position ${rowIndex + 1}`;
}

export function createGridDom({ container }) {
  const grid = document.createElement("div");
  grid.className = "virtual-grid";
  grid.dataset.wvjVirtualGrid = "1";
  grid.setAttribute("role", "grid");
  grid.setAttribute("aria-rowcount", "100000");
  grid.style.position = "relative";
  grid.style.height = "280px";
  grid.style.overflow = "auto";
  grid.style.border = "1px solid #555";
  grid.style.background = "#101015";
  grid.style.color = "#d8e2f2";
  grid.style.font = "11px ui-monospace, monospace";
  container.append(grid);

  const slots = [];
  const actual = {
    physicalCreates: 0,
    physicalReuses: 0,
    physicalUpdates: 0,
    physicalPlacements: 0,
    physicalHides: 0,
    focusOperations: 0,
    layoutReads: 0,
  };

  function bindRow(element, rowId, rowIndex, score, selected) {
    if (
      grid.getAttribute("aria-activedescendant") === element.id &&
      element.id !== `grid-row-${rowId}`
    ) {
      grid.removeAttribute("aria-activedescendant");
    }
    element.id = `grid-row-${rowId}`;
    element.dataset.rowId = String(rowId);
    element.dataset.score = String(score);
    element.style.position = "absolute";
    element.style.left = "0";
    element.style.right = "0";
    element.style.height = "24px";
    element.style.transform = `translateY(${rowIndex * 24}px)`;
    element.setAttribute("aria-rowindex", String(rowIndex + 1));
    element.setAttribute("aria-selected", selected ? "true" : "false");
    element.textContent = rowText(rowId, score, rowIndex);
    element.hidden = false;
  }

  function applyCommands(words) {
    if (!(words instanceof Uint32Array) || words.length % 6 !== 0) {
      throw new Error("Typed command stream is malformed");
    }
    let layoutTerminators = 0;
    let layoutMs = 0;
    for (let at = 0; at < words.length; at += 6) {
      const [op, slot, b, c, d, e] = words.subarray(at, at + 6);
      if (slot >= MAX_MOUNTED && op !== 7) throw new Error("Command slot exceeds the frozen bound");
      if (op === 1) {
        if (slots[slot]) throw new Error("Create targeted an occupied slot");
        const element = document.createElement("div");
        element.className = "virtual-row";
        element.setAttribute("role", "row");
        element.tabIndex = -1;
        slots[slot] = element;
        bindRow(element, b, c, d | 0, e);
        actual.physicalCreates += 1;
      } else if (op === 2) {
        if (!slots[slot]) throw new Error("Reuse targeted a missing slot");
        bindRow(slots[slot], b, c, d | 0, e);
        actual.physicalReuses += 1;
      } else if (op === 3) {
        if (!slots[slot]) throw new Error("Update targeted a missing slot");
        bindRow(slots[slot], b, c, d | 0, e);
        actual.physicalUpdates += 1;
      } else if (op === 4) {
        if (!slots[slot]) throw new Error("Place targeted a missing slot");
        grid.append(slots[slot]);
        actual.physicalPlacements += 1;
      } else if (op === 5) {
        if (!slots[slot]) throw new Error("Hide targeted a missing slot");
        if (grid.getAttribute("aria-activedescendant") === slots[slot].id) {
          grid.removeAttribute("aria-activedescendant");
        }
        slots[slot].remove();
        slots[slot].hidden = true;
        actual.physicalHides += 1;
      } else if (op === 6) {
        if (!slots[slot] || !slots[slot].isConnected) {
          throw new Error("Focus targeted an unmounted slot");
        }
        if (typeof slots[slot].focus === "function") slots[slot].focus({ preventScroll: true });
        grid.setAttribute("aria-activedescendant", slots[slot].id);
        actual.focusOperations += 1;
      } else if (op === 7) {
        const lt0 = performance.now();
        if (typeof grid.getBoundingClientRect === "function") grid.getBoundingClientRect();
        layoutMs += performance.now() - lt0;
        actual.layoutReads += 1;
        layoutTerminators += 1;
      } else {
        throw new Error(`Unknown command opcode ${op}`);
      }
    }
    if (layoutTerminators !== 1) throw new Error("Event batch omitted its layout terminator");
    return layoutMs;
  }

  function scrollTo(top) {
    grid.scrollTop = top;
  }

  function revealMounted() {
    let minY = Infinity;
    for (const slot of slots) {
      if (slot && slot.isConnected) {
        const y = parseFloat(slot.style.transform.replace("translateY(", "").replace("px)", ""));
        if (!Number.isNaN(y) && y < minY) minY = y;
      }
    }
    if (Number.isFinite(minY)) grid.scrollTop = Math.max(0, minY - 4);
  }

  function canonicalDom() {
    const mounted = [...grid.children]
      .filter((el) => !el.hidden)
      .map((el) => ({
        id: el.id,
        rowId: Number(el.dataset.rowId),
        score: Number(el.dataset.score),
        rowIndex: Number(el.getAttribute("aria-rowindex")) - 1,
        selected: el.getAttribute("aria-selected") === "true",
        transform: el.style.transform,
        text: el.textContent,
      }))
      .sort((a, b) => a.rowIndex - b.rowIndex);
    return {
      mountedCount: mounted.length,
      activeDescendant: grid.getAttribute("aria-activedescendant") || "",
      rows: mounted,
    };
  }

  function verify(expectedCounters, expectedFinal) {
    let ok = true;
    let firstBad = "";
    for (const key of Object.keys(actual)) {
      if (actual[key] !== expectedCounters[key]) {
        ok = false;
        firstBad = `${key}: dom=${actual[key]} model=${expectedCounters[key]}`;
        break;
      }
    }
    const domState = canonicalDom();
    if (ok && expectedFinal) {
      if (domState.mountedCount !== expectedFinal.visibleLength) {
        ok = false;
        firstBad = `mounted rows ${domState.mountedCount} !== ${expectedFinal.visibleLength}`;
      } else if (domState.mountedCount > MAX_MOUNTED) {
        ok = false;
        firstBad = `mounted rows ${domState.mountedCount} exceeded bound ${MAX_MOUNTED}`;
      } else {
        for (let i = 0; i < domState.rows.length; i++) {
          const r = domState.rows[i];
          const expectedIdx = expectedFinal.start + i;
          if (r.rowIndex !== expectedIdx || r.transform !== `translateY(${expectedIdx * 24}px)`) {
            ok = false;
            firstBad = `row[${i}] index/transform drift: idx=${r.rowIndex} expected=${expectedIdx}`;
            break;
          }
          if (r.text !== rowText(r.rowId, r.score, r.rowIndex)) {
            ok = false;
            firstBad = `row[${i}] text drift: ${r.text}`;
            break;
          }
        }
      }
    }
    return { ok, firstBad, mountedRows: domState.mountedCount, canonical: domState };
  }

  return { grid, applyCommands, scrollTo, revealMounted, canonicalDom, verify, actual };
}

export function createTodomvcHost() {
  return {
    supportedTargets: SUPPORTED_TARGETS,
    run: async ({ iterations = 30, targets = ["js", "wasm"], onProgress = () => {} }) => {
      const { targets: activeTargets, skipped } = selectSupportedTargets(targets, SUPPORTED_TARGETS);
      const fixture = await fetchBytes(FIXTURE_URL);
      const fixtureView = new DataView(fixture.buffer, fixture.byteOffset, fixture.byteLength);

      const section = document.createElement("section");
      section.id = "wvj-todomvc-host";
      section.setAttribute("data-wvj-dom-host", WORKLOAD);
      section.style.margin = "16px 0";
      section.style.padding = "12px";
      section.style.border = "1px solid #666";
      section.style.borderRadius = "6px";
      section.style.background = "#101014";
      const heading = document.createElement("h2");
      heading.textContent = "Real DOM virtualized grid (300-event typed command trace)";
      heading.style.margin = "0 0 8px";
      heading.style.fontSize = "13px";
      heading.style.color = "#bcd";
      const note = document.createElement("p");
      note.textContent =
        "100,000 logical rows: JS or grid.wasm emits 300 command batches applied to a .virtual-grid container with real DOM mutations, layout reads, and canonical DOM verification.";
      note.style.margin = "0 0 10px";
      note.style.fontSize = "11px";
      note.style.color = "#89a";
      const container = document.createElement("div");
      container.dataset.wvjGridContainer = "1";
      section.append(heading, note, container);
      document.querySelector("#main")?.prepend(section);

      const wasmInstance = activeTargets.includes("wasm")
        ? await instantiateGridWasm(await fetchBytes(WASM_URL))
        : null;

      let referenceCanonicalJson = null;

      const runPass = (target, { keep = false } = {}) => {
        if (target !== "js" && target !== "wasm") {
          throw new Error(`Unsupported target for ${WORKLOAD}: ${target}`);
        }
        const dom = createGridDom({ container });
        let computeMs = 0;
        let domApplyMs = 0;
        let layoutMs = 0;
        const t0 = performance.now();

        const tExec0 = performance.now();
        const execution = target === "wasm"
          ? createWasmGridExecution(wasmInstance, fixture)
          : createJavaScriptGridExecution(fixture);
        computeMs += performance.now() - tExec0;

        let scrollOffset = 0;
        for (let actionIndex = 0; actionIndex < ACTIONS; actionIndex++) {
          const tc0 = performance.now();
          const step = execution.next();
          computeMs += performance.now() - tc0;
          if (step.done || step.value.actionIndex !== actionIndex) {
            throw new Error("Controlled target omitted an interleaved trace event");
          }
          const batch = step.value.commands;
          const at = ACTION_OFFSET + actionIndex * ACTION_BYTES;
          const eventType = fixtureView.getUint32(at + 4, true);
          const a = fixtureView.getUint32(at + 8, true);
          const filteredLength = batch[batch.length - 1];
          // Match grid-worker.js: only filter (eventType === 1) resets scrollOffset to 0.
          if (eventType === 0) {
            scrollOffset = Math.min(a, Math.max(0, filteredLength - 20) * 24);
          } else if (eventType === 1) {
            scrollOffset = 0;
          }
          const ta0 = performance.now();
          dom.scrollTo(scrollOffset);
          const batchLayoutMs = dom.applyCommands(batch);
          const batchApplyTotal = performance.now() - ta0;
          layoutMs += batchLayoutMs;
          domApplyMs += Math.max(0, batchApplyTotal - batchLayoutMs);
        }
        const tcEnd0 = performance.now();
        const completed = execution.next();
        computeMs += performance.now() - tcEnd0;
        const tEnd = performance.now();
        if (!completed.done) throw new Error("Controlled target did not complete after 300 events");

        const verified = dom.verify(completed.value.counters, completed.value.final);
        if (verified.ok) {
          const canonJson = JSON.stringify(verified.canonical);
          if (referenceCanonicalJson === null) {
            referenceCanonicalJson = canonJson;
          } else if (canonJson !== referenceCanonicalJson) {
            verified.ok = false;
            verified.firstBad = `cross-target canonical DOM mismatch (${target})`;
          }
        }
        if (keep) dom.revealMounted();
        else dom.grid.remove();
        return {
          ms: tEnd - t0,
          phases: { computeMs, domApplyMs, layoutMs },
          verified,
          domOps: dom.actual.physicalCreates + dom.actual.physicalReuses,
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
          actions: ACTIONS,
          cadenceMs: GRID_TRACE_LIFECYCLE.cadenceMs,
          skippedTargets: skipped,
          note:
            "Every event batch runs real DOM create/reuse/update/place/hide/focus commands plus a layout read terminator, and cross-target canonical DOM snapshots are compared.",
        },
      };
    },
  };
}
