// Goal runs: a plan of steps that the hub moves on from the database alone.
// Each step maps to one task, so it gets a branch (hub/task/<id>) and any ACP agent can run it.
// Every effect a step causes (its task, a message to the human) is saved in the same transaction as the step
// change that caused it, so a restart resumes a run without repeating anything that was completed.
import { z } from 'zod';
import type { HubConfig } from './config.ts';
import { notify } from './notify.ts';
import type { Run, RunStatus, Step, StepKind, StepRow, Store, Task, Topology } from './store.ts';

/** Enforced here, whatever the orchestrator's plan says. */
export const RUN_LIMITS = { open: 10, steps: 20, fixes: 3, waitSeconds: 3600, title: 200, goal: 4000, spec: 20_000 };

const num = z.number().int().min(1).max(RUN_LIMITS.steps);
const role = z.string().regex(/^[a-z][a-z0-9-]{0,20}$/).refine((r) => r !== 'orchestrator', 'the orchestrator does tasks itself');
/** One line without control or invisible characters: titles are copied into other agents' prompts. */
const oneLine = z.string().regex(/^[^\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]+$/u, 'must be one line of plain text');

export const StepInput = z.object({
  n: num,
  title: z.string().min(1).max(RUN_LIMITS.title).pipe(oneLine),
  kind: z.enum(['work', 'review', 'decision', 'timer']).default('work'),
  spec: z.string().min(1).max(RUN_LIMITS.spec).optional(),
  role: role.optional(),
  depends_on: z.array(num).max(RUN_LIMITS.steps - 1).default([]),
  /** Review only: how many fix tasks a failed review may cause before the step fails. */
  max_fixes: z.number().int().min(0).max(RUN_LIMITS.fixes).optional(),
  /** Timer only. */
  wait_seconds: z.number().int().min(1).max(RUN_LIMITS.waitSeconds).optional(),
  /** Decision only: what to ask the human. */
  question: z.string().min(1).max(2000).optional(),
});
/** What a plan's step looks like before defaults are filled in. */
export type StepDef = z.input<typeof StepInput>;

/** A step as it is stored, with `depends_on` parsed. */
export type PlanStep = Omit<Step, "depends_on" | "run_id"> & { run_id: number; depends_on: number[] };


/**
 * Checks a whole plan and returns the rows to store. `kept` are the steps of the earlier version that stay
 * because they are underway or finished; new steps may build on them.
 */
export function checkPlan(input: StepDef[], kept: Pick<Step, 'n'>[] = []): StepRow[] {
  // Parsed here as well as at the tool: the CLI and tests come in without the defaults filled in.
  const parsed: z.output<typeof StepInput>[] = input.map((s) => StepInput.parse(s));
  if (!parsed.length) throw new Error('A plan needs at least one step.');
  if (parsed.length > RUN_LIMITS.steps) throw new Error(`A plan has at most ${RUN_LIMITS.steps} steps.`);
  if (new Set(parsed.map((s) => s.n)).size !== parsed.length) throw new Error('Step numbers must be unique.');
  const known = new Set([...kept.map((s) => s.n), ...parsed.map((s) => s.n)]);
  const rows: StepRow[] = [];
  for (const s of parsed) {
    const where = `Step ${s.n}`;
    if (kept.some((k) => k.n === s.n)) throw new Error(`${where} is already underway or finished; give a new step another number.`);
    for (const d of s.depends_on) {
      if (!known.has(d)) throw new Error(`${where} depends on unknown step ${d}.`);
      if (d === s.n) throw new Error(`${where} cannot depend on itself.`);
    }
    const row: StepRow = { n: s.n, title: s.title, spec: s.spec ?? '', kind: s.kind, role: s.role ?? null, depends_on: [...new Set(s.depends_on)],
      max_fixes: 0, wait_seconds: null, question: null };
    if (s.kind === 'decision') {
      if (!s.question) throw new Error(`${where}: a decision step needs a question for the human.`);
      row.question = s.question; row.spec = s.question;
    } else if (s.kind === 'timer') {
      if (!s.wait_seconds) throw new Error(`${where}: a timer step needs wait_seconds.`);
      row.wait_seconds = s.wait_seconds; row.spec = `Wait ${s.wait_seconds} seconds.`;
    } else {
      if (!s.spec) throw new Error(`${where}: a ${s.kind} step needs a spec.`);
      if (!s.role) throw new Error(`${where}: a ${s.kind} step needs a role.`);
      row.spec = s.spec; row.role = s.role;
      if (s.kind === 'review') row.max_fixes = s.max_fixes ?? 1;
      else if (s.max_fixes !== undefined) throw new Error(`${where}: only a review step has max_fixes.`);
    }
    rows.push(row);
  }
  // A cycle could never start. Kept steps are past their dependencies, so only new ones can form one.
  const visiting = new Set<number>();
  const seen = new Set<number>();
  const visit = (n: number) => {
    if (seen.has(n)) return;
    if (visiting.has(n)) throw new Error(`Steps depend on each other in a circle, around step ${n}.`);
    visiting.add(n);
    for (const d of rows.find((r) => r.n === n)!.depends_on) if (!kept.some((k) => k.n === d)) visit(d);
    visiting.delete(n); seen.add(n);
  };
  for (const r of rows) visit(r.n);
  return rows.sort((a, b) => a.n - b.n);
}

export function startRun(store: Store, goal: string, input: StepDef[], createdBy: string, topology: Topology = 'mesh'): number {
  if (!goal.trim()) throw new Error('A run needs a goal.');
  if (goal.length > RUN_LIMITS.goal) throw new Error(`A goal is at most ${RUN_LIMITS.goal} characters.`);
  if (store.openRuns().length >= RUN_LIMITS.open) throw new Error(`${RUN_LIMITS.open} runs are already open; finish or cancel one first.`);
  return store.createRun(goal.trim(), createdBy, checkPlan(input), topology);
}

/** Replaces the steps that have not started with a new version of the plan. Steps underway or finished stay. */
export function reviseRun(store: Store, id: number, input: StepDef[]): void {
  const run = store.getRun(id);
  if (!run) throw new Error(`No run ${id}.`);
  if (run.status === 'done' || run.status === 'cancelled') throw new Error(`Run ${id} is ${run.status}.`);
  const kept = store.runSteps(id).filter((s) => s.status !== 'pending' && s.status !== 'blocked');
  const rows = checkPlan(input, kept);
  if (rows.length + kept.length > RUN_LIMITS.steps) throw new Error(`A plan has at most ${RUN_LIMITS.steps} steps.`);
  store.reviseRun(id, run.version + 1, rows);
}

const planSteps = (store: Store, runId: number): PlanStep[] => store.runSteps(runId).map(({ depends_on, ...s }) => ({ ...s, depends_on: JSON.parse(depends_on) }));
const OPEN: Step['status'][] = ['queued', 'running', 'waiting'];
const cmd = (c: string) => `npm run cli -- run ${c}`;

/** Moves every open run on. Called by the hub on each tick, and first thing after a restart. */
export function advanceRuns(cfg: HubConfig, store: Store) {
  for (const run of store.openRuns()) advance(cfg, store, run);
}

function advance(cfg: HubConfig, store: Store, run: Run) {
  const steps = planSteps(store, run.id);
  const byN = new Map(steps.map((s) => [s.n, s]));
  const set = (s: PlanStep, fields: Parameters<Store['setStep']>[2]) => { store.setStep(run.id, s.n, fields); Object.assign(s, fields); };
  const say = (body: string) => notify(cfg, store, body, null, { alsoHuman: true });
  const taskDeps = (s: PlanStep) => s.depends_on.map((n) => byN.get(n)!.task_id).filter((t): t is number => t !== null);

  /** A failed task: a review gets a fix task while it has fixes left; otherwise the step fails and what waits on it is blocked. */
  const failed = (s: PlanStep, t: Task) => {
    if (s.kind === 'review' && !s.fix_task_id && s.fixes < s.max_fixes) {
      const author = s.depends_on.map((n) => byN.get(n)!).find((d) => d.role);
      store.transaction(() => {
        // Builds on the reviewed work, not on the failed review's branch: a task waits for its dependencies to be done.
        const fix = store.createTask({ title: `Fix ${s.title}`, createdBy: run.created_by, role: author?.role ?? 'coder',
          spec: `Fix what the review of "${s.title}" found. The review runs again once you are done.\n\nReview (task ${t.id}): ${t.summary}\n\nOriginal step: ${s.spec}`,
          dependsOn: taskDeps(s) });
        set(s, { status: 'fixing', fix_task_id: fix, fixes: s.fixes + 1 });
      });
      return;
    }
    const blocked: number[] = [];
    for (let more = true; more;) {
      more = false;
      for (const d of steps) {
        if (d.status !== 'pending' || blocked.includes(d.n) || !d.depends_on.some((n) => n === s.n || blocked.includes(n))) continue;
        blocked.push(d.n); more = true;
      }
    }
    store.transaction(() => {
      for (const n of blocked) set(byN.get(n)!, { status: 'blocked' });
      set(s, { status: 'failed', output: t.summary, commit_sha: t.commit_sha, told_at: Date.now() });
      say(`Run ${run.id} is blocked: step ${s.n} "${s.title}" (task ${t.id}) failed: ${t.summary}` +
        (blocked.length ? ` Steps ${blocked.join(', ')} wait on it.` : '') + ` Retry it: ${cmd(`retry ${run.id} ${s.n}`)}; or cancel the run: ${cmd(`cancel ${run.id}`)}.`);
    });
  };

  // 1. What happened to the tasks so far.
  for (const s of steps) {
    if (s.status === 'fixing') {
      const fix = store.task(s.fix_task_id!);
      if (!fix) continue;
      if (fix.status === 'done') {
        store.transaction(() => {
          const again = store.createTask({ title: s.title, createdBy: run.created_by, role: s.role!,
            spec: `${s.spec}\n\nThe work was fixed after the last review by task ${fix.id}: ${fix.summary}. Review the result again.`,
            dependsOn: [fix.id, ...taskDeps(s)] });
          set(s, { status: 'queued', task_id: again, fix_task_id: null, attempts: s.attempts + 1 });
        });
      } else if (fix.status === 'failed') failed(s, fix);
      continue;
    }
    if (!OPEN.includes(s.status) || s.task_id === null) continue;
    const t = store.task(s.task_id);
    if (!t) continue;
    if (t.status === 'done') set(s, { status: 'done', output: t.summary, commit_sha: t.commit_sha });
    else if (t.status === 'failed') failed(s, t);
    else if ((t.status === 'ready' ? 'queued' : t.status) !== s.status) set(s, { status: t.status === 'ready' ? 'queued' : t.status });
  }

  // 2. Waits that are over: a timer, or a decision the human made.
  for (const s of steps) {
    if (s.status !== 'waiting' || s.kind === 'work' || s.kind === 'review') continue;
    if (s.kind === 'timer' && s.wake_at! <= Date.now()) set(s, { status: 'done', output: `waited ${s.wait_seconds} seconds` });
    if (s.kind === 'decision' && s.answer !== null) set(s, { status: 'done' });
  }

  // 3. Steps whose prerequisites are done start: their task, question or timer is made exactly once.
  for (const s of steps) {
    if (s.status !== 'pending') continue;
    const deps = s.depends_on.map((n) => byN.get(n)!);
    if (!deps.every((d) => d.status === 'done')) continue;
    if (s.kind === 'decision') {
      store.transaction(() => {
        say(`Run ${run.id} needs a decision on step ${s.n} "${s.title}": ${s.question}\n\nAnswer with: ${cmd(`decide ${run.id} "<your answer>"`)}`);
        set(s, { status: 'waiting', asked_at: Date.now() });
      });
    } else if (s.kind === 'timer') {
      set(s, { status: 'waiting', wake_at: Date.now() + s.wait_seconds! * 1000 });
    } else {
      store.transaction(() => {
        const task = store.createTask({ title: s.title, spec: s.spec, role: s.role!, createdBy: run.created_by, dependsOn: taskDeps(s) });
        set(s, { status: 'queued', task_id: task, attempts: s.attempts + 1 });
      });
    }
  }

  // 4. The run as a whole.
  const before = run.status;
  let status: RunStatus = 'active';
  let result: string | null = null;
  if (steps.some((s) => s.status === 'failed')) status = 'blocked';
  else if (steps.every((s) => s.status === 'done' || s.status === 'cancelled')) {
    const done = steps.filter((s) => s.status === 'done').length;
    status = 'done'; result = `${done} of ${steps.length} steps done.`;
  } else if (steps.some((s) => s.status === 'waiting' || s.status === 'fixing')) status = 'waiting';
  // Someone may have moved the run on meanwhile (a cancel or retry from the CLI): then this tick's view is out of date.
  if (!store.setRun(run.id, { status, result }, before)) return;
  if (status === 'done' && before !== 'done') say(`Run ${run.id} done: ${run.goal} (${result})`);
}

/** Queues a failed step's task again (a fix task if that is what failed) and unblocks what waited on it. */
export function retryRun(store: Store, cfg: HubConfig, id: number, n?: number) {
  const run = store.getRun(id);
  if (!run) throw new Error(`No run ${id}.`);
  if (run.status === 'done' || run.status === 'cancelled') throw new Error(`Run ${id} is ${run.status}.`);
  const steps = planSteps(store, id);
  const failed: PlanStep[] = n === undefined ? steps.filter((s) => s.status === 'failed') : [steps.find((s) => s.n === n)!];
  if (n !== undefined && !failed[0]) throw new Error(`Run ${id} has no step ${n}.`);
  const first = failed[0]!;
  if (n !== undefined && first.status === 'blocked') {
    const cause = first.depends_on.map((d) => steps.find((s) => s.n === d)!).filter((d) => d.status === 'failed' || d.status === 'blocked');
    throw new Error(`Step ${n} waits on step ${cause[0]?.n}, which is not done. Retry that one.`);
  }
  if (!failed.length || failed.some((s) => s.status !== 'failed')) throw new Error(`Nothing to retry: no step of run ${id} failed.`);
  for (const s of failed) {
    if (s.fix_task_id) { store.retry(s.fix_task_id); store.setStep(id, s.n, { status: 'fixing', told_at: null }); }
    else { store.retry(s.task_id!); store.setStep(id, s.n, { status: 'queued', told_at: null, output: null }); }
  }
  // What waited on them starts again once its prerequisites are done; a step behind another failure is blocked again.
  for (const s of steps) if (s.status === 'blocked') store.setStep(id, s.n, { status: 'pending' });
  store.setRun(id, { status: 'active' });
  notify(cfg, store, `Run ${id} "${run.goal}": step ${failed.map((s) => s.n).join(', ')} queued again by the human.`, null);
}

/** Stops a run for good: its open tasks are cancelled and its unfinished steps marked cancelled. */
export async function cancelRun(store: Store, cfg: HubConfig, id: number,
  cancelTask: (taskId: number, reason: string) => Promise<void> = async (taskId, reason) => {
    const t = store.task(taskId);
    if (t && t.status !== 'done' && t.status !== 'failed') store.finish(taskId, 'failed', `Cancelled: ${reason}`, null, 'cancelled');
  }) {
  const run = store.getRun(id);
  if (!run) throw new Error(`No run ${id}.`);
  if (run.status === 'done' || run.status === 'cancelled') throw new Error(`Run ${id} is ${run.status}.`);
  const open = store.openRunTasks(id).flatMap((s) => [s.task_id, s.fix_task_id]).filter((t): t is number => t !== null);
  // Marked first: a task that ends from now on does not count as a failed step.
  store.transaction(() => {
    const steps = store.runSteps(id);
    for (const s of steps) if (!['done', 'failed', 'cancelled'].includes(s.status)) store.setStep(id, s.n, { status: 'cancelled' });
    const done = steps.filter((s) => s.status === 'done').length;
    store.setRun(id, { status: 'cancelled', result: `Cancelled with ${done} of ${steps.length} steps done.` });
  });
  for (const t of open) await cancelTask(t, `run ${id} cancelled`);
  notify(cfg, store, `Run ${id} cancelled: ${run.goal}`, null, { alsoHuman: true });
}

/** The human's answer to the step that waits for one. */
export function decideRun(store: Store, cfg: HubConfig, id: number, answer: string) {
  const run = store.getRun(id);
  if (!run) throw new Error(`No run ${id}.`);
  const s = planSteps(store, id).find((x) => x.kind === 'decision' && x.status === 'waiting' && x.answer === null);
  if (!s) throw new Error(`Run ${id} does not wait for a decision.`);
  store.transaction(() => {
    store.setStep(id, s.n, { status: 'done', answer, output: answer });
    store.setRun(id, { status: 'active' });
  });
  notify(cfg, store, `Run ${id}, step ${s.n} "${s.title}": the human decided: ${answer}`, null);
}

export type RunView = {
  id: number; goal: string; status: RunStatus; version: number; created_by: string; created_at: number; result: string | null; topology: Topology;
  steps: { n: number; kind: StepKind; title: string; status: Step['status']; attempts: number; fixes: number; max_fixes: number; task: number | null; fix_task: number | null;
    depends_on: number[]; output: string | null; commit: string | null; wake_at: number | null; question: string | null; answer: string | null }[];
  /** Steps underway or waiting, and what each waits for. */
  current: string[];
  /** Failed steps and the steps held up by them. */
  blockers: string[];
  /** What is needed for the run to go on, for whoever reads this without the orchestrator. */
  next_action: string;
};

const clock = (ms: number) => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' });

/** Everything about a run, from the database alone: the hub and the orchestrator need not be running. */
export function runView(store: Store, run: Run): RunView {
  const steps = planSteps(store, run.id);
  const byN = new Map(steps.map((s) => [s.n, s]));
  const waitsFor = (s: PlanStep): string => {
    if (s.status === 'pending') return `starts when ${s.depends_on.map((n) => `step ${n}`).join(', ')} ${s.depends_on.length > 1 ? 'are' : 'is'} done`;
    if (s.status === 'queued') { const t = store.task(s.task_id!); return `is task ${s.task_id}, waiting for a ${t?.assignee ?? s.role}`; }
    if (s.status === 'running') return `is task ${s.task_id}, run by ${store.task(s.task_id!)?.owner ?? 'unknown'}`;
    if (s.status === 'waiting' && s.task_id !== null) return `(task ${s.task_id}) waits for ${store.task(s.task_id!)?.waiting_on ?? 'a reply'}`;
    if (s.status === 'fixing') return `waits for fix task ${s.fix_task_id}`;
    if (s.kind === 'decision') return `waits for the human's answer`;
    return `resumes at ${clock(s.wake_at!)}`;
  };
  /** Steps that are made and not finished: what the run is doing now. */
  const open = steps.filter((s) => OPEN.includes(s.status) || s.status === 'fixing');
  const upcoming = steps.filter((s) => s.status === 'pending');
  const failedSteps = steps.filter((s) => s.status === 'failed');
  const blockedSteps = steps.filter((s) => s.status === 'blocked');
  let next: string;
  if (run.status === 'blocked') {
    next = `Retry the failed step: ${cmd(`retry ${run.id} <step>`)} (without a step number for all of them), or cancel the run: ${cmd(`cancel ${run.id}`)}.`;
  } else if (run.status === 'done' || run.status === 'cancelled') {
    next = run.result ?? 'Nothing left to do.';
  } else {
    const lines = [...open, ...upcoming].map((s) => {
      if (s.kind === 'decision' && s.status === 'waiting') return `Step ${s.n} "${s.title}" waits for your answer: ${cmd(`decide ${run.id} "<your answer>"`)}`;
      return `Step ${s.n} "${s.title}" ${waitsFor(s)}.`;
    });
    next = lines.length ? lines.join('\n') : 'Nothing left to do.';
  }
  return {
    id: run.id, goal: run.goal, status: run.status, version: run.version, created_by: run.created_by, created_at: run.created_at, result: run.result, topology: run.topology,
    steps: steps.map((s) => ({ n: s.n, kind: s.kind, title: s.title, status: s.status, attempts: s.attempts, fixes: s.fixes, max_fixes: s.max_fixes,
      task: s.task_id, fix_task: s.fix_task_id, depends_on: s.depends_on, output: s.output, commit: s.commit_sha, wake_at: s.wake_at, question: s.question, answer: s.answer })),
    current: open.map((s) => `${s.n} "${s.title}": ${waitsFor(s)}`),
    blockers: [...failedSteps.map((s) => `${s.n} "${s.title}" failed (task ${s.task_id}): ${s.output ?? 'no result'}`),
      ...blockedSteps.map((s) => `${s.n} "${s.title}" waits for ${s.depends_on.map((n) => `step ${n}`).join(', ')}`)],
    next_action: next,
  };
}

/** One line per run, for `runs` in the CLI and the human's MCP client. */
export function runsSummary(store: Store) {
  return store.runs().slice(-20).map((run) => {
    const v = runView(store, run);
    return { id: v.id, goal: v.goal, status: v.status, version: v.version, current: v.current, blockers: v.blockers, next_action: v.next_action };
  });
}

/** The text the CLI prints for one run. */
export function showRun(v: RunView): string {
  const head = `Run ${v.id}: ${v.goal}\nstatus: ${v.status}, plan version ${v.version}, by ${v.created_by}` + (v.result ? `\nresult: ${v.result}` : '');
  const rows = v.steps.map((s) => {
    const what = s.status === 'done' ? `done: ${s.output ?? ''}` : s.status === 'failed' ? `failed: ${s.output ?? ''}` : s.status;
    return `${String(s.n).padStart(2)}  ${s.kind.padEnd(8)} ${s.title}  [${what}${s.task ? `, task ${s.task}` : ''}` +
      `${s.fixes ? `, fixes ${s.fixes}/${s.max_fixes}` : ''}]${s.commit ? ` ${s.commit}` : ''}${s.answer !== null ? ` answer: ${s.answer}` : ''}`;
  });
  const current = v.current.length ? v.current.map((c) => `  ${c}`).join('\n') : '  none';
  const blockers = v.blockers.length ? v.blockers.map((b) => `  ${b}`).join('\n') : '  none';
  return `${head}\n${rows.join('\n')}\nCurrent step:\n${current}\nBlockers:\n${blockers}\nNext action:\n${v.next_action.split('\n').map((l) => `  ${l}`).join('\n')}`;
}
