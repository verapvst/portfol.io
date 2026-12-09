/* ============================================================
   data-freshness.js - "how fresh is each automated input?" Lives on the
   Data Hub (moved from the Simulator, decision D11): that is where you act on
   stale data. Reads the public market_data_freshness view. Signed in, it also
   offers the two manual refreshes (Treasury yields, inflation) that call the
   same edge functions as before. The Simulator keeps only a one-line summary
   with a link here (window.DataFreshness.summary).
   ============================================================ */

const DataFreshness = (() => {
  // CPI: the stored date is the 1st of the reference month and the figure is only
  // published ~6 weeks after that month ends, so "age" normally reaches ~70 days
  // right before the next release. 75 flags a genuinely missed release only.
  const LIMIT_DAYS = { "US Treasury yield": 4, "Benchmark": 10, "ETF prices": 4, "US inflation": 75, "Fund facts": 60 };
  const TREASURY = [["3month", "3 months"], ["2year", "2 years"], ["5year", "5 years"], ["10year", "10 years"], ["30year", "30 years"]];
  const WANTED = ["ETF prices", "US inflation (CPI)"];
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const el = (id) => document.getElementById(id);

  const daysSince = (d) => (d ? Math.floor((Date.now() - new Date(`${String(d).slice(0, 10)}T00:00:00`).getTime()) / 86400000) : null);
  const fmtDay = (d) => (d ? new Date(`${String(d).slice(0, 10)}T00:00:00`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) : "—");
  const limitFor = (dataset) => { const k = Object.keys(LIMIT_DAYS).find((x) => dataset.startsWith(x)); return k ? LIMIT_DAYS[k] : 7; };

  /** [{dataset, latest_date, age, status: fresh|stale|none}] incl. wanted-but-missing datasets. */
  function classify(rows) {
    const out = (rows || []).map((f) => {
      const age = daysSince(f.latest_date);
      return { dataset: f.dataset, latest_date: f.latest_date, age, status: age == null ? "none" : age <= limitFor(f.dataset) ? "fresh" : "stale" };
    }).sort((a, b) => a.dataset.localeCompare(b.dataset));
    for (const d of WANTED) if (!out.some((r) => r.dataset === d)) out.push({ dataset: d, latest_date: null, age: null, status: "none" });
    return out;
  }

  async function loadRows() {
    const { data, error } = await window.db.from("market_data_freshness").select("*");
    return error ? [] : data || [];
  }

  /** One line for other pages: { stale, text }. */
  async function summary() {
    const rows = classify(await loadRows());
    const stale = rows.filter((r) => r.status !== "fresh").length;
    return { stale, text: stale ? `${stale} market-data input${stale === 1 ? " is" : "s are"} out of date.` : "All market-data inputs are fresh." };
  }

  async function render() {
    const body = el("freshness-body");
    if (!body) return;
    if (!window.db) { body.innerHTML = `<p class="section-hint">${esc(window.dbUnavailableReason || "The database is unavailable.")}</p>`; return; }
    const rows = classify(await loadRows());
    const stale = rows.filter((r) => r.status !== "fresh").length;
    const badge = el("freshness-badge");
    badge.textContent = stale ? `${stale} out of date` : "All fresh";
    badge.className = `fresh-badge ${stale ? "is-warn" : "is-ok"}`;
    document.dispatchEvent(new CustomEvent("dh:freshness-state", { detail: { stale, total: rows.length, rows } }));
    body.innerHTML = rows.map((f) => `
      <div class="fresh-row is-${f.status}">
        <span class="fresh-name">${esc(f.dataset)}</span>
        <span class="fresh-date">${f.latest_date ? `${esc(fmtDay(f.latest_date))} <small>(${f.age === 0 ? "today" : `${f.age}d ago`})</small>` : "no data yet"}</span>
        <span class="fresh-dot"></span>
      </div>`).join("");
    const actions = el("freshness-actions");
    if (!currentUser()) { actions.innerHTML = ""; return; }
    actions.innerHTML = `
      <button type="button" class="fresh-btn" id="fresh-refresh-yields">Refresh Treasury yields</button>
      <button type="button" class="fresh-btn" id="fresh-refresh-cpi">Refresh inflation</button>`;
    el("fresh-refresh-yields").addEventListener("click", refreshYields);
    el("fresh-refresh-cpi").addEventListener("click", () => refreshOne("fetch-inflation", {}, "Inflation"));
  }

  const setBusy = (b) => document.querySelectorAll("#freshness-actions .fresh-btn").forEach((x) => { x.disabled = b; });
  const say = (text, isError) => { const m = el("freshness-msg"); m.className = `fresh-note${isError ? " is-error" : ""}`; m.textContent = text; };

  async function refreshOne(name, body, label) {
    setBusy(true); say(`Refreshing ${label}…`);
    try {
      const { data, error } = await window.db.functions.invoke(name, { body });
      if (error) throw error;
      if (data?.error) throw new Error(data.error);
      say(`${label} refreshed.`);
    } catch (err) { say(`Couldn't refresh ${label}: ${err.message || err}`, true); }
    await render(); setBusy(false);
  }

  /** One request per maturity: a single request for all five exceeds the Edge Function
      compute limit and the data provider rate-limits per minute. */
  async function refreshYields() {
    setBusy(true);
    const failed = [];
    for (let i = 0; i < TREASURY.length; i++) {
      const [key, label] = TREASURY[i];
      say(`Refreshing Treasury yields: ${label} (${i + 1} of ${TREASURY.length})… the provider limits calls per minute, so this takes about a minute.`);
      try {
        const { data, error } = await window.db.functions.invoke("fetch-risk-free-rate", { body: { maturities: [key] } });
        if (error) throw error;
        const r = data?.results?.[0];
        if (r && r.status !== "ok") throw new Error(r.error || r.status);
      } catch (err) { failed.push(`${label}: ${err.message || err}`); }
      if (i < TREASURY.length - 1) await new Promise((res) => setTimeout(res, 13000));
    }
    say(failed.length ? `Some yields couldn't be refreshed - ${failed.join("; ")}` : "Treasury yields refreshed.", failed.length > 0);
    await render(); setBusy(false);
  }

  return { render, summary };
})();

window.DataFreshness = DataFreshness;
