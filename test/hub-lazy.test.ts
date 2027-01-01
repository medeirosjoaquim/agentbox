// FLOW-4 (#583): lazy start (BUSREQ) and idempotent RESET of a member's state.
//
// Test-first: written from the issue's acceptance criteria before the implementation. These tests fail until
// `hub/lazy.ts`, the scheduler hooks and the config land. The contract they pin down (or-coder-6 owns the
// implementation; agree any name change here before diverging from it):
//
//  - config gains an opt-in `lazy` block, default off:
//        lazy: { enabled: boolean; members: { [name]: { harness: string; role: string; profile?: string } }; max?: number }
//  - with `lazy.enabled`, a message addressed to a member that is not running yet (a `lazy.members` template)
//    starts that member once (the same path as `spawn_agent`, so it shows in `scheduler.progress()`) and delivers
//    the message exactly once, once the member is ready. With lazy off, or an unknown name, the send is refused
//    with a reason and nothing is delivered.
//  - the hub tool `reset { member }` clears that member's unread queue, releases its claims (tasks back to `ready`
//    with `owner` NULL), stops its current turn through the interrupt path (the task stays open, no failed attempt)
//    and clears its channel subscriptions. It is idempotent: a second reset with nothing left to clear returns
//    `status: 'noop'`. It returns `{ member, status: 'reset' | 'noop', released: number[], cleared: number }`.
//
// Time comes from the clock seam and `until`; nothing sleeps on a duration.
import { test, hub, agent, client, led, until, settle, assert, finishFile } from './hub-helpers.ts';

/** A hub with the lead (`orchestrator-fake`) and one coder, plus whatever a test overrides. */
const base = (extra: Record<string, unknown> = {}) => ({ ...led, agents: [agent('coder')], ...extra });

type Call = { isError?: boolean; content: { text: string }[] };
const parse = (r: Call) => JSON.parse(r.content[0]!.text) as Record<string, unknown>;

test('lazy start: a message to a member that does not exist starts it once and is delivered once', async () => {
  const { cfg, store, scheduler, tokens } = await hub(base({
    lazy: { enabled: true, members: { ghost: { harness: 'fake', role: 'planner' } } },
  }));
  const lead = await client(cfg.port, tokens.of('orchestrator-fake'));

  const res = await lead.callTool({ name: 'send_message', arguments: { to: 'ghost', body: 'first job' } }) as Call;
  assert.notEqual(res.isError, true, res.content[0]!.text); // off today: 'Unknown agent "ghost".'
  const id = Number(/message (\d+)/.exec(res.content[0]!.text)?.[1]);
  assert.ok(Number.isInteger(id) && id > 0, res.content[0]!.text);

  // The member is started through the fleet path, so it appears in the scheduler like any spawned agent.
  await until(() => scheduler.progress().some((p) => p.name === 'ghost'));
  // The message reaches it once: either it still sits unread in its queue, or its first turn read it.
  await until(() => store.unreadOf('ghost').some((m) => m.id === id) || store.message(id)?.read_at != null);
  await settle();

  assert.equal(store.recentMessages().filter((m) => m.recipient === 'ghost').length, 1, 'the message was delivered exactly once');
  assert.equal(scheduler.progress().filter((p) => p.name === 'ghost').length, 1, 'exactly one member was started');
  await lead.close();
});

test('lazy start off: a message to a member that does not exist is refused with the reason', async () => {
  const { cfg, store, tokens } = await hub(base());
  const lead = await client(cfg.port, tokens.of('orchestrator-fake'));
  const res = await lead.callTool({ name: 'send_message', arguments: { to: 'ghost', body: 'hello' } }) as Call;

  assert.equal(res.isError, true, res.content[0]!.text);
  assert.match(res.content[0]!.text, /lazy|unknown|does not exist|refus/i);
  assert.equal(store.recentMessages().filter((m) => m.recipient === 'ghost').length, 0, 'nothing was delivered');
  await lead.close();
});

test('reset: the member’s held tasks go back to the market, and a second reset is a no-op', async () => {
  const { cfg, store, tokens, scheduler } = await hub(base());
  // A task the coder holds but the hub will not hand out again: its role is not the coder's, so the claim stays put.
  const id = store.createTask({ title: 'held', spec: 'x', role: 'builder', assignee: 'coder', createdBy: 'human' });
  const claimed = store.claim('coder', 'builder');
  assert.equal(claimed?.id, id, 'the coder claimed the task');
  assert.equal(store.task(id)!.status, 'running');
  assert.equal(store.task(id)!.owner, 'coder');
  // Pause first, so the hub gives the member no idle turns and no new mail: the reset is the only thing that changes.
  await scheduler.pause('coder');
  store.send({ from: 'planner', to: 'coder', body: 'queued mail', taskId: null });
  assert.ok(store.unreadCount('coder') >= 1, 'the member has queued mail');

  const lead = await client(cfg.port, tokens.of('orchestrator-fake'));
  const call = async () => parse(await lead.callTool({ name: 'reset', arguments: { member: 'coder' } }) as Call);

  const first = await call();
  assert.equal(first.member, 'coder', JSON.stringify(first));
  assert.equal(first.status, 'reset', JSON.stringify(first));
  assert.deepEqual(first.released, [id], JSON.stringify(first));
  assert.equal(store.task(id)!.status, 'ready', 'the task is back in the market');
  assert.equal(store.task(id)!.owner, null, 'the claim was released');
  assert.equal(store.unreadCount('coder'), 0, 'the queue was cleared');

  const second = await call();
  assert.equal(second.status, 'noop', 'a second reset has nothing to do');
  assert.deepEqual(second.released, [], JSON.stringify(second));
  assert.equal(store.task(id)!.status, 'ready');
  assert.equal(store.task(id)!.owner, null);
  await lead.close();
});

test('reset of a member the hub does not know is refused with the reason', async () => {
  const { cfg, tokens } = await hub(base());
  const lead = await client(cfg.port, tokens.of('orchestrator-fake'));
  const res = await lead.callTool({ name: 'reset', arguments: { member: 'nobody' } }) as Call;
  assert.equal(res.isError, true, res.content[0]!.text);
  assert.match(res.content[0]!.text, /nobody|unknown|not exist/i);
  await lead.close();
});

finishFile();
