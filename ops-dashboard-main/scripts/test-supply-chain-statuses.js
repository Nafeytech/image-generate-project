// Diagnostic — does NOT modify state. Inspects the local SQLite cache
// and surfaces what Shopify actually puts in shipment_status,
// fulfillment_status, and the raw_json blob, so we can decide whether
// the current 6-status mapping in supply-chain-aggregator.js is using
// the right signals.
//
// Run: node scripts/test-supply-chain-statuses.js [storeSlug]
// Default store: luna-mae (largest cache, most varied data).

import 'dotenv/config';
import { getDb, closeDb } from '../src/modules/sync/db.js';

const STORE = process.argv[2] || 'luna-mae';
const STALE_FULFILLMENT_DAYS = 7;

const db = getDb();

console.log(`\n=== Supply Chain status diagnostic — store: ${STORE} ===\n`);

// ============= 1. counts ===========================================
console.log('--- 1a. orders by fulfillment_status (order-level) ---');
const rowsA = db.prepare(`
  SELECT COALESCE(fulfillment_status, 'null') AS k, COUNT(*) AS n
  FROM orders WHERE store_slug = ?
  GROUP BY k ORDER BY n DESC
`).all(STORE);
let totalOrders = 0;
for (const r of rowsA) {
  totalOrders += r.n;
  console.log(`  ${r.k.padEnd(15)} ${String(r.n).padStart(6)}`);
}
console.log(`  TOTAL           ${String(totalOrders).padStart(6)}`);

console.log('\n--- 1b. fulfillments by shipment_status (carrier-level) ---');
const rowsB = db.prepare(`
  SELECT COALESCE(shipment_status, 'null') AS k, COUNT(*) AS n
  FROM fulfillments WHERE store_slug = ?
  GROUP BY k ORDER BY n DESC
`).all(STORE);
let totalFulfillments = 0;
for (const r of rowsB) {
  totalFulfillments += r.n;
  console.log(`  ${r.k.padEnd(20)} ${String(r.n).padStart(6)}`);
}
console.log(`  TOTAL                ${String(totalFulfillments).padStart(6)}`);

console.log('\n--- 1c. cross-tab: order.fulfillment_status × fulfillment.shipment_status ---');
const rowsC = db.prepare(`
  SELECT
    COALESCE(o.fulfillment_status, 'null') AS o_fs,
    COALESCE(f.shipment_status, 'null')    AS f_ss,
    COUNT(*) AS n
  FROM orders o LEFT JOIN fulfillments f ON f.order_id = o.id
  WHERE o.store_slug = ?
  GROUP BY o_fs, f_ss
  ORDER BY n DESC
`).all(STORE);
for (const r of rowsC) {
  console.log(`  o.fulfillment_status=${r.o_fs.padEnd(12)}  f.shipment_status=${r.f_ss.padEnd(20)}  n=${r.n}`);
}

// ============= 2. orders currently flagged as info_received =========
console.log('\n--- 2. 5 sample orders our aggregator flags as info_received ---');
console.log('(criterion: has tracking, shipment_status null/confirmed, fulfillment update ≤7d)\n');

const cutoff = Date.now() - STALE_FULFILLMENT_DAYS * 86400000;
const rowsD = db.prepare(`
  SELECT
    o.id, o.order_number, o.created_at, o.fulfillment_status AS o_fs, o.raw_json,
    f.id AS f_id,
    f.shipment_status AS f_ss,
    f.tracking_number, f.tracking_company, f.tracking_url,
    f.created_at AS f_created, f.updated_at AS f_updated
  FROM orders o
  LEFT JOIN fulfillments f ON f.order_id = o.id
  WHERE o.store_slug = ?
    AND f.tracking_number IS NOT NULL
    AND (f.shipment_status IS NULL OR f.shipment_status = 'confirmed')
    AND COALESCE(f.updated_at, f.created_at) IS NOT NULL
  ORDER BY o.created_at DESC
  LIMIT 200
`).all(STORE);

// Filter to recently-updated fulfillments (the daysSinceLastFulfillmentUpdate ≤ 7 part)
const recent = rowsD.filter((r) => {
  const t = new Date(r.f_updated || r.f_created).getTime();
  return Number.isFinite(t) && t >= cutoff;
});
console.log(`  candidates with recent (≤7d) fulfillment update: ${recent.length}\n`);

const samples = recent.slice(0, 5);
for (const r of samples) {
  const raw = r.raw_json ? JSON.parse(r.raw_json) : {};
  console.log(`  ── Order ${r.order_number} (id ${r.id}) ──`);
  console.log(`     created_at:          ${r.created_at}`);
  console.log(`     order.fulfillment_status:    ${r.o_fs}`);
  console.log(`     order.display_fulfillment_status: ${raw.display_fulfillment_status ?? '(not in raw)'}`);
  console.log(`     order.financial_status:      ${raw.financial_status ?? '-'}`);
  console.log(`     order.tags:                  ${raw.tags ?? '(empty)'}`);
  console.log(`     fulfillment.id:              ${r.f_id}`);
  console.log(`     fulfillment.shipment_status: ${r.f_ss ?? 'null'}`);
  console.log(`     fulfillment.tracking_company:${r.tracking_company}`);
  console.log(`     fulfillment.tracking_number: ${r.tracking_number}`);
  console.log(`     fulfillment.tracking_url:    ${r.tracking_url || '-'}`);
  console.log(`     fulfillment.created_at:      ${r.f_created}`);
  console.log(`     fulfillment.updated_at:      ${r.f_updated}`);

  // Inspect what Shopify actually returned in the fulfillment payload
  const fulfillments = Array.isArray(raw.fulfillments) ? raw.fulfillments : [];
  const targetF = fulfillments.find((f) => f.id === r.f_id) || fulfillments[0];
  if (targetF) {
    const interesting = ['status', 'shipment_status', 'tracking_company', 'tracking_number',
      'tracking_url', 'tracking_urls', 'created_at', 'updated_at',
      'delivered_at', 'in_transit_at', 'estimated_delivery_at', 'service'];
    console.log(`     raw_json.fulfillments[*]:`);
    for (const k of interesting) {
      if (k in targetF) console.log(`        ${k.padEnd(22)} = ${JSON.stringify(targetF[k])}`);
    }
    // Show all keys we haven't enumerated, in case Shopify includes
    // something useful we're missing.
    const extra = Object.keys(targetF).filter((k) => !interesting.includes(k));
    if (extra.length) console.log(`        (other keys: ${extra.join(', ')})`);
  } else {
    console.log(`     raw_json has no matching fulfillment node`);
  }
  console.log();
}

// ============= 3. dump the entire raw_json of one sample ===========
if (samples.length > 0) {
  console.log('--- 3. full raw_json of the FIRST info_received sample (order ' + samples[0].order_number + ') ---');
  console.log('(top-level keys + first 500 chars of each nested array/object)\n');
  const raw = JSON.parse(samples[0].raw_json || '{}');
  for (const [k, v] of Object.entries(raw)) {
    let preview;
    if (v == null) preview = String(v);
    else if (typeof v === 'string') preview = JSON.stringify(v).slice(0, 100);
    else if (typeof v === 'number' || typeof v === 'boolean') preview = String(v);
    else preview = JSON.stringify(v).slice(0, 200) + (JSON.stringify(v).length > 200 ? '…' : '');
    console.log(`  ${k.padEnd(36)} ${preview}`);
  }
}

// ============= 4. parcelwill / metafield evidence =================
console.log('\n--- 4. ParcelWill / metafield signals in raw_json ---');
const sampleRaw = db.prepare(`
  SELECT raw_json FROM orders WHERE store_slug = ? AND raw_json IS NOT NULL LIMIT 50
`).all(STORE);
let metafieldsCount = 0;
let parcelwillHints = 0;
const allKeys = new Set();
for (const row of sampleRaw) {
  if (!row.raw_json) continue;
  if (row.raw_json.includes('"metafields"')) metafieldsCount++;
  if (/parcelwill|parcel_will|17track|aftership|parcel_perform/i.test(row.raw_json)) parcelwillHints++;
  // Collect all keys at top level
  try {
    const obj = JSON.parse(row.raw_json);
    for (const k of Object.keys(obj)) allKeys.add(k);
  } catch {}
}
console.log(`  raw_json with "metafields" key: ${metafieldsCount} / ${sampleRaw.length}`);
console.log(`  raw_json mentioning parcelwill/17track/aftership: ${parcelwillHints} / ${sampleRaw.length}`);
console.log(`  union of top-level keys across 50 orders:`);
console.log(`    ${[...allKeys].sort().join(', ')}`);

// ============= 5. delivered_at presence ============================
console.log('\n--- 5. delivered_at / in_transit_at presence in raw_json fulfillments ---');
const allF = db.prepare(`
  SELECT raw_json FROM orders WHERE store_slug = ? AND raw_json LIKE '%fulfillments%' LIMIT 200
`).all(STORE);
let withDeliveredAt = 0;
let withInTransitAt = 0;
let withEstimatedDelivery = 0;
let totalSeen = 0;
for (const row of allF) {
  try {
    const obj = JSON.parse(row.raw_json);
    for (const f of obj.fulfillments || []) {
      totalSeen++;
      if (f.delivered_at) withDeliveredAt++;
      if (f.in_transit_at) withInTransitAt++;
      if (f.estimated_delivery_at) withEstimatedDelivery++;
    }
  } catch {}
}
console.log(`  fulfillments examined: ${totalSeen}`);
console.log(`  with delivered_at: ${withDeliveredAt} (${pct(withDeliveredAt, totalSeen)})`);
console.log(`  with in_transit_at: ${withInTransitAt} (${pct(withInTransitAt, totalSeen)})`);
console.log(`  with estimated_delivery_at: ${withEstimatedDelivery} (${pct(withEstimatedDelivery, totalSeen)})`);

function pct(n, d) { return d > 0 ? ((n / d) * 100).toFixed(1) + '%' : '–'; }

closeDb();
console.log('\n=== End of diagnostic ===\n');
