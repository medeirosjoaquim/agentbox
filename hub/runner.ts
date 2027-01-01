// The typed agent-runner contract (#558, from Symphony SPEC 10, 13.5 and 13.6): every harness is launched through
// one runner that streams typed events upstream. The agentbox board with claims and teams stays; only the policies,
// invariants and contracts come from Symphony.
//
// - Events: attempt_started, turn_started, tool_call, token_usage, stall_warning, turn_ended, attempt_ended(reason).
// - Timeouts map to reasons, so the hub logs and shows why an attempt ended, never only that it failed.
// - The approval posture is configured per pattern and enforced by the runner at the protocol's permission request,
//   never by a prompt.
// - Token accounting follows 13.5: absolute thread totals win; deltas only until one arrives.
import type { Store } from './store.ts';

export type EndReason = 'done' | 'worker_timeout' | 'stall_timeout' | 'no_output' | 'crashed' | 'cancelled' | 'turn_failed' | 'input_required';
export const END_REASONS: EndReason[] = ['done', 'worker_timeout', 'stall_timeout', 'no_output', 'crashed', 'cancelled', 'turn_failed', 'input_required'];

export type Usage = { input: number; output: number; cached: number };
/** Token counts as a harness reports them: `cumulative` when they are thread totals so far, a delta otherwise. */
export type UsageReport = Usage & { cumulative: boolean };

export type RunnerEvent =
  | { event: 'attempt_started'; at: number; agent: string; task: number | null; session: string | null; harness: string }
  | { event: 'turn_started'; at: number }
  | { event: 'tool_call'; at: number; title: string }
  | { event: 'token_usage'; at: number } & Usage
  | { event: 'stall_warning'; at: number; quiet_ms: number; elapsed_ms: number }
  | { event: 'turn_ended'; at: number; stop_reason: string }
  | { event: 'attempt_ended'; at: number; reason: EndReason; elapsed_ms: number; tokens: Usage };

export type Attempt = { reason: EndReason; elapsed_ms: number; tokens: Usage; ended_at: number; events: number };

/** The approval and steering posture (SPEC 10.5): who approves a tool call, and whether user input may be asked. */
export type Posture = 'manual' | 'auto-approve-edit' | 'full';
export const POSTURES: Posture[] = ['manual', 'auto-approve-edit', 'full'];
export type Pattern = 'solo' | 'pair' | 'swarm';

/** A permission request as the protocol carries it: the tool call it is about, and the answers it allows. */
export type PermissionRequest = { toolCall?: { kind?: string; title?: string } | null; options: { optionId: string; kind?: string }[] };
export type PermissionDecision = { outcome: 'selected' | 'cancelled'; optionId?: string; inputRequired: boolean; because: string };

/**
 * The runner's answer to a permission request. `full` approves everything once (never "always"). `auto-approve-edit`
 * approves a change to the workspace (edit, move, delete) and refuses the rest, so a command or a fetch is a human's
 * to allow. `manual` refuses everything and asks the human: the agent goes on with the refusal, so nothing stalls.
 */
export function permissionDecision(posture: Posture, req: PermissionRequest): PermissionDecision {
  const once = req.options.find((o) => o.kind === 'allow_once');
  const refuse = req.options.find((o) => o.kind === 'reject_once' || o.kind === 'reject');
  const allow = (because: string): PermissionDecision => once
    ? { outcome: 'selected', optionId: once.optionId, inputRequired: false, because }
    : { outcome: 'cancelled', inputRequired: false, because: `${because}; the protocol offered no single approval, so it was cancelled` };
  const decline = (because: string, inputRequired: boolean): PermissionDecision => refuse
    ? { outcome: 'selected', optionId: refuse.optionId, inputRequired, because }
    : { outcome: 'cancelled', inputRequired, because: `${because}; cancelled` };
  if (posture === 'full') return allow('full: every call is approved once');
  const kind = req.toolCall?.kind;
  if (posture === 'auto-approve-edit') {
    return kind && ['edit', 'move', 'delete'].includes(kind) ? allow(`auto-approve-edit: a ${kind} of the workspace`) : decline(`auto-approve-edit: ${kind ?? 'this call'} is not a workspace edit`, false);
  }
  return decline(`manual: ${kind ?? 'this call'} waits for the human`, true);
}

/** The posture for a task: the pattern's own when configured, else the run's default. */
export function postureFor(cfg: { runner: { posture: Posture; byPattern: Partial<Record<Pattern, Posture>> } }, pattern: Pattern | undefined): Posture {
  return (pattern && cfg.runner.byPattern[pattern]) || cfg.runner.posture;
}

/**
 * Why an attempt ended, from what the hub saw (SPEC 10.6). A kill by the hub's stall timeout is a stall, a kill by
 * the human or a cancel is a cancellation, a prompt that ran out of its time is a worker timeout, a process that died
 * is a crash, a turn that ended with nothing said and nothing done is no output, and a turn the agent ended as a
 * failure is a failed turn.
 */
export function endReason(seen: { error?: Error; cancelled?: boolean; stalledOut?: number; stopReason?: string; output: string; tools: number; taskFinished: boolean }): EndReason {
  if (seen.stalledOut !== undefined) return 'stall_timeout';
  if (seen.cancelled) return 'cancelled';
  if (seen.error) return /timed out/.test(seen.error.message) ? 'worker_timeout' : 'crashed';
  if (seen.stopReason && seen.stopReason !== 'end_turn') return 'turn_failed';
  if (!seen.output.trim() && seen.tools === 0 && !seen.taskFinished) return 'no_output';
  return 'done';
}

/** One attempt: one prompt, from its start to its end. Fed by the scheduler's hooks; every event is logged as it happens. */
export class AttemptRunner {
  private events: RunnerEvent[] = [];
  private started = 0;
  private tools = 0;
  private absolute: Usage | null = null;
  private deltas: Usage = { input: 0, output: 0, cached: 0 };
  private warned = false;
  private stallOut: number | undefined;
  private done: Attempt | null = null;
  private inputRequired = false;
  private sink: (line: string) => void;
  private now: () => number;

  constructor(sink: (line: string) => void, now: () => number = Date.now) {
    this.sink = sink;
    this.now = now;
  }

  /** `head` names the attempt; `turn_started` follows when the prompt is sent. */
  start(head: { agent: string; task: number | null; session: string | null; harness: string }) {
    this.started = this.now();
    this.emit({ event: 'attempt_started', at: this.started, ...head });
  }

  /** Text or a thought from the agent: a sign of life. Nothing to emit for it. */
  activity() {}

  turnStarted() { if (this.started) this.emit({ event: 'turn_started', at: this.now() }); }
  toolCall(title: string) { this.tools++; this.emit({ event: 'tool_call', at: this.now(), title }); }
  /** A token report (13.5): a thread total replaces whatever deltas added up to; deltas after it are ignored. */
  usage(report: UsageReport) {
    if (report.cumulative) this.absolute = { input: report.input, output: report.output, cached: report.cached };
    else if (this.absolute) return; // a delta after a thread total: ignored, not even announced (13.5)
    else { this.deltas.input += report.input; this.deltas.output += report.output; this.deltas.cached += report.cached; }
    const total = this.tokens();
    this.emit({ event: 'token_usage', at: this.now(), ...total });
  }
  /** One warning per incident, with how long the silence lasted and how long the attempt has run. */
  stallWarning(quietMs: number) {
    if (this.warned || !this.started) return;
    this.warned = true;
    this.emit({ event: 'stall_warning', at: this.now(), quiet_ms: quietMs, elapsed_ms: this.now() - this.started });
  }
  /** The hub ended the attempt: past the stall timeout, the agent was stopped. */
  stalledOut(quietMs: number) { this.stallOut = quietMs; }
  /** The posture asked the human for input: the attempt goes on, and says so at its end. */
  askedHuman() { this.inputRequired = true; }
  turnEnded(stopReason: string) { this.emit({ event: 'turn_ended', at: this.now(), stop_reason: stopReason }); }

  /** Ends the attempt once, with the reason mapped from what was seen. Further calls do nothing. */
  end(seen: Omit<Parameters<typeof endReason>[0], 'output' | 'tools' | 'stalledOut'> & { output: string }): Attempt {
    if (this.done) return this.done;
    const reason = this.inputRequired && !seen.error && !seen.cancelled ? 'input_required' : endReason({ ...seen, tools: this.tools, stalledOut: this.stallOut });
    this.done = { reason, elapsed_ms: this.now() - this.started, tokens: this.tokens(), ended_at: this.now(), events: this.events.length };
    this.emit({ event: 'attempt_ended', at: this.done.ended_at, reason, elapsed_ms: this.done.elapsed_ms, tokens: this.done.tokens });
    return this.done;
  }

  tokens(): Usage { return this.absolute ?? { ...this.deltas }; }
  result() { return this.done; }

  private emit(e: RunnerEvent) {
    this.events.push(e);
    const { event, at, ...rest } = e as { event: string; at: number } & Record<string, unknown>;
    this.sink(`${event} ${JSON.stringify(rest)}`);
  }
}

/** The attempt of a worker as the board shows it. */
export const attemptLine = (a: Attempt, name: string) =>
  `${name}: last attempt ${a.reason} after ${Math.round(a.elapsed_ms / 1000)} s, ${a.tokens.input} in / ${a.tokens.output} out / ${a.tokens.cached} cached`;

/** Reads the usage out of what a harness sent: a usage update, or a prompt's result. Lenient about the field names (13.5). */
export function usageReportOf(value: unknown, cumulative: boolean): UsageReport | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  const n = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) && x >= 0 ? Math.round(x) : null);
  const input = n(v.inputTokens ?? v.input_tokens ?? v.promptTokens ?? v.prompt_tokens ?? v.input), output = n(v.outputTokens ?? v.output_tokens ?? v.completionTokens ?? v.completion_tokens ?? v.output);
  if (input === null || output === null) return null;
  const details = v.cachedInputTokensDetails && typeof v.cachedInputTokensDetails === 'object' ? (v.cachedInputTokensDetails as Record<string, unknown>).sum : undefined;
  return { input, output, cached: n(v.cachedInputTokens ?? details ?? v.cacheReadInputTokens ?? v.cached) ?? 0, cumulative };
}

export type { Store };
