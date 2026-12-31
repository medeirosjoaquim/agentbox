// The scripted solver's solutions are checked against the tasks' own check.sh (#434): a solution that does not pass
// leaves its task open in a solver run, which then waits out the budget. Every task of eval/tasks must be solved.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CAN, solutionFor } from './solver.ts';
import { EVAL_ROOT, allTasks, splitSolvable } from './harness.ts';

const tasks = allTasks();

test('every eval task has a scripted solution, and the solver names exactly those', () => {
  assert.deepEqual([...CAN].sort(), [...tasks].sort());
  for (const t of tasks) assert.ok(solutionFor(t), `${t} has no solution`);
});

test('a solver run is given only the tasks the solver can do; the others are named as skipped', () => {
  assert.deepEqual(splitSolvable(['sum-file', 'fizzbuzz'], null), { runnable: ['sum-file', 'fizzbuzz'], skipped: [] }); // a real harness: everything
  assert.deepEqual(splitSolvable(['sum-file', 'fizzbuzz'], CAN), { runnable: ['sum-file', 'fizzbuzz'], skipped: [] }); // today: nothing to skip
  assert.deepEqual(splitSolvable(['sum-file', 'not-scripted', 'fizzbuzz'], ['sum-file']), { runnable: ['sum-file'], skipped: ['not-scripted', 'fizzbuzz'] }); // a task added without a solution
  assert.deepEqual(splitSolvable(['not-scripted'], []), { runnable: [], skipped: ['not-scripted'] }); // nothing it can do: an empty run, not a hang
});

for (const name of tasks) {
  test(`solver: the scripted solution of "${name}" passes its check.sh`, () => {
    const dir = mkdtempSync(join(tmpdir(), `solve-${name}-`));
    try {
      const task = join(EVAL_ROOT, 'tasks', name);
      execFileSync('sh', [join(task, 'setup.sh')], { cwd: dir, stdio: 'pipe' });
      for (const [file, body] of Object.entries(solutionFor(name)!)) { mkdirSync(join(dir, file, '..'), { recursive: true }); writeFileSync(join(dir, file), body); }
      const check = spawnSync('sh', [join(task, 'check.sh')], { cwd: dir, encoding: 'utf8' });
      assert.equal(check.status, 0, `${name}: check.sh exited ${check.status}\n${check.stdout}${check.stderr}`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}
