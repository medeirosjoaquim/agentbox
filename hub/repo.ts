import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { sep } from 'node:path';
import { fileURLToPath } from 'node:url';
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

/** How a task's branch stands against today's base (#392). */
export type MergeCheck = { behind: number; clean: boolean; conflicts: string[]; since: { task: number; title: string }[] };

/** A `done` refused because the task branch no longer merges into today's base: the agent hears what moved and must rebase. */
export class BehindBase extends Error {
  readonly check: MergeCheck;
  constructor(taskId: number, check: MergeCheck) {
    const moved = check.since.length ? ` Tasks merged into the base since this task started: ${check.since.map((t) => `#${t.task} "${t.title}"`).join(', ')}.` : '';
    // Behind by 0 with nothing of others merged: the commits counted are the agent's own, so "behind" would mislead.
    const how = check.behind === 0 && !check.since.length ? 'it conflicts with the base in these files'
      : `it is behind by ${check.behind} commit${check.behind === 1 ? '' : 's'}, and these files conflict`;
    super(`Task ${taskId} does not merge into today's base: ${how}: ${check.conflicts.join(', ')}.${moved}\n`
      + `Bring your branch up to date in your work directory: merge or rebase it onto the base (hub/main), resolve the conflicts, `
      + `run your check again, then call finish_task again with the new hash. The task stays yours.`);
    this.check = check;
  }
}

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
/**
 * Why `cfg.path` cannot be mirrored, or null when it can: it must be a directory that is a git checkout with the
 * configured branch. Checked before any VM is made, at `npm start` and at `up`, so a wrong path fails at once (#338).
 */
export async function repoProblem(cfg: NonNullable<HubConfig['repo']>): Promise<string | null> {
  const path = resolve(cfg.path);
  if (!existsSync(path)) return `repo.path does not exist: ${path}`;
  if (!(await stat(path)).isDirectory()) return `repo.path is not a directory: ${path}`;
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  const git = async (...args: string[]) => run('git', ['-C', path, ...args], { timeout: 30_000, env })
    .then(() => null, (e: { stderr?: string; message: string }) => (e.stderr ?? e.message).trim().split('\n')[0] || 'git failed');
  if (await git('rev-parse', '--git-dir')) return `repo.path is not a git checkout: ${path}`;
  const branch = cfg.branch ?? 'main';
  if ((await git('rev-parse', '-q', '--verify', `refs/heads/${branch}`)) !== null) {
    const branches = (await run('git', ['-C', path, 'branch', '--format=%(refname:short)'], { timeout: 30_000, env }).catch(() => ({ stdout: '' }))).stdout.trim().split('\n').filter(Boolean).join(', ') || 'none';
    return `repo.path has no branch "${branch}": ${path} (branches: ${branches})`;
  }
  return null;
}

/** The directories the hub must never run an agent's git in: its own code, its working directory, the source repository, the mirror. */
const HUB_DIRS: string[] = [fileURLToPath(new URL('../', import.meta.url)), process.cwd()];

/**
 * Why a local agent must not have `cwd` as its working directory (#347): inside the hub's own checkout, its working
 * directory, the source repository or the mirror, the hub would push refs into that repository and check the mirror
 * out over it. With the stand-in or a real VM the cwd is the VM's, so only `runner: "local"` is checked.
 */
export function cwdProblem(a: { name: string; cwd?: string; runner?: string }, repo?: { path: string; mirror: string }): string | null {
  if (a.runner === 'msb' || !a.cwd) return null;
  const cwd = resolve(a.cwd);
  const forbidden: [string, string][] = [
    ...[...HUB_DIRS, ...(repo ? [repo.path, repo.mirror] : [])].map((d) => [resolve(d), d] as [string, string]),
  ];
  for (const [dir, shown] of forbidden) {
    if (cwd === dir || cwd.startsWith(dir + sep)) return `Agent ${a.name} has cwd ${cwd}, inside ${shown}: the hub would check its mirror out there. Give the agent a "cwd" of its own.`;
  }
  return null;
}

export class Repo {
  private dir: string;
  private source: string;
  private main: string;
  private store: Store;
  private queue: Promise<unknown> = Promise.resolve();
  /** A fetch from the source that fails: told to the human once, tried again after a pause; the mirror serves what it has. */
  private down: { retryAt: number; error: string } | null = null;
  private static readonly RETRY_MS = 5 * 60_000;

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
    if (this.down && Date.now() < this.down.retryAt) return; // the source is still unreachable: work from the mirror until the next try
    if (!existsSync(this.dir)) await run('git', ['init', '-q', '--bare', this.dir]);
    try {
      await this.git('fetch', '-q', '--no-tags', this.source, `+refs/heads/${this.main}:refs/heads/${this.main}`);
      this.down = null;
    } catch (e) {
      // The exact git error, to the human, once per outage; then a pause, not a retry on every turn (#338).
      const error = String((e as { stderr?: string }).stderr ?? (e as Error).message).trim().split('\n').filter(Boolean).at(-1) ?? 'fetch failed';
      const first = this.down === null;
      this.down = { retryAt: Date.now() + Repo.RETRY_MS, error };
      if (first) {
        const stale = await this.git('rev-parse', '-q', '--verify', `refs/heads/${this.main}`).then(() => true, () => false);
        this.store.send({ from: 'hub', to: 'human', taskId: null, body: `The mirror could not fetch from ${this.source}: ${error}. `
          + (stale ? `The agents work from the mirror as it was; the hub tries again in ${Repo.RETRY_MS / 60_000} minutes.` : 'There is nothing in the mirror yet, so turns that need the repository fail until it is back.') });
      }
    }
  }

  /** Show the orchestrator the current main branch, with every task branch as hub/task/<id>. */
  view(a: AgentConfig) {
    return this.serial(async () => {
      this.guard(a);
      await this.refresh();
      await this.send(a);
      await inAgent(a, `git checkout -q -f --detach refs/remotes/hub/${this.main}`);
    });
  }

  /** Refuses, before any git runs, to work in the hub's own directories (#347). */
  private guard(a: AgentConfig) {
    const problem = cwdProblem(a, { path: this.source, mirror: this.dir });
    if (problem) throw new Error(problem);
  }

  private async send(a: AgentConfig) {
    await inAgent(a, 'git rev-parse --git-dir >/dev/null 2>&1 || git init -q');
    await this.git('push', '-q', '--force', this.url(a), 'refs/heads/*:refs/remotes/hub/*');
  }

  /** Send every branch to the agent and check out a fresh branch for the task. */
  prepare(a: AgentConfig, task: Task) {
    return this.serial(async () => {
      this.guard(a);
      await this.refresh();
      const deps = this.store.dependencies(task.id);
      const base = deps.length === 1 ? branch(deps[0]!.id) : this.main;
      await this.send(a);
      // Leftovers from an unfinished task are stashed, not deleted. -f lets the checkout replace files baked into the image.
      await inAgent(a, `if git rev-parse -q --verify HEAD >/dev/null; then git stash push -q -u -m "before ${branch(task.id)}"; fi
        git checkout -q -f --no-track -B ${branch(task.id)} refs/remotes/hub/${base}`);
      await this.git('update-ref', `refs/base/${task.id}`, `refs/heads/${base}`);
      this.store.clearUncommittedRefused(task.id); // a retry starts over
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
      // Before a done leaves the fleet: does the branch still merge into today's base? (merge-tree in the mirror, seconds, no VM.)
      if (status === 'done' && sha) {
        await this.refresh(); // today's base, not the one the task started from
        const check = await this.mergeCheckInto(taskId, `refs/heads/${this.main}`, sha); // the commit just collected, before its branch is saved
        if (!check.clean) {
          // The agent needs today's base to merge it in: the hub pushes the mirror's branches to it, as at the task's start.
          await this.send(a).catch(() => { /* the agent hears the reason either way */ });
          throw new BehindBase(taskId, check);
        }

      }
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
          if (!this.store.uncommittedRefused(taskId)) {
            this.store.markUncommittedRefused(taskId);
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

  /**
   * Whether the task's branch merges cleanly into today's base, how far behind it is, and which tasks were merged
   * since it started (#392). Read-only: `git merge-tree` writes objects but no refs. Callers hold the serial queue.
   */
  mergeCheck(taskId: number): Promise<MergeCheck> {
    return this.mergeChecks([taskId]).then((all) => all.get(taskId) ?? { behind: 0, clean: true, conflicts: [], since: [] });
  }

  /**
   * The same for several tasks at once, for a status: one refresh of the mirror (a fetch from your repository), then
   * one read-only check per task, so fifty tasks cost one fetch and fifty `merge-tree`, not fifty fetches on the
   * serial queue. A task whose check fails is left out; it is not reported as clean.
   */
  mergeChecks(taskIds: number[]): Promise<Map<number, MergeCheck>> {
    return this.serial(async () => {
      await this.refresh();
      const out = new Map<number, MergeCheck>();
      for (const taskId of new Set(taskIds)) {
        try { out.set(taskId, await this.mergeCheckInto(taskId, `refs/heads/${this.main}`, `refs/heads/${branch(taskId)}`)); }
        catch (e) { console.error(`[hub] merge check of task ${taskId} failed: ${(e as Error).message}`); }
      }
      return out;
    });
  }

  private async mergeCheckInto(taskId: number, base: string, task: string): Promise<MergeCheck> {
    const exists = async (ref: string) => {
      const sha = await this.git('rev-parse', '-q', '--verify', `${ref}^{commit}`).then(() => true, () => false);
      if (!sha) console.error(`[hub] merge check of task ${taskId}: ref ${ref} is missing in the mirror; nothing to merge, so it counts as clean`);
      return sha;
    };
    if (!(await exists(task)) || !(await exists(base))) return { behind: 0, clean: true, conflicts: [], since: [] };
    const behind = Number(await this.git('rev-list', '--count', `${task}..${base}`).catch(() => '0'));
    const since: { task: number; title: string }[] = [];
    const start = `refs/base/${taskId}`;
    if (await exists(start)) {
      const merged = (await this.git('rev-list', `${start}..${base}`).catch(() => '')).split('\n').filter(Boolean);
      for (const sha of merged) for (const t of this.store.tasks()) if (t.commit_sha === sha) since.push({ task: t.id, title: t.title });
    }
    // Output on a conflict: the tree, then the conflicted paths one per line, then an empty line, then messages in git's locale.
    // git 2.25 does not know --write-tree; fall back to the temp-index three-arg form.
    let out: { code: number; stdout: string; stderr: string };
    try {
      const res = await run('git', ['--git-dir', this.dir, 'merge-tree', '--write-tree', '--name-only', base, task], { timeout: 60_000, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } })
      out = { code: 0, stdout: res.stdout, stderr: '' };
    } catch (e) {
      const err = e as { code?: number; stdout?: string; stderr?: string };
      if (err.code === 129) {
        // git 2.25: merge-tree <base-tree> <branch1> <branch2> — no --write-tree, no --name-only
        const res = await run('git', ['--git-dir', this.dir, 'merge-tree', base, task], { timeout: 60_000, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } })
          .then(({ stdout }) => ({ code: 0, stdout, stderr: '' }), (e2: { code?: number; stdout?: string; stderr?: string }) => ({ code: e2.code ?? 1, stdout: e2.stdout ?? '', stderr: String(e2.stderr ?? '') }));
        out = res;
      } else {
        out = { code: err.code ?? 1, stdout: err.stdout ?? '', stderr: String(err.stderr ?? '') };
      }
    }
    if (out.code !== 0 && out.code !== 1) {
      // Only 1 means a conflict. Anything else is git failing (a bad object, a corrupt mirror): never read as one.
      throw new Error(`git merge-tree exited with ${out.code}: ${(out.stderr || out.stdout).split('\n')[0]!.slice(0, 200) || 'no output'}`);
    }
    if (out.code === 0) return { behind, clean: true, conflicts: [], since };
    const conflicts: string[] = [];
    for (const l of out.stdout.split('\n').slice(1).map((s) => s.trim())) { if (l === '') break; conflicts.push(l); }
    return { behind, clean: false, conflicts: [...new Set(conflicts)], since };
  }

  private contains(sha: string, part: string) {
    return this.git('merge-base', '--is-ancestor', part, sha).then(() => true, () => false);
  }

  /**
   * A one-line summary of what a task changed, read from the mirror (#481): files, insertions and deletions of
   * `refs/heads/task/<id>` against `refs/base/<id>`, the commit the task started from. Null when either ref is
   * missing or the comparison fails, so the caller shows no summary rather than a wrong one.
   */
  async diffSummary(taskId: number): Promise<string | null> {
    try {
      const stat = await this.git('diff', '--shortstat', '--no-renames', `refs/base/${taskId}...refs/heads/${branch(taskId)}`);
      const files = /^(\d+) file/.exec(stat)?.[1];
      if (files === undefined) return null;
      const added = /^(\d+) insertion/.exec(stat)?.[1];
      const deleted = /^(\d+) deletion/.exec(stat)?.[1];
      const n = files === '1' ? '1 file' : `${files} files`;
      return [n, ...(added ? [`+${added}`] : []), ...(deleted ? [`-${deleted}`] : [])].join(' ');
    } catch {
      return null; // no branch or no base in the mirror: no summary, never a wrong one
    }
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
