// Supabase-backed mirror of the SQLite sync layer.
//
// During the SQLite→Supabase transition the shopify-sync module writes
// to BOTH stores: SQLite stays the source of truth for the existing
// aggregators (supply-chain, finance, home, milestones) while this
// module pumps the same data into Supabase so the new aggregators can
// be cut over one at a time. Once every aggregator reads from
// Supabase, the SQLite path is removed (step 5).
//
// Design notes:
//  - All public functions are async (Supabase RPC over the network).
//  - Bulk operations operate per Shopify page (≤250 orders) so we
//    keep RTT count to ~5 per page instead of ~5 per order:
//      1. upsert orders         → get uuid map
//      2. delete line_items     for those order uuids
//      3. insert line_items     in bulk
//      4. delete fulfillments   for those order uuids
//      5. insert fulfillments   in bulk
//  - Failures are surfaced so the caller can log + continue; the
//    SQLite write is the durability guarantee during this phase.
//  - Shopify IDs are stored as text (they can be very large ints;
//    text avoids JS BigInt landmines).

import { requireAdminClient } from "../../lib/supabase.js";

// ---------------------------------------------------------------------
// Field mappers — Shopify REST shape → Supabase row shape.
// ---------------------------------------------------------------------

function parseAmount(v) {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function customerNameFrom(o) {
  // Shopify's customer object may be absent (guest checkout) or partial.
  // The shipping/billing address sometimes carries a "name" field too;
  // fall through to that so admins see SOMETHING in the dashboard.
  const c = o?.customer;
  if (c) {
    const composed = [c.first_name, c.last_name].filter(Boolean).join(" ").trim();
    if (composed) return composed;
    if (c.default_address?.name) return c.default_address.name;
  }
  return o?.shipping_address?.name || o?.billing_address?.name || null;
}

function orderToSupabaseRow(o, storeSlug, syncedAtIso) {
  const country =
    o.shipping_address?.country_code ||
    o.billing_address?.country_code ||
    null;
  const totalShipping = parseAmount(
    o.total_shipping_price_set?.shop_money?.amount ?? o.total_shipping ?? null,
  );
  // Refunds total — match what Shopify Analytics shows as "Refunds"
  // (≡ "Returns"), which is the item value being refunded, not just
  // the cash transaction.
  //
  // Per-refund priority:
  //   1. refund_line_items[].subtotal — item subtotals being returned.
  //      Present on every refund regardless of payment path (cash
  //      refund / store credit / gift-card / manual adjustment via
  //      Shopify Returns app). This is what Shopify Analytics sums.
  //   2. transactions[].amount where kind='refund' — fallback ONLY
  //      when the refund has no refund_line_items (rare: manual cash
  //      adjustments without a tied item — e.g. shipping refund).
  //
  // Earlier code only used transactions[], which silently dropped
  // store-credit refunds and returns-app refunds without a tied
  // money-back txn. That undercounted refunds by ~70% on Luna Mae.
  let totalRefunded = 0;
  let hadAnyRefund = false;
  // Diagnostic trace — only for orders that Shopify itself marked
  // refunded/partially_refunded so we don't flood the terminal.
  const isRefundedOrder =
    o.financial_status === 'refunded' || o.financial_status === 'partially_refunded';
  const traceLines = isRefundedOrder ? [] : null;
  if (traceLines) {
    traceLines.push(
      `[refund-trace] order=${o.id} (${o.name || ''}) fin=${o.financial_status} refunds.length=${(o.refunds || []).length}`,
    );
  }
  for (const r of o.refunds || []) {
    let perRefundItem = 0;
    const rliCount = (r.refund_line_items || []).length;
    for (const rli of r.refund_line_items || []) {
      const sub = parseAmount(rli.subtotal);
      if (Number.isFinite(sub)) perRefundItem += sub;
    }
    let perRefundCash = 0;
    const txCount = (r.transactions || []).length;
    let refundTxCount = 0;
    for (const t of r.transactions || []) {
      if (t.kind === "refund") {
        refundTxCount += 1;
        const amt = parseAmount(t.amount);
        if (Number.isFinite(amt)) perRefundCash += amt;
      }
    }
    if (traceLines) {
      traceLines.push(
        `  refund=${r.id} refund_line_items=${rliCount} (Σsubtotal=${perRefundItem.toFixed(2)})  ` +
        `transactions=${txCount} (kind=refund × ${refundTxCount}, Σamount=${perRefundCash.toFixed(2)})`,
      );
    }
    if (perRefundItem > 0) {
      totalRefunded += perRefundItem;
      hadAnyRefund = true;
      continue;
    }
    // Fallback path — no refund_line_items, look at the cash txn.
    if (perRefundCash > 0) {
      totalRefunded += perRefundCash;
      hadAnyRefund = true;
    }
  }
  if (traceLines) {
    traceLines.push(
      `  → total_refunded = ${hadAnyRefund ? totalRefunded.toFixed(2) : 'NULL'} (${o.currency || '?'})`,
    );
    console.log(traceLines.join('\n'));
  }
  return {
    store: storeSlug,
    shopify_order_id: String(o.id),
    order_number: o.name || null,
    order_date: o.created_at,
    updated_at: o.updated_at,
    cancelled_at: o.cancelled_at || null,
    financial_status: o.financial_status || null,
    fulfillment_status: o.fulfillment_status || null,
    subtotal_price: parseAmount(o.subtotal_price),
    total_price: parseAmount(o.total_price),
    total_tax: parseAmount(o.total_tax),
    total_shipping: totalShipping,
    // total_discounts read directly from Shopify (matches what the
    // old finance-shopify path used, and what Shopify Analytics
    // shows as the "Discounts" line). Avoids re-deriving from
    // line_items.price which has ambiguous semantics around line-level
    // discounts.
    total_discounts: parseAmount(o.total_discounts),
    total_refunded: hadAnyRefund ? Number(totalRefunded.toFixed(2)) : null,
    currency: o.currency || null,
    customer_email: o.email || o.contact_email || o.customer?.email || null,
    customer_name: customerNameFrom(o),
    customer_country: country,
    synced_at: syncedAtIso,
  };
}

function lineItemToSupabaseRow(li, orderUuid, storeSlug, costByVariantId) {
  const cost = li.variant_id != null ? costByVariantId.get(li.variant_id) : null;
  return {
    order_id: orderUuid,
    store: storeSlug,
    shopify_variant_id: li.variant_id == null ? null : String(li.variant_id),
    shopify_product_id: li.product_id == null ? null : String(li.product_id),
    title: li.title || li.name || null,
    quantity: Number(li.quantity) || 0,
    price: parseAmount(li.price),
    total_discount: parseAmount(li.total_discount),
    unit_cost: cost == null ? null : cost,
  };
}

// Per-refund row for the order_refunds table. Captures both the
// item-value side (subtotal + total_tax from refund_line_items, the
// signal Shopify Analytics's "Returns" line aggregates) and the cash
// side (transactions[].amount where kind='refund'). Finance uses
// subtotal when present, cash_amount as the fallback for refunds with
// no line-items breakdown (a common shape on the orders.json payload).
function refundToSupabaseRow(r, orderUuid, storeSlug) {
  let subtotal = 0;
  let totalTax = 0;
  let hasItems = false;
  for (const rli of r.refund_line_items || []) {
    const sub = parseAmount(rli.subtotal);
    const tax = parseAmount(rli.total_tax);
    if (Number.isFinite(sub)) { subtotal += sub; hasItems = true; }
    if (Number.isFinite(tax)) totalTax += tax;
  }
  let cashAmount = 0;
  let hasCash = false;
  for (const t of r.transactions || []) {
    if (t.kind === "refund") {
      const amt = parseAmount(t.amount);
      if (Number.isFinite(amt)) { cashAmount += amt; hasCash = true; }
    }
  }
  return {
    order_id: orderUuid,
    store: storeSlug,
    shopify_refund_id: String(r.id),
    created_at: r.created_at,
    subtotal: hasItems ? Number(subtotal.toFixed(2)) : null,
    total_tax: hasItems ? Number(totalTax.toFixed(2)) : null,
    cash_amount: hasCash ? Number(cashAmount.toFixed(2)) : null,
  };
}

function fulfillmentToSupabaseRow(f, orderUuid, storeSlug) {
  const trackingNumber =
    f.tracking_number ||
    (Array.isArray(f.tracking_numbers) ? f.tracking_numbers[0] : null) ||
    null;
  const trackingUrl =
    f.tracking_url ||
    (Array.isArray(f.tracking_urls) ? f.tracking_urls[0] : null) ||
    null;
  return {
    order_id: orderUuid,
    store: storeSlug,
    shopify_fulfillment_id: String(f.id),
    tracking_number: trackingNumber,
    tracking_company: f.tracking_company || null,
    tracking_url: trackingUrl,
    shipment_status: f.shipment_status || null,
    created_at: f.created_at || null,
    updated_at: f.updated_at || null,
  };
}

// ---------------------------------------------------------------------
// Bulk page write — the hot path called once per Shopify page.
// ---------------------------------------------------------------------

/**
 * Mirror one Shopify page of orders to Supabase. The page may contain
 * mixed new + updated orders; we upsert blindly on
 * (store, shopify_order_id) and then REPLACE the order's line_items
 * and fulfillments so Shopify-side deletions propagate.
 *
 * Returns { ordersWritten, lineItems, fulfillments } counts.
 * Throws on Supabase errors so the caller can log + decide.
 */
export async function syncPageToSupabase({
  pageOrders,
  storeSlug,
  costByVariantId,
  syncedAtIso,
}) {
  if (!pageOrders || pageOrders.length === 0) {
    return { ordersWritten: 0, lineItems: 0, fulfillments: 0 };
  }
  const supabase = requireAdminClient();

  // 1) Bulk upsert orders, returning the uuid for each Shopify id so
  //    we can FK line_items and fulfillments to it below.
  const orderRows = pageOrders.map((o) => orderToSupabaseRow(o, storeSlug, syncedAtIso));
  const { data: upserted, error: upErr } = await supabase
    .from("orders")
    .upsert(orderRows, { onConflict: "store,shopify_order_id" })
    .select("id, shopify_order_id");
  if (upErr) throw new Error(`orders upsert: ${upErr.message}`);

  const uuidByShopifyOrderId = new Map();
  for (const r of upserted || []) {
    uuidByShopifyOrderId.set(String(r.shopify_order_id), r.id);
  }

  const orderUuids = [...uuidByShopifyOrderId.values()];

  // 2) Delete existing line_items for these orders, then bulk-insert
  //    the fresh set. Delete-first means Shopify-side line removals
  //    propagate (an upsert alone wouldn't drop them).
  if (orderUuids.length > 0) {
    const { error: delLiErr } = await supabase
      .from("line_items")
      .delete()
      .in("order_id", orderUuids);
    if (delLiErr) throw new Error(`line_items delete: ${delLiErr.message}`);
  }

  const lineItemRows = [];
  for (const o of pageOrders) {
    const orderUuid = uuidByShopifyOrderId.get(String(o.id));
    if (!orderUuid) continue;
    for (const li of o.line_items || []) {
      lineItemRows.push(lineItemToSupabaseRow(li, orderUuid, storeSlug, costByVariantId));
    }
  }
  if (lineItemRows.length > 0) {
    // Chunk at 1000 rows — well under Postgrest's default 1000-row
    // payload limit, generous headroom for big-page bulk syncs.
    for (const chunk of chunked(lineItemRows, 1000)) {
      const { error: liErr } = await supabase.from("line_items").insert(chunk);
      if (liErr) throw new Error(`line_items insert: ${liErr.message}`);
    }
  }

  // 3) Same pattern for fulfillments — delete + insert. Mirrors
  //    Shopify-side fulfillment cancellations.
  if (orderUuids.length > 0) {
    const { error: delFErr } = await supabase
      .from("fulfillments")
      .delete()
      .in("order_id", orderUuids);
    if (delFErr) throw new Error(`fulfillments delete: ${delFErr.message}`);
  }

  const fulfillmentRows = [];
  for (const o of pageOrders) {
    const orderUuid = uuidByShopifyOrderId.get(String(o.id));
    if (!orderUuid) continue;
    for (const f of o.fulfillments || []) {
      fulfillmentRows.push(fulfillmentToSupabaseRow(f, orderUuid, storeSlug));
    }
  }
  if (fulfillmentRows.length > 0) {
    for (const chunk of chunked(fulfillmentRows, 1000)) {
      const { error: fErr } = await supabase.from("fulfillments").insert(chunk);
      if (fErr) throw new Error(`fulfillments insert: ${fErr.message}`);
    }
  }

  // 4) order_refunds — one row per refund record, dated by Shopify's
  //    refund.created_at so Finance can bucket by refund period
  //    rather than order period. Same delete-then-insert pattern.
  if (orderUuids.length > 0) {
    const { error: delRErr } = await supabase
      .from("order_refunds")
      .delete()
      .in("order_id", orderUuids);
    if (delRErr) throw new Error(`order_refunds delete: ${delRErr.message}`);
  }
  const refundRows = [];
  for (const o of pageOrders) {
    const orderUuid = uuidByShopifyOrderId.get(String(o.id));
    if (!orderUuid) continue;
    for (const r of o.refunds || []) {
      refundRows.push(refundToSupabaseRow(r, orderUuid, storeSlug));
    }
  }
  if (refundRows.length > 0) {
    for (const chunk of chunked(refundRows, 1000)) {
      const { error: rErr } = await supabase.from("order_refunds").insert(chunk);
      if (rErr) throw new Error(`order_refunds insert: ${rErr.message}`);
    }
  }

  return {
    ordersWritten: upserted?.length || 0,
    lineItems: lineItemRows.length,
    fulfillments: fulfillmentRows.length,
    refunds: refundRows.length,
  };
}

// ---------------------------------------------------------------------
// sync_state — per-store cursor tracking
// ---------------------------------------------------------------------

// Count of orders currently in Supabase for one store. Used by the
// incremental-vs-bulk decision in shopify-sync (an empty store always
// gets a bulk regardless of sync_state, so a wiped DB rebuilds clean).
export async function getOrderCountSupabase(storeSlug) {
  const supabase = requireAdminClient();
  const { count, error } = await supabase
    .from("orders")
    .select("id", { count: "exact", head: true })
    .eq("store", storeSlug);
  if (error) throw new Error(`order count: ${error.message}`);
  return count || 0;
}

export async function getSupabaseSyncState(storeSlug) {
  const supabase = requireAdminClient();
  const { data, error } = await supabase
    .from("sync_state")
    .select("store, last_full_sync, last_incremental_sync, total_orders_synced, sync_status, last_error")
    .eq("store", storeSlug)
    .maybeSingle();
  if (error) throw new Error(`sync_state read: ${error.message}`);
  return data || null;
}

export async function setSupabaseSyncState(storeSlug, fields) {
  const supabase = requireAdminClient();
  const payload = { store: storeSlug, ...fields, updated_at: new Date().toISOString() };
  const { error } = await supabase
    .from("sync_state")
    .upsert(payload, { onConflict: "store" });
  if (error) throw new Error(`sync_state write: ${error.message}`);
}

// ---------------------------------------------------------------------
// daily_revenue — recomputed in full after every sync run.
// Cheap: one aggregation query + ~60-90 upserts per store.
// ---------------------------------------------------------------------

/**
 * Recompute the daily_revenue rollup for one store. Pulls every order
 * within the last `windowDays` days (default 365) and groups by
 * (date, currency) client-side. Upserts each bucket on
 * (store, date, currency).
 *
 * Why client-side groupBy: keeps us out of writing a Postgres function
 * just for this. Volumes are tiny (≤ tens of thousands of order rows
 * per store within the window), the query returns the aggregated set,
 * and upserts go in 1000-row chunks.
 */
export async function recomputeDailyRevenue(storeSlug, { windowDays = 365 } = {}) {
  const supabase = requireAdminClient();
  const since = new Date();
  since.setUTCDate(since.getUTCDate() - windowDays);
  since.setUTCHours(0, 0, 0, 0);

  // Page through orders so we don't exceed Postgrest's default 1000-row
  // SELECT limit. Each page goes into the in-memory aggregator.
  const PAGE = 1000;
  const buckets = new Map(); // key = `${day}|${currency}` -> { day, currency, count, sum }
  let offset = 0;
  for (;;) {
    const { data, error } = await supabase
      .from("orders")
      .select("order_date, total_price, currency, financial_status")
      .eq("store", storeSlug)
      .gte("order_date", since.toISOString())
      .order("order_date", { ascending: true })
      .range(offset, offset + PAGE - 1);
    if (error) throw new Error(`orders read: ${error.message}`);
    const rows = data || [];
    for (const r of rows) {
      // Cancelled/voided orders shouldn't show up as revenue. Refunds
      // (financial_status = 'refunded' / 'partially_refunded') are
      // edge-y — keeping them in the gross-revenue bucket for now to
      // match what Finance has historically shown; refine later if
      // the operator wants net-of-refunds.
      if (r.financial_status === "voided") continue;
      const day = (r.order_date || "").slice(0, 10); // YYYY-MM-DD
      const currency = r.currency || "UNK";
      const price = Number(r.total_price) || 0;
      const key = `${day}|${currency}`;
      const cur = buckets.get(key);
      if (cur) {
        cur.count += 1;
        cur.sum += price;
      } else {
        buckets.set(key, { day, currency, count: 1, sum: price });
      }
    }
    if (rows.length < PAGE) break;
    offset += PAGE;
  }

  const rows = [...buckets.values()].map((b) => ({
    store: storeSlug,
    date: b.day,
    currency: b.currency,
    order_count: b.count,
    total_revenue: Number(b.sum.toFixed(2)),
    updated_at: new Date().toISOString(),
  }));

  if (rows.length === 0) return { bucketsUpserted: 0 };

  for (const chunk of chunked(rows, 1000)) {
    const { error } = await supabase
      .from("daily_revenue")
      .upsert(chunk, { onConflict: "store,date,currency" });
    if (error) throw new Error(`daily_revenue upsert: ${error.message}`);
  }
  return { bucketsUpserted: rows.length };
}

// ---------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------

function* chunked(arr, size) {
  for (let i = 0; i < arr.length; i += size) {
    yield arr.slice(i, i + size);
  }
}
