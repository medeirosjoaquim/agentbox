// One page for the human (#398): waiting on you, stuck or over quota, in flight, each row with its action. It shows
// nothing the text tools do not: the rows come from the same scheduler progress, tasks and board counts as `status`
// and `board`. The actions are the human's own tools (the operator route the CLI uses), so a client that asks before
// a tool call keeps asking. The CLI with no arguments prints the same page as text.
import { age, board, type BoardOptions } from './board.ts';
import type { HubConfig } from './config.ts';
import type { HubDeps } from './server.ts';
import { resolverLines } from './address-render.ts';

export type Action = {
  /** The human's MCP tool, or `cli` for a command. */
  tool: 'send_message' | 'resume_agent' | 'pause_agent' | 'interrupt_agent' | 'cancel_task' | 'retry_task' | 'open_pr' | 'drain_agent' | 'cli';
  label: string;
  args: Record<string, unknown>;
  /** The same action as a terminal command. */
  command: string;
};
export type Row = { text: string; action: Action | null; /** The failure class of a stuck row, as docs/failures.md names it (#559). */ class?: string };
export type Page = {
  header: string[];
  counts: { waiting: number; stuck: number; inflight: number };
  waiting: Row[]; stuck: Row[]; results: Row[]; inflight: Row[];
  /** #603: the hub's addresses and the members each reaches right now. */
  resolver?: Row[];
};

const CLI = 'npm run cli --';
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

/** The page. `boardOpts` are the board's own, so the counts agree with `board`. */
export function humanPage(deps: HubDeps, boardOpts?: Partial<BoardOptions>, now = Date.now()): Page {
  const { cfg, store, scheduler } = deps;
  const progress = scheduler.progress();
  const byName = new Map(progress.map((p) => [p.name, p]));
  const tasks = store.tasks();

  // 1. Waiting on you: every task that waits for the human's answer.
  const waiting: Row[] = [];
  const asked = tasks.filter((t) => t.status === 'waiting' && t.waiting_on === 'human').sort((a, b) => (a.waiting_since ?? 0) - (b.waiting_since ?? 0)); // the oldest question first
  for (const t of asked) {
    const q = t.waiting_for !== null ? store.message(t.waiting_for) : null;
    const question = q ? oneLine(q.body).slice(0, 160) : '(no question recorded)';
    const reply = `${CLI} send ${t.owner} --reply ${t.waiting_for} <text>`;
    waiting.push({
      text: `${t.owner}: task ${t.id} "${t.title}" waits ${age(t.waiting_since, now)} for your answer to: ${question}`
        + (t.waiting_since !== null && store.eventSince('nudge', t.id, t.waiting_since) ? ' (nudged; the board lists it under STALLED)' : ''), // what the scheduler said, on the same boundary
      action: { tool: 'send_message', label: 'Reply', args: { to: t.owner, reply_to: t.waiting_for, body: '' }, command: reply },
    });
  }

  // 2. Stuck or over quota: suspect agents, paused ones, stalled claims.
  const stuck: Row[] = [];
  for (const p of progress) {
    const t = p.task !== null ? store.task(p.task) : null;
    if (p.state === 'suspect') {
      stuck.push({ class: 'stall', text: `${p.name}: suspect, no sign of life for ${Math.round((p.quiet_ms ?? 0) / 1000)}s${t ? ` in task ${t.id} "${t.title}"` : ''}`,
        action: t ? { tool: 'cancel_task', label: 'Cancel task', args: { id: t.id, reason: 'stuck' }, command: `${CLI} cancel ${t.id} stuck` }
          : { tool: 'drain_agent', label: 'Drain', args: { name: p.name }, command: `${CLI} drain ${p.name}` } });
    } else if (/^paused/.test(p.state) || p.paused) {
      const run = p.state === 'paused (run limit)';
      stuck.push({ class: /quota/.test(p.state) ? 'over quota' : run ? 'run limit' : 'paused', text: `${p.name}: ${p.state}`,
        action: run ? { tool: 'cli', label: 'Budget resume', args: {}, command: `${CLI} budget resume` }
          : { tool: 'resume_agent', label: 'Resume', args: { name: p.name }, command: `${CLI} resume ${p.name}` } });
    } else if (t && store.claimState(t, cfg.stallMs) === 'stalled') {
      stuck.push({ class: 'stalled claim', text: `${p.name}: claim on task ${t.id} "${t.title}" is stalled (${age(t.claimed_at, now)}, no turn)`,
        action: { tool: 'cancel_task', label: 'Cancel task', args: { id: t.id, reason: 'stalled claim' }, command: `${CLI} cancel ${t.id} 'stalled claim'` } });
    } else if (p.state.startsWith('stopped (reply loop')) {
      stuck.push({ class: 'reply loop', text: `${p.name}: ${p.state}`, action: { tool: 'resume_agent', label: 'Resume', args: { name: p.name }, command: `${CLI} resume ${p.name}` } });
    }
  }

  // 3. In flight: open and claimed tasks, the last results with their PR links, spend per agent against the budget.
  const b = board(store, progress.map(({ name, role, state }) => ({ name, role, state })), Object.keys(cfg.harnesses), { stalledMs: cfg.turnTimeoutMs, notes: 0, humanNudgeMs: cfg.humanNudgeMs, ...boardOpts }, now);
  const claimed = tasks.filter((t) => t.owner && (t.status === 'running' || t.status === 'waiting'));
  const run = store.hubRuns().at(-1);
  const budget = store.currentBudget();
  const finished = store.lastOutcomes(3);
  const results: Row[] = finished.flatMap((o) => {
    const t = tasks.find((x) => x.id === o.task_id);
    if (!t) return [];
    const pr = store.prOf(t.id);
    const link = pr?.url ? ` PR ${pr.url}` : pr ? ` (branch ${pr.branch}, no PR yet)` : '';
    return [{ text: `task ${t.id} "${t.title}": ${o.outcome ?? t.status}${t.commit_sha ? ` at ${t.commit_sha.slice(0, 7)}` : ''}${link}${t.summary ? `: ${oneLine(t.summary).slice(0, 80)}` : ''}`,
      action: t.status === 'failed' ? { tool: 'retry_task', label: 'Retry', args: { id: t.id }, command: `${CLI} retry ${t.id}` }
        : pr && !pr.url ? { tool: 'open_pr', label: 'Open PR', args: { id: t.id }, command: `${CLI} pr ${t.id}` } : null }];
  });
  const metrics = store.taskMetrics();
  const spend = progress.map((p) => {
    const own = metrics.filter((m) => m.agents?.split(',').includes(p.name));
    return { name: p.name, turns: own.reduce((n, m) => n + m.turns, 0), ms: own.reduce((n, m) => n + (m.active_ms ?? 0), 0) };
  });
  // #612: a busy member gets an Interrupt next to its task's Cancel, as the tool a client asks before calling.
  const busyRows: Row[] = progress.filter((p) => p.member_state === 'busy').map((p): Row => ({
    text: `${p.name}: ${p.state}${p.task !== null ? ` in task ${p.task} "${oneLine(store.task(p.task)?.title ?? '')}"` : ''}`
      + (p.interrupt_pending ? `; ${p.interrupt_pending} interrupt${p.interrupt_pending === 1 ? '' : 's'} pending${p.interrupt_by ? ` by ${p.interrupt_by}` : ''}` : ''),
    action: { tool: 'interrupt_agent', label: 'Interrupt', args: { name: p.name, text: '', stop: false }, command: `${CLI} interrupt ${p.name} <text>` },
  }));
  const inflight: Row[] = [
    ...claimed.sort((a, b) => (a.claimed_at ?? 0) - (b.claimed_at ?? 0)).map((t): Row => ({ text: `task ${t.id} "${t.title}": ${t.owner}, ${t.status}${t.status === 'waiting' ? ` for ${t.waiting_on}` : ''}`,
      action: { tool: 'cancel_task', label: 'Cancel', args: { id: t.id, reason: 'cancelled from the page' }, command: `${CLI} cancel ${t.id} 'cancelled from the page'` } })),
    ...busyRows,
    ...results,
    { text: `Spend: ${spend.map((s) => `${s.name} ${s.turns} turns, ${age(now - s.ms, now)}`).join('; ')}`, action: null },
  ];
  // #603: the same RESOLVER rows the text board shows, so a human reads the address space the same way an agent does.
  const resolver: Row[] = resolverLines(store, [...cfg.agents.map((a) => a.name), ...deps.bots.list().map((b) => b.name)], cfg.maxCoopFanout)
    .map((text) => ({ text, action: null }));
  const header = [
    `Run ${run?.id ?? 'not started'}${run?.stopped_at ? ' (stopped)' : ''}, ${run ? age(run.started_at, now) : '0s'}${budget ? `, ${budget.turns_used}${budget.turns_limit !== null ? `/${budget.turns_limit}` : ''} turns` : ''}`
      + `${budget?.paused_reason ? `, paused: ${budget.paused_reason}. Go on: ${CLI} budget resume` : ''}. Goal runs open: ${store.openRuns().length}.`,
    `Tasks: ${b.counts.open} open (${b.counts.unowned} unowned, ${b.counts.claimed} claimed, ${b.counts.stalled} stalled).`,
    `Goal: ${store.openRuns().map((r) => `${r.id}: ${r.goal}`).join('; ') || 'no goal run open'}.`,
  ];
  // The count is what the text lists too: the claimed tasks (every one; the text shows the first few and says how many more).
  return { header, counts: { waiting: waiting.length, stuck: stuck.length, inflight: claimed.length }, waiting, stuck, results, inflight, resolver };
}

/** The page as text, for the terminal and for a client without MCP Apps: under 20 lines when little is on. */
export function pageText(p: Page, maxRows = 5): string {
  const section = (title: string, rows: Row[], limit = maxRows) => {
    if (!rows.length) return [`${title}: none`];
    return [`${title} (${rows.length}):`, ...rows.slice(0, limit).map((r) => `  ${r.text}${r.action ? `  [${r.action.command}]` : ''}`), ...(rows.length > limit ? [`  … ${rows.length - limit} more`] : [])];
  };
  // The operator intervention points for what is stuck (#559): the row's action is the command; the class says what the hub does by itself and what it never does.
  const classes = [...new Set(p.stuck.map((r) => r.class).filter((c): c is string => !!c))];
  const interventions = classes.length ? [`Interventions (${classes.map((c) => `${c}: ${INTERVENTIONS[c]?.do ?? 'see the row'}`).join('; ')}). The hub never does these by itself: ${classes.map((c) => INTERVENTIONS[c]?.never ?? '').filter(Boolean).join('; ')}. Table: docs/failures.md`]
    : [];
  // RESOLVER is the last section and gets fewer rows by default, so the page stays under 20 lines when little is on (#639).
  return [...p.header, ...section('Waiting on you', p.waiting), ...section('Stuck or over quota', p.stuck), ...interventions, ...section('In flight', p.inflight), ...section('RESOLVER', p.resolver ?? [], Math.max(1, maxRows - 2))].join('\n');
}

/** Per failure class of a stuck row (docs/failures.md): what the operator does, and what stays theirs. */
const INTERVENTIONS: Record<string, { do: string; never: string }> = {
  stall: { do: 'cancel the task or drain the agent', never: 'a silent turn is not stopped unless stallTimeoutMs says so' },
  'over quota': { do: 'wait for the cool-off or resume the agent', never: 'a provider over quota is not retried during its cool-off' },
  'run limit': { do: 'budget resume, or raise the limits', never: 'a run over its budget is not resumed' },
  paused: { do: 'resume the agent', never: 'a paused agent gets no turn' },
  'stalled claim': { do: 'cancel the task; the board hands it on', never: 'a claim is not taken from a live agent' },
  'reply loop': { do: 'resume the agent', never: 'a stopped reply loop is not restarted' },
};
