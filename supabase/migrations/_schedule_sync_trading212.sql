-- ONE-OFF (Supabase SQL Editor): run the Trading 212 sync once a day.
-- Same pg_cron/pg_net mechanism as migrations 0010/0017/0022/0029/0041.
-- Replace <SYNC_TOKEN> with the same value you set as the SYNC_TOKEN function
-- secret (a long random string). Do NOT commit the edited file.
-- Safe to re-run (same job name replaces the schedule). 07:15 UTC daily.

select cron.schedule(
  'sync-trading212-daily',
  '15 7 * * *',
  $$
  select net.http_post(
    url := 'https://mdsjlaniascmrktxvezh.supabase.co/functions/v1/sync-trading212',
    headers := jsonb_build_object(
      'x-sync-token', '<SYNC_TOKEN>',
      'Content-Type', 'application/json'
    ),
    body := '{}'::jsonb
  );
  $$
);

select jobid, jobname, schedule, active from cron.job where jobname = 'sync-trading212-daily';
-- To stop it:  select cron.unschedule('sync-trading212-daily');
