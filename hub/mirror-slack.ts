// The Slack MirrorSink (#607, part of the human mirror #577): posts a channel's mirrored text to a Slack
// channel with the chat.postMessage API, over the hub host's own fetch.
//
// The bot token is read at call time from the env variable named in `mirror.slack.tokenEnv` (#607), on the
// hub host only: it is never written to a file, a log, a commit or an agent's environment. The sink is off
// unless `mirror.slack` is in the config, and tests point `baseUrl` at a local fake server: no test ever
// calls Slack.
//
// The class matches the MirrorSink contract of hub/mirror-sink.ts (#606) structurally: `post(text, room)`
// and `health()`. hub/notify.ts (or-coder-4, #577) does the wiring and owns the fallback when a post fails.
export const SLACK_API_BASE_URL = 'https://slack.com/api';

export type SlackMirrorErrorCode = 'missing_token' | 'no_channel' | 'http' | 'api' | 'network' | 'timeout';

/** A failed Slack mirror call with a stable code, so the hub logs one event and never parses a message. */
export class SlackMirrorError extends Error {
  readonly code: SlackMirrorErrorCode;
  readonly status: number | null;

  constructor(code: SlackMirrorErrorCode, message: string, options: { status?: number; cause?: unknown } = {}) {
    super(message);
    this.name = 'SlackMirrorError';
    this.code = code;
    this.status = options.status ?? null;
    if (options.cause !== undefined) this.cause = options.cause;
  }
}

export type SlackMirrorSinkOptions = {
  /** The hub-host env variable that holds the bot token; never the token itself. */
  tokenEnv: string;
  /** The channel a post with an empty room goes to (a Slack channel id such as C0123456789). */
  channel?: string;
  /** Slack API base. Tests point it at a local fake server; never a real Slack call in tests. */
  baseUrl?: string;
  /** Test seams: a fetch implementation and an environment to read the token from. */
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
};

/** What Slack answers for chat.postMessage and auth.test: `{ ok: true, ... }` or `{ ok: false, error }`. */
type SlackReply = { ok?: boolean; error?: string };

/** Posts mirrored text to one Slack channel. One instance per configured mirror. */
export class SlackMirrorSink {
  readonly options: SlackMirrorSinkOptions;
  private readonly env: NodeJS.ProcessEnv;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: SlackMirrorSinkOptions) {
    this.options = options;
    this.env = options.env ?? process.env;
    this.baseUrl = (options.baseUrl ?? SLACK_API_BASE_URL).replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  /** The token, from the named env variable only. */
  private token(): string {
    const name = this.options.tokenEnv;
    const value = (this.env[name] ?? '').trim();
    if (!value) throw new SlackMirrorError('missing_token', `${name} is not set on the hub host; the Slack mirror cannot post.`);
    return value;
  }

  /** Post one already-shortened text to `room` (a Slack channel id), or to the configured channel. */
  async post(text: string, room: string): Promise<void> {
    const channel = (room || this.options.channel || '').trim();
    if (!channel) throw new SlackMirrorError('no_channel', 'SlackMirrorSink.post needs a room or a configured channel');
    const reply = await this.call('chat.postMessage', { channel, text }, this.token());
    if (reply.ok !== true) throw new SlackMirrorError('api', `Slack chat.postMessage failed: ${reply.error ?? 'unknown error'}`);
  }

  /** True when the token is set and Slack accepts it. A health check never throws. */
  async health(): Promise<boolean> {
    const value = (this.env[this.options.tokenEnv] ?? '').trim();
    if (!value) return false;
    try {
      const reply = await this.call('auth.test', {}, value);
      return reply.ok === true;
    } catch {
      return false;
    }
  }

  /** One POST to the Slack API, ended after `timeoutMs`. The token never appears in an error. */
  private async call(method: string, body: Record<string, unknown>, token: string): Promise<SlackReply> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/${method}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
      const aborted = (error as { name?: string }).name === 'AbortError';
      throw new SlackMirrorError(
        aborted ? 'timeout' : 'network',
        aborted ? `Slack ${method} timed out after ${this.timeoutMs} ms` : `Could not reach Slack: ${(error as Error).message}`,
        { cause: error },
      );
    } finally {
      clearTimeout(timer);
    }
    const raw = await response.text();
    if (!response.ok) throw new SlackMirrorError('http', `Slack ${method} answered ${response.status}`, { status: response.status });
    try {
      return JSON.parse(raw) as SlackReply;
    } catch (error) {
      throw new SlackMirrorError('api', `Slack ${method} answered a body that is not JSON`, { status: response.status, cause: error });
    }
  }
}
