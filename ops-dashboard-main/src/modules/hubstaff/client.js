// Hubstaff API client — OAuth2 refresh-token rotation + rate-limited
// request helper.
//
// Auth model:
//   Hubstaff issues a refresh_token (90-day expiry) which we exchange
//   for short-lived access tokens. Critically: every exchange ROTATES
//   the refresh_token, so we MUST persist the new one or we lose
//   access after the next refresh.
//
// Persistence:
//   `hubstaff_oauth_state` singleton row in Supabase. Bootstrap value
//   comes from process.env.HUBSTAFF_REFRESH_TOKEN; subsequent rotations
//   live entirely in the DB so .env can stay stale safely.
//
// Endpoints:
//   POST https://account.hubstaff.com/access_tokens — refresh exchange
//   GET  https://api.hubstaff.com/v2/...            — data endpoints
//
// Rate limit:
//   Hubstaff caps at 1000 req/hour per token (~16.6/min). We enforce
//   a 250ms minimum gap (≈240/min ceiling, plenty of headroom for
//   our 15-min sync). Sustained traffic anywhere near the cap means
//   we're doing something wrong, not that we need a tighter limit.

import { request as undiciRequest } from 'undici';

import { requireAdminClient } from '../../lib/supabase.js';

const TOKEN_ENDPOINT = 'https://account.hubstaff.com/access_tokens';
const API_BASE = 'https://api.hubstaff.com';
const OAUTH_TABLE = 'hubstaff_oauth_state';
const OAUTH_ROW_ID = 'singleton';
const REFRESH_BUFFER_MS = 60 * 1000;      // refresh 60s before expiry
const MIN_CALL_GAP_MS = 250;              // generous safety margin under 1000/hr
const REQUEST_TIMEOUT_MS = 15000;

// In-memory copy of the current access token + its expiry. Re-derived
// on first call after server start, refreshed only when stale. We
// intentionally do NOT cache the refresh token in memory — always
// fetch from the DB so a different process / restart sees the latest
// rotation.
let cachedAccess = { token: null, expiresAt: 0 };
let lastCallAt = 0;

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function readOauthRow() {
  const supabase = requireAdminClient();
  const { data, error } = await supabase
    .from(OAUTH_TABLE)
    .select('refresh_token, access_token, access_expires')
    .eq('id', OAUTH_ROW_ID)
    .maybeSingle();
  if (error) throw new Error(`hubstaff oauth read: ${error.message}`);
  return data || null;
}

async function writeOauthRow({ refreshToken, accessToken, accessExpires }) {
  const supabase = requireAdminClient();
  const { error } = await supabase
    .from(OAUTH_TABLE)
    .upsert({
      id: OAUTH_ROW_ID,
      refresh_token: refreshToken,
      access_token: accessToken,
      access_expires: accessExpires,
      updated_at: new Date().toISOString(),
    });
  if (error) throw new Error(`hubstaff oauth write: ${error.message}`);
}

// Hubstaff refresh tokens are JWT-format: ~500+ chars, two dots,
// base64url segments. Anything shorter is a placeholder or a typo,
// not a real token. Catches `<<REPLACE_ME>>`, `vul_token_hier`,
// `your_token_here`, and similar wishful inputs without needing a
// literal allow-list.
function looksLikeRealToken(s) {
  if (typeof s !== 'string') return false;
  const t = s.trim();
  if (t.length < 40) return false;
  // Real PAT refresh tokens are JWT-shaped (three dot-separated parts).
  // Skip the placeholder check if it doesn't have the structure.
  return t.split('.').length === 3;
}

// Returns the refresh_token to use for the next exchange, plus a hint
// of where it came from (so the refresh path can opt to retry with
// env on a DB-token rejection). Order of preference:
//   1. DB row, IF it looks like a real token
//   2. process.env.HUBSTAFF_REFRESH_TOKEN, IF it looks like a real token
// A stale or placeholder value in the DB is silently bypassed in
// favour of env — handles the "operator just updated .env after the
// migration row was seeded with garbage" case which is otherwise
// invisible.
async function ensureRefreshToken() {
  const row = await readOauthRow();
  const envToken = (process.env.HUBSTAFF_REFRESH_TOKEN || '').trim();
  const rowToken = (row?.refresh_token || '').trim();
  const dbOk = looksLikeRealToken(rowToken);
  const envOk = looksLikeRealToken(envToken);

  if (dbOk) {
    return { token: rowToken, source: 'db' };
  }
  if (envOk) {
    // First-real-token case: also persist into the DB so subsequent
    // rotations have somewhere to land. If the row already exists
    // with a placeholder value, upsert overwrites it.
    await writeOauthRow({
      refreshToken: envToken,
      accessToken: null,
      accessExpires: null,
    });
    return { token: envToken, source: 'env' };
  }
  return { token: null, source: 'none' };
}

export async function isConfigured() {
  // Fast yes/no for callers (scheduler, status endpoints). Returns
  // false silently when neither the DB nor .env carries a token —
  // Hubstaff features just stay dormant in that case.
  try {
    const { token } = await ensureRefreshToken();
    return !!token;
  } catch {
    return false;
  }
}

// Single attempt at exchanging a refresh_token for an access_token.
// Returns the parsed JSON on success, throws on any non-200. Kept
// separate from refreshAccessToken so the wrapper can retry with a
// fallback token when the DB token is rejected.
async function exchangeRefreshToken(refreshToken, source) {
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  }).toString();

  // Debug logging: full request shape (token redacted to its last 6
  // chars) so we can diagnose the next failure mode at a glance —
  // URL, content-type, body length, and which source provided the
  // token (db / env).
  const tokenTail = refreshToken.slice(-6);
  console.log(
    `[hubstaff] POST ${TOKEN_ENDPOINT}  ` +
    `content-type=application/x-www-form-urlencoded  ` +
    `body-len=${body.length}  source=${source}  ` +
    `token-suffix=…${tokenTail}  body-preview="${body.replace(refreshToken, '***')}"`,
  );

  const res = await undiciRequest(TOKEN_ENDPOINT, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
    },
    body,
    headersTimeout: REQUEST_TIMEOUT_MS,
    bodyTimeout: REQUEST_TIMEOUT_MS,
  });
  const text = await res.body.text();
  if (res.statusCode !== 200) {
    console.warn(`[hubstaff] token refresh response: HTTP ${res.statusCode}  body="${text.slice(0, 300)}"`);
    const err = new Error(`hubstaff token refresh: HTTP ${res.statusCode}: ${text.slice(0, 200)}`);
    err.status = res.statusCode;
    err.body = text;
    throw err;
  }
  try { return JSON.parse(text); }
  catch (err) { throw new Error(`hubstaff token refresh: bad JSON (${err.message})`); }
}

// Exchange the refresh_token for a fresh access_token + new
// refresh_token. Persists the new pair to the singleton row. On a
// 4xx with the DB-sourced token, retries once with the env token —
// covers the "operator just replaced HUBSTAFF_REFRESH_TOKEN in .env
// because the DB token was revoked / corrupted" case.
async function refreshAccessToken() {
  const initial = await ensureRefreshToken();
  if (!initial.token) {
    throw new Error('no Hubstaff refresh token configured (set HUBSTAFF_REFRESH_TOKEN in .env)');
  }
  let json;
  let usedSource = initial.source;
  try {
    json = await exchangeRefreshToken(initial.token, initial.source);
  } catch (err) {
    const envToken = (process.env.HUBSTAFF_REFRESH_TOKEN || '').trim();
    const looksLikeReal = envToken.length >= 40 && envToken.split('.').length === 3;
    const canRetryWithEnv =
      initial.source === 'db' &&
      err.status &&
      err.status >= 400 &&
      err.status < 500 &&
      looksLikeReal &&
      envToken !== initial.token;
    if (!canRetryWithEnv) throw err;
    console.warn('[hubstaff] DB token rejected — falling back to .env token');
    json = await exchangeRefreshToken(envToken, 'env-fallback');
    usedSource = 'env-fallback';
  }
  const { access_token: accessToken, refresh_token: newRefreshToken, expires_in: expiresIn } = json;
  if (!accessToken || !newRefreshToken) {
    throw new Error('hubstaff token refresh: missing fields in response');
  }
  const expiresAtIso = new Date(Date.now() + (Number(expiresIn) || 3600) * 1000).toISOString();
  await writeOauthRow({
    refreshToken: newRefreshToken,
    accessToken,
    accessExpires: expiresAtIso,
  });
  cachedAccess = { token: accessToken, expiresAt: new Date(expiresAtIso).getTime() };
  console.log(`[hubstaff] token refresh OK (source=${usedSource})  expires ${expiresAtIso}`);
  return accessToken;
}

export async function getAccessToken() {
  // In-memory hit if still valid (with the refresh buffer applied).
  if (cachedAccess.token && Date.now() + REFRESH_BUFFER_MS < cachedAccess.expiresAt) {
    return cachedAccess.token;
  }
  // DB hit: a sibling worker may have refreshed since our last call.
  const row = await readOauthRow();
  if (row?.access_token && row.access_expires) {
    const exp = new Date(row.access_expires).getTime();
    if (Number.isFinite(exp) && Date.now() + REFRESH_BUFFER_MS < exp) {
      cachedAccess = { token: row.access_token, expiresAt: exp };
      return row.access_token;
    }
  }
  return refreshAccessToken();
}

async function applyRateLimit() {
  const wait = MIN_CALL_GAP_MS - (Date.now() - lastCallAt);
  if (wait > 0) await sleep(wait);
  lastCallAt = Date.now();
}

// Authenticated GET against the Hubstaff v2 API. Path is the bit
// after the base URL (e.g. '/v2/organizations'). Auto-retries once
// on a 401 — covers the edge case where the access token expired
// between our local-clock check and the actual API call.
export async function apiGet(path, { query } = {}) {
  const url = new URL(`${API_BASE}${path}`);
  if (query && typeof query === 'object') {
    for (const [k, v] of Object.entries(query)) {
      if (Array.isArray(v)) {
        for (const item of v) url.searchParams.append(`${k}[]`, String(item));
      } else if (v != null) {
        url.searchParams.set(k, String(v));
      }
    }
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    await applyRateLimit();
    const accessToken = await getAccessToken();
    const res = await undiciRequest(url.toString(), {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        accept: 'application/json',
      },
      headersTimeout: REQUEST_TIMEOUT_MS,
      bodyTimeout: REQUEST_TIMEOUT_MS,
    });
    const text = await res.body.text();
    if (res.statusCode === 401 && attempt === 0) {
      // Force a refresh and retry once.
      cachedAccess = { token: null, expiresAt: 0 };
      await refreshAccessToken();
      continue;
    }
    if (res.statusCode === 429) {
      throw new Error('hubstaff: rate limited (429)');
    }
    if (res.statusCode >= 400) {
      throw new Error(`hubstaff ${path}: HTTP ${res.statusCode}: ${text.slice(0, 200)}`);
    }
    try { return JSON.parse(text); }
    catch (err) { throw new Error(`hubstaff ${path}: bad JSON (${err.message})`); }
  }
  throw new Error(`hubstaff ${path}: retry exhausted`);
}
