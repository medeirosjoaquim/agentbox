// Replay (#321): the board as it was at a sequence number, folded from the append-only log alone. No agent runs,
// nothing is written: who owned what and what was open at that point of a run.
import { age } from './board.ts';
import type { LogEvent, Store } from './store.ts';

/** One task as the log left it at `seq`. */
export type ReplayedTask = { id: number; title: string; role: string; owner: string | null; status: 'open' | 'done' | 'failed'; since: number; seq: number };
export type Replay = { run: string; toSeq: number; at: number | null; tasks: ReplayedTask[] };

const taskOf = (summary: string): number | null => /^task (\d+)\b/.exec(summary)?.map(Number)[0] ?? null;

/**
 * The state of `run` at `toSeq`: every task the run's events up to there mention, in the state its last event left it.
 * A task made before the log (an older database, or the CLI before this change) gets its title and role from the
 * tasks table. Tasks the run never touched are not in the result.
 */
export function replayRun(store: Store, run: string, toSeq: number): Replay {
  const known = new Map(store.tasks().map((t) => [t.id, t]));
  const tasks = new Map<number, ReplayedTask>();
  const touch = (id: number, patch: Partial<ReplayedTask>, e: LogEvent) => {
    const t = tasks.get(id) ?? { id, title: known.get(id)?.title ?? '?', role: known.get(id)?.role ?? '?', owner: null, status: 'open' as const, since: e.at, seq: e.seq };
    tasks.set(id, { ...t, ...patch, since: e.at, seq: e.seq });
  };
  for (const e of store.eventsUpTo(run, toSeq)) {
    const id = e.task_id ?? taskOf(e.summary);
    if (id === null) continue;
    const made = /^task (\d+) "(.*)" \((\S+)\) queued/.exec(e.summary);
    if (e.kind === 'task') { touch(id, { title: made?.[2] ?? known.get(id)?.title ?? '?', role: made?.[3] ?? known.get(id)?.role ?? '?', owner: null, status: 'open' }, e); continue; }
    if (e.kind === 'claim') { touch(id, { owner: e.agent, status: 'open' }, e); continue; }
    if (e.kind === 'dispatch') { touch(id, { owner: e.agent, status: 'open' }, e); continue; }
    if (e.kind === 'result') { touch(id, { status: /^task \d+ done\b/.test(e.summary) ? 'done' : 'failed' }, e); continue; }
    if (e.kind === 'retry') { touch(id, { owner: null, status: 'open' }, e); continue; }
    if (e.kind === 'decision' && /cancelled|re-offered/.test(e.summary)) { touch(id, { owner: null, status: /cancelled/.test(e.summary) ? 'failed' : 'open' }, e); continue; }
    if (e.kind === 'wait' || e.kind === 'turn' || e.kind === 'delivery' || e.kind === 'merge' || e.kind === 'notify') touch(id, {}, e);
  }
  const events = store.eventsUpTo(run, toSeq);
  return { run, toSeq, at: events.at(-1)?.at ?? null, tasks: [...tasks.values()].sort((a, b) => a.id - b.id) };
}

/** The replay as plain text: the board at that point. */
export function replayText(r: Replay, now = Date.now()): string {
  const open = r.tasks.filter((t) => t.status === 'open');
  const claimed = open.filter((t) => t.owner).length;
  const head = `REPLAY run ${r.run} to seq ${r.toSeq}${r.at ? ` (${age(r.at, now)} ago)` : ''}: ${r.tasks.length} task${r.tasks.length === 1 ? '' : 's'}, `
    + `${open.length} open (${claimed} claimed, ${open.length - claimed} unowned), ${r.tasks.filter((t) => t.status === 'done').length} done, ${r.tasks.filter((t) => t.status === 'failed').length} failed.`;
  const line = (t: ReplayedTask) => t.status !== 'open' ? `#${t.id} "${t.title}" (${t.role}): ${t.status} by ${t.owner ?? 'nobody'} at seq ${t.seq}`
    : t.owner ? `#${t.id} "${t.title}" (${t.role}): CLAIMED by ${t.owner} (since seq ${t.seq})`
    : `#${t.id} "${t.title}" (${t.role}): unowned, open`;
  return [head, ...r.tasks.map((t) => `  ${line(t)}`)].join('\n');
}
