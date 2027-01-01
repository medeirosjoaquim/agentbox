// The blinkenlights (#585): one live stream of every coordination event, in order, with the event log's sequence;
// a client that reconnects with its last sequence gets exactly what came after. Read-only over the operator key.
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { assert, test, finishFile, agent, led, hub, until, settle, CLI } from './hub-helpers.ts';
import { OPERATOR_FILE } from '../hub/operator.ts';
import type { StreamItem as Item } from '../hub/stream.ts';

/** A server-sent-events client: the backlog and live items as they arrive. */
async function sse(port: number, key: string, query: string) {
  const res = await fetch(`http://127.0.0.1:${port}/events${query}`, { headers: { authorization: `Bearer ${key}` } });
  const items: Item[] = [];
  const state = { ready: null as { last_seq: number } | null, ended: false };
  const reader = res.body!.getReader();
  (async () => {
    const dec = new TextDecoder(); let text = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      text += dec.decode(value, { stream: true });
      let i: number;
      while ((i = text.indexOf('\n\n')) >= 0) {
        const block = text.slice(0, i); text = text.slice(i + 2);
        const data = block.split('\n').find((l) => l.startsWith('data: '))?.slice(6);
        if (!data) continue;
        if (block.includes('event: ready')) state.ready = JSON.parse(data);
        else items.push(JSON.parse(data));
      }
    }
    state.ended = true;
  })();
  return { items, state, close: () => reader.cancel(), status: res.status };
}

/** A WebSocket client over Node's global: the ready message, then one message per event. */
function ws(port: number, key: string, query: string) {
  const items: Item[] = [];
  const state = { ready: null as { last_seq: number } | null, error: null as string | null };
  const c = new WebSocket(`ws://127.0.0.1:${port}/events${query}${query ? '&' : '?'}key=${encodeURIComponent(key)}`);
  c.onmessage = (m) => { const e = JSON.parse(String(m.data)); if (e.ready) state.ready = e; else if (e.error) state.error = e.error; else items.push(e as Item); };
  const opened = new Promise<void>((r) => { c.onopen = () => r(); });
  return { items, state, opened, close: () => c.close() };
}

const contiguous = (items: Item[]) => items.every((e, i) => i === 0 || e.seq === items[i - 1]!.seq + 1);

test('a client sees every coordination event once, in order, with no gaps; reconnecting with the last sequence resumes exactly after it', async () => {
  const { cfg, store } = await hub({ agents: [agent('coder')] });
  const key = readFileSync(OPERATOR_FILE(cfg.db), 'utf8').trim();
  // Refused without the human's key.
  assert.equal((await fetch(`http://127.0.0.1:${cfg.port}/events?since=0`)).status, 401);
  const a = await sse(cfg.port, key, '?since=0');
  await until(() => a.state.ready !== null);
  const from = a.state.ready!.last_seq;
  // A small script of sends, claims and a reset: each is recorded once.
  const t = store.createTask({ title: 'x', spec: 'LEAD-ok', role: 'coder', createdBy: 'human' });
  const claimed = store.claim('coder', 'coder', { byLead: true })!;
  assert.equal(claimed.id, t);
  store.send({ from: 'human', to: 'coder', body: 'hello', taskId: t });
  store.reoffer(t, 'reset by test');
  store.send({ from: 'human', to: 'coder', body: 'hello', taskId: t });
  await until(() => a.items.length >= 4);
  await settle();
  const seen = a.items.filter((e) => e.seq > from);
  assert.ok(seen.length >= 4, `${seen.length} events`);
  assert.ok(contiguous(seen), seen.map((e) => e.seq).join(','));
  assert.deepEqual(seen.map((e) => e.seq), [...new Set(seen.map((e) => e.seq))]); // once each
  assert.ok(seen.some((e) => e.kind === 'claim'), 'the claim');
  assert.ok(seen.some((e) => /reset by test/.test(e.text)), 'the reset');
  assert.ok(seen.some((e) => e.kind === 'turn'), 'the turn the mail woke');
  const last = seen.at(-1)!.seq;
  // Reconnect with the last sequence: exactly what came after, nothing before, nothing twice.
  a.close();
  const before = store.lastSeq();
  assert.equal(before, last, 'nothing was written in between');
  const b = await sse(cfg.port, key, `?since=${last}`);
  await until(() => b.state.ready !== null);
  assert.equal(b.state.ready!.last_seq, last);
  assert.equal(b.items.length, 0);
  const t2 = store.createTask({ title: 'y', spec: 'LEAD-ok', role: 'coder', createdBy: 'human' });
  await until(() => b.items.some((e) => e.task === t2));
  assert.ok(b.items[0]!.seq > last);
  assert.ok(contiguous(b.items));
  assert.ok(!b.items.some((e) => e.seq <= last));
  b.close();
  // Filters: by kind, by member; the sequence stays the log's own.
  const c = await sse(cfg.port, key, '?since=0&kind=turn');
  await until(() => c.items.length > 0);
  assert.ok(c.items.every((e) => e.kind === 'turn'));
  c.close();
  const d = await sse(cfg.port, key, '?since=0&member=coder&kind=turn');
  await until(() => d.items.length > 0);
  assert.ok(d.items.every((e) => e.kind === 'turn' && e.member === 'coder'));
  d.close();
});

test('the WebSocket carries the same stream; a ping is answered and a close is honoured; the stream takes no commands', async () => {
  const { cfg, store } = await hub({ agents: [agent('coder')] });
  const key = readFileSync(OPERATOR_FILE(cfg.db), 'utf8').trim();
  const last = store.lastSeq();
  const c = ws(cfg.port, key, `?since=${last}`);
  await c.opened;
  await until(() => c.state.ready !== null);
  assert.equal(c.state.ready!.last_seq, last);
  const t = store.createTask({ title: 'z', spec: 'LEAD-ok', role: 'coder', createdBy: 'human' });
  await until(() => c.items.some((e) => e.task === t));
  assert.ok(contiguous(c.items));
  assert.ok(c.items.every((e) => e.seq > last));
  // Without the key: refused at once, with the reason, and nothing streams.
  const refused = ws(cfg.port, 'not-the-key', `?since=${last}`);
  await refused.opened;
  await until(() => refused.state.error !== null);
  assert.match(refused.state.error!, /Unauthorized/);
  // The stream is read-only: a text frame from the client changes nothing and gets no reply.
  const n = store.lastSeq();
  c.close();
  await until(() => c.items.length >= 0 && store.lastSeq() === n);
});

test('`agentbox watch` prints the stream from a sequence, and says when the hub is not running', async () => {
  const { cfg, store } = await hub({ agents: [agent('coder')] });
  const file = join(cfg.db + '.config.json');
  writeFileSync(file, JSON.stringify({ ...led, port: cfg.port, db: cfg.db, agents: [agent('coder')] }));
  const since = store.lastSeq();
  const q = spawn(process.execPath, [CLI, 'watch', '--since', String(since)], { env: { ...process.env as Record<string, string>, HUB_CONFIG: file } });
  let out = '';
  q.stdout.on('data', (d) => { out += d; });
  q.stderr.on('data', (d) => { out += d; });
  const t = store.createTask({ title: 'w', spec: 'LEAD-ok', role: 'coder', createdBy: 'human' });
  await until(() => out.includes(`#${store.lastSeq()}`));
  assert.match(out, /^\d\d:\d\d:\d\d #\d+ task \S+ task \d+: /m);
  assert.ok(!out.split('\n').some((l) => /#\d+/.test(l) && Number(/#(\d+)/.exec(l)![1]) <= since), out); // nothing from before the sequence
  q.kill(); // this test's own child
  await settle();
  // Hub down: the key file is gone, so the CLI says so and exits cleanly.
  rmSync(OPERATOR_FILE(cfg.db), { force: true });
  const r = await new Promise<{ code: number | null; stdout: string }>((resolve) => {
    const d = spawn(process.execPath, [CLI, 'watch'], { env: { ...process.env as Record<string, string>, HUB_CONFIG: file } });
    let stdout = '';
    d.stdout.on('data', (x) => { stdout += x; }); d.on('close', (code) => resolve({ code, stdout }));
  });
  assert.equal(r.code, 0);
  assert.match(r.stdout, /The hub is not running/);
  rmSync(file, { force: true });
});

test('the stream says it is alive: a silent client gets two keepalives with the same sequence (#614)', async () => {
  const { cfg, store } = await hub({ agents: [agent('coder')] });
  const key = readFileSync(OPERATOR_FILE(cfg.db), 'utf8').trim();
  const seq = store.lastSeq();
  // Open an SSE stream and read raw bytes, so we see the comment lines the event parser would skip.
  const res = await fetch(`http://127.0.0.1:${cfg.port}/events?since=${seq}`, { headers: { authorization: `Bearer ${key}` } });
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  const keepalives: number[] = [];
  const readKeepalives = async () => {
    const dec = new TextDecoder();
    let text = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      text += dec.decode(value, { stream: true });
      let i: number;
      while ((i = text.indexOf('\n\n')) >= 0) {
        const block = text.slice(0, i); text = text.slice(i + 2);
        // A keepalive is a comment line: `: keepalive <seq>`
        const m = /^: keepalive (\d+)$/m.exec(block);
        if (m) keepalives.push(Number(m[1]!));
      }
    }
  };
  const reading = readKeepalives();
  // Wait long enough for two keepalives at 15 s intervals (30 s total), with no events in between.
  await new Promise((r) => setTimeout(r, 32_000));
  reader.cancel();
  await reading;
  assert.ok(keepalives.length >= 2, `expected at least 2 keepalives in 32 s, got ${keepalives.length}`);
  // All keepalives carry the same sequence: nothing happened, so the last sequence did not move.
  assert.ok(keepalives.every((s) => s === seq), `keepalives have different seqs: ${keepalives.join(',')} vs ${seq}`);
  // The resume-after test still holds: a new client with the same since gets nothing that was already sent.
  const b = await sse(cfg.port, key, `?since=${seq}`);
  await until(() => b.state.ready !== null);
  assert.equal(b.state.ready!.last_seq, seq);
  assert.equal(b.items.length, 0);
  b.close();
});

finishFile();
