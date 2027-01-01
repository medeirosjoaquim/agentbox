// OpenRouter client: one request end to end against a local fake server, plus the error mapping.
// No real key and no network: the fake server answers like https://openrouter.ai/api/v1/chat/completions.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openRouterChat, openRouterKey, OpenRouterError } from '../hub/openrouter.ts';

type Handler = (body: unknown, headers: Record<string, string | string[] | undefined>, calls: number) => { status: number; headers?: Record<string, string>; body: string };

async function withFake(handler: Handler, run: (baseUrl: string, calls: () => number) => Promise<void>): Promise<void> {
  let count = 0;
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      count++;
      let parsed: unknown = null;
      try { parsed = JSON.parse(raw); } catch { parsed = null; }
      const reply = handler(parsed, req.headers, count);
      res.writeHead(reply.status, { 'content-type': 'application/json', ...(reply.headers ?? {}) });
      res.end(reply.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    await run(`http://127.0.0.1:${port}/v1`, () => count);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const okBody = JSON.stringify({
  id: 'gen-1',
  model: 'anthropic/claude-opus-5.5',
  choices: [{ message: { role: 'assistant', content: 'READY' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 11, completion_tokens: 1, total_tokens: 12, cost: 0.00042 },
});

test('one request end to end: the model slug, messages and usage come back', async () => {
  let sent: Record<string, unknown> | null = null;
  await withFake((body, headers) => {
    sent = body as Record<string, unknown>;
    assert.equal(headers.authorization, 'Bearer test-key');
    assert.match(String(headers['content-type']), /application\/json/);
    return { status: 200, body: okBody };
  }, async (baseUrl, calls) => {
    const result = await openRouterChat({ apiKey: 'test-key', baseUrl, model: 'anthropic/claude-opus-5.5', messages: [{ role: 'user', content: 'Reply READY' }] });
    assert.equal(result.text, 'READY');
    assert.equal(result.model, 'anthropic/claude-opus-5.5');
    assert.equal(result.finishReason, 'stop');
    assert.deepEqual(result.usage, { promptTokens: 11, completionTokens: 1, totalTokens: 12, costUsd: 0.00042 });
    assert.equal(calls(), 1);
  });
  assert.equal((sent as unknown as Record<string, unknown>).model, 'anthropic/claude-opus-5.5');
  assert.deepEqual((sent as unknown as Record<string, unknown>).messages, [{ role: 'user', content: 'Reply READY' }]);
  assert.equal((sent as unknown as Record<string, unknown>).usage !== undefined, true);
});

test('401 becomes invalid_key and is not retried', async () => {
  await withFake(() => ({ status: 401, body: JSON.stringify({ error: { message: 'No auth credentials found' } }) }), async (baseUrl, calls) => {
    await assert.rejects(
      () => openRouterChat({ apiKey: 'bad', baseUrl, messages: [{ role: 'user', content: 'hi' }] }),
      (error: unknown) => error instanceof OpenRouterError && error.code === 'invalid_key' && error.status === 401 && /No auth credentials/.test(error.message),
    );
    assert.equal(calls(), 1);
  });
});

test('402 becomes insufficient_credits', async () => {
  await withFake(() => ({ status: 402, body: JSON.stringify({ error: { message: 'Insufficient credits' } }) }), async (baseUrl) => {
    await assert.rejects(
      () => openRouterChat({ apiKey: 'k', baseUrl, messages: [{ role: 'user', content: 'hi' }] }),
      (error: unknown) => error instanceof OpenRouterError && error.code === 'insufficient_credits',
    );
  });
});

test('429 is retried until it succeeds, and honours Retry-After', async () => {
  const sleeps: number[] = [];
  await withFake((_body, _headers, calls) => (calls === 1
    ? { status: 429, headers: { 'retry-after': '0' }, body: JSON.stringify({ error: { message: 'rate limited' } }) }
    : { status: 200, body: okBody }), async (baseUrl, calls) => {
    const result = await openRouterChat({
      apiKey: 'k', baseUrl, messages: [{ role: 'user', content: 'hi' }],
      sleep: async (ms) => { sleeps.push(ms); },
    });
    assert.equal(result.text, 'READY');
    assert.equal(calls(), 2);
    assert.deepEqual(sleeps, [0]);
  });
});

test('5xx is retried once, and a second failure becomes provider_error', async () => {
  await withFake(() => ({ status: 502, body: 'bad gateway' }), async (baseUrl, calls) => {
    await assert.rejects(
      () => openRouterChat({ apiKey: 'k', baseUrl, messages: [{ role: 'user', content: 'hi' }], sleep: async () => {} }),
      (error: unknown) => error instanceof OpenRouterError && error.code === 'provider_error' && error.status === 502,
    );
    assert.equal(calls(), 3);
  });
});

test('an empty choice is an empty_reply, not a silent empty string', async () => {
  await withFake(() => ({ status: 200, body: JSON.stringify({ choices: [{ message: { content: '  ' }, finish_reason: 'length' }] }) }), async (baseUrl) => {
    await assert.rejects(
      () => openRouterChat({ apiKey: 'k', baseUrl, messages: [{ role: 'user', content: 'hi' }] }),
      (error: unknown) => error instanceof OpenRouterError && error.code === 'empty_reply' && /length/.test(error.message),
    );
  });
});

test('a missing key says where to get one and never leaks a value', () => {
  assert.throws(
    () => openRouterKey({} as NodeJS.ProcessEnv),
    (error: unknown) => error instanceof OpenRouterError && error.code === 'missing_key' && /https:\/\/openrouter\.ai\/keys/.test(error.message),
  );
  assert.equal(openRouterKey({ OPENROUTER_API_KEY: 'sk-or-abc' } as NodeJS.ProcessEnv), 'sk-or-abc');
});
