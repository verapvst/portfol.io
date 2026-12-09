# Top-up timing: does the purchase day matter? (one-off research, 2026-12-09)

Question: for a fixed monthly top-up, does the day of the month you buy matter?
Method: `js/timing-engine.js` (the maths behind the Simulator card, unit-tested),
run by `scripts/timing-analysis.cjs` over **public daily prices** (read-only, anon
key). Re-run any time: `node scripts/timing-analysis.cjs`.

## What data was actually available  [Measured]
* Daily prices exist only for the four ETFs you hold: **339 trading days each,
  11 Aug 2025 -> 8 Dec 2026**, i.e. **15 usable complete months** (Sep 2025 - Nov 2026).
* The long-history proxies (`proxy_daily_prices`: MSCI World/IWDA, S&P 500, Nasdaq)
  are **empty** (backfill never ran). The CSVs in the repo and `benchmark_history` are
  monthly/weekly, which cannot answer a day-of-month question.
* The engine's own bar is 12 months to show anything and **60+ months** (a full
  cycle) "to start to mean something". **This run is below that bar.**

## Result  [Measured]  (value of 100 invested per month, per 100 invested; first-day = baseline)
| ETF (15 months) | First day | Mid-month | Last day | 1st Monday | Wait for -5% dip | Market over window |
|---|---|---|---|---|---|---|
| UBS Core MSCI World | 109.15 | 108.34 | 108.07 | 108.82 | 108.35 | +22.7% |
| Avantis Global Small Cap Value | 111.82 | 110.52 | 110.21 | 111.35 | 110.63 | +36.3% |
| Xtrackers MSCI World Quality | 111.19 | 110.36 | 109.87 | 110.92 | 110.15 | +25.2% |
| SPDR MSCI EM | 104.63 | 103.70 | 103.22 | 104.09 | 103.71 | +29.0% |

* Buying on the **first** trading day won in all four; **last** day lost in three
  (Avantis: last Friday was marginally worse).
* Size: first vs last day = **about 1.0-1.4%** over 15 months, i.e. roughly
  **EUR 16-22 on EUR 1,500 invested** (100/month).
* The best any rule could have done *with hindsight* (best close each month) is only
  +1.5% to +3.6% above first-day. Perfect timing, which nobody can do, was worth
  little more than a few euros per month of top-up at this size.

## Interpretation
* **[Judgement, well supported]** The first-day advantage is **market drift, not skill**:
  the market rose ~1.3-2%/month, so buying half a month earlier is ~0.6% cheaper
  on average. The "price vs the month's average" column shows exactly that
  (first day about -0.5% to -0.9%, last day about +0.4% to +0.7%). In a falling
  or flat market the order flips or vanishes.
* The "wait for a -5% dip" rule fell back to month-end in **87%** of months for three
  ETFs (40% for EM), so it mostly behaved like "buy on the last day" and was
  slightly worse than that.
* **[Unknown]** Whether this holds across a full market cycle. 15 months of a strongly
  rising market is one path, so it can't tell "buy early" from "markets went up".

## What this supports
For a fixed monthly top-up of this size, **the choice of day is worth about a
percent or two over more than a year, and it is mostly drift.** Pick a day that is
convenient and consistent (e.g. right after the salary arrives). There is no
evidence in this data for dip-waiting or other timing rules. This is an analysis of
the past, not a prediction or advice.

## To get a real (5+ year) answer you would need
Long daily price history for a world-equity index/ETF. Options (your decision):
1. EODHD paid plan + the existing `backfill-proxy-history` function (IWDA.AS back
   to ~2009 would be enough; it was written but never deployed).
2. A one-off free download of a long daily series (needs your OK: terms of use differ
   by source, and I haven't fetched anything outside your own database).
3. Accept this result: the practical conclusion ("pick a convenient day") is
   unlikely to change.
