import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { AgentConfig, HubConfig } from './config.ts';
import { secretConf } from './secrets.ts';
import type { Store } from './store.ts';

const run = promisify(execFile);

/** `acp`: starts the agent as an ACP server on stdio. `setup`: runs once in a new VM. */
const KINDS: Record<string, { acp: string[]; setup?: string }> = {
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

export const hubUrl = (a: AgentConfig, port: number) =>
  `http://${a.runner === 'msb' ? 'host.microsandbox.internal' : '127.0.0.1'}:${port}/mcp`;

/**
 * Prefix that runs a command where the agent lives. `--stream` matters: without it msb holds back output until
 * the command exits, so ACP and git, which wait for replies on an open pipe, hang.
 */
export const execPrefix = (a: AgentConfig): string[] => (a.runner === 'msb' ? ['msb', 'exec', '--stream', '-q', a.name, '--'] : []);

/** Run a shell script in the agent's work directory. */
export async function inAgent(a: AgentConfig, script: string) {
  const [cmd, ...args] = [...execPrefix(a), 'sh', '-ec', `cd "$1"\n${script}`, 'sh', a.cwd];
  return (await run(cmd!, args, { timeout: 120_000 })).stdout.trim();
}

export function launchSpec(a: AgentConfig, port: number, token: string): { argv: string[]; env: Record<string, string>; stdin?: string } {
  const command = a.command ?? KINDS[a.kind]!.acp;
  if (a.runner === 'local') return { argv: command, env: { HUB_URL: hubUrl(a, port), HUB_TOKEN: token } };
  // The token goes in as the first line of stdin, because `msb exec -e` would show it in the host's process list.
  const wrapper = 'IFS= read -r HUB_TOKEN; export HUB_TOKEN; exec "$@"';
  return {
    argv: ['msb', 'exec', '--stream', '-q', '-w', a.cwd, a.name, '--', 'sh', '-c', wrapper, 'sh', ...command],
    env: {},
    stdin: `${token}\n`,
  };
}

/** Arguments for `msb create`. Nothing is reachable except DNS, the hub and the listed hosts. */
export function createArgs(a: AgentConfig, cfg: HubConfig, secretConfPath: string, creation?: string): string[] {
  const secretHosts = Object.values(a.secrets).flatMap((s) => s.hosts);
  const hosts = new Set([...cfg.vm.allow, ...a.allow, ...secretHosts]);
  const env = {
    HUB_URL: hubUrl(a, cfg.port),
    NODE_EXTRA_CA_CERTS: '/.msb/tls/ca.pem', // Node does not read the system CA store
    ...(a.model ? { AGENT_MODEL: a.model } : {}),
    ...a.env,
  };
  return [
    'create', '--name', a.name, '--label', 'app=agentbox', ...(creation ? ['--label', `${CREATION}=${creation}`] : []), '-c', String(a.cpus ?? cfg.vm.cpus), '-m', a.memory ?? cfg.vm.memory, '-w', a.cwd,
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

export async function createVm(a: AgentConfig, cfg: HubConfig, store: Store) {
  const id = randomUUID();
  const dir = await mkdtemp(join(tmpdir(), 'agentbox-'));
  try {
    const conf = join(dir, 'secrets.yaml');
    await writeFile(conf, secretConf(a));
    // Recorded first and cleared after setup, so a hub that dies in between leaves a trace.
    store.startCreation(a.name, id);
    await run('msb', createArgs(a, cfg, conf, id));
    const setup = KINDS[a.kind]?.setup;
    if (setup && !a.command) await inAgent(a, setup);
    store.endCreation(a.name, id);
  } catch (e) {
    // A failed boot can leave a stopped VM behind. The label check keeps us off VMs we did not just make.
    if ((await listVms(`${CREATION}=${id}`)).includes(a.name)) await removeVm(a.name);
    store.endCreation(a.name, id);
    throw e;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export const removeVm = (name: string) => run('msb', ['rm', '-f', '-q', name]);

/** Names of the VMs the hub made. `filters` are more `msb ls` arguments: a label, or `--running`. */
export async function listVms(...filters: string[]): Promise<string[]> {
  const args = filters.flatMap((f) => (f.startsWith('--') ? [f] : ['--label', f]));
  return (await run('msb', ['ls', '-q', '--label', 'app=agentbox', ...args])).stdout.split('\n').filter(Boolean);
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** Creates the VM if it is missing or its creation never finished. Returns whether it did. */
export async function ensureVm(a: AgentConfig, cfg: HubConfig, store: Store): Promise<boolean> {
  if (a.runner !== 'msb') return false;
  if ((await listVms()).includes(a.name)) {
    const half = store.creation(a.name);
    // Only the very VM whose creation did not finish is replaced. It never had a turn, so it holds no work.
    if (!half || !(await listVms(`${CREATION}=${half.id}`)).includes(a.name)) return false;
    if (half.pid !== process.pid && alive(half.pid)) {
      throw new Error(`VM ${a.name} is being created by process ${half.pid}. If not, run: npm run cli -- rm ${a.name}`);
    }
    await removeVm(a.name);
  }
  await createVm(a, cfg, store);
  return true;
}

export async function startVm(a: AgentConfig) {
  if (a.runner !== 'msb') return;
  type Failed = Error & { stderr?: string };
  // `msb start` may fail if the VM is already up, so only the follow-up check decides.
  const started = await run('msb', ['start', a.name]).then(() => null, (e: Failed) => e);
  await run('msb', ['exec', '--no-stdin', '-q', a.name, '--', 'true']).catch((e: Failed) => {
    const why = started?.stderr?.trim() || e.stderr?.trim() || e.message;
    throw new Error(`VM ${a.name} does not start. To replace it, losing work the hub has not collected: npm run cli -- rm ${a.name}\n${why}`);
  });
}

/**
 * Ends every process in the VM; its disk stays. This is the only sure way to end an agent's commands: killing
 * `msb exec` on the host leaves them running (msb 0.8.7), and they can start their own process groups.
 */
export async function stopVm(a: AgentConfig) {
  if (a.runner !== 'msb') return;
  // The graceful stop lets processes clean up (e.g. git lock files) and syncs the disk. It never kills by itself.
  await run('msb', ['stop', '-q', '-t', '30', a.name]).catch(() => run('msb', ['stop', '-q', '-f', a.name]));
}
