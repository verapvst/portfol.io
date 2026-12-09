-- Portfol.io - long DAILY history of broad-index proxies, for the Simulator's
-- "Top-up timing" backtest.
--
-- Why a new table: the app's real daily history is short. daily_prices holds
-- ~1 year for the four held ETFs (the EODHD free tier's own limit), and
-- benchmark_history holds monthly S&P 500 / Nasdaq-100 levels + a few weekly
-- SPY/QQQ rows - no daily. A "which day of the month should I buy" backtest
-- needs daily closes over years, so it must not be faked from monthly data.
--
-- These are market observations, not holdings: public, read-only for the app,
-- written only by the backfill-proxy-history edge function (service_role) -
-- or, if you'd rather not pay for a long EODHD history, by a one-off CSV
-- import into proxy_daily_prices (same shape as 0019 did for the benchmarks).
--
-- Proxies are US/EU-listed ETFs because they have the longest daily history
-- of any broad index tracker:
--   URTH.US  iShares MSCI World (USD)         -> "World", from 2012
--   SPY.US   SPDR S&P 500 (USD)               -> S&P 500, from 1993
--   QQQ.US   Invesco QQQ (USD)                -> Nasdaq-100, from 1999
--   IWDA.AS  iShares Core MSCI World (EUR)    -> "World" in EUR, from 2009
--     (IWDA.AS is the EODHD symbol for Euronext Amsterdam - unverified until
--      the function has run once; the function reports 'missing' per proxy
--      rather than guessing, and the UI hides a proxy with no rows.)
-- adjusted_close (dividends reinvested) is stored beside close: the backtest
-- uses it, so a distributing proxy (SPY, URTH) is compared like for like with
-- the accumulating ETFs she holds.
--
-- Idempotent. Run once in the Supabase SQL Editor, then invoke the function
-- (see supabase/functions/backfill-proxy-history/index.ts).

create table if not exists market_proxies (
  id              text primary key,
  label           text not null,
  provider_symbol text not null,
  currency        text not null,
  description     text,
  last_backfill_at     timestamptz,
  last_backfill_status text,          -- 'ok' | 'missing' | 'error'
  last_backfill_note   text
);

create table if not exists proxy_daily_prices (
  proxy_id        text not null references market_proxies(id) on delete cascade,
  date            date not null,
  close           numeric not null,
  adjusted_close  numeric,
  source          text not null default 'eodhd',
  fetched_at      timestamptz not null default now(),
  primary key (proxy_id, date)
);

alter table market_proxies enable row level security;
alter table proxy_daily_prices enable row level security;

drop policy if exists "anon read" on market_proxies;
drop policy if exists "authenticated read" on market_proxies;
drop policy if exists "anon read" on proxy_daily_prices;
drop policy if exists "authenticated read" on proxy_daily_prices;
create policy "anon read"          on market_proxies      for select to anon          using (true);
create policy "authenticated read" on market_proxies      for select to authenticated using (true);
create policy "anon read"          on proxy_daily_prices  for select to anon          using (true);
create policy "authenticated read" on proxy_daily_prices  for select to authenticated using (true);
-- No insert/update/delete policy for anon/authenticated: only service_role
-- (the edge function, or the SQL Editor) can write.

insert into market_proxies (id, label, provider_symbol, currency, description) values
  ('msci-world',     'World (MSCI World, URTH)',        'URTH.US', 'USD', 'iShares MSCI World ETF, US-listed. Proxy for the MSCI World index; USD prices.'),
  ('msci-world-eur', 'World (MSCI World, IWDA, EUR)',   'IWDA.AS', 'EUR', 'iShares Core MSCI World UCITS ETF, Amsterdam-listed. Same index, EUR prices.'),
  ('sp500',          'S&P 500 (SPY)',                   'SPY.US',  'USD', 'SPDR S&P 500 ETF. Proxy for the S&P 500; USD prices.'),
  ('nasdaq100',      'Nasdaq-100 (QQQ)',                'QQQ.US',  'USD', 'Invesco QQQ. Proxy for the Nasdaq-100; USD prices.')
on conflict (id) do update set
  label = excluded.label, provider_symbol = excluded.provider_symbol,
  currency = excluded.currency, description = excluded.description;
