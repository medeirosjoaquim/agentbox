// Traces for AutoSaddler (epic #370, #372): one hub run as AutoSaddler would trace it, read from the database alone.
//
// What comes out, under one directory:
// - `cases.json`: one case per task of the run, with the turns that worked on it (its own and those of its review)
//   and, for a reviewed task, the verdict message linked by id;
// - `sessions/<id>.json`: one session per agent turn: the system prompt and the tool calls with their inputs and
//   outputs when the metering kept the raw model calls, every message the agent sent or received, and the
//   communication events (claim, mail delivered, verdict, stall, escalation) that fell inside the turn;
// - `traces/<case>.json`: the normalized trace AutoSaddler's evidence builder reads: `interactions` (each with an
//   `agent_id`), `usage` per agent, and `trace_digests` of the session files;
// - `manifest.json`: what was exported, from which run, and how it was redacted.
//
// Redaction: message bodies, prompts and tool outputs are kept (a trace without them cannot be diagnosed), with
// anything that looks like a credential replaced (the hub's own `scrub` rules) and paths under the project made
// relative. What the hub never keeps cannot be exported: without `metering.rawDir` there are no prompts or tool calls.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { scrubSecrets } from './export.ts';
import { oneLine } from './format.ts';
import type { Call } from './metering.ts';
import type { LogEvent, Store, Talk, Task } from './store.ts';

export const TRACE_FORMAT = 'agentbox-autosaddler-traces';
export const TRACE_VERSION = 1;

export type Turn = { id: string; seq: number; agent: string; started_at: number; ended_at: number | null; task_id: number | null; about: string; failed: string | null };
export type CommEvent =
  | { type: 'claim'; at: number; task: number; by: string }
  | { type: 'mail_delivered'; at: number; by: string; to: string; task: number | null; reply: number | null; urgent: boolean }
  | { type: 'verdict'; at: number; task: number; outcome: string; by: string | null }
  | { type: 'stall'; at: number; text: string }
  | { type: 'escalation'; at: number; by: string | null; text: string };
export type ToolCall = { name: string; input: unknown; output: unknown; at: number };
export type Session = {
  id: string; agent: string; task_id: number | null; started_at: number; ended_at: number | null; about: string; failed: string | null;
  system_prompt: string | null;
  tool_calls: ToolCall[];
  /** Messages the agent sent in this turn, and those delivered to it while it ran. */
  messages_sent: { id: number; to: string | null; room: string | null; task: number | null; body: string; reply_to: number | null; urgent: boolean }[];
  messages_received: { id: number; from: string; room: string | null; task: number | null; body: string; reply_to: number | null; urgent: boolean }[];
  events: CommEvent[];
  usage: { calls: number; input_tokens: number; output_tokens: number };
};
export type Case = {
  case_id: string; task: number; title: string; role: string; status: string; outcome: string | null; created_at: number | null; finished_at: number | null;
  /** The sessions that worked on the case, oldest first: the task's turns and those of its reviews. */
  sessions: { id: string; agent: string; role: 'work' | 'review'; started_at: number }[];
  /** A reviewed task: its review and the message that carried the verdict, linked by id. */
  verdict: { review_task: number; by: string | null; status: string; summary: string; message_id: number | null; message: string | null } | null;
  events: CommEvent[];
};
export type Manifest = {
  format: typeof TRACE_FORMAT; version: typeof TRACE_VERSION; exported_at: number;
  run: { id: string | null; started_at: number | null; stopped_at: number | null; events: number } | null;
  redacted: true; redaction: string;
  /** Whether prompts and tool calls could be exported: only from the raw model calls the metering kept. */
  sources: { events: number; messages: number; model_calls: number; raw_calls: number };
  cases: string[]; sessions: string[];
};

/** Text with credentials replaced and project paths made relative. */
export function redact(text: string, roots: string[] = []): string {
  let out = scrubSecrets(text);
  for (const root of [...roots].filter(Boolean).sort((a, b) => b.length - a.length)) {
    const base = root.endsWith('/') ? root : `${root}/`;
    out = out.replaceAll(base, '').replaceAll(root, '.');
  }
  return out;
}

const sha = (s: string) => `sha256:${createHash('sha256').update(s).digest('hex')}`;

/** The turns of a run from its log: each `turn started` up to the agent's next `turn ended` or `turn failed`. */
export function turnsOf(events: LogEvent[]): Turn[] {
  const turns: Turn[] = [];
  const open = new Map<string, Turn>();
  for (const e of events) {
    if (e.kind !== 'turn' || e.agent === null) continue;
    const started = /^turn started: (.*)$/.exec(e.summary);
    if (started) {
      const t: Turn = { id: `turn-${e.seq}`, seq: e.seq, agent: e.agent, started_at: e.at, ended_at: null, task_id: e.task_id, about: started[1]!, failed: null };
      turns.push(t); open.set(e.agent, t); continue;
    }
    const t = open.get(e.agent);
    if (!t) continue;
    if (/^turn failed/.test(e.summary)) { t.failed = e.summary.replace(/^turn failed( \d+ times with the same error)?: /, ''); t.ended_at = e.at; open.delete(e.agent); }
    else if (/^turn ended/.test(e.summary)) { t.ended_at = e.at; open.delete(e.agent); }
  }
  return turns;
}

/** The communication events of a run, in order: what a diagnosis of the communication looks at. */
export function commEvents(events: LogEvent[]): CommEvent[] {
  const out: CommEvent[] = [];
  for (const e of events) {
    const task = e.task_id ?? Number(/^task (\d+)\b/.exec(e.summary)?.[1] ?? NaN);
    if (e.kind === 'claim' && e.agent) out.push({ type: 'claim', at: e.at, task, by: e.agent });
    else if (e.kind === 'delivery') {
      const to = /^to (\S+)/.exec(e.summary)?.[1] ?? '?';
      const reply = /\(reply (\d+)\)/.exec(e.summary)?.[1];
      if (to === 'human' || e.agent === null || e.agent === 'hub') out.push({ type: 'escalation', at: e.at, by: e.agent, text: e.summary });
      else out.push({ type: 'mail_delivered', at: e.at, by: e.agent, to, task: Number.isNaN(task) ? null : task, reply: reply ? Number(reply) : null, urgent: /\(urgent\)/.test(e.summary) });
    } else if (e.kind === 'result') out.push({ type: 'verdict', at: e.at, task, outcome: /^task \d+ (done|failed)\b/.exec(e.summary)?.[1] ?? e.summary, by: e.agent });
    else if (e.kind === 'decision' && /stalled/.test(e.summary)) out.push({ type: 'stall', at: e.at, text: e.summary });
    else if (e.kind === 'notify' && e.agent !== null && e.agent !== 'hub') out.push({ type: 'escalation', at: e.at, by: null, text: e.summary });
  }
  return out;
}

type Raw = { request?: unknown; response?: unknown } | null;

/** The system prompt of a raw model request, for the shapes the common providers use. */
export function systemPromptOf(request: unknown): string | null {
  if (!request || typeof request !== 'object') return null;
  const r = request as { system?: unknown; messages?: unknown };
  const text = (v: unknown): string | null => (typeof v === 'string' ? v : Array.isArray(v) ? v.map((b) => (b && typeof b === 'object' ? (b as { text?: unknown }).text : null)).filter((x): x is string => typeof x === 'string').join('\n') || null : null);
  if (r.system !== undefined) return text(r.system);
  const first = Array.isArray(r.messages) ? r.messages[0] : null;
  if (first && typeof first === 'object' && (first as { role?: unknown }).role === 'system') return text((first as { content?: unknown }).content);
  return null;
}

/** The tool calls of a raw model response, in order, with their names and inputs. */
export function toolCallsOf(response: unknown): { name: string; input: unknown }[] {
  if (!response || typeof response !== 'object') return [];
  const r = response as { choices?: unknown; content?: unknown };
  const out: { name: string; input: unknown }[] = [];
  const choice = Array.isArray(r.choices) ? r.choices[0] : null;
  const calls = choice && typeof choice === 'object' ? (choice as { message?: { tool_calls?: unknown } }).message?.tool_calls : null;
  if (Array.isArray(calls)) {
    for (const c of calls) {
      const fn = (c as { function?: { name?: string; arguments?: string } })?.function;
      if (!fn?.name) continue;
      let input: unknown = fn.arguments;
      try { input = JSON.parse(fn.arguments ?? ''); } catch { /* kept as the string it was */ }
      out.push({ name: fn.name, input });
    }
  }
  if (Array.isArray(r.content)) {
    for (const b of r.content) if (b && typeof b === 'object' && (b as { type?: unknown }).type === 'tool_use') out.push({ name: String((b as { name?: unknown }).name), input: (b as { input?: unknown }).input });
  }
  return out;
}

/** The tool results a raw request carries back to the model, in order: the outputs of the calls before it. */
export function toolResultsOf(request: unknown): unknown[] {
  if (!request || typeof request !== 'object') return [];
  const r = request as { messages?: unknown };
  const out: unknown[] = [];
  for (const m of Array.isArray(r.messages) ? r.messages : []) {
    if (!m || typeof m !== 'object') continue;
    const msg = m as { role?: unknown; content?: unknown };
    if (msg.role === 'tool') out.push(msg.content);
    else if (Array.isArray(msg.content)) for (const b of msg.content) if (b && typeof b === 'object' && (b as { type?: unknown }).type === 'tool_result') out.push((b as { content?: unknown }).content);
  }
  return out;
}

const inWindow = (at: number, since: number, until: number | null) => at >= since && (until === null || at <= until);

/** The trace export of one hub run (`latest`: the newest; `all`: everything logged), from the database alone. */
export function buildTraces(store: Store, run: string | 'latest' | 'all', roots: string[] = []): { manifest: Manifest; cases: Case[]; sessions: Session[]; traces: Record<string, string> } {
  const hubRun = run === 'all' ? null : typeof run === 'string' && run !== 'latest' ? store.hubRuns().find((h) => h.id === run) ?? null : store.hubRuns().at(-1) ?? null;
  const id = run === 'all' ? null : hubRun?.id ?? (run === 'latest' ? null : run);
  if (run !== 'latest' && run !== 'all' && !hubRun && !store.eventsUpTo(run, Number.MAX_SAFE_INTEGER).length) throw new Error(`No run ${run}.`);
  const events = id === null ? store.allEvents() : store.eventsUpTo(id, Number.MAX_SAFE_INTEGER);
  const since = hubRun?.started_at ?? events[0]?.at ?? 0;
  const until = hubRun?.stopped_at ?? null;
  const talks: Talk[] = until === null ? store.talkBetweenWithBodies(since, Date.now()) : store.talkBetweenWithBodies(since, until);
  const calls = store.callsBetween(since, until ?? Date.now());
  const comm = commEvents(events);
  const turns = turnsOf(events);
  const red = (s: string) => redact(s, roots);
  const read = (c: Call): Raw => {
    if (!c.raw_path) return null;
    try { return JSON.parse(readFileSync(c.raw_path, 'utf8')) as Raw; } catch { return null; }
  };
  const raws = new Map(calls.map((c) => [c.id, read(c)]));

  // Sessions: one per turn, with the messages and events inside it and the model calls the agent made meanwhile.
  const sessions: Session[] = turns.map((t) => {
    const end = t.ended_at ?? Number.MAX_SAFE_INTEGER;
    // Calls and messages are kept to the second and turns to the millisecond, so the window opens a second early.
    const since = t.started_at - 999;
    const mine = calls.filter((c) => c.agent === t.agent && inWindow(c.created_at * 1000, since, end));
    // Each call's outputs are the tool results its own request carries back, which answer the calls before it.
    const tool_calls: ToolCall[] = [];
    mine.forEach((c, i) => {
      const prev = i > 0 ? raws.get(mine[i - 1]!.id) : null;
      const results = toolResultsOf(raws.get(c.id)?.request);
      const made = toolCallsOf(prev?.response);
      made.forEach((call, k) => tool_calls.push({ name: call.name, input: call.input, output: results[k] ?? null, at: c.created_at * 1000 - (c.latency_ms ?? 0) }));
    });
    const talk = talks.filter((m) => inWindow(m.created_at, since, end) && (m.from === t.agent || m.to === t.agent));
    const brief = (m: Talk) => ({ id: m.id, room: m.room, task: m.task_id, body: red(m.body), reply_to: m.reply_to, urgent: m.urgent === 1 });
    const first = mine.length ? raws.get(mine[0]!.id) : null;
    return {
      id: t.id, agent: t.agent, task_id: t.task_id, started_at: t.started_at, ended_at: t.ended_at, about: t.about, failed: t.failed ? red(t.failed) : null,
      system_prompt: mine.length ? red(systemPromptOf(first?.request) ?? '') || null : null,
      tool_calls: tool_calls.map((c) => ({ ...c, input: JSON.parse(red(JSON.stringify(c.input))) as unknown, output: typeof c.output === 'string' ? red(c.output) : (JSON.parse(red(JSON.stringify(c.output))) as unknown) })),
      messages_sent: talk.filter((m) => m.from === t.agent).map((m) => ({ ...brief(m), to: m.to })),
      messages_received: talk.filter((m) => m.to === t.agent).map((m) => ({ ...brief(m), from: m.from })),
      events: comm.filter((e) => inWindow(e.at, t.started_at, end)).filter((e) => e.type === 'stall' || ('by' in e && e.by === t.agent) || e.type === 'verdict' && e.task === t.task_id),
      usage: { calls: mine.length, input_tokens: mine.reduce((n, c) => n + c.tokens_in, 0), output_tokens: mine.reduce((n, c) => n + c.tokens_out, 0) },
    };
  });

  // Cases: one per task the run touched, with the sessions that worked on it, its review included.
  const tasks = new Map<number, Task>(store.tasks().map((t) => [t.id, t]));
  // A review task is not a case of its own: it is the verdict of the task it reviews, and hangs off that case.
  const taskIds = [...new Set(events.map((e) => e.task_id ?? Number(/^task (\d+)\b/.exec(e.summary)?.[1] ?? NaN)).filter((n) => !Number.isNaN(n) && tasks.has(n) && tasks.get(n)!.coordination?.review_of === undefined))];
  const outcomes = store.outcomesOf(taskIds);
  const reviewsOf = (id: number) => store.tasks().filter((t) => t.coordination?.review_of === id);
  const cases: Case[] = taskIds.sort((a, b) => a - b).map((id) => {
    const t = tasks.get(id)!;
    const reviews = reviewsOf(id);
    const reviewIds = new Set(reviews.map((r) => r.id));
    const mine = sessions.filter((s) => s.task_id === id || (s.task_id !== null && reviewIds.has(s.task_id)));
    const firstReview = reviews[0];
    let verdict: Case['verdict'] = null;
    if (firstReview) {
      // The verdict message: the hub's word of the review, sent about the reviewed task once the review ended.
      const after = outcomes.get(firstReview.id)?.finished_at ?? 0;
      const m = talks.find((x) => x.task_id === id && x.from === 'hub' && /review/.test(x.body) && x.created_at >= after - 1000);
      verdict = { review_task: firstReview.id, by: firstReview.owner, status: firstReview.status, summary: red(firstReview.summary ?? ''),
        message_id: m?.id ?? null, message: m ? red(m.body) : null };
    }
    return {
      case_id: `task-${id}`, task: id, title: red(t.title), role: t.role, status: t.status, outcome: outcomes.get(id)?.outcome ?? null, created_at: events.find((e) => e.kind === 'task' && e.task_id === id)?.at ?? null, finished_at: outcomes.get(id)?.finished_at ?? null,
      sessions: mine.map((s) => ({ id: s.id, agent: s.agent, role: s.task_id === id ? 'work' : 'review', started_at: s.started_at })),
      verdict, events: comm.filter((e) => 'task' in e && e.task === id),
    };
  });

  // Traces in AutoSaddler's normalized shape: interactions each name their agent, usage is per agent, digests cover the session files.
  const sessionText = new Map(sessions.map((s) => [s.id, JSON.stringify(s)]));
  const traces: Record<string, string> = {};
  for (const c of cases) {
    const mine = sessions.filter((s) => c.sessions.some((x) => x.id === s.id));
    const interactions = mine.flatMap((s) => [
      { agent_id: s.agent, session: s.id, type: 'turn', started_at: s.started_at, ended_at: s.ended_at, task: s.task_id, about: s.about, failed: s.failed },
      ...(s.system_prompt ? [{ agent_id: s.agent, session: s.id, type: 'system_prompt', text: s.system_prompt }] : []),
      ...s.tool_calls.map((k) => ({ agent_id: s.agent, session: s.id, type: 'tool_call', name: k.name, input: k.input, output: k.output, at: k.at })),
      ...s.messages_sent.map((m) => ({ agent_id: s.agent, session: s.id, type: 'message_sent', message_id: m.id, to: m.to ?? m.room, body: m.body, task: m.task })),
      ...s.messages_received.map((m) => ({ agent_id: s.agent, session: s.id, type: 'message_received', message_id: m.id, from: m.from, body: m.body, task: m.task })),
      ...s.events.map((e) => ({ agent_id: s.agent, session: s.id, type: 'event', event: e })),
    ]).sort((a, b) => ('at' in a && 'at' in b ? a.at - b.at : 0));
    const usage: Record<string, { calls: number; input_tokens: number; output_tokens: number }> = {};
    for (const s of mine) usage[s.agent] = usage[s.agent] ?? { calls: 0, input_tokens: 0, output_tokens: 0 }, usage[s.agent]!.calls += s.usage.calls, usage[s.agent]!.input_tokens += s.usage.input_tokens, usage[s.agent]!.output_tokens += s.usage.output_tokens;
    const done = c.outcome === 'done';
    traces[c.case_id] = JSON.stringify({
      schema_version: 'autosaddler-agentbox-trace/v1',
      validation_decision: done ? 'accepted' : c.outcome === null ? 'pending' : 'task_failure',
      validation_rationale: oneLine(`Task ${c.task} ended ${c.outcome ?? c.status}${c.verdict ? `; reviewed by ${c.verdict.by ?? '?'} as ${c.verdict.status}` : ''}`),
      case_id: c.case_id, verdict: c.verdict, interactions,
      usage,
      trace_digests: Object.fromEntries(mine.map((s) => [s.id, sha(sessionText.get(s.id)!)])),
    }, null, 2) + '\n';
  }
  const manifest: Manifest = {
    format: TRACE_FORMAT, version: TRACE_VERSION, exported_at: Date.now(),
    run: hubRun ? { id: hubRun.id, started_at: hubRun.started_at, stopped_at: hubRun.stopped_at, events: events.length } : null,
    redacted: true,
    redaction: 'Message bodies, prompts and tool outputs are kept with anything that looks like a credential replaced and paths under the project made relative. '
      + 'Prompts and tool calls exist only when metering.rawDir kept the raw model calls.',
    sources: { events: events.length, messages: talks.length, model_calls: calls.length, raw_calls: calls.filter((c) => c.raw_path).length },
    cases: cases.map((c) => c.case_id), sessions: sessions.map((s) => s.id),
  };
  return { manifest, cases, sessions, traces };
}

/** Writes the export under `dir`: manifest.json, cases.json, sessions/ and traces/. Returns the manifest. */
export function writeTraces(store: Store, dir: string, run: string | 'latest' | 'all' = 'latest', roots: string[] = []): Manifest {
  const { manifest, cases, sessions, traces } = buildTraces(store, run, roots);
  mkdirSync(join(dir, 'sessions'), { recursive: true });
  mkdirSync(join(dir, 'traces'), { recursive: true });
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  writeFileSync(join(dir, 'cases.json'), JSON.stringify(cases, null, 2) + '\n');
  for (const s of sessions) writeFileSync(join(dir, 'sessions', `${s.id}.json`), JSON.stringify(s, null, 2) + '\n');
  for (const [c, text] of Object.entries(traces)) writeFileSync(join(dir, 'traces', `${c}.json`), text);
  return manifest;
}

/** Roots whose paths are made relative: the project, its mirror, the working directory and the home, longest first. */
export const relativeRoots = (...paths: (string | undefined | null)[]): string[] =>
  [...new Set(paths.filter((p): p is string => !!p && isAbsolute(p)))].sort((a, b) => b.length - a.length);
