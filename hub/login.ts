import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline/promises';

/**
 * One strategy per way of signing in. To add a provider, add an entry: nothing else changes.
 * Every strategy ends the same way: you paste the value into msb's prompt, so it never passes through the hub.
 */
export type LoginStrategy = {
  id: string;
  label: string;
  /** The variable the agent reads in its VM. It also tells which secrets in your config this strategy fills. */
  variable: string;
  hosts: string[];
  kind: 'claude' | 'codex' | 'kimi';
  /** Secret name to use when your config has none for this variable. */
  store: string;
  /** Signs you in and prints a token to paste. Without it, you paste a key you already have. */
  command?: [string, ...string[]];
};

export const STRATEGIES: LoginStrategy[] = [
  { id: 'claude', label: 'Claude Pro or Max subscription', kind: 'claude', store: 'claude',
    variable: 'CLAUDE_CODE_OAUTH_TOKEN', hosts: ['api.anthropic.com'], command: ['claude', 'setup-token'] },
  { id: 'anthropic', label: 'Anthropic API key', kind: 'claude', store: 'anthropic',
    variable: 'ANTHROPIC_API_KEY', hosts: ['api.anthropic.com'] },
  { id: 'openai', label: 'OpenAI API key (Codex)', kind: 'codex', store: 'openai',
    variable: 'OPENAI_API_KEY', hosts: ['api.openai.com'] },
  { id: 'kimi', label: 'Moonshot API key (Kimi)', kind: 'kimi', store: 'kimi',
    variable: 'KIMI_MODEL_API_KEY', hosts: ['api.moonshot.ai'] },
];

const run = (cmd: string, args: string[]) => new Promise<void>((resolve, reject) => {
  spawn(cmd, args, { stdio: 'inherit' })
    .on('error', () => reject(new Error(`\`${cmd}\` was not found on this machine.`)))
    .on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} ${args.join(' ')} failed`))));
});

/** Runs the strategy and stores the result under each of `names`. */
export async function login(s: LoginStrategy, names: string[], store: (name: string) => Promise<void>) {
  if (s.command) await run(s.command[0], s.command.slice(1));
  for (const name of names) {
    console.log(`\nPaste the ${s.command ? 'token printed above' : 'key'} to store it as "${name}".`);
    await store(name);
  }
}

/** A menu, so you don't have to remember the ids. Uses gum when it is installed. */
export async function pickStrategy(): Promise<LoginStrategy | undefined> {
  const labels = STRATEGIES.map((s) => s.label);
  const picked = await new Promise<string | null>((resolve) => {
    let out = '';
    const gum = spawn('gum', ['choose', '--header', 'Sign in with', ...labels], { stdio: ['inherit', 'pipe', 'inherit'] });
    gum.stdout.on('data', (d) => { out += d; });
    gum.on('error', () => resolve(null)).on('close', () => resolve(out.trim()));
  });
  if (picked !== null) return STRATEGIES.find((s) => s.label === picked);
  const ask = createInterface({ input: process.stdin, output: process.stdout });
  const n = await ask.question(`${labels.map((l, i) => `  ${i + 1}. ${l}`).join('\n')}\nSign in with (number): `);
  ask.close();
  return STRATEGIES[Number(n) - 1];
}
