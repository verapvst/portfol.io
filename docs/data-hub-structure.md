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
   - **BPI** - *manual, weekly*. Status: last recorded value, how it was entered,
     data sources. Actions: Weekly Check-in (scoped to BPI, one click to show
     all accounts), BPI Screenshot. Advanced: Manual Update (BPI holdings),
     Import fund factsheets (jumps to Research documents).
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

## Not done (needs a decision)
Reducing BPI's manual work further (e.g. units x fund price instead of typing
values) - see the open "BPI paste-box" question.
