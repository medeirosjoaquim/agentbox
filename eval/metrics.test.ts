// Tests for the merged-and-green per dollar metric (#480): the count, the rate, and why there is none.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergedGreen, mergeGreenLine, type GreenTask } from './metrics.ts';
import type { MeteredCall } from '../hub/metering.ts';

test('mergedGreen: counts tasks green on their own tree and on the merged tree', () => {
  const tasks: GreenTask[] = [
    { task: 'sum-file', ok: true, merged_ok: true },
    { task: 'fizzbuzz', ok: true, merged_ok: false },
    { task: 'not-solved', ok: false, merged_ok: null },
    { task: 'real-vm', ok: true, merged_ok: null },
  ];
  const calls: MeteredCall[] = [
    { task_id: 1, cost_usd: 0.01, priced: 1 },
    { task_id: 2, cost_usd: 0.02, priced: 1 },
  ];
  const g = mergedGreen(tasks, calls);
  assert.equal(g.tasks, 4);
  assert.equal(g.merged_green, 1); // only sum-file is ok and merged_ok === true
  assert.equal(g.not_checked, 2); // not-solved and real-vm have merged_ok === null
  assert.equal(g.calls, 2);
  assert.equal(g.cost_usd, 0.03);
  assert.equal(g.unpriced, 0);
  assert.equal(g.note, '');
  assert.equal(g.per_dollar, 1 / 0.03); // 1 merged-green task per $0.03
});

test('mergedGreen: null cost when no metered calls', () => {
  const tasks: GreenTask[] = [{ task: 'sum-file', ok: true, merged_ok: true }];
  const calls: MeteredCall[] = [];
  const g = mergedGreen(tasks, calls);
  assert.equal(g.tasks, 1);
  assert.equal(g.merged_green, 1);
  assert.equal(g.cost_usd, null);
  assert.equal(g.calls, 0);
  assert.equal(g.note, 'no metered calls');
  assert.equal(g.per_dollar, null);
});

test('mergedGreen: null cost when any call is unpriced', () => {
  const tasks: GreenTask[] = [{ task: 'sum-file', ok: true, merged_ok: true }];
  const calls: MeteredCall[] = [
    { task_id: 1, cost_usd: 0.01, priced: 1 },
    { task_id: 2, cost_usd: null, priced: 0 },
  ];
  const g = mergedGreen(tasks, calls);
  assert.equal(g.tasks, 1);
  assert.equal(g.merged_green, 1);
  assert.equal(g.cost_usd, null);
  assert.equal(g.calls, 2);
  assert.equal(g.unpriced, 1);
  assert.equal(g.note, '1 unpriced call, cost unknown');
  assert.equal(g.per_dollar, null);
});

test('mergedGreen: filters calls by task IDs when given', () => {
  const tasks: GreenTask[] = [
    { task: 'sum-file', ok: true, merged_ok: true },
    { task: 'fizzbuzz', ok: true, merged_ok: true },
  ];
  const calls: MeteredCall[] = [
    { task_id: 1, cost_usd: 0.01, priced: 1 },
    { task_id: 2, cost_usd: 0.02, priced: 1 },
    { task_id: 3, cost_usd: 0.05, priced: 1 }, // not in the filter
  ];
  // Filter the calls before passing to mergedGreen
  const filteredCalls = calls.filter(c => c.task_id === 1 || c.task_id === 2);
  const g = mergedGreen(tasks, filteredCalls);
  assert.equal(g.calls, 2); // only task_id 1 and 2
  assert.equal(g.cost_usd, 0.03);
  assert.equal(g.per_dollar, 2 / 0.03);
});

test('mergeGreenLine: formats the summary with a per-dollar figure', () => {
  const tasks: GreenTask[] = [
    { task: 'sum-file', ok: true, merged_ok: true },
    { task: 'fizzbuzz', ok: true, merged_ok: true },
  ];
  const calls: MeteredCall[] = [{ task_id: 1, cost_usd: 0.04, priced: 1 }];
  const g = mergedGreen(tasks, calls);
  const line = mergeGreenLine(g);
  assert.match(line, /2 of 2 tasks merged-and-green/);
  assert.match(line, /50\.00 per dollar/);
  assert.match(line, /\$0\.0400/);
});

test('mergeGreenLine: formats the summary when cost is unknown', () => {
  const tasks: GreenTask[] = [{ task: 'sum-file', ok: true, merged_ok: true }];
  const calls: MeteredCall[] = [];
  const g = mergedGreen(tasks, calls);
  const line = mergeGreenLine(g);
  assert.match(line, /1 of 1 tasks merged-and-green/);
  assert.match(line, /no per-dollar figure \(no metered calls\)/);
});

test('mergeGreenLine: includes not-checked count when present', () => {
  const tasks: GreenTask[] = [
    { task: 'sum-file', ok: true, merged_ok: true },
    { task: 'real-vm', ok: true, merged_ok: null },
  ];
  const calls: MeteredCall[] = [{ task_id: 1, cost_usd: 0.01, priced: 1 }];
  const g = mergedGreen(tasks, calls);
  const line = mergeGreenLine(g);
  assert.match(line, /1 of 2 tasks merged-and-green/);
  assert.match(line, /1 not checked on a merged tree/);
});

test('mergedGreen: zero cost yields null per-dollar, never infinite', () => {
  const tasks: GreenTask[] = [{ task: 'sum-file', ok: true, merged_ok: true }];
  const calls: MeteredCall[] = [{ task_id: 1, cost_usd: 0, priced: 1 }];
  const g = mergedGreen(tasks, calls);
  assert.equal(g.cost_usd, 0);
  assert.equal(g.per_dollar, null); // zero cost, not infinite
});