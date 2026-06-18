// Shared Supabase read helpers for the aggregator modules.
//
// All aggregators (supply-chain, home, finance) need overlapping
// slices of the same dataset (orders + line_items + fulfillments +
// parcelpanel_cache). This module centralises the queries so the
// PostgREST embedding shape is defined in one place, paginated
// uniformly, and consistently filtered.
//
// Why custom pagination instead of a single .range(0, 99999):
// PostgREST caps result sets at 1000 rows by default. For 60-day
// windows that's tight per-store, and dangerous when the operator
// later widens the window. We page in 1000-row chunks until the
// returned page is short — same idiom as the sync layer.

import { requireAdminClient } from "../../lib/supabase.js";

const PAGE = 1000;

// ---------------------------------------------------------------------
// Orders, optionally embedding fulfillments and/or line_items.
// ---------------------------------------------------------------------

/**
 * Read every order for one store within [fromIso, toIso]. Embeds
 * fulfillments by default (LEFT-JOIN-equivalent via PostgREST FK
 * relationship). Line items off by default — only finance/milestone
 * paths need them, and the join inflates the payload sharply on
 * stores with many SKUs per order.
 */
export async function readStoreOrders({
  store,
  fromIso,
  toIso,
  includeFulfillments = true,
  includeLineItems = false,
  financialStatuses = null,    // optional whitelist
  excludeCancelled = false,
}) {
  const supabase = requireAdminClient();
  const embeds = [];
  if (includeFulfillments) {
    embeds.push(
      "fulfillments ( id, shopify_fulfillment_id, tracking_number, tracking_company, tracking_url, shipment_status, created_at, updated_at )",
    );
  }
  if (includeLineItems) {
    embeds.push(
      "line_items ( id, shopify_variant_id, shopify_product_id, title, quantity, price, total_discount, unit_cost )",
    );
  }
  const selectExpr = [
    "id, shopify_order_id, order_number, order_date, updated_at, cancelled_at,",
    "financial_status, fulfillment_status,",
    "subtotal_price, total_price, total_tax, total_shipping, total_refunded,",
    "currency, customer_email, customer_name, customer_country",
    ...(embeds.length ? [","] : []),
    ...embeds.map((e, i) => (i === embeds.length - 1 ? e : `${e},`)),
  ].join(" ");

  console.log(
    `[supabase-reader] readStoreOrders store=${store} order_date >= ${fromIso} AND <= ${toIso}` +
    (excludeCancelled ? ' AND cancelled_at IS NULL' : '') +
    (Array.isArray(financialStatuses) && financialStatuses.length ? ` AND financial_status IN (${financialStatuses.join(',')})` : '') +
    ` (embeds: ${embeds.length ? embeds.map(e => e.split(' (')[0]).join('+') : 'none'})`,
  );

  const out = [];
  let offset = 0;
  for (;;) {
    let q = supabase
      .from("orders")
      .select(selectExpr)
      .eq("store", store)
      .gte("order_date", fromIso)
      .lte("order_date", toIso)
      .order("order_date", { ascending: false })
      .range(offset, offset + PAGE - 1);
    if (Array.isArray(financialStatuses) && financialStatuses.length) {
      q = q.in("financial_status", financialStatuses);
    }
    if (excludeCancelled) {
      q = q.is("cancelled_at", null);
    }
    const { data, error } = await q;
    if (error) throw new Error(`orders read (${store}): ${error.message}`);
    const rows = data || [];
    out.push(...rows);
    if (rows.length < PAGE) break;
    offset += PAGE;
  }
  console.log(
    `[supabase-reader] readStoreOrders store=${store} total=${out.length} rows`,
  );
  return out;
}

// ---------------------------------------------------------------------
// Parcel Panel cache lookups.
// ---------------------------------------------------------------------

/**
 * Bulk lookup of parcelpanel_cache rows for a set of (store, order_number)
 * pairs. Returns a Map keyed by `${store}__${order_number}` → row.
 *
 * We bucket per-store and use `.in('order_number', [...])` so it's one
 * round-trip per store rather than one per order.
 */
export async function readParcelpanelByOrders(pairs) {
  if (!pairs || pairs.length === 0) return new Map();
  const supabase = requireAdminClient();
  const byStore = new Map();
  for (const p of pairs) {
    if (!p?.store || !p?.order_number) continue;
    if (!byStore.has(p.store)) byStore.set(p.store, []);
    byStore.get(p.store).push(p.order_number);
  }
  const out = new Map();
  for (const [store, nums] of byStore) {
    // .in() supports up to a few thousand values inline; chunk for safety.
    const CHUNK = 500;
    for (let i = 0; i < nums.length; i += CHUNK) {
      const slice = nums.slice(i, i + CHUNK);
      const { data, error } = await supabase
        .from("parcelpanel_cache")
        .select(
          "store, order_number, pp_status, mapped_status, status_label, tracking_number, carrier_name, delivery_date, fulfillment_date, last_event_at, fetched_at",
        )
        .eq("store", store)
        .in("order_number", slice);
      if (error) throw new Error(`parcelpanel_cache read (${store}): ${error.message}`);
      for (const r of data || []) {
        out.set(`${r.store}__${r.order_number}`, r);
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------
// daily_revenue — used by Finance/Home when only aggregated totals
// are needed (no per-order detail).
// ---------------------------------------------------------------------

export async function readDailyRevenue({ store, fromDate, toDate }) {
  const supabase = requireAdminClient();
  const { data, error } = await supabase
    .from("daily_revenue")
    .select("store, date, order_count, total_revenue, currency")
    .eq("store", store)
    .gte("date", fromDate)
    .lte("date", toDate);
  if (error) throw new Error(`daily_revenue read (${store}): ${error.message}`);
  return data || [];
}
