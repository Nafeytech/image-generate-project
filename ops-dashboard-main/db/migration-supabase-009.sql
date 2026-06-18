-- ops-dashboard migration 009: Hubstaff payroll rate per member
--
-- Adds the two fields needed to compute labor cost on the Team tab
-- and the Finance "Labor cost" KPI:
--
--   - pay_rate      hourly rate (decimal). Hubstaff returns it as a
--                   string on the members payload ("3.5"); the sync
--                   parses to numeric before writing.
--   - pay_currency  ISO-3 code (USD/EUR/...). Comes from the same
--                   row's `currency` field. Stored separately so the
--                   Team tab can render rates in their native
--                   currency without re-running an FX lookup per
--                   render.
--
-- Both nullable: owners + members without a pay rate set in Hubstaff
-- legitimately have no value. Labor-cost math skips those rows.
--
-- Run ONCE in the Supabase SQL editor:
--   https://supabase.com/dashboard/project/<ref>/sql

alter table public.hubstaff_users
  add column if not exists pay_rate     numeric(10, 2),
  add column if not exists pay_currency text;
