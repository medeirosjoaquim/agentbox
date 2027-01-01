// One board read (#278, from the design in #276): where every open task is, what is stalled and why, and what the
// team has recorded, in one plain-text view. State lives here; mail and rooms are conversation.
// Read-only, from the database alone: the CLI works while the hub is down (it then cannot see what agents are doing,
// and says so), the agent tool and the human's MCP client show the same text.
import { boardLine, busHealth, DEFAULT_BUS, type Bus } from './health.ts';
import type { Store, Task, WorkerState } from './store.ts';
import { describeCoordination } from './coordination.ts';
import { attemptLine } from './runner.ts';
import { prLabel, taskState } from './store.ts';
import { resolverLines } from './address-render.ts';

export type BoardOptions = {
  /** A claim older than this, with the task still open, is stalled. The hub's turnTimeoutMs. */
  stalledMs: number;
  /** How many note titles to show. */
  notes: number;
  /** Verification runs right now, as only the running hub knows them; omitted when it is not asked. */
  verify?: { running: number; waiting: number; budget: number };
  /** The lead's line, from `leadStatus`; omitted when there is no lead. */
  lead?: LeadStatus;
  /** #319: each agent's delivery mode (as `modeOf` names it) and the open runs with their topology. Omitted: the section is left out. */
  communication?: { agents: { name: string; mode: string }[]; runs: { id: number; goal: string; topology: string }[] };
  /** #398: when given, a human wait the scheduler nudged is listed as stalled, whatever the claim limit (the nudge event, read from the log, is what counts). */
  humanNudgeMs?: number;
  /** #481: the one-line diff summary of each finished task (files, +/−), from the mirror. Omitted: no diff shown. */
  diffs?: Map<number, string>;
  /** #603: the members the RESOLVER section knows (agents and bots) and the coop: fan-out limit. */
  resolverMembers?: string[];
  maxCoopFanout?: number;
};
/** How a delivery mode is named on the board: the task's coordination block wins over the profile; none means mail as before. */
export const DELIVERY_TEXT: Record<string, string> = { midturn: 'midturn', turn_boundary: 'turn_boundary', pull: 'pull' };
export function modeName(task: { coordination: { delivery?: string } | null } | undefined, profileDelivery: string | undefined): string {
  const mode = task?.coordination?.delivery ?? profileDelivery;
  return mode ? `${DELIVERY_TEXT[mode] ?? mode}${task?.coordination?.delivery ? ' (task)' : ' (profile)'}` : 'default';
}

/** The lead (orchestrator), watched: `active` within a minute of its last turn, `idle` after that, `dead` past the stall limit. */
export type LeadStatus = { name: string; state: 'active' | 'idle' | 'dead'; idleMs: number | null; lastTurn: number | null; unowned: number; pending: number };
/** `stalledMs` is `lead.stallMinutes`. Idleness counts from the lead's last turn, in the database, so the hub and the CLI agree. */
export function leadStatus(store: Store, name: string, opts: { stalledMs: number }, now = Date.now()): LeadStatus {
  const lastTurn = store.lastTurnStart(name);
  const since = lastTurn;
  const idleMs = since === null ? null : Math.max(0, now - since);
  const state = idleMs === null ? 'active' : idleMs > opts.stalledMs ? 'dead' : idleMs > 60_000 ? 'idle' : 'active';
  const open = store.tasks().filter((t) => t.status !== 'done' && t.status !== 'failed');
  return { name, state, idleMs, lastTurn, unowned: open.filter((t) => !t.owner && !t.waiting_on).length, pending: store.unreadCount(name) };
}
/** `lead: active`, `lead: idle 12m`, or `lead: dead 40m without a turn`, with what waits for it. */
export function leadLine(l: LeadStatus) {
  const for_ = age(0, l.idleMs!); // `age` takes a timestamp, so from time 0
  const head = l.state === 'dead' ? `dead, ${for_} without a turn` : l.state === 'idle' ? `idle ${for_}` : 'active';
  return `LEAD ${l.name}: ${head}; ${l.unowned} unowned task${l.unowned === 1 ? '' : 's'}, ${l.pending} message${l.pending === 1 ? '' : 's'} to act on.`;
}

export type BoardSection = { title: string; lines: string[] };
export type Board = { header: string[]; sections: BoardSection[]; counts: { open: number; unowned: number; claimed: number; stalled: number; merged: number; findings: number; notes: number; decisions: number } };

/** `5m`, `2h`, `3d`: an age in one short word. */
export const age = (ms: number | null, now: number): string => {
  if (ms === null) return 'not started';
  const s = Math.max(0, Math.floor((now - ms) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
  return `${Math.floor(s / 86_400)}d`;
};

const when = (s: number | null) => (s === null ? '' : new Date(s).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' }));

/** The moment a task was claimed: its first turn, else its claim, else when it began waiting, else null. */
function claimedAt(store: Store, t: Task): number | null {
  const turn = store.firstTurnOf(t.id);
  return turn ?? t.claimed_at ?? t.waiting_since;
}

/**
 * The board. Every open task is in exactly one of UNOWNED, CLAIMED or STALLED: a task with an owner is CLAIMED unless
 * its claim is past the limit; a task without one is UNOWNED when its dependencies are done and an agent has the
 * role, and STALLED otherwise, with the reason on the line.
 */
export function board(store: Store, workers: WorkerState[], harnesses: string[], opts: BoardOptions & { bus?: Bus }, now = Date.now()): Board {
  const bus = opts.bus ?? DEFAULT_BUS;
  const ctx = store.blockerContext(workers, harnesses);
  const open = store.tasks().filter((t) => t.status !== 'done' && t.status !== 'failed').sort((a, b) => b.id - a.id);
  // Tasks the tracker decided on (#619): merged or closed unmerged, shown with their state, never in the open counts.
  const merged = store.mergedTasks();
  const unowned: string[] = [], claimed: string[] = [], stalled: string[] = [];
  for (const t of open) {
    const deps = ctx.deps.get(t.id) ?? [];
    const depsNotDone = deps.filter((d) => d.status !== 'done');
    const withRole = workers.filter((w) => w.role === t.role);
    // From the CLI the agents' state is unknown: only a role nobody has at all counts as missing.
    const roleMissing = !withRole.length;
    // A task pinned to a team (#475) is gone only when no configured agent is a member any more.
    const assigneeGone = !!t.assignee && !(t.assignee.startsWith('team:') ? workers.some((w) => store.assigneeAllows(t.assignee, w.name)) : workers.some((w) => w.name === t.assignee));
    const at = claimedAt(store, t);
    const since = at === null ? '' : `, claimed ${age(at, now)} ago`;
    if (t.owner) {
      const slow = at !== null && now - at > opts.stalledMs;
      const waits = t.status === 'waiting' ? `, waiting for ${t.waiting_on}${t.waiting_since ? ` since ${age(t.waiting_since, now)} ago` : ''}` : '';
      const nudged = t.status === 'waiting' && t.waiting_on === 'human' && opts.humanNudgeMs !== undefined && t.waiting_since !== null && store.eventSince('nudge', t.id, t.waiting_since); // said by the scheduler, on its boundary
      if (nudged) stalled.push(`#${t.id} "${t.title}" (${t.role}): ${t.owner} has waited ${age(t.waiting_since!, now)} for the human's answer (nudged). Reply: npm run cli -- send ${t.owner} --reply ${t.waiting_for} <text>`);
      else if (slow || (t.status === 'waiting' && t.waiting_since !== null && now - t.waiting_since > opts.stalledMs)) {
        stalled.push(`#${t.id} "${t.title}" (${t.role}): ${t.owner} has held it for ${age(at, now)}${waits}, past the limit of ${age(opts.stalledMs, 0)}. Ask ${t.owner}, or cancel and requeue.`);
      } else claimed.push(`#${t.id} "${t.title}" (${t.role})${t.coordination ? ` [${describeCoordination(t.coordination)}]` : ''}: ${t.owner}, ${t.status}${since}${waits}${t.needs ? `; needs: ${t.needs}` : ''}`);
      continue;
    }
    if (depsNotDone.length) {
      stalled.push(`#${t.id} "${t.title}" (${t.role}) waits for ${depsNotDone.map((d) => `#${d.id} (${d.status}${d.owner ? `, ${d.owner}` : ''})`).join(', ')}. Retry or finish that first.`);
    } else if (assigneeGone) {
      stalled.push(`#${t.id} "${t.title}" (${t.role}) is pinned to ${t.assignee}, which is gone. Cancel it and queue it for the role.`);
    } else if (roleMissing) {
      stalled.push(`#${t.id} "${t.title}" (${t.role}): no agent has the role. Spawn one.`);
    } else unowned.push(`#${t.id} "${t.title}" (${t.role})${t.coordination ? ` [${describeCoordination(t.coordination)}]` : ''}${t.assignee ? `, for ${t.assignee}` : ''}${t.needs ? `; needs: ${t.needs}` : ''}: ready to claim`);
  }
  const findings = store.activeFindings();
  const notes = store.noteTitles(opts.notes);
  const decisions = store.decisions();
  const busLine = boardLine(busHealth(store, bus, now));
  // #481: the three most recent finished tasks, each with title, agent, outcome, PR link, diff summary and link to the task.
  const taskById = new Map(store.tasks().map((t) => [t.id, t]));
  const lastResults = store.lastOutcomes(3).map((o) => {
    const t = taskById.get(o.task_id);
    const pr = store.prOf(o.task_id);
    const diff = opts.diffs?.get(o.task_id);
    return {
      id: o.task_id, title: t?.title ?? `task ${o.task_id}`,
      agent: t?.owner ?? t?.created_by ?? '?', outcome: o.outcome ?? 'done',
      pr: pr?.url ? prLabel(pr.url) : pr?.branch ? `branch ${pr.branch}` : null,
      diff: diff ?? null,
    };
  });
  // Who is woken by events (#314) and who reads on their next turn.
  const subs = store.eventSubs();
  const named = [...new Set([...workers.map((w) => w.name), ...subs.keys()])].sort();
  const push = named.filter((n) => (subs.get(n) ?? []).length), pull = named.filter((n) => !(subs.get(n) ?? []).length);
  const spend = store.spendLine();
  const durable = store.durablePendingAll();
  const resolver = resolverLines(store, opts.resolverMembers ?? [...new Set(workers.map((w) => w.name))], opts.maxCoopFanout ?? 20);
  const section = (title: string, lines: string[]) => ({ title: `${title} (${lines.length})`, lines });
  return {
    counts: { open: open.length, unowned: unowned.length, claimed: claimed.length, stalled: stalled.length, merged: merged.filter((t) => t.merged_at !== null).length, findings: findings.length, notes: notes.length, decisions: decisions.length },
    header: [
      `BOARD: ${open.length} open task${open.length === 1 ? '' : 's'}: ${unowned.length} unowned, ${claimed.length} claimed, ${stalled.length} stalled; `
        + `${findings.length} active finding${findings.length === 1 ? '' : 's'}, ${notes.length} newest notes, ${decisions.length} decision${decisions.length === 1 ? '' : 's'}.`,
      ...(opts.lead ? [leadLine(opts.lead)] : []),
      ...durable.map((d) => `DURABLE: ${d.agent}: ${d.pending} pending run${d.pending === 1 ? '' : 's'}${d.oldest_at !== null ? ` (oldest ${age(d.oldest_at, now)})` : ''}`),
      ...(spend ? [spend] : []),
      // Team budget info (#440): show active team budgets
      ...store.teams().filter((t) => t.state !== 'dissolved').map((t) => {
        const budget = store.getTeamBudget(t.name);
        if (!budget) return null;
        const turns = budget.turns_limit !== null && budget.turns_limit !== undefined ? `${budget.turns_limit}/h` : 'unlimited';
        const cost = budget.cost_limit !== null && budget.cost_limit !== undefined ? `$${budget.cost_limit.toFixed(2)}` : 'unlimited';
        return `TEAM BUDGET: ${t.name} — ${turns} turns, ${cost} cost`;
      }).filter((line): line is string => line !== null),
      busLine,
      `Push (woken by events): ${push.length ? push.map((n) => `${n} [${(subs.get(n) ?? []).join(', ')}]`).join(', ') : 'none'}. Pull (next turn): ${pull.length ? pull.join(', ') : 'none'}.`,
      ...(workers.some((w) => w.state === 'unknown') ? ['Agent states are not known here (the hub is not asked); only a role nobody has counts as missing.'] : []),
      opts.verify ? `VERIFY RUNS: ${opts.verify.running} running, ${opts.verify.waiting} waiting (budget ${opts.verify.budget}).`
        : 'VERIFY RUNS: known to the running hub only (npm run cli -- status).',
    ],
    sections: [
      section('UNOWNED', unowned),
      section('OFFERS AND HELP', [
        ...store.offers().map((o) => `#${o.task_id}: offer by ${o.agent}${o.capability ? ` (${o.capability})` : ''}${o.note ? `: ${o.note}` : ''}`),
        ...store.helpRequests().filter((h) => h.taken_by === null && h.resolved_at === null).map((h) => `#${h.task_id}: help request ${h.id} by ${h.by}: ${h.what}`),
      ...store.helpRequests().filter((h) => h.taken_by !== null && h.resolved_at === null).map((h) => `#${h.task_id}: help request ${h.id} by ${h.by} taken by ${h.taken_by}`),
      ]),
      section('ROSTER', store.roster().map((r) => `${r.agent}: ${r.free ? 'free' : 'busy'}, can do ${r.can.join(', ')}${r.helped ? `, helped ${r.helped}` : ''}${r.note ? `: ${r.note}` : ''}`)),
      section('TEAMS', store.teams().filter((t) => t.state !== 'dissolved').map((t) => {
        const members = store.teamMembers(t.id).map((m) => `${m.agent} (${m.role})`).join(', ') || 'none';
        const teamTasks = open.filter((task) => task.owner === t.name);
        const teamOpen = teamTasks.length;
        const stalledCount = teamTasks.filter((task) => { const at = claimedAt(store, task); return at !== null && now - at > opts.stalledMs; }).length;
        return `${t.name} [${t.state}]${t.lead ? ` lead ${t.lead}` : ''}: ${t.aim} — members: ${members}; ${teamOpen} open${stalledCount ? `, ${stalledCount} stalled` : ''}`;
      })),
      section('RESOLVER', resolver), // what each address means right now (#603)
      section('PAUSED', store.pausedAgents().map((p) => `${p.name}${p.pause_reason ? `: ${p.pause_reason}` : ''}`)), // who is paused, and why (#576)
      section('CLAIMED', claimed),
      section('STALLED', stalled),
      section('MERGED', merged.map((t) => `#${t.id} "${t.title}": ${t.owner ?? t.created_by}, ${taskState(t)}${t.merged_at !== null ? ` ${age(t.merged_at, now)} ago` : ''}`)),
      // The runner's last attempt per agent (#558): why it ended, after how long, and what it used.
      section('ATTEMPTS', workers.flatMap((x) => (x.last_attempt ? [attemptLine(x.last_attempt, x.name)] : []))),
      section('FINDINGS', findings.map((f) => `#${f.id} by ${f.author}${f.task_id ? ` (task ${f.task_id})` : ''}: ${f.topic}`)),
      section('NOTES', notes.map((n) => `#${n.id} by ${n.author}: ${n.title}`)),
      section('DECISIONS', decisions.map((d) => `${when(d.at)} ${d.by}: ${d.text}`)),
      section('LAST RESULTS', lastResults.map((r) => `#${r.id} "${r.title}": ${r.agent}, ${r.outcome}${r.pr ? `, ${r.pr}` : ''}${r.diff ? ` — ${r.diff}` : ''}. Full diff: task ${r.id}.`)),
      ...(opts.communication ? [section('COMMUNICATION', [
        ...opts.communication.agents.map((a) => `${a.name}: delivery ${a.mode}`),
        ...opts.communication.runs.map((r) => `run ${r.id} "${r.goal}": topology ${r.topology}`),
      ])] : []),
    ],
  };
}

/** The board as plain text, newest first within each section. */
export function boardText(b: Board): string {
  return [b.header.join('\n'), ...b.sections.flatMap((s) => [`\n${s.title}`, ...(s.lines.length ? s.lines.map((l) => `  ${l}`) : ['  none'])])].join('\n');
}

/** One call for callers that have only the store and a config: workers come from the config with unknown state. */
export function boardFrom(store: Store, cfg: { agents: { name: string; role: string; orchestrator?: boolean; profile?: string }[]; bots?: { name: string }[]; profiles?: Record<string, { delivery?: string }>; harnesses: Record<string, unknown>; turnTimeoutMs: number; maxCoopFanout?: number; lead?: { stallMinutes: number } }, opts?: Partial<BoardOptions>) {
  const workers: WorkerState[] = cfg.agents.map((a) => ({ name: a.name, role: a.role, state: 'unknown' as const }));
  const lead = cfg.agents.find((a) => a.orchestrator);
  const communication = cfg.profiles ? {
    agents: cfg.agents.map((a) => ({ name: a.name, mode: modeName(store.currentTask(a.name), a.profile ? cfg.profiles?.[a.profile]?.delivery : undefined) })),
    runs: store.openRuns().map((r) => ({ id: r.id, goal: r.goal, topology: r.topology })),
  } : undefined;
  const resolverMembers = [...cfg.agents.map((a) => a.name), ...(cfg.bots ?? []).map((b) => b.name)];
  return board(store, workers, Object.keys(cfg.harnesses), { stalledMs: cfg.turnTimeoutMs, notes: 20, humanNudgeMs: (cfg as { humanNudgeMs?: number }).humanNudgeMs, resolverMembers, maxCoopFanout: cfg.maxCoopFanout, ...(lead ? { lead: leadStatus(store, lead.name, { stalledMs: (cfg.lead?.stallMinutes ?? 15) * 60_000 }) } : {}), ...(communication ? { communication } : {}), ...opts });
}