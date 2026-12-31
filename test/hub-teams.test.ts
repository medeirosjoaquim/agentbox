// Team formation: the time units and the call expiry that #424 fixed after #420 merged (#404 acceptance).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { assert, test, finishFile } from './hub-helpers.ts';
import { Store } from '../hub/store.ts';

const store = (dir: string) => new Store(join(dir, 'hub.db'));

const fail = (what: string): never => { throw new Error(what); };

/** The epoch-second value the schema's own DEFAULT (unixepoch()) puts in a column. */
function schemaSeconds(file: string, sql: string): number {
  const db = new DatabaseSync(file);
  try { return Number(db.prepare(sql).get()?.['v']); } finally { db.close(); }
}

test('team timestamps are epoch seconds on both sides, not milliseconds', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'teams-units-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const s = store(dir);
  const teamId = s.createTeam('rescue', 'ship the fix', null, null);
  const callId = s.createTeamCall(teamId, 'alice', 'ship the fix', ['coder']);
  s.joinTeam(teamId, 'bob', 'coder');
  s.closeTeamCall(callId, 'filled');
  s.dissolveTeam(teamId);

  const team = s.team(teamId)!;
  const call = s.teamCall(callId)!;
  // Both columns are nullable on the row type but were just written, so a null here is a bug, not a state.
  const formedAt = team.formed_at;
  const dissolvedAt = team.dissolved_at ?? fail('dissolved_at was not written');
  const callCreated = call.created_at;
  const callClosed = call.closed_at ?? fail('closed_at was not written');
  // Every timestamp the store writes has to land in the same unit as the schema defaults, or a duration
  // computed from the pair is wrong by a factor of ~1000 (#424).
  for (const [what, v] of [['formed_at', formedAt], ['dissolved_at', dissolvedAt],
    ['call.created_at', callCreated], ['call.closed_at', callClosed]] as Array<[string, number]>) {
    assert.ok(v > 1_000_000_000 && v < 100_000_000_000, `${what} is ${v}, which is not epoch seconds`);
  }
  // A team that formed and dissolved seconds apart must not read as 1000x that apart.
  assert.ok(Math.abs(dissolvedAt - formedAt) < 60, 'formed_at and dissolved_at are in different units');
  assert.ok(Math.abs(callClosed - callCreated) < 60, 'created_at and closed_at are in different units');

  const member = s.teamMembers(teamId)[0];
  assert.ok(member.joined_at > 1_000_000_000 && member.joined_at < 100_000_000_000, 'joined_at is not epoch seconds');
  s.close();
});

test('a call the schema filled itself agrees with the unit the store writes', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'teams-schema-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const s = store(dir);
  const file = join(dir, 'hub.db');
  const created = schemaSeconds(file, `SELECT unixepoch() AS v`);
  const callId = s.createTeamCall(s.createTeam('t', 'a', null, null), 'alice', 'a', []);
  // Read the column the schema defaulted, and compare it to the store's own clock.
  const db = new DatabaseSync(file);
  const row = db.prepare('SELECT created_at FROM team_calls WHERE id = ?').get(callId) as { created_at: number };
  db.close();
  assert.ok(Math.abs(row.created_at - created) < 5, `schema wrote ${row.created_at}, unixepoch() says ${created}`);
  s.closeTeamCall(callId, 'withdrawn');
  const call = s.teamCall(callId)!;
  const closed = call.closed_at ?? fail('closed_at was not written');
  assert.ok(Math.abs(closed - row.created_at) < 60, 'the store and the schema disagree on units');
  s.close();
});

test('a call with no joins goes stale after the ttl and is reported once', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'teams-expiry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const s = store(dir);
  const teamId = s.createTeam('late', 'nobody came', null, null);
  const callId = s.createTeamCall(teamId, 'alice', 'nobody came', ['coder']);

  // Fresh: nothing is stale yet.
  assert.deepEqual(s.staleTeamCalls(86_400), [], 'a brand new call must not be stale');

  // Backdate the call past the ttl, the way the clock would have moved on.
  const db = new DatabaseSync(join(dir, 'hub.db'));
  db.prepare('UPDATE team_calls SET created_at = ? WHERE id = ?').run(Math.floor(Date.now() / 1000) - 90_000, callId);
  db.close();

  const stale = s.staleTeamCalls(86_400);
  assert.equal(stale.length, 1, 'the expired call should be reported');
  assert.equal(stale[0].id, callId);
  assert.equal(stale[0].caller, 'alice');

  // Closing it is what stops the sweep from telling alice twice.
  s.closeTeamCall(callId, 'expired');
  assert.deepEqual(s.staleTeamCalls(86_400), [], 'a closed call must not be stale again');
  assert.equal(s.teamCall(callId)!.status, 'expired');
  s.close();
});

test('a call someone joined is never expired', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'teams-joined-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const s = store(dir);
  const teamId = s.createTeam('busy', 'people came', null, null);
  const callId = s.createTeamCall(teamId, 'alice', 'people came', ['coder']);
  s.joinTeam(teamId, 'bob', 'coder');

  const db = new DatabaseSync(join(dir, 'hub.db'));
  db.prepare('UPDATE team_calls SET created_at = ? WHERE id = ?').run(Math.floor(Date.now() / 1000) - 90_000, callId);
  db.close();

  assert.deepEqual(s.staleTeamCalls(86_400), [], 'a joined call has work happening, it must not expire');
  s.close();
});

finishFile();
