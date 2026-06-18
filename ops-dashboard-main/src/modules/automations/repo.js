// Supabase CRUD wrapper for the automations + automation_logs tables.
// Everything in here runs server-side with the service-role client so
// it bypasses RLS — there is no scenario where a browser hits these
// tables directly. The API layer in src/server.js is what gates access
// by role (admin-only).

import { requireAdminClient } from "../../lib/supabase.js";

const AUTOMATIONS = "automations";
const LOGS = "automation_logs";

export async function listAutomations() {
  const supabase = requireAdminClient();
  const { data, error } = await supabase
    .from(AUTOMATIONS)
    .select("id, name, description, handler, schedule, status, last_run, last_result, config, created_at")
    .order("created_at", { ascending: true });
  if (error) throw new Error(`listAutomations: ${error.message}`);
  return data || [];
}

export async function getAutomation(id) {
  const supabase = requireAdminClient();
  const { data, error } = await supabase
    .from(AUTOMATIONS)
    .select("id, name, description, handler, schedule, status, last_run, last_result, config, created_at")
    .eq("id", id)
    .maybeSingle();
  if (error) throw new Error(`getAutomation: ${error.message}`);
  return data;
}

export async function setStatus(id, status) {
  if (!["active", "paused", "error"].includes(status)) {
    throw new Error(`Invalid status: ${status}`);
  }
  const supabase = requireAdminClient();
  const { error } = await supabase
    .from(AUTOMATIONS)
    .update({ status })
    .eq("id", id);
  if (error) throw new Error(`setStatus: ${error.message}`);
}

export async function setConfig(id, config) {
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    throw new Error("setConfig: config must be a JSON object");
  }
  const supabase = requireAdminClient();
  const { error } = await supabase
    .from(AUTOMATIONS)
    .update({ config })
    .eq("id", id);
  if (error) throw new Error(`setConfig: ${error.message}`);
}

export async function recordRunResult(id, result, message, durationMs) {
  if (!["success", "failed"].includes(result)) {
    throw new Error(`Invalid result: ${result}`);
  }
  const supabase = requireAdminClient();
  // Update the parent row's last_run + last_result so the UI summary
  // doesn't have to join.
  const { error: updErr } = await supabase
    .from(AUTOMATIONS)
    .update({ last_run: new Date().toISOString(), last_result: result })
    .eq("id", id);
  if (updErr) throw new Error(`recordRunResult update: ${updErr.message}`);

  const { error: logErr } = await supabase.from(LOGS).insert({
    automation_id: id,
    result,
    message: message ?? null,
    duration_ms: durationMs ?? null,
  });
  if (logErr) throw new Error(`recordRunResult insert: ${logErr.message}`);
}

export async function getRecentLogs(id, limit = 50) {
  const supabase = requireAdminClient();
  const { data, error } = await supabase
    .from(LOGS)
    .select("id, ran_at, result, message, duration_ms")
    .eq("automation_id", id)
    .order("ran_at", { ascending: false })
    .limit(limit);
  if (error) throw new Error(`getRecentLogs: ${error.message}`);
  return data || [];
}

export async function getAllRecentLogStats(sinceIso) {
  const supabase = requireAdminClient();
  const { data, error } = await supabase
    .from(LOGS)
    .select("result")
    .gte("ran_at", sinceIso);
  if (error) throw new Error(`getAllRecentLogStats: ${error.message}`);
  let success = 0, failed = 0;
  for (const row of data || []) {
    if (row.result === "success") success += 1;
    else if (row.result === "failed") failed += 1;
  }
  return { success, failed, total: success + failed };
}
