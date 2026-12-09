-- ONE-OFF (Supabase SQL Editor): schedule the Trading 212 read-only sync.
-- Same pg_cron / pg_net mechanism as migrations 0010/0017/0022/0029/0041.
--
-- 1. In the v_token line below, replace the placeholder text (keep the quotes)
--    with the SAME value you saved as the
--    SYNC_TOKEN secret of the sync-trading212 function (Edge Functions ->
--    Secrets). Secrets are write-only in the dashboard, so if you no longer
--    have it: make a new one, save it as the secret, and use it here.
--    Do NOT commit the edited file or paste the token in chat.
-- 2. Pick the schedule (v_schedule): daily 07:15 UTC (default) or weekly.
-- 3. Run it. It schedules the job AND calls the function once right now, so
--    you can see in Data Hub -> Trading 212 that "Last sync" shows (cron).
-- Safe to re-run: the same job name replaces the previous schedule.
-- While write_enabled is false the job only READS and reports (preview).

do $$
declare
  v_token    text := '<SYNC_TOKEN>';
  v_schedule text := '15 7 * * *';      -- daily 07:15 UTC.  Weekly (Mondays): '15 7 * * 1'
  v_url      text := 'https://mdsjlaniascmrktxvezh.supabase.co/functions/v1/sync-trading212';
  v_cmd      text;
begin
  if v_token like '<%' or length(v_token) < 32 then
    raise exception 'Put your sync token in the v_token line first (at least 32 characters).';
  end if;
  v_cmd := format(
    $c$select net.http_post(url := %L, headers := jsonb_build_object('x-sync-token', %L, 'Content-Type', 'application/json'), body := '{}'::jsonb);$c$,
    v_url, v_token);
  perform cron.schedule('sync-trading212', v_schedule, v_cmd);
  execute v_cmd;   -- one run now, to prove the token works
end $$;

-- Check: 1 row, active = true.
select jobid, jobname, schedule, active from cron.job where jobname = 'sync-trading212';
-- To stop it:  select cron.unschedule('sync-trading212');
