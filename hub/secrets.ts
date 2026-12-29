import { spawn } from 'node:child_process';
import type { AgentConfig, HubConfig } from './config.ts';

/** Our namespace in the microsandbox host secret store. */
const ref = (name: string) => `agentbox/${name}`;

/** Contents for `msb create --secret-conf`: references only, never values. (JSON is valid YAML.) */
export const secretConf = (a: AgentConfig) => JSON.stringify(Object.fromEntries(
  Object.entries(a.secrets).map(([env, s]) => [env, { value: { store: ref(s.store) }, allow: s.hosts }])), null, 2);

/** msb asks for the value itself, or reads stdin when piped, so it never passes through us or your shell history. */
function msbSecret(...args: string[]) {
  return new Promise<void>((resolve, reject) => {
    spawn('msb', ['secret', ...args], { stdio: 'inherit' })
      .on('error', reject)
      .on('close', (code) => (code === 0 ? resolve() : reject(new Error(`msb secret ${args[0]} failed`))));
  });
}
export const setSecret = (name: string) => msbSecret('set', ...(process.stdin.isTTY ? [] : ['--value-stdin']), ref(name));
export const removeSecret = (name: string) => msbSecret('remove', ref(name));

/** The variable Claude Code reads a subscription token from. */
export const SUBSCRIPTION_VAR = 'CLAUDE_CODE_OAUTH_TOKEN';

/** `claude setup-token` signs you in and prints a token. You paste it into msb's prompt, so it never passes through us. */
export async function subscriptionLogin(names: string[]) {
  await new Promise<void>((resolve, reject) => {
    spawn('claude', ['setup-token'], { stdio: 'inherit' })
      .on('error', () => reject(new Error('Claude Code is not installed on this machine: the `claude` command was not found.')))
      .on('close', (code) => (code === 0 ? resolve() : reject(new Error('claude setup-token failed'))));
  });
  for (const name of names) {
    console.log(`\nPaste the token printed above to store it as "${name}".`);
    await setSecret(name);
  }
}

/** Every stored secret the config refers to, with who uses it and where it may be sent. */
export function secretUses(cfg: HubConfig) {
  const users = [
    ...Object.entries(cfg.harnesses).map(([name, h]) => ({ name: `harness ${name}`, secrets: h.secrets })),
    ...cfg.agents,
  ];
  return users.flatMap((a) => Object.entries(a.secrets).map(([env, s]) =>
    ({ secret: s.store, agent: a.name, variable: env, hosts: s.hosts.join(', ') })));
}
