-- Portfol.io - derive_etf_valuations(): ETF holding values WITHOUT typing them.
--
-- For every ETF you hold that has daily prices, value = units held on the date
-- (from transactions: buys - sells, voided ignored) x the EODHD close on/before
-- that date (max 5 days old). This is exactly how the four ETF values were
-- reconstructed to the cent in the Phase-2 reconciliation.
--
--   select * from derive_etf_valuations('2026-11-30');            -- PREVIEW (default): shows, writes nothing
--   select * from derive_etf_valuations('2026-11-30', false);     -- inserts
--
-- Insert-only like every valuation: it never updates or deletes, and it SKIPS
-- any security that already has a valuation on that date (typed, estimated or
-- derived) - so it cannot overwrite history and is safe to re-run. Rows carry
-- source = 'EODHD close x units' and a note with the units, close and the
-- price date, so provenance is visible. Nothing schedules it: cadence (month-
-- end only? weekly?) is a decision, see docs/data-architecture.md.
-- Idempotent definition; safe to re-run.

create or replace function derive_etf_valuations(p_date date default current_date, p_dry_run boolean default true)
returns table (security_id uuid, name text, as_of date, units numeric, px_date date, close numeric, value_eur numeric, action text)
language plpgsql
as $$
declare
  r record;
begin
  for r in
    select s.id as sid, s.name as sname, t.portfolio_id as pid,
           sum(case t.type when 'buy' then t.units when 'sell' then -t.units else 0 end) as u
    from securities s
    join transactions t on t.security_id = s.id and not coalesce(t.voided, false) and t.date <= p_date
    where s.type = 'ETF' and s.data_provider_symbol is not null
    group by s.id, s.name, t.portfolio_id
    having sum(case t.type when 'buy' then t.units when 'sell' then -t.units else 0 end) > 1e-9
    order by s.name
  loop
    security_id := r.sid; name := r.sname; as_of := p_date; units := r.u; value_eur := null; px_date := null; close := null;

    select d.date, d.close into px_date, close
    from daily_prices d
    where d.security_id = r.sid and d.date <= p_date and d.date >= p_date - 5
    order by d.date desc limit 1;

    if close is null then
      action := 'skipped: no EODHD close within 5 days before the date';
    elsif exists (select 1 from valuations v where v.security_id = r.sid and v.date = p_date) then
      value_eur := round(r.u * close, 2);
      action := 'skipped: a valuation already exists on this date';
    else
      value_eur := round(r.u * close, 2);
      if p_dry_run then
        action := 'preview: would insert';
      else
        insert into valuations (portfolio_id, security_id, date, value_eur, units, source, import_method, notes)
        values (r.pid, r.sid, p_date, value_eur, r.u, 'EODHD close x units', 'derived',
                format('Derived: %s units x EODHD close %s on %s. Not a broker statement.', r.u, close, px_date));
        action := 'inserted';
      end if;
    end if;
    return next;
  end loop;
end;
$$;

comment on function derive_etf_valuations(date, boolean) is
  'Derives ETF position values as units x EODHD close. Preview by default; insert-only; skips dates that already have a valuation.';
