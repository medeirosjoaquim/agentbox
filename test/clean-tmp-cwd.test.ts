// Unit test for scripts/clean-tmp-cwd.ts
// Tests the logic on a sandbox, never runs on real /tmp.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

function runScript(mode: 'dry' | 'delete', sandbox: string, minAgeHours = 1): { stdout: string; exitCode: number } {
  try {
    const stdout = execSync(
      `node --experimental-strip-types scripts/clean-tmp-cwd.ts --min-age-hours ${minAgeHours} ${mode === 'delete' ? '--delete' : ''}`,
      { cwd: join(__dirname, '..'), encoding: 'utf8', env: { ...process.env, TMPDIR: sandbox } }
    );
    return { stdout, exitCode: 0 };
  } catch (e: any) {
    return { stdout: (e.stdout ?? '') + (e.stderr ?? ''), exitCode: e.status ?? 1 };
  }
}

function makeOld(dir: string) {
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
  utimesSync(dir, old, old);
}

test('dry-run lists old agentbox-cwd-* folders not in use', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'clean-test-'));
  try {
    for (const name of ['agentbox-cwd-aaa', 'agentbox-cwd-bbb', 'agentbox-cwd-ccc']) {
      const d = join(sandbox, name);
      mkdirSync(d);
      makeOld(d);
    }
    mkdirSync(join(sandbox, 'agentbox-cwd-fresh'));

    const { stdout, exitCode } = runScript('dry', sandbox);
    assert.equal(exitCode, 0, `stdout: ${stdout}`);
    assert.match(stdout, /Dry run: 3 agentbox-cwd-\* folders/);
    assert.match(stdout, /3 not in use/);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('--delete removes only old folders, leaves fresh ones', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'clean-test-'));
  try {
    const old1 = join(sandbox, 'agentbox-cwd-xxx');
    mkdirSync(old1);
    makeOld(old1);

    const fresh = join(sandbox, 'agentbox-cwd-yyy');
    mkdirSync(fresh);

    const { stdout, exitCode } = runScript('delete', sandbox);
    assert.equal(exitCode, 0, `stdout: ${stdout}`);
    assert.match(stdout, /Deleted 1 agentbox-cwd-\* folders/);
    assert.ok(!existsSync(old1), 'old folder should be gone');
    assert.ok(existsSync(fresh), 'fresh folder should remain');
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('does not touch non-agentbox-cwd folders', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'clean-test-'));
  try {
    const other = join(sandbox, 'some-other-dir');
    mkdirSync(other);
    makeOld(other);

    const { exitCode } = runScript('delete', sandbox);
    assert.equal(exitCode, 0);
    assert.ok(existsSync(other), 'non-matching folder should remain');
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});