/* ============================================================
   db.js - shared Supabase data-access helpers, used by every CRUD page
   (accounts.js, transactions.js, ...). Extracted once a second page
   needed ensurePortfolio()/findOrCreateInstitution() rather than
   duplicating them - the reference-data lookups in particular (find by
   name before creating) need to stay identical everywhere or the same
   institution/security starts silently duplicating per page.
   ============================================================ */

function $(id) { return document.getElementById(id); }

/** Reads ALL rows of a query, not just the first 1000 (PostgREST's default
    cap, which otherwise truncates silently). `build` must return a FRESH query
    each call and end in a deterministic order (include a unique tie-breaker),
    otherwise pages could overlap or skip rows. A second request is made only
    when a page comes back full, so small tables cost exactly one request and
    large ones stay complete - history calculations never see a partial series. */
async function fetchAllRows(build, pageSize = 1000) {
  const rows = [];
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await build().range(from, from + pageSize - 1);
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < pageSize) break;
  }
  return rows;
}

/** Every signed-in user needs exactly one portfolio to hang everything
    else off of. Created lazily on first visit to any CRUD page, not a
    separate "set up your portfolio" step.

    Visiting two pages in quick succession used to be able to run the
    "does one exist?" check on both before either insert committed, so
    both concluded "no" and both created a row - confirmed in production
    as three duplicate portfolios for one user. supabase/migrations/
    0003_portfolio_unique_and_dedupe.sql adds a unique constraint on
    user_id so a second concurrent insert now fails loudly (23505)
    instead of silently duplicating; caught here and turned into a
    re-read of the row the other call just created. */
async function ensurePortfolio() {
  const user = currentUser();
  if (!user) return null;

  const { data: existing, error } = await window.db
    .from("portfolios")
    .select("id")
    .eq("user_id", user.id)
    .limit(1);
  if (error) throw error;
  if (existing && existing.length) return existing[0].id;

  const { data: created, error: insertError } = await window.db
    .from("portfolios")
    .insert({ user_id: user.id, name: "My Portfolio", base_currency: "EUR" })
    .select("id")
    .single();

  if (insertError) {
    if (insertError.code === "23505") {
      const { data: retry, error: retryError } = await window.db
        .from("portfolios")
        .select("id")
        .eq("user_id", user.id)
        .limit(1)
        .single();
      if (retryError) throw retryError;
      return retry.id;
    }
    throw insertError;
  }
  return created.id;
}

async function loadInstitutions() {
  const { data, error } = await window.db.from("institutions").select("*").order("name");
  if (error) throw error;
  return data || [];
}

/** Institutions/Securities are shared reference data (Migration Plan
    §2.1/§2.2) - find by case- AND diacritic-insensitive name before
    creating (normalizeName(), utils.js), so typing "BPI" on two
    different pages, or a BPI PDF printing "BPI DINAMICO" without the
    accent, never produces a second row. `cache` is the caller's
    already-loaded array (kept in sync by pushing the new row on
    creation), not re-fetched here, so repeated lookups in one form
    session don't re-query. */
async function findOrCreateInstitution(name, cache) {
  const trimmed = name.trim();
  if (!trimmed) return null;

  const existing = cache.find((i) => normalizeName(i.name) === normalizeName(trimmed));
  if (existing) return existing.id;

  const { data, error } = await window.db.from("institutions").insert({ name: trimmed }).select("id").single();
  if (error) throw error;
  cache.push({ id: data.id, name: trimmed });
  return data.id;
}

async function loadAccountsForPortfolio(portfolioId) {
  const { data, error } = await window.db
    .from("accounts")
    .select("*, institutions(id, name)")
    .eq("portfolio_id", portfolioId)
    .order("created_at", { ascending: true });
  if (error) throw error;
  return data || [];
}

async function loadSecurities() {
  const { data, error } = await window.db.from("securities").select("*").order("name");
  if (error) throw error;
  return data || [];
}

/** Same find-or-create-by-name pattern as institutions. Captures only the
    minimal fields a Transaction needs to reference a security by - full
    Securities reference-data editing (ISIN, asset class, benchmark, ...)
    is its own future module (Migration Plan §2.2), not this form's job. */
async function findOrCreateSecurity({ name, type, currency }, cache) {
  const trimmed = name.trim();
  if (!trimmed) return null;

  const existing = cache.find((s) => normalizeName(s.name) === normalizeName(trimmed));
  if (existing) return existing.id;

  const { data, error } = await window.db
    .from("securities")
    .insert({ name: trimmed, type, currency })
    .select("*")
    .single();
  if (error) throw error;
  cache.push(data);
  return data.id;
}

/** The one write path every "update my portfolio" entry point goes
    through - Portfolio's per-holding Update, Data Hub's Manual
    Update, and the Trading 212 CSV importer all call this instead of
    each hand-rolling their own valuations insert. Always a plain
    INSERT, one row per observation, never an UPDATE/overwrite of an
    existing row - same "Update means a new dated row, not a rewrite"
    discipline as everywhere else valuations gets written (see
    portfolio.js's own Holdings Update header comment for why).
    rows: [{ portfolio_id, security_id, date, value_eur, units, source }, ...] */
async function recordValuations(rows) {
  if (!rows.length) return;
  const { error } = await window.db.from("valuations").insert(rows);
  if (error) throw error;
}

/** Distinct recent Weekly Check-in dates (valuations.frequency='weekly'),
    newest first - powers Data Hub's Benchmark Tracking transparency
    table (js/data-hub.js:renderBenchmarkTrackingCard()), which needs to
    know WHICH Sundays the portfolio side was actually checked in on,
    not the valuations themselves (a security's own value is Portfolio/
    Performance's concern, not Data Hub's - this table is provenance
    only: was this checkpoint recorded, and by what method). limit
    caps distinct dates, not rows - one weekly check-in can touch many
    securities on the same date. */
/** Every cost row for this portfolio - the same insert-only/effective-
    date table costs.js's own loadCosts() already reads for the raw
    table, exposed here too so analytics.js's cost-calculation layer
    (calculations.js) can compute the current weighted cost rate and
    historical cash-cost totals from the exact same real rows, never a
    second query with different filtering. Ordered oldest-first (unlike
    costs.js's own newest-first table view) since every consumer here
    needs to resolve "latest row as of a date" by scanning forward. */
async function getCosts(portfolioId) {
  return fetchAllRows(() => window.db
    .from("costs")
    .select("*")
    .eq("portfolio_id", portfolioId)
    .order("date", { ascending: true })
    .order("created_at", { ascending: true })
    .order("id", { ascending: true }));
}

async function getRecentWeeklyCheckinDates(limit = 8) {
  const { data, error } = await window.db
    .from("valuations")
    .select("date")
    .eq("frequency", "weekly")
    .order("date", { ascending: false })
    .limit(200);
  if (error) throw error;
  const distinct = [...new Set((data || []).map((r) => r.date))];
  return distinct.slice(0, limit);
}

/** Securities's data source (supabase/migrations/0005/0006). Inner
    join on purpose - a security with no security_details row isn't a
    researchable product yet, so it has no place in this list (it might
    just be a plain holding created via Transactions, with no product
    research attached). Genuinely anon-readable, not just signed-in -
    0005's own "authenticated read" policy was superseded by 0014's
    additive "anon read" policy (Postgres RLS policies OR together, so
    either grants access); confirmed live against the real anon key
    during this session's own architecture audit. products.js calls
    this with no auth check at all, correctly. */
async function loadProductLibrary() {
  const { data, error } = await window.db
    .from("security_details")
    .select("*, securities!inner(id, name, type, isin, domicile, currency, benchmark, asset_class, institutions(name))")
    .order("name", { foreignTable: "securities" });
  if (error) throw error;
  return data || [];
}

async function loadProductDetail(securityId) {
  const { data, error } = await window.db
    .from("security_details")
    .select("*, securities!inner(id, name, type, isin, domicile, currency, benchmark, asset_class, institutions(name))")
    .eq("security_id", securityId)
    .maybeSingle();
  if (error) throw error;
  return data;
}

/** Whether the signed-in user actually holds this security (vs. just
    researching it) - a real transactions check, not inferred from the
    product catalogue itself, so a researched-but-never-bought product
    never gets mislabelled as held. */
async function isSecurityHeld(portfolioId, securityId) {
  const { data, error } = await window.db
    .from("transactions")
    .select("id")
    .eq("portfolio_id", portfolioId)
    .eq("security_id", securityId)
    .limit(1);
  if (error) throw error;
  return !!(data && data.length);
}

async function loadBrokers() {
  const { data, error } = await window.db.from("brokers").select("*").order("name");
  if (error) throw error;
  return data || [];
}

/* ============================================================
   Market-data layer (supabase/migrations/0004_daily_prices.sql) -
   deliberately a NEW, separate seam from valueOfSecurityAsOf()
   (calculations.js). That one reads `valuations` and answers "what was
   my POSITION worth" (total EUR value of what I hold); these read
   `daily_prices` and answer "what did the SECURITY ITSELF trade at"
   (a real per-share/per-unit market price). The two only coincide today
   because every current holding is a single, never-added-to lot - see
   docs/implementation-roadmap.md's Performance & Analytics Architecture
   section for why they're not the same concept in general.

   Provider-agnostic on purpose: callers get {date, close, adjusted_close}
   rows and never see which provider (daily_prices.source - "eodhd"
   today) answered. Swapping or adding a provider later is a change to
   the Edge Function that writes daily_prices, never to these callers.
   ============================================================ */

/** Full (or date-bounded) real price history for one security, oldest
    first. No synthetic gap-filling - a security with only 40 real
    trading days on record returns exactly 40 rows, same "never
    interpolate the underlying data" discipline as valueOfSecurityAsOf(). */
async function getHistoricalPrices(securityId, { from, to } = {}) {
  return fetchAllRows(() => {
    let query = window.db
      .from("daily_prices")
      .select("date, close, adjusted_close, source, fetched_at")
      .eq("security_id", securityId)
      .order("date", { ascending: true });
    if (from) query = query.gte("date", from);
    if (to) query = query.lte("date", to);
    return query;
  });
}

/** Nearest-prior real observation on or before `date` - never a future
    price, never interpolated, same discipline as
    valueOfSecurityAsOf(history, date) but reading daily_prices instead
    of a holding's own valuations. Returns null if the security has no
    qualifying observation yet (not yet covered by a provider, or genuinely
    no trading day on/before that date). */
async function getDailyPrice(securityId, date) {
  const { data, error } = await window.db
    .from("daily_prices")
    .select("date, close, adjusted_close")
    .eq("security_id", securityId)
    .lte("date", date)
    .order("date", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return data;
}

/* ============================================================
   Benchmark layer (supabase/migrations/0016_benchmark_and_fx_history.sql,
   0018_benchmark_index_level_restructure.sql, Performance & Benchmark
   Engine plan) - same seam discipline as the market-data layer above:
   benchmark_history/benchmarks are read-only here, written only by
   trusted server-side processes (service_role, or a one-off SQL
   migration for the historical CSV import - 0019). Deliberately
   provider-agnostic - callers get {date, index_level} rows and never
   see which provider/import produced them; swapping the source later
   changes only where the data comes from, never these callers or
   calculations.js.

   index_level (not "close" or "price") - these are real S&P 500/
   Nasdaq-100 INDEX levels (symbol SPX/NDX), not an ETF's traded price
   (see 0018's own header comment for why that distinction is load-
   bearing: mixing index-level and ETF-price scales in one series would
   silently corrupt every return calculated across the seam). */

/** The small benchmarks reference table (currently 2 rows: sp500,
    nasdaq100) - same shape as loadBrokers() above, no filter, no
    date-range. Includes data_type ('index_level' today, since 0023 -
    real SPX/NDX index levels, not a price-return series computed from
    an ETF) and instrument_type ('index') so callers can label honestly
    rather than assume. */
async function loadBenchmarks() {
  const { data, error } = await window.db.from("benchmarks").select("*").order("name");
  if (error) throw error;
  return data || [];
}

/** Full (or date-bounded) real benchmark history, oldest first - same
    "no synthetic gap-filling" discipline as getHistoricalPrices(): a
    benchmark with monthly-only coverage (today's reality for sp500/
    nasdaq100's frozen historical segment - see 0019's own header
    comment) returns exactly those monthly rows, never padded to look
    daily. Each row's `frequency` ('daily'/'monthly'/'weekly') says
    which it actually is - never inferred from row spacing. `symbol`/
    `instrument_type` are carried per row (0028_benchmark_proxy_
    automation.sql), not read from the parent benchmarks row - a single
    benchmark_id's history can span a real index-level segment (SPX/NDX)
    and a later SPY/QQQ proxy segment, and calculations.js:
    indexValueSeries() needs the per-row identity to know exactly where
    that switch happens and never divide across it. */
async function getBenchmarkHistory(benchmarkId, { from, to } = {}) {
  return fetchAllRows(() => {
    let query = window.db
      .from("benchmark_history")
      .select("date, price_date, index_level, frequency, source, symbol, instrument_type, fetched_at")
      .eq("benchmark_id", benchmarkId)
      .order("date", { ascending: true })
      .order("symbol", { ascending: true })
      .order("frequency", { ascending: true });
    if (from) query = query.gte("date", from);
    if (to) query = query.lte("date", to);
    return query;
  });
}

/** The benchmark-side equivalent of recordValuations() - one plain
    INSERT, one row per observation, never an UPDATE/overwrite (see
    0027_weekly_benchmark_entries.sql's own comment on why this table
    stays insert-only). Requires price_date/frequency='weekly' to be
    supplied by the caller (js/data-hub.js's Weekly Benchmark modal) -
    this function never defaults or infers either, since markets are
    closed on the Sunday checkpoint date and inventing a trading date
    would be exactly the fabrication the app owner asked to avoid.
    rows: [{ benchmark_id, date, price_date, index_level, source, frequency }, ...] */
async function recordBenchmarkObservations(rows) {
  if (!rows.length) return;
  const { error } = await window.db.from("benchmark_history").insert(rows);
  if (error) throw error;
}

/** Risk-free rate history (supabase/migrations/0021, Performance &
    Benchmark Engine plan §12 - Sharpe/Alpha's own blocker: "no
    risk-free rate anywhere in the data model"). Same shape/discipline
    as getBenchmarkHistory() - oldest first, no gap-filling, a maturity
    with sparse coverage returns exactly that many rows. Data layer only
    - nothing here computes Sharpe or Alpha; calculations.js does, once
    it has the real data.

    PAGINATED, unlike every other reader in this file - deliberately.
    Alpha Vantage's TREASURY_YIELD backfill pulled DECADES of daily
    history in one call (11,000+ rows, back to 1981 - see
    fetch-risk-free-rate/index.ts's own comment on why there's no
    compact/full split for this endpoint), which is real, wanted data,
    not a bug to trim at the source. But PostgREST silently caps any
    single response at its project-level max-rows (1000 here) - an
    unpaginated query against a table this size doesn't error, it just
    quietly returns the OLDEST 1000 rows (sorted ascending) and drops
    everything after ~1985, which is exactly what happened here: a
    caller asking "the rate nearest today" got matched against a
    mid-1980s row because nothing more recent was ever in the array -
    confirmed live (2026-08-14's real rate is 3.86%; the bug surfaced
    7.50%, a real 1985 value). Every OTHER *_rates/*_history table in
    this app (benchmark_history, fx_rates) stays comfortably under 1000
    rows, which is why they never hit this - not because they're
    special-cased, just smaller. Loops in fixed pages until a page comes
    back short, so this is correct regardless of how large the table
    grows or what the project's max-rows setting happens to be. */
async function getRiskFreeRates(maturity = "3month", { from, to } = {}) {
  const PAGE_SIZE = 1000;
  const rows = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    let query = window.db
      .from("risk_free_rates")
      .select("date, rate_pct, source, fetched_at")
      .eq("maturity", maturity)
      .order("date", { ascending: true })
      .range(offset, offset + PAGE_SIZE - 1);
    if (from) query = query.gte("date", from);
    if (to) query = query.lte("date", to);
    const { data, error } = await query;
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < PAGE_SIZE) break;
  }
  return rows;
}
