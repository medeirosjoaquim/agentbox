// The eval harness (#352): one configuration applied to the task set, N times, each run on a fresh hub and fresh
// repositories; metrics from the hub's own records; results under eval/results/<timestamp>/.
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { canSteer } from '../hub/agents.ts';
import { Bots, startBotServer } from '../hub/bots.ts';
import { parseConfig, routingOf, type AgentConfig, type HubConfig } from '../hub/config.ts';
import { Fleet } from '../hub/fleet.ts';
import { Scheduler } from '../hub/scheduler.ts';
import { startServer } from '../hub/server.ts';
import { Store } from '../hub/store.ts';
import { Tokens } from '../hub/tokens.ts';
import { computeMetrics, mergedGreen, mergedPerDollar, type GreenTask, type MergeGreen } from './metrics.ts';
import { CAN } from './solver.ts';
import { mergedTree } from '../hub/mergetree.ts';

export const EVAL_ROOT = fileURLToPath(new URL('.', import.meta.url));

export const EvalConfig = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  repetitions: z.number().int().min(1).max(20).default(3),
  /** "all", "train", "dev", or task names separated by commas. The splits are fixed in eval/tasks/manifest.json. */
  tasks: z.string().default('all'),
  coordination: z.object({ pattern: z.enum(['solo', 'pair', 'swarm', 'message-swarm']), routing: z.enum(['push', 'claim', 'auto']).default('auto'), workers: z.number().int().min(2).max(8).default(3) }),
  /** lead: the orchestrator merges (autoPrAfter the reviewer); human: nobody merges, work stays on task branches. */
  merge: z.enum(['lead', 'human']),
  /** Harness and model per role. The lead role is used when merge is lead. */
  roles: z.record(z.string(), z.object({ harness: z.string(), model: z.string().nullable().default(null) })),
  budget: z.object({ turns: z.number().int().positive(), minutes: z.number().positive() }),
  /** Where the real harnesses' keys come from: the msb store references, as in hub.config.json. */
  secrets: z.record(z.string(), z.record(z.string(), z.object({ store: z.string(), hosts: z.array(z.string()) }))).default({}),
  image: z.string().optional(),
});
export type EvalConfig = z.output<typeof EvalConfig>;

export const loadEvalConfig = (file: string): EvalConfig => EvalConfig.parse(JSON.parse(readFileSync(file, 'utf8')));

/** Every task folder under eval/tasks, by name. */
export const allTasks = () => readdirSync(join(EVAL_ROOT, 'tasks'), { withFileTypes: true }).filter((d) => d.isDirectory() && existsSync(join(EVAL_ROOT, 'tasks', d.name, 'check.sh'))).map((d) => d.name);

/** One task of the fixed task set (#375): its id, its split for the optimization, and what kind of work it is. */
export type TaskInfo = { id: number; name: string; kind: string; split: 'train' | 'dev'; parts: boolean };
/** The manifest is data: which task is in which split, fixed by id, so runs and settings stay comparable. */
export const MANIFEST: { tasks: TaskInfo[] } = JSON.parse(readFileSync(join(EVAL_ROOT, 'tasks', 'manifest.json'), 'utf8'));
export const taskInfo = (name: string) => MANIFEST.tasks.find((t) => t.name === name);
export const splitOf = (name: string) => taskInfo(name)?.split ?? null;
/** The task names of a split, in id order; any other input is a list of names. */
export const tasksOfSplit = (which: string): string[] | null =>
  which === 'train' || which === 'dev' ? MANIFEST.tasks.filter((t) => t.split === which).map((t) => t.name) : null;

const sh = (cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env) =>
  spawnSync(cmd, args, { cwd, encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] });

/**
 * A stand-in msb that runs every exec on the host, so the real harnesses' command lines are used without a VM.
 * `create` is remembered per VM: its `-e` settings are applied on every `exec` in that VM, as on a real one.
 */
export function standInMsb(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'msb');
  writeFileSync(file, `#!/bin/bash
here=$(dirname "$0"); mkdir -p "$here/env"
[ "$1" = exec ] || [ "$1" = create ] || exit 0
what="$1"; shift
name=; given=()
while [ $# -gt 0 ]; do case "$1" in
  --name) name="$2"; shift 2;; -w) cd "$2"; shift 2;;
  -e) given+=("\${2/host.microsandbox.internal/127.0.0.1}"); shift 2;;
  --) shift; break;; -*) shift;; *) if [ -z "$name" ]; then name="$1"; fi; shift;; esac; done # exec names its VM by position
[ -n "$name" ] || { echo "msb: no --name" >&2; exit 2; }
envs=()
if [ "$what" = exec ] && [ -f "$here/env/$name" ]; then while IFS= read -r line; do envs+=("$line"); done < "$here/env/$name"; fi
envs+=("\${given[@]}")
if [ "$what" = create ]; then printf '%s\n' "\${envs[@]}" > "$here/env/$name"; exit 0; fi
for e in "\${envs[@]}"; do export "$e"; done
exec "$@"
`);
  chmodSync(file, 0o755);
  return dir;
}

async function freePort() {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await new Promise((r) => probe.once('listening', r));
  const { port } = probe.address() as AddressInfo;
  probe.close();
  return port;
}

/** The spec an agent gets for a task: its text, with the name (and part, for multi-part tasks) the solver keys on. */
export function taskSpec(task: string, part?: { name: string; text: string }, coordination?: { pattern: EvalConfig['coordination']['pattern']; workers: number; merge?: 'lead' | 'human' }): string {
  const text = readFileSync(join(EVAL_ROOT, 'tasks', task, 'task.md'), 'utf8').trim();
  // The coordination block (#279) makes the pattern a property of the task, enforced by the hub rather than by a prompt.
  const block = !coordination || coordination.pattern === 'solo' ? '\ncoordination:\n  pattern: solo\n'
    : coordination.pattern === 'pair' ? `\ncoordination:\n  pattern: pair\n  reviewer: reviewer${coordination.merge === 'lead' ? '\n  merge: lead' : ''}\n`
    : `\ncoordination:\n  pattern: swarm\n  max_concurrency: ${coordination.workers}\n`;
  return `Eval task: ${task}${part ? `\nEval part: ${part.name}\n\nDo this part only: ${part.text}\n\nThe whole task, for context:\n` : '\n'}${text}\n\nWork in the current directory, commit to the current branch, and call finish_task with the commit hash.${block}`;
}

/** Multi-part tasks: the parts a second agent should take, cut from the task text between "Part A" and "Part B". */
export function partsOf(task: string): { name: string; text: string }[] {
  const text = readFileSync(join(EVAL_ROOT, 'tasks', task, 'task.md'), 'utf8');
  const a = /Part A:([^]*?)Part B:([^]*?)(?:\n\n|$)/.exec(text);
  if (!a) return [];
  return [{ name: 'part-a', text: a[1]!.trim() }, { name: 'part-b', text: a[2]!.trim() }];
}

/** The agents of a configuration, and the harnesses they come from. A lead is an orchestrator made from its harness. */
export function evalRoster(c: EvalConfig, command?: string[]): { agents: AgentConfig[]; harnesses: Record<string, Record<string, unknown>>; orchestrator?: string } {
  const base = (role: string) => {
    const r = c.roles[role];
    if (!r) throw new Error(`The configuration names no harness for the role "${role}".`);
    return { kind: r.harness as AgentConfig['kind'], runner: 'msb' as const, ...(r.model ? { model: r.model } : {}), ...(command ? { command } : {}),
      ...(c.secrets[role] ? { secrets: c.secrets[role]! } : {}), ...(c.coordination.routing === 'auto' ? {} : { routing: c.coordination.routing as 'push' | 'claim' }),
      env: { EVAL_STYLE: c.coordination.pattern } }; // the scripted solver reads it to know how to find work; a real harness ignores it
  };
  const harnesses: Record<string, Record<string, unknown>> = {};
  const agent = (role: string, n: number): AgentConfig => {
    const h = `eval-${role}`;
    harnesses[h] = base(role);
    return { ...base(role), name: `${role}-${n}`, role, ports: [], orchestrator: false, harness: h } as unknown as AgentConfig;
  };
  const n = c.coordination.pattern === 'solo' ? 1 : c.coordination.pattern === 'pair' ? 2 : c.coordination.workers;
  const agents = c.coordination.pattern === 'pair'
    ? [agent('coder', 1), agent('reviewer', 1)]
    : Array.from({ length: n }, (_, i) => agent('coder', i + 1));
  // merge: lead -> an orchestrator of the lead role's harness merges (the reviewer's done opens a PR).
  if (c.merge !== 'lead') return { agents, harnesses };
  if (!c.roles.lead) throw new Error('merge "lead" needs a harness for the role "lead".');
  harnesses['eval-lead'] = base('lead');
  return { agents, harnesses, orchestrator: 'eval-lead' };
}

export type RunResult = {
  config: string; repetition: number; dir: string;
  success: number; tasks: (GreenTask & { split: 'train' | 'dev' | null; status: string; ms: number | null })[];
  /** Merged-and-green per dollar (#480), eval/metrics.ts; null only if the run has no tasks. */
  merge_green: MergeGreen | null;
  /** The coordination setting the set ran under, so the same tasks can be compared across settings. */
  coordination: EvalConfig['coordination']; merge: EvalConfig['merge'];
  /** How work reached the agents, as resolved from the configuration: push or claim. */
  routing: 'push' | 'claim';
  wall_ms: number; turns: Record<string, number>; turns_mean: number; tokens_in: number; tokens_out: number; cost_usd: number | null;
  messages: number; room_posts: number; reassignments: number; interventions: number;
  /** 0 to 100, from the event log; eval/metrics.ts says how. */
  communication: number;
  /** Tasks whose pull request the tracker saw merged (#619), and that over the meter's dollars; null: no priced cost. */
  merged: number; merged_per_dollar: number | null;
};

/** One run: a fresh hub, the task set once, the metrics from its records. */
export async function runOnce(c: EvalConfig, tasks: string[], repetition: number, dir: string, opts: { command?: string[]; solverWork?: string }): Promise<RunResult> {
  const real = !opts.command; // real harnesses need the keys and the image of a real hub; the smoke test passes a command
  const work = mkdtempSync(join(tmpdir(), `eval-${c.name}-`));
  const src = join(work, 'src'), mirror = join(work, 'repo.git');
  // git 2.25 has no `init -b`: the first branch is set by hand.
  execFileSync('git', ['init', '-q', src]);
  execFileSync('git', ['-C', src, 'symbolic-ref', 'HEAD', 'refs/heads/main']);
  execFileSync('git', ['-C', src, '-c', 'user.name=eval', '-c', 'user.email=eval@eval', 'commit', '-q', '--allow-empty', '-m', 'init']);
  const { agents: roster, harnesses, orchestrator } = evalRoster(c, opts.command);
  const agents = roster;
  // Each agent works in a checkout of the project, as in a real VM; the stand-in msb runs it on the host.
  for (const a of agents) {
    const w = join(work, `w-${a.name}`);
    execFileSync('git', ['clone', '-q', src, w]);
    (a as { cwd?: string }).cwd = real ? '/work' : w;
    execFileSync('git', ['-C', w, 'config', 'user.name', 'a'], { stdio: 'ignore' });
    execFileSync('git', ['-C', w, 'config', 'user.email', 'a@a'], { stdio: 'ignore' });
  }
  const cfg: HubConfig = parseConfig({
    port: await freePort(), db: join(dir, `hub-${repetition}.db`), tickMs: 50, maxAttempts: 1,
    // The run's budget bounds the turns; the per-agent hourly limit of a long-lived hub would stop a solo agent at 30 tasks.
    turnTimeoutMs: 10 * 60_000, idleStopMs: 0, stallMs: 5 * 60_000, maxTurnsPerHour: 10_000, harnesses, ...(orchestrator ? { orchestrator } : {}),
    ...(real ? { repo: { path: src, mirror, branch: 'main' } } : {}),
    ...(c.merge === 'lead' ? { github: { autoPrAfter: 'reviewer' } } : {}),
    limits: { turns: c.budget.turns, minutes: c.budget.minutes },
    coordination: { routing: c.coordination.routing }, // each configuration runs as it says; auto follows the roster size
    ...(c.image ? { vm: { image: c.image } } : {}),
    agents,
  } as Record<string, unknown>);
  const store = new Store(cfg.db);
  const tokens = new Tokens(cfg.agents.map((a) => a.name));
  const bots = new Bots();
  const repo = cfg.repo && new (await import('../hub/repo.ts')).Repo(cfg.repo, store);
  const scheduler = new Scheduler(cfg, store, tokens, repo);
  const fleet = new Fleet(cfg, store, tokens, scheduler);
  const closers: { closeAllConnections(): void; close(): void }[] = [];
  const startedAt = Date.now();
  try {
    closers.push(await startServer({ cfg, store, tokens, scheduler, fleet, repo, bots }));
    closers.push(await startBotServer({ cfg, store, bots }));
    scheduler.start();
    // The task set, in order; a multi-part task is two tasks when the pattern has more than one worker.
    const multi = agents.length > 1;
    const ids: { task: string; id: number }[] = [];
    for (const task of tasks) {
      const parts = multi ? partsOf(task) : [];
      if (parts.length) for (const p of parts) ids.push({ task, id: store.createTask({ title: `${task}: ${p.name}`, spec: taskSpec(task, p, { ...c.coordination, merge: c.merge }), role: 'coder', createdBy: 'human' }) });
      else ids.push({ task, id: store.createTask({ title: task, spec: taskSpec(task, undefined, { ...c.coordination, merge: c.merge }), role: 'coder', createdBy: 'human' }) });
    }
    // Setup runs in every checkout before any turn; on a real VM it runs through msb.
    for (const task of tasks) for (const a of agents) {
      const cwd = (a as { cwd?: string }).cwd!;
      const script = join(EVAL_ROOT, 'tasks', task, 'setup.sh');
      if (real) spawnSync('msb', ['exec', '--no-stdin', '-q', a.name, '--', 'sh', '-c', 'cat > /tmp/setup.sh && sh /tmp/setup.sh'], { input: readFileSync(script), stdio: ['pipe', 'ignore', 'pipe'] });
      else spawnSync('sh', [script], { cwd });
    }
    const deadline = Date.now() + c.budget.minutes * 60_000 + 60_000;
    const open = () => ids.filter((x) => !['done', 'failed'].includes(store.task(x.id)!.status));
    while (open().length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    const unfinished = open().map((x) => x.id);
    for (const id of unfinished) store.finish(id, 'failed', 'eval: still open when the budget ended', null, 'gave_up');
    // check.sh on each worker's tree that ran the task: the collected work is the agent's committed tree.
    const results = tasks.map((task) => {
      const mine = ids.filter((x) => x.task === task);
      const owners = [...new Set(mine.map((x) => store.task(x.id)!.owner).filter((o): o is string => !!o))];
      let ok = false;
      if (owners.length) {
        // One owner: its tree is the work. Several (a two-part task on the stand-in, where each worker has its own
        // tree and nothing collects the commits): a scratch tree with every owner's committed changes, as a merge would give.
        const treeOf = (o: string) => (agents.find((a) => a.name === o) as { cwd?: string }).cwd!;
        let cwd = treeOf(owners[0]!);
        if (owners.length > 1) {
          cwd = mkdtempSync(join(tmpdir(), 'eval-tree-'));
          for (const f of readdirSync(src)) if (f !== '.git') copyFileSync(join(src, f), join(cwd, f));
          for (const o of owners) {
            // Everything the owner committed since its clone began (origin/main stays at the start): several tasks may be one owner's.
            const changed = sh('git', ['-C', treeOf(o), 'diff', '--name-only', 'origin/main'], treeOf(o)).stdout.split('\n').filter(Boolean);
            for (const f of changed) { mkdirSync(dirname(join(cwd, f)), { recursive: true }); copyFileSync(join(treeOf(o), f), join(cwd, f)); }
          }
        }
        const check = real
          ? sh('msb', ['exec', '--no-stdin', '-q', owners[0]!, '--', 'sh', '-c', 'cat > /tmp/check.sh && sh /tmp/check.sh'], cwd, { input: readFileSync(join(EVAL_ROOT, 'tasks', task, 'check.sh')) } as never)
          : sh('sh', [join(EVAL_ROOT, 'tasks', task, 'check.sh')], cwd);
        ok = check.status === 0;
      }
      const ms = mine.map((x) => store.taskMetrics().find((m) => m.task_id === x.id)?.wall_ms ?? null)[0] ?? null;
      return { task, split: splitOf(task), ok, merged_ok: real || !owners.length ? null : false, status: mine.map((x) => store.task(x.id)!.status).join(','), ms };
    });
    // Merged-and-green (#480): every worker's branch merged into one tree, as an integration would, then each check.sh on it.
    // Only on the stand-in: the trees are on the host. A real-VM run leaves merged_ok null, and the metric says so.
    const everyone = [...new Set(results.flatMap(() => ids.map((x) => store.task(x.id)!.owner).filter((o): o is string => !!o)))];
    if (!real && everyone.length) {
      const scratch = mkdtempSync(join(tmpdir(), 'eval-merge-'));
      try {
        execFileSync('git', ['init', '-q', scratch]);
        const cloneOf = (o: string) => (agents.find((a) => a.name === o) as { cwd?: string }).cwd!;
        for (const o of everyone) execFileSync('git', ['-C', scratch, 'fetch', '-q', cloneOf(o), 'HEAD:refs/heads/w-' + o]);
        const base = sh('git', ['-C', cloneOf(everyone[0]!), 'rev-parse', 'origin/main'], cloneOf(everyone[0]!)).stdout.trim();
        // A linear merge of the branches in turn; the first conflict means the run does not integrate, and nothing is green.
        let merged: string | null = base;
        for (const o of everyone) {
          if (merged === null) break;
          // One merge for every git: 2.25 cannot write the tree, so the helper merges for real there (#549).
          const tree = await mergedTree(scratch, merged, `w-${o}`);
          merged = tree ? sh('git', ['-C', scratch, 'commit-tree', tree, '-p', merged, '-p', `w-${o}`], scratch).stdout.trim() : null;
        }
        const treeDir = join(scratch, 'tree');
        if (merged !== null) {
          mkdirSync(treeDir);
          const tarball = join(scratch, 'tree.tar');
          sh('git', ['-C', scratch, 'archive', '--format=tar', '-o', tarball, merged], scratch);
          sh('tar', ['-xf', tarball, '-C', treeDir], treeDir);
        }
        for (const r of results) r.merged_ok = merged === null ? false : sh('sh', [join(EVAL_ROOT, 'tasks', r.task, 'check.sh')], treeDir).status === 0;
      } finally { rmSync(scratch, { recursive: true, force: true }); }
    }
    const metrics = store.taskMetrics();
    const turns: Record<string, number> = {};
    for (const a of cfg.agents) turns[a.name] = store.turnsLastHour(a.name);
    const calls = store.calls();
    const cost = calls.length && calls.every((x) => x.priced) ? calls.reduce((t, x) => t + (x.cost_usd ?? 0), 0) : null;
    const log = store.eventsAfter(0, 100_000);
    const communication = computeMetrics(log).communication;
    // Merged work (#619): what the tracker decided, over the meter's dollars. The board counts the same tasks.
    const merged = store.tasks().filter((t) => t.merged_at !== null).length;
    return {
      config: c.name, repetition, dir, success: results.filter((r) => r.ok).length, tasks: results, merge_green: mergedGreen(results, calls),
      coordination: c.coordination, merge: c.merge, routing: routingOf(cfg),
      wall_ms: Date.now() - startedAt, turns, turns_mean: metrics.reduce((n, m) => n + m.turns, 0) / Math.max(1, cfg.agents.length),
      tokens_in: calls.reduce((t, x) => t + x.tokens_in, 0), tokens_out: calls.reduce((t, x) => t + x.tokens_out, 0), cost_usd: cost,
      messages: store.recentMessages(100_000).length, room_posts: store.roomSize('coordination'), communication,
      merged, merged_per_dollar: mergedPerDollar(merged, calls).per_dollar,
      reassignments: (() => { const per = new Map<number, number>(); for (const e of log) if (e.kind === 'dispatch' && e.task_id !== null) per.set(e.task_id, (per.get(e.task_id) ?? 0) + 1); return [...per.values()].reduce((n, c) => n + Math.max(0, c - 1), 0); })(), // claims beyond the first, per task
      interventions: log.filter((e) => e.kind === 'decision' || e.kind === 'operator').length,
      ...({ timeline: store.timeline(), log } as object),
    } as RunResult;
  } finally {
    await scheduler.stop().catch(() => {});
    for (const s of closers) { s.closeAllConnections(); s.close(); }
    store.close();
    rmSync(work, { recursive: true, force: true });
  }
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const spread = (xs: number[]) => Math.sqrt(mean(xs.map((x) => (x - mean(xs)) ** 2)));
const fmt = (xs: (number | null)[]) => (xs.every((x) => x === null) ? '-' : `${mean(xs.map((x) => x ?? 0)).toFixed(1)} ± ${spread(xs.map((x) => x ?? 0)).toFixed(1)}`);

/** The summary table of a results directory: one row per configuration. */
export function summaryTable(rows: { config: string; results: RunResult[] }[]): string {
  const head = '| configuration | routing | runs | success (of tasks) | communication | wall s | turns per agent | tokens in | tokens out | cost usd | messages | reassignments | interventions |\n|---|---|---|---|---|---|---|---|---|---|---|---|';
  return [head, ...rows.map(({ config, results }) => {
    const per = results.map((r) => r.success / Math.max(1, r.tasks.length));
    return `| ${config} | ${[...new Set(results.map((r) => r.routing))].join('/')} | ${results.length} | ${(mean(per) * 100).toFixed(0)}% | ${fmt(results.map((r) => r.communication))} | ${fmt(results.map((r) => r.wall_ms / 1000))} | ${fmt(results.map((r) => r.turns_mean))} | ${fmt(results.map((r) => r.tokens_in))} | ${fmt(results.map((r) => r.tokens_out))} | ${fmt(results.map((r) => r.cost_usd))} | ${fmt(results.map((r) => r.messages))} | ${fmt(results.map((r) => r.reassignments))} | ${fmt(results.map((r) => r.interventions))} |`;
  })].join('\n');
}

/**
 * Which of `tasks` a run uses: with a solver (`can` = the names it answers to), those it can do; the others are
 * skipped, with their names, so a solver run never waits out its budget on them (#434). Without a solver, all.
 */
export function splitSolvable(tasks: string[], can: readonly string[] | null): { runnable: string[]; skipped: string[] } {
  if (can === null) return { runnable: [...tasks], skipped: [] };
  const runnable = tasks.filter((t) => can.includes(t));
  return { runnable, skipped: tasks.filter((t) => !runnable.includes(t)) };
}

export type EvalOptions = { tasks?: string[]; repetitions?: number; resultsRoot?: string; command?: string[]; configs?: string[] };

/** Runs every configuration N times; writes events, metrics and summary.md under eval/results/<timestamp>/. */
export async function runEval(configs0: EvalConfig[], opts: EvalOptions = {}): Promise<{ dir: string; summary: string; results: RunResult[] }> {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '');
  const dir = join(opts.resultsRoot ?? join(EVAL_ROOT, 'results'), stamp);
  mkdirSync(dir, { recursive: true });
  const all = allTasks();
  const named = (s: string) => (tasksOfSplit(s) ?? s.split(',').map((x) => x.trim()));
  const tasks = opts.tasks ?? (configs0.some((c) => c.tasks !== 'all') ? named(configs0[0]!.tasks) : all);
  // The scripted solver answers by name: a task it has no solution for would only wait out the budget (#434).
  const { runnable, skipped } = splitSolvable(tasks, opts.command ? CAN : null);
  if (skipped.length) console.log(`solver has no scripted solution for ${skipped.length} task(s); skipped: ${skipped.join(', ')}`);
  for (const t of tasks) if (!all.includes(t)) throw new Error(`No eval task "${t}". Have: ${all.join(', ')}`);
  const results: RunResult[] = [];
  for (const c of configs0) {
    mkdirSync(join(dir, c.name), { recursive: true });
    writeFileSync(join(dir, c.name, 'config.json'), JSON.stringify(c, null, 2));
    for (let r = 1; r <= (opts.repetitions ?? c.repetitions); r++) {
      const run = await runOnce(c, runnable, r, join(dir, c.name), { command: opts.command }); // only what the solver can do
      const { timeline, log, ...metrics } = run as RunResult & { timeline: unknown; log: unknown };
      writeFileSync(join(dir, c.name, `run-${r}.communication.json`), JSON.stringify(computeMetrics(log as Parameters<typeof computeMetrics>[0]), null, 2)); // eval/metrics.ts, from the log alone
      writeFileSync(join(dir, c.name, `run-${r}.events.json`), JSON.stringify({ timeline, log }, null, 2));
      writeFileSync(join(dir, c.name, `run-${r}.metrics.json`), JSON.stringify(metrics, null, 2));
      results.push(run);
      console.log(`${c.name} run ${r}: ${run.success}/${run.tasks.length} tasks, ${Math.round(run.wall_ms / 1000)} s`);
    }
  }
  const summary = `# Eval results ${stamp}\n\nTasks: ${runnable.join(', ')}.${skipped.length ? ` Skipped, no scripted solution: ${skipped.join(', ')}.` : ''} Each cell: mean ± spread over the repetitions.\n\n${summaryTable(configs0.map((c) => ({ config: c.name, results: results.filter((r) => r.config === c.name) })))}\n`;
  writeFileSync(join(dir, 'summary.md'), summary);
  return { dir, summary, results };
}
