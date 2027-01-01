// AMP-6 (#578): the mainframe demo runs end to end from a clean checkout and writes its report.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, assert } from './hub-helpers.ts';

const demo = fileURLToPath(new URL('../scripts/mainframe-demo.ts', import.meta.url));

test('the mainframe demo boots the eight roles, splits a request, does the work in the channels and reports it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mainframe-demo-test-'));
  const r = spawnSync(process.execPath, [demo, '--out', join(dir, 'report.md'), '--seconds', '30', '--quiet'], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  const report = readFileSync(join(dir, 'report.md'), 'utf8');
  assert.match(report, /12 of 12 checks passed\./);
  for (const what of ['boot: team "mainframe" with the supervisor as lead and 8 members', 'work: 3 of 3 tasks done by the batch roles',
    'channels: ch:batch-compute has the split and three done posts', 'channels: ch:architects has the plan', 'watchdog: ch:ops-alerts carries its checks',
    'io: the human was told, by io alone', 'permissions: no role but io wrote to the human', "workspaces: part-1..3.txt written"]) {
    assert.ok(report.includes(`| ok | ${what}`), `${what}\n${report}`);
  }
  assert.match(report, /- request to three tasks done: \d+\.\d s/);
  assert.match(report, /No metered calls: the scripted members make none, so tokens and cost are unknown, not zero/);
  assert.match(report, /## Gaps\n\n- AMP-1 and AMP-2/); // what is stubbed is said
  assert.match(report, /claim +mainframe-batch-1 +task 1 \(batch-1\) claimed/); // the stream is in the report
  assert.match(report, /turn ended[\s\S]*mainframe-io/);
});
