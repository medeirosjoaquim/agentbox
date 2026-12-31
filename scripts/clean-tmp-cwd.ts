#!/usr/bin/env node
// clean-tmp-cwd.ts — dry-run lists or deletes agentbox-cwd-* folders older than 1 hour
// that no live process uses as cwd. Never touches locks, git worktrees or anything else.
// Usage: node --experimental-strip-types scripts/clean-tmp-cwd.ts [--delete] [--min-age-hours N]

import { readdirSync, statSync, rmSync, existsSync, readlinkSync, openSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execSync } from 'node:child_process';

const args = process.argv.slice(2);
const shouldDelete = args.includes('--delete');
const minAgeHoursIdx = args.indexOf('--min-age-hours');
const minAgeHours = minAgeHoursIdx >= 0 ? Number(args[minAgeHoursIdx + 1]) : 1;
const minAgeMs = minAgeHours * 60 * 60 * 1000;

const tmp = process.env.TMPDIR || tmpdir();
const pattern = /^agentbox-cwd-/;

// Collect all agentbox-cwd-* folders.
if (!existsSync(tmp)) {
  console.log(`TMPDIR ${tmp} does not exist; nothing to clean.`);
  process.exit(0);
}
const candidates: string[] = [];
for (const name of readdirSync(tmp)) {
  if (!pattern.test(name)) continue;
  const full = join(tmp, name);
  try {
    const st = statSync(full);
    if (!st.isDirectory()) continue;
    if (Date.now() - st.mtimeMs < minAgeMs) continue;
    candidates.push(full);
  } catch { /* skip unreadable */ }
}

// Check which are in use as a process cwd via /proc.
const liveCwds = new Set<string>();
try {
  const procDirs = readdirSync('/proc').filter((d) => /^\d+$/.test(d));
  for (const pid of procDirs) {
    try {
      const cwd = readlinkSync(`/proc/${pid}/cwd`);
      if (cwd.startsWith(tmp) && pattern.test(cwd.split('/').pop()!)) {
        liveCwds.add(cwd);
      }
    } catch { /* process gone or no permission */ }
  }
} catch { /* /proc not available */ }

const toRemove = candidates.filter((c) => !liveCwds.has(c));

if (!shouldDelete) {
  console.log(`Dry run: ${candidates.length} agentbox-cwd-* folders older than ${minAgeHours}h, ${toRemove.length} not in use by any process.`);
  for (const f of toRemove.slice(0, 20)) console.log(`  would remove: ${f}`);
  if (toRemove.length > 20) console.log(`  ... and ${toRemove.length - 20} more`);
  if (liveCwds.size) console.log(`  ${liveCwds.size} in use by live processes (skipped).`);
  process.exit(0);
}

let removed = 0;
let skipped = 0;
for (const f of toRemove) {
  try {
    rmSync(f, { recursive: true, force: true });
    removed++;
  } catch {
    skipped++;
  }
}
console.log(`Deleted ${removed} agentbox-cwd-* folders, skipped ${skipped + (candidates.length - toRemove.length)} (in use or failed).`);