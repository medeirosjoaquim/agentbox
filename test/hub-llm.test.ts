// Real model calls through the hub, metered (#393): the proxy's variables in a VM, the forwarding, and the record.
import { createServer, type Server } from 'node:http';
import { after, test, finishFile, assert, hub, until, agent,
  createArgs, launchSpec, parseConfig, PROXY_ENV, proxyEnv, usageOf, allowedHosts, type AgentConfig } from './hub-helpers.ts';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';

const claude = (extra = {}) => agent('coder', { kind: 'claude', runner: 'msb', secrets: { ANTHROPIC_API_KEY: { store: 'anthropic', hosts: ['api.anthropic.com'] } }, ...extra });
const cfgFor = (agents: object[], extra = {}) => parseConfig({ agents, ...extra });

finishFile();

test('a harness with a base-URL variable is pointed at the hub under the agent proxy key and the host of its secret; others are not', () => {
  const cfg = cfgFor([claude()], { port: 7777 });
  const a = cfg.agents[0]!;
  const key = 'f'.repeat(32);
  assert.deepEqual(proxyEnv(a, cfg, key), { ANTHROPIC_BASE_URL: 'http://host.microsandbox.internal:7777/llm/' + key + '/api.anthropic.com' });
  assert.deepEqual(proxyEnv(agent('c', { kind: 'custom', command: ['x'], cwd: '/' }), cfg, key), {}); // no variable for the kind
  assert.deepEqual(proxyEnv(agent('k', { kind: 'kimi', cwd: '/', secrets: { KIMI_MODEL_API_KEY: { store: 'kimi', hosts: ['api.moonshot.ai'] } }, env: { KIMI_MODEL_NAME: 'k' } }), cfg, key), {}); // not one of PROXY_ENV yet
  assert.deepEqual(proxyEnv(agent('n', { kind: 'claude', cwd: '/' }), cfg, key), {}); // no secret host to go to
  assert.deepEqual(proxyEnv(agent('o', { kind: 'claude', cwd: '/', runner: 'msb', proxyEnv: ['MY_BASE_URL'], secrets: { X: { store: 's', hosts: ['h.example'] } } }), cfg, key), {
    ANTHROPIC_BASE_URL: `http://host.microsandbox.internal:7777/llm/${key}/h.example`, MY_BASE_URL: `http://host.microsandbox.internal:7777/llm/${key}/h.example` }); // the kind's variable and the extra one
  assert.deepEqual(proxyEnv(a, cfgFor([claude()], { port: 7777, metering: { proxy: false } }), key), {});
  assert.deepEqual(proxyEnv(agent('l', { kind: 'claude', cwd: '/', runner: 'local', secrets: { A: { store: 's', hosts: ['h.example'] } } }), cfg, key), { ANTHROPIC_BASE_URL: `http://127.0.0.1:7777/llm/${key}/h.example` });
  assert.deepEqual(Object.keys(PROXY_ENV).sort(), ['claude', 'codex']);
  // The variable reaches the VM at creation, after the agent's own env so it cannot be replaced there.
  const args = createArgs(a, cfg, '/tmp/secrets.yaml', undefined, proxyEnv(a, cfg, key));
  assert.ok(args.includes(`ANTHROPIC_BASE_URL=http://host.microsandbox.internal:7777/llm/${key}/api.anthropic.com`));
  const local = { ...agent('l', { kind: 'claude', cwd: '/', runner: 'local' }), secrets: { A: { store: 's', hosts: ['h.example'] } } } as unknown as AgentConfig;
  const spec = launchSpec(local, 7777, 'tok', proxyEnv(local, cfg, key));
  assert.equal(spec.env.ANTHROPIC_BASE_URL, `http://127.0.0.1:7777/llm/${key}/h.example`); // a local runner sees the hub on loopback
  assert.deepEqual([...allowedHosts(agent('x', { kind: 'claude', cwd: '/', allow: ['extra.example'], secrets: { A: { store: 's', hosts: ['a.example', 'b.example'] } } }), cfgFor([claude()], { port: 1, vm: { allow: ['vm.example'] } }))].sort(), ['a.example', 'b.example', 'extra.example', 'vm.example']);
});

test('usage is read from a JSON reply and from the events of a stream, whatever the provider shape', () => {
  assert.deepEqual(usageOf('application/json', JSON.stringify({ model: 'gpt-x', usage: { prompt_tokens: 3, completion_tokens: 4 } })), { model: 'gpt-x', tokens_in: 3, tokens_out: 4 });
  assert.deepEqual(usageOf('application/json', JSON.stringify({ model: 'claude-x', usage: { input_tokens: 5, output_tokens: 6 } })), { model: 'claude-x', tokens_in: 5, tokens_out: 6 });
  assert.equal(usageOf('application/json', JSON.stringify({ error: { message: 'rate limited' } })), null);
  const sse = ['event: message_start', `data: ${JSON.stringify({ type: 'message_start', message: { model: 'claude-x', usage: { input_tokens: 21, output_tokens: 1 } } })}`, '', 'event: content_block_delta', `data: ${JSON.stringify({ type: 'content_block_delta', delta: { text: 'hi' } })}`, '', 'event: message_delta', `data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 17 } })}`, '', 'data: [DONE]'].join('\n');
  assert.deepEqual(usageOf('text/event-stream; charset=utf-8', sse), { model: 'claude-x', tokens_in: 21, tokens_out: 17 });
  const openai = ['data: {"choices":[]}', `data: ${JSON.stringify({ model: 'gpt-x', choices: [], usage: { prompt_tokens: 2, completion_tokens: 9 } })}`, 'data: [DONE]'].join('\n');
  assert.deepEqual(usageOf('text/event-stream', openai), { model: 'gpt-x', tokens_in: 2, tokens_out: 9 });
  assert.equal(usageOf('text/plain', 'upstream connect error'), null);
});

/** A stand-in provider: notes what it was asked and answers as told. */
async function upstream() {
  const seen: { method?: string; url?: string; headers: import('node:http').IncomingHttpHeaders; body: string }[] = [];
  let reply: { status: number; type: string; body: string; chunks?: string[] } = { status: 200, type: 'application/json', body: JSON.stringify({ model: 'claude-x', usage: { input_tokens: 12, output_tokens: 34 } }) };
  const server: Server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (c: Buffer) => parts.push(c));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(parts).toString('utf8') });
      res.writeHead(reply.status, { 'content-type': reply.type });
      if (reply.chunks) for (const c of reply.chunks) res.write(c);
      else res.write(reply.body);
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  after(() => new Promise<void>((r) => server.close(() => r())));
  return { seen, answer: (r: typeof reply) => { reply = r; }, url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    // The proxy keeps its connection to the provider alive: close ends only once those are gone.
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }) };
}

function post(port: number, path: string, headers: Record<string, string>, body: string, method = 'POST') {
  return new Promise<{ status: number; headers: import('node:http').IncomingHttpHeaders; body: string; order: string[] }>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      const text: string[] = []; const order: string[] = [];
      res.on('data', (c: Buffer) => { const s = c.toString('utf8'); text.push(s); order.push(s); });
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: text.join(''), order }));
    });
    req.on('error', reject);
    req.end(method === 'GET' ? undefined : body); // a GET with a body is not a request Node will take
  });
}

test('a call is forwarded under the agent proxy key to a host it may reach, the reply streams back, and the call is recorded', async () => {
  const provider = await upstream();
  const { cfg, store, scheduler } = await hub({ agents: [claude()], metering: { upstream: provider.url }, prices: { 'claude-x': { input: 1, output: 2 } } });
  const key = store.proxyKey('coder');
  assert.equal(store.proxyKey('coder'), key); // kept, so a VM's environment outlives a hub restart
  const r = await post(cfg.port, `/llm/${key}/api.anthropic.com/v1/messages?beta=true`, { authorization: 'Bearer sk-provider-secret', 'x-api-key': 'sk-provider-secret', 'content-type': 'application/json', 'anthropic-version': '2023-06-01' }, JSON.stringify({ model: 'claude-x', max_tokens: 10 }));
  assert.equal(r.status, 200);
  assert.deepEqual(JSON.parse(r.body), { model: 'claude-x', usage: { input_tokens: 12, output_tokens: 34 } });
  assert.equal(provider.seen.length, 1);
  assert.deepEqual([provider.seen[0]!.method, provider.seen[0]!.url], ['POST', '/v1/messages?beta=true']);
  assert.equal(provider.seen[0]!.headers.authorization, 'Bearer sk-provider-secret'); // the provider's key, passed on
  assert.equal(provider.seen[0]!.headers['x-api-key'], 'sk-provider-secret');
  assert.equal(provider.seen[0]!.headers['anthropic-version'], '2023-06-01');
  assert.equal(provider.seen[0]!.headers.host, `127.0.0.1:${new URL(provider.url).port}`); // the hub's own host header does not leak
  assert.deepEqual(JSON.parse(provider.seen[0]!.body), { model: 'claude-x', max_tokens: 10 });
  await until(() => scheduler.meter.sums().calls === 1);
  const call = store.call(1)!;
  assert.deepEqual([call.agent, call.task_id, call.model, call.tokens_in, call.tokens_out, call.status, call.priced], ['coder', null, 'claude-x', 12, 34, 200, 1]);
  assert.equal(call.cost_usd, (12 * 1 + 34 * 2) / 1_000_000);
  assert.ok(call.latency_ms !== null && call.latency_ms >= 0);
  const sums = scheduler.meter.sums();
  assert.equal(sums.by_agent.find((s) => s.key === 'coder')?.calls, 1);
});

test('a stream is passed through chunk by chunk and metered from its events; a task in hand owns the call', async () => {
  const provider = await upstream();
  provider.answer({ status: 200, type: 'text/event-stream', body: '', chunks: [
    'event: message_start\n', `data: ${JSON.stringify({ type: 'message_start', message: { model: 'claude-x', usage: { input_tokens: 21, output_tokens: 1 } } })}\n\n`,
    'event: content_block_delta\n', `data: ${JSON.stringify({ type: 'content_block_delta', delta: { text: 'hello' } })}\n\n`,
    'event: message_delta\n', `data: ${JSON.stringify({ type: 'message_delta', delta: {}, usage: { output_tokens: 17 } })}\n\n`,
    'data: [DONE]\n\n',
  ] });
  const { cfg, store, scheduler } = await hub({ agents: [claude()], metering: { upstream: provider.url } });
  const a = store.createTask({ title: 'x', spec: 'SLOW 1500 LEAD-', role: 'coder', createdBy: 'human' });
  await until(() => store.task(a)!.status === 'running');
  const r = await post(cfg.port, `/llm/${store.proxyKey('coder')}/api.anthropic.com/v1/messages`, { 'content-type': 'application/json' }, JSON.stringify({ model: 'claude-x', stream: true }));
  assert.equal(r.status, 200);
  assert.equal(r.headers['content-type'], 'text/event-stream');
  assert.ok(r.body.includes('"hello"') && r.body.includes('[DONE]'));
  assert.ok(r.body.indexOf('message_start') < r.body.indexOf('"hello"') && r.body.indexOf('"hello"') < r.body.indexOf('message_delta')); // in the order they came (the socket may join chunks)
  await until(() => scheduler.meter.sums().calls === 1);
  const call = store.call(1)!;
  assert.deepEqual([call.task_id, call.tokens_in, call.tokens_out, call.status, call.priced], [a, 21, 17, 200, 0]); // no price for the model: unknown cost, not free
  assert.equal(call.cost_usd, null);
});

test('refused: a wrong key, a host the agent may not reach, anything but POST; a failed provider is forwarded and recorded, never free', async () => {
  const provider = await upstream();
  const { cfg, store, scheduler } = await hub({ agents: [claude()], metering: { upstream: provider.url }, prices: { 'claude-x': { input: 1, output: 1 } } });
  const key = store.proxyKey('coder');
  const body = JSON.stringify({ model: 'claude-x' });
  assert.equal((await post(cfg.port, `/llm/${'0'.repeat(32)}/api.anthropic.com/v1/messages`, {}, body)).status, 401);
  assert.equal((await post(cfg.port, `/llm/${key}/api.openai.com/v1/chat/completions`, {}, body)).status, 403); // not this agent's host
  assert.equal((await post(cfg.port, `/llm/${key}/api.anthropic.com/v1/messages`, {}, body, 'GET')).status, 405);
  assert.equal(provider.seen.length, 0); // nothing reached the provider
  assert.equal(scheduler.meter.sums().calls, 0); // and nothing was recorded
  // The provider fails: the status goes back as it was, and the call is recorded with it, unpriced whatever the price list says.
  provider.answer({ status: 500, type: 'application/json', body: JSON.stringify({ error: { message: 'overloaded' } }) });
  assert.equal((await post(cfg.port, `/llm/${key}/api.anthropic.com/v1/messages`, {}, body)).status, 500);
  await until(() => scheduler.meter.sums().calls === 1);
  assert.deepEqual([store.call(1)!.status, store.call(1)!.priced, store.call(1)!.cost_usd, store.call(1)!.model], [500, 0, null, 'claude-x']);
  // The provider cannot be reached at all.
  await provider.close();
  assert.equal((await post(cfg.port, `/llm/${key}/api.anthropic.com/v1/messages`, {}, body)).status, 502);
  await until(() => scheduler.meter.sums().calls === 2);
  assert.equal(store.call(2)!.status, 502);
  assert.equal(store.call(2)!.priced, 0);
});
