// The core area of the hub's tests, moved from test/hub.test.ts (#369) onto the shared harness.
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
import { agentFromHarness, parseConfig, budgetLimits, profileHash, routingFor, routingOf } from '../hub/config.ts';
import { nextCron, parseAt, parseCron, parseDuration } from '../hub/cron.ts';
import { runLoginLive, skippedLogin } from './login-live.ts';
import { heartbeatStatus, leadRules, nextHeartbeat, Scheduler } from '../hub/scheduler.ts';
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
ports.next = 3900; // this file's ports for hubs run as their own process


test('works when the agent process is stopped between turns', async () => {
  const { store } = await hub({ idleStopMs: 0 });
  const a = store.createTask({ title: 'build', spec: 'ASK first', role: 'coder', createdBy: 'human' });
  await until(() => store.task(a)!.status === 'done');
});

test('a committed finish_task survives an immediate hub exit without redelivery', async () => {
  const { store, scheduler } = await hub();
  const a = store.createTask({ title: 'x', spec: 'FINISH-HANG', role: 'coder', createdBy: 'human' });
  await until(() => store.task(a)!.prepared === 1);
  store.send({ from: 'human', to: 'coder', body: 'do it', taskId: null });
  await until(() => store.task(a)!.status === 'done');
  await scheduler.stop(); // right after the finish was committed, with the turn still hanging
  assert.equal(store.task(a)!.summary, 'finished, still hanging');
  assert.equal(store.hasUnread('coder'), false); // the mail it acted on is settled, even though its turn was cut off
});

test('rooms: unread is kept per agent and per room, survives a restart, and is cleared by reading', async () => {
  const { store, cfg, tokens } = await hub({ agents: [agent('coder'), agent('reviewer'), agent('planner')] });
  const call = async (who: string, name: string, args: Record<string, unknown>) => {
    const c = await client(cfg.port, tokens.of(who));
    const r = await c.callTool({ name, arguments: args });
    await c.close();
    const text = (r.content as { text: string }[])[0]!.text;
    return { error: !!r.isError, text, data: text.startsWith('[') || text.startsWith('{') ? JSON.parse(text) : null };
  };
  const unread = (room: string, who: string) => store.unread(room, who);
  assert.equal((await call('coder', 'room_open', { name: 'dev', members: ['reviewer', 'planner'] })).error, false);
  assert.equal((await call('coder', 'room_open', { name: 'solo', members: ['reviewer'] })).error, false);
  assert.match((await call('planner', 'room_post', { room: 'solo', body: 'not a member' })).text, /not a member/); // the sender comes from its token
  const run = async (spec: string) => {
    const id = store.createTask({ title: 'post', spec, role: 'coder', createdBy: 'human' });
    await until(() => store.task(id)!.status === 'done');
  };
  await run('ROOM-POST dev plain post, no mention'); // pull delivery: nobody is woken
  await run('ROOM-POST dev @reviewer second');
  await until(() => store.roomSize('dev') === 3); // reviewer's mention turn read the room and threaded its correction
  await until(() => !store.hasUnread('reviewer')); // and its turn is over
  assert.ok(unread('dev', 'planner') >= 2); // planner was not woken and has not read
  assert.equal(unread('solo', 'reviewer'), 0);
  assert.ok(unread('dev', 'coder') >= 2); // the author's own posts are unread until it reads
  const all = store.history('dev', 'coder').length; // coder itself reads through history(): nothing is unread for it, others keep theirs
  assert.equal(unread('dev', 'coder'), 0);
  assert.equal(unread('dev', 'planner'), all);
  assert.deepEqual((await call('planner', 'room_list', {})).data, { rooms: [{ name: 'dev', unread: all, policy: 'all' }] });
  // Pagination with `since` delivers nothing twice, and reading a room one is not in is refused.
  const [first, second] = store.history('dev', 'planner');
  assert.deepEqual(store.history('dev', 'planner', first!.id).map((q) => q.id).slice(0, 1), [second!.id]);
  assert.equal(store.history('dev', 'planner', 0, 1).length, 1);
  assert.equal(store.history('dev', 'planner', store.history('dev', 'planner').at(-1)!.id).length, 0);
  assert.equal(unread('dev', 'planner'), 0); // it read to the end, page by page or not
  assert.match((await call('planner', 'room_history', { room: 'solo', since: 0 })).text, /not a member/);
  // A late joiner fetches the history after a restart, and the cursors are still there.
  const later = new Store(cfg.db);
  assert.equal(later.unread('dev', 'reviewer'), 1); // its own correction counts until it reads again, as for every author
  assert.equal(later.history('dev', 'reviewer').length, all);
  later.close();
});

test('the worker prompt asks for inbox checks mid-task', async () => {
  const { store } = await hub();
  const a = store.createTask({ title: 'x', spec: 'RULESCHECK', role: 'coder', createdBy: 'human' });
  await until(() => ['done', 'failed'].includes(store.task(a)!.status));
  assert.equal(store.task(a)!.status, 'done');
});

test('a peer that never replies does not block the task', async () => {
  const { store } = await hub({ replyTimeoutMs: 200 });
  const a = store.createTask({ title: 'x', spec: 'SILENT', role: 'coder', createdBy: 'human' });
  await until(() => store.task(a)!.status === 'done');
  assert.equal(store.task(a)!.summary, 'went ahead alone');
});

test('a kimi agent gets a model name from login, and is refused without one', () => {
  const kimi = (env: object) => ({ orchestrator: 'k', harnesses: { k: { kind: 'kimi', env, secrets: { KIMI_MODEL_API_KEY: { store: 'kimi', hosts: ['api.moonshot.ai'] } } } } });
  assert.throws(() => parseConfig(kimi({})), /KIMI_MODEL_NAME/);
  parseConfig(kimi({ KIMI_MODEL_NAME: 'm' }));

  const dir = mkdtempSync(join(tmpdir(), 'kimi-'));
  writeFileSync(join(dir, 'msb'), '#!/bin/sh\n[ "$2" != set ] || cat > /dev/null\n');
  chmodSync(join(dir, 'msb'), 0o755);
  writeFileSync(join(dir, 'hub.config.json'), JSON.stringify({ orchestrator: 'c', harnesses: { c: { kind: 'claude' } } }));
  const out = execSync(`"${process.execPath}" "${fileURLToPath(new URL('../hub/cli.ts', import.meta.url))}" login kimi`,
    { env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, HUB_CONFIG: join(dir, 'hub.config.json') }, encoding: 'utf8', input: 'value', stdio: 'pipe' });
  const harness = JSON.parse(`{${out.split('\n').find((l) => l.startsWith('"kimi"'))}}`);
  assert.ok(harness.kimi.env.KIMI_MODEL_NAME);
  parseConfig({ orchestrator: 'kimi', harnesses: harness });
});

test('login gives the key to a harness of its kind that has none, instead of a second harness beside it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'keyless-'));
  writeFileSync(join(dir, 'msb'), '#!/bin/sh\n[ "$2" != set ] || cat > /dev/null\n');
  chmodSync(join(dir, 'msb'), 0o755);
  const login = (harnesses: object) => {
    writeFileSync(join(dir, 'hub.config.json'), JSON.stringify({ orchestrator: 'kimi', harnesses }));
    return execSync(`"${process.execPath}" "${fileURLToPath(new URL('../hub/cli.ts', import.meta.url))}" login kimi`,
      { env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, HUB_CONFIG: join(dir, 'hub.config.json') }, encoding: 'utf8', input: 'value', stdio: 'pipe' });
  };
  const secret = '"secrets": {"KIMI_MODEL_API_KEY":{"store":"kimi","hosts":["api.moonshot.ai"]}}';

  // With a model name of its own, only the key is missing.
  const out = login({ kimi: { kind: 'kimi', env: { KIMI_MODEL_NAME: 'mine' } } });
  assert.ok(out.includes(`To use it, add to harness "kimi" in your config:\n\n  ${secret}`), out);
  assert.ok(!out.includes('kimi-2') && !out.includes('add under "harnesses"'), out);

  // A harness with only an unrelated secret is keyless too: the hub's start check refuses it, so the key goes in beside that secret.
  const unrelated = '{"store":"other","hosts":["x.com"]}';
  const out3 = login({ kimi: { kind: 'kimi', env: { KIMI_MODEL_NAME: 'mine' }, secrets: { OTHER_TOKEN: { store: 'other', hosts: ['x.com'] } } } });
  assert.ok(out3.includes(`To use it, add to harness "kimi" in your config:\n\n  "secrets": {"OTHER_TOKEN":${unrelated},"KIMI_MODEL_API_KEY":{"store":"kimi","hosts":["api.moonshot.ai"]}}`), out3);
  assert.ok(!out3.includes('kimi-2') && !out3.includes('add under "harnesses"'), out3);

  // Without one, the model name comes with the key, and what it prints makes a config the hub accepts.
  const out2 = login({ kimi: { kind: 'kimi' } });
  assert.ok(out2.includes(`To use it, add to harness "kimi" in your config:\n\n  "env": {"KIMI_MODEL_NAME":"kimi-k3"},\n  ${secret}`), out2);
  const entries = out2.split('\n').filter((l) => l.startsWith('  "')).map((l) => l.trim().replace(/,$/, '')).join(',');
  const config = { orchestrator: 'kimi', harnesses: { kimi: { kind: 'kimi', ...JSON.parse(`{${entries}}`) } } };
  parseConfig(config);
  assert.deepEqual(missingKeys(keyUsers(parseConfig(config)), new Set(['kimi'])), []);
});

test('login claude on the API-key setup keeps the API key, and status agrees', () => {
  const dir = mkdtempSync(join(tmpdir(), 'apikey-'));
  const bin = (name: string, script: string) => {
    writeFileSync(join(dir, name), `#!/bin/sh\n${script}\n`);
    chmodSync(join(dir, name), 0o755);
  };
  bin('msb', `echo "$*" >> "${dir}/calls"\n[ "$2" != set ] || cat > /dev/null`);
  bin('claude', 'true');
  bin('pi', 'exit 1');
  writeFileSync(join(dir, 'hub.config.json'), JSON.stringify({ orchestrator: 'claude', harnesses: { claude: {
    kind: 'claude', secrets: { ANTHROPIC_API_KEY: { store: 'claude', hosts: ['api.anthropic.com'] } } } } }));
  const cli = (...args: string[]) => spawnSync(process.execPath, [fileURLToPath(new URL('../hub/cli.ts', import.meta.url)), ...args],
    { env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, HUB_CONFIG: join(dir, 'hub.config.json') }, encoding: 'utf8', input: 'value' });
  const row = (provider: string) =>
    new RegExp(`'${provider}'\\s*│\\s*'([^']*)'\\s*│\\s*'([^']*)'`).exec(cli('login', 'status').stdout)?.slice(1);

  assert.equal(cli('secret', 'set', 'claude').status, 0);
  writeFileSync(join(dir, 'calls'), '');
  const out = cli('login', 'claude');
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(readFileSync(join(dir, 'calls'), 'utf8').split('\n').filter((l) => l.startsWith('secret')),
    ['secret set --value-stdin agentbox/claude-2']);
  assert.match(out.stdout, /"claude-2": .*"CLAUDE_CODE_OAUTH_TOKEN":\{"store":"claude-2"/);
  assert.deepEqual(row('claude'), ['stored', 'claude-2']);
  assert.deepEqual(row('anthropic'), ['stored', 'claude']);
});

test('a key msb reports as not found loses its record', () => {
  const dir = mkdtempSync(join(tmpdir(), 'stale-'));
  writeFileSync(join(dir, 'msb'), `#!/bin/sh
case "$1" in
  secret) cat > /dev/null;;
  create) echo 'secret \`agentbox/openai\` was not found' >&2; exit 1;;
  ls) echo '[]';;
esac
`);
  chmodSync(join(dir, 'msb'), 0o755);
  writeFileSync(join(dir, 'hub.config.json'), JSON.stringify({ agents: [{ name: 'c', kind: 'codex', role: 'coder', runner: 'msb',
    secrets: { OPENAI_API_KEY: { store: 'openai', hosts: ['api.openai.com'] } } }] }));
  const cli = (...args: string[]) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(new URL('../hub/cli.ts', import.meta.url)), ...args],
    { env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, HUB_CONFIG: join(dir, 'hub.config.json') }, encoding: 'utf8', input: 'value' });
  const stored = () => /'openai'\s*│\s*'stored'/.test(cli('login', 'status').stdout);

  assert.equal(cli('secret', 'set', 'openai').status, 0);
  assert.ok(stored());
  // The same line as the check before any VM work, not the msb error.
  assert.equal(cli('up').stderr, 'agent c: key "openai" for OPENAI_API_KEY is not stored by this hub. Run: npm run cli -- login openai\n');
  assert.ok(!stored());
});

test('durations never print as 60.0s', () => {
  assert.equal(duration(null), null);
  assert.equal(duration(0), '0.0s');
  assert.equal(duration(59_949), '59.9s');
  assert.equal(duration(59_950), '1m00s');
  assert.equal(duration(59_999), '1m00s');
  assert.equal(duration(61_000), '1m01s');
  assert.equal(duration(3_600_000), '1h00m');
});

test('a database error while timing a turn is logged, and the worker keeps taking work', async () => {
  const { store, scheduler } = await hub({ tickMs: 20 });
  // Every beat and the final write fail, like a locked database would.
  store.touchTaskTurn = () => { throw new Error('database is locked'); };
  const a = store.createTask({ title: 'x', spec: 'HANG', role: 'coder', createdBy: 'human' });
  await until(() => store.task(a)!.prepared === 1);
  await settle(); // several beats fire
  scheduler.cancel(a, 'too slow');
  Reflect.deleteProperty(store, 'touchTaskTurn');
  const b = store.createTask({ title: 'y', spec: 'LEAD-', role: 'coder', createdBy: 'human' });
  await until(() => store.task(b)!.status === 'done');
});

test('a database error when a turn starts does not stop the task', async () => {
  const { store } = await hub();
  store.startTaskTurn = () => { throw new Error('database is locked'); };
  const a = store.createTask({ title: 'x', spec: 'LEAD-', role: 'coder', createdBy: 'human' });
  await until(() => store.task(a)!.status === 'done');
  Reflect.deleteProperty(store, 'startTaskTurn');
  assert.equal(store.task(a)!.summary, 'ok');
});

test('the orchestrator is told when the human retries or queues a task with their MCP client', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tell-'));
  writeFileSync(join(dir, 'c.json'), JSON.stringify({ ...led, db: 'hub.db', agents: [agent('coder')] }));
  const store = new Store(join(dir, 'hub.db'));
  const id = failedTask(store);
  const c = new Client({ name: 't', version: '0' });
  await c.connect(new StdioClientTransport({
    command: process.execPath, args: [fileURLToPath(new URL('../hub/mcp.ts', import.meta.url))], stderr: 'ignore',
    env: { ...process.env as Record<string, string>, HUB_CONFIG: join(dir, 'c.json') },
  }));
  await c.callTool({ name: 'retry_task', arguments: { id } });
  await c.callTool({ name: 'add_task', arguments: { title: 'new', spec: 'spec', role: 'coder' } });
  await c.close();
  assert.deepEqual(toLead(store), queued);
});

test('one line drops default-ignorable characters, and a tail keeps its length after a long word', () => {
  assert.equal(oneLine('a\u3164b\r\n\x1b[31mc'), 'a b [31mc');
  const end = tail(`The build finished ${'x'.repeat(330)} ok`, 300); // a long word, then the last one
  assert.ok(end.startsWith('…xxxx'), end);
  assert.ok(end.endsWith(' ok'), end);
  assert.ok(end.length >= 290 && end.length <= 300, end);
  assert.ok(tail('word '.repeat(100) + 'end', 300).startsWith('…word ')); // still cut between words
});

test('the orchestrator is told of a finished task exactly once, also across a restart (#58)', async () => {
  // The usual way: told as the finish is committed.
  const h = await hub({ ...led, agents: [...led.agents, agent('coder')] });
  const live = h.store.createTask({ title: 'x', spec: 'LEAD-live', role: 'coder', createdBy: 'human' });
  await until(() => h.store.task(live)!.status === 'done');
  await until(() => toLead(h.store).length === 1);
  deliverEvents(h.cfg, h.store); // a second start finds nothing left to tell
  assert.deepEqual(toLead(h.store), [['hub', `Task ${live} "x" done by coder: ok`]]);

  // The hub died between the commit of a finish and the telling: the event is in that commit, so the next start tells it.
  const dir = mkdtempSync(join(tmpdir(), 'events-'));
  const cfg = parseConfig({ port: ports.take(), db: join(dir, 'hub.db'), tickMs: 20, ...led, agents: [...led.agents, agent('coder')] });
  const store = new Store(cfg.db);
  const cut = store.createTask({ title: 'cut', spec: 'LEAD-cut', role: 'coder', createdBy: 'human' });
  store.claim('coder', 'coder');
  store.finish(cut, 'done', 'ok', null, 'done', { body: `Task ${cut} "cut" done by coder: ok` }); // what finish_task commits
  assert.deepEqual(toLead(store), []);
  const tokens = new Tokens(cfg.agents.map((a) => a.name));
  const restarted = new Scheduler(cfg, store, tokens);
  restarted.start();
  after(() => restarted.stop());
  await until(() => restarted.progress().find((p) => p.name === 'orchestrator-fake')!.turns_last_hour === 1); // it was woken for it
  deliverEvents(cfg, store); // and the next start after that has nothing left
  assert.deepEqual(toLead(store), [['hub', `Task ${cut} "cut" done by coder: ok`]]);
  assert.deepEqual(toHuman(store), []);
});

test('a request the hub itself died on is answered once, with the same ID, by the next hub', async () => {
  const d = durableDir();
  const { cfg, store, tokens, scheduler } = await hub({ agents: [agent('coder', { command: durable, durable: true, env: d.env })] });
  const a = store.createTask({ title: 'hang', spec: 'DURABLE-HANG: dies in its tool step, then goes on', role: 'coder', createdBy: 'human' });
  await until(() => d.journal().some((e: { e: string; name: string; state: string }) => e.e === 'step' && e.name === 'B' && e.state === 'running'));
  const first = store.pendingRequest('coder')!;
  assert.equal(first.task_id, a);
  await scheduler.stop(); // Ctrl-C: the worker is killed without an abort, its run stays unfinished

  const next = new Scheduler(cfg, store, tokens);
  next.start();
  after(() => next.stop());
  await until(() => store.task(a)!.status === 'done');
  assert.equal(d.ran(), 'ABBC');
  const admits = d.journal().filter((e: { e: string }) => e.e === 'admit');
  assert.equal(admits[0]!.id, first.id); // the request went in again with its ID: answered from the committed state, not run again
  assert.equal(new Set(admits.map((e: { id: string }) => e.id)).size, admits.length); // and no input was admitted twice
  assert.equal(new Set(admits.map((e: { conversation?: string }) => e.conversation)).size, 1); // both processes: one conversation
});

test('storage that cannot be opened fails the turn and the task, not the hub', async () => {
  const d = durableDir();
  writeFileSync(join(d.dir, 'file'), ''); // a folder under a file cannot be made
  const { store, scheduler } = await hub({ agents: [agent('coder', { command: durable, durable: true, env: { ...d.env, DURABLE_STORE: join(d.dir, 'file', 'store') } }), agent('reviewer')] });
  const a = store.createTask({ title: 'x', spec: 'DURABLE', role: 'coder', createdBy: 'human' });
  await until(() => store.task(a)!.status === 'failed');
  assert.match(scheduler.progress().find((p) => p.name === 'coder')!.last_error!, /storage unavailable: ENOTDIR/);
  const b = store.createTask({ title: 'r', spec: 'LEAD-check', role: 'reviewer', createdBy: 'human' });
  await until(() => store.task(b)!.status === 'done'); // everyone else goes on
});

test('a durable worker keeps its storage while its VM is stopped, and loses it with the VM (msb stand-in)', async () => {
  const d = durableDir();
  mkdirSync(join(d.dir, 'w'));
  writeFileSync(join(d.dir, 'msb'), `#!/bin/bash
echo "$*" >> "${d.dir}/calls"
[ "$1" != rm ] || { rm -rf "${d.env.DURABLE_STORE}"; exit 0; } # the VM's disk goes with the VM
[ "$1" = exec ] || exit 0
export DURABLE_STORE="${d.env.DURABLE_STORE}" STEP_LOG="${d.env.STEP_LOG}" # set by msb create in a real VM
shift
while [ "$1" != -- ]; do case "$1" in
  -w) cd "$2"; shift 2;; *) shift;; esac; done
shift; exec "$@"
`);
  chmodSync(join(d.dir, 'msb'), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${d.dir}:${path}`;
  try {
    const coder = agent('coder', { command: durable, durable: true, runner: 'msb', cwd: join(d.dir, 'w') });
    const { cfg, store, scheduler } = await hub({ agents: [coder], idleStopMs: 0 });
    // The token comes in on stdin, as for every agent; the URL is set by `msb create -e` in a real VM.
    const script = readFileSync(join(d.dir, 'msb'), 'utf8').replace('shift\nwhile', `export HUB_URL="http://127.0.0.1:${cfg.port}/mcp"\nshift\nwhile`);
    writeFileSync(join(d.dir, 'msb'), script);
    const asleep = () => scheduler.progress().find((p) => p.name === 'coder')!.state === 'sleeping VM';
    const run = async (spec: string) => {
      const id = store.createTask({ title: spec, spec, role: 'coder', createdBy: 'human' });
      await until(() => store.task(id)!.status === 'done');
      await until(asleep); // stopped between turns: the next one starts a new process in the VM
      return store.task(id)!.summary;
    };
    const admits = () => d.journal().filter((e: { e: string }) => e.e === 'admit').length;
    // Each run dies once in B and continues from there, in a new process each time.
    assert.equal(await run('DURABLE'), 'ran ABBC');
    assert.equal(await run('DURABLE'), 'ran ABBCABBC'); // the VM's disk, and with it the storage, outlived the stop
    assert.equal(admits(), 4);
    assert.ok(readFileSync(join(d.dir, 'calls'), 'utf8').includes('exec --stream -q -w')); // the real command line, token on stdin

    await removeVm('coder'); // npm run cli -- rm coder: the hub's record of the session now points at nothing
    assert.equal(existsSync(d.env.DURABLE_STORE!), false);
    assert.equal(await run('DURABLE'), 'ran ABBCABBCABBC'); // started from nothing, as a new agent would
    assert.equal(admits(), 2);
  } finally { process.env.PATH = path; }
});

test('durable agents and harnesses name a command that speaks the protocol', () => {
  assert.throws(() => parseConfig({ agents: [{ name: 'a', kind: 'pi', role: 'coder', runner: 'local', durable: true }] }), /durable agents need a command/);
  assert.throws(() => parseConfig({ orchestrator: 'd', harnesses: { d: { kind: 'pi', durable: true } } }), /durable harnesses need a command/);
  assert.equal((agent('a', { durable: true }) as AgentConfig).durable, true);
});

test('operation id: send_message, spawn_agent and create_task replay after a lost response and refuse conflicting reuse', async () => {
  const { cfg, store, tokens } = await hub({ ...led, agents: [agent('coder')], maxTurnsPerHour: 0 });
  const coder = await client(cfg.port, tokens.of('coder'));
  // spawn_agent and create_task are lead tools, so they are called as the orchestrator, who is also who the coder writes to.
  const lead = await client(cfg.port, tokens.of('orchestrator-fake'));
  const call = async (c: typeof coder, name: string, args: Record<string, unknown> = {}) => {
    const r = await c.callTool({ name, arguments: args });
    return { error: !!r.isError, text: (r.content as { text: string }[])[0]!.text };
  };

  // send_message with an operation id: replay returns the same result.
  const opId1 = 'send-op-1';
  const r1 = await call(coder, 'send_message', { to: 'orchestrator-fake', body: 'first call', operationId: opId1 });
  assert.ok(!r1.error, r1.text);
  assert.match(r1.text, /Sent as message \d+/);
  const r1replay = await call(coder, 'send_message', { to: 'orchestrator-fake', body: 'first call', operationId: opId1 });
  assert.ok(!r1replay.error, r1replay.text);
  assert.equal(r1.text, r1replay.text);

  // A different body with the same id is refused.
  const r2 = await call(coder, 'send_message', { to: 'orchestrator-fake', body: 'different body', operationId: opId1 });
  assert.ok(r2.error, r2.text);
  assert.match(r2.text, /Operation id "send-op-1" was already used for another call/);

  // spawn_agent with an operation id: replay returns the same name.
  const opId2 = 'spawn-op-1';
  const r3 = await call(lead, 'spawn_agent', { harness: 'fake', role: 'coder', operationId: opId2 });
  assert.ok(!r3.error, r3.text);
  assert.match(r3.text, /name/);
  const r3replay = await call(lead, 'spawn_agent', { harness: 'fake', role: 'coder', operationId: opId2 });
  assert.ok(!r3replay.error, r3replay.text);
  assert.equal(r3.text, r3replay.text);

  // A different role with the same id is refused.
  const r4 = await call(lead, 'spawn_agent', { harness: 'fake', role: 'reviewer', operationId: opId2 });
  assert.ok(r4.error, r4.text);
  assert.match(r4.text, /Operation id "spawn-op-1" was already used for another call/);

  // create_task with an operation id: replay returns the same task id.
  const opId3 = 'task-op-1';
  const r5 = await call(lead, 'create_task', { title: 't', spec: 's', role: 'coder', operationId: opId3 });
  assert.ok(!r5.error, r5.text);
  const taskId1 = JSON.parse(r5.text).id;
  const r5replay = await call(lead, 'create_task', { title: 't', spec: 's', role: 'coder', operationId: opId3 });
  assert.ok(!r5replay.error, r5replay.text);
  assert.equal(JSON.parse(r5replay.text).id, taskId1);

  // A different title with the same id is refused.
  const r6 = await call(lead, 'create_task', { title: 'different title', spec: 's', role: 'coder', operationId: opId3 });
  assert.ok(r6.error, r6.text);
  assert.match(r6.text, /Operation id "task-op-1" was already used for another call/);

  await coder.close(); await lead.close();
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

test('the live sign-in check is skipped without opt-in or credentials, and with a credential it stores, records and clears the missing key', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'login-live-'));
  const cfg = parseConfig({ ...led, db: join(dir, 'hub.db'),
    harnesses: { ...led.harnesses, cc: { kind: 'claude', secrets: { CLAUDE_CODE_OAUTH_TOKEN: { store: 'claude', hosts: ['api.anthropic.com'] } } } } });
  const store = new Store(cfg.db);
  after(() => store.close());
  assert.equal(missingKeys(keyUsers(cfg), store.storedSecrets()).length, 1); // the claude harness has no stored key
  const stored: [string, string][] = [];
  const set = async (name: string, input: NodeJS.ReadableStream) => { for await (const chunk of input) stored.push([name, String(chunk)]); };
  const run = (env: NodeJS.ProcessEnv) => runLoginLive(env, cfg, store, set);

  const off = await run({ AGENTBOX_CLAUDE_SETUP_TOKEN: 'tok' });
  assert.equal(off.code, 2); // not opted in: nothing is stored
  assert.match(skippedLogin({ AGENTBOX_CLAUDE_SETUP_TOKEN: 'tok' }), /opt in explicitly: AGENTBOX_LOGIN_LIVE=1 npm run test:login-live/);
  const empty = await run({ AGENTBOX_LOGIN_LIVE: '1' });
  assert.equal(empty.code, 2); // opted in, but no credential: nothing is stored, nothing fails
  assert.deepEqual(empty.results.map((r) => [r.id, r.state]), [['claude', 'skipped'], ['anthropic', 'skipped']]);
  assert.match(skippedLogin({ AGENTBOX_LOGIN_LIVE: '1' }), /No credential is present: set AGENTBOX_CLAUDE_SETUP_TOKEN or ANTHROPIC_API_KEY/);
  assert.deepEqual(stored, []);

  const on = await run({ AGENTBOX_LOGIN_LIVE: '1', AGENTBOX_CLAUDE_SETUP_TOKEN: 'secret-token-value' });
  assert.equal(on.code, 0);
  assert.deepEqual(stored, [['claude', 'secret-token-value']]);
  assert.deepEqual(on.results.map((r) => [r.id, r.state]), [['claude', 'pass'], ['anthropic', 'skipped']]);
  assert.deepEqual(on.results[0]!.steps, ['stored as "claude" through msb', 'login status: stored', 'missing keys naming claude: none']);
  assert.equal(missingKeys(keyUsers(cfg), store.storedSecrets()).length, 0);
  assert.ok(!JSON.stringify(on).includes('secret-token-value'));
  // A store that refuses is a failure of that credential only, named, with the value kept out of the report.
  const failing = await runLoginLive({ AGENTBOX_LOGIN_LIVE: '1', ANTHROPIC_API_KEY: 'sk-ant-verysecret' }, cfg, store, async () => { throw new Error('msb: store locked (sk-ant-verysecret)'); });
  assert.equal(failing.code, 1);
  assert.deepEqual(failing.results.map((r) => [r.id, r.state]), [['claude', 'skipped'], ['anthropic', 'fail']]);
  assert.match(failing.results[1]!.error!, /^msb: store locked/);
  assert.ok(!JSON.stringify(failing).includes('verysecret'));
});

test('a GitHub source is read with gh, one poll per interval, and a source that cannot be read is logged, not thrown', async () => {
  const { cfg, store } = await hub({ agents: [agent('coder')] });
  const calls: string[][] = [];
  const standIn = async (cmd: string, args: string[]) => { calls.push([cmd, ...args]); return '2'; }; // two check runs not passing
  const id = store.addMonitor({ source: 'github-check', repo: 'o/r', branch: 'main', interval_ms: 1000 }, 'human');
  const now = Date.now();
  assert.equal((await pollSources(cfg, store, now, standIn)).length, 1);
  assert.deepEqual(calls.map((c) => c.slice(0, 4)), [['gh', 'api', 'repos/o/r/commits/main/check-runs', '--jq']]);
  assert.match(calls[0]![4]!, /check_runs/);
  assert.equal(store.sourceEvents()[0]!.event, 'source.ci-red');
  assert.equal(store.sourceEvents()[0]!.url, 'https://github.com/o/r/actions?query=branch%3Amain');
  assert.equal((await pollSources(cfg, store, now + 500, standIn)).length, 0); // not due yet: no second poll
  assert.equal(calls.length, 1);
  assert.equal((await pollSources(cfg, store, now + 1001, standIn)).length, 0); // due, same reading: no event
  assert.equal(calls.length, 2);
  // Unreadable: logged and skipped; the poll time still moves, so it is not retried every tick.
  store.addMonitor({ source: 'fake-ci', repo: join(mkdtempSync(join(tmpdir(), 'x-')), 'missing'), interval_ms: 1000 }, 'human');
  const logged = console.log;
  const lines: string[] = [];
  console.log = (l: string) => { lines.push(l); };
  try { assert.equal((await pollSources(cfg, store, now + 5000, standIn)).length, 0); } finally { console.log = logged; }
  assert.ok(lines.some((l) => l.includes('monitor 2 (file ') && l.includes('not read')));
});

test('metering: a price list prices a call by its tokens; a model without one is flagged, never counted as free', () => {
  const prices = { 'm-mini': { input: 1, output: 2 } }; // USD per million tokens
  assert.deepEqual(costOf(prices, 'm-mini', 1_000_000, 500_000), { usd: 2, priced: true });
  assert.deepEqual(costOf(prices, 'nomodel', 10, 10), { usd: null, priced: false });
  const store = new Store(join(mkdtempSync(join(tmpdir(), 'meter-')), 'hub.db'));
  after(() => store.close());
  const rawDir = join(mkdtempSync(join(tmpdir(), 'meter-raw-')), 'llm_calls');
  const meter = new Meter(store, prices, rawDir);
  const priced = meter.record('coder', null, { model: 'm-mini', tokens_in: 2_000_000, tokens_out: 0, latency_ms: 12, raw: { request: { q: 1 }, response: { a: 2 } } });
  const unknown = meter.record('reviewer', null, { model: 'nomodel', tokens_in: 10, tokens_out: 10 });
  assert.ok(near(priced.cost_usd!, 2) && priced.priced === 1);
  assert.equal(unknown.cost_usd, null); // unknown, not zero
  assert.equal(unknown.priced, 0);
  // The raw exchange is kept in the run directory, one file per call, with an index; only when a directory is configured.
  assert.ok(priced.raw_path!.startsWith(rawDir) && existsSync(priced.raw_path!) && existsSync(join(rawDir, 'index.jsonl')));
  assert.deepEqual(JSON.parse(readFileSync(priced.raw_path!, 'utf8')).request, { q: 1 });
  assert.equal(unknown.raw_path, null); // no raw given: nothing to keep
  assert.equal(new Meter(store, prices).record('coder', null, { model: 'm-mini', tokens_in: 1, tokens_out: 1, raw: { request: 'x' } }).raw_path, null);
  // What was spent is the priced calls only; the unpriced ones are counted, as unknown.
  const sums = meter.sums();
  assert.equal(sums.calls, 3);
  assert.ok(near(sums.cost_usd, 2.000003) && sums.unpriced === 1);
  assert.ok(near(store.currentBudget()!.cost_used, 2.000003));
  rmSync(rawDir, { recursive: true, force: true });
});

test('a database made before teams had a state keeps working: the three columns are added on open (#460)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'teamsdb-'));
  const db = join(dir, 'hub.db');
  // A team as the schema at d8f5777 made it: no state, created_by or created_at.
  const old = new DatabaseSync(db);
  old.exec(`CREATE TABLE teams (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, aim TEXT NOT NULL, charter TEXT, lead TEXT, formed_at INTEGER NOT NULL DEFAULT (unixepoch()), dissolved_at INTEGER);
    CREATE TABLE team_members (team_id INTEGER NOT NULL REFERENCES teams(id), agent TEXT NOT NULL, role TEXT NOT NULL, joined_at INTEGER NOT NULL, PRIMARY KEY (team_id, agent));
    INSERT INTO teams (name, aim, lead, formed_at) VALUES ('alpha', 'ship it', 'alice', 1700000000);`);
  old.close();
  const store = new Store(db);
  const t = store.teamByName('alpha')!;
  assert.deepEqual({ state: t.state, created_by: t.created_by, created_at: t.created_at }, { state: 'forming', created_by: null, created_at: 1700000000 });
  const made = store.createTeam('beta', 'more', null, null, 'human');
  assert.equal(store.team(made)!.state, 'forming');
  assert.ok(store.team(made)!.created_at > 0);
  assert.equal(store.teams().length, 2); // what the board's TEAMS section reads
  // Opening it a second time adds nothing twice.
  store.close();
  const again = new Store(db);
  assert.equal(again.teamByName('alpha')!.created_at, 1700000000);
  assert.equal(again.teams().length, 2);
  again.close();
  rmSync(dir, { recursive: true, force: true });
});

test('teams: create, join, leave (auto-dissolve), dissolve, events, and restart (#403)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'teams-'));
  const db = join(dir, 'hub.db');
  const store = new Store(db);
  // Create with a lead and a creator: both become members.
  const id = store.createTeam('alpha', 'ship it', null, 'alice', 'bob');
  assert.ok(id > 0);
  const t = store.team(id)!;
  assert.equal(t.name, 'alpha');
  assert.equal(t.state, 'forming');
  assert.equal(t.lead, 'alice');
  assert.equal(t.created_by, 'bob');
  // The lead and creator are members.
  const members = store.teamMembers(id).map((m) => m.agent);
  assert.ok(members.includes('alice') && members.includes('bob'));
  // Events were logged.
  const kinds = store.eventsAfter(0).map((e) => e.kind);
  assert.ok(kinds.includes('team.created'));
  // A third member joins.
  store.joinTeam(id, 'carol', 'coder');
  assert.equal(store.teamMembers(id).length, 3);
  assert.ok(store.eventsAfter(0).some((e) => e.kind === 'member.joined' && e.agent === 'carol'));
  // Joining twice is ignored, not an error.
  store.joinTeam(id, 'carol', 'coder');
  assert.equal(store.teamMembers(id).length, 3);
  // State machine: forming -> active -> done.
  store.setTeamState(id, 'active');
  assert.equal(store.team(id)!.state, 'active');
  store.setTeamState(id, 'done');
  assert.equal(store.team(id)!.state, 'done');
  // Leaving removes the member; when the last one leaves, the team dissolves.
  const second = mkdtempSync(join(tmpdir(), 'teams2-'));
  const store2 = new Store(join(second, 'hub.db'));
  const id2 = store2.createTeam('beta', 'test', null, null, 'zoe');
  store2.leaveTeam(id2, 'zoe');
  assert.equal(store2.team(id2)!.state, 'dissolved');
  assert.ok(store2.team(id2)!.dissolved_at !== null);
  // Dissolving keeps the records readable.
  store.setTeamState(id, 'dissolved');
  assert.equal(store.team(id)!.state, 'dissolved');
  assert.ok(store.team(id)!.dissolved_at !== null);
  // A dissolved team is still listed and readable.
  assert.ok(store.teams().some((x) => x.id === id && x.state === 'dissolved'));
  // Restart: a fresh Store over the same file sees the team, its members and its tasks.
  const reopened = new Store(db);
  assert.equal(reopened.team(id)!.name, 'alpha');
  assert.equal(reopened.teamMembers(id).length, 3);
  rmSync(dir, { recursive: true, force: true });
  rmSync(second, { recursive: true, force: true });
});

finishFile();

// --- Routing: claim for a team of three or more, push below that, as a config default (#453) ---
test('routing: auto lets a team of three or more claim for itself and hands work to a team of two; an agent or the config can say otherwise', async () => {
  const firstTurns = (store: Store, name: string) => store.allEvents().filter((e) => e.kind === 'turn' && e.agent === name).map((e) => e.summary);
  /** A task for the coders; what the first coder's turns looked like until the task was done. */
  const run = async (overrides: object) => {
    const { cfg, store } = await hub(overrides);
    const a = store.createTask({ title: 'x', spec: 'RULESCHECK', role: 'coder', createdBy: 'human' });
    await until(() => store.task(a)!.status === 'done');
    const w = cfg.agents.find((x) => x.name === store.task(a)!.owner!)!;
    return { cfg, store, turns: firstTurns(store, w.name) };
  };

  // Three agents: the first turn is the idle turn, in which the agent claims for itself; no lead mail hands it out.
  const three = await run({ agents: [agent('coder'), agent('reviewer'), agent('planner')] });
  assert.equal(routingOf(three.cfg), 'claim');
  assert.match(three.turns[0]!, /^turn started: no task$/); // claimed inside that turn, with task_claim
  // Two agents: the hub gives the idle agent the task itself, so its first turn is the task.
  const two = await run({ agents: [agent('coder'), agent('reviewer')] });
  assert.equal(routingOf(two.cfg), 'push');
  assert.match(two.turns[0]!, /^turn started: task 1$/);
  // The config says push for three; one agent says claim for two. An agent's own word wins over the hub's.
  const pushed = await run({ agents: [agent('coder'), agent('reviewer'), agent('planner')], coordination: { routing: 'push' } });
  assert.equal(routingOf(pushed.cfg), 'push');
  assert.match(pushed.turns[0]!, /^turn started: task 1$/);
  const own = await run({ agents: [agent('coder', { routing: 'claim' }), agent('reviewer')] });
  assert.equal(routingOf(own.cfg), 'push');
  assert.equal(routingFor(own.cfg, own.cfg.agents[0]!), 'claim');
  assert.match(own.turns[0]!, /^turn started: no task$/);

  // The lead is told how work is handed out under the routing in force, and the report says which it was.
  const claimRules = leadRules('claim'), pushRules = leadRules('push');
  assert.match(claimRules, /let idle agents claim them for themselves/);
  assert.match(pushRules, /the hub then gives each one to a free agent of the role itself/);
  const report = buildReport(three.store, 'latest');
  assert.equal(report.routing, 'routing: claim (coordination.routing: auto)');
});
