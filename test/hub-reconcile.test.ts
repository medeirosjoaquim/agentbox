// Reconciler tick (#556, epic #553): the policies of Symphony's orchestrator on agentbox's board with claims. A turn
// silent past the stall timeout is ended and its task retried with the backoff 10 s, 20 s, 40 s (capped); tasks are
// taken by priority, then age; global and per-role slots hold, and what waits for a slot is requeued with the reason.
// The hub's clock is the seam (test/hub-helpers.ts `clock`): no real sleeps beyond the fake agents' own time.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PRIORITY_ORDER, Store } from '../hub/store.ts';
import { agent, clock, finishFile, hub, settle, stateOf, test, until } from './hub-helpers.ts';

test('backoff: 10 s, 20 s, 40 s, then the cap', async () => {
  const c = clock();
  const { scheduler } = await hub({ agents: [agent('coder')], retryBaseMs: 10_000, retryBackoffMs: 30_000 }, c.now);
  assert.deepEqual([1, 2, 3, 4, 5].map((n) => scheduler.backoff(n)), [10_000, 20_000, 30_000, 30_000, 30_000]); // 40 s is capped at 30
});

test('a turn silent past the stall timeout is ended and its task retried after 10 s, 20 s and the cap', async () => {
  const c = clock();
  const { store, scheduler } = await hub({ agents: [agent('coder')], maxAttempts: 4, stallMs: 60_000, stallTimeoutMs: 300, retryBaseMs: 10_000, retryBackoffMs: 30_000 }, c.now);
  const a = store.createTask({ title: 'hang', spec: 'HANG', role: 'coder', createdBy: 'human' });
  const row = () => scheduler.progress().find((p) => p.name === 'coder')!;
  const turns = () => store.turnsLastHour('coder');
  const stalls = () => store.allEvents().filter((e) => /^stalled: no activity/.test(e.summary)).length;
  // The turn is recorded as failed once its retry time is set: that is the moment the clock may move on.
  const failures = () => store.allEvents().filter((e) => /^turn failed: stalled:/.test(e.summary)).length;
  const waitFor = (_re: RegExp, before: number) => until(() => stalls() === before && failures() === before && turns() === before);

  // The first turn hangs; past 300 ms of silence the agent is stopped and the failure says so.
  await waitFor(/^stalled: no sign of life for \d+ s/, 1);
  assert.match(row().last_error!, /^stalled: no sign of life for \d+ s, the turn was ended$/);
  assert.equal(store.task(a)!.status, 'running'); // the task stays the agent's own
  assert.equal(store.task(a)!.attempts, 0); // nothing is counted until the retry starts
  // The retry waits its backoff on the clock: 10 s for the first retry.
  c.advance(9_999);
  await settle();
  assert.equal(turns(), 1);
  assert.equal(row().state, 'sleeping VM'); // no turn before the delay is over
  c.advance(1);
  await until(() => turns() === 2 && store.task(a)!.attempts === 1);
  // Second silence: 20 s this time.
  await waitFor(/^stalled/, 2);
  c.advance(19_999);
  await settle();
  assert.equal(turns(), 2);
  c.advance(1);
  await until(() => turns() === 3 && store.task(a)!.attempts === 2);
  // Third: 40 s by the formula, capped at 30 s.
  await waitFor(/^stalled/, 3);
  c.advance(29_999);
  await settle();
  assert.equal(turns(), 3);
  c.advance(1);
  await until(() => turns() === 4 && store.task(a)!.attempts === 3);
  // The fourth failure is one attempt too many: said when its retry time comes, 30 s on, as before.
  await waitFor(/^stalled/, 4);
  c.advance(30_000);
  await until(() => store.task(a)!.status === 'failed');
  assert.match(store.task(a)!.summary!, /too many times/);
  assert.equal(stalls(), 4); // each silence is one event, never two
});

test('tasks are taken by priority, then age: 1 before 2 before every task without one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'priority-'));
  const store = new Store(join(dir, 'hub.db'));
  const make = (title: string, priority?: number) => store.createTask({ title, spec: 's', role: 'coder', createdBy: 'human', priority });
  make('no priority'); // the oldest, but without a priority
  make('p3', 3);
  make('p7', 7); // outside 1..4: with the unprioritized, by age
  make('p1', 1);
  make('p2', 2);
  const taken: string[] = [];
  for (let i = 0; i < 5; i++) { const t = store.claim('coder', 'coder'); assert.ok(t); taken.push(t.title); }
  assert.deepEqual(taken, ['p1', 'p2', 'p3', 'no priority', 'p7']);
  assert.equal(PRIORITY_ORDER, '(t.priority IS NULL OR t.priority < 1 OR t.priority > 4), t.priority, t.id');
  store.close();
});

test('a role with one slot: the second task of that role waits, is requeued with the reason, and starts when the slot frees', async () => {
  const { store, scheduler } = await hub({ agents: [agent('r1', { role: 'reviewer' }), agent('r2', { role: 'reviewer' }), agent('coder')], maxConcurrentByRole: { reviewer: 1 }, coordination: { routing: 'push' } }); // pushed: the hub hands work out, so the wait is its own to say
  const one = store.createTask({ title: 'review one', spec: 'HANG', role: 'reviewer', createdBy: 'human' });
  const two = store.createTask({ title: 'review two', spec: 'HANG', role: 'reviewer', createdBy: 'human' });
  await until(() => [one, two].some((id) => store.task(id)!.owner !== null)); // one reviewer takes a review
  const first = [one, two].find((id) => store.task(id)!.owner !== null)!;
  const second = first === one ? two : one;
  await settle(); // long enough for the other reviewer to have looked for work and found no slot
  assert.equal(store.task(second)!.owner, null);
  assert.equal(store.task(second)!.status, 'ready');
  const said = store.recentTimeline(100).find((e) => /re-offered: r\d: no available slots|no claim: no available slots/.test(e.summary));
  assert.ok(said, 'the wait is said, once: never silently dropped');
  // The role's other agent is not held: a coder task starts at once.
  const c = store.createTask({ title: 'code', spec: 'LAZY-', role: 'coder', createdBy: 'human' });
  await until(() => store.task(c)!.owner === 'coder');
  // The slot frees: the second review is taken.
  const owner = store.task(first)!.owner!;
  await scheduler.cancel(first, 'done reviewing');
  await until(() => store.task(second)!.owner !== null);
  assert.notEqual(store.task(second)!.owner, owner);
});

test('a global slot limit holds over every role', async () => {
  const { store, scheduler } = await hub({ agents: [agent('coder'), agent('reviewer', { role: 'reviewer' })], maxConcurrentTurns: 1 });
  const one = store.createTask({ title: 'one', spec: 'HANG', role: 'coder', createdBy: 'human' });
  const two = store.createTask({ title: 'two', spec: 'HANG', role: 'reviewer', createdBy: 'human' });
  await until(() => store.task(one)!.owner !== null);
  await settle();
  assert.equal(store.task(two)!.owner, null); // one agent in a turn on a task at a time
  assert.ok(['active', 'suspect', 'sleeping VM', 'asleep', 'idle'].includes(stateOf(scheduler, 'reviewer')));
  await scheduler.cancel(one, 'enough');
  await until(() => store.task(two)!.owner !== null);
});

finishFile();
