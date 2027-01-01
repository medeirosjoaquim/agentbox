// The swarm area of the hub's tests, moved from test/hub.test.ts (#369) onto the shared harness.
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
import { bestOffer } from '../hub/swarm.ts';
import { prLabel } from '../hub/store.ts';
import { computeMetrics } from '../eval/metrics.ts';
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
import { assert, test, finishFile, after, WAIT_MS, SETTLE_MS, fake, scratch, agent, led, clock, freePort, hub, until, settle, client, botClient, toHuman, toLead, ports, pause, roomSize, facts, deliveryProfiles, inboxes, waitingFor, still, hubProcess, MSB, fakeMsb, untilHub, ownTmp, exitsSoon, withPath, assertInterrupted, collecting, gitProject, gitHub, stateOf, resting, cliWith, humanClient, filedHub, solo, failedTask, CLI, MCP, advance, ticks, port, queued, project, heartbeat, at, runners, leadClient, view, statuses, MARKER, cliRun, durable, durableDir, heartbeatHub, PROFILE_HELP, BLOCKER_MARKER, notices, fakeClock, checkIns, settled, advanceToCheckIn, ctlHub, claimsOf, escalation, pairSpec, near } from './hub-helpers.ts';
ports.next = 3700; // this file's ports for hubs run as their own process


test('peer content is passed apart from operator commands: agents first as information, the human and the hub as what may direct', async () => {
  const { store } = await hub();
  const a = store.createTask({ title: 'x', spec: 'PROMPT-SECTIONS', role: 'coder', createdBy: 'human' });
  await until(() => store.task(a)!.prepared === 1);
  store.send({ from: 'human', to: 'coder', body: 'an operator order', taskId: null });
  store.send({ from: 'planner', to: 'coder', body: 'a peer note', taskId: null });
  store.send({ from: 'hub', to: 'coder', body: 'a hub notice', taskId: null });
  await until(() => store.task(a)!.status === 'done' || store.task(a)!.status === 'failed');
  assert.equal(store.task(a)!.summary, 'sections ok');
  // Only peers: one section, and it is not called the operator's.
  const b = store.createTask({ title: 'y', spec: 'BURST', role: 'reviewer', createdBy: 'human' });
  await until(() => store.task(b)!.prepared === 1);
  store.send({ from: 'coder', to: 'reviewer', body: 'just a peer', taskId: null });
  await until(() => store.task(b)!.status === 'done');
  assert.equal(store.noteTitles().filter((n) => n.title === 'burst 1').length, 1);
});

test('a pair task: the worker\'s done opens a review for the named reviewer, the verdict completes it, and the lead hears of the merge only', async () => {
  const { store, cfg, tokens } = await hub({ ...led, agents: [agent('coder'), agent('reviewer')] });
  const a = store.createTask({ title: 'login', spec: pairSpec('LEAD-'), role: 'coder', createdBy: 'human' });
  assert.equal(store.task(a)!.coordination?.pattern, 'pair');
  await until(() => store.task(a)!.status === 'waiting');
  const review = store.reviewOf(a)!;
  assert.equal(review.role, 'reviewer');
  assert.equal(store.task(a)!.waiting_on, `review ${review.id}`);
  assert.match(review.spec, /^Review the work of task \d+ \("login", branch hub\/task\/\d+\)\./);
  assert.doesNotMatch(review.spec, /coordination:/); // the worker's block is not passed on as a prompt rule
  assert.deepEqual(toLead(store), []); // nobody relays the hand-off
  await until(() => store.task(a)!.status === 'done');
  assert.equal(store.task(review.id)!.status, 'done');
  assert.match(store.task(a)!.summary!, /^ok — reviewed by reviewer, may go in: looks right$/);
  assert.deepEqual(toLead(store), [['hub', 'Task 1 "login" is reviewed by reviewer and done.']]);
});

test('a pair with merge: lead: the verdict tells the lead to open the PR, the lead\'s tool opens it, and the human\'s path is refused', async () => {
  const { store, cfg, tokens } = await hub({ ...led, agents: [agent('coder'), agent('reviewer')] });
  const a = store.createTask({ title: 'login', spec: pairSpec('SUMMARY built it', 'lead'), role: 'coder', createdBy: 'human' });
  await until(() => store.task(a)!.status === 'done');
  // No repo here, so there is nothing to open: the lead is told, and the human is not.
  assert.deepEqual(toLead(store).map(([, body]) => body), ['Task 1 "login" is reviewed by reviewer and may go in (merge: lead).']);
  await assert.rejects(openPr(cfg, store, {} as Repo, a), /says merge: lead: the lead opens its pull request/);
  const lead = await client(cfg.port, tokens.of('orchestrator-fake'));
  const names = (await lead.listTools()).tools.map((t) => t.name);
  assert.ok(names.includes('open_pr'));
  const other = store.createTask({ title: 'plain', spec: 'LEAD-', role: 'coder', createdBy: 'human' });
  await until(() => store.task(other)!.status === 'done');
  assert.match(((await lead.callTool({ name: 'open_pr', arguments: { id: other } })).content as { text: string }[])[0]!.text, /does not say merge: lead/);
  await lead.close();
});

test('a pair whose review fails: the task fails with the verdict, and the human is told', async () => {
  const { store } = await hub({ agents: [agent('coder'), agent('reviewer')] });
  const a = store.createTask({ title: 'login', spec: pairSpec('LEAD- REVIEW-FAIL'), role: 'coder', createdBy: 'human' });
  await until(() => store.task(a)!.status === 'failed');
  assert.match(store.task(a)!.summary!, /^ok — reviewed by reviewer, may not go in: tests are missing$/);
  assert.equal(store.reviewOf(a)!.status, 'failed');
  assert.ok(toHuman(store).some(([, body]) => /failed its review by reviewer: tests are missing/.test(body!)));
});

test('a bad coordination block is refused when the task is made', () => {
  assert.throws(() => parseCoordination('x\ncoordination:\n  pattern: pair'), /pair needs a reviewer/);
  assert.throws(() => parseCoordination('x\ncoordination:\n  pattern: swarm\n  lane: 0'), /swarm needs max_concurrency/);
  assert.throws(() => parseCoordination('x\ncoordination:\n  pattern: mob'), /pattern:/);
  assert.throws(() => parseCoordination('x\ncoordination:\n  reviewer: reviewer'), /pattern:/);
});

test('events: a verdict wakes a subscribed idle agent within a second, a pull agent sees nothing, an agent is never woken by its own event, and mail is one turn', async () => {
  const { cfg, store, tokens, scheduler } = await hub({ coordination: { routing: 'push' } }); // coder, reviewer, planner
  const turns = (who: string) => store.turnsLastHour(who);
  const notes = () => store.noteTitles().map((n) => n.title);
  const sub = store.createTask({ title: 'sub', spec: 'SUBSCRIBE task.verdict, mail.arrived', role: 'coder', createdBy: 'human' });
  await until(() => store.task(sub)!.status === 'done');
  assert.equal(store.task(sub)!.summary, 'subscribed: ok'); // the token owner subscribed, from its own spec
  assert.deepEqual([...store.eventSubs().keys()], ['coder']);
  const base = { coder: turns('coder'), reviewer: turns('reviewer'), planner: turns('planner') };

  // A verdict by the reviewer: the push agent starts a turn at once; the pull agents do not.
  const verdict = store.createTask({ title: 'review', spec: 'LEAD-OK', role: 'reviewer', createdBy: 'human' });
  // A pull agent never turns by itself, so the note arriving at all is the wake-up: no clock to measure.
  await until(() => notes().includes('event task.verdict'));
  assert.equal(turns('coder'), base.coder + 1);
  assert.equal(turns('reviewer'), base.reviewer + 1); // only its own task turn
  assert.equal(turns('planner'), base.planner); // never subscribed: nothing extra
  assert.match(store.note(store.noteTitles().find((n) => n.title === 'event task.verdict')!.id)!.body,
    new RegExp(`^Event task\\.verdict: Task ${verdict} "review" \\(reviewer\\) ended done by reviewer\\.`));

  // No loop: the coder's own verdict does not wake the coder, though it is subscribed and idle.
  await until(() => !scheduler.progress().find((p) => p.name === 'coder')!.state.includes('working'));
  const own = store.createTask({ title: 'own', spec: 'LEAD-OK', role: 'coder', createdBy: 'human' });
  await until(() => store.task(own)!.status === 'done');
  await settle();
  assert.equal(turns('coder'), base.coder + 2); // its task turn, and no event turn after it
  assert.equal(notes().filter((t) => t === 'event task.verdict').length, 1);

  // Mail to the subscriber is one turn, the mail turn: the wake-up adds no second.
  const before = turns('coder');
  store.send({ from: 'human', to: 'coder', body: 'a note for you', taskId: null });
  await until(() => turns('coder') === before + 1);
  await settle();
  assert.equal(turns('coder'), before + 1);
  assert.equal(store.hasUnread('coder'), false);

  // The board shows who is push and who is pull; an empty subscription makes the agent a pull agent again.
  const boardNow = () => boardText(board(store, scheduler.progress().map(({ name, role, state }) => ({ name, role, state })), Object.keys(cfg.harnesses), { stalledMs: cfg.turnTimeoutMs, notes: 20 }));
  assert.match(boardNow(), /Push \(woken by events\): coder \[task\.verdict, mail\.arrived\]\. Pull \(next turn\): planner, reviewer\./);
  const c = await client(cfg.port, tokens.of('coder'));
  const r = await c.callTool({ name: 'events_subscribe', arguments: { classes: [] } });
  assert.match((r.content as { text: string }[])[0]!.text, /pull agent again/);
  await c.close();
  assert.equal(store.eventSubs().size, 0);
  assert.match(boardNow(), /Push \(woken by events\): none\. Pull \(next turn\): coder, planner, reviewer\./);
  // A class that does not exist is refused by the tool's schema.
  const c2 = await client(cfg.port, tokens.of('coder'));
  const bad = await c2.callTool({ name: 'events_subscribe', arguments: { classes: ['task.exploded'] } });
  assert.equal(!!bad.isError, true);
  await c2.close();
});

test('a fake CI source that turns red creates one task from the template with the link in its spec and wakes the lead; green emits one event and no second task', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sources-'));
  const file = join(dir, 'ci');
  writeFileSync(file, 'green\n');
  const { cfg, store } = await hub({ ...led, agents: [...led.agents, agent('coder')] });
  // The rules first: a monitor polls as soon as it exists, and its first reading is already an event.
  await operator(cfg, 'rule_add', { event: 'source.ci-red', action: 'task', role: 'coder', title: 'CI red on {repo}', spec: 'Fix the build: {url}. What was seen: {detail}.' });
  await operator(cfg, 'rule_add', { event: 'source.ci-green', action: 'wake', agent: 'coder' });
  const monitor = await operator(cfg, 'monitor_add', { source: 'fake-ci', repo: file, interval_ms: 200 }) as { id: number };
  // Green first: a first reading is a change from nothing, so it is one event, and the rule wakes the coder.
  await until(() => store.sourceEvents().some((e) => e.event === 'source.ci-green'));
  await until(() => store.recentMessages().some((m) => m.sender === 'hub' && m.recipient === 'coder' && m.body.startsWith('source.ci-green: fake-ci://')));
  assert.equal(store.sourceEvents().length, 1);
  assert.equal(store.tasks().length, 0);

  // Red: one task from the template, the link in its spec, and the lead told once.
  writeFileSync(file, 'red\n');
  await until(() => store.tasks().length === 1);
  const task = store.tasks()[0]!;
  assert.equal(task.title, `CI red on ${file}`);
  assert.equal(task.spec, `Fix the build: fake-ci://${file}. What was seen: file says red.`);
  assert.equal(task.role, 'coder');
  assert.equal(task.created_by, 'hub');
  await until(() => store.sourceEvents().filter((e) => e.event === 'source.ci-red').length === 1);
  await settle(); // several intervals pass with the file still red
  assert.equal(store.tasks().length, 1); // red to red is no change: no duplicate task
  assert.equal(store.sourceEvents().length, 2);
  assert.ok(store.recentMessages().some((m) => m.sender === 'hub' && m.recipient === 'orchestrator-fake' && m.body.includes('source.ci-red from') && m.body.includes(`created task ${task.id}`)));

  // Green again: one event, the coder woken, still no second task.
  writeFileSync(file, 'green\n');
  await until(() => store.sourceEvents().filter((e) => e.event === 'source.ci-green').length === 2);
  await settle();
  assert.equal(store.tasks().length, 1);
  assert.equal(store.sourceEvents().length, 3);
  assert.equal((await operator(cfg, 'monitor_list', {}) as { id: number; last_state: string }[]).find((m) => m.id === monitor.id)!.last_state, 'green');
  assert.equal((await operator(cfg, 'rule_list', {}) as unknown[]).length, 2);
  await assert.rejects(operator(cfg, 'rule_add', { event: 'source.ci-red', action: 'task', role: 'coder' }), /needs a role and a spec/);
  await assert.rejects(operator(cfg, 'monitor_add', { source: 'github-check', repo: 'o/r' }), /needs a branch/);
  assert.match(await operator(cfg, 'monitor_remove', { id: monitor.id }), /removed/);
  assert.equal(store.sourceEvents().length, 0); // what a monitor saw goes with it
});

test('a help request wakes the agents whose announced skill matches, at most a few; an offer takes it and the requester is told', async () => {
  const { store } = await hub({ agents: [agent('coder'), agent('reviewer'), agent('planner'), agent('planner2', { role: 'planner' })] });
  const run = async (role: string, spec: string) => {
    const id = store.createTask({ title: spec.split(' ')[0]!, spec, role, createdBy: 'human' });
    await until(() => ['done', 'failed'].includes(store.task(id)!.status));
    return store.task(id)!;
  };
  await run('coder', 'ANNOUNCE ts busy'); // busy, so the out-of-work notice (part 3) stays out of the turn count
  await run('reviewer', 'ANNOUNCE git busy');
  const open = store.createTask({ title: 'slow', spec: 'SLOW 2500 LEAD-', role: 'planner', createdBy: 'human' });
  await until(() => store.task(open)!.status === 'running');
  const before = [store.turnsLastHour('coder'), store.turnsLastHour('reviewer')];
  // Asked by the other planner, so the task is still running when the request is made.
  const help = await run('planner', `HELP ${open} need ts skills for the tests`);
  assert.equal(help.status, 'done');
  assert.match(help.summary!, /"suggested": \[\n\s+"coder"\n\s+\]/); // git is not in the request: reviewer is not woken
  await until(() => store.helpRequests()[0]!.taken_by !== null);
  await settle();
  assert.equal(store.helpRequests()[0]!.taken_by, 'coder'); // woken by the event, it offered, and its offer took the request
  assert.equal(store.turnsLastHour('coder'), before[0]! + 1); // one wake-up: the offer's reply says it takes it, so no second one
  assert.equal(store.turnsLastHour('reviewer'), before[1]); // the non-matching agent had no turn for it
  const [request] = store.helpRequests();
  assert.ok(store.recentMessages().some((m) => m.recipient === request.by && m.sender === 'hub' && m.body === `coder takes request 1: help ${request.by} with task ${open}: need ts skills for the tests`)); // the requester is told
  assert.ok(store.history('coordination', 'coder').some((m) => /^coder takes request 1/.test(m.body)));
});

test('when an agent disappears, its offers are withdrawn and said to be open again and its help request is said again, each once', async () => {
  const { store, scheduler } = await hub({ agents: [agent('coder'), agent('coder2', { role: 'coder' }), agent('reviewer')] });
  const run = async (who: string, spec: string) => {
    const id = store.createTask({ title: spec.split(' ')[0]!, spec, role: who.replace(/\d$/, ''), assignee: who, createdBy: 'human' });
    await until(() => ['done', 'failed'].includes(store.task(id)!.status));
    return store.task(id)!;
  };
  await run('coder', 'ANNOUNCE ts');
  const dep = store.createTask({ title: 'slow', spec: 'SLOW 3000 LEAD-', role: 'reviewer', createdBy: 'human' });
  const open = store.createTask({ title: 'ts cleanup', spec: 'LEAD-', role: 'coder', createdBy: 'human', dependsOn: [dep] });
  const other = store.createTask({ title: 'other', spec: 'LEAD-', role: 'coder', createdBy: 'human', dependsOn: [dep] });
  await run('coder2', `OFFER ${other} I will take it`); // held: coder2 has no announced skill
  await run('coder2', `HELP ${open} rust skills`); // open: nobody announced rust
  assert.deepEqual(store.offers().map((o) => o.agent), ['coder2']);
  const before = roomSize(store);
  scheduler.remove('coder2');
  assert.deepEqual(store.offers(), []); // withdrawn
  assert.deepEqual(store.roster().map((r) => r.agent), ['coder']); // and its announcement forgotten
  assert.equal(roomSize(store), before + 2); // said again, once each
  const again = store.history('coordination', 'coder').slice(-2).map((m) => m.body);
  assert.match(again[0]!, /^Task \d+ \("other"\) is open again: coder2, which offered for it, is gone\.$/);
  assert.match(again[1]!, /^Help request 1 stands though coder2, which asked, is gone: task \d+ needs rust skills\.$/);
  assert.equal(store.helpRequests()[0]!.taken_by, null); // still open for whoever matches
  assert.equal(scheduler.reannounce('coder2', 'is gone'), 0); // nothing left to say: no second post
  assert.equal(roomSize(store), before + 2);
});

test('an agent that announced itself free is told once when there is no work, and the human once per role', async () => {
  const { store } = await hub({ agents: [agent('coder'), agent('reviewer')] });
  const id = store.createTask({ title: 'ANNOUNCE', spec: 'ANNOUNCE ts', role: 'coder', createdBy: 'human' });
  await until(() => store.task(id)!.status === 'done');
  await until(() => store.recentMessages(100).some((m) => m.recipient === 'coder' && m.sender === 'hub' && /No work for role "coder" now/.test(m.body)));
  await settle(); // many ticks
  const toCoder = store.recentMessages(100).filter((m) => m.recipient === 'coder' && m.sender === 'hub');
  assert.equal(toCoder.length, 1);
  assert.match(toCoder[0]!.body, /If you have other skills, announce them; otherwise ask the human for a goal, or end your turn\./);
  const toHuman = store.recentMessages(100).filter((m) => m.recipient === 'human' && /coder has no work for role "coder"/.test(m.body));
  assert.equal(toHuman.length, 1);
  assert.match(toHuman[0]!.body, /Give a goal, or pause it: npm run cli -- pause coder\.$/);
  // Work comes: the notice is not repeated until it has had a turn again.
  const work = store.createTask({ title: 'x', spec: 'LEAD-', role: 'coder', createdBy: 'human' });
  await until(() => store.task(work)!.status === 'done');
  await until(() => store.recentMessages(100).filter((m) => m.recipient === 'coder' && m.sender === 'hub' && /No work/.test(m.body)).length === 2);
});

// --- Agents help each other without being told (#396) ---
const notesOf = (store: Store, title: string) => store.noteTitles().filter((n) => n.title === title).map((n) => store.note(n.id)!.body);
const roomPostsBy = (store: Store, author: string) => store.history('coordination', 'hub').filter((m) => m.author === author);

test('a busy requester sees the offer in its next tool reply, the task changes hands without a human, and the help turn is booked on the helped task', async () => {
  const { store, scheduler } = await hub({ agents: [agent('coder'), agent('reviewer'), agent('planner')] });
  const review = store.createTask({ title: 'ann', spec: 'ANNOUNCE ts busy', role: 'reviewer', createdBy: 'human' });
  await until(() => store.task(review)!.status === 'done');
  const open = store.createTask({ title: 'stuck', spec: 'HELPWAIT self need ts skills', role: 'coder', createdBy: 'human' });
  // The requester is busy polling while the helper, woken by the request, offers and takes it.
  await until(() => store.helpRequests()[0]?.taken_by === 'reviewer');
  await until(() => store.task(open)!.status === 'done');
  await until(() => store.helpRequests()[0]!.resolved_at !== null); // the helped task ended: the loop closed
  await settle();
  const [request] = store.helpRequests();
  assert.equal(request.by, 'coder');
  assert.ok(store.recentMessages().some((m) => m.recipient === 'coder' && m.sender === 'hub' && m.body.startsWith('reviewer takes request 1'))); // told without a human
  // The finish reply ended with the conversation where the work is.
  const reply = notesOf(store, 'helpwait finish reply')[0]!;
  assert.match(reply, /NEWEST ROOM POST on task 2/);
  assert.match(notesOf(store, 'helpwait saw offers')[0]!, /"taken_by": "reviewer"/); // seen while busy, in a tool reply
  // The helper's turn is booked on the helped task, not as overhead; status and the report say so.
  const turns = store.taskTurnsOf([open]).filter((t) => t.agent === 'reviewer');
  assert.equal(turns.length, 1);
  const coder = scheduler.progress().find((p) => p.name === 'coder')!.help!;
  assert.deepEqual([coder.requests, coder.resolved], [1, 1]);
  assert.ok(coder.median_resolve_ms !== null && coder.median_resolve_ms >= 0);
  assert.equal(scheduler.progress().find((p) => p.name === 'reviewer')!.help!.helped, 1);
  const report = buildReport(store, 'latest', {});
  assert.equal(report.agents.find((a) => a.name === 'reviewer')!.help!.helped, 1);
  assert.equal(report.tasks.find((t) => t.id === open)!.turns, 2); // coder's own turn and the help turn, both on the task
  assert.equal(report.agents.find((a) => a.name === 'coder')!.help!.resolved, 1);
  assert.equal(store.roster().find((r) => r.agent === 'reviewer')!.helped, 1);
  // The eval metrics: one request made and resolved; no orphan.
  const m = computeMetrics(store.allEvents());
  assert.deepEqual(m.help, { requests: 1, resolved: 1 });
  assert.equal(m.orphans, 0);
  // One room post per fact: the hub's status posts are each there once.
  const before = roomPostsBy(store, 'hub').length;
  scheduler.post('coder: a fact said twice', 'test-fact');
  scheduler.post('coder: a fact said twice', 'test-fact');
  assert.equal(roomPostsBy(store, 'hub').length, before + 1); // one post per fact, by its key
  assert.ok(roomPostsBy(store, 'hub').some((m) => /reviewer: turn ended/.test(m.body)));
  assert.ok(roomPostsBy(store, 'hub').some((m) => /^task 2 \("stuck"\) ended done by coder/.test(m.body)));
  // A wake-up for a busy agent is kept, the newest one, not dropped.
  const workers = (scheduler as unknown as { workers: { cfg: { name: string }; busy: boolean; wake?: { class: string } }[] }).workers;
  const reviewer = workers.find((w) => w.cfg.name === 'reviewer')!; // it has a process: a wake-up can be kept for it
  reviewer.busy = true;
  scheduler.fire({ class: 'help.requested', by: 'coder', text: 'kept?', only: 'reviewer' });
  scheduler.fire({ class: 'help.requested', by: 'coder', text: 'newest', only: 'reviewer' });
  assert.equal((reviewer.wake as { text?: string } | undefined)?.text, 'newest');
  reviewer.busy = false;
});

test('a give-up with nothing said is refused once with the reason, and one with a note goes through', async () => {
  const { store, cfg } = await hub({ agents: [agent('coder'), agent('reviewer')] });
  const file = join(tmpdir(), `agentbox-giveup-${cfg.port}`);
  const said = () => (existsSync(file) ? readFileSync(file, 'utf8') : '');
  const silent = store.createTask({ title: 'silent', spec: 'GIVEUP-SILENT', role: 'coder', createdBy: 'human' });
  await until(() => store.task(silent)!.status === 'failed');
  assert.match(said(), /^REFUSED: Task 1 would end as failed with nobody told why/);
  assert.match(said(), /request_help/);
  assert.match(said(), /second sent\n(WENT THROUGH\n)?$/); // sent after the refusal; the task ended failed
  assert.equal(store.gaveUpRefused(silent), false); // cleared by the finish
  const noted = store.createTask({ title: 'noted', spec: 'NOTE-GIVEUP', role: 'reviewer', createdBy: 'human' });
  await until(() => store.task(noted)!.status === 'failed');
  assert.equal(store.task(noted)!.summary, 'spec is wrong'); // through at once: a note names the task
  const m = computeMetrics(store.allEvents());
  assert.equal(m.help.requests, 0);
  assert.equal(m.orphans, 0); // orphans count the hub's own give-ups, not a worker's failed finish
  rmSync(file, { force: true });
});

test('create_task takes needs, shown by the board; a request open too long is told to the lead once', async () => {
  const { store, cfg, tokens } = await hub({ ...led, agents: [agent('coder')], helpEscalateMs: 1 });
  const lead = await client(cfg.port, tokens.of('orchestrator-fake'));
  const coder = await client(cfg.port, tokens.of('coder'));
  const made = (await lead.callTool({ name: 'create_task', arguments: { title: 'needs', spec: 'LEAD-', role: 'coder', needs: 'ts skills and a database' } })).content as { text: string }[];
  const id = (JSON.parse(made[0]!.text) as { id: number }).id;
  assert.equal(store.task(id)!.needs, 'ts skills and a database');
  assert.match(made[0]!.text, /"id"/);
  const boardText = ((await coder.callTool({ name: 'board', arguments: {} })).content as { text: string }[])[0]!.text;
  assert.match(boardText, /#1 "needs" \(coder\)[^\n]*needs: ts skills and a database/);
  // A request nobody takes: the lead is told once, with the age.
  store.requestHelp(id, 'coder', 'need ts skills');
  await until(() => toLead(store).some(([, b]) => b.startsWith('Help request 1 is still open')));
  await settle();
  assert.equal(toLead(store).filter(([, b]) => b.startsWith('Help request 1 is still open')).length, 1);
  assert.ok(roomPostsBy(store, 'hub').some((m) => /^Help request 1 is still open/.test(m.body)));
  await lead.close(); await coder.close();
});

test('a market task offered by three members is assigned by capability and load, not first-come (#405)', () => {
  // Three agents offer for a task that needs "typescript" skills.
  // Agent A announced first but has no skills and high load.
  // Agent B announced later but has the skill and low load.
  // Agent C has the skill but is busy (not free).
  const roster = [
    { agent: 'a', can: ['rust'], free: true, note: '', updated_at: 1000 },
    { agent: 'b', can: ['typescript', 'react'], free: true, note: '', updated_at: 2000 },
    { agent: 'c', can: ['typescript'], free: false, note: '', updated_at: 3000 },
  ];
  const offers = [
    { task_id: 1, agent: 'a', capability: null, note: 'I can try', at: 1000 },
    { task_id: 1, agent: 'b', capability: 'typescript', note: 'I know typescript', at: 2000 },
    { task_id: 1, agent: 'c', capability: 'typescript', note: 'I also know typescript', at: 3000 },
  ];
  const load = (agent: string) => ({ a: 5, b: 1, c: 3 }[agent] ?? 0);

  // The task description mentions "typescript".
  const text = 'Fix the typescript tests';

  // bestOffer should pick B: it has the skill, is free, and has the least load.
  const winner = bestOffer(text, offers, roster, null, load);
  assert.equal(winner?.agent, 'b');

  // If B is excluded, C should win (has the skill, though busy).
  const second = bestOffer(text, offers, roster, 'b', load);
  assert.equal(second?.agent, 'c');

  // If both B and C are excluded, A wins by default (no skill match, but it is the only one left).
  // Note: exclude is a single agent, so we exclude C first, then A would be the only one left.
  const withoutC = bestOffer(text, offers, roster, 'c', load);
  assert.equal(withoutC?.agent, 'b'); // B still wins over A
  
  // Now exclude B too (from the original offers, not the filtered ones).
  const onlyA = bestOffer(text, offers.filter(o => o.agent !== 'b' && o.agent !== 'c'), roster, null, load);
  assert.equal(onlyA?.agent, 'a');

  // With no offers, bestOffer returns undefined.
  const none = bestOffer(text, [], roster, null, load);
  assert.equal(none, undefined);
});

// --- One-round negotiation with a counter-offer stated as harness and model (#452) ---
test('counter-offer: accepted as a re-pin of the offered task; a second round and a repeat are dropped, each fact said once', async () => {
  const { store } = await hub({ ...led, agents: [agent('coder'), agent('reviewer'), agent('planner')] });
  const run = async (role: string, spec: string) => {
    const id = store.createTask({ title: spec.split(' ')[0]!, spec, role, createdBy: 'human' });
    await until(() => ['done', 'failed'].includes(store.task(id)!.status));
    return store.task(id)!;
  };
  await run('coder', 'ANNOUNCE ts busy');
  await run('reviewer', 'ANNOUNCE git busy');
  const open = store.createTask({ title: 'x', spec: 'LEAD-', role: 'builder', createdBy: 'human' });
  const offered = await run('reviewer', `OFFER ${open} I can try`);
  assert.equal(offered.status, 'done'); // held: reviewer's skill is not in the task, so nothing is assigned yet
  assert.equal(store.task(open)!.assignee, null);
  const room = roomSize(store);

  const counter = await run('coder', `COUNTER ${open} fake m-mini`);
  assert.equal(counter.status, 'done', counter.summary!);
  assert.match(counter.summary!, /counters task \d+ \([^)]*"x"[^)]*\) with fake\/m-mini: repin/);
  assert.match(counter.summary!, /Task \d+ is yours: claim it now\./);
  assert.equal(store.task(open)!.assignee, 'coder'); // the board change, in the same tick
  assert.deepEqual(store.countersOf(open).map((c) => [c.agent, c.harness, c.model, c.outcome]), [['coder', 'fake', 'm-mini', 'repin']]);
  await until(() => facts(store).some((fact) => /counters task \d+ \("x"\) with fake\/m-mini: repin/.test(fact)));
  assert.equal(facts(store).filter((fact) => /counters task \d+ \("x"\) with fake\/m-mini: repin/.test(fact)).length, 1);
  assert.ok(store.history('coordination', 'hub').some((m) => m.author === 'hub' && m.body === `coder counters with fake/m-mini: task ${open} ("x") is re-pinned from its offer to coder`));

  // A second round: the task was settled by a counter-offer and the other offers are withdrawn, so there is nothing
  // left to counter, for another agent or for coder again, and nothing more is recorded.
  for (const [role, model] of [['reviewer', 'other'], ['coder', 'again']] as const) {
    const late = await run(role, `COUNTER ${open} fake ${model}`);
    assert.match(late.summary!, /Nothing to counter/);
    assert.equal(store.task(open)!.assignee, 'coder');
  }
  assert.equal(store.countersOf(open).length, 1);
  assert.equal(store.task(open)!.assignee, 'coder');

  // No storm: one post per fact. Since the offer: the hub's assignment and coder's counter-offer; the refused ones said nothing.
  assert.equal(roomSize(store) - room, 2);
  const nothing = await run('planner', `COUNTER ${open} fake m`); // planner was not matched and nobody offered against it: nothing to counter
  assert.equal(nothing.status, 'failed');
});

test('counter-offer: a help request that names two skills is split into two tasks that depend on the task, each pinned to a skill', async () => {
  const { store } = await hub({ ...led, agents: [agent('coder'), agent('reviewer'), agent('planner'), agent('planner2', { role: 'planner' })] });
  const run = async (role: string, spec: string) => {
    const id = store.createTask({ title: spec.split(' ')[0]!, spec, role, createdBy: 'human' });
    await until(() => ['done', 'failed'].includes(store.task(id)!.status));
    return store.task(id)!;
  };
  await run('coder', 'ANNOUNCE ts busy');
  await run('reviewer', 'ANNOUNCE git busy');
  const slow = store.createTask({ title: 'slow', spec: 'SLOW 2500 LEAD-', role: 'planner', createdBy: 'human' });
  await until(() => store.task(slow)!.status === 'running');
  // Asked straight to the hub, so no helper is woken to offer before the counter-offer.
  const request = store.requestHelp(slow, 'planner', 'need ts and git skills for the tests');
  store.coordinationPost('planner', `planner needs help with task ${slow}: need ts and git skills for the tests (request ${request}).`, `help:${request}`);

  const counter = await run('coder', `COUNTER ${slow} fake m-mini`);
  assert.equal(counter.status, 'done', counter.summary!);
  assert.match(counter.summary!, /: split/);
  assert.equal(store.countersOf(slow)[0]!.outcome, 'split');
  assert.equal(store.helpRequests().find((h) => h.id === request)!.taken_by, 'coder');
  const made = store.tasks().filter((t) => (store.dependencies(t.id)).some((d) => d.id === slow));
  assert.equal(made.length, 2, JSON.stringify(store.tasks().map((t) => [t.id, t.title, t.role, t.assignee])));
  assert.deepEqual(made.map((t) => [t.role, t.assignee, t.status]).sort(), [['coder', 'coder', 'ready'], ['reviewer', 'reviewer', 'ready']]);
  assert.ok(made.every((t) => new RegExp(`^for task ${slow}`).test(t.title) === false && new RegExp(`^(ts|git) for task ${slow}: need ts and git skills`).test(t.title)));
  assert.ok(store.history('coordination', 'hub').some((m) => new RegExp(`^coder counters with fake/m-mini: request ${request} is split into task \\d+ \\(ts, coder\\) and task \\d+ \\(git, reviewer\\), both after task ${slow}`).test(m.body)), JSON.stringify(store.history('coordination', 'hub').map((m) => m.body)));
  await until(() => store.task(slow)!.status === 'done');
  assert.equal(store.tasks().filter((t) => store.dependencies(t.id).some((d) => d.id === slow)).length, 2); // nothing else was created
});

test('counter-offer: a task with an owner is not re-pinned, an unknown harness is refused before any row, a roster entry of a gone agent does not break the split, and one skill is accepted', async () => {
  const { store } = await hub({ ...led, agents: [agent('coder'), agent('reviewer'), agent('planner')] });
  const run = async (role: string, spec: string) => {
    const id = store.createTask({ title: spec.split(' ')[0]!, spec, role, createdBy: 'human' });
    await until(() => ['done', 'failed'].includes(store.task(id)!.status));
    return store.task(id)!;
  };
  await run('coder', 'ANNOUNCE ts busy');
  await run('reviewer', 'ANNOUNCE git busy');
  // A roster entry for an agent that is not in the config any more: it is skipped, never dereferenced.
  store.announce('ghost', ['redis'], false, '');

  // 1. Owned and running: reviewer offers on it, coder counters: dropped, the owner keeps it.
  const held = store.createTask({ title: 'held', spec: 'SLOW 2500 LEAD-', role: 'planner', createdBy: 'human' });
  await until(() => store.task(held)!.status === 'running');
  assert.equal(store.task(held)!.owner, 'planner');
  store.offer(held, 'reviewer', 'git', 'I can try');
  const onHeld = await run('coder', `COUNTER ${held} fake m-mini`);
  assert.equal(onHeld.status, 'done', onHeld.summary!);
  assert.match(onHeld.summary!, /: dropped/);
  assert.match(onHeld.summary!, /held by planner/);
  assert.equal(store.task(held)!.owner, 'planner');
  assert.equal(store.task(held)!.assignee, null);

  // 2. A harness that is not in the config: refused, nothing written.
  const unknown = await run('coder', `COUNTER ${held} no-such-harness m`);
  assert.equal(unknown.status, 'failed');
  assert.match(unknown.summary!, /Unknown harness "no-such-harness"/);
  assert.deepEqual(store.countersOf(held).map((c) => [c.harness, c.outcome]), [['fake', 'dropped']]);

  await until(() => store.task(held)!.status === 'done');

  // 3. A split where the request names a skill only the gone agent announced: that skill is skipped, the one left is taken.
  const one = store.createTask({ title: 'one', spec: 'SLOW 2500 LEAD-', role: 'planner', createdBy: 'human' });
  await until(() => store.task(one)!.status === 'running');
  const r1 = store.requestHelp(one, 'planner', 'need redis and ts skills');
  store.coordinationPost('planner', `planner needs help with task ${one}: need redis and ts skills (request ${r1}).`, `help:${r1}`);
  const taken = await run('coder', `COUNTER ${one} fake m-mini`);
  assert.equal(taken.status, 'done', taken.summary!);
  assert.match(taken.summary!, /: accepted/); // one skill left once the ghost is skipped: taken, not split
  assert.equal(store.helpRequests().find((h) => h.id === r1)!.taken_by, 'coder');
  assert.equal(store.countersOf(one)[0]!.outcome, 'accepted');
  assert.equal(store.tasks().filter((t) => store.dependencies(t.id).some((d) => d.id === one)).length, 0);
  assert.ok(store.recentMessages().some((m) => m.recipient === 'planner' && m.sender === 'hub' && m.body === `coder counters with fake/m-mini: takes request ${r1}, helping planner with task ${one}: need redis and ts skills`));

  // 4. A split with a ghost skill and a real one, countered by the agent of the real skill: the ghost's part is
  //    skipped, so one skill is left and that one is taken; no task is made for the ghost.
  const two = store.createTask({ title: 'two', spec: 'SLOW 2500 LEAD-', role: 'planner', createdBy: 'human' });
  await until(() => store.task(two)!.status === 'running');
  const r2 = store.requestHelp(two, 'planner', 'need redis and git skills');
  store.coordinationPost('planner', `planner needs help with task ${two}: need redis and git skills (request ${r2}).`, `help:${r2}`);
  const taken2 = await run('reviewer', `COUNTER ${two} fake m-mini`);
  assert.equal(taken2.status, 'done', taken2.summary!);
  assert.match(taken2.summary!, /: accepted/);
  assert.equal(store.helpRequests().find((h) => h.id === r2)!.taken_by, 'reviewer');
  assert.equal(store.tasks().filter((t) => store.dependencies(t.id).some((d) => d.id === two)).length, 0);
  await until(() => store.task(two)!.status === 'done');
});

finishFile();
