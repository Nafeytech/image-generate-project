// Refunds diagnostic — lists every refund row for one store, dated by
// refund.created_at (Shopify Analytics's "Refunds" period bucket), and
// overlays the dashboard's 30-day window so we can see edge cases:
//
//   - Refunds JUST OUTSIDE our window that Shopify counts (timezone /
//     boundary mismatch)
//   - Currency mix per refund (the embedded order's currency)
//
// Usage:
//   node scripts/diagnose-refunds.mjs              # luna-mae, last 30d
//   node scripts/diagnose-refunds.mjs luna-mae 30
//   node scripts/diagnose-refunds.mjs monta-living 60

import "dotenv/config";
import { requireAdminClient } from "../src/lib/supabase.js";

const STORE = process.argv[2] || "luna-mae";
const DAYS = Number(process.argv[3]) || 30;

const supabase = requireAdminClient();

// Window: same logic the dashboard's "Last N days" filter uses.
// resolvePeriod() in src/utils/finance-periods.js rounds to UTC
// midnight, so we mirror that here for an exact apples-to-apples
// comparison against Finance's reported window.
const to = new Date();
const from = new Date();
from.setUTCDate(from.getUTCDate() - DAYS);
from.setUTCHours(0, 0, 0, 0);

console.log(`\n=== Refunds diagnostic — store=${STORE} window=last ${DAYS} days ===`);
console.log(`Window (UTC): ${from.toISOString()} → ${to.toISOString()}\n`);

// Pull every refund for this store regardless of date, so we can
// classify each as in-window / outside / edge.
const { data: refunds, error } = await supabase
  .from("order_refunds")
  .select(
    "shopify_refund_id, created_at, subtotal, total_tax, cash_amount, " +
    "orders!inner ( shopify_order_id, currency, order_date )"
  )
  .eq("store", STORE)
  .order("created_at", { ascending: false });
if (error) {
  console.error(`order_refunds read failed: ${error.message}`);
  process.exit(1);
}

if ((refunds || []).length === 0) {
  console.log("No refund rows in Supabase for this store. Run a full re-sync first.");
  process.exit(0);
}

const fromMs = from.getTime();
const toMs = to.getTime();

// ─── Aggregate hypothesis check ────────────────────────────────────
// Mirrors the user's SQL one-liner. Shows whether subtotal+tax (= the
// gross money refunded including GST) matches the AUD ~1200 target
// they computed from Shopify's €723.86 (@ ~0.60 AUD→EUR rate).
const inWindowRefunds = (refunds || []).filter((r) => {
  const ms = new Date(r.created_at).getTime();
  return ms >= fromMs && ms <= toMs;
});

let sumSubtotal = 0;
let sumTax = 0;
let sumCash = 0;
let countSubtotal = 0;          // refunds with subtotal > 0
let countCashOnly = 0;          // refunds where finance falls back to cash_amount
let sumByFinanceLogic = 0;      // what finance-supabase actually sums today
let sumByFinanceLogicWithTax = 0; // proposed alt: subtotal+tax (with cash fallback)

for (const r of inWindowRefunds) {
  const sub = Number(r.subtotal) || 0;
  const tax = Number(r.total_tax) || 0;
  const cash = Number(r.cash_amount) || 0;
  sumSubtotal += sub;
  sumTax += tax;
  sumCash += cash;

  // What the live finance code does right now:
  if (r.subtotal != null && r.subtotal > 0) {
    sumByFinanceLogic += sub;
    countSubtotal += 1;
  } else if (r.cash_amount != null && r.cash_amount > 0) {
    sumByFinanceLogic += cash;
    countCashOnly += 1;
  }
  // What the proposed fix (subtotal+tax) would compute:
  if (r.subtotal != null && r.subtotal > 0) {
    sumByFinanceLogicWithTax += sub + tax;
  } else if (r.cash_amount != null && r.cash_amount > 0) {
    sumByFinanceLogicWithTax += cash;
  }
}

console.log("─── Aggregate sums for IN-WINDOW refunds ───────────────────────");
console.log(`Refunds in window:           ${inWindowRefunds.length}`);
console.log(`  using subtotal path:         ${countSubtotal}`);
console.log(`  using cash_amount fallback:  ${countCashOnly}`);
console.log("");
console.log(`Σ subtotal:                  ${sumSubtotal.toFixed(2)}`);
console.log(`Σ total_tax:                 ${sumTax.toFixed(2)}`);
console.log(`Σ cash_amount:               ${sumCash.toFixed(2)}`);
console.log(`Σ subtotal + total_tax:      ${(sumSubtotal + sumTax).toFixed(2)}`);
console.log("");
console.log(`Σ as finance computes today (subtotal OR cash):       ${sumByFinanceLogic.toFixed(2)}`);
console.log(`Σ proposed fix (subtotal+tax OR cash):                ${sumByFinanceLogicWithTax.toFixed(2)}`);
console.log("");
console.log("Target from Shopify Analytics: ~AUD 1200 (≈ €723.86 @ 0.60)");
console.log("");

const inWindow = [];
const beforeWindow = [];
const afterWindow = [];

for (const r of refunds) {
  const ms = new Date(r.created_at).getTime();
  if (ms >= fromMs && ms <= toMs) inWindow.push(r);
  else if (ms < fromMs) beforeWindow.push(r);
  else afterWindow.push(r);
}

function amountOf(r) {
  if (r.subtotal != null && Number(r.subtotal) > 0) return Number(r.subtotal);
  if (r.cash_amount != null && Number(r.cash_amount) > 0) return Number(r.cash_amount);
  return 0;
}

function sumBy(rows, currency) {
  return rows
    .filter((r) => (r.orders?.currency || "?") === currency)
    .reduce((a, r) => a + amountOf(r), 0);
}

function uniqueCurrencies(rows) {
  return [...new Set(rows.map((r) => r.orders?.currency || "?"))];
}

const allCurrencies = [...new Set(refunds.map((r) => r.orders?.currency || "?"))];

console.log(`Total refunds for ${STORE}: ${refunds.length}`);
console.log(`Currencies seen: ${allCurrencies.join(", ")}\n`);

console.log("─── Bucketed by window ────────────────────────────────────────");
console.log(`IN WINDOW:      ${inWindow.length} refund(s)`);
for (const cur of uniqueCurrencies(inWindow)) {
  console.log(`  Σ ${cur}: ${sumBy(inWindow, cur).toFixed(2)}`);
}
console.log(`BEFORE WINDOW:  ${beforeWindow.length} refund(s)`);
for (const cur of uniqueCurrencies(beforeWindow)) {
  console.log(`  Σ ${cur}: ${sumBy(beforeWindow, cur).toFixed(2)}`);
}
console.log(`AFTER WINDOW:   ${afterWindow.length} refund(s)`);
for (const cur of uniqueCurrencies(afterWindow)) {
  console.log(`  Σ ${cur}: ${sumBy(afterWindow, cur).toFixed(2)}`);
}
console.log("");

// Edge highlight: refunds within 48h either side of the window
// boundary. If Shopify's window starts in store-local timezone (e.g.
// Australia 00:00 = UTC 14:00 day-before), refunds in the 8-14h gap
// could explain part of the mismatch.
const EDGE_MS = 48 * 60 * 60 * 1000;
const lowEdge = refunds.filter((r) => {
  const ms = new Date(r.created_at).getTime();
  return Math.abs(ms - fromMs) <= EDGE_MS;
});

if (lowEdge.length > 0) {
  console.log(`─── EDGE CASES — within 48h of window START (${from.toISOString()}) ───`);
  for (const r of lowEdge.sort((a, b) => new Date(a.created_at) - new Date(b.created_at))) {
    const inside = new Date(r.created_at).getTime() >= fromMs;
    const cur = r.orders?.currency || "?";
    const amt = amountOf(r).toFixed(2);
    console.log(`  ${inside ? "IN " : "OUT"}  ${r.created_at}  ${cur} ${amt}  order=${r.orders?.shopify_order_id} order_date=${r.orders?.order_date?.slice(0, 10)}`);
  }
  console.log("");
}

console.log("─── ALL refunds (newest first) ────────────────────────────────");
for (const r of refunds) {
  const ms = new Date(r.created_at).getTime();
  const bucket = ms < fromMs ? "BEFORE" : ms > toMs ? "AFTER " : "IN    ";
  const cur = r.orders?.currency || "?";
  const amt = amountOf(r).toFixed(2);
  const src = r.subtotal != null && Number(r.subtotal) > 0 ? "sub" : "cash";
  console.log(`  ${bucket} ${r.created_at}  ${cur} ${amt} (${src})  order=${r.orders?.shopify_order_id}`);
}
console.log("");
