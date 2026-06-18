-- ops-dashboard: SQLite → Supabase migration
--
-- Run this ONCE in the Supabase SQL editor:
--   https://supabase.com/dashboard/project/<ref>/sql
--
-- After this runs successfully (8 new tables + indexes + RLS), the
-- next phase rewrites src/modules/sync/ to write into these tables
-- instead of the local SQLite file. The dashboard keeps working off
-- SQLite until the sync rewrite lands; this migration is purely
-- additive.
--
-- Idempotent: every statement uses IF NOT EXISTS so the operator can
-- re-run the file safely (e.g. after editing a column).
--
-- Conventions:
--  - PRIMARY KEYs are uuid (default gen_random_uuid()) for consistency
--    with the existing profiles/automations tables.
--  - Shopify-side identifiers are stored as text (Shopify IDs can be
--    huge bigints; text is safer + Shopify already returns them as
--    strings via GraphQL/REST).
--  - All time columns are timestamptz (UTC). The `date` type is only
--    used for the daily_revenue bucket key.
--  - `store` is the slug (e.g. "luna-mae", "monta-living") from the
--    per-store config.json.
--  - RLS is ENABLED with no policies → every table is service-role-only.
--    All reads/writes go through the Node server using
--    SUPABASE_SERVICE_ROLE_KEY (src/lib/supabase.js → supabaseAdmin).
--
-- ----------------------------------------------------------------------

create extension if not exists "pgcrypto";

-- ============================================================================
-- 1) ORDERS — one row per Shopify order, deduped by (store, shopify_order_id)
-- ============================================================================
create table if not exists public.orders (
  id                  uuid primary key default gen_random_uuid(),
  store               text not null,
  shopify_order_id    text not null,
  order_number        text,
  order_date          timestamptz not null,                       -- Shopify created_at
  updated_at          timestamptz,                                -- Shopify updated_at
  financial_status    text,
  fulfillment_status  text,
  subtotal_price      numeric(12, 2),
  total_price         numeric(12, 2),
  total_tax           numeric(12, 2),
  total_shipping      numeric(12, 2),
  currency            text,
  customer_email      text,
  customer_name       text,
  customer_country    text,
  synced_at           timestamptz not null default now(),
  created_at          timestamptz not null default now(),
  unique (store, shopify_order_id)
);

create index if not exists orders_store_date_idx       on public.orders (store, order_date desc);
create index if not exists orders_store_status_idx     on public.orders (store, financial_status);
create index if not exists orders_order_number_idx     on public.orders (order_number);
create index if not exists orders_updated_at_idx       on public.orders (updated_at);

alter table public.orders enable row level security;

-- ============================================================================
-- 2) LINE_ITEMS — kept relational (NOT jsonb) so milestone-detector can
-- aggregate per-product sales counts via simple SUM/GROUP BY queries.
-- ============================================================================
create table if not exists public.line_items (
  id                   uuid primary key default gen_random_uuid(),
  order_id             uuid not null references public.orders(id) on delete cascade,
  store                text not null,                              -- denormalized for store-scoped queries
  shopify_variant_id   text,
  shopify_product_id   text,
  title                text,
  quantity             integer,
  price                numeric(12, 2),
  total_discount       numeric(12, 2),
  unit_cost            numeric(12, 2)
);

create index if not exists line_items_order_id_idx     on public.line_items (order_id);
create index if not exists line_items_store_product_idx on public.line_items (store, shopify_product_id);

alter table public.line_items enable row level security;

-- ============================================================================
-- 3) FULFILLMENTS — Shopify fulfillment records, joined to orders by uuid FK.
-- Parcel Panel tracking data lives in the separate parcelpanel_cache table
-- (different TTL, different source) — `shipment_status` here is whatever
-- Shopify itself returned at sync time.
-- ============================================================================
create table if not exists public.fulfillments (
  id                       uuid primary key default gen_random_uuid(),
  order_id                 uuid not null references public.orders(id) on delete cascade,
  store                    text not null,
  shopify_fulfillment_id   text not null,
  tracking_number          text,
  tracking_company         text,                                   -- carrier name as Shopify reports
  tracking_url             text,
  shipment_status          text,                                   -- raw Shopify shipment_status
  created_at               timestamptz,                            -- Shopify-side created_at
  updated_at               timestamptz,                            -- Shopify-side updated_at
  synced_at                timestamptz not null default now(),
  unique (store, shopify_fulfillment_id)
);

create index if not exists fulfillments_order_id_idx       on public.fulfillments (order_id);
create index if not exists fulfillments_store_status_idx   on public.fulfillments (store, shipment_status);

alter table public.fulfillments enable row level security;

-- ============================================================================
-- 4) PARCELPANEL_CACHE — per-store, per-order_number cached carrier
-- checkpoint from the Parcel Panel API. `mapped_status` is the
-- ops-dashboard 6-value lifecycle (pending/info_received/in_transit/
-- outreach/no_status/delivered) computed from pp_status.
-- ============================================================================
create table if not exists public.parcelpanel_cache (
  id                 uuid primary key default gen_random_uuid(),
  store              text not null,
  order_number       text not null,
  pp_status          text,                                         -- raw uppercase from API
  mapped_status      text,                                         -- our 6-value lifecycle
  status_label       text,
  tracking_number    text,
  carrier_name       text,
  delivery_date      timestamptz,
  fulfillment_date   timestamptz,
  last_event_at      timestamptz,
  fetched_at         timestamptz not null default now(),
  unique (store, order_number)
);

create index if not exists parcelpanel_fetched_at_idx       on public.parcelpanel_cache (fetched_at);
create index if not exists parcelpanel_store_mapped_idx     on public.parcelpanel_cache (store, mapped_status);

alter table public.parcelpanel_cache enable row level security;

-- ============================================================================
-- 5) SYNC_STATE — one row per store. Tracks where the last bulk/incremental
-- sync left off so the scheduler can resume from the right point.
-- ============================================================================
create table if not exists public.sync_state (
  store                  text primary key,
  last_full_sync         timestamptz,
  last_incremental_sync  timestamptz,
  total_orders_synced    integer,
  sync_status            text,                                     -- 'idle' | 'syncing' | 'error'
  last_error             text,
  updated_at             timestamptz not null default now()
);

alter table public.sync_state enable row level security;

-- ============================================================================
-- 6) DAILY_REVENUE — pre-aggregated daily totals per (store, currency).
-- Recomputed by the sync layer after each bulk/incremental run so the
-- Finance and Home tabs can render KPI cards without scanning the full
-- orders table on every request. Upsert key: (store, date, currency).
-- ============================================================================
create table if not exists public.daily_revenue (
  id              uuid primary key default gen_random_uuid(),
  store           text not null,
  date            date not null,                                   -- YYYY-MM-DD bucket
  order_count     integer not null default 0,
  total_revenue   numeric(14, 2) not null default 0,
  currency        text not null,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  unique (store, date, currency)
);

create index if not exists daily_revenue_store_date_idx on public.daily_revenue (store, date desc);

alter table public.daily_revenue enable row level security;

-- ============================================================================
-- 7) PRODUCT_MILESTONES — per-product baseline used by the Milestones tab.
-- sales_at_import freezes the historical Shopify sales count the moment
-- the product is first detected; everything in milestone_events is
-- counted against that baseline.
-- ============================================================================
create table if not exists public.product_milestones (
  id                  uuid primary key default gen_random_uuid(),
  shopify_product_id  text not null,
  store               text not null,
  product_title       text not null,
  sales_at_import     integer not null,
  first_detected_at   timestamptz not null,
  created_at          timestamptz not null default now(),
  unique (shopify_product_id, store)
);

create index if not exists product_milestones_store_idx on public.product_milestones (store);

alter table public.product_milestones enable row level security;

-- ============================================================================
-- 8) MILESTONE_EVENTS — one row per (product, milestone_type) the moment
-- salesSinceImport crosses the threshold. notified_at stays NULL until
-- the weekly digest sends it; marked_done_at stays NULL until the
-- operator clicks "Mark done".
-- ============================================================================
create table if not exists public.milestone_events (
  id                  uuid primary key default gen_random_uuid(),
  shopify_product_id  text not null,
  store               text not null,
  milestone_type      text not null,                               -- 'qc_30' | 'deduction_50' | 'deduction_100' | 'deduction_250' | 'deduction_500'
  milestone_count     integer not null,                            -- 30 | 50 | 100 | 250 | 500
  reached_at          timestamptz not null,
  notified_at         timestamptz,
  marked_done_at      timestamptz,
  marked_done_by      text,
  notes               text,
  unique (shopify_product_id, store, milestone_type)
);

create index if not exists milestone_events_unotified_idx
  on public.milestone_events (notified_at) where notified_at is null;
create index if not exists milestone_events_undone_idx
  on public.milestone_events (marked_done_at) where marked_done_at is null;
create index if not exists milestone_events_product_idx
  on public.milestone_events (shopify_product_id, store);

alter table public.milestone_events enable row level security;
