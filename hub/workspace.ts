// Workspace safety and lifecycle hooks (#557), from the Symphony SPEC 4.2 and 9.1 to 9.5: policies and invariants only,
// not its topology. In agentbox a workspace is an agent's working directory (`cwd`, where the hub checks the task branch
// out), not one directory per task; it is reused across a task's attempts and across tasks.
//  - A workspace name comes from an identifier with only [A-Za-z0-9._-]; when that changes it, a stable hash of the
//    original (64 bits) is appended, so two identifiers that clean up the same stay apart.
//  - A workspace must lie inside the workspace root, as absolute, normalized paths; anything else is refused with the reason.
//  - Hooks run in the workspace with a timeout: after_create once when it is created, before_run before every attempt
//    (its failure fails the attempt), after_run after each attempt and before_remove before it is deleted (logged only).
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdirSync, existsSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { HookSet } from './config.ts';

export type HookName = 'after_create' | 'before_run' | 'after_run' | 'before_remove';
export type HookResult = { name: HookName; ok: boolean; timedOut: boolean; detail: string };

/** The directory name for `identifier`: its safe characters kept, every other one `_`, and a stable 64-bit suffix when that changed it. */
export function workspaceKey(identifier: string): string {
  const safe = identifier.replace(/[^A-Za-z0-9._-]/g, '_');
  if (safe === identifier) return safe;
  // 16 hex characters are 64 bits; of the original, so the same identifier always gets the same key.
  return `${safe}-${createHash('sha256').update(identifier).digest('hex').slice(0, 16)}`;
}

/**
 * Why `path` is not a workspace inside `root`: both absolute and normalized, and `path` must be `root` itself or below
 * it. A sibling whose name merely starts with the root's name is outside. Null when the path is fine.
 */
export function outsideRoot(root: string, path: string): string | null {
  if (!isAbsolute(root) || !isAbsolute(path)) return `${!isAbsolute(root) ? `root ${root}` : `path ${path}`} is not absolute`;
  const r = resolve(root), p = resolve(path);
  const rel = relative(r, p);
  if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel) && rel !== '..')) return null;
  return `${p} is not inside the workspace root ${r}`;
}

/** The workspace path for `identifier` under `root`, refused when it would not be inside it (a root that is a file, or a symlink out). */
export function workspacePath(root: string, identifier: string): { path: string } | { problem: string } {
  const path = join(resolve(root), workspaceKey(identifier));
  const lexical = outsideRoot(root, path);
  if (lexical) return { problem: lexical };
  if (existsSync(root) && existsSync(path)) {
    const outside = outsideRoot(realpathSync(root), realpathSync(path)); // a symlinked workspace that points elsewhere
    if (outside) return { problem: `workspace ${path} resolves outside the root: ${outside}` };
  }
  return { path };
}

const SUMMARY = 300;

/**
 * Runs one hook the way Symphony's SPEC 9.4 says: `sh -c <script>` with the workspace as cwd, ended at the timeout.
 * The script is the operator's own configuration, passed as one argument; nothing from a task or an agent goes into it.
 */
export function runHook(name: HookName, script: string, opts: { cwd: string; timeoutMs: number; env?: NodeJS.ProcessEnv }): Promise<HookResult> {
  return new Promise((done) => {
    execFile('sh', ['-c', script], { cwd: opts.cwd, timeout: opts.timeoutMs, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024, env: { ...process.env, ...opts.env } },
      (err, stdout, stderr) => {
        const out = `${stdout}${stderr}`.trim().slice(-SUMMARY);
        if (err && (err as Error & { killed?: boolean }).killed) return done({ name, ok: false, timedOut: true, detail: `after ${opts.timeoutMs}ms${out ? `: ${out}` : ''}` });
        done({ name, ok: !err, timedOut: false, detail: err ? `exit ${typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : (err as Error).message}${out ? `: ${out}` : ''}` : out });
      });
  });
}

/** Fatal when `r` is a failure: the hook's name and what went wrong, as the attempt's reason. */
export function hookFailure(r: HookResult): Error | null {
  return r.ok ? null : new Error(`workspace hook ${r.name} ${r.timedOut ? `timed out ${r.detail}` : `failed: ${r.detail}`}`);
}

/**
 * Makes sure the workspace directory exists and, when this call created it, runs `after_create` there. A failure of
 * that hook is fatal (the directory stays for inspection). Returns whether the directory was created now.
 */
const ensuring = new Map<string, Promise<boolean>>(); // one creation per workspace, whatever asks at the same time
export function ensureWorkspace(dir: string, hooks: HookSet, opts: { env?: NodeJS.ProcessEnv } = {}): Promise<boolean> {
  const running = ensuring.get(dir);
  if (running) return running; // a second caller of the same moment waits for the first: one directory, one after_create
  const made = ensureWorkspaceOnce(dir, hooks, opts).finally(() => ensuring.delete(dir));
  ensuring.set(dir, made);
  return made;
}
async function ensureWorkspaceOnce(dir: string, hooks: HookSet, opts: { env?: NodeJS.ProcessEnv }): Promise<boolean> {
  if (existsSync(dir)) return false;
  mkdirSync(dir, { recursive: true });
  if (hooks.after_create) {
    const r = await runHook('after_create', hooks.after_create, { cwd: dir, timeoutMs: hooks.timeout_ms, env: opts.env });
    const failed = hookFailure(r);
    if (failed) throw failed;
  }
  return true;
}

/** `before_run` before an attempt: a failure or timeout fails the attempt. */
export async function beforeRun(dir: string, hooks: HookSet, opts: { env?: NodeJS.ProcessEnv } = {}): Promise<void> {
  if (!hooks.before_run) return;
  const failed = hookFailure(await runHook('before_run', hooks.before_run, { cwd: dir, timeoutMs: hooks.timeout_ms, env: opts.env }));
  if (failed) throw failed;
}

/** `after_run` after an attempt, whatever its end: logged, never fatal. Returns what to log, or null. */
export async function afterRun(dir: string, hooks: HookSet, opts: { env?: NodeJS.ProcessEnv } = {}): Promise<string | null> {
  if (!hooks.after_run) return null;
  const r = await runHook('after_run', hooks.after_run, { cwd: dir, timeoutMs: hooks.timeout_ms, env: opts.env });
  return r.ok ? null : `${r.name} ${r.timedOut ? 'timed out' : 'failed'}: ${r.detail}`;
}

/**
 * `before_remove` before a workspace is deleted: logged, never fatal, and the deletion goes on. Returns what to log.
 * Nothing runs when the directory is already gone.
 */
export async function beforeRemove(dir: string, hooks: HookSet, opts: { env?: NodeJS.ProcessEnv } = {}): Promise<string | null> {
  if (!hooks.before_remove || !existsSync(dir)) return null;
  const r = await runHook('before_remove', hooks.before_remove, { cwd: dir, timeoutMs: hooks.timeout_ms, env: opts.env });
  return r.ok ? null : `${r.name} ${r.timedOut ? 'timed out' : 'failed'}: ${r.detail}`;
}

/**
 * Why a local agent's working directory is not a workspace under the configured root (`workspace.root`): the path is
 * refused with this reason before any turn. Agents in VMs work in `/work` inside their VM, outside this check.
 */
export function workspaceProblem(a: { name: string; cwd?: string; runner?: string }, root: string | undefined): string | null {
  if (!root || a.runner === 'msb' || !a.cwd) return null;
  const r = resolve(root), p = resolve(a.cwd);
  const outside = existsSync(r) && existsSync(p) ? outsideRoot(realpathSync(r), realpathSync(p)) : outsideRoot(r, p);
  return outside ? `Agent ${a.name} has cwd ${p}, outside the workspace root ${r}: ${outside}. Move it under the root, or change workspace.root.` : null;
}
