-- ONE-OFF (Supabase SQL Editor): check the BPI documents (factsheet + detailed
-- portfolio of each fund you watch) once a day.
-- Same pg_cron / pg_net mechanism as the Trading 212 schedule.
--
-- What it does: calls the fetch-bpi-documents function, which downloads the
-- public PDFs and stores a new version ONLY when the file changed (BPI replaces
-- it each month). It never parses anything or touches your holdings: a new
-- version just shows up in Data Hub -> BPI -> Documents as "New - to review".
--
-- 1. Nothing to paste: if the v_token line still holds the placeholder, the
--    script reuses the token of your existing 'sync-trading212' job (the
--    SYNC_TOKEN secret is shared by all functions) and never shows it.
--    Only if you have no such job: put the SYNC_TOKEN value in the v_token
--    line. Do NOT commit the edited file or paste the token in chat.
-- 2. Run it. It schedules the job AND runs it once now.
-- Safe to re-run: the same job name replaces the previous schedule.
-- Daily 08:30 UTC (BPI publishes around mid-month; daily is the same cost as
-- weekly here: 2 small downloads per fund, nothing stored when unchanged).

do $$
declare
  v_token    text := '<SYNC_TOKEN>';
  v_schedule text := '30 8 * * *';
  v_url      text := 'https://mdsjlaniascmrktxvezh.supabase.co/functions/v1/fetch-bpi-documents';
  v_cmd      text;
begin
  if v_token like '<%' then
    select substring(command from $r$x-sync-token'\s*,\s*'([^']+)'$r$) into v_token
      from cron.job where jobname = 'sync-trading212' limit 1;
  end if;
  if v_token is null or v_token like '<%' or length(v_token) < 32 then
    raise exception 'No sync token: schedule Trading 212 first, or put the SYNC_TOKEN value in the v_token line (at least 32 characters).';
  end if;
  v_cmd := format(
    $c$select net.http_post(url := %L, headers := jsonb_build_object('x-sync-token', %L, 'Content-Type', 'application/json'), body := '{}'::jsonb);$c$,
    v_url, v_token);
  perform cron.schedule('fetch-bpi-documents-daily', v_schedule, v_cmd);
  execute v_cmd;   -- one run now, to prove the token works
end $$;

-- Check: 1 row, active = true. Afterwards: select * from net._http_response order by created desc limit 1;
select jobid, jobname, schedule, active from cron.job where jobname = 'fetch-bpi-documents-daily';
-- To stop it:  select cron.unschedule('fetch-bpi-documents-daily');
