import 'dotenv/config';
import dns from 'node:dns';
dns.setDefaultResultOrder('ipv4first');

import { setGlobalDispatcher, Agent } from 'undici';
setGlobalDispatcher(new Agent({ connect: { timeout: 120000 } }));

// Global safety net — catch unhandled promise rejections and uncaught
// exceptions so the server never crashes silently on a background
// task failure. Log the full stack so the crash source is visible.
process.on('unhandledRejection', (reason, promise) => {
  console.error('[FATAL] Unhandled Promise Rejection:');
  console.error(reason?.stack || reason);
});
process.on('uncaughtException', (err) => {
  console.error('[FATAL] Uncaught Exception:');
  console.error(err?.stack || err);
});

import express from 'express';
import crypto from 'node:crypto';
import path from 'node:path';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { createQueue } from './modules/queue.js';
import { scrapeProduct } from './modules/scraper.js';
import { generateContent } from './modules/content-generator.js';
import { downloadAndRenameImages } from './modules/image-handler.js';
import { uploadDraftProduct } from './modules/shopify-uploader.js';
import { sendQuoteRequest } from './modules/slack-notifier.js';
import {
  fetchAvailableCollections,
  refreshCollections,
  getCachedCollections,
} from './modules/shopify-collections.js';
import { recordRun } from './modules/run-history.js';
import {
  startRun as trackerStartRun,
  addProductDone as trackerAddProductDone,
  addCost as trackerAddCost,
  completeRun as trackerCompleteRun,
  getCurrent as trackerGetCurrent,
  getLastCompleted as trackerGetLastCompleted,
} from './modules/run-tracker.js';
import { buildFinanceReport } from './modules/finance-aggregator.js';
import { getCached, setCached, clearAll as clearFinanceCache } from './modules/finance-cache.js';
import { buildSupplyChainReport } from './modules/supply-chain-aggregator.js';
import { buildHomeReport } from './modules/home-aggregator.js';
import {
  getCached as homeGetCached,
  setCached as homeSetCached,
  clearAll as clearHomeCache,
} from './modules/home-cache.js';
import { detectMilestonesForAllStores } from './modules/milestone-detector.js';
import { sendWeeklyDigest } from './modules/milestone-digest.js';
import { runPipeline as runAiListerPipeline } from './modules/ai-lister/pipeline.js';
import { sweepOldRuns as sweepAiListerRuns } from './modules/ai-lister/cleanup.js';
import {
  getCached as scGetCached,
  setCached as scSetCached,
  clearAll as clearSupplyChainCache,
} from './modules/supply-chain-cache.js';
import { clearActiveStatuses as clearParcelWillActive, isConfigured as parcelwillConfigured } from './modules/parcelwill.js';
import { bulkSync, incrementalSync, isInFlight, inFlightInfo } from './modules/sync/shopify-sync.js';
import { getSupabaseSyncState, getOrderCountSupabase } from './modules/sync/supabase-repo.js';
import * as syncScheduler from './modules/sync/scheduler.js';
import { addUsage, emptyTotals } from './utils/api-pricing.js';
import { readFileSync } from 'node:fs';
import { supabase, supabaseAdmin, requireAdminClient } from './lib/supabase.js';
import { requireAuth, requireRole, requirePermission, requireOwner } from './middleware/auth.js';
import * as automationsRepo from './modules/automations/repo.js';
import * as automationsRunner from './modules/automations/cron-runner.js';
import { getConfigSchema } from './modules/automations/registry.js';
import { listMyChannels, listUsers } from './modules/automations/slack-api.js';
import {
  buildTeamTodayOverview,
  buildTeamWeekOverview,
  buildPayrollBreakdown,
  resolveTeamPeriod,
} from './modules/hubstaff/team-aggregator.js';
import { runHubstaffSync } from './modules/hubstaff/sync.js';
import {
  getCachedTeamToday,
  setCachedTeamToday,
  bustTeamTodayCache,
} from './modules/hubstaff/team-cache.js';

let PKG_VERSION = '0.0.0';
try {
  const pkgPath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    'package.json',
  );
  PKG_VERSION = JSON.parse(readFileSync(pkgPath, 'utf8')).version || '0.0.0';
} catch {
  /* leave default */
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STORES_DIR = path.join(__dirname, 'stores');
const PUBLIC_DIR = path.join(__dirname, 'public');
const SHOPIFY_DELAY_MS = Number(process.env.SHOPIFY_DELAY_MS) || 2500;

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.static(PUBLIC_DIR));

const runs = new Map();

function emit(runId, event) {
  const run = runs.get(runId);
  if (!run) return;
  run.events.push(event);
  const payload = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of run.subscribers) res.write(payload);
}

function endRun(runId) {
  const run = runs.get(runId);
  if (!run) return;
  run.done = true;
  for (const res of run.subscribers) res.end();
  run.subscribers.clear();
}

// ----- AI Lister run-state ---------------------------------------------------
// Parallel event bus for the AI Lister pipeline (Monta Living). Kept
// separate from the legacy Lister `runs` Map above to avoid any chance
// of cross-talk between the two pipelines — different consumers,
// different event shapes, different lifecycle.
//
// Concurrency: 1 active run at a time. A second POST /api/ai-lister/run
// while aiListerInFlight !== null returns 409. Lifted into a Map so the
// SSE / status endpoints can look up by runId.
const aiListerRuns = new Map(); // runId → { events, subscribers, done, currentStep, error, result, startedAt, url }
let aiListerInFlight = null;    // active runId or null
const AI_LISTER_RUN_TTL_MS = 30 * 60 * 1000; // keep run state for 30 min after completion

function aiListerEmit(runId, event) {
  const run = aiListerRuns.get(runId);
  if (!run) return;
  // Track current step + final state on the run record so the
  // /status polling endpoint stays in sync without replaying events.
  if (event.type === 'step') run.currentStep = { step: event.step, status: event.status };
  if (event.type === 'error') run.error = { step: event.step, message: event.error };
  if (event.type === 'complete') run.result = { shopify: event.shopify, outputDir: event.outputDir };
  run.events.push(event);
  const payload = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of run.subscribers) {
    try { res.write(payload); } catch { /* client gone — cleaned up on close */ }
  }
}

function aiListerEndRun(runId) {
  const run = aiListerRuns.get(runId);
  if (!run) return;
  run.done = true;
  run.endedAt = Date.now();
  for (const res of run.subscribers) {
    try { res.end(); } catch { /* already gone */ }
  }
  run.subscribers.clear();
  // Schedule deletion after the TTL so /status keeps working briefly
  // after the run finishes (UI may poll once more after 'complete').
  setTimeout(() => aiListerRuns.delete(runId), AI_LISTER_RUN_TTL_MS).unref?.();
}

async function listStores() {
  let entries;
  try {
    entries = await readdir(STORES_DIR, { withFileTypes: true });
  } catch {
    return [];
  }
  const stores = [];
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const dir = path.join(STORES_DIR, ent.name);
    let info = null;
    let hasRealConfig = false;
    try {
      info = JSON.parse(await readFile(path.join(dir, 'config.json'), 'utf8'));
      hasRealConfig = true;
    } catch {
      try {
        info = JSON.parse(await readFile(path.join(dir, 'config.example.json'), 'utf8'));
      } catch {
        continue;
      }
    }
    const envStatus = hasRealConfig
      ? envPrefixStatus(info.envPrefix)
      : { ok: false, reason: 'config.json missing (template only)' };
    const shopUrl = info.envPrefix
      ? (process.env[`${info.envPrefix}_URL`] || '').replace(/^https?:\/\//, '').replace(/\/+$/, '') || null
      : null;
    stores.push({
      slug: info.slug || ent.name,
      name: info.name || ent.name,
      ready: envStatus.ok,
      reason: envStatus.reason,
      slackConfigured: hasRealConfig && Boolean(info.slack?.channelId),
      // shopUrl is the bare myshopify host (no protocol, no trailing
      // slash). Useful for clients that want to link straight to
      // /admin/products/{id} etc. — added for the Milestones tab,
      // safe extension to existing callers because they ignore it.
      shopUrl,
      // listingEnabled defaults to true so existing stores without the
      // flag (and the example template) keep behaving as before. Set
      // to false in config.json for finance/supply-chain-only stores
      // that shouldn't appear in the Lister dropdown.
      listingEnabled: hasRealConfig ? info.listingEnabled !== false : true,
      // aiListingEnabled is opt-in (default false). Stores with this
      // flag appear in the AI Lister tab's store dropdown; the rest
      // are filtered out client-side. Currently only Monta Living.
      aiListingEnabled: hasRealConfig ? info.aiListingEnabled === true : false,
      // parcelwillConfigured drives the Supply Chain store dropdown:
      // stores without a Parcel Panel API key still show up but as
      // disabled "(no tracking)" entries so the operator knows which
      // stores feed the report.
      parcelwillConfigured: hasRealConfig ? parcelwillConfigured(info) : false,
    });
  }
  stores.sort((a, b) => Number(b.ready) - Number(a.ready) || a.name.localeCompare(b.name));
  return stores;
}

// Detailed status check: returns { ok, reason } so callers can surface the
// specific problem (missing config field vs. each empty env var name) in
// logs and the dashboard UI rather than silently treating the store as
// "incomplete".
function envPrefixStatus(prefix) {
  if (!prefix) {
    return { ok: false, reason: 'no envPrefix in config.json' };
  }
  const names = [`${prefix}_URL`, `${prefix}_CLIENT_ID`, `${prefix}_CLIENT_SECRET`];
  const missing = names.filter((n) => !process.env[n]);
  if (missing.length) {
    return { ok: false, reason: `env vars missing or empty: ${missing.join(', ')}` };
  }
  return { ok: true, reason: null };
}

function envPrefixIsPopulated(prefix) {
  return envPrefixStatus(prefix).ok;
}

async function loadStore(slug) {
  const dir = path.join(STORES_DIR, slug);
  let config;
  try {
    config = JSON.parse(await readFile(path.join(dir, 'config.json'), 'utf8'));
  } catch (err) {
    throw new Error(
      `Store '${slug}' has no config.json. Copy src/stores/${slug}/config.example.json to ` +
        `config.json and fill it in (see README → "Adding a store"). Underlying: ${err.message}`,
    );
  }
  let tone;
  try {
    tone = await readFile(path.join(dir, 'tone.md'), 'utf8');
  } catch (err) {
    throw new Error(
      `Store '${slug}' has no tone.md. Copy tone.example.md to tone.md and write the store voice. ` +
        `Underlying: ${err.message}`,
    );
  }
  return { config, tone };
}

// Tone-free variant of loadStore. Used by:
//   - the listingEnabled gate on Lister endpoints (we need to read the
//     flag BEFORE loadStore would throw on a missing tone.md)
//   - sync endpoints + bootstrap (sync doesn't need tone.md, so a
//     finance/supply-chain-only store like Monta Living that has no
//     tone.md still gets its bulk + incremental flows).
async function loadStoreConfigOnly(slug) {
  const dir = path.join(STORES_DIR, slug);
  try {
    return JSON.parse(await readFile(path.join(dir, 'config.json'), 'utf8'));
  } catch (err) {
    throw new Error(
      `Store '${slug}' has no config.json (${err.message}).`,
    );
  }
}

// Early gate for any endpoint that triggers Lister-flow side effects
// (scrape → AI → upload → Slack quote → collection refresh). Returns
// false after sending a 403 so the caller's `if (!ok) return;` exit
// stays one line. Stores without the flag are treated as enabled
// (backward compat).
async function assertListingEnabled(slug, res) {
  let cfg;
  try {
    cfg = await loadStoreConfigOnly(slug);
  } catch (err) {
    res.status(404).json({ ok: false, error: err.message });
    return false;
  }
  if (cfg.listingEnabled === false) {
    res.status(403).json({
      ok: false,
      error: `Listing disabled for this store ('${slug}'). It only participates in finance and supply-chain dashboards.`,
    });
    return false;
  }
  return true;
}

// ============================================================================
// Auth — Supabase-backed username/password login + gate for /api/*
// ============================================================================
// Login flow: client POSTs { username, password }. Username is mapped to a
// synthetic email (the user never sees it; Supabase just needs a unique
// identifier per auth.users row). On success we return the Supabase JWT
// plus the profile (id, username, role, name). Client stores the JWT and
// sends it as `Authorization: Bearer …` for normal fetches, or as a
// `?access_token=…` query param for SSE endpoints (EventSource can't set
// headers).

const SYNTHETIC_EMAIL_DOMAIN = 'ops-dashboard.local';
const PUBLIC_API_ALLOWLIST = new Set([
  '/api/health',
  '/api/auth/login',
  '/api/auth/logout',
]);

app.post('/api/auth/login', async (req, res) => {
  const username = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '');

  if (process.env.BYPASS_AUTH === 'true') {
    return res.json({
      access_token: 'mock-jwt-token-bypass',
      refresh_token: 'mock-refresh-token',
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      user: {
        id: 'mock-owner-id',
        username: username || 'admin',
        role: 'owner',
        name: 'Mock Administrator',
        permissions: [
          'home', 'lister', 'ai-lister', 'finance',
          'supply-chain', 'milestones', 'automations', 'team', 'settings'
        ],
      },
    });
  }

  if (!username || !password) {
    return res.status(400).json({ error: 'username and password required' });
  }
  if (!/^[a-z0-9_-]{2,32}$/i.test(username)) {
    return res.status(401).json({ error: 'invalid credentials' });
  }
  const email = `${username}@${SYNTHETIC_EMAIL_DOMAIN}`;
  const { data, error } = await supabase.auth.signInWithPassword({ email, password });
  if (error || !data?.session) {
    return res.status(401).json({ error: 'invalid credentials' });
  }
  let admin;
  try {
    admin = requireAdminClient();
  } catch (e) {
    return res.status(500).json({ error: 'server misconfigured', reason: e.message });
  }
  // Retry without `permissions` if the column doesn't exist yet — same
  // graceful fallback as the requireAuth middleware. Lets operators
  // log in while migration 006 is still pending.
  let { data: profile, error: profileErr } = await admin
    .from('profiles')
    .select('id, username, role, name, permissions')
    .eq('id', data.user.id)
    .maybeSingle();
  if (profileErr && /permissions/i.test(profileErr.message || '')) {
    const retry = await admin
      .from('profiles')
      .select('id, username, role, name')
      .eq('id', data.user.id)
      .maybeSingle();
    profile = retry.data;
    profileErr = retry.error;
  }
  if (profileErr) {
    return res.status(500).json({ error: 'profile lookup failed', reason: profileErr.message });
  }
  if (!profile) {
    return res.status(403).json({ error: 'no profile for this account' });
  }
  // Owner: always every tab, regardless of what's in profiles.permissions.
  // Otherwise: explicit array if present, else fall back to role-defaults
  // so the client renders the same tabs it did pre-migration.
  let perms;
  if (profile.role === 'owner') {
    perms = VALID_TAB_KEYS;
  } else if (Array.isArray(profile.permissions)) {
    perms = profile.permissions;
  } else {
    perms = LOGIN_DEFAULT_PERMS_BY_ROLE[profile.role] || [];
  }
  const safeProfile = { ...profile, permissions: perms };
  return res.json({
    access_token: data.session.access_token,
    refresh_token: data.session.refresh_token,
    expires_at: data.session.expires_at,
    user: safeProfile,
  });
});

// Same fallback table as DEFAULT_PERMISSIONS_BY_ROLE in middleware/auth.js
// — duplicated here so login (which runs BEFORE requireAuth attaches
// req.user) doesn't need to import the middleware constant. Kept in
// sync manually; both are tiny.
const LOGIN_DEFAULT_PERMS_BY_ROLE = {
  admin: [
    'home','lister','ai-lister','finance',
    'supply-chain','milestones','automations','team','settings',
  ],
  employee: ['home','lister','ai-lister','supply-chain','team'],
  supplier: ['home'],
};

app.post('/api/auth/logout', (_req, res) => {
  // The Supabase JWT is held client-side; logout is a client-side
  // localStorage clear. We acknowledge so the client can show a
  // confirmation without needing to know server topology.
  res.json({ ok: true });
});

app.get('/api/auth/me', requireAuth, (req, res) => {
  res.json({ user: req.user });
});

// Auth gate — applies to every /api/* route registered AFTER this line.
// Public routes (/api/health, /api/auth/login, /api/auth/logout) are
// explicitly allowlisted; static image output (/api/ai-lister/output/...)
// is allowed because <img src> tags can't send Authorization headers.
app.use('/api', (req, res, next) => {
  const url = req.originalUrl.split('?')[0];
  if (PUBLIC_API_ALLOWLIST.has(url)) return next();
  if (url.startsWith('/api/ai-lister/output/')) return next();
  return requireAuth(req, res, next);
});

// ============================================================================
// Existing app routes (auth-gated from here on)
// ============================================================================

app.get('/api/stores', async (_req, res) => {
  try {
    res.json({ stores: await listStores() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/health', (_req, res) => {
  res.json({
    slackTokenConfigured: Boolean(process.env.SLACK_BOT_TOKEN),
    version: PKG_VERSION,
  });
});

// Live current-run monitor (replaces the previous today-aggregate
// /api/stats response). Returns the active run if there is one,
// otherwise the most recently completed run, or no-history if the
// server has never seen one.
app.get('/api/stats', async (_req, res) => {
  try {
    const active = trackerGetCurrent();
    if (active) {
      return res.json({
        state: 'active',
        storeSlug: active.storeSlug,
        storeName: active.storeName,
        startedAt: active.startedAt,
        durationMs: Date.now() - active.startedAt,
        productsDone: active.productsDone,
        productsTotal: active.totalProducts,
        costUSD: Number(active.costUSD.toFixed(6)),
      });
    }
    const last = await trackerGetLastCompleted();
    if (!last) {
      return res.json({
        state: 'no-history',
        storeName: null,
        startedAt: null,
        durationMs: null,
        productsDone: null,
        productsTotal: null,
        costUSD: null,
      });
    }
    res.json({
      state: 'idle',
      storeSlug: last.storeSlug,
      storeName: last.storeName,
      startedAt: last.startedAt,
      durationMs: last.durationMs,
      productsDone: last.productsDone,
      productsTotal: last.totalProducts,
      costUSD: Number((last.costUSD || 0).toFixed(6)),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/collections', (req, res) => {
  const slug = String(req.query.storeSlug || '');
  if (!slug) {
    return res.status(400).json({ ok: false, error: 'storeSlug is required' });
  }
  const list = getCachedCollections(slug);
  res.json({ ok: true, cached: list != null, collections: list || [] });
});

app.post('/api/collections/refresh', async (req, res) => {
  const { storeSlug } = req.body || {};
  if (typeof storeSlug !== 'string' || !storeSlug) {
    return res.status(400).json({ ok: false, error: 'storeSlug is required' });
  }
  if (!(await assertListingEnabled(storeSlug, res))) return;
  let store;
  try {
    store = await loadStore(storeSlug);
  } catch (err) {
    return res.status(404).json({ ok: false, error: err.message });
  }
  try {
    const list = await refreshCollections(store.config);
    res.json({ ok: true, count: list.length });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post('/api/slack-quote', async (req, res) => {
  const { storeSlug, products } = req.body || {};
  if (typeof storeSlug !== 'string' || !storeSlug) {
    return res.status(400).json({ ok: false, error: 'storeSlug is required' });
  }
  if (!Array.isArray(products) || products.length === 0) {
    return res
      .status(400)
      .json({ ok: false, error: 'products[] must contain at least one item' });
  }
  if (!(await assertListingEnabled(storeSlug, res))) return;
  let store;
  try {
    store = await loadStore(storeSlug);
  } catch (err) {
    return res.status(404).json({ ok: false, error: err.message });
  }
  try {
    const result = await sendQuoteRequest(store.config, products);
    res.json({ ok: true, channelId: result.channelId });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// Product milestones. The detector + weekly Slack digest live in
// scheduler.js; these endpoints power the Milestones UI tab.
//
//   GET  /api/milestones?status=open|pending|done|all&type=qc_30|deduction_*&store=<slug|all>
//   GET  /api/milestones/stats
//   POST /api/milestones/:id/mark-done   { notes?: string }
//   POST /api/milestones/digest/run-now  { dryRun?: boolean }
//   POST /api/milestones/detect/run-now  — trigger the detector for all stores
app.get('/api/milestones', async (_req, res) => {
  const status = String(_req.query.status || 'open');
  const type = String(_req.query.type || 'all');
  const storeSlug = String(_req.query.store || 'all');

  try {
    const supabase = requireAdminClient();
    let q = supabase
      .from('milestone_events')
      .select('id, shopify_product_id, store, milestone_type, milestone_count, reached_at, notified_at, marked_done_at, marked_done_by, notes')
      .order('reached_at', { ascending: false })
      .limit(2000);

    if (status === 'open') {
      q = q.not('notified_at', 'is', null).is('marked_done_at', null);
    } else if (status === 'pending') {
      q = q.is('notified_at', null);
    } else if (status === 'done') {
      q = q.not('marked_done_at', 'is', null);
    }
    if (type !== 'all') q = q.eq('milestone_type', type);
    if (storeSlug !== 'all') q = q.eq('store', storeSlug);

    const { data: events, error } = await q;
    if (error) throw new Error(`milestone_events read: ${error.message}`);

    // Bulk-load product titles per (store, shopify_product_id) so we
    // don't N+1 round-trip — same pattern as milestone-digest.
    const idsByStore = new Map();
    for (const e of events || []) {
      if (!idsByStore.has(e.store)) idsByStore.set(e.store, new Set());
      idsByStore.get(e.store).add(e.shopify_product_id);
    }
    const titleByKey = new Map();
    for (const [store, idSet] of idsByStore) {
      const ids = [...idSet];
      const { data, error: titleErr } = await supabase
        .from('product_milestones')
        .select('shopify_product_id, product_title')
        .eq('store', store)
        .in('shopify_product_id', ids);
      if (titleErr) throw new Error(`product_milestones titles: ${titleErr.message}`);
      for (const r of data || []) {
        titleByKey.set(`${store}__${r.shopify_product_id}`, r.product_title);
      }
    }

    const stores = await listStores();
    const storeMap = new Map(stores.map((s) => [s.slug, s]));
    // Output shape preserved (product_id / store_slug keys) so the
    // existing Milestones UI keeps working without changes.
    const enriched = (events || []).map((r) => ({
      id: r.id,
      product_id: r.shopify_product_id,
      store_slug: r.store,
      milestone_type: r.milestone_type,
      milestone_count: r.milestone_count,
      reached_at: r.reached_at,
      notified_at: r.notified_at,
      marked_done_at: r.marked_done_at,
      marked_done_by: r.marked_done_by,
      notes: r.notes,
      product_title: titleByKey.get(`${r.store}__${r.shopify_product_id}`) || null,
      store_name: storeMap.get(r.store)?.name || r.store,
      shop_url: storeMap.get(r.store)?.shopUrl || null,
    }));
    res.json({ ok: true, milestones: enriched });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.get('/api/milestones/stats', async (_req, res) => {
  try {
    const supabase = requireAdminClient();
    const monthStart = new Date();
    monthStart.setDate(1);
    monthStart.setHours(0, 0, 0, 0);
    const monthStartIso = monthStart.toISOString();

    // One read of all events, aggregated in JS. Cheap because the
    // events table is tiny (one row per crossing per product).
    const { data: events, error } = await supabase
      .from('milestone_events')
      .select('milestone_type, notified_at, marked_done_at')
      .limit(10000);
    if (error) throw new Error(`milestone_events stats read: ${error.message}`);

    let openCount = 0;
    let pendingQc = 0;
    let pendingDeductions = 0;
    let doneThisMonth = 0;
    for (const e of events || []) {
      if (e.notified_at && !e.marked_done_at) openCount += 1;
      if (!e.notified_at && e.milestone_type === 'qc_30') pendingQc += 1;
      if (!e.notified_at && typeof e.milestone_type === 'string' && e.milestone_type.startsWith('deduction_')) {
        pendingDeductions += 1;
      }
      if (e.marked_done_at && e.marked_done_at >= monthStartIso) doneThisMonth += 1;
    }

    res.json({
      ok: true,
      stats: {
        openMilestones: openCount,
        pendingQc,
        pendingDeductions,
        doneThisMonth,
      },
    });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// Read-only "what is the tool currently watching?" view. Lists every
// product_milestones row joined with the current lifetime sales for
// the operator to see which products are closest to firing their next
// milestone — solves the empty-table feel right after first import,
// without making any historical assumptions about QC or deductions.
app.get('/api/milestones/tracked-products', async (req, res) => {
  const storeScope = String(req.query.store || 'all');
  const sort = String(req.query.sort || 'since_import_desc');
  const limitRaw = Number(req.query.limit);
  const limit = Math.max(1, Math.min(500, Number.isFinite(limitRaw) ? limitRaw : 50));

  // Mirror milestone-detector.js so baseline + current count obey the
  // exact same financial-status + cancelled-skip rules.
  const VALID = ['paid', 'partially_paid', 'partially_refunded', 'refunded'];

  try {
    const supabase = requireAdminClient();

    // 1) Pull every product baseline (optionally store-scoped).
    let pmQ = supabase
      .from('product_milestones')
      .select('shopify_product_id, store, product_title, sales_at_import, first_detected_at')
      .limit(2000);
    if (storeScope !== 'all') pmQ = pmQ.eq('store', storeScope);
    const { data: baselines, error: pmErr } = await pmQ;
    if (pmErr) throw new Error(`product_milestones read: ${pmErr.message}`);

    // 2) For each store touched by the baselines, pull paying,
    //    non-cancelled orders + their line_items in one query.
    //    Aggregate in JS — same volumes the detector handles.
    const storesInUse = [...new Set((baselines || []).map((b) => b.store))];

    // shopify_product_id -> store -> { window: number, sinceImport: number }
    const salesByKey = new Map();
    const ensure = (key) => {
      let v = salesByKey.get(key);
      if (!v) { v = { window: 0, sinceImport: 0 }; salesByKey.set(key, v); }
      return v;
    };
    // Build firstDetected lookup so we can apply the per-product gate.
    const firstDetectedByKey = new Map();
    for (const b of baselines || []) {
      firstDetectedByKey.set(`${b.store}__${b.shopify_product_id}`, b.first_detected_at);
    }

    for (const store of storesInUse) {
      const PAGE = 1000;
      let offset = 0;
      for (;;) {
        const { data: orders, error: oErr } = await supabase
          .from('orders')
          .select('order_date, line_items ( shopify_product_id, quantity )')
          .eq('store', store)
          .in('financial_status', VALID)
          .is('cancelled_at', null)
          .range(offset, offset + PAGE - 1);
        if (oErr) throw new Error(`orders read (${store}): ${oErr.message}`);
        const rows = orders || [];
        for (const o of rows) {
          const orderTime = o.order_date ? new Date(o.order_date).getTime() : 0;
          for (const li of o.line_items || []) {
            const pid = li.shopify_product_id;
            if (!pid) continue;
            const qty = Number(li.quantity) || 0;
            if (qty <= 0) continue;
            const key = `${store}__${pid}`;
            const bucket = ensure(key);
            bucket.window += qty;
            const firstDetected = firstDetectedByKey.get(key);
            if (firstDetected && orderTime > new Date(firstDetected).getTime()) {
              bucket.sinceImport += qty;
            }
          }
        }
        if (rows.length < PAGE) break;
        offset += PAGE;
      }
    }

    // 3) Events-fired count per product (for the badge).
    const eventCountByKey = new Map();
    let evQ = supabase.from('milestone_events').select('shopify_product_id, store').limit(10000);
    if (storeScope !== 'all') evQ = evQ.eq('store', storeScope);
    const { data: events, error: evErr } = await evQ;
    if (evErr) throw new Error(`milestone_events read: ${evErr.message}`);
    for (const e of events || []) {
      const k = `${e.store}__${e.shopify_product_id}`;
      eventCountByKey.set(k, (eventCountByKey.get(k) || 0) + 1);
    }

    const stores = await listStores();
    const storeMap = new Map(stores.map((s) => [s.slug, s]));

    const THRESHOLDS = [
      { count: 30,  type: 'qc_30',         label: 'QC' },
      { count: 50,  type: 'deduction_50',  label: 'Deduction 50' },
      { count: 100, type: 'deduction_100', label: 'Deduction 100' },
      { count: 250, type: 'deduction_250', label: 'Deduction 250' },
      { count: 500, type: 'deduction_500', label: 'Deduction 500' },
    ];

    const enriched = (baselines || []).map((b) => {
      const key = `${b.store}__${b.shopify_product_id}`;
      const sales = salesByKey.get(key) || { window: 0, sinceImport: 0 };
      const sinceImport = sales.sinceImport;
      const next = THRESHOLDS.find((t) => sinceImport < t.count) || null;
      return {
        product_id: b.shopify_product_id,
        store_slug: b.store,
        store_name: storeMap.get(b.store)?.name || b.store,
        shop_url: storeMap.get(b.store)?.shopUrl || null,
        product_title: b.product_title,
        sales_at_import: b.sales_at_import,
        first_detected_at: b.first_detected_at,
        window_sales: sales.window,
        total_tracked: (b.sales_at_import || 0) + sinceImport,
        since_import: sinceImport,
        next_milestone: next
          ? { type: next.type, label: next.label, count: next.count, remaining: next.count - sinceImport }
          : null,
        events_fired: eventCountByKey.get(key) || 0,
      };
    });

    // 4) Apply the same client-picked sort the old SQL used.
    enriched.sort((a, b) => {
      if (sort === 'window_desc') {
        return b.window_sales - a.window_sales || a.product_id.localeCompare(b.product_id);
      }
      if (sort === 'recent_first') {
        const at = new Date(a.first_detected_at).getTime();
        const bt = new Date(b.first_detected_at).getTime();
        return bt - at || a.product_id.localeCompare(b.product_id);
      }
      // since_import_desc (default)
      return (
        b.since_import - a.since_import
        || b.window_sales - a.window_sales
        || a.product_id.localeCompare(b.product_id)
      );
    });

    const total = enriched.length;
    const products = enriched.slice(0, limit);
    res.json({ ok: true, products, total, limit });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post('/api/milestones/:id/mark-done', async (req, res) => {
  // milestone_events.id is now uuid (was autoincrement int in SQLite).
  // Loose UUID shape check — Supabase will reject malformed strings
  // outright but giving 400 here is friendlier than 500.
  const id = String(req.params.id || '');
  if (!/^[0-9a-fA-F-]{32,36}$/.test(id)) {
    return res.status(400).json({ ok: false, error: 'invalid milestone id' });
  }
  const notes = (req.body?.notes || '').toString().slice(0, 500) || null;
  const by = (req.body?.by || 'manual').toString().slice(0, 80);
  try {
    const supabase = requireAdminClient();
    const update = {
      marked_done_at: new Date().toISOString(),
      marked_done_by: by,
    };
    if (notes != null) update.notes = notes;
    const { data, error } = await supabase
      .from('milestone_events')
      .update(update)
      .eq('id', id)
      .select('id');
    if (error) throw new Error(`milestone_events update: ${error.message}`);
    if (!data || data.length === 0) {
      return res.status(404).json({ ok: false, error: 'milestone not found' });
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post('/api/milestones/digest/run-now', async (req, res) => {
  const dryRun = req.body?.dryRun === true || req.query?.dryRun === '1';
  try {
    const result = await sendWeeklyDigest({ dryRun });
    res.json(result);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/milestones/detect/run-now', (_req, res) => {
  try {
    const results = detectMilestonesForAllStores();
    res.json({ ok: true, results });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Home dashboard. Four at-a-glance metrics (Delayed Orders, Revenue,
// Orders, ROAS placeholder) for the chosen calendar period, each
// paired with its same-elapsed slice of the previous period for the
// "↑ 8% vs last month" deltas. Reads exclusively from the local
// SQLite cache so the response is <100ms even on cold cache.
app.get('/api/home', async (req, res) => {
  const period = String(req.query.period || 'this_month');
  const from = req.query.from ? String(req.query.from) : null;
  const to = req.query.to ? String(req.query.to) : null;

  const cacheKey = { period, from, to };
  const cached = homeGetCached(cacheKey);
  if (cached) return res.json({ ...cached, cached: true });

  try {
    const report = await buildHomeReport({ period, from, to });
    if (report.ok) homeSetCached(cacheKey, report);
    res.json({ ...report, cached: false });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post('/api/home/refresh', (_req, res) => {
  const cleared = clearHomeCache();
  res.json({ ok: true, cleared });
});

// Finance dashboard. Two endpoints:
//   GET  /api/finance        — return cached or freshly-fetched report
//   POST /api/finance/refresh — invalidate the entire finance cache
//
// The aggregator drives all I/O (orders pagination, variant cost
// lookups, future Google Ads). 30-minute cache lives in
// finance-cache.js so flicking between filters is cheap.
app.get('/api/finance', async (req, res) => {
  const storeScope = String(req.query.store || 'all');
  const period = String(req.query.period || '30d');
  const from = req.query.from ? String(req.query.from) : null;
  const to = req.query.to ? String(req.query.to) : null;

  const cacheKey = { storeScope, period, from, to };
  const cached = getCached(cacheKey);
  if (cached) {
    return res.json({ ...cached, cached: true });
  }

  try {
    const report = await buildFinanceReport({ storeScope, period, from, to });
    if (report.ok) setCached(cacheKey, report);
    res.json({ ...report, cached: false });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post('/api/finance/refresh', (_req, res) => {
  const cleared = clearFinanceCache();
  res.json({ ok: true, cleared });
});

// Supply Chain dashboard. Reads orders + fulfillments from the SQLite
// cache populated by sync/shopify-sync.js — no live Shopify calls.
// Same shape as /api/finance: store + period filter + cache + manual
// refresh.
app.get('/api/supply-chain', async (req, res) => {
  const storeScope = String(req.query.store || 'all');
  const period = String(req.query.period || '30d');
  const from = req.query.from ? String(req.query.from) : null;
  const to = req.query.to ? String(req.query.to) : null;
  const status = req.query.status ? String(req.query.status) : 'all';
  const country = req.query.country ? String(req.query.country) : 'all';
  const delayedOnly = req.query.delayedOnly === 'true' || req.query.delayedOnly === '1';
  const search = req.query.search ? String(req.query.search) : '';

  // Search bypasses the cache: live grep over orders has to hit fresh
  // every keystroke, otherwise typing into the search box would lag
  // behind the visible state. Structured filters are part of the key
  // so flicking status / country / delayedOnly stays cheap.
  const usingSearch = search.trim().length > 0;
  const cacheKey = { storeScope, period, from, to, status, country, delayedOnly };
  if (!usingSearch) {
    const cached = scGetCached(cacheKey);
    if (cached) return res.json({ ...cached, cached: true });
  }

  try {
    const report = await buildSupplyChainReport({
      storeScope, period, from, to, status, country, delayedOnly, search,
    });
    if (report.ok && !usingSearch) scSetCached(cacheKey, report);
    res.json({ ...report, cached: false });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post('/api/supply-chain/refresh', async (_req, res) => {
  // Three caches in play; clear all so the next dashboard render is
  // fully fresh:
  //   1. In-memory supply-chain response cache (30 min TTL).
  //   2. SQLite ParcelWill cache, for every store with a key — but
  //      only the non-final rows (delivered / expired never change,
  //      no point re-spending API budget on them). This trims a Luna
  //      Mae refresh from ~5 min for the full 558 orders down to
  //      ~35s for the ~58 active ones.
  const inMemCleared = clearSupplyChainCache();
  let pwCleared = 0;
  try {
    const stores = await listStores();
    for (const s of stores) {
      if (!s.ready) continue;
      pwCleared += await clearParcelWillActive(s.slug);
    }
  } catch (err) {
    console.warn(`[supply-chain] refresh: clearing ParcelWill cache failed: ${err.message}`);
  }
  res.json({ ok: true, inMemCleared, parcelwillRowsCleared: pwCleared });
});

// ===== Shopify sync endpoints ============================================
// The cache is populated by:
//   - server-startup bootstrap (bulk on empty stores, else incremental)
//   - the 15-min scheduler running incremental for every store
//   - on-demand POSTs from the UI's sync indicator
// GET /api/sync/status powers the indicator chip + dropdown.

app.get('/api/sync/status', async (_req, res) => {
  try {
    const stores = await listStoresMeta();
    const inFlight = inFlightInfo();
    // Per-store reads in parallel — each store needs a sync_state +
    // order-count round-trip to Supabase. Promise.all keeps the
    // endpoint snappy regardless of how many stores are configured.
    const perStore = await Promise.all(
      stores.map(async (s) => {
        let state = null;
        let orderCount = 0;
        try {
          state = await getSupabaseSyncState(s.slug);
          orderCount = state ? await getOrderCountSupabase(s.slug) : 0;
        } catch (err) {
          console.warn(`[sync/status] ${s.slug}: ${err.message}`);
        }
        return {
          slug: s.slug,
          name: s.name,
          ready: s.ready,
          reason: s.reason,
          orderCount,
          lastFullSync: state?.last_full_sync || null,
          lastIncrementalSync: state?.last_incremental_sync || null,
          syncStatus: state?.sync_status || (inFlight[s.slug] ? 'syncing' : 'idle'),
          lastError: state?.last_error || null,
          inFlightKind: inFlight[s.slug]?.kind || null,
          inFlightStartedAt: inFlight[s.slug]?.startedAt || null,
        };
      }),
    );
    res.json({ ok: true, stores: perStore });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/sync/bulk', requireOwner, async (req, res) => {
  const slug = String(req.query.store || req.body?.store || '');
  if (!slug) return res.status(400).json({ ok: false, error: 'store query param is required' });
  try {
    const cfg = await loadStoreConfigForSync(slug);
    if (isInFlight(slug)) {
      return res.json({ ok: true, alreadyRunning: true, slug });
    }
    // Don't await — bulk sync can take minutes. Respond immediately
    // and let the UI poll /api/sync/status for progress.
    bulkSync(cfg).catch(() => { /* sync_state captures the error */ });
    res.json({ ok: true, started: true, slug });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post('/api/sync/incremental', requireOwner, async (req, res) => {
  const slug = String(req.query.store || req.body?.store || '');
  if (!slug) return res.status(400).json({ ok: false, error: 'store query param is required' });
  try {
    const cfg = await loadStoreConfigForSync(slug);
    if (isInFlight(slug)) {
      return res.json({ ok: true, alreadyRunning: true, slug });
    }
    incrementalSync(cfg).catch(() => { /* sync_state captures the error */ });
    res.json({ ok: true, started: true, slug });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

async function loadStoreConfigForSync(slug) {
  // Sync only needs Shopify creds + the slug — tone.md, Slack, image
  // rules etc. are irrelevant. Reading config.json directly lets us
  // sync finance/supply-chain-only stores like Monta Living that
  // don't carry the full Lister-time bundle.
  const config = await loadStoreConfigOnly(slug);
  if (!envPrefixIsPopulated(config.envPrefix)) {
    throw new Error(`Store '${slug}' has missing or empty env vars`);
  }
  return config;
}

// Lightweight version of listStores that returns the same metadata
// plus what /api/sync/status needs. Reuses listStores for consistency.
async function listStoresMeta() {
  return await listStores();
}

app.post('/api/run', async (req, res) => {
  const { storeSlug, urls } = req.body || {};
  if (typeof storeSlug !== 'string' || !storeSlug) {
    return res.status(400).json({ error: 'storeSlug is required' });
  }
  if (!Array.isArray(urls)) {
    return res.status(400).json({ error: 'urls must be an array' });
  }
  const cleanUrls = urls.map((u) => String(u).trim()).filter(Boolean);
  if (cleanUrls.length === 0) {
    return res.status(400).json({ error: 'at least one URL is required' });
  }
  // Listing-disabled stores (Monta Living etc.) only feed Finance and
  // Supply Chain — they don't carry tone.md, image rules, or a Slack
  // channel, so refusing here is both correct and protective.
  let runCfg;
  try {
    runCfg = await loadStoreConfigOnly(storeSlug);
  } catch (err) {
    return res.status(404).json({ error: err.message });
  }
  if (runCfg.listingEnabled === false) {
    return res.status(403).json({
      error: `Listing disabled for store '${storeSlug}'. It only participates in finance and supply-chain dashboards.`,
    });
  }

  const runId = crypto.randomUUID();
  runs.set(runId, { events: [], subscribers: new Set(), done: false });
  res.json({ runId, urls: cleanUrls, storeSlug });

  setImmediate(() => runJob(runId, storeSlug, cleanUrls));
});

app.get('/api/events', (req, res) => {
  const runId = String(req.query.runId || '');
  const run = runs.get(runId);
  if (!run) {
    res.status(404).json({ error: 'unknown runId' });
    return;
  }

  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();

  for (const ev of run.events) {
    res.write(`data: ${JSON.stringify(ev)}\n\n`);
  }
  if (run.done) {
    res.end();
    return;
  }
  run.subscribers.add(res);
  req.on('close', () => run.subscribers.delete(res));
});

async function runJob(runId, storeSlug, urls) {
  const startedAtIso = new Date().toISOString();
  emit(runId, { type: 'run-start', storeSlug, total: urls.length });

  let store;
  try {
    store = await loadStore(storeSlug);
  } catch (err) {
    emit(runId, { type: 'run-error', error: err.message });
    emit(runId, { type: 'run-failed', error: err.message });
    emit(runId, { type: 'run-end' });
    endRun(runId);
    return;
  }

  // Initialise the in-memory tracker so /api/stats reports an active
  // run and the dashboard widget switches to its CURRENT RUN view.
  trackerStartRun({
    runId,
    storeSlug,
    storeName: store.config.name,
    totalProducts: urls.length,
  });

  const queue = createQueue({ delayMs: SHOPIFY_DELAY_MS });

  // Per-run token + cost accumulator. Every Claude-calling module
  // takes an onUsage callback we pass down. Each callback both adds to
  // the persistent run-history totals AND updates the live tracker
  // and emits a cost-update SSE event so the dashboard widget can
  // refresh in real time without polling.
  const tokenTotals = emptyTotals();
  const onUsage = (usage) => {
    addUsage(tokenTotals, usage);
    trackerAddCost(usage);
    emit(runId, {
      type: 'cost-update',
      totalTokens: { input: tokenTotals.input, output: tokenTotals.output },
      totalCostUSD: Number(tokenTotals.costUSD.toFixed(6)),
    });
  };
  const onProductDone = () => trackerAddProductDone();

  const jobs = urls.map((url, index) =>
    queue.enqueue(() => processUrl(runId, store, url, index, onUsage, onProductDone)),
  );
  // processUrl never throws — errors are caught internally and surfaced
  // as a 'failed' status event with a result entry. Either way each job
  // resolves to a product result object suitable for run-history.
  const products = await Promise.all(
    jobs.map((p, i) =>
      p.catch((err) => ({
        competitorUrl: urls[i] || '?',
        status: 'failed',
        error: err?.message || String(err),
      })),
    ),
  );

  const finalSnapshot = trackerCompleteRun({ status: 'completed' });

  await recordRun({
    id: runId,
    storeSlug,
    storeName: store.config.name,
    startedAt: startedAtIso,
    completedAt: new Date().toISOString(),
    durationMs: finalSnapshot ? finalSnapshot.durationMs : null,
    products,
    tokens: {
      input: tokenTotals.input,
      output: tokenTotals.output,
      cacheWrite: tokenTotals.cacheWrite,
      cacheRead: tokenTotals.cacheRead,
    },
    costUSD: Number(tokenTotals.costUSD.toFixed(6)),
    // Legacy alias for read-tolerant getStats; safe to remove once
    // older entries age out.
    estimatedCostUSD: Number(tokenTotals.costUSD.toFixed(6)),
  });

  emit(runId, {
    type: 'run-completed',
    summary: {
      duration: finalSnapshot?.durationMs ?? 0,
      productsDone: finalSnapshot?.productsDone ?? 0,
      totalCostUSD: Number((finalSnapshot?.costUSD ?? 0).toFixed(6)),
    },
  });
  emit(runId, { type: 'run-end' });
  endRun(runId);
}

async function processUrl(runId, store, url, index, onUsage, onProductDone) {
  const status = (status, extra) =>
    emit(runId, { type: 'status', url, index, status, ...(extra || {}) });

  try {
    status('scraping');
    const product = await scrapeProduct(url);

    status('generating');
    const ai = await generateContent({
      product,
      toneMarkdown: store.tone,
      storeConfig: store.config,
      onUsage,
    });

    status('uploading');
    const localImages = await downloadAndRenameImages({
      images: product.images,
      title: ai.title,
      runId,
      storeConfig: store.config,
    });
    const result = await uploadDraftProduct({
      storeConfig: store.config,
      product: { ...product, title: ai.title, descriptionHtml: ai.description_html },
      localImages,
      seo: { metaDescription: ai.seo_meta_description },
      onUsage,
    });

    status('done', { adminUrl: result.adminUrl, title: ai.title });
    if (typeof onProductDone === 'function') onProductDone();
    return {
      competitorUrl: url,
      title: ai.title,
      status: 'done',
      adminUrl: result.adminUrl,
    };
  } catch (err) {
    status('failed', { error: err.message });
    return { competitorUrl: url, status: 'failed', error: err.message };
  }
}

async function preloadCollectionsForReadyStores() {
  let entries;
  try {
    entries = await readdir(STORES_DIR, { withFileTypes: true });
  } catch (err) {
    console.warn(`[collections] Could not read stores directory: ${err.message}`);
    return;
  }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const configPath = path.join(STORES_DIR, ent.name, 'config.json');
    let info;
    try {
      info = JSON.parse(await readFile(configPath, 'utf8'));
    } catch (err) {
      // No config.json is the normal "template only" case (example-store);
      // anything else (parse error, permission error) gets a loud warning so
      // a typo never silently strands a store.
      if (err.code === 'ENOENT') continue;
      console.warn(
        `[collections] Skipping '${ent.name}': could not load config.json — ${err.message}`,
      );
      continue;
    }
    if (info.listingEnabled === false) {
      // Listing-disabled stores never run collection-resolver, so the
      // preload would be wasted bandwidth + an AI call that surfaces as
      // a misleading "loaded" line. Skip silently.
      continue;
    }
    const status = envPrefixStatus(info.envPrefix);
    if (!status.ok) {
      console.warn(
        `[collections] Skipping '${info.name}': ${status.reason}.\n` +
          `  Tip: dotenv is last-wins for duplicate keys in .env — a placeholder ` +
          `block lower in the file with empty values will clobber a real value above.`,
      );
      continue;
    }
    try {
      const list = await fetchAvailableCollections(info);
      console.log(`[collections] Loaded ${list.length} collections for ${info.name}`);
    } catch (err) {
      console.warn(`[collections] Failed to load for ${info.name}: ${err.message}`);
    }
  }
}

// Run the cache-priming + sync scheduler in the background. We don't
// block app.listen on these — the dashboard should be reachable even
// while the first bulk sync is in flight.
async function startBackgroundJobs() {
  // Boot summary: enumerate everything we found in src/stores/ before
  // any per-job logs land. Makes the mismatch between "configured"
  // and "actually syncing" obvious in the terminal.
  let meta = [];
  try {
    meta = await listStores();
  } catch (err) {
    console.warn(`[stores] listStores failed at boot: ${err.message}`);
  }
  const realStores = meta.filter((s) => s.reason !== 'config.json missing (template only)');
  const enabled = realStores.filter((s) => s.listingEnabled !== false);
  const disabled = realStores.filter((s) => s.listingEnabled === false);
  console.log(
    `[stores] Loaded ${realStores.length} store config${realStores.length === 1 ? '' : 's'}: ${realStores.map((s) => s.slug).join(', ') || '(none)'}`,
  );
  console.log(
    `[stores] Listing enabled: ${enabled.map((s) => s.slug).join(', ') || '(none)'} (${enabled.length})`,
  );
  if (disabled.length) {
    console.log(
      `[stores] Listing disabled: ${disabled.map((s) => s.slug).join(', ')} (${disabled.length})`,
    );
  }

  try {
    await preloadCollectionsForReadyStores();
  } catch (err) {
    console.warn(`[boot] preloadCollections failed: ${err.message}`);
  }

  // Boot the automations cron runner. Failures here (e.g. table doesn't
  // exist yet because the operator hasn't run db/automations.sql) log
  // but don't abort the dashboard.
  try {
    await automationsRunner.start();
  } catch (err) {
    console.warn(`[boot] automations runner failed to start: ${err.message}`);
  }

  // Load every ready store's config (no tone.md needed) for the
  // scheduler. listStores returns slug+ready; we need the full config
  // object to call shopify-auth via the sync modules.
  let storeConfigs = [];
  try {
    const ready = meta.filter((s) => s.ready);
    storeConfigs = await Promise.all(
      ready.map((s) => loadStoreConfigOnly(s.slug)),
    );
  } catch (err) {
    console.warn(`[boot] listStores failed during sync bootstrap: ${err.message}`);
    storeConfigs = [];
  }

  // Bootstrap kicks off bulk-or-incremental in parallel; scheduler
  // takes over the recurring cadence once started. Both are safe to
  // call even with zero ready stores.
  try {
    syncScheduler.bootstrap(storeConfigs).catch((err) => {
      console.warn(`[boot] sync bootstrap background error: ${err.message}`);
    });
    syncScheduler.start(storeConfigs);
  } catch (err) {
    console.warn(`[boot] sync scheduler failed to start: ${err.message}`);
  }
}

// ===== AI Lister endpoints (Monta Living) =================================
// Kicks off + observes the new AI Lister pipeline. Four endpoints:
//   POST /api/ai-lister/run                — start a run, returns { runId }
//   GET  /api/ai-lister/run/:runId/stream  — SSE event stream for that run
//   GET  /api/ai-lister/run/:runId/status  — polling fallback
//   GET  /api/ai-lister/status             — health check (no runId)
//
// Concurrency: 1 active pipeline at a time. The Monta Living check
// (`aiListingEnabled` flag in store config) is enforced here, in
// addition to env-var presence. Output lands in
// data/ai-lister-runs/{runId}/ — same path the smoke-test script uses.

const AI_LISTER_REPO_ROOT = path.dirname(fileURLToPath(import.meta.url));
const AI_LISTER_OUTPUT_BASE = path.join(AI_LISTER_REPO_ROOT, '..', 'data', 'ai-lister-runs');

// Per-store health for the AI Lister. Reports the global API keys
// (OpenAI + Anthropic, shared across stores) plus the Shopify creds
// for the specific store the operator selected. Stores without
// aiListingEnabled return storeEnabled:false so the UI can grey them.
async function aiListerHealthForStore(slug) {
  const geminiConfigured = !!process.env.GEMINI_API_KEY;
  const openaiConfigured = !!process.env.OPENAI_API_KEY || geminiConfigured;
  const anthropicConfigured = !!process.env.ANTHROPIC_API_KEY || geminiConfigured;
  let storeEnabled = false;
  let storeCredentials = false;
  let envPrefix = null;
  let storeName = slug;
  try {
    const cfg = await loadStoreConfigOnly(slug);
    storeEnabled = cfg.aiListingEnabled === true;
    envPrefix = cfg.envPrefix || null;
    storeName = cfg.name || slug;
    if (envPrefix) {
      storeCredentials =
        !!process.env[`${envPrefix}_URL`] &&
        !!process.env[`${envPrefix}_CLIENT_ID`] &&
        !!process.env[`${envPrefix}_CLIENT_SECRET`];
    }
  } catch {
    /* unknown slug → leave defaults (storeEnabled false) */
  }
  return {
    enabled: true,
    storeSlug: slug,
    storeName,
    openaiConfigured,
    anthropicConfigured,
    storeCredentials,
    storeEnabled,
  };
}

function makeAiListerRunId() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  return `ai-lister-${stamp}`;
}

// Static-serve generated AI Lister output so the dashboard UI can
// render thumbnails as fast as the SSE 'image' events arrive. Path
// shape: /api/ai-lister/output/{runId}/{filename}. The folder lives
// outside src/public/ on purpose — runs aren't checked in and we want
// `data/ai-lister-runs/` (already gitignored) to stay self-contained.
app.use('/api/ai-lister/output', express.static(AI_LISTER_OUTPUT_BASE, {
  index: false,
  fallthrough: true,
  maxAge: 0,
}));

app.get('/api/ai-lister/status', async (req, res) => {
  const slug = String(req.query?.storeSlug || 'monta-living').trim() || 'monta-living';
  const health = await aiListerHealthForStore(slug);
  res.json({
    ...health,
    inFlight: aiListerInFlight,
  });
});

app.post('/api/ai-lister/run', async (req, res) => {
  const url = String(req.body?.url || '').trim();
  const storeSlug = String(req.body?.storeSlug || 'monta-living').trim() || 'monta-living';
  console.log(`[ai-lister:server] POST /api/ai-lister/run — store=${storeSlug} URL: ${url || '(missing)'}`);

  if (!url) return res.status(400).json({ ok: false, error: 'url is required' });
  if (!/^https?:\/\/[^\s]+$/i.test(url)) {
    return res.status(400).json({ ok: false, error: 'url must be a valid http(s) URL' });
  }
  const health = await aiListerHealthForStore(storeSlug);
  if (!health.storeEnabled) {
    return res.status(403).json({
      ok: false,
      error: `Store '${storeSlug}' does not have aiListingEnabled set in its config.json`,
    });
  }
  if (!health.openaiConfigured || !health.anthropicConfigured || !health.storeCredentials) {
    return res.status(412).json({
      ok: false,
      error: `Missing API keys or Shopify credentials for '${storeSlug}' — see /api/ai-lister/status`,
      health,
    });
  }
  if (aiListerInFlight) {
    const oldRun = aiListerRuns.get(aiListerInFlight);
    if (oldRun && !oldRun.done) {
      console.log(`[ai-lister:server] Cancelling previous in-flight run ${aiListerInFlight} to start new run`);
      oldRun.cancelRequested = true;
      try { oldRun.controller?.abort(); } catch {}
    }
    aiListerInFlight = null;
  }

  const runId = makeAiListerRunId();
  const outputDir = path.join(AI_LISTER_OUTPUT_BASE, runId);

  // Fire-and-forget cleanup sweep. Walks data/ai-lister-runs/ for
  // folders >48h old, verifies each on Shopify CDN, and deletes
  // verified ones. Runs in parallel with the new pipeline so the
  // operator never waits on cleanup. Failures are logged but never
  // block the new run.
  sweepAiListerRuns().then((summary) => {
    if (summary.scanned > 0) {
      console.log(
        `[ai-lister:server] sweep summary — scanned=${summary.scanned} cleaned=${summary.cleaned} kept=${summary.kept} errors=${summary.errors}`,
      );
    }
  }).catch((err) => {
    console.warn(`[ai-lister:server] sweep failed: ${err.message}`);
  });

  // AbortController feeds into every SDK call the pipeline makes
  // (Anthropic / OpenAI / fetch). When the operator hits Stop run
  // we call controller.abort() — in-flight calls reject immediately
  // with an AbortError, and the pipeline's outer catch treats that
  // identically to its own CANCELLED sentinel. Result: stop is near-
  // instant rather than waiting on the current image edit (~30-70s).
  const controller = new AbortController();
  aiListerRuns.set(runId, {
    runId,
    url,
    storeSlug,
    events: [],
    subscribers: new Set(),
    done: false,
    currentStep: null,
    error: null,
    result: null,
    startedAt: Date.now(),
    outputDir,
    cancelRequested: false,
    controller,
  });
  aiListerInFlight = runId;
  console.log(`[ai-lister:server] Run started: ${runId} (store=${storeSlug})`);

  // shouldCancel hook for the pipeline. Returns true once an operator
  // has hit POST /run/:runId/cancel; the pipeline checks it at step
  // boundaries + between image generations and exits cleanly.
  const shouldCancel = () => {
    const r = aiListerRuns.get(runId);
    return !!(r && r.cancelRequested);
  };

  // Fire-and-forget — pipeline emits events via aiListerEmit; we end the
  // run + release the in-flight slot in finally().
  runAiListerPipeline({
    runId,
    url,
    outputDir,
    storeSlug,
    onEvent: (event) => aiListerEmit(runId, event),
    shouldCancel,
    signal: controller.signal,
  })
    .then(() => {
      console.log(`[ai-lister:server] Pipeline complete: ${runId}`);
    })
    .catch((err) => {
      console.error(`[ai-lister:server] Pipeline failed for ${runId}: ${err.message}`);
      if (err.stack) console.error(`[ai-lister:server] Stack: ${err.stack.slice(0, 800)}`);
      if (err.cause) console.error(`[ai-lister:server] Cause: ${err.cause?.message} | code=${err.cause?.code}`);
      // The pipeline already emitted an 'error' event for the failing
      // step before throwing. We still emit one more terminal error so
      // the SSE stream ends with a clear final signal.
      aiListerEmit(runId, { type: 'error', step: 'pipeline', error: err.message });
    })
    .finally(() => {
      aiListerEndRun(runId);
      if (aiListerInFlight === runId) aiListerInFlight = null;
    });

  res.json({ ok: true, runId, status: 'started' });
});

// Cancel an in-progress run. Sets a flag the pipeline checks at safe
// boundaries; the actual abort fires after the current step (or image)
// finishes — typically within one image-generation cycle (30-70s).
app.post('/api/ai-lister/run/:runId/cancel', (req, res) => {
  const runId = String(req.params.runId || '');
  const run = aiListerRuns.get(runId);
  if (!run) return res.status(404).json({ ok: false, error: 'unknown runId' });
  if (run.done) {
    return res.status(409).json({ ok: false, error: 'run already finished' });
  }
  run.cancelRequested = true;
  // Abort every in-flight SDK call (OpenAI image edit, Anthropic
  // content, Shopify fetches). The pipeline catches the rejection
  // and exits via its CANCELLED handler. No "finishing current
  // step…" wait.
  try { run.controller?.abort(); } catch { /* already aborted */ }
  console.log(`[ai-lister:server] Cancel requested for ${runId}`);
  res.json({ ok: true, runId, cancelRequested: true });
});

app.get('/api/ai-lister/run/:runId/stream', (req, res) => {
  const runId = String(req.params.runId || '');
  const run = aiListerRuns.get(runId);
  if (!run) return res.status(404).json({ ok: false, error: 'unknown runId' });

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no'); // disable proxy buffering if any
  res.flushHeaders?.();
  // gpt-image-2 calls take 30-70s each, so the SSE channel can sit
  // silent for over a minute between image events. Many proxies +
  // some browsers cut idle SSE connections in the 60-90s range.
  // Disable Nagle so writes go out immediately and arm a heartbeat
  // comment every 15s so SOMETHING crosses the wire even when the
  // pipeline is mid-OpenAI-call. SSE comments (lines starting with
  // ':') are dropped silently by EventSource clients per spec.
  req.socket.setNoDelay?.(true);
  req.socket.setKeepAlive?.(true, 15000);
  const heartbeat = setInterval(() => {
    try {
      res.write(': keepalive\n\n');
    } catch { /* connection already gone — interval cleared on close */ }
  }, 15000);
  if (typeof heartbeat.unref === 'function') heartbeat.unref();

  // Replay any events buffered before the subscriber connected — the
  // pipeline starts firing immediately after POST /run returns, so an
  // SSE client that connects a few hundred ms later would otherwise
  // miss the early 'step started' events.
  for (const e of run.events) {
    res.write(`data: ${JSON.stringify(e)}\n\n`);
  }
  console.log(`[ai-lister:server] SSE subscriber connected for run ${runId} (replayed ${run.events.length} events)`);

  if (run.done) {
    clearInterval(heartbeat);
    res.end();
    return;
  }

  run.subscribers.add(res);
  req.on('close', () => {
    clearInterval(heartbeat);
    run.subscribers.delete(res);
  });
});

app.get('/api/ai-lister/run/:runId/status', (req, res) => {
  const runId = String(req.params.runId || '');
  const run = aiListerRuns.get(runId);
  if (!run) return res.status(404).json({ ok: false, error: 'unknown runId' });

  let status = 'running';
  if (run.error) status = 'error';
  else if (run.result) status = 'complete';
  else if (run.done) status = 'ended';

  res.json({
    ok: true,
    runId,
    url: run.url,
    status,
    currentStep: run.currentStep,
    error: run.error,
    result: run.result,
    startedAt: new Date(run.startedAt).toISOString(),
    eventCount: run.events.length,
  });
});

// Polling fallback for the AI Lister UI. The browser polls this
// every couple seconds and applies any events past `since` directly,
// so the UI stays in sync even when the SSE channel silently stalls
// (Safari quirk where readyState stays OPEN but onmessage stops firing
// mid-replay). Returns events in arrival order; the client trusts the
// length to advance its cursor.
app.get('/api/ai-lister/run/:runId/events', (req, res) => {
  const runId = String(req.params.runId || '');
  const run = aiListerRuns.get(runId);
  if (!run) return res.status(404).json({ ok: false, error: 'unknown runId' });
  const since = Math.max(0, Number(req.query.since) || 0);
  const events = run.events.slice(since);
  res.json({
    ok: true,
    runId,
    since,
    cursor: run.events.length,
    events,
    done: !!run.done,
  });
});

// ============================================================================
// Automations — admin-only API (cron runner is booted in startBackgroundJobs)
// ============================================================================

app.get('/api/automations', requirePermission('automations'), async (_req, res) => {
  try {
    const rows = await automationsRepo.listAutomations();
    // Annotate with runtime info + config schema for the UI dropdowns.
    const withRuntime = rows.map((row) => ({
      ...row,
      configSchema: getConfigSchema(row.handler),
      runtime: { scheduled: automationsRunner.isScheduled(row.id) },
    }));
    // Today's KPI numbers — last 24h, server-time. Cheap; one count query.
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const dayStats = await automationsRepo.getAllRecentLogStats(since);
    res.json({ automations: withRuntime, dayStats });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// List Slack channels the bot is a member of. Populates the dropdowns
// in the Automations UI. Errors here (missing scope, expired token)
// are forwarded verbatim so the operator can see the Slack-side cause.
// 1-hour server-side cache; pass ?refresh=1 to bypass.
app.get('/api/automations/channels', requirePermission('automations'), async (req, res) => {
  try {
    const channels = await listMyChannels({ forceRefresh: req.query.refresh === '1' });
    res.json({ channels });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// List workspace members for the "Tag people" multi-select. Same
// caching + refresh contract as /channels. Required Slack scope:
// users:read.
app.get('/api/automations/slack-users', requirePermission('automations'), async (req, res) => {
  try {
    const users = await listUsers({ forceRefresh: req.query.refresh === '1' });
    res.json({ users });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// Update an automation's per-handler config (jsonb). Body shape:
//   { config: { <key>: <value>, ... } }
// Keys are validated against the handler's configSchema — unknown keys
// are dropped silently rather than rejected, so we don't choke if the
// UI sends slightly more than the schema requires (or vice versa, if
// the schema changed and old keys linger).
app.patch('/api/automations/:id/config', requirePermission('automations'), async (req, res) => {
  try {
    const automation = await automationsRepo.getAutomation(req.params.id);
    if (!automation) return res.status(404).json({ error: 'not found' });
    const incoming = req.body?.config;
    if (incoming === null || typeof incoming !== 'object' || Array.isArray(incoming)) {
      return res.status(400).json({ error: 'body.config must be a JSON object' });
    }
    const schema = getConfigSchema(automation.handler);
    const allowedKeys = new Set(schema.map((s) => s.key));
    const sanitized = {};
    for (const [k, v] of Object.entries(incoming)) {
      if (allowedKeys.has(k)) sanitized[k] = v;
    }
    await automationsRepo.setConfig(automation.id, sanitized);
    res.json({ id: automation.id, config: sanitized });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/automations/:id/toggle', requirePermission('automations'), async (req, res) => {
  try {
    const automation = await automationsRepo.getAutomation(req.params.id);
    if (!automation) return res.status(404).json({ error: 'not found' });
    const nextStatus = automation.status === 'active' ? 'paused' : 'active';
    await automationsRepo.setStatus(automation.id, nextStatus);
    await automationsRunner.onStatusChange(automation.id, nextStatus);
    res.json({ id: automation.id, status: nextStatus });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/automations/:id/run', requirePermission('automations'), async (req, res) => {
  try {
    const automation = await automationsRepo.getAutomation(req.params.id);
    if (!automation) return res.status(404).json({ error: 'not found' });
    // Fire-and-forget; manual runs can take several seconds (Zoom API etc.).
    // The UI polls /logs to see the result.
    automationsRunner.runOnce(automation.id).catch((err) => {
      console.error(`[automations] manual run dispatch error: ${err.message}`);
    });
    res.json({ id: automation.id, status: 'dispatched' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/automations/:id/logs', requirePermission('automations'), async (req, res) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 50, 200);
    const logs = await automationsRepo.getRecentLogs(req.params.id, limit);
    res.json({ logs });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================================
// Team / Hubstaff endpoints
// ============================================================================
// Read-only — the 15-min Hubstaff sync populates the tables; these
// endpoints just shape the data for the Home widget + Team tab.
// Gated by the 'team' permission so the operator can grant access
// per user via Settings.

// /api/team/today is the highest-volume Hubstaff read — the Home
// widget calls it on every page load. Cache state + TTL live in
// modules/hubstaff/team-cache.js so the scheduler can pre-warm it
// without a circular import. Bypass with ?fresh=1 if the operator
// needs to force-refresh from the UI.
app.get('/api/team/today', requirePermission('team'), async (req, res) => {
  try {
    const wantsFresh = req.query.fresh === '1';
    if (!wantsFresh) {
      const cached = getCachedTeamToday();
      if (cached) return res.json({ ...cached, cached: true });
    }
    const overview = await buildTeamTodayOverview();
    setCachedTeamToday(overview);
    res.json({ ...overview, cached: false });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/team/week', requirePermission('team'), async (_req, res) => {
  try {
    const overview = await buildTeamWeekOverview();
    res.json(overview);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Payroll breakdown for a period. Query params:
//   ?period=this_week|last_week|this_month|first_half|second_half|today|yesterday|custom
//   &fromDate=YYYY-MM-DD&toDate=YYYY-MM-DD   (custom only)
app.get('/api/team/payroll', requirePermission('team'), async (req, res) => {
  try {
    const range = resolveTeamPeriod({
      period: String(req.query.period || 'this_week'),
      fromDate: req.query.fromDate ? String(req.query.fromDate) : null,
      toDate: req.query.toDate ? String(req.query.toDate) : null,
    });
    const breakdown = await buildPayrollBreakdown({
      fromDate: range.fromDate,
      toDate: range.toDate,
    });
    res.json({ range, ...breakdown });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Manual sync trigger — owner-only (same gate as Shopify sync). Useful
// when the operator changes the refresh token or wants to force a
// pull outside the 15-min cadence.
app.post('/api/team/sync', requireOwner, async (_req, res) => {
  try {
    const result = await runHubstaffSync();
    // Bust the team-today cache so the next render reflects the fresh
    // pull instead of serving the pre-sync snapshot for up to 5 min.
    bustTeamTodayCache();
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================================
// User management — Settings → Users (admin-only)
// ============================================================================
// All endpoints below use the Supabase Auth admin API (service_role) to
// create / mutate auth.users rows, plus our `profiles` table for the
// ops-dashboard-specific fields (username, role, name, deactivated_at).
// Deactivation is enforced both by setting profiles.deactivated_at AND
// by banning the auth user (ban_duration ≈ 100 years) so the next
// signInWithPassword call refuses the account.
//
// Self-protection rules (enforced on every mutating endpoint):
//   - You cannot deactivate your own account.
//   - You cannot demote yourself from admin (would lock everyone out
//     if you were the only admin).
//   - You cannot reset your own password via this UI (use the login
//     flow's password change instead — out of scope here).
//
// The synthetic email pattern (<username>@ops-dashboard.local) matches
// what setup-admin.js uses for the first account. Username is the only
// human-facing identifier; the email never leaves the server.

// Suggested role labels exposed in the API so the UI can offer a
// datalist for autocomplete, but ANY non-empty string is accepted —
// roles are now free-text categories (access is driven by `permissions`).
const SUGGESTED_ROLES = ['admin', 'employee', 'supplier', 'manager', 'finance'];
const USERNAME_RE = /^[a-z0-9_-]{2,32}$/i;
const MIN_PASSWORD_LENGTH = 8;
const ROLE_MAX_LENGTH = 32;
// "owner" is the locked-in seat — the API refuses to assign it via
// POST/PATCH and refuses to modify any account that already holds it.
// Seeded once via migration 007 (where username='stan' for this repo).
const OWNER_ROLE = 'owner';
// Far-future ban so signInWithPassword refuses the account. Supabase
// expects an hour-suffixed string; 876,000h ≈ 100 years.
const DEACTIVATE_BAN_DURATION = '876000h';
// Valid tab permission keys — mirrors the sidebar nav item ids and
// the keys used by the frontend's tab-visibility check. Unknown keys
// are dropped silently on write (no need to 400 on a typo coming
// from the UI).
const VALID_TAB_KEYS = [
  'home', 'lister', 'ai-lister', 'finance',
  'supply-chain', 'milestones', 'automations', 'team', 'settings',
];
const VALID_TAB_KEYS_SET = new Set(VALID_TAB_KEYS);

function validateUsername(name) {
  if (typeof name !== 'string' || !USERNAME_RE.test(name)) {
    return 'username must be 2-32 chars (letters/digits/_/-)';
  }
  return null;
}
// Roles are free-text labels — only block obviously-invalid input and
// the reserved 'owner' value. The DB no longer enforces an allowed
// list (migration 007 dropped the CHECK constraint).
function validateRole(role) {
  if (typeof role !== 'string') return 'role must be a string';
  const trimmed = role.trim();
  if (trimmed.length === 0) return 'role cannot be empty';
  if (trimmed.length > ROLE_MAX_LENGTH) return `role must be ${ROLE_MAX_LENGTH} characters or less`;
  if (trimmed.toLowerCase() === OWNER_ROLE) return `role "${OWNER_ROLE}" is reserved and cannot be assigned via the API`;
  return null;
}
function validatePassword(password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    return `password must be at least ${MIN_PASSWORD_LENGTH} characters`;
  }
  return null;
}
// Coerce an incoming permissions payload into a clean string[] of
// known tab keys, de-duplicated. Returns { perms, error }.
function sanitisePermissions(input) {
  if (!Array.isArray(input)) {
    return { perms: null, error: 'permissions must be an array of tab keys' };
  }
  const seen = new Set();
  for (const v of input) {
    if (typeof v !== 'string') {
      return { perms: null, error: 'permissions entries must be strings' };
    }
    if (VALID_TAB_KEYS_SET.has(v)) seen.add(v);
    // Unknown keys silently dropped — same pattern as automations config.
  }
  return { perms: [...seen], error: null };
}

// Page through admin.auth.admin.listUsers — Supabase caps perPage at
// 1000 so for our operator team this is one round-trip in practice.
// The loop is here so we don't silently miss users if the team grows.
async function listAllAuthUsers(admin) {
  const out = [];
  let page = 1;
  for (;;) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) throw new Error(error.message);
    const users = data?.users || [];
    out.push(...users);
    // Supabase returns total + nextPage in newer SDKs; older ones just
    // omit nextPage when we've fetched the last page. Belt-and-braces:
    // if we got fewer than perPage, we're done.
    if (!data?.nextPage && users.length < 1000) break;
    page = (data?.nextPage) || page + 1;
  }
  return out;
}

app.get('/api/users', requirePermission('settings'), async (_req, res) => {
  try {
    const admin = requireAdminClient();
    // Try the full select first. If migration 005 (deactivated_at) or
    // 006 (permissions) hasn't been applied yet, the column will be
    // missing and we fall back to a baseline select with safe defaults
    // filled in per row. This keeps the Settings page usable while
    // migrations land.
    let { data: profiles, error: profErr } = await admin
      .from('profiles')
      .select('id, username, name, role, permissions, created_at, deactivated_at')
      .order('created_at', { ascending: true });
    if (profErr && /(permissions|deactivated_at)/i.test(profErr.message || '')) {
      const retry = await admin
        .from('profiles')
        .select('id, username, name, role, created_at')
        .order('created_at', { ascending: true });
      profiles = retry.data;
      profErr = retry.error;
    }
    if (profErr) return res.status(500).json({ error: `profiles read: ${profErr.message}` });

    // last_sign_in_at comes from auth.users via the admin API. If that
    // call fails (network blip, SDK quirk, throttling) we still want
    // the Users page to render — it's secondary metadata. Soft-fail
    // to an empty Map and let the per-row `a?.last_sign_in_at` fall
    // through to null.
    let authById = new Map();
    try {
      const authUsers = await listAllAuthUsers(admin);
      authById = new Map(authUsers.map((u) => [u.id, u]));
    } catch (err) {
      console.warn(`[users] could not load auth.users for last-login (continuing without): ${err.message}`);
    }

    const users = (profiles || []).map((p) => {
      const a = authById.get(p.id);
      // Owner is forced to every tab — DB value (if any) is ignored
      // so the UI always renders "8/8" and the seat can't drift.
      // Other accounts: explicit array if present, otherwise the
      // role-default fallback so pre-migration rows don't render empty.
      let perms;
      if (p.role === OWNER_ROLE) {
        perms = VALID_TAB_KEYS;
      } else if (Array.isArray(p.permissions)) {
        perms = p.permissions;
      } else {
        perms = LOGIN_DEFAULT_PERMS_BY_ROLE[p.role] || [];
      }
      return {
        id: p.id,
        username: p.username,
        name: p.name,
        role: p.role,
        permissions: perms,
        created_at: p.created_at,
        deactivated_at: p.deactivated_at || null,
        last_sign_in_at: a?.last_sign_in_at || null,
      };
    });
    res.json({
      users,
      validTabKeys: VALID_TAB_KEYS,
      suggestedRoles: SUGGESTED_ROLES,
      ownerRole: OWNER_ROLE,
    });
  } catch (err) {
    console.error(`[users] GET /api/users crashed: ${err.stack || err.message}`);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/users', requirePermission('settings'), async (req, res) => {
  try {
    const username = String(req.body?.username || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const role = String(req.body?.role || '');
    const name = req.body?.name == null ? null : String(req.body.name).trim() || null;

    const usernameErr = validateUsername(username);
    if (usernameErr) return res.status(400).json({ error: usernameErr });
    const passwordErr = validatePassword(password);
    if (passwordErr) return res.status(400).json({ error: passwordErr });
    const roleErr = validateRole(role);
    if (roleErr) return res.status(400).json({ error: roleErr });

    // Permissions default to [] — admin grants tabs explicitly after
    // creation. The body MAY provide an initial list (e.g. "Set up like
    // this employee") which we sanitise the same way as PATCH.
    let perms = [];
    if (req.body?.permissions !== undefined) {
      const { perms: clean, error: pErr } = sanitisePermissions(req.body.permissions);
      if (pErr) return res.status(400).json({ error: pErr });
      perms = clean;
    }

    const admin = requireAdminClient();
    const { data: existing, error: lookupErr } = await admin
      .from('profiles')
      .select('id')
      .eq('username', username)
      .maybeSingle();
    if (lookupErr) return res.status(500).json({ error: `profile lookup: ${lookupErr.message}` });
    if (existing) return res.status(409).json({ error: `username "${username}" already exists` });

    const email = `${username}@${SYNTHETIC_EMAIL_DOMAIN}`;
    const { data: created, error: createErr } = await admin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: { username, role },
    });
    if (createErr || !created?.user) {
      return res.status(500).json({ error: `auth create failed: ${createErr?.message || 'unknown'}` });
    }

    const newId = created.user.id;
    const { error: insertErr } = await admin.from('profiles').insert({
      id: newId,
      username,
      email: null,
      name,
      role,
      permissions: perms,
    });
    if (insertErr) {
      // Roll back the auth row so we don't leave a dangling auth.users
      // entry that the operator can't see in the dashboard.
      await admin.auth.admin.deleteUser(newId).catch(() => {});
      return res.status(500).json({ error: `profile insert: ${insertErr.message}` });
    }
    res.status(201).json({
      user: {
        id: newId, username, name, role, permissions: perms,
        created_at: new Date().toISOString(),
        deactivated_at: null, last_sign_in_at: null,
      },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/users/:id', requirePermission('settings'), async (req, res) => {
  try {
    const targetId = String(req.params.id);
    const admin = requireAdminClient();

    const { data: existing, error: lookupErr } = await admin
      .from('profiles')
      .select('id, username, role')
      .eq('id', targetId)
      .maybeSingle();
    if (lookupErr) return res.status(500).json({ error: `profile lookup: ${lookupErr.message}` });
    if (!existing) return res.status(404).json({ error: 'user not found' });

    // Owner is locked. Allow the owner to edit their OWN name,
    // username, and permissions; the role field is immutable for that
    // account and other callers can't touch it at all.
    const targetIsOwner = existing.role === OWNER_ROLE;
    if (targetIsOwner && targetId !== req.user.id) {
      return res.status(403).json({ error: 'only the owner can edit the owner account' });
    }

    const patch = {};
    let newUsername = null;
    if (req.body?.username !== undefined && req.body.username !== existing.username) {
      const candidate = String(req.body.username || '').trim().toLowerCase();
      const usernameErr = validateUsername(candidate);
      if (usernameErr) return res.status(400).json({ error: usernameErr });
      // Uniqueness check — the column has a unique constraint at the
      // DB layer too, but checking up front gives a friendlier error.
      const { data: clash } = await admin
        .from('profiles')
        .select('id')
        .eq('username', candidate)
        .maybeSingle();
      if (clash && clash.id !== targetId) {
        return res.status(409).json({ error: `username "${candidate}" is already taken` });
      }
      newUsername = candidate;
      patch.username = candidate;
    }
    if (req.body?.role != null) {
      if (targetIsOwner) {
        return res.status(403).json({ error: "the owner's role is immutable" });
      }
      const roleErr = validateRole(req.body.role);
      if (roleErr) return res.status(400).json({ error: roleErr });
      patch.role = req.body.role.trim();
    }
    if (req.body?.name !== undefined) {
      patch.name = req.body.name == null ? null : String(req.body.name).trim() || null;
    }
    if (req.body?.permissions !== undefined) {
      // Owner's permissions are immutable — middleware/login force
      // them to all-tabs at read time, so any DB value would be
      // overwritten on the next request anyway. Reject up front for
      // a clearer error message.
      if (targetIsOwner) {
        return res.status(403).json({ error: "the owner's permissions are immutable" });
      }
      const { perms, error: pErr } = sanitisePermissions(req.body.permissions);
      if (pErr) return res.status(400).json({ error: pErr });
      // Self-protection: the caller can't strip their OWN 'settings'
      // permission, otherwise they'd lock themselves out of user
      // management on the very next request. Other tabs are fair game
      // (you can revoke your own Automations access if you want).
      if (targetId === req.user.id && !perms.includes('settings')) {
        return res.status(403).json({
          error: 'you cannot remove your own "settings" permission',
        });
      }
      patch.permissions = perms;
    }
    if (Object.keys(patch).length === 0) {
      return res.status(400).json({ error: 'nothing to update (provide username, role, name, and/or permissions)' });
    }

    // Username change requires updating the synthetic email in
    // auth.users too — Supabase Auth keys on email for signInWithPassword.
    // Do it BEFORE the profile update so a failure leaves both stores
    // in sync (profile rollback isn't needed because we haven't
    // written yet).
    if (newUsername) {
      const newEmail = `${newUsername}@${SYNTHETIC_EMAIL_DOMAIN}`;
      const { error: emailErr } = await admin.auth.admin.updateUserById(targetId, { email: newEmail });
      if (emailErr) return res.status(500).json({ error: `auth email update: ${emailErr.message}` });
    }

    const { error: updateErr } = await admin.from('profiles').update(patch).eq('id', targetId);
    if (updateErr) {
      // If we got here, the auth email was already changed but the
      // profile row failed. Best-effort revert so the operator can
      // retry without ending up with mismatched email/username.
      if (newUsername) {
        const oldEmail = `${existing.username}@${SYNTHETIC_EMAIL_DOMAIN}`;
        await admin.auth.admin.updateUserById(targetId, { email: oldEmail }).catch(() => {});
      }
      return res.status(500).json({ error: `profile update: ${updateErr.message}` });
    }

    res.json({ id: targetId, ...patch });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Permanently delete a user account. Removes the auth.users row;
// profiles cascades via the FK. Owner can't be deleted (their role
// is the lock), and you can't delete yourself (avoids the
// "oops, locked everyone out" scenario).
app.delete('/api/users/:id', requirePermission('settings'), async (req, res) => {
  try {
    const targetId = String(req.params.id);
    if (targetId === req.user.id) {
      return res.status(403).json({ error: 'you cannot delete your own account' });
    }
    const admin = requireAdminClient();
    const { data: existing, error: lookupErr } = await admin
      .from('profiles')
      .select('id, username, role')
      .eq('id', targetId)
      .maybeSingle();
    if (lookupErr) return res.status(500).json({ error: `profile lookup: ${lookupErr.message}` });
    if (!existing) return res.status(404).json({ error: 'user not found' });
    if (existing.role === OWNER_ROLE) {
      return res.status(403).json({ error: 'the owner account cannot be deleted' });
    }
    const { error: delErr } = await admin.auth.admin.deleteUser(targetId);
    if (delErr) return res.status(500).json({ error: `auth delete: ${delErr.message}` });
    // The FK on profiles.id ... on delete cascade handles the profile
    // row automatically. Belt-and-braces: clean up explicitly in case
    // the cascade ever changes.
    await admin.from('profiles').delete().eq('id', targetId).catch(() => {});
    res.json({ id: targetId, deleted: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/users/:id/reset-password', requirePermission('settings'), async (req, res) => {
  try {
    const targetId = String(req.params.id);
    if (targetId === req.user.id) {
      return res.status(403).json({ error: 'use the regular sign-in flow to change your own password' });
    }
    const admin = requireAdminClient();
    // Lookup first so we can refuse to reset the owner's password
    // through this API (owner-only flow: Supabase dashboard).
    const { data: existing } = await admin
      .from('profiles')
      .select('role')
      .eq('id', targetId)
      .maybeSingle();
    if (existing?.role === OWNER_ROLE) {
      return res.status(403).json({ error: "the owner's password must be reset via the Supabase dashboard" });
    }
    const password = String(req.body?.password || '');
    const passwordErr = validatePassword(password);
    if (passwordErr) return res.status(400).json({ error: passwordErr });

    const { error } = await admin.auth.admin.updateUserById(targetId, { password });
    if (error) return res.status(500).json({ error: `auth update: ${error.message}` });
    res.json({ id: targetId, ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/users/:id/deactivate', requirePermission('settings'), async (req, res) => {
  try {
    const targetId = String(req.params.id);
    if (targetId === req.user.id) {
      return res.status(403).json({ error: 'you cannot deactivate your own account' });
    }
    const admin = requireAdminClient();
    const { data: existing } = await admin
      .from('profiles')
      .select('role')
      .eq('id', targetId)
      .maybeSingle();
    if (existing?.role === OWNER_ROLE) {
      return res.status(403).json({ error: 'the owner account cannot be deactivated' });
    }
    const { error: banErr } = await admin.auth.admin.updateUserById(targetId, {
      ban_duration: DEACTIVATE_BAN_DURATION,
    });
    if (banErr) return res.status(500).json({ error: `auth ban: ${banErr.message}` });
    const nowIso = new Date().toISOString();
    const { error: updErr } = await admin
      .from('profiles')
      .update({ deactivated_at: nowIso })
      .eq('id', targetId);
    if (updErr) return res.status(500).json({ error: `profile update: ${updErr.message}` });
    res.json({ id: targetId, deactivated_at: nowIso });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Companion endpoint for /deactivate — undoes the ban and clears the
// deactivated_at marker. Kept here so the same admin who deactivated
// an account can restore it without dropping into the Supabase
// dashboard.
app.post('/api/users/:id/reactivate', requirePermission('settings'), async (req, res) => {
  try {
    const targetId = String(req.params.id);
    const admin = requireAdminClient();
    const { data: existing } = await admin
      .from('profiles')
      .select('role')
      .eq('id', targetId)
      .maybeSingle();
    if (existing?.role === OWNER_ROLE) {
      // Defensive — owner can't be deactivated, so this branch is
      // unreachable in practice. Belt-and-braces 403 anyway.
      return res.status(403).json({ error: 'owner account is always active' });
    }
    const { error: banErr } = await admin.auth.admin.updateUserById(targetId, {
      ban_duration: 'none',
    });
    if (banErr) return res.status(500).json({ error: `auth unban: ${banErr.message}` });
    const { error: updErr } = await admin
      .from('profiles')
      .update({ deactivated_at: null })
      .eq('id', targetId);
    if (updErr) return res.status(500).json({ error: `profile update: ${updErr.message}` });
    res.json({ id: targetId, deactivated_at: null });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const PORT = Number(process.env.PORT) || 3002;
app.listen(PORT, () => {
  console.log(`Ops Dashboard listening on http://localhost:${PORT}`);
  startBackgroundJobs();
});
