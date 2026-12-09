/* ============================================================
   timing-engine.js - the maths behind the "Top-up timing" backtest and the
   "Top-up tracker". Pure functions: no DOM, no Supabase, no globals read, so
   every number is unit-tested (tests/timing-engine.test.cjs) and the page
   only RENDERS what this file computes. Wrapped in a function so loading it
   next to simulator-engine.js (which declares top-level consts) can't clash.

   The question it answers: for someone who invests a FIXED amount every
   month for the long term, how much does the choice of purchase day matter?

   How: for every complete calendar month in a daily close series, each
   rule picks one trading day to buy the same amount; every purchase is then
   valued at the last close in the series, so the rules differ only in WHEN
   they bought. Reported per 100 invested: average price paid, shares, final
   value.

   What it deliberately is NOT:
   - not a forecast. It replays one historical path; a different decade can
     rank the rules differently.
   - the "hindsight best/worst" rules look at the whole window before
     choosing, so no real investor can follow them. They are an UPPER BOUND
     on what perfect timing could ever add (and a lower bound on what bad
     timing costs), shown to size the question, not as a strategy.
   - "first day" vs "last day" differ mostly by about half a month of market
     drift, not by skill; the "price vs the month's average close" column
     removes that drift.
   - money waiting for a dip earns nothing here (no interest assumed).
   - prices are in the series' own currency (USD for the US-listed proxies);
     the investor's EUR/USD movements are not modelled.
   - no trading costs, taxes or fractional-share limits.
   ============================================================ */

const TimingEngine = (() => {
  const MIN_TRADING_DAYS_PER_MONTH = 10;   // fewer rows than this = a data gap, month skipped
  const FIRST_MONTH_MAX_START_DAY = 5;     // a series starting later than the 5th has a partial first month
  const LAST_MONTH_MAX_END_GAP = 4;        // ...and one ending > 4 days before month end has a partial last month
  const MIN_MONTHS_TO_SHOW = 12;
  const MIN_MONTHS_RELIABLE = 60;

  const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

  /* ---------- Series ---------- */

  /** rows: [{date, close, adjusted_close}] in any order. Keeps one value per
      date, drops non-positive/NaN. Uses adjusted_close (dividends
      reinvested - the right basis for an accumulating fund or a total-return
      comparison) only if EVERY row has it; otherwise plain close for all, so
      two bases are never mixed in one series.
      -> { points: [{date, p}], basis: "adjusted_close" | "close" } */
  function cleanSeries(rows) {
    const valid = (rows || []).filter((r) => r && typeof r.date === "string");
    const useAdj = valid.length > 0 && valid.every((r) => Number.isFinite(Number(r.adjusted_close)) && Number(r.adjusted_close) > 0);
    const field = useAdj ? "adjusted_close" : "close";
    const byDate = new Map();
    for (const r of valid) {
      const p = Number(r[field]);
      if (Number.isFinite(p) && p > 0) byDate.set(r.date.slice(0, 10), p);
    }
    const points = [...byDate.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([date, p]) => ({ date, p }));
    return { points, basis: field };
  }

  /** Series from `fromDate` (YYYY-MM-DD) on; null/undefined keeps all. */
  function sliceFrom(points, fromDate) {
    return fromDate ? points.filter((x) => x.date >= fromDate) : points;
  }

  function daysInMonth(key) {
    const [y, m] = key.split("-").map(Number);
    return new Date(Date.UTC(y, m, 0)).getUTCDate();
  }
  function weekdayOf(date) { return new Date(`${date}T00:00:00Z`).getUTCDay(); }
  function dayOf(date) { return Number(date.slice(8, 10)); }
  function calendarDaysBetween(a, b) {
    return Math.round((new Date(`${b}T00:00:00Z`) - new Date(`${a}T00:00:00Z`)) / 86400000);
  }

  /** Groups points by calendar month and marks which months can be used:
      complete (not a partial first/last month) and without a data gap.
      -> [{key, idx:[indices into points], usable, reason}] */
  function buildMonths(points) {
    const map = new Map();
    points.forEach((pt, i) => {
      const key = pt.date.slice(0, 7);
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(i);
    });
    const keys = [...map.keys()].sort();
    return keys.map((key, k) => {
      const idx = map.get(key);
      let usable = true, reason = null;
      if (k === 0 && dayOf(points[idx[0]].date) > FIRST_MONTH_MAX_START_DAY) { usable = false; reason = "partial first month"; }
      else if (k === keys.length - 1 && daysInMonth(key) - dayOf(points[idx[idx.length - 1]].date) > LAST_MONTH_MAX_END_GAP) { usable = false; reason = "partial last month"; }
      else if (idx.length < MIN_TRADING_DAYS_PER_MONTH) { usable = false; reason = "data gap"; }
      return { key, idx, usable, reason };
    });
  }

  /* ---------- Rules ---------- */

  const dayLabel = (d) => `${d}${d % 10 === 1 && d !== 11 ? "st" : d % 10 === 2 && d !== 12 ? "nd" : d % 10 === 3 && d !== 13 ? "rd" : "th"}`;

  /** Standard rule set for the UI. Specs are plain data so they can be
      listed, labelled and tested. */
  function defaultRules({ weekday = 1, nth = 1, dipPct = 5, dipLookback = 60, windowDays = 5 } = {}) {
    const wk = nth === "last" ? "last" : `${dayLabel(nth)}`;
    return [
      { id: "first", type: "first", label: "First trading day of the month", achievable: true, baseline: true },
      { id: "mid", type: "dom", day: 15, label: "Mid-month (15th, or next trading day)", achievable: true },
      { id: "last", type: "last", label: "Last trading day of the month", achievable: true },
      { id: "weekday", type: "weekday", weekday, nth, label: `${wk} ${WEEKDAY_NAMES[weekday]} of the month`, achievable: true },
      { id: "dip", type: "dip", dropPct: dipPct, lookback: dipLookback, label: `Wait for a -${dipPct}% dip, else month end`, achievable: true },
      { id: "bestWeek", type: "bestWindow", days: windowDays, label: `Hindsight: best close in the first ${windowDays} trading days`, achievable: false },
      { id: "bestMonth", type: "bestMonth", label: "Hindsight: best close in the month", achievable: false },
      { id: "worstMonth", type: "worstMonth", label: "Hindsight: worst close in the month", achievable: false },
    ];
  }

  function argExtreme(points, idx, better) {
    let best = idx[0];
    for (const i of idx) if (better(points[i].p, points[best].p)) best = i;   // strict: ties keep the earliest day
    return best;
  }

  /** Index (into points) of the trading day a rule buys on in `month`.
      Returns { i, firstI, triggered } - firstI is the month's first trading day,
      used to measure how long a rule waited; triggered (dip rule only) says
      whether the dip actually happened or the rule fell back to month end. */
  function pickDay(rule, month, points) {
    const idx = month.idx;
    const firstI = idx[0];
    const lastI = idx[idx.length - 1];
    const onOrAfter = (date) => idx.find((i) => points[i].date >= date) ?? lastI;
    let i, triggered = null;
    switch (rule.type) {
      case "first": i = firstI; break;
      case "last": i = lastI; break;
      case "dom": i = onOrAfter(`${month.key}-${String(rule.day).padStart(2, "0")}`); break;
      case "weekday": {
        const days = [];
        for (let d = 1; d <= daysInMonth(month.key); d++) {
          const date = `${month.key}-${String(d).padStart(2, "0")}`;
          if (weekdayOf(date) === rule.weekday) days.push(date);
        }
        const target = rule.nth === "last" ? days[days.length - 1] : days[Math.min(rule.nth, days.length) - 1];
        i = onOrAfter(target);                       // the weekday was a holiday -> next trading day
        break;
      }
      case "bestWindow": i = argExtreme(points, idx.slice(0, rule.days), (a, b) => a < b); break;
      case "bestMonth": i = argExtreme(points, idx, (a, b) => a < b); break;
      case "worstMonth": i = argExtreme(points, idx, (a, b) => a > b); break;
      case "dip": {
        i = lastI; triggered = false;
        for (const j of idx) {
          const from = Math.max(0, j - rule.lookback + 1);
          if (j - from + 1 < Math.min(20, rule.lookback)) continue;      // not enough history to call a "high"
          let high = 0;
          for (let k = from; k <= j; k++) if (points[k].p > high) high = points[k].p;
          if (points[j].p <= high * (1 - rule.dropPct / 100)) { i = j; triggered = true; break; }
        }
        break;
      }
      default: throw new Error(`Unknown rule type: ${rule.type}`);
    }
    return { i, firstI, triggered };
  }

  /* ---------- Backtest ---------- */

  const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);

  /** Adequacy of the history for drawing any conclusion.
      level: "none" (do not show results) | "short" (show with a warning) | "ok". */
  function historyAdequacy(usableMonths) {
    if (usableMonths < MIN_MONTHS_TO_SHOW) {
      return { level: "none", text: `Only ${usableMonths} complete month${usableMonths === 1 ? "" : "s"} of daily history - far too short to say anything about timing (at least ${MIN_MONTHS_TO_SHOW} are needed to show a result, ${MIN_MONTHS_RELIABLE}+ to start to mean something).` };
    }
    if (usableMonths < MIN_MONTHS_RELIABLE) {
      return { level: "short", text: `Only ${usableMonths} complete months (${(usableMonths / 12).toFixed(1)} years) of daily history. That is one short market path: differences between rules mostly reflect which way the market happened to go, not a lasting pattern. ${MIN_MONTHS_RELIABLE}+ months (5+ years), ideally a full cycle, is the minimum to start to mean something.` };
    }
    return { level: "ok", text: "" };
  }

  /** points: [{date, p}] sorted ascending. rules: from defaultRules().
      -> { meta, results, warnings } or { meta, results: [], warnings } when
      there isn't enough history. Each purchase is `amount`. */
  function runBacktest({ points, rules, amount = 100 }) {
    const warnings = [];
    const months = buildMonths(points);
    const used = months.filter((m) => m.usable);
    const skipped = months.filter((m) => !m.usable);
    const lastPt = points[points.length - 1] || null;
    const meta = {
      firstDate: points[0]?.date ?? null,
      lastDate: lastPt?.date ?? null,
      lastPrice: lastPt?.p ?? null,
      tradingDays: points.length,
      usableMonths: used.length,
      years: used.length / 12,
      firstMonth: used[0]?.key ?? null,
      lastMonth: used[used.length - 1]?.key ?? null,
      skipped: skipped.map((m) => ({ month: m.key, reason: m.reason })),
    };
    const adequacy = historyAdequacy(used.length);
    meta.adequacy = adequacy;
    if (adequacy.level !== "ok") warnings.push({ level: adequacy.level === "none" ? "high" : "medium", text: adequacy.text });
    const gapMonths = skipped.filter((m) => m.reason === "data gap");
    if (gapMonths.length) warnings.push({ level: "medium", text: `${gapMonths.length} month${gapMonths.length === 1 ? "" : "s"} skipped because the daily history has gaps (${gapMonths.slice(0, 6).map((m) => m.key).join(", ")}${gapMonths.length > 6 ? ", ..." : ""}).` });
    if (adequacy.level === "none") return { meta, results: [], warnings };

    const monthAvg = used.map((m) => mean(m.idx.map((i) => points[i].p)));
    const raw = rules.map((rule) => {
      const picks = used.map((m) => pickDay(rule, m, points));
      const prices = picks.map((pk) => points[pk.i].p);
      const waits = picks.map((pk) => calendarDaysBetween(points[pk.firstI].date, points[pk.i].date));
      const shares = prices.reduce((s, p) => s + amount / p, 0);
      const invested = amount * used.length;
      const finalValue = shares * meta.lastPrice;
      return {
        rule, prices, picks,
        nBuys: used.length,
        invested, shares, finalValue,
        avgPrice: invested / shares,
        valuePer100: (finalValue / invested) * 100,
        sharesPer100: (shares / invested) * 100,
        avgPriceVsMonthAvgPct: mean(prices.map((p, k) => (p / monthAvg[k] - 1) * 100)),
        avgWaitDays: mean(waits),
        pctNotFirstDay: (picks.filter((pk) => pk.i !== pk.firstI).length / picks.length) * 100,
        pctDipFallback: rule.type === "dip" ? (picks.filter((pk) => !pk.triggered).length / picks.length) * 100 : null,
      };
    });

    const base = raw.find((r) => r.rule.baseline) || raw[0];
    const results = raw.map((r) => {
      const cheaper = r.prices.filter((p, k) => p < base.prices[k] - 1e-12).length;
      const dearer = r.prices.filter((p, k) => p > base.prices[k] + 1e-12).length;
      return {
        id: r.rule.id, label: r.rule.label, achievable: r.rule.achievable, type: r.rule.type,
        nBuys: r.nBuys, invested: r.invested, shares: r.shares, finalValue: r.finalValue,
        avgPrice: r.avgPrice, valuePer100: r.valuePer100, sharesPer100: r.sharesPer100,
        vsBaselinePct: (r.finalValue / base.finalValue - 1) * 100,
        avgPriceVsMonthAvgPct: r.avgPriceVsMonthAvgPct,
        cheaperThanBaselinePct: (cheaper / r.nBuys) * 100,
        dearerThanBaselinePct: (dearer / r.nBuys) * 100,
        avgWaitDays: r.avgWaitDays,
        pctNotFirstDay: r.pctNotFirstDay,
        pctDipFallback: r.pctDipFallback,
      };
    });

    const achievable = results.filter((r) => r.achievable);
    const best = achievable.reduce((b, r) => (r.valuePer100 > b.valuePer100 ? r : b), achievable[0]);
    const worst = achievable.reduce((b, r) => (r.valuePer100 < b.valuePer100 ? r : b), achievable[0]);
    const hs = (id) => results.find((r) => r.id === id);
    const bestMonth = hs("bestMonth");
    const summary = {
      baselineId: base.rule.id,
      bestAchievableId: best.id, worstAchievableId: worst.id,
      achievableSpreadPct: (best.valuePer100 / worst.valuePer100 - 1) * 100,
      hindsightUpperBoundPct: bestMonth ? (bestMonth.finalValue / best.finalValue - 1) * 100 : null,
      hindsightUpperBoundVsBaselinePct: bestMonth ? bestMonth.vsBaselinePct : null,
      hindsightWorstVsBaselinePct: hs("worstMonth") ? hs("worstMonth").vsBaselinePct : null,
    };
    return { meta, results, summary, warnings };
  }

  /* ---------- Top-up tracker ---------- */

  /** Moving-average-cost position tracker per security, from transactions.
      txns: [{id, date, type, units, amount, fees, voided, is_backfill, security_id}] in
      any order. Only buy/sell with units are positions; voided are ignored.
      A buy adds units and cost (amount, EXCLUDING fees - shown separately so
      nothing is double counted); a sell removes units at the then-current
      average cost, so the average cost of what is LEFT is unchanged by a
      sale. Transactions with no units recorded can't be counted and are
      listed in `unitsMissing`; a split transaction is not applied (flagged).
      -> Map(security_id -> {rows, shares, cost, avgCost, unitsMissing, splitSeen}) */
  function trackTopUps(txns) {
    const bySec = new Map();
    const sorted = [...(txns || [])]
      .filter((t) => t && !t.voided && t.security_id)
      .sort((a, b) => (a.date === b.date ? String(a.created_at || "").localeCompare(String(b.created_at || "")) : a.date.localeCompare(b.date)));
    for (const t of sorted) {
      if (!bySec.has(t.security_id)) bySec.set(t.security_id, { rows: [], shares: 0, cost: 0, avgCost: null, unitsMissing: 0, splitSeen: false });
      const s = bySec.get(t.security_id);
      if (t.type === "split") { s.splitSeen = true; continue; }
      if (t.type !== "buy" && t.type !== "sell") continue;
      const units = Number(t.units), amount = Number(t.amount);
      if (!Number.isFinite(units) || units <= 0 || t.units == null) { s.unitsMissing++; continue; }
      if (t.type === "buy") {
        s.shares += units;
        s.cost += Number.isFinite(amount) ? amount : 0;
      } else {
        const avg = s.shares > 0 ? s.cost / s.shares : 0;
        const sold = Math.min(units, s.shares);
        s.shares -= sold;
        s.cost -= avg * sold;
        if (s.shares < 1e-9) { s.shares = 0; s.cost = 0; }
      }
      s.avgCost = s.shares > 0 ? s.cost / s.shares : null;
      s.rows.push({
        id: t.id, date: t.date, type: t.type, units,
        amount: Number.isFinite(amount) ? amount : null,
        price: Number.isFinite(amount) && amount > 0 ? amount / units : null,
        fees: Number(t.fees) || 0,
        isBackfill: !!t.is_backfill,
        cumShares: s.shares, cumCost: s.cost, avgCostAfter: s.avgCost,
      });
    }
    return bySec;
  }

  return { cleanSeries, sliceFrom, buildMonths, defaultRules, pickDay, runBacktest, historyAdequacy, trackTopUps, WEEKDAY_NAMES, MIN_MONTHS_TO_SHOW, MIN_MONTHS_RELIABLE };
})();

if (typeof window !== "undefined") window.TimingEngine = TimingEngine;
if (typeof module !== "undefined") module.exports = TimingEngine;
