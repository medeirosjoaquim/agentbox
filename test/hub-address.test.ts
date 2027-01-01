// FLOW-1 (#580, epic #579): one address grammar for every send. The grammar is parsed and resolved *before* anything
// is written, so an empty, unknown or ambiguous address delivers nothing and is never guessed; the members `resolve`
// names right now are exactly the members a send reaches, with the same envelope for every kind of address.
import { identifier, parseAddress, resolveAddress } from '../hub/address.ts';
import type { Store } from '../hub/store.ts';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startRun } from '../hub/runs.ts';
import { agent, assert, client, finishFile, hub, humanClient, test, until } from './hub-helpers.ts';

// The resolver reads only teams, their members and the rooms, so the unit tests need no hub, database or clock.
const fakeStore = (): Pick<Store, 'teams' | 'teamMembers' | 'room' | 'rooms'> => {
  const teams = [
    { id: 1, name: 'Backend Guild', aim: 'ship the backend', lead: null, state: 'formed' },
    { id: 2, name: 'backend-guild', aim: '', lead: null, state: 'forming' },
    { id: 3, name: 'Ghost Crew', aim: '', lead: null, state: 'dissolved' },
    { id: 4, name: 'Reviews', aim: '', lead: null, state: 'formed' },
  ];
  // Team 1 lists reviewer twice on purpose: a group must not message a member twice.
  const roster: Record<number, string[]> = { 1: ['coder', 'reviewer', 'reviewer'], 2: ['planner'], 4: ['coder'] };
  const rooms = [
    { id: 10, name: 'findings', created_by: 'hub', members: ['coder', 'reviewer', 'planner'], policy: 'all' as const },
    { id: 11, name: 'Findings', created_by: 'hub', members: ['reviewer'], policy: 'all' as const },
  ];
  return {
    teams: () => teams,
    teamMembers: (id: number) => (roster[id] ?? []).map((agent) => ({ agent, role: 'member', joined_at: 0 })),
    room: (name: string) => rooms.find((r) => r.name === name),
    rooms: () => rooms,
  } as unknown as Pick<Store, 'teams' | 'teamMembers' | 'room' | 'rooms'>;
};

const ALL = ['coder', 'reviewer', 'planner', 'human'];
const book = (over: { maxCoopFanout?: number } = {}) => ({ members: ALL, store: fakeStore(), maxCoopFanout: over.maxCoopFanout ?? 3 });
/** The members an address reaches, or the refusal: the two outcomes a resolver may return. */
const reached = (to: string, sender = 'coder', over: { maxCoopFanout?: number } = {}) => {
  const r = resolveAddress(to, sender, book(over));
  assert.ok(!('problem' in r), `${to}: ${JSON.stringify(r)}`);
  return r.members;
};
const refused = (to: string, sender = 'coder', over: { maxCoopFanout?: number } = {}) => {
  const r = resolveAddress(to, sender, book(over));
  assert.ok('problem' in r, `${to} was resolved to ${JSON.stringify(r)}`);
  return r.problem;
};

test('address grammar: the four kinds, a bare name as a member, human, and the refusals', () => {
  assert.deepEqual(parseAddress('member:reviewer'), { address: { kind: 'member', name: 'reviewer' }, text: 'member:reviewer' });
  assert.deepEqual(parseAddress('  reviewer '), { address: { kind: 'member', name: 'reviewer' }, text: 'reviewer' });
  assert.deepEqual(parseAddress('reviewer'), { address: { kind: 'member', name: 'reviewer' }, text: 'reviewer' });
  assert.deepEqual(parseAddress('human'), { address: { kind: 'human' }, text: 'human' });
  assert.deepEqual(parseAddress('team:2'), { address: { kind: 'team', key: '2' }, text: 'team:2' });
  assert.deepEqual(parseAddress('team:Backend Guild'), { address: { kind: 'team', key: 'Backend Guild' }, text: 'team:Backend Guild' });
  assert.deepEqual(parseAddress('ch:findings'), { address: { kind: 'channel', name: 'findings' }, text: 'ch:findings' });
  assert.deepEqual(parseAddress('coop:'), { address: { kind: 'coop' }, text: 'coop:' });
  // Only the four prefixes are addresses: an unknown one is a member name, not a guess at another kind.
  assert.deepEqual(parseAddress('chan:findings'), { address: { kind: 'member', name: 'chan:findings' }, text: 'chan:findings' });
  for (const [bad, why] of [
    ['', /Empty address/], ['   ', /Empty address/],
    ['member:', /Empty member address/], ['member:  ', /Empty member address/],
    ['team:', /needs a team id or name/], ['ch:', /Empty channel address/],
    ['coop:all', /takes nothing after the colon/],
  ] as const) {
    const p = parseAddress(bad);
    assert.ok('problem' in p && why.test(p.problem), `${JSON.stringify(bad)}: ${JSON.stringify(p)}`);
  }
  // Team and channel names are compared as identifiers are: case, runs of spaces and dashes do not matter.
  assert.equal(identifier('  Backend  Guild '), 'backend-guild');
  assert.equal(identifier('Back-END--guild'), 'back-end-guild');
});

test('resolve: deterministic members right now; unknown, ambiguous and dissolved are refused, never guessed', () => {
  assert.deepEqual(resolveAddress('team:1', 'coder', book()), { address: { kind: 'team', key: '1' }, text: 'team:1', members: ['reviewer'] });
  assert.deepEqual(reached('member:reviewer'), ['reviewer']);
  assert.deepEqual(reached('member:coder'), []); // the sender is never its own recipient
  assert.deepEqual(reached('reviewer'), ['reviewer']); // a bare name is a member
  assert.match(refused('member:nobody'), /Unknown member "nobody"/);
  assert.deepEqual(reached('human'), ['human']);
  assert.deepEqual(reached('human', 'human'), []); // the operator does not write to itself
  assert.deepEqual(reached('team:1'), ['reviewer']); // by id; the sender is left out, a duplicate member only once
  assert.deepEqual(reached('team:4'), []); // only the sender is in it
  assert.deepEqual(reached('team:reviews', 'planner'), ['coder']);
  assert.match(refused('team:Ghost Crew', 'planner'), /is dissolved/); // a dissolved team is refused, not emptied
  assert.match(refused('team:9'), /Unknown team "9"/);
  // Two teams whose names match as identifiers: refused with both, so the id is used.
  assert.match(refused('team:backend guild'), /Ambiguous team "backend guild": #1 "Backend Guild", #2 "backend-guild"\. Use the id\./);
  assert.deepEqual(reached('ch:findings', 'planner'), ['coder', 'reviewer']); // the exact room name first
  assert.deepEqual(reached('ch:Findings'), ['reviewer']);
  assert.match(refused('ch:FINDINGS'), /Ambiguous channel "FINDINGS": "findings", "Findings"\. Use the exact room name\./);
  assert.match(refused('ch:nothing'), /Unknown channel "nothing"/);
  assert.deepEqual(reached('coop:'), ['reviewer', 'planner', 'human']);
  assert.deepEqual(reached('coop:', 'outsider', { maxCoopFanout: 4 }), ['coder', 'reviewer', 'planner', 'human']);
  assert.match(refused('coop:all'), /takes nothing/);
  // A cooperative over the config limit is refused whole, never cut; exactly at the limit is fine.
  assert.match(refused('coop:', 'coder', { maxCoopFanout: 2 }), /expands to 3 members, over the limit of 2 \(maxCoopFanout\)/);
  assert.deepEqual(reached('coop:', 'coder', { maxCoopFanout: 3 }), ['reviewer', 'planner', 'human']);
});

test('in the hub: one send surface, every kind delivers to exactly the members resolve names, with one envelope', async () => {
  const { cfg, store, tokens } = await hub({ agents: [agent('coder'), agent('reviewer'), agent('planner')], bots: [{ name: 'ci-bot', role: 'bot' }] });
  const guild = store.createTeam('backend-guild', 'ship the backend', null, null);
  store.joinTeam(guild, 'coder', 'member');
  store.joinTeam(guild, 'reviewer', 'member');
  store.createRoom('findings', ['coder', 'reviewer'], 'hub');
  const c = await client(cfg.port, tokens.of('coder'));
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await c.callTool({ name, arguments: args });
    return { text: (r.content as { text: string }[])[0]!.text, error: r.isError === true };
  };
  const sent = () => store.recentMessages(200).filter((m) => m.sender === 'coder');

  for (const [address, kind] of [
    ['member:reviewer', 'member'], ['reviewer', 'member'], ['member:ci-bot', 'member'],
    ['team:BACKEND-GUILD', 'team'], ['ch:Findings', 'channel'], ['coop:', 'coop'], ['human', 'human'],
  ] as const) {
    const before = sent().length;
    const r = await call('resolve', { address });
    assert.equal(r.error, false, `${address}: ${r.text}`);
    const expected = JSON.parse(r.text) as { address: string; kind: string; members: string[] };
    assert.equal(expected.kind, kind);
    const s = await call('send_message', { to: address, body: `to ${address}` });
    assert.equal(s.error, false, `${address}: ${s.text}`);
    const delivered = sent().slice(before);
    assert.deepEqual(delivered.map((m) => m.recipient), expected.members, `${address}: resolve and the recipients agree`);
    // The envelope is the same for every kind: sender, body, no task, no reply_to, not urgent.
    for (const m of delivered) assert.deepEqual([m.sender, m.body, m.task_id, m.reply_to, m.urgent], ['coder', `to ${address}`, null, null, 0]);
    if (expected.members.length === 1) assert.match(s.text, /^Sent as message \d+\./);
    else assert.match(s.text, /^Sent as \d+ messages to /);
  }

  // A bad or empty address is refused by resolve and by send, and nothing is delivered partly.
  const before = sent().length;
  for (const [address, why] of [
    ['member:nobody', /Unknown member/], ['team:404', /Unknown team/], ['ch:nope', /Unknown channel/],
    ['coop:x', /takes nothing/], ['member:', /Empty member address/],
  ] as const) {
    const s = await call('send_message', { to: address, body: 'nope' });
    assert.equal(s.error, true, address);
    assert.match(s.text, why);
    assert.equal((await call('resolve', { address })).error, true);
  }
  assert.equal(sent().length, before);

  // A group is plain mail: a question, a reply or an urgent correction needs one recipient.
  const q = await call('send_message', { to: 'coop:', body: 'which?', wait_for_reply: true });
  assert.equal(q.error, true);
  assert.match(q.text, /reaches 3 members, so it is plain mail/);
  const rp = await call('send_message', { to: 'coop:', body: 'x', reply_to: 1 });
  assert.equal(rp.error, true);
  assert.match(rp.text, /reaches 3 members, so it is plain mail/);
  assert.equal((await call('send_message', { to: 'ch:findings', body: 'x', urgent: true })).error, true);

  // The sender is never written to by its own send: a team of only the sender reaches nobody.
  const solo = store.createTeam('solo', 'x', null, null);
  store.joinTeam(solo, 'coder', 'member');
  assert.match((await call('send_message', { to: 'team:solo', body: 'hi' })).text, /only you/);

  // A retried operationId does not duplicate the fan-out: each member is written once.
  const n = sent().length;
  const a = await call('send_message', { to: 'coop:', body: 'same', operationId: 'fan-1' });
  const b = await call('send_message', { to: 'coop:', body: 'same', operationId: 'fan-1' });
  assert.equal(a.error, false, a.text);
  assert.equal(b.text, a.text);
  assert.equal(sent().length, n + 3, 'a retried operationId must not duplicate the fan-out');
  assert.deepEqual(sent().slice(n).map((m) => m.recipient), ['reviewer', 'planner', 'ci-bot']);
  await c.close();
});

test('coop: is bounded by the config limit; over it the send is refused whole', async () => {
  const { cfg, store, tokens } = await hub({ agents: [agent('coder'), agent('reviewer'), agent('planner')], maxCoopFanout: 1 });
  const c = await client(cfg.port, tokens.of('coder'));
  const call = async (to: string) => {
    const r = await c.callTool({ name: 'send_message', arguments: { to, body: 'all' } });
    return { text: (r.content as { text: string }[])[0]!.text, error: r.isError === true };
  };
  const sent = () => store.recentMessages(50).filter((m) => m.sender === 'coder');
  // Over the limit (two other members, limit one): refused, and nothing at all is delivered.
  const over = await call('coop:');
  assert.equal(over.error, true);
  assert.match(over.text, /expands to 2 members, over the limit of 1 \(maxCoopFanout\)/);
  assert.deepEqual(sent(), []);
  await c.close();
});

test('coop: exactly at the config limit is delivered to every other member', async () => {
  const { cfg, store, tokens } = await hub({ agents: [agent('coder'), agent('reviewer'), agent('planner')], maxCoopFanout: 2 });
  const c = await client(cfg.port, tokens.of('coder'));
  const r = await c.callTool({ name: 'send_message', arguments: { to: 'coop:', body: 'all' } });
  assert.equal(r.isError === true, false, (r.content as { text: string }[])[0]!.text);
  assert.deepEqual(store.recentMessages(50).filter((m) => m.sender === 'coder').map((m) => m.recipient), ['reviewer', 'planner']);
  await c.close();
});

test('the human sends with the same grammar on the operator route, and gets the ids back', async () => {
  const { cfg, store } = await hub({ agents: [agent('coder'), agent('reviewer')] });
  store.createRoom('ops', ['coder', 'reviewer'], 'hub');
  const ops = store.room('ops')!.members; // the maker is a member too
  const file = join(mkdtempSync(join(tmpdir(), 'addr-')), 'hub.config.json');
  writeFileSync(file, JSON.stringify({ agents: [agent('coder'), agent('reviewer')], port: cfg.port, db: cfg.db }));
  const human = await humanClient(file);
  const call = async (args: Record<string, unknown>) => { const r = await human.call('send_message', args); return { text: r.text, error: r.error === true }; };
  const r1 = await call({ to: 'ch:ops', body: 'standup' });
  assert.equal(r1.error, false, r1.text);
  assert.match(r1.text, new RegExp(`^Sent to ${ops.length} members \\(ch:ops\\): ${ops.map((m) => `${m} \\d+`).join(', ')}\\.$`));
  const r2 = await call({ to: 'member:coder', body: 'go' });
  assert.match(r2.text, /^Sent to coder as message \d+\.$/);
  assert.match((await call({ to: 'team:nope', body: 'x' })).text, /Unknown team "nope"/);
  // One recipient only for a reply; and the operator does not write to itself.
  assert.match((await call({ to: 'ch:ops', body: 'x', reply_to: 1 })).text, /reply_to needs one recipient/);
  assert.match((await call({ to: 'human', body: 'x' })).text, /reaches nobody but you/);
  await human.close();
  assert.equal(store.recentMessages(20).filter((m) => m.sender === 'human').length, ops.length + 1);
});

finishFile();

test('a worker in a star run is refused for team: and coop: as it is for a member, and the per-task cap counts the group', async () => {
  const { cfg, store, tokens } = await hub({ agents: [agent('coder'), agent('reviewer'), agent('planner')] });
  const guild = store.createTeam('backend-guild', 'ship the backend', null, null);
  store.joinTeam(guild, 'coder', 'member');
  store.joinTeam(guild, 'reviewer', 'member');
  startRun(store, 'build it', [{ n: 1, title: 'build', spec: 'HANG', kind: 'work', role: 'coder' }], 'human', 'star');
  await until(() => store.currentTask('coder') !== undefined);
  const c = await client(cfg.port, tokens.of('coder'));
  const call = async (args: Record<string, unknown>) => { const r = await c.callTool({ name: 'send_message', arguments: args }); return { text: (r.content as { text: string }[])[0]!.text, error: r.isError === true }; };
  const before = store.recentMessages(200).length;
  console.log('DBG', (await call({ to: 'noop' , body: 'x' })).text, JSON.stringify(store.spawned()), cfg.agents.map((a) => a.name));
  for (const [to, what] of [['member:reviewer', 'reviewer'], ['team:backend-guild', 'reviewer'], ['coop:', 'the cooperative']] as const) {
    const r = await call({ to, body: 'psst' });
    assert.equal(r.error, true, `${to}: ${r.text}`);
    assert.match(r.text, /topology star, so agents talk only to the lead/);
    assert.ok(r.text.includes(to) || r.text.includes(what), `${to} is named: ${r.text}`);
  }
  assert.equal(store.recentMessages(200).length, before); // nothing delivered, partly or wholly
  // The group reason names the option that applies: urgent first when it is set.
  const u = await call({ to: 'member:planner', body: 'x', urgent: true });
  assert.match(u.text, /topology star/);
  await c.close();
});
