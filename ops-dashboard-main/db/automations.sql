-- ops-dashboard: automations + automation_logs
--
-- Run this ONCE in the Supabase SQL editor:
--   https://supabase.com/dashboard/project/<ref>/sql
--
-- Tables:
--   automations       — one row per scheduled job. The `handler` text
--                       maps to a handler module in src/modules/
--                       automations/handlers/. `schedule` is a 5-field
--                       cron expression (node-cron format).
--   automation_logs   — append-only log of every run, used by the
--                       Automations tab to show recent history.
--
-- After running this, the seed block at the bottom inserts the three
-- automations the dashboard ships with (Weekly Meeting, Monthly
-- Invoice Reminder, Payday). Re-running the file is safe — seeds use
-- ON CONFLICT DO NOTHING keyed on (handler).

-- ---------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------

create extension if not exists "pgcrypto";

create table if not exists public.automations (
  id           uuid primary key default gen_random_uuid(),
  name         text not null,
  description  text,
  handler      text not null unique,                       -- key into the handler registry
  schedule     text not null,                              -- cron expression
  status       text not null default 'active'
                 check (status in ('active', 'paused', 'error')),
  last_run     timestamptz,
  last_result  text check (last_result in ('success', 'failed')),
  -- Free-form per-automation config. Each handler declares which keys
  -- it expects (see configSchema export in handlers/*.js). Currently
  -- used to store the chosen Slack channel IDs per automation — fetched
  -- via Slack's users.conversations API and picked through the UI
  -- dropdown rather than hard-coded env vars.
  config       jsonb not null default '{}'::jsonb,
  created_at   timestamptz not null default now()
);

-- Idempotent column add for existing installs that ran the previous
-- version of this file before the `config` column existed.
alter table public.automations
  add column if not exists config jsonb not null default '{}'::jsonb;

create table if not exists public.automation_logs (
  id             uuid primary key default gen_random_uuid(),
  automation_id  uuid not null references public.automations(id) on delete cascade,
  ran_at         timestamptz not null default now(),
  result         text not null check (result in ('success', 'failed')),
  message        text,
  duration_ms    int
);

create index if not exists automation_logs_automation_id_idx
  on public.automation_logs (automation_id, ran_at desc);

-- ---------------------------------------------------------------------
-- RLS — admin-only via server-side service role. Browser clients never
-- touch these tables directly; the /api/automations/* endpoints proxy
-- everything through the admin client. So no policies needed for
-- normal users; service role bypasses RLS automatically.
-- ---------------------------------------------------------------------

alter table public.automations     enable row level security;
alter table public.automation_logs enable row level security;

-- ---------------------------------------------------------------------
-- Seed: three default automations. handler is the lookup key into
-- src/modules/automations/registry.js.
-- ---------------------------------------------------------------------

insert into public.automations (name, description, handler, schedule, status)
values
  (
    'Weekly Meeting',
    'Creates 3 Zoom meetings (Customer Service, Product Listing, Supply Chain) and posts the links to #team-meeting every Monday at 09:00.',
    'weekly-meeting',
    '0 9 * * 1',
    'active'
  ),
  (
    'Monthly Invoice Reminder',
    'Posts a friendly reminder to #invoice-montaliving and the Bestfulfill channel on the 1st of every month at 09:00 to send the monthly invoice to velogoodsretail@gmail.com.',
    'monthly-invoice',
    '0 9 1 * *',
    'active'
  ),
  (
    'Payday',
    'Posts a payday reminder to #general on the 1st and 16th of every month at 09:00 with instructions about hours, the invoice template, and submission.',
    'payday',
    '0 9 1,16 * *',
    'active'
  )
on conflict (handler) do nothing;
