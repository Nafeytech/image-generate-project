// One-off diagnostic re-sync with an explicit (non-default) history
// window. Goal: prove or disprove the "missing refunds attached to
// orders older than 60 days" hypothesis.
//
// Shopify's REST orders endpoint pages by created_at. With the
// 60-day default we only pull orders placed in the last 60 days, and
// their embedded refunds[] array — even if those refunds are recent.
// A refund issued in May on an order placed in February (~90 days
// ago) is invisible to us because the order itself never enters our
// dataset.
//
// This script bumps historyDays to 120 just for the target store,
// triggers a bulk sync, and reports how many new refund rows landed
// in the 30-day refund window after the wider pull. If the number
// goes UP, the hypothesis is confirmed and we need to either widen
// the standing window or call /orders/{id}/refunds.json separately.
//
// Usage:
//   node scripts/resync-extended-window.mjs              # luna-mae, 120d
//   node scripts/resync-extended-window.mjs luna-mae 120
//   node scripts/resync-extended-window.mjs luna-mae 180
//
// Note: this DOES write to Supabase. Existing rows are upserted on
// (store, shopify_order_id) so older orders fold in cleanly; the
// 30-day refund window comparison stays sane.

import "dotenv/config";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { bulkSync } from "../src/modules/sync/shopify-sync.js";
import { requireAdminClient } from "../src/lib/supabase.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STORES_DIR = path.join(__dirname, "..", "src", "stores");

const STORE = process.argv[2] || "luna-mae";
const HISTORY_DAYS = Number(process.argv[3]) || 120;

if (!Number.isFinite(HISTORY_DAYS) || HISTORY_DAYS < 1) {
  console.error("history days must be a positive integer");
  process.exit(1);
}

// Load the store config (same loader pattern the server uses).
let storeConfig;
try {
  const cfg = JSON.parse(
    await readFile(path.join(STORES_DIR, STORE, "config.json"), "utf8"),
  );
  storeConfig = cfg;
} catch (err) {
  console.error(`Could not load store config for "${STORE}": ${err.message}`);
  process.exit(1);
}

const supabase = requireAdminClient();

// Snapshot the refund counts BEFORE the extended sync so we can do
// an apples-to-apples comparison after.
const since30dIso = (() => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - 30);
  d.setUTCHours(0, 0, 0, 0);
  return d.toISOString();
})();

async function countRefundsIn30dWindow() {
  const { data, error } = await supabase
    .from("order_refunds")
    .select("shopify_refund_id, subtotal, cash_amount", { count: "exact" })
    .eq("store", STORE)
    .gte("created_at", since30dIso);
  if (error) throw new Error(`order_refunds count: ${error.message}`);
  const rows = data || [];
  const total = rows.reduce((a, r) => {
    const sub = Number(r.subtotal) || 0;
    const cash = Number(r.cash_amount) || 0;
    return a + (sub > 0 ? sub : cash);
  }, 0);
  return { count: rows.length, sumAmount: total };
}

console.log(`\n=== Extended-window re-sync ===`);
console.log(`store=${STORE}  historyDays=${HISTORY_DAYS}  (default is 60)`);
console.log(`30-day refund window starts at: ${since30dIso}\n`);

const before = await countRefundsIn30dWindow();
console.log(`BEFORE re-sync:`);
console.log(`  refunds in 30d window: ${before.count}`);
console.log(`  Σ amount (native currency): ${before.sumAmount.toFixed(2)}\n`);

console.log(`Running bulk sync with ${HISTORY_DAYS}-day window…`);
const tStart = Date.now();
let result;
try {
  result = await bulkSync(storeConfig, { historyDays: HISTORY_DAYS });
} catch (err) {
  console.error(`Sync failed: ${err.message}`);
  process.exit(1);
}
const elapsedSec = ((Date.now() - tStart) / 1000).toFixed(1);
console.log(`Sync complete in ${elapsedSec}s`);
console.log(`  total orders in store after sync: ${result?.totalOrdersInStore ?? "?"}`);
console.log(`  orders seen this run: ${result?.ordersSeen ?? "?"}\n`);

const after = await countRefundsIn30dWindow();
console.log(`AFTER re-sync:`);
console.log(`  refunds in 30d window: ${after.count}`);
console.log(`  Σ amount (native currency): ${after.sumAmount.toFixed(2)}\n`);

const deltaCount = after.count - before.count;
const deltaSum = after.sumAmount - before.sumAmount;
console.log(`─── DELTA ────────────────────────────────────────────`);
console.log(`  refunds in window: ${deltaCount >= 0 ? "+" : ""}${deltaCount}`);
console.log(`  Σ amount:          ${deltaSum >= 0 ? "+" : ""}${deltaSum.toFixed(2)}\n`);

console.log("Interpretation:");
if (deltaCount > 0) {
  console.log(`  → Hypothesis CONFIRMED: ${deltaCount} extra refund(s) surfaced from`);
  console.log(`    orders placed >60 days ago but refunded inside the 30-day window.`);
  console.log(`    Next step: decide whether to bump the default historyDays or to`);
  console.log(`    fetch refunds via /orders/{id}/refunds.json on a per-order basis.`);
} else {
  console.log(`  → Hypothesis NOT CONFIRMED: the wider window pulled the same refund set.`);
  console.log(`    The missing AUD ~294 lives elsewhere — likely order.order_adjustments[]`);
  console.log(`    (shipping refunds / fee adjustments) which we currently don't extract.`);
  console.log(`    Re-run scripts/diagnose-refunds.mjs for the full per-refund list.`);
}
