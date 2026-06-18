-- ops-dashboard migration 008: Hubstaff time-tracking integration
--
-- NOTE: requested as "007" in the spec, but 007 is already used for
-- the free-text-roles + owner-seat migration. Bumped to 008.
--
-- Three tables:
--   1. hubstaff_oauth_state — single-row persistent store for the
--      current refresh token. Hubstaff rotates the refresh token on
--      every access-token exchange, so we MUST persist the new one
--      or we lose access after the next refresh (~5 min). One row
--      total; the singleton constraint is enforced via a primary
--      key fixed to 'singleton'.
--
--   2. hubstaff_users — Hubstaff org members the dashboard knows
--      about. Refreshed every sync. status = 'active' / 'inactive'
--      mirrors Hubstaff's own member status.
--
--   3. hubstaff_activities — daily per-member tracked time. One
--      row per (user_id, date, project_name) bucket. Updated every
--      sync via upsert so latest figures replace yesterday's.
--
-- Run ONCE in the Supabase SQL editor:
--   https://supabase.com/dashboard/project/<ref>/sql

-- ---------------------------------------------------------------------
-- 1) hubstaff_oauth_state — single-row token store
-- ---------------------------------------------------------------------
create table if not exists public.hubstaff_oauth_state (
  id              text primary key default 'singleton'
                    check (id = 'singleton'),
  refresh_token   text not null,
  access_token    text,
  access_expires  timestamptz,
  updated_at      timestamptz not null default now()
);

alter table public.hubstaff_oauth_state enable row level security;

-- ---------------------------------------------------------------------
-- 2) hubstaff_users — org members
-- ---------------------------------------------------------------------
create table if not exists public.hubstaff_users (
  id          bigint primary key,                                       -- Hubstaff user id
  name        text not null,
  email       text,
  status      text not null check (status in ('active', 'inactive')),
  last_seen   timestamptz,                                              -- last activity recorded
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create index if not exists hubstaff_users_status_idx on public.hubstaff_users (status);

alter table public.hubstaff_users enable row level security;

-- ---------------------------------------------------------------------
-- 3) hubstaff_activities — daily tracked time per user / project
-- ---------------------------------------------------------------------
create table if not exists public.hubstaff_activities (
  id                uuid primary key default gen_random_uuid(),
  hubstaff_user_id  bigint not null references public.hubstaff_users(id) on delete cascade,
  user_name         text not null,                                      -- denormalised for fast widget reads
  date              date not null,                                      -- YYYY-MM-DD bucket
  tracked_seconds   integer not null default 0,
  project_name      text,
  task_name         text,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),

  -- One row per user × day × project. Task-level grouping would
  -- inflate the table 10×; the Slack digest + Team UI only need
  -- per-project totals.
  unique (hubstaff_user_id, date, project_name)
);

create index if not exists hubstaff_activities_date_idx
  on public.hubstaff_activities (date desc);
create index if not exists hubstaff_activities_user_date_idx
  on public.hubstaff_activities (hubstaff_user_id, date desc);

alter table public.hubstaff_activities enable row level security;

-- ---------------------------------------------------------------------
-- Bootstrap: insert the singleton oauth row using the env-bootstrap
-- refresh token. Operator must replace '<<REPLACE_ME>>' with the
-- HUBSTAFF_REFRESH_TOKEN value from .env on first run, OR leave it as
-- a placeholder and let the server's first /api/health-style check
-- populate it from process.env. The ON CONFLICT clause keeps re-runs
-- safe: subsequent migrations don't clobber a real token.
-- ---------------------------------------------------------------------
insert into public.hubstaff_oauth_state (id, refresh_token)
values ('singleton', '<<REPLACE_ME>>')
on conflict (id) do nothing;
