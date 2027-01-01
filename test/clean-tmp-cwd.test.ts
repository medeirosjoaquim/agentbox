// The temp-dir cleanup must only ever remove a folder that holds nothing but empty scaffold (#455).
// It decides by name and age alone, so without this check a handoff.txt left in a scratch folder is deleted.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { finishFile, test } from '../test/hub-helpers.ts';
import { isScaffoldOnly } from '../scripts/clean-tmp-cwd.ts';

/** A scratch folder holding the given entries, removed when the test ends. */
function sandbox(entries: string[], dirs: string[] = []): string {
  const dir = mkdtempSync(join(tmpdir(), 'cleanscaffold-'));
  for (const name of entries) writeFileSync(join(dir, name), '');
  for (const name of dirs) mkdirSync(join(dir, name));
  return dir;
}

test('the cleanup keeps a folder that holds anything other than empty scaffold', () => {
  const cases: [string, string[], string[], boolean][] = [
    ['empty scaffold only', ['secrets.yaml', 'image.tar', 'package.json'], [], true],
    ['a dotfile', ['.agentbox-verify.pid'], [], true],
    ['a handoff note', ['handoff.txt'], [], false],
    ['a got.txt', ['got.txt'], [], false],
    ['a step directory', [], ['step1'], false],
    ['one scaffold and one real file', ['secrets.yaml', 'step2'], [], false],
    ['completely empty', [], [], true],
  ];
  for (const [what, entries, dirs, expected] of cases) {
    const dir = sandbox(entries, dirs);
    try {
      assert.equal(isScaffoldOnly(dir), expected, `isScaffoldOnly wrong for: ${what}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('the cleanup keeps a folder it cannot read and one that is a git worktree', () => {
  const missing = join(tmpdir(), 'clean-scaffold-never-made');
  assert.equal(isScaffoldOnly(missing), false, 'a folder that cannot be read is kept, not deleted');

  const dir = sandbox(['secrets.yaml'], []);
  mkdirSync(join(dir, '.git')); // the marker is enough: a checkout is never this script's to remove
  try {
    assert.equal(isScaffoldOnly(dir), false, 'a worktree is kept even when it holds only scaffold');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

finishFile();
