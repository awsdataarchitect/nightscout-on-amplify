-- bridge state and log
--
-- Bookkeeping for the Dexcom Share bridge. The platform has no scheduler, so syncs are triggered by
-- requests (dashboard polls, follower reads) and an in-process timer. These tables make that safe:
-- one row decides who may call Dexcom next, so any number of app instances produce at most one call
-- per interval, and a failed sign-in locks the bridge instead of retrying.
--
-- Server-only. Browsers can read a few status columns of bridge_state when they are allowlisted viewers,
-- and nothing else. session_id is a Dexcom session token, so it is never granted to a browser role.

create table public.bridge_state (
  id                   smallint primary key default 1 check (id = 1),
  session_id           text,
  account_id           text,
  cred_fp              text,                              -- short hash of the credentials in use; a change unlocks the bridge
  next_allowed_at      timestamptz not null default now(), -- earliest time another Dexcom call may start
  locked_until         timestamptz,                       -- set after a failed sign-in; nothing calls Dexcom before this
  consecutive_failures integer not null default 0,
  last_attempt_at      timestamptz,
  last_success_at      timestamptz,
  last_trigger         text,
  last_error_code      text,
  last_inserted        integer
);
insert into public.bridge_state (id) values (1);

alter table public.bridge_state enable row level security;
grant select (last_attempt_at, last_success_at, locked_until, last_error_code, last_trigger) on public.bridge_state to authenticated;
create policy bridge_state_viewer_read on public.bridge_state for select to authenticated
  using (exists (select 1 from public.viewers v where v.user_id = (select auth.uid())));

-- One row per claimed sync attempt. Evidence for "which trigger actually ran while nobody was looking".
create table public.bridge_log (
  id        bigint generated always as identity primary key,
  at        timestamptz not null default now(),
  trigger   text not null,
  outcome   text not null,
  fetched   integer,
  inserted  integer,
  error_code text,
  ms        integer
);
create index bridge_log_at_idx on public.bridge_log (at desc);
alter table public.bridge_log enable row level security;
-- No grant to any browser role: RLS stays on with no policy, so only service_role can read or write.
