#!/usr/bin/env node
// One-shot bootstrap for the very first admin account.
//
// Usage:
//   node scripts/setup-admin.js              # username defaults to "stan"
//   node scripts/setup-admin.js <username>   # custom username
//
// What it does:
//  1. Validates SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY are set
//  2. Prompts for a password (echoed as ******, never logged)
//  3. Creates the auth.users row via admin API with email_confirm=true
//     (synthetic email `<username>@ops-dashboard.local` — Supabase
//     requires an email per user but the dashboard never sends mail
//     to it; username is the canonical identifier)
//  4. Inserts the matching profiles row with role='admin'
//  5. Rolls back the auth user if profile insert fails
//
// This script is intentionally NOT importable — it's a one-time
// operator action. Re-running with an existing username errors out.

import "dotenv/config";
import readline from "readline";
import { supabaseAdmin, requireAdminClient } from "../src/lib/supabase.js";

const SYNTHETIC_EMAIL_DOMAIN = "ops-dashboard.local";
const MIN_PASSWORD_LENGTH = 8;

function askPasswordSilent(question) {
  return new Promise((resolve, reject) => {
    process.stdout.write(question);
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");

    // Key bytes in raw mode: \r/\n = Enter, \u0004 = Ctrl+D,
    // \u0003 = Ctrl+C, \u007f = DEL (backspace on Unix/macOS).
    let pwd = "";
    const onData = (key) => {
      if (key === "\r" || key === "\n" || key === "\u0004") {
        cleanup();
        process.stdout.write("\n");
        resolve(pwd);
      } else if (key === "\u0003") {
        cleanup();
        process.stdout.write("\n");
        reject(new Error("aborted"));
      } else if (key === "\u007f" || key === "\b") {
        if (pwd.length > 0) {
          pwd = pwd.slice(0, -1);
          process.stdout.write("\b \b");
        }
      } else {
        pwd += key;
        process.stdout.write("*");
      }
    };
    function cleanup() {
      stdin.removeListener("data", onData);
      stdin.setRawMode(wasRaw);
      stdin.pause();
    }
    stdin.on("data", onData);
  });
}

function askLine(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (ans) => {
      rl.close();
      resolve(ans);
    });
  });
}

// Decode the `role` claim from a Supabase JWT-formatted API key. The
// payload (middle segment of the dot-separated JWT) is base64url. We
// only read the role field — anything else is opaque. Returns null if
// the key is malformed.
function decodeKeyRole(jwt) {
  if (!jwt || typeof jwt !== "string") return null;
  const parts = jwt.split(".");
  if (parts.length !== 3) return null;
  try {
    const payload = Buffer.from(
      parts[1].replace(/-/g, "+").replace(/_/g, "/"),
      "base64",
    ).toString("utf8");
    return JSON.parse(payload)?.role ?? null;
  } catch {
    return null;
  }
}

async function main() {
  requireAdminClient(); // throws with clear message if service role key missing

  // --- Diagnostic: prove we're holding the right key BEFORE we call anything ---
  const url = process.env.SUPABASE_URL;
  const anonKey = process.env.SUPABASE_ANON_KEY;
  const svcKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const anonRole = decodeKeyRole(anonKey);
  const svcRole = decodeKeyRole(svcKey);
  console.log("--- diagnostic ---");
  console.log(`SUPABASE_URL              : ${url || "(unset)"}`);
  console.log(`SUPABASE_ANON_KEY role    : ${anonRole ?? "(unparseable)"}`);
  console.log(`SUPABASE_SERVICE_ROLE_KEY role: ${svcRole ?? "(unparseable)"}`);
  console.log(`anon key length           : ${anonKey?.length ?? 0}`);
  console.log(`service role key length   : ${svcKey?.length ?? 0}`);
  console.log(`keys identical?           : ${anonKey === svcKey}`);
  console.log(`supabaseAdmin client      : ${supabaseAdmin ? "constructed" : "null"}`);
  console.log("------------------\n");
  if (svcRole !== "service_role") {
    console.error(
      `❌ The key in SUPABASE_SERVICE_ROLE_KEY claims role "${svcRole}", not "service_role". ` +
        `Open Supabase → Settings → API and copy the "service_role secret" (NOT the anon/public key). ` +
        `Both keys are JWTs and look almost identical, so it's an easy mix-up.`,
    );
    process.exit(1);
  }
  if (anonKey === svcKey) {
    console.error(
      `❌ SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY hold the same value. ` +
        `That can't be right — they are two different secrets in the Supabase dashboard.`,
    );
    process.exit(1);
  }

  const username = (process.argv[2] || "stan").trim();
  if (!/^[a-z0-9_-]{2,32}$/i.test(username)) {
    console.error(`Invalid username "${username}" — use 2-32 chars, letters/digits/_/- only`);
    process.exit(1);
  }

  console.log(`Setup admin user "${username}"`);
  console.log(`(Synthetic email: ${username}@${SYNTHETIC_EMAIL_DOMAIN})\n`);

  // Refuse to clobber an existing profile.
  const { data: existing, error: lookupErr } = await supabaseAdmin
    .from("profiles")
    .select("id, username, role")
    .eq("username", username)
    .maybeSingle();
  if (lookupErr) {
    console.error(`Profile lookup failed: ${lookupErr.message}`);
    console.error(`Did you run db/profiles.sql in the Supabase SQL editor?`);
    process.exit(1);
  }
  if (existing) {
    console.error(`User "${username}" already exists (role=${existing.role}). Aborting.`);
    process.exit(1);
  }

  let displayName = (await askLine("Display name (optional, ENTER to skip): ")).trim();
  if (!displayName) displayName = null;

  const password = await askPasswordSilent(`Password (min ${MIN_PASSWORD_LENGTH} chars): `);
  if (password.length < MIN_PASSWORD_LENGTH) {
    console.error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`);
    process.exit(1);
  }
  const confirm = await askPasswordSilent("Confirm password:                 ");
  if (password !== confirm) {
    console.error("Passwords do not match");
    process.exit(1);
  }

  const syntheticEmail = `${username}@${SYNTHETIC_EMAIL_DOMAIN}`;

  console.log("Creating auth user…");
  const createResp = await supabaseAdmin.auth.admin.createUser({
    email: syntheticEmail,
    password,
    email_confirm: true,
    user_metadata: { username, role: "admin" },
  });
  const { data: authData, error: authErr } = createResp;
  if (authErr) {
    console.error(`Auth creation failed: ${authErr.message}`);
    console.error("--- full error object ---");
    console.error(
      JSON.stringify(
        {
          message: authErr.message,
          status: authErr.status,
          code: authErr.code,
          name: authErr.name,
          // Some SDK versions expose the raw body under different keys
          body: authErr.body,
          response: authErr.response,
          // AuthApiError type stack
          __proto__: Object.getPrototypeOf(authErr)?.constructor?.name,
        },
        null,
        2,
      ),
    );
    console.error("--- raw createResp ---");
    console.error(JSON.stringify(createResp, null, 2));
    process.exit(1);
  }

  console.log("Inserting profile…");
  // Bootstrap admin gets every tab permission — migration 006 defaults
  // new profiles to permissions = '{}', which would lock the very first
  // account out of everything.
  const ALL_TABS = [
    "home", "lister", "ai-lister", "finance",
    "supply-chain", "milestones", "automations", "team", "settings",
  ];
  const { error: profileErr } = await supabaseAdmin.from("profiles").insert({
    id: authData.user.id,
    username,
    email: null,
    name: displayName,
    role: "admin",
    permissions: ALL_TABS,
  });
  if (profileErr) {
    console.error(`Profile insert failed: ${profileErr.message}`);
    console.error("Rolling back auth user…");
    await supabaseAdmin.auth.admin.deleteUser(authData.user.id);
    process.exit(1);
  }

  console.log(`\n✓ Admin user "${username}" created.`);
  console.log(`  Log in at http://localhost:3002/login.html with username "${username}" + your password.`);
}

main().catch((err) => {
  console.error(`\nFATAL: ${err.message}`);
  process.exit(1);
});
