// A finished test file must not leave agent scratch directories in the temp dir (#455).
// Before this, every scratch() call in the suite made a folder that nothing ever removed: about 56,000 of them a day.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { finishFile, removeScratchDirs, scratch, test } from './hub-helpers.ts';

/** The folders a file has left in the temp dir, which is what a leak looks like from the outside. */
function cwdFolders(sandbox: string): string[] {
  return readdirSync(sandbox).filter((name) => name.startsWith('agentbox-cwd-'));
}

test('scratch() hands out a directory the test file will remove when it ends', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'scratch455-'));
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = sandbox; // keep the assertion about the real temp dir out of the way
  try {
    const dir = scratch();
    assert.ok(existsSync(dir), 'scratch() still makes a working directory');
    assert.match(dir, /agentbox-cwd-/, 'and it still has the shape the hub expects');
    assert.equal(cwdFolders(sandbox).length, 1, 'it lands inside the sandbox');

    removeScratchDirs();
    assert.equal(cwdFolders(sandbox).length, 0, 'finishFile takes it away again, so nothing leaks into /tmp');
    assert.ok(!existsSync(dir), 'and the directory is really gone, not just empty');
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    rmSync(sandbox, { recursive: true, force: true });
  }
});

finishFile();
