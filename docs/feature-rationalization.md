# Feature rationalization review

Status: **proposal only. Nothing has been removed or changed by this review.**
Every "remove / merge" below needs your decision first.

Labels: **[Confirmed]** = read in code/data today. **[Measured]** = a number I
counted. **[Judgement]** = my opinion about value. **[Unknown]** = I can't see it
(private tables, your usage).

Your holdings (for context): global equity ETFs (UBS World, Avantis small-cap
value, Xtrackers World Quality, SPDR EM), BPI funds (Dinâmico, Universal), a
Trading 212 account. You hold no S&P 500 product and do not plan to
(decision of 2026-12-09), so S&P 500 is only ever a *benchmark*, never a holding.

Size context [Measured]: ~15,500 lines of JS across 30 files. The three largest
page scripts are `data-hub.js` (1,969), `simulator.js`+engine+timing (~1,840 in
total), `performance.js` (672).

## 1. Page-by-page

Questions: what is it for / which investment question does it answer / is it
relevant to a long-term investor / does it duplicate something / maintenance cost.

| Page | Question it answers | Long-term relevance | Overlap | Cost | Verdict |
|---|---|---|---|---|---|
| **Overview** (Performance chart, Insights, Allocation, Top Holdings, Health) | "How am I doing, at a glance?" | High | Insights/Top Holdings/Allocation repeat Holdings; the chart repeats Performance | Medium | **Simplify** (see 2.1) |
| **Holdings** | "What do I own and how is it spread?" | High | Overlaps Overview cards | Medium | **Keep** |
| **Performance** | "How have I done vs benchmarks?" (TWR, XIRR, annual returns, risk) | High | Overview chart | Medium-high | **Keep**; "Strategy" banner is one static sentence (harmless) |
| **Capital** | "How much did I put in, what is it worth?" | Medium | Net contributions / invested capital / gain repeat numbers already on Overview + Performance; the value chart is the only unique element | Low (202 lines) | **Merge** (see 2.2) |
| **Activity** | "What is due / what was recorded?" | Medium (monthly routine) | Recent-activity feed overlaps Transactions | Medium | **Keep, trim** (see 2.4) |
| **Accounts** | CRUD for accounts | Needed | none | Low | **Keep** |
| **Transactions** | Ledger | Needed | none | Medium | **Keep** |
| **Costs** | "What do I pay in fees?" | **High** (fees are the one thing a long-term investor controls) | none | Medium (614 lines) | **Keep** |
| **Securities** + detail | Catalogue of what exists (funds/ETFs) | Medium | Partly Simulator universe | Medium (952 lines) | **Keep, but review contents** (see 3) |
| **Broker Comparison** | "Where should I hold?" | Low now (you already chose brokers) | none | Low (200 lines, static seed) | **Candidate to remove** (decision) |
| **Data Hub** | Every way data enters | High | Several entry methods overlap | **High** (1,969 lines) | **Simplify as automation lands** (see 2.5) |
| **Simulator** | See 2.3 | Mixed | Mixed | **Highest** | **Split / reduce** |
| **Coming-soon stubs** (Risk, Benchmarks, Market Data, Settings) | Placeholders | None yet | Risk/Benchmarks duplicate Performance | Low, but 4 nav entries promise features | **Remove the 3 that Performance already covers** (decision) |

## 2. Detail on the ones that need a decision

### 2.1 Overview
Six cards; three (Insights, Top Holdings, Allocation) restate Holdings.
**Proposal [Judgement]:** keep headline performance, a one-line health/freshness
status and links; drop duplicated tables. Needs your OK because it's the front page
(and the visual identity you asked me to preserve - maps stay).

### 2.2 Capital
**[Confirmed]** All Capital numbers are the same fields Performance/Overview read
(`analytics.performance`), by its own header comment. Unique: the raw € value
chart (indexed for visitors) and the contributions list.
**Proposal:** fold both cards into Performance as a "Capital" section and delete
the page (nav entry, `capital.html`, `capital.js` 202 lines). No data or maths changes.
**Alternative:** keep as is; it is cheap. This is clarity, not cost.

### 2.3 Simulator (7 cards in one page)
| Card | Investment question | Verdict |
|---|---|---|
| Data freshness | "Is my data stale?" | **Move to Data Hub** (that's where you act on it); the Sync card already shows freshness for T212 |
| US rates | Treasury yields + inflation | **Remove from the page** [Judgement]: you hold no Treasuries; it only exists to feed model inputs, which can stay internal. Feeds (cron) are independent of the card |
| Robotics market outlook | Published robotics market projections | **Remove** [Judgement]: not connected to any holding (see 3) |
| Simulate a trade | "What would buying X do to my portfolio's risk/Sharpe?" | **Keep only if you use it.** It's CAPM/ERP based, i.e. built on *assumed* returns; the outputs look precise but rest on an assumption you set. Largest single maintenance item |
| Top-up timing | "Does the day I buy matter?" | **Your one-off research question** (postponed). A page-resident backtest is the wrong home; run once, record the conclusion, then remove the card |
| Top-up tracker | Shares bought each top-up, average cost | **Keep** (real, from your transactions); better placed on Holdings/Transactions |
| Guided suggestions | "Which security should I add?" | **Decision.** Deterministic model (no AI, no runtime cost) but it ranks securities, which is the closest thing in the app to a recommendation signal; it's also only meaningful over the research universe. I'd remove unless you actively use it |

If all "Remove/Move" were accepted: Simulator becomes *Simulate a trade* + moved
tracker, and `simulator.js`, `timing*.js` shrink by roughly two thirds [Judgement,
not measured].

### 2.4 Activity
"Updates due" is useful for the monthly routine and will matter *less* once T212
sync and EOD prices fill values automatically. "Recent activity" duplicates
Transactions. **Proposal:** keep "Updates due" (it will shrink to BPI only),
drop the feed. Revisit after sync is live.

### 2.5 Data Hub
Entry methods today: Weekly Check-in, Manual Update, T212 CSV, BPI screenshot OCR,
benchmarks (weekly modal + auto), PDF research import (Tesseract + pdf.js).
Once the T212 sync is live, **T212 CSV and Weekly Check-in for ETFs become
fallbacks**. The OCR/PDF research import is the most code and the least tied to
holdings (research data). **Proposal:** don't remove anything until sync has run
cleanly for a month; then reassess. [Judgement]

## 3. Robotics / AI thematic universe: dependency check
Your rule: removable **only** if not connected to holdings, transactions or
essential functions.

**[Confirmed] What exists**
- 11 ETFs in `securities` with a `theme`: 5 "Robotics & Automation" (Global X, iShares A&R, KraneShares, L&G ROBO, WisdomTree Physical AI), 3 "AI & Robotics-adjacent" (Amundi, WisdomTree AI, Xtrackers AI), 3 "US Treasuries" (1-3y, 7-10y, 20+y) (migration `0039`).
- 5 of them have EODHD symbols -> the daily price job fetches them every weekday (cost: 5 extra API calls/day; no extra infrastructure).
- `market_projections`: 8 rows, all robotics (migration `0040`), shown only in the Simulator "Robotics market outlook" card.
- Code referencing them: Simulator (outlook card, theme filter in Guided suggestions, Treasury yield anchoring by theme "US Treasuries"), `timing.js` (lists *any* ETF with a symbol as a backtest source), `geoClassifier.js` (a string match), `_set_robotics_symbols_2026-10-12.sql` (one-off).
- The held ETFs (UBS, Avantis, Xtrackers Quality, SPDR EM) share the table but have no theme and do not depend on any of this.

**[Unknown - needs your check]** whether any `transactions`/`valuations` row points
at a research ETF. Those tables are private, so I can't see it. Run this
(read-only) and tell me the result:

```sql
select s.name, s.theme,
       (select count(*) from transactions t where t.security_id = s.id) as transactions,
       (select count(*) from valuations  v where v.security_id = s.id) as valuations
from securities s
where s.theme in ('Robotics & Automation', 'AI & Robotics-adjacent')
order by s.theme, s.name;
```

If every count is 0, the robotics/AI group has **no link to holdings**, and removal
is: stop the 5 daily fetches (clear their `data_provider_symbol`), delete the
Simulator outlook card and `market_projections` rows, remove the theme filter.
The **3 Treasury ETFs are a separate case**: they only feed the Simulator's CAPM
inputs; same answer as "US rates" above.
I would do that in separate commits, with a SQL that **deactivates rather than
deletes** (keeps history; reversible).

## 4. Summary of decisions needed from you

| # | Decision | My recommendation |
|---|---|---|
| D1 | Merge Capital into Performance, delete page | Yes (low risk, clarity) |
| D2 | Remove the 3 stub nav items (Risk, Benchmarks, Market Data) | Yes; keep Settings stub only if you plan it |
| D3 | Simplify Overview (remove cards duplicated on Holdings) | Yes, after D1 |
| D4 | Simulator: remove US rates + Robotics outlook cards | Yes |
| D5 | Simulator: keep or remove "Guided suggestions" | Remove (closest to a recommendation signal) |
| D6 | Simulator: keep "Simulate a trade" | Only if you use it |
| D7 | Top-up timing: run once as a one-off, record result, then remove | Yes (postponed per your order) |
| D8 | Broker Comparison | Remove unless you still compare brokers |
| D9 | Robotics/AI + Treasury research universe | Remove **after** you run the SQL above and counts are 0 |
| D10 | Activity "Recent activity" feed | Remove (duplicates Transactions) |
| D11 | Move "Data freshness" to Data Hub | Yes |

Nothing on this list is implemented. Tell me which D-numbers to proceed with and
I'll do each as its own commit (so any can be reverted individually). Maps and
the visual identity are untouched by all of them.

## 5. Implementation status (2026-12-09)

Approved by you and done, one commit each (revert any individually):

| Decision | Commit subject | Notes |
|---|---|---|
| D2 | remove the three "soon" nav stubs | Settings stub kept |
| D8 | remove Broker Comparison | `brokers` table kept (the trade ticket reads fees from it) |
| D10 | remove Recent activity feed | Activity now loads only valuations (2 fewer queries) |
| D5 | remove Guided suggestions | |
| D4 | remove US rates + Robotics outlook cards | yields/CPI still load for the model; `market_projections` table untouched |
| D11 | Data freshness moved to Data Hub | Simulator keeps a one-line summary + link |
| D1 | Capital merged into Performance | `capital.html` is now a redirect stub (old bookmarks) |
| D3a / D3b | Overview: Top Holdings card, then Insights card removed | separate commits; D3b is the judgement call |
| D6 | "Simulate a trade" kept as is | |

Not done:
* **D7** (Top-up timing): the card is still there. Removing it before the one-off
  research has been run would delete the only way to run it. Decision for you: run
  the research now (I can do it from public price data), or remove the card and
  skip it.
* **D9** (robotics/AI research universe): counts were all 0 (checked by you 2026-12-09). One-off SQL `_deactivate_robotics_ai_research.sql` written (deactivates, does not delete); waiting for you to run it. The 3 Treasury ETFs and `market_projections` are untouched.
