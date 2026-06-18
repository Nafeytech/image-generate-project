// SQLite-backed cache of Shopify orders + fulfillments + line items.
// Sits next to data/run-history.json (the existing local-only state file)
// and is gitignored — every operator builds their own copy via bulk sync.
//
// Why better-sqlite3:
//   - Synchronous API → no Promise overhead in tight upsert loops; bulk
//     sync writes ~15k rows fast enough that we don't need worker threads.
//   - Ships prebuilt binaries for darwin-arm64 / linux-x64 so the
//     pre-commit hook never fails on a fresh clone.
//
// Schema is created on first open (CREATE TABLE IF NOT EXISTS). No
// versioning yet — when we evolve the schema we'll add a migrations
// list here. For now the file is reproducible from Shopify, so the
// "drop and re-bulk-sync" recovery path is acceptable.

import Database from 'better-sqlite3';
import path from 'node:path';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..', '..');
export const DB_PATH = path.join(ROOT, 'data', 'shopify-cache.db');

let _db = null;

export function getDb() {
  if (_db) return _db;
  mkdirSync(path.dirname(DB_PATH), { recursive: true });
  const db = new Database(DB_PATH);
  // FK constraints aren't enforced unless we ask for them; WAL gives
  // better concurrent-read behaviour while a bulk sync writes.
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  initSchema(db);
  _db = db;
  return db;
}

export function closeDb() {
  if (_db) {
    _db.close();
    _db = null;
  }
}

function initSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY,
      store_slug TEXT NOT NULL,
      order_number TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      financial_status TEXT,
      fulfillment_status TEXT,
      subtotal_price REAL,
      total_price REAL,
      total_tax REAL,
      total_shipping REAL,
      currency TEXT,
      customer_country TEXT,
      raw_json TEXT,
      synced_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_orders_store_created ON orders(store_slug, created_at);
    CREATE INDEX IF NOT EXISTS idx_orders_updated ON orders(updated_at);
    CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(store_slug, financial_status);
    CREATE INDEX IF NOT EXISTS idx_orders_number ON orders(order_number);

    CREATE TABLE IF NOT EXISTS fulfillments (
      id INTEGER PRIMARY KEY,
      order_id INTEGER NOT NULL,
      store_slug TEXT NOT NULL,
      tracking_number TEXT,
      tracking_company TEXT,
      tracking_url TEXT,
      shipment_status TEXT,
      created_at TEXT,
      updated_at TEXT,
      FOREIGN KEY(order_id) REFERENCES orders(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_fulfillments_order ON fulfillments(order_id);
    CREATE INDEX IF NOT EXISTS idx_fulfillments_status ON fulfillments(shipment_status);

    CREATE TABLE IF NOT EXISTS line_items (
      id INTEGER PRIMARY KEY,
      order_id INTEGER NOT NULL,
      variant_id INTEGER,
      product_id INTEGER,
      title TEXT,
      quantity INTEGER,
      price REAL,
      total_discount REAL,
      unit_cost REAL,
      FOREIGN KEY(order_id) REFERENCES orders(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_line_items_order ON line_items(order_id);

    CREATE TABLE IF NOT EXISTS sync_state (
      store_slug TEXT PRIMARY KEY,
      last_full_sync TEXT,
      last_incremental_sync TEXT,
      total_orders_synced INTEGER,
      sync_status TEXT,
      last_error TEXT
    );

    CREATE TABLE IF NOT EXISTS parcelpanel_cache (
      store_slug TEXT NOT NULL,
      order_number TEXT NOT NULL,
      pp_status TEXT,                  -- raw uppercase, e.g. "DELIVERED"
      mapped_status TEXT,              -- our 6: pending/info_received/in_transit/outreach/no_status/delivered
      status_label TEXT,
      tracking_number TEXT,
      carrier_name TEXT,
      delivery_date TEXT,
      fulfillment_date TEXT,
      last_event_at TEXT,
      raw_json TEXT,
      fetched_at TEXT NOT NULL,
      PRIMARY KEY (store_slug, order_number)
    );
    CREATE INDEX IF NOT EXISTS idx_pp_cache_fetched ON parcelpanel_cache(fetched_at);
    CREATE INDEX IF NOT EXISTS idx_pp_cache_store ON parcelpanel_cache(store_slug, mapped_status);

    -- Product milestones: per-product baseline so the milestone counter
    -- starts from the moment the tool first sees the product, not from
    -- its lifetime sales count. sales_at_import freezes the historic
    -- total; everything in milestone_events is computed against that.
    CREATE TABLE IF NOT EXISTS product_milestones (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id INTEGER NOT NULL,
      store_slug TEXT NOT NULL,
      product_title TEXT NOT NULL,
      sales_at_import INTEGER NOT NULL,
      first_detected_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(product_id, store_slug)
    );
    CREATE INDEX IF NOT EXISTS idx_pm_store ON product_milestones(store_slug);

    -- Milestone events: one row per (product, milestone_type) the
    -- moment salesSinceImport crosses the threshold. notified_at stays
    -- NULL until the weekly digest sends it; marked_done_at stays NULL
    -- until the operator clicks "Mark done" in the dashboard.
    CREATE TABLE IF NOT EXISTS milestone_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id INTEGER NOT NULL,
      store_slug TEXT NOT NULL,
      milestone_type TEXT NOT NULL,        -- 'qc_30' | 'deduction_50' | 'deduction_100' | 'deduction_250' | 'deduction_500'
      milestone_count INTEGER NOT NULL,    -- 30 | 50 | 100 | 250 | 500
      reached_at TEXT NOT NULL,
      notified_at TEXT,
      marked_done_at TEXT,
      marked_done_by TEXT,
      notes TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_me_unotified ON milestone_events(notified_at) WHERE notified_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_me_undone ON milestone_events(marked_done_at) WHERE marked_done_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_me_product ON milestone_events(product_id, store_slug);
    -- Idempotency: detector runs many times per day; UNIQUE prevents
    -- duplicate events when the same threshold is crossed by the same
    -- product on a re-scan.
    CREATE UNIQUE INDEX IF NOT EXISTS idx_me_uniq
      ON milestone_events(product_id, store_slug, milestone_type);
  `);
}

// Prepared statements are cached on the db object (better-sqlite3
// `.prepare` returns a fresh statement, so we wrap with a tiny memo).
const preparedCache = new WeakMap();
function prep(db, sql) {
  let map = preparedCache.get(db);
  if (!map) { map = new Map(); preparedCache.set(db, map); }
  let stmt = map.get(sql);
  if (!stmt) { stmt = db.prepare(sql); map.set(sql, stmt); }
  return stmt;
}

// ===== Orders ===============================================================

const UPSERT_ORDER_SQL = `
  INSERT INTO orders (
    id, store_slug, order_number, created_at, updated_at,
    financial_status, fulfillment_status,
    subtotal_price, total_price, total_tax, total_shipping,
    currency, customer_country, raw_json, synced_at
  ) VALUES (
    @id, @store_slug, @order_number, @created_at, @updated_at,
    @financial_status, @fulfillment_status,
    @subtotal_price, @total_price, @total_tax, @total_shipping,
    @currency, @customer_country, @raw_json, @synced_at
  )
  ON CONFLICT(id) DO UPDATE SET
    order_number = excluded.order_number,
    updated_at = excluded.updated_at,
    financial_status = excluded.financial_status,
    fulfillment_status = excluded.fulfillment_status,
    subtotal_price = excluded.subtotal_price,
    total_price = excluded.total_price,
    total_tax = excluded.total_tax,
    total_shipping = excluded.total_shipping,
    currency = excluded.currency,
    customer_country = excluded.customer_country,
    raw_json = excluded.raw_json,
    synced_at = excluded.synced_at
`;

export function upsertOrder(row) {
  prep(getDb(), UPSERT_ORDER_SQL).run(row);
}

const DELETE_ORDER_LINES_SQL = `DELETE FROM line_items WHERE order_id = ?`;
const DELETE_ORDER_FULFILLMENTS_SQL = `DELETE FROM fulfillments WHERE order_id = ?`;

// Replace strategy for child rows: nuke the order's existing line items
// and fulfillments, then insert what Shopify currently says. Cheaper
// than diffing per-item and avoids stale rows when a fulfillment is
// removed or a line item is split.
export function replaceOrderChildren(orderId) {
  prep(getDb(), DELETE_ORDER_LINES_SQL).run(orderId);
  prep(getDb(), DELETE_ORDER_FULFILLMENTS_SQL).run(orderId);
}

const UPSERT_LINE_ITEM_SQL = `
  INSERT INTO line_items (
    id, order_id, variant_id, product_id, title,
    quantity, price, total_discount, unit_cost
  ) VALUES (
    @id, @order_id, @variant_id, @product_id, @title,
    @quantity, @price, @total_discount, @unit_cost
  )
  ON CONFLICT(id) DO UPDATE SET
    variant_id = excluded.variant_id,
    product_id = excluded.product_id,
    title = excluded.title,
    quantity = excluded.quantity,
    price = excluded.price,
    total_discount = excluded.total_discount,
    unit_cost = excluded.unit_cost
`;

export function upsertLineItem(row) {
  prep(getDb(), UPSERT_LINE_ITEM_SQL).run(row);
}

const UPSERT_FULFILLMENT_SQL = `
  INSERT INTO fulfillments (
    id, order_id, store_slug, tracking_number, tracking_company,
    tracking_url, shipment_status, created_at, updated_at
  ) VALUES (
    @id, @order_id, @store_slug, @tracking_number, @tracking_company,
    @tracking_url, @shipment_status, @created_at, @updated_at
  )
  ON CONFLICT(id) DO UPDATE SET
    tracking_number = excluded.tracking_number,
    tracking_company = excluded.tracking_company,
    tracking_url = excluded.tracking_url,
    shipment_status = excluded.shipment_status,
    updated_at = excluded.updated_at
`;

export function upsertFulfillment(row) {
  prep(getDb(), UPSERT_FULFILLMENT_SQL).run(row);
}

// ===== Sync state ===========================================================

const GET_SYNC_STATE_SQL = `SELECT * FROM sync_state WHERE store_slug = ?`;
const UPSERT_SYNC_STATE_SQL = `
  INSERT INTO sync_state (
    store_slug, last_full_sync, last_incremental_sync,
    total_orders_synced, sync_status, last_error
  ) VALUES (
    @store_slug, @last_full_sync, @last_incremental_sync,
    @total_orders_synced, @sync_status, @last_error
  )
  ON CONFLICT(store_slug) DO UPDATE SET
    last_full_sync = COALESCE(excluded.last_full_sync, sync_state.last_full_sync),
    last_incremental_sync = COALESCE(excluded.last_incremental_sync, sync_state.last_incremental_sync),
    total_orders_synced = COALESCE(excluded.total_orders_synced, sync_state.total_orders_synced),
    sync_status = COALESCE(excluded.sync_status, sync_state.sync_status),
    last_error = excluded.last_error
`;

export function getSyncState(storeSlug) {
  return prep(getDb(), GET_SYNC_STATE_SQL).get(storeSlug) || null;
}

export function setSyncState(storeSlug, partial) {
  const row = {
    store_slug: storeSlug,
    last_full_sync: partial.last_full_sync ?? null,
    last_incremental_sync: partial.last_incremental_sync ?? null,
    total_orders_synced: partial.total_orders_synced ?? null,
    sync_status: partial.sync_status ?? null,
    last_error: partial.last_error ?? null,
  };
  prep(getDb(), UPSERT_SYNC_STATE_SQL).run(row);
}

// ===== Read helpers (used by future Finance refactor + UI) =================

export function getOrderCount(storeSlug) {
  const stmt = prep(getDb(), `SELECT COUNT(*) AS n FROM orders WHERE store_slug = ?`);
  return stmt.get(storeSlug)?.n || 0;
}

export function getMaxUpdatedAt(storeSlug) {
  const stmt = prep(getDb(), `SELECT MAX(updated_at) AS m FROM orders WHERE store_slug = ?`);
  return stmt.get(storeSlug)?.m || null;
}

// Wrap a callable in a transaction. Used by sync to commit a whole
// page (orders + line items + fulfillments) atomically — if anything
// throws, none of the page lands.
export function transaction(fn) {
  return getDb().transaction(fn);
}
