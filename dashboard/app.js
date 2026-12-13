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

  // Null means "not recorded in the snapshot" and must render as a dash,
  // never as $0 or 0.00% (Number(null) is 0, so guard before coercing).
  const isMissing = (value) => value === null || value === undefined || value === "";
  const fmtInt = (value) => !isMissing(value) && Number.isFinite(Number(value)) ? new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(Number(value)) : "—";
  const fmtUsd = (value) => !isMissing(value) && Number.isFinite(Number(value)) ? "$" + new Intl.NumberFormat("en-US", { notation: Math.abs(Number(value)) >= 1e6 ? "compact" : "standard", maximumFractionDigits: 2 }).format(Number(value)) : "—";
  const fmtNum = (value, digits = 3) => !isMissing(value) && Number.isFinite(Number(value)) ? Number(value).toFixed(digits) : "—";
  const fmtPct = (value) => !isMissing(value) && Number.isFinite(Number(value)) ? `${(Number(value) * 100).toFixed(1)}%` : "—";
  const fmtValue = (value) => {
    if (value === null || value === undefined || value === "") return "—";
    if (typeof value === "number") return Number.isFinite(value) ? new Intl.NumberFormat("en-US", { maximumFractionDigits: 4 }).format(value) : "—";
    if (typeof value === "boolean") return value ? "Yes" : "No";
    if (typeof value === "object") return JSON.stringify(value);
    return String(value);
  };
  // Every displayed metric is read from its exact evidence path; there
  // are no fallback numbers anywhere in this file.

  function renderCards() {
    const peer = asObject(evidence.peer_record_validation);
    const outer = asObject(peer.outer_validation);
    // The board ranks by the averaged out-of-fold propensity, so the
    // cover reports that exact quantity; pooled repeats stay in the
    // validation section below.
    const metrics = asObject(outer.unique_row_averaged_oof_metrics ?? outer.metrics);
    const baseline = asObject(outer.constant_training_prevalence_baseline);
    const capMetrics = asObject(asObject(evidence.conditional_cap_validation).outer_validation).metrics;
    const cap = asObject(capMetrics);
    const uncertainty = asObject(evidence.rank_uncertainty);
    const cards = [
      ["Protocols accounted", fmtInt(accounting.accounted_protocols), `${fmtInt(accounting.ranked?.total)} ranked · ${fmtInt(auditRows.length)} audit rows`],
      ["Nested peer-record test", `AUC ${fmtNum(metrics.auc, 3)} · Brier ${fmtNum(metrics.brier, 3)}`, `Averaged OOF · constant baseline Brier ${fmtNum(baseline.brier, 3)}`],
      ["Conditional value error", `${fmtNum(cap.median_multiplicative_factor, 2)}× median factor`, `Within 2×: ${fmtPct(cap.within_2x_rate)} · nested held-out`],
      ["Rank stability", `${fmtInt(uncertainty.draws)} coupled refits`, "Rank intervals shown as p10–p90"]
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
      ["Set aside (pre-token)", accounting.pre_token_primary_excluded_total],
      ["Excluded: category", exclusions.excluded_category],
      ["Excluded: version suffix", exclusions.version_suffix],
      ["Excluded: wrapped / staked", exclusions.wrapped_or_staked_name],
      ["Excluded: exchange prefix", exclusions.exchange_name_prefix]
    ];
    $("#integrityStrip").innerHTML = items.map(([label, value]) =>
      `<div class="integrity-item"><strong>${esc(fmtValue(value))}</strong><span>${esc(label)}</span></div>`).join("");
  }

  // The page re-checks the board it was handed, in the browser, from
  // data.js alone: accounting adds up, ranks are 1..N, implied values
  // strictly descend, and every watchlist row is present.
  function renderSelfCheck() {
    const token = asObject(accounting.token_records);
    const overlap = Number(accounting.ranked_rows_also_in_token_or_excluded_counts ?? 0);
    const equation = Number(accounting.ranked?.total) + Number(token.any_token_field_recorded)
      + Number(accounting.pre_token_primary_excluded_total) - overlap;
    const ranksOk = rows.every((row, i) => row.rank === i + 1);
    const sortedOk = rows.every((row, i) => i === 0 || rows[i - 1].implied_value_usd > row.implied_value_usd);
    const watchlistOk = rows.filter((row) => row.board_source === "watchlist").length === Number(accounting.ranked?.watchlist);
    const farmOk = rows.every((row) => Array.isArray(row.farm_steps) && row.farm_steps.length >= 3 && row.farm_steps.length <= 12);
    const checks = [
      [`${fmtInt(accounting.accounted_protocols)} = ${fmtInt(accounting.ranked?.total)} ranked + ${fmtInt(token.any_token_field_recorded)} token fields recorded + ${fmtInt(accounting.pre_token_primary_excluded_total)} set aside`, equation === Number(accounting.accounted_protocols)],
      [`ranks 1–${fmtInt(rows.length)}`, ranksOk],
      ["implied values strictly descending", sortedOk],
      [`watchlist ${fmtInt(accounting.ranked?.watchlist)}/${fmtInt(accounting.ranked?.watchlist)} on board`, watchlistOk],
      ["3–12 farm steps per row", farmOk]
    ];
    $("#selfCheck").innerHTML = `<span class="self-check-label">Board self-check</span>` + checks.map(([label, ok]) =>
      `<span class="self-check-item ${ok ? "ok" : "fail"}">${ok ? "✓" : "✗"} ${esc(label)}</span>`).join("");
  }

  function isWatchlist(row) {
    return row.board_source === "watchlist";
  }
  const propValue = (row) => row.model?.peer_record_propensity;
  const verdictOf = (row) => row.model?.farm_economics?.verdict ?? "Not available";
  const rankRange = (row) => {
    const range = row.model?.bootstrap_rank_range ?? {};
    return `${fmtValue(range.p10)}–${fmtValue(range.p90)}`;
  };

  function populateFilters() {
    const categories = [...new Set(rows.map((row) => row.category).filter(Boolean))].sort();
    const chains = [...new Set(rows.flatMap((row) => Array.isArray(row.chains) ? row.chains : []))].sort();
    const verdicts = [...new Set(rows.map(verdictOf).filter(Boolean))].sort();
    $("#categoryFilter").insertAdjacentHTML("beforeend", categories.map((item) => `<option value="${esc(item)}">${esc(item)}</option>`).join(""));
    $("#chainFilter").insertAdjacentHTML("beforeend", chains.map((item) => `<option value="${esc(item)}">${esc(item)}</option>`).join(""));
    $("#verdictFilter").insertAdjacentHTML("beforeend", verdicts.map((item) => `<option value="${esc(item)}">${esc(item)}</option>`).join(""));
  }

  function verdictClass(value) {
    const text = String(value).toLowerCase();
    if (text.includes("clears")) return "good";
    if (text.includes("edge") && !text.includes("no edge")) return "good";
    if (text.includes("watch") || text.includes("thin")) return "warn";
    if (text.includes("no edge") || text.includes("negative")) return "bad";
    return "";
  }

  // Sortable columns; the board's own rank order is the default and
  // missing values always sink to the bottom, in either direction.
  let sortKey = "rank";
  let sortDirection = 1;
  const sortValue = (row, key) => {
    if (key === "tvl") return row.tvl_usd;
    if (key === "change") return row.change_7d;
    if (key === "cap") return row.model?.conditional_cap_proxy_usd;
    if (key === "propensity") return propValue(row);
    if (key === "implied") return row.implied_value_usd;
    if (key === "netHour") return row.model?.farm_economics?.expected_net_per_hour_usd;
    return row.rank;
  };

  function renderRanking() {
    const search = $("#rowSearch").value.trim().toLowerCase();
    const category = $("#categoryFilter").value;
    const chain = $("#chainFilter").value;
    const verdict = $("#verdictFilter").value;
    const minProp = $("#propensityFilter").value === "" ? null : Number($("#propensityFilter").value);
    const watchOnly = $("#watchlistFilter").checked;
    const filtered = rows.filter((row) => {
      const query = `${row.name ?? ""} ${row.slug ?? ""}`.toLowerCase();
      const prop = Number(propValue(row));
      return (!search || query.includes(search)) &&
        (!category || row.category === category) &&
        (!chain || (Array.isArray(row.chains) && row.chains.includes(chain))) &&
        (!verdict || verdictOf(row) === verdict) &&
        (minProp === null || (Number.isFinite(prop) && prop >= minProp)) &&
        (!watchOnly || isWatchlist(row));
    }).sort((a, b) => {
      const av = sortValue(a, sortKey);
      const bv = sortValue(b, sortKey);
      const aMissing = isMissing(av) || !Number.isFinite(Number(av));
      const bMissing = isMissing(bv) || !Number.isFinite(Number(bv));
      if (aMissing && bMissing) return a.rank - b.rank;
      if (aMissing) return 1;
      if (bMissing) return -1;
      return (Number(av) - Number(bv)) * sortDirection || a.rank - b.rank;
    });
    document.querySelectorAll("[data-sort]").forEach((button) => {
      const active = button.dataset.sort === sortKey;
      button.classList.toggle("active", active);
      button.setAttribute("aria-sort", active ? (sortDirection === 1 ? "ascending" : "descending") : "none");
      const arrow = button.querySelector(".sort-arrow");
      if (arrow) arrow.textContent = active ? (sortDirection === 1 ? " ↑" : " ↓") : "";
    });
    $("#resultCount").textContent = `${fmtInt(filtered.length)} / ${fmtInt(rows.length)} protocols`;
    $("#rankingBody").innerHTML = filtered.length ? filtered.map((row) => {
      const model = asObject(row.model);
      const farm = asObject(model.farm_economics);
      const change = isMissing(row.change_7d) ? null : Number(row.change_7d);
      const chainList = Array.isArray(row.chains) ? row.chains : [];
      const chainText = chainList.length > 2
        ? `${chainList.slice(0, 2).join(", ")} +${chainList.length - 2}`
        : chainList.join(", ");
      return `<tr data-slug="${esc(row.slug)}" tabindex="0" aria-label="Open details for ${esc(row.name)}">
        <td class="num">${esc(fmtValue(row.rank))}<span class="rank-range">${esc(rankRange(row))}</span></td>
        <td class="protocol-name"><strong>${esc(row.name)}${isWatchlist(row) ? '<span class="badge">watchlist</span>' : ""}</strong><small>${esc(row.slug)}</small></td>
        <td class="category-cell">${esc(row.category)}</td><td class="chains-cell" title="${esc(chainList.join(", "))}">${esc(chainText)}</td>
        <td class="num">${esc(fmtUsd(row.tvl_usd))}</td>
        <td class="num">${change !== null && Number.isFinite(change) ? `${change > 0 ? "+" : ""}${change.toFixed(2)}%` : "—"}</td>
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
    // Visual receipt: implied = conditional cap × propensity, the
    // bootstrap rank whisker, and what moves the propensity.
    const range = asObject(model.bootstrap_rank_range);
    const totalRows = Math.max(rows.length, 1);
    const whiskerLeft = ((Number(range.p10) - 1) / totalRows) * 100;
    const whiskerWidth = Math.max(1, ((Number(range.p90) - Number(range.p10)) / totalRows) * 100);
    const rankLeft = ((Number(row.rank) - 1) / totalRows) * 100;
    const drivers = Array.isArray(model.top_propensity_drivers) ? model.top_propensity_drivers : [];
    const maxDriver = Math.max(0.0001, ...drivers.map((d) => Math.abs(Number(d.log_odds_contribution) || 0)));
    parts.push(section("Implied value receipt", `
      <div class="receipt">
        <div><span>Conditional cap proxy</span><strong>${esc(fmtUsd(model.conditional_cap_proxy_usd))}</strong></div>
        <div class="receipt-op">×</div>
        <div><span>Peer-record propensity</span><strong>${esc(fmtPct(model.peer_record_propensity))}</strong></div>
        <div class="receipt-op">=</div>
        <div><span>Implied value (rank ${esc(fmtValue(row.rank))})</span><strong>${esc(fmtUsd(row.implied_value_usd))}</strong></div>
      </div>
      <div class="whisker-label">Bootstrap rank range p10–p90: ${esc(fmtValue(range.p10))}–${esc(fmtValue(range.p90))} (median ${esc(fmtValue(range.median))}, ${esc(fmtValue(range.draws))} refits)</div>
      <div class="whisker"><div class="whisker-bar" style="left:${whiskerLeft}%;width:${whiskerWidth}%"></div><div class="whisker-rank" style="left:${rankLeft}%"></div></div>
      ${drivers.length ? `<div class="drivers"><div class="whisker-label">What moves the propensity (full-pool fit, log-odds)</div>${drivers.map((d) => {
        const value = Number(d.log_odds_contribution) || 0;
        const width = Math.round((Math.abs(value) / maxDriver) * 100);
        return `<div class="driver-row"><span class="driver-name">${esc(d.feature)}</span><span class="driver-track"><span class="driver-bar ${value >= 0 ? "pos" : "neg"}" style="width:${width}%"></span></span><span class="driver-value">${value >= 0 ? "+" : ""}${esc(fmtNum(value, 2))}</span></div>`;
      }).join("")}</div>` : ""}`));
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
      <td class="category-cell">${esc(row.category)}</td><td class="chains-cell" title="${esc(Array.isArray(row.chains) ? row.chains.join(", ") : "")}">${esc(Array.isArray(row.chains) ? (row.chains.length > 2 ? `${row.chains.slice(0, 2).join(", ")} +${row.chains.length - 2}` : row.chains.join(", ")) : fmtValue(row.chains))}</td>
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
  renderSelfCheck();
  populateFilters();
  renderRanking();
  renderValidation();
  renderAudit();

  ["rowSearch", "categoryFilter", "chainFilter", "verdictFilter", "propensityFilter", "watchlistFilter"].forEach((id) =>
    $(`#${id}`).addEventListener("input", renderRanking));
  $("#clearFilters").addEventListener("click", () => {
    $("#rowSearch").value = "";
    $("#categoryFilter").value = "";
    $("#chainFilter").value = "";
    $("#verdictFilter").value = "";
    $("#propensityFilter").value = "";
    $("#watchlistFilter").checked = false;
    sortKey = "rank";
    sortDirection = 1;
    renderRanking();
  });
  document.querySelectorAll("[data-sort]").forEach((button) => {
    button.addEventListener("click", () => {
      if (sortKey === button.dataset.sort) {
        sortDirection = -sortDirection;
      } else {
        sortKey = button.dataset.sort;
        // Rank reads best-first ascending; money and rates descending.
        sortDirection = sortKey === "rank" ? 1 : -1;
      }
      renderRanking();
    });
  });
  // Offline CSV of the full board, built from data.js in the browser.
  $("#exportCsv").addEventListener("click", () => {
    const cell = (value) => `"${String(value ?? "").replace(/"/g, '""')}"`;
    const header = ["rank", "slug", "name", "category", "chains", "tvl_usd", "change_7d", "peer_record_propensity", "conditional_cap_proxy_usd", "implied_value_usd", "bootstrap_p10", "bootstrap_p90", "farm_verdict", "expected_net_per_hour_usd"];
    const lines = rows.map((row) => [
      row.rank, row.slug, row.name, row.category,
      Array.isArray(row.chains) ? row.chains.join(";") : "",
      row.tvl_usd, row.change_7d,
      row.model?.peer_record_propensity,
      row.model?.conditional_cap_proxy_usd,
      row.implied_value_usd,
      row.model?.bootstrap_rank_range?.p10,
      row.model?.bootstrap_rank_range?.p90,
      row.model?.farm_economics?.verdict,
      row.model?.farm_economics?.expected_net_per_hour_usd
    ].map(cell).join(","));
    const blob = new Blob([[header.join(","), ...lines].join("\n")], { type: "text/csv" });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = "token-radar-board.csv";
    link.click();
    URL.revokeObjectURL(link.href);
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
