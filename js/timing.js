/* ============================================================
   timing.js - the Simulator's "Top-up tracker" card (shares bought per
   top-up, cumulative shares and average cost - owner only). Renders; the
   maths lives in timing-engine.js (trackTopUps, unit-tested). Loaded after
   simulator.js, which calls TopUpTools.init(). (The "Top-up timing"
   backtest card was removed, decision D7; the one-off result is in
   docs/top-up-timing-findings.md and scripts/timing-analysis.cjs re-runs it.)
   ============================================================ */

const TopUpTools = (() => {
  const E = window.TimingEngine;
  const tm = { signedIn: false };

  const escH = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const num = (v, d = 2) => (v == null || !Number.isFinite(v) ? "—" : Number(v).toLocaleString("en-GB", { minimumFractionDigits: d, maximumFractionDigits: d }));
  const pctS = (v, d = 1, signed = false) => (v == null || !Number.isFinite(v) ? "—" : `${signed && v > 0 ? "+" : ""}${v.toFixed(d)}%`);
  const day = (d) => (d ? new Date(`${d.slice(0, 10)}T00:00:00`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) : "—");

  /* ---------- Top-up tracker card ---------- */

  async function loadTracker() {
    const body = $("tracker-body");
    if (!tm.signedIn) {
      body.innerHTML = lockedHTML({ hint: "Your purchases, shares and average cost are private." });
      return;
    }
    body.innerHTML = `<p class="sim-empty">Loading your transactions…</p>`;
    try {
      const { data, error } = await window.db.from("transactions")
        .select("id, date, type, units, amount, fees, currency, voided, is_backfill, security_id, created_at, securities(id, name, type, price_currency, data_provider_symbol)")
        .in("type", ["buy", "sell", "split"]).eq("voided", false).order("date", { ascending: true });
      if (error) throw error;
      const etfTx = (data || []).filter((t) => t.securities?.type === "ETF");
      const tracked = E.trackTopUps(etfTx);
      const items = [];
      for (const [secId, tr] of tracked.entries()) {
        const sec = etfTx.find((t) => t.security_id === secId).securities;
        const currency = etfTx.find((t) => t.security_id === secId && t.type === "buy")?.currency || null;
        let last = null;
        if (sec.data_provider_symbol) {
          const { data: p } = await window.db.from("daily_prices").select("date, close").eq("security_id", secId).order("date", { ascending: false }).limit(1);
          last = p?.[0] || null;
        }
        items.push({ secId, sec, tr, currency, last });
      }
      renderTracker(items);
    } catch (err) {
      body.innerHTML = `<p class="sim-note is-error">Couldn't load your transactions: ${escH(err.message || err)}</p>`;
    }
  }

  function costChartSVG(rows, avg, lastPrice) {
    const buys = rows.filter((r) => r.price != null);
    if (buys.length < 2) return "";
    const W = 560, H = 150, pad = { l: 48, r: 12, t: 12, b: 26 };
    const t = (d) => new Date(`${d}T00:00:00Z`).getTime();
    const xs = buys.map((r) => t(r.date)), x0 = Math.min(...xs), x1 = Math.max(...xs);
    const ys = [...buys.map((r) => r.price), ...rows.map((r) => r.avgCostAfter).filter((v) => v != null), ...(lastPrice ? [lastPrice] : [])];
    const y0 = Math.min(...ys) * 0.98, y1 = Math.max(...ys) * 1.02;
    const sx = (x) => pad.l + ((x - x0) / (x1 - x0 || 1)) * (W - pad.l - pad.r);
    const sy = (y) => H - pad.b - ((y - y0) / (y1 - y0 || 1)) * (H - pad.t - pad.b);
    const avgPts = rows.filter((r) => r.avgCostAfter != null);
    // step line: the average cost holds until the next transaction
    let path = "";
    avgPts.forEach((r, i) => {
      const x = sx(t(r.date)), y = sy(r.avgCostAfter);
      path += i === 0 ? `M${x.toFixed(1)},${y.toFixed(1)}` : ` H${x.toFixed(1)} V${y.toFixed(1)}`;
    });
    return `
      <svg viewBox="0 0 ${W} ${H}" class="sim-curve" role="img" aria-label="Price paid per top-up and average cost over time">
        <line x1="${pad.l}" y1="${H - pad.b}" x2="${W - pad.r}" y2="${H - pad.b}" class="sim-axis"/>
        ${lastPrice ? `<line x1="${pad.l}" y1="${sy(lastPrice)}" x2="${W - pad.r}" y2="${sy(lastPrice)}" class="sim-axis" stroke-dasharray="4 3"/><text x="${W - pad.r}" y="${sy(lastPrice) - 4}" class="sim-curve-label" text-anchor="end">latest price ${num(lastPrice)}</text>` : ""}
        <path d="${path}" class="sim-line" fill="none"/>
        ${buys.map((r) => `<circle cx="${sx(t(r.date)).toFixed(1)}" cy="${sy(r.price).toFixed(1)}" r="3.5" class="sim-now"><title>${r.date}: ${num(r.units, 4)} shares at ${num(r.price)}</title></circle>`).join("")}
        <text x="${pad.l}" y="${H - 8}" class="sim-curve-label">${day(buys[0].date)}</text>
        <text x="${W - pad.r}" y="${H - 8}" class="sim-curve-label" text-anchor="end">${day(buys[buys.length - 1].date)}</text>
        <text x="4" y="${sy(y1) + 10}" class="sim-curve-label">${num(y1)}</text>
        <text x="4" y="${sy(y0)}" class="sim-curve-label">${num(y0)}</text>
      </svg>
      <p class="sim-help">Dots: price paid per share at each purchase. Line: your average cost per share after each transaction.</p>`;
  }

  function renderTracker(items) {
    const body = $("tracker-body");
    if (!items.length) {
      body.innerHTML = `<p class="sim-empty">No ETF purchases with a recorded number of units yet. When you add a buy under Transactions, fill in <em>Units</em> and it appears here.</p>`;
      return;
    }
    body.innerHTML = items.map(({ sec, tr, currency, last }) => {
      const buys = tr.rows.filter((r) => r.type === "buy");
      const sameCcy = last && currency && sec.price_currency && currency === sec.price_currency;
      const lastPrice = last ? Number(last.close) : null;
      const vsAvg = sameCcy && tr.avgCost ? (lastPrice / tr.avgCost - 1) * 100 : null;
      const notes = [];
      if (tr.unitsMissing) notes.push(`${tr.unitsMissing} transaction${tr.unitsMissing === 1 ? "" : "s"} have no units recorded and can't be counted.`);
      if (tr.splitSeen) notes.push("A split transaction exists for this ETF; splits are not applied here, so shares and average cost may be off.");
      if (tr.rows.some((r) => r.isBackfill)) notes.push("Rows tagged backfill are recognition entries for money that was invested earlier.");
      const rowsHTML = [...tr.rows].reverse().map((r) => `
        <tr>
          <td>${day(r.date)}${r.isBackfill ? ` <span class="sim-tag is-secondary">backfill</span>` : ""}</td>
          <td>${r.type === "buy" ? "Buy" : "Sell"}</td>
          <td class="tm-num">${r.type === "buy" ? "+" : "−"}${num(r.units, 4)}</td>
          <td class="tm-num">${r.price != null ? num(r.price) : "—"}</td>
          <td class="tm-num">${num(r.cumShares, 4)}</td>
          <td class="tm-num">${r.avgCostAfter != null ? num(r.avgCostAfter) : "—"}</td>
        </tr>`).join("");
      return `
        <div class="tm-etf">
          <h3 class="sim-h3">${escH(sec.name)}</h3>
          <div class="sim-tiles">
            ${tile("Shares held", num(tr.shares, 4), `${buys.length} purchase${buys.length === 1 ? "" : "s"}`)}
            ${tile("Average cost per share", tr.avgCost != null ? `${num(tr.avgCost)} <small>${escH(currency || "")}</small>` : "—", "before fees")}
            ${tile("Latest price", lastPrice != null ? `${num(lastPrice)} <small>${escH(sec.price_currency || "")}</small>` : "—", last ? day(last.date) : "no daily price")}
            ${tile("Latest vs average cost", vsAvg != null ? pctS(vsAvg, 1, true) : "—", vsAvg != null ? "price return, before fees" : "needs the same currency for both")}
          </div>
          ${costChartSVG(tr.rows, tr.avgCost, sameCcy ? lastPrice : null)}
          <details class="sim-skipped"${tr.rows.length <= 8 ? " open" : ""}>
            <summary>Every transaction (${tr.rows.length})</summary>
            <div class="sim-table-wrap"><table class="sim-table tm-table">
              <thead><tr><th>Date</th><th>Type</th><th class="tm-num">Shares</th><th class="tm-num">Price paid</th><th class="tm-num">Shares held after</th><th class="tm-num">Average cost after</th></tr></thead>
              <tbody>${rowsHTML}</tbody>
            </table></div>
          </details>
          ${notes.length ? `<ul class="sim-warnings">${notes.map((n) => `<li>${escH(n)}</li>`).join("")}</ul>` : ""}
        </div>`;
    }).join("") + `<p class="sim-note">Computed from the units and amounts in your Transactions (voided entries ignored). Average cost uses the moving-average method: a sale removes shares at the current average cost, so it doesn't change the average of what's left. Fees are not included. Tracking only - nothing here places or schedules an order.</p>`;
  }

  /* ---------- Entry point ---------- */

  function init({ signedIn }) {
    tm.signedIn = !!signedIn;
    if (!window.db || !E) { $("tracker-body").innerHTML = `<p class="sim-empty">${window.dbUnavailableReason || "Database unavailable."}</p>`; return; }
    loadTracker();
  }

  return { init, state: tm, renderTracker };
})();

window.TopUpTools = TopUpTools;
