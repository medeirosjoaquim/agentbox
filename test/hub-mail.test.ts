// Moved from test/hub.test.ts (#369): the mail area, on the shared harness of test/hub-helpers.ts.
import assert from 'node:assert/strict';
import { execFileSync, execSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { agentFromHarness, parseConfig, budgetLimits, profileHash } from '../hub/config.ts';
import { nextCron, parseAt, parseCron, parseDuration } from '../hub/cron.ts';
import { runLoginLive, skippedLogin } from './login-live.ts';
import { heartbeatStatus, nextHeartbeat, Scheduler } from '../hub/scheduler.ts';
import { Fleet, restoreSpawned } from '../hub/fleet.ts';
import { duration, oneLine, tail } from '../hub/format.ts';
import { buildImage } from '../hub/image.ts';
import { startServer } from '../hub/server.ts';
import { Bots, startBotServer } from '../hub/bots.ts';
import { createArgs, createVm, ensureVm, execPrefix, launchSpec, MSB_TIMEOUTS, removeVm, startVm, stopVm, sweepSecretDirs } from '../hub/agents.ts';
import { openPr, quote, repoFromUrl } from '../hub/github.ts';
import type { AgentConfig } from '../hub/config.ts';
import { deliverEvents } from '../hub/notify.ts';
import { Repo, UncommittedChanges, cwdProblem } from '../hub/repo.ts';
import { advanceRuns, decideRun, retryRun, runView, startRun } from '../hub/runs.ts';
import { prLabel } from '../hub/store.ts';
import { board, boardFrom, boardText, leadLine, modeName } from '../hub/board.ts';
import { buildReport, reportHtml, reportMarkdown } from '../hub/report.ts';
import { replayRun, replayText } from '../hub/replay.ts';
import { costOf, Meter } from '../hub/metering.ts';
import { parseCoordination } from '../hub/coordination.ts';
import { exportRun, scrub } from '../hub/export.ts';
import { OPERATOR, operator } from '../hub/operator.ts';
import { pollSources } from '../hub/sources.ts';
import { goalTasks, parseRoster, rosterAgents } from '../hub/lifecycle.ts';
import { evalRoster, loadEvalConfig, partsOf, runEval, standInMsb } from '../eval/harness.ts';
import { keyUsers, missingKeys, secretConf } from '../hub/secrets.ts';
import { gateConfig } from '../scripts/gate-isolation.ts';
import { ACTIVITY, FINDING_LIMITS, NOTE_LIMITS, Store } from '../hub/store.ts';
import { Tokens } from '../hub/tokens.ts';
import { Verify } from '../hub/verify.ts';
import { livePlan, redact } from './kimi-live.ts';

import { test, finishFile, after, hub, until, settle, clock, client, botClient, agent, led, fake, freePort, toHuman, toLead, WAIT_MS,
  ports, pause, roomSize, deliveryProfiles, inboxes, waitingFor, still, hubProcess } from './hub-helpers.ts';

test('mail is claimed under a turn, not read, until the turn is settled or put back', () => {
  const store = new Store(join(mkdtempSync(join(tmpdir(), 'hub-')), 'hub.db'));
  after(() => store.close());
  store.send({ from: 'human', to: 'coder', body: 'one', taskId: null });
  store.send({ from: 'human', to: 'coder', body: 'two', taskId: null });
  assert.equal(store.hasUnread('coder'), true);

  // A claim names the turn; the message is not read until the turn settles.
  const first = store.recordTurn('coder');
  const mail = store.takeUnread('coder', first);
  assert.deepEqual(mail.map((m) => m.body), ['one', 'two']);
  assert.ok(mail.every((m) => m.read_at === null && m.delivery_id));
  assert.equal(store.hasUnread('coder'), false);
  assert.deepEqual(store.takeUnread('coder', first), []);
  assert.deepEqual(store.claims('coder', first).map((c) => [c.turn, c.message_id, c.delivery_id]), mail.map((m) => [first, m.id, m.delivery_id]));

  // The turn failed: back to unread, and delivered again under the same ids, by a later turn.
  store.markUnread(mail.map((m) => m.id));
  assert.equal(store.hasUnread('coder'), true);
  assert.deepEqual(store.claims('coder', first), []);
  const second = store.recordTurn('coder');
  const again = store.takeUnread('coder', second);
  assert.deepEqual(again.map((m) => m.delivery_id), mail.map((m) => m.delivery_id));
  assert.deepEqual(again.map((m) => m.read_at), [null, null]);
  assert.deepEqual(store.claims('coder', second).map((c) => c.message_id), mail.map((m) => m.id));
  assert.deepEqual(store.claims('coder', first), []);

  // Settled by finish_task: read for good, and the claims of that turn are gone.
  store.settle('coder', second);
  assert.deepEqual(store.claims('coder', second), []);
  assert.ok(store.recentMessages().every((m) => m.read_at !== null));
  assert.equal(store.hasUnread('coder'), false);
  store.markUnread(mail.map((m) => m.id)); // a late failure of that turn must not put them back
  assert.equal(store.hasUnread('coder'), false);

  // Without a turn, as the human reads, mail is read at once.
  store.send({ from: 'coder', to: 'human', body: 'done', taskId: null });
  assert.equal(store.takeUnread('human').length, 1);
  assert.equal(store.hasUnread('human'), false);
  assert.deepEqual(store.claims('human', first), []);
});

test('mail claimed by a turn the hub died in is delivered again after a restart, under the same id', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'restart-'));
  const config = (command: string[]) => writeFileSync(join(dir, 'hub.config.json'), JSON.stringify({
    port: ports.take(), tickMs: 20, agents: [agent('coder', { command })] }));
  // The agent starts slowly, so the hub is killed after the claim and long before the prompt.
  const slow = ['sh', '-c', 'sleep 30 && exec "$0" "$1"', 'sh', ...fake];
  config(slow);
  const store = new Store(join(dir, 'hub.db'));
  store.send({ from: 'human', to: 'coder', body: 'LOST-MAIL', taskId: null });
  const claimed = () => new DatabaseSync(join(dir, 'hub.db')).prepare('SELECT turn, message_id, delivery_id FROM claims').all() as { turn: number; message_id: number; delivery_id: string }[];

  const first = hubProcess(dir, process.env.PATH!);
  await until(() => claimed().length === 1);
  const [claim] = claimed();
  assert.equal(store.hasUnread('coder'), false);
  await first.signal('SIGKILL'); // the hub cannot put the mail back
  assert.deepEqual(claimed(), [claim]);

  config(fake);
  const second = hubProcess(dir, process.env.PATH!);
  // The claim of the dead turn is given to the turn that delivers it again: same message, same delivery id.
  await until(() => claimed().length === 1 && claimed()[0]!.turn > claim!.turn);
  const [again] = claimed();
  assert.equal(again.message_id, claim!.message_id);
  assert.equal(again.delivery_id, claim!.delivery_id);
  assert.equal(store.recentMessages().find((m) => m.id === claim!.message_id)!.body, 'LOST-MAIL');
  await until(() => store.turnsLastHour('coder') >= 2);
  await second.signal('SIGINT');
  assert.equal(second.stderr(), '');
});

test('a failed turn restores only its own unsettled mail: the orchestrator with no task, and a late inbox reply', async () => {
  const { cfg, store, scheduler } = await hub({ ...led, agents: [agent('coder')] });
  store.send({ from: 'human', to: 'orchestrator-fake', body: 'CRASH-ONCE', taskId: null });
  const first = { id: store.lastMessageId() };
  await until(() => scheduler.progress().find((p) => p.name === 'orchestrator-fake')!.last_error !== null); // the turn failed
  // The failed turn put the message back, not a copy: the next turn takes the same row, under the same delivery id.
  // It may have taken it already, so this is read from the database rather than from the inbox.
  const claims = () => new DatabaseSync(cfg.db).prepare('SELECT message_id, delivery_id FROM claims').all() as { message_id: number; delivery_id: string }[];
  assert.deepEqual(claims().map((c) => c.message_id), [first.id]);
  assert.equal(store.recentMessages().filter((m) => m.recipient === 'orchestrator-fake').length, 1);
  const delivery = claims()[0]!.delivery_id;
  assert.equal(store.hasUnread('coder'), false); // and nobody else's mail was touched
  // The redelivered turn goes well, with a second message read on the way: neither comes back.
  store.send({ from: 'human', to: 'orchestrator-fake', body: 'NO-TASK-REPLY', taskId: null });
  await until(() => store.hasUnread('human'));
  await until(() => !store.hasUnread('orchestrator-fake') && !['active', 'suspect'].includes(scheduler.progress().find((p) => p.name === 'orchestrator-fake')!.state));
  await settle();
  assert.equal(store.hasUnread('orchestrator-fake'), false);
  assert.equal(store.turnsLastHour('orchestrator-fake'), 2);
  assert.equal(claims().find((c) => c.message_id === first.id)?.delivery_id, delivery); // redelivered as the same delivery

  // Mail read outside any turn is read for good: a failed turn puts back only what its own turn claimed, not that.
  store.send({ from: 'human', to: 'coder', body: 'late', taskId: null });
  const late = store.lastMessageId();
  assert.deepEqual(store.takeUnread('coder').map((m) => m.id), [late]);
  scheduler.delivered('coder', [late]);
  store.markUnread([late]);
  assert.equal(store.hasUnread('coder'), false);
});

test('mail survives a crashed turn', async () => {
  const { store } = await hub();
  store.send({ from: 'human', to: 'coder', body: 'CRASH', taskId: null });
  await until(() => store.turnsLastHour('coder') >= 2); // delivered again
});

test('mail read with inbox survives a crashed turn', async () => {
  const { store } = await hub();
  const a = store.createTask({ title: 'x', spec: 'POLL', role: 'coder', createdBy: 'human' });
  await until(() => store.task(a)!.prepared === 1);
  store.send({ from: 'human', to: 'coder', body: 'REDELIVERED', taskId: null });
  await until(() => store.task(a)!.status === 'done');
  assert.equal(store.task(a)!.summary, 'got the mail again');
});

test('mail that crashes every turn does not retry forever', async () => {
  const { store } = await hub();
  const a = store.createTask({ title: 'x', spec: 'POLL', role: 'coder', createdBy: 'human' });
  await until(() => store.task(a)!.prepared === 1);
  store.send({ from: 'human', to: 'coder', body: 'CRASH', taskId: null });
  await until(() => store.task(a)!.status === 'failed');
});

test('mail acted on before finish_task is not redelivered when the turn then fails', async () => {
  const { store, scheduler } = await hub({ coordination: { routing: 'push' } });
  const a = store.createTask({ title: 'x', spec: 'DONE-THEN-DIE', role: 'coder', createdBy: 'human' });
  await until(() => store.task(a)!.prepared === 1);
  store.send({ from: 'human', to: 'coder', body: 'do it', taskId: null });
  await until(() => store.task(a)!.status === 'done');
  await until(() => scheduler.progress().find((p) => p.name === 'coder')!.last_error !== null); // the turn failed
  assert.equal(store.hasUnread('coder'), false);
  await settle(); // long enough for a redelivery to start a turn
  assert.equal(store.turnsLastHour('coder'), 1);
});

test('mail acted on before a cancelled turn is not redelivered', async () => {
  const { store, scheduler } = await hub();
  const a = store.createTask({ title: 'x', spec: 'INBOX-HANG', role: 'coder', createdBy: 'human' });
  await until(() => store.task(a)!.prepared === 1);
  store.send({ from: 'human', to: 'coder', body: 'do it', taskId: null });
  await until(() => !store.hasUnread('coder')); // read with inbox
  scheduler.cancel(a, 'stop');
  await until(() => !['active', 'suspect'].includes(scheduler.progress().find((p) => p.name === 'coder')!.state)); // the killed turn failed
  assert.equal(store.hasUnread('coder'), false);
});

test('every message from the human gets an answer, and only then', async () => {
  const { store } = await hub(led);
  const lead = 'orchestrator-fake';
  const turn = async (from: string, body: string) => {
    const turns = store.turnsLastHour(lead);
    store.send({ from, to: lead, body, taskId: null });
    await until(() => store.turnsLastHour(lead) > turns);
    await settle(); // the turn ends, and nothing follows from it
    assert.equal(store.turnsLastHour(lead), turns + 1);
  };
  await turn('human', 'TEXT-GOAL');
  await turn('human', 'ANSWERED-GOAL');
  await turn('human', 'MUTE-GOAL');
  await turn('hub', 'TEXT-GOAL'); // not from the human: its text stays in the log
  assert.deepEqual(toHuman(store), [
    [lead, '(turn text, forwarded by the hub) Created task #4'],
    [lead, 'on it'],
    ['hub', `${lead} ended its turn without replying.`],
  ]);
});

test('two idle agents that reply to each other are stopped with a visible reason, one notice, and still get the human\'s mail', async () => {
  const logs: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => { logs.push(a.join(' ')); };
  try {
    const { store, scheduler } = await hub({ maxReplyLoop: 3 });
    const a = store.createTask({ title: 'x', spec: 'PING reviewer', role: 'coder', createdBy: 'human' });
    await until(() => store.task(a)!.status === 'done');
    const pair = () => store.recentMessages().filter((m) => [m.sender, m.recipient].every((x) => x === 'coder' || x === 'reviewer'));
    const states = () => scheduler.progress().filter((p) => ['coder', 'reviewer'].includes(p.name)).map((p) => p.state);
    await until(() => states().every((s) => s.startsWith('stopped (reply loop with')));
    assert.deepEqual(pair().map((m) => [m.sender, m.recipient, m.reply_to !== null]), // the ping and two replies; the third was refused
      [['coder', 'reviewer', false], ['reviewer', 'coder', true], ['coder', 'reviewer', true]]);
    assert.ok(logs.includes('[coder] reply loop with reviewer stopped by the hub; it stays stopped until the human writes'));
    assert.ok(logs.includes('[reviewer] reply loop with coder stopped by the hub; it stays stopped until the human writes'));
    await settle(); // long enough for a further reply
    assert.equal(pair().length, 3); // the loop is over
    const notices = () => store.recentMessages().filter((m) => m.sender === 'hub' && m.recipient === 'human' && m.body.includes('kept replying'));
    assert.equal(notices().length, 1); // no alert storm

    for (const name of ['reviewer', 'coder']) { // the human still reaches both, and that ends the stop
      store.send({ from: 'human', to: name, body: 'ECHO are you there?', taskId: null });
      await until(() => store.recentMessages().some((m) => m.sender === name && m.recipient === 'human' && m.reply_to !== null));
    }
    await until(() => states().every((s) => s === 'idle' || s === 'asleep')); // both turns over, neither stopped any more
    assert.equal(notices().length, 1);
    assert.equal(pair().length, 3);
  } finally { console.log = log; }
});

test('taking unread mail claims it for the inbox turn instead of marking it read', () => {
  const { store, send } = inboxes();
  const one = send('coder', 'one');
  send('coder', 'two');
  send('lead', 'for the lead');
  const turn = store.recordTurn('coder');
  const [first, second] = store.takeUnread('coder', turn);
  assert.deepEqual([first!.id, second!.id], [one, one + 1]);
  assert.ok(first!.delivery_id && second!.delivery_id && first!.delivery_id !== second!.delivery_id);
  assert.equal(store.hasUnread('coder'), false); // claimed, not read: the row is kept, not a read mark
  assert.equal(store.message(first!.id)!.read_at, null);
  assert.deepEqual(store.claims('coder', turn).map((c) => [c.message_id, c.state]), [[one, 'claimed'], [one + 1, 'claimed']]);
  assert.deepEqual(store.takeUnread('coder', turn), []); // not delivered again in this turn
  assert.equal(store.hasUnread('lead'), true); // another recipient's inbox is its own
});

test('a failed turn releases its claims, and the mail comes back under the same delivery id', () => {
  const { store, send } = inboxes();
  const id = send('coder', 'again');
  const [claim] = store.takeUnread('coder', store.recordTurn('coder'));
  store.markUnread([id]);
  assert.equal(store.hasUnread('coder'), true);
  const [again] = store.takeUnread('coder', store.recordTurn('coder')); // taken again, in the next turn
  assert.equal(again!.id, id);
  assert.equal(again!.delivery_id, claim!.delivery_id); // at-least-once: the same delivery
  assert.equal(store.hasUnread('coder'), false);
});

test('settlement keeps what a finished turn claimed, also across a restart, and a failure restores only unsettled mail', () => {
  const { path, store, send } = inboxes();
  const settled = send('coder', 'acted on');
  const turn = store.recordTurn('coder');
  store.takeUnread('coder', turn);
  store.settle('coder', turn); // what finish_task does
  const later = send('coder', 'arrived after');
  const next = store.recordTurn('coder');
  store.takeUnread('coder', next);
  store.markUnread([settled, later]); // the turn that read both fails
  const reopened = new Store(path); // as after a hub restart
  assert.equal(reopened.recoverClaims(), 0); // nothing is still claimed: the finished turn is not delivered again
  assert.deepEqual(reopened.takeUnread('coder', reopened.recordTurn('coder')).map((m) => m.id), [later]);
});

test('unrelated mail, hub traffic and a stale reply from the same agent leave the wait and its deadline intact, on both delivery paths', async () => {
  const c = clock(); // the hub's time is this clock: the deadline passes when the test moves it, not when real time does
  const { store, scheduler } = await hub({ replyTimeoutMs: 1200, coordination: { routing: 'push' }, agents: [agent('coder'), agent('reviewer'), agent('planner')] }, c.now);
  const old = store.send({ from: 'planner', to: 'coder', body: 'earlier note', taskId: null });
  store.takeUnread('coder');
  const a = store.createTask({ title: 'x', spec: 'WAIT-PEER planner', role: 'coder', createdBy: 'human' });
  await until(() => store.task(a)!.status === 'waiting');
  const w = waitingFor(store, a);
  assert.equal(w.on, 'planner');
  const idle = () => !['active', 'suspect'].includes(scheduler.progress().find((p) => p.name === 'coder')!.state);

  // Delivered by the scheduler, then more read with inbox during that turn.
  const fyi = store.send({ from: 'reviewer', to: 'coder', body: 'fyi', taskId: null });
  await until(() => !store.hasUnread('coder'));
  store.send({ from: 'hub', to: 'coder', body: 'hub traffic', taskId: null });
  await until(() => !store.hasUnread('coder') && idle());
  still(store, a, w);

  // A reply of the asked agent that names another message is stale: it does not resume the task.
  store.send({ from: 'planner', to: 'coder', body: 'spaces', taskId: a, replyTo: old });
  await until(() => !store.hasUnread('coder') && idle());
  still(store, a, w);
  await settle();
  still(store, a, w);
  assert.equal(store.turnsLastHour('coder'), 4); // the question, and one turn per delivery

  // The deadline is the original one: the wait ends when it would have without the mail.
  // The deadline is the original one, and only the clock passing it ends the wait: no mail did. It counts from the
  // question, which the store stamps in real time, so move the hub's clock past that.
  c.advance(Math.max(0, w.since + 1300 - c.now()));
  await until(() => store.task(a)!.status === 'done');
  assert.equal(store.task(a)!.summary, 'went ahead alone');
  assert.ok(c.now() >= w.since + 1200, 'resumed only once the clock had passed the deadline');
  assert.equal(store.messagesOnTask(a), 2); // the question and the stale reply
});

test('a matching reply resumes the task once, also across a restart; a human wait never times out', async () => {
  const db = join(mkdtempSync(join(tmpdir(), 'reply-')), 'hub.db');
  const c = clock();
  const first = await hub({ db, replyTimeoutMs: 100, coordination: { routing: 'push' } }, c.now);
  const a = first.store.createTask({ title: 'x', spec: 'ASK-HUMAN', role: 'coder', createdBy: 'human' });
  await until(() => first.store.task(a)!.status === 'waiting');
  const w = waitingFor(first.store, a);
  assert.equal(w.on, 'human');
  c.advance(1000);
  await settle();
  still(first.store, a, w); // the clock is past replyTimeoutMs: waiting on the human never times out
  await first.scheduler.stop();

  // The answer arrives while the hub is down; a restart delivers it and resumes the task once.
  first.store.send({ from: 'human', to: 'coder', body: 'spaces', taskId: a, replyTo: w.for });
  first.store.close();
  const { store } = await hub({ db, replyTimeoutMs: 100, coordination: { routing: 'push' } }, c.now);
  await until(() => store.task(a)!.status === 'running');
  assert.equal(store.task(a)!.waiting_for, null);
  assert.equal(store.turnsLastHour('coder'), 2); // the question, then one resumed turn
  assert.deepEqual(store.takeUnread('coder'), []);
});

test('reading unrelated messages cannot make the scheduler retry or give up the waiting task', async () => {
  const { store, scheduler } = await hub({ coordination: { routing: 'push' }, agents: [agent('coder'), agent('reviewer'), agent('planner')] });
  const a = store.createTask({ title: 'x', spec: 'WAIT-INBOX', role: 'coder', createdBy: 'human' });
  await until(() => store.task(a)!.status === 'waiting');
  const w = waitingFor(store, a);
  const idle = () => !['active', 'suspect'].includes(scheduler.progress().find((p) => p.name === 'coder')!.state);
  for (const from of ['reviewer', 'planner', 'human']) { // more than maxAttempts turns that only read mail
    const m = store.send({ from, to: 'coder', body: 'unrelated', taskId: null });
    await until(() => !store.hasUnread('coder'));
    store.send({ from: 'planner', to: 'coder', body: 'also unrelated', taskId: a, replyTo: m }); // read with inbox in that turn
    await until(() => !store.hasUnread('coder') && idle());
  }
  await settle();
  still(store, a, w); // waiting, no attempt spent, so nothing to retry or give up
  assert.equal(store.task(a)!.status, 'waiting');
  assert.equal(store.turnsLastHour('coder'), 4); // the question, then one turn per delivery
});

test('a database made before urgent messages existed keeps working: the new columns are added on open', () => {
  const dir = mkdtempSync(join(tmpdir(), 'olddb-'));
  const db = join(dir, 'hub.db');
  const old = new DatabaseSync(db);
  old.exec(`CREATE TABLE tasks (id INTEGER PRIMARY KEY, title TEXT NOT NULL, spec TEXT NOT NULL, role TEXT NOT NULL, assignee TEXT,
    status TEXT NOT NULL, owner TEXT, waiting_on TEXT, waiting_since INTEGER, attempts INTEGER NOT NULL DEFAULT 0, prepared INTEGER NOT NULL DEFAULT 0,
    created_by TEXT NOT NULL, summary TEXT, commit_sha TEXT);
    CREATE TABLE messages (id INTEGER PRIMARY KEY, sender TEXT NOT NULL, recipient TEXT NOT NULL, task_id INTEGER REFERENCES tasks(id), body TEXT NOT NULL,
    reply_to INTEGER REFERENCES messages(id), created_at INTEGER NOT NULL DEFAULT (unixepoch()), read_at INTEGER);`);
  old.prepare('INSERT INTO messages (sender, recipient, body) VALUES (?, ?, ?)').run('planner', 'coder', 'old mail');
  old.close();

  const store = new Store(db);
  const id = store.send({ from: 'planner', to: 'coder', body: 'new', taskId: null, urgent: true });
  assert.deepEqual(store.takeUnread('coder').map((m) => [m.id, m.body, m.urgent]), [[1, 'old mail', 0], [id, 'new', 1]]);
  assert.equal(store.urgent(0).length, 1);
  store.delivered(id);
  const again = new Store(db); // opening it a second time adds nothing twice
  assert.equal(again.message(id)!.delivered_ms !== null, true);
  again.close();
  store.close();

  // A database that already has run_steps (made after #129) but not the three columns: it gets them too.
  const newer = join(mkdtempSync(join(tmpdir(), 'middb-')), 'hub.db');
  const mid = new DatabaseSync(newer);
  mid.exec(`CREATE TABLE run_steps (id INTEGER PRIMARY KEY);
    CREATE TABLE messages (id INTEGER PRIMARY KEY, sender TEXT NOT NULL, recipient TEXT NOT NULL, task_id INTEGER, body TEXT NOT NULL,
    reply_to INTEGER, created_at INTEGER NOT NULL DEFAULT (unixepoch()), read_at INTEGER);`);
  mid.close();
  const s = new Store(newer);
  const late = s.send({ from: 'planner', to: 'coder', body: 'late', taskId: null, urgent: true });
  s.delivered(late);
  assert.equal(s.urgent(0)[0]!.latency_ms !== null, true);
  s.close();
});

test('an urgent message is steered only into a prompt in flight: a worker that is busy without a turn leaves it queued', async () => {
  const { store, scheduler } = await hub({ ...led, agents: [agent('coder', { steer: true }), agent('reviewer')] });
  const warm = store.createTask({ title: 'warm', spec: 'LEAD-OK', role: 'coder', createdBy: 'human' });
  await until(() => store.task(warm)!.status === 'done'); // its agent process is up and idle
  const coder = (scheduler as unknown as { workers: { cfg: { name: string }; busy: boolean; prompting: boolean }[] }).workers.find((w) => w.cfg.name === 'coder')!;
  await until(() => !coder.busy); // its turn on the task has ended
  assert.equal(coder.prompting, false);
  coder.busy = true; // as while collecting a failed task or stopping the VM: busy, but nobody is listening
  const id = store.send({ from: 'reviewer', to: 'coder', body: 'stop, the benchmark is invalid', taskId: null, urgent: true });
  assert.equal(await scheduler.steer(id, 'coder', 'stop'), false);
  assert.equal(store.urgent(0)[0]!.state, 'queued');
  assert.equal(store.hasUnread('coder'), true); // it waits for the next turn
  coder.busy = false;
});

test('a burst of peer mail, urgent or not, is one delivery with every body kept in order', async () => {
  const { store } = await hub({ coordination: { routing: 'push' } });
  const a = store.createTask({ title: 'x', spec: 'BURST', role: 'coder', createdBy: 'human' });
  await until(() => store.task(a)!.prepared === 1);
  for (const body of ['first note', 'second note', 'third note']) {
    store.send({ from: 'planner', to: 'coder', body, taskId: null, urgent: body === 'second note' });
  }
  await until(() => store.task(a)!.status === 'done');
  assert.equal(store.task(a)!.summary, 'burst ["first note","second note","third note"]');
  assert.equal(store.turnsLastHour('coder'), 1); // one turn, not one per message
  assert.equal(store.hasUnread('coder'), false);
  assert.equal(store.recentMessages().find((m) => m.body === 'second note')!.delivered_ms !== null, true); // the urgent one records when it arrived
});

test('a burst respects the per-turn message cap: the oldest go first and the rest wait for the next turn', async () => {
  const { store } = await hub({ maxMessagesPerTask: 2 });
  const bursts = () => store.noteTitles().filter((n) => n.title.startsWith('burst ')).map((n) => JSON.parse(store.note(n.id)!.body));
  const a = store.createTask({ title: 'x', spec: 'BURST', role: 'coder', createdBy: 'human' });
  await until(() => store.task(a)!.prepared === 1);
  for (const body of ['first', 'second', 'third', 'fourth', 'fifth']) store.send({ from: 'planner', to: 'coder', body, taskId: null });
  await until(() => store.task(a)!.status === 'done');
  assert.deepEqual(bursts(), [['first', 'second']]); // the cap, oldest first
  assert.equal(store.hasUnread('coder'), true); // the rest is still unread, claimed by nobody
  await until(() => bursts().length === 3); // then two, then one: each a whole delivery, in order
  assert.deepEqual(bursts(), [['first', 'second'], ['third', 'fourth'], ['fifth']]);
  assert.equal(store.hasUnread('coder'), false);
});

test('inbox: a mailbox of 50 messages is taken in pages by count, in order, and nothing is lost', () => {
  const store = new Store(join(mkdtempSync(join(tmpdir(), 'pages-')), 'hub.db'));
  for (let i = 1; i <= 50; i++) store.send({ from: 'human', to: 'coder', body: `m${i}`, taskId: null });
  assert.equal(store.unreadCount('coder'), 50);
  const page = { messages: 20, bytes: 16_000 };
  const got = [1, 2, 3].map(() => store.takeUnread('coder', null, undefined, page.messages, page.bytes).map((m) => m.body));
  assert.deepEqual(got.map((p) => p.length), [20, 20, 10]);
  assert.deepEqual(got.flat(), Array.from({ length: 50 }, (_, i) => `m${i + 1}`)); // oldest first, every one once
  assert.deepEqual(store.takeUnread('coder', null, undefined, page.messages, page.bytes), []);
  assert.equal(store.unreadCount('coder'), 0);
  assert.equal(store.hasUnread('coder'), false);
  store.close();
});

test('inbox: pages are bounded by bytes too; a message too big for a page is taken alone', () => {
  const store = new Store(join(mkdtempSync(join(tmpdir(), 'pages-')), 'hub.db'));
  const big = 'x'.repeat(1000);
  for (const body of [big, big, big, big, 'small', big]) store.send({ from: 'human', to: 'coder', body, taskId: null });
  const page = { messages: 20, bytes: 2500 };
  const sizes = () => store.takeUnread('coder', null, undefined, page.messages, page.bytes).map((m) => m.body.length);
  assert.deepEqual(sizes(), [1000, 1000]); // a third would exceed 2500 bytes
  assert.deepEqual(sizes(), [1000, 1000, 5]); // "small" fits after two big ones
  assert.deepEqual(sizes(), [1000]); // alone although larger than the page: it must not block
  assert.deepEqual(sizes(), []);
  // Multi-byte characters count as bytes: 600 é are 1200 bytes, so 400 more do not fit in a page of 1500.
  store.send({ from: 'human', to: 'coder', body: 'é'.repeat(600), taskId: null });
  store.send({ from: 'human', to: 'coder', body: 'y'.repeat(400), taskId: null });
  assert.deepEqual(store.takeUnread('coder', null, undefined, 20, 1500).map((m) => m.body.length), [600]);
  assert.deepEqual(store.takeUnread('coder', null, undefined, 20, 1500).map((m) => m.body.length), [400]);
  store.close();
});

test('inbox: the inbox tool pages too, and says how many are still unread', async () => {
  const { store, cfg, tokens } = await hub({ tickMs: 10_000, agents: [agent('coder')], inboxPage: { messages: 4, bytes: 100 } });
  const sent = Array.from({ length: 11 }, (_, i) => store.send({ from: 'human', to: 'coder', body: `m${i + 1}`, taskId: null }));
  const c = await client(cfg.port, tokens.of('coder'));
  const read = async () => JSON.parse(((await c.callTool({ name: 'inbox', arguments: {} })).content as { text: string }[])[0]!.text);
  const ids = (page: { id: number }[]) => page.map((m) => m.id);
  const first = await read();
  assert.deepEqual(ids(first).slice(0, 4), sent.slice(0, 4)); // oldest first, a page of four
  assert.equal(first.at(-1)!.from, 'hub'); // the last entry says what is still waiting
  assert.match(first.at(-1)!.body, /\(7 more unread messages: call inbox for the next page\.\)/);
  assert.match((await read()).at(-1)!.body, /\(3 more unread messages/);
  assert.equal((await read()).at(-1)!.from, 'human'); // the last page leaves nothing, so it names nothing
  assert.equal(((await c.callTool({ name: 'inbox', arguments: {} })).content as { text: string }[])[0]!.text, 'No new messages.');
  assert.deepEqual(store.recentMessages(100).filter((m) => sent.includes(m.id)).map((m) => m.delivery_id !== null), sent.map(() => true)); // each delivered once, under its own id
  await c.close();
});

test('inbox: the scheduler delivers a full mailbox over several turns, in order, naming what is still unread', async () => {
  const { store, cfg } = await hub({ agents: [agent('coder')], inboxPage: { messages: 4, bytes: 100 } });
  const sent = Array.from({ length: 11 }, (_, i) => { store.send({ from: 'human', to: 'coder', body: `m${i + 1}`, taskId: null }); return store.lastMessageId(); });
  const pages = join(tmpdir(), `agentbox-pages-${cfg.port}`);
  const seen = () => `turns ${store.turnsLastHour('coder')}, unread ${store.unreadCount('coder')}, pages ${existsSync(pages) ? JSON.stringify(readFileSync(pages, 'utf8')) : 'none'}`;
  await until(() => store.unreadCount('coder') === 0 && existsSync(pages) && readFileSync(pages, 'utf8').trim().split(' ').length === 2, 120_000, seen);
  assert.equal(readFileSync(pages, 'utf8').trim(), '7 3');
  assert.deepEqual(store.recentMessages(100).filter((m) => sent.includes(m.id)).map((m) => m.delivery_id !== null), sent.map(() => true));
  assert.equal(store.turnsLastHour('coder'), 3);
  unlinkSync(pages);
});

test('an urgent message to a worker without steering is said to be queued, with the reason, and goes out at the end of its turn; nothing is lost on restart', async () => {
  const { cfg, store, tokens } = await hub({ ...led, agents: [agent('coder'), agent('reviewer')] }); // neither harness steers
  const coder = await client(cfg.port, tokens.of('coder'));
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await coder.callTool({ name, arguments: args });
    return { error: !!r.isError, text: (r.content as { text: string }[])[0]!.text };
  };
  const slow = store.createTask({ title: 'slow', spec: 'HANG-THEN', role: 'reviewer', createdBy: 'human' });
  await until(() => store.turnsLastHour('reviewer') === 1); // its turn is in flight

  const sent = await call('send_message', { to: 'reviewer', body: 'stop, the benchmark is wrong', urgent: true });
  assert.ok(!sent.error, sent.text);
  assert.match(sent.text, /Status: queued: its harness takes no steering, so it reads the message at the end of its turn or at its next turn\. Nothing is lost/);
  const id = Number(/urgent message (\d+)/.exec(sent.text)![1]);
  const status = () => call('message_status', { id });
  assert.deepEqual(JSON.parse((await status()).text), { id, state: 'queued', sent_ms: store.messageState(id)!.sent_ms, delivered_ms: null, latency_ms: null });
  assert.equal(store.hasUnread('reviewer'), true); // it waits as ordinary unread mail; no second turn is started beside the one in flight
  assert.equal(store.turnsLastHour('reviewer'), 1);

  // The safe boundary: the turn ends, and the turn after it takes the message.
  await until(() => store.task(slow)!.status === 'done');
  await until(() => store.messageState(id)!.delivered_ms !== null);
  const after = JSON.parse((await status()).text);
  assert.equal(after.state, 'delivered');
  assert.ok(after.latency_ms !== null && after.latency_ms >= 0);
  assert.ok(after.delivered_ms >= store.outcomesOf([slow]).get(slow)!.finished_at - 50, 'delivered after the turn that was in flight had ended');
  assert.equal(store.hasUnread('reviewer'), false);

  // Only sender and reader may ask; an unknown id is refused.
  const reviewer = await client(cfg.port, tokens.of('reviewer'));
  const r = await reviewer.callTool({ name: 'message_status', arguments: { id } });
  assert.equal(!!r.isError, false);
  assert.match((await call('message_status', { id: 999_999 })).text, /No message 999999/);
  await coder.close(); await reviewer.close();

});

test('after a restart an urgent message that was still queued is unread again and goes out once', () => {
  const db = join(mkdtempSync(join(tmpdir(), 'urgent-')), 'hub.db');
  const first = new Store(db);
  const id = first.send({ from: 'coder', to: 'reviewer', body: 'still queued when the hub died', taskId: null, urgent: true });
  first.close();

  const again = new Store(db); // the next run of the hub
  assert.equal(again.messageState(id)!.delivered_ms, null); // never reached the reader
  assert.equal(again.hasUnread('reviewer'), true); // and no turn had claimed it
  const turn = again.recordTurn('reviewer');
  assert.deepEqual(again.takeUnread('reviewer', turn).map((m) => m.id), [id]);
  assert.ok(again.messageState(id)!.delivered_ms !== null); // reading it is delivery
  assert.deepEqual(again.takeUnread('reviewer', again.recordTurn('reviewer')), []); // once
  again.close();
});

test('delivery midturn: a plain message to an agent in a long turn is brought into the turn before its next step (profile, and the task block over a profile)', async () => {
  for (const via of ['profile', 'task block'] as const) {
    const work = mkdtempSync(join(tmpdir(), 'midturn-'));
    const coder = via === 'profile' ? agent('coder', { cwd: work, steer: true, profile: 'midturn' }) : agent('coder', { cwd: work, steer: true, profile: 'boundary' });
    const { cfg, store, tokens, scheduler } = await hub({ ...led, profiles: deliveryProfiles, agents: [coder, agent('reviewer')] });
    // With the task block first in the spec, the task's midturn wins over the profile's turn_boundary.
    const spec = via === 'profile' ? 'STEPS' : 'coordination:\n  pattern: solo\n  delivery: midturn\n\nSTEPS';
    const t = store.createTask({ title: 'steps', spec, role: 'coder', createdBy: 'human' });
    assert.equal(store.task(t)!.spec, spec);
    assert.equal(scheduler.deliveryOf('coder'), via === 'profile' ? 'midturn' : 'turn_boundary'); // no task yet: the profile
    const file = (n: string) => join(work, n);
    await until(() => existsSync(file('step1')));
    assert.equal(scheduler.deliveryOf('coder'), 'midturn'); // with the task block, the task's midturn wins over the profile

    const reviewer = await client(cfg.port, tokens.of('reviewer'));
    const call = async (args: Record<string, unknown>) => ((await reviewer.callTool({ name: 'send_message', arguments: args })).content as { text: string }[])[0]!.text;
    const reply = await call({ to: 'coder', body: 'the benchmark is invalid, skip it' }); // not urgent: the mode makes it mid-turn
    assert.match(reply, /Sent as message \d+\. coder takes mail mid-turn: it was brought into its current turn\./);
    await until(() => existsSync(file('got.txt')));
    assert.match(readFileSync(file('got.txt'), 'utf8'), /^Message from reviewer:\nthe benchmark is invalid, skip it\|No new messages\.$/);
    assert.equal(existsSync(file('step2')), false); // before its next step
    const [m] = store.recentMessages();
    assert.ok(m!.read_at !== null && m!.delivered_ms !== null); // steered: delivered and read, not mail again
    await reviewer.close();
  }
});

test('delivery turn_boundary: a message in a long turn is not steered and inbox in the turn sees nothing newer; it is delivered when the turn ends', async () => {
  const work = mkdtempSync(join(tmpdir(), 'boundary-'));
  const { cfg, store, tokens, scheduler } = await hub({ ...led, profiles: deliveryProfiles, agents: [agent('coder', { cwd: work, steer: true, profile: 'boundary' }), agent('reviewer')] });
  assert.equal(scheduler.deliveryOf('coder'), 'turn_boundary');
  const t = store.createTask({ title: 'steps', spec: 'STEPS', role: 'coder', createdBy: 'human' });
  const file = (n: string) => join(work, n);
  const reviewer = await client(cfg.port, tokens.of('reviewer'));
  const call = async (args: Record<string, unknown>) => ((await reviewer.callTool({ name: 'send_message', arguments: args })).content as { text: string }[])[0]!.text;
  await until(() => existsSync(file('step1')));
  const plain = await call({ to: 'coder', body: 'the benchmark is invalid, skip it' });
  assert.match(plain, /Sent as message \d+\. coder is not in a turn that can take it now \(its delivery mode is turn_boundary: it reads the message when its current turn ends\); it reads it at its next turn or inbox call\./);
  const urgent = await call({ to: 'coder', body: 'and the fixtures too', urgent: true });
  assert.match(urgent, /Status: queued: its delivery mode is turn_boundary: it reads the message when its current turn ends/);
  assert.ok(store.recentMessages().every((m) => m.read_at === null)); // nothing entered the turn
  await until(() => existsSync(file('got.txt'))); // written between step 1 and step 2, after an inbox call
  assert.equal(readFileSync(file('got.txt'), 'utf8'), '|No new messages.'); // the turn began before both: inbox sees nothing newer
  await until(() => store.task(t)!.status === 'done');
  // The next turn is the mail turn that brings both; they are claimed when it begins and read when it has ended.
  await until(() => store.recentMessages(50).filter((m) => m.recipient === 'coder').every((m) => m.read_at !== null));
  assert.deepEqual(store.recentMessages(50).filter((m) => m.recipient === 'coder').map((m) => m.read_at !== null), [true, true]);
  // Delivered when the turn ended, not in it: each message was claimed by a turn after the task turn's end. (Whether the
  // test sees the moment between the two is a matter of timing on a loaded machine; the records are not.)
  const db = new DatabaseSync(cfg.db);
  const ended = (db.prepare('SELECT max(ended_at) e FROM task_turns WHERE task_id = ?').get(t) as { e: number }).e;
  const toCoder = store.recentMessages(50).filter((m) => m.recipient === 'coder' && m.sender === 'reviewer');
  const claimedAt = toCoder.map((m) => (db.prepare('SELECT claimed_at FROM claims WHERE message_id = ?').get(m.id) as { claimed_at: number }).claimed_at);
  db.close();
  assert.deepEqual(claimedAt.length, 2);
  for (const at of claimedAt) assert.ok(at >= ended, `claimed at ${at}, before the task turn ended at ${ended}`);
  await reviewer.close();
});

test('delivery pull: nothing is pushed, not by a turn either; the agent reads its mail on its next board call, which shows every mode', async () => {
  const work = mkdtempSync(join(tmpdir(), 'pull-'));
  const { cfg, store, tokens, scheduler } = await hub({ ...led, profiles: deliveryProfiles, agents: [agent('coder', { cwd: work, profile: 'pull' }), agent('reviewer')] });
  const file = (n: string) => join(work, n);
  const coder = await client(cfg.port, tokens.of('coder'));
  const reviewer = await client(cfg.port, tokens.of('reviewer'));
  const send = async (args: Record<string, unknown>) => ((await reviewer.callTool({ name: 'send_message', arguments: args })).content as { text: string }[])[0]!.text;
  assert.equal(scheduler.deliveryOf('coder'), 'pull');
  assert.equal(scheduler.deliveryOf('reviewer'), undefined);
  await settle(); // past any start-up turn
  const turnsBefore = store.turnsLastHour('coder');
  assert.match(await send({ to: 'coder', body: 'no rush, when you read the board' }), /Sent as message \d+\. coder is not in a turn that can take it now \(its delivery mode is pull: nothing is pushed to it, it reads the board\); it reads it at its next turn or inbox call or board read\./);
  await settle();
  assert.equal(store.turnsLastHour('coder'), turnsBefore); // no mail turn: nothing is pushed to a pull agent: nothing is pushed to a pull agent
  assert.equal(store.unreadCount('coder'), 1);
  // A turn of its own is where a pull agent reads: the task turn's inbox call brings the first message.
  const t = store.createTask({ title: 'steps', spec: 'STEPS', role: 'coder', createdBy: 'human' });
  await until(() => existsSync(file('got.txt'))); // the inbox call between the steps read the first message
  assert.match(readFileSync(file('got.txt'), 'utf8'), /"body": "no rush, when you read the board"/);
  assert.equal(store.unreadCount('coder'), 0);
  // What arrives after that inbox call waits: nothing is pushed into the turn, and no mail turn follows it.
  assert.match(await send({ to: 'coder', body: 'and this one while you work' }), /Sent as message \d+\. coder is not in a turn that can take it now \(its delivery mode is pull: nothing is pushed to it, it reads the board\); it reads it at its next turn or inbox call or board read\./);
  await until(() => store.task(t)!.status === 'done');
  await settle();
  assert.equal(store.unreadCount('coder'), 1); // no mail turn either
  // The board is where such an agent gets its mail, read at once; and it shows every agent's mode and the runs.
  const board = ((await coder.callTool({ name: 'board', arguments: {} })).content as { text: string }[])[0]!.text;
  assert.match(board, /\nCOMMUNICATION \(\d+\)\n  orchestrator-fake: delivery default\n  coder: delivery pull \(profile\)\n  reviewer: delivery default\n/);
  assert.match(board, /\n\nYOUR MAIL \(pull: your mail arrives here, 1 message\):\n  \d+ from reviewer: "and this one while you work"$/);
  assert.equal(store.unreadCount('coder'), 0);
  // Only a pull agent's board read takes mail: coder's board has no mail section once its own is read.
  assert.match(((await coder.callTool({ name: 'send_message', arguments: { to: 'reviewer', body: 'for you' } })).content as { text: string }[])[0]!.text, /^Sent as message \d+\.$/);
  assert.doesNotMatch(((await coder.callTool({ name: 'board', arguments: {} })).content as { text: string }[])[0]!.text, /YOUR MAIL/);
  await coder.close(); await reviewer.close();
});

finishFile();
