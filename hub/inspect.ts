// Following a run without polling deltas (#321). The append-only `event_log` gives every event a sequence number;
// `inspect --after-seq n` returns exactly what came after n, so two calls with the cursor returned by the first
// never overlap and leave nothing out. `--wait-idle` first lets the running hub finish the turns it has.
import { setTimeout as sleep } from 'node:timers/promises';
import { NOT_RUNNING, operator, type OperatorStatus } from './operator.ts';
import type { LogEvent, Store } from './store.ts';

type Cfg = { port: number };

const clock = (ms: number) => new Date(ms).toLocaleTimeString('en-GB', { hour12: false });

/** Whether the running hub has nothing in hand: no agent working, no VM being made. A hub that is down is idle. */
export async function fleetIdle(cfg: Cfg): Promise<boolean> {
  const live = await operator(cfg as never, 'status', {}).catch((e: Error) => { if (e.message === NOT_RUNNING) return null; throw e; }) as OperatorStatus | null;
  if (!live) return true;
  // Resting: idle, its VM asleep, a task of its own waiting for an answer, paused by a limit, or stopped in a reply loop.
  const resting = (state: string) => ['idle', 'sleeping VM', 'waiting', 'waiting for its VM'].includes(state) || /^(paused|stopped)/.test(state);
  const busy = live.agents.some((a) => !resting(a.state));
  const creating = (live as { creating?: string[] }).creating?.length ?? 0;
  return !busy && creating === 0;
}

export type InspectOptions = { afterSeq?: number; limit?: number; waitIdle?: boolean; run?: string };

/**
 * The events after `afterSeq`, oldest first, and the cursor for the next call. With `waitIdle`, resolves only once
 * the fleet is idle (checked every 250 ms), so what comes back is everything up to a quiet moment.
 */
export async function inspect(cfg: Cfg, store: Store, opts: InspectOptions = {}): Promise<{ events: LogEvent[]; next: number }> {
  const afterSeq = opts.afterSeq ?? 0;
  if (opts.waitIdle) while (!(await fleetIdle(cfg))) await sleep(250);
  const events = store.eventsAfter(afterSeq, opts.limit ?? 200, opts.run);
  return { events, next: events.at(-1)?.seq ?? afterSeq };
}

/** `inspect` as plain text for the CLI and the human's MCP client: one line per event, then the cursor. */
export function inspectText({ events, next }: { events: LogEvent[]; next: number }): string {
  if (!events.length) return `Nothing new. next: ${next}`;
  return [...events.map((e) => `${String(e.seq).padStart(6)}  ${clock(e.at)}  ${(e.agent ?? 'hub').padEnd(20)} ${e.kind.padEnd(9)} ${e.summary}`), `next: ${next}`].join('\n');
}

