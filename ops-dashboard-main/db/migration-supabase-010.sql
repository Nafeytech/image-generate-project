-- ops-dashboard migration 010: status-change + ETA on parcelpanel_cache
--
-- Two new columns enable a sharper "delay" definition than what the
-- aggregator can compute from order_date / fulfillment_date alone:
--
--   - status_changed_at      when the current mapped_status was last
--                            entered. Computed from the checkpoints
--                            array on each ParcelPanel pull: walk
--                            chronologically and pick the start of
--                            the most recent contiguous run where
--                            checkpoint.status equals shipment.status.
--                            Null if no matching checkpoint exists
--                            (heuristic-only stores never populate it).
--
--   - estimated_delivery_date the carrier's own ETA (top-level
--                             estimated_delivery_date field). Stored
--                             as DATE because the API returns just
--                             a calendar day, not a moment.
--
-- Both columns nullable: not every shipment has checkpoints, and
-- carriers don't always provide an ETA. The Supply Chain aggregator
-- treats missing status_changed_at as "fall back to the old
-- order_date / fulfillment_date age".
--
-- Run ONCE in the Supabase SQL editor:
--   https://supabase.com/dashboard/project/<ref>/sql

alter table public.parcelpanel_cache
  add column if not exists status_changed_at       timestamptz,
  add column if not exists estimated_delivery_date date;
