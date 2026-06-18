-- ops-dashboard: profiles table + RLS policies
--
-- Run this ONCE in the Supabase SQL editor for your project:
--   https://supabase.com/dashboard/project/<ref>/sql
--
-- After running, you can create the first admin user with:
--   node scripts/setup-admin.js
--
-- ---------------------------------------------------------------------
-- Profiles table — one row per auth.users entry, holding the
-- ops-dashboard-specific user attributes (username, display name,
-- role). The `id` PK doubles as the FK into auth.users so a deleted
-- auth user cascades to its profile.
-- ---------------------------------------------------------------------

create table if not exists public.profiles (
  id          uuid primary key references auth.users(id) on delete cascade,
  username    text unique not null,
  email       text,
  name        text,
  role        text not null check (role in ('admin', 'employee', 'supplier')),
  created_at  timestamptz not null default now()
);

create index if not exists profiles_username_idx on public.profiles (username);
create index if not exists profiles_role_idx     on public.profiles (role);

-- ---------------------------------------------------------------------
-- Row Level Security
-- ---------------------------------------------------------------------
-- The anon-key client (e.g. browser code, if it ever queries profiles
-- directly) is allowed to read its OWN profile only. All writes
-- (insert/update/delete) are restricted to the service role, so the
-- only way to create or mutate profiles is through the server-side
-- code (setup-admin.js, future admin-edit endpoints).
-- ---------------------------------------------------------------------

alter table public.profiles enable row level security;

drop policy if exists "users read own profile" on public.profiles;
create policy "users read own profile"
  on public.profiles
  for select
  using (auth.uid() = id);

-- No insert/update/delete policies for anon/authenticated users.
-- Service role bypasses RLS automatically, so server-side code works.
