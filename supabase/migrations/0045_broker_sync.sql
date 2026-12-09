-- Portfol.io - Trading 212 read-only sync: bookkeeping tables.
--
-- The sync (edge function sync-trading212) only READS from Trading 212 and
-- writes here and into `transactions`. These tables exist so that every run
-- is auditable, repeatable and safe to repeat:
--   broker_connections  one row per connected broker account; holds the
--                       write switch (writes OFF until you turn it on) and the
--                       last successful sync timestamp per data kind
--   broker_sync_runs    one row per run: trigger, mode, status, counts, error
--   broker_events       every order/dividend/cash movement ever seen at the
--                       broker, keyed by the broker's own id (UNIQUE) - this is
--                       what makes re-running idempotent - and linked to the
--                       transaction it matched or created
--   broker_snapshots    insert-only snapshots of positions / account summary,
--                       used to cross-check your recorded units
-- Credentials are NOT here and never will be: they live only in the edge
-- function's secrets (T212_API_KEY / T212_API_SECRET).
--
-- Also: transactions.external_id (+ unique index) so a broker event can never
-- create two transactions. Idempotent; safe to re-run.

alter table transactions add column if not exists external_id text;
create unique index if not exists transactions_external_id_uq
  on transactions (source, external_id) where external_id is not null;

create table if not exists broker_connections (
  id              uuid primary key default gen_random_uuid(),
  portfolio_id    uuid not null references portfolios(id) on delete cascade,
  account_id      uuid not null references accounts(id),
  broker          text not null default 'trading212' check (broker in ('trading212')),
  cash_security_id uuid references securities(id),   -- the "Cash" security used for deposits/withdrawals
  write_enabled   boolean not null default false,    -- false = preview only: nothing is written to transactions
  last_success    jsonb not null default '{}'::jsonb, -- {"orders": ts, "dividends": ts, "transactions": ts, "positions": ts, "summary": ts}
  last_run_at     timestamptz,
  last_status     text,
  last_error      text,
  created_at      timestamptz not null default now(),
  unique (portfolio_id, broker)
);

create table if not exists broker_sync_runs (
  id             uuid primary key default gen_random_uuid(),
  connection_id  uuid not null references broker_connections(id) on delete cascade,
  started_at     timestamptz not null default now(),
  finished_at    timestamptz,
  trigger        text not null check (trigger in ('cron', 'manual')),
  mode           text not null check (mode in ('preview', 'apply')),
  status         text not null default 'running' check (status in ('running', 'ok', 'partial', 'failed')),
  counts         jsonb not null default '{}'::jsonb,
  error          text
);

create table if not exists broker_events (
  id             uuid primary key default gen_random_uuid(),
  connection_id  uuid not null references broker_connections(id) on delete cascade,
  kind           text not null check (kind in ('order', 'dividend', 'cash')),
  external_id    text not null,
  occurred_at    timestamptz,
  payload        jsonb not null,
  status         text not null check (status in ('matched', 'inserted', 'pending', 'unmapped', 'ignored')),
  reason         text,
  transaction_id uuid references transactions(id),
  first_seen_at  timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  unique (connection_id, kind, external_id)
);

create table if not exists broker_snapshots (
  id             uuid primary key default gen_random_uuid(),
  connection_id  uuid not null references broker_connections(id) on delete cascade,
  kind           text not null check (kind in ('positions', 'summary')),
  fetched_at     timestamptz not null default now(),
  payload        jsonb not null
);
create index if not exists broker_snapshots_latest on broker_snapshots (connection_id, kind, fetched_at desc);

alter table broker_connections enable row level security;
alter table broker_sync_runs   enable row level security;
alter table broker_events      enable row level security;
alter table broker_snapshots   enable row level security;

-- The owner can READ everything (Data Hub shows status); only the service
-- role (the edge function, which bypasses RLS) writes.
drop policy if exists "owner read" on broker_connections;
create policy "owner read" on broker_connections for select to authenticated
  using (portfolio_id in (select id from portfolios where user_id = auth.uid()));
drop policy if exists "owner read" on broker_sync_runs;
create policy "owner read" on broker_sync_runs for select to authenticated
  using (connection_id in (select id from broker_connections where portfolio_id in (select id from portfolios where user_id = auth.uid())));
drop policy if exists "owner read" on broker_events;
create policy "owner read" on broker_events for select to authenticated
  using (connection_id in (select id from broker_connections where portfolio_id in (select id from portfolios where user_id = auth.uid())));
drop policy if exists "owner read" on broker_snapshots;
create policy "owner read" on broker_snapshots for select to authenticated
  using (connection_id in (select id from broker_connections where portfolio_id in (select id from portfolios where user_id = auth.uid())));
