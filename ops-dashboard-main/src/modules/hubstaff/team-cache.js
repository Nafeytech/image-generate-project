// In-memory cache for the Home Team widget. Lives in its own module
// so server.js + the scheduler can both touch it without a circular
// import.
//
// TTL is intentionally generous (5 min) because:
//   - The underlying data only changes when the 15-min Hubstaff sync
//     runs, so 5-min staleness is by construction lower than the
//     sync cadence.
//   - The cache is pre-warmed after every successful sync (boot +
//     15-min ticks), so in steady state every Home page load hits
//     warm cache.
//
// `getCached()` returns null on miss; callers compute fresh and call
// `setCached()`. `bust()` clears the cache after a manual sync so
// the operator sees their force-pull immediately.

import { buildTeamTodayOverview } from './team-aggregator.js';

const TTL_MS = 5 * 60 * 1000;
let entry = null; // { payload, expires }

export function getCachedTeamToday() {
  if (!entry) return null;
  if (Date.now() >= entry.expires) return null;
  return entry.payload;
}

export function setCachedTeamToday(payload) {
  entry = { payload, expires: Date.now() + TTL_MS };
}

export function bustTeamTodayCache() {
  entry = null;
}

// Convenience: compute + cache in one call. Used by the scheduler
// after each successful Hubstaff sync so the Home widget never
// renders against a cold cache.
export async function prewarmTeamToday() {
  try {
    const overview = await buildTeamTodayOverview();
    setCachedTeamToday(overview);
    return overview;
  } catch (err) {
    console.warn(`[team] pre-warm failed: ${err.message}`);
    return null;
  }
}
