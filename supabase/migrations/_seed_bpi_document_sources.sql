-- One-off: tell the app which BPI documents to watch (run AFTER 0047).
-- Public links, no credentials. Safe to re-run (unique per portfolio+url).
-- Edit the list below if you hold other BPI funds; the Universal links are
-- included only as a commented example.
do $$
declare
  pid uuid;
  sid uuid;
begin
  select id into pid from portfolios order by created_at limit 1;
  if pid is null then raise exception 'No portfolio found'; end if;

  select id into sid from securities where name ilike '%din_mico%' and name ilike '%bpi%' limit 1;
  if sid is null then
    raise notice 'No security named like "BPI Dinamico" found: documents will be saved without a link to a security (you can link later).';
  end if;

  insert into document_sources (portfolio_id, security_id, kind, url, share_class) values
    (pid, sid, 'ficha_mensal',       'https://www.bancobpi.pt/contentservice/getContent?documentName=PR_WCS01_UCM01038193', 'CLASSE R'),
    (pid, sid, 'carteira_detalhada', 'https://www.bancobpi.pt/contentservice/getContent?documentName=PR_WCS01_UCM01014266', 'CLASE R')
  on conflict (portfolio_id, url) do nothing;

  -- Example, only if you hold BPI Universal too:
  -- insert into document_sources (portfolio_id, kind, url) values
  --   (pid, 'ficha_mensal',       'https://www.bancobpi.pt/contentservice/getContent?documentName=PP_WCS01_UCM01003052'),
  --   (pid, 'carteira_detalhada', 'https://www.bancobpi.pt/contentservice/getContent?documentName=PP_WCS01_UCM01002992')
  -- on conflict (portfolio_id, url) do nothing;
end $$;

select kind, url, share_class from document_sources order by created_at;
