// Diagnostic — does NOT modify state. Reads .env, hits Shopify Admin
// API with a handful of filter combos, prints what each one returns
// so we can pin down why the bulk sync stopped at 553/13476 orders.
//
// Run: node scripts/test-luna-mae-count.js
// Safe to run repeatedly; no DB writes, no token mutation.

import 'dotenv/config';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { request } from 'undici';

import { getAccessToken } from '../src/modules/shopify-auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const STORE_SLUG = 'luna-mae';
const API_VERSION = '2026-04';

async function loadStoreConfig(slug) {
  const file = path.join(ROOT, 'src', 'stores', slug, 'config.json');
  return JSON.parse(await readFile(file, 'utf8'));
}

function fmt2yAgo() {
  return new Date(Date.now() - 730 * 24 * 60 * 60 * 1000).toISOString();
}
function fmt5yAgo() {
  return new Date(Date.now() - 1825 * 24 * 60 * 60 * 1000).toISOString();
}

async function call(shopUrl, token, path) {
  const res = await request(`https://${shopUrl}${path}`, {
    method: 'GET',
    headers: {
      'X-Shopify-Access-Token': token,
      accept: 'application/json',
    },
  });
  const text = await res.body.text();
  return {
    status: res.statusCode,
    headers: res.headers,
    json: text ? safeJson(text) : null,
    rawText: text,
  };
}
function safeJson(s) { try { return JSON.parse(s); } catch { return null; } }

function shortLink(linkHeader) {
  if (!linkHeader) return '(none)';
  const parts = String(linkHeader).split(',').map((p) => p.trim());
  return parts.map((p) => {
    const m = p.match(/<([^>]+)>;\s*rel="?(\w+)"?/i);
    if (!m) return p;
    const u = new URL(m[1]);
    const cursor = u.searchParams.get('page_info') || '';
    return `${m[2]}: page_info=${cursor.slice(0, 20)}…`;
  }).join('   ');
}

function showCallLimit(headers) {
  const lim = headers['x-shopify-shop-api-call-limit'] || headers['X-Shopify-Shop-Api-Call-Limit'];
  return lim ? `bucket=${lim}` : '';
}

async function header(label) {
  console.log(`\n========== ${label} ==========`);
}

async function main() {
  console.log(`Loading config for ${STORE_SLUG}...`);
  const cfg = await loadStoreConfig(STORE_SLUG);
  console.log(`  envPrefix: ${cfg.envPrefix}, currency: ${cfg.currency}, language: ${cfg.language}`);

  const { token, shopUrl } = await getAccessToken({
    envPrefix: cfg.envPrefix,
    storeSlug: cfg.slug,
  });
  console.log(`  shopUrl: ${shopUrl}`);
  console.log(`  token: ${token.slice(0, 12)}…(${token.length} chars)`);

  // ============== orders/count.json with various filters ==============
  await header('1. /orders/count.json — true totals, no pagination');

  const countQueries = [
    { label: 'no filter (default Shopify behaviour: open orders)', qs: '' },
    { label: 'status=any  (every order)', qs: 'status=any' },
    { label: 'status=any + financial_status=any', qs: 'status=any&financial_status=any' },
    { label: 'status=any + financial_status=paid', qs: 'status=any&financial_status=paid' },
    { label: 'status=any + financial_status=partially_paid', qs: 'status=any&financial_status=partially_paid' },
    { label: 'status=any + fulfillment_status=any', qs: 'status=any&fulfillment_status=any' },
    { label: 'CURRENT SYNC FILTER: status=any&financial_status=any&created_at_min=2yr-ago', qs: `status=any&financial_status=any&created_at_min=${encodeURIComponent(fmt2yAgo())}` },
    { label: '+5 year window: status=any&financial_status=any&created_at_min=5yr-ago', qs: `status=any&financial_status=any&created_at_min=${encodeURIComponent(fmt5yAgo())}` },
  ];

  for (const q of countQueries) {
    const path = `/admin/api/${API_VERSION}/orders/count.json${q.qs ? '?' + q.qs : ''}`;
    try {
      const r = await call(shopUrl, token, path);
      const count = r.json?.count;
      console.log(`  ${q.label}`);
      console.log(`    HTTP ${r.status}  count=${count}  ${showCallLimit(r.headers)}`);
      if (r.status >= 400) console.log(`    body: ${r.rawText.slice(0, 200)}`);
    } catch (err) {
      console.log(`  ${q.label}  → ERROR: ${err.message}`);
    }
    await sleep(300); // friendly pacing
  }

  // ============== orders.json — first page, with various filters ==============
  await header('2. /orders.json — first-page response & pagination cursor');

  const pageQueries = [
    {
      label: 'A. status=any&limit=250 (no other filters, no fields)',
      qs: 'status=any&limit=250',
    },
    {
      label: 'B. status=any&financial_status=paid&limit=250',
      qs: 'status=any&financial_status=paid&limit=250',
    },
    {
      label: 'C. status=any&fulfillment_status=any&limit=250',
      qs: 'status=any&fulfillment_status=any&limit=250',
    },
    {
      label: 'D. EXACT current sync filter (status=any&financial_status=any&created_at_min=2yr&fields=...&limit=250)',
      qs:
        `status=any&financial_status=any&limit=250` +
        `&created_at_min=${encodeURIComponent(fmt2yAgo())}` +
        `&fields=${encodeURIComponent(
          'id,name,created_at,updated_at,cancelled_at,financial_status,fulfillment_status,' +
            'subtotal_price,total_price,total_tax,total_shipping_price_set,currency,' +
            'shipping_address,billing_address,line_items,fulfillments',
        )}`,
    },
    {
      label: 'E. SAME as D but without created_at_min — does the date filter cause early end?',
      qs:
        `status=any&financial_status=any&limit=250` +
        `&fields=${encodeURIComponent(
          'id,name,created_at,updated_at,cancelled_at,financial_status,fulfillment_status,' +
            'subtotal_price,total_price,total_tax,total_shipping_price_set,currency,' +
            'shipping_address,billing_address,line_items,fulfillments',
        )}`,
    },
  ];

  for (const q of pageQueries) {
    const path = `/admin/api/${API_VERSION}/orders.json?${q.qs}`;
    try {
      const r = await call(shopUrl, token, path);
      const orders = r.json?.orders || [];
      const link = r.headers.link || r.headers.Link;
      const oldest = orders.length ? orders[orders.length - 1].created_at : null;
      const newest = orders.length ? orders[0].created_at : null;
      console.log(`  ${q.label}`);
      console.log(`    HTTP ${r.status}  page1.count=${orders.length}  ${showCallLimit(r.headers)}`);
      console.log(`    page1.created_at: newest=${newest}  oldest=${oldest}`);
      console.log(`    Link: ${shortLink(link)}`);
      if (r.status >= 400) console.log(`    body: ${r.rawText.slice(0, 200)}`);
    } catch (err) {
      console.log(`  ${q.label}  → ERROR: ${err.message}`);
    }
    await sleep(300);
  }

  // ============== Walk the existing sync's pagination to see when next-link drops ==============
  await header('3. Walk the EXACT current sync filter, page by page, until Link.next disappears');

  let walked = 0;
  let pages = 0;
  let pathToCall = `/admin/api/${API_VERSION}/orders.json?status=any&financial_status=any&limit=250&created_at_min=${encodeURIComponent(fmt2yAgo())}&fields=id,created_at`;
  for (let i = 0; i < 100; i++) {
    const r = await call(shopUrl, token, pathToCall);
    pages++;
    const orders = r.json?.orders || [];
    walked += orders.length;
    const link = r.headers.link || r.headers.Link;
    const oldestThisPage = orders.length ? orders[orders.length - 1].created_at : null;
    console.log(`  page ${pages}: count=${orders.length} oldest=${oldestThisPage} link=${shortLink(link)} ${showCallLimit(r.headers)}`);
    const nextMatch = String(link || '').match(/<([^>]+)>;\s*rel="?next"?/i);
    if (!nextMatch) break;
    const u = new URL(nextMatch[1]);
    pathToCall = u.pathname + u.search;
    await sleep(300);
  }
  console.log(`  TOTAL walked with current filter: ${walked} orders across ${pages} page(s)`);

  await header('4. Walk WITHOUT created_at_min (compare against #3)');

  walked = 0;
  pages = 0;
  pathToCall = `/admin/api/${API_VERSION}/orders.json?status=any&financial_status=any&limit=250&fields=id,created_at`;
  for (let i = 0; i < 100; i++) {
    const r = await call(shopUrl, token, pathToCall);
    pages++;
    const orders = r.json?.orders || [];
    walked += orders.length;
    const link = r.headers.link || r.headers.Link;
    const oldestThisPage = orders.length ? orders[orders.length - 1].created_at : null;
    if (pages <= 3 || pages % 10 === 0) {
      console.log(`  page ${pages}: count=${orders.length} oldest=${oldestThisPage} ${showCallLimit(r.headers)}`);
    }
    const nextMatch = String(link || '').match(/<([^>]+)>;\s*rel="?next"?/i);
    if (!nextMatch) {
      console.log(`  page ${pages}: count=${orders.length} oldest=${oldestThisPage} ← LAST (no next link)`);
      break;
    }
    const u = new URL(nextMatch[1]);
    pathToCall = u.pathname + u.search;
    await sleep(300);
  }
  console.log(`  TOTAL walked WITHOUT date filter: ${walked} orders across ${pages} page(s)`);
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

main().catch((err) => {
  console.error('FATAL:', err.message);
  process.exit(1);
});
