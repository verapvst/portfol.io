-- ONE-OFF (Supabase SQL Editor). Connects your Trading 212 account to the sync.
-- Run AFTER 0045_broker_sync.sql. Safe to re-run.
--
-- STEP 1 - look first (read-only): find your Trading 212 account and the
-- "Cash" security that your existing deposits use.
select a.id as account_id, a.name, a.currency, a.account_type
from accounts a where a.name ilike '%212%';

select distinct s.id as cash_security_id, s.name, s.type, count(*) over (partition by s.id) as deposit_rows
from transactions t join securities s on s.id = t.security_id
where t.type in ('deposit', 'withdrawal')
  and t.account_id in (select id from accounts where name ilike '%212%');

-- STEP 2 - create the connection in PREVIEW mode (write_enabled = false:
-- the sync reads and reports, and writes NOTHING into transactions).
-- Automatic: it finds your Trading 212 account (the one account with "212" in
-- its name) and the "Cash" security. It stops with a clear message instead of
-- guessing if it finds none or several. Safe to re-run (does nothing if the
-- connection already exists).
do $$
declare
  v_portfolio uuid;
  v_account   uuid;
  v_cash      uuid;
  n_accounts  int;
  n_cash      int;
begin
  select id into v_portfolio from portfolios order by created_at limit 1;
  select count(*) into n_accounts from accounts where name ilike '%212%';
  if n_accounts <> 1 then
    raise exception 'Expected exactly one account with "212" in its name, found % - tell Claude what step 1 showed.', n_accounts;
  end if;
  select id into v_account from accounts where name ilike '%212%';
  select count(*) into n_cash from securities where type = 'Cash';
  if n_cash = 1 then select id into v_cash from securities where type = 'Cash'; end if;  -- else null: cash movements show as "unmapped"
  insert into broker_connections (portfolio_id, account_id, cash_security_id, write_enabled)
  values (v_portfolio, v_account, v_cash, false)
  on conflict (portfolio_id, broker) do nothing;
  raise notice 'Connection ready (preview mode). account=%, cash_security=%', v_account, v_cash;
end $$;

-- Check: expect 1 row, write_enabled = false.
select id, account_id, cash_security_id, write_enabled, created_at from broker_connections;

-- STEP 3 - ONLY after you have run a preview sync from Data Hub and reviewed
-- the "pending" list there: allow it to insert the genuinely new transactions.
-- (Existing transactions are never changed either way.)
-- update broker_connections set write_enabled = true where broker = 'trading212';
-- ...and to go back to preview-only at any time:
-- update broker_connections set write_enabled = false where broker = 'trading212';
