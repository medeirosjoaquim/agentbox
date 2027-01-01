// The runs area of the hub's tests, moved from test/hub.test.ts (#369) onto the shared harness.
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
ports.next = 3600; // this file's ports for hubs run as their own process


test('login runs setup-token, then stores the token under the subscription secret', () => {
  const dir = mkdtempSync(join(tmpdir(), 'login-'));
  for (const bin of ['claude', 'msb']) {
    writeFileSync(join(dir, bin), `#!/bin/sh\necho "${bin} $*" >> "${dir}/calls"\n`);
    chmodSync(join(dir, bin), 0o755);
  }
  writeFileSync(join(dir, 'hub.config.json'), JSON.stringify({ orchestrator: 'claude', harnesses: { claude: {
    kind: 'claude', secrets: { CLAUDE_CODE_OAUTH_TOKEN: { store: 'claude', hosts: ['api.anthropic.com'] } } } } }));
  execSync(`"${process.execPath}" "${fileURLToPath(new URL('../hub/cli.ts', import.meta.url))}" login claude`,
    { env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, HUB_CONFIG: join(dir, 'hub.config.json') }, stdio: 'pipe' });
  assert.deepEqual(readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').filter((l) => !l.startsWith('msb ls')),
    ['claude setup-token', 'msb secret set --value-stdin agentbox/claude']);

  // A provider your config does not use yet: the key is stored and you are told what to add.
  writeFileSync(join(dir, 'calls'), '');
  const out = execSync(`"${process.execPath}" "${fileURLToPath(new URL('../hub/cli.ts', import.meta.url))}" login openai`,
    { env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, HUB_CONFIG: join(dir, 'hub.config.json') }, encoding: 'utf8', stdio: 'pipe' });
  assert.equal(readFileSync(join(dir, 'calls'), 'utf8').split('\n').find((l) => l.startsWith('msb secret')), 'msb secret set --value-stdin agentbox/openai');
  assert.match(out, /"OPENAI_API_KEY"/);

  // Pi is signed in to zai: its key is piped into msb, and nothing is pasted.
  writeFileSync(join(dir, 'pi'), `#!/bin/sh\ncase "$2" in print-api-key) echo from-pi;; esac\n`);
  writeFileSync(join(dir, 'msb'), `#!/bin/sh\nif [ "$1 $2" = "secret set" ]; then cat > "${dir}/value"; fi\n`);
  chmodSync(join(dir, 'pi'), 0o755);
  execSync(`"${process.execPath}" "${fileURLToPath(new URL('../hub/cli.ts', import.meta.url))}" login zai`,
    { env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, HUB_CONFIG: join(dir, 'hub.config.json') }, stdio: 'pipe' });
  assert.equal(readFileSync(join(dir, 'value'), 'utf8'), 'from-pi\n');
});

test('the refusal names several missing dependencies as tasks, and one as a task', async () => {
  const { sh, start, collect, code } = collecting();
  const a = await code('a');
  const b = await code('b');
  const both = await start([a.id, b.id]);
  await assert.rejects(collect(both), new RegExp(`lacks the work of tasks ${a.id}, ${b.id}\\. `));
  sh(`git merge -q --no-ff --no-edit hub/task/${a.id}`); // a merge commit of its own, with b still missing
  await assert.rejects(collect(both), new RegExp(`lacks the work of task ${b.id}\\. `));
});

test('a failed diamond dependency keeps the child waiting; once both parents are done it starts from main', async () => {
  const { sh, made, base, ref } = project();
  const { store, scheduler } = await made();
  const planner = () => scheduler.progress().find((p) => p.name === 'planner')!;
  const b = store.createTask({ title: 'b', spec: 'GITFAIL GITPART LEAD-', role: 'coder', createdBy: 'human' }); // fails once
  const c = store.createTask({ title: 'c', spec: 'GITPART:c LEAD-', role: 'reviewer', createdBy: 'human' });
  const d = store.createTask({ title: 'd', spec: 'MERGE-DEPS LEAD-', role: 'planner', createdBy: 'human', dependsOn: [b, c] });
  await until(() => store.task(b)!.status === 'failed' && store.task(c)!.status === 'done');
  await settle(); // several ticks with the planner free
  assert.notEqual(planner().state, 'active'); // it was free the whole time, and had nothing to do
  assert.deepEqual((({ status, owner, prepared }) => ({ status, owner, prepared }))(store.task(d)!), { status: 'ready', owner: null, prepared: 0 });
  assert.equal(ref(`refs/base/${d}`), ''); // no base was chosen behind the blocker's back
  assert.equal(ref(`refs/heads/task/${d}`), '');
  assert.match(sh(`git --git-dir repo.git ls-tree --name-only task/${b}`), /failed/); // what b committed is kept, as for any failed task

  assert.ok(store.retry(b));
  await until(() => store.task(d)!.status === 'done');
  assert.equal(store.task(b)!.status, 'done');
  assert.equal(base(d), ref('refs/heads/main')); // two parents: main, not the first parent's failed branch
  assert.equal(sh(`git --git-dir repo.git merge-base --is-ancestor task/${b} task/${d} && git --git-dir repo.git merge-base --is-ancestor task/${c} task/${d} && echo both`), 'both');
  assert.match(sh(`git --git-dir repo.git show task/${d}:login.txt`), /^\d+$/); // it ran: both parents' files are in its result
  assert.equal(sh(`git --git-dir repo.git ls-tree --name-only task/${d}`).split('\n').sort().join(), 'README,c.txt,login.txt'); // b's retry started clean, so failed.txt is gone
  assert.match(sh(`git --git-dir repo.git show task/${d}:c.txt`), /^\d+$/);
});

test('a cancelled parent keeps its child waiting; the retried parent done, the child starts from its branch', async () => {
  const { dir, sh, made, base, ref } = project();
  const { store, scheduler } = await made();
  const b = store.createTask({ title: 'b', spec: 'HANGONCE GITPART LEAD-', role: 'coder', createdBy: 'human' });
  const d = store.createTask({ title: 'd', spec: 'GITPART LEAD-', role: 'reviewer', createdBy: 'human', dependsOn: [b] });
  await until(() => store.task(b)!.prepared === 1 && existsSync(join(dir, 'hung.txt'))); // its turn is in flight
  await scheduler.cancel(b, 'too slow');
  assert.equal(store.task(b)!.status, 'failed');
  await settle();
  assert.equal((({ status, owner, prepared }) => `${status} ${owner} ${prepared}`)(store.task(d)!), 'ready null 0');
  assert.equal(ref(`refs/base/${d}`), '');
  assert.equal(ref(`refs/heads/task/${d}`), '');

  assert.ok(store.retry(b));
  await until(() => store.task(d)!.status === 'done');
  assert.equal(store.task(b)!.status, 'done');
  assert.equal(base(d), ref(`refs/heads/task/${b}`)); // one parent: its branch, after the retry
  assert.equal(sh(`git --git-dir repo.git merge-base task/${b} task/${d}`), ref(`refs/heads/task/${b}`)); // b's work is where d started
});

test('a task for a role nobody has waits, and runs once a worker with that role is spawned', async () => {
  const { store, fleet } = await hub({ harnesses: { fake: { kind: 'custom', command: fake, runner: 'local', cwd: scratch() } } });
  const t = store.createTask({ title: 'x', spec: 'LEAD-', role: 'nobody', createdBy: 'human' });
  await settle();
  assert.equal((({ status, owner }) => `${status} ${owner}`)(store.task(t)!), 'ready null');
  const name = fleet.spawn('fake', 'nobody');
  await until(() => store.task(t)!.status === 'done');
  assert.equal(store.task(t)!.owner, name);
});

test('heartbeat: a due agent runs one opt-in turn with its purpose, persists the next due time, and coalesces missed ticks', async () => {
  // Issue #67: the scheduler runs a heartbeat turn when an agent's interval is due, not just shows it.
  const dir = mkdtempSync(join(tmpdir(), 'hb-run-'));
  const file = join(dir, 'hub.config.json');
  writeFileSync(file, JSON.stringify({ port: ports.take(), db: 'hub.db', tickMs: 20, retryBaseMs: 0, maxAttempts: 5,
    agents: [agent('triage', { heartbeat: { intervalMinutes: 1, purpose: 'triage new issues' } })] }));
  const peek = <T>(fn: (s: Store) => T): T => { const s = new Store(join(dir, 'hub.db')); try { return fn(s); } finally { s.close(); } };

  let run = hubProcess(dir, process.env.PATH!);
  // The first tick schedules the heartbeat without running it: a due time is persisted, no turn yet.
  await until(() => peek((s) => s.heartbeatOf('triage')?.due_at != null));
  assert.equal(peek((s) => s.turnsLastHour('triage')), 0, 'no turn ran before the heartbeat was due');
  assert.equal(peek((s) => s.heartbeatOf('triage')!.occurrences), 0);

  // Make it due now, as if the interval had passed (or the hub was down for several intervals).
  peek((s) => s.setHeartbeatDue('triage', Date.now() - 5 * 60_000));
  await until(() => peek((s) => s.heartbeatOf('triage')!.occurrences) >= 1);
  // One turn ran even though it was overdue by several intervals: missed ticks coalesce into one.
  assert.equal(peek((s) => s.heartbeatOf('triage')!.occurrences), 1, 'overdue ticks coalesce into one turn');
  assert.equal(peek((s) => s.turnsLastHour('triage')), 1, 'the heartbeat turn counted against the hourly budget');
  assert.ok(peek((s) => s.heartbeatOf('triage')!.due_at!) > Date.now(), 'the next due time moved into the future');
  await run.signal('SIGINT');
  assert.equal(run.stderr(), '');
});

test('a run does parallel build steps, a join, a review with a bounded fix loop and a human decision, while the agents talk to each other', async () => {
  const { cfg, store, tokens } = await hub(runners);
  const lead = await leadClient(cfg, tokens);
  const started = JSON.parse(await lead.call('start_run', { goal: 'login', steps: [
    { n: 1, title: 'login form', spec: 'RUN-PEER', role: 'coder' },
    { n: 2, title: 'login api', spec: 'RUN-PEER', role: 'coder' },
    { n: 3, title: 'wire up', spec: 'RUN-DEPS', role: 'coder', depends_on: [1, 2] },
    { n: 4, title: 'review', spec: 'RUN-REVIEW', role: 'reviewer', kind: 'review', depends_on: [3], max_fixes: 1 },
    { n: 5, title: 'ship?', kind: 'decision', question: 'Ship the login?', depends_on: [4] },
    { n: 6, title: 'cool down', kind: 'timer', wait_seconds: 1, depends_on: [5] },
    { n: 7, title: 'announce', spec: 'RUN-OK', role: 'coder', depends_on: [6] },
  ] }));
  assert.equal(started.id, 1);
  assert.equal(started.status, 'active');
  assert.equal(started.steps.length, 7);
  assert.deepEqual(started.steps.map((s: { kind: string; depends_on: number[] }) => [s.kind, s.depends_on]),
    [['work', []], ['work', []], ['work', [1, 2]], ['review', [3]], ['decision', [4]], ['timer', [5]], ['work', [6]]]);
  // The first tick makes a task for each of the two independent steps, and nothing for the ones behind them.
  await until(() => statuses(store, 1).slice(0, 2).every((s) => s !== 'pending')); // dispatched, and perhaps taken already
  assert.deepEqual(view(store, 1).steps.map((s) => [s.n, s.task]), [[1, 1], [2, 2], [3, null], [4, null], [5, null], [6, null], [7, null]]);
  // Both build steps run at once, each on its own branch, and each heard from the other before it finished.
  await until(() => statuses(store, 1)[3] === 'fixing');
  const v1 = view(store, 1);
  assert.deepEqual(v1.steps.slice(0, 2).map((s) => [s.task, s.output]), [[1, 'peer: yes'], [2, 'peer: yes']]);
  assert.ok(store.recentMessages().some((m) => m.sender === 'coder' && m.recipient === 'coder2' || m.sender === 'coder2' && m.recipient === 'coder'));
  assert.equal(v1.steps[2]!.output, 'deps: 2'); // the join had both branches
  // The review failed once; the fix went to a coder with the reviewed work and the review branch, and the review runs again.
  const fix = v1.steps[3]!;
  assert.deepEqual([fix.status, fix.fixes, fix.max_fixes, fix.attempts], ['fixing', 1, 1, 1]);
  assert.deepEqual([v1.steps[3]!.task, v1.steps[3]!.fix_task], [4, 5]); // the failed review, and the fix made for it
  const fixTask = store.task(v1.steps[3]!.fix_task!)!;
  assert.equal(fixTask.role, 'coder');
  assert.match(fixTask.spec, /Review \(task 4\): needs fix[\s\S]*RUN-REVIEW/);
  assert.deepEqual(store.dependencies(fixTask.id).map((d) => d.id), [3]); // the reviewed work: a task cannot wait for a failed one
  await until(() => statuses(store, 1)[4] === 'waiting');
  const v2 = view(store, 1);
  assert.deepEqual([v2.steps[3]!.status, v2.steps[3]!.attempts, v2.steps[3]!.output], ['done', 2, 'approved']);
  assert.deepEqual(store.dependencies(v2.steps[3]!.task!).map((d) => d.id), [3, fixTask.id]); // the work and the fix
  // The human is asked once, with the command to answer; nothing goes on until they do.
  const asked = () => toHuman(store).filter(([, b]) => b.startsWith('Run 1 needs a decision'));
  assert.equal(asked().length, 1);
  assert.match(asked()[0]![1], /step 5 "ship\?": Ship the login\?\n\nAnswer with: npm run cli -- run decide 1 "<your answer>"/);
  assert.match(v2.next_action, /Step 5 "ship\?" waits for your answer: npm run cli -- run decide 1 "<your answer>"/);
  await settle();
  assert.equal(statuses(store, 1)[5], 'pending');
  assert.match(await lead.call('status'), /"runs": \[[\s\S]*"id": 1,[\s\S]*"current": \[[\s\S]*"5 \\"ship\?\\": waits for the human's answer"/);
  decideRun(store, cfg, 1, 'yes, ship it');
  await until(() => store.getRun(1)!.status === 'done');
  const done = view(store, 1);
  assert.deepEqual(done.steps.slice(4).map((s) => [s.status, s.output]), [['done', 'yes, ship it'], ['done', 'waited 1 seconds'], ['done', 'ok']]);
  assert.equal(done.result, '7 of 7 steps done.');
  assert.deepEqual(toHuman(store).filter(([, b]) => b.startsWith('Run 1 done')), [['hub', 'Run 1 done: login (7 of 7 steps done.)']]);
  assert.ok(toLead(store).some(([, b]) => b === 'Run 1, step 5 "ship?": the human decided: yes, ship it'));
  assert.equal(toLead(store).filter(([, b]) => b.startsWith('Run 1 done')).length, 1);
  assert.equal(JSON.parse(await lead.call('get_run', { id: 1 })).blockers.length, 0);
  await lead.close();
});

test('a run hands off a committed change between workers: one commits and messages the SHA, the dependent verifies it', async () => {
  const { cfg, store, tokens } = await hub(runners);
  const lead = await leadClient(cfg, tokens);
  const started = JSON.parse(await lead.call('start_run', { goal: 'handoff', steps: [
    { n: 1, title: 'write feature', spec: 'RUN-HANDOFF coder2', role: 'coder' },
    { n: 2, title: 'verify feature', spec: 'RUN-HANDOFF-RECV', role: 'coder', depends_on: [1] },
  ] }));
  assert.equal(started.id, 1);
  assert.equal(started.status, 'active');
  // Step 1 runs first, commits, and messages the SHA to coder2.
  await until(() => statuses(store, 1)[0] === 'done');
  const v = view(store, 1);
  assert.equal(v.steps[0]!.output, 'handed off');
  const t1 = store.task(v.steps[0]!.task!)!;
  assert.ok(t1.commit_sha, 'step 1 has a commit SHA');
  // Step 2 starts after step 1, receives the message, verifies the commit, and finishes.
  await until(() => store.getRun(1)!.status === 'done');
  const done = view(store, 1);
  assert.deepEqual(done.steps.map((s) => [s.status, s.output]), [['done', 'handed off'], ['done', 'handoff received']]);
  assert.equal(done.result, '2 of 2 steps done.');
  // The handoff message was sent between the two coder agents.
  assert.ok(store.recentMessages().some((m) => m.sender.startsWith('coder') && m.recipient.startsWith('coder') && m.body.includes('handoff commit')));
  await lead.close();
});

test('start_run and revise_run refuse plans the hub cannot run, and no more than 10 runs are open', async () => {
  const { cfg, store, tokens } = await hub({ ...led, agents: [agent('coder')] });
  const lead = await leadClient(cfg, tokens);
  const refused = async (steps: unknown[], re: RegExp) => assert.match(await lead.call('start_run', { goal: 'g', steps }), re);
  await refused([{ n: 1, title: 'a', spec: 'x', role: 'coder', depends_on: [2] }], /depends on unknown step 2/);
  await refused([{ n: 1, title: 'a', spec: 'x', role: 'coder', depends_on: [2] }, { n: 2, title: 'b', spec: 'x', role: 'coder', depends_on: [1] }], /in a circle/);
  await refused([{ n: 1, title: 'a', spec: 'x' }], /needs a role/);
  await refused([{ n: 1, title: 'a', kind: 'decision' }], /needs a question/);
  await refused([{ n: 1, title: 'a', kind: 'timer' }], /needs wait_seconds/);
  await refused([{ n: 1, title: 'a', spec: 'x', role: 'reviewer', kind: 'review', max_fixes: 4 }], /<=3/);
  await refused([{ n: 1, title: 'a', spec: 'x', role: 'coder', max_fixes: 1 }], /only a review step has max_fixes/);
  await refused([{ n: 1, title: 'a', spec: 'x', role: 'orchestrator' }], /orchestrator/);
  await refused([{ n: 1, title: 'a\nb', spec: 'x', role: 'coder' }], /one line/);
  await refused([{ n: 1, title: 'a', spec: 'x', role: 'coder' }, { n: 1, title: 'b', spec: 'x', role: 'coder' }], /unique/);
  assert.equal(store.tasks().length, 0); // nothing was made for a refused plan
  // A revision replaces the steps that have not started; one that is underway stays as it is.
  const run = startRun(store, 'revise me', [
    { n: 1, title: 'nobody', spec: 'RUN-OK', role: 'ghost' }, { n: 2, title: 'later', spec: 'RUN-OK', role: 'coder', depends_on: [1] }], 'human');
  await until(() => store.step(run, 1)!.status === 'queued'); // its task exists; nobody has the role to take it
  const revised = JSON.parse(await lead.call('revise_run', { id: run, steps: [
    { n: 2, title: 'later still', spec: 'RUN-OK', role: 'coder', depends_on: [1] }, { n: 3, title: 'last', spec: 'RUN-OK', role: 'coder', depends_on: [2] }] }));
  assert.equal(revised.version, 2);
  assert.deepEqual(revised.steps.map((s: { n: number; title: string; status: string; task: number }) => [s.n, s.title, s.status, s.task]),
    [[1, 'nobody', 'queued', 1], [2, 'later still', 'pending', null], [3, 'last', 'pending', null]]);
  assert.match(await lead.call('revise_run', { id: run, steps: [{ n: 1, title: 'again', spec: 'x', role: 'coder' }] }), /already underway or finished/);
  assert.match(await lead.call('revise_run', { id: run, steps: [{ n: 2, title: 'b', spec: 'x', role: 'coder', depends_on: [3] }, { n: 3, title: 'c', spec: 'x', role: 'coder', depends_on: [2] }] }), /in a circle/);
  assert.match(await lead.call('revise_run', { id: 99, steps: [{ n: 1, title: 'a', spec: 'x', role: 'coder' }] }), /No run 99/);
  // Ten open runs at most, whoever starts them.
  for (let i = store.getRun(run)!.id + 1; i <= 10; i++) startRun(store, `goal ${i}`, [{ n: 1, title: 't', spec: 'RUN-OK', role: 'ghost' }], 'human');
  assert.throws(() => startRun(store, 'one too many', [{ n: 1, title: 't', spec: 'RUN-OK', role: 'ghost' }], 'human'), /10 runs are already open/);
  assert.match(await lead.call('start_run', { goal: 'g', steps: [{ n: 1, title: 't', spec: 'x', role: 'ghost' }] }), /10 runs are already open/);
  await lead.close();
});

test('a failed step blocks what waits on it and says so once; the human retries it or cancels the run', async () => {
  rmSync(MARKER, { force: true });
  const { cfg, store } = await hub(runners);
  const run = startRun(store, 'fix me', [
    { n: 1, title: 'api', spec: 'RUN-FAIL-ONCE', role: 'coder' },
    { n: 2, title: 'ui', spec: 'RUN-OK', role: 'coder', depends_on: [1] },
    { n: 3, title: 'docs', spec: 'RUN-OK', role: 'coder' },
  ], 'human');
  const standalone = store.createTask({ title: 'standalone', spec: 'RUN-OK', role: 'coder', createdBy: 'human' }); // outside any run
  await until(() => store.getRun(run)!.status === 'blocked');
  const v = view(store, run);
  assert.deepEqual(v.steps.map((s) => s.status).slice(0, 2), ['failed', 'blocked']);
  const api = v.steps[0]!.task!;
  assert.deepEqual(v.blockers, [`1 "api" failed (task ${api}): broken`, '2 "ui" waits for step 1']);
  assert.ok(!v.current.some((c) => c.startsWith('2 "ui"'))); // what waits on the failure is not current
  assert.match(v.next_action, /Retry the failed step: npm run cli -- run retry 1 <step> \(without a step number for all of them\), or cancel the run: npm run cli -- run cancel 1\./);
  const told = () => toHuman(store).filter(([, b]) => b.startsWith(`Run ${run} is blocked`));
  assert.deepEqual(told(), [['hub', `Run 1 is blocked: step 1 "api" (task ${api}) failed: broken Steps 2 wait on it. Retry it: npm run cli -- run retry 1 1; or cancel the run: npm run cli -- run cancel 1.`]]);
  assert.ok(toLead(store).some(([, b]) => b === told()[0]![1]));
  await until(() => store.task(standalone)!.status === 'done'); // a task outside the run is not held up
  await until(() => statuses(store, run)[2] === 'done'); // and so was the step beside the failure
  await settle();
  assert.equal(told().length, 1); // and only once, however many ticks pass
  assert.equal(store.tasks().length, 3); // nothing was dispatched behind the failure: api, docs and the standalone task
  assert.throws(() => retryRun(store, cfg, run, 2), /Step 2 waits on step 1, which is not done. Retry that one./);
  assert.throws(() => retryRun(store, cfg, run, 3), /Nothing to retry/);
  retryRun(store, cfg, run, 1);
  assert.deepEqual(statuses(store, run), ['queued', 'pending', 'done']);
  assert.equal(store.getRun(run)!.status, 'active');
  assert.equal(store.task(api)!.attempts, 0);
  await until(() => store.getRun(run)!.status === 'done');
  const after = view(store, run);
  assert.deepEqual(after.steps.map((s) => [s.status, s.output]), [['done', 'ok now'], ['done', 'ok'], ['done', 'ok']]);
  assert.deepEqual(told().length, 1);
  assert.equal(toHuman(store).filter(([, b]) => b.startsWith('Run 1 done')).length, 1);
  assert.ok(toLead(store).some(([, b]) => b === 'Run 1 "fix me": step 1 queued again by the human.'));
  rmSync(MARKER, { force: true });
});

test('cancel_run stops the open tasks and marks the rest cancelled', async () => {
  const { cfg, store, tokens } = await hub({ ...led, agents: [agent('coder')] });
  const run = startRun(store, 'stop me', [{ n: 1, title: 'hang', spec: 'RUN-HANG', role: 'coder' }, { n: 2, title: 'after', spec: 'RUN-OK', role: 'coder', depends_on: [1] }], 'human');
  await until(() => store.step(run, 1)!.status === 'running');
  const lead = await leadClient(cfg, tokens);
  const cancelled = JSON.parse(await lead.call('cancel_run', { id: run }));
  assert.equal(cancelled.status, 'cancelled');
  assert.deepEqual(cancelled.steps.map((s: { status: string; task: number }) => [s.status, s.task]), [['cancelled', 1], ['cancelled', null]]);
  assert.equal(cancelled.result, 'Cancelled with 0 of 2 steps done.');
  assert.equal(cancelled.next_action, 'Cancelled with 0 of 2 steps done.');
  assert.equal(store.task(1)!.status, 'failed');
  assert.equal(store.taskMetrics().find((m) => m.task_id === 1)!.outcome, 'cancelled');
  await settle();
  assert.equal(store.tasks().length, 1); // the step behind it never started
  assert.deepEqual(toHuman(store).filter(([, b]) => b.startsWith('Run 1 cancelled')), [['hub', 'Run 1 cancelled: stop me']]);
  assert.match(await lead.call('cancel_run', { id: run }), /Run 1 is cancelled/);
  assert.match(await lead.call('retry_run', { id: run }), /Run 1 is cancelled/);
  assert.throws(() => retryRun(store, cfg, run, 1), /Run 1 is cancelled/);
  await lead.close();
});

test('after a restart the hub resumes a run at a timer, a human wait, a completed step and a pending dispatch, repeating nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'runs-'));
  const file = join(dir, 'hub.config.json');
  const thePort = ports.take();
  writeFileSync(file, JSON.stringify({ ...led, port: thePort, db: 'hub.db', tickMs: 20, agents: [agent('coder')] }));
  const peek = <T>(fn: (s: Store) => T): T => { const s = new Store(join(dir, 'hub.db')); try { return fn(s); } finally { s.close(); } };
  const asked = () => peek((s) => toHuman(s).filter(([, b]) => b.startsWith('Run 1 needs a decision')));
  { const s = new Store(join(dir, 'hub.db')); startRun(s, 'restarts', [
    { n: 1, title: 'cool off', kind: 'timer', wait_seconds: 1 },
    { n: 2, title: 'ship?', kind: 'decision', question: 'Ship it?', depends_on: [1] },
    { n: 3, title: 'build', spec: 'RUN-OK', role: 'coder', depends_on: [2] },
    { n: 4, title: 'unclaimed', spec: 'RUN-OK', role: 'ghost', depends_on: [3] },
  ], 'human'); s.close(); }
  // at a timer
  let run = hubProcess(dir, process.env.PATH!);
  await until(() => peek((s) => s.step(1, 1)?.status === 'waiting'));
  await run.signal('SIGINT');
  assert.equal(run.stderr(), '');
  // at a human wait: the timer ends after the restart, and the question is asked
  run = hubProcess(dir, process.env.PATH!);
  await until(() => asked().length === 1);
  await run.signal('SIGINT');
  run = hubProcess(dir, process.env.PATH!);
  await until(() => peek((s) => s.step(1, 2)?.status === 'waiting' && asked().length === 1));
  assert.equal(asked().length, 1); // the question is not asked a second time
  // the human answers from the CLI, beside the running hub
  assert.equal(cliRun(file, 'run', 'decide', '1', 'yes').status, 0, 'decide');
  // at a completed step and a pending dispatch: nobody has the role of the last step
  await until(() => peek((s) => s.step(1, 3)?.status === 'done' && s.step(1, 4)?.task_id !== null))
    .catch((e: Error) => { throw new Error(`${e.message}; hub said: ${run.stderr()}; steps: ${JSON.stringify(peek((s) => s.runSteps(1).map((x) => [x.n, x.status, x.task_id])))} tasks: ${JSON.stringify(peek((s) => s.tasks().map((t) => [t.id, t.status, t.summary])))}`); });
  const before = peek((s) => ({ tasks: s.tasks().map((t) => [t.id, t.status, t.summary]), steps: s.runSteps(1).map((s) => [s.n, s.status, s.task_id, s.output]) }));
  assert.deepEqual(before.tasks, [[1, 'done', 'ok'], [2, 'ready', null]]);
  await run.signal('SIGINT');
  run = hubProcess(dir, process.env.PATH!);
  await settle(); // many ticks
  assert.deepEqual(peek((s) => ({ tasks: s.tasks().map((t) => [t.id, t.status, t.summary]), steps: s.runSteps(1).map((s) => [s.n, s.status, s.task_id, s.output]) })), before);
  assert.equal(asked().length, 1);
  assert.equal(peek((s) => s.getRun(1)!.status), 'active');
  // The run is cancelled from the human's side; the queued task goes with it, and the hub sees it.
  assert.equal(cliRun(file, 'run', 'cancel', '1').status, 0, 'cancel');
  await settle();
  assert.deepEqual(peek((s) => [s.getRun(1)!.status, s.task(2)!.status, s.runSteps(1).map((x) => x.status)]), ['cancelled', 'failed', ['done', 'done', 'done', 'cancelled']]);
  assert.equal(peek((s) => s.taskMetrics().find((m) => m.task_id === 2)!.outcome), 'cancelled');
  assert.deepEqual(asked().length, 1);
  assert.equal(peek((s) => toHuman(s).filter(([, b]) => b.startsWith('Run 1 cancelled')).length), 1);
  assert.match(cliRun(file, 'run', 'retry', '1').stderr, /Run 1 is cancelled/);
  assert.equal(cliRun(file, 'run', 'retry', '1').status, 1);
  await run.signal('SIGINT');
  assert.equal(run.stderr(), '');
});

test('a turn cut off in its tool step: ACP redoes all of it, a durable worker continues from what it committed', async () => {
  const d = durableDir();
  const acp = durableDir();
  const { store, scheduler } = await hub({ agents: [agent('coder', { command: durable, durable: true, env: d.env })] });
  const b = await hub({ agents: [agent('coder', { env: acp.env })] });
  const a = b.store;
  const mine = store.createTask({ title: 'steps', spec: 'DURABLE: a text, a tool step that dies the first time, a text', role: 'coder', createdBy: 'human' });
  const theirs = a.createTask({ title: 'steps', spec: 'DURABLE: the same steps over ACP', role: 'coder', createdBy: 'human' });
  await until(() => store.task(mine)!.status === 'done' && a.task(theirs)!.status === 'done');
  await until(() => !['active', 'suspect'].includes(scheduler.progress().find((p) => p.name === 'coder')!.state)); // its turn goes on with the re-prompt
  assert.equal(a.task(theirs)!.summary, 'ran ABABC'); // the text before the crash was made again
  assert.equal(store.task(mine)!.summary, 'ran ABBC'); // only the step that was not committed
  const steps = d.journal().filter((e: { e: string }) => e.e === 'step');
  assert.deepEqual(steps.map((e: { name: string; state: string; attempt: number }) => [e.name, e.state, e.attempt]),
    [['A', 'running', 1], ['A', 'done', 1], ['B', 'running', 1], ['B', 'running', 2], ['B', 'done', 2], ['C', 'running', 1], ['C', 'done', 1]]);
  const admits = d.journal().filter((e: { e: string }) => e.e === 'admit');
  assert.equal(admits.length, 2); // the input that was cut off, and the hub's "still open" prompt after it: nothing more
  assert.equal(new Set(admits.map((e: { id: string }) => e.id)).size, 2);
  assert.equal(store.pendingRequest('coder'), null); // answered, so nothing is kept to send again
});

test('cancelling aborts the run: it is not continued at the next turn', async () => {
  const d = durableDir();
  const { store, scheduler } = await hub({ agents: [agent('coder', { command: durable, durable: true, env: d.env })] });
  const a = store.createTask({ title: 'hang', spec: 'DURABLE-HANG', role: 'coder', createdBy: 'human' });
  await until(() => d.journal().some((e: { e: string; name: string; state: string }) => e.e === 'step' && e.name === 'B' && e.state === 'running'));
  await scheduler.cancel(a, 'enough');
  await until(() => d.journal().some((e: { e: string }) => e.e === 'end')); // the worker recorded the abort before it was killed
  assert.deepEqual(d.journal().filter((e: { e: string }) => ['step', 'end'].includes(e.e)).slice(-2).map((e: { state?: string; status?: string }) => e.state ?? e.status),
    ['aborted', 'aborted']);
  assert.equal(store.pendingRequest('coder'), null);

  // The next task starts a run of its own: nothing of the cancelled one is continued.
  const b = store.createTask({ title: 'next', spec: 'DURABLE', role: 'coder', createdBy: 'human' });
  await until(() => store.task(b)!.status === 'done');
  await until(() => d.journal().filter((e: { e: string }) => e.e === 'end').length >= 2);
  assert.equal(d.ran(), 'ABABBC');
  assert.deepEqual(d.journal().filter((e: { e: string }) => e.e === 'end').map((e: { id: string; status: string }) => e.status).slice(0, 2), ['aborted', 'done']);
});

test('a step that keeps crashing ends at its restart limit, and the hub gives up by its own count', async () => {
  const d = durableDir();
  const { store } = await hub({ agents: [agent('coder', { command: durable, durable: true, env: { ...d.env, DURABLE_RESTART_LIMIT: '1' } })] }); // pi-durable's default is 5
  const a = store.createTask({ title: 'loop', spec: 'DURABLE-LOOP', role: 'coder', createdBy: 'human' });
  await until(() => store.task(a)!.status === 'failed');
  assert.equal(store.taskMetrics()[0]!.outcome, 'gave_up');
  assert.equal(d.ran(), 'AB'); // B was started once and never again: not at its limit, and the re-prompt has nothing left to do
  assert.deepEqual(d.journal().filter((e: { e: string }) => e.e === 'end').map((e: { status: string; reason?: string }) => [e.status, e.reason ?? null]),
    [['unanswered', 'restart_limit'], ['done', null]]);
});

test('heartbeat turn: skipped and rescheduled when paused by the hourly limit, waiting on the human, or out of run budget', async () => {
  // Hourly limit: the heartbeat itself is a turn, so with one turn per hour the next heartbeat is paused.
  {
    const { due, settled, turns, worker } = await heartbeatHub({ hub: { maxTurnsPerHour: 1 } });
    due();
    await until(() => turns() === 1);
    due();
    await settled();
    assert.equal(turns(), 1);
    assert.ok(worker().heartbeatDue! > Date.now());
  }
  // Waiting on the human.
  {
    const { store, due, settled, turns, worker } = await heartbeatHub();
    const a = store.createTask({ title: 'ask', spec: 'WAIT-INBOX', role: 'triage', createdBy: 'human' });
    await until(() => store.task(a)!.status === 'waiting' && store.task(a)!.waiting_on === 'human' && turns() === 1);
    due();
    await settled();
    assert.equal(turns(), 1);
    assert.ok(worker().heartbeatDue! > Date.now());
    assert.equal(store.task(a)!.status, 'waiting'); // untouched
  }
  // Run budget: one heartbeat turn per run.
  {
    const { due, settled, turns, worker } = await heartbeatHub({ maxTurnsPerRun: 1 });
    due();
    await until(() => turns() === 1);
    due();
    await settled();
    assert.equal(turns(), 1);
    assert.ok(worker().heartbeatDue! > Date.now());
  }
});

test('the config takes run limits; the budget is reported with the cost the meter measured, and no limits means none', async () => {
  const none = parseConfig({ agents: [agent('coder')] });
  assert.deepEqual(budgetLimits(none), { turns: null, timeMs: null, cost: null });
  const some = parseConfig({ agents: [agent('coder')], limits: { turns: 10, minutes: 1.5, cost: 5 } });
  assert.deepEqual(budgetLimits(some), { turns: 10, timeMs: 90_000, cost: 5 });
  assert.throws(() => parseConfig({ agents: [agent('coder')], limits: { turns: 0 } }));
  assert.throws(() => parseConfig({ agents: [agent('coder')], limits: { hours: 1 } })); // minutes, not hours

  const { cfg, tokens, scheduler } = await hub({ ...led, agents: [agent('coder')], limits: { turns: 10, minutes: 1.5, cost: 5 } });
  // Seen by the lead, as everything about the team is.
  const lead = await client(cfg.port, tokens.of('orchestrator-fake'));
  const run = JSON.parse(((await lead.callTool({ name: 'status', arguments: {} })).content as { text: string }[])[0]!.text).budget;
  await lead.close();
  run.turns.used = 0; run.time_ms.used = 0; // whatever turns the lead itself has had by now
  assert.deepEqual(run, { turns: { used: 0, limit: 10 }, time_ms: { used: 0, limit: 90_000 },
    cost: { limit: 5, used: 0, unpriced_calls: 0, note: 'spent of 5 USD' }, paused: null, started_at: run.started_at });
  assert.equal(scheduler.budget().cost.used, 0);
});

test('workers do not share the last turn: the budget is taken atomically, the limit pauses the run once, and the human overrides', async () => {
  const { store, scheduler } = await hub({ limits: { turns: 2 }, coordination: { routing: 'push' } });
  // The store alone: with one turn left, two reservations in a row give it to one and pause on the other.
  scheduler.budget();
  const run = store.currentBudget()!;
  store.setBudgetLimits({ turns: 1, timeMs: null, cost: null });
  assert.equal(store.reserveTurn('coder').turns_used, 1);
  assert.throws(() => store.reserveTurn('reviewer'), /Run limit reached: turn limit\. The run is paused\./);
  assert.equal(store.currentBudget()!.paused_reason, 'Run limit reached: turn limit. The run is paused.');
  assert.throws(() => store.reserveTurn('planner'), /paused\./); // and stays so
  store.setBudgetLimits({ turns: 3, timeMs: null, cost: null });
  assert.ok(store.currentBudget()!.paused_reason); // raising the limits is not resuming
  store.resumeBudget();
  assert.equal(store.reserveTurn('planner').turns_used, 2);

  // Through the hub: three workers, one turn left. One gets it; the others see the pause, and nobody is told twice.
  const tasks = ['coder', 'reviewer', 'planner'].map((role) => store.createTask({ title: 'x', spec: 'LEAD-', role, createdBy: 'human' }));
  await until(() => store.currentBudget()!.paused_reason !== null && tasks.some((id) => store.task(id)!.status === 'done'));
  await settle();
  assert.equal(tasks.filter((id) => store.task(id)!.status === 'done').length, 1);
  assert.deepEqual(tasks.filter((id) => store.task(id)!.status !== 'done').map((id) => store.task(id)!.status), ['ready', 'ready']); // never claimed
  assert.equal(store.currentBudget()!.turns_used, 3);
  assert.deepEqual(scheduler.progress().map((p) => p.state), ['paused (run limit)', 'paused (run limit)', 'paused (run limit)']);
  const told = store.recentMessages().filter((m) => m.recipient === 'human' && m.body.startsWith('Run limit reached'));
  assert.equal(told.length, 1);
  assert.match(told[0]!.body, /npm run cli -- budget resume/);
  assert.equal(scheduler.budget().paused, 'Run limit reached: turn limit. The run is paused.');

  // The human raises the limit and lets it go on: the queued work runs, and nothing is hit.
  store.setBudgetLimits({ turns: 5, timeMs: null, cost: null });
  store.resumeBudget();
  await until(() => tasks.every((id) => store.task(id)!.status === 'done'));
  assert.equal(store.currentBudget()!.turns_used, 5);
  assert.equal(scheduler.budget().paused, null);

  // A new run starts with the configured budget, on the next turn.
  store.endBudget();
  assert.equal(store.currentBudget(), undefined);
  const next = store.createTask({ title: 'y', spec: 'LEAD-', role: 'coder', createdBy: 'human' });
  await until(() => store.task(next)!.status === 'done');
  assert.equal(store.currentBudget()!.id, run.id + 1);
  assert.equal(scheduler.budget().turns.limit, 2);
  assert.equal(store.currentBudget()!.turns_used, 1);
});

test('a task behind a failed prerequisite is announced once, not on every pass, and again once when a retry clears it', async () => {
  rmSync(BLOCKER_MARKER, { force: true });
  const { cfg, store } = await hub({ ...led, agents: [agent('coder')] });
  const api = store.createTask({ title: 'api', spec: 'FAIL-ONCE', role: 'coder', createdBy: 'human' });
  const ui = store.createTask({ title: 'ui', spec: 'LEAD-OK', role: 'coder', dependsOn: [api], createdBy: 'human' });
  await until(() => notices(store, `Task ${ui} "ui" cannot start`).length === 1);
  assert.deepEqual(notices(store, `Task ${ui} "ui" cannot start`), [['hub', `Task ${ui} "ui" cannot start: task ${api} "api" failed. Retry it, or cancel what waits on it.`]]);
  assert.ok(toLead(store).some(([, b]) => b === `Task ${ui} "ui" cannot start: task ${api} "api" failed. Retry it, or cancel what waits on it.`));
  assert.equal(store.blocker(ui)!.reason, `task ${api} "api" failed`);
  await settle(); // many passes
  assert.equal(notices(store, `Task ${ui} "ui" cannot start`).length, 1);
  assert.equal(store.task(ui)!.status, 'ready'); // it never ran, nor changed its branch base
  // While the prerequisite merely runs again, the blocker is gone: said once, and the task starts by itself.
  store.retry(api);
  await until(() => store.task(ui)!.status === 'done');
  assert.deepEqual(notices(store, `Task ${ui} "ui" can start again`), [['hub', `Task ${ui} "ui" can start again: task ${api} "api" failed is no longer in the way.`]]);
  assert.equal(store.blocker(ui), undefined);
  assert.equal(store.task(api)!.status, 'done');
  rmSync(BLOCKER_MARKER, { force: true });
});

test('a cancelled prerequisite blocks its dependents; a role nobody has blocks a task until an agent with it exists', async () => {
  const { cfg, store, tokens, scheduler } = await hub({ ...led, agents: [agent('coder')] });
  const lead = await client(cfg.port, tokens.of('orchestrator-fake'));
  const hang = store.createTask({ title: 'hang', spec: 'HANG', role: 'coder', createdBy: 'human' });
  const after = store.createTask({ title: 'after', spec: 'LEAD-OK', role: 'coder', dependsOn: [hang], createdBy: 'human' });
  const ghostTask = store.createTask({ title: 'ghost work', spec: 'LEAD-OK', role: 'ghost', createdBy: 'human' });
  // Only the lasting blocker is said; a task whose prerequisite is still running gets no notice.
  await until(() => notices(store, `Task ${ghostTask} "ghost work" cannot start`).length === 1);
  await settle();
  assert.equal(notices(store, `Task ${after} "after"`).length, 0);
  assert.equal(store.blocker(after), undefined);
  assert.equal(store.blocker(ghostTask)!.reason, 'no agent has the role "ghost"');
  // Cancelling the running prerequisite blocks what waits on it, once.
  await lead.callTool({ name: 'cancel_task', arguments: { id: hang, reason: 'enough' } });
  await until(() => notices(store, `Task ${after} "after" cannot start`).length === 1);
  assert.match(notices(store, `Task ${after} "after" cannot start`)[0]![1], new RegExp(`task ${hang} "hang" failed\\. Retry it`));
  await settle();
  assert.equal(notices(store, `Task ${after} "after" cannot start`).length, 1);
  // An agent with the missing role arrives: the task starts, and the clear is said once.
  const ghost = parseConfig({ ...led, agents: [agent('ghost', { role: 'ghost' })] }).agents.find((a) => a.name === 'ghost')!; // as Fleet does it
  tokens.add('ghost');
  cfg.agents.push(ghost);
  scheduler.add(ghost);
  await until(() => store.task(ghostTask)!.status === 'done');
  assert.deepEqual(notices(store, `Task ${ghostTask} "ghost work" can start again`), [['hub', `Task ${ghostTask} "ghost work" can start again: no agent has the role "ghost" is no longer in the way.`]]);
  assert.equal(store.blocker(ghostTask), undefined);
  await settle();
  assert.equal(notices(store, `Task ${ghostTask} "ghost work"`).length, 2);
  await lead.close();
  rmSync(BLOCKER_MARKER, { force: true });
});

test('two harness kinds exchange messages through the hub with run and task references intact', async () => {
  // Two scripted agents on two harnesses (both ACP-speaking, as the hub requires) exchange a message and a reply.
  const { cfg, store } = await hub({
    orchestrator: 'acp-harness',
    harnesses: {
      'acp-harness': { kind: 'custom', command: fake, runner: 'local', cwd: scratch() },
      'proc-harness': { kind: 'custom', command: fake, runner: 'local', cwd: scratch() },
    },
    agents: [
      { name: 'alpha', kind: 'custom', command: fake, role: 'coder', runner: 'local', cwd: scratch() },
      { name: 'beta', kind: 'custom', command: fake, role: 'coder', runner: 'local', cwd: scratch() },
    ],
  });

  // Each agent gets a task naming the other as its peer; both write to the other and wait for the reply.
  const taskA = store.createTask({
    title: 'ask beta',
    spec: 'RUN-XCHANGE beta',
    role: 'coder',
    createdBy: 'human',
    assignee: 'alpha',
  });
  const taskB = store.createTask({
    title: 'ask alpha',
    spec: 'RUN-XCHANGE alpha',
    role: 'coder',
    createdBy: 'human',
    assignee: 'beta',
  });

  // Wait for both tasks to be dispatched, exchange messages, and complete.
  await until(() => store.task(taskA)!.status === 'done' && store.task(taskB)!.status === 'done');

  // The messages were exchanged between the two agents, each carrying its own task reference.
  const messages = store.recentMessages().filter((m) =>
    (m.sender === 'alpha' && m.recipient === 'beta') ||
    (m.sender === 'beta' && m.recipient === 'alpha')
  );
  assert.ok(messages.length >= 2, `expected at least 2 messages exchanged, got ${messages.length}`);

  const fromAlpha = messages.filter((m) => m.sender === 'alpha');
  const fromBeta = messages.filter((m) => m.sender === 'beta');
  assert.ok(fromAlpha.length > 0, 'alpha should have sent a message');
  assert.ok(fromBeta.length > 0, 'beta should have sent a message');

  // Task references are intact: each message points at the task of the agent that sent it.
  assert.ok(fromAlpha.every((m) => m.task_id === taskA), 'alpha messages reference alpha task');
  assert.ok(fromBeta.every((m) => m.task_id === taskB), 'beta messages reference beta task');

  // Both tasks completed.
  assert.equal(store.task(taskA)!.status, 'done');
  assert.equal(store.task(taskB)!.status, 'done');
});

test('heartbeat control: a manual wake runs one turn now without moving the schedule, even while paused', async () => {
  const { store, cli, due, turns, settled, worker } = await ctlHub();
  store.setHeartbeatControl('triage', 'paused', Date.now() + 60_000);
  due(60_000); // a scheduled turn far out
  const scheduledFor = worker().heartbeatDue;
  assert.match(cli('heartbeat', 'triage', 'wake').stdout, /one heartbeat turn runs/);
  await until(() => turns() === 1);
  await settled();
  assert.equal(turns(), 1); // exactly one: the scheduled turn is not behind it
  assert.equal(worker().heartbeatDue, scheduledFor); // the wake did not move the schedule
  assert.equal(store.heartbeatControl('triage')!.state, 'paused'); // nor the pause
});

test('heartbeat control: a disabled orchestrator gets no scheduled check-in; a wake still runs one', async () => {
  const clock = fakeClock();
  const interval = 1000;
  const h = await hub({ ...led, checkInMs: interval }, clock.now);
  h.store.createTask({ title: 'open', spec: 'x', role: 'nobody', createdBy: 'human' }); // a check-in has something to say
  h.store.setHeartbeatControl('orchestrator-fake', 'disabled', null);
  const firstDue = h.store.heartbeatDue('orchestrator-fake');
  clock.set(clock.now() + interval + 1);
  await until(() => (h.store.heartbeatDue('orchestrator-fake') ?? 0) > firstDue!); // the schedule moves on, gated
  assert.equal(checkIns(h.store), 0); // disabled: no scheduled turn
  const due = h.store.heartbeatDue('orchestrator-fake');
  h.store.requestHeartbeatWake('orchestrator-fake');
  await until(() => checkIns(h.store) === 1); // the wake runs one anyway
  assert.equal(h.store.heartbeatDue('orchestrator-fake'), due); // without moving the persisted schedule
});

test('a swarm lane with max_concurrency 2 never runs three turns at once, and the third goes when one ends', async () => {
  const { store, scheduler } = await hub({ coordination: { routing: 'push' }, agents: [agent('coder'), agent('coder2', { role: 'coder' }), agent('coder3', { role: 'coder' })] });
  const swarm = 'SLOW 600 LEAD-\n\ncoordination:\n  pattern: swarm\n  lane: 0\n  max_concurrency: 2';
  const ids = [1, 2, 3].map(() => store.createTask({ title: 'x', spec: swarm, role: 'coder', createdBy: 'human' }));
  assert.ok(ids.every((id) => store.task(id)!.coordination?.max_concurrency === 2));
  let most = 0;
  while (ids.some((id) => store.task(id)!.status !== 'done')) {
    most = Math.max(most, store.tasks().filter((x) => x.status === 'running').length); // what the cap bounds: tasks with a turn
    await settle();
  }
  assert.equal(most, 2); // two at a time, never three
  assert.equal(store.turnsLastHour('coder') + store.turnsLastHour('coder2') + store.turnsLastHour('coder3'), 3);
});

test('metering: after a run with two agents and three tasks, the per-task and per-agent totals equal the sum of the recorded calls', async () => {
  const prices = { 'm-mini': { input: 1, output: 2 } };
  const { store, cfg, tokens, scheduler } = await hub({ ...led, agents: [agent('coder'), agent('reviewer')], prices });
  const a = store.createTask({ title: 'a', spec: 'METER:m-mini:1000000:500000 LEAD-', role: 'coder', createdBy: 'human' }); // 2.00
  const b = store.createTask({ title: 'b', spec: 'METER:m-mini:1000000:0 LEAD-', role: 'coder', createdBy: 'human' }); // 1.00
  const c = store.createTask({ title: 'c', spec: 'METER:fake-provider:10:10 LEAD-', role: 'reviewer', createdBy: 'human' }); // no price list: flagged
  await until(() => [a, b, c].every((id) => store.task(id)!.status === 'done'));
  const calls = store.calls();
  assert.equal(calls.length, 3);
  assert.deepEqual(calls.map((x) => [x.agent, x.task_id, x.model, x.priced]).sort((p, q) => Number(p[1]) - Number(q[1])), [['coder', a, 'm-mini', 1], ['coder', b, 'm-mini', 1], ['reviewer', c, 'fake-provider', 0]]);
  const sums = scheduler.meter.sums();
  const task = (id: number) => sums.by_task.find((t) => t.key === String(id))!;
  assert.ok(near(task(a).cost_usd, 2) && task(a).calls === 1);
  assert.ok(near(task(b).cost_usd, 1) && near(task(c).cost_usd, 0) && task(c).unpriced === 1);
  const agentSum = (name: string) => sums.by_agent.find((x) => x.key === name)!;
  // Per task and per agent, each total is the sum of the recorded calls.
  assert.ok(near(sums.by_task.reduce((t, x) => t + x.cost_usd, 0), sums.cost_usd));
  assert.ok(near(sums.by_agent.reduce((t, x) => t + x.cost_usd, 0), sums.cost_usd));
  assert.ok(near(sums.cost_usd, calls.reduce((t, x) => t + (x.priced ? x.cost_usd! : 0), 0)));
  assert.ok(near(agentSum('coder').cost_usd, 3) && near(agentSum('reviewer').cost_usd, 0) && agentSum('reviewer').unpriced === 1);
  assert.ok(near(store.currentBudget()!.cost_used, 3));
  // The fake provider's answer said so too: priced false and no cost, never zero.
  const answers = readFileSync(join(tmpdir(), `agentbox-meter-${cfg.port}`), 'utf8').trim().split('\n').map((l) => JSON.parse(l.slice(4)));
  assert.deepEqual(answers.map((x: { priced: boolean }) => x.priced).sort(), [false, true, true]);
  assert.equal(answers.find((x: { priced: boolean }) => !x.priced).cost_usd, null);
  unlinkSync(join(tmpdir(), `agentbox-meter-${cfg.port}`));
  // The lead's status shows the spend per task and per agent, and the budget's cost as measured.
  const lead = await client(cfg.port, tokens.of('orchestrator-fake'));
  const status = JSON.parse(((await lead.callTool({ name: 'status', arguments: {} })).content as { text: string }[])[0]!.text);
  await lead.close();
  assert.equal(status.spend.calls, 3);
  assert.ok(near(status.spend.cost_usd, 3) && status.spend.unpriced === 1);
  assert.ok(near(status.budget.cost.used, 3) && status.budget.cost.unpriced_calls === 1);
});

test('metering: a run with a tiny cost budget stops before starting a new turn and reports which budget ended it', async () => {
  const prices = { 'm-mini': { input: 1, output: 0 } };
  const { store, cfg, scheduler } = await hub({ agents: [agent('coder')], prices, limits: { cost: 1.5 } });
  const first = store.createTask({ title: 'dear', spec: 'METER:m-mini:2000000:0 LEAD-', role: 'coder', createdBy: 'human' }); // 2.00 of a 1.50 budget
  const second = store.createTask({ title: 'never started', spec: 'LEAD-', role: 'coder', createdBy: 'human' });
  await until(() => store.task(first)!.status === 'done' && store.currentBudget()!.paused_reason !== null);
  // The running turn finished; the next one is not started.
  assert.equal(store.task(first)!.status, 'done');
  assert.equal(store.task(second)!.status, 'ready');
  assert.equal(store.task(second)!.owner, null);
  await settle();
  assert.equal(store.task(second)!.status, 'ready');
  assert.match(store.currentBudget()!.paused_reason!, /Run limit reached: cost limit\. The run is paused\./);
  assert.equal(store.recentMessages().filter((m) => m.recipient === 'human' && m.body.startsWith('Run limit reached: cost limit')).length, 1);
  assert.ok(near(store.currentBudget()!.cost_used, 2));
  // The board and the budget report it.
  const text = boardText(boardFrom(store, cfg));
  assert.match(text, /SPEND: 1 model calls, \$2\.0000 of \$1\.5 budget; coder \$2\.0000\. Run limit reached: cost limit\. The run is paused\./);
  const b = scheduler.budget();
  assert.ok(near(b.cost.used, 2) && b.cost.limit === 1.5 && /cost limit/.test(b.paused!));
  // Raising the limit alone leaves it paused; resuming lets the waiting task run.
  store.setBudgetLimits({ turns: null, timeMs: null, cost: 5 });
  assert.equal(store.task(second)!.status, 'ready');
  store.resumeBudget();
  await until(() => store.task(second)!.status === 'done');
});

test('a run with two fake agents and a three-task goal finishes by itself with the stop-when-idle summary', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'live-'));
  const { cfg, store, scheduler } = await hub({ agents: [agent('coder-1', { role: 'coder', routing: 'claim', kit: 'team' }), agent('coder-2', { role: 'coder', routing: 'claim', kit: 'team' })],
    stopWhenIdleMs: 400, runDir: dir });
  const ended = new Promise<unknown>((r) => { scheduler.onRunFinished = r; });
  // The scripted agent finishes a task whose spec says LEAD-ok.
  for (const t of goalTasks('LEAD-ok: build the login form\nLEAD-ok: build the logout button\nLEAD-ok: write the docs')) await operator(cfg, 'goal', { ...t, role: 'coder' });
  const summary = await ended as { reason: string; outcomes: { done: number; failed: number; open: number }; open_tasks: unknown[]; cost: { turns: number; usd: string }; tasks: { title: string; status: string }[] };
  assert.equal(summary.reason, 'everything parked');
  assert.deepEqual(summary.outcomes, { done: 3, failed: 0, open: 0 });
  assert.deepEqual(summary.open_tasks, []);
  assert.equal(summary.tasks.length, 3);
  assert.equal(summary.cost.turns, 3); // one turn per task, no lead turn between them
  assert.equal(summary.cost.usd, 'unknown');
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8')).outcomes, summary.outcomes);
  assert.ok(scheduler.runFinished);
  await assert.rejects(operator(cfg, 'goal', { title: 'late', spec: 'x', role: 'coder' }), /already ended/);
});

test('task set: the manifest holds every task folder and only those, 16 train and 8 dev, and a run records its coordination setting', async () => {
  const names = MANIFEST.tasks.map((t) => t.name).sort();
  assert.equal(names.length, 24);
  // The eight tasks of #352 stay usable by name; the manifest is the split set of #375 on top of them.
  assert.deepEqual([...allTasks()].filter((n) => !names.includes(n)).sort(), ['api-and-docs', 'fix-and-test', 'fizzbuzz', 'palindrome', 'reverse', 'sum-file', 'todo-cli', 'vowels']);
  assert.equal(MANIFEST.tasks.filter((t) => t.split === 'train').length, 16);
  assert.equal(MANIFEST.tasks.filter((t) => t.split === 'dev').length, 8);
  assert.deepEqual(MANIFEST.tasks.map((t) => t.id), Array.from({ length: 24 }, (_, i) => i + 1)); // fixed by id
  assert.ok(MANIFEST.tasks.every((t) => /^[a-z-]+$/.test(t.name)));
  for (const t of MANIFEST.tasks) assert.equal(partsOf(t.name).length, t.parts ? 2 : 0, t.name);

  // Two of the tasks end to end on the stand-in msb with the scripted solver, under a recorded coordination setting.
  const results = mkdtempSync(join(tmpdir(), 'eval-results-'));
  const path = process.env.PATH;
  process.env.PATH = `${standInMsb(join(results, 'msb'))}:${path}`;
  try {
    const config = loadEvalConfig(fileURLToPath(new URL('../eval/configs/example.json', import.meta.url)));
    const out = await runEval([{ ...config, repetitions: 1, tasks: 'docs-quickstart,board-group', coordination: { pattern: 'swarm', routing: 'push', workers: 2 } }],
      { resultsRoot: results, command: [process.execPath, fileURLToPath(new URL('../eval/solver.ts', import.meta.url))] });
    const run = out.results[0]!;
    assert.equal(run.success, 2); // one of each split, end to end
    assert.deepEqual(run.tasks.map((t) => [t.task, t.split, t.ok]), [['docs-quickstart', 'train', true], ['board-group', 'dev', true]]);
    assert.deepEqual(run.coordination, { pattern: 'swarm', routing: 'push', workers: 2 }); // the setting, with the run
    assert.equal(run.merge, 'human');
    const saved = JSON.parse(readFileSync(join(out.dir, config.name, 'run-1.metrics.json'), 'utf8'));
    assert.deepEqual(saved.coordination, { pattern: 'swarm', routing: 'push', workers: 2 });
  } finally { process.env.PATH = path; rmSync(results, { recursive: true, force: true }); }
});

test('a failed diamond dependency keeps the child waiting; once both parents are done it starts from main', async () => {
  const { sh, made, base, ref } = project();
  const { store, scheduler } = await made();
  const planner = () => scheduler.progress().find((p) => p.name === 'planner')!;
  const b = store.createTask({ title: 'b', spec: 'GITFAIL GITPART LEAD-', role: 'coder', createdBy: 'human' }); // fails once
  const c = store.createTask({ title: 'c', spec: 'GITPART:c LEAD-', role: 'reviewer', createdBy: 'human' });
  const d = store.createTask({ title: 'd', spec: 'MERGE-DEPS LEAD-', role: 'planner', createdBy: 'human', dependsOn: [b, c] });
  await until(() => store.task(b)!.status === 'failed' && store.task(c)!.status === 'done');
  await new Promise((r) => setTimeout(r, 200)); // several ticks with the planner free
  assert.notEqual(planner().state, 'working'); // it was free the whole time, and had nothing to do
  assert.deepEqual((({ status, owner, prepared }) => ({ status, owner, prepared }))(store.task(d)!), { status: 'ready', owner: null, prepared: 0 });
  assert.equal(ref(`refs/base/${d}`), ''); // no base was chosen behind the blocker's back
  assert.equal(ref(`refs/heads/task/${d}`), '');
  assert.match(sh(`git --git-dir repo.git ls-tree --name-only task/${b}`), /failed/); // what b committed is kept, as for any failed task

  assert.ok(store.retry(b));
  await until(() => store.task(d)!.status === 'done');
  assert.equal(store.task(b)!.status, 'done');
  assert.equal(base(d), ref('refs/heads/main')); // two parents: main, not the first parent's failed branch
  assert.equal(sh(`git --git-dir repo.git merge-base --is-ancestor task/${b} task/${d} && git --git-dir repo.git merge-base --is-ancestor task/${c} task/${d} && echo both`), 'both');
  assert.match(sh(`git --git-dir repo.git show task/${d}:login.txt`), /^\d+$/); // it ran: both parents' files are in its result
  assert.equal(sh(`git --git-dir repo.git ls-tree --name-only task/${d}`).split('\n').sort().join(), 'README,c.txt,login.txt'); // b's retry started clean, so failed.txt is gone
  assert.match(sh(`git --git-dir repo.git show task/${d}:c.txt`), /^\d+$/);
});

test('a cancelled parent keeps its child waiting; the retried parent done, the child starts from its branch', async () => {
  const { dir, sh, made, base, ref } = project();
  const { store, scheduler } = await made();
  const b = store.createTask({ title: 'b', spec: 'HANGONCE GITPART LEAD-', role: 'coder', createdBy: 'human' });
  const d = store.createTask({ title: 'd', spec: 'GITPART LEAD-', role: 'reviewer', createdBy: 'human', dependsOn: [b] });
  await until(() => store.task(b)!.prepared === 1 && existsSync(join(dir, 'hung.txt'))); // its turn is in flight
  await scheduler.cancel(b, 'too slow');
  assert.equal(store.task(b)!.status, 'failed');
  await new Promise((r) => setTimeout(r, 200));
  assert.equal((({ status, owner, prepared }) => `${status} ${owner} ${prepared}`)(store.task(d)!), 'ready null 0');
  assert.equal(ref(`refs/base/${d}`), '');
  assert.equal(ref(`refs/heads/task/${d}`), '');

  assert.ok(store.retry(b));
  await until(() => store.task(d)!.status === 'done');
  assert.equal(store.task(b)!.status, 'done');
  assert.equal(base(d), ref(`refs/heads/task/${b}`)); // one parent: its branch, after the retry
  assert.equal(sh(`git --git-dir repo.git merge-base task/${b} task/${d}`), ref(`refs/heads/task/${b}`)); // b's work is where d started
});

test('a task for a role nobody has waits, and runs once a worker with that role is spawned', async () => {
  const { store, fleet } = await hub({ harnesses: { fake: { kind: 'custom', command: fake, runner: 'local', cwd: scratch() } } });
  const t = store.createTask({ title: 'x', spec: 'LEAD-', role: 'nobody', createdBy: 'human' });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal((({ status, owner }) => `${status} ${owner}`)(store.task(t)!), 'ready null');
  const name = fleet.spawn('fake', 'nobody');
  await until(() => store.task(t)!.status === 'done');
  assert.equal(store.task(t)!.owner, name);
});

finishFile();
