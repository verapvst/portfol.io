// Run: node tests/timing-engine.test.cjs
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const mod = { exports: {} };
new Function("module", fs.readFileSync(path.join(__dirname, "../js/timing-engine.js"), "utf8"))(mod);
const T = mod.exports;
const close = (a, b, eps = 1e-9, msg = "") => assert.ok(Math.abs(a - b) < eps, `${msg} expected ${b}, got ${a}`);

// Test-only helper: weekday-only daily series from start to end, price = fn(dayIndex, date).
function series(start, end, fn) {
  const out = []; let n = 0;
  for (let d = new Date(`${start}T00:00:00Z`); d <= new Date(`${end}T00:00:00Z`); d = new Date(d.getTime() + 86400000)) {
    const wd = d.getUTCDay();
    if (wd === 0 || wd === 6) continue;
    const date = d.toISOString().slice(0, 10);
    out.push({ date, p: fn(n++, date) });
  }
  return out;
}
const run = (points, opts = {}) => T.runBacktest({ points, rules: T.defaultRules(opts) });
const byId = (res, id) => res.results.find((r) => r.id === id);

// 1. cleanSeries: adjusted only if every row has it; dedupe; drop junk
{
  const rows = [
    { date: "2024-01-03", close: 10, adjusted_close: 9 }, { date: "2024-01-02", close: 11, adjusted_close: 10 },
    { date: "2024-01-02", close: 11, adjusted_close: 10 }, { date: "2024-01-04", close: -1, adjusted_close: 5 },
  ];
  const s = T.cleanSeries(rows);
  assert.strictEqual(s.basis, "adjusted_close");
  assert.deepStrictEqual(s.points.map((x) => x.date), ["2024-01-02", "2024-01-03", "2024-01-04"]);
  const mixed = T.cleanSeries([{ date: "2024-01-02", close: 11, adjusted_close: 10 }, { date: "2024-01-03", close: 12, adjusted_close: null }]);
  assert.strictEqual(mixed.basis, "close");
  assert.deepStrictEqual(mixed.points.map((x) => x.p), [11, 12]);
}

// 2. months: partial first/last and gap months are excluded, never filled
{
  const pts = series("2020-01-17", "2021-06-10", () => 100);          // starts mid-Jan, ends mid-Jun
  const m = T.buildMonths(pts);
  assert.strictEqual(m[0].usable, false); assert.strictEqual(m[0].reason, "partial first month");
  assert.strictEqual(m[m.length - 1].reason, "partial last month");
  assert.strictEqual(m.filter((x) => x.usable).length, 16);            // Feb-2020 .. May-2021
  const gap = series("2020-01-01", "2020-12-31", () => 100).filter((x) => !x.date.startsWith("2020-05") || x.date < "2020-05-06");
  const g = T.buildMonths(gap).find((x) => x.key === "2020-05");
  assert.strictEqual(g.usable, false); assert.strictEqual(g.reason, "data gap");
}

// 3. flat prices: every rule buys at the same price -> identical outcomes
{
  const res = run(series("2015-01-01", "2020-12-31", () => 50));
  for (const r of res.results) { close(r.avgPrice, 50); close(r.vsBaselinePct, 0, 1e-9, r.id); close(r.valuePer100, 100, 1e-9, r.id); }
  assert.strictEqual(res.meta.adequacy.level, "ok");
}

// 4. steadily rising market: first day beats last day; hindsight best == first; worst == last
{
  const res = run(series("2015-01-01", "2020-12-31", (n) => 100 * Math.pow(1.0004, n)));
  const first = byId(res, "first"), last = byId(res, "last"), mid = byId(res, "mid");
  assert.ok(first.avgPrice < mid.avgPrice && mid.avgPrice < last.avgPrice);
  assert.ok(first.finalValue > last.finalValue);
  close(byId(res, "bestMonth").avgPrice, first.avgPrice, 1e-9);
  close(byId(res, "worstMonth").avgPrice, last.avgPrice, 1e-9);
  close(byId(res, "bestMonth").vsBaselinePct, 0, 1e-9);
  assert.ok(first.avgPriceVsMonthAvgPct < 0 && last.avgPriceVsMonthAvgPct > 0);
  // valuing at the last close: per-100 value = invested-weighted growth, so > 100 in a rising market
  assert.ok(first.valuePer100 > 100);
  assert.strictEqual(res.summary.bestAchievableId, "first");
  assert.strictEqual(res.summary.worstAchievableId, "last");
}

// 5. steadily falling market: reversed
{
  const res = run(series("2015-01-01", "2020-12-31", (n) => 100 * Math.pow(0.9996, n)));
  assert.ok(byId(res, "last").avgPrice < byId(res, "first").avgPrice);
  assert.ok(byId(res, "bestMonth").vsBaselinePct > 0);
}

// 6. hindsight bounds always bracket every achievable rule (random-ish deterministic path)
{
  let seed = 7; const rnd = () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;
  let p = 100;
  const res = run(series("2010-01-01", "2020-12-31", () => (p *= 1 + (rnd() - 0.5) * 0.03)));
  const best = byId(res, "bestMonth"), worst = byId(res, "worstMonth");
  for (const r of res.results.filter((x) => x.achievable)) {
    assert.ok(r.avgPrice >= best.avgPrice - 1e-9, `${r.id} cheaper than hindsight best`);
    assert.ok(r.avgPrice <= worst.avgPrice + 1e-9, `${r.id} dearer than hindsight worst`);
  }
  // best-of-first-5-days is also bounded by best-of-month
  assert.ok(byId(res, "bestWeek").avgPrice >= best.avgPrice - 1e-9);
  assert.ok(res.summary.hindsightUpperBoundPct >= 0);
  assert.ok(res.summary.achievableSpreadPct >= 0);
}

// 7. weekday rule: 2nd Wednesday; a holiday on the target rolls to the next trading day
{
  const pts = series("2020-01-01", "2020-03-31", () => 10);
  const months = T.buildMonths(pts);
  const feb = months.find((m) => m.key === "2020-02");
  const rule = { type: "weekday", weekday: 3, nth: 2 };
  assert.strictEqual(pts[T.pickDay(rule, feb, pts).i].date, "2020-02-12");  // Wed 12 Feb 2020
  const noHoliday = pts.filter((x) => x.date !== "2020-02-12");
  const feb2 = T.buildMonths(noHoliday).find((m) => m.key === "2020-02");
  assert.strictEqual(noHoliday[T.pickDay(rule, feb2, noHoliday).i].date, "2020-02-13");
  const lastFri = { type: "weekday", weekday: 5, nth: "last" };
  assert.strictEqual(pts[T.pickDay(lastFri, feb, pts).i].date, "2020-02-28");
  const mid = T.pickDay({ type: "dom", day: 15 }, feb, pts);
  assert.strictEqual(pts[mid.i].date, "2020-02-17");                          // 15th is a Saturday
}

// 8. dip rule: buys at the dip when it comes, month end when it doesn't; reports waiting
{
  // 2019 flat 100 (builds the "high"), then 2020-03 drops 10% on the 10th and stays; other months flat
  const pts = series("2019-01-01", "2020-06-30", (n, date) => (date >= "2020-03-10" && date <= "2020-03-31" ? 90 : 100));
  const dip = { type: "dip", dropPct: 5, lookback: 60 };
  const months = T.buildMonths(pts);
  const mar = months.find((m) => m.key === "2020-03");
  const pk = T.pickDay(dip, mar, pts);
  assert.strictEqual(pts[pk.i].date, "2020-03-10");
  assert.strictEqual(pts[pk.firstI].date, "2020-03-02");
  const feb = months.find((m) => m.key === "2020-02");
  const pf = T.pickDay(dip, feb, pts);
  assert.strictEqual(pf.i, feb.idx[feb.idx.length - 1]);                      // no dip -> last trading day
  const res = T.runBacktest({ points: pts, rules: T.defaultRules() });
  const d = byId(res, "dip");
  assert.ok(d.avgWaitDays > 0 && d.pctNotFirstDay > 0);
  assert.ok(d.pctDipFallback > 80);                                           // almost every month fell back to month end
}

// 9. too short -> no results, a clear high warning; short -> results + medium warning
{
  const tiny = run(series("2020-01-01", "2020-09-30", () => 10));
  assert.strictEqual(tiny.results.length, 0);
  assert.strictEqual(tiny.meta.adequacy.level, "none");
  assert.ok(tiny.warnings.some((w) => w.level === "high"));
  const short = run(series("2019-01-01", "2020-12-31", () => 10));
  assert.ok(short.results.length > 0);
  assert.strictEqual(short.meta.adequacy.level, "short");
  assert.ok(short.warnings.some((w) => w.level === "medium"));
  assert.strictEqual(T.runBacktest({ points: [], rules: T.defaultRules() }).results.length, 0);
}

// 10. shares and average price per 100: harmonic mean, exact on a two-price case
{
  // Alternate 100 / 50 every month: first day of odd months 100, even months 50 -> avg price = 2/(1/100+1/50)
  const pts = series("2015-01-01", "2016-12-31", (n, date) => (Number(date.slice(5, 7)) % 2 ? 100 : 50));
  const res = T.runBacktest({ points: pts, rules: T.defaultRules() });
  const first = byId(res, "first");
  close(first.avgPrice, 2 / (1 / 100 + 1 / 50), 1e-9);
  close(first.sharesPer100, (first.shares / first.invested) * 100, 1e-9);
  close(first.shares * first.avgPrice, first.invested, 1e-9);
}

// 11. tracker: moving average cost, sells keep average cost, voided/unitless handled
{
  const tx = [
    { id: "1", date: "2026-07-01", type: "buy", units: 2, amount: 100, security_id: "A" },
    { id: "2", date: "2026-08-01", type: "buy", units: 1, amount: 60, security_id: "A", is_backfill: false },
    { id: "3", date: "2026-08-15", type: "sell", units: 1.5, amount: 90, security_id: "A" },
    { id: "4", date: "2026-09-01", type: "buy", units: 5, amount: 999, security_id: "A", voided: true },
    { id: "5", date: "2026-09-01", type: "buy", units: null, amount: 40, security_id: "A" },
    { id: "6", date: "2026-07-05", type: "buy", units: 4, amount: 40, security_id: "B", fees: 1 },
    { id: "7", date: "2026-07-05", type: "deposit", units: null, amount: 500, security_id: null },
    { id: "8", date: "2026-10-01", type: "split", units: 2, security_id: "B" },
  ];
  const m = T.trackTopUps(tx);
  const a = m.get("A");
  assert.strictEqual(a.rows.length, 3);
  close(a.rows[0].price, 50); close(a.rows[0].avgCostAfter, 50);
  close(a.rows[1].cumShares, 3); close(a.rows[1].avgCostAfter, 160 / 3);
  close(a.rows[2].cumShares, 1.5); close(a.rows[2].avgCostAfter, 160 / 3, 1e-9, "a sale keeps the average cost");
  close(a.shares, 1.5);
  assert.strictEqual(a.unitsMissing, 1);
  const b = m.get("B");
  close(b.avgCost, 10); assert.strictEqual(b.splitSeen, true); assert.strictEqual(b.rows[0].fees, 1);
  assert.ok(!m.has(null));
  // selling more than held is clamped, never negative shares
  const over = T.trackTopUps([{ id: "x", date: "2026-01-01", type: "buy", units: 1, amount: 10, security_id: "C" }, { id: "y", date: "2026-02-01", type: "sell", units: 3, amount: 30, security_id: "C" }]).get("C");
  assert.strictEqual(over.shares, 0); assert.strictEqual(over.avgCost, null);
}

console.log("timing-engine tests passed");
