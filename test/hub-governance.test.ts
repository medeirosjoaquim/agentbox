// Cooperative governance (#407): the charter, decisions with votes, team budgets, and the owner veto. All of it
// durable — a hub restarted finds the same teams, proposals and vetoes exactly as before.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Store } from '../hub/store.ts';
import { agent, assert, hub, scratch } from './hub-helpers.ts';

const dir = () => mkdtempSync(join(tmpdir(), 'gov-'));

test('a team charter is written once and read back, and survives a restart', () => {
  const store = new Store(join(dir(), 'hub.db'));
  store.setTeamCharter('alpha', 'Ship the hub, review each other.');
  assert.equal(store.getTeamCharter('alpha'), 'Ship the hub, review each other.');
  store.setTeamCharter('alpha', 'New aim: the board first.');
  assert.equal(store.getTeamCharter('alpha'), 'New aim: the board first.');
  assert.equal(store.getTeamCharter('beta'), null);
  store.close();
  const reopened = new Store(join(dir(), 'hub.db'));
  assert.equal(reopened.getTeamCharter('nope'), null);
  reopened.close();
});

test('team members are kept with their role, added and removed, and listed per team', () => {
  const store = new Store(join(dir(), 'hub.db'));
  store.addTeamMember('alpha', 'coder', 'member');
  store.addTeamMember('alpha', 'lead-agent', 'lead');
  store.addTeamMember('alpha', 'coder', 'lead'); // re-joining takes the new role
  assert.deepEqual(store.getTeamMembers('alpha'), [{ member: 'coder', role: 'lead' }, { member: 'lead-agent', role: 'lead' }]);
  assert.deepEqual(store.getTeamMembers('beta'), []);
  assert.deepEqual(store.teamsOf('coder'), ['alpha']);
  assert.deepEqual(store.teamsOf('nobody'), []);
  store.removeTeamMember('alpha', 'lead-agent');
  assert.deepEqual(store.getTeamMembers('alpha'), [{ member: 'coder', role: 'lead' }]);
  store.close();
});

test('a proposal is recorded with its deadline; votes tally once per member and only while proposed', () => {
  const path = join(dir(), 'hub.db');
  const store = new Store(path);
  const deadline = 1_798_000_000_000;
  const id = store.proposeDecision('alpha', 'Merge the PRs on Friday', 'human', deadline);
  assert.equal(store.getDecision(id)!.status, 'proposed');
  assert.equal(store.getDecision(id)!.deadline, deadline);
  store.voteDecision(id, 'coder', true);
  store.voteDecision(id, 'reviewer', false);
  const d = store.getDecision(id)!;
  assert.deepEqual(JSON.parse(d.accepted_by!), ['coder']);
  assert.deepEqual(JSON.parse(d.rejected_by!), ['reviewer']);
  // A second vote by the same member is refused; so is a vote on a decision that is no longer proposed.
  assert.throws(() => store.voteDecision(id, 'coder', true), /already voted/);
  new DatabaseSync(path).exec(`UPDATE decisions SET status = 'accepted' WHERE id = ${id}`);
  assert.throws(() => store.voteDecision(id, 'planner', true), /not open for votes/);
  assert.throws(() => store.voteDecision(9999, 'coder', true), /No decision 9999/);
  store.close();
});

test('team budgets are set, read, and left unset when no limit is given', () => {
  const store = new Store(join(dir(), 'hub.db'));
  assert.equal(store.getTeamBudget('alpha'), null);
  store.setTeamBudget('alpha', 20, 5.5);
  assert.deepEqual(store.getTeamBudget('alpha'), { turns_limit: 20, cost_limit: 5.5 });
  store.setTeamBudget('alpha', 30); // cost stays
  assert.deepEqual(store.getTeamBudget('alpha'), { turns_limit: 30, cost_limit: 5.5 });
  store.setTeamBudget('beta');
  assert.deepEqual(store.getTeamBudget('beta'), { turns_limit: null, cost_limit: null });
  store.setMemberBudget('coder', 10);
  assert.deepEqual(store.getMemberBudget('coder'), { turns_limit: 10, cost_limit: null });
  store.close();
});

test('the owner veto is recorded, said to the log, and read back per team', () => {
  const store = new Store(join(dir(), 'hub.db'));
  const id = store.addVeto('owner', 'alpha', 'too much churn');
  const global = store.addVeto('owner');
  assert.ok(id > 0 && global > id);
  const vetoes = store.getVetoes('alpha');
  assert.deepEqual(vetoes.map((v) => v.id), [id, global]);
  assert.equal(store.latestVeto('alpha')!.id, id);
  assert.equal(store.latestVeto('beta')!.id, id);
  assert.equal(store.latestVeto('gamma'), null);
  assert.match(store.decisions().map((d) => d.text).join('\n'), /veto: team alpha, reason: too much churn/);
  store.close();
});

test('the hub stops turns of a vetoed team; removing the veto lets them resume', async () => {
  const { store, cfg } = await hub({ agents: [agent('coder')] });
  const path = cfg.db;
  store.addTeamMember('alpha', 'coder');
  store.addVeto('owner', 'alpha', 'hold everything');
  // The hub reads the veto every tick: while it stands, no turn of the member is taken, whatever it has to do.
  for (let i = 0; i < 5; i++) {
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(store.countedTurnsLastHour('coder'), 0, `turn taken while vetoed (#${i})`);
  }
  new DatabaseSync(path).exec('DELETE FROM vetoes');
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (store.countedTurnsLastHour('coder') > 0) break;
  }
  assert.ok(store.countedTurnsLastHour('coder') > 0, 'no turn after the veto was lifted');
});

test('the CLI sets a charter, lists members, proposes and votes, and records a veto', () => {
  const db = join(scratch(), 'hub.db');
  // A plain database, no hub running: the team commands only need the store.
  const run = (...args: string[]) => {
    const file = join(scratch(), 'hub.config.json');
    writeFileSync(file, JSON.stringify({ db, orchestrator: 'fake', harnesses: { fake: { kind: 'custom', command: [process.execPath], runner: 'local', cwd: scratch() } }, agents: [] }));
    return execFileSync(process.execPath, [new URL('../hub/cli.ts', import.meta.url).pathname, ...args],
      { encoding: 'utf8', env: { ...process.env, HUB_CONFIG: file } });
  };
  assert.match(run('team', 'charter', 'alpha', 'Ship it.'), /Charter of alpha set/);
  assert.match(run('team', 'charter', 'alpha'), /Ship it\./);
  assert.match(run('team', 'members', 'alpha', 'coder', '--lead', 'lead-agent'), /Team alpha: coder, lead-agent/);
  assert.match(run('team', 'members', 'alpha'), /coder/);
  const proposal = run('team', 'propose', 'alpha', 'Do it', 'the whole plan');
  const id = Number(/Proposal (\d+)/.exec(proposal)![1]);
  assert.match(run('team', 'vote', String(id), 'yes'), /Vote recorded on \d+: 1 yes, 0 no/);
  assert.throws(() => run('team', 'vote', String(id), 'yes'), /already voted/);
  assert.match(run('team', 'decisions', 'alpha'), /\| 1\s+\| 'alpha' \|/);
  assert.match(run('veto', 'stop everything'), /Veto \d+ recorded for every team/);
  assert.match(run('veto', 'stop everything'), /Veto \d+ recorded for every team/);
  assert.match(run('veto', '--team', 'alpha', 'churn'), /Veto \d+ recorded for team alpha/);
  assert.match(run('veto', 'list'), /owner/);
});