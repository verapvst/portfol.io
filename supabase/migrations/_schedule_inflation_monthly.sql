-- ONE-OFF (Supabase SQL Editor): run the US CPI collector monthly instead of
-- weekly. CPI is one number a month (published ~10-15th for the previous month,
-- and Alpha Vantage can lag a few days), so the 18th at 23:20 UTC catches it
-- with one API call a month instead of four. No token needed (same call as
-- migration 0041). Safe to re-run.
-- If a month is ever missed, Data Hub -> Market data -> "Refresh now" fetches it by hand.

do $$
begin
  if exists (select 1 from cron.job where jobname = 'fetch-inflation-weekly') then
    perform cron.unschedule('fetch-inflation-weekly');
  end if;
  perform cron.schedule(
    'fetch-inflation-monthly',
    '20 23 18 * *',
    $c$
    select net.http_post(
      url := 'https://mdsjlaniascmrktxvezh.supabase.co/functions/v1/fetch-inflation',
      headers := jsonb_build_object(
        'Authorization', 'Bearer sb_publishable_3fKyaMC4Hn6x8RYBR5jJ2g_gNEwnLfG',
        'Content-Type', 'application/json'
      ),
      body := '{}'::jsonb
    );
    $c$
  );
end $$;

-- Check: only the monthly job, active = true.
select jobid, jobname, schedule, active from cron.job where jobname like 'fetch-inflation%';
