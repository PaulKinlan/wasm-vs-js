import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(__dirname, "..");
const PUBLIC_ROOT = join(REPO_ROOT, "public");

const TOP_LEVEL_HTML = [
  "public/index.html",
  "public/benchmarks/index.html",
  "public/benchmarks/track-b/index.html",
  "public/methodology/index.html",
  "public/coverage/index.html",
  "public/results/index.html",
  "public/experiments/index.html",
  "public/evidence/index.html",
  "public/evidence/v2-proposals/index.html",
];

const UI_SCRIPTS = [
  "public/playground.js",
  "public/results-explorer.js",
  "public/benchmark-report.js",
  "public/unified-runner.js",
  "public/workload-catalog.js",
  "public/coverage.js",
  "public/benchmarks/track-b/track-b.js",
];

const BANNED_LEAKS = [
  /\bdeno\b/i,
  /parent attestation/i,
  /MCP page/i,
  /template-only-not-consumed/i,
  /deno task/i,
  /Paul['’]s explicit request/i,
  /Paul directive/i,
  /Empirical Synthesis/i,
  /Mechanistic Taxonomy/i,
  /frozen denominator/i,
  /exact denominator/i,
  /\bf2f58de5\b/i,
];

function walkHtml(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkHtml(full));
    else if (entry.name.endsWith(".html")) out.push(full);
  }
  return out.sort();
}

describe("Copy quality, accessibility, and CSP guardrails", () => {
  it("top-level pages and README contain zero prose em-dashes and zero internal/LLM jargon leaks", () => {
    const violations: string[] = [];
    for (const rel of [...TOP_LEVEL_HTML, "README.md"]) {
      const text = readFileSync(join(REPO_ROOT, rel), "utf8");
      if (text.includes("—")) {
        violations.push(`${rel}: contains prose em-dash (—)`);
      }
      for (const rx of BANNED_LEAKS) {
        const match = text.match(rx);
        if (match) {
          violations.push(`${rel}: contains banned leak "${match[0]}"`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("UI scripts contain zero prose em-dashes in rendered strings (only standalone placeholder dashes allowed)", () => {
    const violations: string[] = [];
    for (const rel of UI_SCRIPTS) {
      const lines = readFileSync(join(REPO_ROOT, rel), "utf8").split(/\r?\n/);
      lines.forEach((line, idx) => {
        const trimmed = line.trim();
        if (trimmed.startsWith("//") || trimmed.startsWith("*")) return;
        // Allow standalone empty-cell placeholder "—" or >—<, disallow prose " — "
        if (line.includes(" — ") || /[A-Za-z0-9]—[A-Za-z0-9]/.test(line)) {
          violations.push(`${rel}:${idx + 1}: ${trimmed.slice(0, 120)}`);
        }
        for (const rx of BANNED_LEAKS) {
          const m = line.match(rx);
          if (m) violations.push(`${rel}:${idx + 1}: banned phrase "${m[0]}"`);
        }
      });
    }
    expect(violations).toEqual([]);
  });

  it("all 9 top-level pages share unified navigation, color-scheme, skip link, and valid heading hierarchy", () => {
    for (const rel of TOP_LEVEL_HTML) {
      const html = readFileSync(join(REPO_ROOT, rel), "utf8");
      expect(html, `${rel} color-scheme`).toContain('<meta name="color-scheme" content="light dark">');
      expect(html, `${rel} skip link`).toContain('class="skip"');
      expect(html, `${rel} primary nav`).toContain('<nav aria-label="Primary">');
      expect(html, `${rel} aria-current`).toContain('aria-current="page"');

      // Ensure static HTML headings never skip levels (e.g. h2 -> h4)
      const levels = [...html.matchAll(/<h([1-6])\b/gi)].map((m) => Number(m[1]));
      expect(levels[0], `${rel} starts with h1`).toBe(1);
      for (let i = 1; i < levels.length; i++) {
        expect(
          levels[i] - levels[i - 1],
          `${rel} heading jump h${levels[i - 1]} -> h${levels[i]}`,
        ).toBeLessThanOrEqual(1);
      }
    }
  });

  it("all HTML pages under public/ comply with strict CSP (no executable inline scripts, <style>, or style= attributes)", () => {
    const htmlFiles = walkHtml(PUBLIC_ROOT);
    expect(htmlFiles.length).toBeGreaterThanOrEqual(70);
    const violations: string[] = [];

    for (const file of htmlFiles) {
      const raw = readFileSync(file, "utf8");
      // Strip <textarea> contents since markdown fixtures intentionally contain raw HTML strings.
      const stripped = raw.replace(/<textarea\b[^>]*>[\s\S]*?<\/textarea>/gi, "");
      const rel = relative(REPO_ROOT, file);

      for (const m of stripped.matchAll(/<script\b([^>]*)>/gi)) {
        const attrs = m[1];
        const hasSrc = /\bsrc\s*=/i.test(attrs);
        const isJsonData = /\btype\s*=\s*["']application\/json["']/i.test(attrs);
        if (!hasSrc && !isJsonData) {
          violations.push(`${rel}: inline executable <script${attrs}>`);
        }
      }
      if (/<style\b/i.test(stripped)) {
        violations.push(`${rel}: inline <style> tag`);
      }
      if (/\sstyle\s*=\s*["']/i.test(stripped)) {
        violations.push(`${rel}: inline style= attribute`);
      }
    }

    expect(violations).toEqual([]);
  });

  it("enforces interactive UI & CSS fixes (persistent search toolbar, escaped errors, dialog inspector, CSS tokens)", () => {
    const playground = readFileSync(join(REPO_ROOT, "public/playground.js"), "utf8");
    expect(playground).toContain("function ensureOverviewShell(");
    expect(playground).toContain("playground-overview-body");
    expect(playground).toContain('class="th-sort"');
    expect(playground).toContain("aria-sort=");

    const explorer = readFileSync(join(REPO_ROOT, "public/results-explorer.js"), "utf8");
    expect(explorer).toContain("${escapeHtml(msg)}");
    expect(explorer).toContain("pairCounts");
    expect(explorer).toContain('document.getElementById("detail-dialog")');

    const resultsHtml = readFileSync(join(REPO_ROOT, "public/results/index.html"), "utf8");
    expect(resultsHtml).toContain('<dialog id="detail-dialog"');

    const css = readFileSync(join(REPO_ROOT, "public/styles.css"), "utf8");
    expect(css).toContain("--border:");
    expect(css).toContain("--text-muted:");
    expect(css).toContain("--surface-hover:");
    expect(css).toContain("--accent-ink:");
    expect(css).toContain(".muted {");
    expect(css).toContain(".metric-grid");
    expect(css).toContain(".detail-card");
    expect(css).toContain(".wvj-hidden");
    expect(css).not.toMatch(/\.run-row:focus\s*\{[^}]*outline:\s*none/);
  });
});
