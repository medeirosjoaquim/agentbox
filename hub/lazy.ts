// hub/lazy.ts (#583, FLOW-4): the hub side of lazy start (BUSREQ) and the idempotent RESET of one member's state.
//
// The `lazy` surface (#601, hub/lazy-cli.ts) records a request as one `bus.req` entry and reads `bus.req.done`;
// this module watches those entries on the hub's tick and starts the declared member, so one request starts one
// member. A reset is done here in one call and bracketed by `bus.reset` / `bus.reset.done` (the entries the surface
// shows as "reset pending"), so it is safe to repeat: a second reset with nothing left to clear is a no-op.
import { ensureVm } from './agents.ts';
import { agentFromHarness, type HubConfig } from './config.ts';
import { BUSREQ, BUSREQ_DONE, RESET, RESET_DONE } from './lazy-cli.ts';
import type { Scheduler } from './scheduler.ts';
import type { Store } from './store.ts';

export type LazyDeps = { cfg: HubConfig; store: Store; scheduler: Scheduler };

/** The newest sequence number of `kind` for one member; 0 when there is none. */
const newest = (store: Store, member: string, kind: string) =>
  Math.max(0, ...store.memberEvents(member, [kind]).map((e) => e.seq));

/** Members with an outstanding `bus.req` (newer than the last `bus.req.done`). */
export function pendingStarts(store: Store, members: Iterable<string>): string[] {
  return [...members].filter((m) => newest(store, m, BUSREQ) > newest(store, m, BUSREQ_DONE));
}

/** Members whose reset was asked for but not yet reported done. */
export function pendingResets(store: Store, members: Iterable<string>): string[] {
  return [...members].filter((m) => newest(store, m, RESET) > newest(store, m, RESET_DONE));
}

/**
 * One tick of the hub's lazy machinery: start each declared `lazy.members` template with an outstanding `bus.req`.
 * `starting` is the hub's set of names already coming up, so a slow VM is asked for once. A member whose harness is
 * not configured is not started; that is recorded as `bus.req.done` with the reason, so the surface can say it.
 */
export function lazyTick({ cfg, store, scheduler }: LazyDeps, starting: Set<string>): void {
  if (!cfg.lazy.enabled) return;
  const templates = Object.keys(cfg.lazy.members);
  if (!templates.length) return;
  for (const name of pendingStarts(store, templates)) {
    if (starting.has(name) || scheduler.progress().some((p) => p.name === name)) continue;
    const t = cfg.lazy.members[name]!;
    if (!cfg.harnesses[t.harness]) { store.event(BUSREQ_DONE, name, `bus.req.done: no harness "${t.harness}" for ${name}`); continue; }
    let agent;
    try { agent = agentFromHarness(cfg, t.harness, name, t.role, t.profile); }
    catch (e) { store.event(BUSREQ_DONE, name, `bus.req.done: ${name} was not started: ${(e as Error).message}`); continue; }
    starting.add(name);
    // The agent joins the pool only once its VM is made, as `spawn_agent` does, so no turn starts before then.
    void ensureVm(agent, cfg, store, scheduler.abort.signal).then(() => {
      cfg.agents.push(agent);
      scheduler.adopt(agent);
      store.event(BUSREQ_DONE, name, `bus.req.done: started ${name} (${t.harness}, role ${t.role})`);
      console.log(`[hub] lazy: started ${name} (${t.harness}, role ${t.role})`);
    }, (e: Error) => {
      store.event(BUSREQ_DONE, name, `bus.req.done: ${name} was not started: ${e.message}`);
      console.log(`[hub] lazy: ${name} was not started: ${e.message}`);
    }).finally(() => starting.delete(name));
  }
}

export type ResetResult = { member: string; status: 'reset' | 'noop'; released: number[]; cleared: number };

/**
 * Reset one member (#583): stop its current turn first (as an interrupt does, so the task stays open and is not a
 * failed attempt), then clear its unread queue, release its claims (the tasks go back to the market) and clear its
 * channel subscriptions. Bracketed by `bus.reset` / `bus.reset.done`. Idempotent: nothing left to clear is a no-op.
 */
export async function resetMember({ store, scheduler }: LazyDeps, name: string): Promise<ResetResult> {
  const known = new Set([...scheduler.progress().map((p) => p.name), ...store.spawned().map((s) => s.name)]);
  if (!known.has(name)) throw new Error(`No member "${name}".`);
  store.event(RESET, name, `bus.reset: reset ${name}`);
  const live = scheduler.progress().find((p) => p.name === name);
  const busy = live?.member_state === 'busy';
  if (busy) {
    // Same path as an interrupt: the turn ends with the reason, the task stays open, no failed attempt.
    const id = store.send({ from: 'hub', to: name, body: `reset ${name}: start over`, taskId: null, urgent: true });
    await scheduler.interrupt(id, name, `reset ${name} by the hub`, true, 'hub');
  }
  const released: number[] = [];
  for (const t of store.tasks().filter((x) => x.owner === name && (x.status === 'running' || x.status === 'waiting'))) {
    if (store.reoffer(t.id, `reset ${name}`)) released.push(t.id);
  }
  const unread = store.unreadOf(name);
  for (const m of unread) store.markRead(m.id);
  for (const channel of store.channelsOf(name)) store.leaveChannel(channel, name);
  store.event(RESET_DONE, name, `bus.reset.done: ${name} is clear (${released.length} task(s) re-offered, ${unread.length} message(s) cleared)`);
  return { member: name, status: released.length || unread.length ? 'reset' : 'noop', released, cleared: unread.length };
}
