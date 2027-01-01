// Moved from test/hub.test.ts (#369): the repository area (commits, collection, task branches, PRs), on the shared harness of test/hub-helpers.ts.
import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import { execFileSync, execSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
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
import { Repo, BehindBase, UncommittedChanges, cwdProblem } from '../hub/repo.ts';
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
  CLI, MCP, MSB, SETTLE_MS, WAIT_MS, advance, after, agent, assertInterrupted, cliWith, client, clock, collecting, exitsSoon, failedTask, fake, fakeMsb, filedHub, finishFile, freePort, gitHub, gitProject, hub, hubProcess, humanClient, led, ownTmp, pause, ports, resting, scratch, settle, solo, stateOf, test, ticks, toHuman, toLead, until, untilHub, withPath,
} from './hub-helpers.ts';
import { oldMergeTree } from '../hub/mergetree.ts';

/** The ports of hubs this file starts as their own process: above the counter's start, so parallel area files never share one. */
ports.next += 2000;


test('ask, wait, reply, resume, then hand the commit to a dependent task', async () => {
  const { store } = await hub();
  const a = store.createTask({ title: 'build', spec: 'ASK first', role: 'coder', createdBy: 'human' });
  const b = store.createTask({ title: 'check', spec: 'REVIEW it', role: 'reviewer', createdBy: 'human', dependsOn: [a] });
  await until(() => store.task(b)!.status === 'done');
  assert.equal(store.task(a)!.commit_sha, 'abc1234');
  assert.equal(store.task(b)!.summary, 'saw commit: true');
  assert.deepEqual(store.recentMessages().map((m) => [m.sender, m.recipient]), [['coder', 'reviewer'], ['reviewer', 'coder']]);
});

test('review hand-off: completed task is handed to reviewing worker and verdict returns to lead', async () => {
  const { store } = await hub({ agents: [agent('coder'), agent('reviewer'), agent('lead')] });

  // Create a coding task with lead as creator
  const coderTask = store.createTask({ title: 'implement feature', spec: 'ASK first', role: 'coder', createdBy: 'lead' });
  await until(() => store.task(coderTask)!.status === 'done');

  // Create a review task that depends on the coder task
  const reviewTask = store.createTask({ title: 'review implementation', spec: 'REVIEW-TO-LEAD it', role: 'reviewer', createdBy: 'lead', dependsOn: [coderTask] });
  await until(() => store.task(reviewTask)!.status === 'done');

  // Verify the review task saw the commit from the coder
  assert.equal(store.task(coderTask)!.commit_sha, 'abc1234');
  assert.equal(store.task(reviewTask)!.summary, 'saw commit: true');

  // Verify message flow: coder -> reviewer -> lead
  const messages = store.recentMessages();
  // The reviewer also answers the coder's question (fake-agent replies to the waiting question by message id).
  assert.deepEqual(messages.map((m) => [m.sender, m.recipient]), [['coder', 'reviewer'], ['reviewer', 'coder'], ['reviewer', 'lead']]);
});

for (const runner of ['local', 'msb']) {
  test(`commits travel between separate agent repos (${runner})`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'git-'));
    const sh = (c: string) => execSync(c, { cwd: dir, encoding: 'utf8' }).trim();
    sh('git init -q src && git -C src symbolic-ref HEAD refs/heads/main && cd src && echo hi > README && git add . && git -c user.name=t -c user.email=t@t commit -qm init');
    for (const n of ['w1', 'w2', 'bin']) mkdirSync(join(dir, n));
    writeFileSync(join(dir, 'w1', 'README'), 'baked into the image'); // must not block the checkout
    writeFileSync(join(dir, 'bin', 'msb'), `#!/bin/bash
[ "$1" = exec ] || exit 0
shift
while [ "$1" != -- ]; do case "$1" in
  -w) cd "$2"; shift 2;; -e) export "\${2/host.microsandbox.internal/127.0.0.1}"; shift 2;; *) shift;; esac; done
shift; exec "$@"
`);
    chmodSync(join(dir, 'bin', 'msb'), 0o755);
    const path = process.env.PATH;
    process.env.PATH = `${join(dir, 'bin')}:${path}`;
    try {
      const { store, scheduler } = await hub({
        repo: { path: join(dir, 'src'), mirror: join(dir, 'repo.git') },
        agents: [agent('coder', { cwd: join(dir, 'w1'), runner }), agent('reviewer', { cwd: join(dir, 'w2'), runner })],
      });
      const a = store.createTask({ title: 'w', spec: 'GITWRITE', role: 'coder', createdBy: 'human' });
      const b = store.createTask({ title: 'r', spec: 'GITREAD', role: 'reviewer', createdBy: 'human', dependsOn: [a] });
      const c = store.createTask({ title: 'r2', spec: 'GITREAD', role: 'coder', createdBy: 'human', dependsOn: [b] }); // through a review with no commit
      const d = store.createTask({ title: 'f', spec: 'GITNOHASH', role: 'coder', createdBy: 'human' });
      await until(() => ['done', 'failed'].includes(store.task(c)!.status) || store.task(b)!.status === 'failed');
      await until(() => ['done', 'failed'].includes(store.task(d)!.status));
      assert.equal(sh(`git --git-dir repo.git show task/${d}:forgot.txt`), 'forgot'); // a left-out hash loses nothing
      assert.match(store.task(d)!.commit_sha!, /^[0-9a-f]{40}$/);
      assert.equal(store.task(b)!.commit_sha, null); // a review that committed nothing records none
      assert.equal(store.task(b)!.status, 'done');
      assert.equal(store.task(c)!.status, 'done');
      assert.equal(sh(`git --git-dir repo.git show task/${a}:login.txt`), 'login');
      assert.equal(sh('git -C src log --oneline | wc -l'), '1'); // your repo is never written to
      await scheduler.stop();
    } finally { process.env.PATH = path; }
  });
}

// The isolation gate's config (scripts/gate-isolation.ts, issue #75) must keep the hub's
// guarantees on its own: deny-by-default egress, one permitted endpoint and no other, secrets as
// store references only, and the hub token entering the VM through stdin.

test('gate isolation config: deny-by-default egress, one permitted host, reference-only secrets', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gate-'));
  const cfg = parseConfig(gateConfig({ port: 17801, db: join(dir, 'hub.db'), gwIp: '192.0.2.1', image: 'agentbox:latest' }));
  assert.deepEqual(missingKeys(keyUsers(cfg), new Set(['gate-test'])), []); // the recorded synthetic secret passes the hub's preflight
  for (const a of cfg.agents) {
    const args = createArgs(a, cfg, join(dir, 'secrets.yaml'), 'creation-id');
    assert.ok(args.includes('--net-default-egress') && args.includes('deny'));
    assert.ok(args.includes('--tls-intercept'));
    const rule = args[args.indexOf('--net-rule') + 1]!; // one comma-joined element
    assert.ok(rule.includes('allow@dns'));
    assert.ok(rule.includes(`allow@host:tcp:${cfg.port}`)); // the hub itself
    assert.ok(rule.includes('allow@192.0.2.1:tcp:443')); // the permitted endpoint, and only 443
    assert.ok(!rule.includes('8443')); // the unlisted endpoint has no rule
    assert.ok(args.includes('--secret-conf'));
    const conf = JSON.parse(secretConf(a));
    assert.equal(conf.GATE_KEY.value.store, 'agentbox/gate-test'); // a reference, never a value
    assert.deepEqual(conf.GATE_KEY.allow, ['192.0.2.1']);
    const spec = launchSpec(a, cfg.port, 'gate-token-xyz');
    assert.ok(spec.stdin!.includes('gate-token-xyz')); // the token enters through stdin
    assert.ok(!spec.argv.join(' ').includes('gate-token-xyz')); // never in the visible argument list
    assert.deepEqual(spec.env, {});
  }
});

/** A project, a mirror and one agent repo, to drive `prepare` and `collect` without a hub. */

test('a refusal for uncommitted changes is remembered across a hub restart and cleared on retry', async () => {
  const { sh, commit, start, collect, files, tip, dir } = collecting();
  const id = await start();
  commit('late');
  sh('echo more > extra.txt');
  await assert.rejects(collect(id), UncommittedChanges);
  assert.equal(tip(id), ''); // nothing was collected

  // A new store and Repo, as after a hub restart: the refusal is not repeated and the change is left out.
  const store = new Store(join(dir, 'hub.db'));
  const repo = new Repo({ path: join(dir, 'src'), mirror: join(dir, 'repo.git'), branch: 'main' }, store);
  const a = agent('w', { cwd: join(dir, 'w'), runner: 'local' }) as AgentConfig;
  const told: string[] = [];
  assert.equal(await repo.collect(a, id, null, 'done', (c) => told.push(c)), sh('git rev-parse HEAD'));
  assert.deepEqual(told, ['?? extra.txt']);
  assert.deepEqual(files(id), ['init', 'late']);
  store.finish(id, 'done', 's', null);
  assert.equal(store.uncommittedRefused(id), false); // finished: nothing left to remember

  // A retried task gets its refusal again.
  const next = await start();
  sh('echo x > x.txt');
  await assert.rejects(repo.collect(a, next, null, 'done'), UncommittedChanges);
  assert.ok(store.uncommittedRefused(next));
  await repo.prepare(a, store.task(next)!); // the retry starts over
  assert.equal(store.uncommittedRefused(next), false);
});

test('work is collected without a hash after an amend or a rebase', async () => {
  const { sh, commit, start, collect, files, code } = collecting();
  const dep = await code('dep');
  const fix = await start([dep.id]);
  commit('amended', 'w', '--amend');
  assert.equal(await collect(fix), sh('git rev-parse HEAD'));
  assert.ok(files(fix).includes('amended'));

  const moved = await start([dep.id]);
  commit('moved-main', 'src');
  await start(); // the hub fetches the new main
  sh(`git checkout -q task/${moved} && git fetch -q . && git rebase -q --onto hub/task/${dep.id} HEAD~1`);
  commit('mine');
  sh('git rebase -q --onto hub/main HEAD~1');
  assert.equal(await collect(moved), sh('git rev-parse HEAD'));
  assert.ok(files(moved).includes('mine'));
});

test('looking at older or other commits is not credited as work', async () => {
  const { sh, start, collect, files, code, commit } = collecting();
  const one = await code('one');
  const other = await code('other');
  const review = await start([one.id]);
  for (const ref of [`hub/task/${other.id}`, 'hub/main', `${one.sha}~1`]) {
    sh(`git checkout -q --detach ${ref}`);
    assert.equal(await collect(review), null);
    assert.deepEqual(files(review), ['init', 'one']);
  }
  // A retry that picks up what its failed run left on the task's own branch keeps it.
  const retried = await start();
  commit('half');
  await collect(retried, null, 'failed');
  sh(`git checkout -q --detach hub/main && git fetch -q ../repo.git task/${retried} && git merge -q FETCH_HEAD`);
  assert.equal(await collect(retried), sh('git rev-parse HEAD'));
  assert.ok(files(retried).includes('half'));
});

test('a task with several dependencies is not done until it has the work of all of them', async () => {
  const { sh, commit, start, collect, files, code } = collecting();
  const a = await code('a');
  const b = await code('b');
  const both = await start([a.id, b.id]);
  const lacks = new RegExp(`lacks the work of task ${a.id}\\b`);
  await assert.rejects(collect(both), /lacks the work of task/);
  sh(`git checkout -q --detach hub/task/${b.id}`);
  await assert.rejects(collect(both), new RegExp(`lacks the work of tasks ${a.id}, ${b.id}\\. `)); // looking at b is not credited, so both are missing
  await assert.rejects(collect(both, b.sha), lacks);
  sh(`git checkout -q task/${both} && git merge -q hub/task/${a.id}`); // a fast-forward, with b still missing
  await assert.rejects(collect(both), /lacks the work of task/);
  sh(`git merge -q --no-edit hub/task/${b.id}`);
  assert.equal(await collect(both), sh('git rev-parse HEAD'));
  assert.deepEqual(files(both), ['a', 'b', 'init']);

  // One dependency already holds the other: merging is a fast-forward, and still the task's result.
  const top = await start([a.id]);
  const sha = commit('top');
  await collect(top);
  const ff = await start([a.id, top]);
  sh(`git merge -q hub/task/${top}`);
  assert.equal(await collect(ff), sha);
});

test('a failed task with a wrong hash still gets its branch and stores no hash', async () => {
  const { sh, commit, start, collect, files } = collecting();
  const id = await start();
  commit('partial');
  await assert.rejects(collect(id, 'deadbeef'), /not on your current branch/);
  assert.equal(await collect(id, 'deadbeef', 'failed'), sh('git rev-parse HEAD'));
  assert.ok(files(id).includes('partial'));
  const idle = await start();
  assert.equal(await collect(idle, 'deadbeef', 'failed'), null);
  assert.ok(files(idle).includes('init'));
});

test('a failed collect that reads nothing new never lowers task/<id>: a retried task keeps what its earlier run left', async () => {
  const { dir, sh, commit, start, collect, files, tip } = collecting();
  const id = await start();
  commit('half');
  const first = await collect(id, null, 'failed');
  assert.equal(first, sh('git rev-parse HEAD'));
  assert.deepEqual(files(id), ['half', 'init']);

  // The retried task was cancelled after its clean checkout, before it committed anything new.
  sh('git checkout -q --detach hub/main');
  assert.equal(await collect(id, null, 'failed'), null);
  assert.equal(tip(id), first);

  // The retried task crashed and its VM was already stopped: nothing could be read.
  await rm(join(dir, 'w'), { recursive: true, force: true, maxRetries: 10 }); // async: node 22's rmSync gives up on ENOTEMPTY
  assert.equal(await collect(id, null, 'failed'), null);
  assert.equal(tip(id), first);
  assert.deepEqual(files(id), ['half', 'init']);
});

test('approved work becomes a draft PR; unsafe or unapproved work does not', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pr-'));
  const sh = (c: string) => execSync(c, { cwd: dir, encoding: 'utf8' }).trim();
  sh('git init -q --bare origin.git && git -C origin.git symbolic-ref HEAD refs/heads/main && git init -q src && git -C src symbolic-ref HEAD refs/heads/main && cd src && git remote add origin ../origin.git');
  const commit = (m: string) => sh(`cd src && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m ${m}`);
  commit('init');
  sh(`cd src && git remote set-url origin ${join(dir, 'origin.git')} && git push -q origin main`);
  for (const n of ['w1', 'w2', 'bin']) mkdirSync(join(dir, n));
  // Stand-in gh: records its arguments, and reports a PR once one was created.
  writeFileSync(join(dir, 'bin', 'gh'), `#!/bin/bash
echo "$@" >> ${dir}/gh.log
if [ "$2" = create ]; then cat > ${dir}/body; touch ${dir}/created; echo https://example.test/pr/1
elif [ -e ${dir}/created ]; then echo https://example.test/pr/1; fi
`);
  chmodSync(join(dir, 'bin', 'gh'), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${join(dir, 'bin')}:${path}`;
  try {
    const { cfg, store, repo } = await hub({
      repo: { path: join(dir, 'src'), mirror: join(dir, 'repo.git') },
      github: { repo: 'me/app', autoPrAfter: 'reviewer' },
      agents: [agent('coder', { cwd: join(dir, 'w1') }), agent('reviewer', { cwd: join(dir, 'w2') })],
    });
    const task = (spec: string, role: string, dependsOn: number[] = []) => store.createTask({ title: `Add ${spec}`, spec, role, createdBy: 'human', dependsOn });
    const heads = () => sh('git --git-dir origin.git for-each-ref --format="%(refname:short)" refs/heads');

    const code = task('GITWRITE', 'coder');
    await until(() => store.task(code)!.status === 'done');
    assert.equal(heads(), 'main'); // not reviewed yet
    const review = task('GITREAD', 'reviewer', [code]);
    await until(() => store.hasUnread('human'));
    assert.match(store.takeUnread('human')[0]!.body, /PR ready: https:\/\/example.test\/pr\/1/);
    assert.equal(sh(`git --git-dir origin.git show agentbox/task-${code}:login.txt`), 'login');
    const log = readFileSync(join(dir, 'gh.log'), 'utf8');
    assert.match(log, new RegExp(`pr create --repo me/app --head agentbox/task-${code} --base main --title=Add GITWRITE --body-file - --draft`));
    assert.match(readFileSync(join(dir, 'body'), 'utf8'), /wrote login/);
    assert.equal(await openPr(cfg, store, repo!, review), 'https://example.test/pr/1'); // no duplicate
    assert.equal(readFileSync(join(dir, 'gh.log'), 'utf8').match(/pr create/g)!.length, 1);

    const ci = task('WORKFLOW', 'coder');
    await until(() => store.task(ci)!.status === 'done');
    await assert.rejects(openPr(cfg, store, repo!, ci), /allow-workflows/);
    assert.ok(!heads().includes(`task-${ci}`));
    await openPr(cfg, store, repo!, ci, { allowWorkflows: true });
    assert.ok(heads().includes(`task-${ci}`));

    commit('private-work'); // on local main, never pushed
    const later = task('GITWRITE', 'coder');
    await until(() => store.task(later)!.status === 'done');
    await assert.rejects(openPr(cfg, store, repo!, later), /not on GitHub/);
    assert.ok(!heads().includes(`task-${later}`));
  } finally { process.env.PATH = path; }
});

test('pr from the host: --base and --title reach gh; with open off the branch is pushed and the command printed; without a GitHub remote the commands are printed; status shows PR #n or branch pushed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pr-'));
  const sh = (c: string) => execSync(c, { cwd: dir, encoding: 'utf8', stdio: 'pipe' }).trim();
  sh('git init -q --bare origin.git && git -C origin.git symbolic-ref HEAD refs/heads/main && git init -q src && git -C src symbolic-ref HEAD refs/heads/main && cd src && git remote add origin ../origin.git');
  sh(`cd src && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m init && git remote set-url origin ${join(dir, 'origin.git')} && git push -q origin main`);
  for (const n of ['w1', 'lead', 'bin']) mkdirSync(join(dir, n));
  writeFileSync(join(dir, 'prs'), '');
  // Stand-in gh: records its arguments; `pr create --repo R --head BR` opens a PR and `pr list` then answers with its url.
  writeFileSync(join(dir, 'bin', 'gh'), `#!/bin/bash
echo "$@" >> ${dir}/gh.log
if [ "$2" = create ]; then n=$(wc -l < ${dir}/prs); echo "https://github.com/me/app/pull/$((n + 2)) $6" >> ${dir}/prs; cut -d' ' -f1 ${dir}/prs | tail -1
elif [ "$2" = list ]; then grep " $6$" ${dir}/prs 2>/dev/null | cut -d' ' -f1
fi
`);
  chmodSync(join(dir, 'bin', 'gh'), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${join(dir, 'bin')}:${path}`;
  try {
    // The origin is a local path, not GitHub: without github.repo nothing can be opened. The lead works in its own directory.
    const { cfg, store, repo, tokens } = await hub({
      ...led, harnesses: { fake: { ...led.harnesses.fake, cwd: join(dir, 'lead') } },
      repo: { path: join(dir, 'src'), mirror: join(dir, 'repo.git') },
      agents: [agent('coder', { cwd: join(dir, 'w1') })],
    });
    const task = (title: string) => store.createTask({ title, spec: 'GITWRITE', role: 'coder', createdBy: 'human' });
    const heads = () => sh('git --git-dir origin.git for-each-ref --format="%(refname:short)" refs/heads');
    const log = () => existsSync(join(dir, 'gh.log')) ? readFileSync(join(dir, 'gh.log'), 'utf8') : '';

    const a = task('Add login');
    await until(() => store.task(a)!.status === 'done');
    const printed = await openPr(cfg, store, repo!, a, { base: 'dev', title: 'Login form' });
    assert.match(printed, new RegExp(`^Branch agentbox/task-${a} pushed to ${join(dir, 'origin.git')}\\. That remote is not on GitHub, so no pull request was opened from here\\.`));
    assert.match(printed, new RegExp(`gh pr create --repo OWNER/REPO --head agentbox/task-${a} --base dev --title="Login form"$`));
    assert.ok(heads().includes(`task-${a}`));
    assert.deepEqual({ ...store.prOf(a)! }, { branch: `agentbox/task-${a}`, url: null });
    assert.equal(log(), ''); // gh was never asked anything

    // A GitHub repo named in the config: the PR is opened from the host, with the base and title given.
    const withGithub = parseConfig({ db: cfg.db, repo: cfg.repo, github: { repo: 'me/app', draft: false }, agents: [agent('coder', { cwd: join(dir, 'w1') })] });
    const b = task('Add logout');
    await until(() => store.task(b)!.status === 'done');
    const url = await openPr(withGithub, store, repo!, b, { base: 'dev', title: 'Logout, cleanly' });
    assert.equal(url, 'https://github.com/me/app/pull/2');
    assert.match(log(), new RegExp(`pr create --repo me/app --head agentbox/task-${b} --base dev --title=Logout, cleanly --body-file -\n`));
    assert.equal(store.prOf(b)!.url, url);
    assert.equal(prLabel(url), 'PR #2');
    // A retry returns it, and does not open a second one.
    assert.equal(await openPr(withGithub, store, repo!, b, { base: 'dev', title: 'Logout, cleanly' }), url);
    assert.equal(log().match(/pr create/g)!.length, 1);

    // Open off: the branch is pushed, the exact command printed, and nothing new is asked of gh.
    const c = task('Add docs');
    await until(() => store.task(c)!.status === 'done');
    const off = await openPr(withGithub, store, repo!, c, { base: 'dev', open: false });
    assert.match(off, new RegExp(`^Branch agentbox/task-${c} pushed to .*\\. Opening the pull request is off, so run this on the host with your gh login:\n  gh pr create --repo me/app --head agentbox/task-${c} --base dev --title="Add docs"\n`));
    assert.ok(heads().includes(`task-${c}`));
    assert.deepEqual({ ...store.prOf(c)! }, { branch: `agentbox/task-${c}`, url: null });
    assert.equal(log().match(/pr create/g)!.length, 1);
    // The lead's status shows each: PR #n, branch pushed, or nothing.
    const lead = await client(cfg.port, tokens.of('orchestrator-fake'));
    const status = JSON.parse(((await lead.callTool({ name: 'status', arguments: {} })).content as { text: string }[])[0]!.text) as { tasks: { id: number; pr: string | null }[] };
    await lead.close();
    assert.deepEqual(status.tasks.filter((t) => [a, b, c].includes(t.id)).map((t) => t.pr), ['branch pushed', 'PR #2', 'branch pushed']);
  } finally { process.env.PATH = path; }
});

test('a PR call whose reply is lost is reconciled on retry, never opened twice', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'prlost-'));
  const sh = (c: string) => execSync(c, { cwd: dir, encoding: 'utf8', stdio: 'pipe' }).trim();
  sh('git init -q --bare origin.git && git -C origin.git symbolic-ref HEAD refs/heads/main && git init -q src && git -C src symbolic-ref HEAD refs/heads/main && cd src && git remote add origin ../origin.git');
  sh(`cd src && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m init`);
  sh(`cd src && git remote set-url origin ${join(dir, 'origin.git')} && git push -q origin main`);
  for (const n of ['w1', 'bin']) mkdirSync(join(dir, n));
  // Stand-in gh: the first `pr create` opens the PR and then its reply is lost; afterwards `pr list` reports it.
  writeFileSync(join(dir, 'bin', 'gh'), `#!/bin/bash
echo "$*" >> ${dir}/gh.log
if [ "$2" = create ]; then cat > /dev/null
  if [ ! -e ${dir}/lost ]; then touch ${dir}/lost; echo "gh: lost" >&2; exit 1; fi
  touch ${dir}/created; echo https://example.test/pr/1
elif [ -e ${dir}/lost ]; then echo https://example.test/pr/1; fi
`);
  chmodSync(join(dir, 'bin', 'gh'), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${join(dir, 'bin')}:${path}`;
  try {
    const { cfg, store, repo } = await hub({
      repo: { path: join(dir, 'src'), mirror: join(dir, 'repo.git') },
      github: { repo: 'me/app', autoPrAfter: 'coder' },
      agents: [agent('coder', { cwd: join(dir, 'w1') })],
    });
    const id = store.createTask({ title: 'Add login', spec: 'GITWRITE', role: 'coder', createdBy: 'human' });
    let told: string[] = [];
    await until(() => { told = store.takeUnread('human').map((m) => m.body); return told.some((b) => /No PR for task/.test(b)); });
    assert.match(told.find((b) => /No PR for task/.test(b))!, /No PR for task \d+: gh: gh: lost/);
    // The attempt is on record before gh was called, so the retry knows which branch to look for.
    assert.equal(store.prAttempt(id), `agentbox/task-${id}`);
    assert.equal(readFileSync(join(dir, 'gh.log'), 'utf8').match(/pr create/g)!.length, 1);

    assert.equal(await openPr(cfg, store, repo!, id), 'https://example.test/pr/1');
    const log = readFileSync(join(dir, 'gh.log'), 'utf8').trim().split('\n');
    assert.equal(log.filter((l) => l.startsWith('pr create')).length, 1); // the only PR is the one from the lost call
    assert.match(log.at(-1)!, new RegExp(`^pr list --repo me/app --head agentbox/task-${id} --state all`));
  } finally { process.env.PATH = path; }
});

test('GitHub repo names and quoting', () => {
  for (const u of ['git@github.com:me/app.git', 'https://github.com/me/app', 'https://x@github.com/me/app.git', 'ssh://git@github.com:22/me/app.git']) assert.equal(repoFromUrl(u), 'me/app');
  assert.equal(repoFromUrl('git@ghe.corp.com:me/app.git'), 'ghe.corp.com/me/app');
  assert.throws(() => repoFromUrl('/srv/app.git'));
  assert.ok(quote('a ```` b').startsWith('`````text\n'));
});

test('a cancelled task keeps what its agent committed on task/<id>; with its agent gone, the branch is where the task started', async () => {
  const { store, scheduler, dir, task, last, head, branch, files, main } = await gitHub();
  const a = task('GITPART HANG');
  await until(() => last() === 'login');
  await scheduler.cancel(a, 'too slow');
  assert.equal(store.task(a)!.status, 'failed');
  assert.equal(store.task(a)!.summary, 'Cancelled: too slow');
  assert.equal(store.task(a)!.commit_sha, head());
  assert.deepEqual(files(a), ['README', 'login.txt']);

  const b = task('GITPART HANG'); // the cancelled agent takes new work
  await until(() => store.task(b)!.prepared === 1);
  await rm(join(dir, 'w'), { recursive: true, force: true, maxRetries: 10 }); // async, so the retries hold on node 22; the VM is gone, with what was committed in it
  await scheduler.cancel(b, 'VM removed'); // resolves: it does not throw
  assert.equal(branch(b), main());
  assert.deepEqual(files(b), ['README']);
  assert.equal(store.task(b)!.commit_sha, null);
});

test('a task that is given up on keeps what its agent committed on task/<id>; with its agent gone, the branch is where the task started', async () => {
  const { store, dir, task, head, branch, files, main } = await gitHub();
  const a = task('GITPART LAZY'); // every attempt ends without finish_task
  await until(() => store.task(a)!.commit_sha !== null);
  assert.equal(store.task(a)!.status, 'failed');
  assert.deepEqual(store.taskMetrics().map((m) => [m.turns, m.outcome]), [[2, 'gave_up']]);
  assert.equal(store.task(a)!.commit_sha, head());
  assert.deepEqual(files(a), ['README', 'login.txt']);

  const b = task('GITPART LAZY');
  await until(() => store.task(b)!.prepared === 1);
  await rm(join(dir, 'w'), { recursive: true, force: true, maxRetries: 10 }); // async, so the retries hold on node 22; the VM is gone, with what was committed in it
  await until(() => branch(b) !== '');
  assert.equal(store.task(b)!.status, 'failed');
  assert.deepEqual(store.taskMetrics().map((m) => m.outcome), ['gave_up', 'gave_up']);
  assert.equal(branch(b), main());
  assert.deepEqual(files(b), ['README']);
  assert.equal(store.task(b)!.commit_sha, null);
});

test('a task that is given up on because its turns keep failing keeps what its agent committed', async () => {
  const { store, task, last, head, files } = await gitHub();
  const a = task('GITPART POLL'); // commits, then waits for mail; every turn that reads the mail dies
  await until(() => last() === 'login');
  store.send({ from: 'human', to: 'coder', body: 'CRASH', taskId: a });
  await until(() => store.task(a)!.commit_sha !== null);
  assert.deepEqual(store.taskMetrics().map((m) => [m.turns, m.outcome]), [[2, 'gave_up']]);
  assert.equal(store.task(a)!.commit_sha, head());
  assert.deepEqual(files(a), ['README', 'login.txt']);
});

test('what a cancelled or given-up task committed is read from the VM before the hub stops the VM', async () => {
  const { store, scheduler, task, last, files, calls } = await gitHub('msb');
  const idle = () => !['active', 'suspect'].includes(scheduler.progress()[0]!.state);
  const a = task('GITPART HANG');
  await until(() => last() === 'login');
  await scheduler.cancel(a, 'too slow');
  await until(() => calls().includes('stop') && idle());
  assert.deepEqual(files(a), ['README', 'login.txt']);
  assert.ok(calls().lastIndexOf('exec') < calls().lastIndexOf('stop'), calls().join(' ')); // the read came first

  const b = task('GITPART POLL'); // commits, then waits for mail; every turn that reads the mail dies
  await until(() => store.task(b)!.prepared === 1 && last() === 'login');
  store.send({ from: 'human', to: 'coder', body: 'CRASH', taskId: b });
  await until(() => calls().filter((c) => c === 'stop').length >= 3 && idle()); // the cancel, then one per crash
  assert.equal(store.task(b)!.status, 'failed');
  assert.deepEqual(files(b), ['README', 'login.txt']); // the stand-in refuses to read a stopped VM
});

test('a task given up on after its turns crashed keeps what its agent committed: its stopped VM is started to be read, then stopped', async () => {
  const { store, scheduler, dir, task, head, files, calls } = await gitHub('msb');
  // Every attempt commits, then dies, which stops the VM. The give-up comes on the next tick, with the VM down.
  const a = task('GITPART CRASH');
  await until(() => store.task(a)!.commit_sha !== null);
  assert.equal(store.task(a)!.status, 'failed');
  assert.deepEqual(store.taskMetrics().map((m) => [m.turns, m.outcome]), [[2, 'gave_up']]);
  assert.equal(store.task(a)!.commit_sha, head());
  assert.deepEqual(files(a), ['README', 'login.txt']);
  await until(() => !['active', 'suspect'].includes(scheduler.progress()[0]!.state) && existsSync(join(dir, 'stopped')));
  const c = calls();
  const last = (x: string) => c.lastIndexOf(x);
  assert.ok(last('start') < last('exec') && c.slice(last('exec') + 1).length > 0 && c.slice(last('exec') + 1).every((x) => x === 'stop'), c.join(' '));
});

test('a retried task that is cancelled with its VM gone keeps on task/<id> what its earlier run left', async () => {
  const { store, scheduler, dir, task, last, head, branch, files } = await gitHub();
  const a = task('GITPART HANG');
  await until(() => last() === 'login');
  await scheduler.cancel(a, 'too slow');
  const first = head();
  assert.equal(branch(a), first);

  assert.ok(store.retry(a)); // a clean branch in the VM, so the mirror is the only copy of the first run's commit
  await until(() => store.task(a)!.prepared === 1);
  await rm(join(dir, 'w'), { recursive: true, force: true, maxRetries: 10 }); // async, so the retries hold on node 22; the VM is gone, with the second run
  await scheduler.cancel(a, 'VM removed');
  assert.equal(branch(a), first); // the failed collect reads nothing, so it does not lower the branch
  assert.deepEqual(files(a), ['README', 'login.txt']);
});

test('a cancelled turn spends no attempt, and the retries after it are bounded by maxAttempts (#172)', async () => {
  const { store, scheduler } = await hub({ coordination: { routing: 'push' } });
  const a = store.createTask({ title: 'crash', spec: 'CRASH', role: 'coder', createdBy: 'human' });
  await until(() => store.task(a)!.status === 'running');
  await scheduler.cancel(a, 'too slow'); // the turn is killed, so it is not counted as an attempt
  assert.equal(store.task(a)!.attempts, 0);
  assert.equal(store.taskMetrics()[0]!.outcome, 'cancelled');

  // Retried, the run keeps dying: every turn is an attempt, and at maxAttempts it gives up. The bound holds
  // across the interruption: the cancel spent nothing, and the retried run still ends at exactly maxAttempts.
  assert.ok(store.retry(a));
  await until(() => store.taskMetrics()[0]!.outcome === 'gave_up');
  assert.equal(store.taskMetrics()[0]!.turns, 3); // the cancelled turn, then two counted attempts
});

test('a branch stays continuous across an interrupted and restarted run (#172)', async () => {
  const { store, scheduler, dir, task, last, head, branch, files, calls } = await gitHub('msb');
  const a = task('GITPART HANG');
  await until(() => last() === 'login'); // the first run committed, then hangs
  const first = head();
  await scheduler.cancel(a, 'too slow'); // interrupted: the branch keeps what the run left
  assert.equal(branch(a), first);
  assert.deepEqual(files(a), ['README', 'login.txt']);

  assert.ok(store.retry(a)); // restarted on the same branch
  await until(() => store.task(a)!.prepared === 1);
  await until(() => last() === 'login'); // the retried run commits on the branch it started from
  const second = head();
  assert.ok(first !== second); // a new commit, on top of the first run's
  assert.deepEqual(files(a), ['README', 'login.txt']);

  // The VM is gone, with what the second run committed in it. The collect that follows reads nothing, so the
  // branch is left exactly where the last collected run left it: never moved back, never lost.
  await rm(join(dir, 'w'), { recursive: true, force: true, maxRetries: 10 }); // async: node 22's rmSync gives up on ENOTEMPTY
  await scheduler.cancel(a, 'VM removed');
  // The branch stays at the last collected commit (first), not reset to base or lost.
  assert.equal(branch(a), first);
  assert.deepEqual(files(a), ['README', 'login.txt']);
});

test('a task that only removes commits is collected without a hash; a look at the older commit is not work', async () => {
  const { sh, commit, start, collect, files, code } = collecting();
  const dep = await code('dep');
  const more = await start([dep.id]);
  commit('extra');
  await collect(more); // task/more holds dep and extra
  const look = await start([more]);
  sh(`git checkout -q --detach hub/task/${dep.id}`); // just looking: its branch still holds `extra`
  assert.equal(await collect(look), null);
  assert.deepEqual(files(look), ['dep', 'extra', 'init']);
  const cut = await start([more]);
  sh(`git reset -q --hard hub/task/${dep.id}`); // moves the branch, so `extra` is removed on purpose
  assert.equal(await collect(cut), dep.sha);
  assert.deepEqual(files(cut), ['dep', 'init']);
});

test('finish_task refuses a done with uncommitted changes until they are committed', async () => {
  const { dir, repo, files } = gitProject();
  const { store } = await hub({ coordination: { routing: 'push' }, repo, agents: [agent('coder', { cwd: join(dir, 'w1') })] });
  const a = store.createTask({ title: 'late', spec: 'UNCOMMITTED', role: 'coder', createdBy: 'human' });
  await until(() => ['done', 'failed'].includes(store.task(a)!.status));
  assert.equal(store.task(a)!.status, 'done');
  assert.deepEqual(files(a), ['README', 'late.txt']); // refused, then committed
  assert.deepEqual(toHuman(store), []); // and nobody had to be told

  // A retried task gets its refusal again: the first run ends "failed", and so does the next one.
  const b = store.createTask({ title: 'stuck', spec: 'UNCOMMITTED-GIVE-UP', role: 'coder', createdBy: 'human' });
  await until(() => store.task(b)!.status === 'failed');
  assert.ok(store.retry(b));
  await until(() => store.task(b)!.status === 'failed');
  assert.deepEqual(files(b), ['README']);
  assert.deepEqual(toHuman(store), []);
});

test('a second done with uncommitted changes goes through, and the human and the orchestrator are told', async () => {
  const { dir, repo, files } = gitProject();
  // The orchestrator's checkout of the project goes to a folder of its own, not to this one.
  const { store } = await hub({ ...led, repo, harnesses: { fake: { ...led.harnesses.fake, cwd: join(dir, 'lead') } },
    agents: [agent('coder', { cwd: join(dir, 'w1') })] });
  const a = store.createTask({ title: 'insist', spec: 'UNCOMMITTED-INSIST', role: 'coder', createdBy: 'human' });
  await until(() => store.task(a)!.status === 'done');
  assert.deepEqual(files(a), ['README']); // the change was left out
  const warning = `Task ${a} "insist" is done by coder, but it left uncommitted changes, which are not collected:`;
  const firstLines = (mail: [string, string | null][]) => mail.map(([, body]) => body!.split('\n')[0]);
  assert.match(toHuman(store)[0]![1]!, new RegExp(`${warning}\n\\?\\? late\\.txt\n`));
  assert.deepEqual(firstLines(toHuman(store)), [warning]);
  assert.deepEqual(firstLines(toLead(store)), [warning, `Task ${a} "insist" done by coder: finished anyway`]);
});

test('a wrong repo.path: npm start and up exit with the path and the reason, before any VM is made', async () => {
  const msb = fakeMsb();
  const dir = mkdtempSync(join(tmpdir(), 'repo-path-'));
  const work = join(dir, 'w');
  const sh = (c: string) => execSync(c, { cwd: dir, encoding: 'utf8', stdio: 'pipe' });
  sh('mkdir plain w && git init -q src && git -C src symbolic-ref HEAD refs/heads/other && cd src && echo hi > f && git add f && git -c user.name=t -c user.email=t@t commit -qm init');
  const cases: [string, RegExp][] = [
    [join(dir, 'nope'), /repo\.path does not exist: .*\/nope/],
    [join(dir, 'plain'), /repo\.path is not a git checkout: .*\/plain/],
    [join(dir, 'src'), /repo\.path has no branch "main": .*\/src \(branches: other\)/],
  ];
  for (const [path, why] of cases) {
    writeFileSync(join(dir, 'hub.config.json'), JSON.stringify({ port: ports.take(), agents: [agent('coder', { runner: 'msb', cwd: work })], repo: { path, mirror: join(dir, 'repo.git') } }));
    const start = hubProcess(dir, msb.PATH);
    await start.exited;
    assert.equal(start.code(), 1, start.stderr());
    assert.match(start.stderr(), why);
    assert.match(start.stderr(), /Fix "repo\.path" in the config[\s\S]*The hub did not start\./);
    const up = hubProcess(dir, msb.PATH, {}, ['cli.ts', 'up']);
    await up.exited;
    assert.equal(up.code(), 1, up.stderr());
    assert.match(up.stderr(), why);
    assert.equal(msb.has('vms'), false, 'no VM was made'); // not by the hub, not by up
  }
  // The right path, with the branch it has: up proceeds.
  writeFileSync(join(dir, 'hub.config.json'), JSON.stringify({ port: ports.take(), agents: [agent('coder', { runner: 'msb', cwd: work })], repo: { path: join(dir, 'src'), branch: 'other', mirror: join(dir, 'repo.git') } }));
  const up = hubProcess(dir, msb.PATH, {}, ['cli.ts', 'up']);
  await up.exited;
  assert.equal(up.code(), 0, up.stderr());
  assert.equal(up.stderr().trim(), '');
});

test('a repo that fails mid-run: the human is told once with the git error, turns go on from the stale mirror, and the fetch is retried after a pause', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'repo-mid-'));
  const sh = (c: string) => execSync(c, { cwd: dir, encoding: 'utf8', stdio: 'pipe' }).trim();
  sh('git init -q src && git -C src symbolic-ref HEAD refs/heads/main && cd src && echo hi > README && git add . && git -c user.name=t -c user.email=t@t commit -qm init');
  sh('mkdir w && git -C w init -q'); // the agents' working directory, outside the source and outside this checkout
  const src = join(dir, 'src');
  const work = join(dir, 'w');
  // The agents work in w, never in this checkout: the hub checks the mirror out there.
  const { store, scheduler } = await hub({ ...led, harnesses: { fake: { ...led.harnesses.fake, cwd: work } }, repo: { path: src, mirror: join(dir, 'repo.git') } });
  const lead = () => scheduler.progress().find((p) => p.name === 'orchestrator-fake')!;
  const settled = () => ['idle', 'asleep', 'paused'].includes(lead().state); // a prompt in flight reads "active"
  const notices = () => store.recentMessages(200).filter((m) => m.sender === 'hub' && m.recipient === 'human' && m.body.startsWith('The mirror could not fetch'));
  store.send({ from: 'human', to: 'orchestrator-fake', body: 'LOGIN GOAL', taskId: null });
  await until(() => store.turnsLastHour('orchestrator-fake') === 1 && settled());
  assert.equal(notices().length, 0);
  assert.equal(sh('git --git-dir repo.git rev-parse refs/heads/main'), sh('git -C src rev-parse main')); // the mirror is up to date

  renameSync(src, `${src}-away`); // the source goes away mid-run
  const turns = () => store.turnsLastHour('orchestrator-fake');
  for (let i = 0; i < 2; i++) { // two more turns: neither fails, and one notice, not two
    const before = turns();
    store.send({ from: 'human', to: 'orchestrator-fake', body: 'LOGIN GOAL', taskId: null });
    await until(() => turns() === before + 1 && settled());
  }
  assert.equal(lead().last_error, null, 'the turns did not fail');
  assert.equal(notices().length, 1);
  assert.match(notices()[0]!.body, /^The mirror could not fetch from .*: .+\. The agents work from the mirror as it was; the hub tries again in 5 minutes\.$/);
  assert.equal(sh('git --git-dir repo.git rev-parse refs/heads/main'), sh(`git -C ${src}-away rev-parse main`)); // still the stale mirror, intact

  renameSync(`${src}-away`, src); // back: the next turn fetches again, and nothing new is said
  const before = turns();
  store.send({ from: 'human', to: 'orchestrator-fake', body: 'LOGIN GOAL', taskId: null });
  await until(() => turns() === before + 1 && settled());
  await settle();
  assert.equal(lead().last_error, null);
  assert.equal(notices().length, 1);
});

test('an agent whose cwd is the hub\'s own checkout: npm start refuses with the path, nothing is written there, and Repo.view refuses too', async () => {
  const msb = fakeMsb();
  const here = process.cwd(); // the checkout these tests run in: exactly the directory a default cwd would name
  const gitState = () => execSync('git status --porcelain', { cwd: here, encoding: 'utf8', stdio: 'pipe' });
  const before = gitState();
  const dir = mkdtempSync(join(tmpdir(), 'own-cwd-'));
  const sh = (c: string) => execSync(c, { cwd: dir, encoding: 'utf8', stdio: 'pipe' });
  sh('git init -q src && git -C src symbolic-ref HEAD refs/heads/main && cd src && echo hi > README && git add . && git -c user.name=t -c user.email=t@t commit -qm init');
  // With a repository: the agent at the checkout, as a default cwd would put it.
  writeFileSync(join(dir, 'hub.config.json'), JSON.stringify({ port: ports.take(), agents: [agent('coder', { runner: 'msb', cwd: dir }), agent('planner', { cwd: here })], repo: { path: join(dir, 'src'), mirror: join(dir, 'repo.git') } }));
  const start = hubProcess(dir, msb.PATH);
  await start.exited;
  assert.equal(start.code(), 1, start.stderr());
  assert.match(start.stderr(), new RegExp(`Agent planner has cwd ${here.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}, inside `));
  assert.match(start.stderr(), /Give each of these agents its own "cwd" \(an empty directory\)\.\nThe hub did not start\./);
  assert.equal(msb.has('vms'), false, 'no VM was made');
  assert.equal(gitState(), before, 'the checkout is as it was');
  assert.equal(existsSync(join(here, 'hub/schema.sql')), true);
  assert.equal(existsSync(join(dir, 'repo.git')), false, 'not even the mirror was made');
  // Without a repository the checkout is still refused: it is the hub\'s own code.
  writeFileSync(join(dir, 'hub.config.json'), JSON.stringify({ port: ports.take(), agents: [agent('planner', { cwd: here })] }));
  const again = hubProcess(dir, msb.PATH);
  await again.exited;
  assert.equal(again.code(), 1, again.stderr());
  assert.match(again.stderr(), /Agent planner has cwd .*: the hub would check its mirror out there/);
  assert.equal(gitState(), before);
  // And inside a running hub, the repository code refuses before any git runs: a VM agent\'s cwd is the VM\'s own, a local one\'s is checked.
  const { cfg, store } = await hub({ repo: { path: join(dir, 'src'), mirror: join(dir, 'repo.git') } });
  const repo = new Repo(cfg.repo!, store);
  await assert.rejects(repo.view({ ...agent('planner', { cwd: here }) } as AgentConfig), /must have a "cwd" of its own|Give the agent a "cwd" of its own/);
  assert.equal(existsSync(join(dir, 'repo.git')), false, 'nothing was fetched before the refusal');
  assert.match(cwdProblem(agent('coder', { cwd: join(here, 'sub') }))!, /inside/); // a subdirectory counts as inside too
  assert.equal(cwdProblem(agent('coder', { cwd: dir })), null);
  assert.equal(cwdProblem(agent('coder', { runner: 'msb', cwd: here })), null); // a VM agent's cwd is the VM's own, never checked
  assert.equal(gitState(), before);
});

test('no git init -b anywhere: vps1 has git 2.25, where the flag does not exist', () => {
  // #259 replaced them once; later branches brought them back and three tests failed on vps1 only (#361).
  const root = fileURLToPath(new URL('..', import.meta.url));
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === '.git' || e.name === 'results') continue;
      const rel = join(dir, e.name);
      if (e.isDirectory()) { walk(rel); continue; }
      if (!/\.(ts|sh|mjs|md)$/.test(e.name)) continue;
      // The command in a shell string, or the argument array; this test's own pattern is skipped.
      if (readFileSync(join(root, rel), 'utf8').split('\n').some((l) => !l.includes('*-b ') && !l.includes('init -b anywhere') && /git init (\S+ )*-b |'init', \[[^\]]*'-b'/.test(l))) offenders.push(rel);
    }
  };
  walk('.');
  assert.deepEqual(offenders, []);
});

// --- A finished task is checked against today's base before it leaves the fleet (#392) ---

/** A second view of the collecting() mirror, for mergeCheck, which collecting() does not expose. */
async function mirrorOf(dir: string) {
  const store = new Store(join(dir, 'hub.db'));
  const repo = new Repo({ path: join(dir, 'src'), mirror: join(dir, 'repo.git'), branch: 'main' }, store);
  return { store, repo };
}

test('a done whose branch no longer merges into today\'s base is refused with the conflicts, and passes once the agent merged the base in', async () => {
  const { sh, commit, start, collect, tip, dir } = collecting();
  const id = await start();
  const mine = commit('a'); // the agent's work on a
  sh('echo other > a && git add a && git -c user.name=t -c user.email=t@t commit -qm "main moved"', 'src'); // meanwhile the base moved
  await assert.rejects(collect(id, mine), (e: Error) => e instanceof BehindBase && /behind by 1 commit, and these files conflict: a\./.test(e.message)
    && /merge or rebase it onto the base \(hub\/main\)/.test(e.message) && /The task stays yours\./.test(e.message));
  assert.equal(tip(id), '', 'nothing of the refused branch was saved');
  // The agent brings its branch up to date: merge the base in (the hub pushed it as hub/main), take one side, finish again.
  sh('git merge hub/main || true; echo merged > a && git add a && git -c user.name=t -c user.email=t@t commit -qm merged');
  const merged = sh('git rev-parse HEAD');
  assert.equal(await collect(id, merged), merged);
  const { repo, store } = await mirrorOf(dir);
  assert.equal((await repo.mergeCheck(id)).clean, true);
  store.close();
});

test('mergeCheck: how far behind, clean or not, the files in conflict, and the tasks merged since the task started', async () => {
  const { sh, commit, start, collect, code, dir } = collecting();
  const a = await code('first'); // task 1, done and collected
  const b = await code('second'); // task 2, done and collected
  const { repo, store } = await mirrorOf(dir);
  store.setCommit(a.id, a.sha); store.setCommit(b.id, b.sha); // as finish does in the hub
  assert.deepEqual(await repo.mergeCheck(a.id), { behind: 0, clean: true, conflicts: [], since: [] }); // nothing moved
  sh('echo other > other && git add other && git -c user.name=t -c user.email=t@t commit -qm other', 'src');
  assert.deepEqual(await repo.mergeCheck(a.id), { behind: 1, clean: true, conflicts: [], since: [] }); // behind, but clean
  const c = await start(); // task 3 starts now, before task 2 is brought into the base
  sh('git fetch -q ../repo.git task/2 && git -c user.name=t -c user.email=t@t merge -q --no-edit FETCH_HEAD', 'src'); // task 2 is brought into the base
  const afterMerge = await repo.mergeCheck(a.id);
  assert.equal(afterMerge.clean, true);
  assert.deepEqual(afterMerge.since, [{ task: b.id, title: 't' }]); // named as merged since task 1 started
  sh('echo changed > first && git add first && git -c user.name=t -c user.email=t@t commit -qm "touch first"', 'src'); // now task 1 conflicts
  const conflicted = await repo.mergeCheck(a.id);
  assert.equal(conflicted.clean, false);
  assert.deepEqual(conflicted.conflicts, ['first']);
  assert.ok(conflicted.behind >= afterMerge.behind + 1);
  // A done refused for it names what moved: task 2, merged after task 3 started. The refusal is the same on a second try.
  commit('mine');
  sh('echo changed > mine && git add mine && git -c user.name=t -c user.email=t@t commit -qm "touch mine"', 'src');
  const head = sh('git rev-parse HEAD');
  await assert.rejects(collect(c, head), BehindBase);
  assert.match(String(await collect(c, head).catch((e: Error) => e.message)), /behind by \d+ commits?, and these files conflict: mine\. Tasks merged into the base since this task started: #\d+ "t"\./);
  store.close();
});

test('a pull request is refused while the branch does not merge into today\'s base, before anything is pushed', async () => {
  const { sh, commit, start, collect, dir } = collecting();
  const id = await start();
  const mine = commit('a');
  await collect(id, mine); // done while the base was still the task's own
  sh('echo other > a && git add a && git -c user.name=t -c user.email=t@t commit -qm "main moved"', 'src');
  const { store } = await mirrorOf(dir);
  assert.equal(store.claim('w', 'w')?.id, id); // as in the hub: the task has its agent
  store.finish(id, 'done', 'ok', mine, 'done');
  const cfg = parseConfig({ port: 17990, db: join(dir, 'hub.db'), repo: { path: join(dir, 'src'), mirror: join(dir, 'repo.git'), branch: 'main' }, github: { repo: 'owner/name' }, agents: [agent('x')] });
  const repo = new Repo(cfg.repo!, store);
  await assert.rejects(openPr(cfg, store, repo, id), /Task \d+ does not merge into today's base \(1 commit behind; conflicts in a\)\. Ask w to bring hub\/task\/\d+ up to date, then open the pull request again\./);
  store.close();
});


// --- git 2.25 has no merge-tree --write-tree: the old three-argument form, read from its text (#549) ---

test('the old merge-tree output: a clash is the path whose merged text carries a marker; a clean merge has none', () => {
  const rev = (side: string, sha: string, path: string) => `  ${side.padEnd(6)}100644 ${sha} ${path}`;
  const clash = ['changed in both', rev('base', 'a'.repeat(40), 'README'), rev('our', 'b'.repeat(40), 'README'), rev('their', 'c'.repeat(40), 'README'),
    '@@ -1 +1,5 @@', ' hello', '+<<<<<<< .our', '+ours', '+=======', '+theirs', '+>>>>>>> .their',
    'changed in both', rev('base', 'd'.repeat(40), 'src/index.ts'), rev('our', 'e'.repeat(40), 'src/index.ts'), rev('their', 'f'.repeat(40), 'src/index.ts'),
    '@@ -1 +1,3 @@', ' x', '+y', '+z', ' added in remote', rev('their', '9'.repeat(40), 'docs/new.md'), '@@ -0,0 +1 @@', '+new'].join('\n');
  assert.deepEqual(oldMergeTree(clash), { clean: false, conflicts: ['README'] }); // index.ts merged cleanly; new.md only on one side
  assert.deepEqual(oldMergeTree(''), { clean: true, conflicts: [] });
  assert.deepEqual(oldMergeTree(['added in remote', rev('their', '9'.repeat(40), 'docs/new.md')].join('\n')), { clean: true, conflicts: [] });
  // Two clashes in one file are one path; a clash in two files is two.
  const twice = ['changed in both', rev('our', 'b'.repeat(40), 'a.ts'), '+<<<<<<< .our', '+=======', '+>>>>>>> .their', 'changed in both', rev('our', '2'.repeat(40), 'a.ts'), '+<<<<<<< .our', '+=======', '+>>>>>>> .their',
    'changed in both', rev('our', '3'.repeat(40), 'b.ts'), '+<<<<<<< .our'].join('\n');
  assert.deepEqual(oldMergeTree(twice), { clean: false, conflicts: ['a.ts', 'b.ts'] });
});

finishFile();

// --- mergeCheck leftovers of the #392 reviews (#450) ---

test('mergeChecks refreshes the mirror once for many tasks and checks each read-only; mergeCheck is one of them', async (t) => {
  const { sh, code, tip, dir } = collecting();
  const a = await code('one');
  const b = await code('two');
  const c = await code('three');
  sh('echo more > more && git add more && git -c user.name=t -c user.email=t@t commit -qm more', 'src');
  const { repo, store } = await mirrorOf(dir);
  for (const x of [a, b, c]) store.setCommit(x.id, x.sha);
  const refresh = t.mock.method(repo as unknown as { refresh: () => Promise<void> }, 'refresh');
  const all = await repo.mergeChecks([a.id, b.id, c.id, a.id]);
  assert.equal(refresh.mock.callCount(), 1); // one fetch from the user's repository, not one per task
  assert.deepEqual([...all.keys()].sort(), [a.id, b.id, c.id]); // the repeated id is checked once
  assert.deepEqual(all.get(a.id), { behind: 1, clean: true, conflicts: [], since: [] });
  const before = sh(`git --git-dir ${join(dir, 'repo.git')} for-each-ref '--format=%(refname) %(objectname)' refs/heads refs/base`);
  await repo.mergeChecks([a.id, b.id, c.id]);
  assert.equal(sh(`git --git-dir ${join(dir, 'repo.git')} for-each-ref '--format=%(refname) %(objectname)' refs/heads refs/base`), before); // read-only: no ref moved
  await repo.mergeCheck(b.id);
  assert.equal(refresh.mock.callCount(), 3); // a single check still refreshes, as before
  void tip; void store; void sh;
  store.close();
});

test('a missing branch or base is logged, where it used to pass as clean in silence', async (t) => {
  const { code, dir } = collecting();
  await code('one');
  const { repo, store } = await mirrorOf(dir);
  const error = t.mock.method(console, 'error', () => {});
  const said = () => error.mock.calls.map((c) => String(c.arguments[0]));
  const all = await repo.mergeChecks([99]);
  assert.equal(all.get(99)!.clean, true); // nothing to merge: still clean, but now it is said
  assert.ok(said().some((m) => /merge check of task 99: ref refs\/heads\/task\/99 is missing in the mirror/.test(m)), 'the missing branch is logged');
  // A missing base (a mirror that never fetched today's branch) is logged too, by name.
  const main = (repo as unknown as { main: string }).main;
  (repo as unknown as { main: string }).main = 'nope';
  const one = await repo.mergeChecks([1]);
  (repo as unknown as { main: string }).main = main;
  assert.equal(one.get(1)!.clean, true);
  assert.ok(said().some((m) => /merge check of task 1: ref refs\/heads\/nope is missing in the mirror/.test(m)), 'the missing base is logged');
  error.mock.restore();
  store.close();
});

// A merge-tree exit code other than 1 is thrown by hub/mergetree.ts (#549), with its own tests.

test('a refusal says "conflicts with the base" when nothing of others moved, and "behind" otherwise', () => {
  const own = new BehindBase(7, { behind: 0, clean: false, conflicts: ['a', 'b'], since: [] });
  assert.match(own.message, /does not merge into today's base: it conflicts with the base in these files: a, b\./);
  assert.doesNotMatch(own.message, /behind by/);
  const moved = new BehindBase(7, { behind: 0, clean: false, conflicts: ['a'], since: [{ task: 3, title: 'other' }] });
  assert.match(moved.message, /it is behind by 0 commits, and these files conflict: a\. Tasks merged into the base since this task started: #3 "other"\./);
  const behind = new BehindBase(7, { behind: 2, clean: false, conflicts: ['a'], since: [] });
  assert.match(behind.message, /behind by 2 commits, and these files conflict: a\./);
});
