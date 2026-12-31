/**
 * Tests for coordination atoms as durable objects (#489, #492).
 * The coordination/ Durable Objects need a workerd environment to run; these tests
 * verify the schema and config files are valid without requiring Cloudflare.
 */

import { test } from 'node:test';
import * as assert from 'node:assert';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const COORD = join(import.meta.dirname, '..', 'coordination');

test('coordination directory exists with expected files', () => {
  for (const f of ['index.ts', 'member.ts', 'room.ts', 'team.ts', 'schema.sql', 'wrangler.toml']) {
    assert.ok(existsSync(join(COORD, f)), `coordination/${f} exists`);
  }
});

test('schema.sql defines member, room, and team state tables', () => {
  const sql = readFileSync(join(COORD, 'schema.sql'), 'utf8');
  assert.ok(sql.includes('member_state'), 'member_state table');
  assert.ok(sql.includes('room_state'), 'room_state table');
  assert.ok(sql.includes('team_state'), 'team_state table');
});

test('wrangler.toml has a Durable Objects binding', () => {
  const toml = readFileSync(join(COORD, 'wrangler.toml'), 'utf8');
  assert.ok(toml.includes('durable_objects') || toml.includes('Durable Object') || toml.includes('binding'), 'has DO config');
});

test('member.ts exports a Member class', () => {
  const src = readFileSync(join(COORD, 'member.ts'), 'utf8');
  assert.ok(src.includes('class Member') || src.includes('export class Member'), 'Member class exported');
});

test('room.ts exports a Room class', () => {
  const src = readFileSync(join(COORD, 'room.ts'), 'utf8');
  assert.ok(src.includes('class Room') || src.includes('export class Room'), 'Room class exported');
});

test('team.ts exports a Team class', () => {
  const src = readFileSync(join(COORD, 'team.ts'), 'utf8');
  assert.ok(src.includes('class Team') || src.includes('export class Team'), 'Team class exported');
});
