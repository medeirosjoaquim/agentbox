// Event sources (#316): the hub polls GitHub releases and CI results itself, one poll per source per interval, and
// turns a change into an event; a rule says what an event does. No agent polls, and no agent decides what a source sees.
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import type { HubConfig } from './config.ts';
import { notify } from './notify.ts';
import type { Store } from './store.ts';

const run = promisify(execFile);

export type Monitor = { id: number; source: string; repo: string; branch: string | null; tag_pattern: string | null; interval_ms: number; last_state: string | null; last_poll: number | null };
export type Reading = { state: 'red' | 'green' | 'release'; url: string; detail: string };
export type SourceEvent = { id: number; event: string; monitor: number; url: string | null; detail: string | null };

/** Runs a command: `gh` in production, a stand-in in tests. */
export type Runner = (cmd: string, args: string[]) => Promise<string>;

const gh: Runner = async (cmd, args) => (await run(cmd, args, { timeout: 20_000, maxBuffer: 4 * 1024 * 1024 })).stdout;

/** The event a reading means: a CI state is red or green, a release is a release. */
const eventOf = (state: Reading['state']) => state === 'release' ? 'source.release' : state === 'red' ? 'source.ci-red' : 'source.ci-green';

/**
 * What each source reads. Every function returns null for "nothing to see yet" (no release, no checks yet),
 * and throws when the source cannot be read: that is logged, and nothing is emitted.
 */
export const SOURCES: Record<string, { describe: (m: Monitor) => string; read: (m: Monitor, run: Runner) => Promise<Reading | null> }> = {
  'github-release': {
    describe: (m) => `${m.repo} releases${m.tag_pattern ? ` matching ${m.tag_pattern}` : ''}`,
    read: async (m, run) => {
      const r = JSON.parse(await run('gh', ['api', `repos/${m.repo}/releases/latest`, '--jq', '{tag: .tag_name, url: .html_url, at: .published_at}'])) as { tag: string; url: string; at: string };
      if (!r.tag || (m.tag_pattern && !new RegExp(m.tag_pattern).test(r.tag))) return null;
      return { state: 'release', url: r.url, detail: `${r.tag} published ${r.at}` };
    },
  },
  'github-check': {
    describe: (m) => `${m.repo} checks on ${m.branch}`,
    read: async (m, run) => {
      if (!m.branch) throw new Error('github-check needs a branch');
      const failed = Number(await run('gh', ['api', `repos/${m.repo}/commits/${m.branch}/check-runs`, '--jq',
        '[.check_runs[] | select(.status == "completed") | .conclusion] | map(select(. != "success" and . != "skipped" and . != "neutral")) | length']));
      return { state: failed > 0 ? 'red' : 'green', url: `https://github.com/${m.repo}/actions?query=branch%3A${m.branch}`, detail: `${failed} check run(s) not passing` };
    },
  },
  // The stand-in of the tests: a file that says "red" or "green".
  'fake-ci': {
    describe: (m) => `file ${m.repo}`,
    read: async (m) => {
      const state = readFileSync(m.repo, 'utf8').trim();
      if (state !== 'red' && state !== 'green') return null;
      return { state, url: `fake-ci://${m.repo}`, detail: `file says ${state}` };
    },
  },
};

export const SOURCE_NAMES = Object.keys(SOURCES);
export const EVENTS = ['source.release', 'source.ci-red', 'source.ci-green'];
export const DEFAULT_INTERVAL_MS = 60_000;

/**
 * Polls every monitor whose interval has passed. One reading per monitor per interval; a reading that differs from
 * the last one is stored as an event and its rules run. Nothing here throws: a source that cannot be read is logged.
 */
export async function pollSources(cfg: HubConfig, store: Store, now = Date.now(), run: Runner = gh): Promise<SourceEvent[]> {
  const emitted: SourceEvent[] = [];
  for (const m of store.monitors()) {
    if (m.last_poll !== null && now - m.last_poll < m.interval_ms) continue;
    store.setMonitorPolled(m.id, now);
    const source = SOURCES[m.source];
    if (!source) { console.log(`[hub] monitor ${m.id}: unknown source "${m.source}"`); continue; }
    let reading: Reading | null;
    try { reading = await source.read(m, run); }
    catch (e) { console.log(`[hub] monitor ${m.id} (${source.describe(m)}) not read: ${(e as Error).message}`); continue; }
    if (reading === null || reading.state === m.last_state) continue;
    const event = store.addSourceEvent({ event: eventOf(reading.state), monitor: m.id, url: reading.url, detail: reading.detail });
    store.setMonitorState(m.id, reading.state);
    emitted.push(event);
    console.log(`[hub] ${event.event} from ${source.describe(m)}: ${reading.url}`);
    applyRules(cfg, store, event);
  }
  return emitted;
}

/** Fills a spec template with what the event carries. Unknown placeholders stay as written. */
export const fill = (template: string, e: SourceEvent, m: Monitor | undefined) =>
  template.replaceAll('{url}', e.url ?? '').replaceAll('{detail}', e.detail ?? '').replaceAll('{repo}', m?.repo ?? '').replaceAll('{branch}', m?.branch ?? '');

/** Runs the rules of an event, in the order they were added. */
export function applyRules(cfg: HubConfig, store: Store, e: SourceEvent) {
  const m = store.monitor(e.monitor);
  const rules = store.rules().filter((r) => r.event === e.event);
  for (const r of rules) {
    if (r.action === 'task') {
      const id = store.createTask({ title: fill(r.title ?? e.event, e, m), spec: fill(r.spec ?? e.event, e, m), role: r.role!, createdBy: 'hub' });
      notify(cfg, store, `${e.event} from ${m ? SOURCES[m.source]?.describe(m) : `monitor ${e.monitor}`} created task ${id} "${r.title ?? e.event}": ${e.url ?? ''}`, id, { alsoHuman: true });
    } else if (r.action === 'wake') {
      store.send({ from: 'hub', to: r.agent!, body: `${e.event}: ${e.url ?? ''}${e.detail ? ` (${e.detail})` : ''}`, taskId: null });
    } else if (r.action === 'unblock') {
      store.resume(r.agent!); // tasks waiting on this agent go on
      store.send({ from: 'hub', to: r.agent!, body: `${e.event}: ${e.url ?? ''}. Blocked work on you goes on.`, taskId: null });
    }
  }
}
