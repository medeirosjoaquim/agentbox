// Local adapter for service bots: a script with a bot token can read its inbox over a loopback HTTP endpoint
// and reply in-thread, without a model session and without a human credential. Bots are not agents: they get no
// session, no task queue and no turn, but they can answer a message with reply_to, so a reply that names a
// waiting task's question resumes it, exactly like an agent's reply does.
// The hub registers the bots from `bots` in the config at startup; tokens are generated here and never stored.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import { z } from 'zod';
import type { HubConfig } from './config.ts';
import type { Store } from './store.ts';

/** What the hub knows about one bot: its name, its role and the token that authenticates it. */
export type BotInfo = { name: string; role: string; token: string };

const ok = (data: unknown) => ({
  content: [{ type: 'text' as const, text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }],
});
const fail = (text: string) => ({ content: [{ type: 'text' as const, text }], isError: true });

const BOT_NAME = /^[a-z][a-z0-9-]{0,20}$/;
const BOT_ROLE = /^[a-z][a-z0-9-]{0,20}$/;
const digest = (s: string) => createHash('sha256').update(s).digest();

/**
 * The hub's side of the bot adapter. Bots are registered from the config; each gets a fresh token here, like
 * agent tokens, so a bot's identity comes from its token and never from tool input.
 */
export class Bots {
  private bots = new Map<string, BotInfo>();

  /** Creates a bot with a fresh token. `token` overrides it for a bot whose token you already hold. */
  register(name: string, role: string, token?: string): BotInfo {
    if (!BOT_NAME.test(name)) throw new Error(`Bot name "${name}" must match ${BOT_NAME}.`);
    if (!BOT_ROLE.test(role)) throw new Error(`Bot role "${role}" must match ${BOT_ROLE}.`);
    if (this.bots.has(name)) throw new Error(`Bot "${name}" is already registered.`);
    const info: BotInfo = { name, role, token: token ?? randomBytes(32).toString('hex') };
    this.bots.set(name, info);
    return info;
  }
  get(name: string) { return this.bots.get(name); }
  list() { return [...this.bots.values()]; }
  /** The bot a token belongs to, or undefined. Compared by hash, so a mismatch leaks nothing. */
  forToken(token: string): BotInfo | undefined {
    const given = digest(token);
    for (const b of this.bots.values()) if (timingSafeEqual(digest(b.token), given)) return b;
    return undefined;
  }
  /**
   * Writes each bot's token to `dir/<name>.token` with mode 0600, so a script can pick it up without the hub
   * printing secrets to a log. Returns the paths written. Bots are loopback-only, so these are local files.
   */
  writeTokens(dir: string): string[] {
    mkdirSync(dir, { recursive: true });
    const paths: string[] = [];
    for (const b of this.bots.values()) {
      const path = join(dir, `${b.name}.token`);
      writeFileSync(path, `${b.token}\n`, { mode: 0o600 });
      paths.push(path);
    }
    return paths;
  }
}

type BotDeps = { cfg: HubConfig; store: Store; bots: Bots };

/**
 * The tools one bot sees. `me` comes from its token, never from tool input. A bot may read its inbox and reply;
 * it has no fleet control, no PR creation and no human access. `subscribe` scopes the inbox to one room (task).
 */
function toolsFor(me: BotInfo, { cfg, store, bots }: BotDeps) {
  const mcp = new McpServer({ name: 'hub-bot', version: '0.1.0' });

  mcp.registerTool('subscribe', {
    description: 'Read your unread messages, oldest first. Set task_id to subscribe to one room (that task only); ' +
      'omit it for everything addressed to you. Each message has an id, which reply_to of reply names. ' +
      'Uses a durable cursor: on reconnection, you resume from where you left off.',
    inputSchema: { task_id: z.number().int().optional() },
  }, async ({ task_id }) => {
    const mail = task_id !== undefined ? store.takeUnreadForTask(me.name, task_id) : store.takeUnread(me.name);
    // Update cursor to the last message ID we've seen
    if (task_id !== undefined && mail.length > 0) {
      const lastId = Math.max(...mail.map(m => m.id));
      store.updateBotCursor(me.name, task_id, lastId);
    }
    return mail.length ? ok(mail.map(({ id, sender, task_id, body, reply_to }) => ({ id, from: sender, task_id, body, reply_to }))) : ok('No new messages.');
  });

  mcp.registerTool('reply', {
    description: 'Answer a message, or send a new one. Set reply_to to the message id you answer: only a reply that names '
      + 'the question resumes whoever waits for it. A message without reply_to is plain mail. The reply is linked to the '
      + 'task of the message you answer, or to task_id if you give one.',
    inputSchema: {
      to: z.string(),
      body: z.string().min(1).max(8000),
      reply_to: z.number().int().optional(),
      task_id: z.number().int().optional(),
    },
  }, async ({ to, body, reply_to, task_id }) => {
    if (to === me.name) return fail('You cannot message yourself.');
    if (to !== 'human' && !cfg.agents.some((a) => a.name === to)) return fail(`Unknown agent "${to}". Use list_agents.`);
    let taskId: number | null = task_id ?? null;
    if (reply_to !== undefined) {
      const asked = store.message(reply_to);
      if (!asked || asked.recipient !== me.name || asked.sender !== to) return fail(`Message ${reply_to} is not a message you got from "${to}".`);
      taskId = asked.task_id; // the reply stays in the room of the message it answers
    }
    if (task_id !== undefined && !store.task(task_id)) return fail(`No task ${task_id}.`);
    const id = store.send({ from: me.name, to, body, taskId, replyTo: reply_to ?? null });
    return ok(`Sent as message ${id}.`);
  });

  mcp.registerTool('list_agents', { description: 'List the agents and bots you can message, with their roles.' }, async () =>
    ok([...cfg.agents.map(({ name, role }) => ({ name, role })), ...bots.list().map(({ name, role }) => ({ name, role, bot: true })), { name: 'human', role: 'owner' }]));

  mcp.registerTool('acknowledge', {
    description: 'Commit that you have processed messages up to a given ID in a task. ' +
      'On reconnection, you will resume from this cursor. Use after processing messages.',
    inputSchema: { task_id: z.number().int(), message_id: z.number().int() },
  }, async ({ task_id, message_id }) => {
    store.updateBotCursor(me.name, task_id, message_id);
    return ok(`Cursor updated: bot "${me.name}" has processed up to message ${message_id} in task ${task_id}.`);
  });

  return mcp;
}

/**
 * Starts the bot endpoint on 127.0.0.1. Each request authenticates with `Authorization: Bearer <bot token>` and
 * gets a stateless MCP server, like the agent endpoint. Bots listen on the same loopback, never beyond it.
 */
export function startBotServer(deps: BotDeps): Promise<Server> {
  const { bots } = deps;
  const http = createServer(async (req, res) => {
    const reject = (code: number) => res.writeHead(code).end();
    try {
      if (req.url !== '/bots') return reject(404);
      const me = bots.forToken(/^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '');
      if (!me) return reject(401);
      if (req.method !== 'POST') return reject(405);

      // Stateless: one server per request, so hub restarts never break a bot's connection.
      const mcp = toolsFor(me, deps);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on('close', () => { void transport.close(); void mcp.close(); });
      await mcp.connect(transport);
      await transport.handleRequest(req, res);
    } catch (e) {
      console.error('[bot]', e);
      if (!res.headersSent) reject(500);
    }
  });
  return new Promise((resolve, rejectStart) => {
    http.once('error', rejectStart);
    http.listen(0, '127.0.0.1', () => resolve(http));
  });
}