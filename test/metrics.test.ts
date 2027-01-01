// Communication metrics (#371): computed from the event log alone, checked by hand on a recorded run with known timing,
// and in the expected direction on two coordination styles.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeMetrics, metricsTable, scoreRunFile, type LogLine } from '../eval/metrics.ts';

let seq = 0;
const at = (s: number) => Date.UTC(2026, 0, 1, 12, 0, 0) + s * 1000;
const ev = (kind: string, agent: string | null, summary: string, s: number, task_id: number | null = null): LogLine => ({ seq: ++seq, run: 'r', at: at(s), kind, agent, task_id, summary });
const reset = () => { seq = 0; };

test('a recorded run with known timing: every metric matches a hand computation', () => {
  reset();
  // Two tasks queued at 0 s and 10 s; one agent (claim routing, no lead). It claims task 1 at 2 s, works 2..12 s, reports
  // done at 12 s; task 2 is claimed at 13 s (3 s after it was queued), worked 13..18 s, done at 18 s. The human nudges
  // the agent at 6 s, read at the next turn at 13 s. One message to the human at 12 s (a report).
  const log: LogLine[] = [
    ev('task', null, 'task 1 "a" (coder) queued by human', 0, 1),
    ev('claim', 'coder-1', 'task 1 (coder) claimed', 2, 1),
    ev('turn', 'coder-1', 'turn started: task 1', 2, 1),
    ev('delivery', 'hub', 'to coder-1 about task 1', 6, 1), // a nudge
    ev('result', 'coder-1', 'task 1 done', 12, 1),
    ev('delivery', 'coder-1', 'to human about task 1', 12, 1), // a report
    ev('turn', 'coder-1', 'turn ended', 12, 1),
    ev('task', null, 'task 2 "b" (coder) queued by human', 10, 2),
    ev('claim', 'coder-1', 'task 2 (coder) claimed', 13, 2),
    ev('turn', 'coder-1', 'turn started: task 2', 13, 2),
    ev('result', 'coder-1', 'task 2 done', 18, 2),
    ev('turn', 'coder-1', 'turn ended', 18, 2),
  ];
  const m = computeMetrics(log);
  // Time to first claim: task 1 took 2 s, task 2 took 3 s: median 2.5 s, p90 3 s.
  assert.deepEqual(m.time_to_first_claim, { median_ms: 2500, p90_ms: 3000, n: 2 });
  // coder-1 lives from 2 s to 18 s (16 s); busy 2..12 and 13..18 (15 s); the nudge at 6 s arrives while it is busy,
  // so it is never pending input: idle 1 s of 16 s. The human is not an agent here (it sends and receives, no turns).
  const coder = m.agents.find((a) => a.name === 'coder-1')!;
  assert.equal(coder.busy_ms, 15_000);
  assert.equal(coder.pending_ms, 0);
  assert.equal(Math.round(coder.idle_fraction * 1000) / 1000, 0.063); // 1/16
  assert.equal(m.lead, null); // the only agent claims, so nobody is a lead
  assert.equal(m.lead_turns_per_completed_task, 0);
  // Messages: one nudge, one report, over two completed tasks: 1 per task in total.
  assert.deepEqual(m.messages_per_task, { assignment: 0, report: 1, verdict: 0, nudge: 1, escalation: 0, other: 0, total: 1 });
  // Stalls: task 2 was unowned from 10 s to 13 s while coder-1 was idle (12..13 s), but for one second only: under the
  // five seconds a stall needs, so none. No verdicts. No lead.
  assert.deepEqual(m.stalls, { unowned_while_idle: 0, waiting_on_verdict: 0, lead_silent_with_work_unowned: 0 });
  assert.deepEqual(m.wasted, { double_claims: 0, redone: 0 });
  assert.equal(m.rework_rate, 0);
  assert.equal(m.completed_tasks, 2);
  // The score by hand: parts are time 2500/60000 = 0.042, idle 0.0625, lead 0, messages 2/2/10 = 0.1, stalls 0, wasted 0, rework 0.
  // 100 - (15 * 0.042 + 10 * 0.0625 + 0 + 15 * 0.1 + 0 + 0 + 0) = 100 - 2.75 = 97.
  const expected = Math.round(100 - 100 * (0.15 * (2500 / 60_000) + 0.1 * 0.0625 + 0.25 * 0 + 0.15 * 0.1 + 0.2 * 0 + 0.1 * 0 + 0.05 * 0));
  assert.equal(m.communication, expected);
  assert.equal(m.communication, 97);
  assert.match(metricsTable(m), /communication score: \d+ \/ 100/);
});

test('two runs of the same tasks with different coordination score in the expected direction', () => {
  // Hub-routed push with a lead: the lead takes a turn per task to hand it out, and every task costs an assignment
  // and a report message; work waits for the lead between tasks.
  reset();
  const lead: LogLine[] = [];
  for (let i = 1; i <= 3; i++) {
    const t = (i - 1) * 20;
    lead.push(
      ev('task', null, `task ${i} "t${i}" (coder) queued by human`, t, i),
      ev('turn', 'orchestrator', `turn started: new messages`, t + 1),
      ev('delivery', 'orchestrator', `to coder-1 about task ${i}`, t + 2, i),
      ev('dispatch', 'coder-1', `task ${i} (coder)`, t + 8, i), // claimed 8 s after it was queued, once the lead's mail is read
      ev('turn', 'coder-1', `turn started: task ${i}`, t + 8, i),
      ev('turn', 'orchestrator', 'turn ended', t + 9),
      ev('result', 'coder-1', `task ${i} done`, t + 18, i),
      ev('delivery', 'coder-1', `to orchestrator about task ${i}`, t + 18, i),
      ev('turn', 'coder-1', 'turn ended', t + 18, i),
    );
  }
  // Board with self-assignment: no lead, no messages, each task claimed as soon as the agent is free.
  reset();
  const board: LogLine[] = [];
  for (let i = 1; i <= 3; i++) {
    const t = (i - 1) * 10;
    board.push(
      ev('task', null, `task ${i} "t${i}" (coder) queued by human`, t, i),
      ev('claim', 'coder-1', `task ${i} (coder) claimed`, t + 1, i),
      ev('turn', 'coder-1', `turn started: task ${i}`, t + 1, i),
      ev('result', 'coder-1', `task ${i} done`, t + 10, i),
      ev('turn', 'coder-1', 'turn ended', t + 10, i),
    );
  }
  const push = computeMetrics(lead), self = computeMetrics(board);
  assert.equal(push.lead, 'orchestrator');
  assert.equal(push.lead_turns_per_completed_task, 1);
  assert.equal(push.messages_per_task.total, 2);
  assert.equal(push.time_to_first_claim.median_ms, 8000);
  assert.equal(self.lead, null);
  assert.equal(self.messages_per_task.total, 0);
  assert.equal(self.time_to_first_claim.median_ms, 1000);
  assert.ok(self.communication > push.communication, `${self.communication} should beat ${push.communication}`);
  // Each task waits 8 s for the lead here while the coder is idle for 10 s between tasks: three stalls, two messages per task.
  assert.equal(push.stalls.unowned_while_idle, 3);
  assert.equal(self.stalls.unowned_while_idle, 0); // one-second hand-offs are under the stall threshold
  assert.ok(self.communication >= 90 && push.communication <= 75, `${self.communication} vs ${push.communication}`);
});

test('scoreRunFile reads a run\'s event log file, prints the table and writes metrics.json next to it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'metrics-'));
  try {
    const file = join(dir, 'run-1.events.json');
    reset();
    writeFileSync(file, JSON.stringify({ timeline: [], log: [ev('task', null, 'task 1 "a" (coder) queued by human', 0, 1), ev('claim', 'coder-1', 'task 1 (coder) claimed', 1, 1), ev('turn', 'coder-1', 'turn started: task 1', 1, 1), ev('result', 'coder-1', 'task 1 done', 5, 1), ev('turn', 'coder-1', 'turn ended', 5, 1)] }));
    const logged = console.log; const lines: string[] = []; console.log = (l: string) => { lines.push(l); };
    try { const m = scoreRunFile(file); assert.equal(m.completed_tasks, 1); } finally { console.log = logged; }
    assert.ok(lines[0]!.startsWith('communication score:'));
    assert.ok(existsSync(join(dir, 'run-1.metrics.json')));
    assert.equal(JSON.parse(readFileSync(join(dir, 'run-1.metrics.json'), 'utf8')).completed_tasks, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  void fileURLToPath; void computeMetrics;
});

test('report.ts turns a results directory into the tables: sorted configurations, sample spread, an empty directory skipped', async () => {
  const { reportTables } = await import('../eval/report.ts');
  const dir = mkdtempSync(join(tmpdir(), 'report-'));
  try {
    const metrics = (repetition: number, ok: boolean) => ({ config: 'zeta', repetition, success: ok ? 1 : 0, tasks: [{ task: 'sum-file', ok, status: ok ? 'done' : 'failed', ms: 1000 }],
      wall_ms: 5000 + repetition * 1000, turns: { 'coder-1': 1 }, turns_mean: 1, tokens_in: 0, tokens_out: 0, cost_usd: null, messages: 0, room_posts: 0, reassignments: 0, interventions: 0, communication: 98 });
    mkdirSync(join(dir, 'zeta'));
    for (const r of [1, 2]) {
      writeFileSync(join(dir, 'zeta', `run-${r}.metrics.json`), JSON.stringify(metrics(r, r === 1)));
      writeFileSync(join(dir, 'zeta', `run-${r}.communication.json`), JSON.stringify({ lead: null, time_to_first_claim: { median_ms: 1000, p90_ms: 1000, n: 1 }, idle_fraction: { mean: 0.1, max: 0.1 }, lead_turns_per_completed_task: 0,
        messages_per_task: { assignment: 0, report: 0, verdict: 0, nudge: 0, escalation: 0, other: 0, total: 0 }, stalls: { unowned_while_idle: 0, waiting_on_verdict: 0, lead_silent_with_work_unowned: 0 }, wasted: { double_claims: 0, redone: 0 }, rework_rate: 0, agents: [{ name: 'coder-1', turns: 1, idle_fraction: 0.1 }] }));
      writeFileSync(join(dir, 'zeta', `run-${r}.events.json`), JSON.stringify({ timeline: [], log: [{ seq: 1, run: 'r', at: 0, kind: 'delivery', agent: 'hub', task_id: null, summary: 'to human about task 1' }] }));
    }
    mkdirSync(join(dir, 'alpha-empty')); // a configuration whose run never wrote files
    const md = reportTables(dir);
    assert.match(md, /\| zeta \| 2 \| 50% \| 6\.5 ± 0\.7 \| 1\.0 \| - \| 0\.0 \| 0\.0 \| 98\.0 \|/); // sample spread: 1 s either side of the mean over n-1
    assert.ok(!md.includes('| alpha-empty |'));
    assert.match(md, /\| zeta \| coder-1 \| 1 \| 10% \|/);
    assert.match(md, /hub -- "1" --> human/);
    assert.match(md, /\| zeta \| 1\/2 \|/); // one of two repetitions passed
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
