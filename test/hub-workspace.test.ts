// Workspace safety invariants and lifecycle hooks (#557): Symphony SPEC 4.2, 9.1 to 9.5 as agentbox policies.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterRun, beforeRemove, beforeRun, ensureWorkspace, hookFailure, outsideRoot, runHook, workspaceKey, workspacePath, workspaceProblem } from '../hub/workspace.ts';
import { parseConfig } from '../hub/config.ts';
import { agent, after, assert, hub, pause, test, until } from './hub-helpers.ts';

const scratch = () => mkdtempSync(join(tmpdir(), 'workspace-'));
const hooks = (h: object) => parseConfig({ agents: [agent('coder')], hooks: h }).hooks;

test('workspace key: only [A-Za-z0-9._-], other characters become _, and a changed name gets a stable 64-bit suffix', () => {
  assert.equal(workspaceKey('fix/login-2.0_x'), `fix_login-2.0_x-${workspaceKey('fix/login-2.0_x').slice(-16)}`); // the slash became _, then the suffix
  assert.equal(workspaceKey('task.7-a_b'), 'task.7-a_b'); // nothing to change: no suffix
  const key = workspaceKey('feat: add login / sign up');
  assert.match(key, /^feat__add_login___sign_up-[0-9a-f]{16}$/); // 16 hex characters are 64 bits
  assert.equal(key, workspaceKey('feat: add login / sign up')); // stable
  // Two identifiers that clean up the same stay apart.
  const a = workspaceKey('a/b'), b = workspaceKey('a b');
  assert.notEqual(a, b);
  assert.equal(a.replace(/-[0-9a-f]{16}$/, ''), b.replace(/-[0-9a-f]{16}$/, ''));
  assert.match(workspaceKey('../../etc/passwd'), /^\.\._\.\._etc_passwd-[0-9a-f]{16}$/); // no path out of the root
});

test('a workspace path outside the root is refused with the reason; one inside, or the root itself, is fine', () => {
  const dir = scratch();
  after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'root');
  mkdirSync(join(dir, 'root-other'));
  mkdirSync(root);
  assert.equal(outsideRoot(root, join(root, 'w1')), null);
  assert.equal(outsideRoot(root, root), null);
  assert.equal(outsideRoot(root, join(root, 'w1', '..', 'w2')), null); // normalized first
  assert.match(outsideRoot(root, join(dir, 'root-other', 'w'))!, /not inside the workspace root/); // a sibling is not under it
  assert.match(outsideRoot(root, join(root, '..', 'out'))!, /is not inside the workspace root .*root/);
  assert.match(outsideRoot('relative/root', join(root, 'w'))!, /not absolute/);
  // The workspace of an identifier lands under the root, also for one with slashes.
  assert.deepEqual(workspacePath(root, 'a/b'), { path: join(root, workspaceKey('a/b')) });
  // A workspace that is a symlink pointing outside the root is refused.
  const other = join(dir, 'elsewhere');
  mkdirSync(other);
  symlinkSync(other, join(root, 'link'));
  assert.match((workspacePath(root, 'link') as { problem: string }).problem, /resolves outside the root/);
  // Agents: a local cwd outside the root is refused by name; VM agents are not on this file system.
  assert.match(workspaceProblem({ name: 'coder', cwd: other, runner: 'local' }, root)!, /^Agent coder has cwd .* outside the workspace root .* Move it under the root, or change workspace\.root\.$/);
  assert.equal(workspaceProblem({ name: 'coder', cwd: join(root, 'w'), runner: 'local' }, root), null);
  assert.equal(workspaceProblem({ name: 'coder', cwd: '/work', runner: 'msb' }, root), null);
  assert.equal(workspaceProblem({ name: 'coder', cwd: other, runner: 'local' }, undefined), null); // no root configured: no check
});

test('hooks run in the workspace and are ended at their timeout; a hanging before_run is reported by name', async () => {
  const dir = scratch();
  after(() => rmSync(dir, { recursive: true, force: true }));
  const h = hooks({ before_run: 'pwd > where.txt; echo prepared', timeout_ms: 400 });
  assert.equal(h.timeout_ms, 400);
  await beforeRun(dir, h);
  assert.equal(readFileSync(join(dir, 'where.txt'), 'utf8').trim(), dir); // the workspace is the cwd
  // A hanging hook is killed at its timeout, and the failure names it.
  const start = Date.now();
  const hanging = hooks({ before_run: 'sleep 30', timeout_ms: 300 });
  await assert.rejects(beforeRun(dir, hanging), /^Error: workspace hook before_run timed out after 300ms/);
  assert.ok(Date.now() - start < 5000, 'killed at the timeout, not after the sleep');
  // A failing hook is reported with its exit; after_run and before_remove never throw.
  await assert.rejects(beforeRun(dir, hooks({ before_run: 'echo nope >&2; exit 3' })), /^Error: workspace hook before_run failed: exit 3: nope$/);
  assert.match((await afterRun(dir, hooks({ after_run: 'exit 1' })))!, /^after_run failed: exit 1$/);
  assert.equal(await afterRun(dir, hooks({ after_run: 'true' })), null);
  assert.match((await beforeRemove(dir, hooks({ before_remove: 'exit 2' })))!, /^before_remove failed: exit 2$/);
  assert.equal(await beforeRemove(join(dir, 'gone'), hooks({ before_remove: 'exit 2' })), null); // nothing to run in a directory that is not there
  const r = await runHook('after_create', 'echo made', { cwd: dir, timeoutMs: 1000 });
  assert.deepEqual(r, { name: 'after_create', ok: true, timedOut: false, detail: 'made' });
  assert.equal(hookFailure(r), null);
});

test('a workspace is created once and after_create runs once; a failing after_create is fatal', async () => {
  const dir = scratch();
  after(() => rmSync(dir, { recursive: true, force: true }));
  const w = join(dir, 'w');
  const h = hooks({ after_create: 'echo created >> ' + JSON.stringify(join(dir, 'log')) });
  assert.equal(await ensureWorkspace(w, h), true);
  assert.equal(await ensureWorkspace(w, h), false); // exists now: nothing created, no hook
  assert.equal(await ensureWorkspace(w, h), false);
  assert.deepEqual(readFileSync(join(dir, 'log'), 'utf8'), 'created\n');
  await assert.rejects(ensureWorkspace(join(dir, 'bad'), hooks({ after_create: 'exit 9' })), /workspace hook after_create failed: exit 9/);
  assert.ok(existsSync(join(dir, 'bad'))); // left for inspection
});

test('in the hub: before_run runs before every attempt and after_create once; a hanging before_run fails the attempt with its name', async () => {
  const dir = scratch();
  const w = join(dir, 'w');
  const log = join(dir, 'log');
  const { store, scheduler } = await hub({ agents: [agent('coder', { cwd: w })], hooks: {
    after_create: `echo create >> ${log}`, before_run: `echo run >> ${log}`, timeout_ms: 1000 } });
  // CRASH-ONCE: the first attempt dies, the second finishes, so before_run runs twice and after_create once.
  const a = store.createTask({ title: 'x', spec: 'CRASH-ONCE LEAD-OK', role: 'coder', createdBy: 'human' });
  await until(() => store.task(a)!.status === 'done');
  assert.equal(readFileSync(log, 'utf8'), 'create\nrun\nrun\n');
  rmSync(log);
  // A hanging before_run: the attempt fails with the hook's name, before any agent turn, and is not counted as the agent's error loop.
  const { store: s2, scheduler: sch2 } = await hub({ agents: [agent('coder2', { cwd: join(dir, 'w2') })], hooks: { before_run: 'sleep 30', timeout_ms: 300 } });
  const b = s2.createTask({ title: 'y', spec: 'LEAD-OK', role: 'coder2', createdBy: 'human' });
  await until(() => sch2.progress()[0]!.last_error !== null);
  assert.match(sch2.progress()[0]!.last_error!, /^workspace hook before_run timed out after 300ms/);
  assert.ok(s2.turnsLastHour('coder2') >= 1); // the failed attempt was a turn; its retry fails the same way, so more may follow
  assert.equal(existsSync(log), false); // the hanging hook wrote nothing: no after_create, and before_run never got past its sleep
  assert.notEqual(s2.task(b)!.status, 'done');
  void scheduler; void pause;
});
