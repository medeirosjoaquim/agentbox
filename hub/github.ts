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

/** Push a finished task's branch and open a PR for it. Safe to run again: the attempt is recorded first, and a retry returns the PR that may already exist. */
export async function openPr(cfg: HubConfig, store: Store, repo: Repo, taskId: number, opts: { allowWorkflows?: boolean; lead?: boolean } = {}): Promise<string> {
  const task = store.task(taskId);
  if (!task) throw new Error(`No task ${taskId}`);
  if (task.status !== 'done') throw new Error(`Task ${taskId} is ${task.status}, not done`);
  // The task's pattern says who brings it in (#279): with merge: lead, only the lead's tool opens it.
  if (task.coordination?.merge === 'lead' && !opts.lead) throw new Error(`Task ${taskId} says merge: lead: the lead opens its pull request, not the human.`);
  const deps = store.dependencies(taskId);
  // A review has no commit of its own. Name the PR after the work it approved.
  const subject = !task.commit_sha && deps.length === 1 ? deps[0]! : task;

  const { url, branch } = await repo.publish(taskId, subject.id, !!opts.allowWorkflows); // pushes nothing new, but checks the branch again
  const target = cfg.github.repo ?? repoFromUrl(url);
  const prior = store.prAttempt(taskId);
  if (prior && prior !== branch) throw new Error(`Task ${taskId} already asked for a PR from ${prior}, not ${branch}.`);
  const existing = await gh(['pr', 'list', '--repo', target, '--head', branch, '--state', 'all', '--json', 'url', '--jq', '.[0].url // ""']);
  if (existing) return existing; // a retry of a call whose reply was lost, or a PR opened by hand

  const body = ['Written by AI agents through agentbox. Review before merging.', section(subject), ...(subject === task ? [] : [section(task)])].join('\n\n');
  store.recordPrAttempt(taskId, branch); // before gh: if the reply is lost, the retry above finds this PR
  return gh(['pr', 'create', '--repo', target, '--head', branch, '--base', cfg.repo!.branch,
    `--title=${subject.title.replace(/\s+/g, ' ')}`, '--body-file', '-', ...(cfg.github.draft ? ['--draft'] : [])], body);
}
