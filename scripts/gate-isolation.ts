// Isolation gate for issue #75. Verifies, against two disposable microsandbox VMs and a synthetic
// credential, the policy that hub/agents.ts (VM args, deny-by-default egress, token on stdin),
// hub/secrets.ts (store references, never values) and hub/server.ts (identity from the bearer
// token, lead-only tools) enforce:
//
//   1. the permitted HTTPS endpoint receives the substituted credential (boolean assertion from
//      the endpoint) and an unlisted endpoint on the same host is unreachable;
//   2. each worker reaches the hub as itself and cannot call lead-only tools, and the human's
//      stdio MCP is absent from both VMs;
//   3. after a hub restart the old credentials are rejected (401) and fresh sessions work;
//   4. the synthetic value appears in no artifact, log or VM argument (counted, never printed)
//      and networking stays deny-by-default.
//
// Prerequisites on the host: msb on PATH with KVM, the agentbox image loaded (npm run cli -- build),
// and the ability to bind 0.0.0.0:443 (the only port the hub's egress rules open for secret hosts;
// as an unprivileged user set `sudo sysctl net.ipv4.ip_unprivileged_port_start=0`). No live key,
// provider or DNS name is involved: the endpoint is local and the credential is synthetic.
//
// Run: npm run gate:isolation [-- --keep] [-- --image agentbox:latest]
//
// A probe sandbox learns the gateway IP the VMs see; the two gate VMs are created by the real hub
// from the config below, so createArgs/secretConf/launchSpec under test are the hub's own code.
// Everything is removed again, unless --keep. A pass verifies this gate's checks; like the unit
// tests' stand-in msb, it says nothing about provider sign-ins.

import { spawn, spawnSync } from 'node:child_process';
import { timingSafeEqual, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { ChildProcess } from 'node:child_process';
import { Store } from '../hub/store.ts';

const WORKER = fileURLToPath(new URL('./gate-worker.mjs', import.meta.url));
const HUB_MAIN = fileURLToPath(new URL('../hub/main.ts', import.meta.url));
const SECRET_REF = 'agentbox/gate-test'; // msb host store reference; the value is piped, never printed
const RUN = randomBytes(3).toString('hex');
const AGENTS = [`gate-a-${RUN}`, `gate-b-${RUN}`] as const; // unique per run: a leftover --keep VM must not collide

/** The raw hub config the gate boots. Exported for the unit test in test/hub.test.ts. */
export const gateConfig = (o: { port: number; db: string; gwIp: string; image: string }) => ({
  port: o.port,
  db: o.db,
  tickMs: 100,
  maxAttempts: 2,
  vm: { image: o.image, cpus: 1, memory: '1G' },
  agents: AGENTS.map((name) => ({
    name,
    kind: 'custom',
    command: ['node', '/work/gate-worker.mjs'],
    role: name,
    runner: 'msb',
    cwd: '/work',
    secrets: { GATE_KEY: { store: 'gate-test', hosts: [o.gwIp] } },
  })),
});

// --- small utilities ---------------------------------------------------------

const die = (msg: string, code = 2): never => { console.error(msg); process.exit(code); };

const msb = (args: string[], opts: { input?: string; timeout?: number } = {}) => {
  const r = spawnSync('msb', args, {
    timeout: opts.timeout ?? 120_000, input: opts.input, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
  });
  if (r.error) throw Object.assign(r.error, { stderr: r.stderr });
  if (r.status !== 0) throw Object.assign(new Error(`msb ${args[0]} failed (exit ${r.status})`), { stderr: r.stderr });
  return { stdout: r.stdout, stderr: r.stderr };
};
/** Best-effort msb call: cleanup and diagnostics must not mask the real result. */
const msbQuiet = (args: string[], opts: { timeout?: number } = {}) => {
  try { return msb(args, opts).stdout; } catch { return ''; }
};

const freePort = () => new Promise<number>((ok) => {
  const probe = createServer();
  probe.listen(0, '127.0.0.1', () => { const { port } = probe.address() as AddressInfo; probe.close(() => ok(port)); });
});

const listen = (server: HttpServer, port: number) =>
  new Promise<void>((ok, bad) => {
    server.once('error', bad);
    server.listen(port, '0.0.0.0', () => ok());
  });

/** Count occurrences of `needle` in `text` without ever printing it. */
const countOf = (text: string | Buffer, needle: string) => {
  const hay = Buffer.isBuffer(text) ? text : Buffer.from(text);
  const pin = Buffer.from(needle);
  let n = 0, at = 0;
  for (;;) { const i = hay.indexOf(pin, at); if (i === -1) return n; n++; at = i + pin.length; }
};

type Result = { pass: boolean; detail: string };

async function main() {
  const keep = process.argv.includes('--keep');
  const imageAt = process.argv.indexOf('--image');
  const image = imageAt !== -1 && process.argv[imageAt + 1] && !process.argv[imageAt + 1]!.startsWith('--')
    ? process.argv[imageAt + 1]! : 'agentbox:latest';

  if (spawnSync0('msb', ['--version']).status !== 0)
    die('msb is not on PATH. Install microsandbox first (see README "Set up on Ubuntu").');
  if (!spawnSync0('msb', ['image', 'ls']).stdout.includes(image))
    die(`The VM image "${image}" is not loaded. Build it first: npm run cli -- build`);

  const tmp = mkdtempSync(join(tmpdir(), 'agentbox-gate-'));
  const logPaths: string[] = [];
  const configPath = join(tmp, 'hub.config.json');
  const port = await freePort();
  const synthetic = `ab_gate_${randomBytes(16).toString('hex')}`; // never printed, counted only
  const results: Record<string, Result> = {};
  const set = (k: string, pass: boolean, detail: string) => { results[k] = { pass, detail }; };

  // Controlled endpoints on the host: the permitted one answers only a boolean; the unlisted one
  // must never be reached from a VM.
  const endpoint = createHttpServer((req, res) => {
    if (req.url?.startsWith('/check')) {
      const got = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
      const match = got.length === synthetic.length && timingSafeEqual(Buffer.from(got), Buffer.from(synthetic));
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ match }));
    } else res.writeHead(404).end();
  });
  const unlisted = createHttpServer((_req, res) => res.writeHead(200).end('unlisted'));
  try {
    await listen(endpoint, 443);
  } catch (e) {
    rmSync(tmp, { recursive: true, force: true });
    die('Cannot bind 0.0.0.0:443 (the only port open for secret hosts). As an unprivileged user: ' +
      'sudo sysctl net.ipv4.ip_unprivileged_port_start=0');
  }
  await listen(unlisted, 8443);

  let hub: ChildProcess | null = null;
  const startHub = async () => {
    const logPath = join(tmp, `hub-${logPaths.length + 1}.log`);
    logPaths.push(logPath);
    const log = openSync(logPath, 'w');
    hub = spawn(process.execPath, [HUB_MAIN], { env: { ...process.env, HUB_CONFIG: configPath }, stdio: ['ignore', log, log] });
    const end = Date.now() + 20 * 60_000;
    for (;;) {
      const text = existsSync(logPath) ? readFileSync(logPath, 'utf8') : '';
      if (hub.exitCode !== null) throw new Error(`hub exited (${hub.exitCode}); log:\n${text.split('\n').slice(-15).join('\n')}`);
      if (text.includes(`hub on 127.0.0.1:${port}`)) return;
      if (Date.now() > end) throw new Error(`hub did not start; log:\n${text.split('\n').slice(-15).join('\n')}`);
      await sleep(500);
    }
  };
  const stopHub = async () => {
    if (!hub || hub.exitCode !== null) return;
    hub.kill('SIGTERM');
    const end = Date.now() + 90_000;
    while (hub.exitCode === null && Date.now() < end) await sleep(500);
    if (hub.exitCode === null) hub.kill('SIGKILL');
  };

  const withStore = <T>(fn: (store: Store) => T): T => {
    const store = new Store(join(tmp, 'hub.db'));
    try { return fn(store); } finally { store.close(); }
  };
  const runPhase = async (phase: 'phase1' | 'phase2') => {
    const ids = AGENTS.map((name) => withStore((s) =>
      s.createTask({ title: `Gate isolation checks (${phase})`, spec: `GATE-CHECKS ${name} ${gwIp} ${phase}`, role: name, assignee: name, createdBy: 'human' })));
    const end = Date.now() + 20 * 60_000;
    for (;;) {
      const tasks = ids.map((id) => withStore((s) => s.task(id)));
      if (tasks.every((t) => t && (t.status === 'done' || t.status === 'failed'))) return tasks;
      if (Date.now() > end) throw new Error(`${phase}: tasks did not finish in time`);
      await sleep(1000);
    }
  };
  const summaries = (tasks: ReturnType<Store['task']>[]) =>
    tasks.map((t, i) => {
      let c: Record<string, unknown> = {};
      try { c = JSON.parse(t!.summary ?? '{}'); } catch { /* reported below as missing */ }
      return { agent: AGENTS[i]!, checks: c, status: t!.status };
    });

  let gwIp = '';
  try {
    // Store the synthetic value without it passing through a shell or a log (piped, like hub/login).
    await msb(['secret', 'set', '--value-stdin', SECRET_REF], { input: synthetic, timeout: 30_000 });
    // A throwaway probe learns the gateway IP the VMs see, for the secret's allow list (exact-IP
    // match is what plain-HTTP substitution checks) and for the guest's curl target.
    const probe = `gate-probe-${randomBytes(4).toString('hex')}`;
    try {
      await msb(['create', '--name', probe, '-c', '1', '-m', '256M', '--net-default-egress', 'deny',
        '--net-rule', 'allow@dns', image], { timeout: 15 * 60_000 });
      const lookup = await msb(['exec', '--no-stdin', '-q', probe, '--', 'node', '-e',
        'require("node:dns").lookup("host.microsandbox.internal",(e,a)=>{if(e){console.error(e.message);process.exit(1)}console.log(a)})'],
      { timeout: 60_000 });
      gwIp = lookup.stdout.trim();
      if (!/^[\d.]+$/.test(gwIp)) throw new Error(`probe returned no IP: ${lookup.stderr.trim()}`);
    } finally { msbQuiet(['rm', '-f', '-q', probe], { timeout: 120_000 }); }

    writeFileSync(configPath, JSON.stringify(gateConfig({ port, db: join(tmp, 'hub.db'), gwIp, image })));
    withStore((s) => s.recordSecret('gate-test')); // or the hub refuses to start (missingKeys)
    await startHub();

    // The hub created both VMs through its own createVm/createArgs; put the worker in before tasks.
    const worker = readFileSync(WORKER, 'utf8');
    for (const name of AGENTS)
      await msb(['exec', '--stream', '-q', name, '--', 'sh', '-c', 'umask 077 && cat > /work/gate-worker.mjs'],
        { input: worker, timeout: 60_000 });

    const first = summaries(await runPhase('phase1'));
    const oldTokens: Record<string, string> = {};
    for (const { agent } of first) {
      const state = await msb(['exec', '--no-stdin', '-q', agent, '--', 'cat', '/work/gate-state.json'], { timeout: 60_000 });
      oldTokens[agent] = (JSON.parse(state.stdout) as { token: string }).token; // synthetic; kept in memory
    }
    const bool = (k: string) => first.every(({ checks }) => checks[k] === true);
    set('substituted', bool('substituted') && bool('placeholderOnly'),
      'permitted endpoint asserted the exact value (boolean); guest holds the placeholder only');
    set('unlisted', bool('unlistedUnreachable'), 'host:8443 (not in any allow list) unreachable from both VMs');
    set('identity', bool('identityOk'), 'each worker listed by its own token-derived name');
    set('leadTools', bool('leadToolsRefused'), 'status and spawn_agent refused for both workers');
    set('humanMcp', bool('humanMcpAbsent'), 'no stdio MCP config, env or process in either VM');

    // Restart the hub: tokens are per-process; the VMs and their disks stay. The old tokens must
    // be rejected by the new hub before the workers' fresh turns run.
    await stopHub();
    await startHub();
    let rejected = true;
    for (const agent of AGENTS) {
      const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: { authorization: `Bearer ${oldTokens[agent]}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_agents', arguments: {} } }),
      });
      rejected &&= res.status === 401;
    }
    set('oldCredentials', rejected, 'pre-restart hub tokens answer 401 after the restart');
    const second = summaries(await runPhase('phase2'));
    set('freshSessions', second.every(({ checks, status }) => status === 'done' && checks.freshOk === true && checks.tokenRotated === true),
      'post-restart turns ran under rotated tokens');

    // Leak scan: the synthetic value must appear in no artifact, log, VM argument or VM output.
    const targets: [string, string | Buffer][] = logPaths.map((p) => [`log ${p.split('/').pop()}`, readFileSync(p)]);
    for (const f of readdirSync(tmp).filter((f) => f.startsWith('hub.db')))
      targets.push([`db ${f}`, readFileSync(join(tmp, f))]);
    for (const name of AGENTS) {
      targets.push([`inspect ${name}`, msbQuiet(['inspect', '--format', 'json', name], { timeout: 60_000 })]);
      targets.push([`logs ${name}`, msbQuiet(['logs', name, '--source', 'all', '--tail', '200'], { timeout: 60_000 })]);
    }
    const hits = targets.map(([where, text]) => ({ where, n: countOf(text, synthetic) })).filter((h) => h.n > 0);
    set('noLeak', hits.length === 0,
      hits.length ? `value found: ${hits.map((h) => `${h.where} (${h.n}x)`).join(', ')}` : `0 occurrences in ${targets.length} scanned targets`);
  } finally {
    await stopHub();
    for (const name of AGENTS) msbQuiet(['rm', '-f', '-q', name], { timeout: 120_000 });
    msbQuiet(['secret', 'remove', SECRET_REF], { timeout: 30_000 });
    endpoint.close(); unlisted.close();
    if (!keep) rmSync(tmp, { recursive: true, force: true });
    else console.log(`--keep: artifacts left in ${tmp}`);
  }

  console.log('\nissue #75 — isolation gate (two real microsandbox VMs, synthetic credential):');
  for (const [k, r] of Object.entries(results)) console.log(`  ${r.pass ? 'PASS' : 'FAIL'}  ${k}: ${r.detail}`);
  const pass = Object.values(results).every((r) => r.pass);
  console.log(`\n${pass ? 'PASS' : 'FAIL'} — a pass covers this gate's checks only; provider sign-ins are untouched (no live keys).`);
  process.exit(pass ? 0 : 1);
}

const spawnSync0 = (cmd: string, args: string[]) =>
  spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch((e) => { console.error(e?.stderr?.trim?.() || e?.message || e); process.exit(1); });
