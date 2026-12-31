// A redacted export of one goal run, for sharing outside the hub (#71, last criterion).
// What leaves the database: structure and numbers. Step and task ids, states, times, turns, message counts and
// sizes, commits. The goal and the titles stay, as one scrubbed line each, because a timeline cannot be read
// without them. What never leaves: message bodies, task specs and summaries, step specs, outputs, questions and
// answers, note bodies. Usage and cost are not measured by the hub, so the export says unknown, not a guess.
import { oneLine } from './format.ts';
import type { Step, Store } from './store.ts';

export type ExportTask = {
  id: number; step: number | null; fix_for_step: number | null; role: string | null; owner: string | null; status: string; outcome: string | null;
  attempts: number; depends_on: number[]; commit: string | null; turns: number; active_ms: number | null; wall_ms: number | null; finished_at: number | null;
};
export type ExportEvent =
  | { at: number; type: 'run_created' }
  | { at: number; type: 'turn_started' | 'turn_ended'; task: number; agent: string; harness: string }
  | { at: number; type: 'task_finished'; task: number; outcome: string }
  | { at: number; type: 'step_changed'; step: number; status: string }
  | { at: number; type: 'message'; from: string; to: string; task: number | null; characters: number; reply: boolean; urgent: boolean; delivery_ms: number | null };
export type RunExport = {
  format: 'agentbox-run-export';
  version: 1;
  exported_at: number;
  redacted: true;
  redaction: string;
  run: { id: number; goal: string; status: string; plan_version: number; created_by: string; created_at: number; result: string | null };
  steps: { n: number; kind: string; title: string; role: string | null; status: string; depends_on: number[]; task: number | null; fix_task: number | null;
    attempts: number; fixes: number; max_fixes: number; wait_seconds: number | null; commit: string | null; asked_at: number | null; wake_at: number | null; updated_at: number }[];
  tasks: ExportTask[];
  /** One line per thing that happened, oldest first. No payload, only who, what, when and how large.
   * Message times are kept to the second, so one sent in the second a run began can sort before its start. */
  timeline: ExportEvent[];
  agents: { name: string; role: string | null; turns: number; active_ms: number }[];
  communication: { messages: number; characters: number; by_kind: Record<string, number>; urgent_delivery_ms: { median: number | null; max: number | null } };
  spend: { turns: number; active_ms: number; wall_ms: number | null; by_harness: Record<string, { turns: number; active_ms: number }>;
    usage: null; cost: null; unknown_because: string };
};

/** The most a kept text is cut to. Titles and the goal are shown, not reproduced. */
export const EXPORT_TEXT = 200;

/**
 * Free text as one line, without anything that looks like a credential: bearer and JWT tokens, the prefixes the
 * common providers use, long hex runs (a plain word such as "skillful_worker" is left alone), and the value after "token =", "api_key:" and the like. Defence in depth:
 * the hub stores no secret value, but an agent may paste one into a title.
 */
export function scrub(text: string): string {
  return scrubSecrets(oneLine(text)).slice(0, EXPORT_TEXT);
}

/** The credential replacements of `scrub`, on text of any length and shape. Used for trace exports, which keep bodies. */
export function scrubSecrets(text: string): string {
  return text
    .replace(/\b(?:sk|pk|ghp|gho|ghu|ghs|ghr|xox[abp]|hf|glpat|npm)-[A-Za-z0-9_\-]{8,}|\b(?:AKIA|ASIA|AIza)[A-Za-z0-9_\-]{12,}/g, '[token]')
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}/g, '[token]')
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/g, '[jwt]')
    .replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [token]')
    .replace(/\b((?:api[_-]?key|token|secret|password|passwd|authorization)\s*[:=]\s*)\S+/gi, '$1[hidden]')
    .replace(/[a-f0-9]{32,}/gi, (hex) => (/^[0-9]+$/.test(hex) ? hex : '[hex]'));
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)]! : null;
};

/** The export of one run, from the database alone: the hub need not be running. Unknown runs are refused. */
export function exportRun(store: Store, runId: number): RunExport {
  const run = store.getRun(runId);
  if (!run) throw new Error(`No run ${runId}.`);
  const steps = store.runSteps(runId).map(({ depends_on, ...s }): Step & { depends_on: number[] } => ({ ...s, depends_on: JSON.parse(depends_on) }));
  const stepOf = new Map<number, { n: number; fix: boolean }>();
  for (const s of steps) {
    if (s.task_id !== null) stepOf.set(s.task_id, { n: s.n, fix: false });
    if (s.fix_task_id !== null) stepOf.set(s.fix_task_id, { n: s.n, fix: true });
  }
  const taskIds = [...stepOf.keys()];
  const metrics = new Map(store.taskMetrics().filter((m) => stepOf.has(m.task_id)).map((m) => [m.task_id, m]));
  const tasks = store.tasksByIds(taskIds);
  const turns = store.taskTurnsOf(taskIds);
  // The run's agents: those that own or are pinned to one of its tasks, and those that spent a turn on one.
  const agents = [...new Set([...tasks.flatMap((t) => [t.owner, t.assignee]), ...turns.map((t) => t.agent)].filter((a): a is string => a !== null))];
  const messages = store.messagesAbout(taskIds, agents);
  const finished = store.outcomesOf(taskIds);

  const timeline: ExportEvent[] = [{ at: run.created_at, type: 'run_created' }];
  for (const t of turns) {
    timeline.push({ at: t.started_at, type: 'turn_started', task: t.task_id, agent: t.agent, harness: t.harness });
    timeline.push({ at: t.ended_at, type: 'turn_ended', task: t.task_id, agent: t.agent, harness: t.harness });
  }
  for (const [task, { outcome, finished_at }] of finished) timeline.push({ at: finished_at, type: 'task_finished', task, outcome });
  for (const s of steps) timeline.push({ at: s.updated_at, type: 'step_changed', step: s.n, status: s.status });
  for (const m of messages) {
    timeline.push({ at: m.created_at * 1000, type: 'message', from: m.sender, to: m.recipient, task: m.task_id, characters: m.characters,
      reply: m.reply_to !== null, urgent: m.urgent === 1, delivery_ms: m.sent_ms !== null && m.delivered_ms !== null ? Math.max(0, m.delivered_ms - m.sent_ms) : null });
  }
  timeline.sort((a, b) => a.at - b.at);

  const byAgent = new Map<string, { name: string; role: string | null; turns: number; active_ms: number }>();
  const byHarness: Record<string, { turns: number; active_ms: number }> = {};
  let active = 0;
  for (const t of turns) {
    const ms = Math.max(0, t.ended_at - t.started_at);
    active += ms;
    const a = byAgent.get(t.agent) ?? { name: t.agent, role: tasks.find((x) => x.owner === t.agent)?.role ?? null, turns: 0, active_ms: 0 };
    a.turns++; a.active_ms += ms;
    byAgent.set(t.agent, a);
    const h = byHarness[t.harness] ??= { turns: 0, active_ms: 0 };
    h.turns++; h.active_ms += ms;
  }
  const kind = (m: { sender: string; recipient: string }) => m.sender === 'human' ? 'human_to_agent' : m.recipient === 'human' ? 'agent_to_human'
    : m.sender === 'hub' ? 'hub_to_agent' : 'agent_to_agent';
  const byKind: Record<string, number> = {};
  for (const m of messages) byKind[kind(m)] = (byKind[kind(m)] ?? 0) + 1;
  const deliveries = messages.flatMap((m) => (m.sent_ms !== null && m.delivered_ms !== null ? [Math.max(0, m.delivered_ms - m.sent_ms)] : []));

  const walls = [...metrics.values()].flatMap((m) => (m.wall_ms === null ? [] : [m.wall_ms]));
  return {
    format: 'agentbox-run-export', version: 1, exported_at: Date.now(), redacted: true,
    redaction: 'Message bodies, task specs and summaries, step specs, outputs, questions and answers are left out. The goal and titles are kept as one line, cut to '
      + `${EXPORT_TEXT} characters, with anything that looks like a credential replaced. Usage and cost are unknown: the hub measures time only.`,
    run: { id: run.id, goal: scrub(run.goal), status: run.status, plan_version: run.version, created_by: run.created_by, created_at: run.created_at, result: run.result },
    steps: steps.map((s) => ({ n: s.n, kind: s.kind, title: scrub(s.title), role: s.role, status: s.status, depends_on: s.depends_on, task: s.task_id, fix_task: s.fix_task_id,
      attempts: s.attempts, fixes: s.fixes, max_fixes: s.max_fixes, wait_seconds: s.wait_seconds, commit: s.commit_sha, asked_at: s.asked_at, wake_at: s.wake_at, updated_at: s.updated_at })),
    tasks: tasks.map(({ spec: _spec, summary: _summary, title: _title, ...t }): ExportTask => {
      const m = metrics.get(t.id);
      return { id: t.id, step: stepOf.get(t.id)!.n, fix_for_step: stepOf.get(t.id)!.fix ? stepOf.get(t.id)!.n : null, role: t.role, owner: t.owner, status: t.status,
        outcome: finished.get(t.id)?.outcome ?? null, attempts: t.attempts, depends_on: store.dependencies(t.id).map((d) => d.id), commit: t.commit_sha,
        turns: m?.turns ?? 0, active_ms: m?.active_ms ?? null, wall_ms: m?.wall_ms ?? null, finished_at: finished.get(t.id)?.finished_at ?? null };
    }),
    timeline,
    agents: [...byAgent.values()].sort((a, b) => a.name.localeCompare(b.name)),
    communication: { messages: messages.length, characters: messages.reduce((n, m) => n + m.characters, 0), by_kind: byKind,
      urgent_delivery_ms: { median: median(deliveries), max: deliveries.length ? Math.max(...deliveries) : null } },
    spend: { turns: turns.length, active_ms: active, wall_ms: walls.length ? walls.reduce((a, b) => a + b, 0) : null, by_harness: byHarness,
      usage: null, cost: null, unknown_because: 'The hub records turn time per task and harness; it does not read usage or prices from any provider.' },
  };
}

/** The export as text, ready for a file. */
export const exportRunJson = (store: Store, runId: number) => JSON.stringify(exportRun(store, runId), null, 2) + '\n';