// AMP-1 (#573): channels and the unified mailbox on the messages table. One envelope per msg_id, one per member for
// a channel post, each claimable once; an expired claim is unread again; old mail stays listable.
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../hub/store.ts';
import { agent, assert, clock, finishFile, scratch, test } from './hub-helpers.ts';

finishFile();

const open = (dir = scratch()) => { const store = new Store(join(dir, 'hub.db')); return { store, db: join(dir, 'hub.db') }; };

test('the same msgId sent twice is one envelope; a channel post to three members is three, each claimable once', () => {
  const { store } = open();
  store.createChannel('ops', 'operations', 'slack#ops');
  for (const bot of ['supervisor', 'batch-1', 'batch-2', 'watchdog']) store.joinChannel('ops', bot);
  assert.deepEqual(store.channelMembers('ops'), ['batch-1', 'batch-2', 'supervisor', 'watchdog']); // joined in one second: by name
  assert.deepEqual(store.channelsOf('batch-1'), ['ops']);
  const direct = store.sendMail({ msgId: 'm-1', from: 'supervisor', to: 'batch-1', subject: 'run the suite', body: 'Run the whole suite, twice.' });
  const again = store.sendMail({ msgId: 'm-1', from: 'supervisor', to: 'batch-2', subject: 'other', body: 'Something else entirely.' });
  assert.deepEqual([direct.replayed, again.replayed, direct.id === again.id], [false, true, true]); // one envelope for one key, whoever asks again
  const post = store.postToChannel({ msgId: 'm-2', from: 'supervisor', channelId: 'ops', subject: 'status?', body: 'Report your status.' });
  assert.deepEqual(post.map((p) => [p.to, p.replayed]), [['batch-1', false], ['batch-2', false], ['watchdog', false]]); // the sender gets none
  const repost = store.postToChannel({ msgId: 'm-2', from: 'supervisor', channelId: 'ops', subject: 'status?', body: 'Report your status.' });
  assert.ok(repost.every((p) => p.replayed) && repost.every((p, i) => p.id === post[i]!.id)); // sent twice: none twice
  const box = store.mailbox('batch-1');
  assert.deepEqual(box.map((m) => [m.msg_id, m.channel_id, m.msg_type, m.subject, m.status, m.chars]), [
    ['m-1', null, 'direct', 'run the suite', 'unread', 27], ['m-2:batch-1', 'ops', 'channel', 'status?', 'unread', 19],
  ]);
  assert.ok(box.every((m) => !('body' in m))); // headers only
  // Each envelope is claimed once, by its addressee only.
  assert.equal(store.claimMail('m-2:batch-1', 'batch-2', 60_000), null); // not theirs
  assert.equal(store.claimMail('m-2:batch-1', 'batch-1', 60_000), 'Report your status.');
  assert.equal(store.claimMail('m-2:batch-1', 'batch-1', 60_000), null); // claimed already
  assert.equal(store.mailbox('batch-1', ['claimed']).map((m) => m.msg_id).join(), 'm-2:batch-1');
  store.mailDone('m-2:batch-1', 'batch-1');
  assert.deepEqual(store.mailbox('batch-1').map((m) => m.msg_id), ['m-1']); // done is not open any more
  assert.equal(store.claimMail('m-2:batch-1', 'batch-1', 60_000), null); // and not claimable again
  store.close();
});

test('a claim past its TTL is unread again and can be claimed by the next reader; inside the TTL it stays', () => {
  const { store } = open();
  const c = clock();
  store.sendMail({ msgId: 'job', from: 'supervisor', to: 'batch-1', body: 'Do it.' });
  assert.equal(store.claimMail('job', 'batch-1', 1_000, c.now()), 'Do it.');
  assert.equal(store.expireMailClaims(c.now() + 500), 0);
  assert.equal(store.claimMail('job', 'batch-1', 1_000, c.now()), null);
  c.advance(1_001);
  assert.equal(store.expireMailClaims(c.now()), 1);
  assert.equal(store.mailbox('batch-1')[0]!.status, 'unread');
  assert.equal(store.claimMail('job', 'batch-1', 1_000, c.now()), 'Do it.');
  store.close();
});

test('a channel post with no members but the sender makes no envelope; an unknown channel is refused', () => {
  const { store } = open();
  store.createChannel('empty');
  store.joinChannel('empty', 'supervisor');
  assert.deepEqual(store.postToChannel({ msgId: 'x', from: 'supervisor', channelId: 'empty', body: 'hi' }), []);
  assert.throws(() => store.postToChannel({ msgId: 'x', from: 'supervisor', channelId: 'nope', body: 'hi' }), /No channel "nope"/);
  assert.throws(() => store.sendMail({ msgId: ' ', from: 'a', to: 'b', body: 'x' }), /msgId is required/);
  store.leaveChannel('empty', 'supervisor');
  assert.deepEqual(store.channelMembers('empty'), []);
  store.close();
});

test('a restart keeps the mailbox; an upgrade from the schema before #573 keeps the old mail listable', () => {
  const { store, db } = open();
  store.sendMail({ msgId: 'keep', from: 'supervisor', to: 'batch-1', body: 'Still here.' });
  store.claimMail('keep', 'batch-1', 60_000);
  store.close();
  const reopened = new Store(db);
  assert.deepEqual(reopened.mailbox('batch-1', ['claimed']).map((m) => [m.msg_id, m.status]), [['keep', 'claimed']]);
  assert.equal(reopened.channel('ops'), null);
  reopened.close();

  // A database from before this change: messages without the five columns, and two rows of old mail.
  const old = join(scratch(), 'hub.db');
  const raw = new DatabaseSync(old);
  raw.exec(`CREATE TABLE run_steps (id INTEGER PRIMARY KEY); CREATE TABLE event_log (id INTEGER PRIMARY KEY);
    CREATE TABLE messages (id INTEGER PRIMARY KEY, sender TEXT NOT NULL, recipient TEXT NOT NULL, task_id INTEGER, body TEXT NOT NULL,
    reply_to INTEGER, created_at INTEGER NOT NULL DEFAULT (unixepoch()), read_at INTEGER, urgent INTEGER NOT NULL DEFAULT 0,
    sent_ms INTEGER, delivered_ms INTEGER, acknowledged_ms INTEGER, delivery_id TEXT, msg_id TEXT, body_summary TEXT);`);
  raw.prepare("INSERT INTO messages (sender, recipient, body, read_at) VALUES ('human', 'coder', 'read already', 1), ('coder', 'human', 'never read', NULL)").run();
  raw.close();
  const upgraded = new Store(old);
  assert.deepEqual(upgraded.mailbox('human').map((m) => [m.msg_id, m.status, m.body_summary, m.chars]), [[null, 'unread', null, 10]]); // the old unread one
  assert.deepEqual(upgraded.mailbox('coder', ['done']).map((m) => [m.status, m.chars]), [['done', 12]]); // the read one is done
  assert.equal(upgraded.claimMail('no-such-id', 'human', 1000), null); // old mail has no msg_id: it is read by the old route, not claimed here
  assert.equal(upgraded.recentMessages().length, 2); // and the old route still lists both
  upgraded.createChannel('ops', 'after the upgrade');
  assert.equal(upgraded.channel('ops')!.topic, 'after the upgrade');
  upgraded.close();
});

test('the old mail route and the new one share one table: a sent message is an unread envelope, and reading it by turn makes it done', () => {
  const { store } = open();
  const id = store.send({ from: 'human', to: agent('coder').name, body: 'old route', taskId: null, msgId: 'old-1' });
  assert.deepEqual(store.mailbox('coder').map((m) => [m.msg_id, m.status]), [['old-1', 'unread']]);
  store.takeUnread('coder');
  assert.deepEqual(store.mailbox('coder', ['done']).map((m) => [m.id, m.msg_id]), [[id, 'old-1']]);
  store.sendMail({ msgId: 'new-1', from: 'human', to: 'coder', body: 'new route' });
  assert.deepEqual(store.mailbox('coder').map((m) => [m.msg_id, m.status]), [['new-1', 'unread']]);
  store.takeUnread('coder'); // the old route reads it too, and it is done in the mailbox
  assert.deepEqual(store.mailbox('coder', ['done']).map((m) => [m.msg_id, m.status]), [['old-1', 'done'], ['new-1', 'done']]);
  store.close();
});
