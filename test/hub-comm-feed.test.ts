// UI-3 (#652, epic #649): the pure parts of hub/ui/comm-feed.js, with the #650 registry contract stubbed (below).
// No hub is started: this runs render/parse/reduce/filter logic in node, one file, one slot.
import { test } from 'node:test';
import assert from 'node:assert/strict';

// The #650 registry contract, stubbed: define `window.agentboxUI` before the panel loads, so its on-load
// `window.agentboxUI.register(...)` call is captured (the shell does this for real).
const registrations: { id: string; def: { title: string; order: number; mount: unknown } }[] = [];
(globalThis as unknown as { window: unknown }).window = {
  agentboxUI: { register: (id: string, def: { title: string; order: number; mount: unknown }) => registrations.push({ id, def }) },
};
const ui = await import('../hub/ui/comm-feed.js');

const item = (seq: number, at: number, kind: string, member: string, text: string, task: number | null = null) =>
  ({ seq, at, kind, member, task, text });

test('the panel registers itself with the shell registry on load (#650 contract)', () => {
  assert.equal(registrations.length, 1, 'registered once');
  assert.equal(registrations[0]!.id, 'comm-feed');
  assert.equal(registrations[0]!.def.title, 'Communications');
  assert.equal(typeof registrations[0]!.def.order, 'number');
  assert.equal(typeof registrations[0]!.def.mount, 'function');
});

test('stream parsing: data events, multi-line data, and junk are handled', () => {
  const items = ui.parseStreamChunk([
    ': keepalive', '',
    `data: {"seq":1,"at":1000,"kind":"delivery","member":"human","task":null,"text":"to a: hi"}`,
    '',
    'data: {"seq":2,', // one event split over two data lines
    'data: "at":2000,"kind":"claim","member":"coder","task":7,"text":"task 7 (coder) claimed"}', '',
    ': ping', '',
  ].join('\n'));
  assert.deepEqual(items.map((e) => e.seq), [1, 2]);
  assert.equal(ui.parseStreamLine(': keepalive'), null);
  assert.equal(ui.parseStreamLine('event: x'), null);
  assert.equal(ui.parseStreamLine('data: not json'), null);
  assert.equal(ui.parseStreamLine('data: {"nope":1}'), null);
});

test('a channel post to three subscribers and a direct message become the expected rows', () => {
  let s = ui.feedState();
  let seq = 1;
  for (const m of ['ann', 'bo', 'cy']) s = ui.feedReducer(s, item(seq++, 1000 + seq, 'delivery', 'human', `to ${m} (channel ch-general): standup at ten`));
  s = ui.feedReducer(s, item(seq++, 2000, 'delivery', 'human', 'to dana: direct'));

  assert.equal(s.rows.length, 4);
  assert.deepEqual(s.rows.map((r) => r.channel), ['ch-general', 'ch-general', 'ch-general', null]);
  assert.deepEqual(s.rows.map((r) => r.thread), [false, true, true, false], 'consecutive same-channel rows collapse');
  const th = ui.threads(s.rows);
  assert.equal(th.length, 2);
  assert.deepEqual({ channel: th[0]!.channel, n: th[0]!.rows.length }, { channel: 'ch-general', n: 3 });
  assert.equal(th[1]!.channel, null);
});

test('filtering by one member leaves only its mail (sender or recipient), and by channel/kind/text', () => {
  let s = ui.feedState();
  s = ui.feedReducer(s, item(1, 1000, 'delivery', 'human', 'to ann (channel ch-general): one'));
  s = ui.feedReducer(s, item(2, 2000, 'delivery', 'human', 'to bo (channel ch-general): two'));
  s = ui.feedReducer(s, item(3, 3000, 'delivery', 'human', 'to ann: three'));
  assert.deepEqual(ui.filterFeed(s.rows, { member: 'ann' }).map((r) => r.seq), [1, 3]);
  assert.deepEqual(ui.filterFeed(s.rows, { channel: 'ch-general' }).map((r) => r.seq), [1, 2]);
  assert.deepEqual(ui.filterFeed(s.rows, { kind: 'delivery' }).length, 3);
  assert.deepEqual(ui.filterFeed(s.rows, { text: 'three' }).map((r) => r.seq), [3]);
});

test('replay from seq N reproduces the same rows in order, and a verdict links to its claim', () => {
  let s = ui.feedState();
  s = ui.feedReducer(s, item(5, 1000, 'claim', 'coder', 'task 7 (coder) claimed', 7));
  s = ui.feedReducer(s, item(9, 2000, 'verdict', 'reviewer', 'PR 1 VERDICT: APPROVE', 7));
  s = ui.feedReducer(s, item(12, 3000, 'delivery', 'reviewer', 'to coder: thanks'));

  assert.equal(s.rows[1]!.linksTo, 5, 'the verdict points at the claim of the same task');
  assert.equal(s.rows[2]!.linksTo, null);
  assert.deepEqual(ui.replay(s.rows, 6).map((r) => r.seq), [9, 12]);
  assert.deepEqual(ui.replay(s.rows, 6).map((r) => r.kind), ['verdict', 'delivery'], 'order kept');
  assert.equal(ui.nextSince(s.rows), 12);
  assert.deepEqual(ui.filterFeed(s.rows, { since: 6 }).map((r) => r.seq), [9, 12], 'the since filter is the replay control');
});

test('labels, time and the body request', () => {
  assert.equal(ui.kindLabel('task.verdict'), 'verdict');
  assert.equal(ui.kindLabel('interrupt:3'), 'interrupt');
  assert.equal(ui.formatTime(Date.UTC(2026, 0, 1, 12, 34, 56)), '12:34:56');
  const noId = ui.rowOf(item(1, 1000, 'delivery', 'human', 'to ann: hi'));
  assert.equal(ui.bodyRequest(noId), '/ui/mail?seq=1');
  const withId = ui.rowOf(item(2, 1000, 'delivery', 'human', 'to ann: hi [msg id: abcd1234]'));
  assert.equal(withId.msgId, 'abcd1234');
  assert.equal(ui.bodyRequest(withId), '/ui/mail/abcd1234');
  assert.deepEqual(ui.backlogItems('data: {"seq":1,"at":1,"kind":"delivery","member":"a","task":null,"text":"hi"}\n\n').map((e: { seq: number }) => e.seq), [1]);
});

const fakeNode = (): any => {
  const node: any = { children: [] as any[], className: '', value: '', type: '', placeholder: '', dataset: {}, listeners: {} as Record<string, Array<(ev: any) => void>>, _text: '' };
  node.append = (...nodes: any[]) => { node.children.push(...nodes); };
  node.addEventListener = (type: string, fn: (ev: any) => void) => { (node.listeners[type] ??= []).push(fn); };
  node.querySelector = () => null;
  node.closest = () => null;
  Object.defineProperty(node, 'textContent', {
    get: () => node._text,
    set: (v: unknown) => { node._text = String(v); if (node._text === '') node.children = []; },
  });
  return node;
};
const walk = (node: any, out: any[] = []): any[] => { out.push(node); for (const c of node.children ?? []) walk(c, out); return out; };

test('connected then backlog renders history and updates the offline status', async () => {
  const doc: any = {};
  doc.createElement = () => { const n = fakeNode(); n.ownerDocument = doc; return n; };
  const el = doc.createElement();
  const handlers: Record<string, Array<(arg?: any) => void>> = {};
  let requestedSince: number | null = null;
  const backlog = [
    item(1, 1000, 'delivery', 'human', 'to ann (channel ch-general): hello'),
    item(2, 2000, 'delivery', 'human', 'to bo (channel ch-general): standup at ten'),
    item(3, 3000, 'claim', 'coder', 'task 7 (coder) claimed', 7),
  ];
  const stream: any = {
    connected: false,
    since: 0,
    on(type: string, fn: (arg?: any) => void) { (handlers[type] ??= []).push(fn); return () => {}; },
    async backlog(since: number) { requestedSince = since; return backlog; },
  };
  const ctx = {
    events: { on: () => () => {} },
    stream,
    fetchJSON: async () => { throw new Error('backlog should use stream.backlog'); },
  };
  const panel = registrations[0]!.def as unknown as { mount: (el: unknown, ctx: unknown) => () => void };
  const stop = panel.mount(el, ctx);
  const nodes = walk(el);
  const status = nodes.find((n) => n.className === 'cf-status')!;
  const list = nodes.find((n) => n.className === 'cf-list')!;
  assert.equal(status.textContent, 'offline seq=0');

  stream.connected = true; stream.since = 3;
  for (const fn of handlers.connect ?? []) fn({});
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(requestedSince, 0);
  assert.equal(status.textContent, 'connected seq=3');
  const rows = walk(list).filter((n) => String(n.className).startsWith('cf-row'));
  assert.equal(rows.length, 3);
  assert.match(rows.map((r) => r.textContent).join('\n'), /channel ch-general/);
  assert.match(rows.map((r) => r.textContent).join('\n'), /task 7 \(coder\) claimed/);
  stop();
});
