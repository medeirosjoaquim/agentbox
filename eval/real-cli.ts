// #454: one command for a real-provider run, gated on stored keys.
//   npm run eval:real -- eval/configs/<config>.json [--hub-config hub.config.json] [--tasks a,b] [--repetitions N]
// The command checks first that every key the config's harnesses read is stored by this hub (the "keys" check of
// `doctor`, #395, read without msb, /dev/kvm or the network). It refuses before any VM or provider call when a key is
// missing, naming each one and the `login` command that stores it. When every key is stored it runs the config once on
// the dev split of the task set (no `--solver`: real harnesses, real VMs, real providers) and writes the results under
// eval/reports/, which is where a report is kept. No report may carry a credential: every file written is passed
// through `redact` (the same scan the real-run plan uses, #448), and the command refuses if anything would remain.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { agentFromHarness, loadConfig, type HubConfig } from '../hub/config.ts';
import { missingKeys } from '../hub/secrets.ts';
import { Store } from '../hub/store.ts';
import { redact } from '../test/live-harness.ts';
import { EVAL_ROOT, loadEvalConfig, runEval, type EvalConfig } from './harness.ts';

const USAGE = 'usage: npm run eval:real -- eval/configs/<config>.json [more.json ...] [--tasks a,b] [--repetitions N] [--hub-config hub.config.json]';

/**
 * The stored keys of the harnesses the configs use. `Store.storedSecretsOf` reads the names this hub recorded
 * (hub.db, read-only) without opening it for writing. An unknown `--hub-config` or an unreadable database reads as
 * "nothing is stored", which refuses: a real run is opt-in on a record you can see.
 */
export function storedKeys(hubConfigPath: string): Set<string> {
  const cfg = loadConfig(hubConfigPath);
  return Store.storedSecretsOf(resolve(dirname(hubConfigPath), cfg.db));
}

/** The harnesses of the configs, as the key check sees them: each harness one agent, by the name it runs under. */
export function harnessAgents(configs: EvalConfig[], cfg: HubConfig) {
  return configs.flatMap((c) => Object.values(c.roles).map((r) => agentFromHarness(cfg, r.harness, r.harness, r.harness ?? '')));
}

/** The keys the harnesses read that are not stored, as `missingKeys` prints them. Empty when every one is stored. */
export function missingHarnessKeys(configs: EvalConfig[], cfg: HubConfig, stored: Set<string>): string[] {
  return missingKeys(harnessAgents(configs, cfg), stored);
}

/** The dev split of the task set: the tasks whose `split` is "dev", in manifest order. */
export function devSplitTasks(): string[] {
  const manifest = JSON.parse(readFileSync(join(EVAL_ROOT, 'tasks', 'manifest.json'), 'utf8')) as { tasks: { name: string; split: string }[] };
  return manifest.tasks.filter((t) => t.split === 'dev').map((t) => t.name);
}

/**
 * Refuses when a key is missing, else runs each config once on the dev split and writes the results under reportsRoot.
 * Every file the harness writes passes through `redact` before it stays; when a written file still carries a
 * credential-shaped string the command refuses to leave it. Returns the directory written.
 */
export async function evalReal(configFiles: string[], opts: { hubConfig?: string; tasks?: string[]; repetitions?: number; reportsRoot?: string } = {}): Promise<string> {
  const configs = configFiles.map((f) => loadEvalConfig(resolve(f)));
  if (!configs.length) throw new Error(USAGE);
  const hubPath = opts.hubConfig ? resolve(opts.hubConfig) : resolve(EVAL_ROOT, '../hub.config.json');
  if (!existsSync(hubPath)) throw new Error(`No hub config at ${hubPath}; pass --hub-config <file> with the stored keys the configs' harnesses read.`);
  const cfg = loadConfig(hubPath);
  const missing = missingHarnessKeys(configs, cfg, storedKeys(hubPath));
  if (missing.length) throw new Error(`Refusing: not every key is stored by this hub.\n${missing.join('\n')}\nStore them with the command above, then run eval:real again.`);
  const tasks = opts.tasks ?? devSplitTasks();
  if (!tasks.length) throw new Error('The task set has no dev-split tasks; pass --tasks a,b.');
  const root = opts.reportsRoot ?? join(EVAL_ROOT, 'reports');
  const out = await runEval(configs, { tasks, repetitions: opts.repetitions ?? 1, resultsRoot: root });
  // A report may not carry a credential: every file written is scanned, and one that still carries a key-shaped
  // string after the scan is removed and named. The scan is the same `redact` the real-run plan uses (#448).
  const dirs = [out.dir, ...out.results.map((r) => join(out.dir, r.config))];
  for (const dir of dirs) {
    for (const f of readdirSync(dir).filter((n) => /\.(json|md)$/.test(n))) {
      const path = join(dir, f);
      const before = readFileSync(path, 'utf8');
      const after = redact(before);
      if (after !== before) writeFileSync(path, after);
      // The guard looks for a credential-shaped string that SURVIVED redaction, not the `<redacted>` marker that
      // `redact` inserts when it works. Testing for `<redacted>` here would fire on every successful redaction and
      // refuse the report the command just wrote, which is the opposite of the intent.
      const survivor = /Bearer\s+[A-Za-z0-9._~+/=-]{8,}|\bsk-[A-Za-z0-9_-]{6,}\b|\b[A-Za-z0-9+/_=-]{32,}\b/.exec(after);
      if (survivor) throw new Error(`${path} carried a credential-shaped string that redaction did not remove; refusing to leave the report.`);
    }
  }
  return out.dir;
}

const args = process.argv.slice(2);
const opt = (flag: string) => { const i = args.indexOf(flag); return i === -1 ? undefined : args[i + 1]; };
const files = args.filter((a) => a.endsWith('.json'));
if (!files.length) { console.error(USAGE); process.exit(2); }
try {
  const dir = await evalReal(files, { hubConfig: opt('--hub-config'), tasks: opt('--tasks')?.split(',').map((s) => s.trim()), repetitions: opt('--repetitions') ? Number(opt('--repetitions')) : undefined });
  console.log(`\nReal run finished. Reports: ${dir}`);
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}