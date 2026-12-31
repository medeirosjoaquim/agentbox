-- Coordination atoms schema (#489)
-- SQLite tables for Member, Team, and Room Durable Objects

CREATE TABLE IF NOT EXISTS member_state (
  name TEXT PRIMARY KEY,
  state TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS team_state (
  id TEXT PRIMARY KEY,
  state TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS room_state (
  name TEXT PRIMARY KEY,
  state TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS turns (
  id TEXT PRIMARY KEY,
  state TEXT NOT NULL
);