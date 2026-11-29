// Real-DOM tactics-grid host for the iframe orchestration bridge.
//
// Hoists fixture generation outside the timer, runs the tactics model (JS or
// game-family.wasm), and renders a real 12x8 tactical board with terrain tiles,
// 24 live unit tokens with team badges & HP bars, per-turn selected/focused
// highlights, and objective/turn HUD using real DOM APIs + forced layout.

import { runGameJavaScript, runGameWasm } from "/benchmarks/v2/game-family/engine.js";
import { generateFixture } from "/benchmarks/v2/game-family/fixtures.js";
import {
  forceStyleAndLayout,
  runMeasuredTargetLoop,
  selectSupportedTargets,
} from "/dom-hosts/dom-host-utils.js";

const WORKLOAD = "game-dom-tactics-grid";
const TACTICS_ID = "game.dom-tactics-grid.v1";
const WASM_URL = "/artifacts/game-v2-controlled-family/game-family.wasm";
const VISUAL_COLS = 12;
const VISUAL_ROWS = 8;
const VISUAL_CELLS = VISUAL_COLS * VISUAL_ROWS;
const VISIBLE_UNITS = 24;
const SUPPORTED_TARGETS = ["js", "wasm"];

async function fetchWasm() {
  const response = await fetch(WASM_URL, { cache: "no-store" });
  if (!response.ok) throw new Error(`game-family.wasm fetch failed: ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const { instance } = await WebAssembly.instantiate(bytes, {});
  return instance.exports;
}

/** Parse terrain + initial visible unit roster + per-turn action deltas from fixture bytes. */
function parseVisualMetadata(fixture) {
  const view = new DataView(fixture.buffer, fixture.byteOffset, fixture.byteLength);
  const mapOffset = 24;
  const unitOffset = mapOffset + 4096;
  const actionOffset = unitOffset + 1024;
  const terrain = new Uint8Array(VISUAL_CELLS);
  for (let i = 0; i < VISUAL_CELLS; i++) terrain[i] = fixture[mapOffset + i];

  const initialUnits = [];
  for (let u = 0; u < VISIBLE_UNITS; u++) {
    const off = unitOffset + u * 8;
    const x = view.getUint16(off, true);
    const y = view.getUint16(off + 2, true);
    const cell = (x + y * 64) % VISUAL_CELLS;
    initialUnits.push({
      id: u,
      cell,
      hp: fixture[off + 4] || 10,
      maxHp: fixture[off + 4] || 10,
      team: fixture[off + 5] & 1,
    });
  }

  // Group the 240 actions into 60 turns (4 actions/turn) for visible unit movement/damage updates.
  const turnActions = Array.from({ length: 60 }, (_, turn) => {
    const list = [];
    for (let k = 0; k < 4; k++) {
      const off = actionOffset + (turn * 4 + k) * 8;
      list.push({
        type: fixture[off],
        unit: fixture[off + 1] % VISIBLE_UNITS,
        targetCell: view.getUint16(off + 4, true) % VISUAL_CELLS,
      });
    }
    return list;
  });

  return { terrain, initialUnits, turnActions };
}

/** Build the real 12x8 DOM tactical board with terrain, 24 unit tokens + HP bars, and HUD. */
export function buildTacticsGridDom({ container, visualMeta = null }) {
  const wrap = document.createElement("div");
  wrap.dataset.wvjTacticsGrid = "1";
  wrap.style.font = "11px ui-monospace, monospace";
  wrap.style.color = "#d8e2f2";

  const grid = document.createElement("div");
  grid.setAttribute("role", "grid");
  grid.setAttribute("aria-label", "Tactics grid visual");
  grid.style.display = "grid";
  grid.style.gridTemplateColumns = `repeat(${VISUAL_COLS}, 34px)`;
  grid.style.gridTemplateRows = `repeat(${VISUAL_ROWS}, 34px)`;
  grid.style.gap = "2px";
  grid.style.border = "1px solid #555";
  grid.style.background = "#101015";
  grid.style.padding = "4px";

  const terrainColors = [
    "rgba(120,160,220,0.10)",
    "rgba(90,150,110,0.18)",
    "rgba(220,180,70,0.22)",
    "rgba(90,90,105,0.45)",
  ];

  const cells = [];
  for (let i = 0; i < VISUAL_CELLS; i++) {
    const cell = document.createElement("div");
    const tType = visualMeta ? (visualMeta.terrain[i] & 3) : 0;
    cell.dataset.wvjTacticsCell = "1";
    cell.dataset.cell = String(i);
    cell.dataset.terrain = String(tType);
    cell.style.width = "34px";
    cell.style.height = "34px";
    cell.style.boxSizing = "border-box";
    cell.style.border = "1px solid rgba(255,255,255,0.10)";
    cell.style.display = "flex";
    cell.style.flexDirection = "column";
    cell.style.alignItems = "center";
    cell.style.justifyContent = "center";
    cell.style.position = "relative";
    cell.style.background = terrainColors[tType];
    grid.append(cell);
    cells.push(cell);
  }
  wrap.append(grid);

  const unitStates = [];
  const unitTokens = [];
  const units = visualMeta?.initialUnits ?? [];
  for (const u of units) {
    const state = { ...u };
    unitStates.push(state);
    const token = document.createElement("div");
    token.className = `tactics-unit team-${u.team}`;
    token.dataset.wvjUnit = String(u.id);
    token.dataset.team = String(u.team);
    token.dataset.hp = String(u.hp);
    token.style.width = "26px";
    token.style.fontSize = "9px";
    token.style.lineHeight = "1.1";
    token.style.textAlign = "center";
    token.style.borderRadius = "3px";
    token.style.padding = "1px 2px";
    token.style.background = u.team === 0 ? "#2563eb" : "#b91c1c";
    token.style.color = "#fff";
    const badge = document.createElement("span");
    badge.className = "unit-badge";
    badge.textContent = `U${u.id}`;
    const hpBar = document.createElement("div");
    hpBar.className = "unit-hp";
    hpBar.style.height = "3px";
    hpBar.style.width = "100%";
    hpBar.style.background = "#4ade80";
    hpBar.style.marginTop = "1px";
    token.append(badge, hpBar);
    cells[u.cell].append(token);
    unitTokens.push({ token, badge, hpBar });
  }

  const status = document.createElement("div");
  status.dataset.wvjTacticsStatus = "1";
  status.style.marginTop = "6px";
  status.style.color = "#9ab";
  wrap.append(status);
  container.append(wrap);

  let prevSelectedIdx = -1;
  let prevFocusedIdx = -1;

  function applyTurn(state, domOpsRef, turnIndex = 0) {
    if (prevSelectedIdx >= 0) {
      const c = cells[prevSelectedIdx];
      delete c.dataset.selected;
      c.style.background = terrainColors[Number(c.dataset.terrain) & 3];
      domOpsRef.n += 1;
    }
    if (prevFocusedIdx >= 0 && prevFocusedIdx !== prevSelectedIdx) {
      const c = cells[prevFocusedIdx];
      delete c.dataset.focused;
      c.style.background = terrainColors[Number(c.dataset.terrain) & 3];
      domOpsRef.n += 1;
    } else if (prevFocusedIdx >= 0) {
      delete cells[prevFocusedIdx].dataset.focused;
    }

    // Apply per-turn unit movements and combat HP bar updates on real DOM tokens.
    const actionsForTurn = visualMeta?.turnActions?.[turnIndex] ?? [];
    for (const act of actionsForTurn) {
      const u = unitStates[act.unit];
      const ui = unitTokens[act.unit];
      if (!u || !ui) continue;
      if (act.type === 1) {
        u.cell = act.targetCell;
        cells[u.cell].append(ui.token);
        domOpsRef.n += 1;
      } else if (act.type === 2 || act.type === 4) {
        const dmg = act.type === 4 ? 3 : 1;
        u.hp = Math.max(0, u.hp - dmg);
        ui.token.dataset.hp = String(u.hp);
        const pct = u.maxHp > 0 ? Math.round((u.hp / u.maxHp) * 100) : 0;
        ui.hpBar.style.width = `${pct}%`;
        ui.hpBar.style.background = pct > 50 ? "#4ade80" : pct > 20 ? "#facc15" : "#f87171";
        domOpsRef.n += 2;
      }
    }

    const selIdx = state.selected % cells.length;
    const focIdx = state.focused % cells.length;
    const selected = cells[selIdx];
    selected.dataset.selected = "true";
    selected.style.background = "rgba(255, 200, 80, 0.55)";
    prevSelectedIdx = selIdx;
    domOpsRef.n += 1;

    const focused = cells[focIdx];
    focused.dataset.focused = "true";
    focused.style.background = focused === selected
      ? "rgba(255, 220, 120, 0.75)"
      : "rgba(120, 230, 140, 0.45)";
    prevFocusedIdx = focIdx;
    domOpsRef.n += 1;

    status.textContent = `turn ${state.turn} · initiative ${state.initiative} · ` +
      `objectives ${state.objectives[0]}/${state.objectives[1]} · selected ${state.selected} · focused ${state.focused}`;
    domOpsRef.n += 1;
  }

  function verifyFinal(finalVisual) {
    const selected = cells.find((c) => c.dataset.selected === "true");
    const focused = cells.find((c) => c.dataset.focused === "true");
    let ok = true;
    let firstBad = "";
    if (!selected || Number(selected.dataset.cell) !== finalVisual.selected % cells.length) {
      ok = false;
      firstBad = `selected cell: dom=${selected?.dataset.cell} model=${
        finalVisual.selected % cells.length
      }`;
    }
    if (ok && (!focused || Number(focused.dataset.cell) !== finalVisual.focused % cells.length)) {
      ok = false;
      firstBad = `focused cell: dom=${focused?.dataset.cell} model=${
        finalVisual.focused % cells.length
      }`;
    }
    if (ok && !status.textContent.includes(`turn ${finalVisual.turn}`)) {
      ok = false;
      firstBad = `status turn mismatch: ${status.textContent}`;
    }
    if (ok && unitTokens.length > 0) {
      const mountedUnits = grid.querySelectorAll("[data-wvj-unit]").length;
      if (mountedUnits !== unitTokens.length) {
        ok = false;
        firstBad = `unit token count mismatch: dom=${mountedUnits} expected=${unitTokens.length}`;
      }
    }
    return { ok, firstBad, cells: cells.length, units: unitTokens.length };
  }

  return { wrap, applyTurn, verifyFinal };
}

export function createTodomvcHost() {
  return {
    supportedTargets: SUPPORTED_TARGETS,
    run: async ({ iterations = 30, targets = ["js", "wasm"], onProgress = () => {} }) => {
      const { targets: activeTargets, skipped } = selectSupportedTargets(targets, SUPPORTED_TARGETS);
      // Hoist fixture generation and metadata parsing ONCE outside the timed loop.
      const fixture = generateFixture(TACTICS_ID);
      const visualMeta = parseVisualMetadata(fixture);

      const section = document.createElement("section");
      section.id = "wvj-todomvc-host";
      section.setAttribute("data-wvj-dom-host", WORKLOAD);
      section.style.margin = "16px 0";
      section.style.padding = "12px";
      section.style.border = "1px solid #666";
      section.style.borderRadius = "6px";
      section.style.background = "#101014";
      const heading = document.createElement("h2");
      heading.textContent = "Real DOM tactics grid (60-turn board, units, HP bars, and HUD)";
      heading.style.margin = "0 0 8px";
      heading.style.fontSize = "13px";
      heading.style.color = "#bcd";
      const note = document.createElement("p");
      note.textContent =
        "Simulates 128 units across 60 turns in JS or game-family.wasm, updates a 12x8 DOM board with terrain, 24 live unit tokens, HP bars, selection/focus highlights, and forced layout.";
      note.style.margin = "0 0 10px";
      note.style.fontSize = "11px";
      note.style.color = "#89a";
      const container = document.createElement("div");
      container.dataset.wvjTacticsContainer = "1";
      section.append(heading, note, container);
      document.querySelector("#main")?.prepend(section);

      const wasmExports = activeTargets.includes("wasm") ? await fetchWasm() : null;

      const runPass = (target, { keep = false } = {}) => {
        if (target !== "js" && target !== "wasm") {
          throw new Error(`Unsupported target for ${WORKLOAD}: ${target}`);
        }
        const dom = buildTacticsGridDom({ container, visualMeta });
        const t0 = performance.now();
        const result = target === "wasm"
          ? runGameWasm(TACTICS_ID, wasmExports, fixture)
          : runGameJavaScript(TACTICS_ID, fixture);
        const tComputeEnd = performance.now();
        const replay = result.replay;
        const ops = { n: 0 };
        for (let i = 0; i < replay.length; i++) dom.applyTurn(replay[i], ops, i);
        const tApplyEnd = performance.now();
        const layoutMs = forceStyleAndLayout(dom.wrap);
        const tEnd = performance.now();
        const verified = dom.verifyFinal(result.visual);
        if (!keep) dom.wrap.remove();
        return {
          ms: tEnd - t0,
          phases: {
            computeMs: tComputeEnd - t0,
            domApplyMs: tApplyEnd - tComputeEnd,
            layoutMs,
          },
          verified,
          domOps: ops.n,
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
          turns: 60,
          skippedTargets: skipped,
          note:
            "Fixture setup is hoisted out of the timed window; each pass times model compute, DOM board/unit/HP updates, and forced synchronous layout.",
        },
      };
    },
  };
}
