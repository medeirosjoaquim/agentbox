// FLOW-1 (#580): one address grammar for every send: member:, team:, ch:, coop: and human, resolved before anything is sent.
import { identifier, parseAddress, resolveAddress } from '../hub/address.ts';
import type { Store } from '../hub/store.ts';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agent, assert, client, hub, humanClient, test } from './hub-helpers.ts';

const fakeStore = () => {
  const teams = [
    { id: 1, name: 'Backend Guild', aim: '', lead: null, state: 'formed' },
    { id: 2, name: 'backend-guild', aim: '', lead: null, state: 'forming' },
    { id: 3, name: 'Ghost Crew', aim: '', lead: null, state: 'dissolved' },
    { id: 4, name: 'Reviews', aim: '', lead: null, state: 'formed' },
  ];
  const members: Record<number, string[]> = { 1: ['coder', 'reviewer'], 2: ['planner'], 4: ['coder'] };
  const rooms = [{ id: 10, name: 'findings', created_by: 'hub', members: ['coder', 'reviewer', 'planner'] }, { id: 11, name: 'Findings', created_by: 'hub', members: ['reviewer'] }];
  return {
    teams: () => teams, team: (id: number) => teams.find((t) => t.id === id), teamMembers: (id: number) => (members[id] ?? []).map((agent) => ({ agent, role: 'member', joined_at: 0 })),
    room: (name: string) => rooms.find((r) => r.name === name), rooms: () => rooms,
  } as unknown as Pick<Store, 'teams' | 'team' | 'teamMembers' | 'room' | 'rooms'>;
};
const members = ['coder', 'reviewer', 'planner', 'human'];

test('address grammar: the four kinds and human, a bare name as a member, and the refusals', () => {
  assert.deepEqual(parseAddress('member:reviewer'), { address: { kind: 'member', name: 'reviewer' }, text: 'member:reviewer' });
  assert.deepEqual(parseAddress(' reviewer '), { address: { kind: 'member', name: 'reviewer' }, text: 'reviewer' });
  assert.deepEqual(parseAddress('human'), { address: { kind: 'human' }, text: 'human' });
  assert.deepEqual(parseAddress('team:2'), { address: { kind: 'team', key: '2' }, text: 'team:2' });
  assert.deepEqual(parseAddress('team:Backend Guild'), { address: { kind: 'team', key: 'Backend Guild' }, text: 'team:Backend Guild' });
  assert.deepEqual(parseAddress('ch:findings'), { address: { kind: 'channel', name: 'findings' }, text: 'ch:findings' });
  assert.deepEqual(parseAddress('coop:'), { address: { kind: 'coop' }, text: 'coop:' });
  for (const [bad, why] of [['', /Empty address/], ['member:', /Empty member address/], ['team:', /needs a team id or name/], ['ch:', /Empty channel address/], ['coop:all', /takes nothing after the colon/]] as const) {
    const p = parseAddress(bad);
    assert.ok('problem' in p && why.test(p.problem), `${bad}: ${JSON.stringify(p)}`);
  }
  assert.equal(identifier('  Backend  Guild '), 'backend-guild');
  assert.equal(identifier('Back-END--guild'), 'back-end-guild');
});

test('resolve: deterministic members right now; unknown, ambiguous and dissolved are refused, never guessed', () => {
  const book = { members, store: fakeStore(), maxCoopFanout: 3 };
  const who = (to: string, sender = 'coder'): string => { const r = resolveAddress(to, sender, book); return 'problem' in r ? `refused: ${r.problem}` : JSON.stringify(r.members); };
  assert.equal(who('member:reviewer'), '["reviewer"]');
  assert.equal(who('human'), '["human"]');
  assert.equal(who('member:coder'), '[]'); // the sender is never its own recipient
  assert.match(who('member:nobody'), /Unknown member "nobody"/);
  assert.equal(who('team:1'), '["reviewer"]'); // by id; the sender is left out
  assert.equal(who('team:4'), '[]'); // only the sender is in it
  assert.equal(who('team:reviews', 'planner'), '["coder"]');
  assert.match(who('team:Ghost Crew', 'planner'), /is dissolved/); // a dissolved team is refused, not emptied
  assert.match(who('team:9'), /Unknown team "9"/);
  // Two teams whose names match as identifiers: refused with both, so the id is used.
  assert.match(who('team:backend guild'), /Ambiguous team "backend guild": #1 "Backend Guild", #2 "backend-guild"\. Use the id\./);
  assert.equal(who('ch:findings', 'planner'), '["coder", "reviewer"]'); // exact room name first
  assert.equal(who('ch:Findings'), '["reviewer"]');
  assert.match(who('ch:nothing'), /Unknown channel "nothing"/);
  assert.equal(who('coop:'), '["reviewer", "planner", "human"]');
  assert.match(who('coop:all'), /takes nothing/);
  // Bounded: a cooperative over the limit is refused whole, never cut.
  const big = resolveAddress('coop:', 'coder', { ...book, maxCoopFanout: 2 });
  assert.ok('problem' in big && /expands to 3 members, over the limit of 2 \(maxCoopFanout\)/.test(big.problem));
  assert.equal(who('coop:', 'outsider'), '["coder", "reviewer", "planner", "human"]');
});

test('in the hub: a member sends to each kind of address; the deliveries match resolve, with the same envelope; a bad address sends nothing', async () => {
  const { cfg, store, tokens } = await hub({ agents: [agent('coder'), agent('reviewer'), agent('planner')] });
  const guild = store.createTeam('Backend Guild', 'ship the backend', null, null);
  store.joinTeam(guild, 'coder', 'member');
  store.joinTeam(guild, 'reviewer', 'member');
  store.createRoom('findings', ['coder', 'reviewer'], 'hub');
  const c = await client(cfg.port, tokens.of('coder'));
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await c.callTool({ name, arguments: args });
    return { text: (r.content as { text: string }[])[0]!.text, error: r.isError === true };
  };
  const sent = () => store.recentMessages(100).filter((m) => m.sender === 'coder');

  for (const [address, kind] of [['member:reviewer', 'member'], ['team:backend guild', 'team'], ['ch:Findings', 'channel'], ['coop:', 'coop'], ['human', 'human']] as const) {
    const before = sent().length;
    const r = await call('resolve', { address });
    const expected = JSON.parse(r.text) as { kind: string; members: string[] };
    assert.equal(expected.kind, kind);
    const s = await call('send_message', { to: address, body: `to ${address}` });
    assert.equal(s.error, false, `${address}: ${s.text}`);
    const delivered = sent().slice(before);
    assert.deepEqual(delivered.map((m) => m.recipient), expected.members, `${address}: resolve and the recipients agree`);
    // The envelope is the same for every kind: sender, body, no task, no reply_to; the body is the one that was sent.
    for (const m of delivered) {
      assert.deepEqual([m.sender, m.body, m.task_id, m.reply_to, m.urgent], ['coder', `to ${address}`, null, null, 0]);
    }
    if (expected.members.length === 1) assert.match(s.text, new RegExp(`^Sent as message ${delivered[0]!.id}\\.`));
    else assert.match(s.text, new RegExp(`^Sent as ${expected.members.length} messages to `));
  }
  // Refused, and nothing is delivered partly.
  const before = sent().length;
  for (const [address, why] of [['member:nobody', /Unknown member/], ['team:404', /Unknown team/], ['ch:nope', /Unknown channel/], ['coop:x', /takes nothing/], ['member:', /Empty member address/]] as const) {
    const s = await call('send_message', { to: address, body: 'nope' });
    assert.equal(s.error, true, address);
    assert.match(s.text, why);
    assert.equal((await call('resolve', { address })).error, true);
  }
  assert.equal(sent().length, before);
  // A group is plain mail: a question or an urgent correction needs one recipient.
  const q = await call('send_message', { to: 'coop:', body: 'which?', wait_for_reply: true });
  assert.equal(q.error, true);
  assert.match(q.text, /reaches 3 members, so it is plain mail/);
  // The sender is never written to by its own send: a team of only the sender reaches nobody.
  const solo = store.createTeam('Solo', 'x', null, null);
  store.joinTeam(solo, 'coder', 'member');
  assert.match((await call('send_message', { to: 'team:solo', body: 'hi' })).text, /only you/);
  await c.close();
});

test('the human sends with the same grammar from the operator route, and gets the message ids back', async () => {
  const { cfg, store } = await hub({ agents: [agent('coder'), agent('reviewer')] });
  store.createRoom('ops', ['coder', 'reviewer'], 'hub');
  const file = join(mkdtempSync(join(tmpdir(), 'addr-')), 'hub.config.json');
  writeFileSync(file, JSON.stringify({ agents: [agent('coder'), agent('reviewer')], port: cfg.port, db: cfg.db }));
  const human = await humanClient(file);
  const call = async (args: Record<string, unknown>) => { const r = await human.call('send_message', args); return { text: r.text, error: r.error === true }; };
  const r1 = await call({ to: 'ch:ops', body: 'standup' });
  assert.equal(r1.error, false, r1.text);
  assert.match(r1.text, /^Sent to 2 members \(ch:ops\): coder \d+, reviewer \d+\.$/);
  const r2 = await call({ to: 'member:coder', body: 'go' });
  assert.match(r2.text, /^Sent to coder as message \d+\.$/);
  assert.match((await call({ to: 'team:nope', body: 'x' })).text, /Unknown team "nope"/);
  assert.equal((await call({ to: 'ch:ops', body: 'x', reply_to: 1 })).error, true);
  await human.close();
  assert.equal(store.recentMessages(20).filter((m) => m.sender === 'human').length, 3);
});
