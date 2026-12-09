/* ============================================================
   data-hub-accounts.js - the Data Hub's status layer:
   - the compact "Data status" strip at the top (one chip per source: BPI,
     Trading 212, market data), and
   - the BPI section's status block (last recorded value, how it is updated).
   The Trading 212 section is rendered by broker-sync.js and market data by
   data-freshness.js; this file only listens to them (dh:broker-state,
   dh:freshness-state), so each fact still has exactly one source.
   Nothing here writes data. Money amounts are never shown in this strip.
   ============================================================ */

const DataHubAccounts = (() => {
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const el = (id) => document.getElementById(id);
  const BPI_STALE_DAYS = 10; // manual weekly check-in: more than ~a week and a half old is overdue

  // chip state: { tone: ok | warn | idle, text, sub }
  const chips = {
    bpi: { tone: "idle", text: "BPI", sub: "sign in to see" },
    t212: { tone: "idle", text: "Trading 212", sub: "sign in to see" },
    market: { tone: "idle", text: "Market data", sub: "checking…" },
  };
  const live = { fresh: null, broker: null, bpi: null, derived: undefined };
  const targets = { bpi: "#account-bpi", t212: "#account-t212", market: "#freshness-card" };

  const dayAge = (d) => Math.floor((Date.now() - new Date(`${String(d).slice(0, 10)}T00:00:00`).getTime()) / 86400000);
  const fmtDay = (d) => new Date(`${String(d).slice(0, 10)}T00:00:00`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
  const agoText = (days) => (days <= 0 ? "today" : days === 1 ? "yesterday" : `${days} d ago`);
  const agoTs = (ts) => {
    const m = Math.round((Date.now() - new Date(ts).getTime()) / 60000);
    return m < 2 ? "just now" : m < 90 ? `${m} min ago` : m < 2880 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
  };

  function paint() {
    const box = el("dh-summary-chips");
    if (!box) return;
    box.innerHTML = Object.entries(chips).map(([k, c]) => `
      <a class="dh-chip is-${c.tone}" href="${targets[k]}" data-chip="${k}">
        <span class="dh-dot"></span><span class="dh-chip-name">${esc(c.text)}</span><small>${esc(c.sub)}</small>
      </a>`).join("");
    box.querySelectorAll("[data-chip]").forEach((a) => a.addEventListener("click", (e) => {
      e.preventDefault();
      const t = document.querySelector(targets[a.dataset.chip]);
      if (t) { const d = t.querySelector("details"); if (a.dataset.chip === "market" && d) d.open = true; t.scrollIntoView({ behavior: "smooth", block: "start" }); }
    }));
  }

  /* ---- Trading 212 (from broker-sync.js) ---- */
  document.addEventListener("dh:broker-state", (e) => {
    const { signedIn, conn, runs, daily } = e.detail;
    live.broker = e.detail; paintTable();
    const last = runs && runs[0];
    if (!signedIn) chips.t212 = { tone: "idle", text: "Trading 212", sub: "sign in to see" };
    else if (!conn) chips.t212 = { tone: "idle", text: "Trading 212", sub: "not connected" };
    else if (!last) chips.t212 = { tone: "warn", text: "Trading 212", sub: "never synced" };
    else {
      const hours = (Date.now() - new Date(last.started_at).getTime()) / 3600e3;
      const mode = conn.write_enabled ? "" : " · preview";
      if (last.status === "failed") chips.t212 = { tone: "warn", text: "Trading 212", sub: `last sync failed · ${agoTs(last.started_at)}` };
      else if (last.status === "partial") chips.t212 = { tone: "warn", text: "Trading 212", sub: `partial sync · ${agoTs(last.started_at)}${mode}` };
      else if (hours > 36) chips.t212 = { tone: "warn", text: "Trading 212", sub: `synced ${agoTs(last.started_at)}${daily ? "" : " · not scheduled"}${mode}` };
      else chips.t212 = { tone: "ok", text: "Trading 212", sub: `synced ${agoTs(last.started_at)}${mode}` };
    }
    paint();
  });

  /* ---- market data (from data-freshness.js) ---- */
  document.addEventListener("dh:freshness-state", (e) => {
    const { stale } = e.detail;
    live.fresh = e.detail.rows; paintTable();
    chips.market = stale
      ? { tone: "warn", text: "Market data", sub: `${stale} out of date` }
      : { tone: "ok", text: "Market data", sub: "all fresh" };
    paint();
  });

  /* ---- BPI: last recorded value among BPI's current holdings ---- */
  async function refreshBpi() {
    const status = el("bpi-status"), mode = el("bpi-mode");
    if (!status) return;
    if (!currentUser() || !window.db) {
      chips.bpi = { tone: "idle", text: "BPI", sub: "sign in to see" };
      status.innerHTML = `<p class="section-hint">Sign in to see this account's status.</p>`;
      if (mode) mode.textContent = "Manual";
      live.bpi = null; live.derived = undefined;
      paint(); paintTable(); return;
    }
    try {
      const data = await getPortfolioDataAuto();
      const acc = (data.portfolio.accounts || []).find((a) => /bpi/i.test(a.name || ""));
      const ids = acc ? data.portfolio.holdings.filter((h) => h.accountId === acc.id).map((h) => h.id) : [];
      let latest = null;
      if (ids.length) {
        const { data: rows, error } = await window.db.from("valuations").select("date, source").in("security_id", ids).order("date", { ascending: false }).limit(1);
        if (error) throw error;
        latest = rows && rows[0];
      }
      if (mode) mode.textContent = "Manual · weekly";
      if (!acc) {
        chips.bpi = { tone: "idle", text: "BPI", sub: "no account found" };
        status.innerHTML = `<p class="section-hint">No account with "BPI" in its name was found.</p>`;
      } else if (!latest) {
        chips.bpi = { tone: "warn", text: "BPI", sub: "no values recorded" };
        status.innerHTML = `<div class="dh-kv"><span>Last update</span><b>none recorded</b></div>`;
      } else {
        const age = dayAge(latest.date);
        const stale = age > BPI_STALE_DAYS;
        live.bpi = { date: latest.date, age, stale };
        chips.bpi = { tone: stale ? "warn" : "ok", text: "BPI", sub: `last value ${agoText(age)}` };
        status.innerHTML = `
          <div class="dh-kv"><span>Last update</span><b class="${stale ? "is-warn" : ""}">${esc(fmtDay(latest.date))} <small>(${esc(agoText(age))})</small></b></div>
          <div class="dh-kv"><span>Entered via</span><b>${esc(latest.source || "—")}</b></div>
          <div class="dh-kv"><span>Data sources</span><b><span class="sync-chip">Values: manual</span> <span class="sync-chip">Fund facts: PDF import</span></b></div>
          ${stale ? `<p class="section-hint">BPI has no data connection, so its values are entered by hand - a check-in is due.</p>` : ""}`;
      }
    } catch (err) {
      chips.bpi = { tone: "warn", text: "BPI", sub: "couldn't load" };
      status.innerHTML = `<p class="costs-error">Couldn't load BPI's status: ${esc(err.message || err)}</p>`;
    }
    paint();
    await refreshDerived();
    paintTable();
  }

  /** Last ETF value written by derive_etf_valuations() (source "EODHD close x units"). null = none yet. */
  async function refreshDerived() {
    try {
      const { data, error } = await window.db.from("valuations").select("date").ilike("source", "EODHD close%").order("date", { ascending: false }).limit(1);
      if (error) throw error;
      live.derived = data && data[0] ? { date: data[0].date, age: dayAge(data[0].date) } : null;
    } catch (_) { live.derived = undefined; }
  }

  /* ---- Automation overview table ---- */
  const worst = (rows) => rows.reduce((w, r) => (r.status !== "fresh" ? r : w), null) || rows[0];
  const oldest = (rows) => rows.filter((r) => r.latest_date).sort((a, b) => String(a.latest_date).localeCompare(String(b.latest_date)))[0];
  function freshInfo(prefixes) {
    if (!live.fresh) return { tone: "idle", last: "…", status: "checking…" };
    const rows = live.fresh.filter((r) => prefixes.some((p) => r.dataset.startsWith(p)));
    if (!rows.length) return { tone: "idle", last: "no data yet", status: "no data" };
    const o = oldest(rows), bad = rows.find((r) => r.status !== "fresh");
    return {
      tone: bad ? "warn" : "ok",
      last: o ? `${fmtDay(o.latest_date)} <small>(${esc(agoText(o.age))})</small>` : "no data yet",
      status: bad ? "out of date" : "up to date",
    };
  }
  function brokerInfo() {
    const b = live.broker;
    if (!b || !b.signedIn) return { tone: "idle", last: "sign in to see", status: "sign in" };
    if (!b.conn) return { tone: "idle", last: "never", status: "not set up" };
    const last = b.runs && b.runs[0];
    const lastTxt = last ? `${agoTs(last.started_at)} <small>(${esc(last.trigger)})</small>` : "never";
    const mode = b.conn.write_enabled ? "writing" : "preview";
    if (!b.daily) return { tone: "warn", last: lastTxt, status: `schedule not active · ${mode}` };
    if (last && last.status !== "ok") return { tone: "warn", last: lastTxt, status: `${last.status} · ${mode}` };
    return { tone: "ok", last: lastTxt, status: `running · ${mode}` };
  }
  function derivedInfo() {
    if (live.derived === undefined) return { tone: "idle", last: "sign in to see", status: "sign in" };
    if (!live.derived) return { tone: "idle", last: "never", status: "not scheduled yet" };
    const fine = live.derived.age <= 9;
    return { tone: fine ? "ok" : "warn", last: `${fmtDay(live.derived.date)} <small>(${esc(agoText(live.derived.age))})</small>`, status: fine ? "running" : "not running" };
  }
  function bpiInfo() {
    if (!live.bpi) return { tone: "idle", last: "sign in to see", status: "sign in" };
    return { tone: live.bpi.stale ? "warn" : "ok", last: `${fmtDay(live.bpi.date)} <small>(${esc(agoText(live.bpi.age))})</small>`, status: live.bpi.stale ? "check-in due" : "up to date" };
  }

  // goto: [label, element id, open its <details>?]
  const AUTOMATIC = [
    { name: "Trading 212 trades, dividends, cash, positions", source: "Trading 212 API (read-only)", when: "Daily, 07:15 UTC", info: brokerInfo, goto: ["Fallback: CSV / manual", "t212-advanced", true] },
    { name: "ETF prices", source: "EODHD", when: "Weekdays, 19:00 UTC", info: () => freshInfo(["ETF prices"]), goto: null },
    { name: "ETF holding values (units × price)", source: "Your transactions × ETF prices", when: "Sundays, 08:00 UTC", info: derivedInfo, goto: ["Manual update", "t212-advanced", true] },
    { name: "S&P 500 and Nasdaq-100", source: "Alpha Vantage (SPY / QQQ)", when: "Sundays, 23:10 UTC", info: () => freshInfo(["Benchmark"]), goto: ["Weekly benchmark update", "update-benchmarks-card", false] },
    { name: "US Treasury yields", source: "Alpha Vantage", when: "Weekdays, 23:10 UTC", info: () => freshInfo(["US Treasury yield"]), goto: ["Refresh now", "freshness-card", true] },
    { name: "US inflation (CPI)", source: "Alpha Vantage", when: "Monthly, 18th 23:20 UTC", info: () => freshInfo(["US inflation"]), goto: ["Refresh now", "freshness-card", true] },
  ];
  const ASSISTED = [
    { name: "Fund facts, costs and holdings", source: "BPI website (public PDFs), downloaded on request", when: "Monthly - BPI publishes mid-month", info: () => freshInfo(["Fund facts"]), goto: ["Check for new version", "account-bpi", false] },
  ];
  const MANUAL = [
    { name: "BPI fund values", source: "You: Weekly Check-in or screenshot", when: "Weekly", info: bpiInfo, goto: ["Open BPI", "account-bpi", false] },
  ];

  function paintTable() {
    const box = el("automation-body");
    if (!box) return;
    const row = (r) => {
      const i = r.info();
      return `<tr>
        <td><b>${esc(r.name)}</b><br><small>${esc(r.source)}</small></td>
        <td>${esc(r.when)}</td>
        <td>${i.last}</td>
        <td><span class="dh-state is-${i.tone}"><span class="dh-dot"></span>${esc(i.status)}</span></td>
        <td>${r.goto ? `<a href="#${r.goto[1]}" class="dh-goto" data-goto="${r.goto[1]}" data-open="${r.goto[2]}">${esc(r.goto[0])}</a>` : "—"}</td>
      </tr>`;
    };
    box.innerHTML = `<table class="dh-table">
      <thead><tr><th>Data</th><th>When</th><th>Last update</th><th>Status</th><th>By hand</th></tr></thead>
      <tbody>
        <tr class="dh-group"><td colspan="5">Automatic</td></tr>${AUTOMATIC.map(row).join("")}
        <tr class="dh-group"><td colspan="5">Downloaded for you - you confirm</td></tr>${ASSISTED.map(row).join("")}
        <tr class="dh-group"><td colspan="5">Manual - no data connection yet</td></tr>${MANUAL.map(row).join("")}
      </tbody></table>`;
    box.querySelectorAll("[data-goto]").forEach((a) => a.addEventListener("click", (e) => {
      e.preventDefault();
      const t = el(a.dataset.goto);
      if (!t) return;
      if (a.dataset.open === "true") { const d = t.tagName === "DETAILS" ? t : t.querySelector("details"); if (d) d.open = true; }
      t.scrollIntoView({ behavior: "smooth", block: "start" });
    }));
  }

  paint();
  paintTable();
  return { refresh: refreshBpi };
})();

window.DataHubAccounts = DataHubAccounts;
