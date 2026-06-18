// Manual AI Lister run-folder cleanup. Same sweep logic the server
// fires automatically at every new-run start, exposed as a CLI so the
// operator can run a one-off cleanup or inspect a dry-run.
//
// Usage:
//   node scripts/cleanup-ai-lister-runs.mjs                # default: 48h+ verified → delete
//   node scripts/cleanup-ai-lister-runs.mjs --dry-run      # show what would be deleted, don't touch
//   node scripts/cleanup-ai-lister-runs.mjs --age=24       # override 48h to 24h
//   node scripts/cleanup-ai-lister-runs.mjs --age=0 --dry-run   # see ALL verifiable folders
//
// Reads .env so SHOPIFY_STORE_*_URL/CLIENT_ID/CLIENT_SECRET are
// available for the live verification calls.

import "dotenv/config";

import { sweepOldRuns } from "../src/modules/ai-lister/cleanup.js";

function parseArgs(argv) {
  const opts = { dryRun: false, ageHours: 48 };
  for (const arg of argv.slice(2)) {
    if (arg === "--dry-run") opts.dryRun = true;
    else if (arg.startsWith("--age=")) {
      const n = Number(arg.slice("--age=".length));
      if (!Number.isFinite(n) || n < 0) {
        console.error(`invalid --age value: ${arg}`);
        process.exit(2);
      }
      opts.ageHours = n;
    } else if (arg === "--help" || arg === "-h") {
      console.log("Usage: cleanup-ai-lister-runs.mjs [--dry-run] [--age=<hours>]");
      process.exit(0);
    } else {
      console.error(`unknown arg: ${arg}`);
      process.exit(2);
    }
  }
  return opts;
}

const opts = parseArgs(process.argv);
const minAgeMs = opts.ageHours * 60 * 60 * 1000;

console.log(
  `[cleanup] sweep — minAge=${opts.ageHours}h dryRun=${opts.dryRun}`,
);

try {
  const summary = await sweepOldRuns({ minAgeMs, dryRun: opts.dryRun });

  console.log(
    `\n[cleanup] summary — scanned=${summary.scanned} ` +
      `cleaned=${summary.cleaned} kept=${summary.kept} errors=${summary.errors}`,
  );
  for (const e of summary.entries) {
    const icon =
      e.status === "cleaned" ? "🧹" :
      e.status === "would-clean" ? "👁 " :
      e.status === "error" ? "✗ " :
      "·";
    console.log(`  ${icon} ${e.runId.padEnd(40)} ${e.status.padEnd(12)} ${e.reason}`);
  }
  process.exit(summary.errors > 0 ? 1 : 0);
} catch (err) {
  console.error(`[cleanup] FATAL: ${err.message}`);
  process.exit(1);
}
