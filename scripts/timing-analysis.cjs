#!/usr/bin/env node
/* One-off research: "for a fixed monthly top-up, does the purchase day matter?"
   Runs js/timing-engine.js (the same maths the Simulator's Top-up timing card
   uses) over public daily prices, read-only, with the public anon key from
   js/supabaseConfig.js. No writes, no secrets.
   Usage: node scripts/timing-analysis.cjs [minTradingDays=250]
   Needs Node 18+. Results: docs/top-up-timing-findings.md */
const fs = require("fs"), path = require("path");
const root = path.join(__dirname, "..");
const cfg = fs.readFileSync(path.join(root, "js/supabaseConfig.js"), "utf8");
const URL_ = cfg.match(/url:\s*"([^"]+)"/)[1], KEY = cfg.match(/anonKey:\s*"([^"]+)"/)[1];
const m = { exports: {} };
new Function("module", "window", fs.readFileSync(path.join(root, "js/timing-engine.js"), "utf8"))(m, undefined);
const E = m.exports;
const get = async (p) => (await fetch(`${URL_}/rest/v1/${p}`, { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` } })).json();

(async () => {
  const minDays = Number(process.argv[2]) || 250;
  const secs = await get("securities?select=id,name&data_provider_symbol=not.is.null&order=name");
  for (const s of secs) {
    let rows = [];
    for (let off = 0; ; off += 1000) {
      const r = await get(`daily_prices?select=date,close,adjusted_close&security_id=eq.${s.id}&order=date.asc&limit=1000&offset=${off}`);
      rows = rows.concat(r); if (r.length < 1000) break;
    }
    if (rows.length < minDays) { console.log(`\n${s.name}: only ${rows.length} daily prices - skipped`); continue; }
    const series = E.cleanSeries(rows);
    const rules = [...E.defaultRules(), { id: "tue2", type: "weekday", weekday: 2, nth: 2, label: "2nd Tuesday of the month", achievable: true }, { id: "frilast", type: "weekday", weekday: 5, nth: "last", label: "Last Friday of the month", achievable: true }];
    const r = E.runBacktest({ points: series.points, rules, amount: 100 });
    const p = series.points;
    console.log(`\n=== ${s.name} | ${r.meta.usableMonths} months ${r.meta.firstMonth}..${r.meta.lastMonth} | price basis: ${series.basis} | market ${((p[p.length - 1].p / p[0].p - 1) * 100).toFixed(1)}% over the window`);
    r.warnings.forEach((w) => console.log("  ! " + w.text));
    for (const x of r.results) console.log(`  ${x.achievable ? " " : "H"} ${x.label.padEnd(54)} value per 100: ${x.valuePer100.toFixed(2)}  vs first day: ${(x.vsBaselinePct >= 0 ? "+" : "") + x.vsBaselinePct.toFixed(2)}%  price vs month avg: ${x.avgPriceVsMonthAvgPct.toFixed(2)}%`);
    const d = r.results.find((x) => x.type === "dip");
    if (d) console.log(`  (dip rule fell back to month-end in ${d.pctDipFallback.toFixed(0)}% of months)`);
  }
  console.log("\nH = hindsight rule (not achievable). Past path only; not a forecast.");
})();
