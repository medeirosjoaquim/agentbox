import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { proxyEnv } from './llm.ts';
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { AgentConfig, HubConfig } from './config.ts';
import { oneLine, tail } from './format.ts';
import { notFound, secretConf } from './secrets.ts';
import type { Store } from './store.ts';

const run = promisify(execFile);

/** How long one `msb` call may take before it is killed, so none can hang the hub. Milliseconds. A VM's creation: `vmCreateTimeoutMs`. */
export const MSB_TIMEOUTS = { start: 2 * 60_000, exec: 60_000, stop: 45_000, forceStop: 30_000, ls: 30_000, inspect: 30_000, rm: 60_000 };

/** `signal` ends the call early: shutdown uses it on a command that does not return. */
const msb = (args: string[], timeout: number, signal?: AbortSignal) =>
  run('msb', args, { timeout, signal, killSignal: 'SIGKILL' });

/** `acp`: starts the agent as an ACP server on stdio. `setup`: runs once in a new VM. `steer`: see `canSteer`. */
const KINDS: Record<string, { acp: string[]; setup?: string; steer?: boolean }> = {
  claude: { acp: ['claude-agent-acp'] },
  // Stores the placeholder, not the key: the real value is swapped in on the host.
  codex: { acp: ['codex-acp'], setup: 'printf %s "$OPENAI_API_KEY" | codex login --with-api-key' },
  kimi: { acp: ['kimi', 'acp'] },
  // pi-acp ignores MCP servers sent over ACP, so Pi reads the hub from its own config.
  pi: { acp: ['pi-acp'], setup: `pi mcp add hub --url "$HUB_URL" --bearer-token-env-var HUB_TOKEN --exposure direct
if [ -n "$AGENT_MODEL" ]; then node -e '
  const fs = require("node:fs"), file = require("node:os").homedir() + "/.pi/agent/settings.json";
  const [defaultProvider, defaultModel] = process.env.AGENT_MODEL.split("/");
  const old = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
  fs.writeFileSync(file, JSON.stringify({ ...old, defaultProvider, defaultModel }));
'; fi` },
};

/**
 * Whether a running agent takes an `session/steer` request (ACP) into its open turn, so an urgent message arrives
 * before its next step. Set per kind here, or as `steer` on an agent or harness in the config. No built-in kind is
 * known to support it yet; agents without it get urgent messages at their next turn or inbox call, like any mail.
 */
export const canSteer = (a: { kind: string; steer?: boolean }): boolean => a.steer ?? !!KINDS[a.kind]?.steer;

export const hubUrl = (a: AgentConfig, port: number) =>
  `http://${a.runner === 'msb' ? 'host.microsandbox.internal' : '127.0.0.1'}:${port}/mcp`;

/**
 * Prefix that runs a command where the agent lives. `--stream` matters: without it msb holds back output until
 * the command exits, so ACP and git, which wait for replies on an open pipe, hang.
 */
export const execPrefix = (a: AgentConfig): string[] => (a.runner === 'msb' ? ['msb', 'exec', '--stream', '-q', a.name, '--'] : []);

/** Run a shell script in the agent's work directory. */
export async function inAgent(a: AgentConfig, script: string, signal?: AbortSignal) {
  const [cmd, ...args] = [...execPrefix(a), 'sh', '-ec', `cd "$1"\n${script}`, 'sh', a.cwd];
  return (await run(cmd!, args, { timeout: 120_000, signal })).stdout.trim();
}

export function launchSpec(a: AgentConfig, port: number, token: string, proxy: Record<string, string> = {}): { argv: string[]; env: Record<string, string>; stdin?: string } {
  const command = a.command ?? KINDS[a.kind]!.acp;
  // The hub's own variables come last, so an agent's `env` cannot replace them.
  if (a.runner === 'local') return { argv: command, env: { ...a.env, HUB_URL: hubUrl(a, port), HUB_TOKEN: token, ...proxy } };
  // The token goes in as the first line of stdin, because `msb exec -e` would show it in the host's process list.
  const wrapper = 'IFS= read -r HUB_TOKEN; export HUB_TOKEN; exec "$@"';
  return {
    argv: ['msb', 'exec', '--stream', '-q', '-w', a.cwd, a.name, '--', 'sh', '-c', wrapper, 'sh', ...command],
    env: {},
    stdin: `${token}\n`,
  };
}

/** Arguments for `msb create`. Nothing is reachable except DNS, the hub and the listed hosts. */
export function createArgs(a: AgentConfig, cfg: HubConfig, secretConfPath: string, creation?: string, proxy: Record<string, string> = {}): string[] {
  const secretHosts = Object.values(a.secrets).flatMap((s) => s.hosts);
  const hosts = new Set([...cfg.vm.allow, ...a.allow, ...secretHosts]);
  const env = {
    HUB_URL: hubUrl(a, cfg.port),
    NODE_EXTRA_CA_CERTS: '/.msb/tls/ca.pem', // Node does not read the system CA store
    ...(a.model ? { AGENT_MODEL: a.model } : {}),
    ...proxy, // the metering proxy's variables: after the agent's own env, which cannot replace them
    ...a.env,
  };
  return [
    'create', '--name', a.name, '--label', 'app=agentbox', '--label', hubLabel(cfg), ...(creation ? ['--label', `${CREATION}=${creation}`] : []), '-c', String(a.cpus ?? cfg.vm.cpus), '-m', a.memory ?? cfg.vm.memory, '-w', a.cwd,
    ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
    ...a.ports.flatMap((p) => ['-p', p]),
    ...(secretHosts.length ? ['--secret-conf', secretConfPath] : []),
    '--tls-intercept',
    '--root-disk', cfg.vm.disk,
    // Egress only: a two-way default would also block the published ports.
    '--net-default-egress', 'deny',
    '--net-rule', ['allow@dns', `allow@host:tcp:${cfg.port}`, ...[...hosts].map((h) => `allow@${h}:tcp:443`)].join(','),
    cfg.vm.image,
  ];
}

const CREATION = 'agentbox.creation';

/** Tells the VMs of this hub (by its database) from another's of the same name. */
export const hubLabel = (cfg: HubConfig) => `agentbox.hub=${createHash('sha256').update(cfg.db).digest('hex').slice(0, 16)}`;

/** Removes the temporary folders of processes that were killed before they could: `--secret-conf` files and saved images. */
export async function sweepSecretDirs() {
  for (const name of await readdir(tmpdir())) {
    const pid = /^agentbox-(\d+)-/.exec(name)?.[1];
    // Without a pid, from before it was added to the name: mkdtemp's "agentbox-" plus exactly six letters or digits,
    // and nothing in it the hub does not make (a secret conf, a saved image), or a test checkout such as
    // "agentbox-dev-<time>" in the temp dir would go with them (#258).
    if (pid ? alive(Number(pid)) : !(await oldTempFolder(name))) continue; // in use, or not the hub's
    // #439: never remove a git worktree, even if it looks unused. Reviewers and gates work in /tmp/rev-*, /tmp/gate-*,
    // /tmp/fix-* worktrees; a sweep must not delete them while they are in use.
    const dir = join(tmpdir(), name);
    if (await isGitWorktree(dir)) continue;
    // Another user's folder cannot be removed, and is not ours to report.
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** #439: checks whether a path is a git worktree (has a .git file pointing to a real repo). */
async function isGitWorktree(path: string): Promise<boolean> {
  try {
    const gitPath = join(path, '.git');
    const stats = await stat(gitPath);
    // A worktree has .git as a file (not a directory) that points to the real repo.
    return stats.isFile();
  } catch {
    return false;
  }
}
/** Whether a folder is one the hub made under its first naming, before the pid was in it. */
async function oldTempFolder(name: string) {
  if (!/^agentbox-[A-Za-z0-9]{6}$/.test(name)) return false;
  const dir = join(tmpdir(), name);
  if (!(await stat(dir)).isDirectory()) return false;
  const inside = await readdir(dir);
  return inside.every((f) => f === 'secrets.yaml' || f === 'image.tar');
}

/** A new temporary folder. Its name holds this process's pid, so `sweepSecretDirs` removes it if the process dies first. */
export const tempDir = () => mkdtemp(join(tmpdir(), `agentbox-${process.pid}-`));

export async function createVm(a: AgentConfig, cfg: HubConfig, store: Store, signal?: AbortSignal) {
  const id = randomUUID();
  await sweepSecretDirs();
  const dir = await tempDir();
  try {
    const conf = join(dir, 'secrets.yaml');
    await writeFile(conf, secretConf(a));
    // Recorded first and cleared after setup, so a hub that dies in between leaves a trace.
    const other = store.startCreation(a.name, id, alive);
    if (other) throw new Error(beingCreated(a.name, other));
    await msb(createArgs(a, cfg, conf, id, proxyEnv(a, cfg, store.proxyKey(a.name))), cfg.vmCreateTimeoutMs, signal);
    const setup = KINDS[a.kind]?.setup;
    if (setup && !a.command) await inAgent(a, setup, signal);
    store.endCreation(a.name, id);
  } catch (e) {
    // A failed boot can leave a stopped VM behind. The label check keeps us off VMs we did not just make.
    if ((await listVms(`${CREATION}=${id}`)).includes(a.name)) await removeVm(a.name);
    store.endCreation(a.name, id);
    // msb itself says the key is gone, which beats our record: every caller then finds it among the missing keys.
    const gone = notFound(e as { stderr?: string; message: string });
    if (gone) store.forgetSecret(gone);
    throw e;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export const removeVm = (name: string) => msb(['rm', '-f', '-q', name], MSB_TIMEOUTS.rm);

/** Names of the VMs the hub made. `filters` are more `msb ls` arguments: a label, or `--running`. */
export async function listVms(...filters: string[]): Promise<string[]> {
  const args = filters.flatMap((f) => (f.startsWith('--') ? [f] : ['--label', f]));
  return (await msb(['ls', '-q', '--label', 'app=agentbox', ...args], MSB_TIMEOUTS.ls)).stdout.split('\n').filter(Boolean);
}

/**
 * The running VMs this hub stops with itself: those with its label, and those named in `names` that were made before
 * hubs labelled theirs. `msb ls` selects a label only by value, so a VM without this hub's label is asked itself.
 * One whose labels cannot be read counts as another hub's, and is left alone.
 */
export async function vmsToStop(names: string[], cfg: HubConfig): Promise<string[]> {
  const labelled = await listVms('--running', hubLabel(cfg));
  const unknown = (await listVms('--running')).filter((name) => names.includes(name) && !labelled.includes(name));
  const older = await Promise.all(unknown.map(async (name) => (await predatesHubLabels(name)) ? name : null));
  return [...labelled, ...older.filter((name) => name !== null)];
}

/** Whether the VM carries no hub label at all, as one made before hubs labelled theirs. */
async function predatesHubLabels(name: string) {
  try {
    const labels = JSON.parse((await msb(['inspect', '--format', 'json', name], MSB_TIMEOUTS.inspect)).stdout).config?.labels;
    return typeof labels === 'object' && labels !== null && !Array.isArray(labels) && !('agentbox.hub' in labels);
  } catch { return false; }
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const beingCreated = (name: string, pid: number) =>
  `VM ${name} is being created by process ${pid}. If not, run: npm run cli -- rm ${name}`;

/** Creates the VM if it is missing or its creation never finished. Returns whether it did. */
export async function ensureVm(a: AgentConfig, cfg: HubConfig, store: Store, signal?: AbortSignal): Promise<boolean> {
  if (a.runner !== 'msb') return false;
  if ((await listVms()).includes(a.name)) {
    const half = store.creation(a.name);
    // Only the very VM whose creation did not finish is replaced. It never had a turn, so it holds no work.
    if (!half) return false;
    const unfinished = (await listVms(`${CREATION}=${half.id}`)).includes(a.name);
    const running = half.pid !== process.pid && alive(half.pid);
    if (!unfinished) {
      // Another VM took the name. A record whose creator is gone would keep the agent without turns for good.
      if (!running) store.endCreation(a.name, half.id);
      return false;
    }
    if (running) throw new Error(beingCreated(a.name, half.pid));
    await removeVm(a.name);
  }
  await createVm(a, cfg, store, signal);
  return true;
}

export async function startVm(a: AgentConfig, signal?: AbortSignal) {
  if (a.runner !== 'msb') return;
  type Failed = Error & { stderr?: string };
  // `msb start` may fail if the VM is already up, so only the follow-up check decides.
  const started = await msb(['start', a.name], MSB_TIMEOUTS.start, signal).then(() => null, (e: Failed) => e);
  await msb(['exec', '--no-stdin', '-q', a.name, '--', 'true'], MSB_TIMEOUTS.exec, signal).catch((e: Failed) => {
    const why = started?.stderr?.trim() || e.stderr?.trim() || e.message;
    // Logs are one line and the status keeps the first 500 characters: the command goes last, after a bounded reason.
    throw new Error(`VM ${a.name} does not start: ${tail(oneLine(why), 300)}\nTo replace it, losing work the hub has not collected: npm run cli -- rm ${a.name}`);
  });
}

/**
 * Ends every process in the VM; its disk stays. This is the only sure way to end an agent's commands: killing
 * `msb exec` on the host leaves them running (msb 0.8.7), and they can start their own process groups.
 */
export async function stopVm(a: AgentConfig) {
  if (a.runner !== 'msb') return;
  // The graceful stop lets processes clean up (e.g. git lock files) and syncs the disk. It never kills by itself.
  await msb(['stop', '-q', '-t', '30', a.name], MSB_TIMEOUTS.stop)
    .catch(() => msb(['stop', '-q', '-f', a.name], MSB_TIMEOUTS.forceStop));
}
