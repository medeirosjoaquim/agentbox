// One merge check for every git (#549). `git merge-tree` changed shape in 2.38: `--write-tree --name-only A B` takes
// two branches, writes the result and exits 1 on a conflict. Before that it is `merge-tree <base-tree> A B`, always
// exits 0 and marks conflicts in the text it prints. vps1 has 2.25, so every check goes through here.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

export type MergeTree = { clean: boolean; conflicts: string[] };

/**
 * New git on a conflict: the tree, then the conflicted paths one per line, then an empty line, then messages
 * such as `Auto-merging a` and `CONFLICT (add/add): ...`, which are not paths.
 */
function newConflicts(stdout: string): string[] {
  const conflicts: string[] = [];
  for (const l of stdout.split('\n').slice(1).map((s) => s.trim())) { if (l === '') break; conflicts.push(l); }
  return [...new Set(conflicts)];
}

const first = (s: string | undefined) => (s ?? '').split('\n')[0]!.slice(0, 200);

/**
 * Whether `theirs` merges cleanly into `ours`, in the repository at `dir`, and which paths conflict otherwise.
 * Only 1 (new git) or a conflict marker in the text (old git) means a conflict: any other failure is thrown, never
 * read as one. Read-only: merge-tree writes objects, no refs.
 */
export async function mergeTree(dir: string, ours: string, theirs: string): Promise<MergeTree> {
  const env = { ...process.env, LC_ALL: 'C' };
  try {
    await run('git', ['--git-dir', dir, 'merge-tree', '--write-tree', '--name-only', ours, theirs], { timeout: 60_000, maxBuffer: 8 * 1024 * 1024, env });
    return { clean: true, conflicts: [] };
  } catch (e) {
    const err = e as { code?: number; stdout?: string; stderr?: string };
    if (err.code === 1) return { clean: false, conflicts: newConflicts(err.stdout ?? '') };
    // 129: this git does not know --write-tree. The old form needs the merge base named.
    if (err.code !== 129) throw new Error(`git merge-tree exited with ${err.code}: ${first(err.stderr || err.stdout) || 'no output'}`);
  }
  let base: string;
  try { base = (await run('git', ['--git-dir', dir, 'merge-base', ours, theirs], { env })).stdout.trim(); }
  catch (e) { throw new Error(`git merge-base ${ours} ${theirs} failed: ${first((e as { stderr?: string }).stderr) || 'no common ancestor'}`); }
  if (!base) throw new Error(`git merge-base ${ours} ${theirs}: no common ancestor`);
  let out: { stdout: string };
  try { out = await run('git', ['--git-dir', dir, 'merge-tree', base, ours, theirs], { timeout: 60_000, maxBuffer: 8 * 1024 * 1024, env }); }
  catch (e) { throw new Error(`git merge-tree exited with ${(e as { code?: number }).code}: ${first((e as { stderr?: string }).stderr) || 'no output'}`); }
  return oldMergeTree(out.stdout);
}

/**
 * The old output: for every path that changed on either side a header (`changed in both`, `added in both`, ...),
 * the three revisions with the path, and for a real clash the merged text as a diff whose conflict markers come
 * prefixed with `+`. Conflicts are the paths whose block carries a marker.
 */
export function oldMergeTree(text: string): MergeTree {
  const conflicts = new Set<string>();
  let path: string | null = null;
  for (const line of text.split('\n')) {
    // `  our    100644 4f8baa2961d7c9e8b8b9d0b0a6b7c8d9e0f1a2b3 README`: the side, the mode, the blob, the path.
    const rev = /^ {2}(?:base|our|their)\s+\d{6} [0-9a-f]{40,64} (.+)$/.exec(line);
    if (rev) { path = rev[1]!; continue; }
    if (/^(changed in both|added in both|added in remote|added in local|removed in (both|remote|local))$/.test(line.trim())) { path = null; continue; }
    // The merged text is a diff: a marker arrives as `+<<<<<<< .our`, on its own line.
    if (/^\+?<{7} /.test(line) && path) conflicts.add(path);
  }
  return { clean: conflicts.size === 0, conflicts: [...conflicts] };
}

/**
 * The tree `theirs` merges into `ours` with, for building on it, or null on a conflict. New git writes it; old git
 * only prints text, so there the merge is done for real on a detached HEAD in `workDir` (a scratch clone: the
 * hub's own mirror is never written to), and the result read back.
 */
export async function mergedTree(workDir: string, ours: string, theirs: string): Promise<string | null> {
  const env = { ...process.env, LC_ALL: 'C' };
  try {
    const { stdout } = await run('git', ['-C', workDir, 'merge-tree', '--write-tree', ours, theirs], { timeout: 60_000, maxBuffer: 8 * 1024 * 1024, env });
    return stdout.split('\n')[0]!.trim() || null;
  } catch (e) {
    const err = e as { code?: number; stdout?: string; stderr?: string };
    if (err.code === 1) return null;
    if (err.code !== 129) throw new Error(`git merge-tree exited with ${err.code}: ${first(err.stderr || err.stdout) || 'no output'}`);
  }
  const g = (...args: string[]) => run('git', ['-C', workDir, '-c', 'user.name=agentbox', '-c', 'user.email=agentbox@agentbox', ...args], { env, maxBuffer: 8 * 1024 * 1024 });
  await g('checkout', '-q', '--detach', ours);
  try {
    await g('merge', '--no-edit', '-q', theirs);
    return (await g('rev-parse', 'HEAD^{tree}')).stdout.trim() || null;
  } catch {
    await g('merge', '--abort').catch(() => {});
    return null;
  } finally {
    await g('checkout', '-q', '--detach', ours).catch(() => {});
  }
}
