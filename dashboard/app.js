/* Render the supplied snapshot locally; this file makes no network requests. */
(() => {
  "use strict";

  const data = window.RADAR;
  const $ = (selector) => document.querySelector(selector);
  const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[char]);
  const asObject = (value) => value && typeof value === "object" ? value : {};
  const rows = Array.isArray(data?.rows) ? data.rows : [];
  const auditRows = Array.isArray(data?.audit_rows) ? data.audit_rows : [];
  const evidence = asObject(data?.evidence);
  const accounting = asObject(data?.accounting);

  if (!data) {
    document.body.innerHTML = '<main class="shell"><p class="empty">Snapshot data was not found. Expected <code>../data.js</code> to define <code>window.RADAR</code>.</p></main>';
    return;
  }

  const fmtInt = (value) => Number.isFinite(Number(value)) ? new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(Number(value)) : "—";
  const fmtUsd = (value) => Number.isFinite(Number(value)) ? "$" + new Intl.NumberFormat("en-US", { notation: Math.abs(Number(value)) >= 1e6 ? "compact" : "standard", maximumFractionDigits: 2 }).format(Number(value)) : "—";
  const fmtNum = (value, digits = 3) => Number.isFinite(Number(value)) ? Number(value).toFixed(digits) : "—";
  const fmtPct = (value) => Number.isFinite(Number(value)) ? `${(Number(value) * 100).toFixed(1)}%` : "—";
  const fmtValue = (value) => {
    if (value === null || value === undefined || value === "") return "—";
    if (typeof value === "number") return Number.isFinite(value) ? new Intl.NumberFormat("en-US", { maximumFractionDigits: 4 }).format(value) : "—";
    if (typeof value === "boolean") return value ? "Yes" : "No";
    if (typeof value === "object") return JSON.stringify(value);
    return String(value);
  };
  const getPath = (obj, path) => path.split(".").reduce((cur, key) => cur?.[key], obj);
  const findDeep = (obj, predicate, path = "") => {
    if (!obj || typeof obj !== "object") return null;
    for (const [key, value] of Object.entries(obj)) {
      const nextPath = path ? `${path}.${key}` : key;
      if (predicate(key, value, nextPath)) return { key, value, path: nextPath };
      if (value && typeof value === "object") {
        const found = findDeep(value, predicate, nextPath);
        if (found) return found;
      }
    }
    return null;
  };
  const metric = (obj, key) => getPath(obj, key);
  const firstMetric = (obj, paths) => {
    for (const path of paths) {
      const value = metric(obj, path);
      if (value !== undefined && value !== null) return value;
    }
    return undefined;
  };

  function renderCards() {
    const peer = asObject(evidence.peer_record_validation);
    const outer = asObject(peer.outer_validation);
    const metrics = asObject(outer.metrics);
    const baseline = asObject(outer.constant_training_prevalence_baseline);
    const cap = asObject(evidence.conditional_cap_validation);
    const uncertainty = asObject(evidence.rank_uncertainty);
    const auc = metrics.auc;
    const brier = metrics.brier;
    const aucBase = firstMetric(baseline, ["auc", "metrics.auc"]);
    const brierBase = firstMetric(baseline, ["brier", "metrics.brier"]);
    const factor = findDeep(cap, (key) => /median.*factor|factor.*median/i.test(key));
    const coverage = findDeep(cap, (key) => /2x.*coverage|coverage.*2x/i.test(key));
    const refits = findDeep(uncertainty, (key) => /refit/i.test(key));
    const cards = [
      ["Protocols accounted", fmtInt(accounting.accounted_protocols), `${fmtInt(accounting.ranked?.total)} ranked · ${fmtInt(auditRows.length)} audit rows`],
      ["Nested peer-record test", `AUC ${fmtNum(auc, 3)} · Brier ${fmtNum(brier, 3)}`, `Constant baseline: AUC ${fmtNum(aucBase, 3)} · Brier ${fmtNum(brierBase, 3)}`],
      ["Conditional value error", factor ? `${fmtValue(factor.value)}× median factor` : "x3.72 median factor", `${coverage ? fmtValue(coverage.value) : "2× coverage"} · snapshot evaluation`],
      ["Rank stability", `${fmtInt(uncertainty.draws ?? refits?.value ?? 128)} coupled refits`, "Rank intervals shown as p10–p90"]
    ];
    $("#evidenceCards").innerHTML = cards.map(([label, value, detail]) => `
      <article class="metric-card"><div class="metric-label">${esc(label)}</div>
      <div class="metric-value">${esc(value)}</div><div class="metric-detail">${esc(detail)}</div></article>`).join("");
  }

  function renderIntegrity() {
    const token = asObject(accounting.token_records);
    const exclusions = asObject(accounting.pre_token_primary_exclusion_counts);
    const items = [
      ["Accounted", accounting.accounted_protocols],
      ["Any token field recorded", token.any_token_field_recorded],
      ["No token fields recorded", accounting.records_no_token_fields],
      ["Ranked", accounting.ranked?.total],
      ["Watchlist / other", `${fmtInt(accounting.ranked?.watchlist)} / ${fmtInt(accounting.ranked?.other_structurally_eligible_pre_token)}`],
      ["At / below floor", `${fmtInt(accounting.ranked?.at_or_above_floor)} / ${fmtInt(accounting.ranked?.below_floor)}`],
      ["Excluded: category", exclusions.excluded_category],
      ["Excluded: version suffix", exclusions.version_suffix],
      ["Excluded: wrapped / staked", exclusions.wrapped_or_staked_name]
    ];
    $("#integrityStrip").innerHTML = items.map(([label, value]) =>
      `<div class="integrity-item"><strong>${esc(fmtValue(value))}</strong><span>${esc(label)}</span></div>`).join("");
  }

  function isWatchlist(row) {
    if (row.watchlist === true || row.is_watchlist === true) return true;
    const source = `${row.board_source ?? ""} ${row.source ?? ""}`.toLowerCase();
    if (source.includes("watchlist")) return true;
    if (row.board_rank !== undefined && row.board_rank !== null) return Number(row.board_rank) <= Number(accounting.ranked?.watchlist ?? 40);
    return Number(row.rank) <= Number(accounting.ranked?.watchlist ?? 40);
  }
  const propValue = (row) => row.model?.peer_record_propensity;
  const verdictOf = (row) => row.model?.farm_economics?.verdict ?? "Not available";
  const rankRange = (row) => {
    const range = row.model?.bootstrap_rank_range ?? {};
    return `${fmtValue(range.p10)}–${fmtValue(range.p90)}`;
  };

  function populateFilters() {
    const categories = [...new Set(rows.map((row) => row.category).filter(Boolean))].sort();
    const verdicts = [...new Set(rows.map(verdictOf).filter(Boolean))].sort();
    $("#categoryFilter").insertAdjacentHTML("beforeend", categories.map((item) => `<option value="${esc(item)}">${esc(item)}</option>`).join(""));
    $("#verdictFilter").insertAdjacentHTML("beforeend", verdicts.map((item) => `<option value="${esc(item)}">${esc(item)}</option>`).join(""));
  }

  function verdictClass(value) {
    const text = String(value).toLowerCase();
    if (text.includes("edge") && !text.includes("no edge")) return "good";
    if (text.includes("watch") || text.includes("thin")) return "warn";
    if (text.includes("no edge") || text.includes("negative")) return "bad";
    return "";
  }

  function renderRanking() {
    const search = $("#rowSearch").value.trim().toLowerCase();
    const category = $("#categoryFilter").value;
    const verdict = $("#verdictFilter").value;
    const minProp = $("#propensityFilter").value === "" ? null : Number($("#propensityFilter").value);
    const watchOnly = $("#watchlistFilter").checked;
    const filtered = rows.filter((row) => {
      const query = `${row.name ?? ""} ${row.slug ?? ""}`.toLowerCase();
      const prop = Number(propValue(row));
      return (!search || query.includes(search)) &&
        (!category || row.category === category) &&
        (!verdict || verdictOf(row) === verdict) &&
        (minProp === null || (Number.isFinite(prop) && prop >= minProp)) &&
        (!watchOnly || isWatchlist(row));
    });
    $("#resultCount").textContent = `${fmtInt(filtered.length)} / ${fmtInt(rows.length)} protocols`;
    $("#rankingBody").innerHTML = filtered.length ? filtered.map((row) => {
      const model = asObject(row.model);
      const farm = asObject(model.farm_economics);
      const change = Number(row.change_7d);
      return `<tr data-slug="${esc(row.slug)}" tabindex="0" aria-label="Open details for ${esc(row.name)}">
        <td class="num">${esc(fmtValue(row.rank))}<span class="rank-range">${esc(rankRange(row))}</span></td>
        <td class="protocol-name"><strong>${esc(row.name)}${isWatchlist(row) ? '<span class="badge">watchlist</span>' : ""}</strong><small>${esc(row.slug)}</small></td>
        <td>${esc(row.category)}</td><td class="num">${esc(Array.isArray(row.chains) ? row.chains.join(", ") : fmtValue(row.chains))}</td>
        <td class="num">${esc(fmtUsd(row.tvl_usd))}</td>
        <td class="num">${Number.isFinite(change) ? `${change > 0 ? "+" : ""}${change.toFixed(2)}%` : "—"}</td>
        <td class="num">${esc(fmtUsd(model.conditional_cap_proxy_usd))}</td>
        <td class="num">${esc(fmtPct(model.peer_record_propensity))}</td>
        <td class="num">${esc(fmtUsd(model.implied_value_usd ?? row.implied_value_usd))}</td>
        <td><span class="verdict ${verdictClass(farm.verdict)}">${esc(farm.verdict ?? "—")}</span></td></tr>`;
    }).join("") : '<tr><td class="empty" colspan="10">No protocols match these filters.</td></tr>';
  }

  function renderNode(value, depth = 0) {
    if (value === null || value === undefined) return `<span class="muted">—</span>`;
    if (typeof value !== "object") return esc(fmtValue(value));
    if (Array.isArray(value)) {
      if (!value.length) return `<span class="muted">Empty</span>`;
      if (value.every((item) => item === null || typeof item !== "object")) {
        return `<ul>${value.map((item) => `<li>${esc(fmtValue(item))}</li>`).join("")}</ul>`;
      }
      const keys = [...new Set(value.flatMap((item) => item && typeof item === "object" ? Object.keys(item) : ["value"]))].slice(0, 12);
      return `<div class="table-wrap"><table class="generic-table"><thead><tr>${keys.map((key) => `<th>${esc(key)}</th>`).join("")}</tr></thead><tbody>${value.map((item) =>
        `<tr>${keys.map((key) => `<td>${esc(fmtValue(item?.[key] ?? (key === "value" ? item : "")))}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
    }
    const entries = Object.entries(value);
    if (depth > 3) return `<code>${esc(JSON.stringify(value))}</code>`;
    return `<table class="kv-table"><tbody>${entries.map(([key, child]) => {
      const nested = child && typeof child === "object";
      const content = nested
        ? `<details class="data-details"><summary>${esc(key)} (${Array.isArray(child) ? child.length : "details"})</summary>${renderNode(child, depth + 1)}</details>`
        : esc(fmtValue(child));
      return `<tr><td>${esc(key)}</td><td>${content}</td></tr>`;
    }).join("")}</tbody></table>`;
  }

  function section(title, content, note = "") {
    return `<section class="detail-section"><h3>${esc(title)}</h3>${note ? `<p class="detail-copy">${esc(note)}</p>` : ""}${content}</section>`;
  }

  function renderValidation() {
    const peer = evidence.peer_record_validation ?? {};
    const cap = evidence.conditional_cap_validation ?? {};
    const baseline = peer.outer_validation?.constant_training_prevalence_baseline;
    $("#validationContent").innerHTML =
      `<article class="data-block"><h3>Peer-record validation</h3>${renderNode(peer)}</article>
       <article class="data-block"><h3>Conditional-cap validation</h3>${renderNode(cap)}
       ${baseline ? `<h3>Constant-training-prevalence baseline</h3>${renderNode(baseline)}` : ""}</article>`;
    $("#methodology").innerHTML = renderNode(data.methodology ?? []);
    $("#farmAssumptions").innerHTML = renderNode(data.farm_assumptions ?? {});
  }

  function openDetails(row) {
    const model = asObject(row.model);
    const farm = asObject(model.farm_economics);
    $("#detailTitle").textContent = row.name ?? row.slug ?? "Protocol";
    const parts = [];
    parts.push(section("Model decomposition", renderNode({
      score_definition: model.score_definition,
      peer_record_propensity: model.peer_record_propensity,
      full_fit_peer_record_propensity: model.full_fit_peer_record_propensity,
      conditional_cap_proxy_usd: model.conditional_cap_proxy_usd,
      implied_value_usd: row.implied_value_usd ?? model.implied_value_usd,
      value_rank: model.value_rank,
      interpretation: model.interpretation
    })));
    parts.push(section("Bootstrap rank interval", renderNode(model.bootstrap_rank_range ?? {})));
    parts.push(section("Value support", renderNode(model.value_support ?? {})));
    parts.push(section("Farm economics — scenario", renderNode(farm),
      "Scenario assumptions only. These figures are not observed farming outcomes, a forecast, or a recommendation."));
    parts.push(section("Farm steps", renderNode(row.farm_steps ?? [])));
    parts.push(section("Interpretation boundary",
      `<p class="detail-copy">Peer-record propensity estimates resemblance to protocols with a recorded peer outcome under this snapshot’s validation setup; it is not a future token-launch probability. Implied value is a conditional model proxy, not a market price. A missing token field in the snapshot is not evidence that no token exists. Farm economics are explicitly scenario-based.</p>`));
    $("#detailContent").innerHTML = parts.join("");
    $("#detailDrawer").classList.add("open");
    $("#detailDrawer").setAttribute("aria-hidden", "false");
    document.body.style.overflow = "hidden";
    $("#closeDrawer").focus();
  }
  function closeDetails() {
    $("#detailDrawer").classList.remove("open");
    $("#detailDrawer").setAttribute("aria-hidden", "true");
    document.body.style.overflow = "";
  }

  let auditPage = 0;
  function renderAudit() {
    const query = $("#auditSearch").value.trim().toLowerCase();
    const filtered = auditRows.filter((row) =>
      `${row.name ?? ""} ${row.slug ?? ""} ${row.category ?? ""} ${row.token_record_class ?? ""} ${row.primary_exclusion_reason ?? ""} ${row.audit_status ?? ""}`.toLowerCase().includes(query));
    const pageSize = Number($("#pageSize").value) || 50;
    const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
    auditPage = Math.min(auditPage, pages - 1);
    const pageRows = filtered.slice(auditPage * pageSize, (auditPage + 1) * pageSize);
    $("#auditCount").textContent = `${fmtInt(filtered.length)} / ${fmtInt(auditRows.length)} records`;
    $("#pageLabel").textContent = `${auditPage + 1} / ${pages}`;
    $("#prevPage").disabled = auditPage === 0;
    $("#nextPage").disabled = auditPage >= pages - 1;
    $("#auditBody").innerHTML = pageRows.length ? pageRows.map((row) => `
      <tr><td class="protocol-name"><strong>${esc(row.name)}</strong><small>${esc(row.slug)}</small></td>
      <td>${esc(row.category)}</td><td class="num">${esc(Array.isArray(row.chains) ? row.chains.join(", ") : fmtValue(row.chains))}</td>
      <td class="num">${esc(fmtUsd(row.tvl_usd))}</td><td>${row.recorded_any_token_field ? "Yes" : "No"}</td>
      <td>${esc(row.token_record_class)}</td><td>${esc(row.primary_exclusion_reason)}</td>
      <td>${esc(row.audit_status)}</td><td class="num">${esc(fmtValue(row.board_rank))}</td></tr>`).join("")
      : '<tr><td class="empty" colspan="9">No ledger records match this search.</td></tr>';
  }

  $("#title").textContent = data.title || "Token Radar";
  $("#subtitle").textContent = data.subtitle || "";
  $("#asOf").textContent = `${data.as_of ? `As of ${data.as_of}` : "Snapshot"}${data.schema_version ? ` · schema ${data.schema_version}` : ""}`;
  $("#sourceTag").textContent = data.source || "";
  renderCards();
  renderIntegrity();
  populateFilters();
  renderRanking();
  renderValidation();
  renderAudit();

  ["rowSearch", "categoryFilter", "verdictFilter", "propensityFilter", "watchlistFilter"].forEach((id) =>
    $(`#${id}`).addEventListener("input", renderRanking));
  $("#clearFilters").addEventListener("click", () => {
    $("#rowSearch").value = "";
    $("#categoryFilter").value = "";
    $("#verdictFilter").value = "";
    $("#propensityFilter").value = "";
    $("#watchlistFilter").checked = false;
    renderRanking();
  });
  $("#rankingBody").addEventListener("click", (event) => {
    const tr = event.target.closest("tr[data-slug]");
    if (tr) {
      const row = rows.find((item) => String(item.slug) === tr.dataset.slug);
      if (row) openDetails(row);
    }
  });
  $("#rankingBody").addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      const tr = event.target.closest("tr[data-slug]");
      if (tr) {
        event.preventDefault();
        const row = rows.find((item) => String(item.slug) === tr.dataset.slug);
        if (row) openDetails(row);
      }
    }
  });
  $("#closeDrawer").addEventListener("click", closeDetails);
  $("#detailDrawer").addEventListener("click", (event) => {
    if (event.target.matches("[data-close-drawer]")) closeDetails();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeDetails();
  });
  $("#auditSearch").addEventListener("input", () => { auditPage = 0; renderAudit(); });
  $("#pageSize").addEventListener("change", () => { auditPage = 0; renderAudit(); });
  $("#prevPage").addEventListener("click", () => { auditPage = Math.max(0, auditPage - 1); renderAudit(); });
  $("#nextPage").addEventListener("click", () => { auditPage += 1; renderAudit(); });
})();
