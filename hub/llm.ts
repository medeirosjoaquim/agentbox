// Real model calls, metered (#393): the hub sits between a harness and its model provider.
//
// A VM may reach only the hub. For the harnesses whose base URL can be set (ANTHROPIC_BASE_URL, OPENAI_BASE_URL),
// the hub points that at `http://<hub>/llm/<key>/<host>/...`, where `key` is the agent's own proxy key and `host` is
// a host the agent is allowed to reach. The hub forwards to `https://<host>/...` with the provider's key the harness
// sent (read by the hub only to pass it on, never stored or logged), streams the reply back as it comes, reads
// `usage` from it (JSON, or the events of a stream) and records the call: model, tokens, HTTP status and latency.
// A reply with no usage is recorded unpriced, never free.
import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AgentConfig, HubConfig } from './config.ts';
import type { HubDeps } from './server.ts';

/** Per kind, the variables a harness reads its provider's base URL from. A harness or agent may add more as `proxyEnv`. */
export const PROXY_ENV: Record<string, string[]> = {
  claude: ['ANTHROPIC_BASE_URL'],
  codex: ['OPENAI_BASE_URL'],
};

/** The hosts an agent may reach over HTTPS: its secrets' hosts, its own `allow`, and the config's `vm.allow`. */
/** What the proxy needs to know of an agent; a plain object with these fields will do, in tests. */
export type ProxyAgent = { name: string; kind: string; runner: string; secrets?: Record<string, { hosts: string[] }>; allow?: string[]; proxyEnv?: string[] };
const secretsOf = (a: ProxyAgent) => Object.values(a.secrets ?? {});

export const allowedHosts = (a: ProxyAgent, cfg: Pick<HubConfig, 'vm'>) =>
  new Set([...cfg.vm.allow, ...(a.allow ?? []), ...secretsOf(a).flatMap((s) => s.hosts)]);

/** Where the hub is, as the agent's VM sees it. */
const hubBase = (a: Pick<ProxyAgent, 'runner'>, port: number) => `http://${a.runner === 'msb' ? 'host.microsandbox.internal' : '127.0.0.1'}:${port}`;

/**
 * The variables that send an agent's model calls through the hub: one per base-URL variable of its kind, each pointing
 * at the hub under the agent's proxy key and the host of its first secret. None for a kind with no such variable,
 * an agent with no secret host, or when the proxy is off.
 */
export function proxyEnv(a: ProxyAgent, cfg: Pick<HubConfig, 'port' | 'vm' | 'metering'>, key: string): Record<string, string> {
  if (cfg.metering.proxy === false) return {};
  const vars = [...(PROXY_ENV[a.kind] ?? []), ...(a.proxyEnv ?? [])];
  const host = secretsOf(a).flatMap((s) => s.hosts)[0];
  if (!vars.length || !host) return {};
  return Object.fromEntries(vars.map((v) => [v, `${hubBase(a, cfg.port)}/llm/${key}/${host}`]));
}

/** Whether the metering proxy is in this agent's variables, so its model calls are already metered (#393). */
export const proxyManaged = (a: { kind: string; secrets?: Record<string, { hosts: string[] }>; proxyEnv?: string[] }, cfg: { metering: { proxy: boolean } }) =>
  cfg.metering.proxy !== false && ((PROXY_ENV[a.kind]?.length ?? 0) > 0 || (a.proxyEnv?.length ?? 0) > 0) && Object.keys(a.secrets ?? {}).length > 0;

export const newProxyKey = () => randomBytes(16).toString('hex');

export type Usage = { model: string | null; tokens_in: number; tokens_out: number };

/**
 * The usage in a provider reply: JSON (`usage.prompt_tokens`/`completion_tokens` or `input_tokens`/`output_tokens`),
 * or the events of a stream, where Anthropic sends the input with `message_start` and the output with `message_delta`,
 * and OpenAI sends usage in its last chunk. Null when the reply carries none.
 */
export function usageOf(contentType: string, body: string): Usage | null {
  const json = (s: string): Record<string, unknown> | null => { try { const v = JSON.parse(s) as unknown; return v && typeof v === 'object' ? (v as Record<string, unknown>) : null; } catch { return null; } };
  const n = (x: unknown) => (typeof x === 'number' && Number.isInteger(x) && x >= 0 ? x : null);
  // One event of a stream may carry only half of the usage: each number is taken from wherever it appears.
  const pick = (o: Record<string, unknown>): { tokens_in: number | null; tokens_out: number | null } | null => {
    const u = o.usage as Record<string, unknown> | undefined;
    if (!u) return null;
    return { tokens_in: n(u.prompt_tokens) ?? n(u.input_tokens), tokens_out: n(u.completion_tokens) ?? n(u.output_tokens) };
  };
  let tokens_in = 0, tokens_out = 0, model: string | null = null, any = false;
  const take = (o: Record<string, unknown>) => {
    const u = pick(o);
    if (u?.tokens_in !== null && u?.tokens_in !== undefined) { tokens_in = Math.max(tokens_in, u.tokens_in); any = true; }
    if (u?.tokens_out !== null && u?.tokens_out !== undefined) { tokens_out = Math.max(tokens_out, u.tokens_out); any = true; }
    if (typeof o.model === 'string') model ??= o.model;
  };
  if (contentType.includes('text/event-stream')) {
    for (const line of body.split('\n')) {
      const data = /^data:\s*(.*)$/.exec(line)?.[1];
      if (!data || data === '[DONE]') continue;
      const o = json(data);
      if (!o) continue;
      // Anthropic nests the input usage in `message` of message_start, and sends the output at the top of message_delta.
      for (const nested of [o, o.message, o.delta]) if (nested && typeof nested === 'object') take(nested as Record<string, unknown>);
    }
  } else {
    const o = json(body);
    if (o) take(o);
  }
  return any ? { model, tokens_in, tokens_out } : null;
}

/** Reads a request to its end before it is refused: a server that answers while the client is still sending resets the connection. */
export async function drain(req: IncomingMessage) {
  if (req.readableEnded) return;
  req.resume();
  await new Promise<void>((r) => { req.once('end', r); req.once('close', r); setTimeout(r, 2000).unref(); });
}

/** Request and response size the proxy reads for usage; beyond it the stream still flows, only the reading stops. */
const READ_CAP = 8 * 1024 * 1024;
const HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'proxy-authorization', 'proxy-authenticate']);
const forwardable = (headers: Record<string, unknown>) => Object.fromEntries(Object.entries(headers).filter(([k]) => !HOP.has(k.toLowerCase()) && !['host', 'content-length'].includes(k.toLowerCase())));

/**
 * `POST /llm/<key>/<host>/<path>`: forwarded for the agent that owns `key`, to `https://<host>/<path>` when the agent
 * may reach that host, and recorded. The provider's key travels in the request's own headers, as the harness sent it.
 */
export async function llmRoute(req: IncomingMessage, res: ServerResponse, deps: HubDeps, agent: ProxyAgent & { name: string }, host: string, path: string) {
  const refuse = async (code: number, text: string) => { await drain(req); res.writeHead(code, { 'content-type': 'text/plain' }).end(text); };
  if (req.method !== 'POST') return refuse(405, 'POST only.');
  if (!allowedHosts(agent, deps.cfg).has(host)) return refuse(403, `${agent.name} may not reach ${host}.`);
  const started = Date.now();
  const chunks: Buffer[] = [];
  for await (const c of req) {
    chunks.push(c as Buffer);
    if (chunks.reduce((n, b) => n + b.length, 0) > 64 * 1024 * 1024) return refuse(413, 'Request too large.');
  }
  const body = Buffer.concat(chunks);
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(forwardable(req.headers))) headers[k] = Array.isArray(v) ? v.join(', ') : String(v);
  const upstream = `${deps.cfg.metering.upstream ?? `https://${host}`}${path.startsWith('/') ? '' : '/'}${path}${new URL(req.url!, 'http://x').search}`;
  deps.scheduler.activity(agent.name);
  let reply: Response;
  try {
    reply = await fetch(upstream, { method: 'POST', headers, body });
  } catch (e) {
    // The provider was not reached: recorded as a failed call, with no usage, so it is never free.
    record(deps, agent, null, 502, started, body);
    return refuse(502, `Could not reach ${host}: ${(e as Error).message}`);
  }
  res.writeHead(reply.status, forwardable(Object.fromEntries(reply.headers)) as import('node:http').OutgoingHttpHeaders);
  const parts: Buffer[] = [];
  let read = 0;
  for await (const part of reply.body as unknown as AsyncIterable<Buffer>) {
    res.write(part);
    if (read < READ_CAP) { parts.push(part); read += part.length; }
  }
  res.end();
  const text = Buffer.concat(parts).toString('utf8');
  record(deps, agent, usageOf(reply.headers.get('content-type') ?? '', text), reply.status, started, body);
}

/** One forwarded call, in the meter: priced when the reply said what it used, unpriced otherwise. */
function record(deps: HubDeps, agent: { name: string }, usage: Usage | null, status: number, started: number, body: Buffer) {
  let asked: Record<string, unknown> | null = null;
  try { const v = JSON.parse(body.toString('utf8')) as unknown; asked = v && typeof v === 'object' ? (v as Record<string, unknown>) : null; } catch { /* not JSON: a multipart upload, say */ }
  const model = usage?.model ?? (typeof asked?.model === 'string' ? asked.model : null) ?? 'unknown';
  deps.scheduler.meter.record(agent.name, deps.store.currentTask(agent.name)?.id ?? null, {
    model, tokens_in: usage?.tokens_in ?? 0, tokens_out: usage?.tokens_out ?? 0, latency_ms: Date.now() - started, status,
    ...(usage ? {} : { unpriced: true }),
  });
}
