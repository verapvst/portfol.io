-- READ-ONLY reconciliation of recorded ETF valuations vs units x EODHD close.
-- Changes nothing. Run in the Supabase SQL Editor and paste the two result
-- tables back. Needs: valuations, transactions (units), daily_prices, securities.
--
-- Q1: one row per recorded valuation of the four ETFs.
--   same_day_*   = units held on that date x the EODHD close on/before that date
--   best_*       = the date within [-3, +21] days whose close x units is closest
--                  to what was recorded (a big gap between val_date and
--                  best_match_date means the number was read on another day)
--   entered_on   = created_at: when the row was actually typed in
with etf as (
  select id, name, isin, data_provider_symbol as ticker
  from securities
  where isin in ('IE00BD4TXV59','IE0003R87OG3','IE00BL25JL35','IE00B469F816')
)
select
  e.name, e.isin, e.ticker,
  v.date                       as val_date,
  v.created_at::date           as entered_on,
  v.source, v.frequency,
  v.value_eur                  as recorded_eur,
  u.units                      as units_held,
  p.date                       as px_date,
  p.close                      as eodhd_close,
  round((u.units * p.close)::numeric, 2)                         as calc_eur,
  round((v.value_eur - u.units * p.close)::numeric, 2)           as diff_eur,
  round(((v.value_eur / nullif(u.units * p.close, 0) - 1) * 100)::numeric, 2) as diff_pct,
  b.date                       as best_match_date,
  round(((v.value_eur / nullif(u.units * b.close, 0) - 1) * 100)::numeric, 3) as best_match_diff_pct
from valuations v
join etf e on e.id = v.security_id
left join lateral (
  select coalesce(sum(case t.type when 'buy' then t.units when 'sell' then -t.units else 0 end), 0) as units
  from transactions t
  where t.security_id = v.security_id and t.date <= v.date and not coalesce(t.voided, false)
) u on true
left join lateral (
  select d.date, d.close from daily_prices d
  where d.security_id = v.security_id and d.date <= v.date
  order by d.date desc limit 1
) p on true
left join lateral (
  select d.date, d.close from daily_prices d
  where d.security_id = v.security_id
    and d.date between v.date - 3 and v.date + 21
  order by abs(u.units * d.close - v.value_eur) limit 1
) b on true
where v.value_eur is not null
order by e.name, v.date, v.created_at;

-- Q2: execution price of each ETF buy vs that day's EODHD close (units come
-- from the Trading 212 order export).
select s.name, t.date, t.type, t.units, t.amount, t.currency,
       round((t.amount / nullif(t.units, 0))::numeric, 4) as exec_price,
       p.close as eodhd_close_that_day,
       round(((t.amount / nullif(t.units, 0)) / nullif(p.close, 0) - 1) * 100, 2) as exec_vs_close_pct
from transactions t
join securities s on s.id = t.security_id
left join lateral (
  select d.close from daily_prices d where d.security_id = t.security_id and d.date <= t.date order by d.date desc limit 1
) p on true
where s.isin in ('IE00BD4TXV59','IE0003R87OG3','IE00BL25JL35','IE00B469F816')
  and not coalesce(t.voided, false)
order by s.name, t.date;
