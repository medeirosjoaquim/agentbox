// The watchdog (#576, AMP-4): a read-only member of the flow that reports on spend, latency, stalls and retry storms,
// and may pause or resume a member and re-offer a stalled task, never edit code or change config. One alert per
// incident goes to the ch:ops-alerts channel, with the evidence; the board shows the pause reason.
import { z } from 'zod';
import type { HubConfig } from './config.ts';
import type { Store } from './store.ts';

export const ALERTS = 'ch:ops-alerts';
export const WATCHDOG_LIMITS = { retryStorm: 3, retryWindowMs: 10 * 60_000 };

export type MemberReport = {
  name: string; team: string | null; tokens_in: number; tokens_out: number; cost_usd: number | null; priced: number; unpriced: number;
  /** Latency of its model calls: median and p95 in ms; null without calls. */
  latency_p50_ms: number | null; latency_p95_ms: number | null;
  turns: number; turn_limit: number | null; cost_limit: number | null;
  /** Ms since its last event, or since its task was claimed when it has had none; null with neither. */
  quiet_ms: number | null; task: number | null; paused: string | null;
};
export type Report = {
  members: MemberReport[];
  teams: { team: string; members: number; tokens_in: number; tokens_out: number; cost_usd: number | null; cost_limit: number | null; turns: number; turn_limit: number | null }[];
  /** Tasks retried at least `retryStorm` times inside `retryWindowMs`. */
  retry_storms: { task: number; retries: number; agents: string[] }[];
  /** The open incidents with their evidence time, including those restored after a restart (#634). */
  open: Incident[];
};
export type Incident = { key: string; kind: 'budget' | 'stall' | 'retry-storm'; member: string | null; task: number | null; evidence: string; evidence_at?: number };

export const WatchdogConfig = z.object({
  /** Off: no scan, no alerts, no pauses. The tools stay for the member. */
  enabled: z.boolean().default(true),
  /** A member with an open task and no event for this long is stalled. Default: stallMs. */
  stallMs: z.number().optional(),
  retryStorm: z.number().int().min(2).default(WATCHDOG_LIMITS.retryStorm),
  retryWindowMs: z.number().default(WATCHDOG_LIMITS.retryWindowMs),
});
export type WatchdogConfig = z.output<typeof WatchdogConfig>;

const pct = (xs: number[], p: number) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]!; };
const median = (xs: number[]) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2; };

/** Everything the watchdog reports, from the hub's records: calls, budgets, activity and the event log. Read-only. */
export function watchdogReport(store: Store, cfg: HubConfig, wc: WatchdogConfig, now: number): Report {
  const calls = store.calls(undefined) as { agent: string; tokens_in: number; tokens_out: number; latency_ms: number | null; cost_usd: number | null; priced: 0 | 1 }[];
  const all = store.callsAll();
  const teams = new Map<string, string>();
  for (const t of store.teams()) for (const m of store.teamMembers(t.id)) teams.set(m.agent, t.name);
  const activity = new Map(store.activity().map((a) => [a.name, a.last_activity_at]));
  const members = cfg.agents.map((a): MemberReport => {
    const mine = all.filter((c) => c.agent === a.name);
    const priced = mine.filter((c) => c.priced && c.cost_usd !== null);
    const budget = store.getMemberBudget(a.name);
    const lat = mine.map((c) => c.latency_ms).filter((x): x is number => x !== null);
    const current = store.currentTask(a.name);
    // A member that has had no event since it took its task is quiet since the claim: that is the stall.
    const last = activity.get(a.name) ?? current?.claimed_at ?? null;
    return { name: a.name, team: teams.get(a.name) ?? null, tokens_in: mine.reduce((n, c) => n + c.tokens_in, 0), tokens_out: mine.reduce((n, c) => n + c.tokens_out, 0),
      cost_usd: priced.length && priced.length === mine.length ? priced.reduce((n, c) => n + c.cost_usd!, 0) : null, priced: priced.length, unpriced: mine.length - priced.length,
      latency_p50_ms: median(lat), latency_p95_ms: pct(lat, 0.95), turns: store.turnsLastHour(a.name), turn_limit: budget?.turns_limit ?? null, cost_limit: budget?.cost_limit ?? null,
      quiet_ms: last === null ? null : now - last, task: current?.id ?? null, paused: store.pauseReason(a.name) };
  });
  void calls;
  const teamRows = store.teams().map((t) => {
    const names = store.teamMembers(t.id).map((m) => m.agent);
    const mine = members.filter((m) => names.includes(m.name));
    const budget = store.getTeamBudget(t.name);
    return { team: t.name, members: names.length, tokens_in: mine.reduce((n, m) => n + m.tokens_in, 0), tokens_out: mine.reduce((n, m) => n + m.tokens_out, 0),
      cost_usd: mine.length && mine.every((m) => m.cost_usd !== null) ? mine.reduce((n, m) => n + m.cost_usd!, 0) : null, cost_limit: budget?.cost_limit ?? null,
      turns: mine.reduce((n, m) => n + m.turns, 0), turn_limit: budget?.turns_limit ?? null };
  });
  const retries = new Map<number, { n: number; agents: Set<string> }>();
  for (const e of store.eventsAfter(0, 100_000)) {
    if (e.kind !== 'retry' || now - e.at > wc.retryWindowMs) continue;
    // The retry line names its task ("task 3 still open, attempt 2"); the column is set only when the writer had it.
    const task = e.task_id ?? Number(/task (\d+)/.exec(e.summary)?.[1]);
    if (!Number.isInteger(task)) continue;
    const r = retries.get(task) ?? { n: 0, agents: new Set() };
    r.n++; if (e.agent) r.agents.add(e.agent);
    retries.set(task, r);
  }
  return { members, teams: teamRows, retry_storms: [...retries].filter(([, r]) => r.n >= wc.retryStorm).map(([task, r]) => ({ task, retries: r.n, agents: [...r.agents] })),
    open: openIncidentRows(store, ALERTS) };
}

/**
 * The open incidents with their evidence time (#634): read back from ch:ops-alerts, so a restored incident is listed
 * as open since its first alert, not only since the last restart. An incident closed with `CLEAR` is not open.
 */
function openIncidentRows(store: Store, room: string): Incident[] {
  if (!store.room(room)) return [];
  const reader = store.isMember(room, 'hub') ? 'hub' : store.isMember(room, 'watchdog') ? 'watchdog' : null;
  if (!reader) return [];
  const open = new Map<string, { body: string; at: number }>();
  let since = 0;
  for (;;) {
    const page = store.history(room, reader, since, 500);
    for (const m of page) {
      since = Math.max(since, m.id);
      const alert = /^ALERT (\S+) \[([^\]]+)\]:/.exec(m.body);
      if (alert && ['stall', 'budget', 'retry-storm'].includes(alert[1]!)) { open.set(alert[2]!, { body: m.body, at: m.created_at }); continue; }
      const clear = /^CLEAR \[([^\]]+)\]/.exec(m.body);
      if (clear) open.delete(clear[1]!);
    }
    if (page.length < 500) break;
  }
  return [...open].map(([key, { body, at }]) => {
    const kind = key.startsWith('budget:') ? 'budget' : key.startsWith('stall:') ? 'stall' : 'retry-storm';
    const member = /^budget:(?:cost|turns):team:(.+)$/.exec(key) ?? /^budget:(?:cost|turns):(.+)$/.exec(key);
    const stall = /^stall:([^:]+):(\d+)$/.exec(key);
    const storm = /^retry-storm:(\d+)$/.exec(key);
    return { key, kind: kind as Incident['kind'], member: kind === 'retry-storm' ? null : member ? member[1]! : null,
      task: stall ? Number(stall[2]) : storm ? Number(storm[1]) : null,
      evidence: body.slice(body.indexOf(']') + 2), evidence_at: at };
  });
}

/** What the report shows as wrong: a member over its turn or cost limit, a stalled member, a task in a retry storm. */
export function incidentsOf(r: Report, wc: WatchdogConfig): Incident[] {
  const out: Incident[] = [];
  for (const m of r.members) {
    if (m.cost_limit !== null && m.cost_usd !== null && m.cost_usd > m.cost_limit)
      out.push({ key: `budget:cost:${m.name}`, kind: 'budget', member: m.name, task: null, evidence: `${m.name} spent ${m.cost_usd.toFixed(4)} USD of its limit ${m.cost_limit}` });
    if (m.turn_limit !== null && m.turns > m.turn_limit)
      out.push({ key: `budget:turns:${m.name}`, kind: 'budget', member: m.name, task: null, evidence: `${m.name} took ${m.turns} turns this hour of its limit ${m.turn_limit}` });
    if (m.task !== null && m.quiet_ms !== null && m.quiet_ms > (wc.stallMs ?? 0))
      out.push({ key: `stall:${m.name}:${m.task}`, kind: 'stall', member: m.name, task: m.task, evidence: `${m.name} has had task ${m.task} for ${Math.round(m.quiet_ms / 1000)} s without an event` });
  }
  for (const t of r.teams) if (t.cost_limit !== null && t.cost_usd !== null && t.cost_usd > t.cost_limit)
    out.push({ key: `budget:cost:team:${t.team}`, kind: 'budget', member: null, task: null, evidence: `team ${t.team} spent ${t.cost_usd.toFixed(4)} USD of its limit ${t.cost_limit}` });
  for (const s of r.retry_storms)
    out.push({ key: `retry-storm:${s.task}`, kind: 'retry-storm', member: s.agents[0] ?? null, task: s.task, evidence: `task ${s.task} was retried ${s.retries} times in the last ${Math.round(wc.retryWindowMs / 60_000)} min by ${s.agents.join(', ') || 'nobody named'}` });
  return out;
}

/**
 * The watchdog's memory of open incidents: an incident is announced once, when it first appears, and may be
 * announced again only after it was gone. In the hub process; the alerts themselves are in the channel.
 */
type Deps = { cfg: HubConfig; store: Store; wc: WatchdogConfig;
  pause: (name: string, reason: string) => Promise<void>; resume: (name: string) => void;
  /** Re-offers a task: a help request that wakes matching members. */
  reoffer: (task: number, what: string, by: string) => void;
  /** Who posts the alert: the watchdog member when there is one, else the hub. */
  author: () => string };

export class Watchdog {
  private open = new Map<string, Incident>();
  private readonly deps: Deps;
  constructor(deps: Deps) { this.deps = deps; this.restore(); }

  /**
   * After a restart the map is empty; the alerts of the last run are still in ch:ops-alerts, keyed `alert:<incident key>`
   * (#613). An incident whose last alert was never closed with `CLEAR` is still open: it is restored, so it is not
   * announced again. `watchdog_report` then lists it as open since its first alert.
   */
  private restore() {
    const { store } = this.deps;
    if (!store.room(ALERTS)) return;
    const reader = store.isMember(ALERTS, 'hub') ? 'hub' : store.isMember(ALERTS, 'watchdog') ? 'watchdog' : null;
    if (!reader) return;
    const open = new Map<string, { key: string; body: string; at: number }>();
    let since = 0;
    for (;;) {
      const page = store.history(ALERTS, reader, since, 500);
      for (const m of page) {
        since = Math.max(since, m.id);
        const alert = /^ALERT (\S+) \[([^\]]+)\]:/.exec(m.body);
        if (alert && ['stall', 'budget', 'retry-storm'].includes(alert[1]!)) { open.set(alert[2]!, { key: alert[2]!, body: m.body, at: m.created_at }); continue; }
        const clear = /^CLEAR \[([^\]]+)\]/.exec(m.body);
        if (clear) open.delete(clear[1]!);
      }
      if (page.length < 500) break;
    }
    for (const { key, body, at } of open.values()) {
      const kind = key.startsWith('budget:') ? 'budget' : key.startsWith('stall:') ? 'stall' : 'retry-storm';
      const member = /^budget:(?:cost|turns):team:(.+)$/.exec(key) ?? /^budget:(?:cost|turns):(.+)$/.exec(key);
      const stall = /^stall:([^:]+):(\d+)$/.exec(key);
      const storm = /^retry-storm:(\d+)$/.exec(key);
      this.open.set(key, { key, kind, member: kind === 'retry-storm' ? null : member ? member[1]! : null,
        task: stall ? Number(stall[2]) : storm ? Number(storm[1]) : null,
        evidence: body.slice(body.indexOf(']') + 2), evidence_at: at });
    }
  }

  /** True while the incident is open. */
  isOpen(key: string) { return this.open.has(key); }

  /** Announces an incident to ch:ops-alerts, once; pauses the member of a stall or an overrun; re-offers a stalled task. */
  async announce(i: Incident): Promise<number | null> {
    const { store } = this.deps;
    let posted: number | null = null;
    if (store.room(ALERTS) || this.ensureChannel()) posted = store.post(ALERTS, this.deps.author(), `ALERT ${i.kind} [${i.key}]: ${i.evidence}`, null, `alert:${i.key}`) ?? null;
    this.open.set(i.key, i);
    if (i.kind === 'stall' && i.member && i.task !== null) {
      await this.deps.pause(i.member, `watchdog: ${i.evidence}`);
      this.deps.reoffer(i.task, `stalled: ${i.evidence}`, this.deps.author());
    } else if (i.kind === 'budget' && i.member) await this.deps.pause(i.member, `watchdog: ${i.evidence}`);
    return posted;
  }
  /** The incident is gone: a `CLEAR` line is posted, the member may be resumed, and a later occurrence is a new incident. */
  cleared(i: Incident) {
    const { store } = this.deps;
    if (store.room(ALERTS)) store.post(ALERTS, this.deps.author(), `CLEAR [${i.key}]`, null, `clear:${i.key}`);
    this.open.delete(i.key);
  }

  private ensureChannel(): boolean {
    const { cfg, store } = this.deps;
    const members = cfg.agents.filter((a) => a.role === 'watchdog' || a.name.includes('watchdog')).map((a) => a.name);
    if (!members.length) return false;
    store.createRoom(ALERTS, members, 'hub');
    if (store.room(ALERTS)!.members.includes('hub')) store.leaveRoom(ALERTS, 'hub');
    return true;
  }

  /** One pass: new incidents are announced, vanished ones close, a member whose stall is over is resumed. Returns what happened. */
  async tick(): Promise<{ announced: Incident[]; cleared: Incident[] }> {
    const { cfg, store, wc } = this.deps;
    const now = Date.now(); // real time: activity timestamps and event times are real too
    const found = incidentsOf(watchdogReport(store, cfg, wc, now), wc);
    const announced: Incident[] = [], cleared: Incident[] = [];
    for (const i of found) if (!this.open.has(i.key)) { announced.push(i); await this.announce(i); }
    for (const [key, i] of this.open) if (!found.some((f) => f.key === key)) { cleared.push(i); this.cleared(i); }
    return { announced, cleared };
  }

  /** The open incidents as the report shows them: the key, kind, member, task, evidence and when the evidence was seen. */
  openIncidents(): Incident[] {
    return [...this.open.values()];
  }
}

const agentName = z.string().min(1).max(60);
/** The watchdog member's tools: its report, pause and resume of a member, and an alert of its own. */
export function watchdogTools(me: { name: string }, deps: { cfg: HubConfig; store: Store; wc: WatchdogConfig; watchdog: Watchdog;
  pause: (name: string, reason: string) => Promise<void>; resume: (name: string) => void }) {
  const { store, cfg, wc } = deps;
  return {
    report: async () => watchdogReport(store, cfg, wc, Date.now()),
    pause: async ({ agent, reason }: { agent: string; reason: string }) => {
      if (!cfg.agents.some((a) => a.name === agent)) throw new Error(`No agent "${agent}".`);
      await deps.pause(agent, `watchdog (${me.name}): ${reason}`);
      store.event('decision', me.name, `paused ${agent}: ${reason}`);
      return `${agent} is paused: ${reason}`;
    },
    resume: async ({ agent }: { agent: string }) => {
      if (!cfg.agents.some((a) => a.name === agent)) throw new Error(`No agent "${agent}".`);
      deps.resume(agent);
      store.event('decision', me.name, `resumed ${agent}`);
      return `${agent} is resumed.`;
    },
    alert: async ({ incident, evidence }: { incident: string; evidence: string }) => {
      const i: Incident = { key: incident, kind: 'budget', member: null, task: null, evidence };
      if (deps.watchdog.isOpen(incident)) return `Alert ${incident} is already open.`;
      await deps.watchdog.announce(i);
      return `Alerted: ${evidence}`;
    },
  };
}
export const watchdogSchemas = {
  report: {},
  pause: { agent: agentName, reason: z.string().min(1).max(300) },
  resume: { agent: agentName },
  alert: { incident: z.string().regex(/^[a-z0-9:-]{1,80}$/), evidence: z.string().min(1).max(500) },
};
