// Finance aggregator reader — Supabase variant.
//
// Drop-in replacement for finance-shopify.js's `fetchStoreFinance`:
// produces the same return shape (revenue / gross / discounts /
// refunds / orders / aov / cogs / grossProfit / margins …) but reads
// from the local Supabase mirror instead of hitting the Shopify
// REST API on every render. Net effect on the Finance tab:
//
//   - First-paint latency drops from "Shopify roundtrip per store" to
//     "one Supabase aggregation per store" — order of magnitude faster.
//   - Data freshness now tracks the sync interval (15 min default,
//     manual via the sync chip), not "live". Acceptable for a finance
//     dashboard that the operator opens a few times a day.
//   - COGs comes from line_items.unit_cost (populated at sync time
//     via the Shopify variants/inventory_items chain), so no separate
//     Shopify hit for variant costs either.
//
// Math:
//   gross_sales        = Σ(line_item.price × qty) for orders PLACED in window
//   discounts          = Σ orders.total_discounts            (orders placed in window)
//   refunds            = Σ refund.subtotal (or cash_amount)  (refunds PROCESSED in window)
//   revenue (net sales) = gross_sales − discounts − refunds
//
// Note the asymmetric period bucketing — same as Shopify Analytics:
//   - revenue/gross/discounts are dated by order.order_date
//   - refunds are dated by refund.created_at
// So a refund issued in April against a March-placed order flows into
// April's "Refunds" figure, not March's. Earlier versions of this
// module bucketed refunds by order_date too, which silently dropped
// 15-of-21 Luna Mae refunds from a 30-day window (they hit dates
// outside the window even though the refunds happened inside it).

import { requireAdminClient } from '../lib/supabase.js';
import { getRatesForDates, getRates, toEur } from '../utils/currency.js';

// Same gate Finance has always used — orders the operator's Shopify
// Analytics counts in its order tally. paid+partially_paid covers
// normal revenue; partially_refunded+refunded are still real orders
// that brought money in (the refund delta is tracked separately so
// the dashboard can show gross-of-refunds and net-of-refunds).
const VALID_FINANCIAL_STATUSES = [
  'paid',
  'partially_paid',
  'partially_refunded',
  'refunded',
];

export async function fetchStoreFinanceFromSupabase({ storeConfig, from, to }) {
  const supabase = requireAdminClient();
  const fromIso = from.toISOString();
  const toIso = to.toISOString();

  // Two parallel reads — orders for revenue math, refunds for the
  // refund total (different period bucketing).
  const [orders, refundRows] = await Promise.all([
    readOrdersWithLineItems({ supabase, store: storeConfig.slug, fromIso, toIso }),
    readRefundsInWindow({ supabase, store: storeConfig.slug, fromIso, toIso }),
  ]);

  if (orders.length === 0) {
    return {
      revenue: 0, grossSales: 0, discounts: 0, refunds: 0, refundPct: null,
      orders: 0, aov: 0, cogs: 0, grossProfit: 0, grossMarginPct: null,
      missingCostLineItems: 0, countedLineItems: 0,
      nativeCurrency: storeConfig.currency || 'EUR',
    };
  }

  // FX: one historical lookup per UNIQUE order date. Per-day
  // conversion (rather than today's spot rate for everything)
  // matches Shopify Analytics's own behaviour and keeps the
  // cross-store EUR totals within rounding pennies.
  const orderDates = orders.map((o) => (o.order_date || '').slice(0, 10));
  const ratesByDate = await getRatesForDates(orderDates);
  const fallbackRates = await getRates();

  let storeCurrency = storeConfig.currency || null;
  let grossLocal = 0,      grossEur = 0;
  let discountsLocal = 0,  discountsEur = 0;
  let cogsLocal = 0,       cogsEur = 0;
  let lineItemsCounted = 0;
  let lineItemsMissingCost = 0;
  let ordersMissingDiscount = 0;

  // === Pass 1: orders-in-window → gross / discounts / COGS ===========
  for (const order of orders) {
    const orderCurrency = order.currency || storeCurrency;
    if (!storeCurrency && order.currency) storeCurrency = order.currency;
    const orderDate = (order.order_date || '').slice(0, 10);
    const orderRates = ratesByDate.get(orderDate) || fallbackRates;

    // Gross sales = Σ(line_item.price × quantity) per Shopify's model.
    let orderGross = 0;
    for (const li of order.line_items || []) {
      const price = Number(li.price);
      const qty = Number(li.quantity) || 0;
      if (Number.isFinite(price)) orderGross += price * qty;
      // COGs: only meaningful when unit_cost is set.
      const cost = li.unit_cost;
      if (cost != null && Number.isFinite(Number(cost))) {
        const localContribution = Number(cost) * qty;
        cogsLocal += localContribution;
        cogsEur += toEur(localContribution, orderCurrency, orderRates);
        lineItemsCounted += 1;
      } else {
        lineItemsMissingCost += 1;
      }
    }
    grossLocal += orderGross;
    grossEur += toEur(orderGross, orderCurrency, orderRates);

    // Discounts: stored directly from Shopify's total_discounts field.
    if (order.total_discounts == null) {
      ordersMissingDiscount += 1;
    } else {
      const disc = Number(order.total_discounts);
      if (Number.isFinite(disc) && disc > 0) {
        discountsLocal += disc;
        discountsEur += toEur(disc, orderCurrency, orderRates);
      }
    }
  }

  // === Pass 2: refunds-in-window → refund total ======================
  // Each refund row carries its own created_at (the date Shopify
  // recorded the refund). FX conversion uses that date so the EUR
  // total matches Shopify's per-day conversion model — refunds across
  // currencies in a multi-store roll-up stay accurate.
  const refundDates = refundRows.map((r) => (r.created_at || '').slice(0, 10));
  const refundRatesByDate = await getRatesForDates(refundDates);

  let refundsLocal = 0;
  let refundsEur = 0;
  let refundsMissingItems = 0;
  for (const r of refundRows) {
    const refundCurrency = r.orders?.currency || storeCurrency || 'EUR';
    const refundDate = (r.created_at || '').slice(0, 10);
    const refundRates = refundRatesByDate.get(refundDate) || fallbackRates;
    // Prefer item-subtotal (matches Shopify Analytics's "Returns"
    // line). Fall back to cash_amount when refund_line_items wasn't
    // returned for this refund — common on the orders.json payload.
    let amount = null;
    if (r.subtotal != null && r.subtotal > 0) {
      amount = Number(r.subtotal);
    } else if (r.cash_amount != null && r.cash_amount > 0) {
      amount = Number(r.cash_amount);
      refundsMissingItems += 1;
    }
    if (amount != null && amount > 0) {
      refundsLocal += amount;
      refundsEur += toEur(amount, refundCurrency, refundRates);
    }
  }

  if (lineItemsMissingCost > 0) {
    console.warn(
      `[finance-supabase] ${storeConfig.slug}: ${lineItemsMissingCost} line item(s) had no unit_cost — counted as 0 in COGs`,
    );
  }
  if (ordersMissingDiscount > 0) {
    console.warn(
      `[finance-supabase] ${storeConfig.slug}: ${ordersMissingDiscount} order(s) missing total_discounts — full re-sync recommended.`,
    );
  }
  console.log(
    `[finance-supabase:trace] ${storeConfig.slug} orders=${orders.length}, refund_rows=${refundRows.length}` +
    (refundsMissingItems ? ` (${refundsMissingItems} refunds used cash_amount fallback — no refund_line_items)` : ''),
  );

  // Revenue = net sales = gross − discounts − refunds. Matches
  // Shopify Analytics's headline number.
  const revenueEur = grossEur - discountsEur - refundsEur;
  const ordersCount = orders.length;
  const aovEur = ordersCount > 0 ? revenueEur / ordersCount : 0;
  // Refund % expressed against gross-of-refunds revenue so the
  // percentage is intuitive ("X% of what came in was sent back").
  const refundBase = grossEur - discountsEur;
  const refundPct = refundBase > 0 ? (refundsEur / refundBase) * 100 : null;
  const grossProfitEur = revenueEur - cogsEur;
  const grossMarginPct = revenueEur > 0 ? (grossProfitEur / revenueEur) * 100 : null;

  console.log(
    `[finance-supabase] ${storeConfig.slug}: orders=${ordersCount}, gross=€${round2(grossEur)}, discounts=€${round2(discountsEur)}, refunds=€${round2(refundsEur)}, revenue(net)=€${round2(revenueEur)}, cogs=€${round2(cogsEur)}`,
  );

  return {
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
    nativeCurrency: storeCurrency || 'EUR',
  };
}

async function readOrdersWithLineItems({ supabase, store, fromIso, toIso }) {
  const PAGE = 500; // smaller page than other readers — line_items embed inflates row size
  const out = [];
  let offset = 0;
  for (;;) {
    const { data, error } = await supabase
      .from('orders')
      .select(
        'shopify_order_id, order_date, currency, subtotal_price, total_discounts, financial_status,' +
        ' line_items ( quantity, price, unit_cost )'
      )
      .eq('store', store)
      .gte('order_date', fromIso)
      .lte('order_date', toIso)
      .in('financial_status', VALID_FINANCIAL_STATUSES)
      .order('order_date', { ascending: true })
      .range(offset, offset + PAGE - 1);
    if (error) throw new Error(`orders read (${store}): ${error.message}`);
    const rows = data || [];
    out.push(...rows);
    if (rows.length < PAGE) break;
    offset += PAGE;
  }
  return out;
}

// Read refunds filtered by refund.created_at in the period window —
// Shopify Analytics's semantics. Embeds the parent order's currency
// (and shopify_order_id for diagnostics) via the FK relationship.
async function readRefundsInWindow({ supabase, store, fromIso, toIso }) {
  const PAGE = 1000;
  const out = [];
  let offset = 0;
  for (;;) {
    const { data, error } = await supabase
      .from('order_refunds')
      .select(
        'shopify_refund_id, created_at, subtotal, total_tax, cash_amount,' +
        ' orders!inner ( currency, shopify_order_id )'
      )
      .eq('store', store)
      .gte('created_at', fromIso)
      .lte('created_at', toIso)
      .order('created_at', { ascending: true })
      .range(offset, offset + PAGE - 1);
    if (error) throw new Error(`order_refunds read (${store}): ${error.message}`);
    const rows = data || [];
    out.push(...rows);
    if (rows.length < PAGE) break;
    offset += PAGE;
  }
  return out;
}

function round2(n) {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}
