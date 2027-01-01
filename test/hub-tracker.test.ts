// The tracker contract (#554, epic #553): issues become tasks through an adapter with host-held credentials, and a
// worker writes to its issue through hub tools, never with a token of its own.
import { execSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { GitHubTracker, JsonTracker, syncTracker, trackerError, trackerTick, TRACKER_SECRET_ENV, withoutTrackerSecrets, type Issue } from '../hub/tracker.ts';
import { parseConfig } from '../hub/config.ts';
import { Store } from '../hub/store.ts';
import { agent, assert, test, finishFile, hub, gitProject, until, launchSpec, client } from './hub-helpers.ts';

/** A JSON tracker file with three issues: one ready, one not dispatchable, one blocked by the ready one. */
function trackerFile(dir: string, issues: object[] = [
  { id: 7, title: 'Fix the login form', state: 'open', labels: ['agentbox', 'bug'], created_at: '2026-01-01T10:00:00Z' },
  { id: 8, title: 'Not ours', state: 'open', labels: ['elsewhere'], assignee: 'someone' },
  { id: 9, title: 'After the login', state: 'open', labels: ['agentbox', 'bug'], blocked_by: [7] },
]) {
  const file = join(dir, 'issues.json');
  writeFileSync(file, JSON.stringify(issues, null, 2));
  return file;
}

test('the JSON adapter normalizes records, computes dispatchable, and keeps empty requests away from the file', async () => {
  const dir = gitProject().dir;
  const tracker = new JsonTracker({ type: 'json', file: trackerFile(dir), active: ['open'], labels: ['agentbox'], roleLabels: { bug: 'coder' } });
  assert.deepEqual(await tracker.issues([]), []);
  assert.deepEqual(await tracker.byIds([]), []);
  const issues = await tracker.issues(['open']);
  assert.deepEqual(issues.map((i) => [i.identifier, i.dispatchable, i.blocked_by, i.priority, i.created_at !== null]), [
    ['#7', true, [], null, true], ['#8', false, [], null, false], ['#9', true, ['7'], null, false]]); // created_at: parsed or null
  assert.equal(issues[0]!.labels.join(), 'agentbox,bug');
  assert.deepEqual((await tracker.byIds(['#7'])).map((i) => i.id), ['7']);
  await tracker.comment('#7', 'on it'); await tracker.addLabel('#7', 'In Progress'); await tracker.setState('#7', 'done');
  const saved = JSON.parse(readFileSync(join(dir, 'issues.json'), 'utf8')) as { id: number; comments: unknown[]; labels: string[]; state: string }[];
  const seven = saved.find((i) => i.id === 7)!;
  assert.equal(seven.comments!.length, 1); assert.deepEqual(seven.labels.sort(), ['agentbox', 'bug', 'in progress']); assert.equal(seven.state, 'done');
  await tracker.removeLabel('#7', 'in progress');
  assert.deepEqual((JSON.parse(readFileSync(join(dir, 'issues.json'), 'utf8')) as { id: number; labels: string[] }[]).find((i) => i.id === 7)!.labels, ['agentbox', 'bug']); // rewritten without it
  assert.deepEqual(await tracker.byIds(['#404']), []); // no longer visible: omitted, not invented
});

test('GitHub adapter: the query is scoped and paged, dispatchable follows the scope rules, and malformed records are dropped', async () => {
  const tracker = new GitHubTracker({ type: 'github', repo: 'o/r', active: ['open'], labels: ['agentbox'], roleLabels: { bug: 'coder' }, assignees: ['bot'] });
  const calls: string[][] = [];
  (tracker as unknown as { gh: (a: string[]) => Promise<unknown> }).gh = async (args: string[]) => {
    calls.push(args);
    if (args[1]!.startsWith('search/issues')) {
      assert.match(decodeURIComponent(args[1]!), /repo:o\/r is:issue state:open label:"agentbox"/);
      return [
        { number: 1, title: 'ready', state: 'open', labels: [{ name: 'Agentbox' }, { name: 'Bug' }] },
        { number: 2, title: 'a pull request', state: 'open', labels: [{ name: 'agentbox' }, { name: 'bug' }], pull_request: { url: 'x' } },
        { number: 3, title: 'assigned out', state: 'open', labels: [{ name: 'agentbox' }, { name: 'bug' }], assignees: [{ login: 'someone' }] },
        { number: 4, title: 'assigned to our bot', state: 'open', labels: [{ name: 'agentbox' }, { name: 'bug' }], assignees: [{ login: 'bot' }] },
        { number: 5, title: 'no role label', state: 'open', labels: [{ name: 'agentbox' }] },
        { title: 'no number: malformed', state: 'open' },
      ];
    }
    return { number: 1, title: 'ready', state: 'open', labels: [{ name: 'agentbox' }, { name: 'bug' }] };
  };
  assert.deepEqual(await tracker.issues([]), []);
  const issues = await tracker.issues(['open']);
  assert.deepEqual(issues.map((i) => [i.id, i.dispatchable]), [['1', true], ['2', false], ['3', false], ['4', true], ['5', false]]);
  assert.equal(calls.length, 1); // one page: fewer than 100 records
  assert.deepEqual((await tracker.byIds(['1']))[0]!.identifier, '#1');
  assert.ok(calls.at(-1)!.includes('repos/o/r/issues/1'));
});

test('sync: dispatchable issues become tasks, not-dispatchable ones never do, and a blocked issue waits for its blocker as a dependency', () => {
  const dir = gitProject().dir;
  const cfg = parseConfig({ agents: [agent('coder')], tracker: { type: 'json', file: trackerFile(dir), labels: ['agentbox'], roleLabels: { bug: 'coder' } } });
  const store = new Store(join(dir, 'hub.db'));
  const tracker = new JsonTracker(cfg.tracker as Extract<typeof cfg.tracker, { type: 'json' }>);
  const made = syncTracker([
    { id: '7', identifier: '#7', title: 'Fix the login form', state: 'open', labels: ['agentbox', 'bug'], priority: 2, created_at: null, updated_at: null, blocked_by: [], dispatchable: true, native_ref: null },
    { id: '8', identifier: '#8', title: 'Not ours', state: 'open', labels: ['elsewhere'], priority: null, created_at: null, updated_at: null, blocked_by: [], dispatchable: false, native_ref: null },
    { id: '9', identifier: '#9', title: 'After the login', state: 'open', labels: ['agentbox', 'bug'], priority: null, created_at: null, updated_at: null, blocked_by: ['#7'], dispatchable: true, native_ref: null },
  ], store, cfg);
  assert.deepEqual(made.sort(), [1, 2]);
  assert.deepEqual(store.tasks().map((t) => [t.title, t.label, t.created_by, t.role]), [['Fix the login form', '#7', 'tracker', 'coder'], ['After the login', '#9', 'tracker', 'coder']]);
  assert.deepEqual(store.dependencies(2).map((d) => d.id), [1]);
  assert.equal(store.task(1)!.priority, 2);
  assert.match(store.task(1)!.spec, /Tracker issue #7: Fix the login form/);
  // Only the unblocked task is claimable; the blocked one waits until its blocker is done.
  assert.equal(store.claim('coder', 'coder')!.id, 1);
  assert.equal(store.claim('coder', 'coder'), undefined);
  store.finish(1, 'done', 'fixed', null, 'done');
  assert.equal(store.claim('coder', 'coder')!.id, 2);
  assert.deepEqual(syncTracker([{ id: '7', identifier: '#7', title: 'Fix the login form', state: 'open', labels: [], priority: null, created_at: null, updated_at: null, blocked_by: [], dispatchable: true, native_ref: null }], store, cfg), []); // already on the board
  // A blocker that is not on the board yet defers its issue to a later pass, and a tracker error is typed.
  const fresh = new Store(join(dir, 'other.db'));
  assert.deepEqual(syncTracker([{ id: '9', identifier: '#9', title: 'after', state: 'open', labels: ['bug'], priority: null, created_at: null, updated_at: null, blocked_by: ['#404'], dispatchable: true, native_ref: null }], fresh, cfg), []);
  assert.equal((trackerError('tracker_rate_limited', 'slow down', true) as Error & { category: string }).category, 'tracker_rate_limited');
});

test("a task's worker comments on its issue and opens a PR through the hub tools, with no tracker token in its VM", async () => {
  const project = gitProject();
  execSync('git init -q && git config user.name t && git config user.email t@t', { cwd: join(project.dir, 'w1') });
  // The project's origin, where the task branch is published for a pull request.
  execSync(`git init -q --bare origin.git && git -C src remote add origin ${join(project.dir, 'origin.git')} && git -C src push -q origin main`, { cwd: project.dir });
  // The fake agent commits, finishes, comments on issue #7 and opens its PR through the hub; #9 only comments.
  const file = trackerFile(project.dir, [
    { id: 7, title: 'Fix the login form', state: 'open', labels: ['agentbox', 'bug'] },
    { id: 8, title: 'Not ours', state: 'open', labels: ['elsewhere'], assignee: 'someone' },
    { id: 9, title: 'After the login', state: 'open', labels: ['agentbox', 'bug'], blocked_by: [7] },
  ]);
  // A credential on the host: it must never reach the agent's process or its command line.
  const saved = { GH_TOKEN: process.env.GH_TOKEN, GITHUB_TOKEN: process.env.GITHUB_TOKEN };
  process.env.GH_TOKEN = 'ghp_host_secret';
  try {
    const { cfg, store, tokens } = await hub({ agents: [agent('coder', { cwd: join(project.dir, 'w1') })], repo: project.repo, github: { open: false },
      tracker: { type: 'json', file, labels: ['agentbox'], roleLabels: { bug: 'coder' } } });
    await until(() => store.tasks().length === 2 && store.task(1)!.status === 'done'); // #7 now, #9 as a task blocked by #7; #8 never
    assert.equal(store.tasks().some((t) => t.label === '#8'), false);
    await until(() => store.prAttempt(1) !== null); // the PR was asked for through the hub (opened off: the branch is published and the gh command printed)
    assert.ok(project.files(1).includes('login.txt'));
    const saved = JSON.parse(readFileSync(file, 'utf8')) as { id: number; comments?: { author: string; body: string }[] }[];
    assert.deepEqual(saved.find((i) => i.id === 7)!.comments!.map((c) => [c.author, c.body]), [['agentbox', 'on it']]);
    // What the agent saw: no tracker token in its environment.
    const seen = store.noteTitles().find((n) => n.title === 'tracker token');
    assert.ok(seen, 'the agent reported its environment');
    assert.equal(store.note(seen.id)!.body, 'GH_TOKEN=none GITHUB_TOKEN=none');
    // Nor in its launch spec: the hub strips the credential names from a child's environment, local runner included.
    const spec = launchSpec({ ...cfg.agents[0]!, runner: 'local' }, cfg.port, 'x');
    assert.ok(!JSON.stringify(spec).includes('ghp_host_secret'));
    assert.deepEqual(withoutTrackerSecrets({ GH_TOKEN: 'x', PATH: '/bin', GITHUB_TOKEN: undefined as unknown as string }), { PATH: '/bin' });
    assert.ok(TRACKER_SECRET_ENV.includes('GH_TOKEN'));
    // #9 was blocked by #7 only: with #7 done, the coder took it.
    assert.equal(store.task(2)!.label, '#9');
    await until(() => ['running', 'done', 'failed'].includes(store.task(2)!.status), undefined, () => `task 2 is ${store.task(2)!.status}`);
    // Writing to an issue that is not the caller's task is refused by the hub, before the tracker is asked.
    const coder = await client(cfg.port, tokens.of('coder'));
    const text = (issue: string) => coder.callTool({ name: 'tracker_comment', arguments: { issue, body: 'hi' } }).then((r) => (r.content as { text: string }[])[0]!.text, (e: Error) => e.message);
    assert.match(await text('#8'), /No task for issue #8/);
    assert.match(await text('#99'), /No task for issue #99/);
    await coder.close();
    assert.equal((JSON.parse(readFileSync(file, 'utf8')) as { id: number; comments?: unknown[] }[]).find((i) => i.id === 8)!.comments, undefined);
    void cfg;
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k!]; else process.env[k!] = v!; }
  }
});

finishFile();
