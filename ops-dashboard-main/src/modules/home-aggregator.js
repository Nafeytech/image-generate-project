// Home dashboard aggregator. Returns the four at-a-glance metrics
// (Delayed Orders, Revenue, Orders, ROAS) for the chosen period, each
// paired with the same metric for a comparison range so the UI can
// render "↑ 8% vs last month"-style deltas.
//
// Reads exclusively from the local SQLite cache populated by
// sync/shopify-sync.js — no live Shopify API calls. That keeps the
// response under 100ms regardless of which period is chosen, matching
// the "open the tool, see your business in 10 seconds" goal.
// Trade-off: data is at most as fresh as the most recent sync (every
// 15 min by default; manual sync via the chip in the top bar).
//
// Currency: each store reports its native currency on its orders. We
// convert to EUR per-order using the FX rate of the day the order was
// placed (matches Shopify Analytics's own per-day conversion). FX
// rates are pulled from frankfurter.dev via the same cache used by
// finance-shopify.js — the first render warms it, subsequent renders
// reuse the in-process Map.
//
// Status detection for "Delayed Orders":
//   delayed = order created in the period AND
//             daysSinceOrder > DELAY_THRESHOLD_DAYS (15) AND
//             not currently in the 'delivered' bucket.
// Delivery state is checked first against parcelpanel_cache (the
// canonical source when ParcelWill is configured). For stores
// without a ParcelWill key the fallback is the order's
// fulfillment_status — anything other than 'fulfilled' counts as
// not-delivered, which matches the Supply Chain dashboard's
// time-based heuristic for those stores.

import { requireAdminClient } from '../lib/supabase.js';
import { getRatesForDates, getRates, toEur } from '../utils/currency.js';
import { resolvePeriod, resolveComparisonRange } from '../utils/finance-periods.js';
import * as automationsRepo from './automations/repo.js';

// Same definition Finance uses — orders that booked real money
// against the store. Excludes pending / authorized / voided.
const VALID_FINANCIAL_STATUSES = [
  'paid',
  'partially_paid',
  'partially_refunded',
  'refunded',
];

const DELAY_THRESHOLD_DAYS = 15;
const DELIVERED_PP_STATUSES = new Set(['DELIVERED']);

export async function buildHomeReport({ period, from, to }) {
  const range = resolvePeriod({ period, from, to });
  const compareRange = resolveComparisonRange({ period, range });

  // Everything in parallel — reads are independent and the FX cache is
  // shared via the in-process Map in currency.js. Failures in the
  // secondary blocks (series / automations / recent) shouldn't kill
  // the headline KPI numbers, so each gets a localised .catch().
  const [current, previous, series, automations, recentOrders] = await Promise.all([
    computeMetrics(range),
    compareRange ? computeMetrics(compareRange) : Promise.resolve(null),
    computeDailyRevenueSeries(range).catch((err) => {
      console.warn(`[home] daily revenue series failed: ${err.message}`);
      return { points: [], stores: [] };
    }),
    computeAutomationsSummary().catch((err) => {
      console.warn(`[home] automations summary failed: ${err.message}`);
      return null;
    }),
    computeRecentOrders(8).catch((err) => {
      console.warn(`[home] recent orders failed: ${err.message}`);
      return [];
    }),
  ]);

  return {
    ok: true,
    range,
    compareRange,
    series,
    automations,
    recentOrders,
    metrics: {
      delayedOrders: makeMetric({
        value: current.delayed,
        prev: previous?.delayed ?? null,
        higherIsBetter: false,
        format: 'count',
      }),
      revenue: makeMetric({
        value: current.revenue,
        prev: previous?.revenue ?? null,
        higherIsBetter: true,
        format: 'eur',
      }),
      orders: makeMetric({
        value: current.orders,
        prev: previous?.orders ?? null,
        higherIsBetter: true,
        format: 'count',
      }),
      // ROAS stays a placeholder until Google Ads is wired in. Same
      // contract as the others so the UI doesn't need a special case
      // beyond rendering the placeholder string.
      roas: {
        value: null,
        prev: null,
        deltaPct: null,
        higherIsBetter: true,
        format: 'ratio',
        placeholder: 'Connect Google Ads',
      },
    },
  };
}

async function computeMetrics(range) {
  const supabase = requireAdminClient();
  const fromIso = range.from.toISOString();
  const toIso = range.to.toISOString();

  // 1) Revenue + order count — financial-status filtered, same gate
  // Finance uses, so the Home revenue card matches Finance's number
  // when the periods overlap. Cancelled-but-paid orders stay in
  // (per the d92fef9 fix: they count toward revenue / order totals
  // because Shopify Analytics counts them). cancelled_at on the
  // Shopify side doesn't mean "exclude from totals" — Shopify still
  // tallies the booked revenue.
  const orders = await pageAll(async (rangeFn) =>
    rangeFn(
      supabase
        .from('orders')
        .select('shopify_order_id, store, order_number, order_date, subtotal_price, currency')
        .gte('order_date', fromIso)
        .lte('order_date', toIso)
        .in('financial_status', VALID_FINANCIAL_STATUSES),
    ),
  );

  // FX: one rate-lookup per unique order date. The cache lives in
  // currency.js so this is free after the first render warms it.
  const orderDates = orders.map((o) => (o.order_date || '').slice(0, 10));
  const ratesByDate = await getRatesForDates(orderDates);
  const fallbackRates = await getRates();

  let revenueEur = 0;
  for (const o of orders) {
    const subtotal = Number(o.subtotal_price) || 0;
    const dateKey = (o.order_date || '').slice(0, 10);
    const rates = ratesByDate.get(dateKey) || fallbackRates;
    revenueEur += toEur(subtotal, o.currency || 'EUR', rates);
  }

  // 2) Delayed: in-range orders that are 15+ days old AND not
  // delivered. ParcelWill cache is canonical when present; otherwise
  // we fall back to Shopify fulfillment_status.
  const delayed = await countDelayed(supabase, fromIso, toIso);

  return {
    revenue: round2(revenueEur),
    orders: orders.length,
    delayed,
  };
}

async function countDelayed(supabase, fromIso, toIso) {
  const now = new Date();
  const cutoff = new Date(now.getTime() - DELAY_THRESHOLD_DAYS * 24 * 3600 * 1000);
  const cutoffIso = cutoff.toISOString();

  // Candidate orders: in the period, older than the threshold, not
  // cancelled. We do the "is this delivered?" check in JS against the
  // parcelpanel_cache rows pulled in a second query — Supabase's
  // PostgREST doesn't do conditional LEFT JOINs as cleanly as SQLite,
  // and the two-query path is still well under 100ms for a 60-day
  // window.
  const candidates = await pageAll(async (rangeFn) =>
    rangeFn(
      supabase
        .from('orders')
        .select('store, order_number, fulfillment_status')
        .gte('order_date', fromIso)
        .lte('order_date', toIso)
        .lt('order_date', cutoffIso)
        .is('cancelled_at', null),
    ),
  );
  if (candidates.length === 0) return 0;

  // Bulk lookup of parcelpanel_cache pp_status for the candidate
  // (store, order_number) pairs. Bucket per-store so we can use
  // .in('order_number', [...]).
  const byStore = new Map();
  for (const o of candidates) {
    if (!o.order_number) continue;
    if (!byStore.has(o.store)) byStore.set(o.store, []);
    byStore.get(o.store).push(o.order_number);
  }
  const ppByKey = new Map();
  for (const [store, nums] of byStore) {
    const CHUNK = 500;
    for (let i = 0; i < nums.length; i += CHUNK) {
      const { data, error } = await supabase
        .from('parcelpanel_cache')
        .select('store, order_number, pp_status')
        .eq('store', store)
        .in('order_number', nums.slice(i, i + CHUNK));
      if (error) throw new Error(`parcelpanel_cache read: ${error.message}`);
      for (const r of data || []) {
        ppByKey.set(`${r.store}__${r.order_number}`, r.pp_status);
      }
    }
  }

  let n = 0;
  for (const o of candidates) {
    const pp = ppByKey.get(`${o.store}__${o.order_number}`);
    if (pp) {
      if (!DELIVERED_PP_STATUSES.has(pp)) n += 1;
    } else if (o.fulfillment_status !== 'fulfilled') {
      n += 1;
    }
  }
  return n;
}

// Generic paginator for Supabase queries that may exceed the default
// 1000-row limit. The caller passes a builder fn that returns a Query;
// pageAll wires .range() onto it and accumulates rows.
async function pageAll(builder) {
  const PAGE = 1000;
  const out = [];
  let offset = 0;
  for (;;) {
    const { data, error } = await builder((q) => q.range(offset, offset + PAGE - 1));
    if (error) throw new Error(`supabase read: ${error.message}`);
    const rows = data || [];
    out.push(...rows);
    if (rows.length < PAGE) break;
    offset += PAGE;
  }
  return out;
}

function makeMetric({ value, prev, higherIsBetter, format }) {
  if (value == null || !Number.isFinite(value)) {
    return { value: null, prev: null, deltaPct: null, higherIsBetter, format };
  }
  if (prev == null || !Number.isFinite(prev)) {
    return { value, prev: null, deltaPct: null, higherIsBetter, format };
  }
  if (prev === 0) {
    // No prior baseline → can't render a meaningful percentage.
    // Showing 0 → ∞% would be noise; let the UI render '—' instead.
    return {
      value,
      prev: 0,
      deltaPct: value === 0 ? 0 : null,
      higherIsBetter,
      format,
    };
  }
  const delta = ((value - prev) / Math.abs(prev)) * 100;
  return { value, prev, deltaPct: round2(delta), higherIsBetter, format };
}

function round2(n) {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

// Day count per rolling-window period. Used to anchor the chart's day
// list at exactly N calendar days INCLUDING today — so "Last 7 days"
// renders 7 points, not 8 (the resolvePeriod range is half-open and
// covers 7×24h, which spans 8 calendar days when end-of-window is
// mid-day).
const ROLLING_DAYS = { '7d': 7, '14d': 14, '30d': 30, '60d': 60 };

// YYYY-MM-DD in the SERVER's local timezone — matches how
// daily_revenue.date is stored (slice(0,10) of the order's ISO
// timestamp, see supabase-repo.js). Using .toISOString().slice(0, 10)
// here would re-cast the date in UTC and shift it by one day for any
// timezone east of UTC (Amsterdam mid-day-local = +2 UTC, but midnight
// local = -2 UTC the day before). That shift caused the "Last 7 days"
// chart to render 9 points instead of 7.
function isoLocalDate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// Build the exact calendar day list the chart should render.
// Rolling windows are anchored to today and walk back (N-1) days so
// the count matches the operator's mental model. Calendar shortcuts
// (today / this_week / this_month / this_year) and custom ranges
// walk range.from → range.to inclusive instead.
function buildDayList(range) {
  const out = [];
  const rolling = ROLLING_DAYS[range.period];
  if (rolling) {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    for (let i = rolling - 1; i >= 0; i--) {
      const d = new Date(today);
      d.setDate(today.getDate() - i);
      out.push(isoLocalDate(d));
    }
    return out;
  }
  const cur = new Date(range.from);
  cur.setHours(0, 0, 0, 0);
  const stop = new Date(range.to);
  stop.setHours(0, 0, 0, 0);
  while (cur.getTime() <= stop.getTime()) {
    out.push(isoLocalDate(cur));
    cur.setDate(cur.getDate() + 1);
  }
  return out;
}

// Daily revenue series for the chart. Reads the daily_revenue rollup
// (one row per store-per-date) for the period, FX-converts each row's
// total to EUR using the rate for that day, and groups into:
//   - points: [{ date: 'YYYY-MM-DD', total: <EUR>, byStore: {slug: EUR}}]
//   - stores: list of distinct store slugs that contributed data,
//             so the UI can populate its filter dropdown without a
//             separate fetch.
async function computeDailyRevenueSeries(range) {
  const supabase = requireAdminClient();
  const dayList = buildDayList(range);
  if (dayList.length === 0) return { points: [], stores: [] };
  const fromDate = dayList[0];
  const toDate = dayList[dayList.length - 1];

  const { data: rows, error } = await supabase
    .from('daily_revenue')
    .select('store, date, total_revenue, currency')
    .gte('date', fromDate)
    .lte('date', toDate)
    .order('date', { ascending: true });
  if (error) throw new Error(`daily_revenue read: ${error.message}`);

  const allDates = (rows || []).map((r) => r.date);
  const ratesByDate = await getRatesForDates(allDates);
  const fallbackRates = await getRates();

  // Group: { dateKey -> { total, byStore: {store -> eur} } }
  const byDate = new Map();
  const storesSeen = new Set();
  for (const r of rows || []) {
    const dateKey = r.date;
    const rates = ratesByDate.get(dateKey) || fallbackRates;
    const eur = toEur(Number(r.total_revenue) || 0, r.currency || 'EUR', rates);
    if (!byDate.has(dateKey)) byDate.set(dateKey, { total: 0, byStore: {} });
    const bucket = byDate.get(dateKey);
    bucket.total += eur;
    bucket.byStore[r.store] = round2((bucket.byStore[r.store] || 0) + eur);
    storesSeen.add(r.store);
  }

  // Iterate the pre-computed day list so the result is always exactly
  // |dayList| points. Missing days fall through to total: 0 and an
  // empty byStore — the chart still renders a continuous baseline.
  const points = dayList.map((key) => {
    const bucket = byDate.get(key);
    return {
      date: key,
      total: bucket ? round2(bucket.total) : 0,
      byStore: bucket ? bucket.byStore : {},
    };
  });

  return { points, stores: [...storesSeen].sort() };
}

async function computeAutomationsSummary() {
  const [list, last24h] = await Promise.all([
    automationsRepo.listAutomations(),
    automationsRepo.getAllRecentLogStats(new Date(Date.now() - 24 * 3600 * 1000).toISOString()),
  ]);
  const active = list.filter((a) => a.status === 'active').length;
  // Per-automation mini-rows on Home need handler (for the icon),
  // name, status, last_run, last_result. Sort by last_run desc so
  // the freshest result lands at the top of the widget; nulls (never
  // run) drop to the bottom so they don't bury active rows.
  const items = list
    .map((a) => ({
      id: a.id,
      handler: a.handler,
      name: a.name,
      status: a.status,
      lastRun: a.last_run,
      lastResult: a.last_result,
    }))
    .sort((a, b) => {
      if (!a.lastRun && !b.lastRun) return 0;
      if (!a.lastRun) return 1;
      if (!b.lastRun) return -1;
      return b.lastRun.localeCompare(a.lastRun);
    });
  const lastRunIso = items.find((i) => i.lastRun)?.lastRun || null;
  return {
    total: list.length,
    active,
    paused: list.length - active,
    lastRun: lastRunIso,
    failures24h: last24h.failed,
    runs24h: last24h.total,
    items,
  };
}

// Recent orders across every store — used by the mini-table on Home.
// Sorted by order_date desc, capped at `limit`. FX-converts subtotals
// to EUR so the table reads uniformly even with mixed currencies.
async function computeRecentOrders(limit = 8) {
  const supabase = requireAdminClient();
  const { data: rows, error } = await supabase
    .from('orders')
    .select('store, order_number, order_date, subtotal_price, currency, financial_status')
    .in('financial_status', VALID_FINANCIAL_STATUSES)
    .order('order_date', { ascending: false })
    .limit(limit);
  if (error) throw new Error(`orders recent: ${error.message}`);
  if (!rows || rows.length === 0) return [];

  const dates = rows.map((r) => (r.order_date || '').slice(0, 10));
  const ratesByDate = await getRatesForDates(dates);
  const fallbackRates = await getRates();
  return rows.map((r) => {
    const dateKey = (r.order_date || '').slice(0, 10);
    const rates = ratesByDate.get(dateKey) || fallbackRates;
    const eur = toEur(Number(r.subtotal_price) || 0, r.currency || 'EUR', rates);
    return {
      store: r.store,
      orderNumber: r.order_number,
      orderDate: r.order_date,
      subtotalEur: round2(eur),
      subtotalLocal: round2(Number(r.subtotal_price) || 0),
      currency: r.currency || 'EUR',
    };
  });
}
