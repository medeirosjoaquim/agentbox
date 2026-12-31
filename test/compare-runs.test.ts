// Issue #46: the same goal must run solo and as a mixed team, repeatedly, with the metrics
// recorded to compare result quality, wall time and turns (TODO.SPEC.md).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runOnce, type Setup } from '../scripts/compare-runs.ts';

for (const setup of ['solo', 'team'] as Setup[]) {
  test(`compare-runs: one ${setup} run completes with quality 1 and metrics`, async () => {
    const m = await runOnce(setup, 1);
    assert.equal(m.quality, 1);
    assert.equal(m.tasks.every((t) => t.status === 'done'), true);
    assert.ok(m.wallMs > 0);
    assert.ok(m.turns >= m.tasks.length); // every task took at least one turn
  });
}
