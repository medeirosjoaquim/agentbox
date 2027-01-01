import { test, finishFile, assert } from './hub-helpers.ts';
import { FakeMirrorSink } from '../hub/mirror-sink.ts';
import type { MirrorSink } from '../hub/mirror-sink.ts';

test('FakeMirrorSink records posts', async () => {
  const sink = new FakeMirrorSink();
  
  await sink.post('hello world', 'general');
  await sink.post('second message', 'random');
  
  const posts = sink.getPosts();
  assert.equal(posts.length, 2);
  assert.deepEqual(posts[0], { text: 'hello world', room: 'general' });
  assert.deepEqual(posts[1], { text: 'second message', room: 'random' });
});

test('FakeMirrorSink health defaults to true', async () => {
  const sink = new FakeMirrorSink();
  const healthy = await sink.health();
  assert.equal(healthy, true);
});

test('FakeMirrorSink can be set unhealthy', async () => {
  const sink = new FakeMirrorSink();
  
  assert.equal(await sink.health(), true);
  
  sink.setUnhealthy();
  assert.equal(await sink.health(), false);
  
  sink.setHealthy();
  assert.equal(await sink.health(), true);
});

test('FakeMirrorSink clear removes all posts', async () => {
  const sink = new FakeMirrorSink();
  
  await sink.post('msg 1', 'room1');
  await sink.post('msg 2', 'room2');
  assert.equal(sink.getPosts().length, 2);
  
  sink.clear();
  assert.equal(sink.getPosts().length, 0);
});

test('FakeMirrorSink implements MirrorSink interface', async () => {
  const sink: MirrorSink = new FakeMirrorSink();
  
  assert.ok(typeof sink.post === 'function');
  assert.ok(typeof sink.health === 'function');
  
  await sink.post('test', 'room');
  await sink.health();
});

finishFile();