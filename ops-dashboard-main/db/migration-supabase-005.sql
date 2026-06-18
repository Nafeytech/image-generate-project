-- ops-dashboard migration 005: profile deactivation
--
-- Adds a deactivated_at timestamp so the Settings → User Management
-- page can flag accounts as inactive without deleting them. Logins
-- are blocked at the Supabase Auth layer via auth.admin.updateUserById
-- with a ban_duration; this column exists so the UI can render the
-- "deactivated" state and so we never lose the deactivation history.
--
-- Run ONCE in the Supabase SQL editor:
--   https://supabase.com/dashboard/project/<ref>/sql
--
-- After migrating, deactivated accounts will:
--   - have profiles.deactivated_at set to the moment they were
--     deactivated (NULL = still active)
--   - have auth.users.banned_until set ~100 years in the future,
--     which makes signInWithPassword refuse the account
-- Reactivation simply nulls deactivated_at and clears the ban.

alter table public.profiles
  add column if not exists deactivated_at timestamptz;

create index if not exists profiles_deactivated_at_idx
  on public.profiles (deactivated_at);
