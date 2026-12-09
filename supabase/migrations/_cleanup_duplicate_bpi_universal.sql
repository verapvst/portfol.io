-- ONE-OFF (run in the Supabase SQL Editor): remove the duplicate security
-- "BPI UNIVERSAL" (no ISIN) that a Data Hub import created on 2026-12-09
-- because it didn't match the real one, "BPI Universal (Fundo)"
-- (PTYPILLM0003, b76f7b8c-...), which already carries the full 2026-10-31
-- snapshot from migration 0043.
--
-- Nothing of value is lost: the duplicate has no valuations or
-- transactions, and its holdings/details are the same 2026-10-31 report.

-- STEP 1 - look first (read-only). Both counts of valuations/transactions
-- MUST be 0 for the duplicate (a19754d4-...).
select s.id, s.name, s.isin, s.created_at,
  (select count(*) from valuations v where v.security_id = s.id) as valuations,
  (select count(*) from transactions t where t.security_id = s.id) as transactions,
  (select count(*) from detailed_portfolio_holdings d where d.security_id = s.id) as holdings_rows,
  (select count(*) from costs c where c.security_id = s.id) as cost_rows
from securities s
where s.id in ('a19754d4-41b2-4a41-b6e1-aebea5a8d163', 'b76f7b8c-13d5-41d8-8a87-35192b6f31f1');

-- STEP 2 - delete the duplicate (aborts, changing nothing, if anything else
-- still points at it or if it has valuations/transactions).
begin;

do $$
begin
  if exists (select 1 from valuations where security_id = 'a19754d4-41b2-4a41-b6e1-aebea5a8d163')
     or exists (select 1 from transactions where security_id = 'a19754d4-41b2-4a41-b6e1-aebea5a8d163') then
    raise exception 'The duplicate has valuations/transactions - not deleting.';
  end if;
end $$;

delete from detailed_portfolio_holdings where security_id = 'a19754d4-41b2-4a41-b6e1-aebea5a8d163';
delete from costs                       where security_id = 'a19754d4-41b2-4a41-b6e1-aebea5a8d163';
delete from security_details            where security_id = 'a19754d4-41b2-4a41-b6e1-aebea5a8d163';
delete from securities                  where id = 'a19754d4-41b2-4a41-b6e1-aebea5a8d163'
                                          and name = 'BPI UNIVERSAL' and isin is null;

-- Check: only the real one should remain.
select id, name, isin from securities where name ilike 'BPI%univ%';

commit;
