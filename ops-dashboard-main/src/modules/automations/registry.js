// Maps the `handler` text on an automations row to the JS module that
// actually executes it. The cron runner looks up handlers here when it
// fires a scheduled job AND when /api/automations/:id/run is hit for
// a manual trigger.
//
// Adding a new automation:
//   1. Insert a row in the automations table with a new `handler` key
//   2. Create src/modules/automations/handlers/<key>.js exporting `run`
//   3. Wire it into HANDLERS below

import * as weeklyMeeting from "./handlers/weekly-meeting.js";
import * as monthlyInvoice from "./handlers/monthly-invoice.js";
import * as payday from "./handlers/payday.js";
import * as delayedOrders from "./handlers/delayed-orders.js";

const HANDLERS = {
  "weekly-meeting":  weeklyMeeting,
  "monthly-invoice": monthlyInvoice,
  "payday":          payday,
  "delayed-orders":  delayedOrders,
};

export function getHandler(name) {
  return HANDLERS[name] || null;
}

export function knownHandlers() {
  return Object.keys(HANDLERS);
}

// Each handler module may export a `configSchema` array describing
// what per-automation config keys it expects. Returns an empty array
// for handlers that don't declare one, so the UI never has to
// special-case absence.
export function getConfigSchema(handlerName) {
  const mod = HANDLERS[handlerName];
  if (!mod) return [];
  return Array.isArray(mod.configSchema) ? mod.configSchema : [];
}
