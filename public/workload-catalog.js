const list = document.querySelector("#catalog-list");
const statusLine = document.querySelector("#catalog-status-line");
const domainTotals = document.querySelector("#domain-totals");
const query = document.querySelector("#catalog-query");
const statusFilter = document.querySelector("#catalog-status");
const domainFilter = document.querySelector("#catalog-domain");
const scopeFilter = document.querySelector("#catalog-scope");

function element(name, text, className) {
  const node = document.createElement(name);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function addDefinition(listNode, term, value) {
  if (!value) return;
  const wrapper = element("div");
  wrapper.append(element("dt", term), element("dd", value));
  listNode.append(wrapper);
}

function addList(section, title, values) {
  if (!Array.isArray(values) || values.length === 0) return;
  const heading = element("h4", title);
  const valuesList = element("ul");
  for (const value of values) valuesList.append(element("li", value));
  section.append(heading, valuesList);
}

function appendExternalLink(parent, label, href) {
  if (!href) return;
  const link = element("a", label, "commit-link");
  link.href = href;
  link.target = "_blank";
  link.rel = "noopener";
  parent.append(link);
}

function renderEntry(entry) {
  const isRunnable = entry.status === "runnable";
  const isExcluded = entry.status === "excluded";
  const card = element(
    "article",
    undefined,
    isRunnable ? "catalog-card" : "catalog-card is-planned",
  );
  const header = element("header", undefined, "catalog-card-header");
  const title = element("h3", entry.title);

  const badges = element("p", undefined, "catalog-badges");
  badges.append(
    element(
      "span",
      isRunnable ? "Runnable" : isExcluded ? "Excluded" : "Planned",
      isRunnable ? "catalog-badge-runnable" : "catalog-badge-planned",
    ),
  );
  badges.append(element("span", entry.domain));
  if (entry.hasMultilang) {
    badges.append(element("span", "Multi-Language", "catalog-badge-scope"));
  }
  if (entry.hasRealDom) {
    badges.append(element("span", "Real-DOM", "catalog-badge-scope"));
  }

  header.append(title, badges, element("code", entry.id));

  const actions = element("div", undefined, "catalog-actions");
  if (isRunnable && entry.route) {
    const runBtn = element("a", "Run benchmark", "btn-run-catalog");
    runBtn.href = entry.route;
    actions.append(runBtn);
    if (entry.playgroundAnchor) {
      const pgLink = element("a", "Playground", "commit-link");
      pgLink.href = entry.playgroundAnchor;
      actions.append(pgLink);
    }
    appendExternalLink(actions, "JS source", entry.sources?.js);
    appendExternalLink(actions, "Wasm source", entry.sources?.wasm);
    appendExternalLink(actions, "Worker", entry.sources?.worker);
    appendExternalLink(actions, "GitHub", entry.sources?.github);
  } else {
    const badge = element(
      "span",
      isExcluded
        ? "Excluded from browser suite"
        : entry.route
        ? "Correctness demo only (timing planned)"
        : "Planned (not yet built)",
      "badge-blocked-catalog",
    );
    actions.append(badge);
    if (entry.route) {
      const demoLink = element("a", "Open correctness demo", "commit-link");
      demoLink.href = entry.route;
      actions.append(demoLink);
    }
  }

  const desc = element("p", entry.description);
  const metaLine = element("p", undefined, "muted");
  if (isRunnable && Array.isArray(entry.languages) && entry.languages.length > 0) {
    metaLine.append(
      element("strong", "Targets: "),
      document.createTextNode(entry.languages.join(", ")),
    );
  } else if (entry.exclusionReason) {
    metaLine.append(
      element("strong", "Why excluded: "),
      document.createTextNode(entry.exclusionReason),
    );
  } else if (entry.whyCompare) {
    metaLine.textContent = entry.whyCompare;
  }

  const details = element("details");
  details.append(element("summary", "Spec, oracle & build details"));
  const body = element("div", undefined, "catalog-detail-grid");

  const contract = element("section");
  contract.append(element("h4", "Workload & oracle"));
  const oracle = element("dl", undefined, "compact-definitions");
  addDefinition(oracle, "Fixed work", entry.fixedWork);
  if (entry.oracle) {
    addDefinition(oracle, "Oracle", entry.oracle.kind);
    addDefinition(oracle, "Equivalence", entry.oracle.equivalence);
  }
  if (entry.scopes?.length > 0) {
    addDefinition(oracle, "Scopes", entry.scopes.join(", "));
  }
  if (entry.buildCommand) {
    addDefinition(oracle, "Build command", entry.buildCommand);
  }
  if (entry.workerLifecycleBadge) {
    addDefinition(
      oracle,
      "Worker pipeline",
      `${entry.workerLifecycleBadge} (${entry.workerLifecycleClass})`,
    );
  }
  contract.append(oracle);
  if (entry.oracle?.description) {
    contract.append(element("p", entry.oracle.description));
  }
  body.append(contract);

  if (
    entry.memoryConcerns?.length > 0 ||
    entry.boundaryConcerns?.length > 0 ||
    entry.blockers?.length > 0
  ) {
    const notes = element("section");
    addList(notes, "Memory concerns", entry.memoryConcerns);
    addList(notes, "Boundary concerns", entry.boundaryConcerns);
    addList(notes, "Open blockers", entry.blockers);
    body.append(notes);
  }

  details.append(body);
  card.append(header, actions, desc, metaLine, details);
  return card;
}

function countBy(entries, key) {
  const counts = new Map();
  for (const entry of entries) counts.set(entry[key], (counts.get(entry[key]) ?? 0) + 1);
  return [...counts.entries()].sort(([left], [right]) => left.localeCompare(right));
}

try {
  const response = await fetch("/data/catalog.json", { credentials: "omit" });
  if (!response.ok) throw new Error(`catalog request returned ${response.status}`);
  const catalog = await response.json();
  const entries = Array.isArray(catalog.entries) ? catalog.entries : [];

  const domains = countBy(entries, "domain");
  for (const [name, count] of domains) {
    const option = element("option", `${name} (${count})`);
    option.value = name;
    domainFilter.append(option);
  }

  const params = new URLSearchParams(location.search);
  query.value = params.get("q") ?? "";
  statusFilter.value = params.get("status") ?? "all";
  domainFilter.value = params.get("domain") ?? "all";
  scopeFilter.value = params.get("scope") ?? "all";
  if (!statusFilter.value) statusFilter.value = "all";
  if (!domainFilter.value) domainFilter.value = "all";
  if (!scopeFilter.value) scopeFilter.value = "all";

  const domainList = element("dl", undefined, "domain-counts");
  for (const [name, count] of domains) addDefinition(domainList, name, String(count));
  domainTotals.append(domainList);

  const applyFilter = () => {
    const term = query.value.trim().toLocaleLowerCase();
    const visible = entries.filter((entry) => {
      const haystack = `${entry.id} ${entry.slug} ${entry.title} ${entry.description} ${entry.domain} ${(entry.languages || []).join(" ")}`
        .toLocaleLowerCase();
      const matchesScope =
        scopeFilter.value === "all" ||
        (scopeFilter.value === "multilang" && entry.hasMultilang) ||
        (scopeFilter.value === "dom" && entry.hasRealDom);
      return (!term || haystack.includes(term)) &&
        (statusFilter.value === "all" || entry.status === statusFilter.value) &&
        (domainFilter.value === "all" || entry.domain === domainFilter.value) &&
        matchesScope;
    });
    list.replaceChildren(...visible.map(renderEntry));
    const runnableCount = visible.filter((e) => e.status === "runnable").length;
    const excludedCount = visible.filter((e) => e.status === "excluded").length;
    const plannedCount = visible.length - runnableCount - excludedCount;
    const parts = [`${runnableCount} runnable`];
    if (excludedCount > 0) parts.push(`${excludedCount} excluded`);
    if (plannedCount > 0) parts.push(`${plannedCount} planned`);
    statusLine.textContent =
      `Showing ${visible.length} of ${entries.length} workloads (${parts.join(", ")}).`;
  };

  query.addEventListener("input", applyFilter);
  statusFilter.addEventListener("change", applyFilter);
  domainFilter.addEventListener("change", applyFilter);
  scopeFilter.addEventListener("change", applyFilter);

  applyFilter();
} catch (error) {
  statusLine.textContent = `Catalog unavailable: ${
    error instanceof Error ? error.message : "unknown error"
  }`;
}
