// In-memory tracker for the currently-active run + the most recent
// completed snapshot. Backs the live stats widget on the dashboard:
//
//   active state — drives the CURRENT RUN view (live timer, growing
//                  products counter and costUSD as cost-update SSE
//                  events fire).
//   idle state   — getLastCompleted() returns the most recent run.
//                  When the in-memory snapshot is empty (e.g. the
//                  server just booted), it falls back to the most
//                  recent entry in data/run-history.json so the
//                  widget still shows the previous run after a
//                  restart.

import { getLastRun } from './run-history.js';
import { addUsage, calculateCost, emptyTotals } from '../utils/api-pricing.js';

let current = null;       // the active run, or null when idle
let lastCompleted = null; // most recent finalised snapshot, or null

export function startRun({ runId, storeSlug, storeName, totalProducts }) {
  current = {
    runId,
    active: true,
    startedAt: Date.now(),
    storeSlug,
    storeName,
    totalProducts: Number(totalProducts) || 0,
    productsDone: 0,
    tokens: emptyTotals(),
    costUSD: 0,
  };
  return current;
}

export function addProductDone() {
  if (!current) return;
  current.productsDone += 1;
}

// Accumulate one Claude API call's usage block into the active run.
// Token totals + costUSD update in place; the caller (server.js) then
// emits a cost-update SSE event with the new totals so the frontend
// can refresh its widget without polling.
export function addCost(usage) {
  if (!current || !usage) return;
  addUsage(current.tokens, usage);
  current.costUSD += calculateCost(usage);
}

// Finalise the active run. Snapshot moves to lastCompleted so the
// widget's idle state can show its summary; current is cleared.
// Returns the finalised snapshot for the caller to forward to
// recordRun + the run-completed/run-failed SSE event.
export function completeRun({ status = 'completed', error } = {}) {
  if (!current) return null;
  const completedAt = Date.now();
  const snapshot = {
    ...current,
    active: false,
    completedAt,
    durationMs: Math.max(0, completedAt - current.startedAt),
    status,
    error: error || null,
  };
  lastCompleted = snapshot;
  current = null;
  return snapshot;
}

export function getCurrent() {
  return current;
}

// Returns the most recent run snapshot — in-memory if the server has
// processed at least one run since boot, otherwise read from disk
// via run-history. Always shaped like a finalised snapshot so the
// widget can render either source identically.
export async function getLastCompleted() {
  if (lastCompleted) return lastCompleted;
  const last = await getLastRun();
  if (!last) return null;
  const startedAtTs = Date.parse(last.startedAt) || 0;
  const completedAtTs = Date.parse(last.completedAt) || 0;
  return {
    runId: last.id,
    storeSlug: last.storeSlug,
    storeName: last.storeName,
    startedAt: startedAtTs,
    completedAt: completedAtTs,
    durationMs: Number.isFinite(last.durationMs)
      ? last.durationMs
      : Math.max(0, completedAtTs - startedAtTs),
    productsDone: (last.products || []).filter((p) => p?.status === 'done').length,
    totalProducts: (last.products || []).length,
    costUSD: pickCost(last),
    tokens: last.tokens || emptyTotals(),
    active: false,
    status: 'completed',
    error: null,
  };
}

function pickCost(run) {
  if (Number.isFinite(run?.costUSD)) return run.costUSD;
  if (Number.isFinite(run?.estimatedCostUSD)) return run.estimatedCostUSD;
  return 0;
}

// Test-only: clear in-memory state between tests.
export function _resetForTests() {
  current = null;
  lastCompleted = null;
}
