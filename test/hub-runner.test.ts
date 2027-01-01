// The typed agent-runner contract (#558, Symphony SPEC 10, 13.5, 13.6): one runner for every harness, typed events,
// timeouts mapped to reasons, the approval posture enforced at the protocol, and token accounting per attempt.
import assert from 'node:assert/strict';
import { test, finishFile, after, hub, until, agent, fake, settle, freePort,
  AttemptRunner, endReason, permissionDecision, postureFor, usageReportOf, attemptLine, END_REASONS, boardFrom, boardText } from './hub-helpers.ts';
import { parseConfig } from '../hub/config.ts';
import { board } from '../hub/board.ts';

finishFile();

/** The runner events of one agent in the hub's log, oldest first: the event name and its payload. */
function runnerEvents(store: { allEvents: () => { kind: string; agent: string | null; summary: string }[] }, name: string) {
  return store.allEvents().filter((e) => e.kind === 'runner' && e.agent === name).map((e) => {
    const at = e.summary.indexOf(' ');
    return at < 0 ? [e.summary, {}] : [e.summary.slice(0, at), JSON.parse(e.summary.slice(at + 1))];
  });
}

test('the contract in the pure parts: reasons, posture decisions, usage from any field names', () => {
  assert.deepEqual(END_REASONS, ['done', 'worker_timeout', 'stall_timeout', 'no_output', 'crashed', 'cancelled', 'turn_failed', 'input_required']);
  const base = { output: '', tools: 0, taskFinished: false };
  assert.equal(endReason({ ...base, stalledOut: 10, error: new Error('killed') }), 'stall_timeout'); // the hub's stall timeout wins over the kill's error
  assert.equal(endReason({ ...base, cancelled: true, error: new Error('agent was killed') }), 'cancelled');
  assert.equal(endReason({ ...base, error: new Error('session/prompt timed out') }), 'worker_timeout');
  assert.equal(endReason({ ...base, error: new Error('agent exited (3)') }), 'crashed');
  assert.equal(endReason({ ...base, stopReason: 'cancel' }), 'turn_failed');
  assert.equal(endReason({ ...base, stopReason: 'end_turn' }), 'no_output');
  assert.equal(endReason({ ...base, stopReason: 'end_turn', output: 'done: x' }), 'done');
  assert.equal(endReason({ ...base, stopReason: 'end_turn', tools: 1 }), 'done'); // a tool call is output
  assert.equal(endReason({ ...base, stopReason: 'end_turn', taskFinished: true }), 'done');
  const edit = { toolCall: { kind: 'edit', title: 'write it' }, options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }] };
  const run = { ...edit, toolCall: { kind: 'execute', title: 'rm -rf' } };
  const plain = { toolCall: { kind: 'search' }, options: [{ optionId: 'allow', kind: 'allow_once' }] };
  assert.deepEqual([permissionDecision('full', edit).optionId, permissionDecision('full', run).optionId], ['allow', 'allow']);
  assert.deepEqual([permissionDecision('auto-approve-edit', edit).optionId, permissionDecision('auto-approve-edit', run).optionId, permissionDecision('auto-approve-edit', run).inputRequired], ['allow', 'no', false]);
  assert.deepEqual([permissionDecision('manual', edit).optionId, permissionDecision('manual', edit).inputRequired], ['no', true]);
  assert.equal(permissionDecision('manual', plain).outcome, 'cancelled'); // nothing to refuse with: cancelled, never stalled
  assert.equal(permissionDecision('full', { options: [] }).optionId, undefined); // never "always", never invented
  const cfg = parseConfig({ agents: [agent('coder')], runner: { posture: 'manual', byPattern: { pair: 'full' } } });
  assert.deepEqual([postureFor(cfg, 'solo'), postureFor(cfg, 'pair'), postureFor(cfg, 'swarm'), postureFor(cfg, undefined)], ['manual', 'full', 'manual', 'manual']);
  assert.deepEqual([usageReportOf({ inputTokens: 3, outputTokens: 4, cachedInputTokens: 1 }, true), usageReportOf({ input_tokens: 3, output_tokens: 4 }, false), usageReportOf({ promptTokens: 3 }, true), usageReportOf(null, true)],
    [{ input: 3, output: 4, cached: 1, cumulative: true }, { input: 3, output: 4, cached: 0, cumulative: false }, null, null]);
});

test('an attempt keeps its events in order, one warning per incident, absolute token totals over deltas, and ends once', () => {
  const lines: string[] = []; let t = 1000;
  const r = new AttemptRunner((l) => lines.push(l), () => t);
  r.start({ agent: 'coder', task: 7, session: 's1', harness: 'pi' });
  r.turnStarted();
  r.usage({ input: 5, output: 2, cached: 1, cumulative: false });
  r.usage({ input: 3, output: 1, cached: 0, cumulative: false });
  t = 4000; r.stallWarning(3000); r.stallWarning(3500); // once
  r.activity(); r.toolCall('edit a.ts');
  r.usage({ input: 12, output: 7, cached: 3, cumulative: true });
  r.usage({ input: 99, output: 99, cached: 0, cumulative: false }); // a delta after a total: ignored
  r.turnEnded('end_turn');
  const first = r.end({ output: 'done', taskFinished: true });
  assert.equal(r.end({ output: 'x', taskFinished: false, error: new Error('late') }), first); // the same attempt object, not a second end
  assert.deepEqual(lines.map((l) => l.split(' ')[0]), ['attempt_started', 'turn_started', 'token_usage', 'token_usage', 'stall_warning', 'tool_call', 'token_usage', 'turn_ended', 'attempt_ended']);
  assert.equal(lines[0], 'attempt_started {"agent":"coder","task":7,"session":"s1","harness":"pi"}');
  assert.equal(lines[4], 'stall_warning {"quiet_ms":3000,"elapsed_ms":3000}');
  assert.equal(lines[6], 'token_usage {"input":12,"output":7,"cached":3}');
  assert.deepEqual([first.reason, first.elapsed_ms, first.tokens, first.events], ['done', 3000, { input: 12, output: 7, cached: 3 }, 8]);
  assert.equal(lines[8], 'attempt_ended {"reason":"done","elapsed_ms":3000,"tokens":{"input":12,"output":7,"cached":3}}');
  assert.equal(attemptLine(first, 'coder'), 'coder: last attempt done after 3 s, 12 in / 7 out / 3 cached');
});

test('the same fake harness through the pi, opencode and kimi runners emits the same event sequence and the same accounting', async () => {
  const harnesses = Object.fromEntries(['pi', 'opencode', 'kimi'].map((h) => [h, { kind: 'custom', command: fake, runner: 'local', cwd: process.cwd() }]));
  const { store, fleet } = await hub({ harnesses, agents: [agent('planner')], tickMs: 20 });
  const names = ['pi', 'opencode', 'kimi'].map((h) => fleet.spawn(h, 'coder'));
  await fleet.settled();
  await until(() => store.spawned().length === 3 && names.every((n) => store.spawned().some((s) => s.name === n)));
  const ids = names.map((n) => store.createTask({ title: 'use', spec: 'RUNNER-USAGE', role: 'coder', assignee: n, createdBy: 'human' }));
  await until(() => ids.every((id) => store.task(id)!.status === 'done'));
  // Each agent's own attempt on its task: an idle claim turn may have ended before it.
  const attemptOf = (n: string, id: number) => {
    const all = runnerEvents(store, n);
    const from = all.findIndex(([e, p]) => e === 'attempt_started' && (p as { task: number | null }).task === id);
    if (from < 0) return [];
    const end = all.findIndex(([e], i) => i > from && e === 'attempt_ended');
    return end < 0 ? [] : all.slice(from, end + 1);
  };
  await until(() => names.every((n, i) => attemptOf(n, ids[i]!).length > 0));
  const sequences = names.map((n, i) => attemptOf(n, ids[i]!).map(([e]) => e));
  assert.deepEqual(sequences[0], ['attempt_started', 'turn_started', 'token_usage', 'token_usage', 'turn_ended', 'attempt_ended']); // the delta, then the total
  assert.deepEqual(sequences[1], sequences[0]);
  assert.deepEqual(sequences[2], sequences[0]);
  for (const [i, n] of names.entries()) {
    const events = attemptOf(n, ids[i]!);
    assert.equal(events[0]![1].harness, ['pi', 'opencode', 'kimi'][i]);
    assert.equal(events[0]![1].task, ids[i]);
    assert.deepEqual([events[2]![1].input, events[2]![1].output, events[2]![1].cached], [5, 2, 1]);
    assert.deepEqual([events[3]![1].input, events[3]![1].output, events[3]![1].cached], [12, 7, 3]);
    const ended = events.at(-1)![1] as { reason: string; elapsed_ms: number; tokens: { input: number } };
    assert.deepEqual([ended.reason, ended.tokens.input, ended.tokens === undefined], ['done', 12, false]);
    assert.ok(ended.elapsed_ms >= 0);
  }
});

test('timeouts map to reasons on the log and the board: a hung turn warns, then ends as stall_timeout with the elapsed time', async () => {
  // The watchdog (#576) would pause the hung member first; off here so the runner's own timeout path is the one tested.
  const { store, scheduler } = await hub({ agents: [agent('coder')], tickMs: 20, stallMs: 100, stallTimeoutMs: 400, watchdog: { enabled: false } });
  const a = store.createTask({ title: 'hang', spec: 'HANG', role: 'coder', createdBy: 'human' });
  await until(() => store.task(a)!.status === 'failed' || store.turnsLastHour('coder') > 0);
  await until(() => runnerEvents(store, 'coder').some(([e, p]) => e === 'attempt_ended' && (p as { reason: string }).reason === 'stall_timeout'));
  // The task is retried after the stall: read the first attempt only, then stop the retries.
  const all = runnerEvents(store, 'coder');
  const events = all.slice(0, all.findIndex(([e]) => e === 'attempt_ended') + 1);
  assert.deepEqual(events.map(([e]) => e), ['attempt_started', 'turn_started', 'stall_warning', 'attempt_ended']);
  const warning = events[2]![1] as { quiet_ms: number; elapsed_ms: number };
  assert.ok(warning.quiet_ms >= 100 && warning.quiet_ms < 400, String(warning.quiet_ms)); // warned at stallMs
  const ended = events[3]![1] as { reason: string; elapsed_ms: number };
  assert.equal(ended.reason, 'stall_timeout');
  assert.ok(ended.elapsed_ms >= 400, String(ended.elapsed_ms)); // ended at the stall timeout
  const coder = scheduler.progress().find((p) => p.name === 'coder')!;
  assert.equal(coder.last_attempt!.reason, 'stall_timeout');
  const text = boardText(board(store, scheduler.progress(), [], { stalledMs: 1000, notes: 20 }));
  assert.match(text, /ATTEMPTS \(1\)\n {2}coder: last attempt stall_timeout after \d s, 0 in \/ 0 out \/ 0 cached/);
  await scheduler.cancel(a, 'probed'); // the retries stop here
});

test('every other ending has its reason: the prompt timeout, a crash, a silent turn, a failed turn, a finished one', async () => {
  const hung = await hub({ agents: [agent('coder')], tickMs: 20, turnTimeoutMs: 400 });
  const h = hung.store.createTask({ title: 'hang', spec: 'HANG', role: 'coder', createdBy: 'human' });
  await until(() => runnerEvents(hung.store, 'coder').some(([e, p]) => e === 'attempt_ended'));
  assert.equal((runnerEvents(hung.store, 'coder').at(-1)![1] as { reason: string }).reason, 'worker_timeout');
  await hung.scheduler.stop();

  const { store, scheduler } = await hub({ agents: [agent('coder')], tickMs: 20 });
  const reasonOf = async (spec: string) => {
    const id = store.createTask({ title: spec, spec, role: 'coder', createdBy: 'human' });
    // This task's own attempt, from its start to its end: another task's turn may end in between.
    const ownOf = () => { const all = runnerEvents(store, 'coder'); const from = all.findIndex(([e, p]) => e === 'attempt_started' && (p as { task: number | null }).task === id); if (from < 0) return []; const end = all.findIndex(([e], i) => i > from && e === 'attempt_ended'); return end < 0 ? [] : all.slice(from, end + 1); };
    await until(() => ownOf().length > 0);
    const own = ownOf();
    // A task left open by the turn would retry and mix its attempts into the next probe's.
    if (store.task(id)!.status === 'running') scheduler.cancel(id, 'probed'); // before the hub retries it again
    return { reason: (own.at(-1)![1] as { reason: string }).reason, status: store.task(id)!.status, events: own.map(([e]) => e) };
  };
  const silent = await reasonOf('RUNNER-SILENT');
  assert.deepEqual([silent.reason, silent.events], ['no_output', ['attempt_started', 'turn_started', 'turn_ended', 'attempt_ended']]); // nothing said, task left open
  assert.equal((await reasonOf('RUNNER-FAIL')).reason, 'turn_failed');
  assert.equal((await reasonOf('CRASH')).reason, 'crashed');
  assert.equal((await reasonOf('LEAD-')).reason, 'done');
});

test('the approval posture is enforced at the permission request: per pattern, and the human is asked only in manual', async () => {
  const run = async (runner: object, spec = 'RUNNER-PERMISSION') => {
    const { store } = await hub({ agents: [agent('coder')], tickMs: 20, runner });
    const id = store.createTask({ title: 'ask', spec, role: 'coder', createdBy: 'human' });
    await until(() => store.task(id)!.status === 'done');
    const told = store.recentMessages().filter((m) => m.recipient === 'human' && /waits for the human/.test(m.body ?? ''));
    return { summary: store.task(id)!.summary, told: told.length };
  };
  assert.deepEqual(await run({}), { summary: 'edit:selected/allow execute:selected/no', told: 0 }); // the default: a workspace edit yes, a command no
  assert.deepEqual(await run({ posture: 'full' }), { summary: 'edit:selected/allow execute:selected/allow', told: 0 });
  assert.deepEqual(await run({ posture: 'manual' }), { summary: 'edit:selected/no execute:selected/no', told: 1 }); // refused, the human told once, nothing stalled
  // Per pattern: the task's pattern picks the posture, the run's default stands for the others.
  const { store } = await hub({ agents: [agent('coder')], tickMs: 20, runner: { posture: 'full', byPattern: { solo: 'manual' } } });
  // The pattern is read from the task's spec block; a pair would wait for its review before any summary exists.
  const solo = store.createTask({ title: 'ask', spec: 'RUNNER-PERMISSION\n\ncoordination:\n  pattern: solo', role: 'coder', createdBy: 'human' });
  await until(() => store.task(solo)!.status === 'done');
  assert.match(store.task(solo)!.summary ?? '', /edit:selected\/no execute:selected\/no/); // manual under solo, full otherwise
  assert.ok(store.allEvents().some((e) => e.kind === 'runner' && e.agent === 'coder' && e.summary === 'permission {"outcome":"selected","option":"no","input_required":true,"because":"manual: execute waits for the human"}'));
});
