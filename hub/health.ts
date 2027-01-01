// Bus health (#584, the watchdog of the flow in #579): how backed up every member's and channel's queue is, how fast
// delivery is, and which envelopes are stuck. Everything is derived from the hub's own records (messages, claims,
// room cursors), nothing is self-reported. Read-only: the scheduler raises the alerts, the board and `health` show it.
import { age } from './board.ts';
import type { Store } from './store.ts';

export type Bus = { stuckMs: number; claimedExpiryMs: number; slowMs: number };
export const DEFAULT_BUS: Bus = { stuckMs: 10 * 60_000, claimedExpiryMs: 60 * 60_000, slowMs: 60_000 };

export type Queue = {
  kind: 'member' | 'channel'; name: string;
  /** Unread messages (a member) or unread posts (a member's cursor in a channel). */
  depth: number;
  /** Age of the oldest unread one, in ms; null when nothing waits. */
  oldest_ms: number | null;
  /** Claims a turn took and neither settled nor released: a turn that died with them. */
  open_claims: number;
  oldest_claim_ms: number | null;
  /** Sent to delivered, and sent to claimed, over the last hour; null when nothing was measured. */
  delivered_p50: number | null; delivered_p90: number | null; claimed_p50: number | null;
  slowest_ms: number | null;
  stuck: boolean;
  why: string | null;
};
export type BusHealth = {
  queues: Queue[];
  /** The three worst queues: stuck first, then by depth. */
  worst: Queue[];
  oldest_stuck: { queue: Queue; age_ms: number; why: string } | null;
  slowest: { queue: string; ms: number } | null;
  alerts: Queue[];
};

const pct = (xs: number[], p: number) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]!; };

/** An unread comms envelope whose `by` deadline (#616) is due at `due` (ms): what the bus calls a missed deadline. */
export type Deadline = { due: number; sender: string; subject: string };

/** One queue's facts from its rows. `unread` are { at } in ms, `openClaims` { at }, `lat` the measured latencies. */
export function queueOf(kind: Queue['kind'], name: string, bus: Bus, now: number,
  unread: { at: number }[], openClaims: { at: number }[], lat: { delivered: number | null; claimed: number | null }[], deadlines: Deadline[] = []): Queue {
  const oldest_ms = unread.length ? now - Math.min(...unread.map((u) => u.at)) : null;
  const oldest_claim_ms = openClaims.length ? now - Math.min(...openClaims.map((c) => c.at)) : null;
  const delivered = lat.flatMap((l) => (l.delivered === null ? [] : [l.delivered]));
  const claimed = lat.flatMap((l) => (l.claimed === null ? [] : [l.claimed]));
  const slowest_ms = delivered.length ? Math.max(...delivered) : null;
  // A deadline (#616) is missed whatever the age: an unread envelope past its `by` sticks its queue at once.
  const missed = deadlines.filter((d) => d.due < now).sort((a, b) => a.due - b.due)[0];
  const why = missed ? `deadline missed: ${missed.sender} "${missed.subject}" (by ${age(missed.due, now)} ago)`
    : oldest_ms !== null && oldest_ms > bus.stuckMs ? `${unread.length} unread, the oldest ${age(-oldest_ms, 0)} old (limit ${age(-bus.stuckMs, 0)})`
    : oldest_claim_ms !== null && oldest_claim_ms > bus.claimedExpiryMs ? `${openClaims.length} claimed ${age(-oldest_claim_ms, 0)} ago by a turn that never ended (limit ${age(-bus.claimedExpiryMs, 0)})`
    : slowest_ms !== null && slowest_ms > bus.slowMs ? `slowest delivery ${age(-slowest_ms, 0)} (limit ${age(-bus.slowMs, 0)})` : null;
  return { kind, name, depth: unread.length, oldest_ms, open_claims: openClaims.length, oldest_claim_ms,
    delivered_p50: pct(delivered, 0.5), delivered_p90: pct(delivered, 0.9), claimed_p50: pct(claimed, 0.5), slowest_ms, stuck: why !== null, why };
}

/** The health of the whole bus, from the records alone. */
export function busHealth(store: Store, bus: Bus = DEFAULT_BUS, now = Date.now()): BusHealth {
  const since = now - 3_600_000;
  const queues: Queue[] = [];
  for (const member of store.busMembers()) {
    const unread = store.busUnreadOf(member);
    // A member's queue is its mail and, per channel it is in, its unread posts: each cursor is its own queue below.
    // Its comms envelopes with a `by` deadline (#616) make the same queue stuck when one is missed.
    queues.push(queueOf('member', member, bus, now, unread, store.busOpenClaimsOf(member), store.busLatenciesOf(member, since), store.busCommsDeadlinesOf(member)));
  }
  for (const r of store.busRoomCursors()) queues.push(queueOf('channel', `${r.room} (${r.agent})`, bus, now, store.busRoomUnreadRows(r.room_id, r.agent), [], []));
  const alerts = queues.filter((q) => q.stuck);
  const worst = [...queues].sort((a, b) => Number(b.stuck) - Number(a.stuck) || b.depth - a.depth || (b.oldest_ms ?? 0) - (a.oldest_ms ?? 0)).slice(0, 3);
  const stuck = alerts.filter((q) => q.oldest_ms !== null).sort((a, b) => b.oldest_ms! - a.oldest_ms!)[0];
  const slow = queues.filter((q) => q.slowest_ms !== null).sort((a, b) => b.slowest_ms! - a.slowest_ms!)[0];
  return { queues, worst, oldest_stuck: stuck ? { queue: stuck, age_ms: stuck.oldest_ms!, why: stuck.why! } : null,
    slowest: slow ? { queue: slow.name, ms: slow.slowest_ms! } : null, alerts };
}

/** The `health` command's text, and the board's one line. */
export function healthText(h: BusHealth, now = Date.now()): string {
  const line = (q: Queue) => `${q.kind === 'member' ? 'member' : 'channel'} ${q.name}: ${q.depth} unread${q.oldest_ms !== null ? `, oldest ${age(-q.oldest_ms, 0)}` : ''}`
    + (q.open_claims ? `, ${q.open_claims} claim${q.open_claims === 1 ? '' : 's'} open${q.oldest_claim_ms !== null ? ` ${age(-q.oldest_claim_ms, 0)}` : ''}` : '')
    + (q.delivered_p50 !== null ? `, delivery p50 ${q.delivered_p50} ms p90 ${q.delivered_p90} ms` : '') + (q.stuck ? ` STUCK: ${q.why}` : '');
  const out = [`BUS: ${h.queues.length} queue${h.queues.length === 1 ? '' : 's'}, ${h.alerts.length} stuck.`];
  out.push('Worst:', ...(h.worst.length ? h.worst.map((q) => `  ${line(q)}`) : ['  none']));
  out.push('Oldest stuck envelope:', h.oldest_stuck ? `  ${h.oldest_stuck.queue.name}: ${age(-h.oldest_stuck.age_ms, 0)} old, ${h.oldest_stuck.why}` : '  none');
  out.push('Slowest delivery (last hour):', h.slowest ? `  ${h.slowest.queue}: ${age(-h.slowest.ms, 0)}` : '  none measured');
  void now;
  return out.join('\n');
}

/** The board's one line: the worst three, the oldest stuck envelope, the slowest delivery. */
export function boardLine(h: BusHealth): string {
  const worst = h.worst.map((q) => `${q.name} ${q.depth}${q.stuck ? ' STUCK' : ''}`).join(', ') || 'none';
  return `BUS: ${h.alerts.length} stuck of ${h.queues.length} queues; worst ${worst}; oldest stuck ${h.oldest_stuck ? `${h.oldest_stuck.queue.name}, ${age(-h.oldest_stuck.age_ms, 0)}` : 'none'}; `
    + `slowest delivery ${h.slowest ? `${h.slowest.queue}, ${age(-h.slowest.ms, 0)}` : 'none'}.`;
}

/** What the alert says: the member or channel, the count, and why. */
export const alertText = (q: Queue) => `bus.alert: ${q.kind} ${q.name}: ${q.why}`;
export const clearText = (q: Queue) => `bus.clear: ${q.kind} ${q.name} caught up (${q.depth} unread)`;
