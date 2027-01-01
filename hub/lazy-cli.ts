// Lazy start, surface only (#601, part of #583): what a member's start state is, and the one way to ask for a start.
// #583 owns hub/lazy.ts and the scheduler hook that actually starts a member; neither is on dev yet. This file is that
// seam: the state comes from the hub's own records, and a request is one `bus.req` entry in the log, which is what the
// hook reads. When hub/lazy.ts lands, only `lazyModule` has to change; the agent tool, the CLI and their tests keep
// talking to `LazyModule`.
import type { HubConfig } from './config.ts';
import type { Store } from './store.ts';

/** The three states of the issue, in its words. */
export type LazyState = 'running' | 'idle' | 'reset pending';

/** What hub/lazy.ts (#583) will provide. The surface reaches the hub's start machinery only through this. */
export type LazyModule = {
  /** The member's state, or null for a name the hub does not know. */
  state(member: string): LazyState | null;
  /** Ask for a start. Nothing is asked twice: a running member, a pending reset and an outstanding request are kept. */
  busreq(member: string, by: string): BusReq;
};

/** One answer of the surface: the state, whether a request was made, and the line to show for it. */
export type BusReq = { member: string; state: LazyState | null; requested: boolean; why: string };

/** The log entries this surface reads, and the two it writes. #583's hook writes `bus.req.done` when it starts the
 *  member, so a request is never repeated, and the two reset entries around a reset, so a reset can be shown while the
 *  member is still stopping. Nothing here needs a new column. */
export const BUSREQ = 'bus.req';
export const BUSREQ_DONE = 'bus.req.done';
export const RESET = 'bus.reset';
export const RESET_DONE = 'bus.reset.done';

/** The names the hub knows: its configured agents, and the ones a hub spawned while it ran. A known name that is not
 *  running is exactly what lazy start is for. */
export function knownMembers(store: Store, cfg: Pick<HubConfig, 'agents'>): Set<string> {
  return new Set([...cfg.agents.map((a) => a.name), ...store.spawned().map((s) => s.name)]);
}

const newest = (events: { seq: number; kind: string }[], kind: string) =>
  Math.max(0, ...events.filter((e) => e.kind === kind).map((e) => e.seq));

/** One member's state: `live` is what the running hub says it is doing (`member_state` of scheduler.progress), used
 *  when the hub is up; without it the records answer alone, as they do for the CLI against a stopped hub. */
export function stateOf(store: Store, known: Set<string>, member: string, live: string | null = null): LazyState | null {
  if (!known.has(member)) return null;
  const events = store.memberEvents(member, [RESET, RESET_DONE]);
  // A reset is asked for until the hook reports it done: the member may still be finishing its turn (#583).
  if (newest(events, RESET) > newest(events, RESET_DONE)) return 'reset pending';
  // A turn in flight is running; a member waiting on an answer holds its process, so it is running too.
  if (live === 'busy' || live === 'waiting') return 'running';
  return store.pendingRequest(member) ? 'running' : 'idle';
}

/** The surface over the hub's records. `live` names the state the running hub reports for a member, if it says. */
export function lazyModule(opts: { store: Store; known: Set<string>; live?: (member: string) => string | null }): LazyModule {
  const { store, known, live } = opts;
  const state = (member: string) => stateOf(store, known, member, live?.(member) ?? null);
  return {
    state,
    busreq(member: string, by: string): BusReq {
      const now = state(member);
      if (!now) return { member, state: null, requested: false, why: 'the hub does not know that member' };
      if (now === 'running') return { member, state: now, requested: false, why: 'already running' };
      if (now === 'reset pending') return { member, state: now, requested: false, why: 'a reset is pending' };
      const asks = store.memberEvents(member, [BUSREQ, BUSREQ_DONE]);
      if (newest(asks, BUSREQ) > newest(asks, BUSREQ_DONE)) return { member, state: now, requested: false, why: 'a start was already requested' };
      store.event(BUSREQ, member, `${BUSREQ}: ${by} asked for a start`);
      return { member, state: now, requested: true, why: 'the hub starts it on its next tick' };
    },
  };
}

/** The one line both the tool and the CLI show, in plain words. */
export function lazyText(r: BusReq, known: Set<string>): string {
  if (!r.state) return `lazy: no member "${r.member}". Known members: ${[...known].sort().join(', ') || 'none'}.`;
  return `lazy ${r.member}: ${r.state}${r.requested ? ', a start was requested' : ''} (${r.why})`;
}
