// The first real run (#45): opt-in with AGENTBOX_REAL_RUN=1, skipped otherwise. See test/real-run.ts.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { DEFAULT_SPEC, loginFor, makeDir, realPlan, REAL_RUN, skipped, writeReport } from './real-run.ts';

test('real run: the plan is tight, ends in a reviewed PR, and writes only to a clone', () => {
  const dir = mkdtempSync(join(tmpdir(), 'real-plan-'));
  after(() => rmSync(dir, { recursive: true, force: true }));
  // A local repository stands in for the real one: the plan only clones it.
  const origin = join(dir, 'origin');
  execFileSync('git', ['init', '-q', origin]);
  execFileSync('git', ['-C', origin, 'symbolic-ref', 'HEAD', 'refs/heads/main']); // git 2.25 has no init -b
  execFileSync('git', ['-C', origin, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init']);
  execFileSync('git', ['-C', origin, 'remote', 'add', 'origin', 'https://github.com/example/project.git']);
  const plan = realPlan({ repo: origin, harness: 'kimi', spec: DEFAULT_SPEC, minutes: 30, dir });
  assert.equal(plan.cfg.repo!.path, join(dir, 'repo'));
  assert.notEqual(plan.cfg.repo!.path, origin);
  assert.deepEqual(plan.cfg.agents.map((a) => [a.name, a.role, a.kind, a.runner]), [['coder', 'coder', 'kimi', 'msb'], ['reviewer', 'reviewer', 'kimi', 'msb']]);
  assert.deepEqual(Object.keys(plan.cfg.agents[0]!.secrets), ['KIMI_MODEL_API_KEY']);
  assert.equal(plan.cfg.agents[0]!.secrets.KIMI_MODEL_API_KEY!.store, 'kimi'); // a reference, never a value
  assert.equal(plan.cfg.agents[0]!.env.KIMI_MODEL_NAME, 'kimi-k3');
  assert.equal(plan.cfg.github.autoPrAfter, 'reviewer');
  assert.equal(plan.cfg.github.repo, 'https://github.com/example/project.git');
  assert.equal(plan.cfg.github.draft, true);
  assert.equal(plan.cfg.maxAttempts, 1);
  assert.deepEqual(plan.cfg.limits, { minutes: 30 });
  assert.equal(plan.timeoutMs, 30 * 60_000);
  assert.equal(JSON.stringify(plan.cfg).includes('sk-'), false);
  // An explicit login must be of the harness kind; the harness must be one with a login.
  assert.equal(loginFor('claude', 'anthropic').store, 'anthropic');
  assert.throws(() => loginFor('codex', 'kimi'), /No login "kimi" for harness "codex"/);
  assert.throws(() => realPlan({ repo: origin, harness: 'custom', spec: DEFAULT_SPEC, minutes: 30, dir }), /is not one of/);
});

test('real run: skipped by default, and the skip says what it needs', () => {
  assert.notEqual(process.env[REAL_RUN.optIn], '1');
  const text = skipped();
  assert.match(text, /^Skipped/);
  assert.match(text, new RegExp(`${REAL_RUN.optIn}=1`));
  for (const v of Object.values(REAL_RUN.env)) assert.ok(text.includes(v), v);
  assert.match(text, /real-run-results\.json/);
  // The report refuses anything credential-shaped.
  assert.throws(() => writeReport(mkdtempSync(join(tmpdir(), 'real-report-')), ['key sk-abcdefghijklmnop leaked']), /may carry a credential/);
  assert.equal(writeReport.name, 'writeReport');
});

test('real run: a real agent on a real repository ends in a reviewed pull request', { skip: process.env[REAL_RUN.optIn] === '1' ? false : skipped() }, async () => {
  const repo = process.env[REAL_RUN.env.repo];
  assert.ok(repo, `Set ${REAL_RUN.env.repo} to a repository to clone.`);
  const dir = makeDir();
  const lines: string[] = [];
  const say = (s: string) => { lines.push(s); console.log(s); };
  after(() => { try { writeReport(dir, lines); } catch (e) { console.error((e as Error).message); } });
  const plan = realPlan({
    repo, dir,
    harness: process.env[REAL_RUN.env.harness] ?? 'claude',
    login: process.env[REAL_RUN.env.login] || undefined,
    spec: process.env[REAL_RUN.env.spec] ?? DEFAULT_SPEC,
    minutes: Number(process.env[REAL_RUN.env.minutes] ?? 30),
  });
  const { cfg } = plan;
  say(`harness ${cfg.agents[0]!.kind}, repository ${cfg.github.repo}, spec: ${cfg.agents[0]!.role}`);
  const { Bots, startBotServer } = await import('../hub/bots.ts');
  const { Fleet } = await import('../hub/fleet.ts');
  const { Repo } = await import('../hub/repo.ts');
  const { Scheduler } = await import('../hub/scheduler.ts');
  const { startServer } = await import('../hub/server.ts');
  const { Store } = await import('../hub/store.ts');
  const { Tokens } = await import('../hub/tokens.ts');
  const { ensureVm } = await import('../hub/agents.ts');

  const store = new Store(cfg.db);
  const repoMirror = new Repo(cfg.repo!, store);
  const tokens = new Tokens(cfg.agents.map((a) => a.name));
  const bots = new Bots();
  const scheduler = new Scheduler(cfg, store, tokens, repoMirror);
  const fleet = new Fleet(cfg, store, tokens, scheduler);
  const http = await startServer({ cfg, store, tokens, scheduler, fleet, repo: repoMirror, bots });
  const botHttp = await startBotServer({ cfg, store, bots });
  after(async () => {
    await scheduler.stop();
    http.closeAllConnections(); http.close(); botHttp.closeAllConnections(); botHttp.close();
    // The VMs of this run go; the clone and the database stay for the report.
    for (const a of cfg.agents) { try { await (await import('../hub/agents.ts')).removeVm(a.name); } catch { /* already gone */ } }
  });
  for (const a of cfg.agents) await ensureVm(a, cfg, store, scheduler.abort.signal);
  scheduler.start();

  // One goal, two steps: the coder changes the clone, the reviewer decides, and a done review opens the PR.
  const coder = store.createTask({ title: 'One line in README.md', spec: plan.spec, role: 'coder', createdBy: 'human' });
  const reviewer = store.createTask({
    title: 'Review the README change', role: 'reviewer', createdBy: 'human', dependsOn: [coder],
    spec: `Review task ${coder}: exactly one line appended to README.md and nothing else. If so, finish as done. Otherwise finish as failed and say what is wrong.`,
  });
  const end = Date.now() + plan.timeoutMs;
  let url: string | undefined;
  while (Date.now() < end) {
    url = store.recentMessages(200).find((m) => m.recipient === 'human' && m.body.startsWith('PR ready: '))?.body.slice('PR ready: '.length);
    const failed = [coder, reviewer].map((id) => store.task(id)!).find((t) => t.status === 'failed');
    if (url || failed) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  for (const id of [coder, reviewer]) { const t = store.task(id)!; say(`task ${id} ${t.role}: ${t.status}, commit ${t.commit_sha ?? 'none'}: ${t.summary ?? ''}`); }
  assert.ok(url, `No PR was opened. See ${join(dir, 'real-run-results.json')} and the messages above.`);
  say(`PR ${url}`);
  // A real PR, from an agentbox branch, that exists on GitHub now.
  const head = execFileSync('git', ['-C', plan.work, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' }).trim();
  const pr = JSON.parse(execFileSync('gh', ['pr', 'view', url, '--json', 'state,headRefName,isDraft,url'], { encoding: 'utf8' })) as { state: string; headRefName: string; isDraft: boolean; url: string };
  say(`head ${pr.headRefName}, draft ${pr.isDraft}, state ${pr.state}`);
  assert.match(pr.headRefName, /^agentbox\//);
  assert.equal(pr.url, url);
  assert.equal(store.task(reviewer)!.status, 'done');
  assert.equal(head.length > 0, true);
});
