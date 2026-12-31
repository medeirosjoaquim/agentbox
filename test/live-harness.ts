// Shared body of the opt-in live checks (#76 Claude Code, #77 Codex): a real agent CLI in a real microVM, driven by
// the hub over ACP and the hub MCP tools, against a disposable repo. Each configuration (a sign-in strategy) runs on
// its own hub, with its own VM and only its own store reference, so the results show that it works alone.
//
// It needs a built image, the `msb` CLI and the keys already stored (`npm run cli -- login <strategy>`); a key never
// passes through this code. Explicit opt-in only, it spends real model turns: AGENTBOX_<NAME>_LIVE=1 node test/<x>-live.ts
// Small budgets: one VM per configuration, a few short tasks, one turn per task, a minutes-long turn cap and idle stop.
// Pull-request creation stays off: the plan has no `github` section. Output is a sanitized report (status + short notes,
// no credentials, no transcripts); nothing from a turn is recorded verbatim.
//
// Each hub starts with a fresh database, so it has none of the records `npm run cli -- login` wrote into the project's
// hub.db. Before its setup check it copies the records of the keys it runs, by name only (#327): from
// `${optIn}_PROVISION_FROM=<hub.db>`, or by default the database of hub.config.json, the one the CLI records into.
//
// Not part of `npm test` (AGENTS.md: tests need no VM, key or network). The plan, `redact` and `provision` are covered there.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer, type AddressInfo } from 'node:net';
import { Bots, startBotServer } from '../hub/bots.ts';
import { ensureVm, listVms, removeVm } from '../hub/agents.ts';
import { CONFIG_PATH, loadConfig, parseConfig, type AgentConfig, type HubConfig } from '../hub/config.ts';
import { Fleet } from '../hub/fleet.ts';
import { STRATEGIES } from '../hub/login.ts';
import { Repo } from '../hub/repo.ts';
import { Scheduler } from '../hub/scheduler.ts';
import { keyUsers, missingKeys } from '../hub/secrets.ts';
import { startServer } from '../hub/server.ts';
import { Store } from '../hub/store.ts';
import { Tokens } from '../hub/tokens.ts';

export type Check = { id: string; title: string; status: 'pass' | 'fail' | 'blocked'; note: string };

/** One sign-in configuration: what the agent gets, and only that. `store` names the host secret store reference. */
export type LiveConfig = {
  id: string; label: string; store: string;
  /** The harness of the one agent: a built-in kind, or `custom` with a command. */
  kind: AgentConfig['kind']; command?: string[];
  /** Variable -> store reference and hosts. One entry, so no other key can be a fallback. */
  secrets: AgentConfig['secrets'];
  env?: Record<string, string>;
  /** Prints the adapter version inside the VM, e.g. ['claude', '--version']. */
  versionCommand: string[];
  /** A Pi agent's starting model, "provider/model". Empty for the other kinds, which have no such field. */
  model?: string;
};

export type LiveSpec = {
  issue: number;
  /** Environment variable that opts in, e.g. AGENTBOX_CLAUDE_LIVE. Stores may be overridden with `${optIn}_STORE_<ID>`. */
  optIn: string;
  /** Default results file, relative to the working directory. Override with `${optIn}_REPORT`. */
  resultsFile: string;
  /** The entry file under test/, e.g. codex-live.ts: what the skip message tells the human to run. */
  entryFile: string;
  /** The agent's name in the plan, also the VM's name. */
  agentName: string;
  configs: LiveConfig[];
};

/**
 * The hub config of one live run: a disposable repo and mirror, one VM, tight budgets, no PR creation. `storeName`, the
 * configuration's `${optIn}_STORE_<ID>` override, is the store reference of each of its secrets: one for the whole
 * configuration, so the record copied for it and the check of it name the same key.
 */
export function livePlan(p: { dir: string; port: number; config: LiveConfig; agentName: string; storeName?: string }) {
  const { config: c } = p;
  const storeName = p.storeName ?? c.store;
  const secrets = Object.fromEntries(Object.entries(c.secrets).map(([variable, ref]) => [variable, { ...ref, store: storeName }]));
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
    agents: [{ name: p.agentName, kind: c.kind, command: c.command, role: 'coder', runner: 'msb', cwd: '/work', model: c.model, secrets, env: c.env ?? {} }],
  };
}

/** The store reference a configuration runs with: its `${optIn}_STORE_<ID>` override, else its own. */
export const storeNameOf = (spec: LiveSpec, config: LiveConfig, env: NodeJS.ProcessEnv = process.env) =>
  env[`${spec.optIn}_STORE_${config.id.toUpperCase()}`] ?? config.store;

/** The `login` ids of a spec's keys, as `npm run cli -- login` takes them: a configuration's id is usually one of them. */
export const loginIds = (spec: LiveSpec) => [...new Set(spec.configs.flatMap((c) =>
  Object.keys(c.secrets).map((v) => STRATEGIES.find((s) => s.kind === c.kind && s.variable === v)?.id).filter((id): id is string => id !== undefined)))];

/**
 * Where a live hub copies its key records from: `${optIn}_PROVISION_FROM`, else the database of hub.config.json, the one
 * `npm run cli -- login` records into (found as the CLI finds it, HUB_CONFIG honoured). Null when neither is there.
 */
export function provisionSource(optIn: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const given = env[`${optIn}_PROVISION_FROM`];
  if (given) return given;
  try { return loadConfig(CONFIG_PATH).db; } catch { return null; }
}

/**
 * Gives a live hub's fresh database the records of the keys its plan uses, copied by name from `source`, another hub's
 * database (#327): `login` records what it stored, and a hub started on a fresh database sees none of it. Only the names
 * the plan refers to are copied, never the whole table, so each configuration still stands alone with its own key. The
 * table holds names only, so no value is read. A source that is missing, unreadable or has none of the names provisions
 * nothing, and nothing is thrown.
 */
export function provision(store: Store, cfg: HubConfig, source: string | null) {
  if (!source) return;
  const recorded = Store.storedSecretsOf(source);
  for (const a of keyUsers(cfg)) for (const [, ref] of Object.entries(a.secrets)) {
    if (recorded.has(ref.store)) store.recordSecret(ref.store);
  }
}

/**
 * The setup check's blocked note: what is missing, where a record was looked for, and how to provision. The opt-in name is
 * set off in backticks: `redact`, which every note goes through, would drop the whole variable name as key-shaped.
 */
export const notProvisioned = (missing: string[], source: string | null, optIn: string, ids: string[]) =>
  `store reference not provisioned: ${missing.join(' | ')}; ${source ? `no record of it in ${source}` : 'no hub.db to copy a record from'}. `
  + `To provision, run "npm run cli -- login ${ids.join(' | ')}" in the checkout, or point the \`${optIn}\`_PROVISION_FROM variable at the hub.db that has the record`;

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

/**
 * Runs every configuration of `spec`, one after the other, each on its own hub, VM and store reference.
 * Returns the checks (ids are prefixed with the configuration) and the assembled, sanitized report.
 */
export async function runLive(spec: LiveSpec, env: NodeJS.ProcessEnv = process.env) {
  const budgetMs = Number(env[`${spec.optIn}_BUDGET_MS`] ?? 30 * 60_000);
  const checks: Check[] = [];
  const configurations: Record<string, unknown>[] = [];
  const source = provisionSource(spec.optIn, env);
  for (const config of spec.configs) {
    const storeName = storeNameOf(spec, config, env);
    console.log(`\n== ${config.id}: ${config.label} (store reference "${storeName}")`);
    const { run, report } = await oneConfiguration(spec, config, storeName, source, budgetMs);
    checks.push(...run);
    configurations.push(report);
  }
  const summaryOf = (list: Check[]) => Object.fromEntries(['pass', 'fail', 'blocked'].map((s) => [s, list.filter((c) => c.status === s).length]));
  const report = { issue: spec.issue, generated_at: new Date().toISOString(), configurations, checks, summary: summaryOf(checks) };
  const plain = JSON.stringify(report, null, 2);
  if (plain !== redact(plain)) throw new Error('the assembled report may carry a credential; refusing to write it');
  return { report, reportPath: resolve(env[`${spec.optIn}_REPORT`] ?? spec.resultsFile) };
}

async function oneConfiguration(spec: LiveSpec, config: LiveConfig, storeName: string, source: string | null, budgetMs: number) {
  const AGENT = spec.agentName;
  const checks: Check[] = [];
  const end = Date.now() + budgetMs;
  const deadline = (what: string) => {
    if (end - Date.now() < 30_000) throw new Error(`budget spent: ${what}`);
    return end;
  };
  /** One check: `fn` returns the verdict, throws when it cannot run at all. */
  const check = async (id: string, title: string, fn: () => Promise<{ status: Check['status']; note: string }> | { status: Check['status']; note: string }) => {
    try {
      const r = await fn();
      checks.push({ id: `${config.id}:${id}`, title, status: r.status, note: redact(r.note).slice(0, 500) });
    } catch (e) {
      checks.push({ id: `${config.id}:${id}`, title, status: 'blocked', note: redact((e as Error).message).slice(0, 500) });
    }
    const c = checks.at(-1)!;
    console.log(`${c.status.toUpperCase().padEnd(7)} ${c.id}: ${c.note}`);
  };

  const dir = mkdtempSync(join(tmpdir(), `${AGENT}-live-`));
  const cfg: HubConfig = parseConfig(livePlan({ dir, port: await freePort(), config, agentName: AGENT, storeName }));
  const store = new Store(cfg.db);
  const closers: { closeAllConnections(): void; close(): void }[] = [];
  let scheduler: Scheduler | undefined;
  const vms = new Set<string>();
  let adapter = 'unknown';
  const msb = firstLine('msb', ['--version']);
  try {
    mkdirSync(cfg.repo!.path, { recursive: true });
    const git = (args: string[]) => sh('git', ['-C', cfg.repo!.path, '-c', 'user.name=live', '-c', 'user.email=live@agentbox', ...args]);
    git(['init', '-q']);
    git(['symbolic-ref', 'HEAD', 'refs/heads/main']); // git 2.25 has no init -b
    writeFileSync(join(cfg.repo!.path, 'README.md'), `disposable repo for the live ${AGENT} check\n`);
    git(['add', 'README.md']);
    git(['commit', '-qm', 'seed']);

    // This hub started with a fresh database: the records of the keys it runs come from the project's hub.db, by name.
    provision(store, cfg, source);
    await check('setup', 'operator-provisioned store reference, only this configuration, disposable repo, PR creation off', async () => {
      const a = cfg.agents[0]!;
      const missing = missingKeys(keyUsers(cfg), store.storedSecrets());
      if (missing.length) return { status: 'blocked', note: notProvisioned(missing, source, spec.optIn, loginIds(spec)) };
      if (Object.keys(a.secrets).join() !== Object.keys(config.secrets).join()) return { status: 'fail', note: 'the plan gives the agent another key than this configuration' };
      if (cfg.github.autoPrAfter) return { status: 'fail', note: 'PR creation is not disabled in the plan' };
      return { status: 'pass', note: `store "${storeName}" recorded for ${Object.keys(a.secrets).join(', ')} only${source ? ` (record copied from ${source})` : ''}; disposable repo at ${cfg.repo!.path}; no github section, PR creation off; key never read by this script` };
    });

    const tokens = new Tokens(cfg.agents.map((a) => a.name));
    const bots = new Bots();
    const repo = new Repo(cfg.repo!, store);
    scheduler = new Scheduler(cfg, store, tokens, repo);
    const fleet = new Fleet(cfg, store, tokens, scheduler);
    closers.push(await startServer({ cfg, store, tokens, scheduler, fleet, repo, bots }));
    closers.push(await startBotServer({ cfg, store, bots }));

    // Without the store reference nothing can run: no VM is made, and the remaining checks are blocked.
    let vmUp = false;
    const provisioned = checks.at(-1)!.status === 'pass';
    if (provisioned) {
      const booted = ensureVm(cfg.agents[0]!, cfg, store, scheduler.abort.signal)
        .then(() => { vmUp = true; vms.add(AGENT); })
        .catch((e: Error & { stderr?: string }) => { throw new Error(e.stderr?.trim() || e.message); });
      const timed = wait(Math.max(end - Date.now() - 30_000, 5_000)).then(() => Promise.reject(new Error('budget spent waiting for the VM')));
      await check('vm', `real msb runner boots the ${AGENT} image`, async () => {
        await Promise.race([booted, timed]);
        return { status: 'pass', note: `VM ${AGENT} created with image ${cfg.vm.image}` };
      });
    } else await check('vm', `real msb runner boots the ${AGENT} image`, async () => ({ status: 'blocked', note: 'needs the setup check' }));
    if (vmUp) scheduler.start();

    // Adapter version: read while the VM is up, before any agent process runs in it.
    if (vmUp) adapter = firstLine('msb', ['exec', '--no-stdin', '-q', AGENT, '--', ...config.versionCommand]);

    // 1. ACP init, session, hub MCP: list_agents, a unique message to human, a small finished task, mirror commit.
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

    // 2. Resume a waiting task after the idle stop (the VM goes down and comes back: a model request after a VM
    //    restart, without interactive login); record reopen support or fallback; a second task starts fresh.
    await check('idle-resume', 'waiting task resumes after the idle stop and the VM restart; second task starts fresh', async () => {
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
      return { status: 'pass', note: `${reopen}; VM idle-stop observed: ${stopped}, model request after the VM restart without interactive login; second task on a fresh session (${s3})` };
    });
  } finally {
    await scheduler?.stop().catch(() => {});
    for (const s of closers) { s.closeAllConnections(); s.close(); }
    for (const name of vms) await removeVm(name).catch(() => {});
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
  return {
    run: checks,
    report: {
      id: config.id, label: config.label,
      runner: 'msb', image: cfg.vm.image, adapter: `${config.versionCommand[0]} ${adapter}`, msb,
      store: `${storeName} (reference only; the value never left the msb store)`, variable: Object.keys(config.secrets).join(', '),
      pr_creation: 'disabled (no github section in the live plan)',
    },
  };
}

/** What the entry file prints when not opted in. */
export function skipped(spec: LiveSpec) {
  return `Live check skipped. It spends real model turns in a real VM; opt in explicitly:
  ${spec.optIn}=1 node test/${spec.entryFile}
Needs: the msb CLI, a built image (npm run cli -- build) and a stored key (npm run cli -- login ${spec.configs.map((c) => c.id).join(' | ')}).
Variables: ${spec.configs.map((c) => `${spec.optIn}_STORE_${c.id.toUpperCase()} (default "${c.store}")`).join(', ')}, ${spec.optIn}_PROVISION_FROM (hub.db the key records are copied from, default the db of hub.config.json), ${spec.optIn}_REPORT (results file, default ${spec.resultsFile}), ${spec.optIn}_BUDGET_MS (default 30 min).`;
}

/** The entry point of a `test/<name>-live.ts` file: skip unless opted in, run, write the report, exit with the verdict. */
export async function liveMain(spec: LiveSpec): Promise<number> {
  if (process.env[spec.optIn] !== '1') {
    console.log(skipped(spec));
    return 2;
  }
  const { report, reportPath } = await runLive(spec);
  writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  const last = report.summary;
  console.log(`\n${last.fail === 0 && last.blocked === 0 ? 'PASS' : 'NOT PASS'}: ${last.pass} passed, ${last.fail} failed, ${last.blocked} blocked; report at ${reportPath}`);
  return last.fail === 0 && last.blocked === 0 ? 0 : 1;
}
