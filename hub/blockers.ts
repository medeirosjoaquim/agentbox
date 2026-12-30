// Why a ready task cannot start, told once per blocker and once when it clears.
// A blocker is lasting: a prerequisite that failed or was cancelled, or a role no agent has. A prerequisite still
// running, or every agent of the role busy, is capacity: the task starts by itself, so nothing is said.
import type { AgentConfig, HubConfig } from './config.ts';
import { notify } from './notify.ts';
import type { Store, Task } from './store.ts';

/** What keeps this ready task from starting, in one line, or null if only time does. */
export function blockerOf(cfg: { agents: AgentConfig[] }, store: Store, t: Task): string | null {
  const failed = store.dependencies(t.id).filter((d) => d.status === 'failed');
  if (failed.length) {
    return failed.map((d) => `task ${d.id} "${d.title}"`).join(', ') + ' failed';
  }
  if (t.assignee) return cfg.agents.some((a) => a.name === t.assignee) ? null : `its agent ${t.assignee} is gone`;
  return cfg.agents.some((a) => a.role === t.role) ? null : `no agent has the role "${t.role}"`;
}

const fixFor = (reason: string) => reason.endsWith(' failed') ? ' Retry it, or cancel what waits on it.'
  : reason.includes('role') ? ' Add an agent with that role.' : ' Retry or remove the task.';

/** Records blockers of ready tasks and clears the ones that are gone; each change is one message to the lead and the human, except a blocker that goes with its task. */
export function checkBlockers(cfg: HubConfig, store: Store) {
  const say = (body: string, taskId: number) => notify(cfg, store, body, taskId, { alsoHuman: true });
  for (const t of store.tasks()) {
    const known = store.blocker(t.id);
    const now = t.status === 'ready' ? blockerOf(cfg, store, t) : null;
    if (known && known.reason !== now) {
      // Said only when the task is still ready and nothing lasting holds it: a task that was cancelled or ended
      // will never start, so its blocker is dropped without a word.
      const cleared = t.status === 'ready';
      store.setBlocker(t.id, null, cleared ? () => say(`Task ${t.id} "${t.title}" can start again: ${known.reason} is no longer in the way.`, t.id) : () => {});
    }
    if (!known && now) {
      store.setBlocker(t.id, now, () => say(`Task ${t.id} "${t.title}" cannot start: ${now}.${fixFor(now)}`, t.id));
    }
  }
}
