import { spawn } from 'node:child_process';
import type { Readable } from 'node:stream';
import { agentFromHarness, type AgentConfig, type HubConfig } from './config.ts';
import { REQUIRED_KEYS, STRATEGIES } from './login.ts';

/** Our namespace in the microsandbox host secret store. */
const ref = (name: string) => `agentbox/${name}`;

/** Contents for `msb create --secret-conf`: references only, never values. (JSON is valid YAML.) */
export const secretConf = (a: AgentConfig) => JSON.stringify(Object.fromEntries(
  Object.entries(a.secrets).map(([env, s]) => [env, { value: { store: ref(s.store) }, allow: s.hosts }])), null, 2);

/** msb asks for the value itself, or reads stdin when piped, so it never passes through us or your shell history. */
function msbSecret(args: string[], input?: Readable) {
  return new Promise<void>((resolve, reject) => {
    spawn('msb', ['secret', ...args], { stdio: [input ?? 'inherit', 'inherit', 'inherit'] })
      .on('error', reject)
      .on('close', (code) => (code === 0 ? resolve() : reject(new Error(`msb secret ${args[0]} failed`))));
  });
}
/** `input` is another process's output, connected straight to msb, so the value never enters ours. */
export const setSecret = (name: string, input?: Readable) =>
  msbSecret(['set', ...(input || !process.stdin.isTTY ? ['--value-stdin'] : []), ref(name)], input);
export const removeSecret = (name: string) => msbSecret(['remove', ref(name)]);

export type SecretUse = ReturnType<typeof secretUses>[number];

/** Every stored secret the config refers to, with who uses it and where it may be sent. */
export function secretUses(cfg: HubConfig) {
  const users = [
    ...Object.entries(cfg.harnesses).map(([name, h]) => ({ name: `harness ${name}`, secrets: h.secrets })),
    ...cfg.agents,
  ];
  return users.flatMap((a) => Object.entries(a.secrets).map(([env, s]) =>
    ({ secret: s.store, agent: a.name, variable: env, hosts: s.hosts.join(', ') })));
}

/** The name of the secret msb says it cannot find, when an error from it says so. */
export const notFound = (e: { stderr?: string; message: string }) =>
  /`agentbox\/([a-z0-9-]+)` was not found/.exec(e.stderr?.trim() || e.message)?.[1] ?? null;

/** Every harness and every agent listed in the config: all a key can be missing for. Agents spawned later come from a harness. */
export const keyUsers = (cfg: HubConfig): AgentConfig[] => [
  ...Object.keys(cfg.harnesses).map((h) => agentFromHarness(cfg, h, h, '')),
  ...cfg.agents.filter((a) => !a.harness),
];

/** Whether the agent's kind finds the key it reads under one of its secrets. An unrelated secret does not count. */
export const isKeyed = (a: { kind: string; secrets: Record<string, unknown> }) =>
  REQUIRED_KEYS.filter((k) => k.kind === a.kind).some((k) => k.variable in a.secrets);

/**
 * Why the VMs cannot get their keys, one line each, checked before any VM is made: a kind that cannot run without a
 * key has none, or a key the config refers to was not stored by this hub's `login` or `secret set`. Names only, no
 * value is read. msb cannot list its keys, so one it holds without a record here is reported, and has to be stored again.
 */
export function missingKeys(agents: AgentConfig[], stored: Set<string>): string[] {
  return agents.filter((a) => a.runner === 'msb').flatMap((a) => {
    const who = a.harness ? `harness ${a.harness}` : `agent ${a.name}`;
    const unstored = Object.entries(a.secrets).filter(([, s]) => !stored.has(s.store)).map(([variable, s]) => {
      const strategy = STRATEGIES.find((k) => k.kind === a.kind && k.variable === variable);
      return `${who}: key "${s.store}" for ${variable} is not stored by this hub. Run: npm run cli -- ${strategy ? `login ${strategy.id}` : `secret set ${s.store}`}`;
    });
    // A command of its own brings its own sign-in. Only a secret under a variable its kind reads as a key counts as a key:
    // an unrelated one is checked for its record, and does not stand in for the key.
    const needed = REQUIRED_KEYS.filter((k) => k.kind === a.kind);
    if (!needed.length || a.command || isKeyed(a)) return unstored;
    // What `login` prints: the key for a harness that is in the config already, or a new harness for an agent without one.
    return [`${who}: no key configured. ${a.kind} reads ${[...new Set(needed.map((k) => k.variable))].join(' or ')}. ` +
      `Run: ${needed.map((k) => `npm run cli -- login ${k.id}`).join(', or ')}, then add the "secrets" it prints to ${who}`, ...unstored];
  });
}
