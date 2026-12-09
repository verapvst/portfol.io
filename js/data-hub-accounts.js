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
      paint(); return;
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
  }

  paint();
  return { refresh: refreshBpi };
})();

window.DataHubAccounts = DataHubAccounts;
