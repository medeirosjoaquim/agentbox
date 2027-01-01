// The Slack mirror sink (#607) end to end against a local fake HTTP server: no real Slack call, no network.
// Each request's path, bearer token and JSON body are recorded, so the test can assert exactly what is sent.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseConfig } from '../hub/config.ts';
import { SlackMirrorSink, SlackMirrorError } from '../hub/mirror-slack.ts';

type Sent = { path: string; auth: string | undefined; body: Record<string, unknown> | null };

async function withFake(
  handler: (sent: Sent, call: number) => { status?: number; body: string },
  run: (baseUrl: string, sent: Sent[]) => Promise<void>,
): Promise<void> {
  const sent: Sent[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      let body: Record<string, unknown> | null = null;
      try { body = JSON.parse(raw) as Record<string, unknown>; } catch { body = null; }
      const entry: Sent = { path: req.url ?? '', auth: req.headers.authorization, body };
      sent.push(entry);
      const reply = handler(entry, sent.length);
      res.writeHead(reply.status ?? 200, { 'content-type': 'application/json' });
      res.end(reply.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    await run(`http://127.0.0.1:${port}`, sent);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('mirror.slack is off by default and its defaults apply when set', () => {
  const base = { agents: [{ name: 'coder', kind: 'custom' as const, command: ['node'], role: 'coder', runner: 'local' as const }] };
  assert.equal(parseConfig(base).mirror, undefined);
  const cfg = parseConfig({ ...base, mirror: { slack: {} } });
  assert.deepEqual(cfg.mirror?.slack, { tokenEnv: 'SLACK_BOT_TOKEN', baseUrl: 'https://slack.com/api' });
  assert.throws(() => parseConfig({ ...base, mirror: { slack: { tokenEnv: '' } } }));
});

test('post sends the token, the room and the text to chat.postMessage', async () => {
  await withFake(() => ({ body: JSON.stringify({ ok: true }) }), async (baseUrl, sent) => {
    const sink = new SlackMirrorSink({ tokenEnv: 'SLACK_MIRROR_TOKEN', baseUrl, env: { SLACK_MIRROR_TOKEN: 'xoxb-test' } });
    await sink.post('task 7 done', 'C0123');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].path, '/chat.postMessage');
    assert.equal(sent[0].auth, 'Bearer xoxb-test');
    assert.deepEqual(sent[0].body, { channel: 'C0123', text: 'task 7 done' });
  });
});

test('post falls back to the configured channel when the room is empty', async () => {
  await withFake(() => ({ body: JSON.stringify({ ok: true }) }), async (baseUrl, sent) => {
    const sink = new SlackMirrorSink({ tokenEnv: 'T', channel: 'C-fallback', baseUrl, env: { T: 'token' } });
    await sink.post('hello', '');
    assert.deepEqual(sent[0].body, { channel: 'C-fallback', text: 'hello' });
  });
});

test('a Slack api error becomes a SlackMirrorError and the token stays out of it', async () => {
  await withFake(() => ({ body: JSON.stringify({ ok: false, error: 'channel_not_found' }) }), async (baseUrl) => {
    const sink = new SlackMirrorSink({ tokenEnv: 'T', baseUrl, env: { T: 'xoxb-secret' } });
    await assert.rejects(
      () => sink.post('x', 'C-bad'),
      (error: unknown) => error instanceof SlackMirrorError && error.code === 'api'
        && /channel_not_found/.test(error.message) && !/xoxb-secret/.test(error.message),
    );
  });
});

test('a missing token refuses to post and health is false without a request', async () => {
  const sink = new SlackMirrorSink({ tokenEnv: 'MISSING', baseUrl: 'http://127.0.0.1:1', env: {} });
  await assert.rejects(() => sink.post('x', 'C'), (error: unknown) => error instanceof SlackMirrorError && error.code === 'missing_token');
  assert.equal(await sink.health(), false);
});

test('an http status becomes SlackMirrorError http with its status', async () => {
  await withFake(() => ({ status: 503, body: 'upstream down' }), async (baseUrl) => {
    const sink = new SlackMirrorSink({ tokenEnv: 'T', baseUrl, env: { T: 'token' } });
    await assert.rejects(() => sink.post('x', 'C'), (error: unknown) => error instanceof SlackMirrorError && error.code === 'http' && error.status === 503);
  });
});

test('health calls auth.test: true when ok, false when Slack says no', async () => {
  await withFake((sent) => ({ body: JSON.stringify(sent.path === '/auth.test' ? { ok: true } : { ok: false, error: 'invalid_auth' }) }), async (baseUrl, sent) => {
    const sink = new SlackMirrorSink({ tokenEnv: 'T', baseUrl, env: { T: 'token' } });
    assert.equal(await sink.health(), true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].path, '/auth.test');
    await assert.rejects(() => sink.post('x', 'C'), (error: unknown) => error instanceof SlackMirrorError && error.code === 'api');
  });
});

test('a reachable server that answers no JSON is an api error', async () => {
  await withFake(() => ({ body: 'not json' }), async (baseUrl) => {
    const sink = new SlackMirrorSink({ tokenEnv: 'T', baseUrl, env: { T: 'token' } });
    await assert.rejects(() => sink.post('x', 'C'), (error: unknown) => error instanceof SlackMirrorError && error.code === 'api');
  });
});
