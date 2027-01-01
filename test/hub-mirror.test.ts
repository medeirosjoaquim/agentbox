// The human mirror (#577): a channel's posts are copied to its sink as a one-line envelope, best-effort. A fake sink
// stands in for the real one, so no test makes a network call.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assert, test, finishFile, parseConfig } from './hub-helpers.ts';
import { Store } from '../hub/store.ts';
import { mailboxOf } from '../hub/comms-store.ts';
import { FakeMirrorSink, type MirrorSink } from '../hub/mirror-sink.ts';
import { SlackMirrorSink } from '../hub/mirror-slack.ts';
import { HumanMirror, mirrorEnvelope, mirrorSink, mirroringMailbox } from '../hub/mirror.ts';

/** A sink that always refuses, to prove a failing mirror never blocks a post. */
class FailingSink implements MirrorSink {
  async post(): Promise<void> { throw new Error('sink down'); }
  async health(): Promise<boolean> { return false; }
}

/** A hub store with one mirrored channel (`ops` -> `C-humans`) and one plain room (`quiet`). */
const fresh = (t: { after: (fn: () => void) => void }) => {
  const dir = mkdtempSync(join(tmpdir(), 'mirror-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(join(dir, 'hub.db'));
  store.createRoom('ops', ['coder', 'reviewer'], 'hub');
  store.createChannel('ops', 'operations', 'C-humans');
  store.createRoom('quiet', ['coder', 'reviewer'], 'hub'); // no channel row: it does not mirror
  return store;
};
/** The mirror as the hub wires it: the channel's `human_mirror_id` names the target, a failure becomes one `mirror` event. */
const mirrorOver = (store: Store, sink: MirrorSink) =>
  new HumanMirror(sink, (id) => store.channel(id)?.human_mirror_id ?? null, (id, target, error) => { store.event('mirror', null, `channel ${id}: the human mirror to ${target} failed: ${error}`); });
const mirrorEvents = (store: Store) => store.eventsAfter(0, 100).filter((e) => e.kind === 'mirror');

test('three posts produce three mirrored envelopes, and the body never reaches the sink', async (t) => {
  const store = fresh(t);
  const sink = new FakeMirrorSink();
  const mailbox = mirroringMailbox(mailboxOf(store), mirrorOver(store, sink));
  for (const n of [1, 2, 3]) mailbox.post({ msgId: `m${n}`, from: 'coder', channelId: 'ops', subject: `post ${n}`, body: `body ${n} with a secret sk-123` });
  await mailbox.settle();
  assert.equal(sink.posts.length, 3);
  assert.deepEqual(sink.posts.map((p) => p.text), ['post 1', 'post 2', 'post 3']);
  assert.deepEqual([...new Set(sink.posts.map((p) => p.room))], ['C-humans']);
  assert.ok(!sink.posts.some((p) => /body|secret|sk-123/.test(p.text)), 'only the subject is mirrored, never the body');
  store.close();
});

test('a failing sink does not block the posts, and is logged once', async (t) => {
  const store = fresh(t);
  const mailbox = mirroringMailbox(mailboxOf(store), mirrorOver(store, new FailingSink()));
  mailbox.post({ msgId: 'f1', from: 'coder', channelId: 'ops', subject: 'still posted', body: 'x' });
  await mailbox.settle();
  // The post stands: the reviewer's envelope is in its mailbox.
  assert.ok(store.commsCheck('reviewer').some((e) => e.msgId === 'f1:reviewer'));
  const events = mirrorEvents(store);
  assert.equal(events.length, 1);
  assert.match(events[0]!.summary, /sink down/);
  store.close();
});

test('a channel with no mirror posts without mirroring, and the envelope is the first line capped at 80', async (t) => {
  const store = fresh(t);
  const sink = new FakeMirrorSink();
  const mailbox = mirroringMailbox(mailboxOf(store), mirrorOver(store, sink));
  mailbox.post({ msgId: 'q1', from: 'coder', channelId: 'quiet', subject: 'quiet', body: 'x' });
  await mailbox.settle();
  assert.equal(sink.posts.length, 0, 'a channel that names no mirror sends nothing to the sink');
  assert.equal(mirrorEnvelope('first line\nsecond line'), 'first line');
  assert.equal(mirrorEnvelope('x'.repeat(120)).length, 80);
  store.close();
});

test('the config names the sink: off by default, a Slack sink when repo.humanMirror is slack', () => {
  const base = { agents: [{ name: 'coder', kind: 'custom' as const, command: ['node'], role: 'coder', runner: 'local' as const }] };
  assert.equal(mirrorSink(parseConfig(base)), null);
  assert.equal(mirrorSink(parseConfig({ ...base, repo: { path: '/tmp/project', humanMirror: { kind: 'orca', target: 'chat' } } })), null);
  assert.ok(mirrorSink(parseConfig({ ...base, repo: { path: '/tmp/project', humanMirror: { kind: 'slack', target: 'C1' } } })) instanceof SlackMirrorSink);
});

finishFile();
