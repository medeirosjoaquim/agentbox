-- Coordination atoms schema (#489)
-- SQLite tables for Member, Team, and Room Durable Objects

CREATE TABLE IF NOT EXISTS members (
  name TEXT PRIMARY KEY,
  state TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS teams (
  id TEXT PRIMARY KEY,
  state TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS rooms (
  name TEXT PRIMARY KEY,
  state TEXT NOT NULL
);