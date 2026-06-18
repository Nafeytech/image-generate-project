-- ops-dashboard: Supabase migration v3 — total_discounts on orders
--
-- Run this in the Supabase SQL editor AFTER v2.
--
-- Why: finance-supabase originally derived discounts from
--   gross_sales − subtotal_price (where gross_sales = Σ price×qty over
--   line_items). That math holds in theory, but it's fragile against
--   line-level discount semantics and goes to €0 if line_items aren't
--   loaded for some reason. The old finance-shopify path read Shopify's
--   own total_discounts field per order. Storing it directly gets us
--   back to that source-of-truth.
--
-- Idempotent.
-- ----------------------------------------------------------------------

alter table public.orders
  add column if not exists total_discounts numeric(12, 2);
