// Moved from test/hub.test.ts (#369): the rooms area, on the shared harness of test/hub-helpers.ts.
import assert from 'node:assert/strict';
import { execFileSync, execSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { agentFromHarness, parseConfig, budgetLimits, profileHash } from '../hub/config.ts';
import { nextCron, parseAt, parseCron, parseDuration } from '../hub/cron.ts';
import { runLoginLive, skippedLogin } from './login-live.ts';
import { heartbeatStatus, nextHeartbeat, Scheduler } from '../hub/scheduler.ts';
import { Fleet, restoreSpawned } from '../hub/fleet.ts';
import { duration, oneLine, tail } from '../hub/format.ts';
import { buildImage } from '../hub/image.ts';
import { startServer } from '../hub/server.ts';
import { Bots, startBotServer } from '../hub/bots.ts';
import { createArgs, createVm, ensureVm, execPrefix, launchSpec, MSB_TIMEOUTS, removeVm, startVm, stopVm, sweepSecretDirs } from '../hub/agents.ts';
import { openPr, quote, repoFromUrl } from '../hub/github.ts';
import type { AgentConfig } from '../hub/config.ts';
import { deliverEvents } from '../hub/notify.ts';
import { Repo, UncommittedChanges, cwdProblem } from '../hub/repo.ts';
import { advanceRuns, decideRun, retryRun, runView, startRun } from '../hub/runs.ts';
import { prLabel } from '../hub/store.ts';
import { board, boardFrom, boardText, leadLine, modeName } from '../hub/board.ts';
import { buildReport, reportHtml, reportMarkdown } from '../hub/report.ts';
import { replayRun, replayText } from '../hub/replay.ts';
import { costOf, Meter } from '../hub/metering.ts';
import { parseCoordination } from '../hub/coordination.ts';
import { exportRun, scrub } from '../hub/export.ts';
import { OPERATOR, operator } from '../hub/operator.ts';
import { pollSources } from '../hub/sources.ts';
import { goalTasks, parseRoster, rosterAgents } from '../hub/lifecycle.ts';
import { evalRoster, loadEvalConfig, partsOf, runEval, standInMsb } from '../eval/harness.ts';
import { keyUsers, missingKeys, secretConf } from '../hub/secrets.ts';
import { gateConfig } from '../scripts/gate-isolation.ts';
import { ROOM_LIMITS, parseFanOut, Store } from '../hub/store.ts';
import { Tokens } from '../hub/tokens.ts';
import { Verify } from '../hub/verify.ts';
import { livePlan, redact } from './kimi-live.ts';

import { test, finishFile, after, hub, until, settle, clock, client, botClient, agent, led, fake, freePort, toHuman, toLead, WAIT_MS,
  ports, pause, roomSize, facts, deliveryProfiles, inboxes, waitingFor, still, hubProcess } from './hub-helpers.ts';

test('rooms: a mention wakes the one named; the author and other members are not woken', async () => {
  const { store } = await hub({ coordination: { routing: 'push' }, agents: [agent('coder'), agent('reviewer'), agent('planner')] });
  const turns = () => ['coder', 'reviewer', 'planner'].map((a) => store.turnsLastHour(a));
  const run = async (spec: string) => {
    const id = store.createTask({ title: spec.split(' ')[0]!, spec, role: 'coder', createdBy: 'human' });
    await until(() => store.task(id)!.status === 'done');
  };
  await run('ROOM-OPEN dev reviewer,planner');
  const base = turns();
  await run('ROOM-POST dev @reviewer tabs are wrong');
  await until(() => store.history('dev', 'coder').length === 2); // reviewer read the room and threaded a correction
  const end = Date.now() + 400;
  while (Date.now() < end) await settle();
  const after = turns();
  assert.equal(after[0], base[0]! + 1, 'the author had only its posting turn, and no wake for its own post');
  assert.equal(after[1], base[1]! + 1, 'reviewer got exactly one turn for the mention');
  assert.equal(after[2], base[2], 'planner, a member who was not mentioned, is not woken');
  const [first, reply] = store.history('dev', 'coder');
  assert.equal(reply!.author, 'reviewer');
  assert.equal(reply!.thread, first!.id);
  // A post that mentions only its author wakes nobody either, and a plain post wakes nobody.
  await run('ROOM-POST dev note to self @coder');
  await run('ROOM-POST dev plain post');
  const before = turns();
  await settle();
  assert.deepEqual(turns(), before);
});

test('rooms: unread is kept per agent and per room, survives a restart, and is cleared by reading', async () => {
  const { store, cfg, tokens } = await hub({ agents: [agent('coder'), agent('reviewer'), agent('planner')] });
  const call = async (who: string, name: string, args: Record<string, unknown>) => {
    const c = await client(cfg.port, tokens.of(who));
    const r = await c.callTool({ name, arguments: args });
    await c.close();
    const text = (r.content as { text: string }[])[0]!.text;
    return { error: !!r.isError, text, data: text.startsWith('[') || text.startsWith('{') ? JSON.parse(text) : null };
  };
  const unread = (room: string, who: string) => store.unread(room, who);
  assert.equal((await call('coder', 'room_open', { name: 'dev', members: ['reviewer', 'planner'] })).error, false);
  assert.equal((await call('coder', 'room_open', { name: 'solo', members: ['reviewer'] })).error, false);
  assert.match((await call('planner', 'room_post', { room: 'solo', body: 'not a member' })).text, /not a member/); // the sender comes from its token
  const run = async (spec: string) => {
    const id = store.createTask({ title: 'post', spec, role: 'coder', createdBy: 'human' });
    await until(() => store.task(id)!.status === 'done');
  };
  await run('ROOM-POST dev plain post, no mention'); // pull delivery: nobody is woken
  await run('ROOM-POST dev @reviewer second');
  await until(() => store.roomSize('dev') === 3); // reviewer's mention turn read the room and threaded its correction
  await until(() => !store.hasUnread('reviewer')); // and its turn is over
  assert.ok(unread('dev', 'planner') >= 2); // planner was not woken and has not read
  assert.equal(unread('solo', 'reviewer'), 0);
  assert.ok(unread('dev', 'coder') >= 2); // the author's own posts are unread until it reads
  const all = store.history('dev', 'coder').length; // coder itself reads through history(): nothing is unread for it, others keep theirs
  assert.equal(unread('dev', 'coder'), 0);
  assert.equal(unread('dev', 'planner'), all);
  assert.deepEqual((await call('planner', 'room_list', {})).data, { rooms: [{ name: 'dev', unread: all, policy: 'all' }] });
  // Pagination with `since` delivers nothing twice, and reading a room one is not in is refused.
  const [first, second] = store.history('dev', 'planner');
  assert.deepEqual(store.history('dev', 'planner', first!.id).map((q) => q.id).slice(0, 1), [second!.id]);
  assert.equal(store.history('dev', 'planner', 0, 1).length, 1);
  assert.equal(store.history('dev', 'planner', store.history('dev', 'planner').at(-1)!.id).length, 0);
  assert.equal(unread('dev', 'planner'), 0); // it read to the end, page by page or not
  assert.match((await call('planner', 'room_history', { room: 'solo', since: 0 })).text, /not a member/);
  // A late joiner fetches the history after a restart, and the cursors are still there.
  const later = new Store(cfg.db);
  assert.equal(later.unread('dev', 'reviewer'), 1); // its own correction counts until it reads again, as for every author
  assert.equal(later.history('dev', 'reviewer').length, all);
  later.close();
});

test('a bot subscribing to one room leaves mail in another room unread', async () => {
  const { cfg, store, bots, botHttp } = await hub({ bots: [{ name: 'reporter', role: 'test-reporter' }] });
  const roomA = store.createTask({ title: 'a', spec: 's', role: 'coder', createdBy: 'human' });
  const roomB = store.createTask({ title: 'b', spec: 's', role: 'coder', createdBy: 'human' });
  // One request in each room, addressed to the bot.
  store.send({ from: 'human', to: 'reporter', body: 'A', taskId: roomA });
  store.send({ from: 'human', to: 'reporter', body: 'B', taskId: roomB });

  const token = bots.get('reporter')!.token;
  const bot = await botClient((botHttp.address() as AddressInfo).port, token);
  // Subscribe to room A only.
  const inbox = await bot.callTool({ name: 'subscribe', arguments: { task_id: roomA } });
  const mail = JSON.parse((inbox.content as { text: string }[])[0]!.text);
  assert.equal(mail.length, 1);
  assert.equal(mail[0].body, 'A');
  assert.equal(mail[0].task_id, roomA);

  // Room B is still unread: a second subscribe without task_id returns it.
  const rest = await bot.callTool({ name: 'subscribe', arguments: {} });
  const restMail = JSON.parse((rest.content as { text: string }[])[0]!.text);
  assert.equal(restMail.length, 1);
  assert.equal(restMail[0].body, 'B');
  assert.equal(restMail[0].task_id, roomB);
  await bot.close();
});

test('rooms: only members read and post, as the token owner; DMs stay private; membership changes at once', async () => {
  const { cfg, store, tokens } = await hub({ ...led, agents: [agent('coder'), agent('reviewer'), agent('planner')] });
  const [coder, reviewer, planner] = await Promise.all(['coder', 'reviewer', 'planner'].map((n) => client(cfg.port, tokens.of(n))));
  /** The tool's text: an error message as is, or JSON of the result. */
  const call = async (c: Client, name: string, args: Record<string, unknown>) => {
    const r = await c.callTool({ name, arguments: args });
    const text = (r.content as { text: string }[])[0]!.text;
    return r.isError || !text.startsWith('{') ? text : JSON.parse(text);
  };
  const all = (reader: string) => store.history('findings', reader, 0, 500);
  const room = await call(coder, 'room_open', { name: 'findings', members: ['reviewer'] });
  assert.deepEqual(store.room('findings')!.members, ['coder', 'reviewer']);

  // Who is not in the room neither reads nor posts, and the sender is whoever's token made the call.
  assert.equal(await call(planner, 'room_history', { room: 'findings' }), 'You are not a member of room "findings".');
  assert.equal(await call(planner, 'room_post', { room: 'findings', body: 'let me in' }), 'You are not a member of room "findings".');
  assert.equal(await call(planner, 'room_history', { room: 'nope' }), 'You are not a member of room "nope".');
  const own = await call(coder, 'room_post', { room: 'findings', body: 'not mine' });
  assert.equal(all('coder').find((m) => m.id === own.id)!.author, 'coder');

  // History pages: 55 posts come in two pages, oldest first, and reading again repeats nothing.
  for (let i = 1; i <= 55; i++) await call(i % 2 ? coder : reviewer, 'room_post', { room: 'findings', body: `finding ${i}` });
  const seen: number[] = [];
  let since = 0;
  for (;;) {
    const page = await call(reviewer, 'room_history', { room: 'findings', since });
    seen.push(...page.messages.map((m: { id: number }) => m.id));
    if (!page.more) break;
    since = seen.at(-1)!;
  }
  assert.equal(seen.length, all('reviewer').length); // 56: the first post and all 55
  assert.deepEqual(seen, [...seen].sort((a, b) => a - b));
  assert.equal(new Set(seen).size, seen.length); // none came twice
  assert.deepEqual(await call(reviewer, 'room_history', { room: 'findings', since: seen.at(-1) }), { messages: [], more: false });

  // A post sent twice with its key is delivered once.
  const once = await call(reviewer, 'room_post', { room: 'findings', body: 'sent twice', key: 'r1' });
  const again = await call(reviewer, 'room_post', { room: 'findings', body: 'sent twice', key: 'r1' });
  assert.equal(once.id, again.id);
  assert.equal(all('reviewer').filter((m) => m.body === 'sent twice').length, 1);
  const other = await call(reviewer, 'room_post', { room: 'findings', body: 'sent twice', key: 'r2' });
  assert.notEqual(once.id, other.id); // another key is another post

  // Membership changes take effect at once: who left reads nothing more and posts nothing, not even with a key.
  await call(reviewer, 'room_leave', { name: 'findings' });
  assert.equal(await call(reviewer, 'room_history', { room: 'findings' }), 'You are not a member of room "findings".');
  assert.equal(await call(reviewer, 'room_post', { room: 'findings', body: 'still here?', key: 'r3' }), 'You are not a member of room "findings".');
  assert.equal(all('coder').length, 58);
  store.leaveRoom('findings', 'coder'); // removed by the hub, not by the agent: the next call is refused too
  assert.equal(await call(coder, 'room_history', { room: 'findings' }), 'You are not a member of room "findings".');

  // A DM is for its two parties only: rooms show nothing of it, and a third agent's inbox stays empty.
  store.send({ from: 'human', to: 'coder', body: 'just you', taskId: null, replyTo: null });
  await call(coder, 'room_join', { name: 'findings' });
  assert.ok(!JSON.stringify(await call(coder, 'room_history', { room: 'findings', since: 0 })).includes('just you'));
  assert.equal(await call(planner, 'room_history', { room: 'findings' }), 'You are not a member of room "findings".');
  await coder.close(); await reviewer.close(); await planner.close();
});

test('three workers share a finding in a room and thread a correction without the lead; a late joiner reads it all after a restart', async () => {
  const { store, cfg, tokens, scheduler } = await hub(); // there is no lead here at all, so nobody relays
  const work = (spec: string, role: string) => store.createTask({ title: 'room', spec, role, createdBy: 'human' });
  // The maker names a first member; both are in from the start.
  const finding = work('ROOM-OPEN findings coder,reviewer login breaks on an empty email|it only fails on the second try', 'coder');
  await until(() => store.task(finding)!.status === 'done');
  assert.equal(store.task(finding)!.summary, 'posted');
  assert.deepEqual(store.room('findings')!.members, ['coder', 'reviewer']);
  // A correction goes under the finding it is about, by the other member, with nobody relaying it.
  const fix = work('ROOM-THREAD findings only when the field is missing altogether', 'reviewer');
  await until(() => store.task(fix)!.status === 'done');
  const [first, detail, correction] = store.history('findings', 'coder');
  assert.deepEqual([first, detail, correction].map((m) => [m.author, m.thread, m.body]), [
    ['coder', null, 'login breaks on an empty email'], ['coder', null, 'it only fails on the second try'],
    ['reviewer', first.id, 'only when the field is missing altogether'],
  ]);
  assert.deepEqual(store.roomsOf('planner'), []);

  // room_list returns the rooms the caller is a member of.
  const coderClient = await client(cfg.port, tokens.of('coder'));
  const coderText = async (name: string, args: Record<string, unknown>) => ((await coderClient.callTool({ name, arguments: args })).content as { text: string }[])[0]!.text;
  const coderList = JSON.parse(await coderText('room_list', {}));
  assert.deepEqual(coderList.rooms, [{ name: 'findings', unread: 0, policy: 'all' }]); // names with what was not read, and the fan-out policy; its own posts are read
  await coderClient.close();

  // Who is not in the room neither reads nor posts, and a thread must be a message of that room.
  const outsider = await client(cfg.port, tokens.of('planner'));
  const text = async (name: string, args: Record<string, unknown>) => ((await outsider.callTool({ name, arguments: args })).content as { text: string }[])[0]!.text;
  const plannerList = JSON.parse(await text('room_list', {}));
  assert.deepEqual(plannerList.rooms, []);
  assert.equal(await text('room_history', { room: 'findings' }), 'You are not a member of room "findings".');
  assert.equal(await text('room_post', { room: 'findings', body: 'me too' }), 'You are not a member of room "findings".');
  assert.equal(await text('room_post', { room: 'nope', body: 'x' }), 'You are not a member of room "nope".');
  await outsider.close();
  assert.throws(() => store.post('findings', 'planner', 'me too'), /not a member/);
  assert.throws(() => store.post('findings', 'coder', 'x', 9999), /Message 9999 is not in room/);
  assert.throws(() => store.post('findings', 'coder', '  '), /empty message/);
  assert.throws(() => store.createRoom('findings', ['coder'], 'coder'), /Room "findings" exists/);
  assert.equal(store.history('findings', 'coder').length, 3); // reading took nothing away

  // The hub restarts. A late joiner comes in, and reads the whole room from the start, page by page.
  await scheduler.stop();
  const again = await hub({ db: cfg.db });
  const late = again.store.createTask({ title: 'catch up', spec: 'ROOM-READ findings', role: 'planner', createdBy: 'human' });
  await until(() => again.store.task(late)!.status === 'done');
  assert.deepEqual(JSON.parse(again.store.task(late)!.summary!), [
    ['coder', null, 'login breaks on an empty email'], ['coder', null, 'it only fails on the second try'],
    ['reviewer', first.id, 'only when the field is missing altogether'],
  ]);
  assert.deepEqual(again.store.room('findings')!.members, ['coder', 'reviewer', 'planner']);
  const late_ = again.store.post('findings', 'coder', 'late thought', first.id); // an id from before the restart still threads
  assert.equal(again.store.room('findings')!.members.includes('planner'), true);

  // Leaving is at once, and for good: no reading, no posting, and no way back except joining again.
  again.store.leaveRoom('findings', 'reviewer');
  assert.throws(() => again.store.history('findings', 'reviewer'), /not a member/);
  assert.throws(() => again.store.post('findings', 'reviewer', 'still here?'), /not a member/);
  again.store.joinRoom('findings', 'reviewer');
  assert.equal(again.store.history('findings', 'reviewer').length, 4);

  // Pages: nothing after the last id read, and a reader that asks again from the start sees the same, once each.
  const page = again.store.history('findings', 'coder', 0, 2);
  assert.deepEqual(page.map((m) => m.id), [first.id, detail.id]);
  assert.deepEqual(again.store.history('findings', 'coder', detail.id).map((m) => m.id), [correction.id, late_]);
  assert.deepEqual(again.store.history('findings', 'coder', late_), []); // up to date: nothing is repeated
  assert.equal(again.store.history('findings', 'coder').filter((m) => m.id === first.id).length, 1);
});

test('a service bot reading a room leaves claimed messages to the live turn, reads what it takes for good, and marks urgent ones delivered', () => {
  const store = new Store(join(mkdtempSync(join(tmpdir(), 'bot-claim-')), 'hub.db'));
  after(() => store.close());
  const task = store.createTask({ title: 'build', spec: 's', role: 'coder', createdBy: 'human' });
  const claimed = store.send({ from: 'human', to: 'reporter', body: 'a turn of the reporter has this', taskId: task });
  const turn = store.recordTurn('reporter');
  const held = store.takeUnread('reporter', turn);
  assert.deepEqual(held.map((m) => m.id), [claimed]); // claimed by the turn, not read
  const free = store.send({ from: 'coder', to: 'reporter', body: 'for the bot', taskId: task });
  const urgent = store.send({ from: 'coder', to: 'reporter', body: 'urgent!', taskId: task, urgent: true });
  const other = store.send({ from: 'coder', to: 'reporter', body: 'another room', taskId: null });

  // subscribe(task): the claimed message is skipped; the rest of the room is read for good, with no turn or claim recorded.
  const before = store.turnsLastHour('reporter');
  const got = store.takeUnreadForTask('reporter', task);
  assert.deepEqual(got.map((m) => m.id), [free, urgent]);
  assert.ok(got.every((m) => m.read_at !== null));
  assert.equal(store.turnsLastHour('reporter'), before);
  assert.deepEqual(store.claims('reporter', turn).map((c) => c.message_id), [claimed]); // the turn's claim is untouched, and the only one
  // Urgent messages record when they reached the bot, as they do for a turn or the human.
  const delivered = (id: number) => store.recentMessages().find((m) => m.id === id)!.delivered_ms !== null;
  assert.deepEqual([claimed, free, urgent, other].map(delivered), [false, false, true, false]);
  assert.deepEqual(store.takeUnreadForTask('reporter', task), []);

  // What the bot took is not handed to a turn again; the claimed one still is, once that turn fails.
  assert.deepEqual(store.takeUnread('reporter', store.recordTurn('reporter')).map((m) => m.id), [other]);
  store.markUnread([claimed]);
  assert.deepEqual(store.takeUnread('reporter', store.recordTurn('reporter')).map((m) => m.id), [claimed]);
  assert.equal(store.hasUnread('reporter'), false);
});

test('two members may use the same key in a room; a key reused for a different message is refused; a retry gives the first id', () => {
  const store = new Store(join(mkdtempSync(join(tmpdir(), 'hub-')), 'hub.db'));
  after(() => store.close());
  store.createRoom('receipts', ['coder', 'reviewer'], 'coder');
  const a = store.post('receipts', 'coder', 'first', null, 'key-1');
  const b = store.post('receipts', 'reviewer', 'second', null, 'key-1'); // the same key string, another member
  assert.notEqual(a, b);
  assert.equal(store.post('receipts', 'coder', 'first', null, 'key-1'), a); // the same post sent again
  assert.throws(() => store.post('receipts', 'coder', 'something else', null, 'key-1'), /Key "key-1" was already used in room "receipts" for a different message\./);
  assert.throws(() => store.post('receipts', 'coder', 'first', b, 'key-1'), /different message/); // another thread is another message too
  assert.deepEqual(store.history('receipts', 'coder').map((m) => m.id), [a, b]);
  // Leaving is for members only.
  store.leaveRoom('receipts', 'reviewer');
  assert.throws(() => store.leaveRoom('receipts', 'reviewer'), /You are not a member of room "receipts"\./);
  assert.throws(() => store.leaveRoom('nowhere', 'coder'), /You are not a member of room "nowhere"\./);
  assert.ok(store.isMember('receipts', 'coder'));
});

test('a roster names the agents of a kit, and the chat kit leaves an agent rooms and mail only', async () => {
  const roster = parseRoster('codex:gpt-5=2,claude');
  assert.deepEqual(roster, [{ harness: 'codex', model: 'gpt-5', count: 2 }, { harness: 'claude', model: null, count: 1 }]);
  assert.deepEqual(rosterAgents(roster, 'review').map((a) => [a.name, a.kit, a.routing]), [['codex-1', 'review', 'claim'], ['codex-2', 'review', 'claim'], ['claude-1', 'review', 'claim']]);
  assert.throws(() => parseRoster('codex:'), /Bad agent/);
  assert.deepEqual(goalTasks('a\n\n b \n'), [{ title: 'a', spec: 'a' }, { title: 'b', spec: 'b' }]);
  const { cfg, tokens } = await hub({ agents: [agent('chatter', { kit: 'chat' }), agent('coder')] });
  const chatter = await client(cfg.port, tokens.of('chatter'));
  const names = (await chatter.listTools()).tools.map((t) => t.name);
  assert.ok(names.includes('room_post') && names.includes('send_message') && names.includes('inbox'));
  assert.ok(!names.includes('finish_task') && !names.includes('task_claim') && !names.includes('board'), names.join(','));
  const coder = await client(cfg.port, tokens.of('coder'));
  assert.ok((await coder.listTools()).tools.some((t) => t.name === 'finish_task'));
  await chatter.close(); await coder.close();
});

test('no message storm: with N agents announcing, requesting, offering and repeating it all, the room grows by one post per fact', async () => {
  const { store } = await hub({ coordination: { routing: 'push' }, agents: [agent('coder'), agent('coder2', { role: 'coder' }), agent('reviewer'), agent('planner'), agent('planner2', { role: 'planner' })] });
  const run = async (who: string, spec: string) => {
    const id = store.createTask({ title: spec.split(' ')[0]!, spec, role: who.replace(/\d$/, ''), assignee: who, createdBy: 'human' });
    await until(() => ['done', 'failed'].includes(store.task(id)!.status));
    return store.task(id)!;
  };
  // Unclaimable until the test ends: it waits for a task that hangs (ended by the hub's stop).
  const dep = store.createTask({ title: 'hang', spec: 'HANG', role: 'planner', assignee: 'planner2', createdBy: 'human' });
  await until(() => store.task(dep)!.status === 'running');
  const open = store.createTask({ title: 'ts cleanup', spec: 'LEAD-', role: 'coder', createdBy: 'human', dependsOn: [dep] });
  for (const [who, can] of [['coder', 'ts'], ['coder2', 'ts'], ['reviewer', 'git'], ['planner', 'rust']] as const) {
    await run(who, `ANNOUNCE ${can}`);
    await run(who, `ANNOUNCE ${can}`); // repeated: the same fact
    await run(who, `ANNOUNCE ${can}`); // and again
  }
  assert.equal(roomSize(store), 4); // one per agent, however often repeated
  await run('planner', `HELP ${open} need ts skills`); // wakes two agents, both offer, the first offer takes it
  await until(() => store.helpRequests()[0]!.taken_by !== null);
  await settle();
  await run('reviewer', `OFFER ${open} me too`);
  // Bound: one post per agent, per request, per offer, per taking. Repeats and wake-ups add nothing beyond it.
  // The second skilled offer also assigns the still-unowned task: one more fact, one more post.
  const agents = 4, requests = 1, offers = 3, takings = 1, assignments = 1;
  assert.equal(roomSize(store), agents + requests + offers + takings + assignments);
  assert.ok(roomSize(store) >= agents + requests + 1);
  const seen = new Set(facts(store));
  assert.equal(seen.size, roomSize(store)); // nothing twice
});

// --- Channels (#581): fan-out policies on a room: all, one-of, quorum: k; claims, expiry, late join ---

test('channel one-of: three subscribers, exactly one live claim; the others see it taken; an expired claim puts the post back', () => {
  const store = new Store(join(mkdtempSync(join(tmpdir(), 'channel-')), 'hub.db'));
  store.createRoom('orders', ['a', 'b', 'c'], 'human', 'one-of');
  assert.equal(store.room('orders')!.policy, 'one-of');
  const t0 = 1_000_000;
  const item = store.post('orders', 'human', 'build the docs');
  const first = store.claimRoomPost('orders', item, 'a', t0);
  assert.equal(first.claimed, true);
  assert.equal(first.item.open, false);
  for (const other of ['b', 'c']) {
    const r = store.claimRoomPost('orders', item, other, t0 + 1);
    assert.equal(r.claimed, false);
    assert.match(r.reason!, /^Message \d+ is taken by a\.$/);
    assert.deepEqual(r.item.claims.map((c) => [c.agent, c.answered]), [['a', false]]);
  }
  assert.equal(store.claimRoomPost('orders', item, 'a', t0 + 2).claimed, false); // the holder does not take it twice
  // The answer closes the item for good: nobody gets it afterwards.
  const answered = store.answerRoomPost('orders', item, 'a', 'on it', t0 + 3);
  assert.equal(answered.item.claims[0]!.answered, true);
  assert.equal(store.channelItem(item, t0 + 4)!.open, false);
  assert.match(store.claimRoomPost('orders', item, 'b', t0 + 4).reason!, /closed: 1 of 1 answered/);
  // A claim that expires returns the post to the queue: another subscriber takes it, and the late holder is refused.
  const two = store.post('orders', 'human', 'review the pr');
  assert.equal(store.claimRoomPost('orders', two, 'b', t0).claimed, true);
  assert.equal(store.channelItem(two, t0 + ROOM_LIMITS.claimTtl - 1)!.open, false);
  assert.equal(store.channelItem(two, t0 + ROOM_LIMITS.claimTtl + 1)!.open, true); // expired: back in the queue
  assert.equal(store.claimRoomPost('orders', two, 'b', t0 + ROOM_LIMITS.claimTtl + 2).claimed, true); // the expired holder may take it again, like anyone
  assert.equal(store.channelItem(two, t0 + ROOM_LIMITS.claimTtl + 3)!.claims.filter((x) => !x.answered && x.expires_at > t0 + ROOM_LIMITS.claimTtl + 3).map((x) => x.agent).join(), 'b');
  assert.equal(store.claimRoomPost('orders', two, 'c', t0 + ROOM_LIMITS.claimTtl + 4).claimed, false, 'b holds it again'); // one live claim at a time
  // A plain room has nothing to claim.
  store.createRoom('plain', ['a'], 'human');
  const plain = store.post('plain', 'human', 'fyi');
  assert.match(store.claimRoomPost('plain', plain, 'a').reason!, /nothing to claim/);
  store.close();
});

test('channel quorum: 2: two claims are needed, a third is refused; the post closes when two are answered', () => {
  const store = new Store(join(mkdtempSync(join(tmpdir(), 'channel-')), 'hub.db'));
  store.createRoom('review', ['a', 'b', 'c', 'd'], 'human', 'quorum:2');
  assert.equal(store.room('review')!.policy, 'quorum:2');
  const t0 = 1_000_000;
  const item = store.post('review', 'human', 'two reviews for the schema');
  assert.equal(store.channelItem(item, t0)!.needed, 2);
  assert.equal(store.claimRoomPost('review', item, 'a', t0).claimed, true);
  assert.equal(store.claimRoomPost('review', item, 'b', t0 + 1).claimed, true);
  const third = store.claimRoomPost('review', item, 'c', t0 + 2);
  assert.equal(third.claimed, false);
  assert.match(third.reason!, /has its 2 claims \(a, b\)/);
  // One answer is not enough: the post stays open until a second answer comes.
  const one = store.answerRoomPost('review', item, 'a', 'looks good', t0 + 3);
  assert.equal(one.item.open, true);
  assert.equal(one.item.claims.filter((c) => c.answered).length, 1);
  const two = store.answerRoomPost('review', item, 'b', 'one nit', t0 + 5);
  assert.equal(two.item.open, false);
  assert.deepEqual(two.item.claims.map((c) => [c.agent, c.answered]), [['a', true], ['b', true]]);
  assert.match(store.claimRoomPost('review', item, 'c', t0 + 6).reason!, /closed: 2 of 2 answered/);
  assert.throws(() => store.answerRoomPost('review', item, 'a', 'again', t0 + 6), /hold no live claim/);
  // A policy is checked when given.
  assert.throws(() => parseFanOut('quorum:1'), /k from 2 to 50/);
  assert.throws(() => parseFanOut('some'), /not "some"/);
  assert.equal(parseFanOut(undefined), 'all');
  store.close();
});

test('channel late join: what was posted before is readable as history and not counted unread; the MCP tools claim and answer', async () => {
  const { cfg, store, tokens } = await hub({ ...led, agents: [agent('a'), agent('b'), agent('c')] });
  const a = await client(cfg.port, tokens.of('a')), b = await client(cfg.port, tokens.of('b')), c = await client(cfg.port, tokens.of('c'));
  const call = async (cl: typeof a, name: string, args: Record<string, unknown> = {}) => { const r = await cl.callTool({ name, arguments: args }); return { error: !!r.isError, text: (r.content as { text: string }[])[0]!.text, data: r.structuredContent as Record<string, unknown> | undefined }; };
  const opened = await call(a, 'room_open', { name: 'jobs', members: ['b'], policy: 'one-of' });
  assert.ok(!opened.error, opened.text);
  assert.match(opened.text, /"policy": "one-of"/);
  assert.match(opened.text, /claimed by exactly one subscriber/);
  assert.match(await call(a, 'room_open', { name: 'bad', members: ['b'], policy: 'quorum:1' }).then((r) => r.text), /Invalid|quorum/);
  const posted = await call(a, 'room_post', { room: 'jobs', body: 'write the changelog' });
  const message = Number(/(\d+)/.exec(posted.text)?.[1] ?? (posted.data as { id: number } | undefined)?.id);
  assert.ok(message > 0, posted.text);
  // c joins late: the post is history for it, not unread; b, a member from the start, has it unread.
  await call(c, 'room_join', { name: 'jobs' });
  assert.equal(store.unread('jobs', 'c'), 0);
  assert.equal(store.unread('jobs', 'b'), 1);
  const hist = await call(c, 'room_history', { room: 'jobs' });
  assert.match(hist.text, /write the changelog/);
  assert.equal(store.unread('jobs', 'c'), 0); // reading what is not unread adds nothing
  // b claims through the tool; c sees it taken.
  const claim = await call(b, 'room_claim', { room: 'jobs', message });
  assert.ok(!claim.error, claim.text);
  assert.match(claim.text, /Message \d+ is yours until/);
  const refused = await call(c, 'room_claim', { room: 'jobs', message });
  assert.equal(refused.error, true);
  assert.match(refused.text, /taken by b/);
  // History shows the item state on the channel's posts, and the policy.
  const seen = await call(c, 'room_history', { room: 'jobs' });
  assert.match(seen.text, /"policy": "one-of"/);
  assert.match(seen.text, /"open": false/);
  const answered = await call(b, 'room_answer', { room: 'jobs', message, body: 'changelog is in' });
  assert.ok(!answered.error, answered.text);
  assert.match(answered.text, /closed/);
  assert.equal(store.channelItem(message)!.open, false);
  assert.equal(store.channelItem(message)!.claims[0]!.answered, true);
  await a.close(); await b.close(); await c.close();
});

finishFile();
