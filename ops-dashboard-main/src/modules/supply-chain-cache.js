// In-memory cache for Supply Chain dashboard responses. Mirrors
// finance-cache.js — same TTL, but the key now includes the
// structured filters (status / country / delayedOnly) so flicking
// between filters reuses cached subsets instead of re-querying.
//
// Search is intentionally NOT in the key. Live-search hits the DB
// every time so an operator typing in the box gets sub-100ms results
// without polluting the cache with a key per character.

const TTL_MS = 30 * 60 * 1000;

const cache = new Map();

function makeKey({ storeScope, period, from, to, status, country, delayedOnly }) {
  return JSON.stringify({
    storeScope: storeScope || 'all',
    period: period || '30d',
    from: from || null,
    to: to || null,
    status: status || 'all',
    country: country || 'all',
    delayedOnly: !!delayedOnly,
  });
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
