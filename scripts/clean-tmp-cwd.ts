#!/usr/bin/env node
// clean-tmp-cwd.ts — dry-run lists or deletes agentbox-cwd-* folders older than 1 hour
// that hold nothing but empty scaffold and that no live process uses as cwd. Never touches locks, git worktrees or
// anything else. Usage: node --experimental-strip-types scripts/clean-tmp-cwd.ts [--delete] [--min-age-hours N]
//
// Nothing in this file runs when it is imported: the sweep only happens under main(), so a unit test can check the
// keep/discard rule without pointing the script at the real /tmp (#455).

import { readdirSync, statSync, rmSync, existsSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

/**
 * What an agent's scratch directory holds when a test made it and nothing else: the hub writes secrets.yaml and
 * image.tar into an agent cwd, and npm leaves a package.json. Anything else means someone put work there, so the
 * folder is kept. This is the check that makes the sweep safe to run unattended: name and age alone never decided
 * whether a folder was garbage, and 111 of them held a bot's handoff notes the day this was written.
 */
export const SCAFFOLD = new Set(['secrets.yaml', 'image.tar', 'package.json', 'package-lock.json']);

/** True when every entry is empty scaffold or a dotfile, so removing the folder can lose no one's work. */
export function isScaffoldOnly(dir: string): boolean {
  try {
    if (existsSync(join(dir, '.git'))) return false; // a checkout or worktree: never this script's to remove
    return readdirSync(dir).every((entry) => SCAFFOLD.has(entry) || entry.startsWith('.'));
  } catch {
    return false; // unreadable means unknown, and unknown is kept
  }
}

function main() {
  const args = process.argv.slice(2);
  const shouldDelete = args.includes('--delete');
  const minAgeHoursIdx = args.indexOf('--min-age-hours');
  const minAgeHours = minAgeHoursIdx >= 0 ? Number(args[minAgeHoursIdx + 1]) : 1;
  const minAgeMs = minAgeHours * 60 * 60 * 1000;

  const tmp = process.env.TMPDIR || tmpdir();
  const pattern = /^agentbox-cwd-/;

  if (!existsSync(tmp)) {
    console.log(`TMPDIR ${tmp} does not exist; nothing to clean.`);
    return;
  }
  // Collect the old agentbox-cwd-* folders.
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

  // Keep anything that holds work, whatever its name and age said.
  const kept: string[] = [];
  const removable: string[] = [];
  for (const c of candidates) (isScaffoldOnly(c) ? removable : kept).push(c);

  // Skip whichever are in use as a process cwd, via /proc.
  const liveCwds = new Set<string>();
  try {
    for (const pid of readdirSync('/proc').filter((d) => /^\d+$/.test(d))) {
      try {
        const cwd = readlinkSync(`/proc/${pid}/cwd`);
        if (cwd.startsWith(tmp) && pattern.test(cwd.split('/').pop()!)) liveCwds.add(cwd);
      } catch { /* process gone or no permission */ }
    }
  } catch { /* /proc not available */ }

  const toRemove = removable.filter((c) => !liveCwds.has(c));

  if (!shouldDelete) {
    console.log(`Dry run: ${candidates.length} agentbox-cwd-* folders older than ${minAgeHours}h, ${toRemove.length} not in use by any process.`);
    for (const f of toRemove.slice(0, 20)) console.log(`  would remove: ${f}`);
    if (toRemove.length > 20) console.log(`  ... and ${toRemove.length - 20} more`);
    console.log(`  ${kept.length} held something other than empty scaffold (kept).`);
    for (const f of kept.slice(0, 20)) console.log(`  kept: ${f}`);
    if (kept.length > 20) console.log(`  ... and ${kept.length - 20} more kept.`);
    if (liveCwds.size) console.log(`  ${liveCwds.size} in use by live processes (skipped).`);
    return;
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
  console.log(`Deleted ${removed} agentbox-cwd-* folders, kept ${kept.length} that held work, skipped ${skipped + (removable.length - toRemove.length)} (in use or failed).`);
}

// Only when this file is the entry point, never when a test imports the rule above.
if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) main();
