// Merged work (#619): the tracker's outcome for a task's pull request becomes the task's state, and the board, the
// ledger and the eval metrics count merged work per member, team and task. No test calls gh: the PR reader is injected.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assert, test, finishFile } from './hub-helpers.ts';
import { Store, taskState } from '../hub/store.ts';
import { board, boardText } from '../hub/board.ts';
import { buildLedger, taskLedger } from '../hub/ledger.ts';
import { syncMerges, type PrStateReader } from '../hub/tracker.ts';
import { computeMetrics, mergedPerDollar, type LogLine } from '../eval/metrics.ts';
import type { MeteredCall } from '../hub/metering.ts';

/** A fresh database per test, removed when it ends. */
const fresh = (t: { after: (fn: () => void) => void }) => {
  const dir = mkdtempSync(join(tmpdir(), 'merged-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return new Store(join(dir, 'hub.db'));
};

/** Gives a task a pull request url, the way `open_pr` does. */
const withPr = (store: Store, id: number, url: string) => { store.recordPrAttempt(id, `pi/issue-${id}`); store.setPrUrl(id, url); };

test('tracker sync marks a merged pull request merged and a closed one closed, and never flips a decided task', async (t) => {
  const store = fresh(t);
  const merged = store.createTask({ title: 'merged', spec: 's', role: 'coder', createdBy: 'tracker', label: '#1' });
  const closed = store.createTask({ title: 'closed', spec: 's', role: 'coder', createdBy: 'tracker', label: '#2' });
  const open = store.createTask({ title: 'open', spec: 's', role: 'coder', createdBy: 'tracker', label: '#3' });
  const noPr = store.createTask({ title: 'no pr', spec: 's', role: 'coder', createdBy: 'tracker', label: '#4' });
  store.claim('coder', 'coder'); // takes #1, so the ledger credits a member
  withPr(store, merged, 'https://github.com/o/r/pull/1');
  withPr(store, closed, 'https://github.com/o/r/pull/2');
  withPr(store, open, 'https://github.com/o/r/pull/3');

  const reader: PrStateReader = async (url) => url.endsWith('/1') ? { state: 'MERGED', mergedAt: '2026-01-01T00:00:00Z' }
    : url.endsWith('/2') ? { state: 'CLOSED', mergedAt: null } : { state: 'OPEN', mergedAt: null };
  const out = await syncMerges(store, { prState: reader });
  assert.deepEqual(out.merged, [merged]);
  assert.deepEqual(out.closed, [closed]);
  assert.deepEqual(out.open, [open]); // the task without a pull request is never read
  assert.equal(taskState(store.task(merged)!), 'merged');
  assert.equal(store.task(merged)!.merged_at, Date.parse('2026-01-01T00:00:00Z'));
  assert.equal(taskState(store.task(closed)!), 'closed');
  assert.equal(taskState(store.task(noPr)!), 'ready');

  // A decided task is never flipped back, and the reader is not asked about it again: only the still-open one is read.
  const asked: string[] = [];
  await syncMerges(store, { prState: async (url) => { asked.push(url); return { state: url.endsWith('/1') ? 'CLOSED' : 'MERGED', mergedAt: null }; } });
  assert.deepEqual(asked, ['https://github.com/o/r/pull/3']);
  assert.equal(taskState(store.task(merged)!), 'merged');
  store.close();
});

test('tracker sync --label reads one issue only', async (t) => {
  const store = fresh(t);
  const one = store.createTask({ title: 'one', spec: 's', role: 'coder', createdBy: 'tracker', label: '#1' });
  const two = store.createTask({ title: 'two', spec: 's', role: 'coder', createdBy: 'tracker', label: '#2' });
  withPr(store, one, 'https://github.com/o/r/pull/1');
  withPr(store, two, 'https://github.com/o/r/pull/2');
  const out = await syncMerges(store, { label: '#2', prState: async () => ({ state: 'MERGED', mergedAt: null }) });
  assert.deepEqual(out.merged, [two]);
  assert.equal(taskState(store.task(one)!), 'ready');
  assert.equal(taskState(store.task(two)!), 'merged');
  store.close();
});

test('the board shows a merged task as merged and a closed one as closed, and counts only the merged ones', (t) => {
  const store = fresh(t);
  const merged = store.createTask({ title: 'stayed', spec: 's', role: 'coder', createdBy: 'tracker', label: '#1' });
  const closed = store.createTask({ title: 'dropped', spec: 's', role: 'coder', createdBy: 'tracker', label: '#2' });
  store.setTaskMerged(merged, 1_000_000);
  store.setTaskClosed(closed);
  const b = board(store, [], [], { stalledMs: 60_000, notes: 0 });
  const text = boardText(b);
  assert.match(text, /MERGED/);
  assert.match(text, new RegExp(`#${merged} "stayed": .*, merged`));
  assert.match(text, new RegExp(`#${closed} "dropped": .*, closed`));
  assert.equal(b.counts.merged, 1, 'only the merged one is counted as merged');
  assert.equal(b.counts.open, 0, 'a merged or closed task is not open');
  store.close();
});

test('the ledger counts merged work per member and per task', (t) => {
  const store = fresh(t);
  const id = store.createTask({ title: 'a', spec: 's', role: 'coder', createdBy: 'tracker', label: '#1' });
  store.claim('coder', 'coder');
  store.setTaskMerged(id, Date.now());
  const credit = buildLedger(store).get('coder')!;
  assert.equal(credit.tasksMerged, 1);
  assert.equal(credit.tasksCompleted, 0, 'a merged task is counted as merged, not as a plain done');
  const tl = taskLedger(store, id)!;
  assert.equal(tl.state, 'merged');
  assert.equal(tl.member!.tasksMerged, 1);
  assert.equal(taskLedger(store, 999), null);
  store.close();
});

test('eval counts merged tasks from the log, and merged per dollar from the meter', () => {
  const log: LogLine[] = [
    { seq: 1, run: 'r', at: 1, kind: 'task', agent: 'human', task_id: 1, summary: 'task 1 queued by human' },
    { seq: 2, run: 'r', at: 2, kind: 'merged', agent: 'coder', task_id: 1, summary: 'task 1 merged' },
    { seq: 3, run: 'r', at: 3, kind: 'merged', agent: 'coder', task_id: 2, summary: 'task 2 merged' },
    { seq: 4, run: 'r', at: 4, kind: 'closed', agent: 'coder', task_id: 3, summary: 'task 3 closed unmerged' },
  ];
  assert.equal(computeMetrics(log).merged, 2, 'the closed task is not merged');
  const priced = [{ priced: true, cost_usd: 2, tokens_in: 0, tokens_out: 0 }] as unknown as MeteredCall[];
  assert.equal(mergedPerDollar(2, priced).per_dollar, 1);
  assert.equal(mergedPerDollar(2, []).per_dollar, null, 'no priced cost means no per-dollar figure');
});

finishFile();
