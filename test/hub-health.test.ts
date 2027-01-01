// Bus health (#584, the watchdog of the flow in #579): queue depth, oldest unread age, open claims and delivery
// latency per member and channel, derived from the records; one alert per stuck queue, one clear when it catches up.
import { assert, test, finishFile, agent, clock, hub, until, advance, toHuman, boardFrom, boardText, ticks, scratch } from './hub-helpers.ts';
import { busHealth, healthText } from '../hub/health.ts';
import { operator } from '../hub/operator.ts';
import type { Store } from '../hub/store.ts';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const alerts = (store: Store) => store.allEvents().filter((e) => e.kind === 'bus.alert');
const clears = (store: Store) => store.allEvents().filter((e) => e.kind === 'bus.clear');
const interrupts = (store: Store) => store.allEvents().filter((e) => e.kind === 'interrupt');

test('a member that never reads is named in one bus.alert after the threshold, with the count; one that catches up clears it; health and the board show the queues', async () => {
  const c = clock();
  const lazy = agent('lazy', { role: 'planner' });
  const { store, cfg, scheduler } = await hub({ agents: [agent('coder'), lazy], bus: { stuckMs: 60_000 } }, c.now);
  assert.deepEqual(cfg.bus, { stuckMs: 60_000, claimedExpiryMs: 3_600_000, slowMs: 60_000 });
  await scheduler.pause('lazy'); // it never takes a turn, so it never reads
  for (let i = 0; i < 3; i++) store.send({ from: 'coder', to: 'lazy', body: `note ${i}`, taskId: null });
  // Under the threshold: the queue is deep, but nothing is stuck and nothing is said.
  await advance(c, 30_000);
  await ticks({ cfg }, 3);
  let h = busHealth(store, cfg.bus, c.now());
  const q = h.queues.find((x) => x.name === 'lazy')!;
  assert.equal(q.depth, 3);
  assert.equal(q.stuck, false);
  assert.equal(alerts(store).length, 0);
  // Past it: one alert to the event log and to the human, naming the member and the count; never one per tick.
  await advance(c, 31_000);
  await until(() => alerts(store).length === 1);
  assert.equal(alerts(store)[0]!.agent, 'lazy');
  assert.match(alerts(store)[0]!.summary, /^bus\.alert: member lazy: 3 unread, the oldest 1m old \(limit 1m\)$/);
  assert.deepEqual(toHuman(store).filter(([, b]) => b.startsWith('bus.alert: member lazy')).length, 1);
  await advance(c, 5 * 60_000);
  await ticks({ cfg }, 3);
  assert.equal(toHuman(store).filter(([, b]) => b.startsWith('bus.alert')).length, 1);
  assert.equal(toHuman(store).filter(([, b]) => b.startsWith('bus.alert')).length, 1);
  // `health` names the worst three, the oldest stuck envelope and the slowest delivery, from the records alone.
  h = busHealth(store, cfg.bus, c.now());
  assert.equal(h.alerts.length, 1);
  assert.equal(h.worst[0]!.name, 'lazy');
  assert.equal(h.oldest_stuck!.queue.name, 'lazy');
  const text = healthText(h, c.now());
  assert.equal(text, 'BUS: 1 queue, 1 stuck.\nWorst:\n  member lazy: 3 unread, oldest 6m STUCK: 3 unread, the oldest 6m old (limit 1m)\nOldest stuck envelope:\n  lazy: 6m old, 3 unread, the oldest 6m old (limit 1m)\nSlowest delivery (last hour):\n  none measured');
  const live = await operator(cfg, 'health', {}); // the operator reads in real time: the same queue, aged by the wall clock
  assert.match(live, /^BUS: 1 queue, \d stuck\.\nWorst:\n {2}member lazy: 3 unread, oldest \d+s\n/);
  assert.match(boardText(boardFrom(store, cfg)), /\nBUS: \d stuck of 1 queues; worst lazy 3( STUCK)?; oldest stuck [\w ,\dms]+; slowest delivery none\./); // the board's line, aged by the wall clock
  // It reads: the queue catches up, and one clear is written; nothing more is said to the human.
  await scheduler.resume('lazy');
  await until(() => store.unreadOf('lazy').length === 0); // it read
  await advance(c, 5_000); // the check runs every few seconds of the hub's clock
  await until(() => clears(store).length === 1);
  assert.equal(clears(store)[0]!.summary, 'bus.clear: member lazy caught up (0 unread)');
  assert.equal(busHealth(store, cfg.bus, c.now()).alerts.length, 0);
  await advance(c, 2 * 60_000);
  await ticks({ cfg }, 3);
  assert.equal(alerts(store).length, 1);
  assert.equal(clears(store).length, 1);
});

test('a claim a turn never settled is a stuck queue too, and a slow delivery is named, each by its own limit', async () => {
  const c = clock();
  const { store, cfg } = await hub({ agents: [agent('coder')], bus: { stuckMs: 60_000, claimedExpiryMs: 5 * 60_000, slowMs: 1_000 } }, c.now);
  const raw = new DatabaseSync(cfg.db); // the records as a dead turn would leave them
  const sent = Date.now();
  store.send({ from: 'human', to: 'coder', body: 'read me', taskId: null });
  // Delivered late: the record says so, and the slow delivery is the queue's reason before anything is stuck.
  raw.prepare("UPDATE messages SET sent_ms = ?, delivered_ms = ? WHERE recipient = 'coder'").run(sent - 10_000, sent - 2_000);
  const q = busHealth(store, cfg.bus, c.now()).queues.find((x) => x.name === 'coder')!;
  assert.equal(q.slowest_ms, 8_000);
  assert.equal(q.delivered_p50, 8_000);
  assert.equal(q.stuck, true);
  assert.match(q.why!, /^slowest delivery 8s \(limit 1s\)$/);
  // A claim held past its expiry by a turn that never ended: named with its age, ahead of a slow delivery.
  store.send({ from: 'human', to: 'coder', body: 'claimed, never settled', taskId: null });
  const turn = store.recordTurn('coder');
  raw.prepare("UPDATE claims SET state = 'released' WHERE recipient = 'coder'").run(); // no claim of an idle turn is in the way
  raw.prepare("INSERT INTO claims (recipient, turn, message_id, delivery_id, claimed_at, state) VALUES ('coder', ?, (SELECT max(id) FROM messages), 'd1', ?, 'claimed')").run(turn, c.now() - 6 * 60_000);
  const k = busHealth(store, cfg.bus, c.now()).queues.find((x) => x.name === 'coder')!;
  assert.equal(k.open_claims, 1);
  assert.match(k.why!, /^1 claimed 6m ago by a turn that never ended \(limit 5m\)$/);
});

test('a busy member with a stuck queue gets one interrupt at its next tool boundary; an idle member is only woken (#615)', async () => {
  const c = clock();
  const dir = scratch();
  const { store, cfg, scheduler } = await hub({
    agents: [agent('coder', { steer: true, cwd: dir }), agent('idler', { role: 'planner' })],
    bus: { stuckMs: 60_000 },
  }, c.now);
  const coder = () => scheduler.progress().find((p) => p.name === 'coder')!;
  // The envelope lands inside the running turn, so the backlog is this turn's doing, not the member's silence.
  const task = store.createTask({ title: 'checkpoint', spec: 'CHECKPOINT', role: 'coder', createdBy: 'human' });
  await until(() => coder().last_progress === 'acp: tool call: slow');
  assert.equal(coder().member_state, 'busy');
  store.send({ from: 'idler', to: 'coder', body: 'note', taskId: null });
  await advance(c, 61_000);
  await ticks({ cfg }, 3);
  await until(() => interrupts(store).some((e) => /pending for the next tool boundary/.test(e.summary)));
  // One incident, one interrupt: later checks see the same stuck queue and add nothing.
  await advance(c, 5 * 60_000);
  await ticks({ cfg }, 3);
  assert.equal(interrupts(store).filter((e) => /pending for the next tool boundary/.test(e.summary)).length, 1, interrupts(store).map((e) => e.summary).join('\n'));
  // It reaches the member at the next tool boundary, before the next tool call, and is read inside the turn.
  await until(() => store.task(task)!.status === 'done');
  assert.match(readFileSync(join(dir, 'checkpoint.txt'), 'utf8'), /INTERRUPT from the hub:\\n1 unread, oldest 1m: mail_check/);
  const notice = store.recentMessages(50).find((m) => m.sender === 'hub' && m.recipient === 'coder' && /mail_check$/.test(m.body))!;
  assert.ok(notice, 'the interrupt notice was sent');
  assert.notEqual(notice.read_at, null, 'the member read the notice inside the turn');
  await until(() => coder().member_state === 'idle');
  // An idle member is not interrupted: the usual wake-up brings it the mail, as before.
  store.send({ from: 'coder', to: 'idler', body: 'later', taskId: null });
  await advance(c, 61_000);
  await ticks({ cfg }, 3);
  await until(() => store.unreadOf('idler').length === 0);
  assert.equal(interrupts(store).filter((e) => e.summary.includes('idler')).length, 0, interrupts(store).map((e) => e.summary).join('\n'));
  assert.equal(coder().interrupt_pending, 0);
});

finishFile();
