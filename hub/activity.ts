// The activity feed (#318): what happened, newest first, from the database alone, so the human's MCP client can
// read it while the hub is down and read it again after every change. Four kinds, each from where the hub
// already records it: events (the hub's own timeline, across restarts), claims (tasks.claimed_at), merges
// (the first turn on a task, by whoever took it) and escalations (what the hub or an agent brought to the human). Never a message body.
import { age } from './board.ts';
import type { Store } from './store.ts';

export type ActivityKind = 'event' | 'claim' | 'merge' | 'escalation';
export type ActivityItem = { id: string; at: number; kind: ActivityKind; agent: string | null; lane: number | null; task: number | null; text: string };
export type ActivityFilter = { agent?: string; lane?: number; limit?: number };

export const ACTIVITY_LIMIT = 200;

/**
 * The newest `limit` items (at most ACTIVITY_LIMIT), newest first. `agent` keeps only items of that agent
 * (a task's claimer, or the agent of the event); `lane` only items of tasks in that lane.
 */
export function activity(store: Store, filter: ActivityFilter = {}, now = Date.now()): ActivityItem[] {
  const limit = Math.max(1, Math.min(ACTIVITY_LIMIT, filter.limit ?? 50));
  const tasks = store.tasks();
  const lane = (id: number | null) => (id === null ? null : tasks.find((t) => t.id === id)?.lane ?? null);
  const want = (item: ActivityItem) => (!filter.agent || item.agent === filter.agent) && (filter.lane === undefined || item.lane === filter.lane);

  const events: ActivityItem[] = store.recentTimeline(ACTIVITY_LIMIT).map((e) => ({
    id: `e${e.id}`, at: e.at, kind: 'event', agent: e.agent, lane: null, task: taskNumber(e.summary),
    text: `${e.kind}: ${e.summary}`,
  }));
  const claims: ActivityItem[] = store.firstTurns().map((r) => {
    const t = tasks.find((x) => x.id === r.task_id)!;
    return { id: `c${t.id}`, at: r.started_at, kind: 'claim', agent: r.agent, lane: t.lane, task: t.id,
      text: `${r.agent} claimed #${t.id} "${t.title}" (${t.role})${t.lane !== null ? `, lane ${t.lane}` : ''}` };
  });
  const merges: ActivityItem[] = tasks.filter((t) => store.prAttempt(t.id) !== null).map((t) => ({
    id: `m${t.id}`, at: store.prAttemptAt(t.id)!, kind: 'merge', agent: t.owner, lane: t.lane, task: t.id,
    text: `pull request for #${t.id} "${t.title}": branch ${store.prAttempt(t.id)}`,
  }));
  const escalations: ActivityItem[] = store.escalations(ACTIVITY_LIMIT).map((m) => ({
    id: `s${m.id}`, at: m.sent_ms ?? m.created_at * 1000, kind: 'escalation', agent: m.sender === 'hub' ? null : m.sender, lane: lane(m.task_id), task: m.task_id,
    text: m.sender === 'hub' ? `hub told the human${m.task_id ? ` about task ${m.task_id}` : ''}` : `${m.sender} wrote to the human${m.task_id ? ` about task ${m.task_id}` : ''}`,
  }));

  // Newest first. Two items in the same millisecond (a claim and the merge that ends it, written one call after the other)
  // keep a fixed order: a task's merge is after its claim, so it comes first; then claims, events, escalations.
  const rank: Record<ActivityKind, number> = { merge: 3, claim: 2, event: 1, escalation: 0 };
  return [...events, ...claims, ...merges, ...escalations].sort((a, b) => b.at - a.at || rank[b.kind] - rank[a.kind]).filter(want).slice(0, limit)
    .map((item) => ({ ...item, text: `${item.text} (${age(item.at, now)} ago)` }));
}

/** `task 12 ...` in a summary: the task it is about, if any. */
function taskNumber(summary: string): number | null {
  const m = /^task (\d+)\b/.exec(summary);
  return m ? Number(m[1]) : null;
}

/** The feed as plain text, for clients without MCP Apps. */
export function activityText(items: ActivityItem[], filter: ActivityFilter = {}): string {
  const head = `ACTIVITY: ${items.length} item${items.length === 1 ? '' : 's'}${filter.agent ? ` of ${filter.agent}` : ''}${filter.lane !== undefined ? ` in lane ${filter.lane}` : ''}, newest first.`;
  return items.length ? [head, ...items.map((i) => `  ${clock(i.at)}  ${i.kind.padEnd(10)} ${i.text}`)].join('\n') : `${head} Nothing yet.`;
}

const clock = (at: number) => new Date(at).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'medium' });
