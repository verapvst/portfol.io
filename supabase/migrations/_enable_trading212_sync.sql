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
-- Replace the two uuids with what step 1 showed (cash_security_id may be null
-- if you have no deposits recorded; cash movements then show as "unmapped").
insert into broker_connections (portfolio_id, account_id, cash_security_id, write_enabled)
select p.id, '00000000-0000-0000-0000-000000000000'::uuid /* <- account_id */,
       null::uuid /* <- cash_security_id */, false
from portfolios p
order by p.created_at limit 1
on conflict (portfolio_id, broker) do nothing;

-- STEP 3 - ONLY after you have run a preview sync from Data Hub and reviewed
-- the "pending" list there: allow it to insert the genuinely new transactions.
-- (Existing transactions are never changed either way.)
-- update broker_connections set write_enabled = true where broker = 'trading212';
-- ...and to go back to preview-only at any time:
-- update broker_connections set write_enabled = false where broker = 'trading212';
