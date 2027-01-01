// #604: the `agentbox resolve <address>` command - the human's preview of the address grammar (#580). It prints the
// canonical form and the members an address reaches right now, or the resolver's exact error on stderr and exits 1.
// The resolver itself is hub/address.ts; this area only covers the CLI surface.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../hub/store.ts';
import { agent, assert, finishFile, test } from './hub-helpers.ts';

/** A config file and the store it names, so a test can seed teams and rooms the way the hub would. */
const setup = (config: Record<string, unknown> = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'resolve-cli-'));
  const file = join(dir, 'hub.config.json');
  writeFileSync(file, JSON.stringify({ db: 'hub.db', agents: [agent('coder'), agent('reviewer')],
    bots: [{ name: 'ci-bot', role: 'bot' }], ...config }));
  const store = new Store(join(dir, 'hub.db'));
  const cli = (...args: string[]) => spawnSync(process.execPath,
    [fileURLToPath(new URL('../hub/cli.ts', import.meta.url)), ...args],
    { env: { ...process.env, HUB_CONFIG: file }, encoding: 'utf8' });
  const ok = (address: string) => { const r = cli('resolve', address); assert.equal(r.status, 0, r.stderr); return r.stdout; };
  const bad = (address: string) => { const r = cli('resolve', address); assert.equal(r.status, 1, r.stdout); return r.stderr.trim(); };
  return { store, cli, ok, bad };
};

test('resolve prints the canonical address and the members it reaches right now', () => {
  const { store, ok } = setup();
  const guild = store.createTeam('backend-guild', 'ship', null, null);
  store.joinTeam(guild, 'coder', 'member');
  store.joinTeam(guild, 'reviewer', 'member');
  store.joinTeam(guild, 'human', 'member'); // the sender is left out of a group
  store.createRoom('findings', ['reviewer'], 'coder');
  store.close();

  // A bare name is a member, and the canonical form spells the kind out; the input is trimmed.
  assert.equal(ok('reviewer'), 'member:reviewer -> reviewer\n');
  assert.equal(ok('  reviewer '), 'member:reviewer -> reviewer\n');
  assert.equal(ok('member:coder'), 'member:coder -> coder\n');
  assert.equal(ok('member:ci-bot'), 'member:ci-bot -> ci-bot\n');
  assert.equal(ok('human'), 'human -> nobody\n'); // the operator does not write to itself
  // Teams resolve by id or name; the sender (`human`) is left out.
  assert.equal(ok(`team:${guild}`), `team:${guild} -> coder, reviewer\n`);
  assert.equal(ok('team:backend-guild'), 'team:backend-guild -> coder, reviewer\n');
  // A channel is its members, the sender left out.
  assert.equal(ok('ch:findings'), 'ch:findings -> coder, reviewer\n');
  // coop: is every other active member: the agents and the bots, never the operator.
  assert.equal(ok('coop:'), 'coop: -> coder, reviewer, ci-bot\n');
});

test('resolve refuses an empty, malformed, unknown or ambiguous address with the resolver message and exit 1', () => {
  const { store, cli, bad } = setup();
  const guild = store.createTeam('backend-guild', 'ship', null, null);
  store.joinTeam(guild, 'coder', 'member');
  const twin = store.createTeam('backend--guild', 'ship', null, null); // same identifier as backend-guild
  store.joinTeam(twin, 'reviewer', 'member');
  store.createTeam('ghost', 'gone', null, null);
  store.joinTeam(store.teamByName('ghost')!.id, 'coder', 'member');
  store.setTeamState(store.teamByName('ghost')!.id, 'dissolved');
  store.createRoom('a-b', ['coder'], 'hub');
  store.createRoom('a--b', ['reviewer'], 'hub');
  store.close();

  assert.equal(bad(''), 'Empty address: use member:<name>, team:<id|name>, ch:<name>, coop: or human.');
  assert.equal(bad('   '), 'Empty address: use member:<name>, team:<id|name>, ch:<name>, coop: or human.');
  assert.equal(bad('member:'), 'Empty member address: member: needs a name.');
  assert.equal(bad('member:  '), 'Empty member address: member: needs a name.');
  assert.equal(bad('team:'), 'Empty team address: team: needs a team id or name.');
  assert.equal(bad('ch:'), 'Empty channel address: ch: needs a name.');
  assert.equal(bad('coop:all'), 'coop: takes nothing after the colon (got "coop:all"); it means every active member.');
  assert.equal(bad('member:nobody'), 'Unknown member "nobody". Use list_agents for the names.');
  assert.equal(bad('team:9'), 'Unknown team "9". No team has that id or name.');
  assert.equal(bad('ghost'), 'Unknown member "ghost". Use list_agents for the names.');
  assert.equal(bad('team:ghost'), 'Team "ghost" (#3) is dissolved; it has no members to write to.');
  assert.equal(bad('team:backend-guild'), 'Ambiguous team "backend-guild": #1 "backend-guild", #2 "backend--guild". Use the id.');
  assert.equal(bad('ch:nope'), 'Unknown channel "nope". No room has that name.');
  // No room is named `a---b`; two rooms match it as identifiers, so it is refused rather than guessed.
  assert.equal(bad('ch:a---b'), 'Ambiguous channel "a---b": "a-b", "a--b". Use the exact room name.');
  // The resolver prints the refusal on stderr; without an address the command prints its usage.
  const usage = cli('resolve');
  assert.equal(usage.status, 1);
  assert.match(usage.stderr, /usage:/);
  assert.match(cli('resolve', 'a', 'b').stderr, /usage:/); // one address only
});

test('coop: is bounded by maxCoopFanout, and over the limit the resolve command refuses it whole', () => {
  // The three members are the two agents and the ci-bot; `human` is the sender and is not one of them.
  const { ok } = setup({ maxCoopFanout: 3 });
  assert.equal(ok('coop:'), 'coop: -> coder, reviewer, ci-bot\n');
  const { bad: limited } = setup({ maxCoopFanout: 2 });
  assert.equal(limited('coop:'), 'coop: expands to 3 members, over the limit of 2 (maxCoopFanout). Write to a team or a channel instead.');
});

finishFile();
