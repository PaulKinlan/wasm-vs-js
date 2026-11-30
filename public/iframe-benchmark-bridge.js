// iframe-benchmark-bridge.js — postMessage protocol between the suite runner
// (parent) and a DOM demo page (iframe child) for REAL-DOM benchmarks.
//
// Paul's vision: the DOM workloads exist to measure JS vs Wasm interacting
// with the actual DOM. Workers cannot touch the DOM, so the suite runner loads
// each DOM demo page inside an iframe, posts a start message, the page runs
// its real-DOM benchmark, and posts results back.
//
// Protocol (same-origin only — iframe src and parent share the deployment
// origin, so event.origin is checked against location.origin):
//   parent -> child:  { type: "wvj-benchmark-start", token, iterations, targets, config }
//   child -> parent:  { type: "wvj-benchmark-progress", token, target, iteration, total }
//   child -> parent:  { type: "wvj-benchmark-result", token, perTarget, consoleErrors, detail }
//   child -> parent:  { type: "wvj-benchmark-error", token, message }
//
// Both sides validate message shape + token before acting. CSP-safe: no inline
// styles (the strict style-src 'self' policy blocks them).

import { validateResultMessage, validateStartMessage } from "./dom-hosts/todomvc-ops.js";

// ── Child side: register the page's DOM host ───────────────────────────────

// Pages opt in by loading this module and declaring
//   <body data-dom-host="/dom-hosts/<workload>-host.js">
// The bridge dynamic-imports the host, then listens for start messages.
/**
 * `event.source` is typed as `MessageEventSource`, which includes MessagePort,
 * whose two-argument postMessage takes a transfer list rather than a target
 * origin. Every source here is the parent window.
 * @param {MessageEvent} event
 * @returns {Window | null}
 */
function parentWindow(event) {
  return /** @type {Window | null} */ (event.source);
}

export async function registerIframeHost() {
  const hostPath = document.body?.dataset?.domHost || "";
  if (!hostPath) return { registered: false, reason: "no data-dom-host declared" };

  let host;
  try {
    host = await import(hostPath);
  } catch (error) {
    // Honest failure: the parent will surface this as an unavailable run.
    const notify = (message) => {
      globalThis.parent?.postMessage(
        { type: "wvj-benchmark-error", token: "__load__", message },
        location.origin,
      );
    };
    notify(error instanceof Error ? `host load failed: ${error.message}` : "host load failed");
    return { registered: false, reason: "host import failed" };
  }

  const run = host.createTodomvcHost
    ? await host.createTodomvcHost()
    : host.default?.createTodomvcHost
    ? await host.default.createTodomvcHost()
    : null;
  if (!run || typeof run.run !== "function") {
    return { registered: false, reason: "host has no run()" };
  }

  const HOST_SELECTOR = "[data-wvj-dom-host], #wvj-dom-host, #wvj-todomvc-host";
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function describeNode(node) {
    if (!node) return "node";
    if (node.nodeType === 3) {
      const txt = (node.textContent || "").trim().slice(0, 28);
      return txt ? `#text("${txt}")` : "#text";
    }
    if (node.nodeType === 1) {
      const tag = node.tagName.toLowerCase();
      const id = node.id ? `#${node.id}` : "";
      const cls = typeof node.className === "string" && node.className.trim()
        ? `.${node.className.trim().split(/\s+/)[0]}`
        : "";
      return `<${tag}${id}${cls}>`;
    }
    return "node";
  }

  function isolateChildChrome() {
    const host = document.querySelector(HOST_SELECTOR);
    if (!host) return null;
    document.querySelectorAll(
      "header.masthead, a.skip, .demo-panel, .detail-cards, section.panel, nav.wvj-breadcrumb, #main > header",
    ).forEach((el) => {
      if (!el.contains(host) && el !== host) {
        /** @type {HTMLElement} */ (el).hidden = true;
      }
    });
    return host;
  }

  async function runVisualInspection({ event, token, targets, config }) {
    const rounds = Math.max(1, Math.min(5, Number(config.rounds) || 1));
    const stepDelayMs = Math.max(150, Math.min(2500, Number(config.stepDelayMs) || 850));
    const combinedPerTarget = {};
    let lastDetail = null;
    const totalSteps = rounds * targets.length;
    let stepIndex = 0;

    for (let round = 1; round <= rounds; round++) {
      for (const singleTarget of targets) {
        stepIndex++;
        document.querySelectorAll(HOST_SELECTOR).forEach((el) => el.remove());

        const counters = {
          nodesAdded: 0,
          nodesRemoved: 0,
          attrChanges: 0,
          textChanges: 0,
          mutationBatches: 0,
          samples: [],
        };
        const recordSample = (msg) => {
          if (counters.samples.length < 10) counters.samples.push(msg);
        };
        const observer = typeof MutationObserver === "function"
          ? new MutationObserver((records) => {
            counters.mutationBatches++;
            for (const rec of records) {
              if (rec.type === "childList") {
                counters.nodesAdded += rec.addedNodes.length;
                counters.nodesRemoved += rec.removedNodes.length;
                if (rec.addedNodes.length > 0) {
                  recordSample(
                    `+${rec.addedNodes.length} child node${
                      rec.addedNodes.length === 1 ? "" : "s"
                    } in ${describeNode(rec.target)} (e.g. ${describeNode(rec.addedNodes[0])})`,
                  );
                }
                if (rec.removedNodes.length > 0) {
                  recordSample(
                    `-${rec.removedNodes.length} child node${
                      rec.removedNodes.length === 1 ? "" : "s"
                    } from ${describeNode(rec.target)}`,
                  );
                }
              } else if (rec.type === "attributes") {
                counters.attrChanges++;
                recordSample(
                  `attr ${rec.attributeName ?? ""} updated on ${describeNode(rec.target)}`,
                );
              } else if (rec.type === "characterData") {
                counters.textChanges++;
                recordSample(`text updated in ${describeNode(rec.target.parentNode)}`);
              }
            }
          })
          : null;

        if (observer) {
          observer.observe(document.body, {
            childList: true,
            subtree: true,
            attributes: true,
            characterData: true,
          });
        }

        let res;
        try {
          res = await run.run({
            iterations: 1,
            targets: [singleTarget],
            onProgress: ({ target, iteration, total }) => {
              parentWindow(event)?.postMessage(
                { type: "wvj-benchmark-progress", token, target, iteration, total },
                event.origin,
              );
            },
            config,
          });
        } finally {
          if (observer) observer.disconnect();
        }

        if (res?.perTarget?.[singleTarget]) {
          combinedPerTarget[singleTarget] = res.perTarget[singleTarget];
        }
        if (res?.detail) lastDetail = res.detail;

        const hostEl = isolateChildChrome();
        if (hostEl instanceof HTMLElement) {
          hostEl.style.borderWidth = "2px";
          hostEl.style.borderStyle = "solid";
          hostEl.style.borderColor = singleTarget === "js" ? "#b45309" : "#1d4ed8";
        }
        const renderedElements = hostEl ? hostEl.querySelectorAll("*").length : 0;
        const textPreview = hostEl
          ? (hostEl.textContent || "").replace(/\s+/g, " ").trim().slice(0, 140)
          : "";

        parentWindow(event)?.postMessage(
          {
            type: "wvj-benchmark-visual",
            token,
            target: singleTarget,
            round,
            totalRounds: rounds,
            stepIndex,
            totalSteps,
            stats: {
              ...counters,
              renderedElements,
              textPreview,
              passMs: res?.perTarget?.[singleTarget]?.coldMs ?? null,
              phases: res?.perTarget?.[singleTarget]?.phases ?? null,
            },
          },
          event.origin,
        );

        if (stepIndex < totalSteps) {
          await sleep(stepDelayMs);
        }
      }
    }

    return {
      perTarget: combinedPerTarget,
      detail: lastDetail ?? { visualInspect: true },
    };
  }

  const processedTokens = new Set();
  globalThis.addEventListener("message", (event) => {
    if (event.origin !== location.origin) return;
    const validated = validateStartMessage(event.data);
    if (!validated.ok) return;
    const { token, iterations, targets } = validated;
    if (processedTokens.has(token)) return; // parent retries until we ack
    processedTokens.add(token);
    const config = event.data.config ?? {};

    const execPromise = config.visualInspect
      ? runVisualInspection({ event, token, targets, config })
      : run.run({
        iterations,
        targets,
        onProgress: ({ target, iteration, total }) => {
          parentWindow(event)?.postMessage(
            { type: "wvj-benchmark-progress", token, target, iteration, total },
            event.origin,
          );
        },
        config,
      });

    execPromise.then((result) => {
      const check = validateResultMessage({
        type: "wvj-benchmark-result",
        token,
        perTarget: result.perTarget,
      });
      if (!check.ok) {
        throw new Error(
          `host produced an invalid result shape: ${check.reason} perTarget=${
            JSON.stringify(Object.keys(result.perTarget ?? {}))
          }`,
        );
      }
      parentWindow(event)?.postMessage(
        { type: "wvj-benchmark-result", token, ...result },
        event.origin,
      );
    }).catch((error) => {
      parentWindow(event)?.postMessage(
        {
          type: "wvj-benchmark-error",
          token,
          message: error instanceof Error ? error.message : String(error),
        },
        event.origin,
      );
    });
  });

  return { registered: true, hostPath };
}

// Auto-register when loaded as a module on a DOM page.
if (typeof globalThis !== "undefined" && document?.body?.dataset?.domHost) {
  registerIframeHost().catch((error) => {
    globalThis.parent?.postMessage(
      { type: "wvj-benchmark-error", token: "__load__", message: String(error) },
      location.origin,
    );
  });
}

// ── Parent side: run a DOM workload inside an iframe ───────────────────────

/**
 * Scroll the child document so the rendered DOM host is at the top of the
 * iframe viewport. Safe to call on every progress message: it is a no-op
 * until the host element exists, and idempotent afterwards.
 * @param {HTMLIFrameElement} iframe
 */
function revealHost(iframe) {
  try {
    const doc = iframe.contentDocument;
    if (!doc) return;
    const host = /** @type {HTMLElement | null} */ (
      doc.querySelector("[data-wvj-dom-host], #wvj-dom-host, #wvj-todomvc-host")
    );
    if (!host) return;
    // Hide duplicated page chrome inside the iframe so only the actual rendered
    // DOM stage is shown inside the live preview frame.
    doc.querySelectorAll(
      "header.masthead, a.skip, .demo-panel, .detail-cards, section.panel, nav.wvj-breadcrumb, #main > header",
    ).forEach((el) => {
      if (!el.contains(host) && el !== host) {
        /** @type {HTMLElement} */ (el).hidden = true;
      }
    });
    const target = Math.max(0, host.offsetTop - 8);
    if (Math.abs((iframe.contentWindow?.scrollY ?? 0) - target) > 4) {
      iframe.contentWindow?.scrollTo(0, target);
    }
  } catch {
    // Cross-document access can throw during navigation; the next progress
    // message retries.
  }
}

/**
 * Creates a same-origin iframe for the workload page, posts the start message,
 * and resolves with the child's result (or rejects on error/timeout).
 *
 * @param {{ route: string, iterations?: number, targets?: string[],
 *           timeoutMs?: number,
 *           onProgress?: (p: { target: string, iteration: number, total: number }) => void,
 *           onVisual?: (v: any) => void,
 *           config?: Record<string, any>,
 *           visible?: boolean, keepAlive?: boolean, container?: HTMLElement | null }} options
 */
export function runIframeDomBenchmark({
  route,
  iterations = 30,
  targets = ["js", "wasm"],
  timeoutMs = 240000,
  onProgress = () => {},
  onVisual = () => {},
  config = {},
  visible = false,
  keepAlive = false,
  container = null,
}) {
  return new Promise((resolve, reject) => {
    const token = crypto.randomUUID();
    let startRetry = null;
    const iframe = document.createElement("iframe");
    iframe.src = route;
    if (visible) {
      // Visible mode (benchmark-page real-DOM stage): the iframe is shown so
      // the user can watch the real UI being driven. Sizing lives in
      // styles.css (.wvj-dom-frame) rather than a fixed 420x420 box, so the
      // rendered UI gets the width the page has and stays legible.
      iframe.className = "wvj-dom-frame";
      iframe.setAttribute(
        "title",
        "Real DOM under test — the frozen action trace is applied to this rendered UI",
      );
    } else {
      iframe.style.display = "none"; // CSSOM property assignment — CSP-safe
      iframe.setAttribute("aria-hidden", "true");
    }
    iframe.setAttribute("data-wvj-bridge", "1");
    iframe.addEventListener("load", () => {
      const targetWindow = iframe.contentWindow;
      if (!targetWindow) {
        cleanup();
        reject(new Error("iframe contentWindow unavailable"));
        return;
      }
      const postStart = () => {
        targetWindow.postMessage(
          { type: "wvj-benchmark-start", token, iterations, targets, config },
          location.origin,
        );
      };
      postStart();
      // The child registers its host asynchronously (load + hash-verify +
      // wasm compile) — the first start message may arrive before the child's
      // listener exists. Retry until the child acks (progress/result/error)
      // or the run times out. The child dedupes by token.
      startRetry = setInterval(postStart, 750);
    });

    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`iframe benchmark timed out after ${timeoutMs} ms`));
    }, timeoutMs);

    const onMessage = (event) => {
      if (event.origin !== location.origin) return;
      const data = event.data;
      if (!data) return;
      // Child errors are fatal regardless of token (load failures use
      // token "__load__"; run failures carry the run token). Surfacing them
      // turns silent hangs into honest, visible failures.
      if (data.type === "wvj-benchmark-error") {
        cleanup();
        reject(new Error(data.message || "iframe benchmark failed"));
        return;
      }
      if (data.token !== token) return;
      if (data.type === "wvj-benchmark-progress") {
        revealHost(iframe);
        onProgress(data);
        return;
      }
      if (data.type === "wvj-benchmark-visual") {
        revealHost(iframe);
        onVisual(data);
        return;
      }
      if (data.type === "wvj-benchmark-result") {
        revealHost(iframe);
        const validated = validateResultMessage(data);
        if (!validated.ok) {
          cleanup();
          reject(new Error(`invalid result message: ${validated.reason}`));
          return;
        }
        cleanup(keepAlive);
        resolve(data);
        return;
      }
    };
    globalThis.addEventListener("message", onMessage);

    function cleanup(keep) {
      clearTimeout(timer);
      if (startRetry) clearInterval(startRetry);
      globalThis.removeEventListener("message", onMessage);
      if (!keep) iframe.remove();
    }

    (container ?? document.body).append(iframe);
  });
}
