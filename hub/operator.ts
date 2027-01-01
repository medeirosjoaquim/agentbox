// The human's commands to the running hub: spawn, inspect, steer, pause, retire. They go through the live hub, so
// Fleet, Scheduler and tokens stay consistent; the CLI and your own MCP client only forward them.
// Authority is a key the hub writes next to its database, readable by your user only: a VM has it not, and the
// agents' own tokens are refused here, as this key is refused on /mcp.
import { resolveAddress } from './address.ts';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { humanPage } from './page.ts';
import { busHealth, healthText } from './health.ts';
import { MAINFRAME, mainframeDiff, mainframeStatus } from './mainframe.ts';
import { incidentsOf, watchdogReport } from './watchdog.ts';
import type { HubConfig } from './config.ts';
import type { HubDeps } from './server.ts';
import { boardFrom, boardText } from './board.ts';
import { runsSummary } from './runs.ts';
import { notify } from './notify.ts';
import { oneLine } from './format.ts';
import { DEFAULT_INTERVAL_MS, EVENTS, SOURCES, SOURCE_NAMES } from './sources.ts';
import type { Monitor } from './sources.ts';

const name = z.string().regex(/^[a-z0-9][a-z0-9-]*$/);
const role = z.string().regex(/^[a-z][a-z0-9-]{0,20}$/).refine((r) => r !== 'orchestrator', 'the orchestrator takes no tasks');

/** What each command takes. Checked by the hub, whatever the client is. */
export const OPERATOR = {
  status: z.strictObject({}),
  /** Live status panel data (#651): the existing status, health, watchdog, budget, mainframe and page reads in one call. */
  ui_status: z.strictObject({}),
  spawn: z.strictObject({ harness: name, role, wait: z.boolean().default(false) }),
  pause: z.strictObject({ name, now: z.boolean().default(false) }),
  resume: z.strictObject({ name }),
  // `to` is any address (#580): member:<name>, team:<id|name>, ch:<name>, coop: or human; a bare name is a member.
  send: z.strictObject({ to: z.string().min(1).max(200), body: z.string().min(1).max(8000), reply_to: z.number().int().optional() }),
  /** An interrupt from the human (#612): the same path as the agent tool. */
  interrupt: z.strictObject({ name, text: z.string().min(1).max(2000), stop: z.boolean().default(false) }),
  page: z.strictObject({}),
  health: z.strictObject({}),
  costs: z.strictObject({}),
  board: z.strictObject({}),
  teams: z.strictObject({}),
  channels: z.strictObject({}),
  cancel: z.strictObject({ id: z.number().int(), reason: z.string().min(1).max(500) }),
  retry_task: z.strictObject({ id: z.number().int() }),
  claim: z.strictObject({ agent: name, label: z.string().min(1).max(100).optional(), lane: z.number().int().min(0).optional() }),
  drain: z.strictObject({ name }),
  remove: z.strictObject({ name }),
  monitor_add: z.strictObject({ source: z.enum(SOURCE_NAMES as [string, ...string[]]), repo: z.string().min(1).max(500), branch: z.string().min(1).max(200).optional(),
    tag_pattern: z.string().min(1).max(200).optional(), interval_ms: z.number().int().min(100).max(86_400_000).default(DEFAULT_INTERVAL_MS) }),
  monitor_list: z.strictObject({}),
  monitor_remove: z.strictObject({ id: z.number().int() }),
  rule_add: z.strictObject({ event: z.enum(EVENTS as [string, ...string[]]), action: z.enum(['task', 'wake', 'unblock']), role: role.optional(),
    title: z.string().min(1).max(200).optional(), spec: z.string().min(1).max(20_000).optional(), agent: name.optional() }),
  rule_list: z.strictObject({}),
  rule_remove: z.strictObject({ id: z.number().int() }),
  goal: z.strictObject({ title: z.string().min(1).max(200), spec: z.string().min(1).max(20_000), role }),
  run_inspect: z.strictObject({}),
  run_steer: z.strictObject({ agent: name, text: z.string().min(1).max(8000) }),
  run_agent: z.strictObject({ action: z.enum(['add', 'restart', 'remove']), agent: name.optional(), harness: name.optional(), role: role.optional() }),
  run_stop: z.strictObject({ reason: z.string().min(1).max(200).default('stopped by the operator') }),
};
export type OperatorCommand = keyof typeof OPERATOR;
type Parsed<C extends OperatorCommand> = z.output<(typeof OPERATOR)[C]>;

const statusData = ({ cfg, store, scheduler, fleet, verify }: HubDeps) => ({
  agents: scheduler.progress(),
  verify: verify?.counts() ?? null,
  creating: store.spawned().map((s) => s.name).filter((n) => fleet.isCreating(n)),
  capacity: fleet.capacity(),
  harnesses: Object.entries(cfg.harnesses).map(([n, h]) => ({ name: n, kind: h.kind })),
  tasks: store.tasks().slice(-50).map((t) => ({ id: t.id, title: t.title, role: t.role, status: t.status, owner: t.owner, waiting_on: t.waiting_on })),
});

const commands = {
  status: async (deps: HubDeps) => statusData(deps),

  // The live status panel (#651) reads only what the hub already computes: status, health, watchdog report and
  // incidents, the open budget, mainframe status/diff and the human page. No second source of truth.
  ui_status: async (deps: HubDeps) => {
    const { cfg, store } = deps;
    const now = Date.now();
    const wc = { ...cfg.watchdog, stallMs: cfg.watchdog.stallMs ?? cfg.stallMs };
    const report = watchdogReport(store, cfg, wc, now);
    return {
      now,
      status: statusData(deps),
      health: busHealth(store, cfg.bus, now),
      watchdog: { ...report, incidents: incidentsOf(report, wc) },
      budget: store.currentBudget(),
      models: Object.fromEntries(cfg.agents.map((a) => [a.name, a.model ?? a.harness ?? a.kind])),
      mainframe: {
        active: store.teamByName(MAINFRAME.team) !== null || cfg.agents.some((a) => a.name.startsWith('mainframe-')),
        roles: mainframeStatus(store, cfg, now),
        diff: mainframeDiff(cfg),
      },
      page: humanPage(deps, undefined, now),
    };
  },

  spawn: async ({ cfg, scheduler, fleet }: HubDeps, { harness, role, wait }: Parsed<'spawn'>) => {
    const made = fleet.spawn(harness, role);
    if (!wait) return { name: made, state: 'waiting for its VM' };
    await fleet.ready(made);
    if (!cfg.agents.some((a) => a.name === made)) throw new Error(`Agent ${made} was not created. The hub says why in its log and in your inbox.`);
    return { name: made, state: scheduler.state(scheduler.worker(made)) };
  },

  /** `now` cuts off a running turn; without it the turn ends first. Either way no new one starts. */
  pause: async ({ scheduler }: HubDeps, { name: agent, now }: Parsed<'pause'>) => {
    await scheduler.pause(agent, now);
    return { name: agent, state: 'paused' };
  },

  resume: ({ store, scheduler }: HubDeps, { name: agent }: Parsed<'resume'>) => {
    scheduler.resume(agent);
    return { name: agent, state: scheduler.state(scheduler.worker(agent)), unread: store.hasUnread(agent) };
  },

  /** Guidance from the human. Mail is queued; a paused agent reads it once resumed. */
  page: async (deps: HubDeps) => humanPage(deps),
  health: ({ cfg, store }: HubDeps) => healthText(busHealth(store, cfg.bus)),
  /** Structured reads for the live UI (#650): the same tasks, teams and rooms the text tools use. */
  board: ({ store }: HubDeps) => ({ tasks: store.tasks().map((t) => ({ ...t, deps: store.dependencies(t.id).map((d) => d.id) })) }),
  teams: ({ store }: HubDeps) => store.teams().map((t) => ({ ...t, members: store.teamMembers(t.id).map((m) => `${m.agent} (${m.role})`).join(', ') })),
  channels: ({ store }: HubDeps) => store.rooms().map((r) => ({ channel_id: r.name, name: r.name, policy: r.policy, subscribers: r.members, members: r.members, history: store.roomSize(r.name) })),

  /**
   * The cost report the UI reads (#654): the open run's budget, the whole db's totals, and per member, task and team
   * spend. It reuses the meter (#320) and the watchdog's report, so the numbers are the hub's own; an unpriced call
   * is counted and flagged, never added as free.
   */
  costs: ({ cfg, store, scheduler }: HubDeps) => {
    const now = Date.now();
    const calls = store.callsAll();
    const priced = (c: { priced: 0 | 1; cost_usd: number | null }) => c.priced && c.cost_usd !== null;
    const total = calls.reduce((t, c) => ({ calls: t.calls + 1, tokens_in: t.tokens_in + c.tokens_in, tokens_out: t.tokens_out + c.tokens_out,
      cost_usd: t.cost_usd + (priced(c) ? c.cost_usd! : 0), unpriced: t.unpriced + (priced(c) ? 0 : 1) }),
      { calls: 0, tokens_in: 0, tokens_out: 0, cost_usd: 0, unpriced: 0 });
    const byTask = new Map<number, { calls: number; tokens_in: number; tokens_out: number; cost_usd: number; priced: number; unpriced: number }>();
    for (const c of calls) {
      if (c.task_id === null) continue;
      const s = byTask.get(c.task_id) ?? { calls: 0, tokens_in: 0, tokens_out: 0, cost_usd: 0, priced: 0, unpriced: 0 };
      s.calls++; s.tokens_in += c.tokens_in; s.tokens_out += c.tokens_out; s.priced += priced(c) ? 1 : 0;
      if (priced(c)) s.cost_usd += c.cost_usd!; else s.unpriced++;
      byTask.set(c.task_id, s);
    }
    const titles = new Map(store.tasks().map((t) => [t.id, t.title]));
    const report = watchdogReport(store, cfg, cfg.watchdog, now);
    return {
      generated_at: now,
      total,
      run: scheduler.budget(),
      members: report.members.map((m) => ({ name: m.name, team: m.team, calls: m.priced + m.unpriced, priced: m.priced, unpriced: m.unpriced,
        tokens_in: m.tokens_in, tokens_out: m.tokens_out, cost_usd: m.cost_usd, turns: m.turns, turn_limit: m.turn_limit, cost_limit: m.cost_limit, paused: m.paused })),
      teams: report.teams,
      tasks: [...byTask].map(([id, s]) => ({ id, title: titles.get(id) ?? null, calls: s.calls, tokens_in: s.tokens_in, tokens_out: s.tokens_out,
        cost_usd: s.unpriced ? null : s.cost_usd, priced: s.priced, unpriced: s.unpriced })),
    };
  },

  send: ({ cfg, store, scheduler, fleet, bots }: HubDeps, { to, body, reply_to }: Parsed<'send'>) => {
    // Agents still being made are members too: they read the mail once their VM is ready, as before the grammar.
    const target = resolveAddress(to, 'human', { members: [...cfg.agents.map((a) => a.name), ...store.spawned().map((s) => s.name).filter((n) => fleet.isCreating(n)), ...(bots?.list().map((b) => b.name) ?? [])], store, maxCoopFanout: cfg.maxCoopFanout });
    if ('problem' in target) throw new Error(target.problem);
    if (!target.members.length) throw new Error('That address reaches nobody but you.');
    if (target.members.length > 1 && reply_to !== undefined) throw new Error('reply_to needs one recipient: member:<name>.');
    const ids = target.members.map((r) => store.send({ from: 'human', to: r, body, taskId: store.currentTask(r)?.id ?? null, replyTo: reply_to ?? null }));
    const notes = target.members.map((r, i) => {
      const w = cfg.agents.some((a) => a.name === r) ? scheduler.worker(r) : null;
      return fleet.isCreating(r) ? `${r} reads it once its VM is ready` : w?.paused ? `${r} is paused and reads it once resumed` : null;
    }).filter((n): n is string => n !== null);
    return (target.members.length === 1 ? `Sent to ${target.members[0]} as message ${ids[0]}.` : `Sent to ${target.members.length} members (${target.text}): ${target.members.map((r, i) => `${r} ${ids[i]}`).join(', ')}.`) + (notes.length ? ' ' + notes.join('; ') + '.' : '');
  },

  /**
   * An interrupt from the human (#612), on the same path as the agent tool: one pending per member, later ones join it,
   * and it goes in at the member's next tool boundary. `--stop` ends the turn with the text as the reason; the task
   * stays open and is not counted as a failed attempt. Recorded once as `interrupt.sent` by the human.
   */
  interrupt: async ({ cfg, store, scheduler }: HubDeps, { name: to, text, stop }: Parsed<'interrupt'>) => {
    if (to === 'human') throw new Error('The human is never interrupted.');
    if (!cfg.agents.some((a) => a.name === to)) throw new Error(`No agent "${to}".`);
    const task = store.currentTask(to);
    const id = store.send({ from: 'human', to, body: text, taskId: task?.id ?? null, urgent: true });
    const how = await scheduler.interrupt(id, to, text, stop, 'human');
    store.event('interrupt.sent', to, `interrupt ${id} sent by the human${stop ? ', to stop the turn' : ''}: ${oneLine(text).slice(0, 200)}`, task?.id ?? null);
    return { id, status: how, by: 'human',
      note: how === 'pending' ? `Delivered at ${to}'s next tool boundary${stop ? '; its turn then stops' : ''}.`
        : how === 'coalesced' ? `${to} already had an interrupt pending; this one joins it.` : `${to} is not in a turn now; it reads this at its next turn.` };
  },

  claim: ({ cfg, store }: HubDeps, { agent, label, lane }: Parsed<'claim'>) => {
    const a = cfg.agents.find((x) => x.name === agent);
    if (!a || a.orchestrator) throw new Error(`No agent "${agent}" that takes tasks.`);
    const t = store.claim(agent, a.role, { label, lane, byLead: true });
    return t ? `Task ${t.id} "${t.title}" claimed for ${agent}.` : `No task to claim.`;
  },

  cancel: async ({ scheduler }: HubDeps, { id, reason }: Parsed<'cancel'>) => {
    await scheduler.cancel(id, reason);
    return `Task ${id} cancelled.`;
  },
  retry_task: ({ store }: HubDeps, { id }: Parsed<'retry_task'>) => {
    if (!store.retry(id)) throw new Error('Only failed tasks can be retried.');
    return `Task ${id} queued.`;
  },

  drain: async ({ scheduler }: HubDeps, { name: agent }: Parsed<'drain'>) => {
    await scheduler.drain(agent);
    return { name: agent, state: scheduler.state(scheduler.worker(agent)) };
  },

  monitor_add: ({ store }: HubDeps, { source, repo, branch, tag_pattern, interval_ms }: Parsed<'monitor_add'>) => {
    const m = { source, repo, branch, tag_pattern, interval_ms, last_state: null, last_poll: null } as Monitor;
    if (source === 'github-check' && !branch) throw new Error('github-check needs a branch.');
    if (tag_pattern) { try { new RegExp(tag_pattern); } catch (e) { throw new Error(`Bad tag pattern: ${(e as Error).message}`); } }
    const id = store.addMonitor({ source, repo, branch, tag_pattern, interval_ms }, 'human');
    return { id, source, what: SOURCES[source]!.describe(m), interval_ms };
  },
  monitor_list: ({ store }: HubDeps) => store.monitors().map((m) => ({ id: m.id, source: m.source, what: SOURCES[m.source]?.describe(m) ?? m.repo, interval_ms: m.interval_ms, last_state: m.last_state })),
  monitor_remove: ({ store }: HubDeps, { id }: Parsed<'monitor_remove'>) => {
    if (!store.removeMonitor(id)) throw new Error(`No monitor ${id}.`);
    return `Monitor ${id} removed.`;
  },
  rule_add: ({ cfg, store }: HubDeps, r: Parsed<'rule_add'>) => {
    if (r.action === 'task' && (!r.role || !r.spec)) throw new Error('A task rule needs a role and a spec.');
    if (r.action !== 'task' && !r.agent) throw new Error(`A ${r.action} rule needs an agent.`);
    if (r.agent && !cfg.agents.some((a) => a.name === r.agent)) throw new Error(`No agent "${r.agent}".`);
    const id = store.addRule(r, 'human');
    return { id, ...r };
  },
  rule_list: ({ store }: HubDeps) => store.rules(),
  rule_remove: ({ store }: HubDeps, { id }: Parsed<'rule_remove'>) => {
    if (!store.removeRule(id)) throw new Error(`No rule ${id}.`);
    return `Rule ${id} removed.`;
  },

  goal: ({ cfg, store, scheduler }: HubDeps, { title, spec, role }: Parsed<'goal'>) => {
    if (scheduler.runFinished) throw new Error('The run already ended.');
    const id = store.createTask({ title, spec, role, createdBy: 'human' });
    notify(cfg, store, `The human posted task ${id} "${title}".`, id);
    return { id };
  },
  run_inspect: ({ cfg, store, scheduler }: HubDeps) => ({
    agents: scheduler.progress().map((a) => ({ name: a.name, state: a.state, task: a.task ?? null, last_error: a.last_error })),
    tasks: store.tasks().map((t) => ({ id: t.id, title: t.title, status: t.status, owner: t.owner, claim: t.claimed_by, summary: t.summary, commit: t.commit_sha })),
    board: boardText(boardFrom(store, cfg)),
    notes: store.noteTitles(), runs: runsSummary(store).filter((r) => r.status !== 'done' && r.status !== 'cancelled'),
    ended: scheduler.runFinished,
  }),
  run_steer: ({ cfg, store }: HubDeps, { agent, text }: Parsed<'run_steer'>) => {
    if (!cfg.agents.some((a) => a.name === agent)) throw new Error(`No agent "${agent}".`);
    store.send({ from: 'human', to: agent, body: text, taskId: store.currentTask(agent)?.id ?? null });
    return `Sent to ${agent}.`;
  },
  run_agent: async ({ cfg, store, scheduler, fleet }: HubDeps, { action, agent, harness, role }: Parsed<'run_agent'>) => {
    if (action === 'add') {
      if (!harness) throw new Error('run_agent add needs a harness.');
      const name = fleet.spawn(harness, role ?? 'coder');
      return { name, state: 'being created' };
    }
    if (!agent) throw new Error(`run_agent ${action} needs an agent.`);
    if (!cfg.agents.some((a) => a.name === agent)) throw new Error(`No agent "${agent}".`);
    if (action === 'restart') { await scheduler.restart(agent); return { name: agent, state: scheduler.state(scheduler.worker(agent)) }; }
    const unpinned = await fleet.remove(agent);
    return { name: agent, state: 'removed', unpinned };
  },
  run_stop: ({ scheduler }: HubDeps, { reason }: Parsed<'run_stop'>) => scheduler.finishRun(reason),

  remove: async ({ fleet }: HubDeps, { name: agent }: Parsed<'remove'>) => {
    const unpinned = await fleet.remove(agent);
    return `${agent} removed.` + (unpinned.length ? ` Tasks ${unpinned.join(', ')} were pinned to it; any agent with their role can now take them.` : '');
  },
} satisfies { [C in OperatorCommand]: (deps: HubDeps, args: Parsed<C>) => Promise<unknown> | unknown };

export type OperatorStatus = Awaited<ReturnType<(typeof commands)['status']>>;
type Results = { [C in OperatorCommand]: Awaited<ReturnType<(typeof commands)[C]>> };
type Result<C extends OperatorCommand> = Results[C];

/** Run one checked command against the live hub. Used by the HTTP route, and by tests. */
export async function runOperator(deps: HubDeps, cmd: string, args: unknown): Promise<unknown> {
  const schema = OPERATOR[cmd as OperatorCommand];
  if (!schema) throw new Error(`Unknown command "${cmd}". Known: ${Object.keys(OPERATOR).join(', ')}.`);
  const run = commands[cmd as OperatorCommand] as (d: HubDeps, a: Parsed<OperatorCommand>) => unknown;
  return run(deps, (schema as z.ZodType<Parsed<OperatorCommand>>).parse(args));
}

/** The file the key is in: next to the database, so each hub has its own. Readable by your user only. */
export const OPERATOR_FILE = (db: string) => `${db}.operator`;
const digest = (s: string) => createHash('sha256').update(s).digest();
/** A new key per run. Returned, and compared in `accepts`. */
export const newKey = () => randomBytes(32).toString('hex');
export const accepts = (key: string, given: string | undefined) => !!given && timingSafeEqual(digest(key), digest(given));

export const NOT_RUNNING = 'The hub is not running, so nothing will happen until the user starts it with `npm start` in the agentbox folder.';

/** Call the running hub as the human. Throws NOT_RUNNING when it is down, or has another key, with the reason. */
export async function operator<C extends OperatorCommand>(cfg: HubConfig, cmd: C, args: unknown): Promise<Result<C>> {
  let key: string;
  try { key = readFileSync(OPERATOR_FILE(cfg.db), 'utf8').trim(); }
  catch { throw new Error(NOT_RUNNING); }
  let res: Response;
  try {
    // No timeout: a drain waits for a turn, which takes as long as it takes.
    res = await fetch(`http://127.0.0.1:${cfg.port}/operator`, {
      method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ cmd, args }),
    });
  } catch (e) {
    const code = (e as { cause?: { code?: string } }).cause?.code;
    if (code === 'ECONNREFUSED') throw new Error(NOT_RUNNING);
    // Reached, but not answered like a hub: another program on the port, as a rule.
    throw new Error(`Something is wrong on port ${cfg.port}: ${code ?? (e as Error).message}. Is the hub there, or another program? Check "port" in the config.`);
  }
  if (res.status === 401) throw new Error(`The hub on port ${cfg.port} does not accept this hub's key. Is it another hub?`);
  const body = await res.json().catch(() => null) as { ok?: boolean; data?: unknown; error?: string } | null;
  // Anything can listen on a port; only the hub answers like this.
  if (typeof body?.ok !== 'boolean') throw new Error(`Something answers on port ${cfg.port}, but it is not an agentbox hub. Check "port" in the config.`);
  if (!body.ok) throw new Error(body.error ?? 'The hub did not say why.');
  return body.data as Result<C>;
}

/** The same commands as tools for your own MCP client. Each fails with NOT_RUNNING when the hub is down. */
export function operatorTools(mcp: McpServer, cfg: () => HubConfig) {
  const attempt = async (fn: () => Promise<unknown>) => {
    try {
      const data = await fn();
      return { content: [{ type: 'text' as const, text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }] };
    } catch (e) { return { content: [{ type: 'text' as const, text: (e as Error).message }], isError: true }; }
  };
  const run = (cmd: OperatorCommand, args: unknown) => attempt(() => operator(cfg(), cmd, args));
  const link = 'Needs the hub to be running; it acts at once.';

  mcp.registerTool('spawn_agent', {
    description: 'Create an agent from a configured harness, in its own VM. Returns its name. With wait, resolves once it is ready to work. ' + link,
    inputSchema: OPERATOR.spawn.shape,
  }, (args) => run('spawn', args));
  mcp.registerTool('agents', {
    description: 'The agents of the running hub and what each is doing: waiting for its VM, idle, working, paused. Also the harnesses and how many agents you may still spawn.',
  }, () => attempt(async () => {
    const { agents, creating, capacity, harnesses } = await operator(cfg(), 'status', {});
    return { agents, creating, capacity, harnesses };
  }));
  mcp.registerTool('pause_agent', {
    description: 'Pause an agent: it takes no new turn and its mail waits. Its current turn ends first; with now, it is cut off at once and the task is resumed later without counting that attempt. ' + link,
    inputSchema: OPERATOR.pause.shape,
  }, (args) => run('pause', args));
  mcp.registerTool('resume_agent', { description: 'Resume a paused agent. The mail that waited is delivered once. ' + link, inputSchema: OPERATOR.resume.shape },
    ({ name }) => run('resume', { name }));
  mcp.registerTool('interrupt_agent', {
    description: 'Interrupt a busy agent (#612) from the human: the text reaches it at its next tool boundary, before the next tool call. With stop its turn then ends with the text as the reason; the task stays open and is not counted as a failed attempt. One pending per member: a second joins the first. ' + link,
    inputSchema: OPERATOR.interrupt.shape,
  }, (args) => run('interrupt', args));
  mcp.registerTool('send_message', {
    description: 'Guide any agent directly, without the orchestrator: a message it reads before its next step. Max 8000 characters. ' + link,
    inputSchema: OPERATOR.send.shape,
  }, (args) => run('send', args));
  mcp.registerTool('cancel_task', {
    description: 'Stop an open task and mark it failed; what its agent committed is kept as far as possible. ' + link,
    inputSchema: OPERATOR.cancel.shape,
  }, (args) => run('cancel', args));
  mcp.registerTool('claim', { description: 'Claim a task for an agent, as its own task_claim does: the oldest open task of its role with all dependencies done and no claim. Optional label and lane filters.', inputSchema: OPERATOR.claim.shape },
    (args) => run('claim', args));
  mcp.registerTool('drain_agent', { description: 'Let an agent finish its current turn, then pause it: it takes no new work until resumed. ' + link, inputSchema: OPERATOR.drain.shape },
    ({ name }) => run('drain', { name }));
  for (const [tool, cmd, description] of [
    ['monitor_add', 'monitor_add', 'Add an event source the hub polls: github-release (repo, optional tag_pattern), github-check (repo, branch) or fake-ci (a file path). One poll per interval_ms (default a minute).'],
    ['monitor_list', 'monitor_list', 'Every event source and the last state it read.'], ['monitor_remove', 'monitor_remove', 'Remove an event source.'],
    ['rule_add', 'rule_add', 'What an event does: create a task (role, title, spec template with {url}, {repo}, {branch}, {detail}), wake a named agent, or unblock one.'],
    ['rule_list', 'rule_list', 'Every rule.'], ['rule_remove', 'rule_remove', 'Remove a rule.'],
  ] as const) mcp.registerTool(tool, { description, inputSchema: OPERATOR[cmd].shape }, (args: Record<string, unknown>) => run(cmd as OperatorCommand, args));
  for (const [tool, cmd, description] of [
    ['goal', 'goal', 'Post a task for a role yourself, as the run\'s goal: title, spec and role.'],
    ['run_inspect', 'run_inspect', 'The run in one read: agents, tasks with claims and outcomes, the board, notes and open goal runs.'],
    ['run_steer', 'run_steer', 'Guide one agent directly: a message it reads before its next step.'],
    ['run_agent', 'run_agent', 'add (harness, role): spawn an agent; restart (agent): a wedged agent gets a new VM, its claims and notes stay; remove (agent).'],
    ['run_stop', 'run_stop', 'End the run: its summary is written and the hub stops.'],
  ] as const) mcp.registerTool(tool, { description, inputSchema: OPERATOR[cmd].shape }, (args: Record<string, unknown>) => run(cmd as OperatorCommand, args));
  mcp.registerTool('remove_agent', {
    description: 'Delete a spawned agent and its VM. Only when it is idle: cancel or drain it first. Finished tasks are kept. ' + link,
    inputSchema: OPERATOR.remove.shape,
  }, ({ name }) => run('remove', { name }));
}
