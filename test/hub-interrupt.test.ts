// Real interrupts (#582): in at the next tool boundary, one pending per member, and able to stop the turn with a reason.
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, hub, agent, client, until, assert, settle } from './hub-helpers.ts';

/** A coder that takes steering, working in a folder of its own where the fake writes what it saw. */
async function interruptHub() {
  const dir = mkdtempSync(join(tmpdir(), 'interrupt-'));
  const h = await hub({ agents: [agent('coder', { steer: true, cwd: dir }), agent('planner')] });
  const coder = () => h.scheduler.progress().find((p) => p.name === 'coder')!;
  const slowToolRunning = () => coder().last_progress === 'acp: tool call: slow';
  const read = (f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8') : '');
  const interrupts = () => h.store.eventsAfter(0, 100_000).filter((e) => e.kind === 'interrupt').map((e) => e.summary);
  return { ...h, dir, coder, slowToolRunning, read, interrupts };
}

test('an interrupt reaches a busy agent before its next tool call; a normal message waits for the turn to end', async () => {
  const { cfg, store, tokens, scheduler, coder, slowToolRunning, read, interrupts } = await interruptHub();
  const a = store.createTask({ title: 'checkpoint', spec: 'CHECKPOINT', role: 'coder', createdBy: 'human' });
  await until(slowToolRunning);
  assert.equal(coder().member_state, 'busy');
  const p = await client(cfg.port, tokens.of('planner'));
  const r = await p.callTool({ name: 'interrupt', arguments: { to: 'coder', text: 'the build is wrong' } }) as { content: { text: string }[] };
  assert.equal(JSON.parse(r.content[0]!.text).status, 'pending', r.content[0]!.text);
  const plain = store.send({ from: 'planner', to: 'coder', body: 'a plain note', taskId: null });
  await until(() => store.task(a)!.status === 'done');
  await p.close();
  assert.ok(read('checkpoint.txt').includes('steer="INTERRUPT from the hub:\\nthe build is wrong"'), read('checkpoint.txt')); // the interrupt, before the next tool call
  assert.equal(store.message(plain)!.read_at, null, 'the plain message was not brought into the turn');
  assert.ok(interrupts().some((s) => /^interrupt \d+ pending for the next tool boundary$/.test(s)), interrupts().join('\n'));
  assert.ok(interrupts().some((s) => s.startsWith('interrupt delivered: the build is wrong')), interrupts().join('\n'));
  // The plain message is read at the turn's end, in a turn of its own.
  await until(() => store.message(plain)!.read_at !== null && store.turnsLastHour('coder') >= 2 && coder().member_state === 'idle');
  assert.equal(coder().interrupt_pending, 0);
});

test('two interrupts while busy coalesce into one notice with both messages', async () => {
  const { cfg, store, tokens, scheduler, coder, slowToolRunning, read } = await interruptHub();
  const a = store.createTask({ title: 'checkpoint', spec: 'CHECKPOINT', role: 'coder', createdBy: 'human' });
  await until(slowToolRunning);
  const p = await client(cfg.port, tokens.of('planner'));
  const first = await p.callTool({ name: 'interrupt', arguments: { to: 'coder', text: 'the build is wrong' } }) as { content: { text: string }[] };
  assert.equal(JSON.parse(first.content[0]!.text).status, 'pending', first.content[0]!.text);
  assert.equal(coder().interrupt_pending, 1);
  const second = await p.callTool({ name: 'interrupt', arguments: { to: 'coder', text: 'and the tests agree' } }) as { content: { text: string }[] };
  assert.equal(JSON.parse(second.content[0]!.text).status, 'coalesced', second.content[0]!.text);
  assert.equal(coder().interrupt_pending, 2);
  await until(() => store.task(a)!.status === 'done');
  const steers = read('steers.txt');
  assert.equal(steers.split('INTERRUPT from the hub:').length - 1, 1, steers); // one notice
  assert.match(steers, /INTERRUPT from the hub:\nthe build is wrong\n\nand the tests agree\n$/);
  assert.match(read('checkpoint.txt'), /before next tool: steer="INTERRUPT from the hub:\\nthe build is wrong\\n\\nand the tests agree"/); // seen before the next tool call
  assert.equal(coder().interrupt_pending, 0);
  await p.close();
});

test('a stopping interrupt ends the turn with the reason; the task stays open, costs no attempt, and goes on', async () => {
  const { cfg, store, tokens, scheduler, coder, slowToolRunning, read, interrupts } = await interruptHub();
  const a = store.createTask({ title: 'loop', spec: 'CHECKPOINT-LOOP', role: 'coder', createdBy: 'human' });
  await until(() => read('loop.txt').length > 0);
  const p = await client(cfg.port, tokens.of('planner'));
  const r = await p.callTool({ name: 'interrupt', arguments: { to: 'coder', text: 'the human wants a word', stop: true } }) as { content: { text: string }[] };
  assert.equal(JSON.parse(r.content[0]!.text).status, 'pending', r.content[0]!.text);
  await until(() => store.task(a)!.status === 'done');
  await p.close();
  assert.ok(interrupts().some((s) => /turn stopped by an interrupt on task/.test(s)), interrupts().join('\n'));
  assert.equal(store.task(a)!.summary, 'went on after the interrupt');
  assert.equal(store.task(a)!.attempts, 0, 'an interrupt is not a failed attempt');
  const calls = read('loop.txt').trimEnd().split('\n').filter(Boolean).length;
  assert.ok(calls <= 2, `the loop went on for ${calls} calls after the interrupt`); // at most the call in flight
  await until(() => coder().member_state === 'idle');
});

test('an interrupt for an agent that is not in a turn is queued, and read at its next turn', async () => {
  const { cfg, store, tokens, scheduler, interrupts } = await interruptHub();
  const p = await client(cfg.port, tokens.of('planner'));
  const r = await p.callTool({ name: 'interrupt', arguments: { to: 'coder', text: 'when you wake up' } }) as { content: { text: string }[] };
  assert.equal(JSON.parse(r.content[0]!.text).status, 'queued', r.content[0]!.text);
  const human = await p.callTool({ name: 'interrupt', arguments: { to: 'human', text: 'hey' } }) as { isError?: boolean; content: { text: string }[] };
  assert.equal(human.isError, true);
  await p.close();
  await until(() => store.turnsLastHour('coder') >= 1 && !store.hasUnread('coder'));
  assert.ok(interrupts().some((s) => /queued: not in a turn/.test(s)));
  await until(() => scheduler.progress().find((x) => x.name === 'coder')!.member_state === 'idle');
  await settle();
});
