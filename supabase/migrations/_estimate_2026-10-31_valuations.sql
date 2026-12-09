-- ONE-OFF (run in the Supabase SQL Editor): fill the missing 2026-10-31
-- holding values with clearly-labelled ESTIMATES.
--
--   * The four ETFs: last recorded value (2026-09-30) scaled by the ETF's
--     own market price move (daily_prices), i.e. same units held, priced at
--     the 2026-10-30 close (last trading day of October).
--   * BPI Dinâmico / BPI Universal (no daily price feed): straight-line
--     interpolation, by date, between the last value recorded on/before
--     2026-10-30 and the first one recorded on/after 2026-11-01.
--
-- Rows are tagged source = 'Estimate' (+ a note saying how), frequency =
-- 'monthly'. They are NOT observations: replace them from the real
-- statements whenever you like (insert a real 2026-10-31 value and delete
-- the estimate row). Safe to re-run: skips any holding that already has a
-- value dated 2026-10-31.

-- STEP 1 - preview (read-only): what would be inserted, and from what.
with ids(security_id) as (values
  ('4bf58d69-b47b-4a02-8153-bde834e126ee'::uuid),  -- BPI Dinâmico
  ('b76f7b8c-13d5-41d8-8a87-35192b6f31f1'::uuid),  -- BPI Universal (Fundo)
  ('b3f412d8-e7a4-4539-8888-1336a147444f'::uuid),  -- UBS Core MSCI World
  ('2d1f63d5-77b7-43c3-a440-272e23cf948e'::uuid),  -- Avantis Global Small Cap Value
  ('0ff72fb6-7753-48a4-b84c-8f172aaab778'::uuid),  -- Xtrackers MSCI World Quality
  ('7251cc9f-da7a-451d-b080-847ee8aa9a57'::uuid)   -- SPDR MSCI Emerging Markets
),
prev as (
  select distinct on (v.security_id) v.security_id, v.portfolio_id, v.date, v.value_eur, v.units
  from valuations v join ids using (security_id)
  where v.date <= '2026-10-30'
  order by v.security_id, v.date desc, v.created_at desc
),
nxt as (
  select distinct on (v.security_id) v.security_id, v.date, v.value_eur
  from valuations v join ids using (security_id)
  where v.date >= '2026-11-01'
  order by v.security_id, v.date asc, v.created_at asc
),
px as (
  select p.security_id,
    (select close from daily_prices d where d.security_id = p.security_id and d.date <= p.date order by d.date desc limit 1) as px_base,
    (select close from daily_prices d where d.security_id = p.security_id and d.date <= '2026-10-31' order by d.date desc limit 1) as px_oct,
    exists (select 1 from daily_prices d where d.security_id = p.security_id) as has_prices
  from prev p
),
est as (
  select p.security_id, p.portfolio_id, p.date as base_date, p.value_eur as base_value, p.units,
         n.date as next_date, n.value_eur as next_value,
         case
           when x.has_prices and x.px_base > 0 and x.px_oct is not null then
             round((p.value_eur * x.px_oct / x.px_base)::numeric, 2)
           when n.date is not null then
             round((p.value_eur + (n.value_eur - p.value_eur) * ((date '2026-10-31' - p.date)::numeric / (n.date - p.date)))::numeric, 2)
         end as est_value,
         case when x.has_prices and x.px_base > 0 and x.px_oct is not null then 'price-based' else 'interpolated' end as method
  from prev p
  left join nxt n using (security_id)
  join px x using (security_id)
)
select s.name, e.method, e.base_date, e.base_value, e.next_date, e.next_value, e.est_value,
       exists (select 1 from valuations v where v.security_id = e.security_id and v.date = '2026-10-31') as already_has_oct31
from est e join securities s on s.id = e.security_id
order by s.name;

-- STEP 2 - insert (only if the preview looks sensible).
begin;

insert into valuations (portfolio_id, security_id, date, value_eur, units, source, notes, frequency)
select e.portfolio_id, e.security_id, date '2026-10-31', e.est_value, e.units,
       'Estimate',
       case e.method
         when 'price-based' then 'Estimated: ' || e.base_date || ' value scaled by the ETF price move to the 2026-10-30 close (same units assumed). Replace with the real statement value.'
         else 'Estimated: straight-line between ' || e.base_date || ' and ' || e.next_date || ' recorded values. Replace with the real statement value.'
       end,
       'monthly'
from (
  with ids(security_id) as (values
    ('4bf58d69-b47b-4a02-8153-bde834e126ee'::uuid), ('b76f7b8c-13d5-41d8-8a87-35192b6f31f1'::uuid),
    ('b3f412d8-e7a4-4539-8888-1336a147444f'::uuid), ('2d1f63d5-77b7-43c3-a440-272e23cf948e'::uuid),
    ('0ff72fb6-7753-48a4-b84c-8f172aaab778'::uuid), ('7251cc9f-da7a-451d-b080-847ee8aa9a57'::uuid)),
  prev as (
    select distinct on (v.security_id) v.security_id, v.portfolio_id, v.date, v.value_eur, v.units
    from valuations v join ids using (security_id) where v.date <= '2026-10-30'
    order by v.security_id, v.date desc, v.created_at desc),
  nxt as (
    select distinct on (v.security_id) v.security_id, v.date, v.value_eur
    from valuations v join ids using (security_id) where v.date >= '2026-11-01'
    order by v.security_id, v.date asc, v.created_at asc),
  px as (
    select p.security_id,
      (select close from daily_prices d where d.security_id = p.security_id and d.date <= p.date order by d.date desc limit 1) as px_base,
      (select close from daily_prices d where d.security_id = p.security_id and d.date <= '2026-10-31' order by d.date desc limit 1) as px_oct,
      exists (select 1 from daily_prices d where d.security_id = p.security_id) as has_prices
    from prev p)
  select p.security_id, p.portfolio_id, p.date as base_date, p.units, n.date as next_date,
         case
           when x.has_prices and x.px_base > 0 and x.px_oct is not null then round((p.value_eur * x.px_oct / x.px_base)::numeric, 2)
           when n.date is not null then round((p.value_eur + (n.value_eur - p.value_eur) * ((date '2026-10-31' - p.date)::numeric / (n.date - p.date)))::numeric, 2)
         end as est_value,
         case when x.has_prices and x.px_base > 0 and x.px_oct is not null then 'price-based' else 'interpolated' end as method
  from prev p left join nxt n using (security_id) join px x using (security_id)
) e
where e.est_value is not null
  and not exists (select 1 from valuations v where v.security_id = e.security_id and v.date = '2026-10-31');

-- Check before committing: the six new rows.
select s.name, v.date, v.value_eur, v.source, v.notes
from valuations v join securities s on s.id = v.security_id
where v.date = '2026-10-31' and v.source = 'Estimate'
order by s.name;

commit;

-- STEP 3 - totals around the new point (Sep 30 -> Oct 31 -> Nov 30).
select d.date, round(sum(lv.value_eur)::numeric, 2) as total_eur
from (select distinct date from valuations where date >= '2026-09-01') d
cross join lateral (
  select distinct on (v.security_id) v.value_eur
  from valuations v where v.date <= d.date
  order by v.security_id, v.date desc, v.created_at desc
) lv
group by d.date order by d.date;
