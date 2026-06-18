// Hubstaff sync — pulls organisation members + daily activity buckets
// into Supabase. Called from the 15-min scheduler tick (see
// src/modules/sync/scheduler.js) plus on bootstrap.
//
// Volume: a few hundred rows per org per sync. Hubstaff caps response
// pages at 500, so we paginate via `page` until the response is short.
//
// Date window: by default the sync pulls the last 14 days of daily
// activities — wide enough to cover the Payday automation's typical
// "last pay period" lookup, narrow enough that a fully-cold run
// finishes in a single API call per org.

import { apiGet, isConfigured } from './client.js';
import { requireAdminClient } from '../../lib/supabase.js';

const DEFAULT_LOOKBACK_DAYS = 14;
const ACTIVITIES_PAGE_SIZE = 500;

// Cache the organisation ID for the lifetime of the process. Looking
// it up costs one API call and the user almost certainly only has one
// org; refetching on every sync is just noise.
let cachedOrgId = null;

async function resolveOrgId() {
  if (cachedOrgId) return cachedOrgId;
  const { organizations } = await apiGet('/v2/organizations');
  if (!Array.isArray(organizations) || organizations.length === 0) {
    throw new Error('hubstaff: no organisations on this account');
  }
  // First org wins. Most operators only have one; multi-org accounts
  // can opt-in to a HUBSTAFF_ORG_ID env override later if it becomes
  // a real use case.
  if (process.env.HUBSTAFF_ORG_ID) {
    const wanted = String(process.env.HUBSTAFF_ORG_ID);
    const match = organizations.find((o) => String(o.id) === wanted);
    if (!match) {
      throw new Error(`hubstaff: HUBSTAFF_ORG_ID=${wanted} not found in account orgs`);
    }
    cachedOrgId = match.id;
  } else {
    cachedOrgId = organizations[0].id;
  }
  return cachedOrgId;
}

async function fetchMembers(orgId) {
  // Hubstaff /v2/organizations/{id}/members returns membership rows
  // keyed by user_id (older payloads embedded the full user; newer
  // ones just carry IDs). Resolution of name + email happens via
  // fetchUserDetails which hits the /v2/users batch endpoint.
  const { members } = await apiGet(`/v2/organizations/${orgId}/members`);
  return Array.isArray(members) ? members : [];
}

// Hubstaff has no /v2/users batch endpoint — `/v2/users` returns an
// empty body, and we couldn't find an `ids[]` filter that works. So
// we fetch each user individually via /v2/users/{id}. Our rate
// limiter (250ms gap) keeps a 10-person team under 3s; fine for a
// background sync. Errors per-user are swallowed so one broken
// account doesn't break the whole batch.
async function fetchUserDetails(ids) {
  const out = new Map();
  for (const id of ids) {
    try {
      const json = await apiGet(`/v2/users/${id}`);
      const u = json?.user;
      if (u?.id != null) {
        out.set(u.id, { name: u.name, email: u.email, status: u.status });
      }
    } catch (err) {
      console.warn(`[hubstaff] user ${id} details failed: ${err.message}`);
    }
  }
  return out;
}

async function fetchDailyActivities(orgId, { from, to }) {
  // Daily activities endpoint returns one row per user × day × project.
  // tracked is in seconds. Date format must be ISO 'YYYY-MM-DD'.
  const out = [];
  let page = 1;
  for (;;) {
    const json = await apiGet(`/v2/organizations/${orgId}/activities/daily`, {
      query: {
        'date[start]': from,
        'date[stop]': to,
        'page_limit': ACTIVITIES_PAGE_SIZE,
        page,
      },
    });
    const rows = Array.isArray(json?.daily_activities) ? json.daily_activities : [];
    out.push(...rows);
    if (rows.length < ACTIVITIES_PAGE_SIZE) break;
    page += 1;
  }
  return out;
}

// Hubstaff's /activities/daily payload only returns numeric IDs for
// user / project / task — we need a name lookup to denormalise into
// hubstaff_activities.user_name + .project_name. We get user names
// from `members` (already cached); for projects we hit the projects
// endpoint once per sync.
async function fetchProjectNames(orgId) {
  try {
    const { projects } = await apiGet(`/v2/organizations/${orgId}/projects`, {
      query: { status: 'active' },
    });
    const map = new Map();
    for (const p of projects || []) map.set(p.id, p.name);
    return map;
  } catch (err) {
    // Names aren't load-bearing — losing them just means the dashboard
    // shows '(unknown)'. Don't fail the whole sync on a projects-endpoint
    // hiccup.
    console.warn(`[hubstaff] projects lookup failed: ${err.message} — continuing without project names`);
    return new Map();
  }
}

export async function runHubstaffSync({ lookbackDays = DEFAULT_LOOKBACK_DAYS } = {}) {
  if (!(await isConfigured())) {
    return { skipped: 'no-refresh-token' };
  }
  const supabase = requireAdminClient();
  const orgId = await resolveOrgId();

  // 1) Members → upsert into hubstaff_users.
  // Hubstaff's membership rows expose user_id + pay_rate + currency
  // directly; everything else (name, email) needs /v2/users/{id}.
  // Owner accounts are filtered out — they aren't part of the team
  // payroll / hours views and would otherwise show up with no rate
  // and zero hours, just adding noise.
  const allMembers = await fetchMembers(orgId);
  const members = allMembers.filter((m) =>
    m.membership_role !== 'owner' && m.effective_role !== 'organization_owner'
  );
  const userIds = members
    .map((m) => m.user_id ?? m.user?.id ?? m.id ?? null)
    .filter((id) => id != null);
  const userDetailsById = await fetchUserDetails(userIds);
  const memberById = new Map();
  const userRows = members.map((m) => {
    const id = m.user_id ?? m.user?.id ?? m.id;
    if (id == null) return null;
    const details = userDetailsById.get(id) || m.user || m;
    const removedAt = m.removed_at;
    const membershipStatus = m.membership_status || m.status;
    const isActive =
      !removedAt &&
      m.role !== 'removed' &&
      membershipStatus !== 'removed' &&
      details.status !== 'inactive';
    memberById.set(id, details);
    // pay_rate arrives as a string like "3.5" — parseFloat handles
    // both that and the rare numeric form. Owners have no rate set
    // and we leave the column null (the labor-cost calc skips them).
    const rateRaw = m.pay_rate;
    const payRate =
      rateRaw == null || rateRaw === '' ? null : Number(rateRaw);
    return {
      id,
      name: details.name || `User ${id}`,
      email: details.email || null,
      status: isActive ? 'active' : 'inactive',
      pay_rate: Number.isFinite(payRate) ? payRate : null,
      pay_currency: m.currency || details.currency || null,
      updated_at: new Date().toISOString(),
    };
  }).filter(Boolean);
  if (userRows.length > 0) {
    // Try with pay_rate + pay_currency; retry without them if migration
    // 009 hasn't been applied yet so the rest of the sync still wins.
    let usersErr;
    ({ error: usersErr } = await supabase
      .from('hubstaff_users')
      .upsert(userRows, { onConflict: 'id' }));
    if (usersErr && /(pay_rate|pay_currency)/i.test(usersErr.message || '')) {
      const trimmed = userRows.map(({ pay_rate, pay_currency, ...rest }) => rest);
      ({ error: usersErr } = await supabase
        .from('hubstaff_users')
        .upsert(trimmed, { onConflict: 'id' }));
      if (!usersErr) {
        console.warn('[hubstaff] pay_rate/pay_currency columns missing — run db/migration-supabase-009.sql to enable payroll cost.');
      }
    }
    if (usersErr) throw new Error(`hubstaff_users upsert: ${usersErr.message}`);
  }

  // 2) Daily activities → upsert into hubstaff_activities.
  const today = new Date();
  const from = new Date(today);
  from.setUTCDate(today.getUTCDate() - lookbackDays);
  const fromIso = from.toISOString().slice(0, 10);
  const toIso = today.toISOString().slice(0, 10);

  const [activities, projectNames] = await Promise.all([
    fetchDailyActivities(orgId, { from: fromIso, to: toIso }),
    fetchProjectNames(orgId),
  ]);

  // Group: (user_id, date, project_id) → sum tracked + last task name.
  // The endpoint sometimes returns multiple rows for the same bucket
  // when tracked across separate sessions; the table's unique
  // constraint expects them merged.
  const bucketed = new Map();
  for (const a of activities) {
    const uid = a.user_id;
    const date = (a.date || '').slice(0, 10);
    const pid = a.project_id ?? null;
    if (!uid || !date) continue;
    const key = `${uid}|${date}|${pid ?? ''}`;
    const existing = bucketed.get(key);
    const tracked = Number(a.tracked) || 0;
    if (existing) {
      existing.tracked_seconds += tracked;
      existing.task_name = a.task_name || existing.task_name;
    } else {
      const user = memberById.get(uid);
      bucketed.set(key, {
        hubstaff_user_id: uid,
        user_name: user?.name || `User ${uid}`,
        date,
        tracked_seconds: tracked,
        project_name: pid != null ? (projectNames.get(pid) || `Project ${pid}`) : null,
        task_name: a.task_name || null,
        updated_at: new Date().toISOString(),
      });
    }
  }

  const activityRows = [...bucketed.values()];
  if (activityRows.length > 0) {
    const { error: actErr } = await supabase
      .from('hubstaff_activities')
      .upsert(activityRows, { onConflict: 'hubstaff_user_id,date,project_name' });
    if (actErr) throw new Error(`hubstaff_activities upsert: ${actErr.message}`);
  }

  // 3) last_seen per user — most recent date they tracked anything.
  // Saves the Home widget from a second aggregation query.
  const lastSeenByUser = new Map();
  for (const a of activityRows) {
    const prev = lastSeenByUser.get(a.hubstaff_user_id);
    if (!prev || a.date > prev) lastSeenByUser.set(a.hubstaff_user_id, a.date);
  }
  for (const [uid, lastDate] of lastSeenByUser) {
    await supabase
      .from('hubstaff_users')
      .update({ last_seen: `${lastDate}T23:59:59Z`, updated_at: new Date().toISOString() })
      .eq('id', uid);
  }

  return {
    skipped: false,
    orgId,
    membersUpserted: userRows.length,
    activitiesUpserted: activityRows.length,
    rangeFrom: fromIso,
    rangeTo: toIso,
  };
}
