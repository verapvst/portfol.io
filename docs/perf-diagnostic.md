# `?perf=1` - performance diagnostic

Measures where time goes on any page, with your real (signed-in) data. It only
measures: nothing about how the site works changes, and it is off by default.

## How to use
1. Open any page with `?perf=1`, e.g. `performance.html?perf=1`. It stays on
   across pages until you open one with `?perf=0` (or press **Turn off**).
2. Sign in, let the page finish, click the **Perf** pill (bottom right).
3. **Copy report** and paste it in the chat.
4. Repeat for the pages that feel slow (Overview, Performance, Portfolio,
   Transactions, Data Hub). Note whether the wait is before anything shows
   (blank screen) or after the page appears.
5. **Cold reload** clears the in-page data cache and reloads, to measure a
   first visit; a plain reload / moving between pages shows the warm case.
   The report says which one you got ("data came from cache").

## What the report contains
Timeline (first byte, first paint, DOMContentLoaded, load), the data-load phases
(sign-in check, portfolio lookup, queries, calculations, drawing), main-thread
long tasks, file counts/sizes, and every request to the database or edge
functions (start, server wait, download, size, status). No money amounts, names
or ids - safe to share. Each response body is read once extra to measure its
size (the only side effect).

## Notes
- Private (signed-in) data is cached in memory only, so every page navigation
  re-runs the full load; the report will show whether that is the bottleneck.
- `js/version.js` loads `js/perf.js` only when the mode is on; `pfMark()` calls
  elsewhere are no-ops otherwise.
