// Test that sweepSecretDirs leaves git worktrees alone (#439).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execSync } from 'node:child_process';
import { sweepSecretDirs } from '../hub/agents.ts';

test('sweepSecretDirs leaves a git worktree in /tmp alone (#439)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agentbox-test-worktree-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  
  // Create a fake git repo and worktree structure.
  const repoDir = join(dir, 'repo');
  mkdirSync(repoDir);
  execSync('git init', { cwd: repoDir, stdio: 'ignore' });
  
  // Create a worktree path that looks like it could be swept.
  const worktreePath = join(tmpdir(), 'agentbox-99999-rev-test');
  mkdirSync(worktreePath, { recursive: true });
  
  // Make it look like a git worktree by creating a .git file.
  writeFileSync(join(worktreePath, '.git'), `gitdir: ${repoDir}/.git/worktrees/test`);
  
  // Run the sweep.
  await sweepSecretDirs();
  
  // The worktree should still exist.
  assert.ok(existsSync(worktreePath), 'sweepSecretDirs should not delete a git worktree');
  
  // Clean up.
  rmSync(worktreePath, { recursive: true, force: true });
});