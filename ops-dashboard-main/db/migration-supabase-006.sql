-- ops-dashboard migration 006: per-user tab permissions
--
-- Replaces role-based access with an explicit per-user permission
-- array. The `role` column stays as a human-readable category label
-- (Admin / Employee / Supplier), but access decisions read from
-- `permissions` instead.
--
-- Permission keys mirror the sidebar tab IDs:
--   home, lister, ai-lister, finance, supply-chain,
--   milestones, automations, settings
--
-- Run ONCE in the Supabase SQL editor:
--   https://supabase.com/dashboard/project/<ref>/sql
--
-- After running:
--   - Existing users are backfilled with permissions matching their
--     previous role-default (admin = all, employee = day-to-day tabs,
--     supplier = home only).
--   - New users created via POST /api/users start with whatever the
--     admin passes in; the operator picks tabs explicitly.

alter table public.profiles
  add column if not exists permissions text[] not null default '{}'::text[];

-- Backfill: only touch rows where permissions is still the default
-- empty array, so re-running this migration is safe.
update public.profiles
   set permissions = array[
         'home','lister','ai-lister','finance',
         'supply-chain','milestones','automations','settings'
       ]
 where role = 'admin' and permissions = '{}'::text[];

update public.profiles
   set permissions = array['home','lister','ai-lister','supply-chain']
 where role = 'employee' and permissions = '{}'::text[];

update public.profiles
   set permissions = array['home']
 where role = 'supplier' and permissions = '{}'::text[];

create index if not exists profiles_permissions_gin
  on public.profiles using gin (permissions);
