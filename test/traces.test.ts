// The trace export for AutoSaddler (#372, epic #370): one case per task, one session per turn, a normalized trace per
// case; a CHANGES round keeps one case with the work turns and the review, and the verdict message linked; nothing that
// looks like a credential or a project path leaves. Last, AutoSaddler's own evidence builder accepts the export, when
// AutoSaddler is cloned read-only at /tmp/AutoSaddler (skipped otherwise).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Meter } from '../hub/metering.ts';
import { Store } from '../hub/store.ts';
import { buildTraces, commEvents, redact, systemPromptOf, toolCallsOf, toolResultsOf, turnsOf, writeTraces } from '../hub/traces.ts';

const SECRET = 'sk-abcdefghijklmnop1234';
const ROOT = process.platform === 'win32' ? 'C:\\proj' : '/proj';

/** A run with one task that went through a CHANGES round, then passed; built through the store as the hub would. */
async function changesRound(dir: string) {
  const store = new Store(join(dir, 'hub.db'));
  const meter = new Meter(store, {}, join(dir, 'raw'));
  const run = store.startHubRun();
  const t = store.createTask({ title: 'Add login', spec: `Add a login form.\n\ncoordination:\npattern: pair\nreviewer: reviewer`, role: 'coder', createdBy: 'human' });
  store.claim('coder', 'coder');
  store.event('turn', 'coder', 'turn started: task 1', t);
  const request = { system: `You are one of several agents on the same project at ${ROOT}. Use the hub tools.`, messages: [{ role: 'user', content: 'Add the login form' }] };
  const response = { choices: [{ message: { tool_calls: [{ function: { name: 'write_file', arguments: JSON.stringify({ path: `${ROOT}/src/login.ts`, content: 'form' }) } }] } }] };
  meter.record('coder', t, { model: 'm', tokens_in: 120, tokens_out: 30, latency_ms: 400, raw: { request, response } });
  meter.record('coder', t, { model: 'm', tokens_in: 200, tokens_out: 10, latency_ms: 100,
    raw: { request: { messages: [...request.messages, { role: 'tool', content: `wrote ${ROOT}/src/login.ts; my key api_key: qwertyuiop1234567 and ${SECRET}` }] }, response: { choices: [{ message: { content: 'done' } }] } } });
  store.send({ from: 'coder', to: 'lead', body: `Task 1 done, see ${ROOT}/src/login.ts. Signed with ghp_abcdefghijklmnopqrstuvwxyz0123`, taskId: t });
  store.event('delivery', 'coder', 'to lead about task 1', t);
  store.event('turn', 'coder', 'turn ended');
  store.finish(t, 'done', 'built the form', 'abc1234', 'done');
  // The review: a separate task that is the verdict for the first, and fails it with CHANGES.
  const review = store.createTask({ title: 'Review: Add login', spec: 'Review the work of task 1.', role: 'reviewer', createdBy: 'coder', coordination: { pattern: 'pair', review_of: t, work_summary: 'built the form' } });
  store.claim('reviewer', 'reviewer');
  store.event('turn', 'reviewer', 'turn started: task 2', review);
  store.event('turn', 'reviewer', 'turn ended');
  store.finish(review, 'failed', 'CHANGES: the form has no CSRF token', null, 'failed');
  store.finish(t, 'failed', 'built the form — reviewed by reviewer, may not go in: CHANGES: the form has no CSRF token', 'abc1234', 'failed');
  const verdict = store.send({ from: 'hub', to: 'coder', body: `Task ${t} "Add login" failed its review by reviewer: CHANGES: the form has no CSRF token. Fix it and queue it again.`, taskId: t });
  // The fix round: queued again, a second turn, done. Calls and messages are kept to the second, so the turns
  // are a second apart, as they are in a real run.
  await new Promise((r) => setTimeout(r, 1100));
  assert.ok(store.retry(t));
  store.claim('coder', 'coder');
  store.event('turn', 'coder', 'turn started: task 1', t);
  store.event('turn', 'coder', 'turn ended');
  store.finish(t, 'done', 'fixed: CSRF token added', 'def5678', 'done');
  store.endHubRun();
  return { store, run, task: t, review, verdict, events: store.eventsUpTo(run, Number.MAX_SAFE_INTEGER) };
}

test('a task with a CHANGES round is one case: its work turns, the review, and the verdict message linked', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'traces-'));
  const { run, task, review, verdict, events } = await changesRound(dir);
  const { cases, sessions, traces, manifest } = buildTraces(new Store(join(dir, 'hub.db')), run, [ROOT]);
  assert.deepEqual(manifest.cases, [`task-${task}`]);
  assert.equal(cases.length, 1); // the review task is not a case of its own: it is the verdict of the first
  const c = cases[0]!;
  const work = c.sessions.filter((s) => s.role === 'work');
  assert.deepEqual(work.map((s) => s.agent), ['coder', 'coder']); // two turn sessions for the task
  const reviewTurn = events.find((e) => e.summary === `turn started: task ${review}`)!;
  assert.deepEqual(c.sessions.filter((s) => s.role === 'review').map((s) => [s.agent, s.id]), [['reviewer', `turn-${reviewTurn.seq}`]]);
  assert.deepEqual([c.verdict?.review_task, c.verdict?.by, c.verdict?.status, c.verdict?.message_id], [review, 'reviewer', 'failed', verdict]);
  assert.match(c.verdict!.summary, /^CHANGES/);
  assert.match(c.verdict!.message!, /failed its review by reviewer: CHANGES/);
  assert.equal(c.outcome, 'done');
  assert.ok(c.events.some((e) => e.type === 'claim' && e.by === 'coder' && e.task === task));
  assert.ok(c.events.filter((e) => e.type === 'verdict').length >= 2, 'the failed review and the final done are both verdicts');

  const first = sessions.find((s) => s.id === work[0]!.id)!;
  assert.equal(first.system_prompt, 'You are one of several agents on the same project at .. Use the hub tools.');
  assert.equal(first.tool_calls.length, 1);
  assert.deepEqual([first.tool_calls[0]!.name, first.tool_calls[0]!.input], ['write_file', { path: 'src/login.ts', content: 'form' }]);
  assert.equal(first.tool_calls[0]!.output, 'wrote src/login.ts; my key api_key: [hidden] and [token]'); // the tool result of the next call
  assert.deepEqual(first.messages_sent.map((m) => [m.id, m.to]), [[1, 'lead']]);
  assert.equal(first.messages_sent[0]!.body, 'Task 1 done, see src/login.ts. Signed with [token]');
  assert.deepEqual(first.usage, { calls: 2, input_tokens: 320, output_tokens: 40 });
  assert.ok(first.events.some((e) => e.type === 'mail_delivered' && e.by === 'coder'));
  const fix = sessions.find((s) => s.id === work[1]!.id)!;
  assert.equal(fix.tool_calls.length, 0); // no model calls recorded in that turn
  assert.equal(fix.system_prompt, null);

  const trace = JSON.parse(traces['task-1']!);
  assert.equal(trace.validation_decision, 'accepted');
  assert.deepEqual(Object.keys(trace.trace_digests).sort(), c.sessions.map((s) => s.id).sort());
  assert.ok(trace.interactions.every((i: { agent_id: string }) => typeof i.agent_id === 'string'));
  assert.deepEqual(trace.usage.coder, { calls: 2, input_tokens: 320, output_tokens: 40 });
  assert.ok(trace.interactions.some((i: { type: string; name?: string }) => i.type === 'tool_call' && i.name === 'write_file'));
  void events; void commEvents; void turnsOf;
  rmSync(dir, { recursive: true, force: true });
});

test('nothing that looks like a credential or a project path leaves in the export', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'traces-'));
  const { run } = await changesRound(dir);
  const out = join(dir, 'out');
  const manifest = writeTraces(new Store(join(dir, 'hub.db')), out, run, [ROOT]);
  assert.equal(manifest.redacted, true);
  assert.deepEqual(manifest.sources.raw_calls, 2);
  const files = [join(out, 'manifest.json'), join(out, 'cases.json'), ...readdirSync(join(out, 'sessions')).map((f) => join(out, 'sessions', f)), ...readdirSync(join(out, 'traces')).map((f) => join(out, 'traces', f))];
  const all = files.map((f) => readFileSync(f, 'utf8')).join('\n');
  for (const leak of [SECRET, 'ghp_abcdefghijklmnopqrstuvwxyz0123', 'qwertyuiop1234567', `${ROOT}/`, '/home/']) assert.ok(!all.includes(leak), `leaked: ${leak}`);
  assert.equal(redact(`Bearer abc.def.ghi eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc at ${ROOT}/a/b and ${ROOT}`, [ROOT]), 'Bearer [token] [jwt] at a/b and .');
  // The raw model calls of the metering are copied into the sessions only; the export never points at them.
  assert.ok(!all.includes(join(dir, 'raw')));
  rmSync(dir, { recursive: true, force: true });
});

test('turns, communication events, prompts and tool calls are read from the shapes the providers use', () => {
  const L = (seq: number, kind: string, agent: string | null, summary: string, at = seq * 1000, task_id: number | null = null) => ({ seq, run: 'r', at, kind, agent, task_id, summary });
  assert.deepEqual(turnsOf([L(1, 'turn', 'coder', 'turn started: task 4', 1000, 4), L(2, 'turn', 'lead', 'turn started: new messages', 2000), L(3, 'turn', 'coder', 'turn ended', 9000), L(4, 'turn', 'lead', 'turn failed: boom', 5000), L(5, 'turn', 'hub', 'turn ended')]),
    [{ id: 'turn-1', seq: 1, agent: 'coder', started_at: 1000, ended_at: 9000, task_id: 4, about: 'task 4', failed: null },
      { id: 'turn-2', seq: 2, agent: 'lead', started_at: 2000, ended_at: 5000, task_id: null, about: 'new messages', failed: 'boom' }]);
  const comm = commEvents([L(1, 'claim', 'coder', 'task 4 (coder) claimed', 1, 4), L(2, 'delivery', 'coder', 'to lead about task 4', 2000, 4), L(3, 'delivery', 'coder', 'to human (urgent)'), L(4, 'delivery', 'hub', 'to coder'),
    L(5, 'result', 'coder', 'task 4 done by coder', 5, 4), L(6, 'decision', null, 'lead lead stalled 10 min: told the human about 2 unowned task(s)'), L(7, 'decision', 'coder', 'task 4 given up: too many attempts', 7, 4)]);
  assert.deepEqual(comm.map((e) => e.type), ['claim', 'mail_delivered', 'escalation', 'escalation', 'verdict', 'stall']);
  assert.deepEqual(comm[1], { type: 'mail_delivered', at: 2000, by: 'coder', to: 'lead', task: 4, reply: null, urgent: false });
  assert.equal(systemPromptOf({ messages: [{ role: 'system', content: 'a' }] }), 'a');
  assert.equal(systemPromptOf({ system: [{ text: 'b' }, { text: 'c' }] }), 'b\nc');
  assert.equal(systemPromptOf({ messages: [{ role: 'user', content: 'x' }] }), null);
  assert.deepEqual(toolCallsOf({ content: [{ type: 'tool_use', name: 'read', input: { p: 1 } }] }), [{ name: 'read', input: { p: 1 } }]);
  assert.deepEqual(toolResultsOf({ messages: [{ role: 'user', content: [{ type: 'tool_result', content: 'ok' }] }, { role: 'tool', content: 'out' }] }), ['ok', 'out']);
  assert.deepEqual(toolCallsOf(null), []);
});

test('AutoSaddler\'s evidence builder accepts the export', async (t) => {
  const checkout = '/tmp/AutoSaddler';
  if (!existsSync(join(checkout, 'pyproject.toml'))) { t.skip('AutoSaddler is not cloned at /tmp/AutoSaddler'); return; }
  const dir = mkdtempSync(join(tmpdir(), 'traces-'));
  const { run } = await changesRound(dir);
  const out = join(dir, 'out');
  writeTraces(new Store(join(dir, 'hub.db')), out, run, [ROOT]);
  const r = spawnSync('uv', ['run', '--project', checkout, '--no-sync', 'python', fileURLToPath(new URL('../tools/autosaddler/validate_export.py', import.meta.url)), out, '--json', join(dir, 'evidence.json')],
    { encoding: 'utf8', timeout: 120_000 });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  const result = JSON.parse(r.stdout.trim().split('\n').at(-1)!);
  assert.equal(result.ok, true);
  assert.deepEqual(result.cases, [JSON.parse(readFileSync(join(out, 'cases.json'), 'utf8'))[0].case_id]);
  assert.equal(result.digests_match, true);
  assert.ok(result.interactions >= 3);
  const evidence = JSON.parse(readFileSync(join(dir, 'evidence.json'), 'utf8'));
  assert.equal(evidence.schema_version, 'autosaddler-meta-are-evidence/v1');
  assert.ok(evidence.case_records[0].per_repetition[0].interactions.every((i: { agent_id: string }) => i.agent_id));
  rmSync(dir, { recursive: true, force: true });
});
