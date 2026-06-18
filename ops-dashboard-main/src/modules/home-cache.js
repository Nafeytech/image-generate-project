// In-memory cache for Home dashboard responses. Same shape and TTL as
// finance-cache.js — every Home request is two SQLite scans plus a
// handful of FX-rate lookups, all locally fast, but flicking the
// period dropdown shouldn't even pay that. 30 minutes is long enough
// for the at-a-glance use case, short enough that newly-synced orders
// land on the dashboard within the next render cycle.
//
// Manual invalidation comes from POST /api/home/refresh; the entire
// store of cached entries is dropped.

const TTL_MS = 30 * 60 * 1000;

const cache = new Map();

function makeKey({ period, from, to }) {
  return JSON.stringify({ period, from, to });
}

export function getCached(params) {
  const key = makeKey(params);
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.cachedAt > TTL_MS) {
    cache.delete(key);
    return null;
  }
  return entry.value;
}

export function setCached(params, value) {
  cache.set(makeKey(params), {
    cachedAt: Date.now(),
    value,
  });
}

export function clearAll() {
  const count = cache.size;
  cache.clear();
  return count;
}
