-- core tables and rls
--
-- Nightscout-shaped tables on the Amplify Gen 3 managed Postgres.
-- Writes happen only in server code (SigV4 service_role or db-js). Browsers get SELECT only,
-- and only when the signed-in user is on the viewers allowlist (the equivalent of
-- AUTH_DEFAULT_ROLES=denied). No table is granted to anon.

-- CGM readings. Nightscout stores mg/dL and a Unix-millisecond "date"; the UI converts to mmol/L.
create table public.entries (
  id         bigint generated always as identity primary key,
  date_ms    bigint not null,
  ts         timestamptz not null,
  type       text not null default 'sgv',
  sgv        integer check (sgv is null or sgv between 1 and 1000),
  direction  text,
  device     text not null default 'unknown',
  noise      integer,
  created_at timestamptz not null default now(),
  -- Nightscout de-duplicates on (date, type); device is added so two sensors can coexist.
  constraint entries_dedupe unique (date_ms, type, device)
);

-- Who may read. A user id is added here by an operator (db query / backend seed), never by the browser.
create table public.viewers (
  user_id    text primary key,
  label      text,
  created_at timestamptz not null default now()
);

-- viewers: a signed-in user can see only their own row. That is enough for the policy below.
alter table public.viewers enable row level security;
grant select on public.viewers to authenticated;
create policy viewers_self on public.viewers for select to authenticated
  using (user_id = (select auth.uid()));

-- entries: read-only for viewers. No insert/update/delete grant exists for any browser role.
alter table public.entries enable row level security;
grant select on public.entries to authenticated;
create policy entries_viewer_read on public.entries for select to authenticated
  using (exists (select 1 from public.viewers v where v.user_id = (select auth.uid())));
