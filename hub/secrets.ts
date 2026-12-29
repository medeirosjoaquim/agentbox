import { spawn } from 'node:child_process';
import type { Readable } from 'node:stream';
import type { AgentConfig, HubConfig } from './config.ts';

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
