// #650: the UI shell is served by the hub from plain files under hub/ui/, registers panels through
// window.agentboxUI, and its live connection reconnects from the last sequence.
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { agent, assert, CLI, finishFile, hub, led, scratch, test } from './hub-helpers.ts';

finishFile();

const uiJs = readFileSync(fileURLToPath(new URL('../hub/ui/ui.js', import.meta.url)), 'utf8');
function loadShell() {
  const sandbox: Record<string, any> = { URLSearchParams, setTimeout, clearTimeout };
  sandbox.window = sandbox;
  runInNewContext(uiJs, sandbox);
  return sandbox;
}

test('the shell registry mounts panels and the pure stream helpers build URLs and parse events', () => {
  const shell = loadShell();
  assert.equal(typeof shell.agentboxUI.register, 'function');
  assert.equal(typeof shell.agentboxShell.connectionText, 'function');
  assert.equal(shell.agentboxShell.streamUrl({ key: 'a b', since: 7, origin: 'http://hub:1' }), 'http://hub:1/events?key=a%20b&since=7');
  assert.equal(shell.agentboxShell.streamUrl({ key: 'k', since: null, origin: 'http://hub:1', ws: true }), 'ws://hub:1/events?key=k');
  assert.deepEqual(JSON.parse(JSON.stringify(shell.agentboxShell.parseSSEBlock('event: ready\ndata: {"last_seq":4}\n\n'))), { event: 'ready', id: null, data: { last_seq: 4 } });
  assert.deepEqual(JSON.parse(JSON.stringify(shell.agentboxShell.parseSSEBlock('id: 9\ndata: {"seq":9,"kind":"turn"}'))), { event: 'message', id: '9', data: { seq: 9, kind: 'turn' } });
  assert.match(shell.agentboxShell.readOnlyMessage(), /Read-only.*\?key=.*operator key/);
  assert.equal(shell.agentboxShell.connectionText({ state: 'connected', lastSeq: 12 }), 'connected seq=12');
});

test('the connection connects with the key, shows the last sequence, and reconnects with since=<last seq>', () => {
  const shell = loadShell();
  const made: FakeES[] = [];
  class FakeES {
    listeners: Record<string, (ev: { data: string }) => void> = {};
    onmessage: ((ev: { data: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    closed = false;
    url: string;
    constructor(url: string) { this.url = url; made.push(this); }
    addEventListener(name: string, fn: (ev: { data: string }) => void) { this.listeners[name] = fn; }
    close() { this.closed = true; }
    ready(last: number) { this.listeners.ready!({ data: JSON.stringify({ last_seq: last }) }); }
    event(item: object) { this.onmessage!({ data: JSON.stringify(item) }); }
    fail() { this.onerror!(); }
  }
  let timer: (() => void) | null = null;
  const changes: any[] = [];
  const events: any[] = [];
  const conn = shell.agentboxShell.createConnection({
    key: 'sekret',
    origin: '',
    EventSource: FakeES,
    WebSocket: undefined,
    setTimeout: (fn: () => void) => { timer = fn; return 1; },
    clearTimeout: () => { timer = null; },
    onChange: (s: any) => changes.push(s),
    onEvent: (e: any) => events.push(e),
  });
  conn.start();
  assert.equal(made.length, 1);
  assert.equal(made[0]!.url, '/events?key=sekret');
  made[0]!.ready(5);
  assert.equal(shell.agentboxShell.connectionText(changes.at(-1)), 'connected seq=5');
  made[0]!.event({ seq: 6, kind: 'turn', member: 'coder', text: 'started' });
  assert.deepEqual(events.map((e) => e.seq), [6]);
  assert.equal(changes.at(-1).lastSeq, 6);
  made[0]!.fail();
  assert.equal(made[0]!.closed, true);
  assert.equal(changes.at(-1).state, 'reconnecting');
  assert.ok(timer, 'a reconnect was scheduled');
  (timer as unknown as () => void)();
  assert.equal(made.length, 2);
  assert.equal(made[1]!.url, '/events?key=sekret&since=6');
  made[1]!.ready(7); // the server head is ahead; missed events 7.. follow from the backlog
  made[1]!.event({ seq: 7, kind: 'turn', member: 'coder', text: 'again' });
  assert.equal(changes.at(-1).lastSeq, 7);
  assert.equal(shell.agentboxShell.connectionText(changes.at(-1)), 'connected seq=7');
  conn.disconnect();
  assert.equal(made[1]!.closed, true);
});

test('without the key the shell is read-only and no stream is opened', () => {
  const shell = loadShell();
  const states: any[] = [];
  const conn = shell.agentboxShell.createConnection({ key: '', EventSource: class { constructor() { throw new Error('must not connect'); } }, onChange: (s: any) => states.push(s) });
  conn.start();
  assert.equal(states.at(-1).state, 'read-only');
  assert.match(shell.agentboxShell.connectionText(states.at(-1)), /read-only/);
});

test('the hub serves / and /ui plus its JS and CSS from hub/ui/, with no key required for the page', async () => {
  const { cfg } = await hub({ agents: [agent('coder')] });
  const base = `http://127.0.0.1:${cfg.port}`;
  for (const path of ['/', '/ui', '/ui/']) {
    const r = await fetch(base + path);
    assert.equal(r.status, 200, path);
    assert.match(r.headers.get('content-type') ?? '', /text\/html/);
    const html = await r.text();
    assert.match(html, /agentbox live/);
    assert.match(html, /\/ui\/ui\.js/);
    assert.match(html, /\/ui\/ui\.css/);
    assert.match(html, /Read-only/);
    assert.match(html, /operator key/);
    const tags = [...html.matchAll(/<script([^>]*)src="(\/ui\/[^"]+)"/g)].map((m) => [m[1]!.trim(), m[2]!]);
    assert.deepEqual(tags.map((t) => t[1]), ['/ui/ui.js', '/ui/status.js', '/ui/tasks.js', '/ui/comm-feed.js', '/ui/costs.js', '/ui/blinkenlights.js']);
    assert.equal(tags.find((t) => t[1] === '/ui/comm-feed.js')![0], 'type="module"');
  }
  const js = await fetch(base + '/ui/ui.js');
  assert.equal(js.status, 200);
  assert.match(js.headers.get('content-type') ?? '', /javascript/);
  assert.match(await js.text(), /agentboxUI/);
  const css = await fetch(base + '/ui/ui.css');
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type') ?? '', /text\/css/);
  assert.equal((await fetch(base + '/ui/nope.js')).status, 404);
  assert.equal((await fetch(base + '/ui/%2e%2e/package.json')).status, 404);
  const key = readFileSync(cfg.db + '.operator', 'utf8').trim();
  assert.equal((await fetch(`${base}/ui?key=${encodeURIComponent(key)}`)).status, 200);
});

const cli = (file: string, ...args: string[]) => new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
  const child = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, HUB_CONFIG: file } });
  let stdout = '', stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  child.on('exit', (status) => resolve({ status, stdout, stderr }));
});

test('agentbox ui reuses the running hub and prints the UI URL', async () => {
  const { cfg } = await hub({ agents: [agent('coder')] });
  const file = join(scratch(), 'hub.config.json');
  writeFileSync(file, JSON.stringify({ ...led, port: cfg.port, db: cfg.db, agents: [agent('coder')] }));
  const r = await cli(file, 'ui');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`ui on http://127\\.0\\.0\\.1:${cfg.port}/ui`));
  assert.match(r.stdout, /operator key/);
  assert.match((await cli(file, 'ui', '--port', 'nope')).stderr, /--port takes a number/);
});
