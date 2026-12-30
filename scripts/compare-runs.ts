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
// Run: npm run compare:runs -- [--runs 3] [--json out.json]
// Exit code is 0 when every run of both setups had quality 1.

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
export type RunMetrics = {
  setup: Setup;
  run: number;
  quality: 0 | 1;
  wallMs: number;
  turns: number;
  tasks: { id: number; title: string; status: string; turns: number; wallMs: number | null }[];
  messages: number;
};

const freePort = () => new Promise<number>((ok) => {
  const probe = createNetServer();
  probe.listen(0, '127.0.0.1', () => { const { port } = probe.address() as { port: number }; probe.close(() => ok(port)); });
});

/** The scripted agents' working directory: a throwaway git repo, so GITWRITE can commit there. */
const workDir = (dir: string) => {
  const work = join(dir, 'work');
  mkdirSync(work);
  spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: work });
  return work;
};

/** The "user's project" the solo hub mirrors: a repo with one commit. */
const srcRepo = (dir: string) => {
  const src = join(dir, 'src');
  mkdirSync(src);
  spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: src });
  writeFileSync(join(src, 'README'), 'project\n');
  spawnSync('git', ['add', '.'], { cwd: src });
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init'], { cwd: src });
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
export async function runOnce(setup: Setup, run: number): Promise<RunMetrics> {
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
      const implement = store.createTask({ title: 'implement', spec: 'GITWRITE', role: 'solo', createdBy: 'human' });
      const verify = store.createTask({ title: 'verify', spec: 'REVIEW it', role: 'solo', createdBy: 'human', dependsOn: [implement] });
      await until(() => ['done', 'failed'].includes(store.task(verify)!.status), 'solo goal');
      const t1 = store.task(implement)!, t2 = store.task(verify)!;
      const metrics = new Map(store.taskMetrics().map((m) => [m.task_id, m]));
      const quality = (t1.status === 'done' && /^[0-9a-f]{40}$/.test(t1.commit_sha ?? '') &&
        t2.status === 'done' && t2.summary === 'saw commit: true') ? 1 : 0;
      return {
        setup, run, quality, wallMs: Date.now() - started,
        turns: [...metrics.values()].reduce((n, m) => n + m.turns, 0),
        tasks: [t1, t2].map((t) => ({ id: t.id, title: t.title, status: t.status, turns: metrics.get(t.id)!.turns, wallMs: metrics.get(t.id)!.wall_ms })),
        messages: store.recentMessages(1000).length,
      };
    }
    // team: the scripted orchestrator runs the LOGIN GOAL flow and reports "all 2 done".
    store.send({ from: 'human', to: 'orchestrator-fake', body: 'LOGIN GOAL', taskId: null });
    await until(() => store.recentMessages(1000).some((m) => m.sender === 'orchestrator-fake' && m.recipient === 'human' && m.body.includes('all 2 done')), 'team goal');
    const tasks = store.tasks();
    const metrics = new Map(store.taskMetrics().map((m) => [m.task_id, m]));
    const quality = tasks.length >= 2 && tasks.every((t) => t.status === 'done') ? 1 : 0;
    return {
      setup, run, quality, wallMs: Date.now() - started,
      turns: [...metrics.values()].reduce((n, m) => n + m.turns, 0),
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

const main = async () => {
  const runsFlag = process.argv.indexOf('--runs');
  const n = runsFlag !== -1 && Number(process.argv[runsFlag + 1]) > 0 ? Number(process.argv[runsFlag + 1]) : 3;
  const jsonFlag = process.argv.indexOf('--json');
  const all: RunMetrics[] = [];
  for (const setup of ['solo', 'team'] as Setup[])
    for (let run = 1; run <= n; run++) {
      const m = await runOnce(setup, run);
      all.push(m);
      console.log(`${m.setup.padEnd(5)} run ${run}  quality=${m.quality}  wall=${(m.wallMs / 1000).toFixed(1)}s  turns=${m.turns}  messages=${m.messages}`);
    }
  console.log('\naverages:');
  for (const setup of ['solo', 'team'] as Setup[]) {
    const ms = all.filter((m) => m.setup === setup);
    const avg = (f: (m: RunMetrics) => number) => ms.reduce((a, m) => a + f(m), 0) / ms.length;
    console.log(`  ${setup.padEnd(5)} quality=${avg((m) => m.quality).toFixed(2)}  wall=${(avg((m) => m.wallMs) / 1000).toFixed(1)}s  turns=${avg((m) => m.turns).toFixed(1)}  messages=${avg((m) => m.messages).toFixed(1)}`);
  }
  if (jsonFlag !== -1 && process.argv[jsonFlag + 1]) writeFileSync(process.argv[jsonFlag + 1]!, JSON.stringify(all, null, 2));
  const clean = all.every((m) => m.quality === 1);
  console.log(clean ? '\nall runs quality 1' : '\nsome runs failed their quality check');
  process.exit(clean ? 0 : 1);
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch((e) => { console.error(e?.message || e); process.exit(1); });
