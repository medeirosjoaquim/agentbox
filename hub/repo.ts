import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { execPrefix, inAgent } from './agents.ts';
import type { AgentConfig, HubConfig } from './config.ts';
import type { Store, Task } from './store.ts';

const run = promisify(execFile);
const branch = (taskId: number) => `task/${taskId}`;

/** How many uncommitted paths a refusal or a warning lists; the rest are counted. */
const LISTED = 20;

/** The first lines of `git status`, none longer than a prompt needs, so an agent cannot flood one with them. */
const listed = (lines: string[]) => {
  const shown = lines.slice(0, LISTED).map((l) => (l.length > 200 ? `${l.slice(0, 199)}…` : l));
  return shown.join('\n') + (lines.length > LISTED ? `\n... and ${lines.length - LISTED} more` : '');
};

/** A `done` result refused because the agent's working tree has changes it did not commit. */
export class UncommittedChanges extends Error {
  constructor(taskId: number, changes: string) {
    super(`Your working tree has uncommitted changes, which would not be collected:\n${changes}\n`
      + `Commit them and call finish_task again with the hash, or stash them: git stash push -u -m "task ${taskId}". `
      + 'To finish without them, call finish_task as "done" again. The task then ends without them, '
      + 'and the hub warns the human and the orchestrator.');
  }
}

/**
 * A bare repo on the host that relays commits between agents.
 * Git talks to each VM through its exec channel (git's ext:: transport),
 * so agents need no git credentials and no network access to the repo.
 */
export class Repo {
  private dir: string;
  private source: string;
  private main: string;
  private store: Store;
  private queue: Promise<unknown> = Promise.resolve();
  /** Tasks whose `done` was refused for uncommitted changes in this run. Their next `done` goes through, with a warning. */
  private uncommittedRefused = new Set<number>();

  constructor(cfg: NonNullable<HubConfig['repo']>, store: Store) {
    this.dir = resolve(cfg.mirror);
    this.source = resolve(cfg.path);
    this.main = cfg.branch;
    this.store = store;
  }

  private async git(...args: string[]) {
    const { stdout } = await run('git', ['--git-dir', this.dir, '-c', 'protocol.ext.allow=always', '-c', 'fetch.fsckObjects=true', '-c', 'push.negotiate=false', ...args],
      { timeout: 120_000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    return stdout.trim();
  }

  /** One git operation at a time, so parallel agents never race on refs. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => {});
    return next;
  }

  private url(a: AgentConfig) {
    const argv = [...execPrefix(a), 'git', '%s', a.cwd];
    return `ext::${argv.map((s) => s.replaceAll(' ', '% ')).join(' ')}`;
  }

  private async refresh() {
    if (!existsSync(this.dir)) await run('git', ['init', '-q', '--bare', this.dir]);
    await this.git('fetch', '-q', '--no-tags', this.source, `+refs/heads/${this.main}:refs/heads/${this.main}`);
  }

  /** Show the orchestrator the current main branch, with every task branch as hub/task/<id>. */
  view(a: AgentConfig) {
    return this.serial(async () => {
      await this.refresh();
      await this.send(a);
      await inAgent(a, `git checkout -q -f --detach refs/remotes/hub/${this.main}`);
    });
  }

  private async send(a: AgentConfig) {
    await inAgent(a, 'git rev-parse --git-dir >/dev/null 2>&1 || git init -q');
    await this.git('push', '-q', '--force', this.url(a), 'refs/heads/*:refs/remotes/hub/*');
  }

  /** Send every branch to the agent and check out a fresh branch for the task. */
  prepare(a: AgentConfig, task: Task) {
    return this.serial(async () => {
      await this.refresh();
      const deps = this.store.dependencies(task.id);
      const base = deps.length === 1 ? branch(deps[0]!.id) : this.main;
      await this.send(a);
      // Leftovers from an unfinished task are stashed, not deleted. -f lets the checkout replace files baked into the image.
      await inAgent(a, `if git rev-parse -q --verify HEAD >/dev/null; then git stash push -q -u -m "before ${branch(task.id)}"; fi
        git checkout -q -f --no-track -B ${branch(task.id)} refs/remotes/hub/${base}`);
      await this.git('update-ref', `refs/base/${task.id}`, `refs/heads/${base}`);
      this.uncommittedRefused.delete(task.id); // a retry starts over
    });
  }

  /** `git status` in the agent's work directory: one line per uncommitted change, none when it is clean. */
  private async uncommitted(a: AgentConfig) {
    // --branch puts the branch first: inAgent trims its output, which would cut the status off the first change.
    return (await inAgent(a, 'git status --porcelain --branch')).split('\n').slice(1);
  }

  /**
   * Bring a finished task's commit to the host as branch task/<id>. An agent may leave the hash out, so without
   * one we take its HEAD when that holds new work: forgetting it must not lose anything.
 * A `done` result is refused if it cannot be collected, lacks the work of one of several dependencies, or leaves
 * uncommitted changes in the agent's working tree. That last refusal comes once per attempt: a `done` that comes
 * back with changes still uncommitted goes through, and `onUncommitted` gets them, to report.
 * A failed task keeps what can be collected, and never an unchecked hash. With nothing new to collect, its branch
 * stays as it is: a retried task keeps what its earlier run left.
   */
  collect(a: AgentConfig, taskId: number, commit: string | null, status: 'done' | 'failed', onUncommitted?: (changes: string) => void) {
    return this.serial(async () => {
      const seen = `refs/agents/${a.name}`;
      const save = (sha: string) => this.git('update-ref', `refs/heads/${branch(taskId)}`, sha);
      const base = await this.git('rev-parse', `refs/base/${taskId}`);
      // With nothing new, a failed task's existing branch is kept rather than reset to its start.
      const keep = status === 'failed' && await this.git('rev-parse', '-q', '--verify', `refs/heads/${branch(taskId)}`).then(() => true, () => false);
      let sha: string | null = null;
      try {
        await this.git('fetch', '-q', '--no-tags', this.url(a), `+HEAD:${seen}`);
      } catch (e) {
        if (status === 'done') throw e;
        if (!keep) await save(base);
        return null;
      }
      const deps = this.store.dependencies(taskId);
      if (commit) {
        try {
          sha = await this.git('rev-parse', '-q', '--verify', `${commit}^{commit}`);
          await this.git('merge-base', '--is-ancestor', sha, seen);
        } catch {
          if (status === 'done') throw new Error(`Commit ${commit} is not on your current branch.`);
          sha = null;
        }
      }
      sha ??= await this.newWork(a, taskId, await this.git('rev-parse', seen), deps);
      // Nothing new, e.g. a review: later tasks still build on the code it looked at.
      const result = sha ?? base;
      // One dependency is where the task started, so a fix may rewrite it. Several have to be merged by the agent.
      if (status === 'done' && deps.length > 1) {
        const missing: number[] = [];
        for (const d of deps) if (!await this.contains(result, `refs/heads/${branch(d.id)}`)) missing.push(d.id);
        if (missing.length) {
          throw new Error(`Your result lacks the work of ${missing.length > 1 ? 'tasks' : 'task'} ${missing.join(', ')}. Run ${missing.map((id) => `git merge hub/${branch(id)}`).join(', then ')}, `
            + 'commit, and finish again. If it must not be included, say why in your summary and use `git merge -s ours`, or finish as "failed".');
        }
      }
      // Checked last: the result itself is fine, only the agent's working tree is not.
      if (status === 'done') {
        const changes = await this.uncommitted(a);
        if (changes.length) {
          if (!this.uncommittedRefused.has(taskId)) {
            this.uncommittedRefused.add(taskId);
            throw new UncommittedChanges(taskId, listed(changes));
          }
          onUncommitted?.(listed(changes));
        }
      }
      if (!sha && keep) return null;
      await save(result);
      return sha;
    });
  }

  private contains(sha: string, part: string) {
    return this.git('merge-base', '--is-ancestor', part, sha).then(() => true, () => false);
  }

  /**
   * `head` if the task made it, otherwise null. New means it has commits that no mirror branch or task start has,
   * which keeps amended and rebased work and ignores an agent that only checked out older or others' commits.
   * Commits removed on purpose are new too, as long as the task's own branch was moved back to them.
   * The task's own branch does not count otherwise: a retry may reuse what its earlier run left there.
   */
  private async newWork(a: AgentConfig, taskId: number, head: string, deps: Task[]) {
    const fresh = await this.git('rev-list', '-n1', head, '--not', '--glob=refs/base/*', `--exclude=${branch(taskId)}`, '--branches');
    if (fresh) return head;
    if (await this.movedBack(a, taskId, head)) return head;
    // Merging several dependencies can be a mere fast-forward to one of them that already holds the rest.
    if (deps.length < 2) return null;
    let tip = false;
    for (const d of deps) {
      if (!await this.contains(head, `refs/heads/${branch(d.id)}`)) return null;
      tip ||= head === await this.git('rev-parse', `refs/heads/${branch(d.id)}`);
    }
    return tip ? head : null;
  }

  /**
   * Whether the agent left the task's branch at `head`, behind where the task started: work that only removes commits,
   * as with `git reset`. A detached look at the same commit leaves the branch where it was.
   */
  private async movedBack(a: AgentConfig, taskId: number, head: string) {
    const base = await this.git('rev-parse', `refs/base/${taskId}`);
    if (head === base || !await this.contains(base, head)) return false; // not behind where the task started
    const tip = await inAgent(a, `git rev-parse -q --verify refs/heads/${branch(taskId)}`).catch(() => null);
    return tip === head;
  }

  /** Push task/<id> to the project's origin as agentbox/task-<subjectId>. Never forces, never touches other branches. */
  publish(taskId: number, subjectId: number, allowWorkflows: boolean) {
    return this.serial(async () => {
      const url = (await run('git', ['-C', this.source, 'remote', 'get-url', 'origin'])).stdout.trim();
      const sha = await this.git('rev-parse', '--verify', '-q', `refs/heads/${branch(taskId)}`);
      const upstream = 'refs/upstream/main';
      await this.git('fetch', '-q', '--no-tags', url, `+refs/heads/${this.main}:${upstream}`);

      const start = await this.git('merge-base', `refs/heads/${this.main}`, sha);
      const unpushed = Number(await this.git('rev-list', '--count', start, `^${upstream}`));
      if (unpushed) throw new Error(`Your local ${this.main} has ${unpushed} commit(s) that are not on GitHub. Push them first, or the PR would publish them.`);
      if (await this.git('rev-list', '--count', sha, `^${upstream}`) === '0') throw new Error(`Task ${taskId} has no changes to publish.`);

      // Pushing a changed workflow can run it with the repo's CI secrets, before anyone has reviewed it.
      const ci = await this.git('diff', '--name-only', '--no-renames', `${upstream}...${sha}`, '--', '.github/');
      if (ci && !allowWorkflows) throw new Error(`This changes ${ci.split('\n').join(', ')}. Review it, then run: pr ${taskId} --allow-workflows`);

      const target = `agentbox/task-${subjectId}`;
      await this.git('push', '-q', url, `${sha}:refs/heads/${target}`);
      return { url, branch: target };
    });
  }
}
