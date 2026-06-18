// Weekly milestone digest sender. Pulls every milestone_event with
// notified_at IS NULL, splits them into a Quality-Check group (qc_30)
// and a Deductions group (deduction_*), sends two Slack messages —
// supplier channel for QC, internal channel for deductions — and
// marks every sent event notified_at = now in a single transaction so
// a partial failure doesn't strand events as half-sent.
//
// One global SLACK_BOT_TOKEN authenticates both channels. Each
// channel ID lives in .env (SLACK_SUPPLIER_CHANNEL_ID,
// SLACK_DEDUCTIONS_CHANNEL_ID) so secrets stay out of the repo.
//
// Scheduling lives in scheduler.js (Mon 09:00 Europe/Amsterdam via
// node-cron). This module exposes the synchronous function and a dry
// run helper so the operator can preview what next Monday's digest
// would say.

import path from 'node:path';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { requireAdminClient } from '../lib/supabase.js';

const SLACK_API = 'https://slack.com/api';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STORES_DIR = path.join(__dirname, '..', 'stores');

const SUPPLIER_USER_ID = process.env.SLACK_SUPPLIER_USER_ID || null; // optional @-mention

const DEDUCTION_LABELS = {
  deduction_50:  '50 sales (Deduction Request 1)',
  deduction_100: '100 sales (Deduction Request 2)',
  deduction_250: '250 sales (Deduction Request 3)',
  deduction_500: '500 sales (Major Deduction)',
};
const DEDUCTION_ORDER = ['deduction_50', 'deduction_100', 'deduction_250', 'deduction_500'];

// Public entrypoint. opts.dryRun = true builds the messages and
// returns them without posting / mutating the DB — useful for the
// /api/milestones/digest/preview endpoint.
export async function sendWeeklyDigest({ dryRun = false } = {}) {
  const supabase = requireAdminClient();
  // Page through events — typical digest is tens of events, but stay
  // safe against an operator running detector for a while before the
  // first digest.
  const events = [];
  let offset = 0;
  const PAGE = 1000;
  for (;;) {
    const { data, error } = await supabase
      .from('milestone_events')
      .select('id, shopify_product_id, store, milestone_type, milestone_count, reached_at')
      .is('notified_at', null)
      .order('milestone_count', { ascending: false })
      .order('reached_at', { ascending: true })
      .range(offset, offset + PAGE - 1);
    if (error) throw new Error(`milestone_events read: ${error.message}`);
    const rows = data || [];
    events.push(...rows);
    if (rows.length < PAGE) break;
    offset += PAGE;
  }

  if (events.length === 0) {
    console.log('[milestones] weekly digest: no unnotified events — nothing to send');
    return { ok: true, sent: { qc: 0, deductions: 0 }, eventsNotified: 0, dryRun };
  }

  const stores = await loadStoresMap();
  const enriched = await enrichEvents(supabase, events, stores);

  const qc = enriched.filter((e) => e.milestone_type === 'qc_30');
  const deductions = enriched.filter((e) => e.milestone_type.startsWith('deduction_'));

  console.log(`[milestones] weekly digest: ${qc.length} QC event${qc.length === 1 ? '' : 's'}, ${deductions.length} deduction event${deductions.length === 1 ? '' : 's'}`);

  const supplierChannel = process.env.SLACK_SUPPLIER_CHANNEL_ID || null;
  const deductionsChannel = process.env.SLACK_DEDUCTIONS_CHANNEL_ID || null;

  const result = {
    ok: true,
    dryRun,
    sent: { qc: 0, deductions: 0 },
    skipped: { qc: 0, deductions: 0 },
    messages: { qc: null, deductions: null },
    eventsNotified: 0,
    errors: [],
  };

  // === Quality Check message ==============================================
  if (qc.length > 0) {
    const text = buildQcMessage(qc);
    result.messages.qc = text;
    if (dryRun) {
      result.sent.qc = qc.length;
    } else if (!process.env.SLACK_BOT_TOKEN || !supplierChannel) {
      console.warn('[milestones] weekly digest: supplier channel or token missing — QC events stay unnotified');
      result.skipped.qc = qc.length;
      result.errors.push('SLACK_BOT_TOKEN or SLACK_SUPPLIER_CHANNEL_ID missing');
    } else {
      try {
        await postSlack(supplierChannel, text);
        result.sent.qc = qc.length;
        console.log(`[milestones] weekly digest: sent to supplier channel (${supplierChannel})`);
      } catch (err) {
        console.warn(`[milestones] weekly digest: supplier channel send failed (${err.message})`);
        result.skipped.qc = qc.length;
        result.errors.push(`supplier: ${err.message}`);
      }
    }
  }

  // === Deductions message =================================================
  if (deductions.length > 0) {
    const text = buildDeductionMessage(deductions);
    result.messages.deductions = text;
    if (dryRun) {
      result.sent.deductions = deductions.length;
    } else if (!process.env.SLACK_BOT_TOKEN || !deductionsChannel) {
      console.warn('[milestones] weekly digest: deductions channel or token missing — events stay unnotified');
      result.skipped.deductions = deductions.length;
      result.errors.push('SLACK_BOT_TOKEN or SLACK_DEDUCTIONS_CHANNEL_ID missing');
    } else {
      try {
        await postSlack(deductionsChannel, text);
        result.sent.deductions = deductions.length;
        console.log(`[milestones] weekly digest: sent to deductions channel (${deductionsChannel})`);
      } catch (err) {
        console.warn(`[milestones] weekly digest: deductions channel send failed (${err.message})`);
        result.skipped.deductions = deductions.length;
        result.errors.push(`deductions: ${err.message}`);
      }
    }
  }

  // Mark events as notified. Only events whose channel actually
  // succeeded (or whose channel had nothing to send) flip the bit;
  // a failed send leaves them unnotified so next Monday tries again.
  if (!dryRun) {
    const idsToFlip = [];
    if (result.sent.qc > 0) idsToFlip.push(...qc.map((e) => e.id));
    if (result.sent.deductions > 0) idsToFlip.push(...deductions.map((e) => e.id));
    if (idsToFlip.length > 0) {
      const now = new Date().toISOString();
      const { error } = await supabase
        .from('milestone_events')
        .update({ notified_at: now })
        .in('id', idsToFlip);
      if (error) {
        result.errors.push(`mark-notified: ${error.message}`);
        console.warn(`[milestones] weekly digest: marking notified failed (${error.message})`);
      } else {
        result.eventsNotified = idsToFlip.length;
        console.log(`[milestones] weekly digest: ${idsToFlip.length} event${idsToFlip.length === 1 ? '' : 's'} marked as notified`);
      }
    }
  }

  return result;
}

// Inflate raw rows with the bits the message templates need: store
// display name, admin URL for the product. Title comes from a single
// bulk lookup in product_milestones — way cheaper than per-event
// round-trips.
async function enrichEvents(supabase, events, stores) {
  if (events.length === 0) return [];

  // Bulk-load every product_milestones row referenced by these events
  // in one query per store, then index by (store, shopify_product_id).
  const idsByStore = new Map();
  for (const e of events) {
    if (!idsByStore.has(e.store)) idsByStore.set(e.store, new Set());
    idsByStore.get(e.store).add(e.shopify_product_id);
  }
  const titleByKey = new Map();
  for (const [store, idSet] of idsByStore) {
    const ids = [...idSet];
    const CHUNK = 500;
    for (let i = 0; i < ids.length; i += CHUNK) {
      const slice = ids.slice(i, i + CHUNK);
      const { data, error } = await supabase
        .from('product_milestones')
        .select('shopify_product_id, product_title')
        .eq('store', store)
        .in('shopify_product_id', slice);
      if (error) throw new Error(`product_milestones titles (${store}): ${error.message}`);
      for (const r of data || []) {
        titleByKey.set(`${store}__${r.shopify_product_id}`, r.product_title);
      }
    }
  }

  // Preserve the legacy keys (`product_id`, `store_slug`) the message
  // templates still reference — they just point at the Supabase
  // columns under the hood.
  return events.map((e) => {
    const store = stores.get(e.store) || {};
    const title = titleByKey.get(`${e.store}__${e.shopify_product_id}`)
      || `Product ${e.shopify_product_id}`;
    return {
      id: e.id,
      product_id: e.shopify_product_id,
      store_slug: e.store,
      milestone_type: e.milestone_type,
      milestone_count: e.milestone_count,
      reached_at: e.reached_at,
      storeName: store.name || e.store,
      productTitle: title,
      productUrl: buildProductUrl(store.shopUrl, e.shopify_product_id),
    };
  });
}

function buildProductUrl(shopUrl, productId) {
  if (!shopUrl || !productId) return null;
  // Shopify admin URLs always live at /admin/products/{id}; the
  // operator must be logged into the right shop, but the link itself
  // is stable and pastes nicely into Slack.
  return `https://${shopUrl}/admin/products/${productId}`;
}

function buildQcMessage(qc) {
  const recipient = SUPPLIER_USER_ID ? `<@${SUPPLIER_USER_ID}>` : 'team';
  const lines = [
    `Hi ${recipient},`,
    '',
    `We have ${qc.length} product${qc.length === 1 ? '' : 's'} that reached 30 sales this week.`,
    'Could you please send us quality check materials (photos / videos) for these:',
    '',
  ];
  qc.forEach((e, i) => {
    lines.push(`${i + 1}. ${formatProductLink(e)} (${escapeMrkdwnLabel(e.storeName)}) — 30 sales`);
  });
  lines.push('', 'Thanks!');
  return lines.join('\n');
}

function buildDeductionMessage(events) {
  const today = new Date().toISOString().slice(0, 10);
  const lines = [
    `📊 *Weekly Deduction Opportunities (${today})*`,
    '',
    `${events.length} product${events.length === 1 ? '' : 's'} reached deduction milestones this week:`,
  ];

  for (const type of DEDUCTION_ORDER) {
    const bucket = events.filter((e) => e.milestone_type === type);
    if (bucket.length === 0) continue;
    lines.push('', `*${DEDUCTION_LABELS[type]}:*`);
    for (const e of bucket) {
      lines.push(`• ${formatProductLink(e)} (${escapeMrkdwnLabel(e.storeName)})`);
    }
  }

  lines.push(
    '',
    'Action: contact supplier for negotiation.',
    'Mark as done in dashboard once handled.',
  );
  return lines.join('\n');
}

function formatProductLink(e) {
  const label = escapeMrkdwnLabel(e.productTitle);
  return e.productUrl ? `<${e.productUrl}|${label}>` : label;
}

async function postSlack(channelId, text) {
  const res = await fetch(`${SLACK_API}/chat.postMessage`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.SLACK_BOT_TOKEN}`,
      'Content-Type': 'application/json; charset=utf-8',
    },
    body: JSON.stringify({ channel: channelId, text, mrkdwn: true }),
  });
  let data;
  try {
    data = await res.json();
  } catch {
    throw new Error(`Slack returned non-JSON (HTTP ${res.status})`);
  }
  if (!data.ok) throw new Error(data.error || 'unknown Slack error');
  return { channelId, ts: data.ts };
}

// Load every src/stores/{slug}/config.json once so the digest can
// resolve store_slug → display name + shop URL without per-event
// disk I/O. Returns Map<slug, { name, shopUrl }>.
async function loadStoresMap() {
  const out = new Map();
  let entries;
  try {
    entries = await readdir(STORES_DIR, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    let cfg;
    try {
      const json = await readFile(path.join(STORES_DIR, ent.name, 'config.json'), 'utf8');
      cfg = JSON.parse(json);
    } catch {
      continue;
    }
    const shopUrl = cfg.envPrefix ? process.env[`${cfg.envPrefix}_URL`] : null;
    out.set(cfg.slug || ent.name, {
      name: cfg.name || cfg.slug || ent.name,
      shopUrl: shopUrl ? shopUrl.replace(/^https?:\/\//, '').replace(/\/+$/, '') : null,
    });
  }
  return out;
}

function escapeMrkdwnLabel(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}
