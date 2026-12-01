// Benchmark report rendering — scope-segmented tables and SVG charts.
//
// The rendering rules this module exists to enforce:
//   * one table per measurement scope, each with its own baseline and ratio;
//   * no ratio between measurements from different scopes;
//   * a missing measurement renders as an em dash, never as a zero or a
//     substituted neighbouring statistic;
//   * charts are SVG with real axes, so a 2 ms bar and a 200 ms bar are
//     visibly different;
//   * icons are inline SVG, never emoji.

import {
  amortizedTotalMs,
  breakEven,
  classifyDelivery,
  fetchDurationMs,
  fmtBytes,
  fmtMs,
  fmtRatio,
  ratio,
  SCOPE_ORDER,
  SCOPES,
} from "./measurement-model.js";

// ── Icons ─────────────────────────────────────────────────────────────────

const ICON_PATHS = {
  cache:
    "M4 7h16M4 7a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2M4 7v10a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7M8 11h8",
  network:
    "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M3 12h18M12 3c2.5 2.5 3.8 5.6 3.8 9s-1.3 6.5-3.8 9c-2.5-2.5-3.8-5.6-3.8-9S9.5 5.5 12 3",
  warn: "M12 4l8.7 15H3.3L12 4zm0 6v4m0 3v.5",
  check: "M4 12.5l5 5L20 6.5",
  info: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18m0 5v.5m0 3.5v5",
  clock: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18m0 4.5V12l3.5 2",
};

/** @param {string} name @param {string} [cls] */
export function icon(name, cls = "") {
  const d = ICON_PATHS[name];
  if (!d) return "";
  return `<svg class="wvj-icon ${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" ` +
    `stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" ` +
    `focusable="false"><path d="${d}"/></svg>`;
}

/** @param {string} s */
function esc(s) {
  return String(s ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
}

// ── Charts ────────────────────────────────────────────────────────────────

/** Round a value up to a readable axis maximum (1, 2, 2.5 or 5 × 10^n). */
function niceMax(value) {
  if (!(value > 0)) return 1;
  const exp = Math.floor(Math.log10(value));
  const base = 10 ** exp;
  const frac = value / base;
  const step = frac <= 1 ? 1 : frac <= 2 ? 2 : frac <= 2.5 ? 2.5 : frac <= 5 ? 5 : 10;
  return step * base;
}

function axisTicks(max, count = 4) {
  const out = [];
  for (let i = 0; i <= count; i++) out.push((max / count) * i);
  return out;
}

/**
 * Horizontal bar chart with a real linear axis, gridlines, and 95% CI
 * whiskers where the sample supports an interval.
 *
 * The previous chart mapped every bar through `Math.max(5, pct)` into a 9px
 * hairline track, so a 2 ms bar and a 76 ms bar looked the same. Bars here are
 * proportional and labelled outside the bar, so a short bar stays readable.
 *
 * @param {{ label: string, valueMs: number|null, lowMs?: number|null,
 *           highMs?: number|null, kind?: string }[]} rows
 * @param {{ title?: string, caption?: string, scale?: "auto"|"linear"|"log" }} [opts]
 */
function spreadLabelYs(items, minGap, minY, maxY) {
  const sorted = items.map((item, origIdx) => ({ ...item, origIdx, y: item.rawY }))
    .sort((a, b) => a.rawY - b.rawY);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].y - sorted[i - 1].y < minGap) {
      sorted[i].y = sorted[i - 1].y + minGap;
    }
  }
  const overflow = sorted.length > 0 ? sorted[sorted.length - 1].y - maxY : 0;
  if (overflow > 0) {
    for (let i = sorted.length - 1; i >= 0; i--) {
      sorted[i].y = Math.max(minY, sorted[i].y - overflow);
      if (i < sorted.length - 1 && sorted[i + 1].y - sorted[i].y < minGap) {
        sorted[i].y = Math.max(minY, sorted[i + 1].y - minGap);
      }
    }
  }
  const out = new Array(items.length);
  for (const s of sorted) out[s.origIdx] = s.y;
  return out;
}

function fmtAxisTick(t, useLog, max) {
  if (t === 0) return "0";
  if (useLog) {
    if (t < 0.001) return `${Math.round(t * 1e6)} ns`;
    if (t < 1) {
      const us = t * 1000;
      return `${us >= 10 || Math.abs(us - Math.round(us)) < 0.05 ? Math.round(us) : us.toFixed(1)} µs`;
    }
    return `${t >= 10 || Math.abs(t - Math.round(t)) < 0.05 ? Math.round(t) : t.toFixed(1)} ms`;
  }
  return fmtMs(t, max < 0.1 ? 3 : max < 1 ? 2 : max < 10 ? 1 : 0);
}

function logAxisTicks(logMin, max) {
  const out = [];
  for (let t = logMin; t <= max * 1.0001; t *= 10) out.push(t);
  const last = out[out.length - 1];
  if (last && max > last && Math.log10(max) - Math.log10(last) >= 0.22) {
    out.push(max);
  }
  return out;
}

function truncateLabel(str, maxChars) {
  const s = String(str ?? "");
  return s.length > maxChars ? `${s.slice(0, maxChars - 1).trimEnd()}…` : s;
}

export function barChartSvg(rows, { title = "", caption = "", scale = "auto" } = {}) {
  const usable = rows.filter((r) => typeof r.valueMs === "number" && Number.isFinite(r.valueMs));
  if (usable.length === 0) return "";
  const rawMax = Math.max(...usable.map((r) => Math.max(r.valueMs, r.highMs ?? 0)));
  const rawMin = Math.min(...usable.map((r) => r.valueMs));
  const useLog = scale === "log" ||
    (scale === "auto" && rawMin > 0 && rawMax / rawMin >= 25);
  const max = useLog ? rawMax : niceMax(rawMax);
  const logMin = useLog ? 10 ** Math.floor(Math.log10(rawMin)) : 0;
  const rowH = 24;
  const maxLabelChars = Math.max(...rows.map((r) => String(r.label ?? "").length), 12);
  const labelW = Math.min(260, Math.max(156, Math.round(maxLabelChars * 7.2 + 24)));
  const valueW = 86;
  const padTop = 20;
  const padBottom = 24;
  const plotW = 340;
  const width = labelW + plotW + valueW;
  const height = padTop + rows.length * rowH + padBottom;
  const x = (v) => {
    if (!useLog) return labelW + (v / max) * plotW;
    const clamped = Math.max(v, logMin);
    const span = Math.max(1e-9, Math.log10(max) - Math.log10(logMin));
    return labelW + ((Math.log10(clamped) - Math.log10(logMin)) / span) * plotW;
  };

  const ticks = useLog ? logAxisTicks(logMin, max) : axisTicks(max);

  const grid = ticks.map((t) =>
    `<line class="wvj-grid" x1="${x(t).toFixed(1)}" y1="${padTop - 8}" ` +
    `x2="${x(t).toFixed(1)}" y2="${padTop + rows.length * rowH}"/>` +
    `<text class="wvj-axis-label" x="${x(t).toFixed(1)}" ` +
    `y="${padTop + rows.length * rowH + 16}" text-anchor="middle">${
      fmtAxisTick(t, useLog, max)
    }</text>`
  ).join("");

  const bars = rows.map((r, i) => {
    const y = padTop + i * rowH;
    const cy = y + rowH / 2;
    const labelEl = `<text class="wvj-bar-label" x="${labelW - 10}" y="${cy}" ` +
      `text-anchor="end" dominant-baseline="middle">${esc(r.label)}</text>`;
    if (typeof r.valueMs !== "number" || !Number.isFinite(r.valueMs)) {
      return labelEl +
        `<text class="wvj-bar-value wvj-absent" x="${labelW + 6}" y="${cy}" ` +
        `dominant-baseline="middle">not measured</text>`;
    }
    const w = Math.max(1.5, x(r.valueMs) - labelW);
    const barH = 13;
    const kind = r.kind ? ` wvj-bar-${r.kind}` : "";
    let whisker = "";
    if (typeof r.lowMs === "number" && typeof r.highMs === "number" && r.highMs > r.lowMs) {
      const x1 = x(r.lowMs), x2 = x(r.highMs);
      whisker =
        `<line class="wvj-ci" x1="${x1.toFixed(1)}" y1="${cy}" x2="${x2.toFixed(1)}" y2="${cy}"/>` +
        `<line class="wvj-ci" x1="${x1.toFixed(1)}" y1="${cy - 4}" x2="${x1.toFixed(1)}" y2="${
          cy + 4
        }"/>` +
        `<line class="wvj-ci" x1="${x2.toFixed(1)}" y1="${cy - 4}" x2="${x2.toFixed(1)}" y2="${
          cy + 4
        }"/>`;
    }
    return labelEl +
      `<rect class="wvj-bar${kind}" x="${labelW}" y="${cy - barH / 2}" width="${
        w.toFixed(1)
      }" height="${barH}" rx="2"><title>${esc(r.label)}: ${fmtMs(r.valueMs)}</title></rect>` +
      whisker +
      `<text class="wvj-bar-value" x="${(labelW + plotW + 8).toFixed(1)}" y="${cy}" ` +
      `dominant-baseline="middle">${fmtMs(r.valueMs)}</text>`;
  }).join("");

  const scaleNote = useLog
    ? "Logarithmic axis: the fastest and slowest engines here differ by more than 25x, " +
      "which a linear axis renders as one long bar and several stubs."
    : "";
  const fullCaption = [caption, scaleNote].filter(Boolean).join(" ");

  return `<figure class="wvj-chart">` +
    (title ? `<figcaption class="wvj-chart-title">${esc(title)}</figcaption>` : "") +
    `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${
      esc(title || "bar chart")
    }" preserveAspectRatio="xMinYMin meet">${grid}${bars}</svg>` +
    (fullCaption ? `<p class="wvj-chart-caption">${esc(fullCaption)}</p>` : "") +
    `</figure>`;
}

/**
 * Grouped paired horizontal bar chart: visually pairs two bars per workload
 * with alternating row shading, horizontal dividers between workloads, a single
 * unrepeated workload title per pair, and an explicit legend.
 *
 * @param {{ title: string, subtitle?: string,
 *           bars: { tag: string, label: string, valueMs: number|null, kind?: string }[] }[]} groups
 * @param {{ title?: string, caption?: string, scale?: "auto"|"linear"|"log",
 *           legend?: { label: string, kind: string }[] }} [opts]
 */
export function groupedBarChartSvg(
  groups,
  { title = "", caption = "", scale = "auto", legend = [] } = {},
) {
  const allBars = groups.flatMap((g) => g.bars ?? []);
  const usable = allBars.filter((b) => typeof b.valueMs === "number" && Number.isFinite(b.valueMs));
  if (groups.length === 0 || usable.length === 0) return "";

  const rawMax = Math.max(...usable.map((b) => b.valueMs));
  const rawMin = Math.min(...usable.map((b) => b.valueMs));
  const useLog = scale === "log" ||
    (scale === "auto" && rawMin > 0 && rawMax / rawMin >= 25);
  const max = useLog ? rawMax : niceMax(rawMax);
  const logMin = useLog ? 10 ** Math.floor(Math.log10(rawMin)) : 0;

  const barH = 12;
  const barGap = 4;
  const groupPadY = 10;
  const padTop = 8;
  const padBottom = 26;

  // Dynamic per-group height so mixed 2-bar (JS + Track A) and 3-bar (JS + Track A + Track B)
  // charts have tight, even spacing without blank gaps.
  const groupLayouts = [];
  let cursorY = padTop;
  for (const g of groups) {
    const count = Math.max(g.bars?.length ?? 0, 2);
    const h = groupPadY * 2 + count * barH + Math.max(0, count - 1) * barGap;
    groupLayouts.push({ y: cursorY, h });
    cursorY += h;
  }

  const labelW = 204;
  const plotW = 264;
  const valueW = 162;
  const width = labelW + plotW + valueW;
  const plotBottom = cursorY;
  const height = plotBottom + padBottom;

  const x = (v) => {
    if (!useLog) return labelW + (v / max) * plotW;
    const clamped = Math.max(v, logMin);
    const span = Math.max(1e-9, Math.log10(max) - Math.log10(logMin));
    return labelW + ((Math.log10(clamped) - Math.log10(logMin)) / span) * plotW;
  };

  const ticks = useLog ? logAxisTicks(logMin, max) : axisTicks(max);

  const bands = groups.map((_g, gi) => {
    const { y: gy, h: gh } = groupLayouts[gi];
    const zebra = gi % 2 === 1
      ? `<rect class="wvj-group-band" x="0" y="${gy}" width="${width}" height="${gh}" rx="4"/>`
      : "";
    const sep = gi > 0
      ? `<line class="wvj-group-sep" x1="4" y1="${gy}" x2="${width - 4}" y2="${gy}"/>`
      : "";
    return zebra + sep;
  }).join("");

  const grid = ticks.map((t) =>
    `<line class="wvj-grid" x1="${x(t).toFixed(1)}" y1="${padTop}" ` +
    `x2="${x(t).toFixed(1)}" y2="${plotBottom}"/>` +
    `<text class="wvj-axis-label" x="${x(t).toFixed(1)}" ` +
    `y="${plotBottom + 16}" text-anchor="middle">${fmtAxisTick(t, useLog, max)}</text>`
  ).join("");

  const spine =
    `<line class="wvj-axis-spine" x1="${labelW}" y1="${padTop}" x2="${labelW}" y2="${plotBottom}"/>`;

  const body = groups.map((g, gi) => {
    const { y: gy, h: gh } = groupLayouts[gi];
    const midY = gy + gh / 2;
    const titleY = g.subtitle ? midY - 7 : midY;
    const subY = midY + 9;
    const titleEl = `<text class="wvj-group-title" x="${labelW - 12}" y="${titleY}" ` +
      `text-anchor="end" dominant-baseline="middle"><title>${esc(g.title)}</title>${
        esc(truncateLabel(g.title, 24))
      }</text>`;
    const subEl = g.subtitle
      ? `<text class="wvj-group-sub" x="${labelW - 12}" y="${subY}" ` +
        `text-anchor="end" dominant-baseline="middle">${esc(truncateLabel(g.subtitle, 28))}</text>`
      : "";

    const barsSvg = (g.bars ?? []).map((b, bi) => {
      const by = gy + groupPadY + bi * (barH + barGap);
      const cy = by + barH / 2;
      if (typeof b.valueMs !== "number" || !Number.isFinite(b.valueMs)) {
        return `<text class="wvj-bar-value wvj-absent" x="${labelW + 6}" y="${cy}" ` +
          `dominant-baseline="middle">not measured</text>`;
      }
      const w = Math.max(2, x(b.valueMs) - labelW);
      const kind = b.kind ? ` wvj-bar-${b.kind}` : "";
      const tagSpan = b.tag ? `<tspan class="wvj-bar-tag"> · ${esc(b.tag)}</tspan>` : "";
      return `<rect class="wvj-bar${kind}" x="${labelW}" y="${by}" width="${
        w.toFixed(1)
      }" height="${barH}" rx="2"><title>${esc(g.title)} (${esc(b.label)}): ${
        fmtMs(b.valueMs)
      }</title></rect>` +
        `<text class="wvj-bar-value" x="${(labelW + plotW + 10).toFixed(1)}" y="${
          (cy + 4).toFixed(1)
        }">${fmtMs(b.valueMs)}${tagSpan}</text>`;
    }).join("");

    return `<g class="wvj-bar-group">${titleEl}${subEl}${barsSvg}</g>`;
  }).join("");

  const legendHtml = legend.length > 0
    ? `<div class="wvj-chart-legend" role="list" aria-label="Series legend">${
      legend.map((item) =>
        `<span class="wvj-legend-item" role="listitem"><span class="wvj-legend-swatch wvj-swatch-${
          esc(item.kind)
        }" aria-hidden="true"></span>${esc(item.label)}</span>`
      ).join("")
    }</div>`
    : "";

  const scaleNote = useLog
    ? "Logarithmic axis: the fastest and slowest engines here differ by more than 25x, " +
      "which a linear axis renders as one long bar and several stubs."
    : "";
  const fullCaption = [caption, scaleNote].filter(Boolean).join(" ");

  return `<figure class="wvj-chart wvj-chart-grouped">` +
    (title ? `<figcaption class="wvj-chart-title">${esc(title)}</figcaption>` : "") +
    legendHtml +
    `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${
      esc(title || "paired bar chart")
    }" preserveAspectRatio="xMinYMin meet">${bands}${grid}${spine}${body}</svg>` +
    (fullCaption ? `<p class="wvj-chart-caption">${esc(fullCaption)}</p>` : "") +
    `</figure>`;
}

/**
 * Amortization chart: cumulative time against invocation count for each
 * engine, so the crossing point where a slower-to-deliver engine overtakes
 * JavaScript is visible rather than asserted.
 *
 * @param {{ label: string, deliveryMs: number|null, perMs: number|null, kind?: string }[]} series
 * @param {{ maxInvocations?: number, title?: string, caption?: string }} [opts]
 */
export function amortizationChartSvg(series, {
  maxInvocations = 0,
  title = "",
  caption = "",
} = {}) {
  const usable = series.filter((s) => typeof s.perMs === "number" && Number.isFinite(s.perMs));
  if (usable.length < 2) return "";

  const base = usable.find((s) => s.kind === "js") ?? usable[0];
  // Pick an x-range that actually contains every crossing, with headroom.
  let n = maxInvocations;
  if (!n) {
    let furthest = 10;
    for (const s of usable) {
      if (s === base) continue;
      const be = breakEven({
        baselineDeliveryMs: base.deliveryMs,
        baselinePerMs: base.perMs,
        candidateDeliveryMs: s.deliveryMs,
        candidatePerMs: s.perMs,
      });
      if (be.status === "ok" && be.invocations) furthest = Math.max(furthest, be.invocations);
    }
    n = Math.max(10, Math.ceil(furthest * 2));
  }

  const maxY = niceMax(
    Math.max(...usable.map((s) => amortizedTotalMs(s.deliveryMs, s.perMs, n) ?? 0)),
  );
  const padL = 58, padR = 128, padT = 18, padB = 34;
  const plotW = 320, plotH = 165;
  const width = padL + plotW + padR;
  const height = padT + plotH + padB;
  const px = (i) => padL + (i / n) * plotW;
  const py = (v) => padT + plotH - (v / maxY) * plotH;

  const gridY = axisTicks(maxY).map((t) =>
    `<line class="wvj-grid" x1="${padL}" y1="${py(t).toFixed(1)}" x2="${padL + plotW}" y2="${
      py(t).toFixed(1)
    }"/>` +
    `<text class="wvj-axis-label" x="${padL - 8}" y="${py(t).toFixed(1)}" text-anchor="end" ` +
    `dominant-baseline="middle">${
      t === 0 ? "0" : fmtMs(t, maxY < 1 ? 2 : maxY < 10 ? 1 : 0)
    }</text>`
  ).join("");

  const gridX = [0, 0.25, 0.5, 0.75, 1].map((f) => {
    const i = Math.round(n * f);
    return `<line class="wvj-grid" x1="${px(i).toFixed(1)}" y1="${padT}" x2="${
      px(i).toFixed(1)
    }" y2="${padT + plotH}"/>` +
      `<text class="wvj-axis-label" x="${px(i).toFixed(1)}" y="${
        padT + plotH + 16
      }" text-anchor="middle">${i}</text>`;
  }).join("");

  const endLabelYs = spreadLabelYs(
    usable.map((s) => ({ rawY: py(amortizedTotalMs(s.deliveryMs, s.perMs, n) ?? 0) })),
    13,
    padT + 6,
    padT + plotH - 4,
  );
  const lines = usable.map((s, idx) => {
    const y0 = amortizedTotalMs(s.deliveryMs, s.perMs, 0) ?? 0;
    const y1 = amortizedTotalMs(s.deliveryMs, s.perMs, n) ?? 0;
    const cls = `wvj-line wvj-series-${idx % 7}${s.kind === "js" ? " wvj-line-base" : ""}`;
    const label = `<text class="wvj-series-label wvj-series-text-${idx % 7}" x="${
      padL + plotW + 8
    }" y="${endLabelYs[idx].toFixed(1)}" dominant-baseline="middle">${esc(s.label)}</text>`;
    return `<line class="${cls}" x1="${px(0).toFixed(1)}" y1="${py(y0).toFixed(1)}" x2="${
      px(n).toFixed(1)
    }" y2="${py(y1).toFixed(1)}"><title>${esc(s.label)}</title></line>` + label;
  }).join("");

  // Mark each crossing against the baseline.
  const markers = usable.map((s) => {
    if (s === base) return "";
    const be = breakEven({
      baselineDeliveryMs: base.deliveryMs,
      baselinePerMs: base.perMs,
      candidateDeliveryMs: s.deliveryMs,
      candidatePerMs: s.perMs,
    });
    if (be.status !== "ok" || !be.invocations || be.invocations > n) return "";
    const cx = px(be.invocations);
    const cy = py(amortizedTotalMs(s.deliveryMs, s.perMs, be.invocations) ?? 0);
    return `<circle class="wvj-crossing" cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="4">` +
      `<title>${esc(s.label)} overtakes ${
        esc(base.label)
      } at ${be.invocations} invocations</title>` +
      `</circle>`;
  }).join("");

  return `<figure class="wvj-chart wvj-chart-wide">` +
    (title ? `<figcaption class="wvj-chart-title">${esc(title)}</figcaption>` : "") +
    `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${
      esc(title || "amortization chart")
    }" preserveAspectRatio="xMinYMin meet">` +
    gridY + gridX + lines + markers +
    `<text class="wvj-axis-title" x="${padL + plotW / 2}" y="${
      height - 6
    }" text-anchor="middle">invocations after page load</text>` +
    `</svg>` +
    (caption ? `<p class="wvj-chart-caption">${esc(caption)}</p>` : "") +
    `</figure>`;
}

/**
 * Iteration trajectory line chart: plotting duration (ms) across iteration index (1..N)
 * for each engine so warmup, JIT compilation, and steady-state stability are inspectable.
 *
 * @param {{ label: string, samples: number[], kind?: string }[]} series
 * @param {{ title?: string, caption?: string }} [opts]
 */
export function trajectoryChartSvg(series, { title = "", caption = "" } = {}) {
  const usable = series.filter((s) => Array.isArray(s.samples) && s.samples.length > 1);
  if (usable.length === 0) return "";

  const maxLen = Math.max(...usable.map((s) => s.samples.length));
  const allVals = usable.flatMap((s) => s.samples.filter((v) => typeof v === "number" && v > 0));
  if (allVals.length === 0) return "";
  const rawMax = Math.max(...allVals);
  const maxY = niceMax(rawMax);

  const padL = 58, padR = 128, padT = 18, padB = 34;
  const plotW = 320, plotH = 165;
  const width = padL + plotW + padR;
  const height = padT + plotH + padB;

  const px = (i) => padL + (i / Math.max(1, maxLen - 1)) * plotW;
  const py = (v) => padT + plotH - (Math.min(v, maxY) / maxY) * plotH;

  const gridY = axisTicks(maxY).map((t) =>
    `<line class="wvj-grid" x1="${padL}" y1="${py(t).toFixed(1)}" x2="${padL + plotW}" y2="${
      py(t).toFixed(1)
    }"/>` +
    `<text class="wvj-axis-label" x="${padL - 8}" y="${
      py(t).toFixed(1)
    }" text-anchor="end" dominant-baseline="middle">${
      t === 0 ? "0" : fmtMs(t, maxY < 1 ? 2 : maxY < 10 ? 1 : 0)
    }</text>`
  ).join("");

  const xTicks = [0, 0.25, 0.5, 0.75, 1].map((f) => {
    const idx = Math.round((maxLen - 1) * f);
    return `<line class="wvj-grid" x1="${px(idx).toFixed(1)}" y1="${padT}" x2="${
      px(idx).toFixed(1)
    }" y2="${padT + plotH}"/>` +
      `<text class="wvj-axis-label" x="${px(idx).toFixed(1)}" y="${
        padT + plotH + 16
      }" text-anchor="middle">${idx + 1}</text>`;
  }).join("");

  const trajLabelYs = spreadLabelYs(
    usable.map((s) => ({ rawY: py(s.samples[s.samples.length - 1] ?? 0) })),
    13,
    padT + 6,
    padT + plotH - 4,
  );
  const polylines = usable.map((s, idx) => {
    const points = s.samples.map((v, i) => `${px(i).toFixed(1)},${py(v).toFixed(1)}`).join(" ");
    const cls = `wvj-line wvj-series-${idx % 7}${s.kind === "js" ? " wvj-line-base" : ""}`;
    const label = `<text class="wvj-series-label wvj-series-text-${idx % 7}" x="${
      padL + plotW + 8
    }" y="${trajLabelYs[idx].toFixed(1)}" dominant-baseline="middle">${esc(s.label)}</text>`;
    return `<polyline class="${cls}" fill="none" stroke-width="2" points="${points}"><title>${
      esc(s.label)
    }</title></polyline>` + label;
  }).join("");

  return `<figure class="wvj-chart wvj-chart-wide">` +
    (title ? `<figcaption class="wvj-chart-title">${esc(title)}</figcaption>` : "") +
    `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${
      esc(title || "trajectory chart")
    }" preserveAspectRatio="xMinYMin meet">` +
    gridY + xTicks + polylines +
    `<text class="wvj-axis-title" x="${padL + plotW / 2}" y="${
      height - 6
    }" text-anchor="middle">iteration index</text>` +
    `</svg>` +
    (caption ? `<p class="wvj-chart-caption">${esc(caption)}</p>` : "") +
    `</figure>`;
}

/**
 * Size vs speed 2D scatter plot: binary payload size (bytes) vs warm execution median (ms).
 *
 * @param {{ label: string, bytes: number|null, valueMs: number|null, kind?: string }[]} rows
 * @param {{ title?: string, caption?: string }} [opts]
 */
export function sizeVsSpeedChartSvg(rows, { title = "", caption = "" } = {}) {
  const usable = rows.filter((r) =>
    typeof r.bytes === "number" && r.bytes > 0 && typeof r.valueMs === "number" && r.valueMs > 0
  );
  if (usable.length === 0) return "";

  const minBytes = Math.min(...usable.map((r) => r.bytes));
  const maxBytes = Math.max(...usable.map((r) => r.bytes));
  const maxMs = niceMax(Math.max(...usable.map((r) => r.valueMs)));

  const logMin = Math.max(1, 10 ** Math.floor(Math.log10(minBytes)));
  const logMax = Math.max(10, 10 ** Math.ceil(Math.log10(maxBytes)));
  const logSpan = Math.max(1, Math.log10(logMax) - Math.log10(logMin));

  const padL = 58, padR = 36, padT = 20, padB = 36;
  const plotW = 396, plotH = 172;
  const width = padL + plotW + padR;
  const height = padT + plotH + padB;

  const px = (b) => {
    const clamped = Math.max(b, logMin);
    return padL + ((Math.log10(clamped) - Math.log10(logMin)) / logSpan) * plotW;
  };
  const py = (v) => padT + plotH - (Math.min(v, maxMs) / maxMs) * plotH;

  const gridY = axisTicks(maxMs).map((t) =>
    `<line class="wvj-grid" x1="${padL}" y1="${py(t).toFixed(1)}" x2="${padL + plotW}" y2="${
      py(t).toFixed(1)
    }"/>` +
    `<text class="wvj-axis-label" x="${padL - 8}" y="${
      py(t).toFixed(1)
    }" text-anchor="end" dominant-baseline="middle">${
      t === 0 ? "0" : fmtMs(t, maxMs < 1 ? 2 : maxMs < 10 ? 1 : 0)
    }</text>`
  ).join("");

  const xTicks = [];
  for (let t = logMin; t <= logMax * 1.0001; t *= 10) {
    xTicks.push(
      `<line class="wvj-grid" x1="${px(t).toFixed(1)}" y1="${padT}" x2="${px(t).toFixed(1)}" y2="${
        padT + plotH
      }"/>` +
        `<text class="wvj-axis-label" x="${px(t).toFixed(1)}" y="${
          padT + plotH + 16
        }" text-anchor="middle">${fmtBytes(t)}</text>`,
    );
  }

  // Plot an exact anchor dot at (cx, cy) and place a numbered badge nearby with
  // a subtle leader line whenever compilers cluster, so true Y/X coordinates
  // stay exact while numbered badges never collide.
  const placedBadges = [];
  const points = usable.map((r, idx) => {
    const cxNum = px(r.bytes);
    const cyNum = py(r.valueMs);
    let bx = cxNum;
    let by = cyNum;
    let shifted = false;
    for (let step = 0; step < 8; step++) {
      const collides = placedBadges.some((p) => {
        const dx = bx - p.x;
        const dy = by - p.y;
        return dx * dx + dy * dy < 17 * 17;
      });
      if (!collides) break;
      shifted = true;
      bx = Math.min(padL + plotW - 9, bx + 15);
      by = Math.max(padT + 9, by - 11);
    }
    placedBadges.push({ x: bx, y: by });
    const seriesIdx = idx % 7;
    const leader = shifted
      ? `<line class="wvj-grid" x1="${cxNum.toFixed(1)}" y1="${cyNum.toFixed(1)}" x2="${
        bx.toFixed(1)
      }" y2="${by.toFixed(1)}"/><circle cx="${cxNum.toFixed(1)}" cy="${
        cyNum.toFixed(1)
      }" r="3" class="wvj-scatter-dot wvj-series-${seriesIdx}"/>`
      : "";
    return `<g class="wvj-scatter-point">${leader}` +
      `<circle cx="${bx.toFixed(1)}" cy="${by.toFixed(1)}" r="8" class="wvj-scatter-dot wvj-series-${seriesIdx}"><title>${
        idx + 1
      }. ${esc(r.label)}: ${fmtBytes(r.bytes)}, ${fmtMs(r.valueMs)}</title></circle>` +
      `<text class="wvj-scatter-num" x="${bx.toFixed(1)}" y="${
        (by + 0.5).toFixed(1)
      }" text-anchor="middle" dominant-baseline="middle">${idx + 1}</text>` +
      `</g>`;
  }).join("");

  const legendHtml = `<div class="wvj-scatter-legend" role="list" aria-label="Engine size and speed legend">${
    usable.map((r, idx) =>
      `<span class="wvj-scatter-legend-item" role="listitem">` +
      `<span class="wvj-scatter-badge wvj-scatter-badge-${idx % 7}" aria-hidden="true">${
        idx + 1
      }</span>` +
      `<span><strong>${esc(r.label)}</strong> (${fmtBytes(r.bytes)} · ${
        fmtMs(r.valueMs)
      })</span></span>`
    ).join("")
  }</div>`;

  return `<figure class="wvj-chart wvj-chart-wide">` +
    (title ? `<figcaption class="wvj-chart-title">${esc(title)}</figcaption>` : "") +
    `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${
      esc(title || "size vs speed chart")
    }" preserveAspectRatio="xMinYMin meet">` +
    gridY + xTicks.join("") + points +
    `<text class="wvj-axis-title" x="${padL + plotW / 2}" y="${
      height - 6
    }" text-anchor="middle">binary payload footprint (log bytes)</text>` +
    `</svg>` +
    legendHtml +
    (caption ? `<p class="wvj-chart-caption">${esc(caption)}</p>` : "") +
    `</figure>`;
}

// ── Tables ────────────────────────────────────────────────────────────────

const GITHUB_BLOB_BASE = "https://github.com/PaulKinlan/wasm-vs-js/blob/main";

const PUBLIC_ROOTED_SOURCES = new Set([
  "benchmarks/image-demo-js-engine.js",
  "benchmarks/vdom-diff-patch-demo/engine.js",
  "benchmarks/regex-automata-duel-demo/engine.js",
  "benchmarks/dom-grid-movement/engine.js",
  "benchmarks/dom-keyed-list-mutation/engine.js",
  "benchmarks/dom-nested-tree-mutation/engine.js",
  "benchmarks/dom-table-sort-filter-pagination/engine.js",
  "benchmarks/dom-dependent-form-validation/engine.js",
  "benchmarks/dom-virtualized-scrolling/engine.js",
  "benchmarks/compression-zstd-roundtrip/engine.js",
  "benchmarks/ml-quantized-image-inference/engine.js",
  "benchmarks/media-image-decode-batch/engine.js",
  "benchmarks/media-photo-thumbnail/engine.js",
  "benchmarks/text-unicode-editor/engine.js",
  "benchmarks/server-wasi-request-handler/engine.js",
  "benchmarks/tooling-minify-format/engine.js",
  "benchmarks/tooling-typescript-rebuild/engine.js",
]);

/**
 * Map a served or repo-relative source path to its exact GitHub blob URL.
 * @param {string | null | undefined} source
 * @returns {string}
 */
export function sourceToGitHubUrl(source) {
  if (!source) return "";
  const clean = String(source).replace(/^\//, "");
  if (!clean) return "";
  if (
    clean.startsWith("public/") || clean.startsWith("docs/") || clean.startsWith("artifacts/v2/")
  ) {
    return `${GITHUB_BLOB_BASE}/${clean}`;
  }
  if (clean.startsWith("demo-assets/") || PUBLIC_ROOTED_SOURCES.has(clean)) {
    return `${GITHUB_BLOB_BASE}/public/${clean}`;
  }
  return `${GITHUB_BLOB_BASE}/${clean}`;
}

function ciCell(summary) {
  if (!summary) return "—";
  const p50 = fmtMs(summary.p50Ms);
  if (!summary.ci95) return `${p50}<br><small class="muted">n=${summary.n}, no interval</small>`;
  return `${p50}<br><small class="muted">95% CI ${fmtMs(summary.ci95.lowMs)} – ${
    fmtMs(summary.ci95.highMs)
  } · n=${summary.n}</small>`;
}

/**
 * One scope, one table, one baseline.
 *
 * @param {{ scopeId: string, rows: { label: string, summary: any, toolchain?: string,
 *           source?: string|null, githubSourceUrl?: string|null,
 *           outputDigest?: string|null, equivalence?: string|null,
 *           declaredTolerance?: number|null,
 *           bytes?: number|null, binaryUrl?: string|null, note?: string }[],
 *           baselineLabel?: string, iterations?: number }} input
 */
export function scopeTableHtml({ scopeId, rows, baselineLabel = "JavaScript", iterations }) {
  const scope = SCOPES[scopeId];
  const present = rows.filter((r) => r.summary);
  if (present.length === 0) return "";
  const baseline = present.find((r) => r.label === baselineLabel) ?? present[0];

  const body = rows.map((r) => {
    const s = r.summary;
    const rr = s && r !== baseline ? ratio(baseline.summary, s) : null;
    const ratioCell = r === baseline
      ? `1.00× <small class="muted">(baseline)</small>`
      : rr && rr.status === "ok"
      ? `<strong>${fmtRatio(rr)}</strong>${
        rr.lowRatio && rr.highRatio
          ? `<br><small class="muted">${rr.lowRatio.toFixed(2)}–${rr.highRatio.toFixed(2)}×</small>`
          : ""
      }`
      : "—";
    const ghUrl = r.githubSourceUrl || (r.source ? sourceToGitHubUrl(r.source) : "");
    const src = r.source
      ? `<a class="commit-link" href="${esc(r.source.startsWith("/") ? r.source : "/" + r.source)}"
           target="_blank" rel="noopener">${esc(r.source.split("/").pop() ?? r.source)}</a>${
        ghUrl
          ? ` · <a class="commit-link" href="${
            esc(ghUrl)
          }" target="_blank" rel="noopener">GitHub</a>`
          : ""
      }`
      : "";
    const outTitle = r.outputDigest
      ? ` title="Verified output digest: ${esc(r.outputDigest)}"`
      : "";
    const outLabel = r.outputDigest
      ? (r.outputDigest.length > 18 ? `${r.outputDigest.slice(0, 16)}…` : r.outputDigest)
      : "";
    const tolNote = r.equivalence === "reassociated" && r.declaredTolerance != null
      ? `<br><small class="muted">reassociated ≤ ${esc(String(r.declaredTolerance))}</small>`
      : "";
    const outCell = r.outputDigest
      ? `<code class="wvj-digest"${outTitle}>${esc(outLabel)}</code>${tolNote}`
      : (tolNote ? `<span class="muted">within tol</span>${tolNote}` : "—");
    const binCell = r.bytes
      ? (r.binaryUrl
        ? `<a class="commit-link" href="${
          esc(r.binaryUrl.startsWith("/") ? r.binaryUrl : "/" + r.binaryUrl)
        }" target="_blank" rel="noopener">${fmtBytes(r.bytes)}</a>`
        : fmtBytes(r.bytes))
      : "";
    const spreadCell = s
      ? `<span class="wvj-nowrap">${fmtMs(s.minMs)}–${fmtMs(s.maxMs)}</span><br><small class="muted">p90 ${
        fmtMs(s.p90Ms)
      } · MAD ${fmtMs(s.madMs)}</small>`
      : "—";
    const srcParts = [binCell, src].filter(Boolean).join(" · ");
    return `<tr${r === baseline ? ' class="is-baseline"' : ""}>
      <th scope="row">${esc(r.label)}${
      r.note ? `<br><small class="muted">${esc(r.note)}</small>` : ""
    }</th>
      <td class="num">${ciCell(s)}</td>
      <td class="num">${ratioCell}</td>
      <td class="num">${spreadCell}</td>
      <td>${srcParts || "—"}${
      r.toolchain ? `<div><small><code>${esc(r.toolchain)}</code></small></div>` : ""
    }</td>
      <td>${outCell}</td>
    </tr>`;
  }).join("");

  return `<div class="scope-block" data-scope="${scopeId}">
    <div class="scope-head">
      <h3 class="scope-title">${esc(scope.label)}${scopeId === "kernel" ? " (Track A Baselines)" : ""}</h3>
      <p class="scope-question">${esc(scope.question)}</p>
      <dl class="scope-bounds">
        <div><dt>Counts</dt><dd>${esc(scope.includes)}</dd></div>
        <div><dt>Excludes</dt><dd>${esc(scope.excludes)}</dd></div>
      </dl>
    </div>
    <div class="table-wrap">
      <table class="results-table">
        <caption>${esc(scope.label)}: ${esc(scope.unit)}${
    iterations ? ` · ${iterations} timed samples per engine` : ""
  }</caption>
        <thead><tr>
          <th scope="col">Engine</th>
          <th scope="col" class="num">Median (95% CI)</th>
          <th scope="col" class="num">vs ${esc(baseline.label)}</th>
          <th scope="col" class="num">Range (p90 / MAD)</th>
          <th scope="col">Binary &amp; source</th>
          <th scope="col">Output</th>
        </tr></thead>
        <tbody>${body}</tbody>
      </table>
    </div>
  </div>`;
}

function renderSourcePair(sourceUrl, githubUrl) {
  if (!sourceUrl && !githubUrl) return "";
  const localHref = sourceUrl
    ? (sourceUrl.startsWith("/") ? sourceUrl : `/${sourceUrl}`)
    : "";
  const ghHref = githubUrl || (localHref ? sourceToGitHubUrl(localHref) : "");
  const parts = [];
  if (localHref) {
    const name = localHref.split("/").pop() ?? localHref;
    parts.push(
      `<a class="commit-link" href="${esc(localHref)}" target="_blank" rel="noopener">${
        esc(name)
      }</a>`,
    );
  }
  if (ghHref) {
    parts.push(
      `<a class="commit-link" href="${esc(ghHref)}" target="_blank" rel="noopener">GitHub</a>`,
    );
  }
  return parts.join(" · ");
}

/**
 * Dedicated Track B section comparing each target-specific optimization
 * directly against its own Track A baseline, with links to both source files
 * and a paired Track A vs Track B bar chart.
 */
export function trackBComparisonHtml({
  trackARows = [],
  trackBRows = [],
  iterations = 0,
  showEmptyNotice = false,
}) {
  const presentB = trackBRows.filter((r) => r.summary);
  if (presentB.length === 0) {
    if (!showEmptyNotice) return "";
    return `<div class="scope-block" data-scope="track-b" data-track-b-status="none">
      <div class="scope-head">
        <h3 class="scope-title">Track B Optimizations</h3>
      </div>
      <p class="notice">
        <strong>Track B: none for this workload (Track A baselines only).</strong>
        No bit-identical Track B optimization (Wasm SIMD/tiling or JS <code>js-opt</code>)
        is registered for this workload. All kernel numbers above compare Track A default-output
        baselines fairly across languages.
        <a class="commit-link" href="/benchmarks/track-b/">Browse all Track B implementations →</a>
      </p>
    </div>`;
  }
  const byKey = new Map(trackARows.map((r) => [r.key, r]));

  const chartGroups = [];
  for (const r of presentB) {
    const baseRow = r.baseline ? byKey.get(r.baseline) : null;
    if (!baseRow?.summary) continue;
    const rr = ratio(baseRow.summary, r.summary);
    const subtitle = rr.status === "ok"
      ? `${fmtRatio(rr)} vs ${baseRow.label}`
      : `vs ${baseRow.label}`;
    chartGroups.push({
      title: r.label,
      subtitle,
      bars: [
        {
          tag: "Track A",
          label: `${baseRow.label} (Track A baseline)`,
          valueMs: baseRow.summary.p50Ms,
          kind: baseRow.kind === "js" ? "js" : "wasm",
        },
        {
          tag: "Track B",
          label: `${r.label} (Track B optimized)`,
          valueMs: r.summary.p50Ms,
          kind: "track-b",
        },
      ],
    });
  }

  const chartHtml = chartGroups.length > 0
    ? `<div class="wvj-chart-grid"><div class="wvj-chart-cell">${
      groupedBarChartSvg(chartGroups, {
        title: "Track A Baseline vs Track B Optimized (Same Language)",
        caption:
          "Each pair compares a Track B optimization directly against its own Track A baseline measured in this tab.",
        legend: [
          { label: "Track A (controlled baseline)", kind: "wasm" },
          { label: "Track B (target-specific optimization)", kind: "track-b" },
        ],
      })
    }</div></div>`
    : "";

  const body = presentB.map((r) => {
    const baseRow = r.baseline ? byKey.get(r.baseline) : null;
    const rr = baseRow?.summary ? ratio(baseRow.summary, r.summary) : null;
    const ratioCell = rr && rr.status === "ok"
      ? `<strong>${fmtRatio(rr)}</strong><br><small class="muted">vs ${
        esc(baseRow.label)
      }</small>`
      : "—";
    const trackBSrc = renderSourcePair(r.source, r.githubSourceUrl);
    const baseSrc = renderSourcePair(
      r.baselineSource ?? baseRow?.source,
      r.baselineGitHubUrl ?? baseRow?.githubSourceUrl,
    );
    const outLabel = r.outputDigest
      ? (r.outputDigest.length > 18 ? `${r.outputDigest.slice(0, 16)}…` : r.outputDigest)
      : "";
    const tolNote = r.equivalence === "reassociated" && r.declaredTolerance != null
      ? `<br><small class="muted">reassociated <= ${esc(String(r.declaredTolerance))}</small>`
      : "";
    const outCell = r.outputDigest
      ? `<code class="wvj-digest" title="Verified output digest: ${esc(r.outputDigest)}">${esc(outLabel)}</code>${tolNote}`
      : "—";
    const binCell = r.bytes
      ? (r.binaryUrl
        ? `<a class="commit-link" href="${
          esc(r.binaryUrl.startsWith("/") ? r.binaryUrl : "/" + r.binaryUrl)
        }" target="_blank" rel="noopener">${fmtBytes(r.bytes)}</a>`
        : fmtBytes(r.bytes))
      : "";
    const eqBadge = r.equivalence === "reassociated" ? "reassociated" : "bit-identical";
    const tbSrcLine = [binCell, trackBSrc].filter(Boolean).join(" · ");
    const baseName = r.baselineLabel ?? baseRow?.label ?? r.baseline ?? "Track A";
    return `<tr class="track-b-row">
      <th scope="row">
        ${esc(r.label)}
        <div><small class="muted">Track B (${esc(eqBadge)})</small></div>
        ${r.optimizationLog ? `<div><small class="muted">${esc(r.optimizationLog)}</small></div>` : ""}
      </th>
      <td class="num">${baseRow?.summary ? fmtMs(baseRow.summary.p50Ms) : "—"}<br><small class="muted">${esc(baseName)}</small></td>
      <td class="num">${ciCell(r.summary)}</td>
      <td class="num">${ratioCell}</td>
      <td>
        ${tbSrcLine ? `<div><small><strong>Track B:</strong> ${tbSrcLine}</small></div>` : ""}
        ${baseSrc ? `<div><small><strong>Track A:</strong> ${baseSrc}</small></div>` : ""}
        ${r.toolchain ? `<div><small><code>${esc(r.toolchain)}</code></small></div>` : ""}
      </td>
      <td>${outCell}</td>
    </tr>`;
  }).join("");

  return `<div class="scope-block" data-scope="track-b">
    <div class="scope-head">
      <h3 class="scope-title">Track B Optimizations (vs Own Track A Baseline)</h3>
      <p class="scope-question">How much faster does each target get once target-specific optimizations (like Wasm SIMD128, register blocking, or flat JS layouts) are allowed?</p>
      <p class="notice">
        <strong>Track A vs Track B:</strong>
        Track A holds the algorithm constant across languages for fair JS vs Wasm comparisons.
        Track B keeps Track A untouched, optimizes one target at a time while passing the same
        output oracle, and runs automatically in the same pass. Inspect both source files side by
        side below, or view all Track B variants on <a class="commit-link" href="/benchmarks/track-b/">the Track B index</a>.
      </p>
    </div>
    ${chartHtml}
    <div class="table-wrap">
      <table class="results-table">
        <caption>Track B variants compared against their own Track A baselines${
    iterations ? ` · ${iterations} timed samples per engine` : ""
  }</caption>
        <thead><tr>
          <th scope="col">Track B Variant</th>
          <th scope="col" class="num">Track A Median</th>
          <th scope="col" class="num">Track B Median</th>
          <th scope="col" class="num">Gain vs Track A</th>
          <th scope="col">Track B vs Track A Source</th>
          <th scope="col">Output</th>
        </tr></thead>
        <tbody>${body}</tbody>
      </table>
    </div>
  </div>`;
}

/**
 * The delivery table: what each engine costs before it does any work.
 *
 * @param {{ label: string, entries: any[], compileMs?: number|null,
 *           instantiateMs?: number|null }[]} rows
 */
export function deliveryTableHtml(rows) {
  const withData = rows.filter((r) => (r.entries ?? []).length > 0);
  if (withData.length === 0) return "";
  const body = withData.flatMap((r) =>
    r.entries.map((e, i) => {
      const d = classifyDelivery(e);
      const name = (e.name ?? "").split("/").pop()?.split("?")[0] || e.name;
      return `<tr>
        ${i === 0 ? `<th scope="row" rowspan="${r.entries.length}">${esc(r.label)}</th>` : ""}
        <td><code>${esc(name)}</code></td>
        <td>${icon(d.kind === "cache" ? "cache" : "network")} ${esc(d.label)}</td>
        <td class="num">${fmtBytes(e.transferSize)}</td>
        <td class="num">${fmtBytes(e.decodedBodySize)}</td>
        <td class="num">${
        fetchDurationMs(e) === null
          ? '<span class="muted">not reported</span>'
          : fmtMs(fetchDurationMs(e))
      }</td>
      </tr>`;
    })
  ).join("");
  return `<div class="table-wrap">
    <table class="results-table">
      <caption>Delivery: every resource fetched inside the measured window</caption>
      <thead><tr>
        <th scope="col">Engine</th><th scope="col">Resource</th>
        <th scope="col">Via</th><th scope="col" class="num">Wire</th>
        <th scope="col" class="num">Decoded</th><th scope="col" class="num">Fetch</th>
      </tr></thead>
      <tbody>${body}</tbody>
    </table>
  </div>`;
}

// ── Workload Archetypes ──────────────────────────────────────────────────

export const WORKLOAD_ARCHETYPES = {
  simd: {
    id: "simd",
    label: "Data-Parallel Numeric & SIMD",
    mechanism:
      "Dense typed-array loops without loop-carried data dependencies. Linear-memory Wasm avoids JS bounds/boxing checks, and SIMD128 (f32x4, f64x2, i32x4) processes 2–4 lanes per instruction when memory access is contiguous.",
  },
  stateful: {
    id: "stateful",
    label: "Sequential State-Machine & Parsing",
    mechanism:
      "Branch-heavy tokenizers, codecs, hashes, and wire parsers with loop-carried state transitions. Auto-vectorization emits few or zero arithmetic v128 ops; JS JIT and scalar Wasm often land near parity unless 64-bit bitwise math dominates.",
  },
  memory: {
    id: "memory",
    label: "Spatial, Graph & WasmGC Heap",
    mechanism:
      "Pointer-chasing BVHs, meshes, physics solvers, and managed object graphs. Cache locality, arena indexing vs WasmGC struct allocation, and numeric width (f32 vs f64) outweigh compiler choice.",
  },
  dom: {
    id: "dom",
    label: "Real-DOM & Host Boundary",
    mechanism:
      "Workloads whose product outcome mutates live browser DOM nodes across the JS↔Wasm boundary. UTF-16 string marshaling, command-buffer decoding, and browser layout/style work frequently match or exceed kernel savings.",
  },
};

const SIMD_KEYS = new Set([
  "sum-u32",
  "multilang-wasm",
  "multilang-wasm-dsp-panel",
  "numeric-polybench-panel",
  "numeric-polybench-panel-v1",
  "numeric.polybench-panel.v1",
  "numeric-fft-spectral-filter",
  "numeric-fft-spectral-filter-v1",
  "numeric.fft-spectral-filter.v1",
  "audio-fft",
  "audio.fft.v1",
  "audio-fir",
  "audio.fir.v1",
  "audio-stft",
  "audio.stft.v1",
  "base-audio-webaudio-effects-v1",
  "audio.webaudio-effects.v1",
  "ml-gemm",
  "ml.gemm.v1",
  "ml-dense-mlp",
  "ml.dense-mlp.v1",
  "ml-numeric-kernels-v1",
  "ml.numeric-kernels.v1",
  "ml-keyword-spotting-v1",
  "ml.keyword-spotting.v1",
  "image-editing-demo",
  "image.editing-pipeline.v1",
  "simulation-nbody-cloth",
  "simulation.nbody-cloth.v1",
  "database-olap-chart",
  "database.olap-chart.v1",
]);

const MEMORY_KEYS = new Set([
  "graphics-cpu-path-tracer-v1",
  "graphics.cpu-path-tracer.v1",
  "base-gltf-viewer",
  "graphics.gltf-viewer.v1",
  "cad-mesh-repair-v1",
  "cad.mesh-repair.v1",
  "cad-parametric-bracket",
  "cad.parametric-bracket.v1",
  "simulation-rigid-body-2d-v1",
  "simulation.rigid-body-2d.v1",
  "game-ecs-frame-update",
  "game.ecs-frame-update.v1",
  "game-canvas-arcade",
  "game.canvas-arcade.v1",
  "game-canvas-entity-pathfinding",
  "game.canvas-entity-pathfinding.v1",
  "text-gc-document-edit-v1",
  "text.gc-document-edit.v1",
  "image-flood-fill-demo",
  "image.flood-fill.v1",
]);

/**
 * Classify a workload into one of the four empirical bottleneck archetypes.
 * @param {string} [slugOrId]
 * @param {string} [category]
 * @param {string} [pageType]
 */
export function classifyWorkloadArchetype(slugOrId = "", category = "", pageType = "") {
  const key = String(slugOrId).trim();
  const cat = String(category).toLowerCase();
  if (key === "text-gc-document-edit-v1" || key === "text.gc-document-edit.v1") {
    return WORKLOAD_ARCHETYPES.memory;
  }
  if (
    pageType === "dom" || key.startsWith("dom-") || key.startsWith("dom.") ||
    key === "base-dom-todomvc-journey" || key === "vdom-diff-patch-demo" ||
    key === "game-dom-tactics-grid" || cat.includes("dom")
  ) {
    return WORKLOAD_ARCHETYPES.dom;
  }
  if (SIMD_KEYS.has(key)) return WORKLOAD_ARCHETYPES.simd;
  if (MEMORY_KEYS.has(key)) return WORKLOAD_ARCHETYPES.memory;
  return WORKLOAD_ARCHETYPES.stateful;
}

// ── Decision panel ────────────────────────────────────────────────────────

/**
 * The panel a principal engineer reads first: for this workload, what does
 * choosing Wasm actually buy, what does it cost up front, and after how many
 * invocations does the trade pay for itself.
 *
 * @param {{ workloadLabel: string,
 *           kernel: { baseline: any, best: any, bestLabel: string } | null,
 *           pipeline: { baseline: any, best: any, bestLabel: string } | null,
 *           delivery: { baselineMs: number|null, candidateMs: number|null,
 *                       baselineBytes?: number|null,
 *                       candidateBytes?: number|null } | null,
 *           workerLifecycleClass?: string | null,
 *           contamination?: any }} input
 */
export function decisionPanelHtml(
  {
    workloadLabel,
    kernel,
    pipeline,
    delivery,
    workerLifecycleClass = null,
    contamination: cont,
  },
) {
  const cards = [];

  const kernelRatio = kernel ? ratio(kernel.baseline, kernel.best) : null;
  if (kernelRatio && kernelRatio.status === "ok") {
    const sep = kernelRatio.separated === false;
    const isWasmFaster = kernelRatio.value >= 1;
    const speedupVal = isWasmFaster ? kernelRatio.value : (1 / kernelRatio.value);
    const speedupHeadline = `${speedupVal.toFixed(2)}× faster in ${isWasmFaster ? "Wasm" : "JS"}`;
    const detail = isWasmFaster
      ? `${esc(kernel.bestLabel)} (${fmtMs(kernel.best.p50Ms)} median) vs JavaScript (${
        fmtMs(kernel.baseline.p50Ms)
      } median) on the bare in-memory kernel (Track A controlled)${
        sep ? ", though confidence intervals overlap, so treat this as no measured difference" : ""
      }.`
      : `JavaScript (${fmtMs(kernel.baseline.p50Ms)} median) beats ${esc(kernel.bestLabel)} (${
        fmtMs(kernel.best.p50Ms)
      } median) on the bare in-memory kernel (Track A controlled)${
        sep ? ", though confidence intervals overlap, so treat this as no measured difference" : ""
      }.`;
    cards.push(`<div class="decision-card${sep ? " is-inconclusive" : ""}">
      <h4>${icon(sep ? "warn" : "check")} Algorithm (Track A)</h4>
      <p class="decision-number">${speedupHeadline}</p>
      <p class="decision-detail">${detail}</p>
    </div>`);
  }

  const pipeRatio = pipeline ? ratio(pipeline.baseline, pipeline.best) : null;
  if (pipeRatio && pipeRatio.status === "ok") {
    const isWasmFaster = pipeRatio.value >= 1;
    const speedupVal = isWasmFaster ? pipeRatio.value : (1 / pipeRatio.value);
    const speedupHeadline = `${speedupVal.toFixed(2)}× faster in ${isWasmFaster ? "Wasm" : "JS"}`;
    const isColdPerTask = workerLifecycleClass === "asymmetric-wasm-cold-per-task" ||
      workerLifecycleClass === "per-task-verified-bundle" ||
      workerLifecycleClass === "symmetric-cold-isolate";
    const pipeHeading = isColdPerTask ? "Contract worker" : "Whole task";
    const lifecycleSuffix = workerLifecycleClass === "asymmetric-wasm-cold-per-task"
      ? " This contract worker keeps JS warm while re-fetching and re-instantiating .wasm per message for provenance; read Algorithm & Break-even for cached-instance behavior."
      : workerLifecycleClass === "per-task-verified-bundle"
      ? " This contract worker re-verifies bundles and re-instantiates .wasm on every message; read Algorithm & Break-even for cached-instance behavior."
      : workerLifecycleClass === "symmetric-cold-isolate"
      ? " This contract worker spawns a fresh OS thread and V8 isolate per sample; read Algorithm & Break-even for warm worker reuse."
      : " Measured across warm cached worker dispatch, serialization, and validation.";
    const detail = isWasmFaster
      ? `WebAssembly (${fmtMs(pipeline.best.p50Ms)}) vs JavaScript (${
        fmtMs(pipeline.baseline.p50Ms)
      }) across worker dispatch, serialization, and validation.${lifecycleSuffix}`
      : `JavaScript (${fmtMs(pipeline.baseline.p50Ms)}) beats WebAssembly (${
        fmtMs(pipeline.best.p50Ms)
      }) across worker dispatch, serialization, and validation.${lifecycleSuffix}`;
    cards.push(`<div class="decision-card${isColdPerTask ? " is-inconclusive" : ""}">
      <h4>${icon("clock")} ${pipeHeading}</h4>
      <p class="decision-number">${speedupHeadline}</p>
      <p class="decision-detail">${detail}</p>
    </div>`);
  }

  // Both engines have to be delivered. This card reported only the Wasm
  // binary, so JavaScript read as though it arrived for free — when it is also
  // fetched, parsed and compiled before its first call, and on a small kernel
  // that can be the larger share.
  //
  // Bytes are only shown when they were actually observed. A worker's own
  // fetches — its module graph and its .wasm — are recorded in the worker's
  // performance timeline, not the page's, so unless the worker reports them
  // back there is nothing to show. Printing 0 B in that case, as this did,
  // states that Wasm is free to deliver, which is the opposite of unknown.
  if (delivery && (delivery.baselineMs !== null || delivery.candidateMs !== null)) {
    const bytesKnown = typeof delivery.candidateBytes === "number" &&
      delivery.candidateBytes > 0;
    const baseKnown = typeof delivery.baselineBytes === "number" &&
      delivery.baselineBytes > 0;
    const extraMs = typeof delivery.candidateMs === "number" &&
        typeof delivery.baselineMs === "number"
      ? delivery.candidateMs - delivery.baselineMs
      : null;
    const headline = extraMs === null
      ? fmtMs(delivery.candidateMs ?? delivery.baselineMs)
      : `${extraMs >= 0 ? "+" : "−"}${fmtMs(Math.abs(extraMs))}`;
    const sides = [
      delivery.baselineMs !== null
        ? `JavaScript ${fmtMs(delivery.baselineMs)}${
          baseKnown ? `, ${fmtBytes(delivery.baselineBytes)} of module` : ""
        }`
        : null,
      delivery.candidateMs !== null
        ? `Wasm ${fmtMs(delivery.candidateMs)}${
          bytesKnown ? `, ${fmtBytes(delivery.candidateBytes)} of binary` : ""
        }`
        : null,
    ].filter(Boolean).join(" · ");
    cards.push(`<div class="decision-card">
      <h4>${icon("network")} Up-front cost</h4>
      <p class="decision-number">${headline}</p>
      <p class="decision-detail">What choosing Wasm adds before the first call: fetching the
      worker, its module graph and its binary, parsing and compiling both, and running once.
      ${esc(sides)}.${
      bytesKnown && baseKnown
        ? ""
        : " Transfer sizes are recorded in the worker's own timeline; this worker does not report them, so only time is shown."
    }</p>
    </div>`);
  }

  const be = kernel && delivery
    ? breakEven({
      baselineDeliveryMs: delivery.baselineMs,
      baselinePerMs: kernel.baseline?.p50Ms,
      candidateDeliveryMs: delivery.candidateMs,
      candidatePerMs: kernel.best?.p50Ms,
    })
    : { status: "unavailable" };

  if (be.status === "ok") {
    cards.push(`<div class="decision-card is-verdict">
      <h4>${icon("check")} Break-even</h4>
      <p class="decision-number">${be.invocations} ${be.invocations === 1 ? "call" : "calls"}</p>
      <p class="decision-detail">invocations per page load before ${
      esc(kernel.bestLabel)
    } has repaid its +${fmtMs(be.extraFixedMs)} init overhead (saving ${
      fmtMs(be.perSavingMs)
    } per call vs JavaScript). Below that, JavaScript finishes the work sooner.</p>
    </div>`);
  } else if (be.status === "never") {
    cards.push(`<div class="decision-card is-verdict is-inconclusive">
      <h4>${icon("warn")} Break-even</h4>
      <p class="decision-number">never</p>
      <p class="decision-detail">Wasm is not faster per invocation here, so the delivery cost is
      never repaid. JavaScript is the right choice for this workload.</p>
    </div>`);
  } else if (be.status === "immediate") {
    cards.push(`<div class="decision-card is-verdict">
      <h4>${icon("check")} Break-even</h4>
      <p class="decision-number">1 call</p>
      <p class="decision-detail">${
      esc(kernel.bestLabel)
    } initializes at least as fast as JavaScript and saves ${
      fmtMs(be.perSavingMs)
    } per call, so it is ahead from the first invocation.</p>
    </div>`);
  }

  let contaminationNote = "";
  if (cont && cont.status === "ok" && cont.severity !== "clean") {
    const pct = (cont.fraction * 100).toFixed(0);
    contaminationNote = `<p class="notice is-${esc(cont.severity)}">${icon("warn")}
      <strong>${pct}% of the task-pipeline window was network.</strong>
      ${
      cont.severity === "dominated"
        ? "The pipeline ratio below is mostly a statement about resource loading, not about either language. Read the kernel scope for the algorithmic comparison."
        : "Read the kernel scope alongside it for the algorithmic comparison."
    }</p>`;
  }

  if (cards.length === 0) return contaminationNote;

  return `<section class="decision-panel" aria-label="Decision summary">
    <h3 class="decision-heading">Should this workload use WebAssembly?</h3>
    <p class="decision-sub">${esc(workloadLabel)}, measured in this browser on this run.</p>
    <div class="decision-grid">${cards.join("")}</div>
    ${contaminationNote}
  </section>`;
}

// ── Scope legend ──────────────────────────────────────────────────────────

/** Explains, once per page, what the four scopes mean and why they differ. */
export function scopeLegendHtml(availableScopes) {
  const list = SCOPE_ORDER.filter((id) => availableScopes.includes(id));
  if (list.length < 2) return "";
  return `<details class="scope-legend">
    <summary>${icon("info")} Why the same workload shows different numbers in each table</summary>
    <p>Each table below times a different amount of work. Ratios are only ever computed inside one
    table, because comparing a kernel median against a real-DOM median mixes different work.</p>
    <dl>${
    list.map((id) => {
      const s = SCOPES[id];
      return `<div><dt>${esc(s.label)}</dt><dd>${esc(s.question)} <em>Counts:</em> ${
        esc(s.includes)
      } <em>Excludes:</em> ${esc(s.excludes)}</dd></div>`;
    }).join("")
  }</dl>
  </details>`;
}

// ── CSV ───────────────────────────────────────────────────────────────────

/**
 * Long-format CSV: one row per (scope, engine, statistic set). Long format is
 * what a spreadsheet or notebook can actually pivot; the previous wide format
 * silently mixed scopes into one "warm median" column.
 */
export function toCsv(records) {
  const header = [
    "scope",
    "scopeLabel",
    "engine",
    "toolchain",
    "n",
    "medianMs",
    "ci95LowMs",
    "ci95HighMs",
    "minMs",
    "p90Ms",
    "maxMs",
    "madMs",
    "binaryBytes",
    "ratioVsBaseline",
    "ratioSeparated",
    "outputDigest",
    "source",
  ];
  const q = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v.toFixed(4) : "");
  const lines = [header.join(",")];
  for (const r of records) {
    lines.push([
      q(r.scope),
      q(SCOPES[r.scope]?.label ?? r.scope),
      q(r.label),
      q(r.toolchain ?? ""),
      r.summary?.n ?? "",
      num(r.summary?.p50Ms),
      num(r.summary?.ci95?.lowMs),
      num(r.summary?.ci95?.highMs),
      num(r.summary?.minMs),
      num(r.summary?.p90Ms),
      num(r.summary?.maxMs),
      num(r.summary?.madMs),
      r.bytes ?? "",
      r.ratio && r.ratio.status === "ok" ? r.ratio.value.toFixed(4) : "",
      r.ratio && r.ratio.status === "ok" && r.ratio.separated !== null
        ? String(r.ratio.separated)
        : "",
      q(r.outputDigest ?? ""),
      q(r.source ?? ""),
    ].join(","));
  }
  return lines.join("\n");
}

/** Copy/download controls plus the raw block, wired to `csv`. */
export function csvExportElement(csv, filename) {
  const wrap = document.createElement("div");
  wrap.className = "csv-export";
  wrap.innerHTML = `
    <div class="csv-actions">
      <button type="button" class="csv-copy">Copy CSV</button>
      <button type="button" class="csv-download">Download CSV</button>
    </div>
    <details><summary>Raw data (long format)</summary><pre><code>${esc(csv)}</code></pre></details>
  `;
  wrap.querySelector(".csv-copy")?.addEventListener("click", async (event) => {
    const btn = /** @type {HTMLButtonElement} */ (event.currentTarget);
    try {
      await navigator.clipboard.writeText(csv);
      btn.textContent = "Copied";
    } catch {
      btn.textContent = "Copy blocked by the browser";
    }
    setTimeout(() => {
      btn.textContent = "Copy CSV";
    }, 2000);
  });
  wrap.querySelector(".csv-download")?.addEventListener("click", () => {
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  });
  return wrap;
}
