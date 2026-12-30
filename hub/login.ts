import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import type { Readable } from 'node:stream';
import type { SecretUse } from './secrets.ts';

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
  kind: 'claude' | 'codex' | 'kimi' | 'pi';
  /** Pi's name for this provider. If Pi on this machine is signed in to it, its key is copied instead of pasted. */
  piProvider?: string;
  /** For Pi: the model its agents start with, as "provider/model". */
  model?: string;
  /** Variables the agent needs besides the key, printed with the harness to paste. */
  env?: { [name: string]: string };
  /** Secret name to use when your config has none for this variable, unless another variable has taken it. */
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
    variable: 'KIMI_MODEL_API_KEY', hosts: ['api.moonshot.ai'],
    env: { KIMI_MODEL_NAME: 'kimi-k3' } }, // without a model name, kimi ignores the key
  { id: 'zai', label: 'Z.ai coding plan (Pi)', kind: 'pi', store: 'zai', piProvider: 'zai', model: 'zai/glm-5.4',
    variable: 'ZAI_API_KEY', hosts: ['api.z.ai'] },
  { id: 'minimax', label: 'MiniMax (Pi)', kind: 'pi', store: 'minimax', piProvider: 'minimax', model: 'minimax/MiniMax-M4',
    variable: 'MINIMAX_API_KEY', hosts: ['api.minimax.io'] },
];

/**
 * The sign-ins for kinds that cannot run without a key, so the hub checks for one before it makes a VM.
 * Pi is left out: it reads the key of whichever provider it is set to, and a local provider needs none.
 */
export const REQUIRED_KEYS = STRATEGIES.filter((s) => s.kind !== 'pi');

const run = (cmd: string, args: string[]) => new Promise<void>((resolve, reject) => {
  spawn(cmd, args, { stdio: 'inherit' })
    .on('error', () => reject(new Error(`\`${cmd}\` was not found on this machine.`)))
    .on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} ${args.join(' ')} failed`))));
});

const piSignedIn = (provider: string) => new Promise<boolean>((resolve) => {
  spawn('pi', ['auth', 'check', '--provider', provider, '--no-refresh'], { stdio: 'ignore' })
    .on('error', () => resolve(false))
    .on('close', (code) => resolve(code === 0));
});

async function copyFromPi(provider: string, name: string, store: StoreSecret, record: Record) {
  const pi = spawn('pi', ['auth', 'print-api-key', '--provider', provider], { stdio: ['ignore', 'pipe', 'inherit'] });
  // 'exit', not 'close': msb reads this pipe, so it never closes on our side.
  const done = new Promise<number | null>((resolve) => pi.on('error', () => resolve(null)).on('exit', resolve));
  await store(name, pi.stdout);
  pi.stdout.destroy();
  const ok = await done === 0;
  // msb has already written whatever pi gave, so after a failure neither that value nor the old record can stay.
  await record(name, ok);
  if (!ok) throw new Error(`pi could not give its ${provider} key, so "${name}" was removed; run the login again`);
}

type StoreSecret = (name: string, input?: Readable) => Promise<void>;
/** Told after msb wrote `name`: `ok` is false when what it wrote cannot be trusted. */
type Record = (name: string, ok: boolean) => void | Promise<void>;

/** `name`, or `name-2`, `name-3`… if it is taken. */
export function freeName(name: string, taken: string[]) {
  let free = name;
  for (let n = 2; taken.includes(free); n++) free = `${name}-${n}`;
  return free;
}

/**
 * The secret names a provider fills, for both `login` and its status: those your config uses for its variable,
 * or its default. `uses` must be everything in the config: a default name that holds another variable's key is
 * not used, so signing in never overwrites that key.
 */
export function secretNames(s: LoginStrategy, uses: SecretUse[]) {
  const names = [...new Set(uses.filter((u) => u.variable === s.variable).map((u) => u.secret))];
  return names.length ? names : [freeName(s.store, uses.map((u) => u.secret))];
}

/**
 * What we can say about each provider without reading any key. "stored" means this hub's `login` or `secret set`
 * stored it: msb cannot list its store, so "not recorded" says nothing about keys stored some other way.
 */
export function providerStates(uses: SecretUse[], stored: Set<string>) {
  return Promise.all(STRATEGIES.map(async (s) => {
    const names = secretNames(s, uses);
    const have = names.filter((n) => stored.has(n));
    const pi = !!s.piProvider && await piSignedIn(s.piProvider);
    const state = have.length === names.length ? 'stored'
      : have.length ? `partly stored (not ${names.filter((n) => !stored.has(n)).join(', ')})`
        : pi ? 'not recorded, Pi has it' : 'not recorded';
    return { strategy: s, state, names, pi };
  }));
}

export const RECORD_NOTE = '"stored" means stored by this hub\'s login or secret set. msb cannot list its keys, so one stored ' +
  'another way shows as not recorded, and one removed with msb itself still shows as stored.';

/** Runs the strategy and stores the result under each of `names`. */
// --- ChatGPT sign-in plan check (#11) ---
/** What a ChatGPT sign-in is: the plan and account type its access token claims, or null when the token says nothing. */
export type ChatGPTPlan = { plan: string | null; account: string | null };

/** The plans a ChatGPT sign-in may run Codex on. Plus, Pro and Free are refused up front: only an API key, or one of these. */
export const CHATGPT_PLANS_ALLOWED = ['team', 'enterprise', 'edu'];

/**
 * Reads the plan from a ChatGPT access token, offline. Only the plan and account type come out: the token itself never
 * does, and nothing here logs or stores it. A token that is not a JWT, or has no OpenAI auth claim, gives nulls.
 */
export function chatgptPlan(token: string): ChatGPTPlan {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8'));
    const auth = payload['https://api.openai.com/auth'] ?? {};
    const text = (v: unknown) => (typeof v === 'string' && /^[a-z_-]{1,32}$/i.test(v) ? v.toLowerCase() : null);
    return { plan: text(auth.chatgpt_plan_type), account: text(auth.chatgpt_account_type) };
  } catch { return { plan: null, account: null }; }
}

/** Why this ChatGPT sign-in cannot be used for Codex, in one line without the token; null when it can, or when the plan is unknown. */
export function chatgptPlanRefusal(plan: ChatGPTPlan): string | null {
  if (plan.plan === null || CHATGPT_PLANS_ALLOWED.includes(plan.plan)) return null;
  const name = plan.plan[0]!.toUpperCase() + plan.plan.slice(1);
  return `Your ChatGPT sign-in is on the ${name} plan${plan.account ? ` (${plan.account})` : ''}. Codex in agentbox cannot use it: `
    + 'ChatGPT Plus, Pro and Free have no Codex access tokens. Use an OpenAI API key (npm run cli -- login apikey), '
    + `or a ChatGPT ${CHATGPT_PLANS_ALLOWED.slice(0, 2).join(' or ')} sign-in.`;
}

/** The plan check for one ChatGPT access token: the refusal, or null. Never throws, never keeps the token. */
export function checkChatGPTToken(token: string): string | null {
  return chatgptPlanRefusal(chatgptPlan(token));
}

export async function login(s: LoginStrategy, names: string[], store: StoreSecret, record: Record) {
  const fromPi = s.piProvider && await piSignedIn(s.piProvider) ? s.piProvider : null;
  if (s.command) await run(s.command[0], s.command.slice(1));
  for (const name of names) {
    if (fromPi) {
      console.log(`Copying the ${fromPi} key from Pi into "${name}".`);
      await copyFromPi(fromPi, name, store, record);
    } else {
      console.log(`\nPaste the ${s.command ? 'token printed above' : 'key'} to store it as "${name}".`);
      await store(name);
      await record(name, true);
    }
  }
}

/** A checklist, so you sign in to everything in one run and don't remember ids. Uses gum when it is installed. */
export async function pickStrategies(uses: SecretUse[], stored: Set<string>): Promise<LoginStrategy[]> {
  const labels = (await providerStates(uses, stored)).map(({ strategy, state, pi }) =>
    `${strategy.label} [${state}]${pi ? ': will be copied from Pi, nothing to paste' : ''}`);
  console.log(RECORD_NOTE);
  const picked = await new Promise<string[] | null>((resolve) => {
    let out = '';
    const gum = spawn('gum', ['choose', '--no-limit', '--header', 'Sign in with (space selects, enter confirms)', ...labels],
      { stdio: ['inherit', 'pipe', 'inherit'] });
    gum.stdout.on('data', (d) => { out += d; });
    gum.on('error', () => resolve(null)).on('close', () => resolve(out.trim().split('\n')));
  });
  if (picked) return STRATEGIES.filter((_, i) => picked.includes(labels[i]!));
  const ask = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await ask.question(`${labels.map((l, i) => `  ${i + 1}. ${l}`).join('\n')}\nSign in with (numbers, spaces between): `);
  ask.close();
  return answer.split(/\s+/).flatMap((n) => STRATEGIES[Number(n) - 1] ?? []);
}
