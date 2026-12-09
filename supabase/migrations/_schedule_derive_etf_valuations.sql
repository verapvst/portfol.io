-- ONE-OFF (Supabase SQL Editor): record the value of your ETF holdings
-- automatically, every Sunday - units held (from Transactions) x the latest
-- EODHD close. Runs AFTER the nightly prices and the daily Trading 212 sync,
-- so a new buy is already in Transactions when it is valued.
-- Insert-only: never updates or deletes; skips any holding that already has a
-- value on that date; each row records its source ("EODHD close x units").
-- Needs migration 0046_derive_etf_valuations.sql.
--
-- STEP 1 - look first (writes nothing). Check the numbers look right:
select * from derive_etf_valuations(current_date);

-- STEP 2 - schedule it (Sundays 08:00 UTC). Run this part when STEP 1 looks right.
-- Safe to re-run (same job name replaces the schedule).
-- select cron.schedule(
--   'derive-etf-valuations-weekly',
--   '0 8 * * 0',
--   $$ select * from derive_etf_valuations(current_date, false); $$
-- );
-- select jobid, jobname, schedule, active from cron.job where jobname = 'derive-etf-valuations-weekly';
-- To stop it:  select cron.unschedule('derive-etf-valuations-weekly');
