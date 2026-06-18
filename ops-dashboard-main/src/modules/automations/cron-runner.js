// Cron runner — schedules every active automation via node-cron on
// server boot and tracks the resulting ScheduledTask handles so we
// can pause/resume/manually-invoke them from the API.
//
// Lifecycle:
//   start()        — call once at server boot. Loads all rows from the
//                    automations table; for each row with status='active'
//                    it schedules a node-cron job. Inactive rows are
//                    tracked but not scheduled.
//   onStatusChange(id, status) — call from the toggle endpoint after
//                    persisting the new status. Schedules or cancels
//                    accordingly.
//   runOnce(id)    — manual trigger from the run-now endpoint.
//   stats()        — counts of {active, paused, scheduled, errored}
//                    for the KPI widget.
//
// On every run (scheduled OR manual):
//   1. Look up handler by automations.handler via registry.js
//   2. Invoke handler.run() inside a try/catch
//   3. Record success/failure into automation_logs + update parent row
//
// node-cron uses standard 5-field cron: m h dom mon dow. Timezone is
// Europe/Amsterdam to match Slack working-hours expectations.

import cron from "node-cron";
import { listAutomations, getAutomation, recordRunResult } from "./repo.js";
import { getHandler } from "./registry.js";

const TZ = "Europe/Amsterdam";

// Map of automation id -> { task: cron.ScheduledTask, schedule: string }
const scheduled = new Map();

function scheduleOne(automation) {
  const handlerMod = getHandler(automation.handler);
  if (!handlerMod) {
    console.error(
      `[automations] no handler registered for "${automation.handler}" ` +
      `(automation "${automation.name}", id=${automation.id})`,
    );
    return false;
  }
  if (!cron.validate(automation.schedule)) {
    console.error(
      `[automations] invalid cron expression "${automation.schedule}" ` +
      `for "${automation.name}" — skipping`,
    );
    return false;
  }
  const task = cron.schedule(
    automation.schedule,
    () => runHandler(automation.id, "scheduled"),
    { scheduled: true, timezone: TZ },
  );
  scheduled.set(automation.id, { task, schedule: automation.schedule });
  console.log(
    `[automations] scheduled "${automation.name}" (${automation.handler}) → ${automation.schedule} ${TZ}`,
  );
  return true;
}

function cancelOne(id) {
  const entry = scheduled.get(id);
  if (!entry) return false;
  try { entry.task.stop(); } catch { /* node-cron .stop is idempotent */ }
  scheduled.delete(id);
  return true;
}

async function runHandler(id, trigger /* 'scheduled' | 'manual' */) {
  const tStart = Date.now();
  let automation;
  try {
    automation = await getAutomation(id);
  } catch (err) {
    console.error(`[automations] failed to load automation ${id}: ${err.message}`);
    return;
  }
  if (!automation) {
    console.warn(`[automations] no row for ${id} (was it deleted?) — skipping`);
    cancelOne(id);
    return;
  }
  const handlerMod = getHandler(automation.handler);
  if (!handlerMod) {
    await recordRunResult(id, "failed", `no handler "${automation.handler}"`, Date.now() - tStart);
    return;
  }
  try {
    const result = await handlerMod.run({ automation });
    const message =
      result && typeof result === "object" && typeof result.message === "string"
        ? result.message
        : `OK (${trigger})`;
    await recordRunResult(id, "success", message, Date.now() - tStart);
    console.log(`[automations] ✓ "${automation.name}" (${trigger}) — ${message}`);
  } catch (err) {
    const message = `${trigger} run failed: ${err.message}`;
    await recordRunResult(id, "failed", message, Date.now() - tStart);
    console.error(`[automations] ✗ "${automation.name}" (${trigger}) — ${err.message}`);
  }
}

// ---------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------

export async function start() {
  let automations;
  try {
    automations = await listAutomations();
  } catch (err) {
    console.error(
      `[automations] cron runner could not load automations: ${err.message}\n` +
      `If you haven't run db/automations.sql in Supabase yet, do that first.`,
    );
    return { scheduled: 0, skipped: 0 };
  }
  let scheduledCount = 0;
  let skippedCount = 0;
  for (const automation of automations) {
    if (automation.status === "active") {
      if (scheduleOne(automation)) scheduledCount += 1;
      else skippedCount += 1;
    } else {
      skippedCount += 1;
    }
  }
  console.log(
    `[automations] cron runner started — ${scheduledCount} scheduled, ${skippedCount} paused/skipped`,
  );
  return { scheduled: scheduledCount, skipped: skippedCount };
}

export async function onStatusChange(id, status) {
  if (status === "active") {
    const automation = await getAutomation(id);
    if (automation) {
      cancelOne(id); // safe even if not yet scheduled
      scheduleOne(automation);
    }
  } else {
    cancelOne(id);
  }
}

export async function runOnce(id) {
  await runHandler(id, "manual");
}

export function isScheduled(id) {
  return scheduled.has(id);
}

export function stats() {
  return { scheduledCount: scheduled.size };
}
