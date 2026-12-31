// Escalation of a human wait (#478): after humanEscalateMs the task is re-offered to another agent, or parked with
// one notice; an answer that comes first ends the wait, so nothing is escalated. Time moves on the clock seam.
import type { Store } from '../hub/store.ts';
import { assert, test, finishFile, agent, led, clock, hub, until, advance, toHuman, toLead } from './hub-helpers.ts';

const question = (store: Store, id: number) => store.task(id)!.waiting_for!;

test('after an hour without the human the task is re-offered to another agent of the role, once, with the question kept on it', async () => {
  const c = clock();
  const { store, cfg } = await hub({ ...led, agents: [agent('coder'), agent('coder-2', { role: 'coder' })] }, c.now);
  assert.equal(cfg.humanEscalateMs, 4 * cfg.humanNudgeMs);
  const ask = store.createTask({ title: 'decide', spec: 'ASKHUMAN', role: 'coder', createdBy: 'human' });
  await until(() => store.task(ask)!.status === 'waiting');
  const q = question(store, ask);
  // The nudge came at 15 minutes; the escalation waits for its own threshold.
  await advance(c, 30 * 60_000);
  assert.equal(store.task(ask)!.owner, 'coder');
  assert.equal(store.eventSince('escalate', ask, store.task(ask)!.waiting_since!), false);
  await advance(c, 31 * 60_000); // 61 minutes
  await until(() => store.task(ask)!.reoffered_from === 'coder');
  await until(() => store.task(ask)!.status === 'done');
  assert.equal(store.task(ask)!.owner, 'coder-2');
  assert.equal(store.task(ask)!.summary, 'went on without the answer');
  assert.equal(store.task(ask)!.attempts, 0); // the question cost the task nothing
  // One notice to the human and the lead, naming the question and the way to answer; more time, no second one.
  const said = () => toHuman(store).filter(([, b]) => b.includes('has waited 1h00m for your answer to message'));
  assert.equal(said().length, 1);
  assert.equal(said()[0]![1], `Task ${ask} "decide": coder has waited 1h00m for your answer to message ${q}: which?\nThe task is handed to another agent; its answer is still welcome: npm run cli -- send coder --reply ${q} <text>`);
  assert.equal(toLead(store).filter(([, b]) => b.includes('has waited 1h00m for your answer')).length, 1);
  assert.equal(store.allEvents().filter((e) => e.kind === 'escalate' && e.task_id === ask).length, 1);
  await advance(c, 20 * 60_000);
  assert.equal(said().length, 1);
  // The human's answer by message id, arriving late, is still a message to the one who asked: it is not lost, and nothing is resumed.
  store.send({ from: 'human', to: 'coder', body: 'too late', taskId: ask, replyTo: q });
  await until(() => store.hasUnread('coder'));
  assert.equal(store.task(ask)!.status, 'done');
});

test('an answer by message id that arrives before the hour ends the wait, and nothing is escalated or re-offered', async () => {
  const c = clock();
  const { store } = await hub({ ...led, agents: [agent('coder'), agent('coder-2')] }, c.now);
  const ask = store.createTask({ title: 'decide', spec: 'ASKHUMAN', role: 'coder', createdBy: 'human' });
  await until(() => store.task(ask)!.status === 'waiting');
  const q = question(store, ask);
  await advance(c, 40 * 60_000);
  store.send({ from: 'human', to: 'coder', body: 'yes', taskId: ask, replyTo: q });
  await until(() => store.task(ask)!.status === 'done');
  assert.equal(store.task(ask)!.owner, 'coder');
  await advance(c, 30 * 60_000); // past the hour, on a task that is no longer waiting
  assert.equal(store.eventSince('escalate', ask, 0), false);
  assert.equal(store.task(ask)!.reoffered_from, null);
  assert.equal(toHuman(store).filter(([, b]) => b.includes('handed to another agent') || b.includes('No other agent can take it')).length, 0);
});

test('with nobody else who can take it, the task stays parked and the human is told once, with the command to answer; a paused agent of the role is no taker', async () => {
  const c = clock();
  const { store, scheduler } = await hub({ ...led, agents: [agent('coder'), agent('coder-2')] }, c.now);
  const ask = store.createTask({ title: 'decide', spec: 'ASKHUMAN', role: 'coder', createdBy: 'human' });
  await until(() => store.task(ask)!.status === 'waiting');
  const q = question(store, ask);
  await scheduler.pause('coder-2'); // the other coder cannot take it
  await advance(c, 61 * 60_000);
  await until(() => store.eventSince('escalate', ask, store.task(ask)!.waiting_since!));
  assert.equal(store.task(ask)!.status, 'waiting');
  assert.equal(store.task(ask)!.owner, 'coder');
  assert.equal(store.task(ask)!.reoffered_from, null);
  const said = () => toHuman(store).filter(([, b]) => b.includes('No other agent can take it'));
  assert.equal(said().length, 1);
  assert.equal(said()[0]![1], `Task ${ask} "decide": coder has waited 1h00m for your answer to message ${q}: which?\nNo other agent can take it (the role "coder" has nobody else free). It stays parked until you answer: npm run cli -- send coder --reply ${q} <text>`);
  await advance(c, 45 * 60_000);
  assert.equal(said().length, 1); // once, however long it waits
  assert.equal(store.allEvents().filter((e) => e.kind === 'escalate' && e.task_id === ask).length, 1);
  // The answer ends the wait as for any human question.
  store.send({ from: 'human', to: 'coder', body: 'yes', taskId: ask, replyTo: q });
  await until(() => store.task(ask)!.status === 'done');
});

finishFile();
