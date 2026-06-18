-- ops-dashboard: Supabase migration v4 — per-refund table
--
-- Run this in the Supabase SQL editor AFTER v3.
--
-- Why: the Finance tab needs to match Shopify Analytics's "Refunds"
-- line, which buckets refunds by the date the refund was PROCESSED
-- (refund.created_at), not by the date the original order was placed
-- (order.order_date). A refund issued in April against an order
-- placed in March belongs to April's Refunds figure.
--
-- The previous orders.total_refunded column rolls every refund into a
-- single per-order total, dated by order_date — fine for the existing
-- Supply Chain view but wrong for Finance period accounting. This
-- table stores each refund as its own row with its own created_at so
-- Finance can filter on it directly.
--
-- After this runs + a full re-sync:
--   - orders.total_refunded stays as a per-order roll-up (used by
--     Supply Chain card-level views and the diagnose-finance script)
--   - order_refunds is the source of truth for Finance's refund total
--
-- Idempotent — re-running the file is safe.
-- ----------------------------------------------------------------------

create extension if not exists "pgcrypto";

create table if not exists public.order_refunds (
  id                 uuid primary key default gen_random_uuid(),
  order_id           uuid not null references public.orders(id) on delete cascade,
  store              text not null,
  shopify_refund_id  text not null,
  created_at         timestamptz not null,                   -- when Shopify created the refund record
  -- Sum of refund_line_items[].subtotal for this refund. Matches
  -- Shopify Analytics's "Returns" line semantics (item value, pre-tax).
  subtotal           numeric(12, 2),
  -- Sum of refund_line_items[].total_tax. Tracked separately so Finance
  -- can decide whether to include or exclude refunded tax.
  total_tax          numeric(12, 2),
  -- Sum of transactions[].amount where kind='refund'. The actual cash
  -- movement back to the customer. Used as the fallback when
  -- refund_line_items is empty (manual cash-only refunds, store credit
  -- adjustments, etc.) — which is the common shape on the orders.json
  -- payload.
  cash_amount        numeric(12, 2),
  -- Once-per-(store, refund_id) uniqueness so upsert / delete-insert
  -- on re-sync stays clean.
  unique (store, shopify_refund_id)
);

create index if not exists order_refunds_store_created_idx
  on public.order_refunds (store, created_at desc);
create index if not exists order_refunds_order_id_idx
  on public.order_refunds (order_id);

alter table public.order_refunds enable row level security;
