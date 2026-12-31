// The profiles area of the hub's tests, moved from test/hub.test.ts (#369) onto the shared harness.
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
ports.next = 3100; // this file's ports for hubs run as their own process


test('a profile chosen with spawn_agent is prompt text only, shown as id, name and mission, and kept across a restart', async () => {
  const profiles = {
    'cautious-maintainer': { name: 'Cautious maintainer', mission: 'Keep the code working', working_style: 'Small steps, a test for each' },
    'experimental-profiler': { name: 'Experimental profiler', mission: 'Find out what is slow', working_style: 'Try boldly' },
  };
  const { cfg, store, tokens, scheduler } = await hub({ ...led, profiles, agents: [agent('coder'), agent('reviewer')], maxTurnsPerHour: 0 });
  const lead = await client(cfg.port, tokens.of('orchestrator-fake'));
  const call = (name: string, args: Record<string, unknown>) => lead.callTool({ name, arguments: args });
  const names = async (token: string) => (await (await client(cfg.port, token)).listTools()).tools.map((t) => t.name).sort();

  // Tools see the id, name and mission; the working style is for the agent's prompt.
  const status = JSON.parse(((await call('status', {})).content as { text: string }[])[0]!.text) as { profiles: unknown[] };
  assert.deepEqual(status.profiles, [
    { id: 'cautious-maintainer', name: 'Cautious maintainer', mission: 'Keep the code working' },
    { id: 'experimental-profiler', name: 'Experimental profiler', mission: 'Find out what is slow' },
  ]);

  // Two coders on one harness, one with a profile: the same agent in every way but its name and the profile id.
  assert.ok(!(await call('spawn_agent', { harness: 'fake', role: 'coder', profile: 'cautious-maintainer' })).isError);
  assert.ok(!(await call('spawn_agent', { harness: 'fake', role: 'coder' })).isError);
  const spawned = () => cfg.agents.filter((a) => a.harness && !a.orchestrator);
  await until(() => spawned().length === 2);
  const [mine, plain] = spawned();
  assert.equal(mine!.name, 'coder-1');
  assert.deepEqual({ profile: mine!.profile }, { profile: 'cautious-maintainer' });
  const settings = ({ name, profile, ...rest }: { name: string; profile?: string } & Record<string, unknown>) => rest;
  assert.deepEqual(settings(mine!), settings(plain!));
  assert.deepEqual(await names(tokens.of('coder-1')), await names(tokens.of('coder-2')));
  assert.equal(scheduler.progress().find((a) => a.name === 'coder-1')!.profile, 'cautious-maintainer');
  assert.equal(scheduler.progress().find((a) => a.name === 'coder-2')!.profile, null);

  // The profile is part of what is remembered about a spawned agent, so a restart gives the agent its mission again.
  assert.deepEqual(store.spawned().map((s) => [s.name, s.profile]), [['coder-1', 'cautious-maintainer'], ['coder-2', null]]);
  // The profile's content is recorded with the agent, so a later edit of the profile is told apart from what it was given.
  // Hashed as the config parses it, defaults included.
  assert.deepEqual(store.spawned().map((s) => s.profile_hash), [profileHash(parseConfig({ ...led, profiles }).profiles['cautious-maintainer']!), null]);
  const restarted = parseConfig({ db: cfg.db, ...led, profiles, agents: [agent('coder'), agent('reviewer')] });
  restoreSpawned(restarted, store);
  assert.equal(restarted.agents.find((a) => a.name === 'coder-1')!.profile, 'cautious-maintainer');
  assert.equal('profile' in restarted.agents.find((a) => a.name === 'coder-2')!, false);
  // A profile edited since the spawn: the agent keeps it, gets the new text in its next new session, and that is said once.
  const edited = parseConfig({ db: cfg.db, ...led, profiles: { ...profiles, 'cautious-maintainer': { ...profiles['cautious-maintainer']!, mission: 'Keep it working, above all' } }, agents: [agent('coder'), agent('reviewer')] });
  const noted: string[] = [];
  const note = console.warn;
  console.warn = (m: string) => { noted.push(m); };
  try { restoreSpawned(edited, store); } finally { console.warn = note; }
  assert.equal(edited.agents.find((a) => a.name === 'coder-1')!.profile, 'cautious-maintainer');
  assert.deepEqual(noted, ['[hub] coder-1: profile "cautious-maintainer" changed since it was spawned; its next new task gets the new text']);
  // A profile that left the config is not invented: the agent comes back without one, and says so.
  const gone = parseConfig({ db: cfg.db, ...led, profiles: { 'experimental-profiler': profiles['experimental-profiler'] }, agents: [agent('coder'), agent('reviewer')] });
  const warned: string[] = [];
  const warn = console.warn;
  console.warn = (m: string) => { warned.push(m); };
  try { restoreSpawned(gone, store); } finally { console.warn = warn; }
  assert.equal('profile' in gone.agents.find((a) => a.name === 'coder-1')!, false);
  assert.deepEqual(warned, [`[hub] coder-1 has no profile "cautious-maintainer" any more; it continues without one`]);

  // An unknown profile is refused, and so is a profile that claims more than text.
  assert.ok((await call('spawn_agent', { harness: 'fake', role: 'coder', profile: 'no-such-profile' })).isError);
  assert.equal(scheduler.progress().length, 5);
  assert.throws(() => parseConfig({ profiles: { p: { name: 'p', mission: 'm', command: ['sh'] } } }), /command/);
  assert.throws(() => parseConfig({ profiles: { p: { name: 'p', mission: 'm', secrets: {} } } }), /secrets/);
  assert.throws(() => parseConfig({ ...led, profiles, agents: [agent('coder', { profile: 'no-such-profile' })] }), /profile/);
});

test('an agent or harness that names a profile that does not exist is refused at config load, one line per problem', async () => {
  assert.throws(() => parseConfig({ ...led, agents: [agent('coder', { profile: 'ghost' })] }),
    (e: Error) => e.message === `Invalid config:\n  : ${PROFILE_HELP('agent "coder"', 'ghost')}`);
  const two = parseConfig.bind(null, { ...led, agents: [agent('coder', { profile: 'ghost' })],
    harnesses: { ...led.harnesses, bold: { ...led.harnesses.fake, profile: 'ghost' }, quick: { ...led.harnesses.fake, profile: 'vivid' } } });
  assert.throws(two, (e: Error) => e.message === `Invalid config:\n  : ${PROFILE_HELP('agent "coder"', 'ghost')}\n  : ${PROFILE_HELP('harness "bold"', 'ghost')}\n  : ${PROFILE_HELP('harness "quick"', 'vivid')}`);
  // The hub and the CLI say the same and do nothing else.
  const dir = mkdtempSync(join(tmpdir(), 'profiles-'));
  writeFileSync(join(dir, 'hub.config.json'), JSON.stringify({ ...led, db: 'hub.db', agents: [agent('coder', { profile: 'ghost' })] }));
  const run = hubProcess(dir, process.env.PATH!);
  await exitsSoon(run);
  await until(() => run.stderr().endsWith('\n'));
  assert.equal(run.code(), 1);
  assert.ok(run.stderr().includes(PROFILE_HELP('agent "coder"', 'ghost')), run.stderr());
  assert.equal(existsSync(join(dir, 'hub.db')), false); // nothing was opened
  const cli = spawnSync(process.execPath, [fileURLToPath(new URL('../hub/cli.ts', import.meta.url)), 'status'],
    { env: { ...process.env as Record<string, string>, HUB_CONFIG: join(dir, 'hub.config.json') }, encoding: 'utf8' });
  assert.equal(cli.status, 1);
  assert.ok(cli.stderr.includes(PROFILE_HELP('agent "coder"', 'ghost')), cli.stderr);
  // Existing configurations work unchanged, and a harness's profile is what a spawned agent gets.
  const cfg = parseConfig({ ...led, profiles: { cautious: { name: 'Cautious maintainer', mission: 'change little' } },
    harnesses: { ...led.harnesses, slow: { ...led.harnesses.fake, profile: 'cautious' } } });
  assert.deepEqual(cfg.profiles.cautious, { name: 'Cautious maintainer', mission: 'change little', working_style: '', communication: '', expertise: [] });
  assert.equal(cfg.agents.find((a) => a.name === 'coder')?.profile, undefined);
  assert.equal(agentFromHarness(cfg, 'slow', 'coder-9', 'coder').profile, 'cautious');
});

test('a profile is in the first prompt of a new session only: a changed one applies to the next new task, which never continues an earlier session', async () => {
  const db = join(mkdtempSync(join(tmpdir(), 'profiles-')), 'hub.db');
  const conf = (v: number) => ({ ...led, port: ports.take(), db, tickMs: 20, agents: [agent('coder', { profile: 'cautious' })],
    profiles: { cautious: { name: 'Cautious maintainer', mission: `PROFILEV${v}: change as little as possible`, workingStyle: 'tests first' } } });
  const start = async (raw: object) => {
    const cfg = parseConfig(raw);
    const store = new Store(cfg.db);
    const tokens = new Tokens(cfg.agents.map((a) => a.name));
    const orch = new Scheduler(cfg, store, tokens);
    const http = await startServer({ cfg, store, tokens, scheduler: orch, fleet: new Fleet(cfg, store, tokens, orch), bots: new Bots() });
    orch.start();
    after(async () => { await orch.stop().catch(() => {}); http.closeAllConnections(); http.close(); }); // these stop a hub on a closed database
    return { store, stop: async () => { await orch.stop(); http.closeAllConnections(); http.close(); store.close(); } };
  };
  const first = await start(conf(1));
  const a = first.store.createTask({ title: 'PROFILE ask', spec: 'spec', role: 'coder', createdBy: 'human' });
  await until(() => toHuman(first.store).some(([, b]) => b === 'asking: new PROFILEV1'))
  assert.equal(first.store.task(a)!.status, 'waiting');
  await first.stop();
  // The profile changed. The waiting task goes on in the session it started: its mail turn carries the profile that
  // session began with, and nothing of the new one reaches it.
  const second = await start(conf(2));
  second.store.send({ from: 'human', to: 'coder', body: 'go on', taskId: a, replyTo: 1 }); // the answer to what the task waits for
  await until(() => second.store.task(a)!.status === 'done')
  assert.equal(second.store.task(a)!.summary, 'load PROFILEV1');
  // The next tasks start new sessions, with the profile as it is now.
  const b = second.store.createTask({ title: 'PROFILE check', spec: 'check', role: 'coder', createdBy: 'human' });
  await until(() => second.store.task(b)!.status === 'done');
  assert.equal(second.store.task(b)!.summary, 'new PROFILEV2');
  const c = second.store.createTask({ title: 'PROFILE check again', spec: 'check', role: 'coder', createdBy: 'human' });
  await until(() => second.store.task(c)!.status === 'done');
  assert.equal(second.store.task(c)!.summary, 'new PROFILEV2'); // a new session again, not the one of task b
  await second.stop();
});

test('two agents with different profiles get their own profile text in the task prompt', async () => {
  const h = await hub({
    profiles: {
      'alpha': { name: 'Alpha', mission: 'Build fast', workingStyle: 'Iterate quickly' },
      'beta': { name: 'Beta', mission: 'Build correctly', workingStyle: 'Test first' },
    },
    agents: [
      agent('coder-alpha', { profile: 'alpha', role: 'coder' }),
      agent('coder-beta', { profile: 'beta', role: 'coder' }),
    ],
  });
  const { store } = h;

  store.createTask({ title: 'build alpha', spec: 'PROFILE-TEST alpha', role: 'coder', createdBy: 'hub' });
  store.createTask({ title: 'build beta', spec: 'PROFILE-TEST beta', role: 'coder', createdBy: 'hub' });

  // Wait for both agents to finish their tasks
  const deadline = Date.now() + 15000;
  const results: Record<string, string> = {};
  while (Date.now() < deadline) {
    const tasks = store.tasks();
    const done = tasks.filter((t) => t.status === 'done');
    for (const t of done) {
      if (!results[t.id]) results[t.id] = t.summary ?? '';
    }
    if (Object.keys(results).length >= 2) break;
    await settle();
  }

  assert.equal(Object.keys(results).length, 2, 'both tasks should be done');
  const summaries = Object.values(results);
  // Each agent should have its own profile text
  const alphaResult = summaries.find((s) => s.includes('profile name=Alpha'));
  const betaResult = summaries.find((s) => s.includes('profile name=Beta'));
  assert.ok(alphaResult, `expected one task with Alpha profile, got: ${summaries.join('; ')}`);
  assert.ok(betaResult, `expected one task with Beta profile, got: ${summaries.join('; ')}`);
  // Verify mission text is correct
  assert.ok(alphaResult!.includes('mission=Build fast'), 'Alpha mission should be in prompt');
  assert.ok(betaResult!.includes('mission=Build correctly'), 'Beta mission should be in prompt');
});

test('a profile reaches the agent on the mail turn that resumes its task, not only the first task prompt', async () => {
  const { store } = await hub({
    profiles: { 'alpha': { name: 'Alpha', mission: 'Build fast', workingStyle: 'Iterate quickly' } },
    agents: [agent('coder', { profile: 'alpha' }), agent('reviewer')],
  });
  const a = store.createTask({ title: 'PROFILE-MAIL', spec: 'PROFILE-MAIL', role: 'coder', createdBy: 'human' });
  await until(() => store.task(a)!.status === 'done');
  assert.equal(store.task(a)!.summary, 'mail-turn profile name=Alpha');
});

test('list_profiles shows available profiles', async () => {
  const { cfg, store, tokens } = await hub({
    profiles: {
      'alpha': { name: 'Alpha', mission: 'Build fast', workingStyle: 'Iterate quickly' },
      'beta': { name: 'Beta', mission: 'Build correctly', workingStyle: 'Test first' },
    },
    agents: [agent('coder', { profile: 'alpha' })],
  });

  const coder = await client(cfg.port, tokens.of('coder'));
  const result = await coder.callTool({ name: 'list_profiles', arguments: {} });
  assert.equal(result.isError, undefined);
  const profiles = JSON.parse((result.content as { text: string }[])[0]!.text);
  assert.equal(profiles.length, 2);
  assert.ok(profiles.some((p: { id: string; name: string }) => p.id === 'alpha' && p.name === 'Alpha'));
  assert.ok(profiles.some((p: { id: string; name: string }) => p.id === 'beta' && p.name === 'Beta'));
  await coder.close();
});

finishFile();
