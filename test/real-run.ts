// The first real run (#45): a real agent, in a real VM, on a real repository, ending in a reviewed pull request.
// Opt-in: it needs a key in msb's store, the agentbox image, msb and `gh` signed in to a repo you may push to.
// Without AGENTBOX_REAL_RUN=1 nothing here touches a VM, a key or the network; only the plan is checked.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseConfig, type HubConfig } from '../hub/config.ts';
import { STRATEGIES } from '../hub/login.ts';
import { redact } from './live-harness.ts';

export const REAL_RUN = {
  optIn: 'AGENTBOX_REAL_RUN',
  /** A harness kind with a key strategy in `login.ts`: the default login of that kind is used. */
  harnesses: ['claude', 'codex', 'kimi', 'pi'] as const,
  env: {
    repo: 'AGENTBOX_REAL_RUN_REPO',
    harness: 'AGENTBOX_REAL_RUN_HARNESS',
    login: 'AGENTBOX_REAL_RUN_LOGIN',
    spec: 'AGENTBOX_REAL_RUN_SPEC',
    minutes: 'AGENTBOX_REAL_RUN_MINUTES',
  },
} as const;

export type RealPlan = { cfg: HubConfig; dir: string; work: string; spec: string; timeoutMs: number };

export const DEFAULT_SPEC = 'Append exactly one line to the end of README.md: "Ran under agentbox." Commit it on your current branch with a short message, then finish as done with the commit hash. Change nothing else.';

/** The login of a harness kind, by default the first strategy of that kind; an explicit login must be of that kind. */
export function loginFor(harness: string, login?: string) {
  const found = login ? STRATEGIES.find((s) => s.id === login) : STRATEGIES.find((s) => s.kind === harness);
  if (!found || found.kind !== harness) throw new Error(`No login "${login ?? harness}" for harness "${harness}". Known: ${STRATEGIES.map((s) => s.id).join(', ')}.`);
  return found;
}

/**
 * A throwaway hub for one goal: the repository is cloned into a temp folder, so the user's own checkout is only read;
 * two agents of the chosen harness, a coder and a reviewer, and a PR after the review. Tight budgets: one attempt,
 * bounded turns, VMs that go down when idle.
 */
export function realPlan(input: { repo: string; harness: string; login?: string; spec: string; minutes: number; dir: string; port?: number }): RealPlan {
  if (!REAL_RUN.harnesses.includes(input.harness as typeof REAL_RUN.harnesses[number])) throw new Error(`Harness "${input.harness}" is not one of ${REAL_RUN.harnesses.join(', ')}.`);
  const login = loginFor(input.harness, input.login);
  const work = join(input.dir, 'repo');
  execFileSync('git', ['clone', '-q', input.repo, work]); // never the user's checkout: only this copy is written to
  // Pull requests go to where the given repository comes from, not to the local path the clone was made of.
  let githubRepo = input.repo; // a URL, or a repository without an origin
  try { githubRepo = execFileSync('git', ['-C', input.repo, 'config', '--get', 'remote.origin.url'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { /* keep what was given */ }
  const harness = (role: string) => ({
    kind: login.kind, role, runner: 'msb', secrets: { [login.variable]: { store: login.store, hosts: login.hosts } },
    ...(login.model ? { model: login.model } : {}), ...(login.env ? { env: login.env } : {}),
  });
  const cfg = parseConfig({
    port: input.port ?? 0, db: join(input.dir, 'hub.db'), tickMs: 500, maxAttempts: 1, maxTurnsPerHour: 20,
    turnTimeoutMs: 10 * 60_000, idleStopMs: 60_000, replyTimeoutMs: 5 * 60_000, shutdownTimeoutMs: 60_000,
    repo: { path: work, mirror: join(input.dir, 'mirror.git') },
    github: { repo: githubRepo, autoPrAfter: 'reviewer', draft: true },
    limits: { minutes: Math.ceil(input.minutes) },
    agents: [{ ...harness('coder'), name: 'coder' }, { ...harness('reviewer'), name: 'reviewer' }],
  });
  return { cfg, dir: input.dir, work, spec: input.spec, timeoutMs: input.minutes * 60_000 };
}

/** What the run needs, said when it is skipped. */
export function skipped(): string {
  return `Skipped: the real run is opt-in. Set ${REAL_RUN.optIn}=1 and provide:\n`
    + `  ${REAL_RUN.env.repo}          a repository to clone (the clone is what agents write to)\n`
    + `  ${REAL_RUN.env.harness}       one of ${REAL_RUN.harnesses.join(', ')} (default claude)\n`
    + `  ${REAL_RUN.env.login}         a login from \`npm run cli -- login\` of that kind (default: the kind's own)\n`
    + `  ${REAL_RUN.env.spec}          what the coder should do (default: one line appended to README.md)\n`
    + `  ${REAL_RUN.env.minutes}       how long to wait (default 30)\n`
    + `It also needs msb with the agentbox image, the key stored in msb, and \`gh\` signed in to a repo you may push to.\n`
    + `The result goes to real-run-results.json next to the hub database.`;
}

/** The report of a run, written only when no credential-shaped string is in it. */
export function report(lines: string[]): string {
  const text = lines.map(redact).join('\n');
  if (text !== lines.join('\n')) throw new Error('The report may carry a credential: nothing is written.');
  return text;
}

export function makeDir() { return mkdtempSync(join(tmpdir(), 'real-run-')); }
export function writeReport(dir: string, lines: string[]) { writeFileSync(join(dir, 'real-run-results.json'), report(lines) + '\n'); }
