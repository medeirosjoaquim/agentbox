// AMP-3 (#575): the mainframe boot. One command makes the team, the channels and the eight members of the mainframe
// kit (#514), each as a pi-durable worker (#513) in a workspace of its own, with its prompt and its tools.
// The hub stays the matcher: nothing here decides what a role does, it only gives each what it may use.
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { parseConfig, type AgentConfig, type HubConfig } from './config.ts';
import { MAINFRAME_ROLES } from './lifecycle.ts';
import { ensureWorkspace, workspacePath } from './workspace.ts';
import type { Store } from './store.ts';

export const MAINFRAME = {
  team: 'mainframe',
  agent: (role: string) => `mainframe-${role}`,
  /** The shared channels, with the roles that read and post in them. */
  channels: {
    'ch:ops-alerts': ['supervisor', 'watchdog', 'io'],
    'ch:batch-compute': ['supervisor', 'batch-1', 'batch-2', 'batch-3'],
    'ch:architects': ['supervisor', 'storage', 'net'],
  } as Record<string, string[]>,
};

type Tools = { allow?: string[]; deny?: string[]; no_human?: boolean; lead?: boolean };

const ROOMS = ['room_open', 'room_post', 'room_history', 'room_list', 'room_join'];
const COMMON = ['get_task', 'finish_task', 'send_message', 'inbox', 'read_since', 'note_add', 'note_list', 'help_list', 'help', 'board', 'status', 'list_agents', ...ROOMS];
/** What the dispatcher shares with the workers, minus finishing work of its own: the supervisor never edits code. */
const DISPATCH = COMMON.filter((t) => t !== 'finish_task');
const WORK = ['task_claim', 'claim', 'release'];

/** Hub tools that only read: what the watchdog gets, on top of its reports. */
export const READ_TOOLS = ['board', 'status', 'list_agents', 'list_profiles', 'get_task', 'help', 'help_list', 'roster', 'team_roster', 'team_call',
  'note_list', 'finding_search', 'room_list', 'room_history', 'inbox', 'read_since', 'message_status', 'clock', 'events_subscribe', 'get_run'];

/** What each role may use. An `allow` list is a whitelist: everything else is not registered for that agent. */
export const ROLE_TOOLS: Record<string, Tools> = {
  // Dispatches: tasks, claims, the tracker and the team. It never touches the work itself: no verify, no PR.
  supervisor: { lead: true, allow: [...DISPATCH, ...WORK, 'create_task', 'cancel_task', 'retry_task', 'team_call', 'team_roster', 'offer', 'counter_offer', 'request_help', 'announce', 'finding_promote', 'finding_search', 'tracker_comment', 'tracker_label', 'tracker_state'], no_human: true },
  // Data, never code: it finishes its own tasks, but verifies nothing.
  storage: { allow: [...COMMON, ...WORK, 'finding_promote', 'finding_search'], no_human: true },
  net: { allow: [...COMMON, ...WORK, 'finding_search'], no_human: true },
  // The only role that writes to the human.
  io: { allow: COMMON },
  // Read-only plus its reports, and the pause and resume of a member (#576).
  watchdog: { lead: true, allow: [...READ_TOOLS, 'watchdog_report', 'watchdog_pause', 'watchdog_resume', 'watchdog_alert', 'send_message', 'note_add', 'room_open', 'room_post', 'room_join', 'offer', 'request_help'], no_human: true },
  'batch-1': BATCH(), 'batch-2': BATCH(), 'batch-3': BATCH(),
};
function BATCH(): Tools {
  return { allow: [...COMMON, ...WORK, 'verify', 'offer', 'request_help', 'counter_offer', 'announce', 'finding_promote', 'finding_search'], no_human: true };
}

export type MainframeOptions = {
  /** Where the workspaces go: the config's `workspace.root` unless given. Created when missing. */
  root?: string;
  /** The worker command: the pi-durable worker of #513 by default. */
  command?: string[];
  model?: string;
};

/** The eight members, each a durable worker in its own workspace, with its prompt as a profile and its tools. */
export async function mainframeAgents(cfg: HubConfig, o: MainframeOptions = {}): Promise<{ agents: AgentConfig[]; root: string; created: string[] }> {
  const root = resolve(o.root ?? cfg.workspace.root ?? 'workspaces');
  mkdirSync(root, { recursive: true });
  const command = o.command ?? [process.execPath, resolve('bin', 'pi-durable-worker.ts')];
  const agents = MAINFRAME_ROLES.map((r) => {
    const name = MAINFRAME.agent(r.role);
    const ws = workspacePath(root, name);
    if ('problem' in ws) throw new Error(ws.problem);
    return { name, kind: 'custom', role: r.role, command, durable: true, runner: 'local', cwd: ws.path, kit: 'mainframe', routing: 'claim',
      profile: name, tools: ROLE_TOOLS[r.role], ...(o.model ? { model: o.model } : {}) };
  });
  const created: string[] = [];
  for (const a of agents) if (await ensureWorkspace(a.cwd!, cfg.hooks)) created.push(a.cwd!);
  return { agents: agents as unknown as AgentConfig[], root, created };
}

/** The profiles that carry each role's prompt (its hint from the kit): added to a config's `profiles`. */
export function mainframeProfiles(): NonNullable<HubConfig['profiles']> {
  return Object.fromEntries(MAINFRAME_ROLES.map((r) => [MAINFRAME.agent(r.role), { name: r.role, mission: r.hint, working_style: `Your tools: ${r.tools}.`, communication: '', expertise: [] }]));
}

export type Boot = { team: number; created: boolean; agents: AgentConfig[]; channels: { name: string; id: number; created: boolean }[]; workspaces: string[]; root: string };

/**
 * The team (supervisor as lead), the channels and the eight members, all in the store. Running it again adds what is
 * missing and changes nothing else: members already there stay, channels already open get their members.
 */
export async function bootMainframe(cfg: HubConfig, store: Store, o: MainframeOptions = {}): Promise<Boot> {
  const { agents, created, root } = await mainframeAgents(cfg, o);
  const existing = store.teamByName(MAINFRAME.team);
  const lead = MAINFRAME.agent('supervisor');
  const team = existing?.id ?? store.createTeam(MAINFRAME.team, 'The AMP mainframe: one supervisor, seven roles, shared channels.',
    'Boot of #575. Each role carries its own tools; the supervisor never edits code; only io writes to the human; the watchdog is read-only plus pause.', lead, 'human');
  if (existing && existing.lead !== lead) store.setTeamLead(team, lead);
  // createTeam already put the lead in with the member role `lead`, as `team create --lead` does; joinTeam keeps that row.
  for (const a of agents) store.joinTeam(team, a.name, a.role);
  // createTeam makes its maker a member; the mainframe has exactly the eight roles.
  if (!existing) store.leaveTeam(team, 'human');
  const channels = Object.entries(MAINFRAME.channels).map(([name, roles]) => {
    const members = roles.map(MAINFRAME.agent);
    const open = store.room(name);
    if (!open) {
      const id = store.createRoom(name, members, 'hub');
      if (store.room(name)!.members.includes('hub')) store.leaveRoom(name, 'hub'); // the channel is the roles', not the maker's
      return { name, id, created: true };
    }
    for (const m of members) store.joinRoom(name, m);
    return { name, id: open.id, created: false };
  });
  return { team, created: !existing, agents, channels, workspaces: created, root };
}

/** The config with the mainframe in it: the eight agents, their profiles, and the workspace root. Validated on the way out. */
export function withMainframe(cfg: HubConfig, agents: AgentConfig[], root: string): HubConfig {
  const { orchestrator, ...rest } = cfg;
  return parseConfig({ ...JSON.parse(JSON.stringify(rest)), workspace: { root },
    agents: [...cfg.agents.filter((a) => !a.name.startsWith('mainframe-')), ...agents], ...(orchestrator ? { orchestrator } : {}),
    profiles: { ...cfg.profiles, ...mainframeProfiles() } });
}

/**
 * What `agentbox mainframe up` writes back into the config file: the keys it changes, over the file's own contents.
 * The agents start with the hub, so the hub is restarted after it.
 */
export function mainframeConfigPatch(cfg: HubConfig, booted: Boot, root: string, o: { repo?: string; tracker?: string[] } = {}): Record<string, unknown> {
  const next = withMainframe(cfg, booted.agents, root);
  const tracker = o.tracker && (cfg.tracker?.type === 'github' || cfg.github.repo)
    ? { ...(cfg.tracker ?? { type: 'github', repo: cfg.github.repo }), labels: o.tracker } : undefined;
  return { agents: next.agents, profiles: next.profiles, workspace: { root }, ...(o.repo ? { repo: { ...cfg.repo, path: resolve(o.repo) } } : {}),
    ...(tracker ? { tracker } : {}) };
}

/** The members as the board lists them: by role. */
export const mainframeBoard = (store: Store) =>
  store.teamMembers(store.teamByName(MAINFRAME.team)!.id).map((m) => `${m.agent} (${m.role})`);

/** One line of `mainframe status`: a role, up or down from its last event, its age, its channels, its state. */
export type RoleStatus = {
  role: string; name: string;
  /** The newest event of the member in ms, or null with none. */
  last_event: number | null;
  /** Age of the last event in ms, or null with none. */
  age_ms: number | null;
  up: boolean;
  /** Pending run steps of this role, by run. */
  pending: { run: number; step: number; title: string }[];
  /** The channels of the kit the member is in. */
  channels: string[];
  paused: boolean;
  task: number | null;
};

/** A minute without an event is down (#618): the same knob the stall alert uses by default. */
export const STATUS_DOWN_MS = 10 * 60_000;

/**
 * `agentbox mainframe status`: one line per role — up or down from its last event and its age, the pending run steps
 * of its role, the channels of the kit it is in, and whether it is paused (#618).
 */
export function mainframeStatus(store: Store, cfg: HubConfig, now: number = Date.now(), downMs: number = STATUS_DOWN_MS): RoleStatus[] {
  const names = MAINFRAME_ROLES.map((r) => MAINFRAME.agent(r.role));
  const last = new Map<string, number>();
  for (const e of store.eventsAfter(0, 100_000)) if (e.agent && names.includes(e.agent)) last.set(e.agent, Math.max(last.get(e.agent) ?? 0, e.at));
  const pending: { run: number; step: number; title: string; role: string }[] = [];
  for (const run of store.openRuns()) for (const s of store.runSteps(run.id))
    if (s.status === 'pending' && s.role) pending.push({ run: run.id, step: s.n, title: s.title, role: s.role });
  return MAINFRAME_ROLES.map((r) => {
    const name = MAINFRAME.agent(r.role);
    const at = last.get(name) ?? null;
    const channels = Object.entries(MAINFRAME.channels).filter(([, roles]) => roles.includes(r.role)).map(([ch]) => ch)
      .filter((ch) => store.room(ch)?.members.includes(name));
    const current = store.currentTask(name);
    return { role: r.role, name, last_event: at, age_ms: at === null ? null : now - at, up: at !== null && now - at <= downMs,
      pending: pending.filter((p) => p.role === r.role).map(({ run, step, title }) => ({ run, step, title })),
      channels, paused: store.isPaused(name), task: current?.id ?? null };
  });
}

/** One line of `mainframe status`. */
export const statusLine = (s: RoleStatus) =>
  `${s.name.padEnd(22)} ${s.up ? 'up' : 'down'}${s.age_ms === null ? ' (never)' : ` (${Math.round(s.age_ms / 1000)}s)`}` +
  `${s.paused ? ' PAUSED' : ''}${s.task !== null ? ` task ${s.task}` : ''}${s.pending.length ? ` pending: ${s.pending.map((p) => `run ${p.run} step ${p.step}`).join(', ')}` : ''}` +
  `${s.channels.length ? ` in ${s.channels.join(', ')}` : ''}`;

/**
 * `agentbox mainframe diff`: the kit against the config (#618). Every place the config drifted from the kit, as
 * `agentbox: profile reviewer: prompt differs (hash)`. Empty when the config is the kit; the CLI exits 1 on any.
 */
export function mainframeDiff(cfg: HubConfig): string[] {
  const out: string[] = [];
  const kit = Object.fromEntries(MAINFRAME_ROLES.map((r) => [MAINFRAME.agent(r.role), r]));
  const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 12);
  for (const [name, r] of Object.entries(kit)) {
    const a = cfg.agents.find((x) => x.name === name);
    if (!a) { out.push(`agent ${name}: missing from the config`); continue; }
    if (a.kit !== 'mainframe') out.push(`agent ${name}: kit is ${a.kit ?? 'none'}, the kit is mainframe`);
    if (a.role !== r.role) out.push(`agent ${name}: role is ${a.role ?? 'none'}, the kit is ${r.role}`);
    if (a.durable !== true) out.push(`agent ${name}: durable is ${a.durable}, the kit is true`);
    if (a.routing !== 'claim') out.push(`agent ${name}: routing is ${a.routing ?? 'unset'}, the kit is claim`);
    const t = ROLE_TOOLS[r.role];
    const allow = t.allow ?? [];
    const missing = allow.filter((x) => !a.tools?.allow?.includes(x));
    const extra = (a.tools?.allow ?? []).filter((x) => !allow.includes(x));
    if (missing.length) out.push(`agent ${name}: tools.allow lacks ${missing.join(', ')}`);
    if (extra.length) out.push(`agent ${name}: tools.allow has extra ${extra.join(', ')}`);
    if ((a.tools?.no_human ?? false) !== (t.no_human ?? false)) out.push(`agent ${name}: tools.no_human differs`);
    if ((a.tools?.lead ?? false) !== (t.lead ?? false)) out.push(`agent ${name}: tools.lead differs`);
    const profile = cfg.profiles?.[name];
    if (!profile) out.push(`profile ${name}: missing from the config`);
    else {
      if (profile.mission !== r.hint) out.push(`agent ${name}: profile ${name}: prompt differs (${hash(profile.mission)})`);
      if (profile.working_style !== `Your tools: ${r.tools}.`) out.push(`agent ${name}: profile ${name}: working style differs (${hash(profile.working_style)})`);
      if (profile.name !== r.role) out.push(`agent ${name}: profile ${name}: name differs`);
    }
  }
  return out;
}
