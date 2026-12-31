// Opt-in integration test for issue #235: cross-provider messaging and review in a multi-VM run.
// Two workers on different providers (Claude and Codex/OpenAI) in real microVMs; worker A writes code,
// worker B reviews it. The flow exercises send_message across providers and finish_task with review.
//
// Explicit opt-in only, it spends real model turns:  AGENTBOX_CROSS_PROVIDER_LIVE=1 node test/cross-provider-live.ts
// Needs: the msb CLI, a built image, and keys stored for both providers
//   (`npm run cli -- login claude` and `npm run cli -- login openai`).
// Not part of `npm test` (AGENTS.md: tests need no VM, key or network).
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createServer, type AddressInfo } from 'node:net';
import { Bots, startBotServer } from '../hub/bots.ts';
import { ensureVm, removeVm } from '../hub/agents.ts';
import { parseConfig, type HubConfig } from '../hub/config.ts';
import { Fleet } from '../hub/fleet.ts';
import { Repo } from '../hub/repo.ts';
import { Scheduler } from '../hub/scheduler.ts';
import { keyUsers, missingKeys } from '../hub/secrets.ts';
import { startServer } from '../hub/server.ts';
import { Store } from '../hub/store.ts';
import { Tokens } from '../hub/tokens.ts';

const OPT_IN = 'AGENTBOX_CROSS_PROVIDER_LIVE';
const AGENT_A = 'worker-a'; // Claude
const AGENT_B = 'worker-b'; // Codex / OpenAI
const RESULTS = 'cross-provider-live-results.json';

type Check = { id: string; title: string; status: 'pass' | 'fail' | 'blocked'; note: string };

/** The hub config for a cross-provider run: two VMs, two different providers, tight budgets. */
function livePlan(p: { dir: string; port: number }) {
  return {
    port: p.port,
    db: join(p.dir, 'hub.db'),
    tickMs: 250,
    turnTimeoutMs: 6 * 60_000,
    idleStopMs: 15_000,
    stallMs: 90_000,
    maxAttempts: 1,
    maxTurnsPerHour: 12,
    maxMessagesPerTask: 12,
    repo: { path: join(p.dir, 'repo'), branch: 'main', mirror: join(p.dir, 'repo.git') },
    agents: [
      {
        name: AGENT_A, kind: 'claude', role: 'coder', runner: 'msb', cwd: '/work',
        secrets: { CLAUDE_CODE_OAUTH_TOKEN: { store: 'claude', hosts: ['api.anthropic.com'] } },
        env: {},
      },
      {
        name: AGENT_B, kind: 'codex', role: 'reviewer', runner: 'msb', cwd: '/work',
        secrets: { OPENAI_API_KEY: { store: 'openai', hosts: ['api.openai.com'] } },
        env: {},
      },
    ],
  };
}

/** Notes and diagnostics are recorded after this: no bearer tokens, no key-shaped strings. */
function redact(s: string): string {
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
async function freePort() {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await new Promise((r) => probe.once('listening', r));
  const { port } = probe.address() as AddressInfo;
  probe.close();
  return port;
}
const sh = (cmd: string, args: string[]) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

async function main() {
  const checks: Check[] = [];
  const budgetMs = Number(process.env[`${OPT_IN}_BUDGET_MS`] ?? 30 * 60_000);
  const end = Date.now() + budgetMs;
  const deadline = (what: string) => {
    if (end - Date.now() < 30_000) throw new Error(`budget spent: ${what}`);
    return end;
  };

  const dir = mkdtempSync(join(tmpdir(), 'cross-provider-'));
  const cfg: HubConfig = parseConfig(livePlan({ dir, port: await freePort() }));
  const store = new Store(cfg.db);
  const closers: { closeAllConnections(): void; close(): void }[] = [];
  let scheduler: Scheduler | undefined;
  const vms = new Set<string>();

  const check = async (id: string, title: string, fn: () => Promise<{ status: Check['status']; note: string }>) => {
    try {
      const r = await fn();
      checks.push({ id, title, status: r.status, note: redact(r.note).slice(0, 500) });
    } catch (e) {
      checks.push({ id, title, status: 'blocked', note: redact((e as Error).message).slice(0, 500) });
    }
    const c = checks.at(-1)!;
    console.log(`${c.status.toUpperCase().padEnd(7)} ${c.id}: ${c.note}`);
  };

  try {
    mkdirSync(cfg.repo!.path, { recursive: true });
    const git = (args: string[]) => sh('git', ['-C', cfg.repo!.path, '-c', 'user.name=live', '-c', 'user.email=live@agentbox', ...args]);
    git(['init', '-q']);
    git(['symbolic-ref', 'HEAD', 'refs/heads/main']); // git 2.25 has no init -b
    writeFileSync(join(cfg.repo!.path, 'README.md'), 'disposable repo for cross-provider check\n');
    git(['add', 'README.md']);
    git(['commit', '-qm', 'seed']);

    // 1. Setup: both store references present, no VMs yet.
    await check('setup', 'both provider store references present, disposable repo, PR creation off', async () => {
      const missing = missingKeys(keyUsers(cfg), store.storedSecrets());
      if (missing.length) return { status: 'blocked', note: `store reference not provisioned: ${missing.join(' | ')}` };
      if (cfg.github?.autoPrAfter) return { status: 'fail', note: 'PR creation is not disabled' };
      return { status: 'pass', note: `both stores recorded; disposable repo at ${cfg.repo!.path}; no github section` };
    });

    const tokens = new Tokens(cfg.agents.map((a) => a.name));
    const bots = new Bots();
    const repo = new Repo(cfg.repo!, store);
    scheduler = new Scheduler(cfg, store, tokens, repo);
    const fleet = new Fleet(cfg, store, tokens, scheduler);
    closers.push(await startServer({ cfg, store, tokens, scheduler, fleet, repo, bots }));
    closers.push(await startBotServer({ cfg, store, bots }));

    // 2. Boot both VMs.
    let vmsUp = false;
    const provisioned = checks.at(-1)!.status === 'pass';
    if (provisioned) {
      await check('vms', `both msb VMs boot (${AGENT_A}, ${AGENT_B})`, async () => {
        const bootedA = ensureVm(cfg.agents[0]!, cfg, store, scheduler!.abort.signal)
          .then(() => { vms.add(AGENT_A); })
          .catch((e: Error & { stderr?: string }) => { throw new Error(e.stderr?.trim() || e.message); });
        const bootedB = ensureVm(cfg.agents[1]!, cfg, store, scheduler!.abort.signal)
          .then(() => { vms.add(AGENT_B); })
          .catch((e: Error & { stderr?: string }) => { throw new Error(e.stderr?.trim() || e.message); });
        const timed = wait(Math.max(end - Date.now() - 30_000, 5_000)).then(() => Promise.reject(new Error('budget spent waiting for VMs')));
        await Promise.race([Promise.all([bootedA, bootedB]), timed]);
        vmsUp = true;
        return { status: 'pass', note: `VMs ${AGENT_A} and ${AGENT_B} created` };
      });
    } else await check('vms', `both msb VMs boot (${AGENT_A}, ${AGENT_B})`, async () => ({ status: 'blocked', note: 'needs the setup check' }));
    if (vmsUp) scheduler!.start();

    // 3. Cross-provider messaging: worker A sends a message to worker B.
    await check('messaging', 'worker A messages worker B across providers', async () => {
      if (!vmsUp) return { status: 'blocked', note: 'no VMs' };
      const token = `XPROV-${Date.now().toString(36)}`;
      const taskA = store.createTask({
        title: 'send a message to worker B',
        role: 'coder',
        createdBy: 'human',
        spec: `Send a message to "${AGENT_B}" with the body "HELLO-FROM-A ${token}" using send_message. Then call finish_task with status "done" and summary "message sent".`,
      });
      await until(() => ['done', 'failed'].includes(store.task(taskA)!.status), deadline('messaging task'), 'task A outcome');
      const t = store.task(taskA)!;
      if (t.status !== 'done') return { status: 'fail', note: `task A ended ${t.status}: ${t.summary}` };
      const sent = store.recentMessages(100).find((m) => m.sender === AGENT_A && m.recipient === AGENT_B && m.body.includes(token));
      if (!sent) return { status: 'fail', note: 'no message from A to B with the token' };
      return { status: 'pass', note: `message ${sent.id} from ${AGENT_A} to ${AGENT_B} verified` };
    });

    // 4. Cross-provider review: worker A writes code, worker B reviews it.
    await check('review', 'worker A writes code, worker B reviews it across providers', async () => {
      if (!vmsUp) return { status: 'blocked', note: 'no VMs' };
      const token = `REVIEW-${Date.now().toString(36)}`;
      // Task A: write a file and commit it.
      const taskA = store.createTask({
        title: 'write a file for review',
        role: 'coder',
        createdBy: 'human',
        spec: `Create the file "review-${token}.txt" containing "${token}", commit it with message "review target", then call finish_task with status "done" and summary "code written".`,
      });
      await until(() => ['done', 'failed'].includes(store.task(taskA)!.status), deadline('code task'), 'task A outcome');
      const tA = store.task(taskA)!;
      if (tA.status !== 'done') return { status: 'fail', note: `code task ended ${tA.status}: ${tA.summary}` };

      // Wait for the mirror branch to appear.
      const mirror = cfg.repo!.mirror;
      await until(() => {
        try { sh('git', ['--git-dir', mirror, 'rev-parse', '-q', '--verify', `task/${taskA}`]); return true; }
        catch { return false; }
      }, deadline('mirror branch'), 'task branch in the mirror');

      // Task B: review the code from task A.
      const taskB = store.createTask({
        title: 'review the code from task ' + taskA,
        role: 'reviewer',
        createdBy: 'human',
        dependsOn: [taskA],
        spec: `Review the code on branch task/${taskA}. Read the file "review-${token}.txt" and verify it contains "${token}". If it does, call finish_task with status "done" and summary "review passed". If not, call finish_task with status "failed" and summary explaining what is wrong.`,
      });
      await until(() => ['done', 'failed'].includes(store.task(taskB)!.status), deadline('review task'), 'task B outcome');
      const tB = store.task(taskB)!;
      if (tB.status !== 'done') return { status: 'fail', note: `review task ended ${tB.status}: ${tB.summary}` };
      return { status: 'pass', note: `code written by ${AGENT_A}, reviewed by ${AGENT_B}; review passed` };
    });
  } finally {
    await scheduler?.stop().catch(() => {});
    for (const s of closers) { s.closeAllConnections(); s.close(); }
    for (const name of vms) await removeVm(name).catch(() => {});
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }

  const reportPath = resolve(process.env[`${OPT_IN}_REPORT`] ?? RESULTS);
  const summary = Object.fromEntries(['pass', 'fail', 'blocked'].map((s) => [s, checks.filter((c) => c.status === s).length]));
  const report = { issue: 235, generated_at: new Date().toISOString(), checks, summary };
  const plain = JSON.stringify(report, null, 2);
  if (plain !== redact(plain)) throw new Error('the assembled report may carry a credential; refusing to write it');
  writeFileSync(reportPath, plain + '\n', { mode: 0o600 });
  console.log(`\n${summary.fail === 0 && summary.blocked === 0 ? 'PASS' : 'NOT PASS'}: ${summary.pass} passed, ${summary.fail} failed, ${summary.blocked} blocked; report at ${reportPath}`);
  return summary.fail === 0 && summary.blocked === 0 ? 0 : 1;
}

/** What to print when not opted in. */
function skipped() {
  return `Cross-provider integration test skipped. It spends real model turns in two real VMs; opt in explicitly:
  ${OPT_IN}=1 node test/cross-provider-live.ts
Needs: the msb CLI, a built image (npm run cli -- build), and keys stored for both providers:
  npm run cli -- login claude    (for worker A, Claude)
  npm run cli -- login openai    (for worker B, Codex/OpenAI)
Variables: ${OPT_IN}_REPORT (results file, default ${RESULTS}), ${OPT_IN}_BUDGET_MS (default 30 min).`;
}

const invokedDirectly = !!process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  if (process.env[OPT_IN] !== '1') {
    console.log(skipped());
    process.exit(2);
  }
  main().then((code) => process.exit(code))
    .catch((e) => { console.error(redact((e as Error).message)); process.exit(1); });
}