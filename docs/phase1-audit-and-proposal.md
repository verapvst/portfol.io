# Portfol.io — Phase 1: Architecture, Performance & Compass Proposal

Status: **investigation only. No feature was removed or built for this report.**
Date: 2026-12-09. Method: repository inspection, measurements on the live site
(`verapvst.github.io/portfol.io`, signed out), queries to the public Supabase API,
and a short web check of provider documentation.

Every statement is tagged:

- **[Confirmed]**: read in the code or the database, or observed on the live site.
- **[Measured]**: a number I measured myself (signed-out; cold or warm cache noted).
- **[Assumption]**: plausible but not yet validated. Section 8 lists what is needed to validate it.

Not measured: **anything while signed in.** I cannot log in as you, so the private data path
(your real valuations, transactions, costs) was only analysed by reading the code.

---

## 0. Executive summary

1. **Why the site is slow or sometimes fails: mostly self-inflicted and cheap to fix.**
   - Every data page loads its data **three times** (24 Supabase requests where 8 are needed). [Measured] [Confirmed cause: auth-listener bug, §2.2]
   - The Simulator makes **148 requests** on load. [Measured]
   - There are **no timeouts anywhere**, and **one external CDN script (supabase-js from jsdelivr) is a single point of failure** that can silently turn the public page into mock data. [Confirmed from code]
2. **The map, the charts and the bundle size are not the problem.** The world map renders in ~20 ms [Measured]. Do not spend effort there.
3. **Your market data is already closer to "done" than it looks.** Daily EUR closes for your four ETFs arrive by cron from EODHD (latest 2026-12-08). [Confirmed] What is missing is (a) a trustworthy link between those prices and what Trading 212 actually shows you, and (b) BPI fund NAVs.
4. **Compass: build the Smart Monthly Contribution first; it is the only truly new capability.** Most of "Portfolio Intelligence" already exists (geography, currency, asset class, costs). Market Pulse overlaps Performance. The timing "Strategy Lab" should be a **one-off experiment, not a permanent feature**, and my expectation (from general research, to be confirmed on your data) is that the benefit is immaterial.
5. **Runtime AI is optional.** Compass can run with **zero** LLM calls. If you want narrative explanations, they should be on-demand, tiny inputs, cached.
6. **One discrepancy to resolve:** you describe the portfolio as having S&P 500 exposure, but your four ETFs are UBS MSCI World, Avantis Global Small Cap Value, Xtrackers MSCI World Quality and SPDR MSCI Emerging Markets. There is **no S&P 500 ETF** in the database as a holding. [Confirmed]

---

## 1. Current architecture

### 1.1 Stack [Confirmed]

| Layer | What it is |
|---|---|
| Frontend | Static HTML + vanilla JS, **no build step**, 14 pages, ~900 KB of unminified JS source, 155 KB CSS. d3 (280 KB) and a 108 KB country-shapes file are used only for the exposure map. |
| Hosting | **GitHub Pages** (the live URL). `netlify.toml` (headers, CSP) exists in the repo but is **not what serves the site**, so its security headers are not in effect. |
| Backend | Supabase: Postgres with row-level security, 58 migrations, public `SECURITY DEFINER` RPCs for the signed-out view, 12 Edge Functions (2 retired), 5 cron schedules. |
| Auth | Supabase Auth (email + password). The anon key is in the repo (fine by design); no service key in the repo. |

### 1.2 Data flow

```
Browser page
 └─ getPortfolioDataAuto()
     ├─ signed in : transactions, valuations, costs, accounts, securities, security_details
     │              (6 parallel queries) → per-security daily_prices → benchmarks → geography
     └─ signed out: 4 public RPCs (value history, cash-flow dates, allocation, performance)
                    → benchmarks (+history) → geography RPC
 └─ analytics.js / calculations.js compute everything client-side → render
```

### 1.3 Where each kind of data comes from today

| Data | Source | Automation | Status |
|---|---|---|---|
| ETF daily prices (your 4 ETFs + the research universe) | **EODHD**, Xetra listings, EUR (`UETW.XETRA`, `AVWS.XETRA`, `XDEQ.XETRA`, `SPYM.XETRA`) | Daily cron | Working; latest 2026-12-08 [Confirmed] |
| S&P 500 / Nasdaq-100 | Alpha Vantage, SPY / QQQ **ETF** prices, **weekly** | Weekly cron | Working; latest 2026-12-06 [Confirmed] |
| FX, US Treasury yields, US CPI | Alpha Vantage | Cron | Working (CPI latest 2026-08, see §4.7) [Confirmed] |
| BPI funds | **Manual** valuations + monthly PDF (Ficha Mensal + Carteira Detalhada) | None | Fine for monthly, but valuations are typed |
| ETF holdings / sector data | Not stored for your ETFs (`top_holdings` and `all_holdings` are empty for UBS) | None | **Gap** for overlap analysis |
| Long daily index history | `proxy_daily_prices` table (empty) | Edge function written, not deployed | Blocked by the free-plan history limit |

Four things that must not be mixed up (you asked for this distinction). The code mostly respects it already:

1. **Index level** (S&P 500, MSCI World): a calculated number, not purchasable.
2. **ETF price**: what a specific listing trades at (exchange + currency matter).
3. **Fund NAV** (BPI): a once-a-day unit price, no exchange.
4. **Your position value**: units × price. Today `valuations.value_eur` is a *typed total*, not units × price.

Note: the codebase documents that `benchmark_history` was deliberately moved from ETF proxies to real index levels and back to SPY/QQQ weekly proxies. Weekly proxies are fine for a context chart but too coarse for any timing analysis.

---

## 2. Performance diagnosis

### 2.1 Measurements (live site, signed out)

| Page | Cold-load result | Supabase requests | Needed |
|---|---|---|---|
| Overview | TTFB 280 ms, DOM ready **1.5 s**, first paint **1.7 s**, 46 requests, 491 KB [Measured, cold] | **24** | 8 |
| Holdings | 47 requests, 24 Supabase [Measured, warm] | **24** | 8 |
| Performance | 44 requests, 24 Supabase [Measured, warm] | **24** | 8 |
| Activity | 45 requests, 24 Supabase [Measured, warm] | **24** | 8 |
| Simulator | 171 requests, **148 Supabase** [Measured, warm] | **148** | ~15 |
| Securities | 21 requests, 3 Supabase | 3 | 1 |
| Costs | 20 requests, 0 Supabase (signed out: locked) | 0 | 0 |

The first batch of 12 parallel RPC calls on a cold load took ~830 ms each, versus 80–250 ms afterwards. [Measured] This looks like a cold connection/serverless warm-up. [Assumption: could also indicate a Supabase free-tier project waking up; see §8.]

### 2.2 Root causes

**A. Triple data load [Confirmed cause, Measured effect].** On Overview, Performance, Capital (and the same pattern elsewhere):

```js
onAuthChange(() => loadAndRender());   // listener
await initAuth();                       // calls listeners once itself...
                                        // ...and Supabase's onAuthStateChange fires INITIAL_SESSION again → twice
await loadAndRender();                  // ...then an explicit third load
```

Result: the same 8 requests ×3, and the page renders three times. `js/app.js:236`, `js/auth.js:25-35`, `js/performance.js:682-684`, `js/capital.js:212-214`.

**B. Auth events trigger full reloads [Assumption, high probability].** Because every auth event reloads and re-renders the whole page, any event the Supabase client emits when you come back to a tab (session refresh) would redo all queries signed in, which is far heavier than the signed-out case. This would explain "sometimes very slow". I cannot confirm it without being signed in (§8 has a 30-second test for you).

**C. Simulator [Confirmed]:**
- `loadPriceHistory` (paged, per security) has a cache but starts several identical requests in parallel before the first one finishes, so 81 requests for 4 ETFs.
- 15 risk-free-rate requests (5 maturities × 3).
- 37 requests for `proxy_daily_prices`, from the Top-up timing card added today. That card checks an empty table with several queries per proxy, then repeats ×3. **This is a regression I introduced and should fix first.**

**D. Single points of failure [Confirmed from code]:**
- `supabase-js` is loaded from `cdn.jsdelivr.net` as a blocking script with no fallback. If it fails, `window.supabase` is undefined, `supabaseClient.js` throws, `window.db` stays undefined, and `getPortfolioDataAuto()` falls through to **`getMockPortfolioData()`**: a visitor could be shown mock numbers presented as the real portfolio. [Behaviour to verify by blocking the CDN; the code path is clear.]
- Google Fonts is a render-blocking stylesheet.
- **No request has a timeout** (no `AbortController` / `AbortSignal` anywhere in `js/`). A request that hangs, for example a paused free-tier database, leaves the page loading forever.
- 15 synchronous `<script>` tags (no `defer`) load in sequence; 280 KB transferred on Overview, and every page loads `shell.js` (100 KB), `calculations.js` (95 KB) and `analytics.js` (69 KB) whether it needs them or not.

**E. Silent data truncation risk [Confirmed from code, not yet triggered].** `valuations` is loaded with `select("*")` and no paging. PostgREST returns at most 1,000 rows by default. BPI Dinâmico alone has ~167 rows from 2017; with weekly/monthly additions this is years away from 1,000 but would fail silently (wrong history, no error) when it happens.

**F. Things I checked that are *not* problems [Measured]:**
- World map: ~17–23 ms to render, 204 KB SVG, 653 DOM nodes on the page.
- JS heap ~34 MB on Holdings.
- Images: 195 KB total.

### 2.3 Not measured (needs you or a signed-in session)
Signed-in load time, main-thread long tasks, memory over a long session, behaviour on tab refocus. See §8.

---

## 3. Feature inventory

Nothing below is removed or changed without your approval. Classifications are my proposals, with how confident I am.

| Feature | Verdict | Why |
|---|---|---|
| Overview | **OPTIMIZE** | Core page; fix the triple load. |
| Holdings + geographic exposure map | **KEEP** | Core to diversification; map measured as cheap. |
| Performance (incl. new "Comeback" window) | **KEEP** | Core. Optimize the triple load. |
| Activity (updates due, feed, per-fund BPI uploads) | **KEEP** | Supports the monthly routine. |
| Transactions (with units / price per unit) | **KEEP** | Needed for share tracking. |
| Accounts | **KEEP** | Small, needed. |
| Costs | **KEEP** (optimize) | Low cost is central to your philosophy. |
| Securities (research library + 9-dimension scorecards) | **SIMPLIFY** | Useful, but scorecards are heavy for a passive investor [Assumption: I have not reviewed every dimension]. |
| **Research universe of robotics / AI thematic ETFs** and the robotics outlook in the Simulator | **REMOVE candidate (needs your decision)** | Thematic, concentrated bets are the opposite of the stated strategy and they consume daily API calls and cron time. |
| Simulator (projections, rates, trade ticket, Sharpe analysis, guided suggestions) | **SIMPLIFY / MERGE** | Large (785 lines + 424 for timing), 148 requests. The contribution-related parts belong in Compass. [Assumption: which parts you actually use] |
| Top-up timing card + tracker (built today) | **MERGE into Compass → Strategy Lab** | Same purpose as Strategy Lab; keep the engine, move the UI. |
| Broker Comparison | **SIMPLIFY or REMOVE candidate** | You have chosen Trading 212; its fee data (commission, FX fee, fractional shares) is useful as *inputs* to Compass, not as a comparison page. |
| Capital | **Unreviewed** | I did not assess its purpose in depth; please tell me whether you use it. |
| "Risk", "Benchmarks", "Market Data" nav entries | **MERGE into Compass** | They are "coming soon" stubs; Compass's Portfolio Intelligence and Market Pulse cover them. Remove the stubs from the nav. |
| Data Hub (PDF import, OCR) | **KEEP / OPTIMIZE** | Admin tool; the OCR library should load only when needed. |
| Public showcase mode | **KEEP** | Core to the recruiter-facing goal. |
| Two retired Edge Functions (`fetch-benchmark-history`, `backfill-benchmark-history`) | **REMOVE** | Dead code. They would corrupt data if run, by their own header comments. |
| Mock data path (`repository.js`) | **REMOVE or isolate** | See §2.2-D: it is a correctness hazard in production. |

---

## 4. Market data proposal

### 4.1 What I recommend

**Keep EODHD as the price provider; add the Trading 212 API as a read-only source of truth for what you own; keep BPI NAV semi-manual but derive value = units × NAV.** No real-time infrastructure.

### 4.2 Providers compared

| Option | Coverage of your needs | Cost | Verdict |
|---|---|---|---|
| **EODHD (current)** | European UCITS ETFs on Xetra/Euronext/LSE work (your 4 do). Free plan: 20 calls/day, **1 year** of history. Paid "EOD All World": reported ~$19.99/month, 30+ years, 100k calls/day ([source](https://apis.io/plans/eodhd/eodhd-plans-pricing/), [EODHD plans](https://eodhd.com/help/plans)). | Free now; ~$20/month if you need long history | **Keep.** Pay for one month only if you decide the timing study is worth it. Confirm current pricing on their site; sources disagree on some details. |
| **Trading 212 Public API** | Your own positions (quantity, average price, current price), orders history, instruments metadata. Limits are per account: positions 1 request/second, instruments 1 per 50 s. Enabled for **Invest and Stocks ISA** accounts; in beta ([docs](https://docs.trading212.com/api.md), [limits](https://docs.trading212.com/api/section/general-information/api-limitations)). | Free | **Adopt, server-side only** (Edge Function with the key as a Supabase secret). It would fill units and trades automatically and reconcile prices. [Assumption: I could not confirm from the docs whether a *read-only* key scope exists; check this before creating the key.] |
| Alpha Vantage (current) | Already tried for your ETFs; the existing function notes it returned empty for 3 of 4. Fine for US index proxies and macro series. | Free (25 req/day) | Keep for macro/weekly only. |
| Twelve Data | Tested earlier and rejected for this purpose (per `fetch-daily-prices` header). Free tier is non-commercial, European coverage unclear ([overview](https://twelvedata.com/docs/introduction/overview)). | Paid tiers | Do not adopt. |
| Stooq / Yahoo unofficial | Free daily CSV/JSON | Free | **Do not use as a pipeline** (no SLA, terms/fragility). Acceptable only for a *one-off* history download for the timing study. |
| Financial Modeling Prep, Tiingo | **Not verified.** My search returned nothing usable. | — | Not evaluated; I will not recommend what I could not verify. |
| BPI fund NAV | No public API found. The repo already uses a `bancobpi.pt` export for historical NAVs. | Free | **Monthly**: units × NAV from the factsheet / export. [Assumption: bancobpi.pt export remains available.] |

### 4.3 Identifying each ETF correctly [Confirmed state, Assumption on the fix]
A listing is identified by **ISIN + exchange (MIC) + trading currency**, not by name or ticker. Today each ETF stores `data_provider_symbol` (e.g. `UETW.XETRA`) and `price_currency` (EUR). Proposed: keep that, add the **Trading 212 instrument code and the exchange T212 actually executes on**, so a price is always the same listing you bought.

### 4.4 A discrepancy you should know about [Measured, cause is an Assumption]
Using the unit counts you gave (e.g. UBS 2.02649644 units) × EODHD close on 2026-09-30 gives **1.2%–2.5% less** than the values you recorded for the same date (UBS 81.56 vs 83.13; Avantis 39.17 vs 39.92; Xtrackers 24.40 vs 25.00; SPDR 16.69 vs 16.89). Possible causes: a different listing/exchange or currency than Xetra in T212, FX, or the time of day you copied the value. **Until this is reconciled, "units × EODHD price" should not replace your typed values.** The T212 API would settle it.

### 4.5 Architecture (small changes only)
- Keep the existing **cron → Edge Function → table** pattern and the `market_data_freshness` view (already gives "last successfully retrieved" per dataset).
- Add one Edge Function, `sync-trading212`, daily: pull positions and recent orders (read-only), upsert units and trades. Key stored as a Supabase secret; never in the repo or browser.
- Frontend never calls a market API; it reads tables. Stale data is labelled with its date (the freshness mechanism already does this) so the site stays usable if a provider is down.
- Daily closes are sufficient. No real-time, no websockets.

### 4.6 History for analysis
Long daily history is needed only for the Strategy Lab. Either one paid EODHD month (~$20) or a one-off CSV. After the study, the table can stay as an archive; no ongoing cost.

### 4.7 Smaller observation
US CPI last updated 2026-08 (monthly cron exists, `0041`); it looks stale in the freshness table. [Assumption: cron not firing or provider lag.]

---

## 5. Compass proposal

### 5.1 My critical view of the scope

| Your idea | Assessment |
|---|---|
| A. Smart Monthly Contribution | **Build.** Genuinely new; directly serves your strategy. |
| B. Portfolio Intelligence | **Mostly exists.** Geography (with reported vs estimated labels), currency (hedge-aware), asset class, costs already ship. Genuinely new: **sector exposure, holdings overlap, concentration**, all blocked on ETF constituent data (§5.4). |
| C. Market Pulse | **Fold into Performance** as one small card (drawdown from high, volatility, price vs 1-year range for *your* ETFs). A whole section risks encouraging the short-term watching you want to avoid. |
| D. Strategy Lab | **One-off experiment**, then archive (§5.5). |

Recommended shape: **Compass with three blocks**: *This month's contribution*, *Exposure & overlap*, *Strategy lab (experiment)*. Market Pulse stays in Performance.

### 5.2 A. Smart Monthly Contribution: methodology

Inputs you set: monthly amount; target weights for **eligible** assets; which assets are eligible; minimum order size; fees.

Deterministic algorithm (no LLM):

1. Portfolio value *V* = all holdings today (BPI funds included, so total exposure is right).
2. Targets: weights over the whole portfolio. [Decision needed: targets at ETF level or at exposure level, e.g. "60% world equity"? See §8.]
3. After contributing *C*, the ideal value of eligible asset *i* is `w_i · (V + C)`. Its **gap** is `max(0, w_i·(V+C) − v_i)`.
4. Allocate *C* to gaps by **water-filling**: fill the largest underweights first until *C* is used, never selling.
5. Round to the broker's minimum order / fractional-share rules, subtract fees (T212 commission, FX fee), show the leftover.

**Simple gap-fill vs formal optimization:** minimising squared drift with `x ≥ 0` and `Σx = C` has exactly this water-filling solution when assets are independent. A quadratic-programming solver adds nothing for 4 eligible assets. I recommend the simple, fully explainable version, and would only revisit if you add many assets with cross-constraints. [Confirmed reasoning; no solver needed.]

Edge cases to define with you: a target the BPI funds already overshoot; contribution too small to close any gap; fees larger than the benefit of a split.

### 5.3 Fees
The `brokers` table already has `etf_commission`, `fx_fee_pct`, `fractional_etfs` (queried by the Simulator). [Confirmed] The actual Trading 212 values for your account should be entered/verified, not assumed.

### 5.4 B. Intelligence: data requirements
- **Overlap needs constituent-level data for each ETF.** Sources: issuer holdings files (UBS, Xtrackers, SPDR publish them; no API, manual download or scrape), or EODHD fundamentals for ETFs (top holdings + sector/country weights; a higher plan tier than EOD prices) [Assumption: confirm tier and cost]. 
- A cheap first version without constituents: compare **country and sector weights** of your ETFs (index factsheet level). It is an **estimate** and labelled so, consistent with the existing "reported vs proxy" convention.
- Expect large known overlaps: MSCI World is ~70% US; World Quality is a subset-tilt of World; an S&P 500 ETF would sit almost entirely inside World. [General knowledge, to be quantified once data exists.]
- Your BPI funds: look-through already exists (130 classified positions), so overlap with their ETF holdings is partly measurable now.

### 5.5 D. Strategy Lab: feasibility and my recommendation
Backtestable on daily history: (1) first trading day, (2) fixed other day, (3) split across two weeks, (4) buy after a decline with a **mandatory deadline**, (6) perfect hindsight as an upper bound. (5) "AI/rule-based timing" is the only one I advise against: any rule is already (4); an LLM adds cost and unverifiable claims.

Method: monthly contributions on index proxies and on your own ETFs; metrics: final value, units, average price, XIRR, **cash waiting time**, fees; **walk-forward / out-of-sample** split; report the *difference vs strategy 1*, with caveats about regime and sample length.

**My expectation (general research, not your data):** the difference between sensible timing rules and a fixed date is small relative to ordinary market variation, waiting for dips usually loses to investing sooner because markets rise most of the time, and hindsight is unattainable. **Recommendation: run it once on long history; if the best achievable rule beats "first trading day" by an immaterial margin (my suggested threshold: under ~0.2% per year), keep a fixed day and do not ship an ongoing timing system.** The engine built today covers rules 1, 2, 4 and 6; 3 and XIRR/fees would be additions.

---

## 6. AI architecture

| Question | Answer |
|---|---|
| Does Compass need runtime AI? | **No.** Allocation, overlap, drawdown, backtests are deterministic and should stay in tested JS modules. |
| Where does AI add value? | Turning computed numbers into a short plain-language note ("this month's top-up closes most of the emerging-markets gap; your US exposure is 54%"), summarising what changed since last month, flagging stale data. |
| How? | One **on-demand** button → an Edge Function sends **only the computed metrics (~1–2 KB)**, never holdings history or code → result cached by input hash and month. |
| Cost | [Assumption] On the order of **cents per month** at a few generations a month with a small model; verify against current pricing before building. |
| Not for | Calculations, timing predictions, anything where a wrong number matters. |
| Claude Code vs runtime AI | **Claude Code is a development tool** (writes and reviews this code). **Runtime AI** would be a separate API integration with its own key and cost. The site works fully without the second. |

---

## 7. Implementation roadmap

| # | Item | Size | Depends on | Benefit |
|---|---|---|---|---|
| 1 | **Fix the triple load** (single auth bootstrap; memoise/deduplicate `getPortfolioDataAuto`; ignore repeat auth events) | S | none | ~⅔ fewer requests and renders on 5 pages |
| 2 | **Simulator request diet** (deduplicate in-flight price loads, fetch rates once, lazy-load the Top-up card on open, fix my empty-table check) | S | none | 148 → ~15 requests |
| 3 | **Resilience**: timeouts + friendly error states; self-host supabase-js (removes the CDN single point of failure and the mock-fallback hazard); `defer` scripts; font `display=swap` | S–M | none | Page loads even when something is down |
| 4 | Page the `valuations` query | S | none | Prevents silent truncation |
| 5 | Reconcile ETF listing/prices with Trading 212; then `sync-trading212` Edge Function (read-only) | M | your T212 API key, decision on key scope | Units/trades automatic, trusted prices |
| 6 | BPI: value = units × monthly NAV | S | units (you gave them) | Fewer typed numbers |
| 7 | **Compass v1: Smart Monthly Contribution** | M | targets, monthly amount, fees (§8) | The core new feature |
| 8 | Exposure & overlap (country/sector first, constituents later) | M–L | ETF holdings data source | Real overlap numbers |
| 9 | Strategy Lab experiment, then decide | M | long history (paid month or CSV) | Evidence for a go/no-go |
| 10 | Rationalisation (§3): remove stubs, dead functions, robotics universe, mock path | S–M | **your approval, item by item** | Less code, fewer calls |

I suggest approving **1–4 first**: low risk, no new features, and they address the slowness directly. Then 5–7.

---

## 8. Open questions and what I need from you

**Decisions**
1. Approve items 1–4 (performance and resilience) as the first implementation step?
2. Remove the robotics/AI thematic research universe and its cron/API usage? (§3)
3. Broker Comparison and "coming soon" stubs: simplify/remove?
4. Target allocation: weights per ETF, or per exposure? Your numbers? Monthly amount?
5. Do you plan to add an **S&P 500 ETF**? (You mentioned S&P 500 exposure; none of your four ETFs is one.)
6. OK to pay one month of EODHD (~$20) for long history, or prefer a free CSV?

**Information**
7. Trading 212: account type (Invest or ISA), and in the T212 app which **exchange and currency** each ETF shows. Is a read-only API key option available when you create the key? [I could not confirm this from the docs.]
8. Which Supabase plan are you on, and has the project ever been paused? [Relevant to the 830 ms cold starts.]
9. What is the **Capital** page for, and do you use it?
10. Which parts of the Simulator do you actually use?

**A 30-second signed-in test (to validate §2.2-B and signed-in speed)**
Open the site signed in, open the browser console, and run:

```js
performance.getEntriesByType('resource').filter(r => r.name.includes('supabase.co/rest')).length
```

Then switch to another tab for a minute, come back, and run it again. If the number jumps, the auth-event reload is real. Paste both numbers.

---

### Sources used
- Trading 212 API: [docs](https://docs.trading212.com/api.md), [limitations](https://docs.trading212.com/api/section/general-information/api-limitations), [instruments](https://docs.trading212.com/api/instruments.md), [positions](https://docs.trading212.com/api/positions.md)
- EODHD: [plans](https://eodhd.com/help/plans), [pricing summary](https://apis.io/plans/eodhd/eodhd-plans-pricing/)
- Twelve Data: [overview](https://twelvedata.com/docs/introduction/overview)
