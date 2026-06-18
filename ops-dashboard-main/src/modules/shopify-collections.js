// Per-store cache of Shopify collection [{ id, title, handle }] entries.
// Loaded once at server startup (best-effort) and refreshable on demand via
// /api/collections/refresh. Used by collection-resolver in ai_match mode.

import { getAccessToken } from './shopify-auth.js';

const API_VERSION = '2026-04';
const PAGE_SIZE = 250;

const cache = new Map(); // storeSlug → [{ id, title, handle }]

export function getCachedCollections(storeSlug) {
  return cache.get(storeSlug) || null;
}

export function clearCache(storeSlug) {
  if (storeSlug) cache.delete(storeSlug);
  else cache.clear();
}

export async function fetchAvailableCollections(storeConfig) {
  const cached = cache.get(storeConfig.slug);
  if (cached) return cached;
  const list = await loadFromShopify(storeConfig);
  cache.set(storeConfig.slug, list);
  return list;
}

export async function refreshCollections(storeConfig) {
  cache.delete(storeConfig.slug);
  const list = await loadFromShopify(storeConfig);
  cache.set(storeConfig.slug, list);
  return list;
}

async function loadFromShopify(storeConfig) {
  const { token, shopUrl } = await getAccessToken({
    envPrefix: storeConfig.envPrefix,
    storeSlug: storeConfig.slug,
  });

  const all = [];
  let cursor = null;
  let hasNext = true;
  let safety = 50; // hard ceiling: 50 pages × 250 = 12 500 collections

  while (hasNext && safety-- > 0) {
    const query = `query Collections($cursor: String) {
      collections(first: ${PAGE_SIZE}, after: $cursor) {
        edges { cursor node { id title handle } }
        pageInfo { hasNextPage }
      }
    }`;

    let res;
    try {
      res = await fetch(`https://${shopUrl}/admin/api/${API_VERSION}/graphql.json`, {
        method: 'POST',
        headers: {
          'X-Shopify-Access-Token': token,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ query, variables: { cursor } }),
      });
    } catch (err) {
      throw new Error(
        `Shopify GraphQL unreachable for store '${storeConfig.slug}': ${err.message}`,
      );
    }

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(
        `Shopify GraphQL HTTP ${res.status} for store '${storeConfig.slug}': ${truncate(body, 300)}`,
      );
    }

    const data = await res.json();
    if (data.errors) {
      throw new Error(
        `Shopify GraphQL error for store '${storeConfig.slug}': ${truncate(JSON.stringify(data.errors), 300)}`,
      );
    }

    const edges = data?.data?.collections?.edges || [];
    for (const e of edges) {
      all.push({ id: e.node.id, title: e.node.title, handle: e.node.handle });
    }
    hasNext = data?.data?.collections?.pageInfo?.hasNextPage || false;
    cursor = edges.length ? edges[edges.length - 1].cursor : null;
  }

  return all;
}

function truncate(s, n) {
  return !s || s.length <= n ? s : s.slice(0, n) + '…';
}
