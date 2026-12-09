/* ============================================================
   timing.js - the two Simulator cards for the monthly top-up plan:
   "Top-up timing" (a backtest, public: market data only, no holdings) and
   "Top-up tracker" (shares bought per top-up, cumulative shares and average
   cost - owner only). Renders; the maths lives in timing-engine.js
   (unit-tested). Loaded after simulator.js, which calls TopUpTools.init().
   ============================================================ */

const TopUpTools = (() => {
  const E = window.TimingEngine;
  const tm = {
    sources: [],          // [{key, kind:"proxy"|"etf", id, label, currency, note, status}]
    cache: new Map(),     // key -> cleaned series {points, basis}
    selected: null,
    proxyTableMissing: false,
    signedIn: false,
    busy: false,
  };

  const escH = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const num = (v, d = 2) => (v == null || !Number.isFinite(v) ? "—" : Number(v).toLocaleString("en-GB", { minimumFractionDigits: d, maximumFractionDigits: d }));
  const pctS = (v, d = 1, signed = false) => (v == null || !Number.isFinite(v) ? "—" : `${signed && v > 0 ? "+" : ""}${v.toFixed(d)}%`);
  const day = (d) => (d ? new Date(`${d.slice(0, 10)}T00:00:00`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) : "—");

  /* ---------- Data ---------- */

  /** Pages through a PostgREST query (1000-row cap per response). */
  async function pagedRows(build) {
    const rows = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await build().range(from, from + 999);
      if (error) throw error;
      rows.push(...(data || []));
      if (!data || data.length < 1000) break;
    }
    return rows;
  }

  async function loadSources() {
    const db = window.db;
    const sources = [];
    tm.proxyTableMissing = false;

    // Index proxies with long daily history (0044). If the table isn't there
    // yet, say so rather than pretending there is no data.
    const prox = await db.from("market_proxies").select("*").order("id");
    if (prox.error) {
      tm.proxyTableMissing = true;
    } else {
      await Promise.all((prox.data || []).map(async (p) => {
        const [first, last, cnt] = await Promise.all([
          db.from("proxy_daily_prices").select("date").eq("proxy_id", p.id).order("date", { ascending: true }).limit(1),
          db.from("proxy_daily_prices").select("date").eq("proxy_id", p.id).order("date", { ascending: false }).limit(1),
          db.from("proxy_daily_prices").select("date", { count: "exact", head: true }).eq("proxy_id", p.id),
        ]);
        sources.push({
          key: `proxy:${p.id}`, kind: "proxy", id: p.id, label: p.label, currency: p.currency, symbol: p.provider_symbol,
          rows: cnt.count || 0, first: first.data?.[0]?.date || null, last: last.data?.[0]?.date || null,
          status: p.last_backfill_status, note: p.last_backfill_note, at: p.last_backfill_at,
        });
      }));
    }

    // The ETFs in the database that have daily prices (the held ones have ~1 year).
    const etfs = await db.from("securities").select("id, name, price_currency, data_provider_symbol").eq("type", "ETF").not("data_provider_symbol", "is", null).order("name");
    if (!etfs.error) {
      await Promise.all((etfs.data || []).map(async (s) => {
        const [first, last, cnt] = await Promise.all([
          db.from("daily_prices").select("date").eq("security_id", s.id).order("date", { ascending: true }).limit(1),
          db.from("daily_prices").select("date").eq("security_id", s.id).order("date", { ascending: false }).limit(1),
          db.from("daily_prices").select("date", { count: "exact", head: true }).eq("security_id", s.id),
        ]);
        if (!cnt.count) return;
        sources.push({
          key: `etf:${s.id}`, kind: "etf", id: s.id, label: s.name, currency: s.price_currency || "", symbol: s.data_provider_symbol,
          rows: cnt.count, first: first.data?.[0]?.date || null, last: last.data?.[0]?.date || null,
        });
      }));
    }
    // proxies first (longest history first), then ETFs by name
    sources.sort((a, b) => (a.kind === b.kind ? (a.kind === "proxy" ? (a.first || "9").localeCompare(b.first || "9") : a.label.localeCompare(b.label)) : a.kind === "proxy" ? -1 : 1));
    tm.sources = sources;
  }

  async function loadSeries(src) {
    if (tm.cache.has(src.key)) return tm.cache.get(src.key);
    const rows = src.kind === "proxy"
      ? await pagedRows(() => window.db.from("proxy_daily_prices").select("date, close, adjusted_close").eq("proxy_id", src.id).order("date", { ascending: true }))
      : await pagedRows(() => window.db.from("daily_prices").select("date, close, adjusted_close").eq("security_id", src.id).order("date", { ascending: true }));
    const s = E.cleanSeries(rows);
    tm.cache.set(src.key, s);
    return s;
  }

  /* ---------- Top-up timing card ---------- */

  const PERIODS = [
    { key: "all", label: "All available history", years: null },
    { key: "10", label: "Last 10 years", years: 10 },
    { key: "5", label: "Last 5 years", years: 5 },
    { key: "3", label: "Last 3 years", years: 3 },
  ];

  function periodFrom(points, years) {
    if (!years || !points.length) return null;
    const last = new Date(`${points[points.length - 1].date}T00:00:00Z`);
    last.setUTCFullYear(last.getUTCFullYear() - years);
    return last.toISOString().slice(0, 10);
  }

  function sourceOptionsHTML() {
    const group = (kind, title) => {
      const items = tm.sources.filter((s) => s.kind === kind);
      if (!items.length) return "";
      return `<optgroup label="${title}">${items.map((s) => {
        const yrs = s.first && s.last ? ((new Date(s.last) - new Date(s.first)) / 31557600000).toFixed(1) : null;
        return `<option value="${escH(s.key)}"${s.key === tm.selected ? " selected" : ""}>${escH(s.label)}${yrs ? ` · ${yrs} yrs` : ""}</option>`;
      }).join("")}</optgroup>`;
    };
    return group("proxy", "Broad indices (long history)") + group("etf", "ETFs in the database (short history)");
  }

  function renderTimingShell() {
    const body = $("timing-body");
    if (!tm.sources.length) {
      body.innerHTML = noHistoryHTML();
      return;
    }
    const hasLong = tm.sources.some((s) => s.kind === "proxy" && s.rows > 0);
    body.innerHTML = `
      ${hasLong ? "" : noHistoryHTML(true)}
      <div class="sim-form tm-controls">
        <div class="sim-field sim-wide"><label for="tm-source">Price series</label><select id="tm-source">${sourceOptionsHTML()}</select></div>
        <div class="sim-field"><label for="tm-period">Period</label>
          <select id="tm-period">${PERIODS.map((p) => `<option value="${p.key}">${p.label}</option>`).join("")}</select></div>
        <div class="sim-field"><label for="tm-dip">Dip rule: wait for a fall of (%)</label>
          <input id="tm-dip" type="number" min="1" max="30" step="1" value="5">
          <p class="sim-help">Measured from the highest close of the previous 60 trading days. If it never happens that month, buy on the last trading day.</p></div>
        <div class="sim-field"><label for="tm-nth">Weekday rule: which week</label>
          <select id="tm-nth"><option value="1">1st</option><option value="2">2nd</option><option value="3">3rd</option><option value="4">4th</option><option value="last">Last</option></select></div>
        <div class="sim-field"><label for="tm-weekday">Weekday rule: which weekday</label>
          <select id="tm-weekday">${[1, 2, 3, 4, 5].map((w) => `<option value="${w}">${E.WEEKDAY_NAMES[w]}</option>`).join("")}</select></div>
      </div>
      <div id="tm-status"></div>
      <div id="tm-result"></div>
      ${hasLong && tm.signedIn ? `<div class="sim-actions"><button type="button" class="sim-btn" id="tm-backfill">Update daily history</button></div><p class="sim-note" id="tm-backfill-msg"></p>` : ""}`;
    ["tm-source", "tm-period", "tm-dip", "tm-nth", "tm-weekday"].forEach((id) => $(id).addEventListener("change", runTiming));
    runTiming();
  }

  function noHistoryHTML(inline = false) {
    const missing = tm.proxyTableMissing;
    return `
      <div class="tm-nodata${inline ? " is-inline" : ""}">
        <strong>${missing ? "The long-history table isn't there yet (migration 0044 not run)." : (inline ? "No long daily history is stored yet." : "No daily price history is stored yet.")}</strong>
        <p>A timing backtest needs <em>daily</em> closes over years. The app currently holds about a year for the ETFs you own, and only monthly/weekly index levels for the S&amp;P 500 and Nasdaq-100 - not enough, and I won't stretch it. ${inline ? "The ETF series below are shown, but flagged as too short." : ""}</p>
        <ol>
          <li>${missing ? "Run" : "Check that you ran"} <code>supabase/migrations/0044_market_proxy_history.sql</code> in the SQL Editor.</li>
          <li>Deploy <code>backfill-proxy-history</code> and invoke it ${state_signedIn() ? `(button below)` : "(sign in to see the button)"}. It pulls daily history for MSCI World (URTH, IWDA), the S&amp;P 500 (SPY) and the Nasdaq-100 (QQQ) from EODHD.</li>
          <li>EODHD's <strong>free plan returns only about one year</strong> of history. Decades need a paid EODHD plan with End-of-Day history, or a one-off CSV import into <code>proxy_daily_prices</code>.</li>
        </ol>
        ${state_signedIn() ? `<div class="sim-actions"><button type="button" class="sim-btn" id="tm-backfill">Run history backfill</button></div><p class="sim-note" id="tm-backfill-msg"></p>` : ""}
      </div>`;
  }
  const state_signedIn = () => tm.signedIn;

  async function runBackfill() {
    const msg = $("tm-backfill-msg");
    const btn = $("tm-backfill");
    if (btn) btn.disabled = true;
    if (msg) { msg.className = "sim-note"; msg.textContent = "Fetching daily history from EODHD… this can take a minute."; }
    try {
      const { data, error } = await window.db.functions.invoke("backfill-proxy-history", { body: {} });
      if (error) throw error;
      if (data?.error) throw new Error(data.error);
      const lines = (data.results || []).map((r) => `${r.proxy}: ${r.status}${r.rows ? `, ${r.rows} rows (${r.first_date} to ${r.last_date})` : ""}${r.note ? ` - ${r.note}` : ""}`);
      tm.cache.clear();
      await loadSources();
      render();
      const m2 = $("tm-backfill-msg");
      if (m2) { m2.className = "sim-note"; m2.textContent = `Done. ${lines.join(" | ")}`; }
    } catch (err) {
      if (msg) { msg.className = "sim-note is-error"; msg.textContent = `Couldn't run the backfill: ${err.message || err}. (The edge function may not be deployed yet.)`; }
      if (btn) btn.disabled = false;
    }
  }

  async function runTiming() {
    const key = $("tm-source").value;
    tm.selected = key;
    const src = tm.sources.find((s) => s.key === key);
    const out = $("tm-result");
    out.innerHTML = `<p class="sim-empty">Loading daily prices…</p>`;
    let series;
    try { series = await loadSeries(src); }
    catch (err) { out.innerHTML = `<p class="sim-note is-error">Couldn't load prices: ${escH(err.message || err)}</p>`; return; }
    if (tm.selected !== key) return;                                 // a newer selection won the race

    const period = PERIODS.find((p) => p.key === $("tm-period").value);
    const points = E.sliceFrom(series.points, periodFrom(series.points, period.years));
    const rules = E.defaultRules({
      weekday: Number($("tm-weekday").value),
      nth: $("tm-nth").value === "last" ? "last" : Number($("tm-nth").value),
      dipPct: Math.min(30, Math.max(1, Number($("tm-dip").value) || 5)),
    });
    const res = E.runBacktest({ points, rules, amount: 100 });
    renderStatus(src, series, res);
    renderResult(res, src);
    tm.last = { src, res };
  }

  function renderStatus(src, series, res) {
    const m = res.meta;
    const basis = series.basis === "adjusted_close" ? "adjusted close (dividends reinvested)" : "close";
    const fetchInfo = src.kind === "proxy" && src.status
      ? `<br>Last history backfill: ${src.status}${src.at ? ` on ${day(src.at)}` : ""}${src.note ? ` - ${escH(src.note)}` : ""}.`
      : "";
    $("tm-status").innerHTML = `
      <p class="sim-note tm-status-line">
        <strong>${escH(src.label)}</strong>${src.symbol ? ` (${escH(src.symbol)})` : ""} · ${m.tradingDays.toLocaleString("en-GB")} daily prices, ${day(m.firstDate)} to ${day(m.lastDate)} ·
        <strong>${m.usableMonths} monthly top-ups</strong> (${(m.usableMonths / 12).toFixed(1)} years) · prices are ${basis}${src.currency ? `, in ${escH(src.currency)}` : ""}.${fetchInfo}
      </p>
      ${res.warnings.length ? `<ul class="sim-warnings">${res.warnings.map((w) => `<li class="is-${w.level}">${escH(w.text)}</li>`).join("")}</ul>` : ""}`;
  }

  function renderResult(res, src) {
    const out = $("tm-result");
    if (!res.results.length) {
      out.innerHTML = `<p class="sim-empty">Not enough history to show a result for this series and period. Pick a longer period, or a broad index with more history${tm.signedIn ? ", or run the history backfill" : ""}.</p>${tm.sources.some((s) => s.kind === "proxy" && s.rows > 0) ? "" : ""}`;
      return;
    }
    const s = res.summary;
    const R = (id) => res.results.find((r) => r.id === id);
    const best = R(s.bestAchievableId), worst = R(s.worstAchievableId), base = R(s.baselineId);
    const reliable = res.meta.adequacy.level === "ok";

    const rows = res.results.map((r) => {
      const isDip = r.type === "dip";
      const extra = isDip
        ? `<span class="sim-sub">Waited ${num(r.avgWaitDays, 0)} calendar days on average after the 1st trading day; the dip never came in ${pctS(r.pctDipFallback, 0)} of months (bought at month end instead). Cash waiting earns nothing here.</span>`
        : "";
      return `
        <tr class="${r.achievable ? "" : "tm-hindsight"}">
          <td>${escH(r.label)}${r.achievable ? "" : ` <span class="sim-tag is-secondary">not achievable</span>`}${r.id === s.baselineId ? ` <span class="sim-tag is-primary">baseline</span>` : ""}${extra}</td>
          <td class="tm-num">${num(r.avgPrice)}</td>
          <td class="tm-num">${num(r.sharesPer100, 4)}</td>
          <td class="tm-num"><strong>${num(r.valuePer100)}</strong></td>
          <td class="tm-num">${r.id === s.baselineId ? "—" : pctS(r.vsBaselinePct, 2, true)}</td>
          <td class="tm-num">${pctS(r.avgPriceVsMonthAvgPct, 2, true)}</td>
        </tr>`;
    }).join("");

    const hsLine = s.hindsightUpperBoundPct != null
      ? `Even <strong>perfect hindsight</strong> (buying at the single cheapest close of every month) would have ended with only <strong>${pctS(s.hindsightUpperBoundPct, 1)}</strong> more than the best rule you can actually follow - and no one can do that in advance.`
      : "";
    out.innerHTML = `
      <div class="sim-verdict">
        Over ${res.meta.usableMonths} monthly top-ups, the best and worst day-of-month rules you could actually follow ended
        <strong>${pctS(s.achievableSpreadPct, 1)}</strong> apart in final value (${escH(best.label)} vs ${escH(worst.label)}). ${hsLine}
        ${reliable ? "" : `<br><small>With this little history these gaps mostly reflect which way the market happened to move.</small>`}
      </div>
      <div class="sim-table-wrap">
        <table class="sim-table tm-table">
          <thead><tr>
            <th>Rule (one purchase per month)</th>
            <th class="tm-num">Average price paid</th>
            <th class="tm-num">Shares per 100 invested</th>
            <th class="tm-num">Value of 100 invested, today</th>
            <th class="tm-num">vs ${escH(base.label.split(" of ")[0].toLowerCase())}</th>
            <th class="tm-num">Price vs month's average</th>
          </tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
      <p class="sim-note">100 invested every month, each purchase valued at the last close in the series (${day(res.meta.lastDate)}). "Value of 100 invested" is per 100 put in, so 150 means the money grew 50% in total. "Price vs month's average" removes market drift: a purchase 1% below that month's average close shows -1%.</p>
      <details class="sim-skipped" open>
        <summary>How to read this honestly</summary>
        <ul>
          <li><strong>History, not prediction.</strong> This replays one past path. A different decade could rank the rules differently, and nothing here says which day will be cheaper next month.</li>
          <li><strong>Hindsight rows can't be followed.</strong> They choose the day after seeing the whole month. They show the most timing could ever add (and the most bad timing could cost); they are not a strategy.</li>
          <li><strong>First vs last day is mostly drift.</strong> In a rising market, buying earlier is cheaper by roughly half a month of growth. That is the market's trend, not skill, and it reverses in a falling market.</li>
          <li><strong>The dip rule has a cost.</strong> Waiting leaves money uninvested (earning nothing here, no interest assumed), and prices can keep rising while you wait.</li>
          <li>Not modelled: trading costs, taxes, fractional-share limits, and the EUR/USD rate (USD-listed proxies are in USD). Past returns do not indicate future returns; this is analysis, not advice.</li>
        </ul>
      </details>`;
  }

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

  function render() {
    renderTimingShell();
    const bf = $("tm-backfill");
    if (bf) bf.addEventListener("click", runBackfill);
  }

  /** The backtest card is a research tool, not part of the everyday view, and
      loading it costs ~25 queries (row counts + first/last date per series).
      So it loads only when asked, once. */
  async function loadTiming() {
    const body = $("timing-body");
    body.innerHTML = `<p class="sim-empty">Loading…</p>`;
    try {
      await loadSources();
      // default: the longest broad index that has data, else the first ETF
      const withData = tm.sources.filter((s) => s.kind === "proxy" && s.rows > 0);
      tm.selected = (tm.selected && tm.sources.some((s) => s.key === tm.selected)) ? tm.selected : (withData[0] || tm.sources[0] || {}).key;
      render();
    } catch (err) {
      body.innerHTML = `<p class="sim-note is-error">Couldn't load price history: ${escH(err.message || err)} <button type="button" class="btn" id="tm-load">Try again</button></p>`;
      const retry = $("tm-load"); if (retry) retry.addEventListener("click", loadTiming);
    }
  }

  async function init({ signedIn }) {
    tm.signedIn = !!signedIn;
    if (!window.db || !E) { $("timing-body").innerHTML = `<p class="sim-empty">${window.dbUnavailableReason || "Database unavailable."}</p>`; return; }
    if (tm.loaded) { loadTracker(); return; }
    $("timing-body").innerHTML = `<p class="sim-empty">Loads on request to keep this page light. <button type="button" class="btn" id="tm-load">Load backtest data</button></p>`;
    $("tm-load").addEventListener("click", () => { tm.loaded = true; loadTiming(); });
    loadTracker();
  }

  return { init, state: tm, renderTracker };
})();

window.TopUpTools = TopUpTools;
