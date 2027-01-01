// Communication metrics of one run (#371, epic #370), computed from the event log alone: the `log` array of a
// run-N.events.json, or Store.eventsAfter(0). Every metric has a plain definition here, so a hand computation can
// be checked against it; the communication score combines them with the weights in SCORE.
import { readFileSync, writeFileSync } from 'node:fs';
import { costOfCalls, perDollar, type CallCost, type MeteredCall } from '../hub/metering.ts';

/** One line of the append-only event log (hub/store.ts LogEvent). */
export type LogLine = { seq: number; run: string | null; at: number; kind: string; agent: string | null; task_id: number | null; summary: string };

export type Metrics = {
  tasks: { id: number; created_at: number; claimed_at: number | null; claimed_by: string[]; done_at: number | null; done: boolean; redone: number }[];
  agents: { name: string; first_at: number; last_at: number; busy_ms: number; pending_ms: number; idle_fraction: number; turns: number }[];
  lead: string | null;
  /** task created -> first claim, over tasks claimed at all: median and p90 in ms. */
  time_to_first_claim: { median_ms: number | null; p90_ms: number | null; n: number };
  idle_fraction: { mean: number; max: number };
  lead_turns_per_completed_task: number | null;
  /** messages per completed task, by what they are: assignment, report, verdict, nudge, escalation, other. */
  messages_per_task: { assignment: number; report: number; verdict: number; nudge: number; escalation: number; other: number; total: number };
  stalls: { unowned_while_idle: number; waiting_on_verdict: number; lead_silent_with_work_unowned: number };
  wasted: { double_claims: number; redone: number };
  rework_rate: number | null;
  completed_tasks: number;
  /** Tasks whose pull request the tracker saw merged (#619): work that stayed, over the tasks merely marked done. */
  merged: number;
  /** Help that closed a loop (#396): requests made and resolved in the run. */
  help: { requests: number; resolved: number };
  /** Tasks that ended gave_up with no help request posted for them (#396): lower is better. */
  orphans: number;
  communication: number;
  parts: Record<string, number>;
};

const TASK = /task (\d+)/;
const taskId = (e: LogLine) => e.task_id ?? Number(TASK.exec(e.summary)?.[1] ?? NaN);
/** A hub notice to the human that asks something of it: a decision, a stalled or blocked run, a pause. */
const ASKS = /\?|decide|decision|answer|your answer|waiting for your|blocked|paused|stuck|stalled|may be stuck|failed|cancel|resume|raise the limits|cannot|could not|no agent|no turn|unowned|stall/i;
const isLeadName = (a: string | null) => !!a && /orchestrator|lead|-lead$/.test(a);
const pct = (xs: number[], p: number) => (xs.length ? xs[Math.min(xs.length - 1, Math.floor(p * xs.length))]! : null);
const median = (xs: number[]) => (xs.length ? (xs.length % 2 ? xs[(xs.length - 1) / 2]! : (xs[xs.length / 2 - 1]! + xs[xs.length / 2]!) / 2) : null);

/** Computes every metric from one run's event log, oldest first. `lead` names the orchestrator when the log cannot. */
export function computeMetrics(log: LogLine[], opts: { lead?: string | null } = {}): Metrics {
  const L = [...log].sort((a, b) => a.seq - b.seq);
  const t0 = L[0]?.at ?? 0, t1 = L.at(-1)?.at ?? t0;
  const agents = new Map<string, { first_at: number; last_at: number; busy: [number, number | null][]; pending: number; turns: number; open: number | null }>();
  const agentOf = (a: string) => {
    if (!agents.has(a)) agents.set(a, { first_at: t1, last_at: t0, busy: [], pending: 0, turns: 0, open: null });
    const x = agents.get(a)!;
    return x;
  };
  // The lead: named, or the agent that never took a task and turned the most.
  const claimers = new Set(L.filter((e) => e.kind === 'claim' || e.kind === 'dispatch').map((e) => e.agent));
  const turners = new Map<string, number>();
  for (const e of L) if (e.kind === 'turn' && /turn started/.test(e.summary) && e.agent) turners.set(e.agent, (turners.get(e.agent) ?? 0) + 1);
  const lead = opts.lead !== undefined ? opts.lead : [...turners].filter(([a]) => !claimers.has(a)).sort((a, b) => b[1] - a[1])[0]?.[0] ?? [...turners].filter(([a]) => isLeadName(a))[0]?.[0] ?? null;

  // Tasks: created, claimed (by whom, when), redone (retries), done.
  const tasks = new Map<number, Metrics['tasks'][number]>();
  for (const e of L) {
    if (e.kind === 'task' && /queued by/.test(e.summary)) { const id = taskId(e); tasks.set(id, { id, created_at: e.at, claimed_at: null, claimed_by: [], done_at: null, done: false, redone: 0 }); }
    const t = tasks.get(taskId(e));
    if (!t) continue;
    if ((e.kind === 'claim' || e.kind === 'dispatch') && e.agent) { if (!t.claimed_at) t.claimed_at = e.at; if (!t.claimed_by.includes(e.agent)) t.claimed_by.push(e.agent); }
    if (e.kind === 'retry' && /still open|requeued/.test(e.summary)) t.redone++;
    if (e.kind === 'result' && /done/.test(e.summary)) { t.done = true; t.done_at ??= e.at; }
  }
  const claimed = [...tasks.values()].filter((t) => t.claimed_at !== null).map((t) => t.claimed_at! - t.created_at).sort((a, b) => a - b);
  const completed = [...tasks.values()].filter((t) => t.done);
  // Merged work (#619): one `merged` event per task the tracker saw merged; the board counts the same tasks.
  const merged = new Set(log.filter((e) => e.kind === 'merged').map((e) => taskId(e)).filter((n) => !Number.isNaN(n))).size;
  const doubleClaims = [...tasks.values()].filter((t) => t.claimed_by.length > 1).length;
  const redone = [...tasks.values()].filter((t) => t.redone > 0).length;

  // Agents: lifetime, busy (turn started -> ended/failed), pending (a delivery to it until its next turn starts).
  for (const e of L) {
    if (e.kind === 'delivery') { const to = /to (\S+)/.exec(e.summary)?.[1]; if (to) { const a = agentOf(to); a.first_at = Math.min(a.first_at, e.at); a.last_at = Math.max(a.last_at, e.at); if (a.open === null && a.pending === 0) a.pending = e.at; } }
    if (e.kind !== 'turn' || !e.agent) continue;
    const a = agentOf(e.agent);
    a.first_at = Math.min(a.first_at, e.at); a.last_at = Math.max(a.last_at, e.at);
    if (/turn started/.test(e.summary)) { a.turns++; a.open = e.at; if (a.pending) { /* pending ends at this turn */ } }
    else if (a.open !== null) { a.busy.push([a.open, e.at]); a.open = null; }
  }
  const agentRows = [...agents].map(([name, a]) => {
    if (a.open !== null) a.busy.push([a.open, a.last_at]);
    const busy = a.busy.reduce((n, [s, e]) => n + ((e ?? a.last_at) - s), 0);
    // Pending input: from a delivery until the next turn start (or the agent's end), never counted twice.
    let pending = 0;
    for (const [s] of a.busy) if (a.pending && a.pending <= s) { pending += s - a.pending; a.pending = 0; }
    if (a.pending) pending += Math.max(0, a.last_at - a.pending);
    const life = a.last_at - a.first_at;
    return { name, first_at: a.first_at, last_at: a.last_at, busy_ms: busy, pending_ms: pending, idle_fraction: life > 0 ? Math.max(0, Math.min(1, 1 - (busy + pending) / life)) : 1, turns: a.turns };
  }).filter((x) => x.turns > 0); // only who took a turn is an agent; the human and the hub only send and receive
  const idleMean = agentRows.length ? agentRows.reduce((n, x) => n + x.idle_fraction, 0) / agentRows.length : 0;

  // Messages by what they are, read from the delivery line: who to whom, about which task, as a reply or not.
  // #433: a hub notice to the human that only tells is a report, not an escalation. An escalation asks something of
  // the human: a decision, a blocked or paused run, a stall. Telling a task ended is routine, and a routine notice
  // about a task that is done is not an escalation.
  const kinds = { assignment: 0, report: 0, verdict: 0, nudge: 0, escalation: 0, other: 0 };
  const askAt = new Map<number, number>(); // a question's message id is not in the log; a report to the lead at t
  let verdictWaits = 0;
  const finished = (id: number | null) => id !== null && tasks.get(id)?.done === true;
  for (const e of L) {
    if (e.kind !== 'delivery') continue;
    const to = /to (\S+)/.exec(e.summary)?.[1] ?? '';
    const reply = /\(reply/.test(e.summary);
    const aboutTask = /about task/.test(e.summary);
    if (e.agent === null || e.agent === 'hub') {
      if (to !== 'human') { kinds.nudge++; continue; }
      const routine = !ASKS.test(e.summary) && finished(e.task_id);
      if (routine) kinds.report++;
      else kinds.escalation++;
      continue;
    }
    if (e.agent === lead) kinds.assignment++;
    else if (reply) { kinds.verdict++; const since = askAt.get(e.task_id ?? -1); if (since !== undefined && e.at - since > 0) verdictWaits++; }
    else if (to === lead || to === 'human') { kinds.report++; if (e.task_id !== null) askAt.set(e.task_id, e.at); }
    else kinds.other++;
    void aboutTask;
  }
  const perTask = (n: number) => (completed.length ? n / completed.length : 0);

  // Stalls, as overlaps of intervals: a task unowned while some agent is idle (not in a turn, no pending input).
  type I = [number, number];
  const idleOf = (x: Metrics['agents'][number]): I[] => {
    const out: I[] = []; let t = x.first_at;
    for (const [s, e] of agents.get(x.name)!.busy) { if (s > t) out.push([t, s]); t = Math.max(t, e ?? x.last_at); }
    if (t < x.last_at) out.push([t, x.last_at]);
    return out;
  };
  // A stall is an overlap longer than STALL_MS: a hand-off of a second is not a lost hour.
  const STALL_MS = 5_000;
  const overlaps = (a: I, b: I) => Math.min(a[1], b[1]) - Math.max(a[0], b[0]) > STALL_MS;
  let unownedWhileIdle = 0, leadSilent = 0;
  for (const t of tasks.values()) {
    const unowned: I = [t.created_at, t.claimed_at ?? t1];
    if (agentRows.some((x) => idleOf(x).some((idle) => overlaps(unowned, idle)))) unownedWhileIdle++;
    if (lead) { const x = agentRows.find((a) => a.name === lead); if (x && idleOf(x).some((idle) => overlaps(unowned, idle))) leadSilent++; }
  }

  // Help (#396): the tasks a help request was posted for, and those that ended gave_up.
  const helpRequests = new Set(log.filter((e) => e.kind === 'help' && /^help request \d+ for task/.test(e.summary)).map((e) => taskId(e)));
  const gaveUp = new Set(log.filter((e) => e.kind === 'result' && /gave_up/.test(e.summary)).map((e) => taskId(e)));
  // The lead's turns per completed task: turns by the lead over completed tasks.
  const leadTurns = lead ? turners.get(lead) ?? 0 : 0;
  const leadPerTask = completed.length ? leadTurns / completed.length : null;
  const rework = completed.length ? [...tasks.values()].filter((t) => t.redone > 0 && t.done).length / completed.length : null;

  const parts = {
    time_to_first_claim: claimed.length ? Math.min(1, median(claimed)! / 60_000) : 0, // 1 at a minute
    idle_fraction: idleMean,
    lead_turns_per_task: leadPerTask === null ? 0 : Math.min(1, leadPerTask / 2), // 1 at two lead turns per task
    messages_per_task: Math.min(1, (kinds.assignment + kinds.report + kinds.verdict + kinds.nudge + kinds.escalation + kinds.other) / Math.max(1, completed.length) / 10), // 1 at ten per task
    stalls: Math.min(1, (unownedWhileIdle + verdictWaits + leadSilent) / Math.max(1, tasks.size)),
    wasted: Math.min(1, (doubleClaims + redone) / Math.max(1, tasks.size)),
    rework: rework ?? 0,
  };
  const communication = Math.max(0, Math.min(100, Math.round(100 - Object.entries(SCORE.weights).reduce((n, [k, w]) => n + w * 100 * (parts[k as keyof typeof parts] ?? 0), 0))));
  return {
    tasks: [...tasks.values()], agents: agentRows, lead,
    time_to_first_claim: { median_ms: median(claimed), p90_ms: pct(claimed, 0.9), n: claimed.length },
    idle_fraction: { mean: idleMean, max: agentRows.length ? Math.max(...agentRows.map((x) => x.idle_fraction)) : 0 },
    lead_turns_per_completed_task: leadPerTask, messages_per_task: { ...kinds, total: perTask(kinds.assignment + kinds.report + kinds.verdict + kinds.nudge + kinds.escalation + kinds.other) },
    stalls: { unowned_while_idle: unownedWhileIdle, waiting_on_verdict: verdictWaits, lead_silent_with_work_unowned: leadSilent },
    wasted: { double_claims: doubleClaims, redone }, rework_rate: rework, completed_tasks: completed.length, merged, communication, parts,
    help: { requests: helpRequests.size, resolved: new Set(log.filter((e) => e.kind === 'help' && /resolved/.test(e.summary)).map((e) => taskId(e))).size },
    orphans: [...tasks.values()].filter((t) => !t.done && gaveUp.has(t.id) && !helpRequests.has(t.id)).length,
  };
}

/** How the communication score is built: 100 minus the weighted parts, each scaled 0 to 1 by the bound in `parts`. */
export const SCORE = {
  weights: { time_to_first_claim: 0.15, idle_fraction: 0.1, lead_turns_per_task: 0.25, messages_per_task: 0.15, stalls: 0.2, wasted: 0.1, rework: 0.05 },
  bounds: { time_to_first_claim: '1 at a minute from creation to first claim', idle_fraction: 'the mean share of an agent\'s life with no turn and no pending input', lead_turns_per_task: '1 at two lead turns per completed task',
    messages_per_task: '1 at ten messages per completed task', stalls: '1 when every task stalled once (unowned while an agent was idle, a report waiting for a verdict, a lead idle while work was unowned)',
    wasted: '1 when every task was claimed twice or redone', rework: 'the share of completed tasks that needed another round' },
} as const;

// --- Merged-and-green per dollar (#480) ---
/** One task as the harness saw it: `ok` is check.sh on the worker's final tree, `merged_ok` the same check on the run's merged tree (null: not checked). */
export type GreenTask = { task: string; ok: boolean; merged_ok: boolean | null };
export type MergeGreen = {
  tasks: number;
  /** Tasks green on their own tree and on the merged tree. */
  merged_green: number;
  /** Tasks whose merged tree was not checked (a real-VM run): they count as not merged. */
  not_checked: number;
} & CallCost & { per_dollar: number | null };
/**
 * The product owner's value metric: how many tasks survive being merged, per dollar spent. The numerator needs both
 * checks; the denominator follows the metering records and is null, with the reason, when it is unknown.
 */
export function mergedGreen(tasks: GreenTask[], calls: MeteredCall[]): MergeGreen {
  const cost = costOfCalls(calls);
  const merged_green = tasks.filter((t) => t.ok && t.merged_ok === true).length;
  return { tasks: tasks.length, merged_green, not_checked: tasks.filter((t) => t.merged_ok === null).length, ...cost, per_dollar: perDollar(merged_green, cost) };
}
/** One line, for a summary: the count, the rate, or why there is none. */
export function mergeGreenLine(g: MergeGreen): string {
  return `${g.merged_green} of ${g.tasks} tasks merged-and-green, ${g.per_dollar === null ? `no per-dollar figure (${g.note || 'no cost'})` : `${g.per_dollar.toFixed(2)} per dollar ($${g.cost_usd!.toFixed(4)})`}`
  + (g.not_checked ? `; ${g.not_checked} not checked on a merged tree` : '');
}

// --- Merged per dollar (#619) ---
/** Merged tasks per dollar spent (#619), the number the owner ranks a team by. */
export type MergedPerDollar = { merged: number } & CallCost & { per_dollar: number | null };
/**
 * The owner's value metric (#619): the tasks the tracker saw merged, over the meter's cost. Unlike mergedGreen
 * (#480) it needs no check on a merged tree; `per_dollar` is null, with the reason, when the cost is unknown.
 */
export function mergedPerDollar(merged: number, calls: MeteredCall[]): MergedPerDollar {
  const cost = costOfCalls(calls);
  return { merged, ...cost, per_dollar: perDollar(merged, cost) };
}

/** The table `npm run eval -- --run <file>` prints. */
export function metricsTable(m: Metrics): string {
  const f = (ms: number | null) => (ms === null ? '-' : `${(ms / 1000).toFixed(1)} s`);
  return [
    `communication score: ${m.communication} / 100   (lead: ${m.lead ?? 'none'}; tasks: ${m.tasks.length}, completed: ${m.completed_tasks})`,
    `merged:               ${m.merged} task${m.merged === 1 ? '' : 's'} merged (work that stayed)`,
    `time to first claim:  median ${f(m.time_to_first_claim.median_ms)}, p90 ${f(m.time_to_first_claim.p90_ms)} over ${m.time_to_first_claim.n} claims`,
    `idle fraction:        mean ${(m.idle_fraction.mean * 100).toFixed(0)}%, max ${(m.idle_fraction.max * 100).toFixed(0)}%  (${m.agents.map((a) => `${a.name} ${(a.idle_fraction * 100).toFixed(0)}%`).join(', ')})`,
    `lead turns per task:  ${m.lead_turns_per_completed_task === null ? '-' : m.lead_turns_per_completed_task.toFixed(2)}`,
    `messages per task:    ${m.messages_per_task.total.toFixed(2)}  (assignment ${m.messages_per_task.assignment}, report ${m.messages_per_task.report}, verdict ${m.messages_per_task.verdict}, nudge ${m.messages_per_task.nudge}, escalation ${m.messages_per_task.escalation}, other ${m.messages_per_task.other})`,
    `stalls:               unowned while an agent idle ${m.stalls.unowned_while_idle}; waiting on a verdict ${m.stalls.waiting_on_verdict}; lead silent with work unowned ${m.stalls.lead_silent_with_work_unowned}`,
    `wasted work:          double claims ${m.wasted.double_claims}; redone ${m.wasted.redone}`,
    `rework rate:          ${m.rework_rate === null ? '-' : (m.rework_rate * 100).toFixed(0) + '%'}`,
    `help requests:        ${m.help.requests} made, ${m.help.resolved} resolved`,
    `orphans:              ${m.orphans} task${m.orphans === 1 ? '' : 's'} gave up with no help request`,
    `parts (0 to 1):       ${Object.entries(m.parts).map(([k, v]) => `${k} ${v.toFixed(2)}`).join(', ')}`,
  ].join('\n');
}

/** `npm run eval -- --run <run-N.events.json | metrics file>`: prints the table and writes metrics.json next to the log. */
export function scoreRunFile(file: string, out = true): Metrics {
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as { log?: LogLine[]; event_log?: LogEvent[] } | LogLine[];
  const log = Array.isArray(parsed) ? parsed : parsed.log ?? (parsed as { event_log: LogLine[] }).event_log;
  if (!Array.isArray(log)) throw new Error(`${file}: no "log" array in it; the harness writes run-N.events.json with one`);
  const m = computeMetrics(log);
  writeFileSync(file.replace(/\.events\.json$|\.json$/, '') + '.metrics.json', JSON.stringify(m, null, 2) + '\n');
  if (out) console.log(metricsTable(m));
  return m;
}
type LogEvent = LogLine;
