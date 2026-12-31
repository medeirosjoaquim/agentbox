// Live sign-in check for issue #12: the storing half of `npm run cli -- login claude` (and `login anthropic`) against
// the real msb secret store, with a real token, followed by what the hub then says about it.
//
// It does not run `claude setup-token`: that command is interactive and prints a token for a person to paste. Give the
// token the same way here, from the environment, so nothing is pasted into a test. The model call from a VM that proves
// the token works is the Claude live check (test/claude-live.ts), which this feeds: run it after this one.
//
// Explicit opt-in only, and only for the credentials that are present:
//   AGENTBOX_LOGIN_LIVE=1 AGENTBOX_CLAUDE_SETUP_TOKEN=... npm run test:login-live
//   AGENTBOX_LOGIN_LIVE=1 ANTHROPIC_API_KEY=... npm run test:login-live
// Needs the msb CLI. Not part of `npm test`. Exit code 0 means every present credential passed, 2 means skipped.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { CONFIG_PATH, loadConfig, type HubConfig } from '../hub/config.ts';
import { providerStates, secretNames, STRATEGIES, type LoginStrategy } from '../hub/login.ts';
import { keyUsers, missingKeys, secretUses, setSecret } from '../hub/secrets.ts';
import { Store } from '../hub/store.ts';
import { redact } from './live-harness.ts';

/** A credential and the login strategy it belongs to. */
export const LOGIN_LIVE = {
  optIn: 'AGENTBOX_LOGIN_LIVE',
  report: 'AGENTBOX_LOGIN_LIVE_REPORT',
  checks: [
    { id: 'claude', env: 'AGENTBOX_CLAUDE_SETUP_TOKEN', label: 'Claude Pro or Max subscription token, as `claude setup-token` prints it' },
    { id: 'anthropic', env: 'ANTHROPIC_API_KEY', label: 'Anthropic API key' },
  ] as const,
};

export type LoginLiveResult = { id: string; label: string; state: 'pass' | 'fail' | 'skipped'; steps: string[]; error?: string };
export type LoginLiveReport = { results: LoginLiveResult[]; code: 0 | 1 | 2 };

/** Stores one credential the way `login` does after the paste, then asks the hub what it knows now. */
type Setter = (name: string, input: Readable) => Promise<unknown>;

export function skippedLogin(env: NodeJS.ProcessEnv): string {
  const present = LOGIN_LIVE.checks.filter((c) => env[c.env]).map((c) => c.env);
  return `Live sign-in check skipped. ${env[LOGIN_LIVE.optIn] !== '1'
    ? `It stores a real credential in the real msb secret store; opt in explicitly: ${LOGIN_LIVE.optIn}=1 npm run test:login-live`
    : `No credential is present: set ${LOGIN_LIVE.checks.map((c) => c.env).join(' or ')} (and ${LOGIN_LIVE.optIn}=1)`}
${present.length ? `Present: ${present.join(', ')}` : 'Present: none'}.`;
}

export async function runLoginLive(env: NodeJS.ProcessEnv, cfg: HubConfig, store: Store, set: Setter = setSecret): Promise<LoginLiveReport> {
  const results: LoginLiveResult[] = [];
  // The opt-in gates this function itself, not only the entry file: it stores a real credential in the real store.
  if (env[LOGIN_LIVE.optIn] !== '1') {
    return { code: 2, results: LOGIN_LIVE.checks.map((c) => ({ id: c.id, label: c.label, state: 'skipped', steps: [`not opted in: ${LOGIN_LIVE.optIn} is not 1`] })) };
  }
  const uses = secretUses(cfg);
  for (const check of LOGIN_LIVE.checks) {
    const value = env[check.env];
    if (!value) { results.push({ id: check.id, label: check.label, state: 'skipped', steps: [`${check.env} is not set`] }); continue; }
    const strategy: LoginStrategy = STRATEGIES.find((s) => s.id === check.id)!;
    const names = secretNames(strategy, uses);
    const result: LoginLiveResult = { id: check.id, label: check.label, state: 'pass', steps: [] };
    const say = (s: string) => result.steps.push(redact(s));
    try {
      // 1. Stored under every name a harness of this kind would read: the call `login` makes after the paste.
      for (const name of names) await set(name, Readable.from([value]));
      say(`stored as ${names.map((n) => JSON.stringify(n)).join(', ')} through msb`);
      // 2. Recorded, as `login` records it, so `login status` says "stored".
      for (const name of names) store.recordSecret(name);
      const state = (await providerStates(uses, store.storedSecrets())).find((s) => s.strategy.id === check.id)!.state;
      say(`login status: ${state}`);
      if (!state.startsWith('stored')) throw new Error(`login status does not say "stored" for ${check.id}: ${state}`);
      // 3. The check before any VM work no longer names a key of this kind as missing.
      const missing = missingKeys(keyUsers(cfg), store.storedSecrets()).filter((line) => names.some((n) => line.includes(`"${n}"`)));
      if (missing.length) throw new Error(`the hub still names a key of ${check.id} as missing:\n${missing.join('\n')}`);
      say(`missing keys naming ${check.id}: none`);
    } catch (e) {
      result.state = 'fail';
      result.error = redact((e as Error).message).replaceAll(value, '<redacted>');
    }
    results.push(result);
  }
  const checked = results.filter((r) => r.state !== 'skipped');
  const code = !checked.length ? 2 : checked.every((r) => r.state === 'pass') ? 0 : 1;
  return { results, code };
}

const invokedDirectly = !!process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  const cfg = loadConfig(CONFIG_PATH);
  const store = new Store(cfg.db);
  const report = await runLoginLive(process.env, cfg, store);
  store.close();
  const file = resolve(process.env[LOGIN_LIVE.report] ?? 'login-live-results.json');
  if (report.code === 2) console.log(skippedLogin(process.env));
  else {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  }
  for (const r of report.results) console.log(`${r.state.toUpperCase().padEnd(7)} ${r.id}: ${r.steps.join('; ') || ''}${r.error ? `\n        ${r.error}` : ''}`);
  if (report.code !== 2) console.log(`\n${report.code === 0 ? 'PASS' : 'NOT PASS'}: report at ${file}. Follow with AGENTBOX_CLAUDE_LIVE=1 npm run test:claude-live for the model call from a VM.`);
  process.exit(report.code);
}
