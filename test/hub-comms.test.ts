// Comms tools (#574): mail_send, channel_post, mail_check, mail_read — one implementation (hub/comms.ts) over one
// mailbox store (hub/comms-store.ts), reached three ways: the hub's MCP endpoint, the `/comms` endpoint a plain pi
// worker's extension uses, and the pi-durable extension (hub/comms-extension.ts).
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { commsTools, type Wake } from '../hub/comms.ts';
import { commsDurableExtension, commsPiTools } from '../hub/comms-extension.ts';
import { mailboxOf } from '../hub/comms-store.ts';
import { Store } from '../hub/store.ts';
import { test, finishFile, hub, client, agent } from './hub-helpers.ts';

const scratchStore = () => new Store(join(mkdtempSync(join(tmpdir(), 'comms-')), 'hub.db'));
/** The JSON a comms tool call returns, whatever world it ran in. */
const body = (r: unknown) => JSON.parse((r as { content: { text: string }[] }).content[0]!.text);

test('the mailbox over the store: send is idempotent, check hides bodies, read claims, a post reaches the others', () => {
  const store = scratchStore();
  const box = mailboxOf(store);
  store.createRoom('dev', ['reviewer', 'planner'], 'coder');

  // Idempotent on the sender's msgId: the same id writes once, however often it is repeated.
  assert.deepEqual(box.send({ msgId: 'm1', from: 'coder', to: 'reviewer', subject: 'hello', body: 'body one' }), { msgId: 'm1', created: true });
  assert.deepEqual(box.send({ msgId: 'm1', from: 'coder', to: 'reviewer', subject: 'hello', body: 'body one' }), { msgId: 'm1', created: false });

  // Headers only, and only the reader's own mailbox.
  const inbox = box.check('reviewer');
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0]!.msgId, 'm1');
  assert.equal(inbox[0]!.sender, 'coder');
  assert.equal(inbox[0]!.kind, 'mail');
  assert.equal(inbox[0]!.chars, 'body one'.length);
  assert.equal('body' in inbox[0]!, false);
  assert.deepEqual(box.check('planner'), []);

  // The claim is atomic and returns the body; a repeat returns the same letter, another bot gets nothing.
  assert.equal(box.read('m1', 'reviewer')!.body, 'body one');
  assert.equal(box.read('m1', 'reviewer')!.body, 'body one');
  assert.equal(box.read('m1', 'planner'), null);

  // A channel post: one envelope per other member, `<msgId>:<member>`, and never one for the sender.
  const post = box.post({ msgId: 'p1', from: 'coder', channelId: 'dev', subject: 'standup', body: 'notes' });
  assert.deepEqual(post.delivered, ['reviewer', 'planner']);
  assert.deepEqual(box.check('reviewer').map((e) => e.msgId), ['m1', 'p1:reviewer']);
  assert.deepEqual(box.check('planner').map((e) => e.msgId), ['p1:planner']);
  assert.deepEqual(box.check('coder'), []);
  store.close();
});

test('a mail wakes its addressee only; a channel post wakes the other subscribers only', async () => {
  const store = scratchStore();
  store.createRoom('dev', ['reviewer', 'planner'], 'coder');
  const wakes: Wake[] = [];
  const tools = commsTools(mailboxOf(store), (w) => wakes.push(w));
  const run = (name: string, args: Record<string, unknown>, bot: string) => tools.find((t) => t.name === name)!.run(args, bot);

  await run('mail_send', { msgId: 'm1', toBot: 'reviewer', subject: 's', body: 'b' }, 'coder');
  assert.deepEqual(wakes.map((w) => [w.class, w.by, w.to]), [['comms.mail', 'coder', ['reviewer']]]);
  // The same msgId again writes nothing and wakes nobody.
  await run('mail_send', { msgId: 'm1', toBot: 'reviewer', subject: 's', body: 'b' }, 'coder');
  assert.equal(wakes.length, 1);
  await run('channel_post', { msgId: 'p1', channelId: 'dev', subject: 's', body: 'b' }, 'coder');
  assert.deepEqual(wakes.at(-1), { class: 'comms.channel', by: 'coder', to: ['reviewer', 'planner'], subject: 's', msgId: 'p1' });
  // The readers are replay safe; the writers are not, and dedupe on their msgId.
  assert.deepEqual(tools.map((t) => [t.name, t.replay]), [['mail_send', 'unsafe'], ['channel_post', 'unsafe'], ['mail_check', 'safe'], ['mail_read', 'unsafe']]);

  // mail_check shows your own mailbox only: another bot's is refused, not read.
  await assert.rejects(() => run('mail_check', { botId: 'planner' }, 'coder'), /mail_check shows coder's mail only/);
  store.close();
});

test('the same four calls work over the hub MCP endpoint and the /comms extension endpoint on one store', async () => {
  const { cfg, store, tokens } = await hub({ tickMs: 10_000, agents: [agent('coder'), agent('reviewer'), agent('planner')] });
  const mcp = await client(cfg.port, tokens.of('coder'));
  const reviewer = await client(cfg.port, tokens.of('reviewer'));
  const call = (c: Client, name: string, args: Record<string, unknown>) => c.callTool({ name, arguments: args });

  // Open a channel and post to it; the sender is a member but gets no envelope of its own post.
  await call(mcp, 'room_open', { name: 'dev', members: ['reviewer', 'planner'] });
  await call(mcp, 'mail_send', { msgId: 'M1', toBot: 'reviewer', subject: 'direct', body: 'hi' });
  const posted = body(await call(mcp, 'channel_post', { msgId: 'P1', channelId: 'dev', subject: 'post', body: 'to all' }));
  assert.deepEqual(posted.delivered, ['reviewer', 'planner']);

  // reviewer's mailbox over MCP: headers only, no bodies.
  const headers = body(await call(reviewer, 'mail_check', {}));
  assert.deepEqual(headers.map((h: { msgId: string }) => h.msgId), ['M1', 'P1:reviewer']);
  assert.equal(headers.every((h: Record<string, unknown>) => !('body' in h)), true);
  assert.equal(store.commsCheck('coder').length, 0);

  // The plain pi extension endpoint (a worker POSTs to /comms under its token), against the same store.
  const ext = async (token: string, tool: string, args: Record<string, unknown>) =>
    JSON.parse(await (await fetch(`http://127.0.0.1:${cfg.port}/comms`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ tool, args }) })).text());
  const listed = await ext(tokens.of('coder'), '_tools', {});
  assert.deepEqual(listed.tools.map((t: { name: string }) => t.name), ['mail_send', 'channel_post', 'mail_check', 'mail_read']);
  const read = await ext(tokens.of('reviewer'), 'mail_read', { msgId: 'M1' });
  assert.equal(read.data.body, 'hi');
  assert.equal(store.commsCheck('reviewer').find((e) => e.msgId === 'M1')?.status, 'claimed');
  const unauth = await fetch(`http://127.0.0.1:${cfg.port}/comms`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tool: 'mail_check', args: {} }) });
  assert.equal(unauth.status, 401);
});

test('the pi-durable and plain pi extensions run the one implementation under the worker\'s name', async () => {
  const store = scratchStore();
  const tools = commsTools(mailboxOf(store));

  const durable = commsDurableExtension(tools, 'coder');
  assert.equal(durable.name, 'comms');
  assert.deepEqual((durable.tools ?? []).map((t) => [t.name, t.replay]), [['mail_send', 'unsafe'], ['channel_post', 'unsafe'], ['mail_check', 'safe'], ['mail_read', 'unsafe']]);
  // execute is the same implementation, as the worker that installed the extension.
  const send = durable.tools!.find((t) => t.name === 'mail_send') as unknown as { execute: (a: Record<string, unknown>) => Promise<unknown> };
  await send.execute({ msgId: 'E1', toBot: 'reviewer', subject: 's', body: 'durable' });
  assert.deepEqual(store.commsCheck('reviewer').map((e) => e.msgId), ['E1']);

  // plain pi: the same objects for registerTool, reached through `call`; here as the reader.
  const pi = commsPiTools(tools, (name, args) => tools.find((t) => t.name === name)!.run(args, 'reviewer'));
  assert.deepEqual(pi.map((t) => t.name), ['mail_send', 'channel_post', 'mail_check', 'mail_read']);
  const check = pi.find((t) => t.name === 'mail_check') as unknown as { execute: (id: string, a: Record<string, unknown>) => Promise<{ content: { text: string }[] }> };
  const reviewerMail = JSON.parse((await check.execute('c1', {})).content[0]!.text);
  assert.deepEqual(reviewerMail.map((e: { msgId: string }) => e.msgId), ['E1']);
  store.close();
});

finishFile();
