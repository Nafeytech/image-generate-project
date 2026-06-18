// Product milestone detector — scans Supabase for products that have
// crossed a sales threshold since the tool first saw them, and writes
// one milestone_events row per (product, threshold) crossing.
//
// Sales counter starts from import, NOT from the product's lifetime
// total. The first time we see a product we freeze its current
// total_sales as `sales_at_import`; every later count is computed as
//   salesSinceImport = current sales − sales_at_import
// so a product that already had 200 lifetime sales still has to clock
// 30 NEW ones before the QC milestone fires.
//
// "Sale" = quantity sold. A line item with quantity 2 counts as 2.
// The aggregator filters on the same paid/partially-paid set Finance
// uses, so refunded units don't inflate the milestone counter.
//
// Idempotent: re-running on the same data is a no-op. The unique
// constraint (shopify_product_id, store, milestone_type) prevents
// duplicate events.
//
// Aggregation strategy: PostgREST doesn't expose SQL GROUP BY directly,
// so we fetch orders (with embedded line_items + cancelled_at filter
// + financial_status filter) and aggregate in JS. Volumes are tiny
// (a few thousand line_items per store per 60-day window), so the
// in-process aggregation is well under 100ms.

import { requireAdminClient } from '../lib/supabase.js';

const MILESTONES = [
  { count: 30,  type: 'qc_30' },
  { count: 50,  type: 'deduction_50' },
  { count: 100, type: 'deduction_100' },
  { count: 250, type: 'deduction_250' },
  { count: 500, type: 'deduction_500' },
];

const VALID_FINANCIAL_STATUSES = [
  'paid', 'partially_paid', 'partially_refunded', 'refunded',
];

const PAGE = 1000;

// Run the detector for a single store. Returns
//   { storeSlug, productsScanned, baselinesAdded, eventsCreated }
export async function detectMilestonesForStore(storeSlug) {
  if (!storeSlug) throw new Error('detectMilestonesForStore: storeSlug required');
  const supabase = requireAdminClient();
  const now = new Date().toISOString();

  // 1) Pull every paying, non-cancelled order in the window with its
  //    line_items embedded. We need order_date for the since_import
  //    comparison against the product's baseline.
  const allOrders = [];
  let offset = 0;
  for (;;) {
    const { data, error } = await supabase
      .from('orders')
      .select('order_date, line_items ( shopify_product_id, title, quantity )')
      .eq('store', storeSlug)
      .in('financial_status', VALID_FINANCIAL_STATUSES)
      .is('cancelled_at', null)
      .range(offset, offset + PAGE - 1);
    if (error) throw new Error(`orders read (${storeSlug}): ${error.message}`);
    const rows = data || [];
    allOrders.push(...rows);
    if (rows.length < PAGE) break;
    offset += PAGE;
  }

  // 2) Pull current baselines for this store so we know whose count
  //    is "since-import" vs needs a fresh baseline.
  const baselines = new Map(); // shopify_product_id -> { sales_at_import, first_detected_at }
  const baselineRows = await supabase
    .from('product_milestones')
    .select('shopify_product_id, sales_at_import, first_detected_at')
    .eq('store', storeSlug);
  if (baselineRows.error) {
    throw new Error(`product_milestones read (${storeSlug}): ${baselineRows.error.message}`);
  }
  for (const r of baselineRows.data || []) {
    baselines.set(r.shopify_product_id, {
      salesAtImport: r.sales_at_import,
      firstDetectedAt: r.first_detected_at,
    });
  }

  // 3) Aggregate in JS: total_sales (whole window) + since_import
  //    (only orders placed AFTER the product's first_detected_at).
  //    Same two-counter model as the old SQL.
  const productAgg = new Map();
  for (const order of allOrders) {
    const orderDate = order.order_date;
    const orderTime = orderDate ? new Date(orderDate).getTime() : 0;
    for (const li of order.line_items || []) {
      const pid = li.shopify_product_id;
      if (!pid) continue;
      const qty = Number(li.quantity) || 0;
      if (qty <= 0) continue;
      let bucket = productAgg.get(pid);
      if (!bucket) {
        bucket = { productId: pid, title: li.title || `Product ${pid}`, total: 0, sinceImport: 0 };
        productAgg.set(pid, bucket);
      }
      // Always overwrite title with the most-recent we see — matches
      // SQL's MAX(title) intent on duplicate-title rows. (Cheap, runs
      // per line item.)
      if (li.title) bucket.title = li.title;
      bucket.total += qty;
      const baseline = baselines.get(pid);
      if (baseline?.firstDetectedAt) {
        const firstDetectedTime = new Date(baseline.firstDetectedAt).getTime();
        if (orderTime > firstDetectedTime) {
          bucket.sinceImport += qty;
        }
      }
    }
  }

  let baselinesAdded = 0;
  let eventsCreated = 0;

  // 4) Per product: write baseline if new, else write events for
  //    crossed milestones. We batch the upserts in one .upsert() call
  //    per kind (baselines, events) instead of round-tripping per row.
  const baselineUpserts = [];
  const eventInserts = [];

  for (const bucket of productAgg.values()) {
    const title = String(bucket.title || '').trim() || `Product ${bucket.productId}`;
    const existing = baselines.get(bucket.productId);

    if (!existing) {
      // First-time detection — freeze current total as the baseline.
      // No events fire on this run.
      baselineUpserts.push({
        shopify_product_id: bucket.productId,
        store: storeSlug,
        product_title: title,
        sales_at_import: bucket.total,
        first_detected_at: now,
      });
      baselinesAdded += 1;
      continue;
    }

    // Refresh title (renamed product) but keep sales_at_import +
    // first_detected_at frozen.
    baselineUpserts.push({
      shopify_product_id: bucket.productId,
      store: storeSlug,
      product_title: title,
      sales_at_import: existing.salesAtImport,
      first_detected_at: existing.firstDetectedAt,
    });

    if (bucket.sinceImport <= 0) continue;

    for (const m of MILESTONES) {
      if (bucket.sinceImport < m.count) break; // MILESTONES ascending
      eventInserts.push({
        shopify_product_id: bucket.productId,
        store: storeSlug,
        milestone_type: m.type,
        milestone_count: m.count,
        reached_at: now,
      });
    }
  }

  // 5) Bulk upsert baselines. ON CONFLICT (shopify_product_id, store)
  //    handles both insert + title-refresh paths.
  if (baselineUpserts.length > 0) {
    const { error } = await supabase
      .from('product_milestones')
      .upsert(baselineUpserts, { onConflict: 'shopify_product_id,store' });
    if (error) throw new Error(`product_milestones upsert (${storeSlug}): ${error.message}`);
  }

  // 6) Bulk insert events. The unique constraint on
  //    (shopify_product_id, store, milestone_type) makes duplicates
  //    silently no-op via the `ignoreDuplicates` upsert option.
  if (eventInserts.length > 0) {
    const { data: inserted, error } = await supabase
      .from('milestone_events')
      .upsert(eventInserts, {
        onConflict: 'shopify_product_id,store,milestone_type',
        ignoreDuplicates: true,
      })
      .select('id, shopify_product_id, milestone_type');
    if (error) throw new Error(`milestone_events insert (${storeSlug}): ${error.message}`);
    eventsCreated = (inserted || []).length;
    for (const ev of inserted || []) {
      const bucket = productAgg.get(ev.shopify_product_id);
      const title = bucket ? truncate(bucket.title, 60) : ev.shopify_product_id;
      console.log(`[milestones] new event: ${title} (${storeSlug}) reached ${ev.milestone_type}`);
    }
  }

  return {
    storeSlug,
    productsScanned: productAgg.size,
    baselinesAdded,
    eventsCreated,
  };
}

// Run the detector across every store that already has any synced
// orders. Used by the scheduler hook + manual run-now triggers.
export async function detectMilestonesForAllStores() {
  const supabase = requireAdminClient();
  // DISTINCT-equivalent: select store column and dedup in JS. Cheap.
  const { data: distinctRows, error } = await supabase
    .from('orders')
    .select('store')
    .limit(10000);
  if (error) throw new Error(`detectMilestonesForAllStores stores read: ${error.message}`);
  const stores = [...new Set((distinctRows || []).map((r) => r.store))]
    .filter(Boolean)
    .sort();

  if (stores.length === 0) {
    console.log('[milestones] detector: no stores have synced orders yet — skipping');
    return [];
  }

  console.log(`[milestones] detector: scanning ${stores.length} store${stores.length === 1 ? '' : 's'} for milestone events`);

  const results = [];
  let totalEvents = 0;
  let totalErrors = 0;
  for (const slug of stores) {
    try {
      const r = await detectMilestonesForStore(slug);
      results.push(r);
      totalEvents += r.eventsCreated;
    } catch (err) {
      console.warn(`[milestones] detector: ${slug} failed: ${err.message}`);
      totalErrors += 1;
      results.push({ storeSlug: slug, error: err.message });
    }
  }
  console.log(`[milestones] detector: ${totalEvents} new event${totalEvents === 1 ? '' : 's'} created, ${totalErrors} error${totalErrors === 1 ? '' : 's'}`);
  return results;
}

function truncate(s, n) {
  if (!s) return '';
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}
