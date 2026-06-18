// Background scheduler that keeps the SQLite cache fresh and, on top
// of that, drives two milestone-related side jobs:
//
//   1. After every successful per-store sync (bulk or incremental)
//      the milestone detector scans that store's line_items and
//      writes any newly-crossed milestone events.
//
//   2. A weekly cron sends the milestone digest to Slack — Monday
//      09:00 Europe/Amsterdam by default. Sits next to the sync
//      timer; both unref'd so the process exits cleanly.
//
// Two phases for the sync side:
//   - bootstrap(stores)    — once, at server startup. Per store: if
//     the cache has zero orders or no sync_state entry → bulk sync;
//     otherwise → incremental. Runs in parallel across stores so the
//     four-store fan-out is bounded by the slowest single store, not
//     the sum.
//
//   - start(stores, intervalMs) — sets up a setInterval that fires
//     incrementalSync per store every 15 minutes. isInFlight check in
//     shopify-sync skips the call if a previous tick (or a manual
//     trigger) is still running. Also arms the weekly Slack digest.
//
// The scheduler intentionally never throws — every per-store run is
// wrapped in a try/catch, and errors are logged + recorded on
// sync_state so the UI surfaces them. A single failing store must
// never break the others' refresh cadence.

import cron from 'node-cron';

import { bulkSync, incrementalSync, isInFlight } from './shopify-sync.js';
import { getSupabaseSyncState, getOrderCountSupabase } from './supabase-repo.js';
import { detectMilestonesForStore } from '../milestone-detector.js';
import { sendWeeklyDigest } from '../milestone-digest.js';
import { warmCacheForStore as warmParcelWillCache, isConfigured as parcelwillConfigured } from '../parcelwill.js';
import { runHubstaffSync } from '../hubstaff/sync.js';
import { prewarmTeamToday } from '../hubstaff/team-cache.js';

const DEFAULT_INTERVAL_MS = 15 * 60 * 1000;
const WEEKLY_DIGEST_CRON = '0 9 * * 1';   // Mon 09:00 in the configured tz
const WEEKLY_DIGEST_TZ = 'Europe/Amsterdam';

let timer = null;
let digestCronTask = null;

// Run the right kind of sync for every store, in parallel. Used at
// boot and exposed for tests / manual triggers.
export async function bootstrap(stores) {
  const ready = stores.filter(isReady);
  if (ready.length === 0) {
    console.log('[sync] no stores with valid Shopify credentials — scheduler idle');
  } else {
    console.log(`[sync] bootstrap: kicking off sync for ${ready.length} store(s)`);
  }
  // Hubstaff runs in parallel with the per-store Shopify syncs. It
  // doesn't share rate-limit budgets or table writes with anything
  // else, so there's no benefit to ordering the calls.
  const [results] = await Promise.all([
    Promise.all(ready.map(async (cfg) => syncOneSafely(cfg, await decideKind(cfg.slug)))),
    runHubstaffSyncSafely(),
  ]);
  return results;
}

// Wrapper that swallows + logs Hubstaff sync errors. Mirrors the
// syncOneSafely pattern — Hubstaff hiccups must never break the
// rest of the scheduler. Pre-warms the /api/team/today cache so the
// Home widget renders instantly on the next page load.
async function runHubstaffSyncSafely() {
  try {
    const result = await runHubstaffSync();
    if (result.skipped === 'no-refresh-token') {
      // First-run before HUBSTAFF_REFRESH_TOKEN is set. Stay quiet
      // so the log isn't noisy every 15 min until the operator
      // configures it.
      return result;
    }
    console.log(
      `[hubstaff] sync complete — ${result.membersUpserted} member(s), ${result.activitiesUpserted} activity row(s), window ${result.rangeFrom} → ${result.rangeTo}`,
    );
    // Pre-warm the Home Team widget cache so the next page load
    // skips the ~600-1600ms cold path.
    await prewarmTeamToday();
    return result;
  } catch (err) {
    console.warn(`[hubstaff] sync failed: ${err.message}`);
    return { error: err.message };
  }
}

export function start(stores, intervalMs = DEFAULT_INTERVAL_MS) {
  stop(); // safe to call multiple times — restart cleanly with current store list
  timer = setInterval(() => {
    const ready = stores.filter(isReady);
    for (const cfg of ready) {
      if (isInFlight(cfg.slug)) continue; // a long sync from previous tick still running
      // Fire-and-forget: each store's sync is independent. Errors land
      // in sync_state.last_error and are logged inside syncOneSafely.
      syncOneSafely(cfg, 'incremental');
    }
    // Hubstaff is org-wide, not per-store. One pull per tick is plenty
    // — daily activities only change a few hundred rows per 15 min,
    // and the API rate limit (1000/hr) leaves us miles of headroom.
    runHubstaffSyncSafely();
  }, intervalMs);
  // Keep the event loop alive for the scheduler — the HTTP server is
  // the primary reason to stay alive, but we ref the timer as well
  // so the process does NOT silently exit if the server is not the
  // only active handle (e.g. during tests or scripts).
  console.log(`[sync] scheduler started (every ${Math.round(intervalMs / 60000)} min)`);

  // Weekly milestone digest — Mon 09:00 Europe/Amsterdam. cron tasks
  // run on their own timer; node-cron handles DST automatically as
  // long as the timezone option is set.
  if (digestCronTask) digestCronTask.stop();
  digestCronTask = cron.schedule(
    WEEKLY_DIGEST_CRON,
    () => {
      sendWeeklyDigest().catch((err) => {
        console.warn(`[milestones] weekly digest: cron run failed (${err.message})`);
      });
    },
    { timezone: WEEKLY_DIGEST_TZ },
  );
  console.log(`[milestones] weekly digest: scheduled for Mon 09:00 ${WEEKLY_DIGEST_TZ}`);
}

export function stop() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  if (digestCronTask) {
    digestCronTask.stop();
    digestCronTask = null;
  }
}

async function decideKind(storeSlug) {
  try {
    const state = await getSupabaseSyncState(storeSlug);
    const everSynced = state?.last_full_sync || state?.last_incremental_sync;
    const orderCount = await getOrderCountSupabase(storeSlug);
    if (!everSynced || orderCount === 0) return 'bulk';
    return 'incremental';
  } catch (err) {
    // If Supabase is briefly unreachable at boot, default to
    // incremental — runSync will short-circuit to bulk anyway if
    // its own state lookup also fails.
    console.warn(`[sync] decideKind(${storeSlug}) failed (${err.message}) — defaulting to incremental`);
    return 'incremental';
  }
}

async function syncOneSafely(cfg, kind) {
  try {
    const fn = kind === 'bulk' ? bulkSync : incrementalSync;
    const result = await fn(cfg);
    // After every successful sync, run the milestone detector for
    // just this store. Synchronous + transactional, so adding it
    // here doesn't slow the next store's sync. Detector failures
    // are logged but never propagated — they can't break the sync
    // cadence.
    try {
      await detectMilestonesForStore(cfg.slug);
    } catch (err) {
      console.warn(`[milestones] detector: ${cfg.slug} failed (${err.message})`);
    }
    // ParcelWill cache warm-up — only for stores with an API key. Keeps
    // parcelpanel_cache rows fresh so dashboard renders never trigger
    // a cold fan-out. Background-only; failures don't break the sync
    // cadence (Supply Chain falls back to the heuristic transparently).
    if (parcelwillConfigured(cfg)) {
      try {
        const stats = await warmParcelWillCache(cfg);
        if (stats.total > 0) {
          console.log(
            `[parcelwill] ${cfg.slug}: cache warm (${stats.alreadyCached}/${stats.total} hit, ${stats.freshlyFetched} re-fetched)`,
          );
        }
      } catch (err) {
        console.warn(`[parcelwill] warm-cache: ${cfg.slug} failed (${err.message})`);
      }
    }
    return result;
  } catch (err) {
    // shopify-sync already logs + writes to sync_state; we just keep
    // the scheduler loop alive.
    return { storeSlug: cfg.slug, kind, error: err.message || String(err) };
  }
}

function isReady(cfg) {
  if (!cfg?.envPrefix) return false;
  return (
    !!process.env[`${cfg.envPrefix}_URL`] &&
    !!process.env[`${cfg.envPrefix}_CLIENT_ID`] &&
    !!process.env[`${cfg.envPrefix}_CLIENT_SECRET`]
  );
}
