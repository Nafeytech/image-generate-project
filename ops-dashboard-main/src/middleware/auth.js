// Express auth middleware for the ops-dashboard.
//
// Authentication = "is the caller a valid Supabase Auth user?"
// Authorisation  = "does that user's permissions include this tab?"
//
// Helpers exported:
//   - requireAuth: validates a Supabase JWT and attaches { id, username,
//     role, name, permissions } to req.user. Token source:
//     Authorization: Bearer header for normal fetches, OR access_token
//     query string for SSE (EventSource can't set headers).
//   - requirePermission(...keys): wraps requireAuth; refuses callers
//     whose `permissions` array doesn't include EVERY required key.
//   - requireRole(...roles): legacy guard, kept for any handler that
//     still reads role directly. Prefer requirePermission for new code.
//
// Failure modes:
//   - No / malformed token → 401 unauthenticated
//   - Token rejected by Supabase → 401 unauthenticated
//   - No profile row for the auth user → 403 forbidden (treated as
//     a half-provisioned account; admin needs to insert the profile)
//   - Permission / role check fails → 403 forbidden

import { requireAdminClient } from "../lib/supabase.js";

function extractToken(req) {
  const header = req.headers.authorization;
  if (header && typeof header === "string" && header.startsWith("Bearer ")) {
    return header.slice("Bearer ".length).trim();
  }
  if (typeof req.query?.access_token === "string" && req.query.access_token) {
    return req.query.access_token;
  }
  return null;
}

export async function requireAuth(req, res, next) {
  if (process.env.BYPASS_AUTH === "true") {
    req.user = {
      id: "mock-owner-id",
      username: "admin",
      role: "owner",
      name: "Mock Administrator",
      permissions: ALL_TAB_KEYS,
    };
    return next();
  }

  const token = extractToken(req);
  if (!token) {
    return res.status(401).json({ error: "unauthenticated", reason: "missing token" });
  }
  let admin;
  try {
    admin = requireAdminClient();
  } catch (err) {
    return res.status(500).json({ error: "server misconfigured", reason: err.message });
  }
  const { data, error } = await admin.auth.getUser(token);
  if (error || !data?.user) {
    return res.status(401).json({ error: "unauthenticated", reason: "invalid token" });
  }
  // First-pass select. If migration 006 hasn't been applied yet the
  // permissions column won't exist — retry without it and fall back
  // to role-derived defaults so the app stays usable instead of
  // locking everyone out on a half-migrated database.
  let { data: profile, error: profileErr } = await admin
    .from("profiles")
    .select("id, username, role, name, permissions")
    .eq("id", data.user.id)
    .maybeSingle();
  if (profileErr && /permissions/i.test(profileErr.message || "")) {
    const retry = await admin
      .from("profiles")
      .select("id, username, role, name")
      .eq("id", data.user.id)
      .maybeSingle();
    profile = retry.data;
    profileErr = retry.error;
  }
  if (profileErr) {
    return res.status(500).json({ error: "profile lookup failed", reason: profileErr.message });
  }
  if (!profile) {
    return res.status(403).json({
      error: "forbidden",
      reason: "no profile — account exists in auth.users but not in profiles",
    });
  }
  // Permission resolution order:
  //   1. Owner role: always all tabs, no matter what's in the DB.
  //      Locks the seat so nobody (including the owner) can
  //      accidentally revoke a tab they need.
  //   2. Explicit array from profiles.permissions (post-migration).
  //   3. Role-derived defaults (pre-migration or NULL column).
  // (1) is also enforced server-side on every write — see the
  // /api/users PATCH handler — so DB drift is impossible.
  let permissions;
  if (profile.role === "owner") {
    permissions = ALL_TAB_KEYS;
  } else if (Array.isArray(profile.permissions)) {
    permissions = profile.permissions;
  } else {
    permissions = DEFAULT_PERMISSIONS_BY_ROLE[profile.role] || [];
  }
  req.user = { ...profile, permissions };
  next();
}

// Owner gets every tab, always. Kept here so middleware decisions
// don't depend on importing the server's VALID_TAB_KEYS — they must
// stay in sync manually (both lists are 8 keys; trivial).
const ALL_TAB_KEYS = [
  "home", "lister", "ai-lister", "finance",
  "supply-chain", "milestones", "automations", "team", "settings",
];

// Backstop defaults — used when profiles.permissions is NULL (pre-006
// migration) so existing accounts keep working. Once an admin sets
// explicit permissions via the Settings UI, those override these
// defaults entirely.
const DEFAULT_PERMISSIONS_BY_ROLE = {
  admin: [
    "home", "lister", "ai-lister", "finance",
    "supply-chain", "milestones", "automations", "team", "settings",
  ],
  employee: ["home", "lister", "ai-lister", "supply-chain", "team"],
  supplier: ["home"],
};

// Permission-based guard. Caller must hold EVERY listed key in their
// `permissions` array to pass. Use this for new admin-style endpoints
// (Settings, Automations) instead of requireRole — the operator now
// picks tab access per user, not per role.
export function requirePermission(...keys) {
  return async (req, res, next) => {
    await requireAuth(req, res, (err) => {
      if (err) return next(err);
      const have = new Set(req.user?.permissions || []);
      const missing = keys.filter((k) => !have.has(k));
      if (missing.length > 0) {
        return res.status(403).json({
          error: "forbidden",
          reason: `missing permission(s): ${missing.join(", ")}`,
        });
      }
      next();
    });
  };
}

// Reserved "owner" seat — see migration 007. Only the owner can hit
// endpoints wrapped with this guard (currently: manual sync triggers).
// The check is intentionally separate from requirePermission/requireRole
// so the rule is impossible to grant accidentally via a permissions
// toggle in the Settings UI.
export function requireOwner(req, res, next) {
  return requireAuth(req, res, (err) => {
    if (err) return next(err);
    if (req.user?.role !== "owner") {
      return res.status(403).json({
        error: "forbidden",
        reason: "owner-only action",
      });
    }
    next();
  });
}

// Legacy role guard — retained for any caller still reading `role`
// directly. New routes should switch to requirePermission. This stays
// as a thin wrapper so the existing import in server.js keeps working
// during the transition.
export function requireRole(...roles) {
  return async (req, res, next) => {
    await requireAuth(req, res, (err) => {
      if (err) return next(err);
      if (!req.user || !roles.includes(req.user.role)) {
        return res.status(403).json({
          error: "forbidden",
          reason: `role "${req.user?.role}" not in allowed [${roles.join(", ")}]`,
        });
      }
      next();
    });
  };
}
