// UI-4 (#653, epic #649): the tasks/teams/channels panel, tested through the shell's registry contract (#650).
// The panel is a plain script with no exports; it registers itself on load, so the test stubs `window.agentboxUI`,
// imports it, and reads the pure parts it exposes on `globalThis`.
import { assert, test, finishFile } from './hub-helpers.ts';

type Panel = { title: string; order: number; mount: (el: unknown, ctx: unknown) => unknown };
type Ui = {
  COLUMNS: string[];
  columnOf: (t: unknown, o: unknown) => string;
  stalledReason: (t: unknown, o: unknown) => string | null;
  cardOf: (t: unknown, o: unknown) => Record<string, unknown>;
  columnsOf: (ts: unknown[], o: unknown) => Record<string, Array<Record<string, unknown>>>;
  reduce: (i: Record<string, unknown>, e: Record<string, unknown>) => Record<string, unknown>;
  merge: (ts: unknown[], i: unknown) => Array<Record<string, unknown>>;
  actionsFor: (c: Record<string, unknown>) => Array<{ id: string; tool: string; args: Record<string, unknown>; confirm?: boolean; input?: string }>;
  html: (s: Record<string, unknown>) => string;
};

/** The 20-line stub of the shell's registry (#650): captures what a panel registers. */
const registered: Array<{ id: string; panel: Panel }> = [];
const g = globalThis as unknown as { window?: { agentboxUI?: unknown; agentboxTasks?: Ui }; agentboxTasks?: Ui };
g.window = { agentboxUI: { register: (id: string, panel: Panel) => { registered.push({ id, panel }); } } };
// A non-literal specifier: the panel is a plain browser script with no types, imported for its side effect.
const panelPath = '../hub/ui/tasks.js';
await import(panelPath);
const ui = g.window!.agentboxTasks!;

const NOW = 1_000_000;
const task = (over: Record<string, unknown> = {}) => ({ id: 1, title: 'a task', role: 'coder', status: 'ready', owner: null, waiting_on: null, waiting_for: null, claimed_at: null, deps: [], ...over });
const opts = { now: NOW, stalledMs: 60_000 };

test('the panel registers with the shell under the contract: id, title, order, mount', () => {
  assert.equal(registered.length, 1);
  assert.equal(registered[0]!.id, 'tasks');
  assert.equal(registered[0]!.panel.title, 'Tasks, teams and channels');
  assert.equal(registered[0]!.panel.order, 30);
  assert.equal(typeof registered[0]!.panel.mount, 'function');
});

test('a task lands in one column: queued, running, waiting on a human, stalled, done', () => {
  assert.equal(ui.columnOf(task(), opts), 'queued');
  assert.equal(ui.columnOf(task({ owner: 'coder', claimed_at: NOW - 1_000 }), opts), 'running');
  assert.equal(ui.columnOf(task({ status: 'waiting', owner: 'coder', waiting_on: 'human', waiting_for: 7 }), opts), 'waiting');
  assert.equal(ui.columnOf(task({ status: 'waiting', owner: 'coder', waiting_on: 'reviewer' }), opts), 'stalled');
  assert.equal(ui.columnOf(task({ owner: 'coder', claimed_at: NOW - 120_000 }), opts), 'stalled');
  assert.equal(ui.columnOf(task({ status: 'done' }), opts), 'done');
  assert.equal(ui.columnOf(task({ status: 'failed' }), opts), 'done');
  assert.equal(ui.stalledReason(task({ status: 'waiting', owner: 'coder', waiting_on: 'reviewer' }), opts), 'waiting for reviewer');
  assert.equal(ui.stalledReason(task({ owner: 'coder', claimed_at: NOW - 120_000 }), opts), 'claim past the limit');
  assert.equal(ui.stalledReason(task(), opts), 'unowned');
  assert.equal(ui.stalledReason(task({ owner: 'coder', claimed_at: NOW - 1_000 }), opts), null);
});

test('a card carries id, title, owner, claim age, deps, the last event and a stalled reason', () => {
  const c = ui.cardOf(task({ id: 4, title: 'ship', owner: 'coder', claimed_at: NOW - 5_000, deps: [1, 2] }), opts);
  assert.equal(c.id, 4);
  assert.equal(c.title, 'ship');
  assert.equal(c.owner, 'coder');
  assert.equal(c.state, 'running');
  assert.equal(c.claimAgeMs, 5_000);
  assert.deepEqual(c.deps, [1, 2]);
  const stalled = ui.cardOf(task({ status: 'waiting', owner: 'coder', waiting_on: 'human', waiting_for: 9 }), opts);
  assert.equal(stalled.waitingFor, 9);
  assert.equal(stalled.waitingOn, 'human');
});

test('columnsOf groups every task once, in column order', () => {
  const cols = ui.columnsOf([task({ id: 1 }), task({ id: 2, owner: 'coder', claimed_at: NOW - 1_000 }), task({ id: 3, status: 'done' })], opts);
  assert.deepEqual(Object.keys(cols), ui.COLUMNS);
  assert.deepEqual(cols.queued!.map((c) => c.id), [1]);
  assert.deepEqual(cols.running!.map((c) => c.id), [2]);
  assert.deepEqual(cols.done!.map((c) => c.id), [3]);
});

test('the live index folds the stream: queued, claimed, done, with the last event and sequence', () => {
  let index: Record<string, unknown> = { lastSeq: 0, states: {} };
  index = ui.reduce(index, { seq: 5, at: NOW, kind: 'task', member: 'human', task: 7, text: 'task 7 queued by human' });
  index = ui.reduce(index, { seq: 6, at: NOW + 1, kind: 'claim', member: 'coder', task: 7, text: 'task 7 (coder) claimed' });
  assert.equal(index.lastSeq, 6);
  const states = index.states as Record<number, Record<string, unknown>>;
  assert.equal(states[7]!.state, 'running');
  assert.equal(states[7]!.owner, 'coder');
  assert.equal(states[7]!.last, 'task 7 (coder) claimed');
  index = ui.reduce(index, { seq: 7, at: NOW + 2, kind: 'result', member: 'coder', task: 7, text: 'task 7 done commit abc' });
  assert.equal((index.states as Record<number, Record<string, unknown>>)[7]!.state, 'done');
  // A merged or closed task ends too; an event with no task changes only the sequence.
  index = ui.reduce(index, { seq: 8, at: NOW + 3, kind: 'merged', member: 'coder', task: 8, text: 'task 8 merged' });
  assert.equal((index.states as Record<number, Record<string, unknown>>)[8]!.state, 'done');
  assert.equal(ui.reduce(index, { seq: 9, at: NOW + 4, kind: 'note', member: 'coder', task: null, text: 'x' }).lastSeq, 9);
});

test('merge applies the live last event to the fetched tasks', () => {
  const index = { lastSeq: 6, states: { 7: { id: 7, state: 'running', owner: 'coder', last: 'task 7 (coder) claimed', at: NOW } } };
  const merged = ui.merge([task({ id: 7, title: 'live' })], index);
  assert.equal(merged[0]!.title, 'live');
  assert.equal(merged[0]!.lastEvent, 'task 7 (coder) claimed');
  assert.equal(merged[0]!.owner, 'coder');
});

test('the inline actions match the card: reply on a human question, interrupt while running, retry when done', () => {
  const waiting = ui.actionsFor({ id: 3, owner: 'coder', state: 'waiting', waitingOn: 'human', waitingFor: 42, title: 'x' });
  const reply = waiting.find((a) => a.id === 'reply')!;
  assert.equal(reply.tool, 'send');
  assert.deepEqual(reply.args, { to: 'coder', reply_to: 42 });
  assert.equal(reply.input, 'text');

  const running = ui.actionsFor({ id: 3, owner: 'coder', state: 'running', title: 'x' });
  assert.deepEqual(running.map((a) => a.id), ['send', 'interrupt', 'pause', 'drain', 'cancel']);
  assert.equal(running.find((a) => a.id === 'interrupt')!.tool, 'interrupt');
  assert.equal(running.find((a) => a.id === 'pause')!.confirm, true);
  assert.equal(running.find((a) => a.id === 'cancel')!.confirm, true);

  const done = ui.actionsFor({ id: 3, owner: 'coder', state: 'done', title: 'x' });
  assert.equal(done.find((a) => a.id === 'retry')!.tool, 'retry_task');
  assert.deepEqual(done.find((a) => a.id === 'retry')!.args, { id: 3 });
});

test('the HTML shows the columns, a card with its actions, the teams and the channels', () => {
  const html = ui.html({ tasks: [task({ id: 9, title: 'fix it', owner: 'coder', claimed_at: NOW - 1_000 })], teams: [{ name: 'core', state: 'formed', aim: 'ship', members: 'coder (lead)' }], channels: [{ channel_id: 'ops', policy: 'quorum:2', subscribers: ['coder', 'reviewer'], history: 4 }], index: { lastSeq: 0, states: {} }, now: NOW, stalledMs: 60_000 });
  for (const name of ui.COLUMNS) assert.match(html, new RegExp(`data-col="${name}"`));
  assert.match(html, /#9<\/b> fix it/);
  assert.match(html, /data-tool="interrupt"/);
  assert.match(html, /core \[formed\]: ship/);
  assert.match(html, /ops \[quorum:2\]: coder, reviewer — 4 messages/);
});

finishFile();
