// The board area of the hub's tests, moved from test/hub.test.ts (#369) onto the shared harness.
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
import { allTasks, evalRoster, loadEvalConfig, MANIFEST, partsOf, runEval, standInMsb } from '../eval/harness.ts';
import { keyUsers, missingKeys, secretConf } from '../hub/secrets.ts';
import { gateConfig } from '../scripts/gate-isolation.ts';
import { ACTIVITY, FINDING_LIMITS, NOTE_LIMITS, Store } from '../hub/store.ts';
import { Tokens } from '../hub/tokens.ts';
import { Verify } from '../hub/verify.ts';
import { livePlan, redact } from './kimi-live.ts';
import { assert, test, finishFile, after, WAIT_MS, SETTLE_MS, fake, scratch, agent, led, clock, freePort, hub, until, settle, client, botClient, toHuman, toLead, ports, pause, roomSize, deliveryProfiles, inboxes, waitingFor, still, hubProcess, MSB, fakeMsb, untilHub, ownTmp, exitsSoon, withPath, assertInterrupted, collecting, gitProject, gitHub, stateOf, resting, cliWith, humanClient, filedHub, solo, failedTask, CLI, MCP, advance, ticks, port, queued, project, heartbeat, at, runners, leadClient, view, statuses, MARKER, cliRun, durable, durableDir, heartbeatHub, PROFILE_HELP, BLOCKER_MARKER, notices, fakeClock, checkIns, settled, advanceToCheckIn, ctlHub, claimsOf, escalation, pairSpec, near } from './hub-helpers.ts';
ports.next = 3300; // this file's ports for hubs run as their own process


test('status shows what each task cost, across a hub restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'status-'));
  const file = join(dir, 'c.json');
  writeFileSync(file, JSON.stringify({ db: 'hub.db', agents: [agent('coder')] }));
  const before = new Store(join(dir, 'hub.db'));
  const id = before.createTask({ title: 'x', spec: 'x', role: 'coder', createdBy: 'human' });
  before.createTask({ title: 'untouched', spec: 'x', role: 'coder', createdBy: 'human' });
  before.startTaskTurn(id, 'coder', 'claude'); // never ended: the hub died
  before.close();
  const store = new Store(join(dir, 'hub.db'));
  store.touchTaskTurn(store.startTaskTurn(id, 'coder', 'codex'));
  store.finish(id, 'done', 'ok', null);
  assert.deepEqual(store.taskMetrics().map((m) => [m.turns, m.outcome, m.wall_ms === null]), [[2, 'done', false], [0, null, true]]);
  store.close();
  const out = execFileSync(process.execPath, [fileURLToPath(new URL('../hub/cli.ts', import.meta.url)), 'status'],
    { env: { ...process.env, HUB_CONFIG: file }, encoding: 'utf8' });
  // Not a literal duration: the second turn was started and touched at once, and under load those are not the same millisecond.
  for (const text of ['agents', 'harness', 'turns', 'time', 'wall', 'outcome', 'claude,codex']) assert.ok(out.includes(text), text);
  // The time of the task's turns, as x.xs. console.table quotes a string cell, so the cell ends with a quote before the
  // column edge; and the second turn was started and touched at once, which under load can be the same millisecond (0.0s).
  assert.match(out, /'done'\s+│[^\n]*│\s+'\d+\.\ds'\s+│\s+'\d+\.\ds'\s+│\s+'done'/);
});

test('status says why a ready task cannot run: a failed diamond, a missing role, capacity', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blocked-'));
  const file = join(dir, 'c.json');
  writeFileSync(file, JSON.stringify({ db: 'hub.db', agents: [agent('coder'), agent('other')] }));
  const { store, cfg } = await hub({ port: ports.take(), db: join(dir, 'hub.db'), agents: [agent('coder'), agent('other')] });
  const human = 'human';
  const a = store.createTask({ title: 'base', spec: 'x', role: 'coder', createdBy: human });
  const b = store.createTask({ title: 'left', spec: 'x', role: 'ghost', createdBy: human, dependsOn: [a] });
  const c = store.createTask({ title: 'right', spec: 'x', role: 'ghost', createdBy: human, dependsOn: [a] });
  const d = store.createTask({ title: 'join', spec: 'x', role: 'ghost', createdBy: human, dependsOn: [b, c] });
  const lone = store.createTask({ title: 'lone', spec: 'x', role: 'ghost', createdBy: human, dependsOn: [b] });
  const busy = store.createTask({ title: 'busy', spec: 'x', role: 'coder', createdBy: human });
  const queued = store.createTask({ title: 'queued', spec: 'x', role: 'coder', createdBy: human, dependsOn: [busy] });
  const pinned = store.createTask({ title: 'pinned', spec: 'x', role: 'coder', assignee: 'gone', createdBy: human });
  store.finish(a, 'done', 'ok', null);
  store.finish(b, 'failed', 'no', null, 'cancelled'); // cancelled after it was retried once
  store.finish(c, 'failed', 'no', null, 'gave_up');
  // As the hub would record it: coder took it and asked someone.
  store.claim('coder', 'coder');
  store.ask(busy, 'coder', 'tabs or spaces?');
  const workers = [{ name: 'coder', role: 'coder', state: 'working' }, { name: 'other', role: 'other', state: 'idle' }];
  const ctx = store.blockerContext(workers, Object.keys(cfg.harnesses));
  assert.deepEqual(store.blockers(store.task(d)!, ctx), [
    `Failed prerequisite: #${b} "left" (failed, cancelled); #${c} "right" (failed, gave_up). This does not clear by itself: retry the failed task, or cancel task ${d}.`,
    `No agent has the role "ghost". Spawn one.`,
  ]);
  assert.deepEqual(store.blockers(store.task(lone)!, ctx), [
    `Failed prerequisite: #${b} "left" (failed, cancelled). This does not clear by itself: retry the failed task, or cancel task ${lone}.`,
    `No agent has the role "ghost". Spawn one.`,
  ]);
  assert.deepEqual(store.blockers(store.task(queued)!, ctx), [
    `Waiting for prerequisites: #${busy} "busy" (waiting, coder).`,
    `Capacity, temporary: every agent with the role is busy. coder is working.`,
  ]);
  assert.match(store.blockers(store.task(pinned)!, ctx)[0]!, /Pinned to agent "gone", which does not exist any more/);
  assert.deepEqual(store.blockers(store.task(busy)!, ctx), ['Waiting for a reply from coder.']);
  store.close();

  const out = execFileSync(process.execPath, [fileURLToPath(new URL('../hub/cli.ts', import.meta.url)), 'status'],
    { env: { ...process.env, HUB_CONFIG: file }, encoding: 'utf8' });
  const line = (id: number) => out.split('\n').filter((l) => l.startsWith(`#${id} blocked_by:`));
  assert.equal(line(d).length, 2, out);
  assert.match(line(d)[0]!, new RegExp(`^#${d} blocked_by: Failed prerequisite: #${b} "left" \\(failed, cancelled\\); #${c} "right" \\(failed, gave_up\\)`));
  assert.match(line(busy)[0]!, /Waiting for a reply from coder/);
  assert.equal(line(a).length, 0); // done: nothing to show
});

test('the lead status tool shows blocked_by for each ready or waiting task', async () => {
  const { store, cfg, tokens } = await hub({ ...led, orchestrator: 'fake', agents: [agent('reviewer')] });
  const a = store.createTask({ title: 'base', spec: 'x', role: 'ghost', createdBy: 'orchestrator-fake' });
  const b = store.createTask({ title: 'after', spec: 'x', role: 'coder', createdBy: 'orchestrator-fake', dependsOn: [a] });
  const c = store.createTask({ title: 'later', spec: 'x', role: 'reviewer', createdBy: 'orchestrator-fake', dependsOn: [b] });
  store.finish(a, 'failed', 'no', null);
  const lead = await client(cfg.port, tokens.of('orchestrator-fake'));
  const status = async () => JSON.parse(((await lead.callTool({ name: 'status', arguments: {} })).content as { text: string }[])[0]!.text);
  // Agents are read per call, not once when the tool was registered.
  const reviewerTurns = async () => (await status()).agents.find((a: { name: string }) => a.name === 'reviewer').turns_last_hour as number;
  assert.equal(await reviewerTurns(), 0);
  const live = store.createTask({ title: 'now', spec: 'LEAD-ok', role: 'reviewer', createdBy: 'orchestrator-fake' });
  await until(() => store.task(live)!.status === 'done');
  assert.equal(await reviewerTurns(), 1);
  const tasks: { id: number; blocked_by: string[] | null }[] = (await status()).tasks;
  const by = (id: number) => tasks.find((t) => t.id === id)!.blocked_by;
  assert.equal(by(a), null);
  assert.deepEqual(by(b), [
    `Failed prerequisite: #${a} "base" (failed). This does not clear by itself: retry the failed task, or cancel task ${b}.`,
    'No agent has the role "coder". Spawn one.',
  ]);
  assert.deepEqual(by(c), [`Failed prerequisite: #${b} "after" (ready) <- #${a} "base" (failed). This does not clear by itself: retry the failed task, or cancel task ${c}.`]);
  await lead.close();
});

test('recovery releases every claim still claimed at start, including one no turn will ever settle', () => {
  const { path, store, send } = inboxes();
  const a = send('coder', 'cut off');
  send('coder', 'also cut off');
  store.takeUnread('coder', store.recordTurn('coder'));
  const reopened = new Store(path);
  assert.equal(reopened.recoverClaims(), 2);
  assert.equal(reopened.recoverClaims(), 0); // once
  assert.deepEqual(reopened.takeUnread('coder', reopened.recordTurn('coder')).map((m) => m.id), [a, a + 1]);
});

test('the event log is append-only with a cursor: two inspect calls with it return disjoint, complete ranges', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'log-'));
  const store = new Store(join(dir, 'hub.db'));
  const run = store.startHubRun();
  const a = store.createTask({ title: 'fix', spec: 'x', role: 'coder', createdBy: 'human' });
  store.claim('coder', 'coder');
  store.startTaskTurn(a, 'coder', 'fake');
  store.finish(a, 'done', 'ok', 'abc1234');
  store.recordPrAttempt(a, 'task/1');
  const all = store.eventsAfter(0, 1000, run);
  assert.deepEqual(all.map((e) => e.kind), ['task', 'claim', 'result', 'merge']);
  assert.deepEqual(all.map((e) => e.task_id), [a, a, a, a]);
  assert.deepEqual(all.map((e) => e.seq), [...all.keys()].map((n) => n + 1)); // one sequence, gaps nowhere
  // Pages with the cursor: what the first page ends at is where the next begins, after it.
  const page1 = store.eventsAfter(0, 2), cursor = page1.at(-1)!.seq, page2 = store.eventsAfter(cursor, 2);
  assert.deepEqual(page1.map((e) => e.seq), [1, 2]);
  assert.deepEqual(page2.map((e) => e.seq), [3, 4]);
  assert.deepEqual([...page1, ...page2].map((e) => e.seq), all.map((e) => e.seq));
  assert.deepEqual(store.eventsAfter(store.lastSeq()), []); // nothing new
  // The timeline of the run is a view of the log.
  assert.deepEqual(store.timeline(run).map((e) => e.summary), all.map((e) => e.summary));
  // Outside a run (the CLI queuing a task) the log still grows; the run timeline does not show it.
  store.endHubRun();
  store.createTask({ title: 'later', spec: 'x', role: 'coder', createdBy: 'human' });
  assert.equal(store.lastSeq(), 5);
  assert.equal(store.timeline(run).length, 4);
  assert.equal(store.eventsAfter(0).length, 5);
  // Replay: just before the task ended it was claimed; at the result it is done.
  const resultSeq = all.find((e) => e.kind === 'result')!.seq;
  const before = replayRun(store, run, resultSeq - 1), after = replayRun(store, run, resultSeq);
  assert.deepEqual(before.tasks.map((t) => [t.id, t.owner, t.status]), [[a, 'coder', 'open']]);
  assert.match(replayText(before), /1 task, 1 open \(1 claimed, 0 unowned\), 0 done, 0 failed\./);
  assert.match(replayText(before), /#1 "fix" \(coder\): CLAIMED by coder/);
  assert.deepEqual(after.tasks.map((t) => [t.id, t.owner, t.status]), [[a, 'coder', 'done']]);
  assert.match(replayText(after), /#1 "fix" \(coder\): done by coder at seq 3/);
  // The CLI and the human's MCP client read the same log.
  store.close();
  const file = join(dir, 'c.json');
  writeFileSync(file, JSON.stringify({ db: 'hub.db', agents: [agent('coder')] }));
  const out = (args: string[]) => execFileSync(process.execPath, [CLI, ...args], { env: { ...process.env as Record<string, string>, HUB_CONFIG: file }, encoding: 'utf8' });
  assert.match(out(['inspect']), /^\s+1  \d\d:\d\d:\d\d  hub\s+task\s+task 1 "fix" \(coder\) queued by human\n/);
  assert.match(out(['inspect']).trim().split('\n').at(-1)!, /^next: 5$/);
  assert.match(out(['inspect', '--after-seq', '4', '--limit', '10']), /^\s+5  .*task      task 2 "later"/);
  assert.match(out(['inspect', '--after-seq', '5']), /^Nothing new\. next: 5\n?$/);
  assert.match(out(['replay', run.slice(0, 16), '--to-seq', String(resultSeq - 1)]), /CLAIMED by coder/);
  const human = await humanClient(file);
  const first = await human.call('inspect', { after_seq: 0, limit: 3 });
  assert.equal(first.error, false);
  const parsed = JSON.parse(first.text) as { next: number; text: string };
  assert.equal(parsed.next, 3);
  assert.match(first.text, /"next": 3,/);
  const second = await human.call('inspect', { after_seq: 3 });
  assert.equal((JSON.parse(second.text) as { next: number }).next, 5);
  assert.match((await human.call('replay', { run, to_seq: resultSeq })).text, /done by coder at seq 3/);
  await human.close();
});

test('inspect --wait-idle returns once the fleet has nothing in hand, with everything up to then', async () => {
  const { store, cli, file } = await filedHub({ ...solo, port: ports.take(), tickMs: 20 });
  // A turn that takes a while: the claim is in the log, the end is not yet.
  const a = store.createTask({ title: 'slow', spec: 'STEPS', role: 'coder', createdBy: 'human' });
  const cursor = store.lastSeq();
  const out = await cli('inspect', '--after-seq', String(cursor), '--wait-idle', '--limit', '1000');
  assert.equal(out.code, 0, out.stderr);
  assert.match(out.stdout, /turn ended\nnext: \d+\n?$/); // only once the turn was over
  assert.ok(store.task(a)!.status === 'done' || store.task(a)!.status === 'failed');
  // The same through the human's MCP client.
  const human = await humanClient(file);
  assert.match((await human.call('inspect', { after_seq: cursor, wait_idle: true })).text, /turn ended\\nnext: \d+/);
  await human.close();
});

test('the board and the activity feed are MCP Apps on the human client: same data as the text, and the feed follows a claim and a merge without a restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'app-'));
  const file = join(dir, 'c.json');
  writeFileSync(file, JSON.stringify({ db: 'hub.db', agents: [agent('coder'), agent('reviewer')] }));
  const store = new Store(join(dir, 'hub.db'));
  const a = store.createTask({ title: 'fix login', spec: 'x', role: 'coder', createdBy: 'human', lane: 1 });
  const b = store.createTask({ title: 'review it', spec: 'x', role: 'reviewer', createdBy: 'human' });
  store.claim('coder', 'coder', { lane: 1 });
  store.startTaskTurn(a, 'coder', 'fake'); // the claim is the first turn on the task
  store.finish(a, 'done', 'ok', 'abc1234');
  store.recordPrAttempt(a, 'task/1');
  store.send({ from: 'hub', to: 'human', body: 'lead stalled', taskId: null });

  const c = new Client({ name: 'human', version: '0' });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [MCP], stderr: 'ignore', env: { ...process.env as Record<string, string>, HUB_CONFIG: file } }));
  // Both tools point at a `ui` resource, and the resources are the page for each.
  const tools = (await c.listTools()).tools;
  assert.deepEqual(tools.filter((t) => t.name === 'board' || t.name === 'activity').map((t) => [t.name, (t._meta as { ui?: { resourceUri?: string } })?.ui?.resourceUri]),
    [['board', 'ui://agentbox/board'], ['activity', 'ui://agentbox/activity']]);
  const resources = (await c.listResources()).resources.map((r) => r.uri).filter((u) => u.startsWith('ui://') && !u.endsWith('/page')).sort();
  assert.deepEqual(resources, ['ui://agentbox/activity', 'ui://agentbox/board']);
  const page = await c.readResource({ uri: 'ui://agentbox/board' });
  const html = (page.contents[0] as { text: string }).text;
  assert.match(html, /tools\/call/);
  assert.match(html, /ui\/initialize/);
  assert.match((await c.readResource({ uri: 'ui://agentbox/activity' })).contents[0]!.mimeType ?? 'text/html', /text\/html/);
  // The structured data is what the page renders; the text is what every other client reads.
  const board = await c.callTool({ name: 'board', arguments: {} });
  const structured = board.structuredContent as { counts: { open: number; stalled: number }; sections: { title: string; lines: string[] }[] };
  assert.equal(structured.counts.open, 1);
  assert.ok((board.content as { text: string }[])[0]!.text.startsWith('BOARD: 1 open task'));
  // UNOWNED, OFFERS AND HELP, ROSTER, TEAMS, CLAIMED, STALLED, MERGED, FINDINGS, NOTES, DECISIONS, COMMUNICATION (#354 added offers and roster; #403 added teams; #558 added attempts, which the page shows like the text board, since it lists the board's sections; #619 added merged):
  // the review is UNOWNED: ready to claim; COMMUNICATION lists the two agents.
  assert.deepEqual(structured.sections.map((sec) => [sec.title.split(' (')[0], sec.lines.length]), [
    ['UNOWNED', 1], ['OFFERS AND HELP', 0], ['ROSTER', 0], ['TEAMS', 0], ['RESOLVER', 4], ['PAUSED', 0], ['CLAIMED', 0], ['STALLED', 0], ['MERGED', 0], ['ATTEMPTS', 0], ['FINDINGS', 0], ['NOTES', 0], ['DECISIONS', 0], ['LAST RESULTS', 1], ['COMMUNICATION', 2],
  ]);
  // The feed, newest first, before and after more happened, with the same client (no restart).
  const feed = async (args: Record<string, unknown> = {}) => {
    const r = await c.callTool({ name: 'activity', arguments: args });
    return { items: (r.structuredContent as { items: { kind: string; at: number; agent: string | null; lane: number | null; task: number | null; text: string }[] }).items,
      text: (r.content as { text: string }[])[0]!.text };
  };
  const first = await feed();
  // The feed carries events too (#318, written by Store.send since #329); the board actions are the other kinds.
  const actions = (items: { kind: string; task: number | null }[]) => items.filter((i) => i.kind !== 'event').map((i) => [i.kind, i.task]);
  assert.deepEqual(actions(first.items).sort(), [['claim', 1], ['escalation', null], ['merge', 1]].sort());
  assert.ok(first.items.some((i) => i.kind === 'event'));
  assert.match(first.items.find((i) => i.kind === 'escalation')!.text, /told the human/);
  assert.ok(first.items.every((i, n) => n === 0 || first.items[n - 1]!.at >= i.at)); // newest first
  assert.match(first.text, new RegExp(`^ACTIVITY: ${first.items.length} items, newest first\\.\\n`));
  const late = store.createTask({ title: 'more', spec: 'x', role: 'coder', createdBy: 'human', lane: 2 });
  store.claim('coder', 'coder', { lane: 2 });
  store.startTaskTurn(late, 'coder', 'fake');
  store.finish(late, 'done', 'ok', 'def5678');
  store.recordPrAttempt(late, 'task/3');
  const second = await feed();
  assert.deepEqual(actions(second.items), [['merge', late], ['claim', late], ...actions(first.items)]);
  assert.deepEqual(actions((await feed({ lane: 2 })).items), [['merge', late], ['claim', late]]);
  assert.equal(actions((await feed({ lane: 1 })).items).length, 2);
  assert.deepEqual(actions((await feed({ agent: 'coder' })).items).map(([kind]) => kind), ['merge', 'claim', 'merge', 'claim']);
  assert.equal((await feed({ limit: 1 })).items.length, 1);
  await c.close();
  store.close();
});

test('cancelling a blocked task drops its blocker without a can-start-again notice', async () => {
  const { cfg, store, tokens } = await hub({ ...led, agents: [agent('coder')] });
  const ghost = store.createTask({ title: 'ghost work', spec: 'LEAD-OK', role: 'ghost', createdBy: 'human' });
  await until(() => notices(store, `Task ${ghost} "ghost work" cannot start`).length === 1);
  const lead = await client(cfg.port, tokens.of('orchestrator-fake'));
  await lead.callTool({ name: 'cancel_task', arguments: { id: ghost, reason: 'not needed' } });
  await until(() => store.blocker(ghost) === undefined);
  await settle();
  assert.equal(notices(store, `Task ${ghost} "ghost work" cannot start`).length, 1);
  assert.equal(notices(store, `Task ${ghost} "ghost work" can start again`).length, 0);
  assert.equal(store.task(ghost)!.status, 'failed');
  await lead.close();
});

test('ten idle agents claim ten open tasks in a row, each a different one, with no lead involved', async () => {
  const idle = Array.from({ length: 10 }, (_, i) => agent(`coder-${i + 1}`, { role: 'coder', routing: 'claim' }));
  const { store, scheduler } = await hub({ agents: idle });
  const tasks = Array.from({ length: 10 }, (_, i) => store.createTask({ title: `t${i + 1}`, spec: 'LEAD-ok', role: 'coder', createdBy: 'human' }));
  // Watch the claims as they happen: a claim is released when its task ends.
  const claimedBy = new Map<number, string>();
  await until(() => {
    for (const id of tasks) { const by = store.task(id)!.claimed_by; if (by) claimedBy.set(id, by); }
    return tasks.every((id) => store.task(id)!.status === 'done');
  });
  // Ten claims in a row gave ten distinct tasks: no two agents got the same one, whoever was first to ask again.
  assert.deepEqual([...claimedBy.keys()].sort((x, y) => x - y), tasks);
  assert.ok([...claimedBy.values()].every((by) => by.startsWith('coder-')));
  assert.deepEqual(tasks.map((id) => store.task(id)!.owner), tasks.map((id) => claimedBy.get(id) ?? null)); // each ran under its claim
  assert.equal(tasks.reduce((n, id) => n + store.task(id)!.attempts, 0), 0); // each ran as a first turn, not as a retry
  // Idle turns stop once nothing is left: at most one "none" note per agent, and no more after that.
  await settle();
  const none = claimsOf(store).filter(([, b]) => b === 'none').length;
  assert.ok(none <= 10);
  assert.ok(scheduler.progress().every((p) => p.state !== 'working'));
});

test('a task whose dependency is open is never claimed, by push or by task_claim', async () => {
  const { cfg, store, tokens } = await hub({ agents: [agent('coder'), agent('reviewer')] });
  const a = store.createTask({ title: 'a', spec: 'LEAD-ok', role: 'reviewer', createdBy: 'human' });
  const b = store.createTask({ title: 'b', spec: 'LEAD-ok', role: 'coder', createdBy: 'human', dependsOn: [a] });
  const coder = await client(cfg.port, tokens.of('coder'));
  const claim = async (args: Record<string, unknown> = {}) => (await coder.callTool({ name: 'task_claim', arguments: args })).content as { text: string }[];
  assert.equal((await claim())[0]!.text, 'No task to claim.'); // b waits for a
  assert.ok(!store.claim('coder', 'coder')); // the push path agrees
  store.claim('reviewer', 'reviewer');
  assert.equal(store.task(a)!.claimed_by, 'reviewer'); // a push claim is recorded too
  store.finish(a, 'done', 'ok', null, 'done');
  // With a done, b is claimable. The hub's own push may win the race with the agent's claim: either way one coder gets it, once.
  const got = (await claim())[0]!.text;
  await until(() => store.task(b)!.owner === 'coder');
  assert.ok(got === 'No task to claim.' || JSON.parse(got).id === b);
  assert.ok(!store.claim('coder', 'coder')); // nobody claims it twice
  await coder.close();
});

test('label and lane filters narrow a claim; status shows claims and a stalled one; a claim is released when the task ends or the agent is gone', async () => {
  const c0 = clock();
  const { cfg, store, tokens, scheduler } = await hub({ ...led, agents: [agent('coder', { routing: 'claim' }), agent('other', { role: 'coder', routing: 'claim' })], stallMs: 1000 }, c0.now);
  const x = store.createTask({ title: 'x', spec: 'LEAD-ok', role: 'coder', createdBy: 'human', label: 'docs', lane: 0 });
  const y = store.createTask({ title: 'y', spec: 'LEAD-ok', role: 'coder', createdBy: 'human', label: 'api', lane: 1 });
  const z = store.createTask({ title: 'z', spec: 'LEAD-ok', role: 'coder', createdBy: 'human', label: 'docs', lane: 1 });
  assert.equal(store.claimableCount('coder'), 3);
  assert.equal(store.claimableCount('coder', { label: 'docs' }), 2);
  assert.equal(store.claimableCount('coder', { lane: 1 }), 2);
  // Paused, so no turn starts on a claim: that is what a stalled claim looks like.
  for (const name of ['coder', 'other']) await scheduler.pause(name, true);
  assert.equal(store.claim('coder', 'coder', { label: 'docs', lane: 1 })!.id, z);
  // The human claims for an agent through the operator, as the CLI and the human's MCP client do.
  assert.match(await operator(cfg, 'claim', { agent: 'other', lane: 1 }), /^Task \d+ "y" claimed for other\.$/);
  await assert.rejects(operator(cfg, 'claim', { agent: 'nobody' }), /No agent "nobody"/);
  assert.match(await operator(cfg, 'claim', { agent: 'other' }), /^Task \d+ "x" claimed for other\.$/); // no filter: x is open
  assert.equal(await operator(cfg, 'claim', { agent: 'other' }), 'No task to claim.'); // y is taken, z is held

  // The lead's status shows the claims; one without a turn for longer than stallMs is stalled.
  const lead = await client(cfg.port, tokens.of('orchestrator-fake'));
  const status = async () => JSON.parse(((await lead.callTool({ name: 'status', arguments: {} })).content as { text: string }[])[0]!.text) as { tasks: { id: number; claim: { by: string; at: number; state: string } | null; label: string; lane: number }[] };
  const shown = (await status()).tasks.filter((t) => [x, y, z].includes(t.id));
  assert.deepEqual(shown.map((t) => [t.id, t.claim!.by, t.claim!.state, t.label, t.lane]), [
    [x, 'other', 'held', 'docs', 0], [y, 'other', 'held', 'api', 1], [z, 'coder', 'held', 'docs', 1]]);
  // The hub's clock, not real time: a claim with no turn for stallMs is stalled. The claim is stamped in real time
  // when it happens, which under load is after the hub started, so move the clock past that stamp, not past the start.
  const claimAt = (await status()).tasks.find((t) => t.id === z)!.claim!.at;
  c0.advance(Math.max(0, claimAt + 1000 + 1 - c0.now()));
  const stalled = async () => (await status()).tasks.find((t) => t.id === z)!.claim!.state;
  for (let i = 0; i < 10 && (await stalled()) !== 'stalled'; i++) await settle(); // the status tool is async: poll for the state
  assert.equal(await stalled(), 'stalled'); // claimed, never turned
  await lead.close();

  // A claim is released when the task ends, and when the agent is gone for good.
  store.releaseClaims('coder');
  assert.equal(store.task(z)!.claimed_by, null);
  store.finish(y, 'done', 'ok', null, 'done');
  assert.equal(store.task(y)!.claimed_by, null);
  store.forget('other');
  assert.equal(store.task(x)!.claimed_by, null);
  assert.equal(store.task(x)!.status, 'ready');
});

test('board: every open task is listed once under UNOWNED, CLAIMED or STALLED, the header counts match, and a stalled one says why', async () => {
  const { cfg, store, tokens, scheduler, verify } = await hub(); // coder, reviewer, planner
  const hold = (role: string) => store.createTask({ title: `hold ${role}`, spec: 'HANG', role, createdBy: 'human' });
  const held = [hold('coder'), hold('reviewer'), hold('planner')];
  await until(() => held.every((id) => store.task(id)!.status === 'running')); // all three are busy: nothing else gets claimed
  await settle(); // an idle turn that claimed one of them notes it just after
  const failed = store.createTask({ title: 'api', spec: 'LEAD-OK', role: 'coder', createdBy: 'human' });
  store.finish(failed, 'failed', 'broke', null, 'failed');
  const unowned1 = store.createTask({ title: 'ui', spec: 'x', role: 'coder', createdBy: 'human' });
  const unowned2 = store.createTask({ title: 'docs', spec: 'x', role: 'reviewer', createdBy: 'human' });
  const behind = store.createTask({ title: 'client', spec: 'x', role: 'coder', dependsOn: [failed], createdBy: 'human' });
  const ghost = store.createTask({ title: 'design', spec: 'x', role: 'ghost', createdBy: 'human' });
  const pinned = store.createTask({ title: 'secret', spec: 'x', role: 'coder', assignee: 'coder-9', createdBy: 'human' });
  store.addNote('planner', 'build tip', 'run make first');
  store.addFinding({ author: 'reviewer', taskId: null, topic: 'login breaks', body: 'on an empty email' });

  const communication = { agents: cfg.agents.map((a) => ({ name: a.name, mode: modeName(store.currentTask(a.name), a.profile ? cfg.profiles[a.profile]?.delivery : undefined) })), runs: store.openRuns().map((r) => ({ id: r.id, goal: r.goal, topology: r.topology })) };
  const text = boardText(board(store, scheduler.progress().map(({ name, role, state }) => ({ name, role, state })), Object.keys(cfg.harnesses), { stalledMs: cfg.turnTimeoutMs, notes: 20, verify: verify.counts(), communication }));
  const lines = text.split('\n');
  const sectionOf = (id: number) => { const hit = lines.findIndex((l) => l.includes(`#${id} "`)); assert.ok(hit > 0, `#${id} is on the board`); return lines.slice(0, hit).filter((l) => /^[A-Z]+ \(/.test(l)).at(-1)!; };
  // Eight open tasks (three held, five added), each in exactly one section; the finished one is not listed.
  for (const id of [...held, unowned1, unowned2, behind, ghost, pinned]) assert.equal(lines.filter((l) => l.includes(`#${id} "`)).length, 1, `#${id} once`);
  assert.equal(lines.slice(0, lines.findIndex((l) => l.startsWith('LAST RESULTS'))).some((l) => l.includes(`#${failed} "`)), false); // it shows under the results only (#481)
  for (const id of [unowned1, unowned2]) assert.match(sectionOf(id), /^UNOWNED /);
  for (const id of [held[0]!, held[1]!, held[2]!]) assert.match(sectionOf(id), /^CLAIMED /);
  assert.equal(sectionOf(held[0]!), sectionOf(held[1]!)); // the same section, once
  for (const id of [behind, ghost, pinned]) assert.match(sectionOf(id), /^STALLED /);
  assert.match(lines.find((l) => l.includes(`#${behind} "`))!, /waits for #\d+ \(failed\)\. Retry or finish that first\./);
  assert.match(lines.find((l) => l.includes(`#${ghost} "`))!, /no agent has the role\. Spawn one\./);
  assert.match(lines.find((l) => l.includes(`#${pinned} "`))!, /pinned to coder-9, which is gone/);
  assert.match(lines.find((l) => l.includes(`#${held[0]!} "`))!, /^  #\d+ "hold coder" \(coder\): coder, running, claimed \d+s ago$/);
  // The header counts are the section counts.
  const counts = (name: string) => Number(new RegExp(`^${name} \\((\\d+)\\)$`, 'm').exec(text)![1]);
  assert.match(lines[0]!, /^BOARD: 8 open tasks: 2 unowned, 3 claimed, 3 stalled; 1 active finding, \d+ newest notes, \d+ decisions\.$/);
  assert.deepEqual([counts('UNOWNED'), counts('CLAIMED'), counts('STALLED')], [2, 3, 3]);
  assert.equal(counts('FINDINGS'), 1);
  assert.match(text, /\nNOTES \(\d+\)\n(  .*\n)*?  #\d+ by planner: build tip\n/); // agents' own claim notes may be there too
  assert.match(text, /\nFINDINGS \(1\)\n  #1 by reviewer: login breaks\n/);
  assert.match(text, /\nDECISIONS \(\d+\)\n/);

  // The agent tool shows the same text while the hub runs.
  const c = await client(cfg.port, tokens.of('coder'));
  const tool = (await c.callTool({ name: 'board', arguments: {} }));
  const ages = (t: string) => t.replace(/claimed \d+[smhd]+ ago/g, 'claimed <age> ago'); // a second may have passed
  assert.equal(ages((tool.content as { text: string }[])[0]!.text), ages(text));
  await c.close();
  // The CLI reads the database alone: it cannot see agent states, and says so; the stalled reasons are still there.
  const file = join(mkdtempSync(join(tmpdir(), 'board-')), 'hub.config.json');
  writeFileSync(file, JSON.stringify({ ...led, port: port + 700, db: cfg.db, agents: [agent('coder'), agent('reviewer'), agent('planner')] }));
  const cli = cliRun(file, 'board');
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /BOARD: 8 open tasks: 2 unowned, 3 claimed, 3 stalled; 1 active finding/);
  assert.match(cli.stdout, /Agent states are not known here/);
  assert.match(cli.stdout, /no agent has the role\. Spawn one\./);
});

test('lead liveness: the board says active, idle or dead; a dead lead with unowned work escalates once with the list, a claim made meanwhile stays, and the lead recovers', async () => {
  let offset = 0; // the hub's clock runs ahead of the machine's
  const { cfg, store, tokens, scheduler } = await hub({ ...led, lead: { stallMinutes: 15 }, checkInMs: 3_600_000, tickMs: 20, agents: [agent('coder', { routing: 'claim' }), agent('reviewer', { routing: 'claim' })] }, () => Date.now() + offset);
  const lead = () => scheduler.leadStatus()!;
  const leadTurns = () => store.turnsLastHour('orchestrator-fake');
  const settled = () => !scheduler.progress().some((p) => p.name === 'orchestrator-fake' && /working|active/.test(p.state));
  /** Waits for the lead's next turn to end. */
  const leadTurn = async () => { const before = leadTurns(); store.send({ from: 'human', to: 'orchestrator-fake', body: 'TEXT-GOAL', taskId: null }); await until(() => leadTurns() > before && settled()); };
  await scheduler.pause('coder', true); await scheduler.pause('reviewer', true); // nobody claims: the work stays unowned
  const work = ['api', 'ui', 'docs'].map((t) => store.createTask({ title: t, spec: 'LEAD-ok', role: 'coder', createdBy: 'human' }));
  await leadTurn(); // a turn, so its idleness has a start
  offset = 2 * 60_000;
  assert.equal(lead().state, 'idle');
  assert.match(leadLine(lead()), /^LEAD orchestrator-fake: idle 2m; 3 unowned tasks, 0 messages to act on\.$/);
  offset = 14 * 60_000;
  assert.equal(lead().state, 'idle'); // not yet
  await settle();
  assert.equal(escalation(store).length, 0);
  // The board, the agent tool and the CLI carry the lead's line.
  offset = 16 * 60_000; // dead
  await until(() => escalation(store).length === 1);
  await settle();
  assert.equal(escalation(store).length, 1); // one escalation for the incident, not one per task
  const told = escalation(store)[0]!.body;
  assert.match(told, /^The lead orchestrator-fake has had no turn for 16m and 3 tasks are unowned: #\d+ "api" \(coder\), #\d+ "ui" \(coder\), #\d+ "docs" \(coder\)\. 0 messages wait for the lead\. npm run cli -- board shows all\.$/);
  assert.ok(work.every((id) => told.includes(`#${id} "`)));
  assert.match(store.decisions().map((d) => d.text).find((t) => t.startsWith('lead orchestrator-fake stalled'))!, /^lead orchestrator-fake stalled 16m: told the human about 3 unowned task\(s\)$/);
  assert.equal(lead().state, 'dead');
  assert.match(leadLine(lead()), /^LEAD orchestrator-fake: dead, 16m without a turn; 3 unowned tasks, 0 messages to act on\.$/);
  // The human's client and the agent tool show the same line at the top of the board.
  const text = boardText(board(store, scheduler.progress().map(({ name, role, state }) => ({ name, role, state })), Object.keys(led.harnesses), { stalledMs: 20 * 60_000, notes: 20, lead: lead() }));
  assert.match(text.split('\n')[1]!, /^LEAD orchestrator-fake: dead, 16m without a turn/);
  const coder = await client((cfg as { port: number }).port, tokens.of('coder'));
  assert.match(((await coder.callTool({ name: 'board', arguments: {} })).content as { text: string }[])[0]!.text, /^BOARD:[^\n]*\nLEAD orchestrator-fake: dead, 16m without a turn; 3 unowned tasks/);
  await coder.close();
  const file = join(mkdtempSync(join(tmpdir(), 'lead-')), 'hub.config.json');
  writeFileSync(file, JSON.stringify({ ...led, lead: { stallMinutes: 15 }, port: port + 710, db: cfg.db, agents: [] }));
  const cli = cliRun(file, 'board');
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /^BOARD:[^\n]*\nLEAD orchestrator-fake: (active|idle|dead)[^\n]*; 3 unowned tasks, 0 messages to act on\./); // from the database alone
  // A claim made during the stall is the claimant's: the lead's return changes no owner and merges nothing twice.
  const mine = store.claim('coder', 'coder')!.id;
  assert.equal(store.task(mine)!.owner, 'coder');
  assert.equal(lead().unowned, 2);
  // The lead is back: a mail turn makes it active, and the escalation is not repeated for this incident.
  offset = 0;
  await leadTurn();
  assert.equal(lead().state, 'active');
  await settle();
  assert.equal(escalation(store).length, 1);
  assert.equal(store.task(mine)!.owner, 'coder'); // still the claimant's
  // It stalls again with the two others still unowned: a new incident, told once more, without the claimed one.
  offset = 16 * 60_000;
  await until(() => escalation(store).length === 2);
  await settle();
  assert.equal(escalation(store).length, 2);
  assert.match(escalation(store)[1]!.body, /2 tasks are unowned: #\d+ "(docs|ui|api)" \(coder\), #\d+ "(docs|ui|api)" \(coder\)\./);
  assert.ok(!escalation(store)[1]!.body.includes(`#${mine} "`));
  assert.equal(store.task(mine)!.owner, 'coder');
  // Nothing unowned any more: no escalation while the lead is dead with nothing to do.
  for (const id of work.filter((id) => id !== mine)) store.finish(id, 'done', 'ok', null, 'done');
  offset = 0;
  await leadTurn();
  offset = 30 * 60_000;
  await settle();
  assert.equal(escalation(store).length, 2);
});

test('with autoReassign, a dead lead makes the agents claim the stalled work themselves, and the lead finds the owners when back', async () => {
  let offset = 0;
  const { store, scheduler } = await hub({ ...led, lead: { stallMinutes: 15, autoReassign: true }, checkInMs: 3_600_000, tickMs: 20, agents: [agent('coder', { routing: 'claim' })] }, () => Date.now() + offset);
  const settled = () => !scheduler.progress().some((p) => p.name === 'orchestrator-fake' && /working|active/.test(p.state));
  const leadTurns = () => store.turnsLastHour('orchestrator-fake');
  const leadTurn = async () => { const before = leadTurns(); store.send({ from: 'human', to: 'orchestrator-fake', body: 'TEXT-GOAL', taskId: null }); await until(() => leadTurns() > before && settled()); };
  const told = () => store.recentMessages(200).filter((m) => m.recipient === 'coder' && m.body.startsWith('The lead is stalled.'));
  // The only coder is busy with a hung turn, so two tasks of its role stay unowned while the lead goes dead.
  const hung = store.createTask({ title: 'hang', spec: 'HANG', role: 'coder', createdBy: 'human' });
  await until(() => store.task(hung)!.status === 'running');
  const two = [1, 2].map((i) => store.createTask({ title: `t${i}`, spec: 'LEAD-ok', role: 'coder', createdBy: 'human' }));
  const ghost = store.createTask({ title: 'no role', spec: 'x', role: 'nobody', createdBy: 'human' }); // nobody has the role: it stays unowned
  await leadTurn();
  offset = 16 * 60_000;
  await until(() => escalation(store).length === 1); // the human is told, with the list
  assert.match(escalation(store)[0]!.body, /3 tasks are unowned: #\d+ "t1" \(coder\), #\d+ "t2" \(coder\), #\d+ "no role" \(nobody\)\./);
  // The busy coder is told too: it reads that at its next turn. A paused agent would not be written to.
  assert.match(told()[0]!.body, /^The lead is stalled\. Claim what is yours directly, from the board: #\d+ "t1", #\d+ "t2"\.$/);
  assert.equal(told().length, 1);
  await settle();
  assert.equal(escalation(store).length, 1);
  await scheduler.cancel(hung, 'enough');
  await until(() => two.every((id) => ['done', 'running'].includes(store.task(id)!.status)));
  await until(settled);
  assert.ok(two.every((id) => store.task(id)!.owner === 'coder'), two.map((id) => store.task(id)!.owner).join(',')); // each ran under its own claim
  assert.equal(store.task(ghost)!.owner, null);
  // The lead is back: it finds the owners on the board; nothing is run again and nothing new is told while it is active.
  const escalations = escalation(store).length, toldCount = told().length;
  offset = 0;
  await leadTurn();
  assert.equal(scheduler.leadStatus()!.state, 'active');
  await settle();
  assert.equal(escalation(store).length, escalations);
  assert.equal(told().length, toldCount);
  assert.ok(two.every((id) => store.task(id)!.attempts === 0), two.map((id) => store.task(id)!.attempts).join(',')); // once each
});

test('takeover: a claim past the limit whose agent disappeared is re-offered with branch and commit, the next owner is told, and the old one needs the lead to get it back', async () => {
  const { cfg, store, tokens, scheduler } = await hub({ ...led, turnTimeoutMs: 800, tickMs: 20, agents: [agent('a', { role: 'coder', routing: 'claim' }), agent('b', { role: 'coder', routing: 'claim' })] });
  const prompt = (id: number, by: string) => (scheduler as unknown as { taskPrompt(t: unknown, w: unknown): string }).taskPrompt(store.task(id)!, scheduler.worker(by));
  /** `a` claims `id` and is never seen again: no turn on the task, gone from the hub. */
  const vanish = (id: number) => {
    assert.equal(store.claim('a', 'coder', { label: 'taken' })!.id, id); // a claim made right before the agent died
    scheduler.remove('a');
  };
  await scheduler.pause('a', true); await scheduler.pause('b', true); // neither claims on its own
  const first = store.createTask({ title: 'fix', spec: 'LEAD-ok', role: 'coder', label: 'taken', createdBy: 'human' });
  vanish(first);
  await settle();
  assert.equal(store.task(first)!.status, 'running'); // within the limit the claim stands
  await until(() => store.task(first)!.status === 'ready');
  const t = store.task(first)!;
  assert.equal(t.reoffered_from, 'a');
  assert.equal(t.owner, null);
  assert.equal(t.prepared, 0); // the next owner's session opens on the branch as it is
  assert.match(store.decisions().map((d) => d.text).find((x) => x.startsWith(`task ${first} re-offered`))!, /^task \d+ re-offered: a is gone; it was claimed by a, branch hub\/task\/\d+, commit none$/);
  assert.ok(store.recentMessages(100).some((m) => m.recipient === 'human' && m.body === `Task ${first} "fix" is re-offered: a is gone. Branch hub/task/${first}, commit none.`));
  assert.ok(!store.claim('a', 'coder', { label: 'taken' }), 'the agent that disappeared cannot claim it back'); // and nothing is told twice
  assert.equal(store.takeoverRefusal('a', 'coder', { label: 'taken' })!.id, first);
  // b takes it and is told where the work stands, in its prompt.
  await scheduler.resume('b');
  await until(() => store.task(first)!.owner === 'b');
  const p = prompt(first, 'b');
  assert.match(p, new RegExp(`\\n\\nThis task was claimed and left by a: continue on branch hub/task/${first}, which has nothing committed; check its notes and the board for where the work stands\\.`));
  await until(() => store.task(first)!.status === 'done');
  assert.equal(store.task(first)!.reoffered_from, 'a'); // kept with the task
  // The agent tool refuses a with the reason; the human, or the lead, can still give a task back.
  const second = store.createTask({ title: 'more', spec: 'LEAD-ok', role: 'coder', label: 'taken', createdBy: 'human' });
  await scheduler.pause('b', true); // b must not take it before the check
  assert.equal(store.claim('a', 'coder', { label: 'taken', byLead: true })!.id, second); // given back by the lead, so a owns it
  scheduler.remove('a');
  assert.ok(!store.claim('a', 'coder', { label: 'taken' })); // not re-offered yet: a still owns it
  await until(() => store.task(second)!.status === 'ready');
  const a = await client(cfg.port, tokens.of('a'));
  const said = ((await a.callTool({ name: 'task_claim', arguments: { label: 'taken' } })).content as { text: string }[])[0]!.text;
  assert.equal(said, `Task ${second} "more" is not yours to claim again: your claim on it was taken over. Only the human or the lead can give it back.`);
  await a.close();
  assert.equal(store.task(second)!.owner, null);
  assert.match(await operator(cfg, 'claim', { agent: 'a', label: 'taken' }), new RegExp(`^Task ${second} "more" claimed for a\\.$`)); // the lead's path
  assert.equal(store.task(second)!.owner, 'a');
});

test('a coordination block in the spec is parsed when the task is made, kept on the task, and shown by the board', async () => {
  assert.deepEqual(parseCoordination('do it\ncoordination:\n  pattern: swarm\n  lane: 1\n  max_concurrency: 3\n  merge: human'), { pattern: 'swarm', lane: 1, max_concurrency: 3, merge: 'human' });
  assert.equal(parseCoordination('no block'), null);
  const { store, cfg } = await hub({ agents: [agent('coder')] });
  const a = store.createTask({ title: 'x', spec: pairSpec('LEAD-'), role: 'coder', createdBy: 'human' });
  assert.deepEqual(store.task(a)!.coordination, { pattern: 'pair', reviewer: 'reviewer' });
  const text = boardText(boardFrom(store, cfg));
  assert.match(text, /#1 "x" \(coder\) \[pair, reviewed by reviewer\]/);
  const b = store.createTask({ title: 'y', spec: 'LEAD-', role: 'coder', createdBy: 'human' });
  assert.equal(store.task(b)!.coordination, null); // no block: today's behaviour
  assert.doesNotMatch(boardText(boardFrom(store, cfg)), /#2 "y" \(coder\) \[/);
});

test('topology per run: under star peer mail is refused with the reason and the lead named; under none it is board only; the lead and mesh are free', async () => {
  const { cfg, store, tokens } = await hub({ ...led, agents: [agent('coder'), agent('reviewer')] });
  const lead = await leadClient(cfg, tokens);
  const coder = await client(cfg.port, tokens.of('coder'));
  const send = async (args: Record<string, unknown>) => { const r = await coder.callTool({ name: 'send_message', arguments: args }); return { error: !!r.isError, text: (r.content as { text: string }[])[0]!.text }; };
  const start = async (topology?: string) => JSON.parse(await lead.call('start_run', { goal: `g ${topology ?? 'mesh'}`, steps: [{ n: 1, title: 'hang', spec: 'HANG', role: 'coder' }], ...(topology ? { topology } : {}) })) as { id: number; topology: string };
  // star: a worker's peer mail is refused with the reason and offered as a relay through the lead; lead and human are free.
  const star = await start('star');
  assert.equal(star.topology, 'star');
  await until(() => store.currentTask('coder')?.status === 'running');
  assert.equal(store.runOfTask(store.currentTask('coder')!.id)!.topology, 'star');
  const refused = await send({ to: 'reviewer', body: 'check my work' });
  assert.equal(refused.error, true);
  assert.equal(refused.text, `Refused: run ${star.id} has topology star, so agents talk only to the lead. Send it to "orchestrator-fake", who relays it to reviewer, or post it to a room.`);
  assert.equal(store.recentMessages().filter((m) => m.recipient === 'reviewer').length, 0);
  assert.match((await send({ to: 'orchestrator-fake', body: 'please have reviewer check my work' })).text, /^Sent as message \d+\./);
  assert.match((await send({ to: 'human', body: 'stuck' })).text, /^Sent as message \d+\./);
  assert.match(await lead.call('send_message', { to: 'reviewer', body: 'the lead may message anyone' }), /^Sent as message \d+\./);
  await lead.call('cancel_run', { id: star.id });
  // none: board only.
  const none = await start('none');
  await until(() => store.currentTask('coder')?.status === 'running');
  assert.equal((await send({ to: 'reviewer', body: 'psst' })).text, `Refused: run ${none.id} has topology none (board only): no agent-to-agent mail. Post it to a room or a note; reviewer reads the board.`);
  await lead.call('cancel_run', { id: none.id });
  // mesh is the default and keeps today's behaviour; the board shows each agent's mode and each open run's topology.
  const mesh = await start();
  assert.equal(mesh.topology, 'mesh');
  await until(() => store.currentTask('coder')?.status === 'running');
  assert.match((await send({ to: 'reviewer', body: 'as before' })).text, /^Sent as message \d+\./);
  const text = ((await coder.callTool({ name: 'board', arguments: {} })).content as { text: string }[])[0]!.text;
  assert.match(text, /\nCOMMUNICATION \(\d+\)\n  orchestrator-fake: delivery default\n  coder: delivery default\n  reviewer: delivery default\n  run \d+ "g mesh": topology mesh$/);
  await coder.close(); await lead.close();
});

test('offer and request_help are kept by the hub, one per agent and task, and shown by the board', async () => {
  const { store, tokens, cfg } = await hub({ agents: [agent('coder'), agent('reviewer'), agent('planner')] });
  const open = store.createTask({ title: 'slow', spec: 'SLOW 2500 LEAD-', role: 'planner', createdBy: 'human' });
  await until(() => store.task(open)!.status === 'running');
  const run = async (role: string, spec: string) => {
    const id = store.createTask({ title: spec.split(' ')[0]!, spec, role, createdBy: 'human' });
    await until(() => ['done', 'failed'].includes(store.task(id)!.status));
    return store.task(id)!;
  };
  const help = await run('reviewer', `HELP ${open} a second pair of eyes on the login`);
  assert.equal(help.status, 'done');
  assert.deepEqual(store.helpRequests().map((h) => [h.task_id, h.by, h.what, h.taken_by]), [[open, 'reviewer', 'a second pair of eyes on the login', null]]);
  const offer = await run('coder', `OFFER ${open} I know this code`);
  assert.equal(offer.status, 'done');
  assert.deepEqual(store.offers().map((o) => [o.task_id, o.agent, o.capability, o.note]), [[open, 'coder', null, 'I know this code']]);
  // Part 2: the offer takes the open request (nobody announced a skill, so any offer but the requester's will do).
  assert.equal(store.helpRequests()[0]!.taken_by, 'coder');
  const text = boardText(boardFrom(store, { ...parseConfig({ agents: [agent('coder')] }), harnesses: {}, turnTimeoutMs: 1000 }));
  assert.match(text, /OFFERS AND HELP \(2\)\n {2}#\d+: offer by coder: I know this code/); // the request is taken, so it is off the board
  // Read back through the tool, as an agent does.
  const planner = await client(cfg.port, tokens.of('planner'));
  const listed = JSON.parse(((await planner.callTool({ name: 'help_list', arguments: {} })).content as { text: string }[])[0]!.text);
  await planner.close();
  assert.equal(listed.help.length, 1);
  assert.equal(listed.help[0].taken_by, 'coder');
  assert.equal(listed.offers[0].agent, 'coder');
  // Nothing to offer for once the task is over, and no help needed for a finished one.
  const done = store.createTask({ title: 'quick', spec: 'LEAD-', role: 'coder', createdBy: 'human' });
  await until(() => store.task(done)!.status === 'done');
  assert.throws(() => store.offer(done, 'coder', null, ''), /is done: nothing to offer for/);
  assert.throws(() => store.requestHelp(done, 'coder', 'x'), /is done: no help needed/);
  // An offer is replaced, not multiplied, and gone with its task.
  store.offer(open, 'coder', null, 'again');
  assert.equal(store.offers().filter((o) => o.agent === 'coder').length, 1);
  store.finish(open, 'failed', 'cancelled', null);
  assert.deepEqual(store.offers(), []);
});

test('offers for an unowned task are held until one names a skill the task asks for; that one is assigned and woken to claim', async () => {
  const { store } = await hub({ agents: [agent('coder'), agent('coder2', { role: 'coder' }), agent('reviewer')] });
  const run = async (who: string, spec: string) => { // pinned to `who`: an offer is whose it says it is
    const id = store.createTask({ title: spec.split(' ')[0]!, spec, role: who.replace(/\d$/, ''), assignee: who, createdBy: 'human' });
    await until(() => ['done', 'failed'].includes(store.task(id)!.status));
    assert.equal(store.task(id)!.owner, who);
    return store.task(id)!;
  };
  await run('coder', 'ANNOUNCE ts'); // coder2 announces nothing
  // Unclaimable while the offers come in: it waits for a slow task, so nobody simply claims it first.
  const dep = store.createTask({ title: 'slow', spec: 'SLOW 3000 LEAD-', role: 'reviewer', createdBy: 'human' });
  const open = store.createTask({ title: 'ts cleanup', spec: 'LEAD-', role: 'coder', createdBy: 'human', dependsOn: [dep] });
  const held = await run('coder2', `OFFER ${open} I will take it`);
  assert.equal(held.status, 'done');
  assert.doesNotMatch(held.summary!, /assigned/); // no skill for it: held, whoever came first
  assert.equal(store.task(open)!.assignee, null);
  assert.deepEqual(store.offers().map((o) => o.agent), ['coder2']);
  const won = await run('coder', `OFFER ${open} with the skill for it`);
  assert.match(won.summary!, /Task \d+ is yours/);
  assert.equal(store.task(open)!.assignee, 'coder');
  assert.equal(store.task(open)!.status, 'ready'); // still behind its dependency
  await until(() => store.task(open)!.status === 'running');
  assert.equal(store.task(open)!.owner, 'coder'); // woken by task.assigned, it claimed
  assert.deepEqual(store.offers().map((o) => o.agent), ['coder']); // the board keeps the winner until the task ends
  await until(() => store.task(open)!.status === 'done');
  assert.deepEqual(store.offers(), []);
});

test('board: TEAMS section lists teams with their open task count (#403)', async () => {
  const { store, cfg } = await hub({ agents: [agent('coder')] });
  // No teams yet: the section is empty but present.
  assert.match(boardText(boardFrom(store, cfg)), /TEAMS \(0\)/);
  // A team with members shows up with its aim and members; dissolved teams are hidden.
  const id = store.createTeam('alpha', 'ship it', null, 'alice', 'human');
  store.joinTeam(id, 'bob', 'coder');
  const text = boardText(boardFrom(store, cfg));
  assert.match(text, /TEAMS \(1\)/);
  assert.match(text, /alpha \[forming\] lead alice: ship it — members: alice \(lead\), bob \(coder\), human \(member\); 0 open/);
  // A dissolved team is hidden from the board.
  store.setTeamState(id, 'dissolved');
  assert.match(boardText(boardFrom(store, cfg)), /TEAMS \(0\)/);
});

finishFile();
