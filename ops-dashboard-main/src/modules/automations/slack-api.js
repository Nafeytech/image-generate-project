// Slack Web API read helpers — for now just one: fetch the list of
// conversations the bot can post into. The Automations tab uses this
// to populate the per-card channel dropdowns.
//
// We use `conversations.list` rather than `users.conversations` because
// the latter ADDITIONALLY requires the `users:read` scope (on top of
// `channels:read` / `groups:read`). conversations.list only needs the
// channel-type scopes themselves and is the cheaper path to "what
// channels can this bot see?" — we filter client-side by `is_member`
// since the bot can only post into channels it has joined.
//
// Required Slack bot scopes:
//   channels:read   — public channels
//   groups:read     — private channels (optional; drop if you don't
//                     need private-channel selection)
//
// Slack errors are surfaced verbatim, including the `needed` and
// `provided` fields it returns for `missing_scope` so the operator
// can see exactly which scope to add without re-reading docs.

const SLACK_API = "https://slack.com/api";
const PAGE_LIMIT = 200;
const MAX_PAGES = 10;

// 1-hour in-memory cache per result set. The dashboard's Refresh
// button passes ?refresh=1 to bust the cache when the operator
// wants to see new channels/users without waiting for TTL.
const CACHE_TTL_MS = 60 * 60 * 1000;
let _channelsCache = null; // { data, expiresAt }
let _usersCache = null;

// Convert a Headers object to a plain object for logging. Headers
// is iterable but doesn't JSON-stringify usefully on its own.
function headersToObject(headers) {
  const out = {};
  try {
    for (const [k, v] of headers.entries()) out[k] = v;
  } catch { /* old Node Headers shape — best-effort */ }
  return out;
}

async function slackGet(endpoint, params) {
  const token = process.env.SLACK_BOT_TOKEN;
  if (!token) throw new Error("SLACK_BOT_TOKEN is not set");
  const url = `${SLACK_API}/${endpoint}?${params.toString()}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  // Slack always returns HTTP 200 even for application-level errors;
  // the real status lives in body.ok / body.error. We log on any
  // non-ok body OR any non-200 HTTP — both are debug-worthy.
  const body = await res.json().catch(async () => {
    // Body wasn't JSON — try reading as text so we can still log it.
    const text = await res.text().catch(() => "(unreadable)");
    return { ok: false, error: "non_json_response", raw: text };
  });

  if (!res.ok || !body?.ok) {
    const headers = headersToObject(res.headers);
    const errPayload = {
      endpoint,
      http_status: res.status,
      http_status_text: res.statusText,
      slack_error: body?.error,
      slack_needed: body?.needed,         // scope Slack says you're missing
      slack_provided: body?.provided,     // scopes Slack thinks the token has
      slack_warning: body?.warning,
      response_metadata: body?.response_metadata,
      ratelimit_remaining: headers["x-rate-limit-remaining"],
      ratelimit_reset: headers["x-rate-limit-reset"],
      x_oauth_scopes: headers["x-oauth-scopes"],
      x_accepted_oauth_scopes: headers["x-accepted-oauth-scopes"],
      body_excerpt: typeof body === "object" ? body : String(body).slice(0, 500),
    };
    console.error(`[slack-api] ${endpoint} failed:`, JSON.stringify(errPayload, null, 2));
    let message = `Slack ${endpoint} failed: ${body?.error || `HTTP ${res.status}`}`;
    if (body?.error === "missing_scope") {
      message += ` — needed=${body.needed || "?"}, provided=${body.provided || "?"}`;
    }
    if (body?.error === "not_authed" || body?.error === "invalid_auth") {
      message += " — check SLACK_BOT_TOKEN in .env";
    }
    const err = new Error(message);
    err.slackPayload = errPayload;
    throw err;
  }
  return body;
}

export async function listMyChannels({ forceRefresh = false } = {}) {
  if (!forceRefresh && _channelsCache && _channelsCache.expiresAt > Date.now()) {
    return _channelsCache.data;
  }
  const out = [];
  let cursor;
  let usedFallback = false;

  for (let page = 0; page < MAX_PAGES; page++) {
    const params = new URLSearchParams({
      types: "public_channel,private_channel",
      exclude_archived: "true",
      limit: String(PAGE_LIMIT),
    });
    if (cursor) params.set("cursor", cursor);

    let body;
    try {
      body = await slackGet("conversations.list", params);
    } catch (primaryErr) {
      // If conversations.list itself misses a scope, fall back to
      // users.conversations as a last resort — it sometimes works with
      // a different scope mix (e.g. legacy classic apps). We tag the
      // fallback so the operator can see which call actually returned
      // the channels.
      if (page === 0 && primaryErr.slackPayload?.slack_error === "missing_scope") {
        console.warn(
          `[slack-api] conversations.list missing_scope — trying users.conversations fallback`,
        );
        try {
          body = await slackGet("users.conversations", params);
          usedFallback = true;
        } catch (fallbackErr) {
          // Re-throw the ORIGINAL error since it's the more relevant
          // one (conversations.list is the documented path).
          throw primaryErr;
        }
      } else {
        throw primaryErr;
      }
    }

    for (const c of body.channels || []) {
      // Both endpoints expose `is_member`. For private channels the
      // bot can only see what it has joined, so is_member is true.
      // For public, we filter out channels the bot can't post into.
      if (!c.is_member) continue;
      out.push({ id: c.id, name: c.name, is_private: Boolean(c.is_private) });
    }
    cursor = body.response_metadata?.next_cursor;
    if (!cursor) break;
  }

  out.sort((a, b) => a.name.localeCompare(b.name));
  console.log(
    `[slack-api] listMyChannels returned ${out.length} channel(s)` +
    (usedFallback ? " (via users.conversations fallback)" : ""),
  );
  _channelsCache = { data: out, expiresAt: Date.now() + CACHE_TTL_MS };
  return out;
}

// Workspace member list for the "Tag people" pickers. Filters out
// bots, deactivated accounts, and the Slackbot system user — only
// real humans the operator might want to @-mention.
//
// Required Slack bot scope: users:read
//
// Each returned record carries three name fields because Slack
// exposes them inconsistently: display_name is set by the user in
// their profile (may be empty), real_name is the legal/full name,
// `name` is the historical login. The UI picks the most specific
// non-empty one for display.
export async function listUsers({ forceRefresh = false } = {}) {
  if (!forceRefresh && _usersCache && _usersCache.expiresAt > Date.now()) {
    return _usersCache.data;
  }
  const out = [];
  let cursor;

  for (let page = 0; page < MAX_PAGES; page++) {
    const params = new URLSearchParams({ limit: String(PAGE_LIMIT) });
    if (cursor) params.set("cursor", cursor);
    const body = await slackGet("users.list", params);
    for (const m of body.members || []) {
      if (m.deleted) continue;
      if (m.is_bot) continue;
      if (m.id === "USLACKBOT") continue;
      const profile = m.profile || {};
      out.push({
        id: m.id,
        name: m.name,
        real_name: profile.real_name || m.real_name || "",
        display_name: profile.display_name || "",
      });
    }
    cursor = body.response_metadata?.next_cursor;
    if (!cursor) break;
  }

  // Sort by the same field the UI will display (display_name fall
  // through real_name fall through name) for predictable ordering.
  out.sort((a, b) => {
    const an = a.display_name || a.real_name || a.name || "";
    const bn = b.display_name || b.real_name || b.name || "";
    return an.localeCompare(bn);
  });
  console.log(`[slack-api] listUsers returned ${out.length} member(s)`);
  _usersCache = { data: out, expiresAt: Date.now() + CACHE_TTL_MS };
  return out;
}
