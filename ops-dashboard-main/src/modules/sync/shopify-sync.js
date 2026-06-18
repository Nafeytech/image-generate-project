// Sync Shopify orders → SQLite cache. Two entry points:
//
//   bulkSync(storeSlug, opts)        — backfill from N days ago. Used
//                                      first-time setup and operator-
//                                      triggered "Full re-sync".
//   incrementalSync(storeSlug)       — pull everything updated since
//                                      sync_state.last_incremental_sync.
//                                      Used by the 15-min scheduler.
//
// Pipeline per call:
//   1. Page through /orders.json with cursor-based pagination.
//   2. Per page: collect distinct variant_ids → look up unit_cost via
//      /variants.json → /inventory_items.json (chunks of 50/100).
//   3. Upsert orders, line items, fulfillments inside a single
//      transaction per page so a network error mid-page doesn't leave
//      half a page committed.
//   4. Update sync_state row with progress and final timestamps.
//
// Rate limiting: enforce ~4 calls/sec per store (250ms gap), retry
// 429s with exponential backoff up to 3 times. Shopify's REST bucket
// is 40 calls/sec, so 4/sec leaves headroom for the dashboard's
// concurrent reads (collection refresh, finance fallback) without
// tripping limits.

import { request } from 'undici';

import { getAccessToken } from '../shopify-auth.js';
// Supabase is now the only durable store. Sync writes orders +
// line_items + fulfillments to Supabase, mirrors the per-store sync
// cursor, and rebuilds the daily_revenue rollup after every run.
import {
  syncPageToSupabase,
  setSupabaseSyncState,
  getSupabaseSyncState,
  getOrderCountSupabase,
  recomputeDailyRevenue,
} from './supabase-repo.js';

const API_VERSION = '2026-04';
const PAGE_LIMIT = 250;
const MIN_CALL_GAP_MS = 250; // ~4 calls/sec
const MAX_429_RETRIES = 3;
const RETRY_BASE_MS = 2000;

// Track in-flight syncs per store so the scheduler / endpoints can
// skip-if-busy cleanly. Map<storeSlug, { kind, startedAt }>.
const inFlight = new Map();
const lastCallByStore = new Map();

export function isInFlight(storeSlug) {
  return inFlight.has(storeSlug);
}

export function inFlightInfo() {
  const out = {};
  for (const [slug, info] of inFlight) out[slug] = { ...info };
  return out;
}

export async function bulkSync(storeConfig, { historyDays, onProgress } = {}) {
  return runSync({
    storeConfig,
    kind: 'bulk',
    historyDays: historyDays ?? defaultHistoryDays(),
    onProgress,
  });
}

export async function incrementalSync(storeConfig, { onProgress } = {}) {
  // First-ever sync: no last_incremental anchor → fall through to bulk
  // so the scheduler can never starve a fresh DB.
  let state, orderCount;
  try {
    state = await getSupabaseSyncState(storeConfig.slug);
    orderCount = await getOrderCountSupabase(storeConfig.slug);
  } catch (err) {
    // Supabase unreachable (dummy keys, network, etc.) — skip this tick
    // silently; the scheduler will retry on the next interval.
    console.warn(`[sync] ${storeConfig.slug}: Supabase unreachable, skipping sync (${err.message})`);
    return { skipped: true, reason: err.message };
  }
  const everSynced = state?.last_full_sync || state?.last_incremental_sync;
  if (!everSynced || orderCount === 0) {
    return bulkSync(storeConfig, { onProgress });
  }
  return runSync({
    storeConfig,
    kind: 'incremental',
    onProgress,
  });
}

function defaultHistoryDays() {
  const v = Number(process.env.SYNC_HISTORY_DAYS);
  // 120-day default. Originally 60 (matched Shopify's read_orders
  // rolling window for public apps), bumped to 120 once we confirmed
  // the custom apps installed on each store have effective access
  // beyond the public-app cap. The wider window is what makes the
  // Finance tab's "Refunds (last 30 days)" match Shopify Analytics
  // exactly — refunds issued recently against orders placed 60-90
  // days ago now flow into our order_refunds table. Comfortably
  // inside the Supabase free-tier 500MB at current volumes.
  // SYNC_HISTORY_DAYS env var still overrides.
  return Number.isFinite(v) && v > 0 ? v : 120;
}

async function runSync({ storeConfig, kind, historyDays, onProgress }) {
  const storeSlug = storeConfig.slug;

  if (inFlight.has(storeSlug)) {
    return {
      skipped: true,
      reason: `${storeSlug} already syncing (${inFlight.get(storeSlug).kind})`,
    };
  }
  inFlight.set(storeSlug, { kind, startedAt: Date.now() });
  try {
    await setSupabaseSyncState(storeSlug, { sync_status: 'syncing', last_error: null });
  } catch (err) {
    // Don't fail the sync just because we couldn't mark the cursor —
    // Supabase will write the final status at the end of the run.
    console.warn(`[sync] ${storeSlug}: sync_state init failed (${err.message})`);
  }

  const startedAt = Date.now();
  let ordersSeen = 0;
  let pagesProcessed = 0;
  let newOrUpdated = 0;

  try {
    const { token, shopUrl } = await getAccessToken({
      envPrefix: storeConfig.envPrefix,
      storeSlug,
    });

    // Build the initial query. bulk = created_at_min N days ago,
    // incremental = updated_at_min from sync_state. Both pass status=any
    // and financial_status=any so cancellations / refunds are visible
    // in the cache (the dashboard layer decides which to count).
    const filterParams = await buildInitialFilterParams({ kind, storeSlug, historyDays });
    let path = `/admin/api/${API_VERSION}/orders.json?${filterParams.toString()}`;

    if (kind === 'bulk') {
      console.log(
        `[sync] Starting bulk sync for ${storeSlug} (${historyDays} days history)`,
      );
    } else {
      const state = await getSupabaseSyncState(storeSlug);
      const since = state?.last_incremental_sync;
      console.log(
        `[sync] Starting incremental sync for ${storeSlug}` +
          (since ? ` (since ${since})` : ''),
      );
    }

    const MAX_PAGES = 500;
    for (let page = 0; page < MAX_PAGES; page++) {
      const { json, nextPath } = await pacedShopifyCall({
        shopUrl, token, storeSlug, method: 'GET', path,
      });
      const pageOrders = json?.orders || [];
      pagesProcessed += 1;

      // Collect costs in one batch per page so we don't make N calls
      // per line item. The cost map is then folded into upserts inside
      // the transaction.
      const variantIds = new Set();
      for (const o of pageOrders) {
        for (const li of o.line_items || []) {
          if (li.variant_id != null) variantIds.add(li.variant_id);
        }
      }
      const costByVariantId = await fetchVariantCosts({
        shopUrl, token, storeSlug, variantIds,
      });

      const syncedAt = new Date().toISOString();
      // Supabase is the only durable store now — page-write failures
      // abort the run rather than just logging, so the operator sees
      // a clear error instead of a silently half-written sync.
      await syncPageToSupabase({
        pageOrders,
        storeSlug,
        costByVariantId,
        syncedAtIso: syncedAt,
      });

      ordersSeen += pageOrders.length;
      newOrUpdated += pageOrders.length;

      if (typeof onProgress === 'function') {
        try { onProgress({ storeSlug, ordersSeen, kind }); } catch { /* never break the sync */ }
      }

      if (kind === 'bulk' && pageOrders.length > 0) {
        // Progress ticker — every page for bulk so the UI stays warm.
        console.log(
          `[sync] ${storeSlug}: ${ordersSeen} orders synced (page ${pagesProcessed})`,
        );
      }

      if (!nextPath) break;
      path = nextPath;
    }

    const totalOrdersInStore = await getOrderCountSupabase(storeSlug);
    const completedAt = new Date().toISOString();
    const durationMs = Date.now() - startedAt;

    if (kind === 'bulk') {
      // Bulk-vs-count cross-check used to live here to catch the
      // read_all_orders scope problem. It's gone now: the operator has
      // accepted the 60-day window as the design (see CLAUDE.md Pending
      // Ideas), and count.json > paginated.count is the *expected*
      // shape under that scope rather than a failure. If we ever pick
      // up read_all_orders, restore the check from git history (commit
      // 1672089) and bump SYNC_HISTORY_DAYS.
      await finalizeSync(storeSlug, {
        sync_status: 'idle',
        last_full_sync: completedAt,
        last_incremental_sync: completedAt,
        total_orders_synced: totalOrdersInStore,
        last_error: null,
      });
      console.log(
        `[sync] ${storeSlug}: bulk sync complete (${ordersSeen} orders within ${historyDays}-day window, ${Math.round(durationMs / 1000)}s)`,
      );
      return { kind, ordersSeen, durationMs, totalOrdersInStore };
    }

    await finalizeSync(storeSlug, {
      sync_status: 'idle',
      last_incremental_sync: completedAt,
      total_orders_synced: totalOrdersInStore,
    });
    console.log(
      `[sync] ${storeSlug}: incremental complete (${ordersSeen} new/updated, ${(durationMs / 1000).toFixed(1)}s)`,
    );
    return { kind, ordersSeen, newOrUpdated, durationMs, totalOrdersInStore };
  } catch (err) {
    try {
      await setSupabaseSyncState(storeSlug, {
        sync_status: 'error',
        last_error: err.message || String(err),
      });
    } catch (e) {
      console.warn(`[sync] ${storeSlug}: error-state write failed (${e.message})`);
    }
    console.warn(
      `[sync] ${storeSlug}: sync failed (${err.message}) — sync_status set to error`,
    );
    throw err;
  } finally {
    inFlight.delete(storeSlug);
  }
}

// Write the final sync_state + rebuild the daily_revenue rollup. The
// rollup recompute is wrapped so a transient failure there doesn't
// poison an otherwise-successful sync run — the next sync will refresh
// it again anyway.
async function finalizeSync(storeSlug, fields) {
  await setSupabaseSyncState(storeSlug, fields);
  try {
    const { bucketsUpserted } = await recomputeDailyRevenue(storeSlug);
    console.log(`[sync] ${storeSlug}: daily_revenue rebuilt (${bucketsUpserted} buckets)`);
  } catch (err) {
    console.warn(`[sync] ${storeSlug}: daily_revenue recompute failed (${err.message})`);
  }
}

async function buildInitialFilterParams({ kind, storeSlug, historyDays }) {
  const params = new URLSearchParams({
    status: 'any',
    financial_status: 'any',
    limit: String(PAGE_LIMIT),
    fields:
      'id,name,created_at,updated_at,cancelled_at,financial_status,fulfillment_status,' +
      'subtotal_price,total_price,total_tax,total_discounts,total_shipping_price_set,currency,' +
      'email,contact_email,customer,shipping_address,billing_address,' +
      'line_items,fulfillments,refunds',
  });

  if (kind === 'bulk') {
    // Round down to UTC midnight of (today − historyDays) so the
    // window matches Shopify admin's calendar-day boundaries. Using
    // ms-precise math (Date.now() − N*86400000) shaves the partial
    // day at the start and produced a small undercount versus admin
    // (e.g. 553 instead of 557 on a 60-day Luna Mae window).
    const since = new Date();
    since.setUTCDate(since.getUTCDate() - historyDays);
    since.setUTCHours(0, 0, 0, 0);
    params.set('created_at_min', since.toISOString());
  } else {
    const state = await getSupabaseSyncState(storeSlug);
    const since = state?.last_incremental_sync || state?.last_full_sync;
    if (since) {
      params.set('updated_at_min', since);
    } else {
      // Fallback shouldn't happen — incrementalSync re-routes to bulk
      // when state is missing — but guard against schema drift.
      const fallback = new Date(Date.now() - 24 * 60 * 60 * 1000);
      params.set('updated_at_min', fallback.toISOString());
    }
  }
  return params;
}

// (Row mappers used to live here for the SQLite write path. Supabase
//  field mapping is fully owned by supabase-repo.js now.)

// ===== Cost lookup ==========================================================

async function fetchVariantCosts({ shopUrl, token, storeSlug, variantIds }) {
  const out = new Map();
  if (variantIds.size === 0) return out;
  const idArr = [...variantIds];

  const variantToInventoryItem = new Map();
  for (const chunk of chunked(idArr, 50)) {
    const qs = new URLSearchParams({
      ids: chunk.join(','),
      limit: String(PAGE_LIMIT),
      fields: 'id,inventory_item_id',
    }).toString();
    const { json } = await pacedShopifyCall({
      shopUrl, token, storeSlug,
      method: 'GET',
      path: `/admin/api/${API_VERSION}/variants.json?${qs}`,
    });
    for (const v of json?.variants || []) {
      if (v.id != null && v.inventory_item_id != null) {
        variantToInventoryItem.set(v.id, v.inventory_item_id);
      }
    }
  }

  const inventoryItemIds = [...new Set(variantToInventoryItem.values())];
  const costByInventoryItem = new Map();
  for (const chunk of chunked(inventoryItemIds, 100)) {
    const qs = new URLSearchParams({
      ids: chunk.join(','),
      limit: String(PAGE_LIMIT),
    }).toString();
    const { json } = await pacedShopifyCall({
      shopUrl, token, storeSlug,
      method: 'GET',
      path: `/admin/api/${API_VERSION}/inventory_items.json?${qs}`,
    });
    for (const item of json?.inventory_items || []) {
      const cost = parseAmount(item.cost);
      if (item.id != null && Number.isFinite(cost)) {
        costByInventoryItem.set(item.id, cost);
      }
    }
  }

  for (const [variantId, invId] of variantToInventoryItem) {
    const cost = costByInventoryItem.get(invId);
    if (cost != null) out.set(variantId, cost);
  }
  return out;
}

// ===== Rate-limited Shopify call ===========================================

async function pacedShopifyCall(args) {
  await applyRateLimit(args.storeSlug);
  return callShopifyWithRetry(args);
}

async function applyRateLimit(storeSlug) {
  const last = lastCallByStore.get(storeSlug) || 0;
  const wait = MIN_CALL_GAP_MS - (Date.now() - last);
  if (wait > 0) await sleep(wait);
  lastCallByStore.set(storeSlug, Date.now());
}

async function callShopifyWithRetry(args) {
  let lastErr;
  for (let attempt = 0; attempt <= MAX_429_RETRIES; attempt++) {
    try {
      return await callShopify(args);
    } catch (err) {
      lastErr = err;
      if (err.code !== 'SHOPIFY_RATE_LIMITED' || attempt === MAX_429_RETRIES) throw err;
      const backoff = RETRY_BASE_MS * Math.pow(2, attempt);
      console.warn(
        `[sync] ${args.storeSlug}: 429 from Shopify (attempt ${attempt + 1}/${MAX_429_RETRIES}), waiting ${backoff}ms`,
      );
      await sleep(backoff);
    }
  }
  throw lastErr;
}

async function callShopify({ shopUrl, token, storeSlug, method, path }) {
  const url = `https://${shopUrl}${path}`;
  let res;
  try {
    res = await request(url, {
      method,
      headers: {
        'X-Shopify-Access-Token': token,
        accept: 'application/json',
      },
    });
  } catch (err) {
    throw new Error(
      `Network error talking to Shopify for store '${storeSlug}': ${err.message}`,
    );
  }
  const text = await res.body.text();

  if (res.statusCode === 429) {
    const err = new Error(`Shopify rate-limited (429) on ${method} ${path}`);
    err.code = 'SHOPIFY_RATE_LIMITED';
    throw err;
  }
  if (res.statusCode === 401 || res.statusCode === 403) {
    throw new Error(
      `Shopify rejected the access token for store '${storeSlug}' (HTTP ${res.statusCode}). ` +
        `Sync needs read_orders and read_inventory scopes — verify the custom app has them, ` +
        `then reinstall and restart the server.`,
    );
  }
  if (res.statusCode >= 400) {
    throw new Error(
      `Shopify API error (HTTP ${res.statusCode}) on ${method} ${path}: ${truncate(text, 400)}`,
    );
  }

  let json;
  try {
    json = JSON.parse(text);
  } catch (err) {
    throw new Error(
      `Shopify returned a non-JSON response on ${method} ${path}: ${err.message}`,
    );
  }

  const link = res.headers?.link || res.headers?.Link;
  return { json, nextPath: parseNextLinkPath(link, shopUrl) };
}

function parseNextLinkPath(linkHeader, shopUrl) {
  if (!linkHeader || typeof linkHeader !== 'string') return null;
  for (const part of linkHeader.split(',')) {
    const m = part.match(/^\s*<([^>]+)>\s*;\s*rel="?next"?/i);
    if (m) {
      const u = new URL(m[1]);
      if (u.host !== shopUrl) return null;
      return u.pathname + u.search;
    }
  }
  return null;
}

// ===== Tiny helpers =========================================================

function parseAmount(v) {
  if (v == null) return null;
  const n = parseFloat(String(v).replace(/[^\d.,-]/g, '').replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function* chunked(arr, size) {
  for (let i = 0; i < arr.length; i += size) yield arr.slice(i, i + size);
}

function truncate(s, n) {
  if (!s) return '';
  return s.length > n ? s.slice(0, n) + '…' : s;
}

// Re-export read helper for the highest-water-mark check used by the
// scheduler's "should I bulk-sync at boot?" decision.
