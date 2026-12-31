import { spawn } from 'node:child_process';
import type { HubConfig } from './config.ts';
import type { Repo } from './repo.ts';
import type { Store, Task } from './store.ts';

/** Runs the user's own `gh`, so their existing login is used. No token passes through the hub. */
function gh(args: string[], stdin = ''): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn('gh', args, { env: { ...process.env, GH_PROMPT_DISABLED: '1' }, timeout: 60_000 });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.stdin.on('error', () => {});
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(`gh: ${err.trim() || `exit ${code}`}`))));
    p.stdin.end(stdin);
  });
}

/** [HOST/]OWNER/REPO from a git remote URL. */
export function repoFromUrl(url: string): string {
  const m = /^(?:https?:\/\/(?:[^@/]+@)?|ssh:\/\/(?:[^@/]+@)?|[^@/:]+@)([^/:]+)(?::\d+)?[/:]([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(url);
  if (!m) throw new Error(`Cannot tell the GitHub repo from "${url}". Set github.repo in the config.`);
  return m[1] === 'github.com' ? m[2]! : `${m[1]}/${m[2]}`;
}

/** Agent text goes in a code block: no @mentions, no "Fixes #1", no hidden markup. */
export function quote(text: string) {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}text\n${text}\n${fence}`;
}

const section = (t: Task) => `**Task ${t.id}** (${t.role}, ${t.owner}): ${quote(t.title)}\n\n${quote(t.summary ?? '')}`;

/** Push a finished task's branch and open a PR for it. Safe to run again: the attempt is recorded first, and a retry returns the PR that may already exist.
 * `base` and `title` override the project's branch and the task's title. With `open` false (or github.open off in the config)
 * the branch is pushed and the exact gh command is printed instead; without a GitHub remote, the push command is printed too (#340). */
export async function openPr(cfg: HubConfig, store: Store, repo: Repo, taskId: number, opts: { allowWorkflows?: boolean; lead?: boolean; base?: string; title?: string; open?: boolean } = {}): Promise<string> {
  const task = store.task(taskId);
  if (!task) throw new Error(`No task ${taskId}`);
  if (task.status !== 'done') throw new Error(`Task ${taskId} is ${task.status}, not done`);
  // The task's pattern says who brings it in (#279): with merge: lead, only the lead's tool opens it.
  if (task.coordination?.merge === 'lead' && !opts.lead) throw new Error(`Task ${taskId} says merge: lead: the lead opens its pull request, not the human.`);
  // Today's base first: a branch that no longer merges cleanly is not pushed for a pull request (#392).
  if (task.commit_sha) {
    const check = await repo.mergeCheck(taskId);
    if (!check.clean) throw new Error(`Task ${taskId} does not merge into today's base (${check.behind} commit${check.behind === 1 ? '' : 's'} behind; conflicts in ${check.conflicts.join(', ')}). `
      + `Ask ${task.owner ?? 'its agent'} to bring hub/task/${taskId} up to date, then open the pull request again.`);
  }
  const deps = store.dependencies(taskId);
  // A review has no commit of its own. Name the PR after the work it approved.
  const subject = !task.commit_sha && deps.length === 1 ? deps[0]! : task;

  const { url, branch } = await repo.publish(taskId, subject.id, !!opts.allowWorkflows); // pushes nothing new, but checks the branch again
  const base = opts.base ?? cfg.repo!.branch;
  const title = (opts.title ?? subject.title).replace(/\s+/g, ' ');
  const prior = store.prAttempt(taskId);
  if (prior && prior !== branch) throw new Error(`Task ${taskId} already asked for a PR from ${prior}, not ${branch}.`);
  const target = cfg.github.repo ?? (() => { try { return repoFromUrl(url); } catch { return null; } })();
  if (!target) {
    // Not a GitHub remote: the branch is on the project's origin; the PR is opened wherever the code lives.
    if (!prior) store.recordPrAttempt(taskId, branch);
    return [`Branch ${branch} pushed to ${url}. That remote is not on GitHub, so no pull request was opened from here.`,
      'To open one, push the branch where the PR will live and open it:',
      `  git push <your-remote> ${branch}:${branch}`,
      `  gh pr create --repo OWNER/REPO --head ${branch} --base ${base} --title="${title}"`].join('\n');
  }
  const existing = await gh(['pr', 'list', '--repo', target, '--head', branch, '--state', 'all', '--json', 'url', '--jq', '.[0].url // ""']);
  if (existing) { store.setPrUrl(taskId, existing); return existing; } // a retry of a call whose reply was lost, or a PR opened by hand

  const body = ['Written by AI agents through agentbox. Review before merging.', section(subject), ...(subject === task ? [] : [section(task)])].join('\n\n');
  if (!prior) store.recordPrAttempt(taskId, branch); // before gh: if the reply is lost, the retry above finds this PR
  const command = ['gh pr create', '--repo', target, '--head', branch, '--base', base, `--title="${title}"`, ...(cfg.github.draft ? ['--draft'] : [])].join(' ');
  if (opts.open === false || cfg.github.open === false) {
    return [`Branch ${branch} pushed to ${url}. Opening the pull request is off, so run this on the host with your gh login:`, `  ${command}`,
      `  (body: the task's summary; or run pr ${taskId} with github.open on, which fills it in)`].join('\n');
  }
  const opened = await gh(['pr', 'create', '--repo', target, '--head', branch, '--base', base, `--title=${title}`, '--body-file', '-', ...(cfg.github.draft ? ['--draft'] : [])], body);
  store.setPrUrl(taskId, opened);
  return opened;
}
