// Comms tools (#574, AMP-2): mail_send, channel_post, mail_check, mail_read, from one implementation for three worlds:
// the hub's MCP, a plain pi extension and a pi-durable extension. The tools call a Mailbox; where the envelopes live
// is the adapter's business (#573 lands the mailbox tables), so this file has no SQL and no schema.
//
// Replay (pi-durable): mail_check is safe to run again. mail_send and channel_post are marked unsafe and are made
// harmless to repeat by the msgId: the same id writes nothing more and wakes nobody. mail_read claims, so unsafe.

/** One envelope's headers, as mail_check lists them: no body. `deadline` is ms since the epoch, `overdueMin` whole minutes past it (#616). */
export type Envelope = { msgId: string; channelId: string | null; sender: string; subject: string; kind: 'mail' | 'channel'; chars: number; status: 'unread' | 'claimed'; createdAt: number; deadline: number | null; overdueMin: number | null };
export type Letter = Envelope & { body: string };

/** What the comms tools need from a store. `bot` is always the caller, from its credentials, never from tool input. */
export type Mailbox = {
  /** A direct message. Idempotent on the sender's msgId: a repeat returns created false and writes nothing. `by` (minutes from now) sets a deadline (#616). */
  send(m: { msgId: string; from: string; to: string; subject: string; body: string; by?: number }): { msgId: string; created: boolean };
  /** A channel post: one envelope per member, `<msgId>:<member>`, idempotent the same way. `by` sets the same deadline on each (#616). Returns who got one. */
  post(m: { msgId: string; from: string; channelId: string; subject: string; body: string; by?: number }): { msgId: string; created: boolean; delivered: string[] };
  check(bot: string, now?: number): Envelope[];
  /** Claims the letter for `bot` and returns it with its body; null when there is none such or it is another bot's. */
  read(msgId: string, bot: string, now?: number): Letter | null;
};

/** A tool as every world registers it: JSON Schema for the parameters (pi validates JSON Schema, the MCP SDK takes it raw). */
export type Tool = {
  name: 'mail_send' | 'channel_post' | 'mail_check' | 'mail_read';
  description: string;
  parameters: Record<string, unknown>;
  replay: 'safe' | 'unsafe';
  run: (args: Record<string, unknown>, bot: string) => Promise<unknown>;
};

const LIMITS = { subject: 200, body: 20_000, id: 100 };
const str = (max: number, description: string) => ({ type: 'string', minLength: 1, maxLength: max, description });
const id = (description: string) => ({ type: 'string', minLength: 1, maxLength: LIMITS.id, pattern: '^[^\\s]+$', description });
/** `by` (#616): whole minutes from now until the envelope's deadline. */
const minutes = (description: string) => ({ type: 'integer', minimum: 1, maximum: 10_080, description });

/** What a tool call woke, for the hub to act on: the addressee of a mail, or the members a channel post reached. */
export type Wake = { class: 'comms.mail' | 'comms.channel'; by: string; to: string[]; subject: string; msgId: string };

/**
 * The four tools over `mailbox`. `wake` is told, once per new envelope set, whom to wake: never the sender.
 * `botId` in mail_check is the caller's own name or omitted; another bot's mailbox is never read through it.
 */
export function commsTools(mailbox: Mailbox, wake: (w: Wake) => void = () => {}): Tool[] {
  const need = (args: Record<string, unknown>, key: string): string => {
    const v = args[key];
    if (typeof v !== 'string' || !v.trim()) throw new Error(`${key} is required.`);
    return v;
  };
  return [
    {
      name: 'mail_send',
      description: 'Send a direct message to one bot. Idempotent on msgId: the same id sends once, however often repeated. Wakes the addressee. `by` sets a deadline in minutes; mail_check marks it OVERDUE after that.',
      parameters: { type: 'object', required: ['msgId', 'toBot', 'subject', 'body'], properties: {
        msgId: id('Yours to choose; a repeat with the same id and content sends nothing more'),
        toBot: id('The addressee, by name'), subject: str(LIMITS.subject, 'One line'), body: str(LIMITS.body, 'The message'),
        by: minutes('Deadline: minutes from now; the envelope is overdue after it') } },
      replay: 'unsafe',
      run: async (args, bot) => {
        const msgId = need(args, 'msgId'), toBot = need(args, 'toBot'), subject = need(args, 'subject'), body = need(args, 'body');
        const by = args.by === undefined ? undefined : Number(args.by);
        const { created } = mailbox.send({ msgId, from: bot, to: toBot, subject, body, by });
        if (created) wake({ class: 'comms.mail', by: bot, to: [toBot], subject, msgId });
        return { msgId, toBot, created };
      },
    },
    {
      name: 'channel_post',
      description: 'Post to a channel: every member gets one envelope. Idempotent on msgId. Wakes the members, never you. `by` sets a deadline in minutes; mail_check marks it OVERDUE after that.',
      parameters: { type: 'object', required: ['msgId', 'channelId', 'subject', 'body'], properties: {
        msgId: id('Yours to choose; a repeat with the same id and content posts nothing more'),
        channelId: id('The channel, by name'), subject: str(LIMITS.subject, 'One line'), body: str(LIMITS.body, 'The post'),
        by: minutes('Deadline: minutes from now; each envelope is overdue after it') } },
      replay: 'unsafe',
      run: async (args, bot) => {
        const msgId = need(args, 'msgId'), channelId = need(args, 'channelId'), subject = need(args, 'subject'), body = need(args, 'body');
        const by = args.by === undefined ? undefined : Number(args.by);
        const { created, delivered } = mailbox.post({ msgId, from: bot, channelId, subject, body, by });
        if (created) wake({ class: 'comms.channel', by: bot, to: delivered, subject, msgId });
        return { msgId, channelId, created, delivered };
      },
    },
    {
      name: 'mail_check',
      description: 'Your envelopes that are not claimed yet: headers only (msgId, channelId, sender, subject, kind, chars). Read one with mail_read.',
      parameters: { type: 'object', properties: { botId: id('Your own name; another bot\'s mailbox is never shown') } },
      replay: 'safe',
      run: async (args, bot) => {
        const who = args.botId === undefined ? bot : need(args, 'botId');
        if (who !== bot) throw new Error(`mail_check shows ${bot}'s mail only, not ${who}'s.`);
        return mailbox.check(bot);
      },
    },
    {
      name: 'mail_read',
      description: 'Claim one envelope of yours and read it in full. A repeat returns the same letter; another bot\'s envelope is not yours to read.',
      parameters: { type: 'object', required: ['msgId'], properties: { msgId: id('From mail_check') } },
      replay: 'unsafe',
      run: async (args, bot) => {
        const letter = mailbox.read(need(args, 'msgId'), bot);
        if (!letter) throw new Error(`No envelope ${args.msgId} for ${bot}.`);
        return letter;
      },
    },
  ];
}

/**
 * One tool object for pi's registerTool, plain pi or pi-durable: plain pi ignores `replay`, pi-durable replays a
 * `safe` tool and asks before an `unsafe` one. `call` reaches the implementation wherever it runs (in the hub).
 */
export function defineTool(tool: Tool, call: (name: string, args: Record<string, unknown>) => Promise<unknown>) {
  return {
    name: tool.name,
    label: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    replay: tool.replay,
    async execute(_id: string, args: Record<string, unknown>) {
      try { return { content: [{ type: 'text', text: JSON.stringify(await call(tool.name, args), null, 2) }], details: {} }; }
      catch (e) { return { content: [{ type: 'text', text: (e as Error).message }], details: { error: true } }; }
    },
  };
}
