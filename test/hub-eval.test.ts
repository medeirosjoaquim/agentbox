// The eval area of the hub's tests, moved from test/hub.test.ts (#369) onto the shared harness.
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
ports.next = 3200; // this file's ports for hubs run as their own process


test('timeline: a scripted run is recorded in order by run and agent, with lead and taskless turns, and no message text', async () => {
  const { store, scheduler, cfg } = await hub({ ...led, agents: [agent('coder'), agent('reviewer'), agent('planner')] });
  const run = store.hubRuns();
  assert.equal(run.length, 1);
  assert.equal(run[0]!.stopped_at, null);
  const events = () => store.timeline();
  const kinds = () => events().map((e) => e.kind);
  const dump = () => events().map((e) => `${e.kind} ${e.agent}: ${e.summary}`).join('\n');
  const matching = (kind: string, agent: string | null, part: string) => events().filter((e) => e.kind === kind && e.agent === agent && e.summary.includes(part));
  const find = (kind: string, agent: string | null, part: string) => { const m = matching(kind, agent, part); assert.ok(m.length >= 1, `no ${kind} by ${agent} with "${part}" in:\n${dump()}`); return m; };
  const one = (kind: string, agent: string | null, part: string) => assert.equal(matching(kind, agent, part).length, 1, `${kind} "${part}" in:\n${dump()}`);

  // Dispatch, a wait, its delivery and answer, a result: coder asks reviewer, reviewer answers in a turn of its own.
  const a = store.createTask({ title: 'build', spec: 'ASK first', role: 'coder', createdBy: 'human' });
  await until(() => store.task(a)!.status === 'done');
  // The first pickup of a task is a claim.
  one('claim', 'coder', `task ${a} (coder) claimed`);
  one('wait', 'coder', `task ${a} waits for reviewer`);
  one('wait', 'coder', `task ${a} answered, resumed`);
  assert.ok(find('delivery', 'coder', 'to reviewer').length >= 1 && find('delivery', 'reviewer', 'to coder (reply').length >= 1);
  one('result', 'coder', `task ${a} done commit abc1234`);
  assert.ok(find('turn', 'reviewer', 'turn started: new messages').length >= 1, 'a turn without a task is on the timeline');
  one('notify', null, `told orchestrator-fake about task ${a}`);

  // Taskless activity: mail to the planner, and a turn of the lead.
  store.send({ from: 'human', to: 'planner', body: 'NOTE-WRITE', taskId: null });
  await until(() => matching('turn', 'planner', 'turn started: new messages').length === 1);
  store.send({ from: 'human', to: 'orchestrator-fake', body: 'LEADRULES', taskId: null });
  await until(() => matching('delivery', 'orchestrator-fake', 'to human').length >= 1);
  await until(() => matching('turn', 'orchestrator-fake', 'turn ended').length >= 1);

  // A retry, then a decision to give up: every attempt ends without finish_task.
  const b = store.createTask({ title: 'lazy', spec: 'LAZY', role: 'planner', createdBy: 'human' });
  await until(() => store.task(b)!.status === 'failed');
  one('retry', 'planner', `task ${b} still open, attempt 2`);
  one('decision', 'planner', `task ${b} given up`);
  one('result', 'planner', `task ${b} failed (gave_up)`);

  // In order: ids grow with time, and each turn that started also ended or failed.
  const all = events();
  assert.deepEqual(all.map((e) => e.id), all.map((e) => e.id).sort((x, y) => x - y));
  assert.ok(all.every((e) => e.run === run[0]!.id && e.at >= run[0]!.started_at));
  assert.ok(all.every((e) => e.summary.length <= 200 && !e.summary.includes('\n')));
  const started = all.filter((e) => e.summary.startsWith('turn started')).length;
  assert.equal(all.filter((e) => /^turn (ended|failed)/.test(e.summary)).length, started);

  // No private payload: neither message bodies nor prompts are in the timeline.
  const text = all.map((e) => e.summary).join('\n');
  for (const s of ['tabs or spaces?', 'saw commit', 'rules ok', 'NOTE-WRITE', 'LEADRULES', 'ASK first', 'You are one of several agents']) assert.ok(!text.includes(s), s);

  // The hub stopping closes the run.
  await scheduler.stop();
  assert.ok(store.hubRuns()[0]!.stopped_at !== null);

  // The CLI prints the newest run, or one by the start of its id, and no run is an error.
  const dir = mkdtempSync(join(tmpdir(), 'timeline-'));
  const config = join(dir, 'hub.config.json');
  writeFileSync(config, JSON.stringify({ ...led, db: cfg.db }));
  store.close();
  const cli = (...args: string[]) => spawnSync(process.execPath, [fileURLToPath(new URL('../hub/cli.ts', import.meta.url)), ...args],
    { env: { ...process.env, HUB_CONFIG: config }, encoding: 'utf8', input: '', timeout: 20_000 });
  const out = cli('timeline').stdout;
  assert.match(out, new RegExp(`run ${run[0]!.id}: \\d\\d:\\d\\d:\\d\\d to \\d\\d:\\d\\d:\\d\\d`));
  for (const s of ['claim', 'wait', 'delivery', 'result', 'retry', 'decision', 'turn ended', 'orchestrator-fake', 'given up']) assert.ok(out.includes(s), `${s} in:\n${out}`);
  assert.ok(!out.includes('tabs or spaces?'));
  assert.ok(cli('timeline', run[0]!.id.slice(0, 7)).stdout.includes('turn started: new messages'));
  assert.equal(cli('timeline', 'nope').status, 1);
});

test('a run exports redacted: steps, tasks, timeline and spend, with no body, spec, answer or credential', () => {
  const dir = mkdtempSync(join(tmpdir(), 'export-'));
  const store = new Store(join(dir, 'hub.db'));
  const cfg = parseConfig({ ...led, db: join(dir, 'hub.db') });
  const secret = 'sk-live-abcdefghijklmnop1234';
  const goal = `Ship the login fix\nsecond line api_key=${secret}`;
  const run = startRun(store, goal, [
    { n: 1, title: `api ${secret}`, spec: 'PRIVATE-SPEC-1', role: 'coder' },
    { n: 2, title: 'ui', spec: 'PRIVATE-SPEC-2', role: 'coder', depends_on: [1] },
    { n: 3, title: 'ship?', kind: 'decision', question: 'PRIVATE-QUESTION', depends_on: [1] },
  ], 'human');
  advanceRuns(cfg, store); // task 1 exists, queued; the question is asked
  const api = store.runSteps(run).find((s) => s.n === 1)!.task_id!;
  const turn = store.startTaskTurn(api, 'coder', 'custom');
  store.send({ from: 'human', to: 'coder', body: `PRIVATE-BODY-HUMAN ${secret}`, taskId: api });
  store.send({ from: 'reviewer', to: 'coder', body: 'PRIVATE-BODY-PEER', taskId: null });
  store.send({ from: 'reviewer', to: 'planner', body: 'PRIVATE-BODY-UNRELATED', taskId: null }); // neither end worked on the run
  store.touchTaskTurn(turn);
  store.finish(api, 'done', 'PRIVATE-SUMMARY', 'a'.repeat(40), 'done');
  advanceRuns(cfg, store); // step 1 done, task 2 queued, question asked

  const text = JSON.stringify(exportRun(store, run));
  for (const hidden of ['PRIVATE-', secret, 'api_key=sk']) assert.ok(!text.includes(hidden), `${hidden} leaked: ${text}`);
  assert.ok(!text.includes('sk-'), 'a provider key is replaced');
  const x = exportRun(store, run);
  assert.equal(x.redacted, true);
  assert.equal(x.run.goal, 'Ship the login fix second line api_key=[hidden]'); // one line, the key's value gone
  assert.equal(x.steps[0]!.title, 'api [token]');
  assert.deepEqual(x.steps.map((s) => [s.n, s.status, s.task]), [[1, 'done', api], [2, 'queued', x.steps[1]!.task], [3, 'waiting', null]]);
  assert.deepEqual(x.tasks.map((t) => [t.id, t.step, t.status, t.outcome, t.turns]), [[api, 1, 'done', 'done', 1], [x.steps[1]!.task, 2, 'ready', null, 0]]);
  assert.equal(x.tasks[0]!.commit, 'a'.repeat(40)); // commits are shared work, not a secret
  assert.equal(x.agents.length, 1); // only who turned
  assert.equal(x.agents[0]!.name, 'coder');
  assert.equal(x.agents[0]!.turns, 1);
  assert.ok(x.agents[0]!.active_ms! >= 0);
  assert.deepEqual(x.spend.by_harness, { custom: { turns: 1, active_ms: x.agents[0]!.active_ms } });
  assert.equal(x.spend.turns, 1);
  assert.equal(x.spend.usage, null); // unknown, said so
  assert.equal(x.spend.cost, null);
  assert.deepEqual(x.communication.by_kind, { human_to_agent: 1, agent_to_agent: 1 }); // the human and the reviewer wrote to coder; the outsiders' mail is not this run's
  assert.equal(x.communication.messages, 2);
  // What happened, oldest first. A step keeps its latest change only: step 1 queued became done, so three step changes, not four.
  assert.deepEqual(x.timeline.map((e) => e.type).slice().sort(), ['message', 'message', 'run_created', 'step_changed', 'step_changed', 'step_changed', 'task_finished', 'turn_ended', 'turn_started']);
  assert.equal(x.timeline.at(-1)!.type, 'step_changed'); // the second tick's changes are the newest
  const msg = x.timeline.filter((e) => e.type === 'message');
  assert.deepEqual(msg.map((m) => (m as { characters: number }).characters), [`PRIVATE-BODY-HUMAN ${secret}`.length, 'PRIVATE-BODY-PEER'.length]); // the size, not the text
  for (let i = 1; i < x.timeline.length; i++) assert.ok(x.timeline[i]!.at >= x.timeline[i - 1]!.at, 'oldest first');
  assert.throws(() => exportRun(store, run + 1), /No run 2/);
  assert.equal(scrub('token=abc123 Bearer xyz.hji eyJhbGciOi.eyJzdWIi.SflKxw 01234567890abcdef01234567890abcdef 12345678901234567890 skillful_worker'),
    'token=[hidden] Bearer [token] [jwt] [hex] 12345678901234567890 skillful_worker');
  store.close();

  // The CLI writes the same document, to a file only its user can read.
  const file = join(dir, 'hub.config.json');
  writeFileSync(file, JSON.stringify({ ...led, port: port + 600, db: 'hub.db' }));
  const out = join(dir, 'run.json');
  const saved = cliRun(file, 'run', 'export', String(run), out);
  assert.equal(saved.status, 0, saved.stderr);
  const written = readFileSync(out, 'utf8');
  assert.ok(written.includes('"format": "agentbox-run-export"') && !written.includes('PRIVATE-'));
  assert.equal(statSync(out).mode & 0o777, 0o600);
  assert.match(cliRun(file, 'run', 'export', '99').stderr, /No run 99/);
});

test('kimi-live plan: one kimi VM, tight budgets, disposable repo, PR creation off', () => {
  const plan = livePlan({ dir: '/tmp/kimi-live-x', port: 7791, store: 'kimi', model: 'kimi-k3' });
  const cfg = parseConfig(plan);
  const a = cfg.agents.find((x) => x.name === 'kimi-live')!;
  assert.equal(a.kind, 'kimi');
  assert.equal(a.runner, 'msb');
  assert.equal(a.env.KIMI_MODEL_NAME, 'kimi-k3');
  assert.deepEqual(a.secrets.KIMI_MODEL_API_KEY, { store: 'kimi', hosts: ['api.moonshot.ai'] });
  assert.equal(cfg.maxAttempts, 1);
  assert.ok(cfg.turnTimeoutMs <= 10 * 60_000);
  assert.ok(cfg.idleStopMs > 0 && cfg.idleStopMs <= 60_000);
  assert.equal(cfg.repo!.path, '/tmp/kimi-live-x/repo');
  assert.equal(cfg.github.autoPrAfter, undefined); // PR creation stays disabled
  const probe = cfg.harnesses['kimi-nomodel']!;
  assert.equal(probe.kind, 'custom'); // past the kimi-needs-a-model config check, to exercise #39
  assert.equal(probe.command![0], 'kimi');
  assert.equal(probe.env.KIMI_MODEL_NAME, undefined);
  assert.deepEqual(probe.secrets.KIMI_MODEL_API_KEY, a.secrets.KIMI_MODEL_API_KEY);
});

test('kimi-live redact keeps diagnostics readable and drops credential-shaped strings', () => {
  assert.equal(redact('session/new rejected: Authentication required'), 'session/new rejected: Authentication required');
  assert.equal(redact('Authorization: Bearer abcdef1234567890XYZW'), 'Authorization: Bearer <redacted>');
  assert.equal(redact('key sk-abcdefghijklmnop leaked'), 'key sk-<redacted> leaked');
  assert.equal(redact('token 9f8e7d6c5b4a3f2e1d0c9b8a7f6e5d4c3b2a1f0e9d8c7b6a5f4e3d2c1b0a9f8e7d6c'), 'token <redacted>');
  assert.equal(redact('commit 2d605ce, branch task/3'), 'commit 2d605ce, branch task/3');
});

test('eval: the stand-in msb keeps the env of `create` and applies it on every `exec`, as a real VM does', () => {
  const dir = standInMsb(join(mkdtempSync(join(tmpdir(), 'eval-msb-')), 'msb'));
  const msb = (args: string[], input?: string) => spawnSync(join(dir, 'msb'), args, { encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'] }).stdout.trim();
  msb(['create', '--name', 'coder-1', '-w', '/work', '-e', 'EVAL_STYLE=message-swarm', '-e', 'HUB_URL=http://hub.host.microsandbox.internal:7777/mcp', '-e', 'AGENT_MODEL=a/b', 'image']);
  // A different VM made without env has none; neither does one that was never created.
  msb(['create', '--name', 'coder-2', 'image']);
  assert.equal(msb(['exec', '-q', 'coder-1', '--', 'sh', '-c', 'echo "$EVAL_STYLE $AGENT_MODEL $HUB_URL"']), 'message-swarm a/b http://hub.127.0.0.1:7777/mcp');
  assert.equal(msb(['exec', '-q', 'coder-2', '--', 'sh', '-c', 'echo "[$EVAL_STYLE]"']), '[]');
  assert.equal(msb(['exec', '-q', 'coder-9', '--', 'sh', '-c', 'echo "[$EVAL_STYLE]"']), '[]');
  // An `-e` of the exec itself is added to the VM's env, and wins for the same name.
  assert.equal(msb(['exec', '-e', 'EVAL_STYLE=solo', '-q', 'coder-1', '--', 'sh', '-c', 'echo "$EVAL_STYLE $AGENT_MODEL"']), 'solo a/b');
});

test('eval: the harness runs one configuration on one task once, checks the work and writes events, metrics and a summary', async () => {
  const results = mkdtempSync(join(tmpdir(), 'eval-results-'));
  const path = process.env.PATH;
  process.env.PATH = `${standInMsb(join(results, 'msb'))}:${path}`;
  try {
    const config = loadEvalConfig(fileURLToPath(new URL('../eval/configs/example.json', import.meta.url)));
    const out = await runEval([{ ...config, repetitions: 1 }], { tasks: ['sum-file'], resultsRoot: results,
      command: [process.execPath, fileURLToPath(new URL('../eval/solver.ts', import.meta.url))] });
    assert.equal(out.results.length, 1);
    const run = out.results[0]!;
    assert.equal(run.success, 1); // check.sh of sum-file exits 0 on the solver's committed tree
    assert.equal(run.tasks[0]!.task, 'sum-file');
    assert.equal(run.tasks[0]!.status, 'done');
    assert.equal(run.turns_mean, 1);
    assert.equal(run.reassignments, 0);
    assert.equal(run.cost_usd, null); // no metering proxy: unpriced
    for (const f of ['config.json', 'run-1.events.json', 'run-1.metrics.json']) assert.ok(existsSync(join(out.dir, config.name, f)), f);
    assert.ok(existsSync(join(out.dir, 'summary.md')));
    assert.match(out.summary, /\| solo-codex \| push \| 1 \| 100% \|/);
    const events = JSON.parse(readFileSync(join(out.dir, config.name, 'run-1.events.json'), 'utf8')) as { timeline: { kind: string }[] };
    assert.ok(events.timeline.some((e) => e.kind === 'turn'));
    // The parts of a multi-part task are cut from its text, and the roster follows the pattern.
    assert.deepEqual(partsOf('api-and-docs').map((p) => p.name), ['part-a', 'part-b']);
    assert.equal(evalRoster({ ...config, coordination: { pattern: 'swarm', routing: 'claim', workers: 3 } }).agents.length, 3);
    assert.equal(evalRoster({ ...config, merge: 'lead', roles: { ...config.roles, lead: { harness: 'codex', model: null } } }).orchestrator, 'eval-lead');
    assert.throws(() => evalRoster({ ...config, coordination: { pattern: 'pair', routing: 'push', workers: 3 } }), /role "reviewer"/);
  } finally { process.env.PATH = path; rmSync(results, { recursive: true, force: true }); }
});

test('report: a scripted run gives the agents, the tasks over time, who talked to whom, claims, stalls, cost and the rubric, as markdown, HTML and from the CLI', async () => {
  const { cfg, store, tokens } = await hub(); // coder, reviewer, planner
  const run = store.startHubRun();
  const write = store.createTask({ title: 'tip', spec: 'NOTE-WRITE', role: 'coder', createdBy: 'human' });
  await until(() => store.task(write)!.status === 'done');
  const read = store.createTask({ title: 'read', spec: 'NOTE-READ', role: 'reviewer', createdBy: 'human' });
  await until(() => store.task(read)!.status === 'done');
  // Conversation: a direct message from coder to reviewer, and a room post by coder that planner and reviewer read.
  const coder = await client(cfg.port, tokens.of('coder'));
  await coder.callTool({ name: 'send_message', arguments: { to: 'reviewer', body: 'the note is up' } });
  await coder.callTool({ name: 'send_message', arguments: { to: 'reviewer', body: 'and urgent: fix the login first', urgent: true } });
  const room = store.createRoom('findings', ['coder', 'reviewer', 'planner'], 'coder');
  store.post('findings', 'coder', 'login breaks on an empty email');
  await coder.close();
  await until(() => !store.hasUnread('reviewer'));

  const r = buildReport(store, run);
  assert.deepEqual(r.agents.map((a) => [a.name, a.role]).sort(), [['coder', 'coder'], ['planner', null], ['reviewer', 'reviewer']]);
  assert.deepEqual(r.tasks.map((t) => [t.id, t.status, t.claimed_by]).sort(), [[write, 'done', 'coder'], [read, 'done', 'reviewer']].sort());
  for (const t of r.tasks) { assert.ok(t.started_at !== null && t.ended_at! >= t.started_at, 'the task has a time span'); assert.ok(t.turns >= 1); }
  const edge = (from: string, to: string, kind: string) => r.messages.find((m) => m.from === from && m.to === to && m.kind === kind);
  assert.deepEqual(edge('coder', 'reviewer', 'dm'), { from: 'coder', to: 'reviewer', kind: 'dm', room: null, urgent: 1, count: 2 });
  assert.deepEqual(edge('coder', 'planner', 'room'), { from: 'coder', to: 'planner', kind: 'room', room: 'findings', urgent: 0, count: 1 }); // a post reaches every other member
  assert.ok(edge('coder', 'reviewer', 'room'));
  assert.deepEqual(r.claims.map((c) => [c.task, c.agent, c.changes > 0]).sort(), [[write, 'coder', true], [read, 'reviewer', true]].sort());
  assert.deepEqual(r.stalls, []);
  assert.equal(r.cost.calls, 0); // no metering in this run: said as no calls, not as a price
  assert.equal(r.metrics.completion, 1);
  assert.equal(r.metrics.rework, 0);
  assert.equal(r.metrics.latency_ms !== null, store.recentMessages(50).some((m) => m.delivered_ms !== null));
  assert.equal(r.run.id, run);
  assert.ok(r.run.events > 0 && r.run.first_seq !== null && r.run.last_seq! >= r.run.first_seq);

  // Markdown and HTML carry the same facts; bodies never appear.
  const md = reportMarkdown(r), html = reportHtml(r);
  for (const text of [md, html]) {
    for (const needle of ['coder', 'reviewer', 'planner', `#${write}`, `#${read}`, 'findings', 'Completion']) assert.ok(text.includes(needle), `${needle} in the report`);
    for (const body of ['the note is up', 'fix the login first', 'run make first']) assert.ok(!text.includes(body), 'no message body in the report');
  }
  assert.match(md, /\| coder \| reviewer \| dm \| 2 \| 1 \|/);
  assert.match(md, /\| coder \| planner \| room \(findings\) \| 1 \| 0 \|/);
  assert.match(md, /## Task timeline\n/);
  assert.match(html, /<svg[\s\S]*coder[\s\S]*reviewer/); // the message graph
  assert.match(html, /class="bar"/); // the Gantt-style timeline

  // The CLI: write both files, print markdown, and a live mode that ends by itself.
  const dir = mkdtempSync(join(tmpdir(), 'report-'));
  const file = join(dir, 'hub.config.json');
  writeFileSync(file, JSON.stringify({ ...led, db: cfg.db, port: await freePort(), agents: [agent('coder')] }));
  const cli = (...args: string[]) => spawnSync(process.execPath, [fileURLToPath(new URL('../hub/cli.ts', import.meta.url)), ...args], { env: { ...process.env, HUB_CONFIG: file }, encoding: 'utf8', cwd: dir, timeout: 20_000 });
  const written = cli('report', run, '--out', join(dir, 'out'));
  assert.equal(written.status, 0, written.stderr);
  assert.match(readFileSync(join(dir, 'out', 'report.md'), 'utf8'), new RegExp(`^# Run report ${run}`));
  assert.match(readFileSync(join(dir, 'out', 'report.html'), 'utf8'), /<svg/);
  const printed = cli('report', 'latest');
  assert.equal(printed.status, 0, printed.stderr);
  assert.match(printed.stdout, new RegExp(`^# Run report ${run}`));
  const all = cli('report', 'all');
  assert.equal(all.status, 0, all.stderr);
  assert.match(all.stdout, /# Run report all events/);
  const live = cli('report', '--live', '--for', '1500');
  assert.equal(live.status, 0, live.stderr);
  assert.match(live.stdout, /## Live: new events\n[\s\S]*# Run report/); // the report, the stream, the report again
});

finishFile();
