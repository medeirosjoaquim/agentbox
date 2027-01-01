// #655 (epic #649): the pure parts of the UI-6 blinkenlights panel - ticker rows, keepalive age, the incident
// reducer and dismissal, and SSE frame parsing - plus the mount wiring. The panel is a plain script; a ~20-line stub
// of the #650 registry captures what it registers, and a small fake DOM drives mount without a browser.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { assert, finishFile, test } from './hub-helpers.ts';

const source = readFileSync(fileURLToPath(new URL('../hub/ui/blinkenlights.js', import.meta.url)), 'utf8');
/** Values come from the vm realm; normalize them so node:assert/strict compares by value, not by prototype. */
const j = (x: unknown) => JSON.parse(JSON.stringify(x));

type Sandbox = Record<string, any>;
type Panel = Record<string, any>;

/** Run the panel script with a stub registry and return the panel it registered. */
const load = (extra: Sandbox = {}) => {
  const sandbox: Sandbox = { console, ...extra };
  sandbox.window = { agentboxUI: { register: (id: string, panel: Panel) => { sandbox.registered = { id, panel }; } }, ...(extra.window ?? {}) };
  runInNewContext(source, sandbox);
  return { panel: sandbox.__agentboxBlinkenlights as Panel, registered: sandbox.registered as { id: string; panel: Panel } };
};

const STREAM_ITEM = (over: Record<string, unknown>) => ({ seq: 1, at: 1000, kind: 'delivery', member: 'coder', task: null, text: 'hi', ...over });

test('the panel registers once under the contract id and order', () => {
  const { panel, registered } = load();
  assert.equal(registered.id, 'blinkenlights');
  assert.equal(registered.panel, panel);
  assert.equal(panel.title, 'Blinkenlights');
  assert.equal(typeof panel.mount, 'function');
  assert.equal(panel.order, 60);
});

test('a ticker row carries seq, kind, member, task and a one-line summary', () => {
  const { panel } = load();
  assert.deepEqual(j(panel.tickerLine(STREAM_ITEM({ seq: 7, at: 42, kind: 'delivery', member: 'coder', task: 3, text: 'a\n b\tc ' }))),
    { seq: 7, at: 42, kind: 'delivery', member: 'coder', task: 3, summary: 'a b c' });
  assert.equal(panel.tickerLine({ kind: 'turn' }).member, 'hub'); // no member is the hub
});

test('keepalive age counts up while idle and turns stale past 20 s', () => {
  const { panel } = load();
  assert.deepEqual(j(panel.keepaliveAge(1000, 1000)), { ms: 0, seconds: 0, stale: false, label: '0s' });
  assert.equal(panel.keepaliveAge(12_500, 1000).label, '11s');
  assert.equal(panel.keepaliveAge(21_000, 1000).stale, false); // exactly 20 s is not stale
  assert.equal(panel.keepaliveAge(21_001, 1000).stale, true); // one ms past it is
});

test('two escalations appear once each in the alert list, with their ages', () => {
  const { panel } = load();
  const T = 1_000_000;
  let state = { open: {}, seen: {}, order: [] as string[] };
  state = panel.reduceIncidents(state, STREAM_ITEM({ seq: 1, at: T, kind: 'escalate', member: 'coder', task: 7, text: 'task 7 waited 5m for the human: parked' }));
  state = panel.reduceIncidents(state, STREAM_ITEM({ seq: 2, at: T + 60_000, kind: 'escalate', member: 'reviewer', task: 9, text: 'task 9 waited 5m for the human: re-offered' }));
  state = panel.reduceIncidents(state, STREAM_ITEM({ seq: 3, at: T + 61_000, kind: 'escalate', member: 'coder', task: 7, text: 'the same incident again' }));
  state = panel.reduceIncidents(state, STREAM_ITEM({ seq: 4, at: T + 62_000, kind: 'turn', member: 'coder', task: 7, text: 'not an alert' }));

  const rows = panel.alertRows(state, T + 125_000);
  assert.equal(rows.length, 2, 'one row per incident, never two for a repeat');
  assert.deepEqual(j(rows.map((r: any) => r.key)), ['escalate:9', 'escalate:7']); // newest first
  assert.deepEqual(j(rows.map((r: any) => r.age)), ['65s', '125s']);
  assert.deepEqual(j(rows.map((r: any) => r.member)), ['reviewer', 'coder']);
  // A stuck-queue alert opens from a bus.alert and its bus.clear closes it; the two escalations stay.
  state = panel.reduceIncidents(state, STREAM_ITEM({ seq: 5, at: T + 130_000, kind: 'bus.alert', member: 'reviewer', text: 'bus.alert: member reviewer: 12 unread, oldest 5m' }));
  assert.equal(panel.alertRows(state, T + 130_000).length, 3);
  state = panel.reduceIncidents(state, STREAM_ITEM({ seq: 6, at: T + 131_000, kind: 'bus.clear', member: null, text: 'bus.clear: member reviewer caught up (0 unread)' }));
  assert.deepEqual(j(panel.alertRows(state, T + 131_000).map((r: any) => r.key)), ['escalate:9', 'escalate:7']);
});

test('dismissing marks an incident seen and records a ui.dismiss event, never deleting it', () => {
  const { panel } = load();
  const T = 1_000_000;
  let state = { open: {}, seen: {}, order: [] as string[] };
  state = panel.reduceIncidents(state, STREAM_ITEM({ seq: 1, at: T, kind: 'bus.alert', member: 'reviewer', text: 'bus.alert: member reviewer: 12 unread, oldest 5m' }));
  state = panel.reduceIncidents(state, STREAM_ITEM({ seq: 2, at: T, kind: 'escalate', member: 'coder', task: 4, text: 'task 4 waited' }));
  assert.deepEqual(j(panel.alertRows(state, T).map((r: any) => r.key)), ['stuck:member:reviewer', 'escalate:4']);

  const out = panel.dismissIncident(state, 'stuck:member:reviewer', T + 5000);
  assert.deepEqual(j(out.event), { seq: null, at: T + 5000, kind: 'ui.dismiss', member: 'human', task: null, text: 'dismissed alert stuck:member:reviewer' });
  const rows = panel.alertRows(out.state, T + 5000);
  assert.equal(rows.length, 2, 'dismissing never deletes');
  const dismissed = rows.find((r: any) => r.key === 'stuck:member:reviewer')!;
  assert.equal(dismissed.seen, true);
  assert.equal(dismissed.seenAt, T + 5000);
});

test('watchdog ALERT/CLEAR pairs and bus alerts map to their incident keys', () => {
  const { panel } = load();
  assert.equal(panel.incidentFromEvent(STREAM_ITEM({ kind: 'delivery', text: 'ch:ops-alerts: ALERT stall [t7]: no turn for 120s' })).key, 'watchdog:t7');
  assert.equal(panel.incidentFromEvent(STREAM_ITEM({ kind: 'delivery', text: 'ch:ops-alerts: ALERT budget [b2]: over 5 USD' })).kind, 'budget');
  assert.equal(panel.clearedKey(STREAM_ITEM({ kind: 'delivery', text: 'ch:ops-alerts: CLEAR [t7]' })), 'watchdog:t7');
  assert.equal(panel.clearedKey(STREAM_ITEM({ kind: 'bus.clear', text: 'bus.clear: member coder caught up (0 unread)' })), 'stuck:member:coder');
  assert.equal(panel.incidentFromEvent(STREAM_ITEM({ kind: 'turn', text: 'not an alert' })), null);
});

test('SSE frames parse to ready, keepalive and event items', () => {
  const { panel } = load();
  assert.deepEqual(j(panel.sseMessage('event: ready\ndata: {"last_seq":41}')), { type: 'ready', lastSeq: 41 });
  assert.deepEqual(j(panel.sseMessage(': keepalive 41')), { type: 'keepalive', seq: 41 });
  assert.deepEqual(j(panel.sseMessage('id: 42\ndata: {"seq":42,"at":5,"kind":"delivery","member":"coder","task":null,"text":"hi"}')),
    { type: 'event', item: { seq: 42, at: 5, kind: 'delivery', member: 'coder', task: null, text: 'hi' } });
  assert.deepEqual(j(panel.parseSseFrame('id: 7\nevent: message\ndata: {"a":1}\ndata: {"b":2}')),
    { event: 'message', data: '{"a":1}\n{"b":2}', id: '7', comment: null });
});

// --- mount: a fake DOM drives the wiring (the shell provides this DOM in the browser) ---

const fakeNode = (): any => {
  const listeners: Record<string, Array<(ev: any) => void>> = {};
  const node: any = {
    innerHTML: '', textContent: '', className: '', checked: false, attrs: {} as Record<string, string>, children: {} as Record<string, any>,
    querySelector(sel: string) { return (node.children[sel] ??= fakeNode()); },
    addEventListener(type: string, fn: (ev: any) => void) { (listeners[type] ??= []).push(fn); },
    fire(type: string, ev: any) { for (const fn of listeners[type] ?? []) fn(ev); },
    getAttribute(name: string) { return node.attrs[name] ?? null; },
  };
  return node;
};

test('mount streams events into the ticker, records a dismissal and ages the keepalive', () => {
  let now = 1_000_000;
  const intervals: Array<() => void> = [];
  const { panel } = load({
    Date: { now: () => now },
    setInterval: (fn: () => void) => { intervals.push(fn); return 1; },
    localStorage: { getItem: () => null, setItem: () => {} },
    window: { Notification: { permission: 'denied' } },
  });
  const handlers: Record<string, (arg?: any) => void> = {};
  const recorded: any[] = [];
  const el = fakeNode();
  panel.mount(el, { events: [], stream: { seq: 0, on: (t: string, fn: (a?: any) => void) => { handlers[t] = fn; } }, recordEvent: (e: any) => recorded.push(e), fetchJSON: async () => ({}) });

  handlers.ready!({ last_seq: 3 });
  assert.match(el.children['.blink-conn'].textContent, /connected/);

  handlers.event!(STREAM_ITEM({ seq: 4, at: now, kind: 'escalate', member: 'coder', task: 7, text: 'task 7 waited for the human' }));
  handlers.event!(STREAM_ITEM({ seq: 5, at: now, kind: 'delivery', member: 'reviewer', task: null, text: 'a message' }));
  assert.match(el.children['.blink-ticker'].innerHTML, /escalate/);
  assert.match(el.children['.blink-ticker'].innerHTML, /a message/);
  assert.match(el.children['.blink-alerts'].innerHTML, /data-key="escalate:7"/);

  const row = { getAttribute: () => 'escalate:7' };
  const button = { closest: () => row };
  el.children['.blink-alerts'].fire('click', { target: { closest: (s: string) => (s === 'button.dismiss' ? button : null) } });
  assert.equal(recorded.length, 1, 'the dismissal is recorded as an event');
  assert.equal(recorded[0].kind, 'ui.dismiss');
  assert.match(el.children['.blink-alerts'].innerHTML, /data-key="escalate:7"/, 'the alert is not deleted');

  now += 21_000;
  intervals[0]!();
  assert.match(el.children['.blink-keep'].className, /stale/, 'the keepalive goes stale while idle');
  assert.match(el.children['.blink-keep'].textContent, /21s/);
});

test('connect then backlog fills the ticker and alerts after the page opens late', async () => {
  const now = 1_000_000;
  const { panel } = load({
    Date: { now: () => now },
    setInterval: () => 1,
    localStorage: { getItem: () => null, setItem: () => {} },
    window: { Notification: { permission: 'denied' } },
  });
  const handlers: Record<string, (arg?: any) => void> = {};
  const backlog = [
    STREAM_ITEM({ seq: 1, at: now - 5000, kind: 'delivery', member: 'coder', text: 'old message' }),
    STREAM_ITEM({ seq: 2, at: now - 4000, kind: 'escalate', member: 'coder', task: 7, text: 'task 7 waited for the human' }),
  ];
  const stream = {
    connected: false,
    seq: 0,
    on(type: string, fn: (arg?: any) => void) { handlers[type] = fn; return () => {}; },
    backlog: async (since: number) => { assert.equal(since, 0); return backlog; },
  };
  const el = fakeNode();
  panel.mount(el, { events: [], stream, recordEvent: () => {}, fetchJSON: async () => ({}) });
  assert.match(el.children['.blink-conn'].textContent, /connecting/);

  (stream as { connected: boolean }).connected = true;
  stream.seq = 2;
  handlers.connect!({});
  await new Promise((r) => setTimeout(r, 0));
  assert.match(el.children['.blink-conn'].textContent, /connected seq=2/);
  assert.match(el.children['.blink-ticker'].innerHTML, /old message/);
  assert.match(el.children['.blink-alerts'].innerHTML, /data-key="escalate:7"/);
});

finishFile();
