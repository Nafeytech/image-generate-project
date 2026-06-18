// Pulls revenue, order count, and COGs for one store over a date
// range from Shopify's REST Admin API.
//
// Three-step pipeline because Shopify doesn't expose unit_cost on
// order line items directly:
//   1. Page through /orders.json?created_at_min=...&created_at_max=...
//      collecting every order (status=any, then JS-filter to paid /
//      partially_paid + non-cancelled).
//   2. Collect every distinct variant_id seen in the line items.
//   3. Look up unit_cost per variant via /variants.json?ids=... →
//      /inventory_items.json?ids=... and fold those costs back into
//      each line item to get COGs.
//
// All three steps share one access token via shopify-auth's per-store
// cache. Pagination uses the Link header's rel="next" cursor as
// documented for cursor-based REST endpoints since 2019-07.
//
// Required Shopify scope: read_orders (and read_inventory for
// unit_cost — see README "Adding a store" section).

import { request } from 'undici';

import { getAccessToken } from './shopify-auth.js';
import { getRatesForDates, getRates, toEur } from '../utils/currency.js';

const API_VERSION = '2026-04';
const PAGE_LIMIT = 250; // REST max for orders + variants + inventory_items

// "Real revenue" set — orders the operator's Shopify Analytics counts
// in its order tally. paid+partially_paid covers normal revenue;
// partially_refunded+refunded are still real orders that brought
// money in (we just track the refund delta separately so the
// dashboard can show gross-of-refunds and net-of-refunds side-by-side).
const VALID_FINANCIAL_STATUSES = new Set([
  'paid', 'partially_paid', 'partially_refunded', 'refunded',
]);

export async function fetchStoreFinance({ storeConfig, from, to }) {
  const fromIso = from.toISOString();
  const toIso = to.toISOString();

  const { token, shopUrl } = await getAccessToken({
    envPrefix: storeConfig.envPrefix,
    storeSlug: storeConfig.slug,
  });

  const orders = await fetchAllOrders({
    shopUrl, token, storeSlug: storeConfig.slug, fromIso, toIso,
  });

  // Filter on financial_status only — VALID_FINANCIAL_STATUSES already
  // narrows to the four states Shopify Analytics counts as orders
  // (paid / partially_paid / partially_refunded / refunded). We do NOT
  // additionally exclude `cancelled_at != null`: a cancelled-but-paid
  // order (e.g. customer paid, item turned out unavailable, fully
  // refunded + cancelled) was a real transaction Shopify still counts,
  // and our refunds tracking captures the money-back side separately
  // so revenue stays gross-of-refunds while refunds shows the offset.
  const valid = orders.filter(
    (o) => VALID_FINANCIAL_STATUSES.has(o.financial_status),
  );

  // ECB rates via frankfurter.app — one historical lookup per UNIQUE
  // order date in the result set. Shopify Analytics converts each
  // order with the FX rate of the day it was placed, not today's
  // spot rate, so for windows wider than a few days using a single
  // current rate produces a small drift (~0.05% on a 30-day Luna Mae
  // window) versus what the operator sees in the Shopify admin.
  // Per-date conversion closes that gap to within rounding pennies.
  const orderDates = valid.map((o) => (o.created_at || '').slice(0, 10));
  const ratesByDate = await getRatesForDates(orderDates);
  // Latest rate kept as the fallback for any order whose date lookup
  // fell through (e.g. malformed created_at).
  const fallbackRates = await getRates();

  // Revenue is computed the same way Shopify Analytics does it:
  //   gross_sales = Σ (line_item.price × line_item.quantity)
  //   discounts   = Σ order.total_discounts            (positive)
  //   revenue     = gross_sales − discounts            ≡ subtotal_price
  // We compute gross + discounts explicitly (rather than just trusting
  // subtotal_price) so the dashboard can surface either side
  // separately if we ever want to. They round-trip to subtotal_price.
  // Refunds are tracked too (sum of refund.transactions[*].amount with
  // kind === 'refund') so the dashboard can show refund € + refund %.
  let grossLocal = 0,    grossEur = 0;
  let discountsLocal = 0, discountsEur = 0;
  let refundsLocal = 0,  refundsEur = 0;
  let storeCurrency = storeConfig.currency || null;
  const variantIds = new Set();

  for (const order of valid) {
    const orderCurrency = order.currency || storeCurrency;
    if (!storeCurrency && order.currency) storeCurrency = order.currency;
    // Each order uses the rate of the day it was placed.
    const orderDate = (order.created_at || '').slice(0, 10);
    const orderRates = ratesByDate.get(orderDate) || fallbackRates;

    // Gross sales (pre-discount line item subtotal)
    let orderGross = 0;
    for (const li of order.line_items || []) {
      const price = parseAmount(li.price);
      const qty = Number(li.quantity) || 0;
      if (Number.isFinite(price)) orderGross += price * qty;
      if (li.variant_id != null) variantIds.add(li.variant_id);
    }
    grossLocal += orderGross;
    grossEur += toEur(orderGross, orderCurrency, orderRates);

    // Discounts (positive number; Shopify reports this as the amount
    // taken OFF the gross to get subtotal_price).
    const disc = parseAmount(order.total_discounts);
    if (Number.isFinite(disc)) {
      discountsLocal += disc;
      discountsEur += toEur(disc, orderCurrency, orderRates);
    }

    // Refunds — sum every refund transaction marked kind='refund'.
    // Excludes 'sale' or 'authorization' transactions; some
    // refund records also carry order_adjustments which represent
    // restocking-fee / discrepancy corrections, but we want the
    // money-actually-back-to-customer figure here. Conversion uses
    // the order date's rate (refund timestamp could differ but
    // Shopify Analytics applies the order date — match that).
    for (const r of order.refunds || []) {
      for (const t of r.transactions || []) {
        if (t.kind === 'refund') {
          const amt = parseAmount(t.amount);
          if (Number.isFinite(amt)) {
            refundsLocal += amt;
            refundsEur += toEur(amt, t.currency || orderCurrency, orderRates);
          }
        }
      }
    }
  }

  const revenueLocal = grossLocal - discountsLocal;          // ≡ Σ subtotal_price
  const revenueEur   = grossEur   - discountsEur;
  const ordersCount = valid.length;
  const aovEur = ordersCount > 0 ? revenueEur / ordersCount : 0;
  const refundPct = revenueEur > 0 ? (refundsEur / revenueEur) * 100 : null;

  // COGs: only meaningful when at least one line item has unit_cost
  // set. We track the missing-count so the UI can surface a small
  // info icon ("X products missing cost data"). Costs come from
  // inventory_item.cost which is denominated in the store's native
  // currency, so we convert each contribution before summing.
  const costByVariantId = await fetchVariantCosts({
    shopUrl, token, storeSlug: storeConfig.slug, variantIds,
  });

  let cogsEur = 0;
  let cogsLocal = 0;
  let lineItemsCounted = 0;
  let lineItemsMissingCost = 0;
  for (const order of valid) {
    const orderCurrency = order.currency || storeCurrency;
    const orderDate = (order.created_at || '').slice(0, 10);
    const orderRates = ratesByDate.get(orderDate) || fallbackRates;
    for (const li of order.line_items || []) {
      const qty = Number(li.quantity) || 0;
      const cost = li.variant_id != null ? costByVariantId.get(li.variant_id) : null;
      if (cost != null && Number.isFinite(cost)) {
        const localContribution = cost * qty;
        cogsLocal += localContribution;
        cogsEur += toEur(localContribution, orderCurrency, orderRates);
        lineItemsCounted += 1;
      } else {
        lineItemsMissingCost += 1;
      }
    }
  }

  if (lineItemsMissingCost > 0) {
    console.warn(
      `[finance-shopify] ${storeConfig.slug}: ${lineItemsMissingCost} line item(s) had no unit_cost — counted as 0 in COGs`,
    );
  }

  const grossProfitEur = revenueEur - cogsEur;
  const grossMarginPct = revenueEur > 0 ? (grossProfitEur / revenueEur) * 100 : null;

  return {
    // All amounts reported in EUR for cross-store summing.
    revenue: round2(revenueEur),
    grossSales: round2(grossEur),
    discounts: round2(discountsEur),
    refunds: round2(refundsEur),
    refundPct: refundPct == null ? null : round2(refundPct),
    orders: ordersCount,
    aov: round2(aovEur),
    cogs: round2(cogsEur),
    grossProfit: round2(grossProfitEur),
    grossMarginPct: grossMarginPct == null ? null : round2(grossMarginPct),
    missingCostLineItems: lineItemsMissingCost,
    countedLineItems: lineItemsCounted,
    // Native-currency snapshot for any UI that wants to surface the
    // pre-conversion number alongside the EUR figure.
    nativeCurrency: storeCurrency || 'EUR',
    revenueLocal: round2(revenueLocal),
    grossSalesLocal: round2(grossLocal),
    discountsLocal: round2(discountsLocal),
    refundsLocal: round2(refundsLocal),
    cogsLocal: round2(cogsLocal),
  };
}

async function fetchAllOrders({ shopUrl, token, storeSlug, fromIso, toIso }) {
  // First page: filter by created_at range. Subsequent pages: cursor
  // only — Shopify's docs are explicit that filter params can't be
  // re-sent alongside page_info.
  const initialQs = new URLSearchParams({
    status: 'any',
    created_at_min: fromIso,
    created_at_max: toIso,
    limit: String(PAGE_LIMIT),
    fields:
      'id,created_at,cancelled_at,financial_status,' +
      'subtotal_price,total_discounts,currency,line_items,refunds',
  }).toString();

  const collected = [];
  let path = `/admin/api/${API_VERSION}/orders.json?${initialQs}`;

  // Hard cap on pages to make sure a misconfigured cursor never traps
  // us in an infinite loop. 200 pages × 250 = 50k orders, more than
  // any single store does in a year — if a store hits this we want a
  // loud failure not silent truncation.
  const MAX_PAGES = 200;
  for (let page = 0; page < MAX_PAGES; page++) {
    const { json, nextPath } = await callShopify({
      shopUrl, token, storeSlug, method: 'GET', path,
    });
    const orders = json?.orders || [];
    collected.push(...orders);
    if (!nextPath) return collected;
    path = nextPath;
  }
  throw new Error(
    `Shopify orders pagination exceeded ${MAX_PAGES} pages for store '${storeSlug}' — ` +
      `aborting to avoid an infinite cursor loop.`,
  );
}

// Resolve unit_cost for a set of variant IDs. Two passes:
//   1. /variants.json?ids=... → variant.id → inventory_item_id
//   2. /inventory_items.json?ids=... → inventory_item.id → cost
// Returns Map<variantId, costNumber>. Variants without a cost set get
// no map entry (caller treats absence as "missing").
async function fetchVariantCosts({ shopUrl, token, storeSlug, variantIds }) {
  const out = new Map();
  if (variantIds.size === 0) return out;

  const idArr = [...variantIds];
  const variantToInventoryItem = new Map();

  // Variants endpoint takes ids= as a comma-separated list. Chunk to
  // 50 at a time — well under the URL-length and Shopify's per-call
  // result limits (and conservative for fields=).
  for (const chunk of chunked(idArr, 50)) {
    const qs = new URLSearchParams({
      ids: chunk.join(','),
      limit: String(PAGE_LIMIT),
      fields: 'id,inventory_item_id',
    }).toString();
    const { json } = await callShopify({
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
    const { json } = await callShopify({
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
  if (res.statusCode === 401 || res.statusCode === 403) {
    throw new Error(
      `Shopify rejected the access token for store '${storeSlug}' (HTTP ${res.statusCode}). ` +
        `For Finance the custom app needs the read_orders scope (and read_inventory for COGs). ` +
        `Add the scope, reinstall, and restart the server to drop the cached token.`,
    );
  }
  if (res.statusCode === 429) {
    throw new Error(
      `Shopify rate-limited (429) on ${method} ${path} for store '${storeSlug}'.`,
    );
  }
  if (res.statusCode >= 400) {
    throw new Error(
      `Shopify API error (HTTP ${res.statusCode}) on ${method} ${path} for store '${storeSlug}': ${truncate(text, 400)}`,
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

  // Cursor-based pagination: rel="next" link's URL is the path for the
  // next call. We strip the host so callShopify always sees a path.
  const link = res.headers?.link || res.headers?.Link;
  const nextPath = parseNextLinkPath(link, shopUrl);
  return { json, nextPath };
}

function parseNextLinkPath(linkHeader, shopUrl) {
  if (!linkHeader || typeof linkHeader !== 'string') return null;
  for (const part of linkHeader.split(',')) {
    const m = part.match(/^\s*<([^>]+)>\s*;\s*rel="?next"?/i);
    if (m) {
      const u = new URL(m[1]);
      if (u.host !== shopUrl) {
        // Should never happen, but guard against a redirect-style next
        // pointer that would send us off the configured shop.
        return null;
      }
      return u.pathname + u.search;
    }
  }
  return null;
}

function parseAmount(v) {
  if (v == null) return null;
  const n = parseFloat(String(v).replace(/[^\d.,-]/g, '').replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

function round2(n) {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

function* chunked(arr, size) {
  for (let i = 0; i < arr.length; i += size) yield arr.slice(i, i + size);
}

function truncate(s, n) {
  if (!s) return '';
  return s.length > n ? s.slice(0, n) + '…' : s;
}
