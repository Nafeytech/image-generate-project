// Shared Supabase clients for the ops-dashboard server.
//
// Two clients live here:
//
// 1. `supabase` — anon-key client. Public-by-design. Used for things
//    that should respect Row Level Security (RLS) policies — e.g. a
//    user reading their own profile from the browser.
//
// 2. `supabaseAdmin` — service-role-key client. Bypasses RLS. Used
//    SERVER-SIDE ONLY for: verifying JWTs from incoming requests,
//    looking up profiles for role-based auth checks, creating users
//    via the admin API in scripts/setup-admin.js. NEVER ship this to
//    the browser.
//
// Both are lazily initialised from process.env. Server entry point
// (src/server.js) and scripts that load dotenv have the vars set
// before this module is imported.

import { createClient } from "@supabase/supabase-js";

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseAnonKey = process.env.SUPABASE_ANON_KEY;
const supabaseServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!supabaseUrl || !supabaseAnonKey) {
  throw new Error(
    "Supabase config missing — set SUPABASE_URL and SUPABASE_ANON_KEY in .env (see .env.example)",
  );
}

export const supabase = createClient(supabaseUrl, supabaseAnonKey);

// supabaseAdmin is optional at import time. Routes that need it
// (auth middleware, setup-admin script) check for null and surface a
// clear error so the operator knows what to add to .env.
export const supabaseAdmin = supabaseServiceRoleKey
  ? createClient(supabaseUrl, supabaseServiceRoleKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    })
  : null;

export function requireAdminClient() {
  if (!supabaseAdmin) {
    throw new Error(
      "SUPABASE_SERVICE_ROLE_KEY is not set — required for server-side auth and the setup-admin script. Add it to .env (see .env.example).",
    );
  }
  return supabaseAdmin;
}
