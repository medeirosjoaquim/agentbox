// #617: a durable worker's unfinished runs are reported at open and after every wait, shown on the board and
// per durable member in progress(); an ACP member has no durable pending entry.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DurableAgent } from '../hub/durable.ts';
import { Scheduler } from '../hub/scheduler.ts';
import { Store } from '../hub/store.ts';
import { Tokens } from '../hub/tokens.ts';
import { board, boardText } from '../hub/board.ts';
import { agent, assert, durable, finishFile, parseConfig, scratch, test } from './hub-helpers.ts';

finishFile();

test('two admitted runs show as 2 pending on the board; after both wait it shows none; ACP is not listed', async () => {
  const root = scratch();
  const durableStore = join(root, 'store');
  mkdirSync(durableStore, { recursive: true });
  const oldest = 1_000_000;
  const journal = [
    { e: 'admit', id: 'old-1', conversation: 'c1', prompt: 'old run 1', at: oldest },
    { e: 'admit', id: 'old-2', conversation: 'c1', prompt: 'old run 2', at: oldest + 60_000 },
  ];
  writeFileSync(join(durableStore, 'journal.jsonl'), journal.map((e) => JSON.stringify(e)).join('\n') + '\n');

  const cfg = parseConfig({ agents: [
    agent('coder', { durable: true, command: durable, env: { DURABLE_STORE: durableStore, STEP_LOG: join(root, 'steps.log') } }),
    agent('reviewer'),
  ] });
  const store = new Store(join(root, 'hub.db'));
  const scheduler = new Scheduler(cfg, store, new Tokens(cfg.agents.map((a) => a.name)));
  const worker = new DurableAgent({ argv: durable, env: { DURABLE_STORE: durableStore, STEP_LOG: join(root, 'steps.log') } });
  worker.onPending = (pending, oldestAt) => store.reportDurablePending('coder', pending, oldestAt);
  await worker.initialize();

  assert.deepEqual(store.durablePending('coder') && { pending: store.durablePending('coder')!.pending, oldest_at: store.durablePending('coder')!.oldest_at }, { pending: 2, oldest_at: oldest });
  const workers = cfg.agents.map((a) => ({ name: a.name, role: a.role, state: 'unknown' }));
  const at = oldest + 40 * 60_000;
  const text = boardText(board(store, workers, Object.keys(cfg.harnesses), { stalledMs: cfg.turnTimeoutMs, notes: 20 }, at));
  assert.match(text, /^DURABLE: coder: 2 pending runs \(oldest 40m\)$/m);
  assert.doesNotMatch(text, /DURABLE:.*reviewer/);

  const progress = scheduler.progress();
  assert.equal(progress.find((p) => p.name === 'coder')!.durable_pending, 2);
  assert.equal(progress.find((p) => p.name === 'coder')!.durable_oldest_at, oldest);
  assert.equal('durable_pending' in progress.find((p) => p.name === 'reviewer')!, false);

  assert.equal(await worker.reopen('c1'), true);
  await worker.prompt('anything', 5_000, 'old-1');
  assert.equal(store.durablePending('coder')!.pending, 1);
  await worker.prompt('anything', 5_000, 'old-2');
  assert.equal(store.durablePending('coder'), null);
  assert.doesNotMatch(boardText(board(store, workers, Object.keys(cfg.harnesses), { stalledMs: cfg.turnTimeoutMs, notes: 20 }, at)), /DURABLE:/);
  assert.equal(scheduler.progress().find((p) => p.name === 'coder')!.durable_pending, 0);

  worker.kill();
  store.close();
});
