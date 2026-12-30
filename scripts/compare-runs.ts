// Comparison harness for TODO.SPEC.md / issue #46: run the same goal with a single agent and with
// the mixed team, more than once, and record the result so the two setups can be compared on
// result quality, wall time and turns.
//
// Both setups drive the real hub in-process with the scripted agent from test/fake-agent.ts
// (runner "local", no VM, key or network), so the comparison measures the hub's coordination:
//
//   solo — one agent runs the whole goal: implement (GITWRITE), then verify (REVIEW), one task
//     after the other on the same agent.
//   team — the scripted orchestrator (LOGIN GOAL) spawns a coder and a reviewer in its harness,
//     hands the same two steps to them and reports to the human.
//
// A run's quality is 1 when every step finished the way the script asserts (the committed work
// was seen by the verify step / the orchestrator reported all steps done), else 0. With scripted
// agents quality is a structural check, not a model score; against real harnesses it is where a
// held-out evaluation would plug in.
//
// Run: npm run compare -- [--goal default] [--runs 3] [--json out.json]
// Exit code is 0 when every run of both setups had quality 1.
//
// Results are recorded under docs/compare/<goal>.json and docs/compare/<goal>.md
// (overridable with --json for the JSON path). A goal names a pair of scripted
// workloads (the fake agent only understands its keywords); add one to GOALS.

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Bots, startBotServer } from '../hub/bots.ts';
import { parseConfig } from '../hub/config.ts';
import { Fleet } from '../hub/fleet.ts';
import { Repo } from '../hub/repo.ts';
import { Scheduler } from '../hub/scheduler.ts';
import { startServer } from '../hub/server.ts';
import { Store } from '../hub/store.ts';
import { Tokens } from '../hub/tokens.ts';

const FAKE = [process.execPath, fileURLToPath(new URL('../test/fake-agent.ts', import.meta.url))];

export type Setup = 'solo' | 'team';
/** A named pair of scripted workloads: the specs the solo agent gets and the message that starts the team. */
export type Goal = { name: string; solo: { implement: string; verify: string }; team: string };
export const GOALS: Record<string, Goal> = {
  default: { name: 'default', solo: { implement: 'GITWRITE', verify: 'REVIEW it' }, team: 'LOGIN GOAL' },
};
export type RunMetrics = {
  setup: Setup;
  run: number;
  quality: 0 | 1;
  wallMs: number;
  turns: number;
  /** Hub-recorded retry attempts across the run's tasks. */
  retries: number;
  tasks: { id: number; title: string; status: string; turns: number; wallMs: number | null }[];
  messages: number;
};

const freePort = () => new Promise<number>((ok) => {
  const probe = createNetServer();
  probe.listen(0, '127.0.0.1', () => { const { port } = probe.address() as { port: number }; probe.close(() => ok(port)); });
});

/** Runs git in `dir` and fails loudly: a repository that silently never came to be makes every later step fail elsewhere. */
const git = (dir: string, args: string[]) => {
  const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} in ${dir}: ${r.stderr.trim() || r.stdout.trim()}`);
};
/** `git init` on a named branch, on any git: `init -b` exists only since 2.28, so the branch is set by hand. */
const gitInit = (dir: string, branch = 'main') => {
  git(dir, ['init', '-q']);
  git(dir, ['symbolic-ref', 'HEAD', `refs/heads/${branch}`]);
};

/** The scripted agents' working directory: a throwaway git repo, so GITWRITE can commit there. */
const workDir = (dir: string) => {
  const work = join(dir, 'work');
  mkdirSync(work);
  gitInit(work);
  return work;
};

/** The "user's project" the solo hub mirrors: a repo with one commit. */
const srcRepo = (dir: string) => {
  const src = join(dir, 'src');
  mkdirSync(src);
  gitInit(src);
  writeFileSync(join(src, 'README'), 'project\n');
  git(src, ['add', '.']);
  git(src, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init']);
  return src;
};

function config(setup: Setup, port: number, db: string, dir: string) {
  const base = {
    port, db, tickMs: 50, maxAttempts: 2,
    vm: { image: 'agentbox:latest' },
  };
  if (setup === 'solo')
    return parseConfig({
      ...base,
      repo: { path: srcRepo(dir), mirror: join(dir, 'repo.git') },
      agents: [{ name: 'solo', kind: 'custom', command: FAKE, role: 'solo', runner: 'local', cwd: workDir(dir) }],
    });
  return parseConfig({
    ...base,
    orchestrator: 'fake',
    harnesses: { fake: { kind: 'custom', command: FAKE, runner: 'local', cwd: workDir(dir) } },
  });
}

async function until(cond: () => boolean, what: string, timeoutMs = 300_000) {
  const end = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await sleep(50);
  }
}

/** One goal, one setup, one fresh hub. Returns the metrics the comparison records. */
export async function runOnce(setup: Setup, run: number, goal: Goal = GOALS.default!): Promise<RunMetrics> {
  const dir = mkdtempSync(join(tmpdir(), 'compare-'));
  const cfg = config(setup, await freePort(), join(dir, 'hub.db'), dir);
  const store = new Store(cfg.db);
  const tokens = new Tokens(cfg.agents.map((a) => a.name));
  const bots = new Bots();
  const repo = cfg.repo && new Repo(cfg.repo, store);
  const scheduler = new Scheduler(cfg, store, tokens, repo);
  const fleet = new Fleet(cfg, store, tokens, scheduler);
  const http = await startServer({ cfg, store, tokens, scheduler, fleet, repo, bots });
  const botHttp = await startBotServer({ cfg, store, bots });
  scheduler.start();
  try {
    const started = Date.now();
    if (setup === 'solo') {
      const implement = store.createTask({ title: 'implement', spec: goal.solo.implement, role: 'solo', createdBy: 'human' });
      const verify = store.createTask({ title: 'verify', spec: goal.solo.verify, role: 'solo', createdBy: 'human', dependsOn: [implement] });
      await until(() => ['done', 'failed'].includes(store.task(verify)!.status), 'solo goal');
      const t1 = store.task(implement)!, t2 = store.task(verify)!;
      const metrics = new Map(store.taskMetrics().map((m) => [m.task_id, m]));
      const quality = (t1.status === 'done' && /^[0-9a-f]{40}$/.test(t1.commit_sha ?? '') &&
        t2.status === 'done' && t2.summary === 'saw commit: true') ? 1 : 0;
      return {
        setup, run, quality, wallMs: Date.now() - started,
        turns: [...metrics.values()].reduce((n, m) => n + m.turns, 0),
        retries: [t1, t2].reduce((n, t) => n + t.attempts, 0),
        tasks: [t1, t2].map((t) => ({ id: t.id, title: t.title, status: t.status, turns: metrics.get(t.id)!.turns, wallMs: metrics.get(t.id)!.wall_ms })),
        messages: store.recentMessages(1000).length,
      };
    }
    // team: the scripted orchestrator runs its goal flow and reports "all 2 done".
    store.send({ from: 'human', to: 'orchestrator-fake', body: goal.team, taskId: null });
    await until(() => store.recentMessages(1000).some((m) => m.sender === 'orchestrator-fake' && m.recipient === 'human' && m.body.includes('all 2 done')), 'team goal');
    const tasks = store.tasks();
    const metrics = new Map(store.taskMetrics().map((m) => [m.task_id, m]));
    const quality = tasks.length >= 2 && tasks.every((t) => t.status === 'done') ? 1 : 0;
    return {
      setup, run, quality, wallMs: Date.now() - started,
      turns: [...metrics.values()].reduce((n, m) => n + m.turns, 0),
      retries: tasks.reduce((n, t) => n + t.attempts, 0),
      tasks: tasks.map((t) => ({ id: t.id, title: t.title, status: t.status, turns: metrics.get(t.id)?.turns ?? 0, wallMs: metrics.get(t.id)?.wall_ms ?? null })),
      messages: store.recentMessages(1000).length,
    };
  } finally {
    await scheduler.stop();
    http.closeAllConnections(); http.close();
    botHttp.closeAllConnections(); botHttp.close();
    store.close();
  }
}

const markdown = (goal: Goal, all: RunMetrics[]) => [
  `# Comparison: goal "${goal.name}" — one agent vs the mixed team`,
  '',
  `Recorded ${new Date().toISOString()} by \`npm run compare -- --goal ${goal.name}\`. Scripted agents (test/fake-agent.ts, runner "local", no VM, key or network): quality is a structural check, not a model score.`,
  '',
  '| setup | run | quality | wall s | turns | retries | messages |',
  '|---|---|---|---|---|---|---|',
  ...all.map((m) => `| ${m.setup} | ${m.run} | ${m.quality} | ${(m.wallMs / 1000).toFixed(1)} | ${m.turns} | ${m.retries} | ${m.messages} |`),
  '',
  '| setup | runs | avg quality | avg wall s | avg turns | avg retries | avg messages |',
  '|---|---|---|---|---|---|---|',
  ...(['solo', 'team'] as Setup[]).map((setup) => {
    const ms = all.filter((m) => m.setup === setup);
    const avg = (f: (m: RunMetrics) => number) => ms.reduce((a, m) => a + f(m), 0) / ms.length;
    return `| ${setup} | ${ms.length} | ${avg((m) => m.quality).toFixed(2)} | ${(avg((m) => m.wallMs) / 1000).toFixed(1)} | ${avg((m) => m.turns).toFixed(1)} | ${avg((m) => m.retries).toFixed(1)} | ${avg((m) => m.messages).toFixed(1)} |`;
  }),
  '',
].join('\n');

const main = async () => {
  const flag = (name: string) => { const i = process.argv.indexOf(name); return i !== -1 ? process.argv[i + 1] : undefined; };
  const goalName = flag('--goal') ?? 'default';
  const goal = GOALS[goalName];
  if (!goal) { console.error(`unknown goal "${goalName}"; available: ${Object.keys(GOALS).join(', ')}`); process.exit(1); }
  const n = Number(flag('--runs')) > 0 ? Number(flag('--runs')) : 3;
  const all: RunMetrics[] = [];
  for (const setup of ['solo', 'team'] as Setup[])
    for (let run = 1; run <= n; run++) {
      const m = await runOnce(setup, run, goal);
      all.push(m);
      console.log(`${m.setup.padEnd(5)} run ${run}  quality=${m.quality}  wall=${(m.wallMs / 1000).toFixed(1)}s  turns=${m.turns}  retries=${m.retries}  messages=${m.messages}`);
    }
  console.log('\naverages:');
  for (const setup of ['solo', 'team'] as Setup[]) {
    const ms = all.filter((m) => m.setup === setup);
    const avg = (f: (m: RunMetrics) => number) => ms.reduce((a, m) => a + f(m), 0) / ms.length;
    console.log(`  ${setup.padEnd(5)} quality=${avg((m) => m.quality).toFixed(2)}  wall=${(avg((m) => m.wallMs) / 1000).toFixed(1)}s  turns=${avg((m) => m.turns).toFixed(1)}  retries=${avg((m) => m.retries).toFixed(1)}  messages=${avg((m) => m.messages).toFixed(1)}`);
  }
  const docsDir = join(fileURLToPath(new URL('..', import.meta.url)), 'docs', 'compare');
  mkdirSync(docsDir, { recursive: true });
  const jsonPath = flag('--json') ?? join(docsDir, `${goal.name}.json`);
  writeFileSync(jsonPath, JSON.stringify(all, null, 2));
  writeFileSync(join(docsDir, `${goal.name}.md`), markdown(goal, all));
  console.log(`\nrecorded: ${jsonPath} and docs/compare/${goal.name}.md`);
  const clean = all.every((m) => m.quality === 1);
  console.log(clean ? 'all runs quality 1' : 'some runs failed their quality check');
  process.exit(clean ? 0 : 1);
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch((e) => { console.error(e?.message || e); process.exit(1); });
