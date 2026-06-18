// Persistent log of every batch run. Each entry records which store was
// targeted, when the run started and ended, and the status of every URL
// in the batch. Used by the dashboard's stats widget to count Runs/
// Products/Last-run for today.
//
// Storage is a single JSON array on disk at data/run-history.json.
// Writes are atomic (write-to-temp + rename) so a crash mid-write can
// never leave the file half-parsed and break the next read.

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '..', '..', 'data');
const HISTORY_FILE = path.join(DATA_DIR, 'run-history.json');

async function readHistory() {
  try {
    const text = await fs.readFile(HISTORY_FILE, 'utf8');
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    console.warn(`[run-history] read failed: ${err.message}`);
    return [];
  }
}

async function writeHistory(history) {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const tmp = HISTORY_FILE + '.tmp';
  await fs.writeFile(tmp, JSON.stringify(history, null, 2), 'utf8');
  await fs.rename(tmp, HISTORY_FILE);
}

// recordRun appends a new entry to the history file. Caller passes a
// pre-built object matching the documented schema. Failures are logged
// and swallowed — losing a stats entry should never break a successful
// product upload.
export async function recordRun(runData) {
  if (!runData || !runData.id) return;
  try {
    const history = await readHistory();
    history.push(runData);
    await writeHistory(history);
  } catch (err) {
    console.warn(`[run-history] could not persist run ${runData.id}: ${err.message}`);
  }
}

// getLastRun returns the most recently appended entry or null. Used by
// run-tracker.getLastCompleted to seed the widget's idle state after a
// server restart (when in-memory lastCompleted is empty).
export async function getLastRun() {
  const history = await readHistory();
  return history.length ? history[history.length - 1] : null;
}

// getStats returns the metrics block backing the dashboard's stats
// widget for today (since 00:00 in the server's local timezone).
// storeSlug='all' (or omitted) totals across every store; a specific
// slug filters to one store. Returned shape:
//
//   {
//     runs:                  N,            // count of runs today
//     products:              N,            // count of done products
//     lastRunTime:           ISO|null,     // latest completedAt
//     avgDurationMs:         N|null,       // mean (completedAt-startedAt)
//     totalCostUSD:          N,            // sum estimatedCostUSD
//     avgCostPerProductUSD:  N|null,       // total / done products
//   }
//
// products counts run.products[].status === 'done'.
// avgDurationMs and avgCostPerProductUSD are null when the denominator
// would be zero so the UI can render '—'.
export async function getStats(storeSlug = 'all') {
  const history = await readHistory();
  const todayStart = startOfToday();

  let runs = 0;
  let products = 0;
  let lastRunTime = null;
  let totalDurationMs = 0;
  let durationsCounted = 0;
  let totalCostUSD = 0;

  for (const r of history) {
    const completedTs = Date.parse(r.completedAt || r.startedAt || 0);
    if (!Number.isFinite(completedTs) || completedTs < todayStart) continue;
    if (storeSlug && storeSlug !== 'all' && r.storeSlug !== storeSlug) continue;
    runs += 1;
    products += (r.products || []).filter((p) => p?.status === 'done').length;
    // Read tolerant of both new (costUSD) and legacy (estimatedCostUSD)
    // entries so existing run-history.json files keep totalling correctly.
    if (Number.isFinite(r.costUSD)) {
      totalCostUSD += r.costUSD;
    } else if (Number.isFinite(r.estimatedCostUSD)) {
      totalCostUSD += r.estimatedCostUSD;
    }
    const startedTs = Date.parse(r.startedAt || 0);
    if (Number.isFinite(startedTs) && Number.isFinite(completedTs) && completedTs >= startedTs) {
      totalDurationMs += completedTs - startedTs;
      durationsCounted += 1;
    }
    if (r.completedAt) {
      const t = Date.parse(r.completedAt);
      if (Number.isFinite(t) && (lastRunTime == null || t > Date.parse(lastRunTime))) {
        lastRunTime = r.completedAt;
      }
    }
  }

  const avgDurationMs = durationsCounted > 0
    ? Math.round(totalDurationMs / durationsCounted)
    : null;
  const avgCostPerProductUSD = products > 0
    ? totalCostUSD / products
    : null;

  return {
    runs,
    products,
    lastRunTime,
    avgDurationMs,
    totalCostUSD: Number(totalCostUSD.toFixed(6)),
    avgCostPerProductUSD: avgCostPerProductUSD != null
      ? Number(avgCostPerProductUSD.toFixed(6))
      : null,
  };
}

function startOfToday() {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
}
