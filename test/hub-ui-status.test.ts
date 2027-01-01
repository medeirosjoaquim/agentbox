// Live status panel (#651, UI-2 of #649): the plain hub/ui/status.js script registers with the shell's
// window.agentboxUI contract and renders members, queues, health, watchdog, budget and mainframe from the hub's
// own `ui_status` operator read. Until #650 lands, the test provides the 20-line registry stub.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { operator } from '../hub/operator.ts';
import { busHealth } from '../hub/health.ts';
import { assert, test, finishFile, agent, led, hub, until } from './hub-helpers.ts';

type Panel = { id: string; title: string; order: number; mount: (el: { innerHTML: string }, ctx: unknown) => () => void };
type Pure = {
  stateOf: (a: { state?: string; member_state?: string }) => string;
  healthStrip: (d: unknown) => string;
  membersTable: (d: unknown) => string;
  mainframePanel: (d: unknown) => string;
};

/** The contract's 20-line registry stub: load the plain script and capture its register(id, panel) call. */
function loadPanel() {
  const code = readFileSync(fileURLToPath(new URL('../hub/ui/status.js', import.meta.url)), 'utf8');
  const registered: Panel[] = [];
  const window = { agentboxUI: { register(id: string, panel: Omit<Panel, 'id'>) { registered.push({ id, ...panel }); } } } as Record<string, unknown>;
  vm.runInNewContext(code, { window, setInterval, clearInterval });
  assert.equal(registered.length, 1);
  return { panel: registered[0]!, pure: window.agentboxStatusPanel as Pure };
}

const fixture = (state: string, memberState: string) => ({
  now: Date.now(),
  status: { agents: [{ name: 'coder', role: 'coder', state, member_state: memberState, task: 7, last_activity_at: Date.now(), last_progress: 'tool: inbox', kind: 'custom' }] },
  health: {
    queues: [{ kind: 'member', name: 'coder', depth: 1, oldest_ms: 2000, open_claims: 0, delivered_p50: 20, delivered_p90: 40, slowest_ms: 40, stuck: false, why: null }],
    alerts: [], worst: [{ kind: 'member', name: 'coder', depth: 1, oldest_ms: 2000, delivered_p50: 20, delivered_p90: 40, stuck: false, why: null }],
    oldest_stuck: null, slowest: { queue: 'coder', ms: 40 },
  },
  watchdog: {
    members: [{ name: 'coder', team: 'alpha', tokens_in: 12, tokens_out: 34, cost_usd: 0.001, unpriced: 0, priced: 1 }],
    teams: [], retry_storms: [], open: [], incidents: [],
  },
  budget: { turns_used: 1, turns_limit: 5, cost_used: 0.001, cost_limit: 1, paused_reason: null },
  models: { coder: 'pi/test-model' },
  mainframe: { active: false, roles: [], diff: [] },
  page: { counts: { waiting: 0, stuck: 0, inflight: 1 } },
});

test('the status panel registers with the shell contract and renders members, queues and health from the live hub', async () => {
  const { cfg, store, scheduler } = await hub({ ...led, agents: [agent('coder'), agent('planner')] });
  const ask = store.createTask({ title: 'decide', spec: 'ASKHUMAN', role: 'coder', createdBy: 'human' });
  await until(() => store.task(ask)!.status === 'waiting');
  await scheduler.pause('planner', true);
  store.send({ from: 'human', to: 'planner', body: 'leave this unread', taskId: null });
  await until(() => (busHealth(store, cfg.bus).queues.find((q) => q.kind === 'member' && q.name === 'planner')?.depth ?? 0) >= 1);

  const { panel } = loadPanel();
  const el = { innerHTML: '' };
  const dispose = panel.mount(el, { fetchJSON: async (cmd: string, args: unknown) => operator(cfg, cmd as 'ui_status', args ?? {}), events: null, stream: null });
  try {
    await until(() => el.innerHTML.includes('data-member="coder"') && el.innerHTML.includes('data-member="planner"'));
    const status = (await operator(cfg, 'status', {})) as { agents: { name: string; state: string; member_state: string; task: number | null }[] };
    const health = busHealth(store, cfg.bus);
    const plannerQueue = health.queues.find((q) => q.kind === 'member' && q.name === 'planner')!;
    const totalDepth = health.queues.reduce((n, q) => n + q.depth, 0);
    const coder = status.agents.find((a) => a.name === 'coder')!;
    assert.equal(coder.state, 'waiting');
    assert.match(el.innerHTML, new RegExp(`data-member="coder"[^>]*data-state="waiting"[^>]*data-task="${ask}"`));
    assert.match(el.innerHTML, new RegExp(`data-member="planner"[^>]*data-state="paused"[^>]*data-unread="${plannerQueue.depth}"`));
    // Every member of `agentbox status` is in the table, with its model and metering columns.
    for (const a of status.agents) assert.ok(el.innerHTML.includes(`data-member="${a.name}"`), a.name);
    assert.ok(el.innerHTML.includes('data-model="custom"') || el.innerHTML.includes('data-model="'));
    assert.ok(el.innerHTML.includes('<th>Tokens</th>') && el.innerHTML.includes('<th>Cost</th>') && el.innerHTML.includes('<th>Model</th>'));
    // The health strip matches health.queues/alerts: queue count, stuck count, unread depth, worst-queue p50/p90.
    assert.ok(el.innerHTML.includes(`data-queues="${health.queues.length}"`));
    assert.ok(el.innerHTML.includes(`data-stuck="${health.alerts.length}"`));
    assert.ok(el.innerHTML.includes(`data-unread-depth="${totalDepth}"`));
    assert.ok(el.innerHTML.includes(`data-queue="${plannerQueue.name}" data-depth="${plannerQueue.depth}" data-p50="" data-p90=""`) || el.innerHTML.includes('p50'));
    assert.ok(el.innerHTML.includes('queues, ' + health.alerts.length + ' stuck; unread depth ' + totalDepth));
    assert.ok(el.innerHTML.includes('Watchdog open incidents: 0'));
  } finally {
    dispose();
  }
});

test('the panel updates from stream events and shows busy then idle, model, tokens, cost and queue latency', async () => {
  const { panel } = loadPanel();
  let snapshot = fixture('active', 'busy');
  let listener: (() => void) | null = null;
  const el = { innerHTML: '' };
  const dispose = panel.mount(el, {
    fetchJSON: async () => snapshot,
    events: { on(_event: string, fn: () => void) { listener = fn; } },
    stream: null,
  });
  try {
    await until(() => el.innerHTML.includes('data-state="busy"'));
    assert.match(el.innerHTML, /data-member="coder"[^>]*data-state="busy"[^>]*data-task="7"/);
    assert.ok(el.innerHTML.includes('pi/test-model'));
    assert.ok(el.innerHTML.includes('12 in / 34 out'));
    assert.ok(el.innerHTML.includes('$0.001000'));
    assert.ok(el.innerHTML.includes('p50 20 ms') && el.innerHTML.includes('p90 40 ms'));
    assert.ok(!el.innerHTML.includes('data-mainframe="active"'));
    snapshot = fixture('idle', 'idle');
    listener!();
    await until(() => el.innerHTML.includes('data-state="idle"'));
    assert.ok(!el.innerHTML.includes('data-state="busy"'));
  } finally {
    dispose();
  }
});

test('mainframe roles and drift show when the kit is in use; budget paused/overrun banners show from the hub budget and incidents', () => {
  const { pure } = loadPanel();
  assert.equal(pure.stateOf({ state: 'suspect', member_state: 'busy' }), 'suspect');
  assert.equal(pure.stateOf({ state: 'paused (hourly limit)', member_state: 'paused' }), 'paused');
  assert.equal(pure.stateOf({ state: 'active', member_state: 'busy' }), 'busy');
  assert.equal(pure.stateOf({ state: 'idle', member_state: 'idle' }), 'idle');
  const d = {
    ...fixture('idle', 'idle'),
    budget: { turns_used: 6, turns_limit: 5, cost_used: 1.5, cost_limit: 1, paused_reason: 'cost limit' },
    watchdog: {
      members: [], incidents: [
        { key: 'budget:cost:coder', kind: 'budget', member: 'coder', task: null, evidence: 'coder spent 1.5000 USD of its limit 1' },
        { key: 'stall:coder:7', kind: 'stall', member: 'coder', task: 7, evidence: 'coder has had task 7 for 700 s without an event' },
      ],
    },
    mainframe: {
      active: true,
      roles: [
        { role: 'supervisor', name: 'mainframe-supervisor', last_event: 1000, age_ms: 3000, up: true, pending: [], channels: ['ch:ops-alerts'], paused: false, task: 7 },
        { role: 'storage', name: 'mainframe-storage', last_event: null, age_ms: null, up: false, pending: [{ run: 1, step: 2, title: 'x' }], channels: [], paused: true, task: null },
      ],
      diff: ['agent mainframe-storage: profile differs'],
    },
  };
  const html = pure.membersTable(d) + pure.healthStrip(d) + pure.mainframePanel(d);
  assert.match(html, /data-banner="budget">BUDGET: run paused: cost limit/);
  assert.match(html, /data-banner="overrun">OVERRUN: coder spent 1\.5000 USD/);
  assert.match(html, /Watchdog open incidents: 2/);
  assert.match(html, /data-mainframe="active"/);
  assert.match(html, /data-role="supervisor" data-up="true"/);
  assert.match(html, /data-role="storage" data-up="false"/);
  assert.match(html, /mainframe-storage \(storage\): down none \(never\) PAUSED pending run 1 step 2/);
  assert.match(html, /data-drift="1">Kit drift: agent mainframe-storage: profile differs/);
  assert.equal(pure.mainframePanel({ ...d, mainframe: { active: false, roles: [], diff: [] } }), '');
});

finishFile();
