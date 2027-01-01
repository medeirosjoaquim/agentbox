// The issue-tracker contract (#554, epic #553; Symphony SPEC 11 and 15.3). The hub reads issues through an adapter and
// writes to the tracker for a worker in the VM with the host's own credential: no tracker token exists inside a VM,
// and the child's environment never carries one. agentbox keeps its board with claims and teams: an issue becomes a
// task on the board, and the claim rules apply on top of what the adapter says is dispatchable.
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import type { HubConfig } from './config.ts';
import { openPr } from './github.ts';
import type { Repo } from './repo.ts';
import type { Store, Task } from './store.ts';

/** A normalized issue (SPEC 4.1.1, 11.3): every field present, nullable fields null, lists empty when absent. */
export type Issue = {
  /** The dispatch id: opaque, stable, what a task's label names (#identifier by convention here). */
  id: string; identifier: string; title: string; state: string; labels: string[]; priority: number | null;
  created_at: number | null; updated_at: number | null; blocked_by: string[]; dispatchable: boolean;
  /** JSON-safe, non-secret provider detail a tool may see. */
  native_ref: Record<string, unknown> | null;
};

export type TrackerError = { category: 'unsupported_tracker_kind' | 'invalid_tracker_config' | 'missing_tracker_secret' | 'tracker_request' | 'tracker_status' | 'tracker_response' | 'tracker_rate_limited'; message: string; retryable?: boolean };
export const trackerError = (category: TrackerError['category'], message: string, retryable = false): Error =>
  Object.assign(new Error(`${category}: ${message}`), { category, retryable });

/** The contract every adapter fulfils (SPEC 11.1 and 11.5). */
export type Tracker = {
  readonly profile: string;
  /** fetch_issues_by_states: an empty list returns an empty result without a provider request. */
  issues(states: string[]): Promise<Issue[]>;
  /** fetch_issues_by_ids: an empty list returns an empty result without a provider request. */
  byIds(ids: string[]): Promise<Issue[]>;
  comment(id: string, body: string): Promise<string>;
  addLabel(id: string, label: string): Promise<void>;
  removeLabel(id: string, label: string): Promise<void>;
  /** Move the issue to a state the tracker knows; returns the state it is in now. */
  setState(id: string, state: string): Promise<string>;
};

/** Environment names that hold a tracker credential: never passed to an agent's process (SPEC 15.3). */
export const TRACKER_SECRET_ENV = ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'LINEAR_API_KEY'];
export const withoutTrackerSecrets = (env: Record<string, string | undefined>): Record<string, string> =>
  Object.fromEntries(Object.entries(env).filter(([k, v]) => !TRACKER_SECRET_ENV.includes(k) && v !== undefined)) as Record<string, string>;

const labels = (raw: unknown): string[] => [...new Set((Array.isArray(raw) ? raw : []).map((l) => (typeof l === 'string' ? l : String((l as { name?: string })?.name ?? '')).trim().toLowerCase()).filter(Boolean))];
const time = (s: unknown): number | null => { const n = typeof s === 'string' ? Date.parse(s) : NaN; return Number.isNaN(n) ? null : n; };

/** Adapts a provider record or drops it: id, identifier, title, state and dispatchable must be there (SPEC 11.3). */
function normalize(raw: unknown, dispatchable: (r: Record<string, unknown>) => boolean | null, identifier: (r: Record<string, unknown>) => string): Issue | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = r.id ?? r.number, title = r.title, state = r.state ?? r.status;
  if (id === undefined || id === null || !title || !state) return null;
  const can = dispatchable(r);
  if (can === null) return null;
  const native = r.native_ref ?? null;
  return {
    id: String(id), identifier: identifier(r), title: String(title), state: String(state), labels: labels(r.labels),
    priority: Number.isInteger(r.priority) ? (r.priority as number) : null, created_at: time(r.created_at), updated_at: time(r.updated_at) ?? null,
    blocked_by: Array.isArray(r.blocked_by) ? r.blocked_by.map(String) : [], dispatchable: can,
    native_ref: native && typeof native === 'object' && !Array.isArray(native) ? (native as Record<string, unknown>) : null,
  };
}

export const TrackerConfig = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('github'), repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
    /** Issue states that are work; an issue in another state is not a candidate. */
    active: z.array(z.string().min(1)).default(['open']),
    /** Every label here must be on an issue for it to be dispatchable: the tracker scope. */
    labels: z.array(z.string().min(1)).default([]),
    /** Issue label -> task role. An issue with none of them is not dispatchable. */
    roleLabels: z.record(z.string(), z.string()).default({ coder: 'coder' }),
    /** Assignees the hub may take work from; empty: unassigned issues only. */
    assignees: z.array(z.string()).default([]),
  }).strict(),
  z.object({
    type: z.literal('json'), file: z.string().min(1), active: z.array(z.string().min(1)).default(['open']),
    labels: z.array(z.string().min(1)).default([]), roleLabels: z.record(z.string(), z.string()).default({ coder: 'coder' }),
  }).strict(),
]);
export type TrackerConfig = z.output<typeof TrackerConfig>;

/** The GitHub adapter (profile): `gh api` with the user's own login on the host; GH_TOKEN never reaches a VM. */
export class GitHubTracker implements Tracker {
  readonly profile = 'github';
  private readonly cfg: Extract<TrackerConfig, { type: 'github' }>;
  constructor(cfg: Extract<TrackerConfig, { type: 'github' }>) { this.cfg = cfg; }

  private gh(args: string[]): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const p = spawn('gh', [...args], { env: { ...process.env, GH_PROMPT_DISABLED: '1' }, timeout: 30_000 });
      let out = '';
      p.stdout.on('data', (d) => { out += d; });
      p.stderr.on('error', () => {});
      p.stderr.on('data', () => {});
      p.on('error', (e) => reject(trackerError('tracker_request', e.message, true)));
      p.on('close', (code) => {
        if (code === 0) { try { resolve(JSON.parse(out)); } catch { reject(trackerError('tracker_response', 'gh did not return JSON')); } }
        else reject(trackerError(code === 1 ? 'tracker_status' : 'tracker_request', `gh ${args[0]} exited ${code}`, code !== 1));
      });
    });
  }

  /** One page after another; a malformed record is dropped and logged (SPEC 11.1). */
  private async list(endpoint: string): Promise<Issue[]> {
    const out: Issue[] = [];
    for (let page = 1; page < 100; page++) {
      const raw = await this.gh(['api', `${endpoint}&per_page=100&page=${page}`]) as unknown[];
      for (const r of raw) {
        const issue = normalize(r, (x) => this.dispatchable(x), (x) => `#${x.number}`);
        if (issue) out.push(issue); else console.log('[tracker] a malformed issue record was skipped');
      }
      if (raw.length < 100) break;
    }
    return out;
  }

  /** An issue is dispatchable when it is in scope: not a pull request, carrying the scope labels, and unassigned or assigned to a allowed name. */
  private dispatchable(r: Record<string, unknown>): boolean | null {
    if (r.pull_request && Object.keys(r.pull_request as object).length) return false;
    const names = labels(r.labels);
    if (!this.cfg.labels.every((l) => names.includes(l.toLowerCase()))) return false;
    if (!Object.keys(this.cfg.roleLabels).some((l) => names.includes(l.toLowerCase()))) return false;
    const assignees = Array.isArray(r.assignees) ? (r.assignees as { login?: string }[]).map((a) => a?.login ?? '') : [];
    return assignees.every((a: string) => this.cfg.assignees.includes(a));
  }

  async issues(states: string[]): Promise<Issue[]> {
    if (!states.length) return [];
    const q = [`repo:${this.cfg.repo}`, 'is:issue', `state:${states.join(',')}`];
    if (this.cfg.labels.length) q.push(...this.cfg.labels.map((l) => `label:"${l}"`));
    return this.list(`search/issues?q=${encodeURIComponent(q.join(' '))}&sort=created&order=asc`);
  }

  async byIds(ids: string[]): Promise<Issue[]> {
    if (!ids.length) return [];
    const out: Issue[] = [];
    for (const id of new Set(ids)) {
      // A requested record that is malformed fails the call (SPEC 11.1): omission would read as "no longer visible".
      const issue = normalize(await this.gh(['api', `repos/${this.cfg.repo}/issues/${id.replace('#', '')}`]), (x) => this.dispatchable(x), (x) => `#${x.number}`);
      if (!issue) throw trackerError('tracker_response', `issue ${id} came back malformed`);
      out.push(issue);
    }
    return out;
  }

  async comment(id: string, body: string) { await this.gh(['api', '-X', 'POST', `repos/${this.cfg.repo}/issues/${id.replace('#', '')}/comments`, '-f', `body=${body}`]); return `commented on ${id}`; }
  async addLabel(id: string, label: string) { await this.gh(['api', '-X', 'POST', `repos/${this.cfg.repo}/issues/${id.replace('#', '')}/labels`, '-f', `labels[]=${label}`]); }
  async removeLabel(id: string, label: string) { await this.gh(['api', '-X', 'DELETE', `repos/${this.cfg.repo}/issues/${id.replace('#', '')}/labels/${encodeURIComponent(label)}`]); }
  async setState(id: string, state: string) { await this.gh(['api', '-X', 'PATCH', `repos/${this.cfg.repo}/issues/${id.replace('#', '')}`, '-f', `state=${state}`]); return state; }
}

/** The plain JSON file adapter (profile): an array of issue records on the host; writes go back into the file. */
export class JsonTracker implements Tracker {
  readonly profile = 'json';
  private readonly cfg: Extract<TrackerConfig, { type: 'json' }>;
  constructor(cfg: Extract<TrackerConfig, { type: 'json' }>) { this.cfg = cfg; }

  private read(): Record<string, unknown>[] { return JSON.parse(readFileSync(this.cfg.file, 'utf8')) as Record<string, unknown>[]; }
  private write(all: Record<string, unknown>[]) { writeFileSync(this.cfg.file, JSON.stringify(all, null, 2)); }
  private convert(r: Record<string, unknown>): Issue | null {
    return normalize(r, (x) => {
      // dispatchable: in an active state, in scope by labels, carrying a role label, and not assigned to someone else.
      if (!this.cfg.active.includes(String(x.state))) return false;
      const names = labels(x.labels);
      if (!this.cfg.labels.every((l) => names.includes(l.toLowerCase()))) return false;
      if (!Object.keys(this.cfg.roleLabels).some((l) => names.includes(l.toLowerCase()))) return false;
      const assignee = x.assignee ?? (Array.isArray(x.assignees) ? (x.assignees[0] as { login?: string } | undefined)?.login : undefined);
      return !assignee || assignee === 'agentbox';
    }, (x) => String(x.identifier ?? `#${x.id}`));
  }

  async issues(states: string[]): Promise<Issue[]> {
    if (!states.length) return [];
    return this.read().map((r) => this.convert(r)).filter((i): i is Issue => !!i && states.includes(i.state));
  }
  async byIds(ids: string[]): Promise<Issue[]> {
    if (!ids.length) return [];
    const wanted = new Set(ids.map((i) => i.replace('#', '')));
    return this.read().filter((r) => wanted.has(String(r.id))).map((r) => { const i = this.convert(r); if (!i) throw trackerError('tracker_response', `issue ${r.id} is malformed`); return i; });
  }
  private edit(id: string, fn: (r: Record<string, unknown>, all: Record<string, unknown>[]) => void): Record<string, unknown>[] {
    const all = this.read();
    const r = all.find((x) => String(x.id) === id.replace('#', '') || x.identifier === id);
    if (!r) throw trackerError('tracker_status', `No issue ${id} in ${this.cfg.file}`);
    fn(r, all); this.write(all); return all;
  }
  async comment(id: string, body: string) {
    this.edit(id, (r) => { r.comments = [...(Array.isArray(r.comments) ? r.comments : []), { author: 'agentbox', body, at: new Date().toISOString() }]; });
    return `commented on ${id}`;
  }
  async addLabel(id: string, label: string) { this.edit(id, (r) => { r.labels = [...new Set([...labels(r.labels), label.toLowerCase()])]; }); }
  async removeLabel(id: string, label: string) { this.edit(id, (r) => { r.labels = labels(r.labels).filter((l) => l !== label.toLowerCase()); }); }
  async setState(id: string, state: string) { this.edit(id, (r) => { r.state = state; }); return state; }
}

export const trackerFrom = (cfg: TrackerConfig): Tracker => cfg.type === 'github' ? new GitHubTracker(cfg) : new JsonTracker(cfg);

/** The task's issue, by its label (#identifier); null for a task that came from nowhere. */
export const issueOf = (t: Task): string | null => (t.label && t.label.startsWith('#') ? t.label : null);

/**
 * The orchestrator's side (SPEC 11.1: the scheduler owns the final filter). Every dispatchable issue that is not on
 * the board yet becomes a task; one with an open blocker becomes a task only once every open blocker is a task itself,
 * as a dependency, so the claim rules keep it unclaimable until the blocker is done. Issues the adapter says are not
 * dispatchable never reach the board, so they are never claimed. Returns the tasks made.
 */
export function syncTracker(issues: Issue[], store: Store, cfg: HubConfig): number[] {
  const known = new Map(store.tasks().map((t) => [t.label ?? '', t] as const));
  const made: number[] = [];
  const batch = (issues: Issue[], pass: number): void => {
    let again = false;
    for (const issue of issues) {
      const label = `#${issue.identifier.replace(/^#/, '')}`;
      if (known.has(label) || !issue.dispatchable) continue;
      const open = issue.blocked_by.map((b) => `#${String(b).replace(/^#/, '')}`).filter((b) => b !== label);
      const blockers = open.map((b) => known.get(b)).filter((t): t is Task => !!t && t.status !== 'done' && t.status !== 'failed');
      const missing = open.filter((b) => !known.has(b));
      if (missing.length) { again = true; continue; } // a blocker that is not on the board yet: next pass, or next tick
      const roleLabel = Object.keys(roleLabelsOf(cfg)).find((l) => issue.labels.includes(l.toLowerCase()));
      const id = store.createTask({ title: issue.title, spec: specOf(issue), role: roleLabelsOf(cfg)[roleLabel!] ?? 'coder', createdBy: 'tracker', label,
        ...(issue.priority !== null ? { priority: issue.priority } : {}), ...(blockers.length ? { dependsOn: blockers.map((b) => b.id) } : {}) });
      known.set(label, store.task(id)!);
      made.push(id);
    }
    if (again && pass < 5) batch(issues, pass + 1);
  };
  batch(issues, 0);
  return made;
}

const roleLabelsOf = (cfg: HubConfig) => (cfg.tracker?.roleLabels ?? { coder: 'coder' }) as Record<string, string>;
const specOf = (issue: Issue) => `Tracker issue ${issue.identifier}: ${issue.title}\n\nState on the tracker: ${issue.state}. Labels: ${issue.labels.join(', ') || 'none'}.\nWhen the work is done, call tracker_pr for ${issue.identifier} after finish_task; tracker_comment and tracker_state write to the issue for you.`;

/** The tick's entry point: reads the tracker, then syncs. A tracker error is logged by the caller and the tick goes on (SPEC 11.4). */
export async function trackerTick(tracker: Tracker, store: Store, cfg: HubConfig): Promise<number[]> {
  return syncTracker(await tracker.issues(cfg.tracker?.active ?? ['open']), store, cfg);
}

/** The tools a worker gets: the hub writes to the tracker for it, with the host's credential, for its own issue only. */
export function trackerTools(tracker: Tracker, me: { name: string }, deps: { cfg: HubConfig; store: Store; repo?: Repo }) {
  const { cfg, store, repo } = deps;
  /** The task behind an issue: the caller's own, or one it finished. Writing to another agent's issue is refused. */
  const mine = (issue: string): Task => {
    const label = `#${issue.replace(/^#/, '')}`;
    const t = store.tasks().find((x) => x.label === label);
    if (!t) throw new Error(`No task for issue ${issue}.`);
    if (t.owner !== me.name) throw new Error(`Issue ${issue} is task ${t.id}, which belongs to ${t.owner ?? 'nobody'}.`);
    return t;
  };
  return {
    comment: async ({ issue, body }: { issue: string; body: string }) => { mine(issue); return tracker.comment(issue, body); },
    label: async ({ issue, label: name, remove }: { issue: string; label: string; remove?: boolean }) => { mine(issue); if (remove) await tracker.removeLabel(issue, name); else await tracker.addLabel(issue, name); return `${remove ? 'removed' : 'added'} ${name} on ${issue}`; },
    state: async ({ issue, state }: { issue: string; state: string }) => { mine(issue); return `issue ${issue} is now ${await tracker.setState(issue, state)}`; },
    /** Opens the pull request of the caller's finished task for this issue, as the human's `pr` does; no token is in the VM. */
    pr: async ({ issue, title, body }: { issue: string; title?: string; body?: string }) => {
      const t = mine(issue);
      if (t.status !== 'done') throw new Error(`Finish task ${t.id} before opening its pull request.`);
      if (!repo) throw new Error('"repo" is not set in the config.');
      return openPr(cfg, store, repo, t.id, { ...(title ? { title } : {}), ...(body ? { body } : {}) });
    },
  };
}

// --- Merged and closed: what the tracker says about a task's pull request (#619) ---

/** What `gh pr view` answers for one pull request: its state and, when merged, the merge time. */
export type PrState = { state: string; mergedAt: string | null };
/** Reads one pull request's state on the host. Injectable, so a test never calls gh. */
export type PrStateReader = (url: string) => Promise<PrState>;

/** The host's `gh pr view`, as `openPr` uses it: the user's own login, no token in the hub. */
const ghPrState: PrStateReader = (url) => new Promise((resolve, reject) => {
  const p = spawn('gh', ['pr', 'view', url, '--json', 'state,mergedAt'], { env: { ...process.env, GH_PROMPT_DISABLED: '1' }, timeout: 30_000 });
  let out = '';
  p.stdout.on('data', (d) => { out += d; });
  p.stderr.on('data', () => {});
  p.on('error', (e) => reject(trackerError('tracker_request', e.message, true)));
  p.on('close', (code) => {
    if (code !== 0) return reject(trackerError('tracker_status', `gh pr view exited ${code}`));
    try { resolve(JSON.parse(out) as PrState); } catch { reject(trackerError('tracker_response', 'gh did not return JSON')); }
  });
});

export type MergeSync = { merged: number[]; closed: number[]; open: number[] };

/**
 * Reads the pull request of every task that opened one (#619) and marks the task merged or closed. A pull request
 * still open leaves the task alone, and a task the tracker already decided is never flipped back. `label` narrows to
 * one issue (#N). Returns the task ids in each outcome; `prState` is injectable, so a test never calls gh.
 */
export async function syncMerges(store: Store, opts: { label?: string; prState?: PrStateReader } = {}): Promise<MergeSync> {
  const prState = opts.prState ?? ghPrState;
  const out: MergeSync = { merged: [], closed: [], open: [] };
  for (const t of store.tasks()) {
    if (opts.label && t.label !== opts.label) continue;
    const pr = store.prOf(t.id);
    if (!pr?.url) continue;
    if (t.merged_at !== null || t.closed_at !== null) continue;
    const state = await prState(pr.url);
    if (state.state === 'MERGED') { store.setTaskMerged(t.id, state.mergedAt ? Date.parse(state.mergedAt) : Date.now()); out.merged.push(t.id); }
    else if (state.state === 'CLOSED') { store.setTaskClosed(t.id); out.closed.push(t.id); }
    else out.open.push(t.id);
  }
  return out;
}
