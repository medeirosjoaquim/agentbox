// The shared harness of the hub's test files (#369): the hub and its fake agents, one clock seam and one timeout knob.
//
// Every area file imports from here, so `node --test` runs the areas as parallel processes with the same setup.
// Time: the hub reads the clock through the scheduler's `now` seam, never `Date.now()` directly. A test moves the
// hub's time with `clock.advance(ms)` instead of sleeping, and waits for a *state* with `until`; real time is spent
// only on the fake agents' own turns (processes), which no clock can skip. Nothing asserts on elapsed milliseconds.
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createServer, type AddressInfo } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { quotaMarker } from './quota-marker.ts';
import { fileURLToPath } from 'node:url';
import { after, test as nodeTest, type TestContext } from 'node:test';
import { spawn, spawnSync, execSync, execFileSync } from 'node:child_process';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { chmodSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { parseConfig, type AgentConfig } from '../hub/config.ts';
import { Bots, startBotServer } from '../hub/bots.ts';
import { Fleet } from '../hub/fleet.ts';
import { Repo } from '../hub/repo.ts';
import { Scheduler } from '../hub/scheduler.ts';
import { startServer } from '../hub/server.ts';
import { Store } from '../hub/store.ts';
import { Tokens } from '../hub/tokens.ts';
import { Verify } from '../hub/verify.ts';
import { runView } from '../hub/runs.ts';
import { setTimeout as sleep } from 'node:timers/promises';
import { restoreSpawned } from '../hub/fleet.ts';

/** The one timeout knob: every wait in every area file gives up after this, unless the environment says otherwise. */
export const WAIT_MS = Number(process.env.HUB_TEST_WAIT_MS ?? 20_000);
/** For hubs and CLIs run as their own processes: their start-up is real time (TypeScript stripped, SQLite opened), and
 *  with every area file in parallel it can take longer than a state wait. One knob, derived. */
export const PROCESS_WAIT_MS = WAIT_MS * 5;
/** How much real time a test gives the hub to *not* do something (a negative assertion). Small: ticks are 20 ms. */
export const SETTLE_MS = Number(process.env.HUB_TEST_SETTLE_MS ?? 150);

export const fake = [process.execPath, fileURLToPath(new URL('./fake-agent.ts', import.meta.url))];
/**
 * A fresh empty directory for an agent to work in. Never the checkout: with a repository configured, the hub checks
 * the mirror out in an agent's cwd (#347). Every one is remembered and removed when the file ends (#455): a test that
 * leaves these behind puts tens of thousands of agentbox-cwd-* folders in the temp dir a day, which nothing reclaims.
 */
const scratchDirs: string[] = [];
export const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), 'agentbox-cwd-'));
  scratchDirs.push(dir);
  return dir;
};
/** Removes every directory scratch() handed out. Called by finishFile at the end of each test file. */
export const removeScratchDirs = () => {
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
};
export const agent = (name: string, extra = {}) =>
  ({ name, kind: 'custom', command: fake, role: name, runner: 'local', cwd: scratch(), ...extra });
export const led = { orchestrator: 'fake', harnesses: { fake: { kind: 'custom', command: fake, runner: 'local', cwd: scratch() } }, agents: [] };

/**
 * The hub's clock, as a test holds it. `now()` is what the hub reads; `advance(ms)` moves it. The fake agents keep
 * real time, so a test advances and then waits for the state the hub should reach on its next tick.
 */
export type Clock = { now: () => number; advance: (ms: number) => void };
export const clock = (start = Date.now()): Clock => {
  const c = { t: start, now: () => c.t, advance: (ms: number) => { c.t += ms; } };
  return c;
};

/**
 * The suite must end with a summary, also on a loaded machine where `--test-timeout` cancels a test mid-wait. A
 * cancelled body that keeps awaiting (a hub process that did not exit yet, a collect that never ends) holds the run
 * up for ever: node:test reports nothing until the event loop drains, and the timers the cancelled hub was using
 * leave it ref'ed. So the body is abandoned at its current await, its waits end at once, and once every test is
 * reported the file exits as `--test-force-exit` would make it, after the reports reached the runner.
 */
const currentTest = new AsyncLocalStorage<TestContext>();
let failed = false;
/** `test` of node:test, wrapped so a cancelled test cannot hang the file. Use this, not node:test's. */
export function test(name: string, fn: (t: TestContext) => unknown) {
  return nodeTest(name, async (t) => {
    const body = Promise.resolve().then(() => currentTest.run(t, () => fn(t)));
    body.catch(() => {}); // what the abandoned body ends with later is nobody's failure
    try {
      await Promise.race([body, new Promise<never>((_, reject) => t.signal.addEventListener('abort', () => reject(new Error('test cancelled')), { once: true }))]);
    } catch (e) {
      failed = true;
      throw e;
    }
  });
}
/** Ends the file as the runner needs it. Call once, at the top level, after the tests are declared. */
export function finishFile() {
  after(async () => {
    removeScratchDirs(); // nothing may outlive the file that made them (#455)
    for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r)); // the last reports reach stdout
    await new Promise<void>((r) => process.stdout.write('', () => r()));
    await new Promise<void>((r) => process.stderr.write('', () => r()));
    if (failed) process.exitCode = 1;
    process.exit(process.exitCode ?? 0);
  });
}

/** A port nothing listens on yet: another test run on this machine may be counting up from the same first one. */
export async function freePort() {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await new Promise((r) => probe.once('listening', r));
  const { port } = probe.address() as AddressInfo;
  probe.close();
  return port;
}

/**
 * A hub with three fake agents, in its own database and on its own port, stopped when the test ends. `now` is the
 * clock seam: pass `clock().now`, keep the clock, and `advance` it rather than sleeping.
 */
export async function hub(overrides = {}, now?: () => number) {
  const db = join(mkdtempSync(join(tmpdir(), 'hub-')), 'hub.db');
  const cfg = parseConfig({
    port: await freePort(), db, tickMs: 20, maxAttempts: 2, retryBaseMs: 0, // a failed task turn is retried on the next tick, as before #556
    agents: [agent('coder'), agent('reviewer'), agent('planner')], ...overrides,
  });
  const store = new Store(cfg.db);
  // The fake's QUOTA marker is per port (#394): a leftover from an earlier hub on the same port would keep the quota
  // from ever being hit, so it is gone before this hub and after it (#560).
  rmSync(quotaMarker(cfg.port), { force: true });
  after(() => rmSync(quotaMarker(cfg.port), { force: true }));
  const repo = cfg.repo && new Repo(cfg.repo, store);
  const tokens = new Tokens(cfg.agents.map((a) => a.name));
  const bots = new Bots();
  for (const b of cfg.bots) bots.register(b.name, b.role);
  const orch = new Scheduler(cfg, store, tokens, repo, now);
  const fleet = new Fleet(cfg, store, tokens, orch);
  const verify = new Verify(cfg);
  // The port was free when probed; with fourteen files in parallel another hub may take it before this one listens.
  const http = await listen(() => startServer({ cfg, store, tokens, scheduler: orch, fleet, repo, bots, verify }), cfg);
  const botHttp = await startBotServer({ cfg, store, bots });
  orch.start();
  // Awaited, so a stop that fails fails its test instead of leaving an unhandled rejection that only sets the exit code.
  // A test that closed the database itself (to read it from the CLI) leaves nothing for the hub to record at shutdown.
  after(async () => {
    await orch.stop().catch((e: Error) => { if (!/database is not open/.test(e.message)) throw e; });
    http.closeAllConnections(); http.close(); botHttp.closeAllConnections(); botHttp.close();
  });
  return { cfg, store, tokens, repo, scheduler: orch, fleet, bots, botHttp, verify };
}

/** Starts the hub's server, and once more on a fresh port if the probed one was taken in between (EADDRINUSE under parallel load). */
async function listen(start: () => Promise<import('node:http').Server>, cfg: { port: number }): Promise<import('node:http').Server> {
  for (let attempt = 0; ; attempt++) {
    try { return await start(); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE' || attempt >= 5) throw e;
      cfg.port = await freePort();
    }
  }
}

/** Waits for a state, for at most WAIT_MS. Asserts on the state, never on how long it took. */
export async function until(cond: () => boolean, ms = WAIT_MS, detail: () => string = () => '') {
  const end = Date.now() + ms;
  // A cancelled test's waits end at once, so its abandoned body holds no timer and the run can finish.
  while (!cond()) {
    if (currentTest.getStore()?.signal.aborted) throw new Error('test cancelled');
    if (Date.now() > end) throw new Error(`timed out after ${ms}ms${detail() ? `: ${detail()}` : ''}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
/** Lets the hub run a few ticks of real time, for a negative assertion: that nothing more happened. */
export const settle = () => new Promise<void>((r) => setTimeout(r, SETTLE_MS));
export async function client(p: number, token: string) {
  const c = new Client({ name: 't', version: '0' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${p}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return c;
}
/** A bot connects to the loopback bot endpoint with its token. */
export async function botClient(p: number, token: string) {
  const c = new Client({ name: 'bot', version: '0' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${p}/bots`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return c;
}
export const toHuman = (store: Store) => store.recentMessages().filter((m) => m.recipient === 'human').map((m) => [m.sender, m.body] as [string, string]);
export const toLead = (store: Store) => store.recentMessages().filter((m) => m.recipient === 'orchestrator-fake').map((m) => [m.sender, m.body] as [string, string]);
export { assert, parseConfig };

// --- Helpers that moved with their tests ---

/** Ports for hubs started as their own process; a counter, so two files never share one. */
// One block per test process, far from the fixed services of the test machine (18782 is a tunnel): files run in parallel.
export const ports = { next: 20000 + (process.pid % 200) * 60, take() { return this.next++; } };
export const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
// The hub also narrates turns, claims and endings in the room (#396); a count of facts leaves those lines out.
const NARRATION = /^(\S+: (took task|turn started|turn ended|no activity)\b|task \d+ \(.*\) ended )/s;
export const facts = (store: Store): string[] => {
  const out: string[] = [];
  for (let since = 0; ;) {
    const page = store.history('coordination', 'hub', since);
    if (!page.length) return out;
    out.push(...page.filter((m) => !(m.author === 'hub' && NARRATION.test(m.body))).map((m) => m.body));
    since = page.at(-1)!.id;
  }
};
export const roomSize = (store: Store) => facts(store).length;
export { after };
export const deliveryProfiles = { ...Object.fromEntries(['midturn', 'boundary', 'pull'].map((m) => [m, { name: m, mission: 'take your time', delivery: m === 'boundary' ? 'turn_boundary' : m }])) };
export function inboxes() {
  const dir = mkdtempSync(join(tmpdir(), 'claims-'));
  const path = join(dir, 'hub.db');
  const store = new Store(path);
  const send = (to: string, body: string) => { store.send({ from: 'human', to, body, taskId: null }); return store.lastMessageId(); };
  return { path, store, send };
}
/** A waiting task, with what must not change while unrelated mail arrives. */
export const waitingFor = (store: Store, id: number) => {
  const t = store.task(id)!;
  assert.equal(t.status, 'waiting');
  assert.ok(t.waiting_for !== null);
  assert.ok(t.waiting_since !== null);
  return { on: t.waiting_on, for: t.waiting_for!, since: t.waiting_since!, attempts: t.attempts };
};
export const still = (store: Store, id: number, w: ReturnType<typeof waitingFor>) => {
  const t = store.task(id)!;
  assert.equal(t.status, 'waiting');
  assert.equal(t.waiting_on, w.on);
  assert.equal(t.waiting_for, w.for);
  assert.equal(t.waiting_since, w.since);
  assert.equal(t.attempts, w.attempts);
};
/** The hub as its own process, with the stand-in msb first on PATH. Killed with the test file. */
export function hubProcess(dir: string, PATH: string, env = {}, script = ['main.ts']) {
  const [file, ...args] = script;
  // Node 22 still marks `node:sqlite` experimental; that warning is not output of the hub.
  const p = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(new URL(`../hub/${file}`, import.meta.url)), ...args],
    { detached: true, env: { ...process.env, PATH, HUB_CONFIG: join(dir, 'hub.config.json'), ...env }, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  p.stderr.on('data', (d) => { stderr += d; });
  const exited = new Promise<void>((r) => p.once('exit', () => r()));
  after(() => { try { process.kill(-p.pid!, 'SIGKILL'); } catch { /* already gone */ } });
  return {
    exited,
    stderr: () => stderr,
    code: () => p.exitCode,
    /** To the hub alone, as `kill <pid>` does; `signal` reaches its whole group, as Ctrl-C does. */
    kill: (s: NodeJS.Signals) => process.kill(p.pid!, s),
    signal: async (s: NodeJS.Signals) => { process.kill(-p.pid!, s); await exited; },
  };
}





// --- Moved with their tests from hub.test.ts, for the area files (#369 slices 2+) ---
export const MSB = `#!/bin/bash
d=$(dirname "$0"); cmd=$1; shift; mkdir -p "$d/vms"
case $cmd in
  --version) echo 'msb 0.30.0';;
  image) [ "$1" = list ] && cat "$d/images" 2>/dev/null; [ ! -e "$d/images-fail" ] || { echo 'msb: image list failed' >&2; exit 1; };;
  create) while [ $# -gt 0 ]; do case $1 in --name) n=$2; shift;; --label) l="$l$2 "; shift;; esac; shift; done
    mkdir "$d/vms/$n" && echo "$l" | tr ' ' '\\n' > "$d/vms/$n/labels" && : > "$d/vms/$n/up"
    [ ! -e "$d/hang" ] || exec sleep 60;;
  ls) for v in "$d"/vms/*; do
      [ -d "$v" ] || continue; ok=1; args=("$@")
      for ((i=0; i<$#; i++)); do
        [ "\${args[i]}" != --label ] || grep -qxF -- "\${args[i+1]}" "$v/labels" || ok=
        [ "\${args[i]}" != --running ] || [ -e "$v/up" ] || ok=
      done
      [ -z "$ok" ] || basename "$v"
    done;;
  rm) rm -r "$d/vms/\${!#}"; echo "\${!#}" >> "$d/removed";;
  stop) [ ! -e "$d/hang-stop" ] || [[ " $* " == *" -f "* ]] || exec sleep 60; rm -f "$d/vms/\${!#}/up";;
  start) [ ! -e "$d/broken" ] || { echo 'error: incomplete creation' >&2; exit 1; }; touch "$d/vms/\${!#}/up"; [ ! -e "$d/hang-start" ] || exec sleep 60;;
  exec) [ ! -e "$d/broken" ] || exit 1
    while [ "$1" != -- ]; do case $1 in
      -w) cd "$2"; shift 2;; -e) export "\${2/host.microsandbox.internal/127.0.0.1}"; shift 2;; *) shift;; esac; done
    shift; exec "$@";;
  inspect) n=\${!#}; [ -d "$d/vms/$n" ] || exit 1; l=$(sed -n 's/^\\(.*\\)=\\(.*\\)$/"\\1":"\\2"/p' "$d/vms/$n/labels" | paste -sd, -)
    echo "{\\"config\\":{\\"labels\\":{$l}}}";;
esac
`;

export function fakeMsb() {
  const dir = mkdtempSync(join(tmpdir(), 'msb-'));
  writeFileSync(join(dir, 'msb'), MSB);
  chmodSync(join(dir, 'msb'), 0o755);
  const has = (p: string) => existsSync(join(dir, p));
  const removed = () => (has('removed') ? readFileSync(join(dir, 'removed'), 'utf8').trim().split('\n') : []);
  return { dir, has, removed, PATH: `${dir}:${process.env.PATH}` };
}

export function untilHub(cond: () => boolean, ...hubs: { stderr: () => string }[]) {
  return until(cond, 120_000, () => hubs.map((h) => h.stderr().trim().split('\n').slice(-3).join(' | ')).join(' || '));
}

export function ownTmp(dir: string) {
  const tmp = join(dir, 'tmp');
  mkdirSync(tmp);
  return { env: { TMPDIR: tmp }, left: () => readdirSync(tmp).filter((n) => n.startsWith('agentbox-')) };
}

export const exitsSoon = async (run: { exited: Promise<void> }) => assert.equal(await Promise.race([run.exited.then(() => true), pause(10_000).then(() => false)]), true, 'the hub did not exit');

export async function withPath<T>(path: string, fn: () => Promise<T>) {
  const before = process.env.PATH;
  process.env.PATH = path;
  try { return await fn(); } finally { process.env.PATH = before; }
}

export function assertInterrupted(store: Store) {
  const about = store.recentMessages().filter((m) => m.sender === 'hub' && !m.body.endsWith('ended its turn without replying.')).map((m) => [m.recipient, m.body]);
  assert.deepEqual(about, [['orchestrator-lead', 'Agent coder-1 was not created: the hub stopped while creating it.']]);
}

export function collecting() {
  const dir = mkdtempSync(join(tmpdir(), 'collect-'));
  const sh = (c: string, cwd = 'w') => execSync(c, { cwd: join(dir, cwd), encoding: 'utf8', stdio: 'pipe' }).trim();
  for (const n of ['src', 'w']) mkdirSync(join(dir, n));
  const commit = (file: string, cwd = 'w', flags = '') => {
    sh(`echo ${file} > ${file} && git add ${file} && git -c user.name=t -c user.email=t@t commit -q ${flags} -m ${file}`, cwd);
    return sh('git rev-parse HEAD', cwd);
  };
  sh('git init -q && git symbolic-ref HEAD refs/heads/main', 'src');
  commit('init', 'src');
  const store = new Store(join(dir, 'hub.db'));
  const repo = new Repo({ path: join(dir, 'src'), mirror: join(dir, 'repo.git'), branch: 'main' }, store);
  const a = agent('w', { cwd: join(dir, 'w'), runner: 'local' }) as AgentConfig;
  const start = async (deps: number[] = []) => {
    const id = store.createTask({ title: 't', spec: 's', role: 'w', createdBy: 'human', dependsOn: deps });
    await repo.prepare(a, store.task(id)!);
    sh('git config user.name t && git config user.email t@t');
    return id;
  };
  const collect = (id: number, hash: string | null = null, status: 'done' | 'failed' = 'done') => repo.collect(a, id, hash, status);
  const files = (id: number) => sh(`git --git-dir repo.git ls-tree --name-only task/${id}`, '.').split('\n');
  /** The commit `task/<id>` points at, or `''` before the task has a branch. */
  const tip = (id: number) => sh(`git --git-dir repo.git for-each-ref '--format=%(objectname)' refs/heads/task/${id}`, '.');
  const code = async (file: string) => {
    const id = await start();
    const sha = commit(file);
    await collect(id);
    return { id, sha };
  };
  return { dir, sh, commit, start, collect, files, tip, code };
}

export function gitProject() {
  const dir = mkdtempSync(join(tmpdir(), 'uncommitted-'));
  const sh = (c: string) => execSync(c, { cwd: dir, encoding: 'utf8' }).trim();
  sh('git init -q src && git -C src symbolic-ref HEAD refs/heads/main && cd src && echo hi > README && git add . && git -c user.name=t -c user.email=t@t commit -qm init');
  for (const n of ['w1', 'lead']) mkdirSync(join(dir, n));
  const files = (id: number) => sh(`git --git-dir repo.git ls-tree --name-only task/${id}`).split('\n');
  return { dir, sh, repo: { path: join(dir, 'src'), mirror: join(dir, 'repo.git') }, files };
}

export async function gitHub(runner: 'local' | 'msb' = 'local') {
  const dir = mkdtempSync(join(tmpdir(), 'keep-'));
  const sh = (c: string, cwd = dir) => execSync(c, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
  sh('git init -q src && git -C src symbolic-ref HEAD refs/heads/main && cd src && echo hi > README && git add . && git -c user.name=t -c user.email=t@t commit -qm init');
  mkdirSync(join(dir, 'w'));
  const path = process.env.PATH;
  if (runner === 'msb') {
    writeFileSync(join(dir, 'msb'), `#!/bin/bash
d=$(dirname "$0"); echo "$1" >> "$d/calls"
case $1 in
  start) rm -f "$d/stopped";;
  stop) : > "$d/stopped";;
  exec) [ ! -e "$d/stopped" ] || exit 1
        while [ "$1" != -- ]; do case "$1" in -w) cd "$2"; shift 2;; *) shift;; esac; done
        shift; exec "$@";;
esac
`);
    chmodSync(join(dir, 'msb'), 0o755);
    process.env.PATH = `${dir}:${path}`;
  }
  const { store, scheduler } = await hub({ repo: { path: join(dir, 'src'), mirror: join(dir, 'repo.git') }, agents: [agent('coder', { cwd: join(dir, 'w'), runner })] });
  if (runner === 'msb') after(async () => { await scheduler.stop(); process.env.PATH = path; }); // the shutdown still needs the stand-in
  const task = (spec: string) => store.createTask({ title: 'w', spec, role: 'coder', createdBy: 'human' });
  /** The message of the last commit the agent made, or `none` before its first. */
  const last = () => sh('git log -1 --format=%s 2>/dev/null || echo none', join(dir, 'w'));
  const head = () => sh('git rev-parse HEAD', join(dir, 'w'));
  const branch = (id: number) => sh(`git --git-dir repo.git for-each-ref '--format=%(objectname)' refs/heads/task/${id}`);
  const files = (id: number) => sh(`git --git-dir repo.git ls-tree --name-only task/${id}`).split('\n');
  const main = () => sh('git --git-dir repo.git rev-parse main');
  const calls = () => (existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n') : []);
  return { store, scheduler, dir, task, last, head, branch, files, main, calls };
}

export const stateOf = (scheduler: Scheduler, name: string) => scheduler.progress().find((p) => p.name === name)!.state;

export const resting = (scheduler: Scheduler, name: string) => ['idle', 'asleep', 'sleeping VM'].includes(stateOf(scheduler, name)); // a VM up or already stopped, by timing

export function cliWith(config: string) {
  return (...args: string[]) => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args], { env: { ...process.env as Record<string, string>, HUB_CONFIG: config } });
    let stdout = '', stderr = '';
    p.stdout.on('data', (d) => { stdout += d; });
    p.stderr.on('data', (d) => { stderr += d; });
    p.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

export async function humanClient(config: string) {
  const c = new Client({ name: 'human', version: '0' });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [MCP], stderr: 'ignore',
    env: { ...process.env as Record<string, string>, HUB_CONFIG: config } }));
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await c.callTool({ name, arguments: args });
    return { text: (r.content as { text: string }[])[0]!.text, error: !!r.isError };
  };
  return { call, names: async () => (await c.listTools()).tools.map((t) => t.name), close: () => c.close() };
}

export async function filedHub(conf: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'filed-'));
  const file = join(dir, 'c.json');
  writeFileSync(file, JSON.stringify(conf));
  const h = await hub({ ...conf, db: join(dir, "hub.db") });
  return { ...h, file, cli: cliWith(file) };
}

export const solo = { harnesses: led.harnesses, agents: [agent('coder')] };

export const failedTask = (store: Store) => {
  const id = store.createTask({ title: 'slow', spec: 'x', role: 'nobody', createdBy: 'orchestrator-fake' });
  store.finish(id, 'failed', 'Cancelled: test', null, 'cancelled');
  return id;
};
export const CLI = fileURLToPath(new URL('../hub/cli.ts', import.meta.url));
export const MCP = fileURLToPath(new URL('../hub/mcp.ts', import.meta.url));

/** The clock seam for a running hub: moves the hub's clock by `ms`, then lets it tick a few times for real. */
export async function advance(c: Clock, ms: number) { c.advance(ms); await settle(); }
/** Lets the scheduler run `n` ticks, the hub's smallest unit of real time (tickMs). Not a sleep on a duration. */
export async function ticks(h: { cfg: { tickMs: number } }, n: number) { await pause(h.cfg.tickMs * n); }

// --- Lifted from hub.test.ts with the area files (#369 slice 3) ---



export let port = 17777;

export const queued = [['hub', 'The human queued task 1 "slow" again (retry).'], ['hub', 'The human queued task 2 "new" for role coder.']];

export function project() {
  const dir = mkdtempSync(join(tmpdir(), 'block-'));
  mkdirSync(join(dir, 'w-coder'));
  const sh = (c: string, cwd = dir) => execSync(c, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
  sh('git init -q src && git -C src symbolic-ref HEAD refs/heads/main && cd src && echo hi > README && git add . && git -c user.name=t -c user.email=t@t commit -qm init');
  const agents = ['coder', 'reviewer', 'planner'].map((role) => {
    const cwd = join(dir, `w-${role}`);
    mkdirSync(cwd, { recursive: true });
    sh('git init -q && git config user.name t && git config user.email t@t', cwd); // so its agents can commit
    return agent(role, { cwd: join(dir, `w-${role}`) });
  });
  const made = () => hub({ repo: { path: join(dir, 'src'), mirror: join(dir, 'repo.git') }, agents });
  /** The task's branch base as the mirror recorded it at `prepare`; `''` before there is one. */
  const base = (id: number) => sh(`git --git-dir repo.git rev-parse -q --verify refs/base/${id}`);
  const ref = (r: string) => { try { return sh(`git --git-dir repo.git rev-parse -q --verify ${r}`); } catch { return ''; } };
  return { dir, sh, made, base, ref };
}

export const heartbeat = (extra = {}) => parseConfig({ agents: [agent('triage', { heartbeat: { intervalMinutes: 30, purpose: 'triage new issues', ...extra } })] }).agents[0]!.heartbeat!;

export const at = (iso: string) => Date.parse(iso);

export const runners = { ...led, coordination: { routing: 'push' }, agents: [agent('coder'), agent('coder2', { role: 'coder' }), agent('reviewer')] };

export const leadClient = async (cfg: { port: number }, tokens: Tokens) => {
  const c = await client(cfg.port, tokens.of('orchestrator-fake'));
  const call = async (name: string, args: Record<string, unknown> = {}) => (await c.callTool({ name, arguments: args })).content as { text: string }[];
  return { call: async (name: string, args?: Record<string, unknown>) => (await call(name, args))[0]!.text, raw: call, close: () => c.close() };
};

export const view = (store: Store, id: number) => runView(store, store.getRun(id)!);

export const statuses = (store: Store, id: number) => view(store, id).steps.map((s) => s.status);

export const MARKER = join(process.cwd(), '.run-fail-once');

export const cliRun = (file: string, ...args: string[]) => {
  const r = spawnSync(process.execPath, [fileURLToPath(new URL('../hub/cli.ts', import.meta.url)), ...args],
    { env: { ...process.env as Record<string, string>, HUB_CONFIG: file }, encoding: 'utf8' });
  return { stdout: r.stdout as string, stderr: r.stderr as string, status: r.status ?? -1 };
};

export const durable = [process.execPath, fileURLToPath(new URL('./fake-durable.ts', import.meta.url))];

export function durableDir() {
  const dir = mkdtempSync(join(tmpdir(), 'durable-'));
  const store = join(dir, 'store'), log = join(dir, 'steps.log');
  const text = (f: string) => (existsSync(f) ? readFileSync(f, 'utf8') : '');
  return {
    dir, env: { DURABLE_STORE: store, STEP_LOG: log }, ran: () => text(log),
    journal: () => text(join(store, 'journal.jsonl')).split('\n').filter(Boolean).map((l) => JSON.parse(l)),
  };
}

export async function heartbeatHub(extra: { purpose?: string; maxTurnsPerRun?: number; hub?: object } = {}, names: string[] = ['triage']) {
  const { scheduler, store, cfg } = await hub({ agents: names.map((n) => n === 'triage'
    ? agent('triage', { heartbeat: { intervalMinutes: 1, purpose: extra.purpose ?? 'triage new issues', ...('maxTurnsPerRun' in extra ? { maxTurnsPerRun: extra.maxTurnsPerRun } : {}) } }) : agent(n)), ...extra.hub });
  const worker = () => (scheduler as unknown as { workers: { heartbeatDue?: number; heartbeats: number }[] }).workers[0]!;
  const due = (ms = -1) => { worker().heartbeatDue = Date.now() + ms; };
  const settled = async () => { await sleep(150); }; // several ticks
  return { scheduler, store, cfg, due, settled, worker, turns: () => store.turnsLastHour('triage') };
}

export const PROFILE_HELP = (where: string, id: string) => `${where} names profile "${id}", which is not under "profiles". Remove "profile" there or add it to "profiles".`;

export const BLOCKER_MARKER = join(tmpdir(), 'agentbox-fail-once');

export const notices = (store: Store, prefix: string) => toHuman(store).filter(([, b]) => b.startsWith(prefix));

export function fakeClock(start = 1_000_000) {
  let t = start;
  return { now: () => t, set: (at: number) => { t = at; } };
}

export const checkIns = (store: Store) => toLead(store).filter(([, body]) => body.startsWith('Check-in')).length;

export const settled = async (store: Store, scheduler: Scheduler) => {
  await new Promise((r) => setTimeout(r, 60)); // a few ticks: a scheduler that just started has not acted yet
  await until(() => !store.hasUnread('orchestrator-fake') && !store.unreadCount('orchestrator-fake'));
  await until(() => ['idle', 'sleeping VM'].includes(scheduler.progress().find((p) => p.name === 'orchestrator-fake')!.state));
};

export const advanceToCheckIn = async (clock: { now: () => number; set: (at: number) => void }, store: Store, scheduler: Scheduler, n: number) => {
  for (let i = 0; i < 400 && checkIns(store) < n; i++) {
    clock.set(clock.now() + 1);
    await new Promise((r) => setTimeout(r, 25));
    await settled(store, scheduler);
  }
  assert.equal(checkIns(store), n);
};

export async function ctlHub() {
  const dir = mkdtempSync(join(tmpdir(), 'hbctl-'));
  const file = join(dir, 'c.json');
  const agents = [agent('triage', { heartbeat: { intervalMinutes: 1, purpose: 'triage new issues' } })];
  const { store, cfg, scheduler } = await hub({ db: join(dir, 'hub.db'), agents });
  // The CLI and the human's MCP client reach the running hub on its port, with the key next to its database. The hub
  // listens on a free port, never the default: another hub there would refuse this one's key.
  writeFileSync(file, JSON.stringify({ db: 'hub.db', port: cfg.port, agents }));
  const env = { ...process.env as Record<string, string>, HUB_CONFIG: file };
  const cli = (...args: string[]) => spawnSync(process.execPath, [fileURLToPath(new URL('../hub/cli.ts', import.meta.url)), ...args], { env, encoding: 'utf8' });
  const c = new Client({ name: 't', version: '0' });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('../hub/mcp.ts', import.meta.url))], stderr: 'ignore', env }));
  const call = async (name: string, args = {}) => ((await c.callTool({ name, arguments: args })).content as { text: string }[])[0]!.text;
  let closed = false;
  const close = () => { if (!closed) { closed = true; c.close().catch(() => {}); } };
  after(close); // a failed assertion must not leave the stdio client open and keep the runner alive
  const worker = () => (scheduler as unknown as { workers: { heartbeatDue?: number; heartbeats: number }[] }).workers[0]!;
  const due = (ms = -1) => { worker().heartbeatDue = Date.now() + ms; };
  const turns = () => store.turnsLastHour('triage');
  const settled = async () => { await sleep(150); }; // several ticks
  return { store, cfg, scheduler, cli, call, close: () => c.close(), due, turns, settled, worker };
}

export const claimsOf = (store: Store) => store.noteTitles().filter((n) => n.title === 'claim').map((n) => [n.author, store.note(n.id)!.body] as [string, string]);

export const escalation = (store: Store) => store.recentMessages(500).filter((m) => m.recipient === 'human' && /^The lead orchestrator-fake has had no turn for/.test(m.body));

export const pairSpec = (work: string, merge?: string) => work + '\n\ncoordination:\n  pattern: pair\n  reviewer: reviewer' + (merge ? `\n  merge: ${merge}` : '');

export const near = (a: number, b: number) => Math.abs(a - b) < 1e-9;

// --- For the metering proxy tests (#393) ---
export { createArgs, launchSpec } from '../hub/agents.ts';
export { PROXY_ENV, proxyEnv, usageOf, allowedHosts, type ProxyAgent } from '../hub/llm.ts';
export type { AgentConfig } from '../hub/config.ts';

// --- For the agent-runner tests (#558) ---
export { AttemptRunner, endReason, permissionDecision, postureFor, usageReportOf, attemptLine, END_REASONS } from '../hub/runner.ts';
export { boardFrom, boardText } from '../hub/board.ts';
