// The cli area of the hub's tests, moved from test/hub.test.ts (#369) onto the shared harness.
import { execFileSync, execSync, spawn, spawnSync } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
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
import { doctor } from '../hub/doctor.ts';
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
ports.next = 3400; // this file's ports for hubs run as their own process


test('login status and the checklist show what this hub stored, what Pi has and what is not recorded', () => {
  const dir = mkdtempSync(join(tmpdir(), 'status-'));
  const bin = (name: string, script: string) => {
    writeFileSync(join(dir, name), `#!/bin/sh\n${script}\n`);
    chmodSync(join(dir, name), 0o755);
  };
  bin('msb', `[ "$1 $2" = "secret set" ] && cat > /dev/null; [ ! -e "${dir}/fail" ]`);
  // Pi is signed in to zai only; printing its key fails while ${dir}/pifail exists.
  bin('pi', `case "$2" in check) [ "$4" = zai ];; print-api-key) echo k; [ ! -e "${dir}/pifail" ];; esac`);
  bin('gum', `printf '%s\\n' "$@" > "${dir}/menu"`);
  const secret = (store: string) => ({ store, hosts: ['api.openai.com'] });
  const harness = (store: string) => ({ kind: 'codex', secrets: { OPENAI_API_KEY: secret(store) } });
  writeFileSync(join(dir, 'hub.config.json'), JSON.stringify({ orchestrator: 'a', harnesses: { a: harness('openai-a'), b: harness('openai-b'),
    c: { kind: 'claude', secrets: { ANTHROPIC_API_KEY: secret('claude') } } } }));
  const cli = (...args: string[]) => spawnSync(process.execPath, [fileURLToPath(new URL('../hub/cli.ts', import.meta.url)), ...args],
    { env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, HUB_CONFIG: join(dir, 'hub.config.json') }, encoding: 'utf8', input: 'value' });
  const state = (provider: string) => {
    const out = cli('login', 'status').stdout;
    assert.match(out, /stored by this hub's login or secret set/);
    return new RegExp(`'${provider}'\\s*│\\s*'([^']*)'`).exec(out)?.[1];
  };

  assert.equal(state('openai'), 'not recorded');
  assert.equal(state('zai'), 'not recorded, Pi has it');

  assert.equal(cli('secret', 'set', 'openai-a').status, 0);
  assert.equal(state('openai'), 'partly stored (not openai-b)');
  assert.equal(cli('secret', 'set', 'openai-b').status, 0);
  assert.equal(state('openai'), 'stored');

  // The name "claude" holds the Anthropic key here, so it says nothing about the subscription.
  assert.equal(cli('secret', 'set', 'claude').status, 0);
  assert.equal(state('anthropic'), 'stored');
  assert.equal(state('claude'), 'not recorded');

  cli('login');
  const menu = readFileSync(join(dir, 'menu'), 'utf8');
  assert.match(menu, /OpenAI API key \(Codex\) \[stored\]/);
  assert.match(menu, /Z\.ai coding plan \(Pi\) \[not recorded, Pi has it\]: will be copied from Pi/);
  assert.match(menu, /MiniMax \(Pi\) \[not recorded\]/);

  // A failed msb call changes nothing: no new record, and a failed rm keeps the old one.
  writeFileSync(join(dir, 'fail'), '');
  assert.notEqual(cli('secret', 'rm', 'openai-a').status, 0);
  assert.notEqual(cli('login', 'kimi').status, 0);
  assert.equal(state('openai'), 'stored');
  assert.equal(state('kimi'), 'not recorded');
  unlinkSync(join(dir, 'fail'));

  assert.equal(cli('secret', 'rm', 'openai-a').status, 0);
  assert.equal(state('openai'), 'partly stored (not openai-a)');

  assert.equal(cli('login', 'zai').status, 0);
  assert.equal(state('zai'), 'stored');
  // msb took whatever a failing pi printed, so the key is no longer counted as stored.
  writeFileSync(join(dir, 'pifail'), '');
  bin('msb', `echo "$*" >> "${dir}/calls"\n[ "$2" != set ] || cat > /dev/null`);
  assert.notEqual(cli('login', 'zai').status, 0);
  assert.equal(state('zai'), 'not recorded, Pi has it');
  assert.match(readFileSync(join(dir, 'calls'), 'utf8'), /^secret remove agentbox\/zai$/m); // the bad value is not kept
});

test('your own MCP client can drive the hub, from any folder', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-'));
  const file = join(dir, 'c.json');
  writeFileSync(file, JSON.stringify({ ...led, port: port + 500, db: 'hub.db' }));
  const { store, cfg } = await hub({ ...led, port: port + 500, db: join(dir, 'hub.db') });
  const c = new Client({ name: 't', version: '0' });
  await c.connect(new StdioClientTransport({
    command: process.execPath, args: [fileURLToPath(new URL('../hub/mcp.ts', import.meta.url))], cwd: '/', stderr: 'ignore',
    env: { ...process.env as Record<string, string>, HUB_CONFIG: file },
  }));
  const call = async (name: string, args = {}) => ((await c.callTool({ name, arguments: args })).content as { text: string }[])[0]!.text;
  assert.match(await call('status'), /"hub": "running"/);
  assert.match(await call('ask', { message: 'LOGIN GOAL' }), /Sent to orchestrator-fake/);
  // The lead's first turn says nothing, so a notice from the hub comes before its report.
  await until(() => store.recentMessages().some((m) => m.body === 'all 2 done'));
  assert.match(await call('inbox'), /all 2 done/);
  assert.match(await call('status'), /reviewer-1/); // spawned after this server started
  assert.match(await call('add_task', { title: 'x', spec: 'x', role: 'ghost' }), /No agent has the role/);
  assert.equal(store.tasks().length, 2);
  assert.equal(cfg.db, join(dir, 'hub.db'));
  await c.close();
});

test('the orchestrator is told when the human retries or queues a task with the CLI', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tell-'));
  writeFileSync(join(dir, 'hub.config.json'), JSON.stringify({ ...led, db: 'hub.db', agents: [agent('coder')] }));
  const store = new Store(join(dir, 'hub.db'));
  const id = failedTask(store);
  const cli = (...args: string[]) => execFileSync(process.execPath, [fileURLToPath(new URL('../hub/cli.ts', import.meta.url)), ...args],
    { env: { ...process.env, HUB_CONFIG: join(dir, 'hub.config.json') }, stdio: 'pipe' });
  cli('retry', String(id));
  cli('add', 'coder', 'new', 'spec');
  assert.deepEqual(toLead(store), queued);
  assert.deepEqual(toHuman(store), []);
});

test('log, inbox, chat and status print agent text without terminal commands', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-text-'));
  const config = join(dir, 'hub.config.json');
  writeFileSync(config, JSON.stringify({ ...led, db: 'hub.db' }));
  const cli = (...args: string[]) => spawnSync(process.execPath, [fileURLToPath(new URL('../hub/cli.ts', import.meta.url)), ...args],
    { env: { ...process.env, HUB_CONFIG: config }, encoding: 'utf8', input: '', timeout: 20_000 });
  const store = new Store(join(dir, 'hub.db'));
  // Colour, a window title and a hyperlink, then control characters outside any sequence.
  const body = 'plain \x1b[31mred\x1b[0m\n\x1b]0;pwned\x07\x1b]8;;http://evil\x1b\\link\x1b]8;;\x1b\\ end \x07\r\u202e';
  const shown = 'plain red\nlink end \\u{7}\\u{d}\\u{202e}';
  const safe = (out: string, what: string) => {
    assert.doesNotMatch(out, /\\u\{1b\}|\[31m|\[0m|pwned|evil/, `${what}: escape sequences are removed`);
    assert.doesNotMatch(out.replaceAll('\n', ''), /\p{C}/u, `${what}: no control or invisible character reaches the terminal`);
  };
  const send = () => store.send({ from: 'orchestrator-fake', to: 'human', body, taskId: null });

  send();
  const log = cli('log');
  assert.equal(log.status, 0, log.stderr);
  assert.ok(log.stdout.includes(`orchestrator-fake -> human: ${shown}\n`), JSON.stringify(log.stdout));
  safe(log.stdout, 'log');
  store.takeUnread('human'); // `log` leaves mail unread, and `inbox` prints all that is

  send(); // `inbox` marks what it prints as read, so each command gets its own message
  const inbox = cli('inbox');
  assert.equal(inbox.status, 0, inbox.stderr);
  const shownEscaped = shown.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  assert.ok(inbox.stdout.includes('orchestrator-fake: ' + shown), 'inbox should show the message body');
  safe(inbox.stdout, 'inbox');

  send();
  const chat = cli('chat');
  assert.equal(chat.status, 0, chat.stderr);
  assert.ok(chat.stdout.includes('Talking to orchestrator-fake.'), chat.stdout);
  assert.ok(chat.stdout.includes('orchestrator-fake: ' + shown), JSON.stringify(chat.stdout));
  safe(chat.stdout, 'chat');

  store.createTask({ title: 'Fix \x1b[2J\x1b[31mlogin\x1b[0m\x1b]0;pwned\x07 now', spec: 'x', role: 'coder', createdBy: 'orchestrator-fake' });
  store.close();
  const status = cli('status');
  assert.equal(status.status, 0, status.stderr);
  assert.ok(status.stdout.includes('Fix login now'), JSON.stringify(status.stdout));
  safe(status.stdout, 'status');
});

test('the CLI and your MCP client show and steer a run from the database, with the hub and the orchestrator unavailable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'runs-'));
  const file = join(dir, 'hub.config.json');
  writeFileSync(file, JSON.stringify({ ...led, port: port + 600, db: 'hub.db', agents: [agent('coder')] }));
  const store = new Store(join(dir, 'hub.db'));
  const cfg = parseConfig({ ...led, port: port + 600, db: join(dir, 'hub.db'), agents: [agent('coder')] });
  const run = startRun(store, 'show me', [
    { n: 1, title: 'api', spec: 'RUN-OK', role: 'coder' },
    { n: 2, title: 'ui', spec: 'RUN-OK', role: 'coder', depends_on: [1] },
    { n: 3, title: 'ship?', kind: 'decision', question: 'Ship it?' },
    { n: 4, title: 'cool', kind: 'timer', wait_seconds: 30, depends_on: [3] },
  ], 'human');
  advanceRuns(cfg, store); // what the hub's tick would have done: a task for step 1, the question for step 3
  const list = cliRun(file, 'runs').stdout;
  assert.match(list, /show me/);
  assert.match(list, /1 "api": is task 1, waiting for a coder/);
  assert.match(list, /3 "ship\?": waits for the human's answer/);
  assert.match(list, /run decide 1 "<your answer>"/);
  const show = cliRun(file, 'run', String(run)).stdout;
  assert.match(show, /Run 1: show me\nstatus: waiting, plan version 1, by human\n/, show);
  assert.match(show, /\n 1  work     api  \[queued, task 1\]/);
  assert.match(show, /\n 2  work     ui  \[pending\]/);
  assert.match(show, / 4  timer    cool  \[pending\]\nCurrent step:\n  1 "api": is task 1, waiting for a coder\n  3 "ship\?": waits for the human's answer\n/);
  assert.match(show, /Blockers:\n  none\nNext action:\n  Step 1 "api" is task 1, waiting for a coder\.\n  Step 3 "ship\?" waits for your answer: npm run cli -- run decide 1 "<your answer>"\n {2}Step 2 "ui" starts when step 1 is done\.\n  Step 4 "cool" starts when step 3 is done\.\n$/);
  const c = new Client({ name: 't', version: '0' });
  await c.connect(new StdioClientTransport({
    command: process.execPath, args: [fileURLToPath(new URL('../hub/mcp.ts', import.meta.url))], stderr: 'ignore',
    env: { ...process.env as Record<string, string>, HUB_CONFIG: file },
  }));
  const call = async (name: string, args = {}) => ((await c.callTool({ name, arguments: args })).content as { text: string }[])[0]!.text;
  assert.match(await call('status'), /The hub is not running/);
  assert.match(await call('runs'), /"goal": "show me"/);
  assert.match(await call('get_run', { id: run }), /"blockers": \[\]/);
  assert.match(await call('decide_run', { id: run, answer: 'yes' }), /"answer": "yes"/);
  assert.match(await call('decide_run', { id: run, answer: 'again' }), /does not wait for a decision/);
  assert.match(await call('retry_run', { id: run }), /Nothing to retry/);
  assert.match(await call('get_run', { id: 9 }), /No run 9/);
  advanceRuns(cfg, store); // the next tick starts the timer behind the decision
  const later = cliRun(file, 'run', String(run)).stdout;
  assert.match(later, /status: waiting[\s\S]* 4  timer    cool  \[waiting\]/);
  assert.match(later, /Step 4 "cool" resumes at \d\d:\d\d:\d\d\./);
  assert.equal(cliRun(file, 'run', 'cancel', String(run)).stdout, 'run 1 cancelled.\n');
  assert.match(cliRun(file, 'runs').stdout, /cancelled/);
  assert.match(cliRun(file, 'run', 'cancel', String(run)).stderr, /Run 1 is cancelled/);
  assert.match(cliRun(file, 'run', 'decide', String(run), 'x').stderr, /does not wait for a decision/);
  assert.match(cliRun(file, 'run', '9').stderr, /No run 9/);
  assert.match(cliRun(file, 'run').stderr, /usage:/);
  await c.close();
});

test('the human answers by message id from the CLI and the MCP client; without it the wait stays and the hint says how', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'reply-cli-'));
  const file = join(dir, 'c.json');
  const { store, cfg } = await hub({ db: join(dir, 'hub.db'), agents: [agent('coder')] });
  // The CLI takes its store path here (the wait must stay), so its port is a closed one, never the default 7777 or this hub's own.
  writeFileSync(file, JSON.stringify({ ...led, db: 'hub.db', port: await freePort(), agents: [agent('coder')] }));
  const cli = (...args: string[]) => spawnSync(process.execPath, [fileURLToPath(new URL('../hub/cli.ts', import.meta.url)), ...args], {
    env: { ...process.env, HUB_CONFIG: file }, encoding: 'utf8', cwd: dir });
  const a = store.createTask({ title: 'x', spec: 'WAIT-INBOX', role: 'coder', createdBy: 'human' });
  await until(() => store.task(a)!.status === 'waiting');
  const q = store.task(a)!.waiting_for!;
  const idle = () => store.task(a)!.status === 'waiting' && store.task(a)!.attempts === 0;

  const plain = cli('send', 'coder', 'spaces');
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, new RegExp(`coder is waiting for your answer to message ${q}\\. To give it: npm run cli -- send coder --reply ${q} <text>`));
  const wrong = cli('send', 'coder', '--reply', String(q + 1), 'spaces');
  assert.notEqual(wrong.status, 0);
  assert.match(wrong.stderr, /is not a message you got from "coder"/);
  await until(() => !store.hasUnread('coder'));
  await settle();
  assert.ok(idle(), 'a message without reply_to resumed the task');

  const box = cli('inbox');
  assert.equal(box.status, 0, box.stderr);
  assert.match(box.stdout, /coder \(task \d+\): which tabs\?/);

  // The human's own MCP client answers the same way; a reply must name a message that agent sent.
  const c = new Client({ name: 't', version: '0' });
  await c.connect(new StdioClientTransport({
    command: process.execPath, args: [fileURLToPath(new URL('../hub/mcp.ts', import.meta.url))], stderr: 'ignore', cwd: dir,
    env: { ...process.env as Record<string, string>, HUB_CONFIG: file },
  }));
  const call = async (name: string, args = {}) => (await c.callTool({ name, arguments: args })).content as { text: string }[];
  assert.match((await call('ask', { message: 'no', reply_to: q }))[0]!.text, /is not a message you got from orchestrator-fake/);
  const fromLead = store.send({ from: 'orchestrator-fake', to: 'human', body: 'ready?', taskId: null });
  const sent = (await call('ask', { message: 'go on', reply_to: fromLead }));
  assert.match(sent[0]!.text, new RegExp(`^Sent to orchestrator-fake as message \\d+\\. `));
  assert.equal(store.recentMessages().find((m) => m.sender === 'human' && m.recipient === 'orchestrator-fake')!.reply_to, fromLead);
  assert.ok(JSON.parse((await call('inbox', { wait_seconds: 5 }))[0]!.text).some((m: { id: number; reply_to: number | null; waiting_for_reply: boolean }) =>
    m.id === fromLead && m.reply_to === null && m.waiting_for_reply === false));
  await c.close();

  const answer = cli('send', 'coder', '--reply', String(q), 'spaces');
  assert.equal(answer.status, 0, answer.stderr);
  assert.equal(answer.stdout, '');
  await until(() => store.task(a)!.status === 'done');
  assert.equal(store.task(a)!.summary, 'answered');
});

test('a time limit counts what turns took, its pause outlives a restart, and the CLI resumes or overrides it', async () => {
  const first = await hub({ limits: { minutes: 0.06 } }); // 3.6 s: two turns of 2 s reach it, one does not, even on a loaded machine
  first.scheduler.budget();
  const { cfg, store, scheduler } = first;
  const dir = mkdtempSync(join(tmpdir(), 'run-'));
  const file = join(dir, 'c.json');
  // The CLI reads the same database; the config file only needs to be valid.
  writeFileSync(file, JSON.stringify({ agents: [agent('coder')], limits: { minutes: 0.06 }, db: cfg.db }));
  const cli = (...args: string[]) => spawnSync(process.execPath, [fileURLToPath(new URL('../hub/cli.ts', import.meta.url)), ...args],
    { env: { ...process.env, HUB_CONFIG: file }, encoding: 'utf8' });
  // One worker, one after the other, so what was spent is two whole turns and nothing in parallel.
  const work = () => store.createTask({ title: 'slow', spec: 'SLOW 2000 LEAD-', role: 'coder', createdBy: 'human' });
  const tasks = [work(), work(), work()];
  await until(() => store.currentBudget()!.paused_reason !== null && tasks.filter((id) => store.task(id)!.status === 'done').length === 2);
  assert.match(store.currentBudget()!.paused_reason!, /time limit/);
  assert.ok(store.currentBudget()!.active_ms >= 3600 && store.currentBudget()!.active_ms < 7200, String(store.currentBudget()!.active_ms));
  assert.equal(store.task(tasks[2]!)!.status, 'ready');
  assert.equal(store.recentMessages().filter((m) => m.recipient === 'human' && m.body.startsWith('Run limit reached')).length, 1);

  // The CLI shows it, raising the limits alone does not start it, and resuming does.
  const shown = cli('budget');
  assert.equal(shown.status, 0, shown.stderr);
  assert.match(shown.stdout, /\d+\.\ds of 3\.6s.*Run limit reached: time limit\. The run is paused\./);
  const raised = cli('budget', 'limits', '--minutes', '5');
  assert.equal(raised.status, 0, raised.stderr);
  assert.match(raised.stdout, /Limits set\. The run is still paused/);
  assert.equal(store.currentBudget()!.time_limit_ms, 300_000);
  assert.equal(cli('budget', 'limits', '--turns', '0').status, 1);

  // A restart keeps both the pause and what was spent; then the human resumes and the queued turn runs.
  await scheduler.stop();
  const again = await hub({ db: cfg.db, limits: { minutes: 0.06 } });
  await settle();
  assert.match(again.store.currentBudget()!.paused_reason!, /time limit/);
  assert.equal(again.store.currentBudget()!.active_ms, store.currentBudget()!.active_ms);
  assert.equal(again.store.task(tasks[2]!)!.status, 'ready');
  assert.deepEqual(again.scheduler.progress().map((p) => p.state), ['paused (run limit)', 'paused (run limit)', 'paused (run limit)']);
  assert.equal(cli('budget', 'resume').stdout, 'Resumed.\n');
  await until(() => again.store.task(tasks[2]!)!.status === 'done');
  assert.equal(again.store.currentBudget()!.paused_reason, null);
  assert.ok(again.store.currentBudget()!.turns_used >= 3, 'at least 3 turns used (may be more with claim routing)');
});


// --- doctor: one preflight before any VM is made (#395) ---
test('doctor: every check runs once, each red line names its fix, and nothing is red once the setup is right', async () => {
  const msb = fakeMsb();
  const bin = mkdtempSync(join(tmpdir(), 'bin-'));
  const gh = (ok: boolean) => { writeFileSync(join(bin, 'gh'), `#!/bin/sh\n${ok ? 'echo "Logged in to github.com as t"' : 'echo "not logged in" >&2; exit 1'}\n`); chmodSync(join(bin, 'gh'), 0o755); };
  gh(false);
  const PATH = `${msb.dir}:${bin}:${process.env.PATH}`;
  const dir = mkdtempSync(join(tmpdir(), 'doctor-'));
  const file = join(dir, 'hub.config.json');
  const key = { store: 'openai-doctor', hosts: ['api.openai.com'] };
  const github = { repo: 'me/app', autoPrAfter: 'coder' };
  const write = (repo?: string) => writeFileSync(file, JSON.stringify({ db: 'hub.db', harnesses: { codex: { kind: 'codex', secrets: { OPENAI_API_KEY: key } } },
    agents: [{ name: 'coder', kind: 'codex', harness: 'codex', role: 'coder', runner: 'msb', cwd: '/work', orchestrator: false, ports: [], secrets: { OPENAI_API_KEY: key } }],
    ...(repo ? { repo: { path: repo, mirror: join(dir, 'repo.git') }, github } : {}) }));
  mkdirSync(join(dir, 'not-git'));
  write(join(dir, 'not-git'));
  const cli = () => spawnSync(process.execPath, [fileURLToPath(new URL('../hub/cli.ts', import.meta.url)), 'doctor'],
    { env: { ...process.env, PATH, HUB_CONFIG: file }, encoding: 'utf8' });
  // console.table pads each first column inside its quotes: `'git    '`. The kvm line is whatever this machine gives.
  const by = (out: string, check: string) => out.split('\n').find((l) => new RegExp(`'${check.replace(/[.$*+?()[\]{}|/\\]/g, '\\$&')} *'`).test(l)) ?? '';

  // This machine may or may not let this user at /dev/kvm; it is the one check the test cannot arrange.
  let kvm = true;
  try { accessSync('/dev/kvm', constants.R_OK | constants.W_OK); } catch { kvm = false; }
  const reds = (n: number) => `${n + (kvm ? 0 : 1)} red line${n + (kvm ? 0 : 1) === 1 ? '' : 's'}: fix the first, then run doctor again.`;
  // A new machine: the repository path is wrong, the key is not stored, no image, gh not signed in.
  const first = cli();
  assert.equal(first.status, 1, first.stderr);
  assert.match(by(first.stdout, 'git'), /'ok'/);
  assert.match(by(first.stdout, 'repo.path'), /'red'/);
  assert.match(by(first.stdout, 'keys'), /'red'/);
  assert.match(by(first.stdout, 'msb'), /'ok'/);
  assert.match(by(first.stdout, 'image'), /'red'/);
  assert.match(by(first.stdout, 'gh'), /'red'/);
  assert.match(first.stdout, /image: Run: npm run cli -- build/);
  assert.match(first.stdout, /gh: Run: gh auth login/);
  assert.match(first.stdout, /repo\.path: Fix "repo\.path" in the config/);
  assert.match(first.stdout, /keys: Run the "npm run cli -- login/);
  assert.ok(first.stdout.includes(reds(4)), first.stdout);

  // Fixed one by one: the path, then the image; the key and gh remain, each with its fix.
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  execSync('git init -q . && git symbolic-ref HEAD refs/heads/main && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m init', { cwd: repo });
  write(repo);
  writeFileSync(join(msb.dir, 'images'), 'agentbox-base\nagentbox:latest\n');
  const second = cli();
  assert.equal(second.status, 1, second.stderr);
  assert.match(by(second.stdout, 'repo.path'), /'ok'/);
  assert.match(by(second.stdout, 'image'), /'ok'/);
  assert.match(by(second.stdout, 'keys'), /'red'/);
  assert.match(by(second.stdout, 'gh'), /'red'/);
  assert.match(second.stdout, /keys: Run the "npm run cli -- login/);
  assert.ok(second.stdout.includes(reds(2)), second.stdout);

  // Signed in and the key stored: nothing is red. A checkout with no remote has nothing to push to.
  gh(true);
  const db = new Store(join(dir, 'hub.db'));
  db.recordSecret('openai-doctor');
  db.close();
  const third = cli();
  // Nothing is red but the kvm device, when this machine does not give it.
  assert.equal(third.status, kvm ? 0 : 1, third.stdout + third.stderr);
  assert.equal(third.stdout.split('\n').filter((l) => /'red'/.test(l)).length, kvm ? 0 : 1);
  assert.ok(third.stdout.includes(kvm ? 'All green.' : '1 red line: fix the first, then run doctor again.'));
  assert.match(by(third.stdout, 'git push'), /'skipped'/); // a checkout with no remote
});

test('doctor: npm start names the first red line of the preflight when it refuses to start', async () => {
  const msb = fakeMsb();
  const dir = mkdtempSync(join(tmpdir(), 'doctor-start-'));
  writeFileSync(join(dir, 'hub.config.json'), JSON.stringify({ db: 'hub.db', port: ports.take(), agents: [agent('coder')], repo: { path: join(dir, 'gone'), mirror: join(dir, 'repo.git') } }));
  const run = hubProcess(dir, msb.PATH);
  await run.exited;
  assert.equal(run.code(), 1);
  assert.match(run.stderr(), /did not start/);
  assert.match(run.stderr(), /npm run cli -- doctor says: repo\.path: repo\.path does not exist/);
  assert.match(run.stderr(), /fix: Fix "repo\.path" in the config/);
});

// --- the failure-table rows and the push wording (#451) ---
test('doctor: the catalog-ancestor and secret-service rows are checked, and a branch with no upstream is not a credential red', async () => {
  const msb = fakeMsb();
  const dir = mkdtempSync(join(tmpdir(), 'doctor-rows-'));
  const file = join(dir, 'hub.config.json');
  writeFileSync(file, JSON.stringify({ db: 'hub.db', harnesses: { codex: { kind: 'codex', secrets: {} } },
    agents: [{ name: 'coder', kind: 'codex', harness: 'codex', role: 'coder', runner: 'msb', cwd: '/work', orchestrator: false, ports: [], secrets: {} }] }));
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  execSync('git init -q . && git symbolic-ref HEAD refs/heads/main && git remote add origin https://example.invalid/x.git && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m init', { cwd: repo });
  writeFileSync(file, JSON.stringify({ db: 'hub.db', agents: [{ name: 'coder', kind: 'codex', harness: 'codex', role: 'coder', runner: 'msb', cwd: '/work', orchestrator: false, ports: [], secrets: {} }],
    repo: { path: repo, mirror: join(dir, 'repo.git') } }));
  writeFileSync(join(msb.dir, 'images'), 'agentbox:latest\n');

  // A world-writable msb home is the `catalog ancestor ... permits path substitution` row of the failure table.
  const home = join(dir, 'msbhome');
  mkdirSync(home);
  const cli = (env: Record<string, string>) => spawnSync(process.execPath, [fileURLToPath(new URL('../hub/cli.ts', import.meta.url)), 'doctor'],
    { env: { ...process.env, PATH: msb.PATH, HUB_CONFIG: file, MSB_HOME: home, ...env }, encoding: 'utf8' });
  chmodSync(home, 0o777);
  const loose = cli({});
  assert.match(loose.stdout, /msb home/);
  assert.match(loose.stdout, /is writable by group or others/);
  assert.match(loose.stdout, /chmod -R go-w/);

  // Fixed: the row is green, and the secret store names what it uses.
  chmodSync(home, 0o755);
  const tight = cli({ MSB_SECRET_STORE: 'file' });
  assert.match(tight.stdout, /'msb home *'.*'ok'/);
  assert.match(tight.stdout, /secret store/);
  assert.match(tight.stdout, /MSB_SECRET_STORE=file/);

  // A branch with no upstream is not a credential problem: it says "push -u", not "sign in".
  assert.match(tight.stdout, /git push/);
  assert.match(tight.stdout, /no upstream/i);
  assert.match(tight.stdout, /push -u/);
  // The red line is not the credential one: it does not tell the user to sign in.
  assert.doesNotMatch(tight.stdout, /Sign in to origin, or give this user its credentials/);
});

finishFile();
