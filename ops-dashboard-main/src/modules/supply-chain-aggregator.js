// Supply Chain dashboard aggregator. Reads orders + fulfillments from
// the local SQLite cache (sync/db.js); no live Shopify calls.
//
// 6-status state machine — picked over the earlier 4-state version
// because it matches how the operator triages orders day-to-day:
//
//   pending        — no fulfillment / no tracking yet (warehouse to-do)
//   info_received  — fulfillment created, tracking number issued, but
//                    the carrier hasn't reported a real status yet
//   in_transit     — carrier reported in_transit / out_for_delivery
//   outreach       — needs customer action (ready_for_pickup,
//                    attempted_delivery)
//   no_status      — has tracking but the last fulfillment update is
//                    > 7 days old AND not delivered (needs operator
//                    research; carrier may have lost the parcel)
//   delivered      — carrier reported delivered
//
// "Delayed" is a separate boolean flag, NOT a status. The flag fires
// per-status with different thresholds — a parcel that's been sitting
// in pending for 6 days is operationally a different problem from
// one that's been in transit for 12 days, and a single global
// threshold (the earlier 15d catch-all) blurred them together. The
// UI surfaces this as a red row-tint, independent of which status
// pill the row shows.
//
// Thresholds (per the operator's experience with intl shipping to
// AU/GB/NL):
//   pending / info_received  — > 5 days  (warehouse should have shipped
//                                          by now / carrier should have
//                                          picked it up by now)
//   in_transit               — > 10 days (transit window for normal
//                                          intl is 5-10d; >10 = stuck)
//   other statuses           — never flagged (delivered = done;
//                                              out_for_delivery is
//                                              short-lived; ready_for_
//                                              pickup waits on
//                                              customer; exception /
//                                              failed_attempt /
//                                              expired are already
//                                              their own alarm).

import path from 'node:path';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { readStoreOrders } from './sync/supabase-reader.js';
import { resolvePeriod } from '../utils/finance-periods.js';
import { getRatesForDates, getRates, toEur } from '../utils/currency.js';
import { isConfigured as parcelwillConfigured, getOrderStatusBatch } from './parcelwill.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STORES_DIR = path.join(__dirname, '..', 'stores');

// Per-status delay thresholds in days. Status not in this map →
// never flagged delayed.
const DELAY_RULES = {
  pending: 5,
  info_received: 5,
  in_transit: 10,
};
const STALE_FULFILLMENT_DAYS = 7;

// 9 buckets matching ParcelWill admin UI 1:1. Stores without a
// ParcelWill key fall back to determineStatus()'s heuristic which
// only ever produces a subset (pending / info_received / in_transit /
// delivered / exception) — the other 4 buckets stay 0 for them.
export const STATUSES = [
  'pending',
  'info_received',
  'in_transit',
  'out_for_delivery',
  'ready_for_pickup',
  'delivered',
  'exception',
  'failed_attempt',
  'expired',
];

export async function buildSupplyChainReport({
  storeScope,
  period,
  from,
  to,
  status,
  country,
  delayedOnly,
  search,
}) {
  const range = resolvePeriod({ period, from, to });
  // Single source of truth for SC visibility: a store appears in the
  // Supply Chain dashboard only when it has BOTH valid Shopify creds
  // (so we can read its orders) AND a ParcelWill API key (so the
  // counts come from real carrier checkpoints, not the time
  // heuristic). Stores without a key are excluded here in one place
  // so every downstream view — status grid, breakdown, orders, FX
  // totals — sees a clean set automatically.
  const allStores = await listEnabledStoreConfigs();
  const trackedStores = allStores.filter((cfg) => parcelwillConfigured(cfg));

  const targets =
    storeScope === 'all'
      ? trackedStores
      : trackedStores.filter((s) => s.slug === storeScope);

  if (targets.length === 0) {
    // Disambiguate the three legitimate "nothing to show" cases so
    // the operator knows whether to fix credentials, fix the
    // ParcelWill key, or pick a different store.
    let error;
    if (allStores.length === 0) {
      error = 'No stores are configured with valid Shopify credentials.';
    } else if (storeScope === 'all') {
      error =
        `No stores have a Parcel Panel API key set. Add a ` +
        `{envPrefix}_PARCELWILL_API_KEY in .env (or in the host's env vars) to enable Supply Chain tracking.`;
    } else if (!allStores.some((s) => s.slug === storeScope)) {
      error = `Store '${storeScope}' is not configured or has no Shopify credentials.`;
    } else {
      // Walk back to the store's envPrefix so we can name the exact
      // env var the operator needs to set.
      const cfg = allStores.find((s) => s.slug === storeScope);
      const envName = cfg?.envPrefix
        ? `${cfg.envPrefix}_PARCELWILL_API_KEY`
        : '{envPrefix}_PARCELWILL_API_KEY';
      error =
        `Store '${storeScope}' has no Parcel Panel API key — Supply Chain ` +
        `is hidden for stores without tracking. Set ${envName} in .env, or pick a different store.`;
    }
    return { ok: false, error, range };
  }

  const fromIso = range.from.toISOString();
  const toIso = range.to.toISOString();

  console.log(
    `[sc] buildSupplyChainReport — storeScope=${storeScope} period=${period || 'custom'} from=${fromIso} to=${toIso} (${targets.length} target store(s))`,
  );

  // Fan out per store and merge. Counts/totals are computed on the
  // FULL set in the period (so the cards always reflect the whole
  // picture, even when the orders list below is filtered down).
  // ParcelWill enrichment happens inside fetchStore; without a key,
  // it falls back to the time-based heuristic transparently.
  // fetchStore handles its own per-order-date rate resolution so the
  // EUR-converted totals match how Shopify Analytics computes them
  // (each order at its own day's FX rate, not today's spot).
  const perStore = await Promise.all(
    targets.map((cfg) => fetchStore({ cfg, fromIso, toIso })),
  );
  const allOrders = perStore.flatMap((r) => r.orders);

  // Country dropdown options — derived from the period's orders so
  // the UI never shows a country code that has zero orders.
  const availableCountries = uniqueSorted(
    allOrders.map((o) => o.country).filter(Boolean),
  );

  // Apply filters / search to the orders list. Search overrides the
  // structured filters per spec — when a query is present we ignore
  // status / country / delayedOnly so the operator can grep for an
  // order number without losing matches to other filters.
  const trimmedSearch = (search || '').trim().toLowerCase();
  const usingSearch = trimmedSearch.length > 0;

  let filteredOrders = allOrders;
  if (usingSearch) {
    filteredOrders = allOrders.filter((o) => {
      const num = String(o.orderNumber || '').toLowerCase();
      const id = String(o.id || '').toLowerCase();
      return num.includes(trimmedSearch) || id.includes(trimmedSearch);
    });
  } else {
    if (status && status !== 'all') {
      filteredOrders = filteredOrders.filter((o) => o.status === status);
    }
    if (country && country !== 'all') {
      filteredOrders = filteredOrders.filter((o) => o.country === country);
    }
    if (delayedOnly === true || delayedOnly === 'true') {
      filteredOrders = filteredOrders.filter((o) => o.delayed === true);
    }
  }

  return {
    ok: true,
    range,
    storeScope,
    storeCount: perStore.length,
    perStore: perStore.map((r) => ({
      slug: r.slug,
      name: r.name,
      counts: r.counts,
      totals: r.totals,
    })),
    orders: filteredOrders,
    aggregate: aggregateAcrossStores(perStore),
    availableCountries,
    appliedFilters: {
      status: usingSearch ? null : (status || 'all'),
      country: usingSearch ? null : (country || 'all'),
      delayedOnly: usingSearch ? false : !!(delayedOnly === true || delayedOnly === 'true'),
      search: trimmedSearch || null,
    },
    parcelwillPlaceholder: true,
  };
}

async function fetchStore({ cfg, fromIso, toIso }) {
  const shopUrl = process.env[`${cfg.envPrefix}_URL`] || null;

  console.log(
    `[sc:fetchStore] store=${cfg.slug} fromIso=${fromIso} toIso=${toIso}`,
  );

  // Pull every non-cancelled order in the window with its fulfillments
  // embedded via PostgREST FK relationship. cancelled_at filtering
  // happens server-side so the payload is already trimmed; the JS
  // dedup loop only has to pick the most-recent fulfillment per order.
  const rawOrders = await readStoreOrders({
    store: cfg.slug,
    fromIso,
    toIso,
    includeFulfillments: true,
    excludeCancelled: true,
  });

  console.log(
    `[sc:fetchStore] store=${cfg.slug} returned ${rawOrders.length} order(s) from Supabase`,
  );

  // Build a SQLite-shaped bucket map so the downstream loop (status
  // determination, delay flag, EUR conversion) can stay byte-for-byte
  // identical with the pre-migration version. Fulfillment is sorted
  // by created_at DESC so the first one wins as "primary".
  const byOrderId = new Map();
  for (const o of rawOrders) {
    const fulfillments = Array.isArray(o.fulfillments) ? o.fulfillments.slice() : [];
    fulfillments.sort((a, b) => {
      const am = parseDateMs(a.created_at) || 0;
      const bm = parseDateMs(b.created_at) || 0;
      return bm - am;
    });
    const primary = fulfillments[0]
      ? {
          // Field names match what the downstream loop expects from
          // the old SQL row shape (f_id / f_created_at / f_updated_at).
          f_id: fulfillments[0].id,
          tracking_number: fulfillments[0].tracking_number,
          tracking_company: fulfillments[0].tracking_company,
          tracking_url: fulfillments[0].tracking_url,
          shipment_status: fulfillments[0].shipment_status,
          f_created_at: fulfillments[0].created_at,
          f_updated_at: fulfillments[0].updated_at,
        }
      : null;
    let latestUpdate = null;
    for (const f of fulfillments) {
      const ums = parseDateMs(f.updated_at) || parseDateMs(f.created_at);
      if (ums != null && (latestUpdate == null || ums > latestUpdate)) {
        latestUpdate = ums;
      }
    }
    // Carry the order with both its uuid (for internal lookups) and
    // its shopify_order_id (used as the public `id` in the response
    // — the UI uses this for adminUrl and React keys).
    byOrderId.set(o.shopify_order_id, {
      order: {
        id: o.shopify_order_id,                    // Shopify ID, matches old `o.id`
        store_slug: cfg.slug,
        order_number: o.order_number,
        created_at: o.order_date,                  // map back to `created_at` name
        subtotal_price: o.subtotal_price,
        total_price: o.total_price,
        currency: o.currency,
        customer_country: o.customer_country,
        financial_status: o.financial_status,
        fulfillment_status: o.fulfillment_status,
      },
      primary,
      latestUpdate,
    });
  }

  const counts = blankCounts();
  const totals = blankCounts();
  const orders = [];
  const now = Date.now();

  // Date-aware FX: one historical rate lookup per unique order date in
  // this store's window. Cached across stores via the in-process
  // rateCache in currency.js, so two stores that both have orders on
  // the same date pay one fetch total. Matches Shopify Analytics's
  // own per-day conversion convention.
  const orderDates = [...byOrderId.values()]
    .map((b) => (b.order.created_at || '').slice(0, 10));
  const ratesByDate = await getRatesForDates(orderDates);
  const fallbackRates = await getRates();

  // ParcelWill enrichment: when this store has an API key configured,
  // batch-fetch real per-order tracking status for every order in the
  // window. The ParcelWill module handles caching + rate limiting,
  // so a fully-cached run is essentially free; a cold cache pays the
  // 100-req/min budget over time. Stores without a key fall through
  // to the time-based heuristic in determineStatus().
  const ppMap = parcelwillConfigured(cfg)
    ? await getOrderStatusBatch({
        storeConfig: cfg,
        orderNumbers: [...byOrderId.values()].map((b) => b.order.order_number).filter(Boolean),
      }).catch((err) => {
        console.warn(`[parcelwill] ${cfg.slug}: batch failed (${err.message}) — falling back to heuristic`);
        return new Map();
      })
    : new Map();

  for (const { order, primary, latestUpdate } of byOrderId.values()) {
    const createdMs = parseDateMs(order.created_at);
    const daysSinceOrder = createdMs ? Math.floor((now - createdMs) / 86400000) : 0;
    const daysSinceLastFulfillmentUpdate = latestUpdate
      ? Math.floor((now - latestUpdate) / 86400000)
      : Infinity; // no fulfillment events ever → treat as "very stale"
    const fulfillmentCreatedMs = parseDateMs(primary?.f_created_at);
    const daysSinceFulfillment = fulfillmentCreatedMs
      ? Math.floor((now - fulfillmentCreatedMs) / 86400000)
      : null;

    // ParcelWill takes precedence over both the carrier-side push (Shopify
    // shipment_status, almost always null in this codebase's data) and
    // the time heuristic (Layer 2 fallback). Rationale: ParcelWill is
    // the operator's canonical source — what they see in the storefront
    // widget. Mismatch with Shopify's shipment_status would be confusing.
    const ppHit = ppMap.get(order.order_number);
    const status = ppHit?.mappedStatus
      ? ppHit.mappedStatus
      : determineStatus({
          shipmentStatus: primary?.shipment_status || null,
          hasTracking: !!primary?.tracking_number,
          daysSinceLastFulfillmentUpdate,
          daysSinceFulfillment,
          orderFulfillmentStatus: order.fulfillment_status || null,
        });
    // Delayed flag: per-status threshold against time-in-current-status.
    //
    // Preferred age source — ParcelWill's status_changed_at (when the
    // checkpoints array first entered the current status). This is the
    // sharpest definition of "how long has this been stuck": a parcel
    // that just transitioned to in_transit yesterday isn't delayed
    // even if it was created 30 days ago.
    //
    // Fallbacks (in order of preference, when status_changed_at is
    // missing — e.g. orders synced before migration 010 or stores
    // running on the time-based heuristic):
    //   - info_received / in_transit → daysSinceFulfillment
    //   - pending or no fulfillment date → daysSinceOrder
    let delayAge;
    if (ppHit?.statusChangedAt) {
      const changedMs = parseDateMs(ppHit.statusChangedAt);
      delayAge = changedMs ? Math.floor((now - changedMs) / 86400000) : null;
    }
    if (delayAge == null) {
      delayAge =
        status === 'pending'
          ? daysSinceOrder
          : (daysSinceFulfillment ?? daysSinceOrder);
    }
    const delayThreshold = DELAY_RULES[status];
    const delayed = delayThreshold != null && delayAge != null && delayAge > delayThreshold;
    // Each store reports in its own currency (Luna Mae AUD, Monta
    // Living GBP, etc.); convert to EUR using the order's own date
    // rate so cross-store totals match Shopify Analytics within
    // pennies.
    const valueLocal = Number(order.subtotal_price) || 0;
    const orderDate = (order.created_at || '').slice(0, 10);
    const orderRates = ratesByDate.get(orderDate) || fallbackRates;
    const valueEur = toEur(valueLocal, order.currency || cfg.currency, orderRates);

    counts[status] += 1;
    totals[status] = round2(totals[status] + valueEur);

    orders.push({
      id: order.id,
      storeSlug: order.store_slug,
      storeName: cfg.name,
      orderNumber: order.order_number,
      createdAt: order.created_at,
      daysSinceOrder,
      daysSinceLastFulfillmentUpdate:
        Number.isFinite(daysSinceLastFulfillmentUpdate) ? daysSinceLastFulfillmentUpdate : null,
      country: order.customer_country,
      currency: order.currency,
      // Per-order subtotal kept in the order's native currency so a
      // per-row tooltip can show the real transaction value. The
      // EUR-converted version flows through the per-status totals
      // above.
      subtotal: round2(valueLocal),
      subtotalEur: round2(valueEur),
      total: round2(Number(order.total_price) || 0),
      financialStatus: order.financial_status,
      fulfillmentStatus: order.fulfillment_status,
      // Tracking fields prefer ParcelWill's enriched view (real
      // carrier name + accurate tracking number) when available, and
      // fall back to whatever Shopify's fulfillment said.
      trackingNumber: ppHit?.trackingNumber || primary?.tracking_number || null,
      trackingCompany: ppHit?.carrierName || primary?.tracking_company || null,
      trackingUrl: primary?.tracking_url || null,
      shipmentStatus: ppHit?.ppStatus || primary?.shipment_status || null,
      statusSource: ppHit ? 'parcelwill' : 'heuristic',
      deliveryDate: ppHit?.deliveryDate || null,
      // Carrier-side timestamps from ParcelPanel (migration 010).
      // statusChangedAt drives the delay calculation above; the
      // delayed-orders Slack alert + the SC dashboard can use either
      // to show "in this status since X" / "ETA Y".
      statusChangedAt: ppHit?.statusChangedAt || null,
      estimatedDeliveryDate: ppHit?.estimatedDeliveryDate || null,
      status,
      delayed,
      adminUrl: shopUrl ? `https://${shopUrl}/admin/orders/${order.id}` : null,
    });
  }

  return { slug: cfg.slug, name: cfg.name, counts, totals, orders };
}

// Heuristic-only fallback for stores without a ParcelWill key.
// Returns one of the 9 ParcelWill-aligned bucket names. The carrier-
// side `shipment_status` field is almost always null in the manual-
// fulfillment + tracking_company "Other" flow, so in practice only
// the time-heuristic branch (Layer 2) and the pending edge case ever
// fire. Layer 1 stays in place so the day a real carrier integration
// pushes status back to Shopify, those signals win.
//
// Heuristic classifies into a SUBSET of the 9 buckets:
//   pending, info_received, in_transit, delivered, exception
// out_for_delivery / ready_for_pickup / failed_attempt / expired are
// signals only ParcelWill (or a real carrier integration) can give us;
// for heuristic-only stores those buckets simply stay 0.
export function determineStatus({
  shipmentStatus,
  hasTracking,
  daysSinceLastFulfillmentUpdate,
  daysSinceFulfillment,
  orderFulfillmentStatus,
}) {
  // ── Layer 1: real carrier-side push (when present) ──
  if (shipmentStatus === 'delivered') return 'delivered';
  if (shipmentStatus === 'ready_for_pickup') return 'ready_for_pickup';
  if (shipmentStatus === 'attempted_delivery') return 'failed_attempt';
  if (shipmentStatus === 'out_for_delivery') return 'out_for_delivery';
  if (shipmentStatus === 'in_transit') return 'in_transit';
  if (shipmentStatus === 'failure' || shipmentStatus === 'returned') {
    return 'exception';
  }

  // ── Layer 2: time heuristic for manual fulfillments ──
  if (
    orderFulfillmentStatus === 'fulfilled' &&
    hasTracking &&
    Number.isFinite(daysSinceFulfillment)
  ) {
    if (daysSinceFulfillment < 2)  return 'info_received';
    if (daysSinceFulfillment <= 14) return 'in_transit';
    return 'delivered';
  }

  // ── Edge cases ──
  if (hasTracking && daysSinceLastFulfillmentUpdate > STALE_FULFILLMENT_DAYS) {
    return 'exception';
  }
  if (hasTracking) return 'info_received';
  return 'pending';
}

function aggregateAcrossStores(perStoreResults) {
  const counts = blankCounts();
  const totals = blankCounts();
  for (const r of perStoreResults) {
    for (const s of STATUSES) {
      counts[s] += r.counts[s];
      totals[s] = round2(totals[s] + r.totals[s]);
    }
  }
  return { counts, totals };
}

function blankCounts() {
  const out = {};
  for (const s of STATUSES) out[s] = 0;
  return out;
}

async function listEnabledStoreConfigs() {
  let entries;
  try {
    entries = await readdir(STORES_DIR, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const cfgPath = path.join(STORES_DIR, ent.name, 'config.json');
    let cfg;
    try {
      cfg = JSON.parse(await readFile(cfgPath, 'utf8'));
    } catch {
      continue;
    }
    if (!cfg.envPrefix) continue;
    if (!process.env[`${cfg.envPrefix}_URL`]) continue;
    if (!process.env[`${cfg.envPrefix}_CLIENT_ID`]) continue;
    if (!process.env[`${cfg.envPrefix}_CLIENT_SECRET`]) continue;
    out.push(cfg);
  }
  out.sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
  return out;
}

function uniqueSorted(arr) {
  return [...new Set(arr)].sort();
}

function parseDateMs(s) {
  if (!s) return null;
  const ms = new Date(s).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function round2(n) {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}
