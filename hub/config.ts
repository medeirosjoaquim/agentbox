import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { TrackerConfig } from './tracker.ts';
import { WatchdogConfig } from './watchdog.ts';

/** "HH:MM", 00:00 to 23:59. */
const Clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const timezone = z.string().min(1).refine((tz) => { try { new Intl.DateTimeFormat('en-GB', { timeZone: tz }); return true; } catch { return false; } }, 'unknown time zone');
/** Turns of its own between tasks (1/3 of #67: config and display only, nothing is scheduled yet). */
export const Heartbeat = z.object({
  intervalMinutes: z.number().int().min(1),
  /** What such a turn is for, in one line: it becomes the prompt once turns are scheduled. */
  purpose: z.string().min(1).max(500),
  /** Heartbeat turns this hub run may spend on the agent; 0, the default, is no limit. */
  maxTurnsPerRun: z.number().int().min(0).default(0),
  /** No heartbeat turn starts between these clock times; the next one waits until `to`. */
  quietHours: z.object({ from: Clock, to: Clock }).strict().optional(),
  /** An IANA zone such as "Europe/Paris" that quiet hours are read in. The host's zone when omitted. */
  timezone: timezone.optional(),
}).strict();
/** An operator-written personality: how an agent works, never what it may do. */
/** `workingStyle`, as the README writes it, is the same key as `working_style`. */
const Profile = z.preprocess((p) => {
  if (typeof p !== 'object' || p === null || !('workingStyle' in p)) return p;
  const { workingStyle, ...rest } = p as Record<string, unknown>;
  return { ...rest, working_style: workingStyle };
}, z.object({
  name: z.string().min(1).max(60).regex(/^[^\p{C}\p{Zl}\p{Zp}]+$/u, 'must be one line'),
  mission: z.string().min(1).max(2000),
  /** How mail reaches the agent during a turn (#319): midturn (brought in at the next tool boundary), turn_boundary (when the turn ends) or pull (it reads the board itself). */
  delivery: z.enum(['midturn', 'turn_boundary', 'pull']).optional(),
  working_style: z.string().max(2000).default(''),
  communication: z.string().max(1000).default(''),
  expertise: z.array(z.string().min(1).max(100)).max(20).default([]),
}).strict());
const profileId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,30}$/);

const Agent = z.object({
  heartbeat: Heartbeat.optional(),
  name: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  /** One of the kinds in agents.ts; ignored when `command` is set. */
  kind: z.enum(['claude', 'codex', 'kimi', 'pi', 'custom']),
  /** ACP command for `custom` agents, or to override a built-in kind. */
  command: z.array(z.string()).min(1).optional(),
  role: z.string(),
  /** The agent answers ACP `session/steer` requests during a turn, so urgent messages reach it at once. See agents.ts. */
  steer: z.boolean().optional(),
  /** The model a Pi agent starts with, as "provider/model". */
  model: z.string().regex(/^[a-z0-9-]+\/[\w.:-]+$/).optional(),
  /** Set by the hub, from the top-level `orchestrator`. */
  orchestrator: z.literal(false).default(false),
  /** An entry under `profiles`. It goes into the first prompt of each new session; it grants nothing. */
  profile: profileId.optional(),
  /**
   * Durable worker protocol instead of ACP: the agent commits each step of a run to storage it keeps, and a turn cut
   * off by a crash continues from there. Needs `command`, as no built-in kind has a durable worker yet (AGENTS.md).
   */
  durable: z.boolean().default(false),
  /** A named preset of tools and pattern for a live run (hub/lifecycle.ts): team, chat or review. */
  kit: z.enum(['team', 'chat', 'review', 'mainframe']).optional(),
  /**
   * What the agent may use of the hub's tools (#575): `allow` is a whitelist (the others are not registered for it),
   * `deny` takes names away, `no_human` refuses send_message to "human" (another role writes to the human),
   * `lead` registers the orchestrator's tools for this agent too (what `allow` keeps of them), for a team's dispatcher.
   */
  tools: z.object({ allow: z.array(z.string()).optional(), deny: z.array(z.string()).optional(), no_human: z.boolean().optional(), lead: z.boolean().optional() }).strict().optional(),
  /** push: the hub gives an idle agent its next task itself. claim: the agent claims work with task claim; an idle agent is told to. Unset: `coordination.routing` of the hub. */
  routing: z.enum(['push', 'claim']).optional(),
  /** msb: inside the microVM called `name`. local: straight on the host, NO isolation. */
  runner: z.enum(['msb', 'local']),
  cwd: z.string().regex(/^\/[\w./-]*$/, 'must be an absolute path without spaces').default('/work'),
  /** Variable in the VM -> stored secret and the only hosts it may be sent to. Give agents different `store` names for separate keys. */
  secrets: z.record(z.string().regex(/^[A-Za-z_]\w*$/), z.object({
    store: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
    hosts: z.array(z.string().regex(/^[\w.*-]+$/)).min(1),
  }).strict()).default({}),
  env: z.record(z.string(), z.string()).default({}),
  /** Extra hosts this agent may reach over HTTPS. */
  allow: z.array(z.string()).default([]),
  /** Extra variables to point at the hub's metering proxy, besides those of the kind (#393). */
  proxyEnv: z.array(z.string()).optional(),
  /** host:guest */
  ports: z.array(z.string()).default([]),
  cpus: z.number().int().optional(),
  memory: z.string().optional(),
});

/** Everything about an agent except who it is. Host ports are left out, because copies would clash. */
const Harness = Agent.omit({ name: true, role: true, orchestrator: true, ports: true })
  .extend({ runner: z.enum(['msb', 'local']).default('msb') }).strict()
  .refine((h) => h.kind !== 'custom' || h.command, 'custom harnesses need a command')
  .refine((h) => !h.model || h.kind === 'pi', '`model` only works for pi harnesses')
  .refine((h) => !h.durable || h.command, 'durable harnesses need a command');

/** Without a model name kimi ignores its key, and every turn fails with "Authentication required". */
const kimiHasModel = (a: { kind: string; command?: string[]; secrets: object; env: Record<string, string> }) =>
  a.kind !== 'kimi' || !!a.command || !('KIMI_MODEL_API_KEY' in a.secrets) || !!a.env.KIMI_MODEL_NAME;

/** Workspace lifecycle hooks (#557, Symphony SPEC 5.3.4 and 9.4): shell scripts run in a local agent's workspace. */
export const Hooks = z.object({
  after_create: z.string().min(1).optional(),
  before_run: z.string().min(1).optional(),
  after_run: z.string().min(1).optional(),
  before_remove: z.string().min(1).optional(),
  timeout_ms: z.number().int().min(100).default(60_000),
}).strict().prefault({});
export type HookSet = z.infer<typeof Hooks>;

const Config = z.object({
  port: z.number().int().default(7777),
  db: z.string().default('hub.db'),
  /** Your project. Agents get its branch; finished work lands in the mirror as task/<id>. */
  repo: z.object({ path: z.string(), branch: z.string().default('main'), mirror: z.string().default('repo.git'), humanMirror: z.object({ kind: z.enum(['orca', 'slack', 'discord', 'room']), target: z.string().min(1) }).optional() }).optional(),
  /** The human mirror (#577): a channel's posts are mirrored to a room. Off unless `mirror.slack` is set (#607). */
  mirror: z.object({
    slack: z.object({
      /** The hub-host env variable that holds the bot token; the value never reaches an agent, a file or a log. */
      tokenEnv: z.string().min(1).default('SLACK_BOT_TOKEN'),
      /** The channel a post with an empty room goes to (a Slack channel id such as C0123456789). */
      channel: z.string().min(1).optional(),
      /** Slack API base. Tests point it at a local fake server; never a real Slack call in tests. */
      baseUrl: z.string().url().default('https://slack.com/api'),
    }).strict().optional(),
  }).strict().optional(),
  /** The watchdog (#576): reports, alerts on ch:ops-alerts, pauses stalled members. Off with enabled false. */
  watchdog: WatchdogConfig.prefault({}),
  /** An issue tracker the hub reads work from and writes to for workers (#554, hub/tracker.ts). */
  tracker: TrackerConfig.optional(),
  github: z.object({
    /** OWNER/REPO. Read from the project's origin remote when omitted. */
    repo: z.string().optional(),
    /** Open a PR by itself when a task with this role is done, e.g. "reviewer". Off when omitted. */
    autoPrAfter: z.string().optional(),
    draft: z.boolean().default(true),
    /** Whether `pr` and auto-PR open the pull request with the host's gh login. Off: the branch is pushed and the exact gh command is printed (#340). */
    open: z.boolean().default(true),
  }).strict().prefault({}),
  vm: z.object({
    image: z.string().default('agentbox:latest'),
    /** Project image, built FROM agentbox-base with the repo as context. */
    dockerfile: z.string().optional(),
    cpus: z.number().int().default(2),
    memory: z.string().default('4G'),
    /** Upper limit for what one VM may write on top of the image. */
    disk: z.string().default('10G'),
    allow: z.array(z.string()).default([]),
  }).prefault({}),
  tickMs: z.number().default(500),
  turnTimeoutMs: z.number().default(30 * 60_000),
  /** During an open turn, no text, tool call or hub tool for this long makes an agent suspect: the human is told once, and again once it is active. The turn still ends at turnTimeoutMs. */
  stallMs: z.number().default(5 * 60_000),
  /** Verification runs (`verify` tool) are a resource of the fleet: so many at once on the whole host, each ended by the hub after `timeoutMs`. */
  verify: z.object({
    concurrency: z.number().int().min(1).default(Math.max(1, Math.floor(cpus().length / 2))),
    timeoutMs: z.number().default(10 * 60_000),
  }).prefault({}),
  /** How long `msb create` may take for one VM. Pulling a large image is slow: raise it if a creation is cut short. */
  vmCreateTimeoutMs: z.number().default(30 * 60_000),
  /** On Ctrl-C, how long to wait for turns and VM creations before ending them and stopping the VMs. */
  shutdownTimeoutMs: z.number().default(30_000),
  idleStopMs: z.number().default(5 * 60_000),
  /** A live run (`npm run cli -- run --stop-when-idle`): once everything is parked for this long, the run ends and its summary is written to `runDir`. */
  stopWhenIdleMs: z.number().optional(),
  /** Where a live run writes its summary; set by `npm run cli -- run`. */
  runDir: z.string().optional(),
  /** A live run's hard limit in seconds, from --seconds. */
  runSeconds: z.number().optional(),
  /** Resume a task if another agent has not replied by then. Waiting on the human never times out. */
  replyTimeoutMs: z.number().default(15 * 60_000),
  maxAttempts: z.number().int().default(3),
  /**
   * Retries of a failed task turn wait `retryBaseMs * 2^(attempt - 1)`, capped at `retryBackoffMs` (#556, Symphony 8.4): the
   * first retry after 10 s, then 20 s, 40 s. A task cut off by a shutdown is not an attempt and waits nothing.
   */
  retryBaseMs: z.number().default(10_000),
  retryBackoffMs: z.number().default(5 * 60_000),
  /** Past this long without a sign of life in an open turn, the agent is stopped and its task retried with the backoff (#556, Symphony 8.5). 0: only told about, as before. */
  stallTimeoutMs: z.number().default(0),
  /** How many agents may be in a turn at once, over all roles (#556, Symphony 8.3). Omitted: as many as there are agents. */
  maxConcurrentTurns: z.number().int().min(1).optional(),
  /** How many agents may work on tasks of a role at once, by role: with `{ reviewer: 1 }` a second review waits for the first. */
  maxConcurrentByRole: z.record(z.string().min(1).max(100), z.number().int().min(1)).default({}),
  /** Turns one agent may run in an hour. A turn that fails again with the same error as the one before is not counted (#339). */
  maxTurnsPerHour: z.number().int().default(30),
  /** The orchestrator coordinates many workers and legitimately turns more often: its own, higher budget. */
  orchestratorMaxTurnsPerHour: z.number().int().default(120),
  /** How many times in a row a turn may fail with the same error before the agent is paused and the human told once. */
  maxErrorRetries: z.number().int().default(3),
  /** Workspaces (#557): with a root, every local agent's cwd must lie inside it. */
  workspace: z.object({ root: z.string().optional() }).strict().prefault({}),
  /** Run in a local agent's workspace: after_create once, before_run before every attempt (fatal), after_run and before_remove (logged). */
  hooks: Hooks,
  /** How long the agents of a harness are paused after one of them fails on a rate limit or quota (#394). */
  quotaCooldownMs: z.number().default(20 * 60_000),
  /** What one run may spend, counted over every agent, lead included. Omitted means no limit. `cost` is spent by the
   * model calls recorded in the meter (#320); a call with no price is unknown, never free. */
  limits: z.object({
    turns: z.number().int().positive().optional(),
    minutes: z.number().positive().optional(),
    cost: z.number().positive().optional(),
  }).strict().optional(),
  /** Prices per model for the meter (#320): USD per million tokens in and out. A model not listed is flagged as unpriced. */
  prices: z.record(z.string().min(1), z.object({ input: z.number().nonnegative(), output: z.number().nonnegative() }).strict()).default({}),
  /** The meter (#320). `rawDir`: a directory to keep every recorded call's raw request and response in; off (null) unless set. */
  metering: z.object({
    rawDir: z.string().min(1).nullable().default(null),
    /** Send the model calls of harnesses with a base-URL variable through the hub, so they are metered (#393). On by default. */
    proxy: z.boolean().default(true),
    /** Where the proxy really sends a call, instead of `https://<host>`. For a test or a recording stand-in. */
    upstream: z.string().url().nullable().default(null),
  }).strict().prefault({}),
  maxMessagesPerTask: z.number().int().default(30),
  /** The most members a coop: send may reach (#580); a larger cooperative is refused, so one message cannot flood the team. */
  maxCoopFanout: z.number().int().min(1).default(20),
  /** The agent runner's approval posture (#558): the default for every attempt, and one per coordination pattern. */
  runner: z.object({
    posture: z.enum(['manual', 'auto-approve-edit', 'full']).default('auto-approve-edit'),
    byPattern: z.object({ solo: z.enum(['manual', 'auto-approve-edit', 'full']), pair: z.enum(['manual', 'auto-approve-edit', 'full']), swarm: z.enum(['manual', 'auto-approve-edit', 'full']) }).partial().default({}),
  }).strict().prefault({}),
  /** At most this many messages, and this many bytes of their bodies, reach an agent in one turn or inbox call. The rest stay unread. */
  inboxPage: z.object({ messages: z.number().int().min(1).default(20), bytes: z.number().int().min(1).default(16_000) }).strict().prefault({}),
  /** Taskless messages two agents send each other in a row, each a reply to the previous one, before the hub ends the loop. */
  maxReplyLoop: z.number().int().default(6),
  /** Kinds of agent the orchestrator may spawn. */
  harnesses: z.record(z.string().regex(/^[a-z0-9][a-z0-9-]*$/), Harness).default({}),
  /** Which harness leads. It plans, spawns agents, hands out tasks and reports to you. */
  orchestrator: z.string().optional(),
  maxSpawned: z.number().int().default(4),
  /** Clocks an agent sets for itself (the `clock` tool): how many each agent may hold, and all agents together. */
  clocks: z.object({ max: z.number().int().min(1).default(20), globalMax: z.number().int().min(1).default(200) }).prefault({}),
  /** How long a finding stays in the prompts. After that the hub archives it; it stays searchable. 0 keeps them all. */
  findingsRetentionDays: z.number().int().min(0).default(30),
  /** Current findings at most. Archived ones are not counted: they take no room in a prompt. */
  maxFindings: z.number().int().min(1).default(200),
  /** How work reaches agents: push (the hub hands each task to a free agent), claim (agents claim for themselves), or auto (default): claim for a team of three or more, push below that. An agent's own `routing` wins. */
  coordination: z.object({ routing: z.enum(['push', 'claim', 'auto']).default('auto') }).prefault({}),

  /** Bus health (#584): a queue is stuck when its oldest unread is older than `stuckMs`, a claim is stuck when a turn held it past `claimedExpiryMs`, a delivery slower than `slowMs` is named. */
  bus: z.object({ stuckMs: z.number().default(10 * 60_000), claimedExpiryMs: z.number().default(60 * 60_000), slowMs: z.number().default(60_000) }).prefault({}),
  /** Lazy start (#583): a declared member is started by its first message or a `bus.req`, opt-in here. */
  lazy: z.object({
    enabled: z.boolean().default(false),
    members: z.record(z.string().regex(/^[a-z0-9][a-z0-9-]*$/), z.object({ harness: z.string().min(1), role: z.string().min(1), profile: profileId.optional() }).strict()).default({}),
    max: z.number().int().min(1).optional(),
  }).strict().prefault({}),
  lead: z.object({
    stallMinutes: z.number().int().min(1).default(15),
    /** On a stall, idle agents are told to claim the unowned work themselves; what they claim stays theirs when the lead is back. */
    autoReassign: z.boolean().default(false),
  }).default({ stallMinutes: 15, autoReassign: false }),
  /** A task waiting for the human longer than this is put before the human once more, in the inbox and on the board (#398). */
  humanNudgeMs: z.number().int().min(1000).default(15 * 60_000),
  /** A human wait this old is escalated (#478): the task is re-offered to another agent, or parked with one notice naming the command to answer. Four nudges' worth by default. */
  humanEscalateMs: z.number().int().min(1000).default(60 * 60_000),
  /** Where WORKFLOW.md is (#555): the workflow policy, reloaded between ticks. Default: WORKFLOW.md at the repository's root. */
  workflow: z.string().optional(),
  /** Wake the orchestrator if work is open and nothing has happened for this long. */
  checkInMs: z.number().default(20 * 60_000),
  /** A help request still open after this long is told to the lead once (ms; 0 never). */
  helpEscalateMs: z.number().int().min(0).default(15 * 60_000),
  /** Operators may define personality profiles here. Each agent may reference one by id. */
  profiles: z.record(z.string().regex(/^[a-z0-9][a-z0-9-]*$/), Profile).default({}),
  /** Agents that always exist, besides the orchestrator. */
  agents: z.array(Agent).default([]),
  /** Service bots: scripts that read their inbox and reply over the loopback bot endpoint (hub/bots.ts). */
  bots: z.array(z.object({ name: z.string().regex(/^[a-z][a-z0-9-]{0,20}$/), role: z.string().regex(/^[a-z][a-z0-9-]{0,20}$/) })).default([]),
  /** Personalities agents and harnesses may name in `profile`. */
}).refine((c) => new Set(c.agents.map((a) => a.name)).size === c.agents.length, 'agent names must be unique')
  .refine((c) => !c.agents.some((a) => a.name === 'human' || a.name === 'hub'), '"human" and "hub" are reserved names')
  .refine((c) => new Set(c.bots.map((b) => b.name)).size === c.bots.length, 'bot names must be unique')
  .refine((c) => !c.bots.some((b) => c.agents.some((a) => a.name === b.name) || b.name === 'human' || b.name === 'hub'), 'a bot cannot reuse an agent or reserved name')
  .refine((c) => !c.github.autoPrAfter || c.repo, 'github.autoPrAfter needs `repo`')
  .refine((c) => !c.orchestrator || c.harnesses[c.orchestrator], '`orchestrator` must name one of `harnesses`')
  .refine((c) => c.orchestrator || c.agents.length, 'set `orchestrator`, or list at least one agent')
  .refine((c) => c.agents.every((a) => a.kind !== 'custom' || a.command), 'custom agents need a command')
  .refine((c) => c.agents.every((a) => !a.durable || a.command), 'durable agents need a command')
  .refine((c) => [...Object.values(c.harnesses), ...c.agents].every(kimiHasModel), 'kimi with KIMI_MODEL_API_KEY also needs `env.KIMI_MODEL_NAME`')
  // Every profile an agent or harness names must exist: a typo would otherwise silently give no personality.
  .superRefine((c, add) => {
    const users: [string, { name?: string; profile?: string }][] = [
      ...c.agents.map((a) => [`agent "${a.name}"`, a] as [string, typeof a]),
      ...Object.entries(c.harnesses).map(([n, h]) => [`harness "${n}"`, h] as [string, typeof h])];
    for (const [where, a] of users) {
      if (a.profile && !c.profiles[a.profile]) add.addIssue({ code: 'custom', message: `${where} names profile "${a.profile}", which is not under "profiles". Remove "profile" there or add it to "profiles".` });
    }
  });

/** `harness` is set by the hub for agents made from a harness; agents listed in `agents` have none. */
export type AgentConfig = Omit<z.infer<typeof Agent>, 'orchestrator'> & { orchestrator: boolean; harness?: string };
export type BotConfig = z.infer<typeof Config>['bots'][number];
export type ProfileConfig = z.infer<typeof Profile>;
/** Identifies the content of a profile, so what a spawned agent was given can be told apart from a later edit of it. */
export const profileHash = (p: object) => createHash('sha256').update(JSON.stringify(p)).digest('hex').slice(0, 12);
export type HubConfig = Omit<z.infer<typeof Config>, 'agents'> & { agents: AgentConfig[] };
export const budgetLimits = (cfg: HubConfig): import('./store.ts').RunLimits =>
  ({ turns: cfg.limits?.turns ?? null, timeMs: cfg.limits?.minutes === undefined ? null : Math.round(cfg.limits.minutes * 60_000), cost: cfg.limits?.cost ?? null });

/** All a profile is to a tool: its id, name and mission. The working style goes into the agent's prompt only. */
export const profileSummaries = (cfg: HubConfig) =>
  Object.entries(cfg.profiles).map(([id, p]) => ({ id, name: p.name, mission: p.mission }));

export const agentFromHarness = (cfg: HubConfig, harness: string, name: string, role: string, profile?: string): AgentConfig =>
  ({ ...cfg.harnesses[harness]!, name, role, ports: [], orchestrator: false, harness, ...(profile ? { profile } : {}) });

/** The hub's routing as used: `auto` is claim with three or more agents besides the lead, push below that. */
export function routingOf(cfg: HubConfig): 'push' | 'claim' {
  const r = cfg.coordination.routing;
  return r === 'auto' ? (cfg.agents.filter((a) => !a.orchestrator).length >= 3 ? 'claim' : 'push') : r;
}
/** One agent's routing: its own if set, else the hub's. */
export const routingFor = (cfg: HubConfig, a: { routing?: 'push' | 'claim' }): 'push' | 'claim' => a.routing ?? routingOf(cfg);

export function parseConfig(raw: unknown): HubConfig {
  let cfg: HubConfig;
  try { cfg = Config.parse(raw); }
  catch (e) {
    // One line per problem, as an operator reads it; not the parser's JSON.
    if (!(e instanceof z.ZodError)) throw e;
    throw new Error(`Invalid config:${e.issues.map((i) => `\n  ${[...i.path].join('.')}: ${i.message}`).join('')}`);
  }
  if (cfg.orchestrator) {
    // The harness is part of the name, so switching harness gives you a new VM and session.
    cfg.agents.unshift({ ...agentFromHarness(cfg, cfg.orchestrator, `orchestrator-${cfg.orchestrator}`, 'orchestrator'), orchestrator: true });
  }
  return cfg;
}
export const CONFIG_PATH = resolve(process.env.HUB_CONFIG ?? fileURLToPath(new URL('../hub.config.json', import.meta.url)));

/** Paths in the file are relative to the file, so every entry point works from any folder. */
export function loadConfig(path: string): HubConfig {
  const cfg = parseConfig(JSON.parse(readFileSync(path, 'utf8')));
  const abs = (p: string) => resolve(dirname(path), p);
  cfg.db = abs(cfg.db);
  if (cfg.repo) { cfg.repo.path = abs(cfg.repo.path); cfg.repo.mirror = abs(cfg.repo.mirror); }
  if (cfg.vm.dockerfile) cfg.vm.dockerfile = abs(cfg.vm.dockerfile);
  return cfg;
}

/** The delivery modes of #319. Without one, mail behaves as before: urgent is steered where the harness can, the rest is read with inbox or at the next turn. */
export type DeliveryMode = 'midturn' | 'turn_boundary' | 'pull';
/** The delivery mode that applies to an agent right now: its task's coordination block first, then its profile. */
export function deliveryOf(cfg: HubConfig, agent: { profile?: string } | undefined, task: { coordination: { delivery?: DeliveryMode } | null } | undefined): DeliveryMode | undefined {
  return task?.coordination?.delivery ?? (agent?.profile ? cfg.profiles[agent.profile]?.delivery : undefined);
}
