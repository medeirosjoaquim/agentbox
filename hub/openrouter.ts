// OpenRouter client for agentbox: one API key, any model by slug, OpenAI-compatible endpoint.
// https://openrouter.ai/docs/quickstart
//
// The key is read from OPENROUTER_API_KEY (or OPENROUTER_API_KEY_FILE) and never written to a log,
// a commit or an event. Requests go to https://openrouter.ai/api/v1/chat/completions with the
// standard OpenAI body. Errors are typed: missing key, 401 bad key, 402 insufficient credits,
// 429 rate limited (honours Retry-After), 5xx (retried once with backoff), malformed or empty
// replies. Models are chosen by slug, e.g. anthropic/claude-opus-5.5; list at https://openrouter.ai/models
import { readFileSync } from 'node:fs';

export const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';

/** A model slug for the check script when none is named; any slug from https://openrouter.ai/models works. */
export const DEFAULT_OPENROUTER_MODEL = 'anthropic/claude-opus-5.5';

export type OpenRouterMessage = { role: 'system' | 'user' | 'assistant'; content: string };

export type OpenRouterUsage = {
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  /** USD for this call when OpenRouter reports it (`usage.include: true`), else null. */
  costUsd: number | null;
};

export type OpenRouterResult = {
  id: string | null;
  model: string | null;
  text: string;
  finishReason: string | null;
  usage: OpenRouterUsage;
};

export type OpenRouterErrorCode =
  | 'missing_key'
  | 'invalid_key'
  | 'insufficient_credits'
  | 'rate_limited'
  | 'provider_error'
  | 'bad_request'
  | 'empty_reply'
  | 'network'
  | 'timeout';

/** A failed OpenRouter call with a stable code, so callers and tests do not parse messages. */
export class OpenRouterError extends Error {
  readonly code: OpenRouterErrorCode;
  readonly status: number | null;
  readonly retryAfterMs: number | null;

  constructor(code: OpenRouterErrorCode, message: string, options: { status?: number; retryAfterMs?: number; cause?: unknown } = {}) {
    super(message);
    this.name = 'OpenRouterError';
    this.code = code;
    this.status = options.status ?? null;
    this.retryAfterMs = options.retryAfterMs ?? null;
    if (options.cause !== undefined) this.cause = options.cause;
  }
}

/** The key from OPENROUTER_API_KEY, or from the file named by OPENROUTER_API_KEY_FILE. Never printed. */
export function openRouterKey(env: NodeJS.ProcessEnv = process.env): string {
  const direct = env.OPENROUTER_API_KEY?.trim();
  if (direct) return direct;
  const file = env.OPENROUTER_API_KEY_FILE?.trim();
  if (file) {
    try {
      const fromFile = readFileSync(file, 'utf8').trim();
      if (fromFile) return fromFile;
    } catch (error) {
      throw new OpenRouterError('missing_key', `OPENROUTER_API_KEY_FILE names a file that cannot be read: ${file}`, { cause: error });
    }
  }
  throw new OpenRouterError(
    'missing_key',
    'OPENROUTER_API_KEY is not set. Create a key at https://openrouter.ai/keys and export OPENROUTER_API_KEY=... (never commit it).',
  );
}

export type OpenRouterChatOptions = {
  model?: string;
  messages: OpenRouterMessage[];
  apiKey?: string;
  maxTokens?: number;
  temperature?: number;
  /** Optional app attribution; also hides the app from public rankings when set (see the quickstart). */
  appTitle?: string;
  httpReferer?: string;
  /** Overrides for tests: a base URL, a fetch implementation, a sleep and a retry budget. */
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  retries?: number;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
};

/** What one attempt at a request answered, before error mapping. */
type Attempt = { status: number; headers: Headers; body: string };

function retryAfterMs(headers: Headers): number | null {
  const raw = headers.get('retry-after');
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 30_000);
  const at = Date.parse(raw);
  if (Number.isFinite(at)) return Math.min(Math.max(at - Date.now(), 0), 30_000);
  return null;
}

function errorMessageOf(body: string): string | null {
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown } | string; message?: unknown };
    if (typeof parsed.error === 'string') return parsed.error;
    if (parsed.error && typeof parsed.error === 'object' && typeof parsed.error.message === 'string') return parsed.error.message;
    if (typeof parsed.message === 'string') return parsed.message;
  } catch {
    // Not JSON: fall through to the trimmed text.
  }
  const trimmed = body.trim().slice(0, 300);
  return trimmed || null;
}

function codeForStatus(status: number): OpenRouterErrorCode {
  if (status === 401 || status === 403) return 'invalid_key';
  if (status === 402) return 'insufficient_credits';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'provider_error';
  return 'bad_request';
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * One chat completion through OpenRouter. Retries 429 and 5xx up to `retries` times (default 2),
 * honouring Retry-After; every other failure becomes an OpenRouterError with a stable code.
 */
export async function openRouterChat(options: OpenRouterChatOptions): Promise<OpenRouterResult> {
  const env = options.env ?? process.env;
  const apiKey = options.apiKey ?? openRouterKey(env);
  const baseUrl = (options.baseUrl ?? env.OPENROUTER_BASE_URL ?? OPENROUTER_BASE_URL).replace(/\/+$/, '');
  const model = options.model ?? DEFAULT_OPENROUTER_MODEL;
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? defaultSleep;
  const retries = Math.max(0, options.retries ?? 2);
  const timeoutMs = options.timeoutMs ?? 120_000;

  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
    'X-Title': options.appTitle ?? 'agentbox',
  };
  if (options.httpReferer) headers['HTTP-Referer'] = options.httpReferer;
  if (options.httpReferer) headers['X-OpenRouter-App-Visibility'] = 'hidden';

  const body = JSON.stringify({
    model,
    messages: options.messages,
    ...(options.maxTokens !== undefined ? { max_tokens: options.maxTokens } : {}),
    ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
    // Ask OpenRouter to report the cost of the call with the usage.
    usage: { include: true },
  });

  const attempt = async (): Promise<Attempt> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(`${baseUrl}/chat/completions`, { method: 'POST', headers, body, signal: controller.signal });
      return { status: response.status, headers: response.headers, body: await response.text() };
    } catch (error) {
      const aborted = (error as { name?: string }).name === 'AbortError';
      throw new OpenRouterError(
        aborted ? 'timeout' : 'network',
        aborted ? `OpenRouter request timed out after ${timeoutMs} ms` : `Could not reach OpenRouter: ${(error as Error).message}`,
        { cause: error },
      );
    } finally {
      clearTimeout(timer);
    }
  };

  let last: Attempt | null = null;
  for (let attemptNumber = 0; attemptNumber <= retries; attemptNumber++) {
    last = await attempt();
    if (last.status >= 200 && last.status < 300) break;
    const code = codeForStatus(last.status);
    const canRetry = (code === 'rate_limited' || code === 'provider_error') && attemptNumber < retries;
    if (!canRetry) {
      const detail = errorMessageOf(last.body);
      throw new OpenRouterError(code, `OpenRouter ${last.status}${detail ? `: ${detail}` : ''}`, {
        status: last.status,
        retryAfterMs: retryAfterMs(last.headers) ?? undefined,
      });
    }
    const wait = retryAfterMs(last.headers) ?? Math.min(500 * 2 ** attemptNumber, 8_000);
    await sleep(wait);
  }

  const ok = last!;
  let parsed: {
    id?: string;
    model?: string;
    choices?: { message?: { content?: unknown }; finish_reason?: string }[];
    usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; cost?: number };
  };
  try {
    parsed = JSON.parse(ok.body) as typeof parsed;
  } catch (error) {
    throw new OpenRouterError('empty_reply', 'OpenRouter returned a body that is not JSON', { status: ok.status, cause: error });
  }
  const choice = parsed.choices?.[0];
  const content = choice?.message?.content;
  const text = typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((part) => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string' ? (part as { text: string }).text : '')).join('')
      : '';
  if (!text.trim()) {
    throw new OpenRouterError('empty_reply', `OpenRouter returned no text (finish_reason: ${choice?.finish_reason ?? 'none'})`, { status: ok.status });
  }
  const number = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
  return {
    id: parsed.id ?? null,
    model: parsed.model ?? model,
    text,
    finishReason: choice?.finish_reason ?? null,
    usage: {
      promptTokens: number(parsed.usage?.prompt_tokens),
      completionTokens: number(parsed.usage?.completion_tokens),
      totalTokens: number(parsed.usage?.total_tokens),
      costUsd: number(parsed.usage?.cost),
    },
  };
}
