// Restart recovery (#559; Symphony SPEC 14.3): after the hub starts again, every open task is resumed in its
// workspace, re-offered, or queued, each with its reason; nothing is lost silently.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Scheduler } from '../hub/scheduler.ts';
import { Repo } from '../hub/repo.ts';
import { Store } from '../hub/store.ts';
import { assert, test, finishFile, agent, clock, parseConfig, hub, until, advance, toHuman, gitProject } from './hub-helpers.ts';

const recoveries = (store: Store) => store.allEvents().filter((e) => e.kind === 'recovery');

test('after a restart every open task is accounted for: one with its agent still configured is resumed, one whose agent is gone is re-offered at once, and the human hears the count once', async () => {
  const c = clock();
  const coder = agent('coder', { role: 'coder' }), gone = agent('coder-2', { role: 'coder' });
  const { store, cfg, tokens, scheduler } = await hub({ agents: [coder, gone] }, c.now);
  // Two tasks in flight, each under its own agent, when the hub goes down.
  const b = store.createTask({ title: 'b', spec: 'HANG', role: 'coder', assignee: 'coder-2', createdBy: 'human' });
  const d = store.createTask({ title: 'd', spec: 'HANG', role: 'coder', assignee: 'coder', createdBy: 'human' });
  await until(() => store.task(b)!.status === 'running' && store.task(d)!.status === 'running');
  await scheduler.stop(); // as a crash leaves it: no turn is live, both tasks are still open
  assert.equal(store.task(b)!.status, 'running');
  assert.equal(store.task(d)!.status, 'running');
  // The hub starts again without coder-2.
  const without = parseConfig({ ...cfg, agents: [coder] });
  const again = new Scheduler(without, store, tokens, undefined, c.now);
  again.start();
  try {
    await until(() => recoveries(store).length === 2);
    // The task of the agent that is gone is back on the board at once, not after a stall timeout, and not for its old owner.
    assert.equal(store.task(b)!.status, 'ready');
    assert.equal(store.task(b)!.owner, null);
    assert.equal(store.task(b)!.reoffered_from, 'coder-2');
    assert.equal(recoveries(store).find((e) => e.task_id === b)!.summary, `re-offered: task ${b} "b": its agent coder-2 is gone; back on the board at task/${b}, nothing committed`);
    // The other is resumed where it stands: same owner, still running, and its agent goes on with it.
    assert.equal(store.task(d)!.status, 'running');
    assert.equal(store.task(d)!.owner, 'coder');
    assert.match(recoveries(store).find((e) => e.task_id === d)!.summary, /^resumed: task \d+ "d": coder resumes it in its workspace; its workspace is read at its next turn$/);
    // One summary to the human and the lead, with the count and each reason; nothing more as time passes.
    const said = toHuman(store).filter(([, body]) => body.startsWith('Hub started: 1 task resumed'));
    assert.equal(said.length, 1);
    assert.equal(said[0]![1], `Hub started: 1 task resumed in their workspaces, 1 re-offered (agent gone), 0 queued on the board.\n  task ${b} "b": its agent coder-2 is gone; back on the board at task/${b}, nothing committed\n  task ${d} "d": coder resumes it in its workspace; its workspace is read at its next turn`);
    await advance(c, 5 * 60_000);
    assert.equal(recoveries(store).length, 2);
    assert.equal(toHuman(store).filter(([, body]) => body.startsWith('Hub started:')).length, 1);
  } finally { await again.stop(); }
});

test('a workspace with work not yet collected is read at start: its commits are on the task branch before the first turn', async () => {
  const c = clock();
  const { dir, repo, files } = gitProject();
  const coder = agent('coder', { role: 'coder', cwd: join(dir, 'w1') });
  const { store, cfg, tokens, scheduler } = await hub({ coordination: { routing: 'push' }, repo, agents: [coder] }, c.now);
  // The agent commits, then hangs; the hub goes down with the commit in the workspace and not on the branch.
  const a = store.createTask({ title: 'late', spec: 'GITPART HANG', role: 'coder', createdBy: 'human' });
  await until(() => existsSync(join(dir, 'w1', 'login.txt')));
  await scheduler.stop();
  assert.equal(store.task(a)!.status, 'running');
  assert.throws(() => files(a)); // no task branch yet: nothing collected
  const again = new Scheduler(cfg, store, tokens, new Repo(cfg.repo!, store), c.now);
  again.start();
  try {
    await until(() => recoveries(store).length === 1);
    assert.equal(recoveries(store)[0]!.summary, `resumed: task ${a} "late": coder resumes it in its workspace; branch task/${a} brought up to date from its workspace`);
    assert.deepEqual(files(a), ['README', 'login.txt']); // what the workspace held is on the branch now
    assert.equal(store.task(a)!.status, 'running'); // and the task is still open for its agent
  } finally { await again.stop(); }
});

finishFile();
