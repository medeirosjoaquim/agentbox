// WORKFLOW.md (#555): the workflow policy, versioned in the repository and reloaded between ticks. The file is
// Markdown with optional YAML front matter and a prompt body, after Symphony SPEC 5 and 6.2 (openai/symphony):
// only the contract is taken, not its topology. The hub keeps its board, claims and teams; this file says which
// coordination pattern new tasks get, the kit, lane concurrency, retry backoff, the stall timeout, the tracker
// scope and hooks, and holds a prompt template rendered into new task specs.
//
// Invariants, from SPEC 5.5 and 6.2: a file that cannot be read, parsed or validated is refused with a named
// error and the last good policy stays active, whole; nothing is half applied. A bad file is reported to the
// operator once per bad version. Reload happens between ticks, so a change applies without a restart.
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';

/** The named error classes of SPEC 5.5, as the `kind` of a refused file. */
export type WorkflowErrorKind = 'missing_workflow_file' | 'workflow_parse_error' | 'workflow_front_matter_not_a_map' | 'workflow_validation_error';
export type WorkflowError = { kind: WorkflowErrorKind; message: string };
export type WorkflowProblem = WorkflowError & { at: number };

const name = z.string().regex(/^[a-z][a-z0-9-]{0,30}$/);
const seconds = z.number().int().min(0).max(86_400);

/** The front matter. Unknown keys are ignored, for forward compatibility (SPEC 5.3). */
export const WorkflowFrontMatter = z.object({
  /** The coordination pattern of a task whose spec names none: enforced by the hub as if the spec said it. */
  pattern: z.enum(['solo', 'pair', 'swarm']).optional(),
  /** pair: the role that reviews. Required with pattern pair, as for a task's own block. */
  reviewer: name.optional(),
  /** The kit a live run starts with: `team`, `chat` or `review`. A named preset, not a second config. */
  kit: z.enum(['team', 'chat', 'review']).optional(),
  /** How many tasks may run a turn at once: overall, and per lane (a lane is the task's `lane`). */
  concurrency: z.object({ global: z.number().int().min(1).max(50).optional(), lanes: z.record(z.string().regex(/^\d+$/), z.number().int().min(1).max(50)).optional() }).optional(),
  /** How long a failed turn waits before its retry, and the cap of the exponential backoff. */
  retry_backoff_seconds: seconds.optional(),
  /** How long a turn may be silent before the agent is suspect and the human is told. */
  stall_minutes: z.number().min(0.1).max(24 * 60).optional(),
  /** What the tracker is allowed to touch: a path under the repository, or `repo` for all of it. Checked, not parsed further. */
  tracker_scope: z.string().min(1).max(200).optional(),
  /** Commands the policy names for before and after a task. Kept with the policy and shown by `workflow`; the hub runs none yet. */
  hooks: z.object({ before_task: z.string().max(500).optional(), after_task: z.string().max(500).optional() }).optional(),
});
export type WorkflowFrontMatter = z.infer<typeof WorkflowFrontMatter>;

export type Workflow = {
  /** The front matter as validated, with the defaults filled in: what the hub applies. */
  policy: Required<Pick<WorkflowFrontMatter, 'pattern'>> & WorkflowFrontMatter;
  /** The Markdown body, trimmed: the prompt template for new task specs. Empty is allowed. */
  template: string;
  /** mtime and size of the file it came from: what a reload compares. */
  stamp: string;
};

export const DEFAULT_POLICY: Workflow['policy'] = { pattern: 'solo', kit: undefined, concurrency: undefined, retry_backoff_seconds: undefined, stall_minutes: undefined, tracker_scope: undefined, hooks: undefined };

const fail = (kind: WorkflowErrorKind, message: string): WorkflowError => ({ kind, message });

/** A scalar as YAML would read it: null, a boolean, an integer, or a string (quotes stripped). */
const scalar = (raw: string): unknown => {
  const s = raw.trim();
  if (/^(null|~)$/.test(s)) return null;
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  if (/^".*"$/.test(s) || /^'.*'$/.test(s)) return s.slice(1, -1);
  if (s.startsWith('[') || s.startsWith('{')) throw fail('workflow_parse_error', `flow syntax is not supported, write the value on lines: ${s}`);
  return s;
};

/**
 * The front matter as a nested map, from the subset of YAML the policy needs: `key: value`, a key followed by
 * indented lines, and `#` comments. Not a general YAML parser: a value that needs more is a parse error, so a
 * file is never read as saying something else than it says.
 */
function frontMatter(text: string): Record<string, unknown> {
  const lines = text.split('\n');
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === '---');
  if (end < 0) throw fail('workflow_parse_error', 'the front matter is not closed: no second "---" line');
  const root: Record<string, unknown> = {};
  // A stack of [map, indentation]; a line belongs to the deepest map that is indented less than it.
  const stack: [Record<string, unknown>, number][] = [[root, -1]];
  for (const raw of lines.slice(1, end)) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    if (stack.length === 1 && raw.trim().startsWith('- ')) throw fail('workflow_front_matter_not_a_map', 'the front matter is a list, not a map');
    const indent = raw.length - raw.trimStart().length;
    const m = /^([\w-]+):\s*(.*)$/.exec(raw.trim());
    if (!m) throw fail('workflow_parse_error', `expected "key: value", got ${JSON.stringify(raw.trim())}`);
    while (stack.length > 1 && indent <= stack.at(-1)![1]) stack.pop();
    const [map] = stack.at(-1)!;
    const [, key, value] = m;
    if (value === '') { const child: Record<string, unknown> = {}; map[key!] = child; stack.push([child, indent]); continue; }
    map[key!] = scalar(value);
  }
  if (Array.isArray(root) || typeof root !== 'object' || root === null) throw fail('workflow_front_matter_not_a_map', 'the front matter is not a map');
  return root;
}

/** Splits the file: front matter between two `---` lines, or none. */
export function splitWorkflow(text: string): { config: Record<string, unknown>; body: string } {
  if (!text.startsWith('---')) return { config: {}, body: text.trim() };
  const end = text.indexOf('\n---');
  if (end < 0) throw fail('workflow_parse_error', 'the front matter is not closed: no second "---" line');
  const head = text.slice(0, end + 4);
  return { config: frontMatter(head), body: text.slice(head.length).replace(/^\n/, '').trim() };
}

/** Validates the parsed file into a workflow, or throws a `WorkflowError` naming what is wrong and where. */
export function parseWorkflow(text: string, stamp: string): Workflow {
  const { config, body } = splitWorkflow(text);
  const parsed = WorkflowFrontMatter.safeParse(config);
  if (!parsed.success) {
    throw fail('workflow_validation_error', parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; '));
  }
  const fm = parsed.data;
  if (fm.pattern === 'pair' && !fm.reviewer) throw fail('workflow_validation_error', 'pattern pair needs a reviewer role');
  if (fm.pattern === 'swarm' && !fm.concurrency?.lanes && !fm.concurrency?.global) throw fail('workflow_validation_error', 'pattern swarm needs concurrency: lanes or global');
  // The template is strict (SPEC 5.4): a variable that is not provided is an error now, not a silent gap later.
  for (const [, v] of body.matchAll(/\{\{\s*([\w.-]+)\s*\}\}/g)) {
    if (!['title', 'spec', 'role', 'attempt'].includes(v!)) throw fail('workflow_validation_error', `template: unknown variable {{${v}}}`);
  }
  return {
    policy: { ...DEFAULT_POLICY, ...Object.fromEntries(Object.entries(fm).filter(([, v]) => v !== undefined)) },
    template: body,
    stamp,
  };
}

/** Reads the file at `path` into a workflow; a missing file is the named error, not an empty policy. */
export function loadWorkflow(path: string): Workflow {
  let text: string;
  try { text = readFileSync(path, 'utf8'); }
  catch (e) { throw fail('missing_workflow_file', `${path}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`); }
  const s = statSync(path);
  return parseWorkflow(text, `${s.mtimeMs}:${s.size}`);
}

/** Renders the template for a new task. Only the variables the hub provides; anything else was refused at load. */
export function renderTemplate(template: string, task: { title: string; spec: string; role: string; attempt?: number }): string {
  return template.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_, v: string) => {
    if (v === 'title') return task.title;
    if (v === 'spec') return task.spec;
    if (v === 'role') return task.role;
    if (v === 'attempt') return String(task.attempt ?? 0);
    throw fail('workflow_validation_error', `template: unknown variable {{${v}}}`);
  });
}

/** The spec of a new task with the policy's prompt template rendered in; the task's own text first. */
export function withTemplate(template: string, task: { title: string; spec: string; role: string; attempt?: number }): string {
  if (!template.trim()) return task.spec;
  return `${task.spec}\n\nWorkflow (${task.title}):\n${renderTemplate(template, task)}`;
}

/** The coordination a task with no block of its own gets from the policy; null when the policy says solo with no lane rule. */
export function defaultCoordination(policy: Workflow['policy'], lane: number | null): CoordinationLike | null {
  const cap = lane !== null ? policy.concurrency?.lanes?.[String(lane)] ?? policy.concurrency?.global : undefined;
  if (policy.pattern === 'pair') return { pattern: 'pair', reviewer: policy.reviewer };
  if (policy.pattern === 'swarm') return { pattern: 'swarm', max_concurrency: cap ?? policy.concurrency?.global ?? 1, ...(lane === null ? {} : { lane }) };
  // solo, with a lane rule: the pattern stays swarm only in name, for the concurrency the hub enforces on it.
  if (cap !== undefined) return { pattern: 'swarm', max_concurrency: cap, lane: lane! };
  return null;
}
type CoordinationLike = { pattern: string; reviewer?: string; lane?: number; max_concurrency?: number };

/**
 * Watches the file between ticks: `check()` reloads it when its mtime or size changed. A bad edit keeps the last
 * good workflow and reports why, once per bad version, to the log and to the human through the store; a good edit
 * replaces the whole workflow at once. No file at the start is the default policy, said once.
 */
export class WorkflowWatcher {
  private workflow: Workflow | null = null;
  private problem: WorkflowProblem | null = null;
  private path: string;
  private tell: (message: string) => void;

  constructor(path: string, tell: (message: string) => void = () => {}) {
    this.path = path;
    this.tell = tell;
  }
  /** What applies now: the last good workflow, or the default policy with no template. */
  current(): Workflow {
    return this.workflow ?? { policy: DEFAULT_POLICY, template: '', stamp: '' };
  }
  error(): WorkflowProblem | null { return this.problem; }
  /** At start and between ticks. Returns what changed, for the caller to log. */
  check(): 'loaded' | 'unchanged' | 'kept' | 'default' {
    const before = this.workflow;
    try {
      const s = statSync(this.path);
      const stamp = `${s.mtimeMs}:${s.size}`;
      if (before?.stamp === stamp) return 'unchanged';
      const next = loadWorkflow(this.path);
      this.workflow = next;
      if (this.problem) this.tell(`WORKFLOW.md is good again: ${next.policy.pattern} applies from now on.`);
      this.problem = null;
      return 'loaded';
    } catch (e) {
      const err = e as WorkflowError & NodeJS.ErrnoException;
      const kind: WorkflowErrorKind = err.kind ?? 'missing_workflow_file';
      // A missing file at the very start is the default policy, not an incident; later it is a kept bad edit.
      if (kind === 'missing_workflow_file' && !before) { this.problem = null; return 'default'; } // never loaded: the default policy, not an incident
      const said = this.problem?.kind === kind && this.problem.message === err.message;
      this.problem = { kind, message: err.message, at: Date.now() };
      if (!said) this.tell(`WORKFLOW.md was refused (${kind}): ${err.message}. The last good policy stays active.`);
      return 'kept';
    }
  }
}

/** Where the hub looks for the file: `workflow` in the config, else WORKFLOW.md at the repository's root, else in the working directory. */
export function workflowPath(cfg: { workflow?: string; repo?: { path: string } }): string {
  return resolve(cfg.workflow ?? (cfg.repo ? `${cfg.repo.path}/WORKFLOW.md` : 'WORKFLOW.md'));
}
