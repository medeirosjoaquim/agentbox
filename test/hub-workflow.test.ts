// WORKFLOW.md (#555): the workflow policy, versioned in the repository and reloaded between ticks.
import { mkdtempSync, writeFileSync, utimesSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { defaultCoordination, loadWorkflow, parseWorkflow, renderTemplate, WorkflowWatcher, workflowPath } from '../hub/workflow.ts';
import { agent, assert, finishFile, hub, test, until } from './hub-helpers.ts';

finishFile();

const file = (text: string) => { const p = join(mkdtempSync(join(tmpdir(), 'wf-')), 'WORKFLOW.md'); writeFileSync(p, text); return p; };
/** Rewrites the file with a later mtime and another size, as an edit would. */
const edit = (p: string, text: string, step: number) => { writeFileSync(p, text); const at = new Date(Date.now() + step * 1000); utimesSync(p, at, at); };

test('a workflow file is front matter and a prompt body; no front matter is a body with the default policy', () => {
  const w = parseWorkflow('---\npattern: pair\nreviewer: reviewer\nkit: review\nconcurrency:\n  global: 4\n  lanes:\n    2: 1\nretry_backoff_seconds: 30\nstall_minutes: 10\ntracker_scope: repo\nhooks:\n  before_task: echo hi\nunknown_key: ignored # forward compatibility\n---\n\nDo {{title}} with care.\n', 's');
  assert.equal(w.policy.pattern, 'pair');
  assert.equal(w.policy.reviewer, 'reviewer');
  assert.equal(w.policy.kit, 'review');
  assert.deepEqual(w.policy.concurrency, { global: 4, lanes: { 2: 1 } });
  assert.equal(w.policy.retry_backoff_seconds, 30);
  assert.equal(w.policy.stall_minutes, 10);
  assert.equal(w.policy.tracker_scope, 'repo');
  assert.deepEqual(w.policy.hooks, { before_task: 'echo hi' });
  assert.equal(w.template, 'Do {{title}} with care.');
  assert.equal(w.stamp, 's');
  const plain = parseWorkflow('# Just a prompt\n', 's');
  assert.equal(plain.policy.pattern, 'solo'); // the default, as before the file existed
  assert.equal(plain.policy.stall_minutes, undefined); // so the config's value applies
  assert.equal(plain.template, '# Just a prompt');
  assert.equal(renderTemplate(plain.policy.pattern === 'solo' ? 'Task {{title}} ({{role}}, attempt {{attempt}})' : '', { title: 'A', role: 'coder', spec: 's' }), 'Task A (coder, attempt 0)');
});

test('a bad file is refused with a named error and never half read', () => {
  assert.throws(() => parseWorkflow('---\npattern: pair\n', 's'), (e: { kind: string; message: string }) => e.kind === 'workflow_parse_error' && /not closed/.test(e.message));
  assert.throws(() => parseWorkflow('---\n- a list\n---\nbody', 's'), (e: { kind: string; message: string }) => e.kind === 'workflow_front_matter_not_a_map');
  assert.throws(() => parseWorkflow('---\npattern: pair\n---\nx', 's'), (e: { kind: string; message: string }) => e.kind === 'workflow_validation_error' && /pair needs a reviewer/.test(e.message));
  assert.throws(() => parseWorkflow('---\npattern: gated\n---\nx', 's'), (e: { kind: string; message: string }) => e.kind === 'workflow_validation_error' && /pattern/.test(e.message));
  assert.throws(() => parseWorkflow('---\nstall_minutes: soon\n---\nx', 's'), (e: { kind: string; message: string }) => e.kind === 'workflow_validation_error' && /stall_minutes/.test(e.message));
  assert.throws(() => parseWorkflow('---\n---\nHi {{nope}}', 's'), (e: { kind: string; message: string }) => e.kind === 'workflow_validation_error' && /unknown variable \{\{nope\}\}/.test(e.message));
  assert.throws(() => parseWorkflow('---\nconcurrency: [1, 2]\n---\nx', 's'), (e: { kind: string }) => e.kind === 'workflow_parse_error');
  assert.throws(() => parseWorkflow('---\npattern: pair\nbody without a closing line', 's'), (e: { kind: string }) => e.kind === 'workflow_parse_error');
  assert.throws(() => loadWorkflow(join(tmpdir(), 'no-such-WORKFLOW.md')), (e: { kind: string; message: string }) => e.kind === 'missing_workflow_file');
});

test('the coordination a task without its own block gets from the policy', () => {
  const p = parseWorkflow('---\npattern: pair\nreviewer: reviewer\n---\n', 's').policy;
  assert.deepEqual(defaultCoordination(p, null), { pattern: 'pair', reviewer: 'reviewer' });
  const s = parseWorkflow('---\npattern: swarm\nconcurrency:\n  global: 3\n  lanes:\n    2: 1\n---\n', 's').policy;
  assert.deepEqual(defaultCoordination(s, 2), { pattern: 'swarm', max_concurrency: 1, lane: 2 });
  assert.deepEqual(defaultCoordination(s, null), { pattern: 'swarm', max_concurrency: 3 });
  const solo = parseWorkflow('---\npattern: solo\nconcurrency:\n  lanes:\n    1: 2\n---\n', 's').policy;
  assert.deepEqual(defaultCoordination(solo, 1), { pattern: 'swarm', max_concurrency: 2, lane: 1 }); // a lane rule is enforced, the rest stays solo
  assert.equal(defaultCoordination(solo, 3), null); // no rule for that lane: as before
  assert.equal(defaultCoordination(parseWorkflow('nothing', 's').policy, 1), null);
});

test('the watcher reloads a changed file, keeps the last good one on a bad edit and says why once, and clears when fixed', () => {
  const p = file('---\npattern: solo\n---\nFirst template.\n');
  const said: string[] = [];
  const w = new WorkflowWatcher(p, (m) => said.push(m));
  assert.equal(w.check(), 'loaded');
  assert.equal(w.current().template, 'First template.');
  assert.equal(w.check(), 'unchanged');
  edit(p, '---\npattern: pair\nreviewer: reviewer\n---\nSecond template, {{title}}.\n', 10);
  assert.equal(w.check(), 'loaded'); // a new mtime and size: read again, without a restart
  assert.equal(w.current().policy.pattern, 'pair');
  assert.equal(w.current().template, 'Second template, {{title}}.');
  edit(p, '---\npattern: pair\n---\nBroken: no reviewer.\n', 20);
  assert.equal(w.check(), 'kept');
  assert.equal(w.current().policy.pattern, 'pair'); // the last good one, whole
  assert.equal(w.current().template, 'Second template, {{title}}.');
  assert.equal(w.error()!.kind, 'workflow_validation_error');
  assert.match(w.error()!.message, /pair needs a reviewer/);
  assert.equal(w.check(), 'kept');
  assert.equal(w.check(), 'kept');
  assert.deepEqual(said.filter((m) => m.startsWith('WORKFLOW.md was refused')).length, 1); // the same bad file is not reported again every tick
  edit(p, '---\npattern: gated\n---\nAnother mistake.\n', 30);
  assert.equal(w.check(), 'kept');
  assert.deepEqual(said.filter((m) => m.startsWith('WORKFLOW.md was refused')).length, 2); // once per bad version
  edit(p, '---\npattern: swarm\nconcurrency:\n  global: 2\n---\nFixed.\n', 40);
  assert.equal(w.check(), 'loaded');
  assert.equal(w.error(), null);
  assert.equal(w.current().policy.pattern, 'swarm');
  assert.equal(said.at(-1)!.startsWith('WORKFLOW.md is good again'), true);
  // A file that disappears is a kept bad edit too, said once.
  rmSync(p);
  assert.equal(w.check(), 'kept');
  assert.equal(w.error()!.kind, 'missing_workflow_file');
  assert.equal(w.current().policy.pattern, 'swarm');
});

test('a missing file is the default policy; the path is the config, else WORKFLOW.md at the repository root', () => {
  const w = new WorkflowWatcher(join(tmpdir(), 'absent.md'));
  assert.equal(w.check(), 'default');
  assert.equal(w.current().policy.pattern, 'solo');
  assert.equal(w.current().template, '');
  assert.equal(w.check(), 'default'); // not an incident, so not a message every tick
  assert.equal(workflowPath({}), join(process.cwd(), 'WORKFLOW.md'));
  assert.equal(workflowPath({ repo: { path: '/p/proj' } }), '/p/proj/WORKFLOW.md');
  assert.equal(workflowPath({ workflow: 'w.md', repo: { path: '/p/proj' } }), join(process.cwd(), 'w.md'));
});

test('editing WORKFLOW.md changes the hub between ticks: the pattern of a new task, the prompt template and the stall timeout', async () => {
  const p = file('---\npattern: pair\nreviewer: reviewer\nstall_minutes: 0.1\n---\nWork on {{title}} with care.\n');
  const { store, scheduler } = await hub({ workflow: p, stallMs: 60 * 60_000 });
  const a = store.createTask({ title: 'first', spec: 'LEAD-OK', role: 'coder', createdBy: 'human' });
  await until(() => store.task(a)!.status === 'done' || store.task(a)!.coordination !== null);
  assert.equal(store.task(a)!.coordination!.pattern, 'pair'); // enforced by the hub, as if the spec said it
  const prompt = (id: number) => (scheduler as unknown as { taskPrompt(t: unknown, w: unknown): string }).taskPrompt(store.task(id)!, (scheduler as unknown as { workers: { cfg: { name: string } }[] }).workers.find((x) => x.cfg.name === 'coder'));
  assert.match(prompt(a), /Work on first with care\./); // the template, rendered into the new task's spec
  // One tick later the file says swarm and a longer stall: the next task is made under that, no restart.
  edit(p, '---\npattern: swarm\nconcurrency:\n  global: 2\nstall_minutes: 60\n---\n', 10);
  await until(() => (scheduler as unknown as { workflow: { current(): { policy: { pattern: string } } } }).workflow.current().policy.pattern === 'swarm');
  const b = store.createTask({ title: 'second', spec: 'LEAD-OK', role: 'coder', createdBy: 'human' });
  assert.equal(store.task(b)!.coordination!.pattern, 'swarm');
  assert.equal(store.task(b)!.coordination!.max_concurrency, 2);
  assert.doesNotMatch(prompt(b), /with care/); // the template went with the edit
  assert.equal((scheduler as unknown as { stallMs(): number }).stallMs(), 3_600_000); // the policy's stall timeout, not the config's
});

test('a malformed edit leaves the old policy active and tells the human why; the task in flight is not touched', async () => {
  const p = file('---\npattern: pair\nreviewer: reviewer\n---\n');
  const { store, scheduler } = await hub({ workflow: p, maxTurnsPerHour: 0 });
  await until(() => (scheduler as unknown as { workflow: { error(): unknown } }).workflow.error() === null && (scheduler as unknown as { workflow: { current(): { policy: { pattern: string } } } }).workflow.current().policy.pattern === 'pair');
  edit(p, '---\npattern: pair\n---\nBroken.\n', 10);
  await until(() => store.recentMessages().some((m) => m.recipient === 'human' && m.body.startsWith('WORKFLOW.md was refused (workflow_validation_error)')));
  const t = store.createTask({ title: 'x', spec: 'LEAD-OK', role: 'coder', createdBy: 'human' });
  assert.equal(store.task(t)!.coordination!.pattern, 'pair'); // still the last good policy
  const said = store.recentMessages().filter((m) => m.body.startsWith('WORKFLOW.md was refused')).length;
  await new Promise((r) => setTimeout(r, 150)); // several ticks
  assert.equal(store.recentMessages().filter((m) => m.body.startsWith('WORKFLOW.md was refused')).length, said); // once
});

/** The CLI in a folder of its own, with `workflow` pointing at a file there; returns the run function and the file. */
function cliFor(text: string) {
  const dir = mkdtempSync(join(tmpdir(), 'wf-cli-'));
  const p = join(dir, 'WORKFLOW.md');
  const config = join(dir, 'hub.config.json');
  writeFileSync(config, JSON.stringify({ db: join(dir, 'hub.db'), workflow: p, agents: [agent('coder')] }));
  const cli = (...args: string[]) => spawnSync(process.execPath, [fileURLToPath(new URL('../hub/cli.ts', import.meta.url)), ...args], { encoding: 'utf8', env: { ...process.env, HUB_CONFIG: config }, cwd: dir });
  return { write: (t: string) => writeFileSync(p, t), cli };
}

test('the CLI shows what applies and why a bad edit was refused', () => {
  const { write, cli } = cliFor('');
  write('---\npattern: swarm\nconcurrency:\n  global: 3\nretry_backoff_seconds: 30\nhooks:\n  after_task: npm test\n---\nTemplate {{title}}.\n');
  const out = cli('workflow');
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /'swarm'/);
  assert.match(out.stdout, /"global":3/);
  assert.match(out.stdout, /Template \{\{title\}\}\./);
  write('---\npattern: gated\n---\nx');
  const bad = cli('workflow');
  assert.notEqual(bad.status, 0);
  assert.match(bad.stdout, /REFUSED \(workflow_validation_error\)/);
  assert.match(bad.stdout, /last good policy stays active/);
});
