# Data Hub - structure (by account, then data type)

Goal: the Data Hub is a place to see and manage how data gets in, per account,
not a list of manual-entry forms.

## Layout
0. **What updates itself** (below the strip): one table - Automatic (Trading 212,
   ETF prices, ETF holding values, S&P 500 / Nasdaq-100, Treasury yields, CPI)
   and Manual (BPI fund values, fund facts/costs), each with when it runs, last
   update, status and a link to the manual option. Rows are fixed in
   `js/data-hub-accounts.js` (AUTOMATIC / MANUAL); dates and status are live.
   The schedules shown are the cron times in the migrations; "ETF holding
   values" shows "not scheduled yet" until `derive-etf-valuations-weekly` has
   written a value.
1. **Data status** (top): one chip per source - BPI, Trading 212, Market data -
   with a dot (green = up to date, red = needs attention, grey = unknown /
   signed out). Clicking a chip jumps to its section. No money amounts.
2. **Accounts** - one section each, everyday actions visible, "Advanced" collapsed:
   - **BPI** - *manual values, documents downloaded for you*. Top to bottom:
     status (last recorded value, how it was entered, data sources); **Documents
     from BPI** (one block per fund: factsheet + detailed portfolio, with its own
     "Check for new version" - already latest: says so, nothing happens; newer:
     opens it in the import screen ready to Load to Database); actions: Weekly
     Check-in (scoped to BPI), BPI Screenshot; **Import documents by hand**
     (collapsed; the same drop zone and pipeline, moved here from "Shared data"
     because it only ever handled BPI PDFs); Advanced: Manual Update.
   - **Trading 212** - *read-only API*. Status: last sync, mode (preview /
     writing), per-source last read (positions, orders, dividends, cash
     movements, account summary), "Sync now", items waiting for review and unit
     mismatches (shown only when present). Collapsed: sync details / recent
     runs. Advanced: Trading 212 CSV import and Manual Update (fallbacks).
     The header badge says "Automatic - daily" only if a scheduled (cron) run
     happened in the last 36 h; otherwise "daily schedule not active".
3. **Shared data** - not tied to one account: Benchmarks (weekly update;
   "where each value came from" collapsed), Market prices & rates (the
   freshness table, collapsed, with the status badge always visible), Research
   documents (factsheet/PDF import, collapsed; opens itself when you drop files).

## What happened to "Update Portfolio"
It was one card with four methods that all ended in `recordValuations()`.
Nothing was removed or rewritten; each method now sits under the account it
serves:

| Former method | Now |
|---|---|
| Weekly Check-in | BPI (primary). Scoped to BPI; toggle shows all accounts, incl. the whole-portfolio summary line |
| BPI Screenshot | BPI (primary) |
| Manual Update | BPI advanced, Trading 212 advanced (each lists that account's holdings; falls back to all if the account has none) |
| Trading 212 CSV | Trading 212 advanced (fallback now that the API sync exists) |
| *(Research import)* | Shared data; BPI advanced has a shortcut |

Rationale for scoping the check-in to BPI: Trading 212 holdings are valued from
the synced positions and ETF prices, so entering their values by hand is the
exception, not the weekly habit.

## Files
`data-hub.html` (markup), `js/data-hub.js` (actions, modals; `ACCOUNT_ACTIONS`
says which method sits where), `js/data-hub-accounts.js` (status strip + BPI
status; listens to the events below), `js/broker-sync.js` (Trading 212 card,
emits `dh:broker-state`), `js/data-freshness.js` (emits `dh:freshness-state`),
`css/data-hub.css`.

## Account matching
Sections are matched to accounts by name ("BPI", "212" - the same rule as
`_enable_trading212_sync.sql`). If a third account is added it needs its own
section; nothing is assumed.

## BPI automation - what was found (2026-12-09, web search, not tested)
- No official public BPI developer API for individuals was found.
- PSD2 aggregators (GoCardless Bank Account Data, Tink, ...) list BPI, but PSD2
  covers payment accounts (cash, card transactions), not investment-fund
  positions; a third-party connector page says investment coverage for BPI is
  not established. So cash could be automated, the fund values probably not.
- Aggregator consent must be renewed periodically (PSD2), and it adds a vendor.
- Better lead: fund value = units (from your recorded buys) x the fund's unit
  price. BPI funds have ISINs (PT...) but no price-provider symbol yet; whether
  EODHD (already used) carries them is untested.

### Update: BPI documents are directly downloadable (tested 2026-12-09, BPI Universal)
- `https://www.bancobpi.pt/contentservice/getContent?documentName=PP_WCS01_UCM...`
  returns the PDF to a plain GET (HEAD requests and the fund *page* itself are
  blocked by Cloudflare; the page is not needed). Two documents per fund: the
  monthly factsheet (`...-FM-<ISIN>-...pdf`, reference 2026-10-31) and the
  detailed portfolio (`...-Carteira Detalhada-<ISIN>-...pdf`, as of 2026-10-31).
- The app's existing parsers (js/importer) ran unchanged in Node with pdf.js on
  both files: fund name, reference date, 17 holdings.
- The detailed portfolio contains net assets (20,822,760.02) and units in
  circulation (1,540,181.56) -> unit value 13.5197 at 2026-10-31. So fund value
  = units held x that, month-end, with no typing.
- KNOWN BUG (not fixed yet): holdingsReportParser parses `fund_totals` and
  `units_outstanding` with the US-format parser, but this document prints them in
  European format, so it reads 20.822 and 1.54. Harmless today (unused), must be
  fixed (format-aware parse) before relying on it.
- Unverified: whether the documentName stays the same each month (always the
  latest) and whether the download works from Supabase's servers (Cloudflare).

## Not done (needs a decision)
Reducing BPI's manual work further (e.g. units x fund price instead of typing
values) - see the open "BPI paste-box" question.
