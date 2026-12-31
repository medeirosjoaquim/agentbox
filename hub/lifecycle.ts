// Live runs (#322): one call makes a run directory, provisions the agents of a kit, posts the goal as the first task
// and returns the run id. The hub that runs it can end by itself when everything is parked (--stop-when-idle).
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseConfig, type AgentConfig, type HubConfig } from './config.ts';
import { loadConfig } from './config.ts';
import { OPERATOR_FILE, operator } from './operator.ts';
import type { Store } from './store.ts';

/** Kits: named presets of tools and pattern. */
export const KITS = {
  team: { routing: 'claim' as const, description: 'board, git and claim: every agent claims work for itself' },
  chat: { routing: 'push' as const, description: 'rooms only: conversation, no tasks' },
  review: { routing: 'claim' as const, description: 'team, and finished work is reviewed in pairs' },
  mainframe: { routing: 'claim' as const, description: 'eight roles: supervisor, storage, net, io, watchdog, batch-1..3' },
};

/** Mainframe kit roles (#514): each has a role name, prompt hint, and tool restrictions. */
export const MAINFRAME_ROLES = [
  { role: 'supervisor', hint: 'Decompose the aim into tasks and dispatch to the team. Never edit code yourself.', tools: 'board, git, team' },
  { role: 'storage', hint: 'Handle repository, file, and database access. Read and write data, never code.', tools: 'repo, file, db' },
  { role: 'net', hint: 'HTTP, webhooks, search. Read-only network access.', tools: 'http, webhook, search' },
  { role: 'io', hint: 'Human-facing replies and approval prompts.', tools: 'chat, approval' },
  { role: 'watchdog', hint: 'Watch budget, latency, stalls. May pause a member. Read-only plus pause/report.', tools: 'board, budget, pause' },
  { role: 'batch-1', hint: 'Parallel worker. Claim tasks from the shared queue.', tools: 'board, git, claim' },
  { role: 'batch-2', hint: 'Parallel worker. Claim tasks from the shared queue.', tools: 'board, git, claim' },
  { role: 'batch-3', hint: 'Parallel worker. Claim tasks from the shared queue.', tools: 'board, git, claim' },
] as const;

/** "codex:gpt-5=2,claude" -> [{ harness: 'codex', model: 'gpt-5', count: 2 }, { harness: 'claude', model: null, count: 1 }] */
export function parseRoster(text: string): { harness: string; model: string | null; count: number }[] {
  return text.split(',').map((s) => s.trim()).filter(Boolean).map((entry) => {
    const m = /^([a-z0-9][a-z0-9-]*)(?::([\w.-]+))?(?:=(\d{1,3}))?$/.exec(entry);
    if (!m) throw new Error(`Bad agent "${entry}": write harness, harness:model or harness:model=count.`);
    return { harness: m[1]!, model: m[2] ?? null, count: Number(m[3] ?? 1) };
  });
}

/** The agents of a run: one per roster entry, named <harness>-<n>, all with the kit. */
export function rosterAgents(roster: ReturnType<typeof parseRoster>, kit: keyof typeof KITS): AgentConfig[] {
  // The config fills the rest (cwd, secrets, env...) when the run's hub parses it.
  return roster.flatMap((r) => Array.from({ length: r.count }, (_, i) => ({
    name: `${r.harness}-${i + 1}`, kind: r.harness, role: 'coder', runner: 'msb',
    ...(r.model ? { model: r.model } : {}), kit, routing: KITS[kit].routing,
  }))) as unknown as AgentConfig[];
}

/** A goal with several lines of work becomes one task per line; one line is one task. */
export const goalTasks = (goal: string): { title: string; spec: string }[] => {
  const lines = goal.split('\n').map((l) => l.trim()).filter(Boolean);
  return lines.map((l, i) => ({ title: l.length > 80 ? `${l.slice(0, 77)}...` : l, spec: l }));
};

/** What a finished run leaves behind: outcomes, open tasks and spend. */
export function runSummary(store: Store, reason: string, startedAt: number) {
  const tasks = store.tasks();
  const metrics = new Map(store.taskMetrics().map((m) => [m.task_id, m]));
  return {
    reason, started_at: new Date(startedAt).toISOString(), ended_at: new Date().toISOString(),
    outcomes: { done: tasks.filter((t) => t.status === 'done').length, failed: tasks.filter((t) => t.status === 'failed').length,
      open: tasks.filter((t) => ['ready', 'running', 'waiting'].includes(t.status)).length },
    open_tasks: tasks.filter((t) => ['ready', 'running', 'waiting'].includes(t.status)).map((t) => ({ id: t.id, title: t.title, status: t.status, owner: t.owner })),
    tasks: tasks.map((t) => ({ id: t.id, title: t.title, status: t.status, owner: t.owner, summary: t.summary, commit: t.commit_sha, attempts: t.attempts })),
    cost: { turns: [...metrics.values()].reduce((n, m) => n + m.turns, 0), active_ms: [...metrics.values()].reduce((n, m) => n + (m.active_ms ?? 0), 0),
      usd: 'unknown', note: 'the hub cannot measure what was spent' },
    notes: store.noteTitles().length, findings: store.openFindingCount(),
  };
}

export type RunOptions = { goal: string; agents: string; kit: keyof typeof KITS; budgetUsd?: number; seconds?: number; stopWhenIdle: boolean; base: HubConfig; runsRoot: string; port: number };

/** Makes the run directory, starts a hub in it, posts the goal, returns the run id and directory. */
export async function startLiveRun(o: RunOptions): Promise<{ id: string; dir: string; pid: number }> {
  const roster = parseRoster(o.agents);
  const id = `run-${new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '')}`;
  const dir = join(o.runsRoot, id);
  mkdirSync(dir, { recursive: true });
  const agents = rosterAgents(roster, o.kit);
  // The run keeps the base's harnesses, repo, vm and limits; its agents and kit are its own.
  const { agents: _base, orchestrator: _lead, limits: _limits, ...rest } = o.base;
  const raw = { ...JSON.parse(JSON.stringify(rest)), port: o.port, db: join(dir, 'hub.db'), agents, harnesses: { ...o.base.harnesses },
    runDir: dir, ...(o.stopWhenIdle ? { stopWhenIdleMs: 10_000 } : {}), ...(o.seconds ? { runSeconds: o.seconds } : {}) } as Record<string, unknown>;
  // --budget-usd is recorded with the run: the hub cannot measure dollars, so it is for the summary, not a stop.
  writeFileSync(join(dir, 'limits.json'), JSON.stringify({ budgetUsd: o.budgetUsd ?? null, seconds: o.seconds ?? null }));
  if (o.kit === 'chat') delete raw.repo; // no work to share a repository for
  writeFileSync(join(dir, 'hub.config.json'), JSON.stringify(raw, null, 2));
  writeFileSync(join(dir, 'goal.txt'), o.goal + '\n');
  const child = spawn(process.execPath, [fileURLToPath(new URL('./main.ts', import.meta.url))], {
    env: { ...process.env, HUB_CONFIG: join(dir, 'hub.config.json') }, stdio: ['ignore', 'inherit', 'inherit'] });
  // The operator key appears once the hub listens; then the goal goes in as the first task.
  const db = join(dir, 'hub.db');
  const end = Date.now() + 120_000;
  while (Date.now() < end) { try { await operator({ ...parseConfig(raw), db } as HubConfig, 'status', {}); break; } catch { await sleep(500); } }
  const cfg = { ...parseConfig(raw), db } as HubConfig;
  for (const t of goalTasks(o.goal)) await operator(cfg, 'goal', { title: t.title, spec: t.spec, role: 'coder' });
  return { id, dir, pid: child.pid! };
}
