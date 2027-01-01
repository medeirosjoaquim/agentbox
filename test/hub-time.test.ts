// The time area of the hub's tests, moved from test/hub.test.ts (#369) onto the shared harness.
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
ports.next = 3800; // this file's ports for hubs run as their own process


test('a stall alert names the last tool call', async () => {
  // The watchdog (#576) pauses a stalled member with the same stall limit; off here so the alert of the scheduler is the one tested.
  const { store } = await hub({ stallMs: 200, tickMs: 20, turnTimeoutMs: 1500, maxAttempts: 1, watchdog: { enabled: false }, agents: [agent('coder')] });
  const id = store.createTask({ title: 'tool', spec: 'TOOL-SLOW', role: 'coder', createdBy: 'human' });
  await until(() => ['done', 'failed'].includes(store.task(id)!.status));
  const alert = store.recentMessages(1000).find((m) => m.sender === 'hub' && m.recipient === 'human' && m.body.startsWith('coder may be stuck:'));
  assert.ok(alert);
  assert.match(alert!.body, /last tool call: long build while working on task \d+ "tool"/);
});

test('an agent that is waiting, paused or asleep is never reported as stuck', async () => {
  const { store } = await hub({ stallMs: 1000, tickMs: 20, replyTimeoutMs: 60_000, maxTurnsPerHour: 1, agents: [agent('coder'), agent('planner')] });
  const wait = store.createTask({ title: 'ask', spec: 'SILENT', role: 'coder', createdBy: 'human' });
  const paused = store.createTask({ title: 'q', spec: 'LEAD-quiet', role: 'planner', createdBy: 'human' });
  await until(() => store.task(wait)!.status === 'waiting' && store.task(paused)!.status === 'done');
  const end = Date.now() + 2000; // twice the stall limit
  while (Date.now() < end) await settle();
  assert.deepEqual(store.recentMessages(1000).filter((m) => m.recipient === 'human' && m.sender === 'hub' && /stuck|active again/.test(m.body)), []);
});

test('rooms: a mention wakes the one named; the author and other members are not woken', async () => {
  const { store } = await hub({ agents: [agent('coder'), agent('reviewer'), agent('planner')], coordination: { routing: 'push' } });
  const turns = () => ['coder', 'reviewer', 'planner'].map((a) => store.turnsLastHour(a));
  const run = async (spec: string) => {
    const id = store.createTask({ title: spec.split(' ')[0]!, spec, role: 'coder', createdBy: 'human' });
    await until(() => store.task(id)!.status === 'done');
  };
  await run('ROOM-OPEN dev reviewer,planner');
  const base = turns();
  await run('ROOM-POST dev @reviewer tabs are wrong');
  await until(() => store.history('dev', 'coder').length === 2); // reviewer read the room and threaded a correction
  const end = Date.now() + 400;
  while (Date.now() < end) await settle();
  const after = turns();
  assert.equal(after[0], base[0]! + 1, 'the author had only its posting turn, and no wake for its own post');
  assert.equal(after[1], base[1]! + 1, 'reviewer got exactly one turn for the mention');
  assert.equal(after[2], base[2], 'planner, a member who was not mentioned, is not woken');
  const [first, reply] = store.history('dev', 'coder');
  assert.equal(reply!.author, 'reviewer');
  assert.equal(reply!.thread, first!.id);
  // A post that mentions only its author wakes nobody either, and a plain post wakes nobody.
  await run('ROOM-POST dev note to self @coder');
  await run('ROOM-POST dev plain post');
  const before = turns();
  await settle();
  assert.deepEqual(turns(), before);
});

test('hourly turn limit stops new work', async () => {
  const { store } = await hub({ maxTurnsPerHour: 0 });
  const a = store.createTask({ title: 'x', spec: 'REVIEW', role: 'coder', createdBy: 'human' });
  await settle();
  assert.equal(store.task(a)!.status, 'ready');
});

test('cron lines, durations and clock times parse, or say why not', () => {
  const at = new Date(2026, 0, 5, 9, 30).getTime(); // a Monday morning
  const next = (line: string, after: number) => nextCron(parseCron(line), after)!;
  assert.equal(next('0 9 * * 1-5', at), new Date(2026, 0, 6, 9, 0).getTime()); // after nine today: the next weekday nine
  assert.equal(next('*/15 * * * *', at), at + 15 * 60_000); // 9:45
  assert.equal(next('30 9 * * *', at - 60_000), at); // 9:30 itself, from a minute before
  assert.equal(new Date(next('0 0 1 1 *', at)).getFullYear(), 2027);
  assert.equal(nextCron(parseCron('0 0 30 2 *'), at), null); // February 30th never comes
  assert.deepEqual([...parseCron('0 9 * * 7').dow], [0]); // 7 is Sunday
  for (const bad of ['* * * *', '60 * * * *', '0 25 * * *', '0 9 * * 8', 'a * * * *', '*/0 * * * *', '1-5/0 * * * *', '5-1 * * * *']) assert.throws(() => parseCron(bad), /cron/i, bad);
  assert.equal(parseDuration('5s'), 5000); assert.equal(parseDuration('10m'), 600_000); assert.equal(parseDuration('2h'), 7_200_000);
  assert.equal(parseDuration('1d'), 86_400_000); assert.equal(parseDuration('7'), 420_000); // a bare number is minutes
  assert.equal(parseDuration('in a while'), null); assert.equal(parseDuration('-5m'), null);
  const noon = new Date(2026, 0, 5, 12, 0).getTime();
  assert.equal(parseAt('09:30', noon), new Date(2026, 0, 6, 9, 30).getTime()); // passed today: tomorrow
  assert.equal(parseAt('18:00', noon), new Date(2026, 0, 5, 18, 0).getTime());
  assert.equal(parseAt('2026-01-06T09:30:00', noon), new Date(2026, 0, 6, 9, 30).getTime());
  assert.equal(parseAt('sometime', noon), null);
});

test('clock tool: an agent sets, lists and cancels its own clocks; limits and refusals are named', async () => {
  const { cfg, store, tokens } = await hub({ ...led, agents: [agent('coder'), agent('reviewer')], clocks: { max: 2, globalMax: 3 }, maxTurnsPerHour: 0 });
  const coder = await client(cfg.port, tokens.of('coder'));
  const reviewer = await client(cfg.port, tokens.of('reviewer'));
  const call = (c: Client, args: Record<string, unknown>) => c.callTool({ name: 'clock', arguments: args });
  const text = async (c: Client, args: Record<string, unknown>) => ((await call(c, args)).content as { text: string }[])[0]!.text;

  assert.equal(await text(coder, { action: 'list' }), 'No clocks.');
  const set = JSON.parse(await text(coder, { action: 'set', in: '10m', reason: 'wake me when the verify budget frees a slot' }));
  assert.ok(set.id > 0 && Date.parse(set.next) > Date.now() + 9 * 60_000);
  assert.equal(store.clock(set.id)!.kind, 'in');
  const at = JSON.parse(await text(coder, { action: 'set', at: new Date(Date.now() + 86_400_000).toISOString(), reason: 'check the release' }));
  assert.equal(store.clock(at.id)!.kind, 'at');
  const list = JSON.parse(await text(coder, { action: 'list' })) as { id: number; reason: string; in_seconds: number }[];
  assert.deepEqual(list.map((c) => [c.id, c.reason]), [[set.id, 'wake me when the verify budget frees a slot'], [at.id, 'check the release']]);
  assert.ok(list.every((c) => c.in_seconds > 0));
  // Each clock is its owner's: the other agent neither sees nor cancels it.
  assert.equal(await text(reviewer, { action: 'list' }), 'No clocks.');
  assert.match(await text(reviewer, { action: 'cancel', id: set.id }), new RegExp(`No clock ${set.id} of yours`));
  assert.ok(store.clock(set.id));
  // Limits: two per agent, three in all.
  assert.match(await text(coder, { action: 'every', cron: '0 * * * *', reason: 'hourly check' }), /You hold 2 clocks already/);
  await text(reviewer, { action: 'set', in: '1h', reason: 'one' });
  assert.match(await text(reviewer, { action: 'set', in: '1h', reason: 'too many in all' }), /The hub holds 3 clocks already/);
  assert.equal(await text(coder, { action: 'cancel', id: at.id }), `Clock ${at.id} cancelled.`);
  assert.equal(store.clock(at.id), undefined);
  // Refusals: nothing is stored, and the reason is said.
  for (const args of [{ action: 'set', in: '10m' }, { action: 'set', reason: 'r' }, { action: 'set', in: '10m', at: '10:00', reason: 'r' },
    { action: 'set', in: 'soon', reason: 'r' }, { action: 'set', at: 'now', reason: 'r' }, { action: 'set', in: '0s', reason: 'r' },
    { action: 'every', reason: 'r' }, { action: 'every', cron: '* * *', reason: 'r' }, { action: 'every', cron: '0 0 30 2 *', reason: 'r' }, { action: 'cancel' }]) {
    const r = await call(coder, args);
    assert.ok(r.isError, JSON.stringify(args));
    assert.ok(((r.content as { text: string }[])[0]!.text).length > 10, JSON.stringify(args));
  }
  assert.equal(store.clockCount(), 2);
  // A recurring one is a clock too, and lists its cron and its next match.
  const every = JSON.parse(await text(coder, { action: 'every', cron: '0 9 * * 1-5', reason: 'weekday standup' }));
  assert.equal(store.clock(every.id)!.cron, '0 9 * * 1-5');
  const listed = JSON.parse(await text(coder, { action: 'list' })).find((c: { id: number }) => c.id === every.id);
  assert.equal(new Date(listed.next).getHours(), 9);
  assert.notEqual([0, 6].includes(new Date(listed.next).getDay()), true);
  assert.equal(listed.cron, '0 9 * * 1-5');
});

test('a clock fires: the agent ends its turn, and the hub starts a new one with the reason within seconds', async () => {
  const { store } = await hub({ agents: [agent('coder')] });
  // The spec tells the scripted agent to set a clock for two seconds ahead, with this reason.
  const t = store.createTask({ title: 'x', spec: 'CLOCKSET retry the flaky pair', role: 'coder', createdBy: 'human' });
  await until(() => store.task(t)!.status === 'done');
  assert.deepEqual(store.clocksOf('coder').map((c) => [c.kind, c.reason]), [['in', 'retry the flaky pair']]);
  // The turn that set it is over. The clock's turn comes by itself, with the reason as its input.
  await until(() => toHuman(store).some(([, body]) => /^clock \d+ fired: retry the flaky pair$/.test(body)));
  assert.deepEqual(store.clocksOf('coder'), []); // a one-off clock is spent
  const turns = store.turnsLastHour('coder');
  await settle();
  assert.equal(store.turnsLastHour('coder'), turns); // and it fires once
});

test('clocks survive a restart: still listed, and they still fire', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'clocks-'));
  const db = join(dir, 'hub.db');
  let s = new Store(db);
  const soon = s.addClock({ agent: 'coder', kind: 'at', at: Date.now() + 3000, reason: 'check the release' });
  const hourly = s.addClock({ agent: 'coder', kind: 'every', at: Date.now() + 3_600_000, cron: '0 * * * *', reason: 'hourly check' });
  s.close();
  const { cfg, store, scheduler, tokens } = await hub({ ...led, db, agents: [agent('coder')], tickMs: 20 });
  const coder = await client(cfg.port, tokens.of('coder'));
  const list = JSON.parse(((await coder.callTool({ name: 'clock', arguments: { action: 'list' } })).content as { text: string }[])[0]!.text) as { id: number; reason: string; cron?: string }[];
  assert.deepEqual(list.map((c) => [c.id, c.reason, c.cron]), [[soon, 'check the release', undefined], [hourly, 'hourly check', '0 * * * *']]);
  // The scheduler restarted on the same database: the clock due in three seconds still fires, once.
  await scheduler.stop();
  const next = new Scheduler(cfg, store, tokens, undefined);
  next.start();
  after(() => next.stop());
  await until(() => toHuman(store).some(([, body]) => body === `clock ${soon} fired: check the release`));
  assert.equal(store.clock(soon), undefined);
  assert.ok(store.clock(hourly)); // the far one is untouched
});

test('a recurring clock fires at every match and waits for the next one; a paused or disabled heartbeat holds the clocks too', async () => {
  const clockTime = fakeClock();
  const minute = 60_000;
  const { store, scheduler, tokens, cfg } = await hub({ ...led, agents: [agent('coder')], tickMs: 20 }, clockTime.now);
  const every = store.addClock({ agent: 'coder', kind: 'every', at: clockTime.now() + minute, cron: '* * * * *', reason: 'check the release' });
  const fired = () => toHuman(store).filter(([, body]) => body.includes('fired: check the release')).length;
  // Not due yet: nothing fires.
  clockTime.set(clockTime.now() + minute - 1000);
  await settle();
  assert.equal(fired(), 0);
  // Due: one turn, and the next match is stored before it, so a crash cannot fire it twice.
  clockTime.set(clockTime.now() + 1000);
  await until(() => fired() === 1);
  const dueNow = clockTime.now();
  assert.equal(store.clock(every)!.at, nextCron(parseCron('* * * * *'), dueNow)); // the next whole minute
  const idle = async (s: Scheduler) => until(() => ['idle', 'sleeping VM'].includes(s.progress().find((p) => p.name === 'coder')!.state));
  await idle(scheduler);
  // The operator's pause takes precedence (what `npm run cli -- heartbeat <agent> pause|disable` writes): a clock that falls due waits.
  store.setHeartbeatControl('coder', 'paused', clockTime.now() + 10 * minute);
  clockTime.set(dueNow + minute);
  await settle();
  assert.equal(fired(), 1);
  assert.ok(store.clock(every)!.at <= clockTime.now()); // due, and held
  // Disabled holds it too; enabled lets it go at once.
  store.setHeartbeatControl('coder', 'disabled', null);
  await settle();
  assert.equal(fired(), 1);
  store.setHeartbeatControl('coder', 'on', null);
  await until(() => fired() === 2);
  // Cancelled, it fires no more.
  const coder = await client(cfg.port, tokens.of('coder'));
  await coder.callTool({ name: 'clock', arguments: { action: 'cancel', id: every } });
  clockTime.set(clockTime.now() + 5 * minute);
  await settle();
  assert.equal(fired(), 2);
});

test('auth, per-agent tools and message limits', async () => {
  const { cfg, store, tokens } = await hub({ ...led, agents: [agent('coder'), agent('reviewer')], maxMessagesPerTask: 0, maxTurnsPerHour: 0, maxSpawned: 1 });
  await assert.rejects(client(cfg.port, 'wrong'));
  const coder = await client(cfg.port, tokens.of('coder'));
  const lead = await client(cfg.port, tokens.of('orchestrator-fake'));
  const names = async (c: Client) => (await c.listTools()).tools.map((t) => t.name);
  const refused = async (c: Client, name: string, args: Record<string, unknown>) => assert.ok((await c.callTool({ name, arguments: args })).isError, name);

  for (const t of ['create_task', 'spawn_agent', 'remove_agent', 'cancel_task']) {
    assert.ok(!(await names(coder)).includes(t));
    assert.ok((await names(lead)).includes(t));
  }
  await refused(lead, 'create_task', { title: 't', spec: 's', role: 'coder', depends_on: [99] });
  assert.equal(store.tasks().length, 0); // rolled back
  await refused(lead, 'spawn_agent', { harness: 'nope', role: 'coder' });
  await refused(lead, 'spawn_agent', { harness: 'fake', role: 'orchestrator' });
  await refused(lead, 'remove_agent', { name: 'coder' }); // from the config, not spawned
  assert.ok(!(await lead.callTool({ name: 'spawn_agent', arguments: { harness: 'fake', role: 'coder' } })).isError);
  await refused(lead, 'spawn_agent', { harness: 'fake', role: 'coder' }); // over maxSpawned

  store.createTask({ title: 'x', spec: 'x', role: 'coder', createdBy: 'human' });
  store.claim('coder', 'coder');
  await refused(coder, 'send_message', { to: 'reviewer', body: 'hi' });
  await coder.close(); await lead.close();
});

test('an idle agent can send only so many messages per hour; the human still can', async () => {
  const { cfg, store, tokens } = await hub({ ...led, agents: [agent('coder')], maxMessagesPerTask: 2 });
  const coder = await client(cfg.port, tokens.of('coder'));
  const lead = await client(cfg.port, tokens.of('orchestrator-fake'));
  const send = (c: Client, to: string, body: string) => c.callTool({ name: 'send_message', arguments: { to, body } });
  const before = store.lastMessageId();
  assert.ok(!(await send(coder, 'human', 'note 0')).isError);
  const second = await send(coder, 'human', 'note 1');
  assert.ok(second.isError);
  assert.match((second.content as { text: string }[])[0]!.text, /limit reached.*2 messages without a task in the last hour/);
  const third = await send(coder, 'orchestrator-fake', 'one too many');
  assert.ok(third.isError);
  assert.match((third.content as { text: string }[])[0]!.text, /limit reached.*2 messages without a task in the last hour/);
  assert.equal(store.lastMessageId(), before + 1); // the second and third were refused, nothing was sent
  assert.ok(!(await send(lead, 'coder', 'a reply')).isError); // each sender is counted on its own
  // The human sends through the real path (the CLI), and is never counted against the taskless cap.
  const cfgFile = join(mkdtempSync(join(tmpdir(), 'hub-human-')), 'hub.config.json');
  // The CLI takes its store path here, so its port must be closed: a default of 7777 may be a real hub on this machine,
  // and this hub's own port would deadlock (the hub runs in this process, which spawnSync blocks).
  writeFileSync(cfgFile, JSON.stringify({ db: cfg.db, port: await freePort(), agents: [agent('coder')] }));
  const cliSend = spawnSync(process.execPath, [fileURLToPath(new URL('../hub/cli.ts', import.meta.url)), 'send', 'coder', 'human can still send'],
    { env: { ...process.env, HUB_CONFIG: cfgFile }, encoding: 'utf8' });
  assert.equal(cliSend.status, 0, cliSend.stderr);
  const humanMsg = store.recentMessages().find((m) => m.sender === 'human' && m.body === 'human can still send');
  assert.ok(humanMsg, 'the human message went through the real path');
  // Delivered to the coder: read here, or already claimed by the turn the hub woke it for.
  await until(() => store.message(humanMsg.id)!.read_at !== null || !store.hasUnread('coder'));
  await coder.close(); await lead.close();
});

test('orchestrator is woken when open work goes quiet', async () => {
  const { store } = await hub({ ...led, checkInMs: 100 });
  store.createTask({ title: 'x', spec: 'x', role: 'nobody', createdBy: 'human' });
  await until(() => store.recentMessages().some((m) => m.recipient === 'orchestrator-fake' && m.body.startsWith('Check-in')));
});

test('the human is told once when the orchestrator is paused and something waits for it', async () => {
  const { store } = await hub({ ...led, maxTurnsPerHour: 1, orchestratorMaxTurnsPerHour: 1 }); // the lead has a limit of its own since #345
  const send = (body: string) => store.send({ from: 'human', to: 'orchestrator-fake', body, taskId: null });
  send('ANSWERED-GOAL');
  await until(() => toHuman(store).length === 1);
  await settle();
  assert.equal(toHuman(store).length, 1); // paused, but nothing is waiting
  send('TEXT-GOAL');
  await until(() => toHuman(store).length === 2);
  send('TEXT-GOAL');
  await settle();
  assert.equal(toHuman(store).length, 2);
  const [from, body] = toHuman(store)[1]!;
  assert.equal(from, 'hub');
  assert.match(body!, /^orchestrator-fake reached its limit of 1 turns per hour and is paused\. It resumes about \d\d:\d\d /);
});

test('heartbeat: config with and without it; interval, purpose and zone are validated, and existing configs still load', () => {
  assert.equal(parseConfig({ agents: [agent('coder')] }).agents[0]!.heartbeat, undefined);
  assert.deepEqual(heartbeat(), { intervalMinutes: 30, purpose: 'triage new issues', maxTurnsPerRun: 0 }); // 0: no run budget
  assert.deepEqual(heartbeat({ quietHours: { from: '22:00', to: '07:00' }, timezone: 'Europe/Paris' }),
    { intervalMinutes: 30, purpose: 'triage new issues', maxTurnsPerRun: 0, quietHours: { from: '22:00', to: '07:00' }, timezone: 'Europe/Paris' });
  const bad = (h: object) => assert.throws(() => parseConfig({ agents: [agent('triage', { heartbeat: h })] }));
  bad({ intervalMinutes: 0, purpose: 'x' });
  bad({ intervalMinutes: 1.5, purpose: 'x' });
  bad({ intervalMinutes: 5 });
  bad({ intervalMinutes: 5, purpose: '' });
  bad({ intervalMinutes: 5, purpose: 'x', quietHours: { from: '7:00', to: '24:00' } });
  bad({ intervalMinutes: 5, purpose: 'x', timezone: 'Mars/Olympus' });
  bad({ intervalMinutes: 5, purpose: 'x', every: 'day' }); // unknown keys are refused
  // A config written before heartbeats existed loads as it did.
  assert.deepEqual(parseConfig({ port: 1, agents: [agent('coder')] }).agents.map((a) => a.name), ['coder']);
});

test('heartbeat: the next due time is one interval from now, and outside quiet hours it waits for their end', () => {
  const h = (extra: object, now: string) => nextHeartbeat(parseConfig({ agents: [agent('triage', { heartbeat: heartbeat(extra) })] }).agents[0]!, at(now));
  assert.equal(h({}, '2025-01-10T10:00:00Z'), at('2025-01-10T10:30:00Z'));
  // Inside a daytime window: due at its end, the same day.
  assert.equal(h({ quietHours: { from: '12:00', to: '13:00' }, timezone: 'UTC' }, '2025-01-10T11:50:00Z'), at('2025-01-10T13:00:00Z'));
  // Quiet hours in the zone, not in UTC: 16:50 in New York, so 17:20 falls in a window that passes midnight.
  assert.equal(h({ quietHours: { from: '17:00', to: '09:00' }, timezone: 'America/New_York' }, '2025-01-10T21:50:00Z'), at('2025-01-11T14:00:00Z'));
  // Already past midnight inside the window: the end is later today.
  assert.equal(h({ quietHours: { from: '22:00', to: '07:00' }, timezone: 'UTC' }, '2025-01-10T23:50:00Z'), at('2025-01-11T07:00:00Z'));
  // The due time is the end of the window itself: not inside it.
  assert.equal(h({ quietHours: { from: '12:00', to: '13:00' }, timezone: 'UTC' }, '2025-01-10T12:30:00Z'), at('2025-01-10T13:00:00Z'));
  // Outside the window, also just before it starts and just after it ends.
  assert.equal(h({ quietHours: { from: '12:00', to: '13:00' }, timezone: 'UTC' }, '2025-01-10T11:20:00Z'), at('2025-01-10T11:50:00Z'));
  assert.equal(h({ quietHours: { from: '12:00', to: '13:00' }, timezone: 'UTC' }, '2025-01-10T12:40:00Z'), at('2025-01-10T13:10:00Z'));
});

test('heartbeat: status shows the next due time in the configured zone, or disabled; nothing is scheduled', () => {
  const cfg = parseConfig({ agents: [agent('coder'), agent('triage', {
    heartbeat: { intervalMinutes: 30, purpose: 'triage', quietHours: { from: '02:00', to: '06:00' }, timezone: 'Asia/Tokyo' } })] });
  const dir = mkdtempSync(join(tmpdir(), 'heartbeat-'));
  const store = new Store(join(dir, 'hub.db'));
  const progress = () => new Scheduler(cfg, store, new Tokens(cfg.agents.map((a) => a.name))).progress();
  const coder = () => progress().find((p) => p.name === 'coder')!;
  const triage = () => progress().find((p) => p.name === 'triage')!;
  assert.equal(coder().heartbeat, 'disabled');
  assert.match(triage().heartbeat, /^next heartbeat at \d\d:\d\d \(Asia\/Tokyo\)$/);
  // 10:20 in Tokyo: the due time 10:50 is outside 02:00-06:00. An hour earlier it would have waited for 06:00.
  const triageAt = (iso: string) => heartbeatStatus(cfg.agents[1]!, at(iso));
  assert.equal(triageAt('2025-01-10T01:20:00Z'), 'next heartbeat at 10:50 (Asia/Tokyo)');
  assert.equal(triageAt('2024-12-31T19:50:00Z'), 'next heartbeat at 06:00 (Asia/Tokyo)'); // 04:50 in Tokyo, on New Year's Day
  assert.equal(store.turnsLastHour('triage'), 0);
  assert.deepEqual(store.tasks(), []);
  store.close();
});

test('heartbeat: whole-day quiet hours (from equal to) pin the next due time to the end of the window the next day', () => {
  const h = (extra: object, now: string) => nextHeartbeat(parseConfig({ agents: [agent('triage', { heartbeat: heartbeat(extra) })] }).agents[0]!, at(now));
  // When from == to, the quiet window covers the whole day. The next due time is the end of that window the next day.
  // In UTC: from '00:00' to '00:00' means the entire day is quiet, so due is 00:00 the next day.
  assert.equal(h({ quietHours: { from: '00:00', to: '00:00' }, timezone: 'UTC' }, '2025-01-10T10:00:00Z'), at('2025-01-11T00:00:00Z'));
  // In a non-UTC zone: 10:00 UTC is 11:00 in Europe/Paris (winter). from '00:00' to '00:00' means whole day quiet.
  // Due is 10:30 UTC = 11:30 Paris, which is inside the whole-day window, so it waits until 00:00 Paris = 23:00 UTC.
  assert.equal(h({ quietHours: { from: '00:00', to: '00:00' }, timezone: 'Europe/Paris' }, '2025-01-10T10:00:00Z'), at('2025-01-10T23:00:00Z'));
});

test('heartbeat: quiet hours across a DST jump move the due time to the first valid local time', () => {
  const h = (extra: object, now: string) => nextHeartbeat(parseConfig({ agents: [agent('triage', { heartbeat: heartbeat(extra) })] }).agents[0]!, at(now));
  // Spring forward in Europe/Paris: 2025-03-30 02:00 -> 03:00 (clocks jump from 01:59 to 03:00).
  // Quiet hours 00:30-02:30, now 2025-03-29T23:00Z (00:00 local before DST), interval 30 min.
  // Due 23:30Z = 00:30 local (before DST), inside the quiet window.
  // c = due + ((02:30 - 00:30 + 1440) % 1440) * 60000 = 23:30Z + 120 min = 01:30Z = 02:30 local.
  // But 02:30 local on jump day is skipped (01:59 -> 03:00), so mins(c) is not 02:30.
  // DST gap: step forward from due (23:30Z) until outside the window.
  // 23:31, 23:32, ..., 00:59, then 01:00 (after jump = 03:00 local).
  // At 03:00 local, inside(03:00) is false (03:00 >= 02:30), so we return 01:00Z.
  assert.equal(h({ quietHours: { from: '00:30', to: '02:30' }, timezone: 'Europe/Paris' }, '2025-03-29T23:00:00Z'), at('2025-03-30T01:00:00Z'));
  // Quiet hours 01:00-04:00: now 2025-03-30T00:40Z (01:40 local before DST), interval 30 min.
  // Due 01:10Z = 02:10 local (before DST), inside quiet hours.
  // c = due + ((04:00 - 02:10 + 1440) % 1440) * 60000 = 01:10Z + 110 min = 03:00Z = 05:00 local.
  // But 04:00 local on jump day is 02:00Z, not 03:00Z. The arithmetic gives 05:00 local.
  // So mins(c) is not 04:00. DST gap: step forward from due (01:10Z) until outside the window.
  // 01:11, 01:12, ..., 01:59, then 02:00 (after jump = 04:00 local).
  // At 04:00 local, inside(04:00) is false (04:00 >= 04:00), so we return 02:00Z.
  assert.equal(h({ quietHours: { from: '01:00', to: '04:00' }, timezone: 'Europe/Paris' }, '2025-03-30T00:40:00Z'), at('2025-03-30T02:00:00Z'));
});

test('heartbeat: a window end inside a DST repeated hour (fall back) keeps the earlier local time', () => {
  const h = (extra: object, now: string) => nextHeartbeat(parseConfig({ agents: [agent('triage', { heartbeat: heartbeat(extra) })] }).agents[0]!, at(now));
  // Fall back in Europe/Paris: 2025-10-26 02:00 -> 01:00 (clocks repeat 02:00-02:59, not 01:00-01:59).
  // Quiet hours 01:00-02:30, now 2025-10-25T23:20Z (01:20 CEST), interval 30 min.
  // Due 23:50Z = 01:50 CEST (before fall back), inside quiet hours.
  // End of window is 02:30 local, which is in the repeated hour (02:00-02:59 occurs twice).
  // The code keeps the earlier local time (first occurrence, before fall back = CEST).
  // 02:30 CEST on 2025-10-26 = 00:30Z on 2025-10-26.
  assert.equal(h({ quietHours: { from: '01:00', to: '02:30' }, timezone: 'Europe/Paris' }, '2025-10-25T23:20:00Z'), at('2025-10-26T00:30:00Z'));
});

test('an ACP worker takes part unchanged beside a durable one', async () => {
  const d = durableDir();
  const { store } = await hub({ agents: [agent('coder', { command: durable, durable: true, env: d.env }), agent('reviewer')] });
  const a = store.createTask({ title: 'tell', spec: 'DURABLE-TELL: its tool step writes to the reviewer', role: 'coder', createdBy: 'human' });
  await until(() => store.task(a)!.status === 'done' && store.recentMessages().some((m) => m.sender === 'reviewer' && m.body === 'ACP reviewer saw step B done'));
  assert.equal(store.task(a)!.summary, 'ran ABC');
  assert.deepEqual(store.recentMessages().map((m) => [m.sender, m.recipient]), [['coder', 'reviewer'], ['reviewer', 'human']]);
});

test('heartbeat turn: one that sends nothing is a silent no-op, and an agent without heartbeat config never gets one', async () => {
  const { store, due, settled, turns, scheduler } = await heartbeatHub({}, ['triage', 'coder']);
  await settled();
  assert.equal(turns(), 0); // not due yet: nothing runs
  due();
  await until(() => turns() === 1);
  await settled();
  assert.deepEqual(toHuman(store), []);
  assert.deepEqual(toLead(store), []);
  assert.deepEqual(store.tasks(), []);
  assert.equal(scheduler.progress().find((p) => p.name === 'triage')!.last_error, null);
  assert.equal(store.turnsLastHour('coder'), 0);
  assert.equal(turns(), 1); // the missed tick was coalesced, not repeated
});

test('heartbeat turn: one that finds something says so through its own tools', async () => {
  const { store, due, settled } = await heartbeatHub({ purpose: 'SAY if there is work' });
  due();
  await until(() => toHuman(store).length === 1);
  await settled();
  assert.deepEqual(toHuman(store), [['triage', 'heartbeat: found work']]);
});

test('heartbeat turn: one that falls due while the agent is busy is rescheduled, not queued', async () => {
  const { store, scheduler, due, settled, turns, worker } = await heartbeatHub();
  const a = store.createTask({ title: 'hang', spec: 'MUTTER HANG', role: 'triage', createdBy: 'human' });
  await until(() => store.task(a)!.prepared === 1 && turns() === 1);
  due();
  await settled();
  assert.equal(turns(), 1); // one turn at a time
  assert.ok(worker().heartbeatDue! > Date.now());
  await scheduler.cancel(a, 'hung');
  await settled();
  assert.equal(turns(), 1); // the rescheduled one is not due yet
});

test('status shows a hung agent as suspect while its time keeps counting; a slow tool call and a waiting task are not', async () => {
  // The watchdog (#576) would pause the hung member before it can be shown as suspect; off here.
  const { store, scheduler, cfg } = await hub({ stallMs: 400, tickMs: 20, coordination: { routing: 'push' }, watchdog: { enabled: false } });
  const coder = () => scheduler.progress().find((p) => p.name === 'coder')!;
  assert.equal(coder().state, 'sleeping VM'); // no turn yet in this run: no VM was started for it
  const hung = store.createTask({ title: 'hang', spec: 'HANG', role: 'coder', createdBy: 'human' });
  await until(() => coder().state === 'active');
  assert.equal(coder().task, hung);
  await until(() => coder().state === 'suspect'); // not one word since its prompt arrived
  const first = store.taskMetrics()[0]!.active_ms!;
  await settle();
  assert.equal(coder().state, 'suspect');
  assert.ok(coder().quiet_ms! >= 400);
  assert.ok(store.taskMetrics()[0]!.active_ms! > first); // elapsed time keeps counting
  assert.equal(store.task(hung)!.status, 'running'); // suspect is shown, never acted on
  await scheduler.cancel(hung, 'done watching');
  await until(() => coder().state === 'sleeping VM'); // its VM was stopped with the cancelled turn

  const quiet = store.createTask({ title: 'slow', spec: 'QUIETTOOL', role: 'coder', createdBy: 'human' });
  const seen: string[] = [];
  await until(() => coder().task === quiet);
  while (store.task(quiet)!.status !== 'done') { seen.push(coder().state); await settle(); }
  assert.ok(seen.includes('active'));
  assert.ok(seen.every((s) => s !== 'suspect'), seen.join(',')); // one slow tool call: quiet, but at work
  assert.equal(store.task(quiet)!.summary, 'slow but fine');

  // A task waiting for a reply, with its agent otherwise idle, is waiting; an agent over its hourly limit is paused.
  const asker = store.createTask({ title: 'ask', spec: 'ASKHUMAN', role: 'coder', createdBy: 'human' }); // the human never answers, so it waits
  await until(() => coder().state === 'waiting'); // set when its question is stored and its turn has ended
  assert.notEqual(coder().state, 'suspect');
  await settle();
  assert.equal(coder().state, 'waiting');
  assert.equal(coder().quiet_ms, null); // only a turn can be quiet
  await scheduler.cancel(asker, 'no answer');
  void cfg;
});

test('an agent over its hourly limit is paused, not suspect', async () => {
  const { store, scheduler } = await hub({ stallMs: 400, tickMs: 20, orchestratorMaxTurnsPerHour: 1, ...led, agents: [] }); // the lead has its own budget (#339)
  store.send({ from: 'human', to: 'orchestrator-fake', body: 'TEXT-GOAL', taskId: null });
  const lead = () => scheduler.progress().find((p) => p.name === 'orchestrator-fake')!;
  store.send({ from: 'human', to: 'orchestrator-fake', body: 'and now?', taskId: null });
  await until(() => lead().state === 'paused (hourly limit)');
  await settle();
  assert.equal(lead().state, 'paused (hourly limit)'); // still paused, not suspect

});

test('a heartbeat is due at a stored time: a restart across several intervals fires it once', async () => {
  const clock = fakeClock();
  const interval = 1000;
  const h = await hub({ ...led, checkInMs: interval, agents: [...led.agents, agent('coder')] }, clock.now);
  h.store.createTask({ title: 'open', spec: 'x', role: 'nobody', createdBy: 'human' }); // a heartbeat has something to say
  await settled(h.store, h.scheduler); // the notice that it cannot start is read before the clock moves
  assert.equal(h.store.heartbeatDue('orchestrator-fake'), clock.now() + interval);
  clock.set(clock.now() + interval - 1);
  await settle();
  assert.equal(checkIns(h.store), 0);
  clock.set(clock.now() + 1);
  await until(() => checkIns(h.store) === 1);
  assert.equal(h.store.heartbeatDue('orchestrator-fake'), clock.now() + interval);

  // Down for five intervals: one heartbeat at the next start, then one per interval again.
  await h.scheduler.stop();
  const next = new Scheduler(h.cfg, h.store, h.tokens, undefined, clock.now);
  next.start();
  after(() => next.stop());
  clock.set(clock.now() + 5 * interval);
  await advanceToCheckIn(clock, h.store, next, 2); // one for the intervals missed while it was down, not five
  clock.set(clock.now() + interval - 1);
  await settle();
  assert.equal(checkIns(h.store), 2);
  clock.set(clock.now() + 1);
  await until(() => checkIns(h.store) === 3);
  assert.equal(h.store.turnsLastHour('coder'), 0); // only the orchestrator has heartbeat turns
});

test('a clock that jumps forward fires one heartbeat, and one that jumps back does not postpone it', async () => {
  const clock = fakeClock();
  const interval = 1000;
  const { cfg, store, tokens, scheduler } = await hub({ ...led, checkInMs: interval }, clock.now);
  store.createTask({ title: 'open', spec: 'x', role: 'nobody', createdBy: 'human' });
  await settled(store, scheduler); // the notice that it cannot start is read before the clock moves
  clock.set(clock.now() + 10 * interval); // forward: the intervals in between are not five turns
  await advanceToCheckIn(clock, store, scheduler, 1);
  assert.equal(store.heartbeatDue('orchestrator-fake'), clock.now() + interval);

  await scheduler.stop();
  clock.set(clock.now() - 3 * interval); // back: the stored time is now four intervals ahead
  const again = new Scheduler(cfg, store, tokens, undefined, clock.now);
  again.start();
  after(() => again.stop());
  await settled(store, again);
  assert.equal(store.heartbeatDue('orchestrator-fake'), clock.now() + interval); // brought near
  clock.set(clock.now() + interval);
  await advanceToCheckIn(clock, store, scheduler, 2);
});

test('a hub restart resumes a task session from the persisted cursor and does not lose the task', async () => {
  // Issue #165: after a hub restart the agent reopens its saved session, so the task it was mid-way
  // through carries on instead of starting over; the session cursor survives the restart.
  const dir = mkdtempSync(join(tmpdir(), 'resume-'));
  const file = join(dir, 'hub.config.json');
  writeFileSync(file, JSON.stringify({ port: ports.take(), db: 'hub.db', tickMs: 20, retryBaseMs: 0, maxAttempts: 5, agents: [agent('coder')] }));
  const peek = <T>(fn: (s: Store) => T): T => { const s = new Store(join(dir, 'hub.db')); try { return fn(s); } finally { s.close(); } };

  // A task that asks a question and stays open: the first turn asks, the task waits, the session is saved.
  const a = peek((s) => s.createTask({ title: 'resume me', spec: 'ASK-HUMAN', role: 'coder', createdBy: 'human' }));
  let run = hubProcess(dir, process.env.PATH!);
  await until(() => peek((s) => s.task(a)!.status === 'waiting'));
  const firstSession = peek((s) => s.sessionOf('coder'));
  assert.ok(firstSession, 'a session was persisted after the first turn');
  assert.equal(peek((s) => s.task(a)!.prepared), 1);
  await run.signal('SIGINT');

  // The hub restarts. It reads the saved cursor and reopens the same session; the task is not lost.
  run = hubProcess(dir, process.env.PATH!);
  await until(() => peek((s) => s.sessionOf('coder')) === firstSession);
  assert.equal(peek((s) => s.task(a)!.status), 'waiting'); // the task carried on, still waiting for the answer
  assert.equal(peek((s) => s.task(a)!.prepared), 1);
  await run.signal('SIGINT');
  assert.equal(run.stderr(), '');
});

test('heartbeat control: a paused or disabled agent never gets a scheduled turn; it resumes on its own', async () => {
  const { store, cli, call, due, turns, settled, close } = await ctlHub();
  // The CLI pauses: the state is kept in the database, and no scheduled turn fires while it lasts.
  assert.match(cli('heartbeat', 'triage', 'pause', '30').stdout, /heartbeat paused for 30 min/);
  due();
  await settled();
  assert.equal(turns(), 0);
  assert.equal(store.heartbeatControl('triage')!.state, 'paused');
  // The human's MCP client disables: still no scheduled turn.
  assert.match(await call('heartbeat', { agent: 'triage', action: 'disable' }), /heartbeat disabled/);
  due();
  await settled();
  assert.equal(turns(), 0);
  // Enabling through the MCP client brings the scheduled turn back.
  assert.match(await call('heartbeat', { agent: 'triage', action: 'enable' }), /heartbeat on/);
  due();
  await until(() => turns() === 1);
  await settled();
  // Unknown agents and a pause without minutes are refused.
  assert.equal(cli('heartbeat', 'nope', 'pause', '5').status, 1);
  assert.match(await call('heartbeat', { agent: 'nope', action: 'wake' }), /Unknown agent/);
  assert.match(await call('heartbeat', { agent: 'triage', action: 'pause' }), /needs minutes/);
  await close();
});

test('heartbeat control: a pause that has passed is over', async () => {
  const { store, due, turns } = await ctlHub();
  store.setHeartbeatControl('triage', 'paused', Date.now() - 1);
  due();
  await until(() => turns() === 1);
  assert.equal(store.heartbeatControl('triage')!.state, 'on'); // the hub cleared the expired pause
});

test('heartbeat control: status shows on, paused until and disabled, with the next due time', async () => {
  const { store, scheduler, cli, call, close } = await ctlHub();
  const line = () => scheduler.progress().find((p) => p.name === 'triage')!.heartbeat;
  assert.match(line(), /^next heartbeat at \d\d:\d\d$/); // on: the next due time, no zone configured
  store.setHeartbeatControl('triage', 'paused', Date.now() + 30 * 60_000);
  assert.match(line(), /^heartbeat paused until \d\d:\d\d$/);
  store.setHeartbeatControl('triage', 'disabled', null);
  assert.equal(line(), 'heartbeat disabled');
  assert.match(await call('status'), /"heartbeat": "heartbeat disabled"/); // the human's MCP client agrees
  assert.match(cli('status').stdout, /heartbeat disabled/); // and the CLI
  await close();
});

test('the orchestrator has a higher hourly turn budget than other agents, and both are enforced', async () => {
  const cfg = parseConfig({ agents: [agent('coder')] });
  assert.equal(cfg.maxTurnsPerHour, 30);
  assert.equal(cfg.orchestratorMaxTurnsPerHour, 120);
  assert.equal(cfg.maxErrorRetries, 3);
  const { store, scheduler } = await hub({ ...led, agents: [agent('coder')] });
  const state = (name: string) => scheduler.progress().find((p) => p.name === name)!.state;
  for (let i = 0; i < 31; i++) { store.recordTurn('coder'); store.recordTurn('orchestrator-fake'); }
  assert.equal(state('coder'), 'paused (hourly limit)');
  assert.notEqual(state('orchestrator-fake'), 'paused (hourly limit)'); // 31 of 120
  for (let i = 0; i < 89; i++) store.recordTurn('orchestrator-fake');
  assert.equal(state('orchestrator-fake'), 'paused (hourly limit)'); // 120 of 120
});

test('the same error in a row on a taskless turn is a retry, not work: three retries with backoff, then a pause and one notice with the resume command', async () => {
  const { store, scheduler } = await hub({ agents: [agent('coder')], tickMs: 20 });
  // A mail turn that crashes puts its mail back, so the next turn tries again: a loop on one failing step.
  store.send({ from: 'human', to: 'coder', body: 'CRASH', taskId: null });
  const notices = () => store.recentMessages(100).filter((m) => m.recipient === 'human' && m.sender === 'hub');
  await until(() => store.isPaused('coder'));
  await settle(); // nothing more happens: the agent is paused, not looping
  assert.equal(store.turnsLastHour('coder'), 4); // the first failure and three retries, however many would follow
  assert.equal(store.countedTurnsLastHour('coder'), 1); // only the first was work: the repeats are not counted
  assert.equal(scheduler.progress().find((p) => p.name === 'coder')!.state, 'paused'); // not the hourly limit: the hour is not lost
  assert.equal(notices().length, 1);
  assert.match(notices()[0]!.body, /^coder failed 4 turns in a row with the same error and is paused: .+\nFix the cause, then: npm run cli -- resume coder$/);
  // Resumed by the human: one more turn goes wrong and it is paused again, with one more notice only.
  scheduler.resume('coder');
  await until(() => notices().length === 2);
  await settle();
  assert.equal(store.isPaused('coder'), true);
  assert.equal(store.turnsLastHour('coder'), 5);
  assert.equal(store.countedTurnsLastHour('coder'), 1);
});

test('a task that keeps failing is still bounded by its own attempts, not by the error budget', async () => {
  const { store } = await hub({ agents: [agent('coder')] });
  const a = store.createTask({ title: 'x', spec: 'CRASH', role: 'coder', createdBy: 'human' });
  await until(() => store.task(a)!.status === 'failed');
  assert.equal(store.task(a)!.summary, 'Ended without finishing too many times.');
  assert.equal(store.isPaused('coder'), false);
  assert.equal(store.turnsLastHour('coder'), 2); // both counted: a task turn is work under its attempts
});

finishFile();
