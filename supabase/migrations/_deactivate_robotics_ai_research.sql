-- ONE-OFF (Supabase SQL Editor) - decision D9, after the dependency check
-- (all 8 robotics/AI research ETFs had 0 transactions and 0 valuations).
--
-- DEACTIVATES, does not delete: the securities rows, their security_details and
-- any prices already fetched stay. Clearing data_provider_symbol is what makes
-- the nightly fetch-daily-prices job skip them (it only reads securities that
-- have a symbol) and what removes them from the Simulator's top-up timing list.
-- Reversible: re-run _set_robotics_symbols_2026-10-12.sql.
-- Safe to re-run. Does NOT touch the 3 Treasury ETFs or market_projections.

-- 1) Preview: what will be deactivated (expect 5 rows with a symbol).
select name, theme, data_provider_symbol
from securities
where theme in ('Robotics & Automation', 'AI & Robotics-adjacent')
  and data_provider_symbol is not null
order by name;

-- 2) Safety guard: refuses to run if any of them has a transaction or valuation.
do $$
begin
  if exists (
    select 1 from securities s
    where s.theme in ('Robotics & Automation', 'AI & Robotics-adjacent')
      and (exists (select 1 from transactions t where t.security_id = s.id)
        or exists (select 1 from valuations v where v.security_id = s.id))
  ) then
    raise exception 'A robotics/AI research security is referenced by a transaction or valuation - not deactivating.';
  end if;
end $$;

-- 3) Deactivate.
update securities
set data_provider_symbol = null
where theme in ('Robotics & Automation', 'AI & Robotics-adjacent')
  and data_provider_symbol is not null;

-- 4) Check: expect 0 rows.
select name from securities
where theme in ('Robotics & Automation', 'AI & Robotics-adjacent') and data_provider_symbol is not null;
