-- Portfol.io - 0047_fund_documents.sql
-- Automatic download of the BPI fund documents (monthly factsheet + detailed
-- portfolio), so you no longer fetch them by hand.
--
--   document_sources   one row per document to watch: its public URL, which
--                      security it belongs to, and the result of the last check
--   fetched_documents  every distinct version downloaded, keyed by SHA-256 of
--                      the PDF (the same file is never stored twice). Only the
--                      NEWEST copy of each document keeps its bytes; older
--                      versions are marked 'superseded' and their bytes dropped
--                      (you only ever need the current composition).
--
-- The function that fills these (supabase/functions/fetch-bpi-documents) only
-- DOWNLOADS. Nothing is parsed or written to your holdings automatically: the
-- Data Hub offers the new PDFs to the existing import screen, where you review
-- them (status new -> reviewed). Owner-read (and status update) only.
-- Idempotent; safe to re-run.

create table if not exists document_sources (
  id              uuid primary key default gen_random_uuid(),
  portfolio_id    uuid not null references portfolios(id) on delete cascade,
  security_id     uuid references securities(id),
  provider        text not null default 'bancobpi',
  kind            text not null check (kind in ('ficha_mensal', 'carteira_detalhada')),
  url             text not null,
  share_class     text,                                   -- e.g. 'CLASE R': which class of a multi-class fund is yours
  active          boolean not null default true,
  last_checked_at timestamptz,
  last_changed_at timestamptz,
  last_status     text,                                   -- unchanged | new | failed
  last_error      text,
  created_at      timestamptz not null default now(),
  unique (portfolio_id, url)
);

create table if not exists fetched_documents (
  id          uuid primary key default gen_random_uuid(),
  source_id   uuid not null references document_sources(id) on delete cascade,
  sha256      text not null,
  byte_size   integer not null,
  filename    text,
  content     bytea,                                      -- null once superseded
  status      text not null default 'new' check (status in ('new', 'reviewed', 'superseded')),
  fetched_at  timestamptz not null default now(),
  reviewed_at timestamptz,
  unique (source_id, sha256)
);
create index if not exists fetched_documents_source_idx on fetched_documents (source_id, fetched_at desc);

alter table document_sources  enable row level security;
alter table fetched_documents enable row level security;

drop policy if exists "owner read" on document_sources;
create policy "owner read" on document_sources for select to authenticated
  using (portfolio_id in (select id from portfolios where user_id = auth.uid()));

drop policy if exists "owner read" on fetched_documents;
create policy "owner read" on fetched_documents for select to authenticated
  using (source_id in (select id from document_sources where portfolio_id in (select id from portfolios where user_id = auth.uid())));

-- The Data Hub marks a document 'reviewed' when you open it in the import screen.
drop policy if exists "owner update status" on fetched_documents;
create policy "owner update status" on fetched_documents for update to authenticated
  using (source_id in (select id from document_sources where portfolio_id in (select id from portfolios where user_id = auth.uid())))
  with check (source_id in (select id from document_sources where portfolio_id in (select id from portfolios where user_id = auth.uid())));
