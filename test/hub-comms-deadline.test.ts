// Deadlines on comms envelopes (#616): `mail_send`/`channel_post` take `by` (minutes from now), `mail_check` marks an
// envelope OVERDUE, the bus health calls a missed deadline stuck however old the envelope, and `hub://mail` shows it.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { commsTools, type Tool } from '../hub/comms.ts';
import { mailboxOf } from '../hub/comms-store.ts';
import { alertText, busHealth, DEFAULT_BUS } from '../hub/health.ts';
import { Store } from '../hub/store.ts';
import { test, finishFile, agent, MCP } from './hub-helpers.ts';

const scratchStore = () => new Store(join(mkdtempSync(join(tmpdir(), 'comms-dl-')), 'hub.db'));
const run = (tools: Tool[], name: string, args: Record<string, unknown>, bot: string) =>
  tools.find((t) => t.name === name)!.run(args, bot);

test('mail_send and channel_post take by: mail_check shows the deadline and marks it overdue', async () => {
  const store = scratchStore();
  const box = mailboxOf(store);
  const tools = commsTools(box);
  await run(tools, 'mail_send', { msgId: 'm1', toBot: 'reviewer', subject: 'please answer', body: 'x', by: 2 }, 'coder');

  const sent = Date.now();
  // A deadline is a header: shown, no body, not overdue before its time.
  const soon = box.check('reviewer', sent);
  assert.equal(soon.length, 1);
  assert.equal(typeof soon[0]!.deadline, 'number');
  assert.equal(soon[0]!.overdueMin, null);
  assert.equal('body' in soon[0]!, false);
  // `by: 2` unread for 3 minutes is one minute overdue.
  assert.equal(box.check('reviewer', sent + 3 * 60_000)[0]!.overdueMin, 1);

  // A channel post puts the same deadline on each member's envelope.
  store.createRoom('dev', ['reviewer'], 'coder');
  await run(tools, 'channel_post', { msgId: 'p1', channelId: 'dev', subject: 'standup', body: 'x', by: 5 }, 'coder');
  const post = box.check('reviewer', sent + 6 * 60_000).find((e) => e.msgId === 'p1:reviewer')!;
  assert.equal(typeof post.deadline, 'number');
  assert.equal(post.overdueMin, 1);
  store.close();
});

test('the bus health calls a missed deadline stuck, whatever the age, and names the sender', () => {
  const store = scratchStore();
  const sent = Date.now();
  mailboxOf(store).send({ msgId: 'm1', from: 'coder', to: 'reviewer', subject: 'answer needed', body: 'x', by: 2 });
  const after = sent + 3 * 60_000; // 3 minutes on: still under stuckMs (10 min), but one minute past the deadline

  const h = busHealth(store, DEFAULT_BUS, after);
  const q = h.queues.find((x) => x.kind === 'member' && x.name === 'reviewer')!;
  assert.ok(q, 'a member whose only mail is a comms envelope is a bus queue');
  assert.equal(q.stuck, true);
  assert.match(q.why!, /deadline missed: coder "answer needed"/);
  assert.equal(h.alerts.length, 1);
  assert.match(alertText(q), /bus\.alert: member reviewer: deadline missed/);
  assert.match(alertText(q), /coder/);

  // The same envelope without `by` is not stuck before stuckMs.
  const plain = scratchStore();
  mailboxOf(plain).send({ msgId: 'm2', from: 'coder', to: 'reviewer', subject: 'answer needed', body: 'x' });
  const h2 = busHealth(plain, DEFAULT_BUS, after);
  assert.equal(h2.queues.find((x) => x.name === 'reviewer')!.stuck, false);
  assert.equal(h2.alerts.length, 0);
  store.close();
  plain.close();
});

test('the hub://mail resource shows the deadline', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'comms-mail-'));
  const file = join(dir, 'c.json');
  writeFileSync(file, JSON.stringify({ db: 'hub.db', agents: [agent('coder'), agent('reviewer')] }));
  const store = new Store(join(dir, 'hub.db'));
  store.commsSend({ msgId: 'M1', from: 'coder', to: 'reviewer', subject: 'answer', body: 'x', by: 2 });
  const deadline = store.commsOpen()[0]!.deadline;
  assert.equal(typeof deadline, 'number');

  const c = new Client({ name: 'human', version: '0' });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [MCP], stderr: 'ignore', env: { ...process.env as Record<string, string>, HUB_CONFIG: file } }));
  const res = await c.readResource({ uri: 'hub://mail' });
  const rows = JSON.parse((res.contents[0] as { text: string }).text) as { msgId: string; deadline: number | null }[];
  assert.deepEqual(rows.map((r) => [r.msgId, r.deadline]), [['M1', deadline]]);
  await c.close();
  store.close();
});

finishFile();
