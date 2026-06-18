// Finance diagnostic — answers the three questions from the
// "Finance discrepanties Luna Mae" report:
//
//   1. Is total_refunded populated for Luna Mae in the last 30 days?
//   2. Is total_discounts populated (post-v3 migration)?
//   3. Are line_items present for each order (the embed PostgREST
//      relies on)?
//
// Usage:
//   node scripts/diagnose-finance.mjs [store-slug]
//   node scripts/diagnose-finance.mjs luna-mae

import "dotenv/config";
import { requireAdminClient } from "../src/lib/supabase.js";

const STORE = process.argv[2] || "luna-mae";
const DAYS = Number(process.argv[3]) || 30;

const supabase = requireAdminClient();

const since = new Date();
since.setUTCDate(since.getUTCDate() - DAYS);
since.setUTCHours(0, 0, 0, 0);
const sinceIso = since.toISOString();

console.log(`\n=== Finance diagnostic — store=${STORE} window=last ${DAYS} days (${sinceIso}) ===\n`);

// ---- 1. Counts + null-rates per column ----
{
  const PAGE = 1000;
  let all = [];
  let offset = 0;
  for (;;) {
    const { data, error } = await supabase
      .from("orders")
      .select("shopify_order_id, order_date, financial_status, subtotal_price, total_discounts, total_refunded, currency")
      .eq("store", STORE)
      .gte("order_date", sinceIso)
      .range(offset, offset + PAGE - 1);
    if (error) { console.error("orders read failed:", error.message); process.exit(1); }
    all.push(...(data || []));
    if ((data || []).length < PAGE) break;
    offset += PAGE;
  }

  const total = all.length;
  const nullDisc = all.filter((o) => o.total_discounts == null).length;
  const nullRef  = all.filter((o) => o.total_refunded == null).length;
  const hasDisc  = all.filter((o) => Number(o.total_discounts) > 0).length;
  const hasRef   = all.filter((o) => Number(o.total_refunded) > 0).length;
  const sumDisc  = all.reduce((a, o) => a + (Number(o.total_discounts) || 0), 0);
  const sumRef   = all.reduce((a, o) => a + (Number(o.total_refunded)  || 0), 0);
  const sumSub   = all.reduce((a, o) => a + (Number(o.subtotal_price)  || 0), 0);

  const currencies = [...new Set(all.map((o) => o.currency).filter(Boolean))];

  console.log(`Total orders in window:                ${total}`);
  console.log(`Native currencies seen:                ${currencies.join(", ") || "(none)"}`);
  console.log("");
  console.log(`Σ subtotal_price (native):             ${sumSub.toFixed(2)}`);
  console.log(`Σ total_discounts (native):            ${sumDisc.toFixed(2)}  (${hasDisc} > 0, ${nullDisc} null)`);
  console.log(`Σ total_refunded (native):             ${sumRef.toFixed(2)}  (${hasRef} > 0, ${nullRef} null)`);
  console.log("");

  if (nullDisc === total && total > 0) {
    console.log("⚠  total_discounts is NULL on every row → v3 migration column added but not yet populated. Run a full re-sync.");
  } else if (nullDisc > 0) {
    console.log(`⚠  ${nullDisc}/${total} orders have NULL total_discounts → some rows synced before v3. Full re-sync will fix.`);
  }
  if (nullRef === total && total > 0) {
    console.log("⚠  total_refunded is NULL on every row → fields=refunds was added in step 3; older syncs miss it. Run a full re-sync.");
  } else if (nullRef > 0) {
    console.log(`⚠  ${nullRef}/${total} orders have NULL total_refunded → some rows synced before refunds field landed. Full re-sync will fix.`);
  }

  console.log("");
  console.log("Top 10 orders by total_refunded:");
  const refRows = all
    .filter((o) => Number(o.total_refunded) > 0)
    .sort((a, b) => Number(b.total_refunded) - Number(a.total_refunded))
    .slice(0, 10);
  if (refRows.length === 0) console.log("  (none)");
  for (const o of refRows) {
    console.log(`  ${o.shopify_order_id}  fin=${o.financial_status}  total_refunded=${o.total_refunded}  total_discounts=${o.total_discounts ?? "NULL"}  subtotal=${o.subtotal_price}`);
  }

  // Cross-check against Shopify: print the running total so the
  // operator can compare to what Shopify Analytics's "Refunds" line
  // shows for the same window.
  console.log("");
  console.log(`Σ total_refunded across ALL orders in window: ${sumRef.toFixed(2)} ${currencies[0] || ""}`);
  console.log(`(should match Shopify Analytics "Refunds" for ${STORE} last ${DAYS} days)`);

  console.log("");
  console.log("First 5 orders with total_discounts > 0:");
  const dRows = all.filter((o) => Number(o.total_discounts) > 0).slice(0, 5);
  if (dRows.length === 0) console.log("  (none)");
  for (const o of dRows) {
    console.log(`  ${o.shopify_order_id}  fin=${o.financial_status}  total_discounts=${o.total_discounts}  subtotal=${o.subtotal_price}`);
  }
}

// ---- 2. line_items count per order (sample) ----
console.log("");
console.log("Line-item presence (sample of 5 orders + counts):");
{
  const { data, error } = await supabase
    .from("orders")
    .select("shopify_order_id, line_items ( id )")
    .eq("store", STORE)
    .gte("order_date", sinceIso)
    .limit(5);
  if (error) { console.error("line_items embed read failed:", error.message); process.exit(1); }
  for (const o of data || []) {
    const n = Array.isArray(o.line_items) ? o.line_items.length : 0;
    console.log(`  ${o.shopify_order_id}  line_items.count=${n}`);
  }
}

console.log("");
console.log("Done.\n");
