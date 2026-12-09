# Phase 2 findings (2026-12-09)

Legend: **[Confirmed]** verified by me from data or an official source; **[Measured]** a number I measured; **[Assumption]** reasoning I could not verify; **[Decision]** needs your input.

## A. Performance and reliability validation

| Check | Result |
|---|---|
| Versioning | [Confirmed] The old `?v=N` was manual and the server ignores it, so an old cached HTML page could load NEW scripts after a deploy. Now: `node scripts/stamp-version.cjs` writes one content-hash build id into every HTML page, every `?v=`, and `js/version.js`; `version.js` detects HTML/script mismatch, reloads once bypassing the cache, then shows a notice. Tested with a deliberately mismatched page. Re-running without changes changes nothing. |
| Real library failure | [Confirmed] Removed the self-hosted supabase file and loaded the pages: Overview/Performance show "Portfolio data unavailable: The database client library didn't load", no numbers. Simulator showed a misleading "Supabase isn't configured" -> fixed everywhere to show the real reason. |
| Logout / user switch | [Confirmed by simulation] Driving the auth callback: a token refresh keeps the cache; sign-out clears private data AND the public sessionStorage entry; switching user clears everything and the new user cannot receive the old user's entry (cache is keyed per user id). Private data is never written to browser storage (0 keys). I cannot sign in as you: your post-deploy test is `docs/post-deploy-test.md`. |
| Stale never shown as current | [Confirmed] Cached data is returned only within 5 min (public) / not across pages (private). A failed load shows the last verified copy with its load time in a banner; with no copy: explicit "unavailable". The cache returns copies, so page code cannot alter later loads. Tested by forcing an outage. |
| Calculations unchanged | [Measured] The complete public data object (230,510 bytes) has an identical SHA-256 on the live (old) site and my build, before and after removing `repository.js`. Paging: pages of 37 vs 1000 rows give an identical series (339 rows, no duplicates). The signed-in path I cannot hash; it uses the same functions, and the only change is that valuations/transactions are now read in full pages ordered by `date, created_at, id` (the order its consumer sorts by anyway). Unit tests (simulator, timing) pass. |

**New finding, fixed:** `js/repository.js` was a hand-typed mock of your REAL portfolio (BPI Dinâmico 335.44, UBS/Avantis/... holdings and values) served publicly on GitHub Pages, contradicting "signed-out shows only percentages". Nothing used it any more, so I deleted it (`xirr` moved to `calculations.js`). **[Decision]** It remains in git history; if the repository is public, anyone can still read old versions. Rewriting history is your call (I would not, unless you consider those figures sensitive).

### Can private data be reused across pages without persistent storage?
Each page is a full reload, so memory is lost on navigation. Options:
1. **In-memory only (current).** Private pages refetch (~6 queries + per-security calls). Safe. Cost: one load per page.
2. **sessionStorage.** Survives navigation, dies with the tab, but is readable by any script on the origin and can be restored from disk by the browser's "reopen tabs". Encrypting it needs a key stored in the same browser, so it adds little. **Not recommended** given your rule.
3. **Single-page navigation** (keep one document, swap content). Would keep data in memory only, but is a rewrite of every page. Not justified.
4. **Back/forward cache.** The browser restores the whole page from memory on Back/Forward at no cost; I found no `unload` handlers blocking it. [Assumption: not verified signed in.]
**Recommendation:** keep (1)+(4). Public data (percentages only) is the only thing cached persistently. Eight-to-twenty parallel requests per page is acceptable.

## B. Remaining performance opportunities

* **Scripts per page** [Measured, static analysis]: pages already load different sets (9-21 scripts, 380-1045 KB raw, 110-307 KB gzip). Only three clear waste items existed: `charts.js` on Activity and Simulator (unused), pdf.js (320 KB) on every Data Hub visit, Tesseract (done earlier). Fixed. Data Hub 1045 -> 733 KB.
* **Dead code** [Measured]: a symbol scan finds only 3 unreferenced top-level names (`closeAuthModal`, `closeDrawer`, `__sim` test hook) - negligible. The big dead item was the mock (removed, -31 KB).
* **`defer`/dynamic import** [Assumption, with reasoning]: scripts already sit at the end of `<body>`, so deferring changes almost nothing; first paint is ~300 ms locally. `shell.js` (100 KB) and `calculations.js` (95 KB) are used by every page; splitting them is a refactor with unclear gain. **Not recommended now.**
* **8 requests -> 1-2 RPCs:** gain is at most ~200 ms on the first (cold) public view, since the requests already run in parallel (slowest ~0.6 s) and the 5-minute cache removes them on later pages. It would add one more SECURITY DEFINER function to audit (all public exposure in one place: a pro for audit, a con for blast radius), a harder-to-test SQL JSON builder, and loses partial caching. One real pro: a single consistent snapshot instead of 8 reads that could straddle an update. **Not worth it today;** revisit if public cold load becomes a problem.

## C. Valuation reconciliation

### Identities (exchange line and currency are what EODHD prices)
| Ticker | Full name | ISIN | Exchange / trading ccy | Fund ccy | Reference index | Source |
|---|---|---|---|---|---|---|
| UETW | UBS Core MSCI World UCITS ETF (USD) A-acc | IE00BD4TXV59 | Xetra / EUR | USD | MSCI World (net return) | [Confirmed] factsheet + DB |
| AVWS | Avantis Global Small Cap Value UCITS ETF USD Acc | IE0003R87OG3 | Xetra / EUR | USD | **None: actively managed** (DB's "MSCI World Small Cap Value" is only a reference) | [Confirmed] justETF/Deutsche Börse |
| XDEQ | Xtrackers MSCI World Quality UCITS ETF 1C | IE00BL25JL35 | Xetra / EUR | USD | MSCI World Sector Neutral Quality | [Confirmed] DWS factsheet |
| SPYM | SPDR MSCI Emerging Markets UCITS ETF | IE00B469F816 | Xetra / EUR | USD | MSCI Emerging Markets | [Confirmed] ticker/ISIN/EUR line. Distribution policy conflicts between sources (justETF: accumulating) - not relevant to prices, but check before relying |

**There is no S&P 500 ETF in your records** [Confirmed from the DB]. If you hold or plan one, it is not recorded. **[Decision/Question]**

### The 2026-09-30 discrepancy is a DATE error, not a price/FX/adjustment problem [Confirmed]
Portfolio reporting currency EUR; trading currency EUR (Xetra); account currency of the buys EUR; so **no FX is involved** (FX rate = 1). `adjusted_close` is null for recent rows and equals `close` for the older ones, so adjusted-vs-unadjusted is not a factor here (still: use unadjusted close to reconstruct historical market values; adjusted only for returns).

| Ticker | Units (since 4 Aug) | Recorded "30 Sep" | Close 30 Sep | Calc 30 Sep | Diff vs 30 Sep | Close **9 Oct** | Calc 9 Oct | Diff vs 9 Oct |
|---|---|---|---|---|---|---|---|---|
| UETW | 2.02649644 | 83.13 | 40.245 | 81.56 | +1.57 (+1.93%) | 41.023 | 83.13 | 0.00 |
| AVWS | 1.57666535 | 39.92 | 24.845 | 39.17 | +0.75 (+1.91%) | 25.32 | 39.92 | 0.00 |
| XDEQ | 0.30368214 | 25.00 | 80.34 | 24.40 | +0.60 (+2.47%) | 82.33 | 25.00 | 0.00 |
| SPYM | 0.18106921 | 16.89 | 92.204 | 16.70 | +0.19 (+1.17%) | 93.262 | 16.89 | +0.00 |

I tested every date from 28 Sep to 20 Oct: **2026-10-09 is the only date where all four match (within 0.02%, i.e. to the cent)**; the next best date is off by ~2%. Four independent matches at that precision rule out coincidence. So: units are correct, the instruments/listings are identical, the EODHD feed is accurate, and the values you typed as "30 Sep" were read from Trading 212 on ~9 Oct. (Entries `created_at` would confirm: Q1 in `supabase/migrations/_reconcile_etf_valuations.sql`.)

Why the percentages differ (1.2% to 2.5%): they are simply how much each ETF rose between 30 Sep and 9 Oct. Impact: the 30-Sep point overstates ETF value by about EUR 3.1 in total and moves ~EUR 3 of gain from October into September.

Also measured: buy execution prices were 0.7-1.1% below that day's close (UETW 39.477 vs 39.809 ...), normal for intraday fills; the ETF positions never changed after 4 Aug.

**Nothing has been overwritten.** Options **[Decision]**: (a) leave as is and annotate; (b) re-date the four rows to 2026-10-09 (they are correct observations of that day); (c) replace the 30 Sep values with units x close and keep the typed ones as 9 Oct. I recommend (b)+(c): the facts are preserved and both dates become right. Before choosing, please run `supabase/migrations/_reconcile_etf_valuations.sql` (read-only) and send me the two result tables: it checks every other valuation row the same way (e.g. 30 Aug, 31 Oct, 29/30 Nov), which I cannot read myself because valuations are private.

## D. Trading 212 API (read from docs.trading212.com and the API Terms of 12 Nov 2026)

**Confirmed**
* Auth: API key + secret (HTTP Basic). Keys are created in the app (Settings > API (Beta)); revocation is immediate; optional IP restriction.
* Account types: **Invest and Stocks ISA only** (SIPP not supported). Single (primary) currency per account.
* Scopes seen in the API's error messages: `account`, `portfolio`, `history:orders`, `history:dividends`, `history:transactions`, `metadata`. The help centre says a key can be limited to viewing data or also allowed to place orders, and the Terms say Invest/ISA data is read-only unless orders are granted. **Not confirmed:** the exact checkbox names. You can check this yourself (the permission list on the key-creation screen) without creating a key.
* Endpoints (GET): `/equity/positions` (quantity, average price paid, current price, ISIN, ticker, currency, cost and value in account currency; 1 req/s), `/equity/account/summary` (cash, invested, total; 1/5 s), `/equity/history/orders` (fills with price, quantity, FX rate, fees/taxes; cursor paging, 50/page, 20/min), `/equity/history/dividends`, `/equity/history/transactions` (DEPOSIT, WITHDRAW, FEE, TRANSFER, INTEREST; has a `time` filter), CSV report export (`POST /equity/history/exports`, then list), instrument metadata (1/50 s). Rate limits are per account.
* **No endpoint for currency conversions.** FX appears only as `fxRate` on each order fill and as the conversion fee in fill taxes.
* Cost: nothing in the docs or the Terms mentions a fee [Confirmed absence; not an explicit "free"].
* Terms: the API is "beta"; **personal use only, "for testing purposes"**; no algorithmic trading and no commercial/asset-management services (your use qualifies as personal); Market Data from the API must not be redistributed, published or displayed to third parties.

**Not confirmed:** how far back history goes; whether orders/dividends can be requested "since a date" (only `time` on transactions; orders/dividends use a cursor); the Terms' "testing purposes" wording could allow Trading 212 to change or cut access; the exact order-placement scope.

**Implications for your requirements**
* Read-only: achievable by choosing only the viewing scopes; I would also verify, once, that a key made that way gets 403 on order endpoints (a harmless test against `POST /orders/market` with an invalid body is NOT acceptable to me; instead confirm by the key's permission list). **[Decision]** you generate it, never me.
* Credentials server-side: store key and secret as Supabase Edge Function secrets (never in the DB, frontend or git). **IP restriction is not available at zero cost**: Supabase/GitHub egress IPs are not fixed. So risk control = read-only scopes + secret in server vault + ability to revoke instantly.
* Public site: do not show T212-sourced data signed-out (Terms 7.1e). The signed-out view shows only percentages derived from your own records; keep it that way.

### Proposed architecture (not built; needs your review)
1. Edge function `sync-trading212` (service role + secrets). Steps: fetch positions, account summary, orders history, transactions history, dividends; write into new insert-only tables `broker_sync_runs` (start, end, status, counts, error), `broker_events_raw` (broker, external_id UNIQUE, payload, fetched_at), and map new events into the existing `transactions` using the external id as the idempotency key (unique index `(source, external_id)`), `units` filled from the fill.
2. Idempotent: upsert on external id; never updates or deletes existing rows. Partial failure: each endpoint recorded separately; a run is "partial" and the last-success timestamp advances only per successfully completed endpoint.
3. Incremental: orders/dividends walk newest-first until an already-known external id is met; transactions use `time` = last success minus a 2-day safety overlap (dedup by id).
4. Triggers: one pg_cron run per day (same pattern as the existing five jobs) **plus** a Data Hub "Sync now" button (authenticated user only). Daily prices stay with EODHD; T212 positions are a cross-check, not a price source.
5. Read-only: the function code contains only GET calls (a test asserts no non-GET request and no `/orders` POST path exists).
6. Surface: Data Hub shows "last successful sync <timestamp>", last run status, and any unmatched instrument (ISIN not in `securities`) for your approval instead of auto-creating securities (the duplicate-BPI incident is why).

### API vs hybrid vs CSV
| | Fully automatic API | Button in Data Hub | CSV import (exists today) |
|---|---|---|---|
| Effort/month | none | 1 click | export + upload (~2 min) |
| Risk | beta API, keys on server | same | none, no credentials |
| Gets positions/cash snapshot | yes | yes | no |
| Gets FX/fees | per fill | per fill | yes (CSV has them) |
| Recurring cost | none | none | none |
**Recommendation (hybrid):** daily scheduled sync + "Sync now" after a contribution, with CSV as the permanent fallback. Honest incremental value of the API over CSV for one contribution a month is small (saves ~2 minutes and the typing of units); the strongest gains are the units and fill price captured exactly, and the cash/positions cross-check. **[Decision]** whether that justifies a beta-API dependency; nothing is built until you approve.

## E. BPI funds

**Confirmed**
* BPI publishes the latest unit value of each of your funds on its public **Cotações** page (Fundos de Investimento tab): on 9 Dec it showed **BPI Dinâmico 13,46983 (03-12-2026)** and **BPI Universal 13,93550 (03-12-2026)**. DECO Proteste shows the same Dinâmico figure (13,47).
* Your units x those values: Dinâmico 25.2617 x 13.46983 = EUR 340.26; Universal 18.038 x 13.9355 = EUR 251.37.
* The fund documents (3 Jun 2026): the unit value is calculated every business day and published daily through the CMVM information system and on bancobpi.pt. **Subscriptions are priced at the unit value of the day the order is placed, calculated on the second business day after** (you don't know the price when ordering). Liquidation D+2 subscribe / D+5 redeem.
* Three dates therefore exist and should be stored separately: **valuation date** (the column "Data"), **published date** (about 2 business days later), **retrieved date** (when we read it).
* No API, CSV, JSON or XML was found. The Cotações table is rendered by the bank's web platform. The BPI Universal ISIN is not stated on the pages I read [unconfirmed].

**Not confirmed:** the terms of use for automated reading of bancobpi.pt (I did not find a published policy), and whether the CMVM site offers a machine-readable feed (its page returned empty content to my fetcher).

**Options (increasing automation)**
1. **Paste box in Data Hub (recommended first):** copy the Cotações fund table (select, copy, paste); the app parses the rows for your held funds, stores `unit_value`, `valuation_date` (from the table) and `retrieved_at`, and writes value = units x unit value into `valuations` with `source = 'BPI Cotações'`. ~15 seconds a month, zero scraping risk, exact dates.
2. Scheduled read of the Cotações page by an edge function. Works today but is fragile (page markup) and its terms are unverified.
3. CMVM SDI feed: unverified; needs a browser-level investigation.
**[Decision]**: option 1, then revisit 2/3 only if the monthly paste is annoying.

## F. Decisions I need from you
1. Reconciliation: option (a), (b) or (c) for the four "30 Sep" rows, after you run the read-only SQL.
2. Do you hold/plan an S&P 500 ETF? (none recorded)
3. T212: proceed to build the hybrid sync? Please look at the key-creation screen and tell me the exact permission checkbox names (no key needed).
4. BPI: paste-box first?
5. git history still contains the old mock portfolio file: leave it, or rewrite?
6. Push/deploy: not done. 13 commits are local (not pushed).

## G. Still to do (your order)
Centralised data architecture proposal (partly above: Supabase as source of truth; EODHD daily cron; T212 + BPI as sources with per-row source/date/retrieved), feature rationalisation audit (Capital, Simulator and the rest), Compass methodology, timing research.
