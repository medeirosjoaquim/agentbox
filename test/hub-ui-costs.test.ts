// The cost panel (#654, epic #649): the pure render/reducer, and the operator `costs` numbers it paints.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createContext, runInContext } from 'node:vm';
import { test, hub, agent, finishFile, assert } from './hub-helpers.ts';
import { operator } from '../hub/operator.ts';

// The 20-line stub of the shell registry (#650): the panel is a plain script that only needs window.agentboxUI.register.
const registry = new Map<string, any>();
const sandbox: Record<string, unknown> = { console };
sandbox.window = { agentboxUI: { register: (id: string, panel: unknown) => registry.set(id, panel) } };
createContext(sandbox);
runInContext(readFileSync(fileURLToPath(new URL('../hub/ui/costs.js', import.meta.url)), 'utf8'), sandbox);
const panel = registry.get('costs')!;

const DATA = {
  generated_at: 1,
  total: { calls: 3, tokens_in: 1_500, tokens_out: 500, cost_usd: 0.002, unpriced: 1 },
  run: { cost: { used: 0.002, limit: 0.001, unpriced_calls: 1 } },
  members: [
    { name: 'coder', team: 'core', calls: 2, unpriced: 0, tokens_in: 1_000, tokens_out: 500, cost_usd: 0.002, turns: 1, turn_limit: null, cost_limit: 0.001, paused: null },
    { name: 'reviewer', team: null, calls: 1, unpriced: 1, tokens_in: 500, tokens_out: 0, cost_usd: null, turns: 0, turn_limit: null, cost_limit: null, paused: null },
  ],
  teams: [{ team: 'core', members: 1, tokens_in: 1_000, tokens_out: 500, cost_usd: 0.002, cost_limit: null, turns: 1, turn_limit: null }],
  tasks: [{ id: 7, title: 'fix', calls: 3, tokens_in: 1_500, tokens_out: 500, cost_usd: null, unpriced: 1 }],
};

test('the cost panel shows the hub totals, flags unpriced calls, and names an overrun on a red bar', () => {
  const html = panel.render({ data: DATA, error: null, dirty: false, lastSeq: 0 });
  assert.match(html, /3 calls, 2,000 tokens, \$0\.002000 <span class="unpriced">\(1 unpriced\)<\/span>/);
  // The member over its limit is a red row that names it; the run bar is over too.
  assert.match(html, /<tr class="over"><td>coder <span class="over-tag">OVER<\/span>/);
  assert.match(html, /over budget: run \(\$0\.002000 of \$0\.001000\)/);
  assert.match(html, /data-over="true"/);
  // An unpriced call's spend is unknown, never free.
  assert.match(html, /unknown <span class="unpriced">\(1 unpriced\)<\/span>/);
  assert.equal(panel.render({ data: null, error: 'no hub', dirty: false, lastSeq: 0 }), '<div class="panel panel-error">costs: no hub</div>');
});

test('the cost panel refreshes on a metering event and keeps the last sequence otherwise', () => {
  assert.equal(panel.initial().dirty, true); // nothing loaded yet: the first paint fetches
  const loaded = { ...panel.initial(), dirty: false };
  const quiet = panel.applyEvent(loaded, { seq: 3, kind: 'bus.alert' });
  assert.equal(quiet.dirty, false);
  assert.equal(quiet.lastSeq, 3);
  const live = panel.applyEvent(quiet, { seq: 4, kind: 'call' });
  assert.equal(live.dirty, true);
  assert.equal(live.lastSeq, 4);
  assert.equal(live.data, loaded.data);
});

test('the operator costs command sums the recorded calls, flags the unpriced one, and an overrun names the member', async () => {
  const { cfg, store, scheduler } = await hub({ agents: [agent('coder'), agent('reviewer')], prices: { 'm-mini': { input: 1, output: 1 } } });
  store.setMemberBudget('coder', undefined, 0.000001); // a micro-dollar: any priced call is over it
  scheduler.meter.record('coder', null, { model: 'm-mini', tokens_in: 1_000_000, tokens_out: 1_000_000 }); // $2
  scheduler.meter.record('reviewer', null, { model: 'nomodel', tokens_in: 10, tokens_out: 10 }); // no price: unpriced
  const data = await operator(cfg, 'costs', {});
  assert.equal(data.total.calls, 2);
  assert.ok(Math.abs(data.total.cost_usd - 2) < 1e-9, `total cost ${data.total.cost_usd}`);
  assert.equal(data.total.unpriced, 1);
  assert.equal(data.total.tokens_in, 1_000_010);
  assert.equal(data.members.find((m) => m.name === 'coder')!.cost_limit, 0.000001);
  assert.equal(data.members.find((m) => m.name === 'reviewer')!.unpriced, 1);
  // The panel paints what the hub summed: the overrun names coder, the unpriced call reads unknown.
  const html = panel.render({ data, error: null, dirty: false, lastSeq: 0 });
  assert.match(html, /2 calls, 2,000,020 tokens, \$2\.000000 <span class="unpriced">\(1 unpriced\)<\/span>/);
  assert.match(html, /over budget: coder \(\$2\.000000 of \$0\.000001\)/);
  assert.match(html, /<tr class="over"><td>coder <span class="over-tag">OVER<\/span>/);
  assert.match(html, /unknown <span class="unpriced">\(1 unpriced\)<\/span>/);
});

finishFile();
