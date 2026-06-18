-- ops-dashboard: Supabase migration v2 — additional columns on `orders`
--
-- Run this ONCE in the Supabase SQL editor AFTER db/migration-supabase.sql.
--   https://supabase.com/dashboard/project/<ref>/sql
--
-- After this, the next full sync will populate the new fields and the
-- migrated aggregators (supply-chain, home, finance) can compute
-- cancellations and refund totals without falling back to raw_json.
--
-- Idempotent: every column add uses IF NOT EXISTS.
-- ----------------------------------------------------------------------

alter table public.orders
  add column if not exists cancelled_at    timestamptz;

alter table public.orders
  add column if not exists total_refunded  numeric(12, 2);

-- Useful when supply-chain filters out cancelled orders in bulk.
create index if not exists orders_cancelled_at_idx on public.orders (cancelled_at)
  where cancelled_at is not null;
