// The watchdog (#576, AMP-4): reports on spend, latency, stalls and retry storms; one alert per incident on
// ch:ops-alerts; pauses the member with the reason on the board; its tools for the watchdog member only.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ALERTS, incidentsOf, watchdogReport, Watchdog } from '../hub/watchdog.ts';
import { boardFrom, boardText } from '../hub/board.ts';
import { parseConfig } from '../hub/config.ts';
import { Store } from '../hub/store.ts';
import { agent, assert, test, finishFile, hub, client, fake } from './hub-helpers.ts';

const call = (agent: string, latency_ms: number, cost_usd: number | null, tokens = 100) =>
  ({ budget_id: 1, agent, task_id: null, model: 'm', tokens_in: tokens, tokens_out: tokens, latency_ms, cost_usd, priced: (cost_usd === null ? 0 : 1) as 0 | 1, raw_path: null, status: 'ok' });

test('the report gives spend per member and team, latency percentiles, stalled members and retry storms; the incidents follow', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wd-'));
  const cfg = parseConfig({ agents: [agent('a'), agent('b')], watchdog: { stallMs: 1000, retryStorm: 3, retryWindowMs: 60_000 } });
  const store = new Store(join(dir, 'hub.db'));
  store.openBudget({ turns: 10, timeMs: null, cost: null });
  store.setMemberBudget('a', undefined, 1);
  for (const c of [call('a', 100, 0.3), call('a', 300, 0.9), call('a', 500, 0.9), call('b', 50, null)]) store.recordCall(c as never);
  for (const n of ['a', 'b']) store.registerAgent(n);
  store.setActivity('a', 'acp: x');
  store.setActivity('b', 'acp: y');
  const t = store.createTask({ title: 't', spec: 's', role: 'a', createdBy: 'human' });
  store.claim('b', 'a');
  for (let i = 0; i < 3; i++) store.event('retry', 'b', `task ${t} still open, attempt ${i + 1}`);
  const now = Date.now() + 5000;
  const r = watchdogReport(store, cfg, cfg.watchdog, now);
  const a = r.members.find((m) => m.name === 'a')!, b = r.members.find((m) => m.name === 'b')!;
  assert.deepEqual([a.tokens_in, a.cost_usd, a.priced, a.unpriced, a.latency_p50_ms, a.latency_p95_ms], [300, 2.1, 3, 0, 300, 500]);
  assert.ok(a.quiet_ms! >= 5000 && a.quiet_ms! < 6000, String(a.quiet_ms)); // five seconds past its last event
  assert.deepEqual([b.cost_usd, b.priced, b.unpriced, b.latency_p50_ms, b.task], [null, 0, 1, 50, t]);
  assert.deepEqual(incidentsOf(r, cfg.watchdog).map((i) => [i.kind, i.member, i.key]), [['budget', 'a', 'budget:cost:a'], ['stall', 'b', `stall:b:${t}`], ['retry-storm', 'b', `retry-storm:${t}`]]);
  assert.match(incidentsOf(r, cfg.watchdog)[0]!.evidence, /a spent 2\.1000 USD of its limit 1/);
  // No task, no stall; a member under its limit is not an incident.
  store.finish(t, 'done', 'ok', null, 'done');
  store.setMemberBudget('a', undefined, 5);
  assert.deepEqual(incidentsOf(watchdogReport(store, cfg, cfg.watchdog, now), cfg.watchdog).map((i) => i.kind), ['retry-storm']);
});

test('the watchdog announces once per incident, not once per tick, pauses the stalled member with the reason on the board, and re-offers its task', async () => {
  const { cfg, store, scheduler } = await hub({ watchdog: { stallMs: 400 }, tickMs: 20, maxAttempts: 1, agents: [agent('coder'), agent('spender', { spec: 'LEAD-ok' }), agent('watchdog', { role: 'watchdog', command: fake })] });
  const a = store.createTask({ title: 'hang', spec: 'HANG', role: 'coder', createdBy: 'human' });
  await new Promise((r) => setTimeout(r, 100)); // the coder has its turn and events
  const before = scheduler.watchdog.openIncidents().length;
  assert.equal(before, 0);
  const key = `stall:coder:${a}`;
  const posts = () => (store.room(ALERTS) ? store.history(ALERTS, 'watchdog') : []).filter((m) => m.body.startsWith('ALERT'));
  // Announced once, as the watchdog member, and the member paused with the reason on the board.
  const until_ = async (cond: () => boolean) => { for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 25)); assert.ok(cond(), 'timed out'); };
  await until_(() => posts().length === 1);
  assert.match(posts()[0]!.body, new RegExp(`ALERT stall \\[stall:coder:${a}\\]: coder has had task ${a} for \\d+ s without an event`));
  assert.equal(posts()[0]!.author, 'watchdog'); // the watchdog member, not the hub
  assert.equal(store.isPaused('coder'), true);
  assert.match(store.pauseReason('coder')!, /watchdog: coder has had task/);
  assert.match(boardText(boardFrom(store, cfg)), /PAUSED \(1\)\n {2}coder: watchdog: coder has had task/);
  // The stalled task is offered again to the others, and the same incident is not announced again while it is open.
  // (the watchdog's help request, or the stale-claim takeover that hands a paused member's task back to the queue)
  assert.ok(store.helpRequests().some((h) => h.task_id === a) || ['ready', 'running'].includes(store.task(a)!.status), `task ${a} is ${store.task(a)!.status}`);
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(posts().length, 1);
  if (scheduler.watchdog.isOpen(key)) assert.equal(posts().length, 1); // still one alert for the same incident
  // A deliberate budget overrun: its own incident, announced once, and the member paused with the reason.
  store.setMemberBudget('spender', undefined, 0.0001);
  store.recordCall({ budget_id: store.currentBudget()!.id, agent: 'spender', task_id: null, model: 'm', tokens_in: 10, tokens_out: 10, latency_ms: 5, cost_usd: 0.5, priced: 1, raw_path: null, status: 1 });
  await new Promise((r) => setTimeout(r, 400));
  assert.ok(scheduler.watchdog.isOpen('budget:cost:spender'));
  assert.match(posts().find((m) => m.body.includes('budget:cost:spender'))!.body, /ALERT budget \[budget:cost:spender\]: spender spent 0\.5000 USD of its limit 0\.0001/);
  assert.equal(posts().length, 2); // one per incident
  assert.match(store.pauseReason('spender')!, /watchdog: spender spent 0\.5000 USD/);
  assert.match(boardText(boardFrom(store, cfg)), /PAUSED \(2\)/);
  assert.equal(cfg.watchdog.enabled, true);
});

test("the watchdog's tools are its alone: an agent with the allow list reads the report and pauses; one without does not see them", async () => {
  const { cfg, tokens, store } = await hub({ agents: [agent('coder'), agent('watchdog', { role: 'watchdog', command: fake, tools: { allow: ['watchdog_report', 'watchdog_pause', 'watchdog_resume', 'watchdog_alert'] } }), agent('plain')] });
  const wd = await client(cfg.port, tokens.of('watchdog'));
  const report = (await wd.callTool({ name: 'watchdog_report', arguments: {} })).content as { text: string }[];
  assert.deepEqual(JSON.parse(report[0]!.text).members.map((m: { name: string }) => m.name).sort(), ['coder', 'plain', 'watchdog']);
  const paused = (await wd.callTool({ name: 'watchdog_pause', arguments: { agent: 'coder', reason: 'spending too much' } })).content as { text: string }[];
  assert.match(paused[0]!.text, /coder is paused: spending too much/);
  assert.match(store.pauseReason('coder')!, /watchdog \(watchdog\): spending too much/);
  const resumed = (await wd.callTool({ name: 'watchdog_resume', arguments: { agent: 'coder' } })).content as { text: string }[];
  assert.match(resumed[0]!.text, /coder is resumed\./);
  assert.equal(store.isPaused('coder'), false);
  const alert = (await wd.callTool({ name: 'watchdog_alert', arguments: { incident: 'budget:plain', evidence: 'plain is over its limit' } })).content as { text: string }[];
  assert.match(alert[0]!.text, /Alerted: plain is over its limit/);
  assert.equal(store.history(ALERTS, 'watchdog').filter((m) => m.body.startsWith('ALERT budget [budget:plain]')).length, 1);
  await wd.close();
  const plain = await client(cfg.port, tokens.of('plain'));
  const refused = await plain.callTool({ name: 'watchdog_report', arguments: {} }).then((r) => ((r.content as { text: string }[])[0]!.text), (e: Error) => e.message);
  assert.match(refused, /not found|Unknown|Invalid/i);
  await plain.close();
});

test('a stalled incident survives a restart: one alert in the channel, listed as open since the first alert', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wd-restart-'));
  const cfg = parseConfig({ agents: [agent('coder'), agent('watchdog', { role: 'watchdog', command: fake })], watchdog: { stallMs: 100 } });
  const store = new Store(join(dir, 'hub.db'));
  store.openBudget({ turns: 10, timeMs: null, cost: null });
  for (const n of ['coder', 'watchdog']) store.registerAgent(n);
  const t = store.createTask({ title: 'hang', spec: 'HANG', role: 'coder', createdBy: 'human' });
  store.claim('coder', 'coder');
  await new Promise((r) => setTimeout(r, 300)); // the claim is older than stallMs: the member is stalled
  const deps = { cfg, store, wc: { ...cfg.watchdog, stallMs: 100 }, pause: async () => {}, resume: () => {}, reoffer: () => {}, author: () => 'watchdog' };
  const wd1 = new Watchdog(deps);
  const r1 = await wd1.tick();
  assert.equal(r1.announced.length, 1);
  assert.equal(r1.announced[0]!.key, `stall:coder:${t}`);
  const firstAlert = store.history('ch:ops-alerts', 'watchdog').find((m) => m.body.startsWith('ALERT stall'))!;
  // A restart: the same database, a new Watchdog with an empty map.
  const wd2 = new Watchdog(deps);
  assert.ok(wd2.isOpen(`stall:coder:${t}`), 'the incident is open after a restart');
  assert.equal(wd2.openIncidents()[0]!.evidence, firstAlert.body.slice(firstAlert.body.indexOf(']') + 2));
  assert.equal(wd2.openIncidents()[0]!.evidence_at, firstAlert.created_at);
  const r2 = await wd2.tick();
  assert.deepEqual(r2.announced, [], 'the still-true incident is not announced again');
  // The stall is over: the incident closes with a CLEAR line, and a later occurrence is a new incident.
  store.setActivity('coder', 'acp: back');
  const r3 = await wd2.tick();
  assert.equal(r3.cleared.length, 1);
  assert.ok(store.history('ch:ops-alerts', 'watchdog').some((m) => m.body === `CLEAR [stall:coder:${t}]`));
  const r4 = await wd2.tick();
  assert.deepEqual(r4.announced, []);
});

test('the report lists restored open incidents with their evidence time (follow-up of #613)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wd-report-'));
  const cfg = parseConfig({ agents: [agent('coder'), agent('watchdog', { role: 'watchdog', command: fake })], watchdog: { stallMs: 100 } });
  const store = new Store(join(dir, 'hub.db'));
  store.openBudget({ turns: 10, timeMs: null, cost: null });
  for (const n of ['coder', 'watchdog']) store.registerAgent(n);
  const t = store.createTask({ title: 'hang', spec: 'HANG', role: 'coder', createdBy: 'human' });
  store.claim('coder', 'coder');
  await new Promise((r) => setTimeout(r, 300));
  const deps = { cfg, store, wc: { ...cfg.watchdog, stallMs: 100 }, pause: async () => {}, resume: () => {}, reoffer: () => {}, author: () => 'watchdog' };
  const wd1 = new Watchdog(deps);
  await wd1.tick();
  const firstAlert = store.history('ch:ops-alerts', 'watchdog').find((m) => m.body.startsWith('ALERT stall'))!;
  // A restart: the report lists the incident as open since its first alert.
  const r = watchdogReport(store, cfg, cfg.watchdog, Date.now());
  const open = r.open.find((i) => i.key === `stall:coder:${t}`);
  assert.ok(open, `no open incident in the report: ${JSON.stringify(r.open)}`);
  assert.equal(open!.evidence, firstAlert.body.slice(firstAlert.body.indexOf(']') + 2));
  assert.equal(open!.evidence_at, firstAlert.created_at);
  // Closed with CLEAR: not open any more.
  const wd2 = new Watchdog(deps);
  store.setActivity('coder', 'acp: back');
  await wd2.tick();
  assert.ok(!watchdogReport(store, cfg, cfg.watchdog, Date.now()).open.some((i) => i.key === `stall:coder:${t}`));
});

finishFile();
