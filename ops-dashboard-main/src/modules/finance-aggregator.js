// Combines per-store Shopify finance numbers with the Google Ads
// placeholder stubs and computes the headline aggregates the Finance
// dashboard renders. Pure functions over the inputs — all the I/O
// (Shopify orders, Ads API calls, caching) happens in the modules
// this one calls.
//
// The shape below is what /api/finance returns. Two calling modes:
//   - storeScope = "all"     → fetch all enabled stores in parallel
//   - storeScope = "<slug>"  → fetch one store
//
// On any per-store error we keep that store's row and surface a
// `error` field on it. The aggregate then sums only the stores that
// returned data, so one broken token never blanks the entire dashboard.

import path from 'node:path';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

// Reads from the local Supabase mirror (sync layer keeps it warm).
// The previous Shopify-direct path (finance-shopify.js) is still in
// the tree for reference but no longer called.
import { fetchStoreFinanceFromSupabase as fetchStoreFinance } from './finance-supabase.js';
import { getAdsMetrics, isAdsPlaceholder } from './google-ads.js';
import { resolvePeriod } from '../utils/finance-periods.js';
import { buildPayrollBreakdown } from './hubstaff/team-aggregator.js';
import { getRates, toEur } from '../utils/currency.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STORES_DIR = path.join(__dirname, '..', 'stores');

export async function buildFinanceReport({ storeScope, period, from, to }) {
  const range = resolvePeriod({ period, from, to });
  const stores = await listEnabledStoreConfigs();

  const targets =
    storeScope === 'all'
      ? stores
      : stores.filter((s) => s.slug === storeScope);

  if (targets.length === 0) {
    return {
      ok: false,
      error:
        storeScope === 'all'
          ? 'No stores are configured with valid Shopify credentials.'
          : `Store '${storeScope}' is not configured or has no Shopify credentials.`,
      range,
    };
  }

  // Fan-out per store + Hubstaff payroll in parallel. Per-store
  // calls settle independently so an auth error on store A doesn't
  // block stores B/C/D. The labor block is org-wide (no per-store
  // payroll breakdown today) — it's surfaced on the aggregate only.
  const [perStore, labor] = await Promise.all([
    Promise.all(
      targets.map(async (cfg) => {
        try {
          const shopify = await fetchStoreFinance({
            storeConfig: cfg,
            from: range.from,
            to: range.to,
          });
          const ads = await getAdsMetrics({
            storeConfig: cfg,
            from: range.from,
            to: range.to,
          });
          return composeStoreRow({ cfg, shopify, ads });
        } catch (err) {
          console.warn(`[finance] ${cfg.slug}: ${err.message}`);
          return errorRow({ cfg, err });
        }
      }),
    ),
    computeLaborCostEur(range).catch((err) => {
      console.warn(`[finance] labor cost lookup failed: ${err.message}`);
      return null;
    }),
  ]);

  return {
    ok: true,
    range,
    storeScope,
    storeCount: perStore.length,
    perStore,
    aggregate: aggregateRows(perStore, labor),
    adsPlaceholder: isAdsPlaceholder(),
  };
}

// Sum Hubstaff member cost for the period and convert each member's
// native-currency cost into EUR using today's rate. Returns
// { laborCostEur, totalsByCurrency, hours } or null when Hubstaff is
// unavailable. Per-day FX (matching Shopify Analytics) is overkill
// for labor — the rate window is typically <30 days and salaries
// aren't FX-sensitive in the same way per-order revenue is.
async function computeLaborCostEur(range) {
  const fromDate = range.from.toISOString().slice(0, 10);
  const toDate = range.to.toISOString().slice(0, 10);
  const breakdown = await buildPayrollBreakdown({ fromDate, toDate });
  if (!breakdown || !breakdown.members) return null;
  const rates = await getRates();
  let laborCostEur = 0;
  for (const m of breakdown.members) {
    if (m.cost == null) continue;
    laborCostEur += toEur(m.cost, m.payCurrency || 'EUR', rates);
  }
  return {
    laborCostEur: round2(laborCostEur),
    totalsByCurrency: breakdown.totalsByCurrency,
    totalHours: breakdown.totalHours,
  };
}

function composeStoreRow({ cfg, shopify, ads }) {
  // ROAS, CPA, Net Profit only resolve to numbers once Ads stops
  // being a placeholder. While the stub returns nulls we leave them
  // null so the UI shows "—" / "Connect Google Ads to enable".
  const adSpend = ads?.adSpend ?? null;
  const roas = adSpend != null && adSpend > 0 ? shopify.revenue / adSpend : null;
  const cpa =
    adSpend != null && shopify.orders > 0 ? adSpend / shopify.orders : null;
  const netProfit = adSpend != null ? shopify.grossProfit - adSpend : null;

  return {
    slug: cfg.slug,
    name: cfg.name,
    currency: cfg.currency || 'EUR',
    revenue: shopify.revenue,
    grossSales: shopify.grossSales,
    discounts: shopify.discounts,
    refunds: shopify.refunds,
    refundPct: shopify.refundPct,
    orders: shopify.orders,
    aov: shopify.aov,
    cogs: shopify.cogs,
    grossProfit: shopify.grossProfit,
    grossMarginPct: shopify.grossMarginPct,
    missingCostLineItems: shopify.missingCostLineItems,
    adSpend,
    impressions: ads?.impressions ?? null,
    clicks: ads?.clicks ?? null,
    conversions: ads?.conversions ?? null,
    roas: roas == null ? null : round2(roas),
    cpa: cpa == null ? null : round2(cpa),
    netProfit: netProfit == null ? null : round2(netProfit),
    error: null,
  };
}

function errorRow({ cfg, err }) {
  return {
    slug: cfg.slug,
    name: cfg.name,
    currency: cfg.currency || 'EUR',
    revenue: null,
    grossSales: null,
    discounts: null,
    refunds: null,
    refundPct: null,
    orders: null,
    aov: null,
    cogs: null,
    grossProfit: null,
    grossMarginPct: null,
    missingCostLineItems: 0,
    adSpend: null,
    impressions: null,
    clicks: null,
    conversions: null,
    roas: null,
    cpa: null,
    netProfit: null,
    error: err?.message || String(err),
  };
}

// Sum the rows that returned data; ignore error rows so one broken
// store doesn't zero out the dashboard. AOV / margin / ROAS / CPA are
// recomputed from the summed numerator / denominator rather than
// averaged, which is what an operator expects from a portfolio total.
function aggregateRows(rows, labor = null) {
  const ok = rows.filter((r) => r.error == null);
  const laborCost = labor?.laborCostEur ?? null;
  const laborHours = labor?.totalHours ?? null;
  if (ok.length === 0) {
    return {
      revenue: 0, grossSales: 0, discounts: 0, refunds: 0, refundPct: null,
      orders: 0, aov: 0, cogs: 0,
      grossProfit: 0, grossMarginPct: null,
      adSpend: null, roas: null, cpa: null, netProfit: null,
      laborCost, laborHours, operatingProfit: null,
      missingCostLineItems: 0,
    };
  }
  const sum = (key) => ok.reduce((a, r) => a + (Number(r[key]) || 0), 0);

  const grossSales = round2(sum('grossSales'));
  const discounts  = round2(sum('discounts'));
  const refunds    = round2(sum('refunds'));
  const revenue    = round2(sum('revenue'));
  const orders     = sum('orders');
  const cogs       = round2(sum('cogs'));
  const grossProfit = round2(revenue - cogs);
  const aov = orders > 0 ? round2(revenue / orders) : 0;
  const grossMarginPct = revenue > 0 ? round2((grossProfit / revenue) * 100) : null;
  // Refund % at the portfolio level is computed from the summed
  // numerator/denominator (not averaged per-store), so a single
  // high-volume store can't be averaged-down by a low-volume one.
  const refundPct = revenue > 0 ? round2((refunds / revenue) * 100) : null;
  const missingCostLineItems = sum('missingCostLineItems');

  // Aggregated Ads numbers are only meaningful once at least one row
  // has a real number; while every row is null the totals stay null.
  const anyAdsResolved = ok.some((r) => r.adSpend != null);
  const adSpend = anyAdsResolved ? round2(sum('adSpend')) : null;
  const roas = adSpend != null && adSpend > 0 ? round2(revenue / adSpend) : null;
  const cpa = adSpend != null && orders > 0 ? round2(adSpend / orders) : null;
  const netProfit = adSpend != null ? round2(grossProfit - adSpend) : null;

  // Operating profit = Gross profit − Labor cost. Stays null while
  // Hubstaff isn't connected / sync hasn't run; the UI renders "—".
  const operatingProfit = laborCost == null ? null : round2(grossProfit - laborCost);

  return {
    revenue, grossSales, discounts, refunds, refundPct,
    orders, aov, cogs, grossProfit, grossMarginPct,
    adSpend, roas, cpa, netProfit, missingCostLineItems,
    laborCost, laborHours, operatingProfit,
  };
}

// Mirror of server.js's existing config loader: read every store
// folder's config.json, skip those whose envPrefix isn't fully
// populated, return the configs ready to call Shopify with.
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

function round2(n) {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}
