// The blinkenlights (#585, FLOW-6 of #579): one live stream of every coordination event, with the event log's own
// sequence number. The log (hub/store.ts `event`) is the source: whatever the hub records is streamed, in order, once.
// A client attaches with a filter (kinds, member, task, from a sequence); it first gets the backlog from the log and
// then the live events, with no gap and no duplicate between the two. Read-only: commands stay on the command surface.
import type { LogEvent, Store } from './store.ts';

export type StreamFilter = { kinds?: string[]; member?: string | null; task?: number | null; since?: number };
export type StreamItem = { seq: number; at: number; kind: string; member: string | null; task: number | null; text: string };

/** What goes on the wire: the log row, named for a reader. No body, prompt or secret: the log never holds them. */
export const toStreamItem = (e: LogEvent): StreamItem => ({ seq: e.seq, at: e.at, kind: e.kind, member: e.agent, task: e.task_id, text: e.summary });

export function parseFilter(q: URLSearchParams): StreamFilter {
  const num = (v: string | null) => (v === null || !/^\d+$/.test(v) ? undefined : Number(v));
  const kinds = q.get('kind')?.split(',').map((k) => k.trim()).filter(Boolean);
  return { kinds: kinds?.length ? kinds : undefined, member: q.get('member'), task: num(q.get('task')), since: num(q.get('since')) };
}

/** Parse `kinds` prefixes too: `task` matches `task.claimed` and `task.done`. */
export const matchesKind = (f: StreamFilter, e: StreamItem) => (!f.kinds || f.kinds.some((k) => e.kind === k || e.kind.startsWith(`${k}.`) || e.kind.startsWith(`${k}:`)))
  && (f.member === undefined || f.member === null || f.member === '' || f.member === e.member)
  && (f.task === undefined || f.task === null || f.task === e.task);

/**
 * Fed by the store on every event it writes. Listeners are attached through `attach`: the backlog is read from the
 * log and sent first, while live events are held, then the held ones follow from the backlog's last sequence.
 */
export class StreamHub {
  private listeners = new Map<(e: StreamItem) => void, StreamFilter>();
  private store: Store;
  constructor(store: Store) { this.store = store; }

  /** The store calls this for every event it writes, in the order it writes them. */
  push(e: LogEvent) {
    const item = toStreamItem(e);
    for (const [fn, f] of this.listeners) if (matchesKind(f, item)) fn(item);
  }

  /** The events of the log a client with `f` has not seen: from `since`, oldest first, at most `limit`. */
  backlog(f: StreamFilter, limit = 1000): StreamItem[] {
    const since = f.since ?? this.store.lastSeq();
    return this.store.eventsAfter(since, limit).map(toStreamItem).filter((e) => matchesKind(f, e));
  }

  /**
   * Attach a client: `send` gets the backlog, then every live event; the stream is paused while the backlog is in
   * flight so nothing is lost or repeated between the two. Returns the detach function and the last sequence sent.
   */
  attach(f: StreamFilter, send: (e: StreamItem) => void): { detach: () => void; lastSeq: () => number } {
    let last = f.since ?? 0;
    let held: StreamItem[] = [];
    let ready = false;
    const listener = (e: StreamItem) => { if (ready) { if (e.seq > last) { last = e.seq; send(e); } } else held.push(e); };
    this.listeners.set(listener, f);
    for (const e of this.backlog(f)) { if (e.seq > last) { last = e.seq; send(e); } }
    ready = true;
    for (const e of held) if (e.seq > last) { last = e.seq; send(e); }
    held = [];
    return { detach: () => { this.listeners.delete(listener); }, lastSeq: () => last };
  }
}

/** The wire form of one event on the text streams: one line of JSON. */
export const streamLine = (e: StreamItem) => JSON.stringify(e);
