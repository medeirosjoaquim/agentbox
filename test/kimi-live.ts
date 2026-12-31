// Live Kimi integration check for issue #78: a real `kimi acp` in a real microVM, driven by the hub over ACP
// and the hub MCP tools, against a disposable repo. It needs a built image, the `msb` CLI and a Moonshot key
// already stored (`npm run cli -- login kimi`); the key never passes through this script.
//
// Explicit opt-in only — it spends real model turns:  AGENTBOX_KIMI_LIVE=1 node test/kimi-live.ts
// Small budgets: one VM, a few short tasks, one turn per task, a minutes-long turn cap and idle stop.
// Pull-request creation stays off: the plan has no `github` section. Output is a sanitized report
// (status + short notes, no credentials, no transcripts); nothing from a turn is recorded verbatim.
// The key record is copied, by name only, from the project's hub.db (AGENTBOX_KIMI_LIVE_PROVISION_FROM, default the db of hub.config.json; #327).
// Not part of `npm test` (AGENTS.md: tests need no VM, key or network). `npm run test:kimi-live` runs this file.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createServer, type AddressInfo } from 'node:net';
import { Bots, startBotServer } from '../hub/bots.ts';
import { ensureVm, listVms, removeVm } from '../hub/agents.ts';
import { parseConfig, type HubConfig } from '../hub/config.ts';
import { Fleet } from '../hub/fleet.ts';
import { STRATEGIES } from '../hub/login.ts';
import { Repo } from '../hub/repo.ts';
import { Scheduler } from '../hub/scheduler.ts';
import { keyUsers, missingKeys } from '../hub/secrets.ts';
import { startServer } from '../hub/server.ts';
import { Store } from '../hub/store.ts';
import { Tokens } from '../hub/tokens.ts';
import { notProvisioned, provision, provisionSource } from './live-harness.ts';

export const OPT_IN = 'AGENTBOX_KIMI_LIVE';
const KIMI = STRATEGIES.find((s) => s.id === 'kimi')!;
const AGENT = 'kimi-live';
const RESULTS = 'kimi-live-results.json';

type Check = { id: string; title: string; status: 'pass' | 'fail' | 'blocked'; note: string };
type Plan = { dir: string; port: number; store: string; model: string; turnTimeoutMs?: number; idleStopMs?: number };

/** The hub config this check runs: a disposable repo and mirror, one kimi VM, tight budgets, no PR creation. */
export function livePlan(p: Plan) {
  return {
    port: p.port,
    db: join(p.dir, 'hub.db'),
    tickMs: 250,
    turnTimeoutMs: p.turnTimeoutMs ?? 6 * 60_000,
    idleStopMs: p.idleStopMs ?? 15_000,
    stallMs: 90_000,
    maxAttempts: 1,
    maxTurnsPerHour: 12,
    maxMessagesPerTask: 12,
    repo: { path: join(p.dir, 'repo'), branch: 'main', mirror: join(p.dir, 'repo.git') },
    agents: [{
      name: AGENT, kind: 'kimi', role: 'coder', runner: 'msb', cwd: '/work',
      secrets: { [KIMI.variable]: { store: p.store, hosts: KIMI.hosts } },
      env: { KIMI_MODEL_NAME: p.model },
    }],
    harnesses: {
      // The #39 probe: the same key without KIMI_MODEL_NAME, as a custom command so the config check lets it in.
      'kimi-nomodel': {
        kind: 'custom', command: ['kimi', 'acp'], runner: 'msb', cwd: '/work',
        secrets: { [KIMI.variable]: { store: p.store, hosts: KIMI.hosts } },
      },
    },
  };
}

/** Notes and diagnostics are recorded after this: no bearer tokens, no key-shaped strings, no long secrets. */
export function redact(s: string): string {
  return s
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/g, 'Bearer <redacted>')
    .replace(/\bsk-[A-Za-z0-9_-]{6,}\b/g, 'sk-<redacted>')
    .replace(/\b[A-Za-z0-9+/_=-]{32,}\b/g, '<redacted>');
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, deadline: number, what: string) {
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await wait(250);
  }
}
/** A port nothing listens on yet, so a live run can sit beside a hub or another run. */
async function freePort() {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await new Promise((r) => probe.once('listening', r));
  const { port } = probe.address() as AddressInfo;
  probe.close();
  return port;
}
const sh = (cmd: string, args: string[]) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const firstLine = (cmd: string, args: string[]) => {
  try { return sh(cmd, args).split('\n')[0]!; } catch { return 'unknown'; }
};

export async function main() {
  const checks: Check[] = [];
  if (process.env[OPT_IN] !== '1') {
    console.log(`Live check skipped. It spends real model turns in a real VM; opt in explicitly:
  ${OPT_IN}=1 node test/kimi-live.ts
Needs: the msb CLI, a built image (npm run cli -- build) and a stored Moonshot key (npm run cli -- login kimi).
Variables: AGENTBOX_KIMI_STORE (default "kimi"), AGENTBOX_KIMI_MODEL (default "${KIMI.env!.KIMI_MODEL_NAME}"), AGENTBOX_KIMI_LIVE_PROVISION_FROM (hub.db the key records are copied from, default the db of hub.config.json), AGENTBOX_KIMI_LIVE_REPORT (results file, default ${RESULTS}), AGENTBOX_KIMI_LIVE_BUDGET_MS (default 30 min).`);
    process.exit(2);
  }
  const storeName = process.env.AGENTBOX_KIMI_STORE ?? 'kimi';
  const model = process.env.AGENTBOX_KIMI_MODEL ?? KIMI.env!.KIMI_MODEL_NAME!;
  const reportPath = process.env.AGENTBOX_KIMI_LIVE_REPORT ?? resolve(RESULTS);
  // The hub.db the key records are copied from: the one `login` records into, unless PROVISION_FROM names another.
  const source = provisionSource(OPT_IN);
  const end = Date.now() + Number(process.env.AGENTBOX_KIMI_LIVE_BUDGET_MS ?? 30 * 60_000);
  const deadline = (what: string) => {
    if (end - Date.now() < 30_000) throw new Error(`budget spent: ${what}`);
    return end;
  };
  /** One check: `fn` returns the verdict, throws when it cannot run at all. */
  const check = async (id: string, title: string, fn: () => Promise<{ status: Check['status']; note: string }> | { status: Check['status']; note: string }) => {
    try {
      const r = await fn();
      checks.push({ id, title, status: r.status, note: redact(r.note).slice(0, 500) });
    } catch (e) {
      checks.push({ id, title, status: 'blocked', note: redact((e as Error).message).slice(0, 500) });
    }
    const c = checks.at(-1)!;
    console.log(`${c.status.toUpperCase().padEnd(7)} ${c.id}: ${c.note}`);
  };

  const dir = mkdtempSync(join(tmpdir(), 'kimi-live-'));
  const cfg: HubConfig = parseConfig(livePlan({ dir, port: await freePort(), store: storeName, model }));
  const store = new Store(cfg.db);
  const closers: { closeAllConnections(): void; close(): void }[] = [];
  let scheduler: Scheduler | undefined;
  const vms = new Set<string>();
  try {
    mkdirSync(cfg.repo!.path, { recursive: true });
    sh('git', ['-C', cfg.repo!.path, 'init', '-q']);
    sh('git', ['-C', cfg.repo!.path, 'symbolic-ref', 'HEAD', 'refs/heads/main']); // git 2.25 has no init -b
    writeFileSync(join(cfg.repo!.path, 'README.md'), 'disposable repo for the live kimi check\n');
    sh('git', ['-C', cfg.repo!.path, '-c', 'user.name=live', '-c', 'user.email=live@agentbox', 'add', 'README.md']);
    sh('git', ['-C', cfg.repo!.path, '-c', 'user.name=live', '-c', 'user.email=live@agentbox', 'commit', '-qm', 'seed']);

    // This hub started with a fresh database: the record of the key it runs comes from the project's hub.db, by name.
    provision(store, cfg, source);
    await check('setup', 'operator-provisioned store reference, disposable repo, PR creation off', () => {
      const missing = missingKeys(keyUsers(cfg), store.storedSecrets());
      if (missing.length) return { status: 'blocked', note: notProvisioned(missing, source, OPT_IN, ['kimi']) };
      if (cfg.github.autoPrAfter) return { status: 'fail', note: 'PR creation is not disabled in the plan' };
      return { status: 'pass', note: `store "${storeName}" recorded${source ? ` (record copied from ${source})` : ''}; disposable repo at ${cfg.repo!.path}; no github section, PR creation off; key never read by this script` };
    });

    const tokens = new Tokens(cfg.agents.map((a) => a.name));
    const bots = new Bots();
    const repo = new Repo(cfg.repo!, store);
    scheduler = new Scheduler(cfg, store, tokens, repo);
    const fleet = new Fleet(cfg, store, tokens, scheduler);
    closers.push(await startServer({ cfg, store, tokens, scheduler, fleet, repo, bots }));
    closers.push(await startBotServer({ cfg, store, bots }));

    let vmUp = false;
    const booted = ensureVm(cfg.agents[0]!, cfg, store, scheduler.abort.signal)
      .then(() => { vmUp = true; vms.add(AGENT); })
      .catch((e: Error & { stderr?: string }) => { throw new Error(e.stderr?.trim() || e.message); });
    const timed = wait(Math.max(end - Date.now() - 30_000, 5_000)).then(() => Promise.reject(new Error('budget spent waiting for the VM')));
    await check('vm', 'real msb runner boots the kimi image', async () => {
      await Promise.race([booted, timed]);
      return { status: 'pass', note: `VM ${AGENT} created with image ${cfg.vm.image}` };
    });
    if (vmUp) scheduler.start();

    // Adapter version: read while the VM is up, before any agent process runs in it.
    let adapter = 'unknown';
    if (vmUp) adapter = firstLine('msb', ['exec', '--no-stdin', '-q', AGENT, '--', 'kimi', '--version']);

    // 1. The generated model configuration, and the #39 regression shape exercised separately.
    await check('model-config', 'generated KIMI_MODEL_NAME works with the key and the allowed host', async () => {
      if (!vmUp) return { status: 'blocked', note: 'no VM' };
      const a = cfg.agents[0]!;
      if (!a.env.KIMI_MODEL_NAME || !a.secrets[KIMI.variable]!.hosts.includes(KIMI.hosts[0]!))
        return { status: 'fail', note: 'harness lacks KIMI_MODEL_NAME or the Moonshot host is not allowed' };
      const task = store.createTask({
        title: 'say you are ready', role: 'coder', createdBy: 'human',
        spec: 'Send one short message to "human" with send_message, then finish_task done with summary "ready". Nothing else.',
      });
      await until(() => ['done', 'failed'].includes(store.task(task)!.status), deadline('first turn'), 'a first turn on the VM');
      const t = store.task(task)!;
      if (t.status !== 'done') return { status: 'fail', note: `turn failed: ${t.summary}` };
      return { status: 'pass', note: `KIMI_MODEL_NAME=${a.env.KIMI_MODEL_NAME} with host ${KIMI.hosts[0]}: turn finished "${t.summary}"` };
    });
    await check('missing-model', '#39: the key without KIMI_MODEL_NAME fails with a clean diagnostic', async () => {
      if (!vmUp || !checks.find((c) => c.id === 'model-config')?.status.includes('pass')) return { status: 'blocked', note: 'needs the model-config check' };
      const name = fleet.spawn('kimi-nomodel', 'probe');
      vms.add(name);
      try {
        const task = store.createTask({
          title: 'probe: reply ready', role: 'probe', createdBy: 'human',
          spec: 'Send "ready" to "human" with send_message, then finish_task done with summary "ready".',
        });
        await until(() => ['done', 'failed'].includes(store.task(task)!.status), deadline('probe turn'), 'probe task outcome');
        const errors = [...scheduler!.progress().map((w) => w.last_error), store.task(task)!.summary].filter(Boolean).join(' | ');
        return /Authentication required/.test(errors)
          ? { status: 'pass', note: 'session/new rejected with "Authentication required"; the diagnostic names no credential' }
          : { status: 'fail', note: `expected "Authentication required", saw: ${errors || store.task(task)!.status}` };
      } finally {
        // A probe still holding a task cannot be removed; the outer cleanup then takes its VM down.
        try { await fleet.remove(name); vms.delete(name); } catch { /* not spawned or still busy: left for the cleanup */ }
      }
    });

    // 2. ACP init, session, hub MCP: list_agents, a unique message to human, a small finished task, mirror commit.
    const token = `live-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 8)}`;
    await check('session-task', 'initialize, session, list_agents, unique message to human, commit in the mirror', async () => {
      if (!vmUp) return { status: 'blocked', note: 'no VM' };
      const task = store.createTask({
        title: 'session check', role: 'coder', createdBy: 'human',
        spec: `Live integration check, finish in as few steps as possible.
1. Call the hub tool list_agents.
2. Call send_message to "human" with the body "LIVE-TOKEN ${token}".
3. Create the file "live-${token}.txt" containing "${token}" and commit it with message "live check".
4. Call finish_task with status "done" and summary "live check done".`,
      });
      await until(() => ['done', 'failed'].includes(store.task(task)!.status), deadline('session task'), 'session task outcome');
      const t = store.task(task)!;
      if (t.status !== 'done') return { status: 'fail', note: `task ended ${t.status}: ${t.summary}` };
      const sent = store.recentMessages(100).find((m) => m.sender === AGENT && m.recipient === 'human' && m.body.includes(token));
      if (!sent) return { status: 'fail', note: 'no message with the token from the agent to human' };
      // finish_task returns before the hub reads the VM: wait for the branch, then read it.
      const mirror = cfg.repo!.mirror;
      await until(() => {
        try { sh('git', ['--git-dir', mirror, 'rev-parse', '-q', '--verify', `task/${task}`]); return true; }
        catch { return false; }
      }, deadline('mirror branch'), 'task branch in the mirror');
      const sha = sh('git', ['--git-dir', mirror, 'rev-parse', `task/${task}`]);
      const body = sh('git', ['--git-dir', mirror, 'show', `task/${task}:live-${token}.txt`]);
      if (!body.includes(token)) return { status: 'fail', note: `mirror branch task/${task} lacks the committed file` };
      return { status: 'pass', note: `message ${sent.id} verified from ${sent.sender}; task done ("${t.summary}"); mirror task/${task} collected at ${sha.slice(0, 7)}` };
    });

    // 3. Resume a waiting task after the idle stop; record reopen support or fallback; second task starts fresh.
    await check('idle-resume', 'waiting task resumes after the idle stop; second task starts fresh', async () => {
      if (!vmUp) return { status: 'blocked', note: 'no VM' };
      const waitTask = store.createTask({
        title: 'answer received: call finish_task done with summary "resumed"',
        role: 'coder', createdBy: 'human',
        spec: 'Ask the human "continue check 3?" with send_message (wait_for_reply true). When a later turn tells you the answer arrived, call finish_task with status "done" and summary "resumed".',
      });
      await until(() => store.task(waitTask)!.status === 'waiting', deadline('waiting'), 'task to reach waiting');
      const s1 = store.sessionOf(AGENT);
      await wait(cfg.idleStopMs + 10_000); // the idle stop takes the VM down
      const stopped = !(await listVms('--running').catch((): string[] => [])).includes(AGENT);
      const q = store.task(waitTask)!;
      if (q.waiting_for === null) return { status: 'fail', note: 'task waits on nothing' };
      store.send({ from: 'human', to: AGENT, body: 'yes, continue', taskId: waitTask, replyTo: q.waiting_for });
      await until(() => ['done', 'failed'].includes(store.task(waitTask)!.status), deadline('resume'), 'task to resume and finish');
      const t = store.task(waitTask)!;
      if (t.status !== 'done') return { status: 'fail', note: `resumed task ended ${t.status}: ${t.summary}; VM idle-stop observed: ${stopped}` };
      const s2 = store.sessionOf(AGENT);
      const reopen = s2 === s1 ? `session ${s1} reopened after the idle stop` : `fallback: new session ${s2} (the previous one was not reopened)`;

      const again = store.createTask({
        title: 'fresh task', role: 'coder', createdBy: 'human',
        spec: `Create the file "second-${token}.txt" containing "${token}", commit it with message "second", then finish_task done with summary "second done".`,
      });
      await until(() => ['done', 'failed'].includes(store.task(again)!.status), deadline('second task'), 'second task outcome');
      const t2 = store.task(again)!;
      const s3 = store.sessionOf(AGENT);
      if (t2.status !== 'done') return { status: 'fail', note: `second task ended ${t2.status}: ${t2.summary}; ${reopen}` };
      if (s3 === s2) return { status: 'fail', note: `second task reused session ${s3}; ${reopen}` };
      return { status: 'pass', note: `${reopen}; VM idle-stop observed: ${stopped}; second task on a fresh session (${s3})` };
    });

    // 4. Sanitized results per configuration, this check included.
    const msb = firstLine('msb', ['--version']);
    const entry: Check = { id: 'report', title: 'sanitized results with image, adapter and model versions', status: 'pass', note: '' };
    const summaryOf = (list: Check[]) => Object.fromEntries(['pass', 'fail', 'blocked'].map((s) => [s, list.filter((c) => c.status === s).length]));
    const report = {
      issue: 78,
      generated_at: new Date().toISOString(),
      configuration: {
        runner: 'msb', image: cfg.vm.image, adapter: `kimi ${adapter}`, msb,
        model, store: `${storeName} (reference only; the value never left the msb store)`,
        pr_creation: 'disabled (no github section in the live plan)',
      },
      checks: [...checks, entry],
      summary: summaryOf([...checks, entry]),
    };
    const plain = JSON.stringify(report, null, 2);
    const leaked = plain !== redact(plain);
    entry.status = leaked ? 'fail' : 'pass';
    entry.note = leaked
      ? 'the assembled report may carry a credential; refusing to write it'
      : `report at ${reportPath}; image ${cfg.vm.image}; adapter ${adapter}; msb ${msb}`;
    if (!leaked) writeFileSync(reportPath, JSON.stringify({ ...report, checks: [...checks, entry], summary: summaryOf([...checks, entry]) }, null, 2) + '\n', { mode: 0o600 });
    checks.push(entry);
    console.log(`${entry.status.toUpperCase().padEnd(7)} report: ${entry.note}`);
  } finally {
    await scheduler?.stop().catch(() => {});
    for (const s of closers) { s.closeAllConnections(); s.close(); }
    for (const name of vms) await removeVm(name).catch(() => {});
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
  return checks;
}

const invokedDirectly = !!process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main().then((checks) => process.exit(checks.every((c) => c.status === 'pass') ? 0 : 1))
    .catch((e) => { console.error(redact((e as Error).message)); process.exit(1); });
}
