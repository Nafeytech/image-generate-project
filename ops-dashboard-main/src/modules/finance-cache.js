// In-memory cache for Finance dashboard responses. Fetching orders +
// per-variant inventory cost from Shopify costs many round-trips per
// store, so we hold each unique (storeScope, period, from, to) tuple
// for 30 minutes — long enough to keep flicking between filters cheap,
// short enough that the dashboard never feels stale.
//
// Manual invalidation comes from POST /api/finance/refresh; the entire
// store of cached entries is dropped (simpler than partial keys, and
// "refresh" implies full freshness anyway).

const TTL_MS = 30 * 60 * 1000;

const cache = new Map();

function makeKey({ storeScope, period, from, to }) {
  return JSON.stringify({ storeScope, period, from, to });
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

// Drop everything. Called by POST /api/finance/refresh.
export function clearAll() {
  const count = cache.size;
  cache.clear();
  return count;
}

// Telemetry helper — exposed for future debugging endpoints.
export function inspect() {
  return {
    size: cache.size,
    keys: [...cache.keys()],
    ttlMs: TTL_MS,
  };
}
