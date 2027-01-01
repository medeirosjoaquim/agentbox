// Moved from test/hub.test.ts (#369): the fleet area (agents, VMs, the human's commands), on the shared harness of test/hub-helpers.ts.
import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import { execFileSync, execSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { agentFromHarness, parseConfig, budgetLimits, profileHash } from '../hub/config.ts';
import { nextCron, parseAt, parseCron, parseDuration } from '../hub/cron.ts';
import { heartbeatStatus, nextHeartbeat, providerFault, Scheduler } from '../hub/scheduler.ts';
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
import {
  CLI, MCP, MSB, PROCESS_WAIT_MS, SETTLE_MS, WAIT_MS, advance, after, agent, assertInterrupted, cliWith, client, clock, collecting, exitsSoon, failedTask, fake, fakeMsb, filedHub, finishFile, freePort, gitHub, gitProject, hub, hubProcess, humanClient, led, ownTmp, pause, ports, resting, scratch, settle, solo, stateOf, test, ticks, toHuman, toLead, until, untilHub, withPath,
} from './hub-helpers.ts';
import { quotaMarker } from './quota-marker.ts';

/** The ports of hubs this file starts as their own process: above the counter's start, so parallel area files never share one. */
ports.next += 1000;


test('VMs get a deny-by-default network and only references to secrets', () => {
  const secrets = (store: string) => ({ OPENAI_API_KEY: { store, hosts: ['api.openai.com'] } });
  const cfg = parseConfig({ agents: ['a', 'b'].map((n) => ({ name: n, kind: 'codex', role: 'coder', runner: 'msb', secrets: secrets(`openai-${n}`) })) });
  const [a, b] = cfg.agents;
  const args = createArgs(a!, cfg, '/tmp/s.yaml');
  assert.equal(args[args.indexOf('--net-default-egress') + 1], 'deny');
  assert.equal(args[args.indexOf('--net-rule') + 1], 'allow@dns,allow@host:tcp:7777,allow@api.openai.com:tcp:443');
  assert.equal(args[args.indexOf('--secret-conf') + 1], '/tmp/s.yaml');
  assert.deepEqual(JSON.parse(secretConf(a!)), { OPENAI_API_KEY: { value: { store: 'agentbox/openai-a' }, allow: ['api.openai.com'] } });
  assert.match(secretConf(b!), /openai-b/); // same variable, separate key
});

test('hub tokens stay out of the command line', () => {
  const cfg = parseConfig({ agents: [{ name: 'c', kind: 'pi', role: 'coder', runner: 'msb' }] });
  const spec = launchSpec(cfg.agents[0]!, 7777, 'tok');
  assert.ok(!spec.argv.join(' ').includes('tok'));
  assert.equal(spec.stdin, 'tok\n');
});

test('msb exec streams, so ACP and git get replies while the pipe is open', () => {
  const [a] = parseConfig({ agents: [{ name: 'c', kind: 'pi', role: 'coder', runner: 'msb' }] }).agents;
  // Without --stream, msb 0.8.7 returns output only when the command exits, and both protocols hang.
  for (const argv of [launchSpec(a!, 7777, 'tok').argv, execPrefix(a!)]) {
    assert.ok(argv.slice(0, argv.indexOf('--')).includes('--stream'), argv.join(' ')); // after `--` msb would ignore it
  }
});

test('orchestrator spawns agents, assigns work, gets a review, cleans up and reports', async () => {
  const { cfg, store } = await hub(led);
  store.send({ from: 'human', to: 'orchestrator-fake', body: 'LOGIN GOAL', taskId: null });
  await until(() => store.recentMessages().some((m) => m.recipient === 'human' && m.body === 'all 2 done'));
  assert.deepEqual(store.tasks().map((t) => [t.owner, t.status]), [['coder-1', 'done'], ['reviewer-1', 'done']]);
  assert.deepEqual(cfg.agents.map((a) => a.name), ['orchestrator-fake', 'reviewer-1']);

  const restarted = parseConfig({ db: cfg.db, ...led });
  restoreSpawned(restarted, store);
  assert.deepEqual(restarted.agents.map((a) => a.name), ['orchestrator-fake', 'reviewer-1']);
  // coder-1 is gone, but what it ran on is still known. The orchestrator's turns belong to no task.
  assert.deepEqual(store.taskMetrics().map((m) => [m.harness, m.turns, m.outcome]), [['fake', 1, 'done'], ['fake', 1, 'done']]);
  assert.equal(store.addSpawned('fake', 'coder', []), 'coder-2'); // names are not reused
});

test('status shows each spawned agent its harness name, and null for agents from the config', async () => {
  const { scheduler, fleet } = await hub({
    harnesses: { fake: { kind: 'custom', command: fake, runner: 'local', cwd: scratch() } },
  });
  const name = fleet.spawn('fake', 'reviewer');
  await until(() => scheduler.progress().some((p) => p.name === name));
  const byName = new Map(scheduler.progress().map((p) => [p.name, p]));
  assert.equal(byName.get(name)!.harness, 'fake');
  assert.equal(byName.get(name)!.kind, 'custom');
  assert.equal(byName.get('coder')!.harness, null);
});

test('cancelling interrupts a hung agent, which then takes new work', async () => {
  const { store, scheduler } = await hub();
  const a = store.createTask({ title: 'x', spec: 'HANG', role: 'coder', createdBy: 'human' });
  await until(() => store.task(a)!.prepared === 1);
  // Saved while the turn runs, so a hub crash does not lose it.
  await until(() => store.taskMetrics()[0]!.active_ms! >= 100);
  scheduler.cancel(a, 'too slow');
  const b = store.createTask({ title: 'y', spec: 'LEAD-', role: 'coder', createdBy: 'human' });
  await until(() => store.task(b)!.status === 'done');
  assert.equal(store.task(a)!.summary, 'Cancelled: too slow');
  const [cancelled, done] = store.taskMetrics();
  assert.deepEqual([cancelled!.harness, cancelled!.turns, cancelled!.outcome, done!.outcome], ['custom', 1, 'cancelled', 'done']);
});

test('a cancel is logged as a cancel, not as an agent error', async (t) => {
  const log = t.mock.method(console, 'log', () => {});
  const { store, scheduler } = await hub({ coordination: { routing: 'push' } });
  const a = store.createTask({ title: 'x', spec: 'HANG', role: 'coder', createdBy: 'human' });
  await until(() => store.task(a)!.prepared === 1);
  await until(() => store.taskMetrics()[0]!.active_ms! >= 100); // the prompt is in flight
  scheduler.cancel(a, 'stop');
  const coder = () => scheduler.progress().find((p) => p.name === 'coder')!;
  await until(() => !['active', 'suspect'].includes(coder().state));
  assert.deepEqual(log.mock.calls.map((c) => c.arguments[0]), [`[coder] task ${a} cancelled`]);
  assert.equal(coder().last_error, null);
});

test('a turn is logged on one line, cut between words, without control characters', async (t) => {
  const log = t.mock.method(console, 'log', () => {});
  const { store } = await hub({ coordination: { routing: 'push' } });
  store.createTask({ title: 'x', spec: 'CHATTY', role: 'coder', createdBy: 'human' });
  const ended = () => log.mock.calls.map((c) => String(c.arguments[0])).find((l) => l.includes('turn ended'));
  await until(() => !!ended());
  const line = ended()!;
  assert.match(line, /^\[coder\] turn ended \(end_turn\) …word /);
  assert.ok(line.endsWith('word resuming. | Only [31mone harness.'), line);
  assert.doesNotMatch(line, /\p{C}/u);
});

test('metrics name the agents, so two setups of the same harness can be told apart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agents-'));
  const file = join(dir, 'c.json');
  writeFileSync(file, JSON.stringify({ db: 'hub.db', agents: [agent('coder-a'), agent('coder-b')] }));
  const store = new Store(join(dir, 'hub.db'));
  const id = store.createTask({ title: 'x', spec: 'x', role: 'coder', createdBy: 'human' });
  store.touchTaskTurn(store.startTaskTurn(id, 'coder-a', 'claude'));
  store.touchTaskTurn(store.startTaskTurn(id, 'coder-b', 'claude'));
  store.touchTaskTurn(store.startTaskTurn(id, 'coder-a', 'claude'));
  const [m] = store.taskMetrics();
  assert.equal(m!.harness, 'claude');
  assert.deepEqual(m!.agents!.split(',').sort(), ['coder-a', 'coder-b']);
  store.close();
  const out = execFileSync(process.execPath, [fileURLToPath(new URL('../hub/cli.ts', import.meta.url)), 'status'],
    { env: { ...process.env, HUB_CONFIG: file }, encoding: 'utf8' });
  assert.ok(out.includes('coder-a,coder-b') || out.includes('coder-b,coder-a'), out);
});

test('a leftover spawned row does not change the harness of a config agent with the same name', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stale-'));
  const db = join(dir, 'hub.db');
  const old = new Store(db);
  const name = old.addSpawned('claude', 'coder', []); // coder-1, from an earlier run
  old.close();
  const { store, cfg } = await hub({ db, agents: [agent(name)] });
  restoreSpawned(cfg, store); // what the hub does at startup
  assert.equal(store.spawned().length, 1); // kept: reading the config never deletes anything
  const a = store.createTask({ title: 'x', spec: 'LEAD-', role: name, createdBy: 'human' });
  await until(() => store.task(a)!.status === 'done');
  assert.deepEqual(store.taskMetrics().map((m) => [m.harness, m.agents]), [['custom', name]]);
});

// Like the real msb (0.8.7, installed with npm): killing `exec` leaves the command running, and only `stop` ends it.

test('a killed agent leaves nothing running: the hub stops its VM, then starts it again', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orphan-'));
  writeFileSync(join(dir, 'msb'), `#!/bin/bash
cmd=$1; echo "$cmd" >> "${dir}/calls"
case $cmd in
  stop) xargs -r kill < "${dir}/pids" 2>/dev/null; : > "${dir}/pids";;
  exec) while [ "$1" != -- ]; do [ "$1" = -w ] && cd "$2"; shift; done; shift
        "$@" <&0 & echo $! >> "${dir}/pids"; wait;;
esac
`);
  chmodSync(join(dir, 'msb'), 0o755);
  const calls = () => readFileSync(join(dir, 'calls'), 'utf8').split('\n').filter((c) => c === 'start' || c === 'stop');
  const running = () => readFileSync(join(dir, 'pids'), 'utf8').split('\n').filter(Boolean);
  const path = process.env.PATH;
  process.env.PATH = `${dir}:${path}`;
  try {
    const { store, scheduler, cfg } = await hub({ agents: [agent('coder', { runner: 'msb' })] });
    const task = (spec: string) => store.createTask({ title: spec, spec, role: 'coder', createdBy: 'human' });

    const a = task('HANG');
    await until(() => store.task(a)!.prepared === 1);
    scheduler.cancel(a, 'stop');
    await until(() => calls().includes('stop') && running().length === 0);
    const b = task('LEAD-NEXT');
    await until(() => store.task(b)!.status === 'done'); // the worker is free again
    assert.deepEqual(calls(), ['start', 'stop', 'start']);

    cfg.turnTimeoutMs = 300;
    const c = task('HANG');
    await until(() => store.task(c)!.status === 'failed'); // every attempt times out
    await until(() => scheduler.progress()[0]!.state === 'sleeping VM' && running().length === 0);
    assert.equal(calls().filter((x) => x === 'stop').length, 3); // the cancel, then one per attempt

    cfg.turnTimeoutMs = 60_000;
    const d = task('HANG');
    await until(() => store.task(d)!.prepared === 1);
    await scheduler.stop(); // hub shutdown
    assert.deepEqual(running(), []);
    assert.equal(store.task(d)!.status, 'running'); // not counted against the task
  } finally {
    process.env.PATH = path;
  }
});

// A stand-in msb that remembers its VMs and runs `exec` on the host, so a fake VM carries a real turn.
// Each VM is a folder with its labels; `up` marks a running one.

for (const signal of ['SIGINT', 'SIGKILL'] as const) {
  test(`${signal} while a VM is being created: it is never reused half-made`, async () => {
    const msb = fakeMsb();
    writeFileSync(join(msb.dir, 'hub.config.json'), JSON.stringify({ port: ports.take(), agents: [agent('coder', { runner: 'msb' })] }));
    writeFileSync(join(msb.dir, 'hang'), '');
    const { env, left } = ownTmp(msb.dir);
    const first = hubProcess(msb.dir, msb.PATH, env);
    await untilHub(() => msb.has('vms/coder/up'), first);
    await first.signal(signal);
    assert.equal(left().length, signal === 'SIGKILL' ? 1 : 0);
    // Ctrl-C cleans up at once. A killed hub cannot, so the next start does.
    assert.equal(msb.has('vms/coder'), signal === 'SIGKILL');
    unlinkSync(join(msb.dir, 'hang'));
    const second = hubProcess(msb.dir, msb.PATH, env);
    const store = new Store(join(msb.dir, 'hub.db'));
    await untilHub(() => msb.has('vms/coder') && !store.creation('coder'), second);
    await untilHub(() => left().length === 0, second);
    assert.deepEqual(msb.removed(), ['coder']);
    await second.signal('SIGINT');
    assert.equal(msb.has('vms/coder/up'), false);
  });
}

// The fake VM runner carries a real fake-agent turn through `msb exec`, so a restart mid-turn is exercised
// on the VM path, not only with `runner: "local"`.

for (const signal of ['SIGINT', 'SIGKILL'] as const) {
  test(`${signal} with a task mid-flight on a VM: the next hub recovers the task on the same VM`, async () => {
    const msb = fakeMsb();
    writeFileSync(join(msb.dir, 'hub.config.json'), JSON.stringify({ port: ports.take(), tickMs: 20, retryBaseMs: 0, maxAttempts: 2, agents: [agent('coder', { runner: 'msb', cwd: msb.dir })] }));
    const store = new Store(join(msb.dir, 'hub.db'));
    const first = hubProcess(msb.dir, msb.PATH);
    const a = store.createTask({ title: 'x', spec: 'HANG-THEN', role: 'coder', createdBy: 'human' });
    await untilHub(() => store.task(a)!.prepared === 1 && store.turnsLastHour('coder') === 1, first);
    await first.signal(signal);
    const second = hubProcess(msb.dir, msb.PATH);
    await untilHub(() => store.task(a)!.status === 'done', second);
    assert.equal(store.task(a)!.summary, 'slow but fine');
    assert.equal(store.task(a)!.attempts, signal === 'SIGKILL' ? 1 : 0); // a killed turn counts, a shutdown does not
    assert.deepEqual(msb.removed(), []); // the finished VM was reused, not replaced
    await second.signal('SIGINT');
    assert.equal(msb.has('vms/coder/up'), false);
  });
}

test('a task waiting on a half-made VM is dispatched only after the VM is replaced', async () => {
  const msb = fakeMsb();
  writeFileSync(join(msb.dir, 'hub.config.json'), JSON.stringify({ port: ports.take(), tickMs: 20, retryBaseMs: 0, maxAttempts: 2, agents: [agent('coder', { runner: 'msb', cwd: msb.dir })] }));
  writeFileSync(join(msb.dir, 'hang'), '');
  const store = new Store(join(msb.dir, 'hub.db'));
  const first = hubProcess(msb.dir, msb.PATH);
  const a = store.createTask({ title: 'x', spec: 'LEAD-', role: 'coder', createdBy: 'human' });
  await until(() => msb.has('vms/coder/up')); // the task is waiting while its VM's creation hangs
  await first.signal('SIGKILL'); // the killed hub cannot clean up: the half-made VM stays behind
  assert.equal(msb.has('vms/coder'), true);
  unlinkSync(join(msb.dir, 'hang'));
  const second = hubProcess(msb.dir, msb.PATH);
  await until(() => store.task(a)!.status === 'done');
  assert.deepEqual(msb.removed(), ['coder']); // replaced before the dispatch, never reused half-made
  assert.ok(!store.creation('coder')); // the interrupted creation left no record behind
  assert.equal(store.task(a)!.attempts, 0); // a restart during creation spends no attempt
  assert.equal(store.task(a)!.summary, 'ok');
  await second.signal('SIGINT');
});

test('only the unfinished VM itself is replaced, never another of the same name', async () => {
  const msb = fakeMsb();
  const cfg = parseConfig({ agents: [agent('coder', { runner: 'msb' })] });
  const store = new Store(join(msb.dir, 'hub.db'));
  const path = process.env.PATH;
  process.env.PATH = msb.PATH;
  try {
    store.startCreation('coder', 'interrupted');
    mkdirSync(join(msb.dir, 'vms', 'coder'), { recursive: true }); // made later, by hand or by another config
    writeFileSync(join(msb.dir, 'vms', 'coder', 'labels'), 'app=agentbox\nagentbox.creation=other\n');
    assert.equal(await ensureVm(cfg.agents[0]!, cfg, store), false);
    assert.deepEqual(msb.removed(), []);

    writeFileSync(join(msb.dir, 'broken'), '');
    await assert.rejects(startVm(cfg.agents[0]!), /error: incomplete creation\nTo replace it.*npm run cli -- rm coder$/);
  } finally { process.env.PATH = path; }
});

test('shutdown stops a running VM that had no turn', async () => {
  const msb = fakeMsb();
  const path = process.env.PATH;
  process.env.PATH = msb.PATH;
  try {
    const { scheduler, store, cfg } = await hub({ agents: [agent('coder', { runner: 'msb' })] });
    await ensureVm(cfg.agents[0]!, cfg, store);
    assert.ok(msb.has('vms/coder/up'));
    await scheduler.stop();
    assert.equal(msb.has('vms/coder/up'), false);
  } finally { process.env.PATH = path; }
});

test('restarts do not use up attempts, but a task that keeps failing still gives up', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'restart-'));
  writeFileSync(join(dir, 'hub.config.json'), JSON.stringify({ port: ports.take(), tickMs: 20, retryBaseMs: 0, maxAttempts: 2, agents: [agent('coder')] }));
  const store = new Store(join(dir, 'hub.db'));
  const a = store.createTask({ title: 'x', spec: 'HANG', role: 'coder', createdBy: 'human' });
  // Six hub processes start one after another; under load each takes a while to come up and take its turn, so every
  // wait is on the hub's own budget (120 s) and names its stderr when it runs out (#409).
  for (let turns = 1; turns <= 3; turns++) {
    const run = hubProcess(dir, process.env.PATH!);
    await untilHub(() => store.task(a)!.prepared === 1 && store.turnsLastHour('coder') === turns, run);
    await run.signal('SIGINT');
  }
  assert.equal(store.task(a)!.attempts, 0);
  assert.equal(store.task(a)!.status, 'running');
  // A hub that dies instead counts, so a task that takes it down every time does not loop forever.
  for (let turns = 4; turns <= 5; turns++) {
    const run = hubProcess(dir, process.env.PATH!);
    await untilHub(() => store.turnsLastHour('coder') === turns, run);
    await run.signal('SIGKILL');
  }
  const last = hubProcess(dir, process.env.PATH!);
  await untilHub(() => store.task(a)!.status === 'failed', last);
  await last.signal('SIGINT');
});

test('no turn starts once SIGTERM arrived, even while a spawned VM is still being created', async () => {
  const msb = fakeMsb();
  const harness = { kind: 'custom', command: fake, cwd: scratch() };
  writeFileSync(join(msb.dir, 'hub.config.json'), JSON.stringify({
    port: ports.take(), tickMs: 20, shutdownTimeoutMs: 1500, orchestrator: 'lead',
    harnesses: { lead: { ...harness, runner: 'local' }, fake: { ...harness, runner: 'msb' } }, agents: [agent('coder')],
  }));
  writeFileSync(join(msb.dir, 'hang'), '');
  const store = new Store(join(msb.dir, 'hub.db'));
  const run = hubProcess(msb.dir, msb.PATH);
  store.send({ from: 'human', to: 'orchestrator-lead', body: 'LOGIN GOAL', taskId: null });
  await until(() => msb.has('vms/coder-1/up'));
  run.kill('SIGTERM');
  await settle();
  const a = store.createTask({ title: 'x', spec: 'HANG', role: 'coder', createdBy: 'human' });
  await settle(); // a few ticks: no turn starts after SIGTERM
  assert.equal(store.task(a)!.status, 'ready');
  assert.equal(store.turnsLastHour('coder'), 0);
  // `msb create` never returns: it is ended and the half-made VM removed.
  await exitsSoon(run);
  assert.deepEqual(msb.removed(), ['coder-1']);
  assertInterrupted(store);
});

/** A creation cut off by shutdown is reported as that, not as a failure with the `msb` command. */

test('Ctrl-C during spawn_agent is not reported as a failed creation', async () => {
  const msb = fakeMsb();
  const harness = { kind: 'custom', command: fake, cwd: scratch() };
  writeFileSync(join(msb.dir, 'hub.config.json'), JSON.stringify({
    port: ports.take(), tickMs: 20, orchestrator: 'lead',
    harnesses: { lead: { ...harness, runner: 'local' }, fake: { ...harness, runner: 'msb' } }, agents: [],
  }));
  writeFileSync(join(msb.dir, 'hang'), '');
  const store = new Store(join(msb.dir, 'hub.db'));
  const run = hubProcess(msb.dir, msb.PATH);
  store.send({ from: 'human', to: 'orchestrator-lead', body: 'LOGIN GOAL', taskId: null });
  await until(() => msb.has('vms/coder-1/up'));
  await run.signal('SIGINT'); // reaches `msb create` too
  assert.deepEqual(msb.removed(), ['coder-1']);
  assertInterrupted(store);
});

test('Ctrl-C during `up` removes the half-made VM and the temporary folder', async () => {
  const msb = fakeMsb();
  writeFileSync(join(msb.dir, 'hub.config.json'), JSON.stringify({ agents: [agent('coder', { runner: 'msb' })] }));
  writeFileSync(join(msb.dir, 'hang'), '');
  const { env, left } = ownTmp(msb.dir);
  const run = hubProcess(msb.dir, msb.PATH, env, ['cli.ts', 'up']);
  await until(() => msb.has('vms/coder/up'));
  await run.signal('SIGINT');
  assert.equal(msb.has('vms/coder'), false);
  assert.deepEqual(left(), []);
  assert.equal(run.stderr().trim(), 'Interrupted.');
});

test('a port in use ends the hub with one line, before any VM work', async () => {
  const msb = fakeMsb();
  const taken = createServer();
  await new Promise<void>((r) => taken.listen(0, '127.0.0.1', r));
  const { port: busy } = taken.address() as AddressInfo;
  writeFileSync(join(msb.dir, 'hub.config.json'), JSON.stringify({ port: busy, agents: [agent('coder', { runner: 'msb' })] }));
  try {
    const run = hubProcess(msb.dir, msb.PATH);
    await exitsSoon(run);
    await until(() => run.stderr().endsWith('\n'));
    assert.equal(run.code(), 1);
    assert.match(run.stderr(), new RegExp(`^Port ${busy} is in use.*\n$`));
    assert.equal(msb.has('vms'), false); // msb was never called
  } finally { taken.close(); }
});

test('a VM that never had a turn is stopped when idle, but not one that another hub made', async () => {
  const msb = fakeMsb();
  const c = clock();
  await withPath(msb.PATH, async () => {
    const { store, cfg } = await hub({ idleStopMs: 500, agents: [agent('coder', { runner: 'msb' }), agent('reviewer', { runner: 'msb' })] }, c.now);
    await createVm(cfg.agents[0]!, cfg, store);
    await createVm(cfg.agents[1]!, { ...cfg, db: '/elsewhere/hub.db' }, store);
    c.advance(501); // past the idle limit: the next tick stops ours, never another hub's
    await until(() => !msb.has('vms/coder/up'));
    await settle();
    assert.equal(msb.has('vms/reviewer/up'), true);
    assert.equal(store.turnsLastHour('coder'), 0);
  });
});

test('removing an agent unpins its tasks, so queued and retried ones still run', async () => {
  const { store, cfg, tokens } = await hub({ ...led, agents: [], maxTurnsPerHour: 0 });
  const lead = await client(cfg.port, tokens.of('orchestrator-fake'));
  const call = async (name: string, args: Record<string, unknown>) =>
    ((await lead.callTool({ name, arguments: args })).content as { text: string }[])[0]!.text;
  await call('spawn_agent', { harness: 'fake', role: 'coder' });
  await until(() => cfg.agents.some((a) => a.name === 'coder-1'));
  const pin = () => store.createTask({ title: 'x', spec: 'x', role: 'coder', assignee: 'coder-1', createdBy: 'human' });
  const failed = pin();
  store.finish(failed, 'failed', 'no', null);
  const queued = pin();
  assert.match(await call('remove_agent', { name: 'coder-1' }), new RegExp(`removed\\. Tasks ${queued} were pinned`));
  assert.ok(store.retry(failed));
  assert.deepEqual([failed, queued].map(() => store.claim('coder-2', 'coder')?.id), [failed, queued]);
  await lead.close();
});

test('SIGTERM ends a hub whose `msb start` hangs, and stops the VM', async () => {
  const msb = fakeMsb();
  writeFileSync(join(msb.dir, 'hub.config.json'), JSON.stringify({ port: ports.take(), tickMs: 20, shutdownTimeoutMs: 500, agents: [agent('coder', { runner: 'msb' })] }));
  writeFileSync(join(msb.dir, 'hang-start'), '');
  const store = new Store(join(msb.dir, 'hub.db'));
  const a = store.createTask({ title: 'x', spec: 'HANG', role: 'coder', createdBy: 'human' });
  const run = hubProcess(msb.dir, msb.PATH);
  await until(() => store.turnsLastHour('coder') === 1 && msb.has('vms/coder/up'));
  await settle();
  run.kill('SIGTERM');
  await exitsSoon(run);
  assert.equal(msb.has('vms/coder/up'), false);
  assert.equal(store.task(a)!.attempts, 0);
});

test('msb calls that hang are ended, and a stop that hangs is forced', async () => {
  const msb = fakeMsb();
  const cfg = parseConfig({ vmCreateTimeoutMs: 500, agents: [agent('coder', { runner: 'msb' })] });
  const store = new Store(join(msb.dir, 'hub.db'));
  const before = { ...MSB_TIMEOUTS };
  Object.assign(MSB_TIMEOUTS, { start: 500, stop: 500 });
  try {
    await withPath(msb.PATH, async () => {
      writeFileSync(join(msb.dir, 'hang'), '');
      await assert.rejects(createVm(cfg.agents[0]!, cfg, store));
      assert.equal(msb.has('vms/coder'), false);
      unlinkSync(join(msb.dir, 'hang'));
      await createVm(cfg.agents[0]!, cfg, store);
      writeFileSync(join(msb.dir, 'hang-start'), '');
      writeFileSync(join(msb.dir, 'broken'), '');
      await assert.rejects(startVm(cfg.agents[0]!), /does not start/);
      writeFileSync(join(msb.dir, 'hang-stop'), '');
      await stopVm(cfg.agents[0]!);
      assert.equal(msb.has('vms/coder/up'), false); // the stop that hung was forced: the VM is down (time is bounded by MSB_TIMEOUTS, not asserted here)
    });
  } finally { Object.assign(MSB_TIMEOUTS, before); }
});

test('an agent gets no turn until the creation of its VM has finished', async () => {
  const msb = fakeMsb();
  await withPath(msb.PATH, async () => {
    const { store, scheduler } = await hub({ agents: [agent('coder', { runner: 'msb' })] });
    store.startCreation('coder', 'half');
    const a = store.createTask({ title: 'x', spec: 'HANG', role: 'coder', createdBy: 'human' });
    await settle(); // a few ticks
    assert.equal(store.turnsLastHour('coder'), 0);
    assert.equal(store.task(a)!.status, 'ready');
    assert.equal(scheduler.progress()[0]!.state, 'waiting for its VM');
    store.endCreation('coder', 'half');
    await until(() => store.turnsLastHour('coder') > 0);
    await scheduler.stop();
  });
});

test('a record left for another VM of the name is cleared, and so is one of a removed VM', async () => {
  const msb = fakeMsb();
  const cfg = parseConfig({ agents: [agent('coder', { runner: 'msb' })] });
  const store = new Store(join(msb.dir, 'hub.db'));
  await withPath(msb.PATH, async () => {
    await createVm(cfg.agents[0]!, cfg, store);
    store.startCreation('coder', 'gone'); // this process is the creator, so it is not another live one
    await ensureVm(cfg.agents[0]!, cfg, store);
    assert.equal(store.creation('coder'), undefined);
  });
  writeFileSync(join(msb.dir, 'hub.config.json'), JSON.stringify({ agents: [agent('coder', { runner: 'msb' })] }));
  store.startCreation('coder', 'left');
  const cli = spawnSync(process.execPath, [fileURLToPath(new URL('../hub/cli.ts', import.meta.url)), 'rm', 'coder'],
    { env: { ...process.env, PATH: msb.PATH, HUB_CONFIG: join(msb.dir, 'hub.config.json') } });
  assert.equal(cli.status, 0, String(cli.stderr));
  assert.equal(store.creation('coder'), undefined);
});

test('a second process cannot take over a VM creation that is running', async () => {
  const msb = fakeMsb();
  const cfg = parseConfig({ agents: [agent('coder', { runner: 'msb' })] });
  const store = new Store(join(msb.dir, 'hub.db'));
  const other = spawn('sleep', ['30']);
  try {
    store.startCreation('coder', 'theirs');
    const db = new DatabaseSync(join(msb.dir, 'hub.db'));
    db.prepare('UPDATE creating SET pid = ?').run(other.pid!);
    db.close();
    await withPath(msb.PATH, () => assert.rejects(createVm(cfg.agents[0]!, cfg, store), /is being created by process/));
    assert.equal(store.creation('coder')!.id, 'theirs');
    assert.equal(msb.has('vms/coder'), false);
  } finally { other.kill(); }
});

test('a retried task has no excused attempt left over', () => {
  const store = new Store(join(mkdtempSync(join(tmpdir(), 'retry-')), 'hub.db'));
  const a = store.createTask({ title: 'x', spec: 'x', role: 'coder', createdBy: 'human' });
  store.markInterrupted(a);
  store.finish(a, 'failed', 'no', null);
  assert.ok(store.retry(a));
  assert.equal(store.takeInterrupted(a), false);
});

test('a turn that failed just before shutdown is not counted', async () => {
  const { store, scheduler } = await hub({ tickMs: 100 });
  const a = store.createTask({ title: 'x', spec: 'CRASH', role: 'coder', createdBy: 'human' });
  await until(() => scheduler.progress()[0]!.last_error !== null);
  await settle();
  await scheduler.stop();
  assert.equal(store.takeInterrupted(a), true);
});

test('shutdown stops the VMs even when ending a turn fails', async () => {
  const msb = fakeMsb();
  await withPath(msb.PATH, async () => {
    const { store, scheduler, cfg } = await hub({ agents: [agent('coder', { runner: 'msb' })] });
    await ensureVm(cfg.agents[0]!, cfg, store);
    writeFileSync(join(msb.dir, 'hang-start'), '');
    store.createTask({ title: 'x', spec: 'HANG', role: 'coder', createdBy: 'human' });
    await until(() => store.turnsLastHour('coder') === 1);
    store.markUnread = () => { throw new Error('database is locked'); };
    cfg.shutdownTimeoutMs = 300;
    await scheduler.stop();
    assert.equal(msb.has('vms/coder/up'), false);
  });
});

test('shutdown leaves a running VM of the same name that another hub made', async () => {
  const msb = fakeMsb();
  await withPath(msb.PATH, async () => {
    const { scheduler, cfg, store } = await hub({ agents: [agent('coder', { runner: 'msb' })] });
    await createVm(cfg.agents[0]!, { ...cfg, db: '/elsewhere/hub.db' }, store);
    await scheduler.stop();
    assert.equal(msb.has('vms/coder/up'), true);
  });
});

test('missing keys are named with the harness, the variable and the login, from the hub\'s records alone', () => {
  const key = (store: string, hosts: string[]) => ({ store, hosts });
  const problems = (raw: object, stored: string[] = []) => missingKeys(keyUsers(parseConfig(raw)), new Set(stored));
  const openai = { kind: 'codex', secrets: { OPENAI_API_KEY: key('openai', ['api.openai.com']) } };

  // Each harness once, the orchestrator\'s too, with the sign-in that fills the variable its kind reads.
  assert.deepEqual(problems({ orchestrator: 'c', harnesses: { c: { kind: 'claude' } } }), [
    'harness c: no key configured. claude reads CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY. Run: npm run cli -- login claude, or npm run cli -- login anthropic, then add the "secrets" it prints to harness c']);
  assert.deepEqual(problems({ orchestrator: 'k', harnesses: { k: { kind: 'kimi', env: { KIMI_MODEL_NAME: 'kimi-k3' } } } }),
    ['harness k: no key configured. kimi reads KIMI_MODEL_API_KEY. Run: npm run cli -- login kimi, then add the "secrets" it prints to harness k']);
  // A secret its kind does not read as a key is no key: the key is asked for, and the record of the other secret too.
  assert.deepEqual(problems({ orchestrator: 'k', harnesses: { k: { kind: 'kimi', secrets: { TOKEN: key('tok', ['x.com']) } } } }), [
    'harness k: no key configured. kimi reads KIMI_MODEL_API_KEY. Run: npm run cli -- login kimi, then add the "secrets" it prints to harness k',
    'harness k: key "tok" for TOKEN is not stored by this hub. Run: npm run cli -- secret set tok']);
  assert.deepEqual(problems({ orchestrator: 'k', harnesses: { k: { kind: 'kimi', secrets: { TOKEN: key('tok', ['x.com']) } } } }, ['tok']),
    ['harness k: no key configured. kimi reads KIMI_MODEL_API_KEY. Run: npm run cli -- login kimi, then add the "secrets" it prints to harness k']);
  // An agent listed without a harness is told the same, for the agent itself.
  assert.deepEqual(problems({ orchestrator: 'k', harnesses: { k: openai }, agents: [agent('t', { kind: 'codex', runner: 'msb', command: undefined })] }, ['openai']),
    ['agent t: no key configured. codex reads OPENAI_API_KEY. Run: npm run cli -- login openai, then add the "secrets" it prints to agent t']);
  assert.deepEqual(problems({ orchestrator: 'o', harnesses: { o: openai } }),
    ['harness o: key "openai" for OPENAI_API_KEY is not stored by this hub. Run: npm run cli -- login openai']);
  assert.deepEqual(problems({ orchestrator: 'o', harnesses: { o: openai } }, ['openai']), []);

  // Not checked: pi (the variable is its provider\'s, and a local provider needs no key), a local runner, a command of its own.
  assert.deepEqual(problems({ orchestrator: 'p', harnesses: { p: { kind: 'pi', model: 'zai/glm-5.4' } },
    agents: [agent('local', { kind: 'codex' }), agent('own', { kind: 'codex', runner: 'msb', command: ['codex-acp'] })] }), []);
  // A variable no `login` knows is stored under its name.
  assert.deepEqual(problems({ orchestrator: 'p', harnesses: { p: { kind: 'pi', model: 'zai/glm-5.4', secrets: { ZAI_API_KEY: key('zai', ['api.z.ai']) } } },
    agents: [agent('t', { kind: 'custom', runner: 'msb', secrets: { TOKEN: key('tok', ['x.com']) } })] }), [
    'harness p: key "zai" for ZAI_API_KEY is not stored by this hub. Run: npm run cli -- login zai',
    'agent t: key "tok" for TOKEN is not stored by this hub. Run: npm run cli -- secret set tok',
  ]);
});

test('the hub and `up` stop before any VM work while a key is missing, and the hub starts once it is stored', async () => {
  const msb = fakeMsb();
  const key = (store: string, hosts: string[]) => ({ store, hosts });
  const kimi = { kind: 'kimi', env: { KIMI_MODEL_NAME: 'kimi-k3' } };
  const config = (k: object) => writeFileSync(join(msb.dir, 'hub.config.json'), JSON.stringify({ port: ports.take(), orchestrator: 'codex',
    agents: [agent('coder')], harnesses: { codex: { kind: 'codex', secrets: { OPENAI_API_KEY: key('openai', ['api.openai.com']) } }, kimi: k } }));
  const noKimi = 'harness kimi: no key configured. kimi reads KIMI_MODEL_API_KEY. Run: npm run cli -- login kimi, then add the "secrets" it prints to harness kimi';
  const noOpenai = 'harness codex: key "openai" for OPENAI_API_KEY is not stored by this hub. Run: npm run cli -- login openai';
  config(kimi);

  const run = hubProcess(msb.dir, msb.PATH);
  await exitsSoon(run);
  await until(() => run.stderr().endsWith('\n'));
  assert.equal(run.code(), 1);
  assert.ok(run.stderr().startsWith(`${noOpenai}\n${noKimi}\n`), run.stderr()); // doctor's advice follows
  assert.ok(run.stderr().endsWith('The hub did not start.\n'), run.stderr());
  assert.equal(msb.has('vms'), false); // msb was never called

  // `up` makes VMs for agents, so only those are checked.
  const up = hubProcess(msb.dir, msb.PATH, {}, ['cli.ts', 'up']);
  await exitsSoon(up);
  await until(() => up.stderr().endsWith('\n')); // Node may deliver piped stderr after the exit
  assert.equal(up.code(), 1);
  assert.equal(up.stderr(), `${noOpenai}\n`);
  assert.equal(msb.has('vms'), false);

  // msb itself says a recorded key is gone: that beats the record, and the hub still says which key and login.
  const store = new Store(join(msb.dir, 'hub.db'));
  store.recordSecret('openai');
  store.recordSecret('kimi');
  config({ ...kimi, secrets: { KIMI_MODEL_API_KEY: key('kimi', ['api.moonshot.ai']) } });
  writeFileSync(join(msb.dir, 'msb'), MSB.replace(/  create\) while[\s\S]*?exec sleep 60;;\n/,
    "  create) echo 'secret `agentbox/openai` was not found' >&2; exit 1;;\n"));
  const stale = hubProcess(msb.dir, msb.PATH);
  await exitsSoon(stale);
  await until(() => stale.stderr().endsWith('\n'));
  assert.equal(stale.code(), 1);
  // The first red line of the preflight may follow (#395); the key and login come first, the refusal last.
  assert.ok(stale.stderr().startsWith(`${noOpenai}\n`) && stale.stderr().endsWith('\nThe hub did not start.\n'), stale.stderr());
  assert.deepEqual([...store.storedSecrets()], ['kimi']);

  // Stored again: the hub starts and makes its VM.
  store.recordSecret('openai');
  store.close();
  writeFileSync(join(msb.dir, 'msb'), MSB);
  const started = hubProcess(msb.dir, msb.PATH);
  await until(() => msb.has('vms/orchestrator-codex/up'));
  await started.signal('SIGINT');
  assert.equal(started.stderr(), '');
  assert.equal(msb.has('vms/orchestrator-codex/up'), false);
});

test('spawn_agent names a key msb says is gone, as `npm start` and `up` do, and the record is forgotten', async () => {
  const msb = fakeMsb();
  const harness = { kind: 'custom', command: fake, cwd: scratch() };
  writeFileSync(join(msb.dir, 'hub.config.json'), JSON.stringify({
    port: ports.take(), tickMs: 20, orchestrator: 'lead',
    harnesses: { lead: { ...harness, runner: 'local' }, fake: { ...harness, runner: 'msb', secrets: { TOKEN: { store: 'tok', hosts: ['x.com'] } } } }, agents: [],
  }));
  const store = new Store(join(msb.dir, 'hub.db'));
  store.recordSecret('tok');
  writeFileSync(join(msb.dir, 'msb'), MSB.replace(/  create\) while[\s\S]*?exec sleep 60;;\n/,
    "  create) echo 'secret `agentbox/tok` was not found' >&2; exit 1;;\n"));
  const run = hubProcess(msb.dir, msb.PATH);
  store.send({ from: 'human', to: 'orchestrator-lead', body: 'LOGIN GOAL', taskId: null });
  const line = 'Could not create agent coder-1: harness fake: key "tok" for TOKEN is not stored by this hub. Run: npm run cli -- secret set tok';
  await until(() => toHuman(store).some(([, body]) => body === line));
  assert.deepEqual([...store.storedSecrets()], []);
  assert.deepEqual(store.spawned(), []);
  assert.equal(msb.has('vms/coder-1'), false);
  await run.signal('SIGINT');
  assert.equal(run.stderr(), '');
});

test('`up` says each missing key once, however many agents run on the harness', () => {
  const msb = fakeMsb();
  writeFileSync(join(msb.dir, 'hub.config.json'), JSON.stringify({ port: ports.take(), orchestrator: 'codex',
    harnesses: { codex: { kind: 'codex', secrets: { OPENAI_API_KEY: { store: 'openai', hosts: ['api.openai.com'] } } } } }));
  const store = new Store(join(msb.dir, 'hub.db'));
  store.addSpawned('codex', 'coder', ['orchestrator-codex']); // spawned in an earlier run; `up` restores it
  store.close();
  const up = spawnSync(process.execPath, [fileURLToPath(new URL('../hub/cli.ts', import.meta.url)), 'up'],
    { env: { ...process.env, PATH: msb.PATH, HUB_CONFIG: join(msb.dir, 'hub.config.json') }, encoding: 'utf8' });
  assert.equal(up.status, 1);
  assert.equal(up.stderr, 'harness codex: key "openai" for OPENAI_API_KEY is not stored by this hub. Run: npm run cli -- login openai\n');
  assert.equal(msb.has('vms/orchestrator-codex'), false);
});

/**
 * A hub with a project, a mirror and one agent repo in `<dir>/w`. `files` lists a task branch in the mirror.
 * With `msb`, a stand-in notes every command and, like the real one, reads a VM only while it runs.
 */

test('the sweep removes temp folders of the old naming too, and only those nobody uses', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'sweep-'));
  const dead = spawnSync('true').pid!;
  const folder = (name: string) => { mkdirSync(join(tmp, name)); return name; };
  const gone = [folder('agentbox-3aFg7h'), folder(`agentbox-${dead}-Zx9yKb`)]; // before the pid was in the name, and of a dead process
  // Not the hub's: a checkout in the temp dir under a similar name, with a file in it the hub never makes (#258).
  const checkout = folder('agentbox-dev-20261230T171308Z'); writeFileSync(join(tmp, checkout, 'package.json'), '{}');
  const withOther = folder('agentbox-Zz0Yy1'); writeFileSync(join(tmp, withOther, 'notes.txt'), 'not the hub\'s');
  const kept = [folder(`agentbox-${process.pid}-Qw8rTt`), folder('hub-abc123'), folder('agentbox'), checkout, withOther];
  process.env.TMPDIR = tmp;
  try { await sweepSecretDirs(); } finally { delete process.env.TMPDIR; }
  assert.deepEqual(readdirSync(tmp).sort(), kept.sort());
  for (const name of gone) assert.equal(existsSync(join(tmp, name)), false, name);
});

test('a cancel while the agent is still starting does not hide why starting failed', async (t) => {
  const log = t.mock.method(console, 'log', () => {});
  const dir = mkdtempSync(join(tmpdir(), 'cancel-'));
  // `msb start` takes a moment, so there is time to cancel; the check after it then fails, as for a VM that does not boot.
  writeFileSync(join(dir, 'msb'), `#!/bin/bash
[ "$1" != start ] || sleep 1
[ "$1" != exec ] || { echo 'error: incomplete creation' >&2; exit 1; }
`);
  chmodSync(join(dir, 'msb'), 0o755);
  await withPath(`${dir}:${process.env.PATH}`, async () => {
    const { store, scheduler } = await hub({ agents: [agent('coder', { runner: 'msb' })] });
    const a = store.createTask({ title: 'x', spec: 'HANG', role: 'coder', createdBy: 'human' });
    await until(() => scheduler.progress()[0]!.state === 'active');
    scheduler.cancel(a, 'stop');
    const coder = () => scheduler.progress()[0]!;
    await until(() => coder().last_error !== null);
    assert.match(coder().last_error!, /^VM coder does not start: error: incomplete creation/);
    assert.deepEqual(log.mock.calls.map((c) => c.arguments[0]).filter((l) => l.startsWith('[coder]')), [
      `[coder] task ${a} cancelled`,
      '[coder] error: VM coder does not start: error: incomplete creation To replace it, losing work the hub has not collected: npm run cli -- rm coder',
    ]);
    await scheduler.stop();
  });
});

test('creating a VM is bounded by vmCreateTimeoutMs, 30 minutes unless set', async () => {
  assert.equal(parseConfig({ agents: [agent('coder', { runner: 'msb' })] }).vmCreateTimeoutMs, 30 * 60_000);
  assert.equal('create' in MSB_TIMEOUTS, false);
});

test('the image build saves and loads through one file, which goes afterwards; a step that hangs is ended', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'build-'));
  writeFileSync(join(dir, 'docker'), `#!/bin/bash
echo "docker $*" >> "${dir}/calls"
[ "$1" != save ] || { [ ! -e "${dir}/hang" ] || exec sleep 60; : > "\${!#}"; }
`);
  writeFileSync(join(dir, 'msb'), `#!/bin/bash
echo "msb $*" >> "${dir}/calls"
`);
  chmodSync(join(dir, 'docker'), 0o755);
  chmodSync(join(dir, 'msb'), 0o755);
  const cfg = parseConfig({ agents: [agent('coder')] });
  const tmp = join(dir, 'tmp');
  mkdirSync(tmp);
  process.env.TMPDIR = tmp;
  try {
    await withPath(`${dir}:${process.env.PATH}`, async () => {
      const calls = () => readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n');
      await buildImage(cfg);
      assert.deepEqual(calls().map((c) => c.split(' ').slice(0, 2).join(' ')), ['docker build', 'docker tag', 'docker save', 'msb load']);
      const [, file] = /-o (\S+)$/.exec(calls()[2]!)!;
      assert.match(file!, new RegExp(`^${tmp}/agentbox-\\d+-\\w+/image\\.tar$`));
      assert.equal(calls()[3], `msb load -i ${file} -t agentbox:latest`);
      assert.deepEqual(readdirSync(tmp), []);
      writeFileSync(join(dir, 'hang'), '');
      await assert.rejects(buildImage(cfg, 300), /docker save took longer than 0\.3s and was ended$/);
      assert.deepEqual(readdirSync(tmp), []);
    });
  } finally { delete process.env.TMPDIR; }
});

test('shutdown stops a running VM made before hub labels, and still not one of another hub', async () => {
  const msb = fakeMsb();
  await withPath(msb.PATH, async () => {
    const { scheduler, cfg, store } = await hub({ agents: ['coder', 'reviewer', 'planner'].map((n) => agent(n, { runner: 'msb' })) });
    await createVm(cfg.agents[0]!, { ...cfg, db: '/elsewhere/hub.db' }, store); // another hub's, by its label
    await createVm(cfg.agents[1]!, cfg, store); // this hub's
    // Running, with no turn in this run, and labelled before hubs added their own: only app=agentbox.
    mkdirSync(join(msb.dir, 'vms', 'planner'));
    writeFileSync(join(msb.dir, 'vms', 'planner', 'labels'), 'app=agentbox\n');
    writeFileSync(join(msb.dir, 'vms', 'planner', 'up'), '');
    await scheduler.stop();
    assert.equal(msb.has('vms/coder/up'), true);
    assert.equal(msb.has('vms/reviewer/up'), false);
    assert.equal(msb.has('vms/planner/up'), false);
  });
});

test('from the CLI: spawn, inspect readiness, pin work, steer, cancel, drain and remove an idle worker', async () => {
  const { store, cfg, tokens, scheduler, cli } = await filedHub({ ...solo, port: ports.take(), maxSpawned: 3 });
  const ok = (r: { code: number | null; stdout: string; stderr: string }) => { assert.equal(r.code, 0, r.stderr); return r.stdout; };

  // Spawn returns the name at once; readiness is a separate look, or waited for.
  assert.match(ok(await cli('spawn', 'fake', 'coder')), /^coder-1: being created\. Run `agents` to see when it is ready\.\n$/);
  assert.match(ok(await cli('spawn', 'fake', 'coder', '--wait')), /^coder-2: (idle|asleep)\n$/);
  const list = ok(await cli('agents'));
  assert.match(list, /coder-1/); assert.match(list, /coder-2/); assert.match(list, /Spawned agents: 2 of 3\./);

  // Pin work to one agent, even by a name the hub gave it: only that agent takes it, and it owns it.
  const queued = ok(await cli('add', 'coder', 'fix', 'LEAD-', '--agent', 'coder-1'));
  const id = Number(/task (\d+)/.exec(queued)![1]);
  assert.equal(store.task(id)!.assignee, 'coder-1');
  await until(() => store.task(id)!.status === 'done');
  assert.equal(store.task(id)!.owner, 'coder-1');
  assert.equal(store.task(id)!.summary, 'ok');

  // Guidance reaches the agent, and is told apart from what the orchestrator says.
  assert.match(ok(await cli('send', 'coder-2', 'the login must go first')), /^Sent to coder-2 as message \d+\.\n$/);
  await until(() => !store.hasUnread('coder-2'));

  // Cancel interrupts a hung agent; the task is failed as cancelled and what it committed is kept.
  const hung = store.createTask({ title: 'hang', spec: 'HANG', role: 'coder', assignee: 'coder-2', createdBy: 'human' });
  await until(() => store.task(hung)!.prepared === 1);
  assert.equal(ok(await cli('cancel', String(hung), 'too slow')), `Task ${hung} cancelled.\n`);
  assert.equal(store.task(hung)!.status, 'failed');
  assert.equal(store.task(hung)!.summary, 'Cancelled: too slow');

  // Drain: it takes no new work after this. It was idle, so it is paused at once.
  assert.equal(ok(await cli('drain', 'coder-2')), 'coder-2: paused\n');
  assert.equal(stateOf(scheduler, 'coder-2'), 'paused');
  assert.ok(store.isPaused('coder-2'));

  // A busy agent is not removed: its task and name stay its own. Once idle, it goes, and its name is never reused.
  assert.match(ok(await cli('resume', 'coder-2')), /^coder-2: (idle|asleep)\n$/);
  const busy = store.createTask({ title: 'busy', spec: 'HANG', role: 'coder', assignee: 'coder-2', createdBy: 'human' });
  // Wait for the task to be its own, not for "active": a turn the resume itself wakes may be active before the claim,
  // and `remove` refuses only an agent that owns a task (#547).
  await until(() => store.task(busy)!.owner === 'coder-2' && stateOf(scheduler, 'coder-2') === 'active');
  const refused = await cli('remove', 'coder-2');
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, new RegExp(`coder-2 is working on task ${busy}\\. Cancel it first\\.`));
  assert.equal(store.task(busy)!.owner, 'coder-2');
  await cli('cancel', String(busy), 'done for today');
  await until(() => resting(scheduler, 'coder-2'));
  assert.equal(ok(await cli('remove', 'coder-2')), 'coder-2 removed.\n');
  assert.deepEqual(store.spawned().map((s) => s.name), ['coder-1']);
  assert.deepEqual(cfg.agents.map((a) => a.name), ['coder', 'coder-1']);
  assert.throws(() => tokens.of('coder-2'), /Unknown agent coder-2/);
  assert.match(ok(await cli('spawn', 'fake', 'coder')), /^coder-3: being created/);
});

test('from your own MCP client: spawn, inspect, pin, steer, cancel, drain and remove', async () => {
  const { store, scheduler, file } = await filedHub({ ...solo, port: ports.take() });
  const human = await humanClient(file);
  try {
  const names = await human.names();
  for (const t of ['spawn_agent', 'agents', 'pause_agent', 'resume_agent', 'send_message', 'cancel_task', 'drain_agent', 'remove_agent']) assert.ok(names.includes(t), t);

  const made = JSON.parse((await human.call('spawn_agent', { harness: 'fake', role: 'coder', wait: true })).text);
  assert.equal(made.name, 'coder-1');
  // Resting, as a VM that is already asleep or still up: which one depends on timing.
  const restingState = (s: string) => ['idle', 'asleep', 'sleeping VM'].includes(s);
  assert.ok(restingState(made.state), made.state);
  const seen = JSON.parse((await human.call('agents')).text);
  const states = seen.agents.map((a: { name: string; state: string }) => [a.name, a.state]);
  assert.deepEqual(states.map(([n]: string[]) => n), ['coder', 'coder-1']);
  for (const [, s] of states) assert.ok(restingState(s), s);
  assert.deepEqual(seen.capacity, { used: 1, max: 4 });
  assert.ok(seen.harnesses.some((h: { name: string }) => h.name === 'fake'));

  const queued = JSON.parse((await human.call('add_task', { title: 'fix', spec: 'LEAD-', role: 'coder', agent: 'coder-1' })).text);
  await until(() => store.task(queued.id)!.status === 'done');
  assert.equal(store.task(queued.id)!.owner, 'coder-1');
  assert.match((await human.call('add_task', { title: 'x', spec: 'x', role: 'coder', agent: 'nope' })).text, /No agent "nope" with role "coder"/);

  assert.match((await human.call('send_message', { to: 'coder-1', body: 'keep the login first' })).text, /^Sent to coder-1 as message \d+\.$/);
  assert.match((await human.call('send_message', { to: 'nobody', body: 'x' })).text, /^Unknown member "nobody"\. Use list_agents for the names\.$/);
  await until(() => !store.hasUnread('coder-1'));

  const hung = store.createTask({ title: 'hang', spec: 'HANG', role: 'coder', assignee: 'coder-1', createdBy: 'human' });
  await until(() => store.task(hung)!.prepared === 1);
  assert.equal((await human.call('cancel_task', { id: hung, reason: 'too slow' })).text, `Task ${hung} cancelled.`);
  assert.match((await human.call('cancel_task', { id: 99, reason: 'x' })).text, /Task 99 is not open/);
  await until(() => resting(scheduler, 'coder-1'));

  const drained = JSON.parse((await human.call('drain_agent', { name: 'coder-1' })).text);
  assert.deepEqual(drained, { name: 'coder-1', state: 'paused' });
  assert.match((await human.call('drain_agent', { name: 'ghost' })).text, /No agent "ghost"/);
  await human.call('resume_agent', { name: 'coder-1' });
  assert.equal((await human.call('remove_agent', { name: 'coder-1' })).text, 'coder-1 removed.');
  assert.match((await human.call('remove_agent', { name: 'coder' })).text, /not a spawned agent/);
  assert.deepEqual(store.spawned(), []);
  } finally { await human.close(); }
});

test('pause after a turn lets it finish; pause now cuts the turn off without blame, and resume delivers what it read once', async (t) => {
  const log = t.mock.method(console, 'log', () => {});
  const { store, scheduler, file } = await filedHub({ ...solo, port: ports.take(), maxAttempts: 1 });
  const human = await humanClient(file);
  const lines = () => log.mock.calls.map((c) => String(c.arguments[0]));
  const coder = () => scheduler.progress().find((p) => p.name === 'coder')!;
  try {
    // After its turn: the task is finished as if nothing had happened. Then the agent rests.
    const calm = store.createTask({ title: 'calm', spec: 'LEAD-', role: 'coder', createdBy: 'human' });
    await until(() => store.task(calm)!.prepared === 1);
    assert.match((await human.call('pause_agent', { name: 'coder' })).text, /"state": "paused"/);
    await until(() => store.task(calm)!.status === 'done');
    assert.equal(store.task(calm)!.summary, 'ok');
    await until(() => !scheduler.worker('coder').busy);
    assert.equal(stateOf(scheduler, 'coder'), 'paused');
    assert.equal(store.turnsLastHour('coder'), 1);
    assert.ok(lines().includes('[coder] pausing after its turn'));
    assert.ok(lines().some((l) => l.startsWith('[coder] turn ended (end_turn)')));

    // Now: the agent has read a message and hangs. The turn is cut off and excused; the message is unread again.
    await human.call('resume_agent', { name: 'coder' });
    const stuck = store.createTask({ title: 'stuck', spec: 'INBOX-HANG', role: 'coder', createdBy: 'human' });
    await until(() => store.task(stuck)!.prepared === 1);
    store.send({ from: 'human', to: 'coder', body: 'read me twice: once in vain', taskId: null });
    await until(() => !store.hasUnread('coder')); // read with inbox
    assert.match((await human.call('pause_agent', { name: 'coder', now: true })).text, /"state": "paused"/);
    await until(() => !scheduler.worker('coder').busy);
    assert.equal(store.task(stuck)!.status, 'running');
    assert.equal(store.task(stuck)!.attempts, 0); // not its fault, so not an attempt
    assert.ok(store.hasUnread('coder'));
    assert.equal(coder().last_error, null);
    assert.equal(coder().unread, true);
    assert.ok(lines().includes('[coder] paused by the human, its turn cut off'));
    assert.ok(!lines().some((l) => l.includes('error')));
    const turns = store.turnsLastHour('coder');
    await settle(); // many ticks
    assert.equal(store.turnsLastHour('coder'), turns); // no turn while paused, however much waits
    assert.equal(stateOf(scheduler, 'coder'), 'paused');

    // Resume: one turn, with the message, once.
    assert.match((await human.call('resume_agent', { name: 'coder' })).text, /"unread": true/);
    await until(() => !store.hasUnread('coder'));
    await until(() => store.turnsLastHour('coder') === turns + 1);
    await settle();
    assert.equal(store.turnsLastHour('coder'), turns + 1);
    assert.equal(store.task(stuck)!.attempts, 0);
    assert.equal(coder().paused, false);
    assert.equal(store.isPaused('coder'), false);
    await scheduler.cancel(stuck, 'enough');
  } finally { await human.close(); }
});

test('from the CLI: a paused agent gets no turn and its mail waits; an unknown name is refused', async () => {
  const { store, scheduler, cli } = await filedHub({ ...solo, port: ports.take() });
  const ok = (r: { code: number | null; stdout: string; stderr: string }) => { assert.equal(r.code, 0, r.stderr); return r.stdout; };
  const turns = store.turnsLastHour('coder');
  assert.equal(ok(await cli('pause', 'coder')), 'coder: paused\n');
  assert.equal(stateOf(scheduler, 'coder'), 'paused');
  ok(await cli('send', 'coder', 'first note'));
  assert.match(ok(await cli('send', 'coder', 'second note')), /^Sent to coder as message \d+\. coder is paused and reads it once resumed\.\n$/);
  await settle();
  assert.equal(store.turnsLastHour('coder'), turns);
  assert.equal(store.recentMessages().filter((m) => m.recipient === 'coder' && m.read_at === null).length, 2);
  const list = ok(await cli('agents'));
  assert.match(list, /'coder'\s+│[^\n]*'paused'[^\n]*│\s*true\s+│\s*true\s+│/); // paused, with mail waiting
  const ghost = await cli('pause', 'ghost');
  assert.equal(ghost.code, 1);
  assert.match(ghost.stderr, /No agent "ghost"\./);
  assert.match(ok(await cli('resume', 'coder')), /^coder: (idle|asleep|working), reading the mail that waited\n$/);
  await until(() => !store.hasUnread('coder'));
  await until(() => store.turnsLastHour('coder') === turns + 1);
  assert.equal(stateOf(scheduler, 'coder') !== 'paused', true);
});

test('a pause outlives a hub restart, and nothing it was sent is read until it is resumed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'restart-'));
  writeFileSync(join(dir, 'hub.config.json'), JSON.stringify({ ...solo, port: ports.take(), tickMs: 20 }));
  const store = new Store(join(dir, 'hub.db'));
  const cli = cliWith(join(dir, 'hub.config.json'));
  const up = async () => {
    const run = hubProcess(dir, process.env.PATH!);
    await until(() => existsSync(join(dir, 'hub.db.operator')) && run.code() === null, PROCESS_WAIT_MS, () => run.stderr());
    return run;
  };
  const first = await up();
  const out = await cli('pause', 'coder');
  assert.equal(out.code, 0, out.stderr);
  assert.equal(out.stdout, 'coder: paused\n');
  const turns = store.turnsLastHour('coder');
  await cli('send', 'coder', 'wait for me');
  assert.ok(store.isPaused('coder'));
  await first.signal('SIGINT');

  // A new hub reads the pause, and the mail is still there, unread.
  const again = await up();
  await settle(); // plenty of ticks
  assert.equal(store.turnsLastHour('coder'), turns);
  assert.ok(store.hasUnread('coder'));
  const agents = await cli('agents');
  assert.match(agents.stdout, /'coder'\s+│[^\n]*'paused'[^\n]*│\s*true\s+│\s*true\s+│/);
  const back = await cli('resume', 'coder');
  assert.equal(back.code, 0, back.stderr);
  assert.match(back.stdout, /^coder: \w+, reading the mail that waited\n$/);
  await until(() => store.turnsLastHour('coder') === turns + 1);
  await until(() => !store.hasUnread('coder'));
  await settle();
  assert.equal(store.turnsLastHour('coder'), turns + 1); // once
  await again.signal('SIGINT');
  assert.equal(existsSync(join(dir, 'hub.db.operator')), false); // a stale key would look like another hub
});

test('offline: the CLI and your MCP client say the hub is down and change nothing; reading and queueing still work', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'offline-'));
  const file = join(dir, 'c.json');
  writeFileSync(file, JSON.stringify({ ...solo, port: ports.take(), db: 'hub.db' }));
  const store = new Store(join(dir, 'hub.db'));
  // Without the hub there is nothing to wait for, so the CLI may run synchronously here.
  const cli = (...args: string[]) => spawnSync(process.execPath, [CLI, ...args], { env: { ...process.env, HUB_CONFIG: file }, encoding: 'utf8' });
  const down = /The hub is not running, so nothing will happen until the user starts it with `npm start`/;
  for (const args of [['spawn', 'fake', 'coder'], ['agents'], ['pause', 'coder'], ['resume', 'coder'], ['drain', 'coder'], ['remove', 'coder'], ['cancel', '1', 'why']]) {
    const r = cli(...args);
    assert.equal(r.status, 1, args.join(' '));
    assert.match(r.stderr, down);
    assert.equal(r.stdout, '');
  }
  // Nothing was made, paused or pinned: the config is all there is.
  const cfg = parseConfig({ ...solo, db: 'hub.db' });
  restoreSpawned(cfg, store);
  assert.deepEqual(cfg.agents.map((a) => a.name), ['coder']);
  assert.deepEqual(store.spawned(), []);
  assert.equal(store.isPaused('coder'), false);
  assert.equal(store.tasks().length, 0);
  // A key left by a hub that died is not mistaken for another hub.
  writeFileSync(join(dir, 'hub.db.operator'), 'stale');
  assert.match(cli('spawn', 'fake', 'coder').stderr, down);
  // Mail is queued for when the hub comes back, and a task can be pinned from here.
  assert.match(cli('send', 'coder', 'later').stdout, /^Sent to coder\. The hub is not running/m);
  assert.match(cli('add', 'coder', 't', 'LEAD-', '--agent', 'coder').stdout, /^task 1\n$/);
  assert.equal(store.task(1)!.assignee, 'coder');
  assert.equal(cli('add', 'coder', 't', 's', '--agent', 'ghost').status, 1);

  const human = await humanClient(file);
  try {
    for (const [name, args] of [['spawn_agent', { harness: 'fake', role: 'coder' }], ['agents', {}], ['pause_agent', { name: 'coder' }], ['drain_agent', { name: 'coder' }]] as const) {
      const r = await human.call(name, args);
      assert.equal(r.error, true, name);
      assert.match(r.text, down);
    }
    // Reading still works, from the config and the database, and says that the hub is down.
    const status = JSON.parse((await human.call('status')).text);
    assert.match(status.hub, /^The hub is not running/);
    assert.deepEqual(status.agents.map((a: { name: string; task: number | null }) => [a.name, a.task]), [['coder', null]]); // nobody owns it yet
    assert.equal(status.tasks[0].status, 'ready');
    assert.deepEqual(store.spawned(), []);
  } finally { await human.close(); }
});

test('another hub on the port is named, not obeyed', async () => {
  // Two configs, one port: the second hub runs; a client of the first must not reach it with the first's key.
  const dir = mkdtempSync(join(tmpdir(), 'foreign-'));
  const port = ports.take();
  writeFileSync(join(dir, 'c.json'), JSON.stringify({ ...solo, port, db: 'hub.db' }));
  writeFileSync(join(dir, 'hub.db.operator'), 'a-key-this-hub-never-wrote');
  const { cfg } = await hub({ ...solo, port });
  const cli = cliWith(join(dir, 'c.json'));
  const r = await cli('spawn', 'fake', 'coder');
  assert.equal(r.code, 1);
  assert.ok(r.stderr.endsWith(`The hub on port ${cfg.port} does not accept this hub's key. Is it another hub?\n`), r.stderr);
  assert.equal(cfg.agents.length, 1);
  // Another program on the port, speaking HTTP or not: said so too, and still nothing happened.
  const plain = createServer((socket) => socket.end('hello'));
  const site = createHttpServer((_q, s) => s.end('hello'));
  await new Promise<void>((r) => plain.listen(0, '127.0.0.1', r));
  await new Promise<void>((r) => site.listen(0, '127.0.0.1', r));
  try {
    for (const [other, said] of [[plain, /Something is wrong on port \d+: .*\. Is the hub there, or another program\? Check "port" in the config\.\n$/],
      [site, /Something answers on port \d+, but it is not an agentbox hub\. Check "port" in the config\.\n$/]] as const) {
      const dir2 = mkdtempSync(join(tmpdir(), 'foreign-'));
      writeFileSync(join(dir2, 'c.json'), JSON.stringify({ ...solo, port: (other.address() as AddressInfo).port, db: 'hub.db' }));
      writeFileSync(join(dir2, 'hub.db.operator'), 'a-key-this-hub-never-wrote');
      const r2 = await cliWith(join(dir2, 'c.json'))('spawn', 'fake', 'coder');
      assert.equal(r2.code, 1);
      assert.match(r2.stderr, said);
    }
  } finally { plain.close(); site.close(); }
});

test('concurrent commands: the capacity holds under a rush, names stay unique, and each task keeps its owner', async () => {
  const { store, cfg, scheduler, cli, file } = await filedHub({ ...solo, port: ports.take(), maxSpawned: 2, coordination: { routing: 'push' } });
  const human = await humanClient(file);
  try {
    // Eight spawns at once, from both clients: two are made and six refused, each with the limit named.
    const rush = await Promise.all([
      ...Array.from({ length: 4 }, () => cli('spawn', 'fake', 'coder')),
      ...Array.from({ length: 4 }, () => human.call('spawn_agent', { harness: 'fake', role: 'reviewer' })),
    ]);
    const text = (r: { stderr?: string; text?: string }) => r.stderr ?? r.text!;
    const won = rush.filter((r) => ('code' in r ? r.code === 0 : !r.error));
    assert.equal(won.length, 2);
    for (const r of rush.filter((r) => !won.includes(r))) assert.match(text(r), /Limit of 2 spawned agents reached\. Remove one first\./);
    await until(() => cfg.agents.length === 3 && scheduler.progress().filter((p) => p.name !== 'coder').every((p) => p.state !== 'waiting for its VM'));
    const names = store.spawned().map((s) => s.name);
    assert.equal(names.length, 2);
    assert.equal(new Set(names).size, 2); // never the same name twice, however close together
    for (const n of names) assert.match(n, /^(coder|reviewer)-\d+$/); // the two that got there first, under fresh names

    // Work pinned to each at once is taken by its owner only.
    const queued = await Promise.all(names.map((n) => human.call('add_task', { title: 't', spec: 'LEAD-', role: n.split('-')[0]!, agent: n })));
    const ids = queued.map((r) => JSON.parse(r.text).id);
    await until(() => ids.every((id) => store.task(id)!.status === 'done'));
    assert.deepEqual(ids.map((id) => store.task(id)!.owner), names);

    // A rush on one agent: every command is answered, the refusals are the right ones, and nothing is lost.
    const [target, other] = names as [string, string];
    const many = await Promise.all([
      human.call('send_message', { to: target, body: 'one' }), human.call('send_message', { to: target, body: 'two' }),
      cli('send', target, 'three'), human.call('pause_agent', { name: target }),
      human.call('cancel_task', { id: 99, reason: 'x' }), cli('spawn', 'fake', 'coder'),
      human.call('add_task', { title: 't2', spec: 'LEAD-', role: other.split('-')[0]!, agent: other }),
      human.call('send_message', { to: target, body: 'four' }),
    ]);
    assert.equal(many.filter((r) => 'code' in r ? r.code === 0 : !r.error).length, 6, JSON.stringify(many));
    assert.match(text(many[4]!), /Task 99 is not open/);
    assert.match(text(many[5]!), /Limit of 2/);
    await until(() => !scheduler.worker(target).busy);
    assert.equal(stateOf(scheduler, target), 'paused');
    const toTarget = (read: boolean) => store.recentMessages().filter((m) => m.recipient === target && !!m.read_at === read).length;
    assert.equal(toTarget(true) + toTarget(false), 4); // nothing is lost, however the pause and the mail raced
    // Once resumed, what waited is delivered, and nothing is delivered twice.
    await human.call('resume_agent', { name: target });
    await until(() => toTarget(false) === 0 && !scheduler.worker(target).busy);
    await settle();
    assert.equal(toTarget(true), 4);

    // A busy agent is not removed; its task stays its own. Idle, it goes, and its queued work is unpinned.
    const pinned = JSON.parse((await human.call('add_task', { title: 'hang', spec: 'HANG', role: other.split('-')[0]!, agent: other })).text).id;
    await until(() => stateOf(scheduler, other) === 'active');
    const busy = await human.call('remove_agent', { name: other });
    assert.equal(busy.error, true);
    assert.match(busy.text, new RegExp(`${other} is working on task ${pinned}\\. Cancel it first\\.`));
    assert.equal(store.task(pinned)!.owner, other);
    assert.deepEqual(store.spawned().map((s) => s.name), names);
    await human.call('cancel_task', { id: pinned, reason: 'stop' });
    await until(() => resting(scheduler, other));
    // Paused, it leaves the next task queued, so removing it unpins that task for the others.
    await human.call('pause_agent', { name: other });
    const queuedAfter = JSON.parse((await human.call('add_task', { title: 'later', spec: 'LEAD-', role: other.split('-')[0]!, agent: other })).text).id;
    assert.match((await human.call('remove_agent', { name: other })).text, new RegExp(`${other} removed\\. Tasks ${queuedAfter} were pinned to it`));
    assert.equal(store.task(queuedAfter)!.assignee, null);
  // Free for any agent with the role: the other reviewer, off its pause, may have taken it by now (a state, not a moment).
  assert.ok(store.task(queuedAfter)!.status === 'ready' || store.task(queuedAfter)!.owner === target, `${store.task(queuedAfter)!.status} ${store.task(queuedAfter)!.owner}`);
    assert.equal(store.task(pinned)!.owner, other); // finished work keeps its author
    // The target may be working on the unpinned task: a busy agent is not removed.
    await human.call('cancel_task', { id: queuedAfter, reason: 'done with it' }); // refused if it has ended already
    await until(() => resting(scheduler, target));
    assert.equal((await human.call('remove_agent', { name: target })).text, `${target} removed.`);
    assert.deepEqual(store.spawned(), []);
    // The freed capacity is usable at once, under a name that was never used.
    const again = JSON.parse((await human.call('spawn_agent', { harness: 'fake', role: 'coder', wait: true })).text);
    assert.match(again.name, /^coder-\d+$/);
    assert.ok(!names.includes(again.name)); // a name is never given twice
  } finally { await human.close(); }
});

test('only the human gets through: agent tokens are refused on the operator route, its key on /mcp, and no agent sees these tools', async () => {
  const { cfg, store, tokens } = await hub({ ...led, agents: [agent('coder'), agent('reviewer')] });
  const keyFile = `${cfg.db}.operator`;
  const key = readFileSync(keyFile, 'utf8').trim();
  assert.equal(statSync(keyFile).mode & 0o777, 0o600); // your user alone can read it; no VM can
  const post = (path: string, auth: string | undefined, body: unknown, method = 'POST') =>
    fetch(`http://127.0.0.1:${cfg.port}${path}`, { method, headers: { ...(auth ? { authorization: `Bearer ${auth}` } : {}), 'content-type': 'application/json' }, body: method === 'GET' ? undefined : JSON.stringify(body) });
  const spawn = { cmd: 'spawn', args: { harness: 'fake', role: 'coder' } };

  // An agent's token, a wrong key or none: refused, and nothing happened.
  for (const auth of [tokens.of('coder'), tokens.of('orchestrator-fake'), 'wrong', undefined]) {
    assert.equal((await post('/operator', auth, spawn)).status, 401);
  }
  assert.deepEqual(store.spawned(), []);
  // The human's key opens no agent session.
  assert.equal((await post('/mcp', key, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status, 401);
  // No agent's tool list has the human's tools, not even the orchestrator's.
  for (const a of ['coder', 'orchestrator-fake']) {
    const c = await client(cfg.port, tokens.of(a));
    const names = (await c.listTools()).tools.map((t) => t.name);
    await c.close();
    for (const t of ['agents', 'pause_agent', 'resume_agent', 'drain_agent']) assert.ok(!names.includes(t), `${a} has ${t}`);
  }
  // The key is in no agent's command line, environment or standard input.
  const spec = launchSpec({ ...cfg.agents[0]!, runner: 'msb' }, cfg.port, tokens.of('coder'));
  assert.ok(!JSON.stringify(spec).includes(key));

  // With the key, every command is checked before it runs: a wrong one is answered, never obeyed.
  const run = (cmd: string, args: unknown, method = 'POST') => post('/operator', key, { cmd, args }, method);
  assert.equal((await run('status', {}, 'GET')).status, 405);
  // The unknown-command answer names every command there is: the base ones and those of #316 and #322.
  for (const c of ['status', 'spawn', 'pause', 'resume', 'send', 'cancel', 'claim', 'drain', 'remove', 'monitor_add', 'monitor_list', 'monitor_remove', 'rule_add', 'rule_list', 'rule_remove', 'goal', 'run_inspect', 'run_steer', 'run_agent', 'run_stop']) assert.ok(c in OPERATOR, c);
  assert.deepEqual(await (await run('fly', {})).json() as { ok: boolean; error: string }, { ok: false, error: `Unknown command "fly". Known: ${Object.keys(OPERATOR).join(', ')}.` }); // in the operator's own order
  assert.match((await (await run('spawn', { role: 'coder' })).json() as { error: string }).error, /harness/);
  assert.match((await (await run('pause', { name: 'coder', now: 'yes' })).json() as { error: string }).error, /now/);
  assert.match((await (await run('send', { to: 'coder', body: 'x'.repeat(8001) })).json() as { error: string }).error, /8000/);
  assert.deepEqual(await (await run('pause', { name: 'nope' })).json() as { ok: boolean; error: string }, { ok: false, error: 'No agent "nope".' });
  const fine = await (await run('status', {})).json() as { ok: boolean; data: { agents: Array<{ name: string }> } };
  assert.equal(fine.ok, true);
  assert.deepEqual(fine.data.agents.map((a: { name: string }) => a.name), ['orchestrator-fake', 'coder', 'reviewer']);
  assert.equal(store.tasks().length, 0);
});

test('last activity: a turn that hangs goes stale while it keeps running, and each tool call is the last progress', async () => {
  const c = clock();
  const { store, scheduler } = await hub({}, c.now);
  const coder = () => scheduler.progress().find((p) => p.name === 'coder')!;
  assert.equal(coder().last_activity_at, null);
  assert.equal(coder().last_progress, 'unknown');

  const a = store.createTask({ title: 'hang', spec: 'MUTTER HANG', role: 'coder', createdBy: 'human' }); // says once, then hangs
  await until(() => coder().last_activity_at !== null && store.task(a)!.prepared === 1);
  // The activity record is written at a bounded rate: wait until the row carries this activity, not for a duration.
  await until(() => (store.activity().find((x) => x.name === 'coder')?.last_activity_at ?? 0) >= coder().last_activity_at!);
  const at = coder().last_activity_at!;
  assert.equal(coder().last_progress, 'tool: task_claim');
  await advance(c, 1600); // the hub's clock, not real time: quiet for longer than stallMs
  assert.equal(coder().state, 'active'); // the turn runs on (#66: a prompt in flight is active, suspect once quiet for stallMs), and the hub's own timers do not count as life
  assert.ok(coder().quiet_ms! > 0); // quietly running, its last sign of life unchanged
  assert.equal(coder().last_activity_at, at);
  await scheduler.cancel(a, 'hung');
  assert.equal(store.activity().find((x) => x.name === 'coder')!.last_activity_at, at);

  const b = store.createTask({ title: 'ask', spec: 'ASK first', role: 'coder', createdBy: 'human' }); // ends with a tool call
  await until(() => store.task(b)!.status === 'done');
  // finish_task ends the task before the hub records that call as activity, and that record is kept to one write per
  // ACTIVITY.writeMs on a real timer: wait until the row has moved on from the hung turn's text, not just for the status.
  const row = () => store.activity().find((x) => x.name === 'coder')?.last_progress;
  await until(() => /^tool: /.test(row() ?? ''));
  const tool = coder();
  assert.ok(tool.last_activity_at! > at);
  assert.match(tool.last_progress, /^tool: (finish_task|send_message|task_claim|note_add)$/); // its last hub tool call; an idle claim turn may have followed
  assert.ok(coder().last_progress.length <= ACTIVITY.progress);
});

test('a spawned agent whose harness is gone after a restart blocks nothing: a worker with its role takes its tasks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'harness-'));
  const work = join(dir, 'work');
  mkdirSync(work);
  execFileSync('git', ['init', '-q'], { cwd: work });
  const fakeHarness = { kind: 'custom', command: fake, runner: 'local', cwd: work };
  const write = (cfg: object) => writeFileSync(join(dir, 'hub.config.json'), JSON.stringify({ db: 'hub.db', tickMs: 20, maxAttempts: 3, ...cfg }));
  const db = join(dir, 'hub.db');
  const store = new Store(db);
  write({ port: await freePort(), orchestrator: 'fake', harnesses: { fake: fakeHarness }, agents: [] });
  const first = hubProcess(dir, process.env.PATH!);
  store.send({ from: 'human', to: 'orchestrator-fake', body: 'LOGIN GOAL', taskId: null });
  // Coder-1 is not ready until its VM is; the lead then reacts to the ready message with tasks 2 and 3 (not ours).
  await until(() => store.recentMessages().some((m) => m.sender === 'hub' && m.body.startsWith('Agent coder-1 (fake, role coder) is ready')));
  await until(() => store.tasks().length === 2);
  const open = store.createTask({ title: 'open', spec: 'HANGONCE GITPART LEAD-', role: 'coder', assignee: 'coder-1', createdBy: 'human' });
  await until(() => existsSync(join(dir, 'hung.txt'))); // coder-1's turn on it is in flight
  const queued = store.createTask({ title: 'queued', spec: 'GITPART LEAD-', role: 'coder', createdBy: 'human' });
  const pinned = store.createTask({ title: 'pinned', spec: 'GITPART LEAD-', role: 'coder', assignee: 'coder-1', createdBy: 'human' });
  // Reading the config beside the running hub (CLI, MCP client) without the harness frees coder-1's tasks at once
  // (#61 closeout: without its harness it can never run again), while its running turn goes on.
  const beside = parseConfig({ db: 'hub.db', agents: [agent('other', { role: 'coder', cwd: work })] });
  restoreSpawned(beside, store);
  assert.equal(store.task(open)!.owner, null);
  assert.equal(store.task(pinned)!.assignee, null);
  await first.signal('SIGINT');
  assert.equal(store.task(open)!.status, 'ready'); // freed for any coder, and queued again by the shutdown

  // Restarted without the harness: nothing can be coder-1 any more, and nothing waits for it.
  write({ port: await freePort(), agents: [agent('other', { role: 'coder', cwd: work })] });
  const second = hubProcess(dir, process.env.PATH!);
  const mine = () => [open, queued, pinned].map((id) => store.task(id)!);
  try { await until(() => mine().every((t) => t.status === 'done')); }
  catch (e) { throw new Error(`${(e as Error).message}: ${second.stderr()}\n${JSON.stringify(store.tasks())}`); }
  // The warning came from the config read above, which forgot coder-1 at once; the restarted hub finds nothing left to say.
  assert.doesNotMatch(second.stderr(), /coder-1/);
  assert.deepEqual([open, queued, pinned].map((id) => store.task(id)!.owner), ['other', 'other', 'other']);
  assert.deepEqual([open, queued, pinned].map((id) => store.task(id)!.attempts), [0, 0, 0]); // the interrupted turn was not an attempt
  assert.equal(store.spawned().some((s) => s.name === 'coder-1'), false);
  await second.signal('SIGINT');
});

test('verify budget: 40 agents asking at once run at most the budget concurrently, and every request ends', async () => {
  const work = mkdtempSync(join(tmpdir(), 'verify-'));
  const cfg = parseConfig({ verify: { concurrency: 2, timeoutMs: 20_000 }, agents: [agent('coder', { cwd: work })] });
  const verify = new Verify(cfg);
  const log = join(work, 'runs.log');
  const agents = Array.from({ length: 40 }, (_, i) => ({ ...cfg.agents[0]!, name: `a${i}` }));
  const results = await Promise.all(agents.map((a) => verify.run(a, `echo s >> "${log}"; sleep 0.15; echo e >> "${log}"; echo done ${a.name}`)));
  // From the order of starts and ends in the log: never more than the budget at once.
  let live = 0, most = 0;
  for (const line of readFileSync(log, 'utf8').split('\n').filter(Boolean)) { live += line === 's' ? 1 : -1; most = Math.max(most, live); }
  assert.equal(most, 2); // the budget is used, and never exceeded
  assert.equal(live, 0);
  assert.ok(results.every((r) => r.status === 'done' && r.exit_code === 0 && r.output.trim().startsWith('done ')));
  assert.ok(results.some((r) => r.waited_ms > 0), 'later requests waited for a token');
  assert.deepEqual(results.map((r) => r.queue_position).sort((x, y) => x - y), [0, 0, ...Array.from({ length: 38 }, (_, i) => i + 1)]); // two at once, then 1..38 in the order asked
  assert.deepEqual(verify.counts(), { running: 0, waiting: 0, budget: 2 });
});

test('verify timeout: the hub ends a stuck run by its PID, with a reason, and nothing of it keeps running', async () => {
  const work = mkdtempSync(join(tmpdir(), 'verify-'));
  const cfg = parseConfig({ verify: { concurrency: 1, timeoutMs: 600 }, agents: [agent('coder', { cwd: work })] });
  const verify = new Verify(cfg);
  const a = cfg.agents[0]!;
  const r = await verify.run(a, 'echo started; sleep 30 & echo $! > sleep.pid; wait');
  assert.equal(r.status, 'timeout');
  assert.equal(r.exit_code, null);
  assert.match(r.reason!, /ended by the hub after verify\.timeoutMs \(600ms\)/);
  assert.match(r.output, /started/);
  // The pid file is now in tmpdir, not in work; read it from there.
  // We need to find the pid file that was used. Since we can't easily know the exact path,
  // we'll check that the process is gone by looking for sleep.pid instead.
  const sleepPid = Number(readFileSync(join(work, 'sleep.pid'), 'utf8'));
  await until(() => { try { process.kill(sleepPid, 0); return false; } catch { return true; } }); // and the child it ran
  // A refused request: the hub is stopping.
  verify.stop();
  await assert.rejects(verify.run(a, 'echo never'), /shutting down/);
});

test('verify tool: runs in the agent\'s work directory under the budget, the board shows it, and nothing else runs commands', async () => {
  const work = mkdtempSync(join(tmpdir(), 'verify-'));
  const { cfg, store, tokens, verify } = await hub({ ...led, agents: [agent('coder', { cwd: work })], verify: { concurrency: 1, timeoutMs: 20_000 } });
  const coder = await client(cfg.port, tokens.of('coder'));
  const tools = (await coder.listTools()).tools.map((t) => t.name);
  assert.ok(tools.includes('verify'));
  // No other tool takes a command: verify is the only way to run a test suite through the hub.
  for (const t of (await coder.listTools()).tools.filter((t) => t.name !== 'verify')) {
    const props = Object.keys((t.inputSchema as { properties?: Record<string, unknown> }).properties ?? {});
    assert.ok(!props.some((p) => /^(command|cmd|script|shell)$/.test(p)), `${t.name} takes a command`);
  }
  const r = JSON.parse(((await coder.callTool({ name: 'verify', arguments: { command: 'pwd > where.txt && echo "$(cat where.txt) ok"' } })).content as { text: string }[])[0]!.text) as { status: string; exit_code: number; output: string };
  assert.equal(r.status, 'done');
  assert.equal(r.exit_code, 0);
  assert.ok(r.output.startsWith(work), r.output); // its own work directory
  assert.ok(r.output.trim().endsWith('ok'), r.output);
  const boardText = ((await coder.callTool({ name: 'board', arguments: {} })).content as { text: string }[])[0]!.text;
  assert.match(boardText, /VERIFY RUNS: 0 running, 0 waiting \(budget 1\)\./);
  // Waiting is visible: a second request queues behind a running one.
  const slow = coder.callTool({ name: 'verify', arguments: { command: 'sleep 1; echo slow' } });
  await until(() => verify.counts().running === 1);
  const lead = await client(cfg.port, tokens.of('orchestrator-fake'));
  assert.match(((await lead.callTool({ name: 'board', arguments: {} })).content as { text: string }[])[0]!.text, /VERIFY RUNS: 1 running, 0 waiting \(budget 1\)\./);
  const queued = verify.run(cfg.agents[0]!, 'echo queued');
  assert.equal(verify.counts().waiting, 1);
  const [slowR, queuedR] = await Promise.all([slow, queued]);
  assert.match(((slowR.content as { text: string }[])[0]!.text), /"status": "done"/);
  assert.equal(queuedR.queue_position, 1);
  assert.ok(queuedR.waited_ms > 0);
  await coder.close(); await lead.close();
});

test('verify config: the budget defaults to half the host\'s cores (at least one) and can be set', () => {
  const d = parseConfig({ agents: [agent('coder')] });
  assert.equal(d.verify.concurrency, Math.max(1, Math.floor(cpus().length / 2)));
  assert.equal(d.verify.timeoutMs, 10 * 60_000);
  const set = parseConfig({ agents: [agent('coder')], verify: { concurrency: 3, timeoutMs: 1000 } });
  assert.deepEqual(set.verify, { concurrency: 3, timeoutMs: 1000 });
  assert.throws(() => parseConfig({ agents: [agent('coder')], verify: { concurrency: 0 } }));
});

finishFile();

// --- Quota failover (#394): a provider over quota pauses its harness and hands the work to another ---

test('provider faults are told from the error text: quota and rate limits, sign-in failures, and nothing else', () => {
  assert.equal(providerFault('agent exited (1): Error: 429 {"error":{"type":"rate_limit_error"}}'), 'over quota');
  assert.equal(providerFault('429 Token Plan usage limit reached'), 'over quota');
  assert.equal(providerFault('Rate limit reached for gpt-5, please retry later'), 'over quota');
  assert.equal(providerFault('insufficient_user_quota: balance exhausted'), 'over quota');
  assert.equal(providerFault('Error: 401 Incorrect API key provided'), 'sign-in error');
  assert.equal(providerFault('Authentication required: run kimi login'), 'sign-in error');
  assert.equal(providerFault('agent exited (3)'), null);
  assert.equal(providerFault('session/prompt timed out'), null);
  assert.equal(providerFault('VM coder does not start: error: incomplete creation'), null);
  // Only the provider's own words (#461): a disk quota, a bare status number, an overload, a PR number.
  assert.equal(providerFault('Error: disk quota exceeded while writing the object store'), null);
  assert.equal(providerFault('exit 429'), null);
  assert.equal(providerFault('merged PR #403 and closed #429'), null);
  assert.equal(providerFault('529 overloaded, retry later'), null);
  assert.equal(providerFault('Error: 401 Incorrect API key provided'), 'sign-in error');
  assert.equal(providerFault('HTTP 403 {"message":"Forbidden"}'), 'sign-in error');
  assert.equal(providerFault('task 401 could not be collected'), null);
});

test('a quota fault pauses the agents on that provider, not the whole harness kind: on pi, GLM and MiniMax are two providers', async () => {
  const glm = agent('coder-glm', { kind: 'pi', model: 'zai/glm-5.4', role: 'coder' });
  const mm = agent('coder-mm', { kind: 'pi', model: 'minimax/MiniMax-M4', role: 'coder' });
  const { store, scheduler } = await hub({ agents: [glm, mm], quotaCooldownMs: 10_000 });
  const a = store.createTask({ title: 'x', spec: 'QUOTA', role: 'coder', createdBy: 'human' });
  await until(() => store.task(a)!.status === 'done');
  const row = (name: string) => scheduler.progress().find((p) => p.name === name)!;
  assert.match(row('coder-glm').state, /^zai over quota, resumes in \d+ min$/);
  assert.doesNotMatch(row('coder-mm').state, /quota/); // another provider on the same kind: not paused
  assert.equal(toHuman(store).filter(([, b]) => b.includes('coder-glm: zai over quota')).length, 1);
  assert.equal(store.quotaOf('coder-glm')!.provider, 'zai');
  assert.equal(store.quotaOf('coder-mm'), null);
});

test('the cool-off outlives a restart: a hub that starts again finds the pause, with the time left, and does not tell the human again', async () => {
  const c = clock();
  const one = agent('coder-one', { kind: 'pi', role: 'coder' });
  const other = agent('coder-mm', { kind: 'custom', role: 'coder' });
  const { store, cfg, tokens, scheduler } = await hub({ agents: [one, other], quotaCooldownMs: 20 * 60_000 }, c.now);
  // coder-mm is kept busy until coder-one has hit the quota: whichever claims first is otherwise a race.
  const busy = store.createTask({ title: 'hold', spec: 'HANG', role: 'coder', assignee: 'coder-mm', createdBy: 'human' });
  await until(() => store.task(busy)!.status === 'running');
  const a = store.createTask({ title: 'x', spec: 'QUOTA', role: 'coder', createdBy: 'human' });
  await until(() => /over quota/.test(scheduler.progress().find((p) => p.name === 'coder-one')!.state));
  await scheduler.cancel(busy, 'free');
  await until(() => store.task(a)!.status === 'done');
  await advance(c, 5 * 60_000);
  const notices = toHuman(store).length;
  // The restart: the old scheduler is let to finish stopping (a crash leaves nothing running), then a new one over the same database, as `npm start` makes one.
    await scheduler.stop();
  const again = new Scheduler(cfg, store, tokens, undefined, c.now);
  again.start();
  try {
    const row = again.progress().find((p) => p.name === 'coder-one')!;
    assert.match(row.state, /^pi over quota, resumes in 15 min$/);
    const turns = store.turnsLastHour('coder-one');
    await advance(c, 60_000); // the hub's clock: a minute of passes, not a real sleep
    assert.equal(store.turnsLastHour('coder-one'), turns); // still paused
    assert.equal(toHuman(store).length, notices); // no second notice
    // The cool-off ends by itself on the restarted hub too, and the record goes with it.
    await advance(c, 16 * 60_000);
    await until(() => !/over quota/.test(again.progress().find((p) => p.name === 'coder-one')!.state));
    assert.equal(store.quotaOf('coder-one'), null);
  } finally { again.stop(); }
});

test('a turn that fails on quota pauses that harness, re-offers the task to another harness, and tells the human once', async () => {
  const zai = agent('coder-zai', { kind: 'pi', role: 'coder' }); // a harness label of its own, through its kind
  const mm = agent('coder-mm', { kind: 'custom', role: 'coder' });
  const { store, scheduler, cfg } = await hub({ agents: [zai, mm], quotaCooldownMs: 10_000 });
  const a = store.createTask({ title: 'x', spec: 'QUOTA', role: 'coder', createdBy: 'human' });
  await until(() => store.task(a)!.status === 'done');
  // The work finished on the other harness, and the failing attempt cost the task nothing.
  assert.equal(store.task(a)!.summary, 'recovered');
  assert.equal(store.task(a)!.owner, 'coder-mm');
  assert.equal(store.task(a)!.reoffered_from, 'coder-zai');
  assert.equal(store.task(a)!.attempts, 0);
  const row = (name: string) => scheduler.progress().find((p) => p.name === name)!;
  assert.match(row('coder-zai').state, /^pi over quota, resumes in \d+ min$/);
  assert.doesNotMatch(row('coder-mm').state, /quota/);
  // The human hears of it once, with the way to resume; more time passes, no more attempts and no more notices.
  const notices = () => toHuman(store).filter(([, b]) => b.includes('coder-zai: pi over quota'));
  assert.equal(notices().length, 1);
  assert.match(notices()[0]![1]!, /resumes about \d\d:\d\d; open work is re-offered to another harness\.\nThe error: .*429.*usage limit/s);
  assert.match(notices()[0]![1]!, /To resume now: npm run cli -- resume coder-zai/);
  const turns = store.turnsLastHour('coder-zai');
  await pause(400);
  assert.equal(store.turnsLastHour('coder-zai'), turns); // paused: no retry on the dry provider
  assert.equal(notices().length, 1);
  // Resume ends the cool-off at once.
  scheduler.resume('coder-zai');
  assert.doesNotMatch(row('coder-zai').state, /quota/);
  assert.equal(cfg.quotaCooldownMs, 10_000);
});

test('every agent of the harness is paused for the cool-off, which ends by itself; work nobody took comes back to it', async () => {
  const one = agent('coder-one', { kind: 'pi', role: 'coder' });
  const two = agent('coder-two', { kind: 'pi', role: 'reviewer' });
  const other = agent('coder-mm', { kind: 'custom', role: 'coder' });
  const c = clock();
  const { store, scheduler, cfg } = await hub({ coordination: { routing: 'push' }, agents: [one, two, other], quotaCooldownMs: 20 * 60_000 }, c.now);
  const row = (name: string) => scheduler.progress().find((p) => p.name === name)!;
  // The first coder on the dry harness fails; its whole harness pauses, the other harness finishes the work.
  const a = store.createTask({ title: 'x', spec: 'QUOTA', role: 'coder', createdBy: 'human' });
  await until(() => store.task(a)!.status === 'done');
  assert.equal(store.task(a)!.owner, 'coder-mm');
  assert.match(row('coder-two').state, /^pi over quota, resumes in 20 min$/); // the same harness, though it never failed
  assert.doesNotMatch(row('coder-mm').state, /quota/);
  assert.equal(toHuman(store).filter(([, b]) => b.startsWith('coder-one, coder-two: pi over quota')).length, 1);
  // Time passes on the hub's clock, not for real: still paused, with less to wait.
  await advance(c, 10 * 60_000);
  assert.match(row('coder-one').state, /^pi over quota, resumes in 10 min$/);
  await advance(c, 9 * 60_000);
  assert.match(row('coder-two').state, /^pi over quota, resumes in 1 min$/);
  // The cool-off ends by itself: both are back, said in the events, and nothing more reaches the human.
  await advance(c, 2 * 60_000);
  await until(() => !row('coder-one').state.includes('quota') && !row('coder-two').state.includes('quota'));
  assert.equal(store.allEvents().filter((e) => e.kind === 'decision' && e.summary === 'resumed after over quota').length, 2);
  assert.equal(toHuman(store).filter(([, b]) => b.includes('over quota')).length, 1);
  // A task only the dry harness can do is re-offered, but nobody may take it from its own agent: after the cool-off it is its own again.
  rmSync(quotaMarker(cfg.port), { force: true });
  const b = store.createTask({ title: 'y', spec: 'QUOTA', role: 'reviewer', createdBy: 'human' });
  await until(() => /over quota/.test(row('coder-two').state));
  assert.equal(store.task(b)!.status, 'ready');
  assert.equal(store.task(b)!.reoffered_from, 'coder-two');
  await advance(c, 21 * 60_000);
  await until(() => store.task(b)!.status === 'done');
  assert.equal(store.task(b)!.owner, 'coder-two');
  assert.equal(store.task(b)!.summary, 'recovered');
});
