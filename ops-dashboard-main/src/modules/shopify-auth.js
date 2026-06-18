// Shopify Client Credentials Grant — same pattern as the lamp-listing-pipeline,
// extended with a per-store cache (keyed by envPrefix) so we can hold tokens
// for multiple stores in one process. Tokens are valid for 24h; we refresh
// 5 minutes before expiry.

const TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const REFRESH_BUFFER_MS = 5 * 60 * 1000;

const tokenCache = new Map();

export async function getAccessToken({ envPrefix, storeSlug }) {
  if (!envPrefix) {
    throw new Error(
      `Store '${storeSlug || 'unknown'}' has no envPrefix in config.json`,
    );
  }

  const cached = tokenCache.get(envPrefix);
  if (cached && Date.now() < cached.expiresAt - REFRESH_BUFFER_MS) {
    return { token: cached.token, shopUrl: cached.shopUrl };
  }

  const { shopUrl, clientId, clientSecret } = readEnv(envPrefix, storeSlug);

  const res = await fetch(`https://${shopUrl}/admin/oauth/access_token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: clientId,
      client_secret: clientSecret,
    }).toString(),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    if (res.status === 400 || res.status === 401) {
      throw new Error(
        `Shopify rejected Client Credentials Grant for store '${storeSlug}' ` +
          `(HTTP ${res.status}). Check ${envPrefix}_CLIENT_ID / ${envPrefix}_CLIENT_SECRET ` +
          `and that the custom app has the write_products scope. Response: ${truncate(body, 400)}`,
      );
    }
    throw new Error(
      `Failed to fetch Shopify access token for store '${storeSlug}' (HTTP ${res.status}): ${truncate(body, 400)}`,
    );
  }

  const data = await res.json();
  if (!data || typeof data.access_token !== 'string') {
    throw new Error(
      `Shopify token response for store '${storeSlug}' did not contain access_token`,
    );
  }

  tokenCache.set(envPrefix, {
    token: data.access_token,
    shopUrl,
    expiresAt: Date.now() + TOKEN_TTL_MS,
  });

  return { token: data.access_token, shopUrl };
}

export function clearTokenCache() {
  tokenCache.clear();
}

function readEnv(envPrefix, storeSlug) {
  const shopUrl = process.env[`${envPrefix}_URL`];
  const clientId = process.env[`${envPrefix}_CLIENT_ID`];
  const clientSecret = process.env[`${envPrefix}_CLIENT_SECRET`];

  const missing = [];
  if (!shopUrl) missing.push(`${envPrefix}_URL`);
  if (!clientId) missing.push(`${envPrefix}_CLIENT_ID`);
  if (!clientSecret) missing.push(`${envPrefix}_CLIENT_SECRET`);

  if (missing.length) {
    throw new Error(
      `Store '${storeSlug}' is missing env vars: ${missing.join(', ')}. ` +
        `Add them to .env (see .env.example) and restart the server.`,
    );
  }
  return { shopUrl, clientId, clientSecret };
}

function truncate(s, n) {
  if (!s) return '';
  return s.length > n ? s.slice(0, n) + '…' : s;
}
