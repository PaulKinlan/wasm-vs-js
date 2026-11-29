// Shared helpers for all 11 real-DOM iframe benchmark hosts.
//
// Enforces honest target dispatch (no silent fallback to JavaScript for
// unsupported languages), consistent cold-vs-warm statistics (coldMs is run 0
// and excluded from warmMedianMs), synchronous forced style/layout measurement,
// and structured per-phase timing breakdowns.

export function median(values) {
  if (!values || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

/**
 * Filter requested targets strictly to the engines this host genuinely executes.
 * Never silently falls back to JavaScript for unsupported targets.
 */
export function selectSupportedTargets(requestedTargets, supportedTargets) {
  const allowed = new Set(supportedTargets);
  const requested = Array.isArray(requestedTargets) && requestedTargets.length > 0
    ? requestedTargets
    : [...supportedTargets];
  const targets = [];
  const skipped = [];
  for (const t of requested) {
    if (allowed.has(t)) {
      if (!targets.includes(t)) targets.push(t);
    } else if (!skipped.includes(t)) {
      skipped.push(t);
    }
  }
  if (targets.length === 0) {
    throw new Error(
      `No supported real-DOM targets requested (${requested.join(", ")}); supported: ${
        supportedTargets.join(", ")
      }`,
    );
  }
  return { targets, skipped };
}

/**
 * Force a synchronous style & layout commit on the host element so the DOM
 * journey timing includes real layout cost without 16.67ms VSync quantization.
 */
export function forceStyleAndLayout(el) {
  const t0 = performance.now();
  if (el && typeof el.getBoundingClientRect === "function") {
    const rect = el.getBoundingClientRect();
    // Prevent dead-code elimination by reading a concrete layout property.
    if (rect && rect.height === -1) return 0;
  }
  return performance.now() - t0;
}

/**
 * Summarize a target's cold pass (iteration 0) and warm passes (1..N).
 * `coldRun` is kept strictly separate from `warmRuns` so coldMs is genuine and
 * warmMedianMs reflects steady-state performance.
 */
export function summarizeDomRuns(coldRun, warmRuns) {
  const allWarm = Array.isArray(warmRuns) ? warmRuns : [];
  const warmTotals = allWarm.map((r) => r.ms);
  const sortedWarm = [...warmTotals].sort((a, b) => a - b);
  const coldMs = coldRun ? coldRun.ms : (warmTotals[0] ?? 0);
  const phaseSource = allWarm.length > 0 ? allWarm : (coldRun ? [coldRun] : []);

  const phaseField = (key) => {
    const vals = phaseSource
      .map((r) => r.phases?.[key])
      .filter((v) => typeof v === "number" && Number.isFinite(v));
    return vals.length > 0 ? median(vals) : null;
  };

  const phases = {
    computeMs: phaseField("computeMs"),
    domApplyMs: phaseField("domApplyMs"),
    layoutMs: phaseField("layoutMs"),
  };

  return {
    coldMs,
    warmMedianMs: sortedWarm.length > 0 ? median(sortedWarm) : coldMs,
    minMs: sortedWarm.length > 0 ? sortedWarm[0] : coldMs,
    maxMs: sortedWarm.length > 0 ? sortedWarm[sortedWarm.length - 1] : coldMs,
    samples: sortedWarm.length > 0 ? sortedWarm : [coldMs],
    phases,
  };
}

/**
 * Execute 1 cold run + `iterations` warm runs for each supported target.
 * `iterations === 1` runs only the single cold pass.
 */
export async function runMeasuredTargetLoop({
  target,
  iterations,
  isLastTarget,
  runPass,
  onProgress,
}) {
  const totalWarm = Math.max(0, iterations);
  const coldOnly = iterations <= 1;
  const coldRes = await runPass(target, { keep: coldOnly && isLastTarget });
  if (!coldRes.verified?.ok) {
    throw new Error(
      `real-DOM verification failed (${target}, cold): ${JSON.stringify(coldRes.verified)}`,
    );
  }
  if (coldOnly) {
    onProgress({ target, iteration: 1, total: 1 });
    return summarizeDomRuns(coldRes, []);
  }

  const warmRuns = [];
  for (let iteration = 1; iteration <= totalWarm; iteration++) {
    const keep = isLastTarget && iteration === totalWarm;
    const res = await runPass(target, { keep });
    if (!res.verified?.ok) {
      throw new Error(
        `real-DOM verification failed (${target}, iter ${iteration}): ${
          JSON.stringify(res.verified)
        }`,
      );
    }
    warmRuns.push(res);
    onProgress({ target, iteration, total: totalWarm });
  }
  return summarizeDomRuns(coldRes, warmRuns);
}
