/* ============================================================
   calculations.js - the shared calculation layer for anything derived
   from Transactions + Valuations. Loaded before repository.js and
   analytics.js so both the mock and the live Supabase path call the
   exact same functions - one formula lives here once; Portfolio Detail,
   Performance, Allocation and Risk read from it as they're built,
   nobody re-derives their own version of "what did this holding cost".
   Pure - no DOM, no Supabase calls - so the answer can never depend on
   which page happened to call it.
   ============================================================ */

/**
 * Remaining cost basis for one security, average-cost method. Generic
 * over any number of buys/sells, not a formula that assumes "only buys
 * exist" - so a future sell doesn't need this rewritten.
 *
 * No sells on record: cost basis is simply everything bought, units or
 * not - a fund subscription with no meaningful per-unit tracking (e.g.
 * BPI Dinâmico) still has a perfectly real cost basis this way, without
 * needing a unit count that was never recorded.
 *
 * Sells on record: needs units to know what fraction of the position
 * was sold at average cost. Returns null (not a guess) if that can't be
 * determined - matching this app's "verify, don't assume" data
 * discipline (see docs/migration-plan.md §1, Data vs. Intelligence).
 */
function costBasisFromTransactions(txns) {
  const buys = txns.filter((t) => t.type === "buy");
  const totalBuyAmount = Math.round(buys.reduce((s, t) => s + Number(t.amount || 0), 0) * 100) / 100;
  const sells = txns.filter((t) => t.type === "sell");
  if (!sells.length) return totalBuyAmount || null;

  const totalBuyUnits = buys.reduce((s, t) => s + Number(t.units || 0), 0);
  if (!totalBuyUnits) return null;

  const avgCostPerUnit = totalBuyAmount / totalBuyUnits;
  const soldUnits = sells.reduce((s, t) => s + Number(t.units || 0), 0);
  const netUnits = totalBuyUnits - soldUnits;
  return Math.round(avgCostPerUnit * netUnits * 100) / 100;
}

/**
 * Unrealised P&L from a holding's current value and its cost basis -
 * the one place this subtraction happens, so a holdings table and its
 * drill-down drawer can never quietly disagree. Returns nulls (not
 * zeros) when cost basis is unknown - a real "we don't know" is never
 * displayed as a fabricated "no gain".
 */
function unrealisedPnL(value, costBasis) {
  if (costBasis == null) return { costBasis: null, pnl: null, pnlPct: null };
  const pnl = Math.round((value - costBasis) * 100) / 100;
  const pnlPct = costBasis ? Math.round((pnl / costBasis) * 10000) / 100 : null;
  return { costBasis, pnl, pnlPct };
}

/**
 * Cost Drag - the cumulative lifetime impact of an annual fee, as a
 * percentage of what the investment would be worth with no fees at all.
 * A completely different number from the fee itself: a ~1-1.3% TER can
 * compound into a ~15-20% cost drag over a 25-30 year horizon, which is
 * where the "19-20%" figure this app used to state as a flat constant
 * actually comes from (docs/legacy-feature-inventory.md's Cost Engine
 * section). Never hardcode that figure - it depends on the product's
 * actual TER, the assumed gross return, and the chosen horizon, all
 * three of which vary by product and by investor.
 *
 * grossReturnPct/annualCostPct are annual percentages (e.g. 9 for 9%,
 * 1.2 for 1.2%) - matching security_details.assumed_gross_return_pct/
 * ter_pct. Returns null rather than 0 when the inputs can't produce a
 * meaningful answer (no horizon, no growth to drag against).
 */
function costDrag(grossReturnPct, annualCostPct, horizonYears) {
  if (!horizonYears || horizonYears <= 0) return null;
  if (grossReturnPct == null || annualCostPct == null) return null;

  const grossRate = grossReturnPct / 100;
  const netRate = (grossReturnPct - annualCostPct) / 100;
  const feeFreeWealth = Math.pow(1 + grossRate, horizonYears);
  const actualWealth = Math.pow(1 + netRate, horizonYears);
  if (feeFreeWealth <= 0) return null;

  const dragPct = ((feeFreeWealth - actualWealth) / feeFreeWealth) * 100;
  return Math.round(dragPct * 100) / 100;
}

/* ============================================================
   Costs Engine (Costs page redesign, 2026-08-28) - "what is my
   portfolio costing me?", answered two genuinely different ways:

   1. ONGOING/product cost rate - what the portfolio costs to run
      TODAY, forward-looking. Every currently-held security's own
      NAV-embedded cost rate (TER, depositary fee, ...) blended by its
      REAL current weight - weightedCostRateAsOf() below. Read from the
      `costs` table (supabase/migrations/0002, 0030's real seed data),
      never a second source.

   2. Historical cash costs - what has ACTUALLY left the account so
      far, backward-looking. Only costs.nav_embedded === false rows
      count here - computeHistoricalCashCosts() below.

   THE central rule every function in this section obeys: a cost row
   with nav_embedded = true (a fund's own TER/management/depositary fee)
   is ALREADY subtracted from that security's reported NAV/valuation -
   the exact same figure this app's valueOfSecurityAsOf()/valuations
   already reflect. Blending it into the weighted ongoing cost rate
   (#1) is correct and the whole point; ever adding it on top of a
   historical value/performance series, or counting it in "money
   actually paid" (#2), would double-count the identical expense - the
   single most important thing this engine must never do. Only a real,
   separate cash cost (nav_embedded = false - a brokerage commission, an
   account/custody fee not already netted into a NAV, an FX spread) is
   ever summed as money paid.

   Same insert-only/effective-date discipline as every other observation
   table in this app (valuations, benchmark_history): a cost row is
   valid from its own `date` until a later row for the same
   security/account + cost_name supersedes it - latestCostRowsAsOf()
   resolves "what rate was actually in effect on this date", never the
   row that happens to be newest overall.
   ============================================================ */

/** Resolves each (security_id|account_id, cost_name) to its single
    most-recent row with date <= asOfDate - the nearest-prior-
    observation rule valueOfSecurityAsOf() already applies to
    valuations, applied here to cost rate schedules instead. A row dated
    after asOfDate is invisible (a rate wasn't "in effect" before it was
    actually recorded), matching this app's no-fabrication discipline. */
function latestCostRowsAsOf(costRows, asOfDate) {
  const latest = new Map();
  const earliest = new Map();
  for (const c of costRows) {
    const key = `${c.security_id || ""}|${c.account_id || ""}|${c.cost_name}`;

    // Track the single earliest-known row per key regardless of
    // asOfDate - the fallback below for a date earlier than every real
    // record of this cost.
    const earliestSoFar = earliest.get(key);
    if (!earliestSoFar || c.date < earliestSoFar.date || (c.date === earliestSoFar.date && (c.created_at || "") < (earliestSoFar.created_at || ""))) {
      earliest.set(key, c);
    }

    if (c.date > asOfDate) continue;
    const existing = latest.get(key);
    if (!existing || c.date > existing.date || (c.date === existing.date && (c.created_at || "") > (existing.created_at || ""))) {
      latest.set(key, c);
    }
  }

  // A date earlier than the ONLY (or earliest) known record for a given
  // cost falls back to that earliest record, extended backward - one
  // fund factsheet snapshot is the best available estimate for that
  // fund's entire known holding period, not evidence the cost was 0%/
  // unrecorded before the specific day it happened to be transcribed
  // (a real, otherwise-unhelpful gap: BPI Dinâmico has one recent Ficha
  // Mensal, dated 2026-06-30, covering a real holding period back to
  // 2017 - without this fallback, computeCostEvolution() below would
  // show "unknown" for 9 years then a rate appearing out of nowhere).
  // Flagged assumedFromEarliest so a caller/UI can show this honestly,
  // never at the same confidence as a rate genuinely dated for that
  // period. Only kicks in when NO qualifying (date <= asOfDate) row
  // exists at all - a security with 2+ real dated records still
  // respects each one's own actual validity window as before, never
  // overridden by this.
  for (const [key, e] of earliest.entries()) {
    if (!latest.has(key)) latest.set(key, { ...e, assumedFromEarliest: true });
  }

  return [...latest.values()];
}

/**
 * The current weighted-average ongoing cost rate of a set of holdings -
 * Σ(holding weight × its own known NAV-embedded %-of-value cost rate).
 * Only nav_embedded/'%'/security-scoped rows contribute (a flat EUR
 * platform fee has no rate to blend by weight - see
 * computeCurrentPortfolioCost() below for how that's handled
 * separately). A holding with no known cost row contributes nothing
 * and is flagged known:false rather than silently assumed to cost 0% -
 * coveragePct exposes exactly how much of the portfolio's weight the
 * returned rate is actually based on, so "0.42%, 100% of portfolio
 * known" and "0.42%, 78% known - BPI Universal's cost isn't recorded
 * yet" are never presented as the same confidence of number.
 *
 * weights: [{id, weight}] - security ids with a 0-100 weight, already
 * summing to ~100 for whatever scope is being asked about (the whole
 * portfolio today, or one real historical observation date via
 * weightsAsOf() below).
 */
function weightedCostRateAsOf(weights, costRows, asOfDate) {
  const latest = latestCostRowsAsOf(costRows, asOfDate);
  const bySecurity = new Map();
  for (const c of latest) {
    if (!c.nav_embedded || c.unit !== "%" || !c.security_id) continue;
    const entry = bySecurity.get(c.security_id) || { ratePct: 0, breakdown: [] };
    entry.ratePct = Math.round((entry.ratePct + Number(c.value)) * 10000) / 10000;
    entry.breakdown.push({ costName: c.cost_name, ratePct: Number(c.value), category: c.cost_category, source: c.source, assumedFromEarliest: !!c.assumedFromEarliest });
    bySecurity.set(c.security_id, entry);
  }

  let weightedCostPct = 0;
  let knownWeight = 0;
  const byHolding = weights.map((h) => {
    const entry = bySecurity.get(h.id);
    if (!entry) return { id: h.id, weight: h.weight, ratePct: null, contributionPct: null, known: false, breakdown: [] };
    const contributionPct = Math.round((entry.ratePct * h.weight / 100) * 10000) / 10000;
    weightedCostPct = Math.round((weightedCostPct + contributionPct) * 10000) / 10000;
    knownWeight = Math.round((knownWeight + h.weight) * 100) / 100;
    return { id: h.id, weight: h.weight, ratePct: entry.ratePct, contributionPct, known: true, breakdown: entry.breakdown };
  });

  return {
    weightedCostPct: knownWeight > 0 ? weightedCostPct : null,
    coveragePct: Math.min(100, Math.round(knownWeight * 100) / 100),
    byHolding: byHolding.sort((a, b) => (b.contributionPct || 0) - (a.contributionPct || 0)),
  };
}

/**
 * Full "what is my portfolio costing me today?" bundle - the weighted
 * ongoing rate (weightedCostRateAsOf() above) plus the € figures it
 * implies, using the portfolio's REAL current holdings/value (never a
 * parallel valuation - holdings/totalValue are read straight from
 * analytics.js's own already-computed figures). Also splits out
 * "platform costs" - real recurring CASH costs (nav_embedded = false,
 * account- or security-scoped, EUR-denominated) annualised by
 * frequency and added on top of the product-cost rate's € estimate,
 * kept in its own bucket per the app owner's own "product vs platform"
 * distinction (a %-of-AUM platform fee, if one is ever recorded, is
 * intentionally NOT blended into weightedCostPct itself - it's a
 * separate real cash line, not a product's own NAV-embedded rate).
 */
function computeCurrentPortfolioCost(holdings, costRows, totalValue, asOfDate) {
  const weights = holdings.map((h) => ({ id: h.id, weight: h.weight }));
  const { weightedCostPct, coveragePct, byHolding } = weightedCostRateAsOf(weights, costRows, asOfDate);

  const holdingsById = Object.fromEntries(holdings.map((h) => [h.id, h]));
  const productByHolding = byHolding
    .filter((h) => h.known && h.contributionPct > 0)
    .map((h) => ({
      id: h.id,
      name: holdingsById[h.id]?.name || "—",
      weight: h.weight,
      ratePct: h.ratePct,
      contributionPct: h.contributionPct,
      annualEUR: totalValue ? Math.round((totalValue * h.contributionPct / 100) * 100) / 100 : null,
      breakdown: h.breakdown,
    }))
    .sort((a, b) => (b.annualEUR || 0) - (a.annualEUR || 0));

  const productAnnualEUR = weightedCostPct != null && totalValue ? Math.round((totalValue * weightedCostPct / 100) * 100) / 100 : null;

  // Platform & transaction: real, separate cash costs - never blended
  // into weightedCostPct (that stays product-only, see this function's
  // own header comment). Only EUR-denominated, currently-in-effect rows
  // count; a % platform fee or a USD one is surfaced honestly as
  // "not included" rather than guessed at (no FX rate available here,
  // and a %-of-what base is genuinely ambiguous for an account-scoped
  // row without more structure than this table has today).
  const latest = latestCostRowsAsOf(costRows, asOfDate);
  const FREQUENCY_PER_YEAR = { Annual: 1, Quarterly: 4, Monthly: 12, Daily: 365, "One-off": 0 };
  const platformRows = latest.filter((c) => !c.nav_embedded && c.unit === "EUR" && FREQUENCY_PER_YEAR[c.frequency]);
  const platformAnnualEUR = platformRows.length
    ? Math.round(platformRows.reduce((s, c) => s + Number(c.value) * FREQUENCY_PER_YEAR[c.frequency], 0) * 100) / 100
    : null;

  const totalAnnualEUR = productAnnualEUR != null || platformAnnualEUR != null
    ? Math.round(((productAnnualEUR || 0) + (platformAnnualEUR || 0)) * 100) / 100
    : null;

  return {
    weightedCostPct, coveragePct,
    productAnnualEUR, platformAnnualEUR, totalAnnualEUR,
    monthlyEquivalentEUR: totalAnnualEUR != null ? Math.round((totalAnnualEUR / 12) * 100) / 100 : null,
    byHolding: productByHolding,
    platformItems: platformRows.map((c) => ({ name: c.cost_name, category: c.cost_category, frequency: c.frequency, annualEUR: Math.round(Number(c.value) * FREQUENCY_PER_YEAR[c.frequency] * 100) / 100 })),
  };
}

/** Per-security weight at one real date, from the SAME securityHistories
    shape scopedPerformance()/analytics.js already build - never a
    second position-tracking system. Used only to walk the weighted cost
    rate backwards over real observation dates (computeCostEvolution()
    below); the live "today" weights used everywhere else on this page
    come straight from analytics.js's own holdings[].weight. */
function weightsAsOf(securityHistories, date) {
  const values = {};
  let total = 0;
  for (const [id, hist] of Object.entries(securityHistories)) {
    const v = valueOfSecurityAsOf(hist, date);
    if (v > 0) { values[id] = v; total += v; }
  }
  if (!total) return [];
  return Object.entries(values).map(([id, v]) => ({ id, weight: Math.round((v / total) * 10000) / 100 }));
}

/**
 * "Has your portfolio become cheaper?" - the weighted ongoing cost rate
 * (weightedCostRateAsOf()) re-computed at every REAL valuation
 * observation date, never interpolated between them (same discipline
 * valueSeries/performanceSeries already follow everywhere else in this
 * app). A holding with no known cost rate simply doesn't contribute
 * that day - if NO cost rows exist yet at all, this correctly returns
 * an empty series rather than a fabricated flat line, and the UI shows
 * an honest "not enough cost history yet" state (same convention as
 * every other "Insufficient history" surface in this app). Real,
 * meaningful movement only shows up once holdings with genuinely
 * different cost rates (e.g. BPI Dinâmico's ~0.92% vs. an ETF's
 * ~0.1-0.4%) actually change their relative weight over time - exactly
 * what the BPI Dinâmico -> ETF transition should show, once it's
 * reflected in real weight-over-time data. */
function computeCostEvolution(securityHistories, observationDates, costRows) {
  return observationDates
    .map((date) => {
      const weights = weightsAsOf(securityHistories, date);
      const { weightedCostPct, coveragePct } = weightedCostRateAsOf(weights, costRows, date);
      return { date, value: weightedCostPct, coveragePct, real: true };
    })
    .filter((p) => p.value != null);
}

const COST_FREQUENCY_PER_YEAR = { Annual: 1, Quarterly: 4, Monthly: 12, Daily: 365 };

/**
 * Shared core of computeHistoricalCashCosts()/computeAnnualCostBreakdown()
 * below: walks a (caller-filtered) set of cost rows and resolves each
 * one's real effective PERIOD (a €/year rate applying over a real date
 * range) or, for a 'One-off' row, a single discrete € event - the same
 * "what rate applied, over what real real date range" resolution,
 * factored out once so those two functions (one lump-sums a period for
 * a cumulative running total, the other splits it proportionally across
 * calendar years - genuinely different post-processing, but must never
 * resolve the underlying period two different ways).
 *
 * Each row's period runs from its own `date` until a later row for the
 * same security/account + cost_name supersedes it, or through asOfDate
 * if it never has been - EXCEPT the very first (earliest) row for a
 * given key, whose period is extended backward to that security's own
 * earliest REAL valuation observation (never earlier - a cost can't
 * have applied before the security was even held). Same "one known
 * snapshot is the best available estimate for the security's whole
 * known holding period" principle latestCostRowsAsOf() already applies
 * for the current/evolution rate - without it, a fund held since 2017
 * with its cost only recorded in 2026 would show €0 for nine years then
 * a number appearing out of nowhere, a worse, less honest answer than a
 * clearly-labelled estimate.
 *
 * % rows need a real value to apply the rate to - only security-scoped
 * ones are resolved here (securityHistories, real observations only,
 * via valueOfSecurityAsOf()'s own nearest-prior rule), using the simple
 * average of the period's start/end value rather than a daily integral
 * this app doesn't have the observation density to actually support
 * honestly. USD rows and account-scoped % rows are excluded (no FX rate
 * or "% of what account value" base available here) rather than guessed -
 * callers can inspect `excluded` for what was left out and why, never
 * silently. Not exported - always called through one of the two public
 * functions, which decide WHICH rows (nav_embedded true/false/both) go in.
 */
function costPeriodsFromRows(rows, securityHistories, asOfDate) {
  const byKey = new Map();
  for (const c of rows) {
    const key = `${c.security_id || ""}|${c.account_id || ""}|${c.cost_name}`;
    const list = byKey.get(key) || [];
    list.push(c);
    byKey.set(key, list);
  }
  for (const list of byKey.values()) {
    list.sort((a, b) => a.date.localeCompare(b.date) || (a.created_at || "").localeCompare(b.created_at || ""));
  }

  const periods = []; // {startDate, endDate, annualAmount, label, navEmbedded}
  const oneOffs = []; // {date, amountEUR, label, navEmbedded}
  const excluded = [];
  for (const keyRows of byKey.values()) {
    // Earliest real observation for this key's own security, if any -
    // the backward-extension floor for keyRows[0]'s period only (see
    // this function's own header comment).
    const history = keyRows[0]?.security_id ? securityHistories[keyRows[0].security_id] : null;
    const earliestObservation = history && history.length
      ? history.reduce((min, v) => (min == null || v.date < min ? v.date : min), null)
      : null;

    for (let i = 0; i < keyRows.length; i++) {
      const c = keyRows[i];
      const label = c.securities?.name || c.accounts?.name || c.cost_name;

      if (c.frequency === "One-off") {
        if (c.unit === "EUR") oneOffs.push({ date: c.date, amountEUR: Math.round(Number(c.value) * 100) / 100, label, navEmbedded: !!c.nav_embedded });
        else excluded.push({ costName: c.cost_name, reason: `${c.unit} one-off cost - no reliable EUR amount without a recorded conversion` });
        continue;
      }

      const perYear = COST_FREQUENCY_PER_YEAR[c.frequency];
      const startDate = i === 0 && earliestObservation && earliestObservation < c.date ? earliestObservation : c.date;
      const endDate = i + 1 < keyRows.length ? keyRows[i + 1].date : asOfDate;
      if (!perYear || daysBetweenDates(startDate, endDate) <= 0) continue;

      let annualAmount = null;
      if (c.unit === "EUR") {
        annualAmount = Number(c.value) * perYear;
      } else if (c.unit === "%" && c.security_id && securityHistories[c.security_id]) {
        const startValue = valueOfSecurityAsOf(securityHistories[c.security_id], startDate);
        const endValue = valueOfSecurityAsOf(securityHistories[c.security_id], endDate);
        annualAmount = ((startValue + endValue) / 2) * Number(c.value) / 100;
      } else {
        excluded.push({ costName: c.cost_name, reason: c.unit === "%" ? "% cost with no security value to apply it to (account-scoped % isn't supported yet)" : `${c.unit}-denominated - no FX conversion available` });
        continue;
      }
      periods.push({ startDate, endDate, annualAmount, label, navEmbedded: !!c.nav_embedded });
    }
  }
  return { periods, oneOffs, excluded };
}

/** Real days of [periodStart, periodEnd) that fall within calendar year
    `year` - the day-count weight computeAnnualCostBreakdown() uses to
    split one multi-year period's accumulated cost proportionally across
    the actual years it spans, instead of lump-summing it all into
    whichever year the period happens to end in. */
function daysOverlapInYear(periodStart, periodEnd, year) {
  const yearStart = `${year}-01-01`;
  const yearEnd = `${year + 1}-01-01`;
  const start = periodStart > yearStart ? periodStart : yearStart;
  const end = periodEnd < yearEnd ? periodEnd : yearEnd;
  const days = daysBetweenDates(start, end);
  return days > 0 ? days : 0;
}

/**
 * "What have I actually paid?" - cumulative REAL cash costs only
 * (costs.nav_embedded === false - see this section's own header comment
 * on why a NAV-embedded row is excluded entirely here, not just
 * de-weighted - the exact rows computeAnnualCostBreakdown() below DOES
 * include, kept in a clearly separate column). Built from
 * costPeriodsFromRows() - see that function's own header comment for
 * the effective-period/backward-extension rules every period here
 * follows. Each period is lump-summed at its own end date for this
 * running total - correct for a cumulative figure (the total by
 * asOfDate is the same regardless of how smoothly it's spread out), but
 * NOT what a per-year breakdown needs - see computeAnnualCostBreakdown()
 * below for why that one splits proportionally by day instead.
 *
 * Returns totalEUR: null (not €0) when there's genuinely no cash-cost
 * data yet - the current real state of this app's `costs` table, until
 * an actual brokerage commission/account fee gets recorded.
 */
function computeHistoricalCashCosts(costRows, securityHistories, asOfDate) {
  const cashRows = costRows.filter((c) => !c.nav_embedded);
  if (!cashRows.length) return { totalEUR: null, byHolding: [], series: [], excluded: [] };

  const { periods, oneOffs, excluded } = costPeriodsFromRows(cashRows, securityHistories, asOfDate);
  const events = [
    ...oneOffs,
    ...periods.map((p) => ({
      date: p.endDate,
      amountEUR: Math.round(p.annualAmount * (daysBetweenDates(p.startDate, p.endDate) / 365) * 100) / 100,
      label: p.label,
    })),
  ];
  if (!events.length) return { totalEUR: null, byHolding: [], series: [], excluded };

  events.sort((a, b) => a.date.localeCompare(b.date));
  let running = 0;
  const series = events.map((e) => {
    running = Math.round((running + e.amountEUR) * 100) / 100;
    return { date: e.date, value: running, real: true };
  });

  const byHoldingMap = new Map();
  for (const e of events) byHoldingMap.set(e.label, Math.round(((byHoldingMap.get(e.label) || 0) + e.amountEUR) * 100) / 100);
  const byHolding = [...byHoldingMap.entries()].map(([name, eur]) => ({ name, eur })).sort((a, b) => b.eur - a.eur);

  return { totalEUR: running, byHolding, series, excluded };
}

/**
 * "How much has this portfolio cost me, per year, since I started?" -
 * unlike computeHistoricalCashCosts() above (real cash only), this
 * deliberately includes BOTH kinds of cost, kept in separate columns
 * per year rather than blended into one number: embeddedEUR (NAV-
 * embedded - a fund's own TER/depositary fee, an ESTIMATE of what that
 * fee cost given the real value it applied to that year, never verified
 * cash out of the account) and cashEUR (nav_embedded = false - real,
 * separate money that actually left the account, same rows
 * computeHistoricalCashCosts() sums). totalEUR is their sum - this
 * function itself doesn't render anything, so labelling embeddedEUR as
 * an estimate (never as "paid") happens in costs.js.
 *
 * A multi-year period (the normal case - most cost rows are recorded
 * once and apply for years) is split PROPORTIONALLY across every
 * calendar year it actually spans, weighted by real day-overlap
 * (daysOverlapInYear() above) - not lump-summed into whichever year it
 * happens to end in, which is what computeHistoricalCashCosts()'s own
 * cumulative-total shortcut does (fine for a running total, wrong for
 * "how much per year"). Years are every real calendar year spanned by
 * the earliest known cost period/event through asOfDate's own year -
 * never padded with invented years before any cost was ever known.
 */
function computeAnnualCostBreakdown(costRows, securityHistories, asOfDate) {
  const { periods, oneOffs } = costPeriodsFromRows(costRows, securityHistories, asOfDate);
  if (!periods.length && !oneOffs.length) return [];

  const firstYear = Math.min(
    ...periods.map((p) => Number(p.startDate.slice(0, 4))),
    ...oneOffs.map((e) => Number(e.date.slice(0, 4))),
  );
  const lastYear = Number(asOfDate.slice(0, 4));
  const byYear = new Map();
  for (let y = firstYear; y <= lastYear; y++) byYear.set(y, { year: y, embeddedEUR: 0, cashEUR: 0 });

  for (const p of periods) {
    const startYear = Number(p.startDate.slice(0, 4));
    const endYear = Number(p.endDate.slice(0, 4));
    for (let y = startYear; y <= endYear; y++) {
      const bucket = byYear.get(y);
      if (!bucket) continue; // defensive - every spanned year is already seeded above
      const days = daysOverlapInYear(p.startDate, p.endDate, y);
      if (days <= 0) continue;
      const amount = p.annualAmount * (days / 365);
      if (p.navEmbedded) bucket.embeddedEUR = Math.round((bucket.embeddedEUR + amount) * 100) / 100;
      else bucket.cashEUR = Math.round((bucket.cashEUR + amount) * 100) / 100;
    }
  }
  for (const e of oneOffs) {
    const bucket = byYear.get(Number(e.date.slice(0, 4)));
    if (!bucket) continue;
    if (e.navEmbedded) bucket.embeddedEUR = Math.round((bucket.embeddedEUR + e.amountEUR) * 100) / 100;
    else bucket.cashEUR = Math.round((bucket.cashEUR + e.amountEUR) * 100) / 100;
  }

  return [...byYear.values()].map((b) => ({ ...b, totalEUR: Math.round((b.embeddedEUR + b.cashEUR) * 100) / 100 }));
}

/**
 * The 9-dimension Product Score - ported verbatim from the old
 * Portfol.io engine's productScores() (weights and thresholds
 * unchanged, not reinvented), per docs/legacy-feature-inventory.md's
 * "Product scoring (9-dimension)" row. Each dimension answers one
 * honest question about the product (cost, tax efficiency,
 * diversification, liquidity, transparency, scale, risk-adjusted
 * efficiency, risk, return) on a 0-100 scale; overall is their weighted
 * average, weights matching the original exactly (cost/return matter
 * most at 1.3x, scale matters least at 0.6x). A scoring model, not a
 * verdict - a low score on one dimension means "know this about it",
 * not "don't buy this" - Product Detail shows all nine, not just the
 * overall number.
 */
function clampScore(v) { return Math.max(0, Math.min(100, v)); }

/**
 * A dimension is null (not defaulted to 0) when its underlying field
 * genuinely isn't known - added after BPI Dinâmico surfaced a real bug:
 * the original ported formula defaulted a missing Sharpe/volatility/
 * return to 0, which silently turned "we don't know" into "the worst
 * possible score" for Efficiency/Return, and turned missing volatility
 * into a *perfect* 100 for Risk (0 volatility reads as "safest
 * possible" - backwards for "unknown"). tax/transparency keep the
 * original engine's own neutral-default behaviour (missing -> a middle
 * 50, not top or bottom) since that default was already deliberate
 * there, not a bug.
 */
function productScore(p) {
  const costs = p.ter_pct == null ? null : clampScore(100 - (p.ter_pct / 2.8) * 100);
  const tax = clampScore((p.tax_efficiency_score || 5) * 10);
  const div = p.holdings_count == null ? null : clampScore((Math.min(p.holdings_count, 1500) / 1500) * 55 + (1 - (p.concentration_top10 ?? 0.4)) * 45);
  const aum = p.aum_eur_millions;
  const liq = aum == null ? null : clampScore(aum >= 10000 ? 100 : aum >= 100 ? 70 : aum >= 30 ? 52 : 38);
  const transp = clampScore((p.transparency_score || 5) * 10);
  const scale = aum == null ? null : clampScore(aum >= 50000 ? 100 : aum >= 1000 ? 78 : aum >= 100 ? 55 : aum >= 30 ? 42 : 30);
  const effic = p.sharpe_ratio == null ? null : clampScore((p.sharpe_ratio / 0.7) * 100);
  const risk = (p.volatility_pct == null && p.max_drawdown_pct == null) ? null : clampScore(
    100 - (Math.max(0, (p.volatility_pct || 0) - 9) / (16 - 9)) * 45 - (Math.max(0, Math.abs(p.max_drawdown_pct || 0) - 20) / (45 - 20)) * 45
  );
  const returnInput = p.return_5y_pct ?? p.return_3y_pct ?? p.assumed_gross_return_pct;
  const ret = returnInput == null ? null : clampScore((returnInput / 14) * 100);

  const weights = { costs: 1.3, tax: 1.0, div: 1.1, liq: 0.7, transp: 0.8, scale: 0.6, effic: 1.2, risk: 1.0, ret: 1.3 };
  const dims = { costs, tax, div, liq, transp, scale, effic, risk, ret };
  const available = Object.entries(dims).filter(([, v]) => v != null);
  const overall = available.length
    ? Math.round(available.reduce((s, [k, v]) => s + v * weights[k], 0) / available.reduce((s, [k]) => s + weights[k], 0))
    : null;

  const round = (v) => (v == null ? null : Math.round(v));
  return {
    costs: round(costs), tax: round(tax), div: round(div), liq: round(liq),
    transp: round(transp), scale: round(scale), effic: round(effic), risk: round(risk),
    ret: round(ret), overall, dimensionsAvailable: available.length, dimensionsTotal: 9,
  };
}

/**
 * The single seam every performance calculation asks "what was security
 * X worth on date Y?" through - added when the old single-driver TWR
 * (js/analytics.js's twrDriver) was confirmed invalid the moment more
 * than one holding had real interim valuation history. `history` is
 * that security's own valuations array (any order, `{date, value_eur}`
 * shape) - never interpolated, never a future observation:
 *
 * - Nearest-PRIOR real observation only (inclusive of `date` itself,
 *   unless `exclusive` is set - see chainLinkedPortfolioReturn() below
 *   for why both variants exist: a cash-flow date needs both "value
 *   right before this flow" and "value right after it").
 * - A security with no observation on/before `date` contributes 0 - it
 *   simply wasn't part of the portfolio yet, not an error, not a guess.
 *
 * Deliberately source-agnostic: this reads `value_eur` from whatever
 * array it's handed, so once `daily_prices` resumes, a caller can build
 * that same `{date, value_eur}` shape from price × units-held and pass
 * it straight in - the lookup and the chain-linking below never need to
 * know which source answered "what was it worth". BPI Dinâmico (no
 * market price, ever) keeps using manual valuations indefinitely; nothing
 * about that requires special-casing here.
 *
 * Returns *position* value, not the security's own market price - see
 * docs/implementation-roadmap.md's Performance & Analytics Architecture
 * section for why those aren't the same question, and why they
 * currently happen to produce the same number for every holding here
 * (single-lot positions only, so far).
 */
function valueOfSecurityAsOf(history, date, { exclusive = false } = {}) {
  let best = null;
  for (const v of history) {
    const qualifies = exclusive ? v.date < date : v.date <= date;
    if (!qualifies) continue;
    // Tie-break by created_at when two rows share the max qualifying
    // date - matching the same rule applied in analytics.js when it
    // builds each security's history. Without this, whichever row
    // happened to be encountered first in iteration order would win,
    // which is not guaranteed to be the most recently recorded one.
    if (best === null || v.date > best.date || (v.date === best.date && (v.created_at || "") > (best.created_at || ""))) {
      best = v;
    }
  }
  return best ? best.value_eur : 0;
}

/**
 * Rebases a value series to the first point = 100, preserving the
 * curve's shape while discarding the absolute scale. Originally a
 * shell.js chart-scale helper for Showcase mode; promoted here because
 * the Performance & Benchmark Engine needs the exact same rebase-to-100
 * logic for BOTH the portfolio's own series and a benchmark's series -
 * one normalization function, not two that could quietly drift apart.
 * Carries `real` through the rebase so the observed-vs-derived
 * distinction survives normalization, not just a rescaled line with the
 * honesty flag silently dropped.
 *
 * SEGMENT-AWARE (0028_benchmark_proxy_automation.sql): a benchmark's
 * history can switch instrument partway through - e.g. S&P 500's frozen
 * real SPX index-level segment (2017-2026) followed by a live SPY ETF-
 * price segment, at completely different absolute scales (SPX ~6,000,
 * SPY ~600 - a pure ETF-share-price artifact, unrelated to performance).
 * Naively rebasing the whole series to its first point would divide a
 * SPY price by an SPX base at the seam and draw a fake ~90% "crash" -
 * exactly the bug 0018 fixed once already for the historical import: it
 * is never acceptable to compare or divide two points from different
 * instruments. Every point here carries `instrumentType`/`symbol` when
 * it has one (benchmark series do; the portfolio's own series never
 * does, so it behaves exactly as before - a single unbroken segment).
 * Wherever that identity changes between consecutive points, this
 * treats it as a chain-link boundary, not a division: the new segment
 * gets its own internal base (its own first point), and its computed
 * index continues from wherever the previous segment's index left off
 * - the same "multiply relative growth factors, never divide raw values
 * across a boundary" principle chainLinkedReturn() already applies to
 * portfolio sub-periods, applied here to a value series instead of a
 * set of discrete returns.
 */
function indexValueSeries(series) {
  if (!series.length) return [];
  const segmentKey = (p) => p.instrumentType || p.symbol || null;
  let base = series[0].value || 1;
  let carry = 100;
  let prevKey = segmentKey(series[0]);
  const out = [];
  for (const p of series) {
    const key = segmentKey(p);
    if (key !== prevKey) {
      carry = out.length ? out[out.length - 1].value : 100;
      base = p.value || 1;
      prevKey = key;
    }
    out.push({ date: p.date, value: (p.value / base) * carry, real: p.real });
  }
  return out;
}

/**
 * Clips two {date, value, ...}[] series (e.g. portfolio value series and
 * a benchmark's close series) to their overlapping real date range - the
 * plan doc's edge case (section I / #17 of the original spec): never
 * fabricate portfolio history before the portfolio existed, never
 * fabricate benchmark history before the benchmark's own real data
 * starts. If either series is empty, or the two don't actually overlap
 * at all (e.g. a security bought after the current benchmark coverage
 * window), returns { seriesA: [], seriesB: [], overlapStart: null,
 * overlapEnd: null } rather than guessing - callers show "Insufficient
 * history" for that, never a fabricated 0%.
 *
 * Shared by every "compare two series" UI (Overview, Performance page) -
 * one clipping rule, not one per page that could quietly disagree about
 * where a comparison is allowed to start.
 */
function clipToCommonWindow(seriesA, seriesB) {
  const empty = { seriesA: [], seriesB: [], overlapStart: null, overlapEnd: null };
  if (!seriesA.length || !seriesB.length) return empty;

  const startA = seriesA[0].date, endA = seriesA[seriesA.length - 1].date;
  const startB = seriesB[0].date, endB = seriesB[seriesB.length - 1].date;
  const overlapStart = startA > startB ? startA : startB;
  const overlapEnd = endA < endB ? endA : endB;
  if (overlapStart > overlapEnd) return empty;

  const clippedA = seriesA.filter((p) => p.date >= overlapStart && p.date <= overlapEnd);
  const clippedB = seriesB.filter((p) => p.date >= overlapStart && p.date <= overlapEnd);
  if (clippedA.length < 2 || clippedB.length < 2) return empty;

  return { seriesA: clippedA, seriesB: clippedB, overlapStart, overlapEnd };
}

/**
 * N-series generalization of clipToCommonWindow() + indexValueSeries(),
 * for the Portfolio vs. S&P 500 vs. Nasdaq-100 comparison chart (any
 * subset may be selected/deselected - Overview and Performance page's
 * checkbox toggles both call this with whichever series are currently
 * ticked). Finds the ONE overlapping window across every series passed
 * in, clips all of them to it, then rebases each independently to 100
 * at that shared start - "if everything started at 100" is only a fair
 * question once every line actually starts on the same real date.
 *
 * items: [{key, label, color, points: [{date, value, real?}]}]
 * Returns [] if fewer than 2 real observations end up in the shared
 * window (including the single-series case, which still needs >=2
 * points to normalize meaningfully) - callers show "Insufficient
 * history" for that, never a fabricated flat line.
 */
function buildComparisonSeries(items) {
  const withData = items.filter((s) => s.points && s.points.length);
  if (!withData.length) return [];

  let overlapStart = null, overlapEnd = null;
  for (const s of withData) {
    const start = s.points[0].date, end = s.points[s.points.length - 1].date;
    overlapStart = overlapStart === null || start > overlapStart ? start : overlapStart;
    overlapEnd = overlapEnd === null || end < overlapEnd ? end : overlapEnd;
  }
  if (overlapStart > overlapEnd) return [];

  const clipped = withData.map((s) => ({
    ...s, points: s.points.filter((p) => p.date >= overlapStart && p.date <= overlapEnd),
  }));
  if (clipped.some((s) => s.points.length < 2)) return [];

  return clipped.map((s) => ({ ...s, points: indexValueSeries(s.points) }));
}

/**
 * Downsamples a real, date-ascending {date, value, ...}[] series to one
 * point per calendar month - the LAST real observation on/before each
 * month, never an interpolated or fabricated one. Exists so the
 * Overview's comparison chart shows the portfolio's own series at the
 * same monthly cadence as the benchmarks (which only ever have monthly
 * observations - see 0019_import_sp500_nasdaq100_historical.sql) once
 * portfolio valuations move from ad-hoc/daily manual entries to a
 * weekly cadence - a dense weekly line next to 12-points-a-year
 * benchmark lines would read as far more precise than either actually
 * is. Idempotent on an already-monthly series (each month has exactly
 * one point, so nothing changes) - safe to apply unconditionally to
 * every series fed into a comparison, benchmark or not.
 *
 * Only used by app.js's Overview chart - the Performance page's own
 * comparison chart is untouched, still shows each series at its real,
 * full density.
 */
function monthlyResample(points) {
  const byMonth = new Map();
  for (const p of points) byMonth.set(p.date.slice(0, 7), p);
  return [...byMonth.values()];
}

/**
 * Portfolio-level chain-linked Time-Weighted Return - replaces the old
 * "longest-history holding drives the whole portfolio" simplification.
 * Never computes each security's own TWR and blends them; total
 * portfolio value at each checkpoint (the sum of valueOfSecurityAsOf()
 * across every holding) already embeds each holding's historical
 * weight, so there's no separate weight-reconstruction step.
 *
 * `cashFlowDates` = every date an EXTERNAL cash flow happened (money
 * entering/leaving the portfolio as a whole - today that means every
 * `buy`/`sell`/`deposit`/`withdrawal` transaction date, deduplicated).
 * KNOWN, DOCUMENTED LIMITATION: the schema has no flag distinguishing
 * "funded by new money" from "funded by selling something else first" -
 * every buy/sell is treated as external. Correct for the real data
 * today (zero sells on record), not correct in general once a rebalance
 * happens - flagging here rather than pretending the schema is more
 * sophisticated than it is.
 *
 * `asOfDate` is a plain read-point (today / latest known data), not
 * itself treated as a cash-flow boundary unless it genuinely coincides
 * with one.
 *
 * The inclusive/exclusive distinction at each boundary is what keeps a
 * new deposit from inflating the period that just ended: the period
 * ENDING at a cash-flow date reads that date EXCLUSIVE (value right
 * before the flow landed); the period STARTING there reads it INCLUSIVE
 * (value right after). Getting this backwards is the classic TWR bug -
 * see the Node-verified cross-checks in this feature's implementation
 * notes for why this specific ordering was chosen and confirmed correct
 * against a BPI-only reference calculation.
 */
function chainLinkedPortfolioReturn(securityHistories, cashFlowDates, asOfDate) {
  const allDates = [...new Set(cashFlowDates)].sort();
  if (!allDates.length) return { subPeriods: [], totalReturnPct: null };
  if (allDates[allDates.length - 1] !== asOfDate) allDates.push(asOfDate);

  const totalAt = (date, exclusive) =>
    Object.values(securityHistories).reduce((sum, h) => sum + valueOfSecurityAsOf(h, date, { exclusive }), 0);

  const subPeriods = [];
  for (let i = 0; i < allDates.length - 1; i++) {
    const startDate = allDates[i];
    const endDate = allDates[i + 1];
    const isEndACashFlow = endDate !== asOfDate;
    const startValue = totalAt(startDate, false);
    const endValue = totalAt(endDate, isEndACashFlow);
    const returnPct = startValue > 0 ? ((endValue / startValue) - 1) * 100 : null;
    subPeriods.push({ startDate, endDate, startValue, endValue, returnPct });
  }

  const totalReturnPct = subPeriods.length
    ? (subPeriods.reduce((prod, p) => prod * (p.returnPct == null ? 1 : 1 + p.returnPct / 100), 1) - 1) * 100
    : null;

  return { subPeriods, totalReturnPct: subPeriods.length ? Math.round(totalReturnPct * 100) / 100 : null };
}

/**
 * Calendar-year TWR breakdown - reuses chainLinkedPortfolioReturn()
 * per year rather than a second calculation method, per the "don't
 * rebuild analytics.js every time we add a metric" goal. Splitting the
 * since-inception chain at Dec-31/Jan-1 boundaries never changes the
 * total (Node-verified: product of every year's return here equals
 * chainLinkedPortfolioReturn()'s own since-inception total, because a
 * calendar-year edge is a plain read-point, not a cash flow).
 * `inceptionDate` = the earliest cash-flow date (portfolio's real
 * start), so the first "year" is a partial year from inception, and the
 * last is a partial year through `asOfDate`.
 */
function annualReturns(securityHistories, cashFlowDates, asOfDate, inceptionDate) {
  const startYear = Number(inceptionDate.slice(0, 4));
  const endYear = Number(asOfDate.slice(0, 4));
  const years = {};
  for (let y = startYear; y <= endYear; y++) {
    const rangeStart = y === startYear ? inceptionDate : `${y}-01-01`;
    const rangeEnd = y === endYear ? asOfDate : `${y}-12-31`;
    const flowsInRange = cashFlowDates.filter((d) => d > rangeStart && d <= rangeEnd);
    const checkpoints = [rangeStart, ...flowsInRange];
    const yearResult = chainLinkedPortfolioReturn(securityHistories, checkpoints, rangeEnd);
    // Was anything actually OBSERVED within this year (strictly after
    // rangeStart, on/before rangeEnd), for any holding? If not, a 0%
    // result here is an artifact of nearest-prior carrying the same
    // pre-year value all the way through a real data gap - not a claim
    // the portfolio genuinely didn't move that year. Distinguishing this
    // from a genuine 0% return is why this flag exists at all.
    const hasObservationInYear = Object.values(securityHistories).some((h) =>
      h.some((v) => v.date > rangeStart && v.date <= rangeEnd)
    );
    years[y] = { rangeStart, rangeEnd, returnPct: yearResult.totalReturnPct, hasObservationInYear };
  }
  return years;
}

/* ============================================================
   Cash-flow-neutral performance engine (Performance & Benchmark Engine
   plan, section C) - EXTENDS the chain-linking above, doesn't replace
   it. chainLinkedPortfolioReturn() is left untouched deliberately: it
   was traced against a real edge case (a cash flow landing on a date
   with NO valuation observation at all) and found to misattribute the
   cash flow as return in that case - not a hypothetical, the plan
   doc's own worked example reproduces it (+52.9% instead of the true
   +5.28%). Rather than silently rewrite a working, tested function
   (mock/live/public paths all depend on its exact behaviour today),
   the fix lives in a new set of functions; callers migrate to them
   explicitly (Phase 3 of the plan) rather than inheriting a behaviour
   change through a same-named wrapper.
   ============================================================ */

/**
 * Modified Dietz return for one interval that may contain external cash
 * flows - the standard method for isolating investment return from cash
 * flows when you don't have a valuation observation exactly at the flow
 * date (the normal case: Vera records valuations on her own schedule,
 * not the day money moves). Each cash flow is weighted by how much of
 * the interval it was actually present for - a flow on the interval's
 * last day gets weight ~0 (no time to earn anything), a flow on day one
 * gets weight ~1 (present the whole time). Reduces to the plain
 * (endValue/startValue - 1) ratio whenever cashFlows is empty, so this
 * is a strict superset of a simple return, not a competing formula.
 *
 * cashFlows: [{date, amount}], positive = money added to this scope,
 * negative = money removed. startDate/endDate: 'YYYY-MM-DD'.
 *
 * Returns null (not 0 or a wild number) when the denominator collapses
 * to <= 0 - e.g. a withdrawal at least as large as the starting value -
 * the standard Modified Dietz failure mode, never disguised as a real
 * return percentage.
 */
function modifiedDietzReturn(startValue, endValue, cashFlows, startDate, endDate) {
  const totalDays = daysBetweenDates(startDate, endDate);
  if (totalDays <= 0) return null;
  const netCashFlow = cashFlows.reduce((s, cf) => s + cf.amount, 0);
  const weightedCashFlow = cashFlows.reduce((s, cf) => {
    const daysRemaining = daysBetweenDates(cf.date, endDate);
    const weight = Math.max(0, Math.min(1, daysRemaining / totalDays));
    return s + cf.amount * weight;
  }, 0);
  const denominator = startValue + weightedCashFlow;
  if (denominator <= 0) return null;
  return ((endValue - startValue - netCashFlow) / denominator) * 100;
}

/**
 * Generalized chain-linked return. Boundaries are REAL VALUATION
 * OBSERVATION DATES ONLY (plus asOfDate as a final read-point) - never
 * a cash-flow date with nothing observed there. This is the key
 * difference from chainLinkedPortfolioReturn() above, and the reason
 * this version handles irregular observations correctly: a cash flow
 * that lands between two observations doesn't fracture the timeline
 * into a boundary with no real value to anchor it - it's simply an
 * input to modifiedDietzReturn() for whichever observation-to-
 * observation interval it happens to fall inside. Every boundary here
 * is a genuine observed value, so there's no exclusive/inclusive
 * before/after trick to get right (unlike the original function) - a
 * cash flow landing exactly on an observation date is still handled
 * correctly because its Modified Dietz weight naturally goes to ~0 or
 * ~1 depending on which end of the interval it lands on.
 *
 * securityHistories: {securityId: [{date, value_eur}]} for every
 *   security in scope (caller filters - see scopedPerformance()).
 * cashFlows: [{date, amount}], signed as in modifiedDietzReturn().
 * observationDates: every date treated as a valuation checkpoint for
 *   this scope (caller builds this from the same securities it passed
 *   in securityHistories).
 * asOfDate: latest read-point: 'today' / latest known data.
 *
 * A cash flow dated before the first observation in scope is silently
 * outside every sub-period (there's no valuation to attribute it
 * against) - consistent with this app's "no fabrication before real
 * data exists" discipline elsewhere.
 */
function chainLinkedReturn(securityHistories, cashFlows, observationDates, asOfDate) {
  const allDates = [...new Set(observationDates)].sort();
  if (allDates.length && allDates[allDates.length - 1] !== asOfDate) allDates.push(asOfDate);
  if (!allDates.length) return { subPeriods: [], totalReturnPct: null };

  const observationSet = new Set(observationDates);
  const totalAt = (date) =>
    Object.values(securityHistories).reduce((sum, h) => sum + valueOfSecurityAsOf(h, date), 0);

  const subPeriods = [];
  for (let i = 0; i < allDates.length - 1; i++) {
    const startDate = allDates[i];
    const endDate = allDates[i + 1];
    const startValue = totalAt(startDate);
    const endValue = totalAt(endDate);
    const flowsInPeriod = cashFlows.filter((cf) => cf.date > startDate && cf.date <= endDate);
    const returnPct = startValue > 0
      ? modifiedDietzReturn(startValue, endValue, flowsInPeriod, startDate, endDate)
      : null;
    subPeriods.push({
      startDate, endDate, startValue, endValue, cashFlows: flowsInPeriod, returnPct,
      endIsObservation: observationSet.has(endDate),
    });
  }

  const totalReturnPct = subPeriods.length
    ? (subPeriods.reduce((prod, p) => prod * (p.returnPct == null ? 1 : 1 + p.returnPct / 100), 1) - 1) * 100
    : null;

  return { subPeriods, totalReturnPct: subPeriods.length ? Math.round(totalReturnPct * 100) / 100 : null };
}

/**
 * Smoothed DAILY index series for charting only - never a stored fact,
 * never a claim about what a valuation "really" was on an unobserved
 * day. Spreads each sub-period's already-real compounded return evenly
 * across its elapsed calendar days (geometric daily-equivalent rate) so
 * a chart can draw a smooth line between real observations instead of a
 * step function. Every day is flagged `real` - true only on genuine
 * observation dates (charts.js already renders real:false stretches as
 * a dashed segment, same convention the mock data uses today). This is
 * the plan doc's "Derived normalized performance observation" - always
 * kept distinguishable from an actual "Observed valuation".
 */
function deriveNormalizedDailySeries(subPeriods, { base = 100 } = {}) {
  if (!subPeriods.length) return [];
  const series = [{ date: subPeriods[0].startDate, value: base, real: true }];
  let level = base;
  for (const period of subPeriods) {
    const days = daysBetweenDates(period.startDate, period.endDate);
    if (days <= 0) continue;
    const periodReturn = period.returnPct == null ? 0 : period.returnPct / 100;
    const dailyRate = Math.pow(1 + periodReturn, 1 / days) - 1;
    for (let d = 1; d <= days; d++) {
      level = level * (1 + dailyRate);
      const isLastDay = d === days;
      series.push({
        date: shiftDateBy(period.startDate, d),
        value: Math.round(level * 10000) / 10000,
        real: isLastDay ? !!period.endIsObservation : false,
      });
    }
  }
  return series;
}

// Default external-cash-flow types, used at every hierarchy level for
// now: deposit/withdrawal/buy/sell all count as money crossing the
// scope's boundary. This intentionally matches TODAY's existing
// portfolio-level behaviour (analytics.js's own cashFlowDates
// construction) rather than the plan doc's proposed refinement
// (portfolio scope = deposit/withdrawal only, since buy/sell are
// internal moves within the same portfolio). That refinement is a real
// behaviour CHANGE to the headline number, not just a bugfix, and the
// plan doc is explicit it needs validating against real historical BPI
// data first (section C's "open implementation-time question") - not
// done yet. Ships the validated bugfix (Modified Dietz + observation-
// date boundaries) now; callers can override externalTypes once that
// validation happens, without any other change to this function.
const DEFAULT_EXTERNAL_CASH_FLOW_TYPES = ["deposit", "withdrawal", "buy", "sell"];

// The deferred refinement this file's own comment above anticipated:
// at PORTFOLIO scope, a buy/sell is money moving from cash into a
// security WITHIN the same portfolio, never money crossing the
// portfolio's own boundary - only deposit/withdrawal do that. Account-
// and security-scope calls deliberately keep the default (a buy IS a
// cash flow crossing INTO that one account/security, even when the
// money came from elsewhere in the same portfolio - see analytics.js's
// own accountPerformance/holdings comments). Validated against Vera's
// own real data and confirmed - not a guess.
const PORTFOLIO_EXTERNAL_CASH_FLOW_TYPES = ["deposit", "withdrawal"];

/** Minimum real elapsed days before an ACCOUNT-level return is shown as
 * a number rather than "Insufficient history" - added after Trading
 * 212's real data surfaced the case: 5 observations over 11 days
 * produced a technically-real but low-confidence "+1.56%" (verified
 * correct, not a calculation bug - just too little time elapsed to mean
 * much). Not applied to portfolio or security scope by default (nobody
 * asked for that yet, and a security's very first return - however
 * short-window - is still meaningful the way an 11-day-old account's
 * blended return isn't) - callers opt in via scopedPerformance()'s
 * minDays parameter. 30 days, not a security-analytics-style 180/350
 * (SECURITY_ANALYTICS_THRESHOLDS below) - this gates a plain cumulative
 * return from looking overconfident, not an annualised figure from
 * amplifying noise, so the bar is deliberately lower. */
const MIN_DAYS_FOR_ACCOUNT_RETURN = 30;

/**
 * Single entry point for cash-flow-neutral performance at any of the
 * three hierarchy levels this app's Performance & Benchmark Engine plan
 * defines - portfolio / account / security. What changes per level is
 * entirely the caller's job: which securities are in scope
 * (securityHistories) and which transactions are relevant
 * (transactions, pre-filtered by account_id/security_id as needed) -
 * this function itself has no level-specific branching, so there's
 * nothing here to keep in sync as new scopes get added later.
 *
 * securityHistories: {securityId: [{date, value_eur}]} - already
 *   filtered to the securities in scope by the caller.
 * transactions: transaction rows relevant to this scope.
 * asOfDate: latest date to compute through.
 * externalTypes: which transaction TYPES count as external cash flow
 *   for this scope - see DEFAULT_EXTERNAL_CASH_FLOW_TYPES above for why
 *   the default is what it is today.
 * minDays: optional - if the real elapsed history (asOfDate minus the
 *   first real observation) is shorter than this, returns unavailable
 *   with insufficientReason set, instead of a low-confidence percentage.
 *   Opt-in, no default gate - see MIN_DAYS_FOR_ACCOUNT_RETURN above.
 *
 * Returns totalReturnPct/totalReturnAvailable (never a fabricated 0%
 * when there's insufficient data - see this app's *Available flag
 * convention), the raw subPeriods, a dailySeries for charting, and the
 * data-quality facts (firstDate/lastDate/observationCount/hadCashFlows)
 * every performance figure in this plan is required to expose.
 */
function scopedPerformance({ level, securityHistories, transactions, asOfDate, externalTypes = DEFAULT_EXTERNAL_CASH_FLOW_TYPES, minDays = null }) {
  const cashFlows = transactions
    .filter((t) => externalTypes.includes(t.type))
    .map((t) => ({
      date: t.date,
      amount: (t.type === "deposit" || t.type === "buy") ? Number(t.amount || 0) : -Number(t.amount || 0),
    }));

  const observationDates = [...new Set(
    Object.values(securityHistories).flatMap((h) => h.map((v) => v.date))
  )].sort();

  if (!observationDates.length) {
    return {
      totalReturnPct: null, totalReturnAvailable: false, insufficientReason: "no-observations", subPeriods: [], dailySeries: [],
      firstDate: cashFlows[0]?.date || null, lastDate: asOfDate,
      observationCount: 0, hadCashFlows: cashFlows.length > 0,
    };
  }

  if (minDays != null && daysBetweenDates(observationDates[0], asOfDate) < minDays) {
    return {
      totalReturnPct: null, totalReturnAvailable: false, insufficientReason: "too-recent", subPeriods: [], dailySeries: [],
      firstDate: observationDates[0], lastDate: asOfDate,
      observationCount: observationDates.length, hadCashFlows: cashFlows.length > 0,
    };
  }

  const result = chainLinkedReturn(securityHistories, cashFlows, observationDates, asOfDate);

  return {
    totalReturnPct: result.totalReturnPct,
    totalReturnAvailable: result.totalReturnPct != null,
    insufficientReason: result.totalReturnPct != null ? null : "no-subperiods",
    subPeriods: result.subPeriods,
    dailySeries: deriveNormalizedDailySeries(result.subPeriods),
    firstDate: observationDates[0],
    lastDate: asOfDate,
    observationCount: observationDates.length,
    hadCashFlows: cashFlows.length > 0,
  };
}

/**
 * Calendar-year breakdown for scopedPerformance() - mirrors
 * annualReturns()'s relationship to chainLinkedPortfolioReturn() above
 * (same rangeStart-as-synthetic-anchor technique, reused rather than a
 * second calculation method), but built on the new chainLinkedReturn()
 * engine so the yearly figures stay consistent with the new headline
 * total: chaining every year's returnPct together reproduces
 * scopedPerformance()'s own totalReturnPct exactly, because a calendar-
 * year edge is a plain read-point (never a cash flow, never a second
 * observation invented at that date) - same reasoning annualReturns()'s
 * own comment gives, now verified for this engine too (see
 * scratchpad/validate_engine.js).
 */
function scopedAnnualReturns({ securityHistories, transactions, asOfDate, inceptionDate, externalTypes = DEFAULT_EXTERNAL_CASH_FLOW_TYPES }) {
  const cashFlows = transactions
    .filter((t) => externalTypes.includes(t.type))
    .map((t) => ({
      date: t.date,
      amount: (t.type === "deposit" || t.type === "buy") ? Number(t.amount || 0) : -Number(t.amount || 0),
    }));
  const allObservationDates = [...new Set(
    Object.values(securityHistories).flatMap((h) => h.map((v) => v.date))
  )].sort();

  const startYear = Number(inceptionDate.slice(0, 4));
  const endYear = Number(asOfDate.slice(0, 4));
  const years = {};
  for (let y = startYear; y <= endYear; y++) {
    const rangeStart = y === startYear ? inceptionDate : `${y}-01-01`;
    const rangeEnd = y === endYear ? asOfDate : `${y}-12-31`;
    const obsInRange = allObservationDates.filter((d) => d > rangeStart && d <= rangeEnd);
    const flowsInRange = cashFlows.filter((cf) => cf.date > rangeStart && cf.date <= rangeEnd);
    const yearResult = chainLinkedReturn(securityHistories, flowsInRange, [rangeStart, ...obsInRange], rangeEnd);
    years[y] = { rangeStart, rangeEnd, returnPct: yearResult.totalReturnPct, hasObservationInYear: obsInRange.length > 0 };
  }
  return years;
}

/* ============================================================
   Security-level market-price analytics (Phase 2 of the market-data
   roadmap - see docs/implementation-roadmap.md). Pure functions only:
   every one of these takes an already-fetched price array (the shape
   js/db.js:getHistoricalPrices() returns - {date, close, adjusted_close,
   source}) and never touches Supabase/EODHD itself. That's the
   architecture boundary this phase was explicitly required to keep:

     daily_prices -> db.js (market-data access) -> HERE (security
     analytics) -> Security UI

   This answers "how did the SECURITY ITSELF perform" (a market price
   moving) - a different question from valueOfSecurityAsOf()/
   chainLinkedPortfolioReturn() above, which answer "what was MY
   POSITION worth" (a portfolio holding's value). They're kept as
   entirely separate functions on purpose, never sharing one calculation
   just because both produce a percentage - conflating "the ETF was up
   10%" with "my position was up 6%" (a real, expected divergence once
   purchase timing/contributions/FX are involved) is exactly the mistake
   this separation exists to prevent.

   Every function here uses `close`, never `adjusted_close`, for price
   return - `adjusted_close` is threaded through unused for now (see
   dailyReturns()) so a distributing (non-Accumulating) security added
   later can get true total-return figures without a data-model change,
   without today's Accumulating-only holdings silently changing meaning.
   ============================================================ */

/** Minimum-history gates as configuration, not magic numbers scattered
    through each function below - change one place to change the whole
    policy. Each is a deliberate judgment call (see the Phase 2
    methodology proposal this was approved against), not a mathematical
    requirement - adjust freely. */
const SECURITY_ANALYTICS_THRESHOLDS = {
  minObservationsForDailyReturn: 2,
  minDaysFor1YReturn: 350,
  minDaysForAnnualisedReturn: 180,
  minObservationsForVolatility: 60,
  minObservationsForDrawdown: 60,
  tradingDaysPerYear: 252,
};

function daysBetweenDates(dateA, dateB) {
  return Math.round((new Date(dateB) - new Date(dateA)) / 86400000);
}

function shiftDateBy(dateStr, days) {
  const d = new Date(dateStr);
  d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Nearest observation ON OR AFTER `date` - the right anchor for "start
    of period" questions (YTD, calendar year, 1Y): a security whose own
    history starts mid-year should anchor to ITS first real observation,
    never a synthesized Jan-1 price. */
function priceOnOrAfter(priceHistory, date) {
  let best = null;
  for (const p of priceHistory) {
    if (p.date < date) continue;
    if (best === null || p.date < best.date) best = p;
  }
  return best;
}

/** Nearest observation ON OR BEFORE `date` - the right anchor for "end
    of period" (never a future price). */
function priceOnOrBefore(priceHistory, date) {
  let best = null;
  for (const p of priceHistory) {
    if (p.date > date) continue;
    if (best === null || p.date > best.date) best = p;
  }
  return best;
}

/** Shared period-return primitive every metric below is built from - one
    formula, not one per metric. Returns null (not 0%) when either anchor
    is missing or the anchors collapse to the same/reversed observation -
    "no qualifying data" must never look like "no growth". */
function priceReturnBetween(priceHistory, rangeStart, rangeEnd) {
  const startObs = priceOnOrAfter(priceHistory, rangeStart);
  const endObs = priceOnOrBefore(priceHistory, rangeEnd);
  if (!startObs || !endObs || startObs.date >= endObs.date) return null;
  return {
    returnPct: Math.round((endObs.close / startObs.close - 1) * 10000) / 100,
    startDate: startObs.date,
    startPrice: startObs.close,
    endDate: endObs.date,
    endPrice: endObs.close,
    daysElapsed: daysBetweenDates(startObs.date, endObs.date),
  };
}

/** Daily price-return series - r_t = close_t/close_{t-1} - 1 between
    CONSECUTIVE available observations only, never gap-filled. Each point
    carries its own daysElapsed so a missed fetch day (e.g. a 3-day gap
    from a cron outage) stays visibly not-1-day rather than silently
    posing as a normal daily return. adjusted_close is carried through
    unused (adjustedReturnPct) - kept, not computed into anything yet,
    so the price-return/adjusted-return distinction survives in the data
    even though today's Accumulating-only holdings make them coincide. */
function dailyReturns(priceHistory) {
  const sorted = [...priceHistory].sort((a, b) => a.date.localeCompare(b.date));
  const returns = [];
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1], curr = sorted[i];
    if (!prev.close || !curr.close) continue;
    const point = {
      date: curr.date,
      returnPct: (curr.close / prev.close - 1) * 100,
      daysElapsed: daysBetweenDates(prev.date, curr.date),
    };
    if (prev.adjusted_close && curr.adjusted_close) {
      point.adjustedReturnPct = (curr.adjusted_close / prev.adjusted_close - 1) * 100;
    }
    returns.push(point);
  }
  return returns;
}

/** Since the security's own first real observation through its latest -
    the one return that's always computable the moment ANY 2 observations
    exist, deliberately never labeled "since inception" (this app already
    uses that term for the PORTFOLIO's own inception, a different date). */
function securitySinceDataAvailableReturn(priceHistory, thresholds = SECURITY_ANALYTICS_THRESHOLDS) {
  if (priceHistory.length < thresholds.minObservationsForDailyReturn) return null;
  const sorted = [...priceHistory].sort((a, b) => a.date.localeCompare(b.date));
  return priceReturnBetween(sorted, sorted[0].date, sorted[sorted.length - 1].date);
}

/** Year-to-date, anchored at the LATEST REAL observation, never today's
    calendar date - a security whose data is a day stale still gets a
    genuine YTD as of what's actually known, not a fabricated "as of
    today" figure. */
function securityYtdReturn(priceHistory, asOfDate) {
  const year = asOfDate.slice(0, 4);
  return priceReturnBetween(priceHistory, `${year}-01-01`, asOfDate);
}

/** Trailing 1-year - only computed once real coverage actually spans
    close to a year (minDaysFor1YReturn), so a security with 4 months of
    history never gets labeled "1Y Return" over a shorter window. */
function securityOneYearReturn(priceHistory, asOfDate, thresholds = SECURITY_ANALYTICS_THRESHOLDS) {
  const sorted = [...priceHistory].sort((a, b) => a.date.localeCompare(b.date));
  if (!sorted.length) return null;
  if (daysBetweenDates(sorted[0].date, asOfDate) < thresholds.minDaysFor1YReturn) return null;
  return priceReturnBetween(sorted, shiftDateBy(asOfDate, -365), asOfDate);
}

/** CAGR over the full available (since-data-available) period - distinct
    from "average annual return" (arithmetic mean of yearly figures, not
    implemented here - needs >=2 FULL calendar years, which no currently
    tracked security has yet). Gated on minDaysForAnnualisedReturn:
    annualising a handful of weeks amplifies noise into a meaningless
    number (a 5% move over 30 days annualises past +900%). */
function securityCAGR(priceHistory, asOfDate, thresholds = SECURITY_ANALYTICS_THRESHOLDS) {
  const period = securitySinceDataAvailableReturn(priceHistory, thresholds);
  if (!period || period.daysElapsed < thresholds.minDaysForAnnualisedReturn) return null;
  const years = period.daysElapsed / 365;
  return {
    ...period,
    cagrPct: Math.round((Math.pow(period.endPrice / period.startPrice, 1 / years) - 1) * 10000) / 100,
  };
}

/** Calendar-year breakdown, same anchor-clipping convention as the
    portfolio-level annualReturns() above (first year clips to the
    security's own first observation, not Jan-1) - reused deliberately,
    not reinvented, so "partial year" means the same thing at both
    levels. isPartialYear/isYTD are explicit flags so the UI can label
    "Partial year - 11 Aug - 31 Dec" / "YTD - 1 Jan - 7 Aug" instead of
    presenting either as an ordinary full calendar year - and
    hasObservationInYear stays false (never a fabricated 0%) for any
    year with no real observation at all. */
function securityAnnualReturns(priceHistory, asOfDate) {
  const sorted = [...priceHistory].sort((a, b) => a.date.localeCompare(b.date));
  if (!sorted.length) return {};
  const startYear = Number(sorted[0].date.slice(0, 4));
  const endYear = Number(asOfDate.slice(0, 4));
  const years = {};
  for (let y = startYear; y <= endYear; y++) {
    const rangeStart = y === startYear ? sorted[0].date : `${y}-01-01`;
    const rangeEnd = y === endYear ? asOfDate : `${y}-12-31`;
    const result = priceReturnBetween(sorted, rangeStart, rangeEnd);
    years[y] = {
      rangeStart,
      rangeEnd,
      returnPct: result ? result.returnPct : null,
      hasObservationInYear: !!result,
      isPartialYear: rangeStart !== `${y}-01-01`,
      isYTD: y === endYear && rangeEnd !== `${y}-12-31`,
    };
  }
  return years;
}

/** Annualised volatility = sample stdev (n-1, we're estimating from a
    sample, not observing the full population) of DAILY returns x
    sqrt(252) - your own stated preference, validated against the
    methodology proposal. Gated on minObservationsForVolatility (60
    trading days, ~3 months) - below that a handful of outlier days
    dominates the estimate. averageDailyReturnPct is folded in here
    (not a separate top-level metric, per your own instruction that it's
    an analytical input, not a headline UI number) since volatility
    already computes the mean as part of the stdev calculation - no
    second pass needed. */
function securityVolatility(priceHistory, thresholds = SECURITY_ANALYTICS_THRESHOLDS) {
  const returns = dailyReturns(priceHistory);
  if (returns.length < thresholds.minObservationsForVolatility) return null;
  const values = returns.map((r) => r.returnPct / 100);
  const mean = values.reduce((s, v) => s + v, 0) / values.length;
  const variance = values.reduce((s, v) => s + (v - mean) ** 2, 0) / (values.length - 1);
  const dailyStdDev = Math.sqrt(variance);
  return {
    annualisedVolatilityPct: Math.round(dailyStdDev * Math.sqrt(thresholds.tradingDaysPerYear) * 10000) / 100,
    averageDailyReturnPct: Math.round(mean * 10000) / 100,
    observationCount: returns.length,
    periodStart: returns[0].date,
    periodEnd: returns[returns.length - 1].date,
  };
}

/** Maximum drawdown over the full AVAILABLE history - close-based (the
    price you could actually have traded at, not a distribution-adjusted
    figure), never a rolling window. periodStart/periodEnd are always
    returned alongside the number specifically so the UI can never
    present this as "all-time" when coverage is really ~1 year - see
    this app's own EODHD free-tier limitation. Gated on the same
    60-observation minimum as volatility (same "too little data is just
    noise" concern). */
function securityMaxDrawdown(priceHistory, thresholds = SECURITY_ANALYTICS_THRESHOLDS) {
  const sorted = [...priceHistory].sort((a, b) => a.date.localeCompare(b.date));
  if (sorted.length < thresholds.minObservationsForDrawdown) return null;
  let peak = sorted[0].close;
  let maxDrawdownPct = 0;
  for (const p of sorted) {
    if (p.close > peak) peak = p.close;
    const drawdownPct = (p.close / peak - 1) * 100;
    if (drawdownPct < maxDrawdownPct) maxDrawdownPct = drawdownPct;
  }
  return {
    maxDrawdownPct: Math.round(maxDrawdownPct * 100) / 100,
    periodStart: sorted[0].date,
    periodEnd: sorted[sorted.length - 1].date,
  };
}

/** The one entry point Security UI should call - bundles every metric
    above plus provenance (source data-quality principle applied at the
    security-market-data level: source/coverage/price field/currency, all
    read straight from the data, never invented). `available: false` is
    the honest, structural answer for anything with no daily_prices rows
    at all (BPI Dinâmico - no data_provider_symbol, so getHistoricalPrices()
    naturally returns []) - the UI's job is to render that as "market-
    price analytics unavailable for this security type", never as empty
    or zeroed cards. Sharpe and "average annual return" are deliberately
    NOT included here - see this project's Phase 2 methodology proposal
    for why (no sourced EUR risk-free rate; fewer than 2 full calendar
    years on record for anything currently tracked). asOfDate is always
    the latest REAL observation in priceHistory, never today's calendar
    date - never an invented "as of". */
function securityMarketAnalytics(security, priceHistory, thresholds = SECURITY_ANALYTICS_THRESHOLDS) {
  if (!priceHistory || !priceHistory.length) {
    return { available: false, reason: "no-market-data" };
  }
  const sorted = [...priceHistory].sort((a, b) => a.date.localeCompare(b.date));
  const asOfDate = sorted[sorted.length - 1].date;
  return {
    available: true,
    provenance: {
      source: sorted[sorted.length - 1].source || null,
      priceFieldUsed: "close",
      currency: security.currency || null,
      firstObservationDate: sorted[0].date,
      lastObservationDate: asOfDate,
      // importedAt: when Portfol.io actually fetched/stored the latest
      // observation (daily_prices.fetched_at) - kept explicitly distinct
      // from lastObservationDate (the market's own as-of date, what the
      // security traded at). For this automated daily_prices pipeline
      // there's no separate "last confirmed" step beyond the fetch
      // itself, so importedAt IS the closest thing to a "last updated"
      // fact here too - not a second, invented timestamp.
      importedAt: sorted[sorted.length - 1].fetched_at || null,
      observationCount: sorted.length,
    },
    sinceDataAvailable: securitySinceDataAvailableReturn(sorted, thresholds),
    ytd: securityYtdReturn(sorted, asOfDate),
    oneYear: securityOneYearReturn(sorted, asOfDate, thresholds),
    cagr: securityCAGR(sorted, asOfDate, thresholds),
    annualReturns: securityAnnualReturns(sorted, asOfDate),
    volatility: securityVolatility(sorted, thresholds),
    maxDrawdown: securityMaxDrawdown(sorted, thresholds),
  };
}

/* ============================================================
   Portfolio/account-level quant risk metrics (Product & Architecture
   Re-Think plan, §12 - Volatility/Max Drawdown/Sharpe/Sortino/Beta/
   Alpha/Correlation). Phase 3's own blocker ("no risk-free rate in the
   data model") is resolved (supabase/migrations/0021, js/db.js:
   getRiskFreeRates()) - this is the calculation layer that consumes it.

   Deliberately built on scopedPerformance()'s REAL subPeriods (the
   actual observation-to-observation Modified Dietz returns), never on
   its dailySeries - that series is a disclosed geometric SMOOTHING of
   each subperiod's real return evenly across calendar days (see
   deriveNormalizedDailySeries()'s own comment), so within any subperiod
   every "daily return" is identical by construction. Measuring
   volatility off day-over-day changes in that smoothed series would
   silently understate real volatility (near-zero variance inside every
   period, all of it concentrated at period boundaries) - a fabricated
   precision this app's own "never disguise sparse data as a denser
   signal" discipline exists to prevent (see valueOfSecurityAsOf()'s and
   securityVolatility()'s own comments for the same principle applied
   elsewhere). §12's own formula - "stdev(periodic returns) x
   sqrt(periods/year)" - is written generically enough to mean exactly
   this: whatever cadence the REAL observations actually came in at,
   never an assumed daily one.

   The one place a smoothed series IS used below is alignedReturnPairs()
   (Beta/Alpha/Correlation), and only because aligning the portfolio to
   a SPARSER external series (the monthly benchmark) has no honest
   alternative - the smoothing there is the same disclosed technique
   already used for the Overview/Performance comparison chart, not a
   new fabrication invented for this feature.
   ============================================================ */

/** Minimum-history gates as configuration, same "one place, not magic
    numbers per function" discipline as SECURITY_ANALYTICS_THRESHOLDS.
    Deliberately much lower bars than that table's own 60-observation
    minimum - portfolio/account valuations are recorded at Vera's own
    irregular cadence (nowhere near daily), so a 60-observation bar would
    simply never light up for any account that exists today. Each is a
    judgment call (mirrors the reasoning MIN_DAYS_FOR_ACCOUNT_RETURN's
    own comment gives), not a mathematical requirement. */
const QUANT_ANALYTICS_THRESHOLDS = {
  minSubPeriodsForVolatility: 6,
  minSubPeriodsForDrawdown: 3,
  minDaysForAnnualisedReturn: 180,
  minAlignedPeriodsForRegression: 12,
};

/** Builds the REAL cumulative index (base 100) from subPeriods' own
    chain of returns - one point per real boundary date, nothing
    interpolated. Because each subperiod's real return is a single
    compounding step (never a synthetic within-period path), its
    peak/trough can only ever occur AT a boundary date - so max drawdown
    computed from this exact-boundary series is mathematically identical
    to computing it from deriveNormalizedDailySeries()'s smoothed daily
    version, without needing that series (or its smoothing) at all. */
function scopedCumulativeIndex(subPeriods, base = 100) {
  if (!subPeriods.length) return [];
  const series = [{ date: subPeriods[0].startDate, value: base }];
  let level = base;
  for (const p of subPeriods) {
    level = level * (1 + (p.returnPct == null ? 0 : p.returnPct / 100));
    series.push({ date: p.endDate, value: level });
  }
  return series;
}

/** Annualised volatility from REAL periodic returns - §12's own formula,
    stdev(periodic returns) x sqrt(periods/year), periods/year derived
    from the ACTUAL average length of the real subperiods rather than an
    assumed daily/monthly cadence (BPI's own observation spacing is
    irregular, not clean months). Sample stdev (n-1) - estimating from a
    sample, not observing a full population, same choice
    securityVolatility() already makes. */
function scopedVolatility(subPeriods, thresholds = QUANT_ANALYTICS_THRESHOLDS) {
  const usable = subPeriods.filter((p) => p.returnPct != null);
  if (usable.length < thresholds.minSubPeriodsForVolatility) return null;

  const returns = usable.map((p) => p.returnPct / 100);
  const mean = returns.reduce((s, v) => s + v, 0) / returns.length;
  const variance = returns.reduce((s, v) => s + (v - mean) ** 2, 0) / (returns.length - 1);
  const stdev = Math.sqrt(variance);

  const meanDays = usable.reduce((s, p) => s + daysBetweenDates(p.startDate, p.endDate), 0) / usable.length;
  if (meanDays <= 0) return null;
  const periodsPerYear = 365 / meanDays;

  return {
    annualisedVolatilityPct: Math.round(stdev * Math.sqrt(periodsPerYear) * 10000) / 100,
    averagePeriodicReturnPct: Math.round(mean * 10000) / 100,
    periodCount: usable.length,
    periodsPerYear: Math.round(periodsPerYear * 100) / 100,
  };
}

/** Max drawdown over the real boundary-date chain - see
    scopedCumulativeIndex()'s own comment for why this needs no smoothed
    series to be exact. Gated on a lower bar than volatility (a
    peak-and-a-trough is meaningful with fewer points than a stdev is). */
function scopedMaxDrawdown(subPeriods, thresholds = QUANT_ANALYTICS_THRESHOLDS) {
  if (subPeriods.length < thresholds.minSubPeriodsForDrawdown) return null;
  const series = scopedCumulativeIndex(subPeriods);
  let peak = series[0].value;
  let maxDrawdownPct = 0;
  for (const p of series) {
    if (p.value > peak) peak = p.value;
    const drawdownPct = (p.value / peak - 1) * 100;
    if (drawdownPct < maxDrawdownPct) maxDrawdownPct = drawdownPct;
  }
  return {
    maxDrawdownPct: Math.round(maxDrawdownPct * 100) / 100,
    periodStart: series[0].date,
    periodEnd: series[series.length - 1].date,
    observationCount: series.length,
  };
}

/** CAGR-style annualisation of a scope's own totalReturnPct - same
    technique securityCAGR() already uses (geometric, not a naive x365/
    days scaling), gated on the same "don't annualise a handful of
    weeks" principle (a 5% move over 30 real days would otherwise
    annualise past +900%, exactly the noise securityCAGR()'s own comment
    warns about). */
function annualizeReturnPct(totalReturnPct, days, thresholds = QUANT_ANALYTICS_THRESHOLDS) {
  if (totalReturnPct == null || days == null || days < thresholds.minDaysForAnnualisedReturn) return null;
  const years = days / 365;
  return Math.round((Math.pow(1 + totalReturnPct / 100, 1 / years) - 1) * 10000) / 100;
}

/** Nearest-prior real risk-free observation on or before `date` - same
    "never a future value, never interpolated" lookup convention as
    getDailyPrice()/valueOfSecurityAsOf(). rate_pct is already an
    ANNUALISED yield by convention (a quoted 3-month Treasury yield), so
    callers subtract it directly from an annualised return with no
    further conversion. */
function riskFreeRateAsOf(riskFreeRates, date) {
  let best = null;
  for (const r of riskFreeRates) {
    if (r.date > date) continue;
    if (best === null || r.date > best.date) best = r;
  }
  return best ? best.rate_pct : null;
}

/** Mean annualised risk-free rate over [from, to] (inclusive), from the
    real observations inside that window; null if there are none. A
    since-inception Sharpe/Alpha measured against TODAY's rate (4.2%) when
    the average over the nine years was far lower understates both. */
function riskFreeRateAverage(riskFreeRates, from, to) {
  const inWindow = riskFreeRates.filter((r) => r.date >= from && r.date <= to && r.rate_pct != null);
  if (!inWindow.length) return null;
  return Math.round((inWindow.reduce((s, r) => s + Number(r.rate_pct), 0) / inWindow.length) * 100) / 100;
}

/** Sharpe = (annualised return - risk-free) / annualised volatility -
    null (never a divide-by-zero or a fabricated ratio) when any input
    is missing or volatility is exactly 0. */
function sharpeRatio(annualizedReturnPct, annualisedVolatilityPct, riskFreeRatePct) {
  if (annualizedReturnPct == null || annualisedVolatilityPct == null || riskFreeRatePct == null) return null;
  if (annualisedVolatilityPct === 0) return null;
  return Math.round(((annualizedReturnPct - riskFreeRatePct) / annualisedVolatilityPct) * 100) / 100;
}

/** Sortino - Sharpe's downside-only variant: same numerator, but the
    denominator is annualised DOWNSIDE deviation (semi-deviation against
    0, i.e. only periods that actually lost money contribute) instead of
    total volatility - a portfolio with large UPSIDE swings and small
    downside ones scores better here than on Sharpe, which is exactly
    the distinction Sortino exists to draw. Reuses the same real
    subPeriods/periods-per-year derivation as scopedVolatility(), not a
    second data path. */
function scopedSortino(subPeriods, annualizedReturnPct, riskFreeRatePct, thresholds = QUANT_ANALYTICS_THRESHOLDS) {
  const usable = subPeriods.filter((p) => p.returnPct != null);
  if (usable.length < thresholds.minSubPeriodsForVolatility || annualizedReturnPct == null || riskFreeRatePct == null) return null;

  const returns = usable.map((p) => p.returnPct / 100);
  const downside = returns.map((r) => Math.min(0, r));
  const semiVariance = downside.reduce((s, v) => s + v * v, 0) / downside.length;
  const downsideDev = Math.sqrt(semiVariance);
  if (downsideDev === 0) return null;

  const meanDays = usable.reduce((s, p) => s + daysBetweenDates(p.startDate, p.endDate), 0) / usable.length;
  if (meanDays <= 0) return null;
  const periodsPerYear = 365 / meanDays;
  const annualisedDownsideDevPct = downsideDev * Math.sqrt(periodsPerYear) * 100;

  return Math.round(((annualizedReturnPct - riskFreeRatePct) / annualisedDownsideDevPct) * 100) / 100;
}

/** Portfolio-vs-benchmark period-over-period return pairs, aligned on
    the BENCHMARK's own real observation dates - the sparser series
    (monthly today, 0018/0019) - never on the portfolio's own dates,
    which don't share any fixed schedule with the benchmark. The
    portfolio's value at each benchmark date is read from `dailySeries`
    (scopedPerformance()'s already-real, disclosed geometric smoothing
    of real subperiod returns - see deriveNormalizedDailySeries()'s own
    comment) - not a new fabrication, just the one honest way to answer
    "what was the portfolio worth on a date a sparser external series
    requires" without inventing new information beyond what the real
    subperiod return already established.

    Pairs are only produced where the benchmark date falls within
    dailySeries's own real-covered range - a benchmark date before the
    portfolio's first observation or after its last never gets one,
    consistent with clipToCommonWindow()'s own "never fabricate outside
    real coverage" rule.

    benchmarkSeries: the {date, value, real, frequency}[] shape
    analytics.js:loadBenchmarkSeries() already produces (one benchmark's
    own `.series`) - deliberately the SAME shape the comparison chart
    already consumes, not db.js's raw {date, index_level} rows, so this
    reuses that one existing fetch instead of a second query for the
    same data. */
function alignedReturnPairs(dailySeries, benchmarkSeries) {
  if (!dailySeries.length || !benchmarkSeries.length) return [];
  const dailyByDate = new Map(dailySeries.map((p) => [p.date, p.value]));
  const portfolioStart = dailySeries[0].date;
  const portfolioEnd = dailySeries[dailySeries.length - 1].date;

  const valueAt = (date) => {
    if (dailyByDate.has(date)) return dailyByDate.get(date);
    let best = null;
    for (const p of dailySeries) {
      if (p.date <= date && (!best || p.date > best.date)) best = p;
    }
    return best ? best.value : null;
  };

  const inRange = benchmarkSeries
    .filter((b) => b.date >= portfolioStart && b.date <= portfolioEnd)
    .sort((a, b) => a.date.localeCompare(b.date));

  const pairs = [];
  for (let i = 1; i < inRange.length; i++) {
    const prevB = inRange[i - 1], currB = inRange[i];
    // Never divide across the seam between the frozen real-index segment
    // (SPX/NDX, ~7,800) and the later SPY/QQQ proxy segment (~770): that
    // "return" is -90%, a scale change not a market move, and a single
    // such pair is enough to flip Beta/Correlation/Alpha to ~0 or negative
    // (found 2026-10: Beta -0.01, true value ~0.24). Same per-point
    // segment test indexValueSeries() uses for the comparison chart.
    const segment = (p) => p.instrumentType || p.symbol || null;
    if (segment(prevB) !== segment(currB)) continue;
    const prevP = valueAt(prevB.date), currP = valueAt(currB.date);
    if (prevP == null || currP == null || prevP <= 0) continue;
    if (!prevB.value || !currB.value || prevB.value <= 0) continue;
    pairs.push({
      date: currB.date,
      portfolioReturnPct: (currP / prevP - 1) * 100,
      benchmarkReturnPct: (currB.value / prevB.value - 1) * 100,
      daysElapsed: daysBetweenDates(prevB.date, currB.date),
    });
  }
  return pairs;
}

/** Beta (cov/var regression against the benchmark), Correlation (Pearson
    r), and Alpha (CAPM residual, using the SAME risk-free rate Sharpe/
    Sortino use) - the three statistics that all fall out of one aligned
    pair set, computed together rather than three separate passes over
    the same data. null (never a fabricated 0) when the benchmark's own
    variance is 0 (Beta/Alpha undefined) or either series has 0 variance
    (Correlation undefined). */
function betaAlphaCorrelation(pairs, riskFreeRatePct, thresholds = QUANT_ANALYTICS_THRESHOLDS) {
  if (pairs.length < thresholds.minAlignedPeriodsForRegression) return null;

  const p = pairs.map((x) => x.portfolioReturnPct / 100);
  const b = pairs.map((x) => x.benchmarkReturnPct / 100);
  const meanP = p.reduce((s, v) => s + v, 0) / p.length;
  const meanB = b.reduce((s, v) => s + v, 0) / b.length;
  const cov = p.reduce((s, v, i) => s + (v - meanP) * (b[i] - meanB), 0) / (p.length - 1);
  const varB = b.reduce((s, v) => s + (v - meanB) ** 2, 0) / (b.length - 1);
  if (varB === 0) return null;
  const beta = cov / varB;

  const varP = p.reduce((s, v) => s + (v - meanP) ** 2, 0) / (p.length - 1);
  const correlation = (varP > 0 && varB > 0) ? cov / Math.sqrt(varP * varB) : null;

  let alphaPct = null;
  if (riskFreeRatePct != null) {
    const meanDays = pairs.reduce((s, x) => s + x.daysElapsed, 0) / pairs.length;
    if (meanDays > 0) {
      const periodsPerYear = 365 / meanDays;
      const annualizedPortfolioPct = (Math.pow(1 + meanP, periodsPerYear) - 1) * 100;
      const annualizedBenchmarkPct = (Math.pow(1 + meanB, periodsPerYear) - 1) * 100;
      alphaPct = annualizedPortfolioPct - (riskFreeRatePct + beta * (annualizedBenchmarkPct - riskFreeRatePct));
    }
  }

  return {
    beta: Math.round(beta * 100) / 100,
    correlation: correlation != null ? Math.round(correlation * 100) / 100 : null,
    alphaPct: alphaPct != null ? Math.round(alphaPct * 100) / 100 : null,
    observationCount: pairs.length,
    periodStart: pairs[0].date,
    periodEnd: pairs[pairs.length - 1].date,
  };
}

/** Single entry point for portfolio/account-level quant risk metrics -
    same "one function, many consumers" discipline as
    securityMarketAnalytics()/scopedPerformance() themselves. Nothing
    here recomputes performance; `perf` is exactly the object
    scopedPerformance() already returned for this scope.

    perf: scopedPerformance()'s own return value for this scope.
    benchmarkHistory: getBenchmarkHistory() rows for ONE benchmark (the
      caller picks which), or [] to skip Beta/Alpha/Correlation only -
      Volatility/Drawdown/Sharpe/Sortino need no benchmark at all.
    riskFreeRates: getRiskFreeRates() rows, or [] to skip Sharpe/
      Sortino/Alpha only - Volatility/Drawdown/Beta/Correlation need no
      risk-free rate at all, so a missing feed degrades this gracefully
      rather than hiding every metric. */
function scopedQuantMetrics({ perf, benchmarkHistory = [], riskFreeRates = [], thresholds = QUANT_ANALYTICS_THRESHOLDS }) {
  if (!perf || !perf.totalReturnAvailable) {
    return { available: false, reason: perf?.insufficientReason || "no-performance" };
  }

  const volatility = scopedVolatility(perf.subPeriods, thresholds);
  const maxDrawdown = scopedMaxDrawdown(perf.subPeriods, thresholds);
  const totalDays = daysBetweenDates(perf.firstDate, perf.lastDate);
  const annualizedReturnPct = annualizeReturnPct(perf.totalReturnPct, totalDays, thresholds);
  // Average over the period being measured, falling back to the latest
  // observation only if the window has no rate data of its own.
  const riskFreeRatePct = riskFreeRates.length
    ? (riskFreeRateAverage(riskFreeRates, perf.firstDate, perf.lastDate) ?? riskFreeRateAsOf(riskFreeRates, perf.lastDate))
    : null;

  const sharpe = sharpeRatio(annualizedReturnPct, volatility?.annualisedVolatilityPct ?? null, riskFreeRatePct);
  const sortino = scopedSortino(perf.subPeriods, annualizedReturnPct, riskFreeRatePct, thresholds);

  const pairs = benchmarkHistory.length ? alignedReturnPairs(perf.dailySeries, benchmarkHistory) : [];
  const regression = pairs.length ? betaAlphaCorrelation(pairs, riskFreeRatePct, thresholds) : null;

  return {
    available: true,
    annualizedReturnPct,
    riskFreeRatePct,
    volatility,
    maxDrawdown,
    sharpe,
    sortino,
    beta: regression?.beta ?? null,
    alphaPct: regression?.alphaPct ?? null,
    correlation: regression?.correlation ?? null,
    regressionObservationCount: regression?.observationCount ?? 0,
  };
}

/**
 * "The comeback": when the portfolio's cash-flow activity RESUMED after a long
 * pause. Derived from the dated cash flows themselves (never a hard-coded
 * date): the largest gap between two consecutive flow dates, if it is at
 * least `minGapDays` long, and the date the activity picked up again.
 * Returns {date, previousDate, gapDays} or null when there was no such pause.
 * Dates only (no amounts), so it is safe to run on the public cash-flow list.
 */
function detectComebackDate(dates, minGapDays = 180) {
  const sorted = [...new Set((dates || []).filter(Boolean))].sort();
  if (sorted.length < 2) return null;
  let best = null;
  for (let i = 1; i < sorted.length; i++) {
    const gapDays = Math.round((new Date(`${sorted[i]}T00:00:00Z`) - new Date(`${sorted[i - 1]}T00:00:00Z`)) / 86400000);
    if (gapDays >= minGapDays && (!best || gapDays > best.gapDays)) best = { date: sorted[i], previousDate: sorted[i - 1], gapDays };
  }
  return best;
}

window.costBasisFromTransactions = costBasisFromTransactions;
window.unrealisedPnL = unrealisedPnL;
window.costDrag = costDrag;
window.productScore = productScore;
window.valueOfSecurityAsOf = valueOfSecurityAsOf;
window.indexValueSeries = indexValueSeries;
window.clipToCommonWindow = clipToCommonWindow;
window.buildComparisonSeries = buildComparisonSeries;
window.monthlyResample = monthlyResample;
window.chainLinkedPortfolioReturn = chainLinkedPortfolioReturn;
window.annualReturns = annualReturns;
window.modifiedDietzReturn = modifiedDietzReturn;
window.chainLinkedReturn = chainLinkedReturn;
window.deriveNormalizedDailySeries = deriveNormalizedDailySeries;
window.scopedPerformance = scopedPerformance;
window.MIN_DAYS_FOR_ACCOUNT_RETURN = MIN_DAYS_FOR_ACCOUNT_RETURN;
window.scopedAnnualReturns = scopedAnnualReturns;
window.SECURITY_ANALYTICS_THRESHOLDS = SECURITY_ANALYTICS_THRESHOLDS;
window.dailyReturns = dailyReturns;
window.securityMarketAnalytics = securityMarketAnalytics;
window.QUANT_ANALYTICS_THRESHOLDS = QUANT_ANALYTICS_THRESHOLDS;
window.scopedCumulativeIndex = scopedCumulativeIndex;
window.scopedVolatility = scopedVolatility;
window.scopedMaxDrawdown = scopedMaxDrawdown;
window.annualizeReturnPct = annualizeReturnPct;
window.riskFreeRateAsOf = riskFreeRateAsOf;
window.riskFreeRateAverage = riskFreeRateAverage;
window.sharpeRatio = sharpeRatio;
window.scopedSortino = scopedSortino;
window.alignedReturnPairs = alignedReturnPairs;
window.betaAlphaCorrelation = betaAlphaCorrelation;
window.scopedQuantMetrics = scopedQuantMetrics;
window.latestCostRowsAsOf = latestCostRowsAsOf;
window.weightedCostRateAsOf = weightedCostRateAsOf;
window.computeCurrentPortfolioCost = computeCurrentPortfolioCost;
window.weightsAsOf = weightsAsOf;
window.computeCostEvolution = computeCostEvolution;
window.computeHistoricalCashCosts = computeHistoricalCashCosts;
window.computeAnnualCostBreakdown = computeAnnualCostBreakdown;
window.detectComebackDate = detectComebackDate;

/* ---------- Investor Return solver (moved here from repository.js, which only held a
   hand-typed mock portfolio that nothing used any more) ---------- */

/**
 * XIRR (Investor Return) - the annualised return the INVESTOR actually
 * earned, given the real timing and size of their own cash flows. This
 * is deliberately a generic solver over an arbitrary list of dated cash
 * flows, not a formula special-cased to today's two flows - the moment
 * a new contribution/withdrawal lands in Transactions, it's one more
 * entry in the `cashflows` array this function takes, never a rewrite.
 *
 * cashflows: [{ date: "YYYY-MM-DD", amount }] - negative = money the
 * investor put in, positive = money they'd get back if they cashed out
 * on that date (the final entry is always "current total value, as of
 * its own valuation date" - not a real withdrawal, a hypothetical one).
 *
 * Solves NPV(r) = sum(amount_i / (1+r)^(years since first flow)) = 0
 * via Newton-Raphson, falling back to bisection if Newton doesn't
 * converge (guards against a bad first derivative on unusual cash-flow
 * shapes - two contributions and one terminal value always converges
 * cleanly, but this shouldn't silently break once the flow list grows).
 */
function xirr(cashflows) {
  const d0 = new Date(cashflows[0].date);
  const yearsSince = (d) => (new Date(d) - d0) / (365 * 86400000);
  const npv = (r) => cashflows.reduce((s, cf) => s + cf.amount / Math.pow(1 + r, yearsSince(cf.date)), 0);
  const npvDerivative = (r) => cashflows.reduce((s, cf) => {
    const t = yearsSince(cf.date);
    return s - (t * cf.amount) / Math.pow(1 + r, t + 1);
  }, 0);

  let r = 0.1;
  for (let i = 0; i < 100; i++) {
    const f = npv(r);
    const fp = npvDerivative(r);
    if (Math.abs(fp) < 1e-12) break;
    const next = r - f / fp;
    if (Math.abs(next - r) < 1e-9) return next;
    r = next;
  }

  // Newton didn't converge (e.g. a pathological cash-flow shape) - fall
  // back to bisection over a wide, sane range rather than returning a
  // wrong number.
  let lo = -0.9999, hi = 10;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    if (npv(mid) > 0) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}
