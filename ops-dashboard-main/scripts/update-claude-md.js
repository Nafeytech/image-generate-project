#!/usr/bin/env node
// Auto-updates the AUTO-marked sections inside CLAUDE.md so future
// Claude sessions (here or in the browser) can read the current state
// of the project without grepping the codebase.
//
// Two sections are regenerated:
//   <!-- AUTO-START:stores -->          one row per real store config
//   <!-- AUTO-START:recent-commits -->  the last 20 git commits
//
// Everything outside the AUTO-markers is left untouched, so handwritten
// sections (Project doel, Wat NIET aanraken, Pending Ideas, etc.) keep
// their content. Manually editing markdown inside an AUTO block is
// pointless — it'll be replaced on the next commit.
//
// Designed to never block a commit: any read/parse/git error logs and
// exits 0 so the pre-commit hook still passes.

import { readdir, readFile, writeFile } from 'node:fs/promises';
import { execSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const STORES_DIR = path.join(ROOT, 'src', 'stores');
const CLAUDE_MD = path.join(ROOT, 'CLAUDE.md');

async function loadStores() {
  let entries;
  try {
    entries = await readdir(STORES_DIR, { withFileTypes: true });
  } catch (err) {
    console.warn(`[update-claude-md] could not read ${STORES_DIR}: ${err.message}`);
    return [];
  }
  const stores = [];
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    if (ent.name === 'example-store') continue; // template-only store
    const configPath = path.join(STORES_DIR, ent.name, 'config.json');
    try {
      stores.push(JSON.parse(await readFile(configPath, 'utf8')));
    } catch {
      // store folder without a real config.json — skip silently
    }
  }
  // Stable sort by store name so the table doesn't churn between commits.
  stores.sort((a, b) => String(a.name || a.slug).localeCompare(String(b.name || b.slug)));
  return stores;
}

function describeAudience(s) {
  const cfg = s.audience;
  if (!cfg) return 'detect';
  if (cfg.skipDetection) {
    return `${cfg.default || '?'} (skip detect)`;
  }
  return cfg.default ? `detect → fallback ${cfg.default}` : 'detect';
}

function describeImageSize(s) {
  const cfg = s.imageResize;
  if (!cfg || !cfg.enabled) return 'no resize';
  return `${cfg.width}×${cfg.height}`;
}

function describeSizing(s) {
  return s.sizing?.format || 'passthrough';
}

function describeSlack(s) {
  return s.slack?.channelId ? '✓ configured' : '⏳ pending';
}

function formatStoresSection(stores) {
  if (!stores.length) return '_No real stores configured yet (only example-store template)._';
  const header = '| Store | Slug | Lang | SKU | Audience | Collections | Sizing | Image | Slack |';
  const sep    = '|---|---|---|---|---|---|---|---|---|';
  const rows = stores.map((s) => {
    return [
      s.name || s.slug,
      `\`${s.slug}\``,
      s.language || '—',
      s.skuPrefix ? `\`${s.skuPrefix}-…\`` : '—',
      describeAudience(s),
      s.collections?.mode || '—',
      describeSizing(s),
      describeImageSize(s),
      describeSlack(s),
    ].map((cell) => String(cell).replace(/\|/g, '\\|')).join(' | ');
  });
  return [header, sep, ...rows.map((r) => `| ${r} |`)].join('\n');
}

function getRecentCommits(n = 20) {
  let out;
  try {
    out = execSync(`git log --oneline -${n}`, {
      encoding: 'utf8',
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    return `_Could not read git log: ${err.message.split('\n')[0]}_`;
  }
  const lines = out.trim().split('\n').filter(Boolean);
  if (lines.length === 0) return '_No commits yet._';
  return lines
    .map((line) => {
      const m = line.match(/^([0-9a-f]+)\s+(.*)$/);
      if (!m) return `- ${line}`;
      return `- \`${m[1]}\` — ${m[2]}`;
    })
    .join('\n');
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function replaceBetween(content, name, replacement) {
  const start = `<!-- AUTO-START:${name} -->`;
  const end = `<!-- AUTO-END:${name} -->`;
  const re = new RegExp(
    `${escapeRegex(start)}[\\s\\S]*?${escapeRegex(end)}`,
    'g',
  );
  if (!re.test(content)) {
    console.warn(`[update-claude-md] no AUTO marker for "${name}" in CLAUDE.md — skipping`);
    return content;
  }
  return content.replace(
    new RegExp(`${escapeRegex(start)}[\\s\\S]*?${escapeRegex(end)}`, 'g'),
    `${start}\n${replacement}\n${end}`,
  );
}

async function main() {
  let content;
  try {
    content = await readFile(CLAUDE_MD, 'utf8');
  } catch (err) {
    console.warn(`[update-claude-md] could not read CLAUDE.md: ${err.message}`);
    return;
  }

  const stores = await loadStores();
  let updated = content;
  updated = replaceBetween(updated, 'stores', formatStoresSection(stores));
  updated = replaceBetween(updated, 'recent-commits', getRecentCommits(20));

  if (updated !== content) {
    await writeFile(CLAUDE_MD, updated);
    console.log('[update-claude-md] CLAUDE.md updated');
  } else {
    console.log('[update-claude-md] CLAUDE.md already up to date');
  }
}

main().catch((err) => {
  // Never block a commit — log and continue with exit 0.
  console.warn('[update-claude-md] unexpected error:', err.message);
});
