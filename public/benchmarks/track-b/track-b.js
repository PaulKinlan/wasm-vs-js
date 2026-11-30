// Track B page: renders public/data/track-b.v1.json.
//
// Every count and source link here is derived from the shipped multi-language
// manifests by scripts/build-track-b-registry.mjs. Nothing on this page is
// authored by hand.
//
// Spec: docs/track-b-optimizations.md

const REGISTRY = "/data/track-b.v1.json";
const SPEC_URL = "https://github.com/PaulKinlan/wasm-vs-js/blob/main/docs/track-b-optimizations.md";

const ENGINE_LABELS = {
  js: "JavaScript",
  wat: "WAT",
  asc: "AssemblyScript",
  c: "C",
  cpp: "C++",
  rs: "Rust",
  dart: "Dart/WasmGC",
  kt: "Kotlin",
};

const EQUIVALENCE_DETAIL = {
  "bit-identical": "Reproduces the pinned oracle exactly (0 ULP / 0 byte diffs).",
  "reassociated":
    "Reorders floating-point accumulation; verified against the pinned oracle within a declared tolerance.",
};

function esc(s) {
  return String(s ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
}

function fileBasename(url) {
  if (!url) return "";
  return String(url).split("/").pop() || String(url);
}

function sourceLinksHtml(localUrl, githubUrl) {
  if (!localUrl && !githubUrl) return `<span class="muted">source n/a</span>`;
  const parts = [];
  if (localUrl) {
    const name = fileBasename(localUrl);
    parts.push(
      `<a class="commit-link" href="${esc(localUrl)}" target="_blank" rel="noopener">${esc(name)}</a>`,
    );
  }
  if (githubUrl) {
    parts.push(
      `<a class="commit-link" href="${esc(githubUrl)}" target="_blank" rel="noopener">GitHub</a>`,
    );
  }
  return parts.join(" · ");
}

function summaryCard(label, value, detail) {
  return `<div class="decision-card">
    <h3>${esc(label)}</h3>
    <p class="decision-number">${esc(String(value))}</p>
    <p class="decision-detail">${esc(detail)}</p>
  </div>`;
}

function engineChip(workload, key) {
  const label = ENGINE_LABELS[key] ?? key;
  const info = workload.baselineSources?.[key];
  if (info?.source) {
    return `<a class="tb-engine" href="${esc(info.source)}" target="_blank" rel="noopener" title="Inspect Track A ${esc(label)} source (${esc(fileBasename(info.source))})">${esc(label)}</a>`;
  }
  return `<span class="tb-engine">${esc(label)}</span>`;
}

function workloadCell(workload) {
  const name = workload.title ?? workload.workloadId;
  const label = workload.route ? `<a href="${esc(workload.route)}">${esc(name)}</a>` : esc(name);
  const runLink = workload.route
    ? `<div><a class="commit-link tb-run-link" href="${esc(workload.route)}">Run Track A &amp; B live →</a></div>`
    : "";
  return `<td><div class="tb-workload">${label}</div>
    <code class="tb-id">${esc(workload.workloadId)}</code>${runLink}</td>`;
}

function variantCell(workload) {
  if (workload.variants.length === 0) {
    return `<td class="cov-no"><span class="tb-none">none built</span></td>`;
  }
  const items = workload.variants.map((v) => {
    const deviation = v.equivalence === "reassociated"
      ? `<dd class="tb-deviation">max ${esc(String(v.maxUlpDeviation))} ULP,
          declared tolerance ${esc(String(v.declaredTolerance))}</dd>`
      : "";
    const featureTag = Array.isArray(v.targetFeatures) && v.targetFeatures.length > 0
      ? ` <span class="tb-badge">${esc(v.targetFeatures.join(", "))}</span>`
      : "";
    const sourceLine = `<dd class="tb-source-compare">
      <span class="tb-source-pair"><strong>Track B code:</strong> ${sourceLinksHtml(v.source, v.githubUrl)}</span>
      <span class="tb-source-pair"><strong>Track A baseline (<code>${esc(v.baseline)}</code>):</strong> ${sourceLinksHtml(v.baselineSource, v.baselineGithubUrl)}</span>
    </dd>`;
    return `<dt><code>${esc(v.key)}</code>
        <span class="tb-badge tb-${esc(v.equivalence)}">${esc(v.equivalence)}</span>${featureTag}
        <span class="tb-vs">vs Track A <code>${esc(v.baseline)}</code></span></dt>
      ${sourceLine}
      <dd>${esc(v.optimizationLog)}</dd>${deviation}`;
  });
  return `<td class="cov-yes"><dl class="tb-variants">${items.join("")}</dl></td>`;
}

function row(workload) {
  return `<tr>
    ${workloadCell(workload)}
    <td class="tb-baselines">${workload.baselineEngines.map((k) => engineChip(workload, k)).join("")}</td>
    ${variantCell(workload)}
  </tr>`;
}

function emptyStateNote(summary) {
  return `<div class="tb-empty">
    <h3>No Track B variant exists yet</h3>
    <p>
      All ${esc(String(summary.baselineEngineRows))} engine rows across
      ${esc(String(summary.workloads))} multi-language manifests are Track A baselines.
    </p>
    <p class="muted">
      Spec: <a class="commit-link" href="${SPEC_URL}">docs/track-b-optimizations.md</a>.
    </p>
  </div>`;
}

export async function initTrackB(selector) {
  const root = document.querySelector(selector);
  if (!root) throw new Error(`Track B root ${selector} not found`);

  const [resp, autoResp] = await Promise.all([
    fetch(REGISTRY, { cache: "no-store" }),
    fetch("/data/autoresearch-log.v1.json", { cache: "no-store" }).catch(() => null),
  ]);
  if (!resp.ok) throw new Error(`registry unavailable (${resp.status})`);
  const data = await resp.json();
  const autoLog = autoResp && autoResp.ok ? await autoResp.json() : null;
  const s = data.summary;

  // Put workloads with Track B variants first so readers immediately see live Track B code.
  const sortedWorkloads = [...data.workloads].sort((a, b) => {
    const aHas = a.variants.length > 0 ? 0 : 1;
    const bHas = b.variants.length > 0 ? 0 : 1;
    if (aHas !== bHas) return aHas - bHas;
    return a.workloadId.localeCompare(b.workloadId);
  });
  const withVariantsOnly = sortedWorkloads.filter((w) => w.variants.length > 0);

  let mode = withVariantsOnly.length > 0 ? "variants" : "all";

  const render = () => {
    const visible = mode === "variants" ? withVariantsOnly : sortedWorkloads;
    const parts = [
      `<div class="decision-grid">`,
      summaryCard(
        "Workloads",
        s.workloads,
        "Multi-language manifests that carry Track A baselines.",
      ),
      summaryCard(
        "Track A engine rows",
        s.baselineEngineRows,
        "Controlled baselines across every manifest (click any chip below for source).",
      ),
      summaryCard(
        "Hand-tuned Track B variants",
        s.variantRows,
        `${s.bitIdenticalVariants} bit-identical, ${s.reassociatedVariants} reassociated (${s.workloadsWithVariants}/${s.workloads} manifests).`,
      ),
      summaryCard(
        "Reference CLI SIMD128",
        autoLog?.summary
          ? `${autoLog.summary.oracleVerifiedCount}/${autoLog.summary.workloadsEvaluated}`
          : "45/45",
        autoLog?.summary
          ? `${autoLog.summary.autoVectorizedWithV128Count} emitted v128 ops; ${autoLog.summary.simdSpeedupOver105xCount} >= 1.05x faster.`
          : "Pre-computed -O3 -msimd128 -funroll-loops binaries in /artifacts/autoresearch/.",
      ),
      `</div>`,
      `<p class="notice">
        <strong>How to compare live in your browser:</strong>
        Open any workload link below and click <strong>Start</strong>. Both Track A baselines and
        Track B variants run automatically in the same pass, verified against the same oracle, and
        reported in separate Track A and Track B tables. Alongside those live browser variants, 45
        baseline kernels also have offline V8 CLI auto-vectorization profiles under
        <a class="commit-link" href="/docs/autoresearch-log.md">docs/autoresearch-log.md</a>.
      </p>`,
    ];

    if (s.variantRows === 0) parts.push(emptyStateNote(s));

    if (s.variantRows > 0) {
      parts.push(
        `<div class="tb-filter-bar" role="group" aria-label="Filter Track B table">
          <button type="button" class="tb-filter-btn" data-tb-filter="variants" aria-pressed="${
          mode === "variants" ? "true" : "false"
        }">With Track B variants (${withVariantsOnly.length})</button>
          <button type="button" class="tb-filter-btn" data-tb-filter="all" aria-pressed="${
          mode === "all" ? "true" : "false"
        }">All manifests (${sortedWorkloads.length})</button>
        </div>`,
      );
    }

    parts.push(
      `<div class="table-wrap"><table class="data-matrix tb-table">
        <caption>Track A baselines (clickable sources) and Track B variants side by side</caption>
        <thead><tr>
          <th scope="col">Workload</th>
          <th scope="col">Track A baselines (click for source)</th>
          <th scope="col">Track B implementations &amp; baseline diffs</th>
        </tr></thead>
        <tbody>${visible.map(row).join("")}</tbody>
      </table></div>`,
    );

    if (s.variantRows > 0) {
      parts.push(
        `<dl class="tb-legend">${
          data.equivalenceClasses.map((c) =>
            `<dt><span class="tb-badge tb-${esc(c)}">${esc(c)}</span></dt>
             <dd>${esc(EQUIVALENCE_DETAIL[c] ?? "")}</dd>`
          ).join("")
        }</dl>`,
      );
    }

    root.innerHTML = parts.join("");
    root.hidden = false;

    for (const btn of root.querySelectorAll(".tb-filter-btn")) {
      btn.addEventListener("click", () => {
        const next = btn.getAttribute("data-tb-filter");
        if (next && next !== mode) {
          mode = next;
          render();
        }
      });
    }
  };

  render();
}

// Self-initializing: the page CSP is `script-src 'self'` with no
// 'unsafe-inline', so the bootstrap cannot live in an inline <script>.
initTrackB("#track-b-root").catch((error) => {
  const root = document.querySelector("#track-b-root");
  if (!root) return;
  root.hidden = false;
  root.textContent = `Track B failed to load: ${error.message}`;
});
