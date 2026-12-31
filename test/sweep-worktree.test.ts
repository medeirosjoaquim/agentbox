// sweepSecretDirs must leave git worktrees alone (#439), and its fixture must never touch the real /tmp (#447).
// The sweep reads the temp dir from process.env.TMPDIR at call time, so each test points it at its own folder and
// restores it afterwards; nothing here may walk the shared /tmp the other bots work in.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sweepSecretDirs } from '../hub/agents.ts';
import { finishFile, test } from './hub-helpers.ts';

/** A pid that cannot be alive, so the sweep treats the folder as one left behind by a killed process. */
const deadPid = spawnSync('true').pid!;

/** Runs the sweep over `sandbox` only, restoring TMPDIR whatever happens. */
async function sweep(sandbox: string) {
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = sandbox;
  try { await sweepSecretDirs(); } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  }
}

/** A git worktree: .git is a file pointing at the real repo, not a directory of objects. */
function asWorktree(path: string): string {
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, '.git'), 'gitdir: /some/other/repo/.git/worktrees/x\n');
  return path;
}

test('sweepSecretDirs leaves a git worktree in the temp dir alone (#439)', async (t) => {
  const sandbox = mkdtempSync(join(tmpdir(), 'sweep447-'));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));

  // The shape a reviewer's checkout has: the hub's naming with a dead pid, holding a worktree.
  const worktree = asWorktree(join(sandbox, `agentbox-${deadPid}-rev-review`));
  await sweep(sandbox);

  assert.ok(existsSync(worktree), 'the sweep must not delete a worktree, even one whose process has died');
  assert.ok(existsSync(join(worktree, '.git')), 'and it must leave the checkout intact');
});

test('the sweep still removes the folders it is meant to remove', async (t) => {
  const sandbox = mkdtempSync(join(tmpdir(), 'sweep447-'));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));

  // A folder of the old naming, which the sweep may only take when it holds nothing but secrets.yaml or image.tar.
  const unused = join(sandbox, 'agentbox-Zz9yXw');
  mkdirSync(unused);
  writeFileSync(join(unused, 'secrets.yaml'), 'unused: true\n');

  await sweep(sandbox);

  assert.ok(!existsSync(unused), 'without the worktree guard this is exactly what the sweep must delete');
});

finishFile();
