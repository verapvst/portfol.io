# Trading 212 sync - setup and operation

**Strictly read-only.** The function only sends GET requests to Trading 212
(history, positions, account summary). It cannot place, change or cancel an
order: there is no such code, and `tests/t212-sync.test.mjs` fails if any
mutating call or order-placement path is ever added. It never updates or
deletes your existing transactions or valuations.

Nothing below has been run yet - no deploy, no key. This is the plan to review.

## What it does each day
1. Reads positions + account summary (stored as snapshots), order history,
   dividend history and cash movements (deposits, withdrawals, fees).
2. Every event is stored once in `broker_events`, keyed by Trading 212's own id.
3. For each new event:
   * **matched** - you already have this transaction (typed by hand / CSV): it is
     linked, not duplicated (same account, type, security, date +-1 day, units
     within 0.01% - or amount for cash);
   * **pending** - genuinely new. In **preview mode (default) nothing is written**;
     it just waits in the list. With writing enabled it is inserted into
     `transactions` (`source = 'Trading 212 API'`, `external_id`, unique, so it
     can never be inserted twice);
   * **unmapped** - the ISIN is not in your Securities / no Cash security is
     set: listed with the reason, never auto-created (the duplicate-fund
     incident is why);
   * **ignored** - not a trade (stock split, interest): listed with the reason.
4. Cross-checks units at Trading 212 against your recorded units (Data Hub shows
   differences).
5. Writes a run record (status ok / partial / failed, counts, error) and the time
   of the last success **per data kind**. A failure of one endpoint gives a
   `partial` run; the other kinds still update.

Re-running is idempotent. History is re-read in full each run (order of the
API's pages is not documented; this is cheap at personal scale and safe because
of the unique ids).

## One-time setup (you do these; I never see the key)
1. **Trading 212 app -> Settings -> API (Beta)** -> accept the warning -> create a
   key. Choose only the *viewing* permissions: account data, portfolio, history
   (orders, dividends, transactions). **Do NOT tick the order/trading permission.**
   Leave the IP restriction on "unrestricted" (Supabase's outgoing IPs are not
   fixed; the protection is read-only scopes + server-side secret + you can delete
   the key instantly in the app). Copy the key and the secret (shown once).
   Please tell me the exact permission names the screen shows.
2. Run `supabase/migrations/0045_broker_sync.sql` in the SQL Editor.
3. Set function secrets (Supabase dashboard -> Edge Functions -> Secrets), or with
   the CLI: `supabase secrets set T212_API_KEY=... T212_API_SECRET=... SYNC_TOKEN=<long random string>`
4. Deploy: `supabase functions deploy sync-trading212 --no-verify-jwt`
   (the function authenticates callers itself: your session for "Sync now", the
   `SYNC_TOKEN` header for the daily job).
5. Run `supabase/migrations/_enable_trading212_sync.sql` step 1, fill the two ids
   into step 2 (creates the connection in **preview** mode).
6. Data Hub -> Trading 212 Sync -> **Sync now**.

## First run: what to check before enabling writes
* The four 4-Aug ETF buys (and the deposits) must show as **matched**. If they
  appear as pending instead, tell me - it means a field (units, amount, date) is
  not shaped as the docs say, and I fix the mapping before anything is written.
* "Units: Trading 212 vs your records" should be empty or explain itself.
* Look at the pending / unmapped list. Only then run step 3 of the enable SQL
  (`write_enabled = true`). You can switch back to preview any time.

## Daily schedule
Run `supabase/migrations/_schedule_sync_trading212.sql` (replace `<SYNC_TOKEN>`;
do not commit the edited copy). 07:15 UTC daily. Stop it with
`select cron.unschedule('sync-trading212');`.

## The full automatic chain (target)
| What | When | Where |
|---|---|---|
| ETF prices (EODHD) | nightly | cron `fetch-daily-prices-nightly` (active) |
| Trading 212 trades/dividends/cash/positions | daily 07:15 UTC | cron `sync-trading212` (`_schedule_sync_trading212.sql`) |
| S&P 500 / Nasdaq-100 (SPY/QQQ proxy) | Sundays 23:10 UTC | cron `fetch-benchmark-history-weekly` (active) |
| ETF holding values (units x close) | Sundays 08:00 UTC | cron `derive-etf-valuations-weekly` (`_schedule_derive_etf_valuations.sql`, preview first) |
New buys only reach Transactions (and so the derived values) once
`write_enabled` is on; until then the sync only reports them.

## Limits and costs
* Trading 212 limits are per account: orders/dividends/transactions history 20
  requests/min, positions 1/s, summary 1 per 5 s. The function waits 3.2 s between
  history pages and 5.2 s after positions. A run is ~25-40 s for a small history.
* Supabase edge-function invocations: one per day (+ manual). No cost beyond the
  existing plan. The Trading 212 docs and API Terms mention no fee.

## Terms of use to be aware of (Trading 212 API Terms, 12 Nov 2026)
Personal use only; API access is described as for "testing purposes" and is in
beta (it may change or be withdrawn); no algorithmic trading; Market Data from the
API may not be published or displayed to third parties - so **nothing sourced from
Trading 212 is shown on the signed-out view** (it only shows percentages computed
from your own records).

## Not verified (will be known after the first preview run)
Sign convention of `netValue`, unit of fee/tax quantities, whether history pages
are newest-first, how far back history goes, and the exact permission names. The
mapping is defensive and the preview run exists to expose any of these safely.

## Verified on 2026-12-09 (first preview run)
* The key's permission screen lists: Account data, History, History - Dividends,
  History - Orders, History - Transactions, Metadata, Orders - Execute, Orders - Read,
  Pies - Read, Pies - Write, Portfolio. **Turn on every read-only one; keep
  "Orders - Execute" and "Pies - Write" OFF.** (A first key with only "Account data"
  + the generic "History" returned HTTP 403 for positions and all three history
  endpoints: the three "History - ..." items and "Portfolio" are separate.)
* With the right permissions the run was **ok**: all five reads succeeded, 5 events
  **matched** the existing records, 0 pending, 0 unmapped, and units at Trading 212
  matched the recorded units. Nothing was written (preview mode).
* Still unobserved: how a genuinely NEW event (e.g. the next monthly buy) maps.
  Check the first one in preview before enabling writes.
