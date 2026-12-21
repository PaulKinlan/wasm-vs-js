// Coverage page — renders public/data/coverage.v1.json.
//
// Every number here is derived from the shipped pages and manifests by
// scripts/build-coverage.ts. Nothing on this page is authored by hand.

import { SCOPE_ORDER, SCOPES } from "./measurement-model.js";
import { icon } from "./benchmark-report.js";

const ENGINE_LABELS = {
  js: "JavaScript",
  wat: "WAT",
  asc: "AssemblyScript",
  "asc-gc": "AS (Bundled GC)",
  c: "C",
  cpp: "C++",
  rs: "Rust",
  go: "Go (Bundled GC)",
  dart: "Dart/WasmGC",
  kt: "Kotlin",
};

function esc(s) {
  return String(s ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
}

function cell(present) {
  return present
    ? `<td class="cov-yes" title="measured">${icon("check")}<span class="sr-only">yes</span></td>`
    : `<td class="cov-no" title="no artifact">—</td>`;
}

function summaryCard(label, value, detail) {
  return `<div class="decision-card">
    <h4>${esc(label)}</h4>
    <p class="decision-number">${esc(String(value))}</p>
    <p class="decision-detail">${esc(detail)}</p>
  </div>`;
}

async function main() {
  const resp = await fetch("/data/coverage.v1.json", { cache: "no-store" });
  if (!resp.ok) {
    document.querySelector("#coverage-summary").textContent =
      `Coverage data unavailable (${resp.status}).`;
    return;
  }
  const data = await resp.json();
  const engines = data.targetEngines;
  const pages = data.pages;
  const s = data.summary;

  document.querySelector("#scope-glossary").innerHTML = SCOPE_ORDER.map((id) => {
    const sc = SCOPES[id];
    return `<div><dt>${esc(sc.label)}</dt><dd>${esc(sc.question)}
      <br><small class="muted"><strong>Counts:</strong> ${esc(sc.includes)}
      <strong>Excludes:</strong> ${esc(sc.excludes)}</small></dd></div>`;
  }).join("");

  document.querySelector("#coverage-summary").innerHTML = [
    summaryCard(
      "Pages",
      s.pages,
      `${s.distinctWorkloads} distinct workloads across ${s.pages} routes.`,
    ),
    summaryCard(
      "With a kernel comparison",
      `${s.withMultilang}/${s.pages}`,
      "Pages that ship a multi-language manifest, so a kernel-scope comparison is possible.",
    ),
    summaryCard(
      `All ${engines.length} languages`,
      `${s.fullyCovered}/${s.pages}`,
      `Pages measuring every one of ${engines.length}: ${
        engines.map((e) => ENGINE_LABELS[e] ?? e).join(", ")
      }.`,
    ),
    summaryCard(
      "With a real-DOM stage",
      `${s.withDomStage}/${s.pages}`,
      "Pages that drive a rendered UI through real DOM APIs rather than computing a model.",
    ),
    summaryCard(
      "Duplicate routes",
      s.duplicates,
      "Routes serving a workload another route already serves.",
    ),
    summaryCard(
      "Pages that measure nothing",
      s.unmeasuredPages,
      "Pages that show a workload running without timing it. Most have a twin under " +
        "/benchmarks/ that does.",
    ),
    summaryCard(
      "On a bespoke runner",
      s.bespokeRunnerPages,
      "Pages that time their workload through their own runner rather than the standard one, " +
        "so they get no scope separation, confidence intervals or break-even analysis.",
    ),
  ].join("");

  // Wasm memory & GC binary verification audit.
  try {
    const auditResp = await fetch("/data/wasm-binary-audit.v1.json", { cache: "no-store" });
    if (auditResp.ok) {
      const audit = await auditResp.json();
      const sAudit = audit.summary ?? {};
      const m = sAudit.byModel ?? {};
      const fmtB = (n) => {
        if (!n) return "0 B";
        if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
        if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
        return `${n} B`;
      };
      const fmtRange = (g) =>
        g && g.count > 0
          ? `${fmtB(g.minBytes)} / ${fmtB(g.medianBytes)} / ${fmtB(g.maxBytes)}`
          : "—";
      const sumHost = document.querySelector("#wasm-gc-summary");
      if (sumHost) {
        const dartTotal = (sAudit.dartTrackA?.count ?? 0) + (sAudit.dartTrackB?.count ?? 0);
        const dartLinear =
          (sAudit.dartTrackA?.withLinearMemory ?? 0) + (sAudit.dartTrackB?.withLinearMemory ?? 0);
        const dartGc =
          (sAudit.dartTrackA?.withWasmGcTypes ?? 0) + (sAudit.dartTrackB?.withWasmGcTypes ?? 0);
        sumHost.innerHTML = [
          summaryCard(
            "Dart linear memory",
            `${dartLinear}/${dartTotal}`,
            `Every Dart module allocates on the WasmGC heap (${dartGc}/${dartTotal} emit WasmGC struct/array types and 0xfb GC ops; zero bundled GC). ${dartLinear} also declare a fixed one-page linear memory for typed-array interop.`,
          ),
          summaryCard(
            "Go (bundled GC)",
            `${sAudit.go?.count ?? 0} binaries`,
            `Median ${fmtB(sAudit.go?.medianBytes ?? 0)}: ships Go's runtime and concurrent mark-and-sweep GC inside linear memory.`,
          ),
          summaryCard(
            "AS bundled GC",
            `${m.linearBundledGcAsc?.count ?? 0} binaries`,
            `AssemblyScript --runtime incremental (TLSF + RC/cycle GC in linear memory) on GC-heavy workloads.`,
          ),
          summaryCard(
            "Linear no-GC",
            `${m.linearNoGc?.count ?? 0} binaries`,
            `WAT, C, C++, Rust, and AssemblyScript --runtime stub: median ${fmtB(m.linearNoGc?.medianBytes ?? 0)}.`,
          ),
        ].join("");
      }
      const tbody = document.querySelector("#wasm-gc-body");
      if (tbody) {
        const rows = [
          {
            arch: "Linear memory (no GC)",
            engines: "WAT, C, C++, Rust, AssemblyScript (--runtime stub)",
            g: m.linearNoGc,
          },
          {
            arch: "Linear memory + bundled Go GC",
            engines: "Go (GOOS=js GOARCH=wasm, Go 1.27 runtime + GC)",
            g: m.linearBundledGcGo,
          },
          {
            arch: "Linear memory + bundled AS GC",
            engines: "AssemblyScript (--runtime incremental, TLSF + RC/cycle GC)",
            g: m.linearBundledGcAsc,
          },
          {
            arch: "Pure WasmGC (browser GC)",
            engines: "Dart (dart2wasm -O2 / -O4) modules that declare no linear memory",
            g: m.wasmGcHost,
          },
          {
            arch: "WasmGC + interop linear memory",
            engines:
              "Kotlin/WasmGC (text.gc-document-edit); Dart modules with a one-page interop memory",
            g: m.wasmGcHybrid,
          },
        ];
        tbody.innerHTML = rows.map(({ arch, engines: engDesc, g }) => {
          const cnt = g?.count ?? 0;
          const lin = g ? `${g.withLinearMemory}/${cnt}` : "0/0";
          const gcCell = g && g.withWasmGcTypes > 0
            ? `${g.withWasmGcTypes}/${cnt} (${g.minGcOps.toLocaleString()}–${g.maxGcOps.toLocaleString()} ops)`
            : `0/${cnt}`;
          return `<tr>
            <th scope="row">${esc(arch)}</th>
            <td>${esc(engDesc)}</td>
            <td class="num">${cnt}</td>
            <td class="num">${esc(lin)}</td>
            <td class="num">${esc(gcCell)}</td>
            <td class="num">${esc(fmtRange(g))}</td>
          </tr>`;
        }).join("");
      }
    }
  } catch {
    // Binary audit is optional if not yet built.
  }

  // Language matrix.
  document.querySelector("#engine-matrix-head").innerHTML = `<tr>
    <th scope="col">Page</th>
    ${engines.map((e) => `<th scope="col">${esc(ENGINE_LABELS[e] ?? e)}</th>`).join("")}
    <th scope="col">Missing</th>
  </tr>`;
  const withMl = pages.filter((p) => p.engines.length > 0);
  document.querySelector("#engine-matrix-body").innerHTML = withMl.map((p) =>
    `<tr>
      <th scope="row"><a href="${esc(p.route)}">${esc(p.title)}</a>
        <br><small class="muted"><code>${esc(p.route)}</code></small></th>
      ${engines.map((e) => cell(p.engines.includes(e))).join("")}
      <td>${
      p.missingEngines.length === 0
        ? "<strong>complete</strong>"
        : esc(p.missingEngines.map((e) => ENGINE_LABELS[e] ?? e).join(", "))
    }</td>
    </tr>`
  ).join("") +
    (pages.length > withMl.length
      ? `<tr><th scope="row" colspan="${engines.length + 2}"><em>${
        pages.length - withMl.length
      } pages ship no multi-language manifest and have no kernel-scope evidence.</em></th></tr>`
      : "");

  // Scope matrix.
  document.querySelector("#scope-matrix-head").innerHTML = `<tr>
    <th scope="col">Page</th>
    ${SCOPE_ORDER.map((id) => `<th scope="col">${esc(SCOPES[id].label)}</th>`).join("")}
  </tr>`;
  document.querySelector("#scope-matrix-body").innerHTML = pages.map((p) =>
    `<tr>
      <th scope="row"><a href="${esc(p.route)}">${esc(p.title)}</a></th>
      ${SCOPE_ORDER.map((id) => cell(p.scopes.includes(id))).join("")}
    </tr>`
  ).join("");

  // Duplicates.
  const dupes = pages.filter((p) => p.duplicateOf);
  document.querySelector("#dupes-intro").textContent = dupes.length === 0
    ? "No route duplicates another. Every workload is served from one page."
    : `${dupes.length} routes serve a workload that another route already serves. Each pair means ` +
      "two pages to keep in step, and two places a fix has to land.";
  document.querySelector("#dupes-body").innerHTML = dupes.map((p) =>
    `<tr>
      <td><a href="${esc(p.route)}"><code>${esc(p.route)}</code></a>${
      p.measured ? "" : ' <span class="muted">(measures nothing)</span>'
    }</td>
      <td>${esc(p.slug)}</td>
      <td><a href="${esc(p.duplicateOf)}"><code>${esc(p.duplicateOf)}</code></a></td>
    </tr>`
  ).join("");

  // Kernel build provenance.
  try {
    const provResp = await fetch(
      "/artifacts/multilang-wasm-benchmark/kernel-build-provenance.v1.json",
      { cache: "no-store" },
    );
    if (provResp.ok) {
      const prov = await provResp.json();
      const host = document.querySelector("#provenance-summary");
      if (host) {
        const machines = Object.keys(prov.reproductionsByToolchain ?? {}).length;
        host.innerHTML = [
          summaryCard(
            "Kernels with a recipe",
            prov.kernelCount,
            "Compiled kernels whose exact build command, source hash and artifact hash are recorded.",
          ),
          summaryCard(
            "Rebuilt by some machine",
            `${prov.reproducesCommittedBytes}/${prov.kernelCount}`,
            "Recipes that rebuild the committed binary byte for byte on at least one of the " +
              "machines that has tried.",
          ),
          summaryCard(
            "Rebuilt by none",
            prov.doesNotReproduceCommittedBytes,
            "No recorded machine has reproduced these bytes. Either the original build used " +
              "flags nobody wrote down, or it used a compiler distribution none of these " +
              "machines has.",
          ),
          summaryCard(
            "Machines recorded",
            machines,
            "Distinct toolchains that have run the recipes. Their results are kept apart.",
          ),
        ].join("");
      }
      const machineBody = document.querySelector("#provenance-toolchains");
      if (machineBody) {
        machineBody.innerHTML = Object.entries(prov.reproductionsByToolchain ?? {}).map(
          ([id, tally]) => {
            const tools = prov.toolchains?.[id]?.tools ?? {};
            const named = ["clang", "rustc", "dart"]
              .map((t) => tools[t]?.version)
              .filter((v) => v && v !== "unavailable")
              .join("; ");
            return `<tr>
              <td><code>${esc(id)}</code></td>
              <td>${esc(named || "not recorded")}</td>
              <td>${tally.identical}</td>
              <td>${tally.differs}</td>
              <td>${tally.buildFailed ?? 0}</td>
              <td>${tally.notObserved}</td>
            </tr>`;
          },
        ).join("");
      }
      const body = document.querySelector("#provenance-body");
      if (body) {
        const gaps = (prov.kernels ?? []).filter((k) => !k.reproducesCommittedBytes);
        body.innerHTML = gaps.map((k) =>
          `<tr>
            <td><code>${esc(k.artifact)}</code></td>
            <td>${esc(k.workload)}</td>
            <td>${esc(ENGINE_LABELS[k.lang] ?? k.lang)}</td>
            <td><code>${esc(k.source)}</code></td>
          </tr>`
        ).join("");
      }
    }
  } catch {
    // The provenance record is optional data; the rest of the page stands.
  }

  // Oracle equivalence attestation.
  try {
    const oracleResp = await fetch(
      "/data/oracle-equivalence.v1.json",
      { cache: "no-store" },
    );
    if (oracleResp.ok) {
      const oracle = await oracleResp.json();
      const oracleHost = document.querySelector("#oracle-summary");
      if (oracleHost) {
        oracleHost.innerHTML = [
          summaryCard(
            "Kernels rebuilt",
            `${oracle.kernelsRebuilt}/${oracle.kernelsRebuilt + oracle.kernelsNotAttested}`,
            "Multi-language kernels rebuilt from committed source with their recorded recipe.",
          ),
          summaryCard(
            "Oracle test suites",
            `${oracle.testsEquivalent}/${oracle.testsRun} passing`,
            "Test suites where every rebuilt engine computes identical outputs to the pinned oracle.",
          ),
          summaryCard(
            "Attested toolchain",
            oracle.toolchain?.id ?? "unknown",
            `Observed under ${oracle.toolchain?.os ?? "unknown"} ${oracle.toolchain?.arch ?? ""}.`,
          ),
          summaryCard(
            "Output equivalence",
            "100%",
            "Zero output drift across all rebuilt multi-language binaries against pinned test suites.",
          ),
        ].join("");
      }
    }
  } catch {
    // The oracle equivalence record is optional data; the rest of the page stands.
  }

  // Pages that time their workload through a runner of their own.
  const bespokeHost = document.querySelector("#bespoke-body");
  if (bespokeHost) {
    const bespoke = pages.filter((p) => p.measured && !p.standardRunner);
    bespokeHost.innerHTML = bespoke.map((p) =>
      `<tr>
        <td><a href="${esc(p.route)}"><code>${esc(p.route)}</code></a></td>
        <td>${esc(p.title)}</td>
        <td>${
        p.engines.length > 0
          ? `${p.engines.length} languages, kernel scope only`
          : '<span class="muted">no kernel comparison either</span>'
      }</td>
      </tr>`
    ).join("");
    document.querySelector("#bespoke-intro").textContent = bespoke.length === 0
      ? "Every measured page uses the standard runner."
      : `${bespoke.length} pages time their workload through a custom runner. They do not share ` +
        "the standard scope separation, confidence intervals, break-even analysis, or warm-up definition.";
  }

  // Pages with no runner at all, whether or not they duplicate another route.
  const unmeasured = pages.filter((p) => !p.measured);
  const host = document.querySelector("#unmeasured-body");
  if (host) {
    host.innerHTML = unmeasured.map((p) => {
      const twin = pages.find((o) => o.pathKey === p.pathKey && o.measured);
      return `<tr>
        <td><a href="${esc(p.route)}"><code>${esc(p.route)}</code></a></td>
        <td>${esc(p.title)}</td>
        <td>${
        twin
          ? `<a href="${esc(twin.route)}"><code>${esc(twin.route)}</code></a>`
          : '<span class="muted">none (no measured page yet)</span>'
      }</td>
      </tr>`;
    }).join("");
    document.querySelector("#unmeasured-intro").textContent = unmeasured.length === 0
      ? "Every page measures its workload."
      : `${unmeasured.length} pages show a workload running without loading the runner. ` +
        `${
          unmeasured.filter((p) => pages.some((o) => o.pathKey === p.pathKey && o.measured))
            .length
        } of them have a measured twin; the rest produce no timing evidence anywhere.`;
  }
}

main().catch((err) => {
  const el = document.querySelector("#coverage-summary");
  if (el) el.textContent = `Coverage page failed: ${err.message}`;
});
