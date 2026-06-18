-- ops-dashboard migration 007: free-text roles + owner account
--
-- Two changes:
--   1. The role column's CHECK constraint is dropped so the operator
--      can type any label (manager, finance, contractor, whatever) —
--      role is now a free-text category, no longer the gate for
--      access decisions. Permissions drive access (see migration 006).
--
--   2. The username='stan' account is promoted to role='owner'. The
--      owner role is special: the server refuses to assign or modify
--      it via /api/users (including by the owner themselves for the
--      role field), so the seat is locked in. Adjust the WHERE clause
--      below if the operator's username differs.
--
-- Run ONCE in the Supabase SQL editor:
--   https://supabase.com/dashboard/project/<ref>/sql

alter table public.profiles
  drop constraint if exists profiles_role_check;

update public.profiles
   set role = 'owner'
 where username = 'stan';
