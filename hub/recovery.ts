// Restart recovery (#559; Symphony SPEC 14.3 and 14.4): what becomes of every open task when the hub starts again.
// agentbox keeps its board, so a task is not lost with the scheduler's memory: each open task is read back from the
// store and reconciled with what its workspace holds and who is configured, and each gets one `recovery` event
// naming its outcome: resumed in its workspace, re-offered, or queued. Terminal workspaces need no cleanup: a
// workspace is an agent's, reused across tasks, and a finished task's work is its branch, kept for its pull request.
import type { AgentConfig, HubConfig } from './config.ts';
import { notify } from './notify.ts';
import type { Repo } from './repo.ts';
import { branch } from './repo.ts';
import type { Store, Task } from './store.ts';

export type Recovery = { id: number; outcome: 'resumed' | 're-offered' | 'queued'; reason: string; task?: Task; agent?: AgentConfig };
export type RecoverySummary = { resumed: number; reoffered: number; queued: number; tasks: Recovery[] };

/** What the workspace of `t` holds beyond what was collected: brought to the task branch, without ending the task. */
async function collectWorkspace(repo: Repo | undefined, a: AgentConfig, t: Task): Promise<string> {
  if (!repo || a.runner !== 'local') return 'its workspace is read at its next turn';
  try {
    await repo.collect(a, t.id, null, 'failed'); // collects what is new and keeps the task as it is
    return `branch ${branch(t.id)} brought up to date from its workspace`;
  } catch (e) {
    return `its workspace could not be read now (${(e as Error).message}); it is read at its next turn`;
  }
}

/**
 * Called once at start, before the first tick. Every open task is accounted for: one with an agent still configured
 * is resumed where its workspace stands; one whose agent is gone is re-offered at once (the board hands it on, as a
 * takeover does); one nobody owns is queued for the board. One summary goes to the human and the lead when anything
 * was open.
 */
export async function reconcileAtStart(cfg: HubConfig, store: Store, repo: Repo | undefined, now = Date.now()): Promise<RecoverySummary> {
  const resumed: Recovery[] = [], out: Recovery[] = [];
  const name = (t: Task) => `task ${t.id} "${t.title}"`;
  // First, synchronously: the tasks nobody can go on with go back to the board before the first tick.
  for (const t of store.tasks().filter((x) => x.status === 'running' || x.status === 'waiting' || x.status === 'ready')) {
    if (!t.owner) { out.push({ id: t.id, outcome: 'queued', reason: `${name(t)} is on the board, unowned` }); continue; }
    const a = cfg.agents.find((x) => x.name === t.owner);
    if (!a) {
      // What it committed was collected as it went; a workspace without its agent is not read.
      store.reoffer(t.id, `${t.owner} is gone from the config at start`, now);
      out.push({ id: t.id, outcome: 're-offered', reason: `${name(t)}: its agent ${t.owner} is gone; back on the board at ${branch(t.id)}, ${t.commit_sha ? `commit ${t.commit_sha}` : 'nothing committed'}` });
      continue;
    }
    const waits = t.status === 'waiting' ? `, still waiting for ${t.waiting_on}` : '';
    resumed.push({ id: t.id, outcome: 'resumed', task: t, agent: a, reason: `${name(t)}: ${t.owner} resumes it in its workspace${waits}` });
  }
  // Then, from every workspace that can be read: what it holds beyond what was collected.
  await Promise.all(resumed.map(async (r) => {
    const stood = await collectWorkspace(repo, r.agent!, r.task!);
    out.push({ id: r.id, outcome: 'resumed', reason: `${r.reason}; ${stood}` });
  }));
  for (const r of out) store.event('recovery', store.task(r.id)!.owner, `${r.outcome}: ${r.reason}`, r.id);
  const summary = { resumed: resumed.length, reoffered: out.filter((r) => r.outcome === 're-offered').length, queued: out.filter((r) => r.outcome === 'queued').length, tasks: out };
  if (out.length) {
    notify(cfg, store, `Hub started: ${summary.resumed} task${summary.resumed === 1 ? '' : 's'} resumed in their workspaces, ${summary.reoffered} re-offered (agent gone), ${summary.queued} queued on the board.\n`
      + out.map((r) => `  ${r.reason}`).join('\n'), null, { alsoHuman: true });
  }
  return summary;
}
