// ParcelWill (formerly Parcel Panel) carrier-tracking integration.
// Per-store API key (in .env as {envPrefix}_PARCELWILL_API_KEY); a
// store with an empty key transparently skips ParcelWill and the
// aggregator falls back to the time-based heuristic.
//
// Two-tier cache:
//   - In-memory: hot path during a single dashboard render
//   - SQLite (parcelpanel_cache table): survives server restarts so
//     the operator doesn't pay the ~5-minute first-sync cost again
//     on every npm start. TTL controls staleness.
//
// Rate limit: ParcelPanel allows 120 req/min per API key. We enforce
// 600ms between calls per store (= 100 req/min) so the hot path stays
// well under the cap and 429s effectively don't happen. A serial
// queue is intentional — concurrency would just burn the rate budget
// on retries.
//
// API:  GET https://open.parcelwill.com/api/v2/tracking/order
//        ?order_number=<n>
//        header: x-parcelpanel-api-key: <key>
//
// Response → order.shipments[0]:
//   { status: "INFO_RECEIVED"|"IN_TRANSIT"|"DELIVERED"|... ,
//     status_label, tracking_number, carrier:{name,...},
//     delivery_date, fulfillment_date, checkpoints:[…] }

import { request } from 'undici';

import { requireAdminClient } from '../lib/supabase.js';
import { readStoreOrders } from './sync/supabase-reader.js';

const BASE_URL = 'https://open.parcelwill.com';
const API_PATH = '/api/v2/tracking/order';
const MIN_CALL_GAP_MS = 700;             // ~85 req/min — tighter than the 120/min cap because ParcelPanel's rolling-window counter is sensitive to bursts (we hit 429s at 600ms gaps)
const MAX_429_RETRIES = 3;
const RETRY_BASE_MS = 3000;              // 3s, 6s, 12s — gives the rate window time to drain
const CACHE_TTL_MS = 60 * 60 * 1000;     // 1 hour
const REQUEST_TIMEOUT_MS = 10000;

// ParcelPanel's 9 buckets pass through 1:1 (lowercased). Earlier
// versions of this module collapsed 9→6, but that hid information the
// operator wants to see (out_for_delivery vs in_transit, exception
// vs expired). The dashboard now surfaces all 9 — when ParcelWill
// is configured the counts match the ParcelWill admin UI exactly.
const STATUS_MAP = {
  PENDING:          'pending',
  INFO_RECEIVED:    'info_received',
  IN_TRANSIT:       'in_transit',
  OUT_FOR_DELIVERY: 'out_for_delivery',
  READY_FOR_PICKUP: 'ready_for_pickup',
  DELIVERED:        'delivered',
  EXCEPTION:        'exception',
  FAILED_ATTEMPT:   'failed_attempt',
  EXPIRED:          'expired',
};

// Per-store last-call timestamp for the rate limiter. Each store has
// its own ParcelWill API key so the rate limit is per-store.
const lastCallByStore = new Map();

// Per-(store, orderNumber) in-flight Map. When two dashboard renders
// overlap (e.g. operator changes the period filter while a 5-minute
// refresh is still running), both would otherwise fetch the same
// order independently, doubling the API load and triggering 429s for
// orders the OTHER render is already waiting on. Coalescing on this
// Map means a second caller for the same order gets the same Promise
// the first caller is already awaiting — one outbound API call,
// shared answer.
//
// Shape: Map<`${storeSlug}::${orderNumber}`, Promise<status|null>>.
// Entries are deleted in `finally` once the underlying call settles.
const inFlightFetches = new Map();

// ──────────────────────────────────────────────────────────────────
// Public API
// ──────────────────────────────────────────────────────────────────

export function getApiKey(storeConfig) {
  if (!storeConfig?.envPrefix) return null;
  const key = process.env[`${storeConfig.envPrefix}_PARCELWILL_API_KEY`];
  return key && key.trim() ? key.trim() : null;
}

export function isConfigured(storeConfig) {
  return !!getApiKey(storeConfig);
}

// Returns whichever the placeholder file used to return so the
// supply-chain-aggregator can branch. Now reflects per-call config:
// when no store has a key, the dashboard renders identically to
// before.
export function isParcelWillPlaceholder() {
  return false;
}

// Look up one order by its Shopify order_number. Returns:
//   {
//     mappedStatus: 'pending'|'info_received'|...|'delivered',
//     ppStatus: 'INFO_RECEIVED'|...,
//     statusLabel: 'Info received',
//     trackingNumber: 'UL...',
//     carrierName: 'Yanwen',
//     deliveryDate: ISO|null,
//     fulfillmentDate: ISO|null,
//     fetchedAt: ISO,
//   }
// or null if the store isn't configured / order not found / API
// failed (caller falls back to heuristic in those cases).
export async function getOrderStatus({ storeConfig, orderNumber }) {
  if (!isConfigured(storeConfig) || !orderNumber) return null;

  const cached = await readCache(storeConfig.slug, orderNumber);
  if (cached && Date.now() - new Date(cached.fetched_at).getTime() < CACHE_TTL_MS) {
    return rowToStatus(cached);
  }

  // Coalesce concurrent fetches for the same (store, orderNumber) so
  // overlapping dashboard renders don't each spend an API call (and
  // a retry chain) on the same order. See `inFlightFetches` comment.
  const flightKey = `${storeConfig.slug}::${orderNumber}`;
  const existing = inFlightFetches.get(flightKey);
  if (existing) return existing;

  const flight = (async () => {
    let payload;
    try {
      payload = await fetchTrackingWithRetry({
        apiKey: getApiKey(storeConfig),
        orderNumber,
        storeSlug: storeConfig.slug,
      });
    } catch (err) {
      // Soft fail — cache nothing, log once per error class so a noisy
      // run doesn't flood the terminal. Caller falls back to heuristic.
      console.warn(`[parcelwill] ${storeConfig.slug} ${orderNumber}: ${err.message}`);
      return null;
    }

    if (!payload) return null;

    const parsed = parsePayload(payload);
    if (!parsed) return null;

    try {
      await writeCache(storeConfig.slug, orderNumber, parsed);
    } catch (err) {
      console.warn(`[parcelwill] ${storeConfig.slug}/${orderNumber}: cache write failed (${err.message})`);
    }
    return parsed;
  })().finally(() => {
    inFlightFetches.delete(flightKey);
  });
  inFlightFetches.set(flightKey, flight);
  return flight;
}

// Bulk variant: takes a list of order_numbers, returns Map keyed on
// orderNumber. Hits cache aggressively first; only API-fetches the
// uncovered tail. Optional `onProgress(seen, total)` callback for the
// caller to stream progress to the UI.
export async function getOrderStatusBatch({
  storeConfig,
  orderNumbers,
  onProgress,
}) {
  const out = new Map();
  if (!isConfigured(storeConfig) || !orderNumbers?.length) return out;

  // 1. Bulk-read cache in one query (cheap).
  const cached = await readCacheBulk(storeConfig.slug, orderNumbers);
  for (const row of cached) {
    if (Date.now() - new Date(row.fetched_at).getTime() < CACHE_TTL_MS) {
      out.set(row.order_number, rowToStatus(row));
    }
  }

  // 2. For uncached / stale, fall through to per-call API.
  const remaining = orderNumbers.filter((n) => !out.has(n));
  let done = 0;
  for (const num of remaining) {
    const status = await getOrderStatus({ storeConfig, orderNumber: num });
    if (status) out.set(num, status);
    done += 1;
    if (typeof onProgress === 'function') {
      try { onProgress(done, remaining.length); } catch { /* never break the fetch */ }
    }
  }

  return out;
}

// Warm the parcelpanel_cache for one store by pulling every order
// with tracking in the last `lookbackDays` days and running it through
// getOrderStatusBatch. Pre-populates the cache so dashboard renders
// always hit cached rows (sub-second) instead of triggering a live
// fetch fan-out (~70s for a 100-order store at our 700ms rate gap).
//
// Wired into the sync scheduler — every 15 minutes after a store's
// incremental sync, we call this. With CACHE_TTL_MS = 1h, the bulk of
// orders stay cache-hits across multiple scheduler ticks; only those
// whose TTL has expired trigger a real API call. Net effect: the
// operator never sees a cold-cache Supply Chain render again.
//
// Returns { total, alreadyCached, freshlyFetched } so the scheduler
// log line tells you how much work this tick actually did.
export async function warmCacheForStore(storeConfig, { lookbackDays = 90 } = {}) {
  if (!isConfigured(storeConfig)) {
    return { total: 0, alreadyCached: 0, freshlyFetched: 0, skipped: 'no-api-key' };
  }
  const toIso = new Date().toISOString();
  const fromIso = new Date(Date.now() - lookbackDays * 24 * 3600 * 1000).toISOString();
  const orders = await readStoreOrders({
    store: storeConfig.slug,
    fromIso,
    toIso,
    includeFulfillments: true,
  });
  // Only orders with at least one tracking number can have a meaningful
  // ParcelPanel record. Saves the API budget on orders that ParcelPanel
  // would just answer "no tracking found" for.
  const trackedOrders = orders.filter((o) =>
    Array.isArray(o.fulfillments) && o.fulfillments.some((f) => f.tracking_number),
  );
  const orderNumbers = trackedOrders.map((o) => o.order_number).filter(Boolean);
  if (orderNumbers.length === 0) {
    return { total: 0, alreadyCached: 0, freshlyFetched: 0 };
  }

  // Pre-count cache hits so the log line reflects real work done.
  const beforeCache = await readCacheBulk(storeConfig.slug, orderNumbers);
  const hitNow = beforeCache.filter(
    (row) => Date.now() - new Date(row.fetched_at).getTime() < CACHE_TTL_MS,
  ).length;

  await getOrderStatusBatch({ storeConfig, orderNumbers });
  return {
    total: orderNumbers.length,
    alreadyCached: hitNow,
    freshlyFetched: orderNumbers.length - hitNow,
  };
}

// ──────────────────────────────────────────────────────────────────
// Internal helpers
// ──────────────────────────────────────────────────────────────────

async function applyRateLimit(storeSlug) {
  const last = lastCallByStore.get(storeSlug) || 0;
  const wait = MIN_CALL_GAP_MS - (Date.now() - last);
  if (wait > 0) await sleep(wait);
  lastCallByStore.set(storeSlug, Date.now());
}

// Wrapper: applies the per-store rate limit, then retries up to
// MAX_429_RETRIES with exponential backoff if ParcelPanel's bucket is
// full. Without retry, sustained loads (a fresh 558-order fill)
// silently lose ~7% of orders to 429s and they fall back to the
// heuristic — exactly the misclassification the operator complained
// about (delivered count drifting from 493 → 500 because rate-limited
// orders default to delivered after the 14d threshold).
async function fetchTrackingWithRetry({ apiKey, orderNumber, storeSlug }) {
  let lastErr;
  for (let attempt = 0; attempt <= MAX_429_RETRIES; attempt++) {
    await applyRateLimit(storeSlug);
    try {
      return await fetchTracking(apiKey, orderNumber);
    } catch (err) {
      lastErr = err;
      const is429 = err.message.includes('rate limited') || err.message.includes('429');
      if (!is429 || attempt === MAX_429_RETRIES) throw err;
      const backoff = RETRY_BASE_MS * Math.pow(2, attempt);
      console.warn(
        `[parcelwill] ${storeSlug} ${orderNumber}: 429 (attempt ${attempt + 1}/${MAX_429_RETRIES}), waiting ${backoff}ms`,
      );
      await sleep(backoff);
    }
  }
  throw lastErr;
}

async function fetchTracking(apiKey, orderNumber) {
  // Strip leading '#': API expects bare numbers (probe call confirmed).
  const num = String(orderNumber).replace(/^#/, '');
  const url = `${BASE_URL}${API_PATH}?order_number=${encodeURIComponent(num)}`;

  let res;
  try {
    res = await request(url, {
      method: 'GET',
      headers: {
        'x-parcelpanel-api-key': apiKey,
        accept: 'application/json',
      },
      headersTimeout: REQUEST_TIMEOUT_MS,
      bodyTimeout: REQUEST_TIMEOUT_MS,
    });
  } catch (err) {
    throw new Error(`network: ${err.message}`);
  }

  const text = await res.body.text();
  if (res.statusCode === 404) return null; // unknown order in ParcelPanel
  if (res.statusCode === 429) throw new Error('rate limited (429)');
  if (res.statusCode === 401 || res.statusCode === 403) {
    throw new Error(`auth rejected (HTTP ${res.statusCode}) — check API key`);
  }
  if (res.statusCode >= 400) {
    throw new Error(`HTTP ${res.statusCode}: ${text.slice(0, 200)}`);
  }

  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`non-JSON response: ${err.message}`);
  }
}

// Least-progressed first → most-progressed last. For an order with
// multiple shipments, the operator cares about the package that's
// still moving, not the one already delivered — so we pick the
// shipment with the lowest index here as the "primary" one. This
// matches what ParcelPanel's UI does for multi-shipment orders
// (verified against Luna Mae order #14285: DELIVERED+IN_TRANSIT
// shows up under "In Transit" in their UI, not "Delivered").
const PROGRESS_ORDER = [
  'EXCEPTION', 'EXPIRED', 'FAILED_ATTEMPT',
  'PENDING', 'INFO_RECEIVED', 'IN_TRANSIT',
  'OUT_FOR_DELIVERY', 'READY_FOR_PICKUP',
  'DELIVERED',
];

function pickPrimaryShipment(shipments) {
  if (!Array.isArray(shipments) || shipments.length === 0) return null;
  if (shipments.length === 1) return shipments[0];
  let bestIdx = PROGRESS_ORDER.length;
  let primary = null;
  for (const s of shipments) {
    const status = String(s?.status || '').toUpperCase();
    const idx = PROGRESS_ORDER.indexOf(status);
    if (idx < 0) continue; // unknown status — don't let it win
    if (idx < bestIdx) {
      bestIdx = idx;
      primary = s;
    }
  }
  // Fallback to first shipment if all statuses are unrecognised — better
  // than returning nothing.
  return primary || shipments[0];
}

function parsePayload(payload) {
  const order = payload?.order;
  if (!order) return null;

  const shipment = pickPrimaryShipment(order.shipments);
  if (!shipment) return null;

  const ppStatus = String(shipment.status || '').toUpperCase();
  const mapped = STATUS_MAP[ppStatus] || null;

  return {
    mappedStatus: mapped,
    ppStatus,
    statusLabel: shipment.status_label || null,
    trackingNumber: shipment.tracking_number || null,
    carrierName: shipment.carrier?.name || null,
    deliveryDate: shipment.delivery_date || null,
    fulfillmentDate: shipment.fulfillment_date || null,
    lastEventAt: shipment.checkpoints?.[0]?.checkpoint_time || null,
    statusChangedAt: deriveStatusChangedAt(shipment),
    estimatedDeliveryDate: extractDate(shipment.estimated_delivery_date),
    fetchedAt: new Date().toISOString(),
  };
}

// Walk the checkpoints chronologically and find the start of the
// LATEST contiguous run where checkpoint.status equals the current
// shipment status. Handles the rare reversal case (IN_TRANSIT →
// EXCEPTION → IN_TRANSIT) by resetting whenever the status diverges,
// so the timestamp reflects when the order LAST entered its current
// state — not when it first ever did.
//
// Returns ISO timestamp (with a trailing 'Z' when ParcelPanel returns
// a naive local time, which is what the API consistently does for
// checkpoint_time). Falls back to null if no checkpoint matches.
function deriveStatusChangedAt(shipment) {
  const current = String(shipment.status || '').toUpperCase();
  if (!current) return null;
  const checkpoints = (shipment.checkpoints || [])
    .filter((c) => c && c.checkpoint_time && c.status)
    .map((c) => ({
      time: c.checkpoint_time,
      status: String(c.status).toUpperCase(),
    }))
    .sort((a, b) => a.time.localeCompare(b.time));
  if (checkpoints.length === 0) return null;
  let entry = null;
  for (const cp of checkpoints) {
    if (cp.status === current) {
      if (entry === null) entry = cp.time;
    } else {
      entry = null; // status diverged — restart the run-finder
    }
  }
  return entry ? normaliseIsoTimestamp(entry) : null;
}

// ParcelPanel returns checkpoint_time as a naive timestamp like
// "2026-05-15T11:21:18" — no timezone marker. Treat as UTC so
// downstream Date math doesn't reinterpret it as the server's local
// time. The fulfillment_date / delivery_date fields DO have offsets
// already and pass through untouched.
function normaliseIsoTimestamp(s) {
  if (!s || typeof s !== 'string') return null;
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(s)) return s; // already has offset
  return `${s}Z`;
}

// ParcelPanel's estimated_delivery_date sometimes arrives as an ISO
// date ("2026-05-20"), sometimes as a full timestamp, sometimes null.
// Coerce to a plain YYYY-MM-DD so the DATE column stores it cleanly.
function extractDate(s) {
  if (!s || typeof s !== 'string') return null;
  const m = s.match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : null;
}

function rowToStatus(row) {
  // Re-derive mappedStatus from pp_status on read — existing cache rows
  // written under the previous 6-bucket scheme would otherwise stay
  // wrongly mapped. STATUS_MAP is the source of truth.
  const ppStatus = row.pp_status || null;
  return {
    mappedStatus: ppStatus ? (STATUS_MAP[ppStatus] || null) : null,
    ppStatus,
    statusLabel: row.status_label || null,
    trackingNumber: row.tracking_number || null,
    carrierName: row.carrier_name || null,
    deliveryDate: row.delivery_date || null,
    fulfillmentDate: row.fulfillment_date || null,
    lastEventAt: row.last_event_at || null,
    statusChangedAt: row.status_changed_at || null,
    estimatedDeliveryDate: row.estimated_delivery_date || null,
    fetchedAt: row.fetched_at,
  };
}

// ──────────────────────────────────────────────────────────────────
// Supabase cache helpers
// ──────────────────────────────────────────────────────────────────

async function readCache(storeSlug, orderNumber) {
  const supabase = requireAdminClient();
  const FULL = 'pp_status, mapped_status, status_label, tracking_number, carrier_name, delivery_date, fulfillment_date, last_event_at, status_changed_at, estimated_delivery_date, fetched_at';
  const LEGACY = 'pp_status, mapped_status, status_label, tracking_number, carrier_name, delivery_date, fulfillment_date, last_event_at, fetched_at';
  let { data, error } = await supabase
    .from('parcelpanel_cache')
    .select(FULL)
    .eq('store', storeSlug)
    .eq('order_number', orderNumber)
    .maybeSingle();
  if (error && /(status_changed_at|estimated_delivery_date)/i.test(error.message || '')) {
    ({ data, error } = await supabase
      .from('parcelpanel_cache')
      .select(LEGACY)
      .eq('store', storeSlug)
      .eq('order_number', orderNumber)
      .maybeSingle());
  }
  if (error) throw new Error(`parcelpanel_cache read: ${error.message}`);
  return data || null;
}

async function readCacheBulk(storeSlug, orderNumbers) {
  if (!orderNumbers.length) return [];
  const supabase = requireAdminClient();
  // PostgREST handles long IN lists, but chunking keeps URL size sane
  // and avoids 414 (URI Too Long) for the rare store with thousands
  // of orders in a single window.
  const CHUNK = 500;
  const out = [];
  const FULL_SELECT = 'order_number, pp_status, mapped_status, status_label, tracking_number, carrier_name, delivery_date, fulfillment_date, last_event_at, status_changed_at, estimated_delivery_date, fetched_at';
  const LEGACY_SELECT = 'order_number, pp_status, mapped_status, status_label, tracking_number, carrier_name, delivery_date, fulfillment_date, last_event_at, fetched_at';
  for (let i = 0; i < orderNumbers.length; i += CHUNK) {
    const slice = orderNumbers.slice(i, i + CHUNK);
    let { data, error } = await supabase
      .from('parcelpanel_cache')
      .select(FULL_SELECT)
      .eq('store', storeSlug)
      .in('order_number', slice);
    // Migration 010 not yet applied → retry without the new columns
    // so the rest of the pipeline keeps working until you run the SQL.
    if (error && /(status_changed_at|estimated_delivery_date)/i.test(error.message || '')) {
      ({ data, error } = await supabase
        .from('parcelpanel_cache')
        .select(LEGACY_SELECT)
        .eq('store', storeSlug)
        .in('order_number', slice));
    }
    if (error) throw new Error(`parcelpanel_cache bulk read: ${error.message}`);
    out.push(...(data || []));
  }
  return out;
}

async function writeCache(storeSlug, orderNumber, parsed /* rawPayload no longer stored — schema dropped raw_json for storage budget */) {
  const supabase = requireAdminClient();
  // Try with the migration-010 columns first; retry without them if
  // the migration hasn't been applied yet. Keeps the sync alive on
  // half-migrated DBs while still benefiting once the columns land.
  const fullRow = {
    store: storeSlug,
    order_number: orderNumber,
    pp_status: parsed.ppStatus ?? null,
    mapped_status: parsed.mappedStatus ?? null,
    status_label: parsed.statusLabel ?? null,
    tracking_number: parsed.trackingNumber ?? null,
    carrier_name: parsed.carrierName ?? null,
    delivery_date: parsed.deliveryDate ?? null,
    fulfillment_date: parsed.fulfillmentDate ?? null,
    last_event_at: parsed.lastEventAt ?? null,
    status_changed_at: parsed.statusChangedAt ?? null,
    estimated_delivery_date: parsed.estimatedDeliveryDate ?? null,
    fetched_at: parsed.fetchedAt ?? new Date().toISOString(),
  };
  let { error } = await supabase
    .from('parcelpanel_cache')
    .upsert(fullRow, { onConflict: 'store,order_number' });
  if (error && /(status_changed_at|estimated_delivery_date)/i.test(error.message || '')) {
    const { status_changed_at, estimated_delivery_date, ...legacyRow } = fullRow;
    ({ error } = await supabase
      .from('parcelpanel_cache')
      .upsert(legacyRow, { onConflict: 'store,order_number' }));
  }
  if (error) throw new Error(`parcelpanel_cache write: ${error.message}`);
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// Wipe all non-final ParcelWill cache rows for a store. Final
// statuses (delivered, expired) are by definition never going to
// change again, so refreshing them is wasted API budget. Everything
// else (pending / info_received / in_transit / out_for_delivery /
// ready_for_pickup / exception / failed_attempt) can still progress
// through ParcelWill's state machine and is worth re-fetching.
//
// Returns the number of rows deleted. Caller is responsible for
// triggering whatever re-fills the cache (typically: next dashboard
// render hits the API for the missing rows automatically).
export async function clearActiveStatuses(storeSlug) {
  if (!storeSlug) return 0;
  // Filter on pp_status (raw uppercase from ParcelPanel) rather than
  // mapped_status, because mapped_status on rows written under earlier
  // 6-bucket releases may not reflect the current 9-bucket scheme.
  // pp_status is the single source of truth.
  const supabase = requireAdminClient();
  const { data, error } = await supabase
    .from('parcelpanel_cache')
    .delete()
    .eq('store', storeSlug)
    .not('pp_status', 'in', '(DELIVERED,EXPIRED)')
    .select('id');                                 // return rows so we can count
  if (error) throw new Error(`parcelpanel_cache delete: ${error.message}`);
  return (data || []).length;
}

// Wipe ALL ParcelWill cache rows for a store. Heavier hammer, used
// only when the operator explicitly asks for a full refresh.
export async function clearAllForStore(storeSlug) {
  if (!storeSlug) return 0;
  const supabase = requireAdminClient();
  const { data, error } = await supabase
    .from('parcelpanel_cache')
    .delete()
    .eq('store', storeSlug)
    .select('id');
  if (error) throw new Error(`parcelpanel_cache delete all: ${error.message}`);
  return (data || []).length;
}
