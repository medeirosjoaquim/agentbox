PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  spec TEXT NOT NULL,
  role TEXT NOT NULL,
  assignee TEXT, -- only this agent may take it
  status TEXT NOT NULL DEFAULT 'ready'
    CHECK (status IN ('ready', 'running', 'waiting', 'done', 'failed')),
  owner TEXT,
  waiting_on TEXT,
  waiting_for INTEGER, -- the message the answer must name (messages.reply_to); NULL once resumed
  waiting_since INTEGER, -- ms
  attempts INTEGER NOT NULL DEFAULT 0,
  prepared INTEGER NOT NULL DEFAULT 0, -- branch checked out and session opened
  created_by TEXT NOT NULL,
  summary TEXT,
  commit_sha TEXT
);

CREATE TABLE IF NOT EXISTS task_deps (
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  depends_on INTEGER NOT NULL REFERENCES tasks(id),
  PRIMARY KEY (task_id, depends_on)
);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  sender TEXT NOT NULL,
  recipient TEXT NOT NULL,
  task_id INTEGER REFERENCES tasks(id),
  body TEXT NOT NULL,
  reply_to INTEGER REFERENCES messages(id), -- the message this answers, if any
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  read_at INTEGER
);
CREATE INDEX IF NOT EXISTS messages_unread ON messages (recipient) WHERE read_at IS NULL;
CREATE INDEX IF NOT EXISTS messages_reply ON messages (reply_to) WHERE reply_to IS NOT NULL;

-- Names of keys stored through this hub's CLI, never values. msb cannot list its store, so this is all we know.
CREATE TABLE IF NOT EXISTS stored_secrets (
  name TEXT PRIMARY KEY
);

CREATE TABLE IF NOT EXISTS notes (
  id INTEGER PRIMARY KEY,
  author TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS agents (
  name TEXT PRIMARY KEY,
  session_id TEXT
);

-- The request of the turn a durable worker did not answer, one per agent. Sent again with the same ID after a
-- crash, so the worker continues that run instead of running the input twice.
CREATE TABLE IF NOT EXISTS requests (
  agent TEXT PRIMARY KEY,
  id TEXT NOT NULL,
  task_id INTEGER REFERENCES tasks(id),
  prompt TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS spawned (
  name TEXT PRIMARY KEY,
  harness TEXT NOT NULL,
  role TEXT NOT NULL
);

-- VMs whose creation has not finished. `id` is also a label on the VM, so only that very VM is ever replaced.
CREATE TABLE IF NOT EXISTS creating (
  name TEXT PRIMARY KEY,
  id TEXT NOT NULL,
  pid INTEGER NOT NULL
);

-- Tasks whose `done` was refused for uncommitted changes. Kept in the database, so the refusal survives a hub restart.
CREATE TABLE IF NOT EXISTS uncommitted_refused (
  task_id INTEGER PRIMARY KEY REFERENCES tasks(id)
);

-- Tasks whose turn a hub shutdown cut off. The next turn on them does not count as an attempt.
CREATE TABLE IF NOT EXISTS interrupted (
  task_id INTEGER PRIMARY KEY REFERENCES tasks(id)
);

CREATE TABLE IF NOT EXISTS turns (
  agent TEXT NOT NULL,
  started_at INTEGER NOT NULL DEFAULT (unixepoch())
);

-- What each task cost, for comparing team setups. One row per agent turn spent on a task.
CREATE TABLE IF NOT EXISTS task_turns (
  id INTEGER PRIMARY KEY,
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  agent TEXT NOT NULL,
  harness TEXT NOT NULL, -- kept here because spawned agents are deleted
  started_at INTEGER NOT NULL, -- ms
  ended_at INTEGER NOT NULL -- ms, moved forward while the turn runs, so a hub crash keeps it
);

CREATE TABLE IF NOT EXISTS task_outcomes (
  task_id INTEGER PRIMARY KEY REFERENCES tasks(id),
  outcome TEXT NOT NULL CHECK (outcome IN ('done', 'failed', 'cancelled', 'gave_up')),
  finished_at INTEGER NOT NULL -- ms
);

-- A PR attempt whose gh call may have succeeded without the hub hearing back. A retry looks for that PR before another is opened.
CREATE TABLE IF NOT EXISTS pr_attempts (
  task_id INTEGER PRIMARY KEY REFERENCES tasks(id),
  branch TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

-- Bot tokens for service bots. Tokens are validated on each request; revoked tokens fail immediately.
CREATE TABLE IF NOT EXISTS bot_tokens (
  token TEXT PRIMARY KEY,
  bot_name TEXT NOT NULL UNIQUE,
  revoked INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);

-- Durable cursor per bot: the last event ID this bot has seen. Used for resume and replay detection.
CREATE TABLE IF NOT EXISTS bot_cursors (
  bot_name TEXT PRIMARY KEY,
  last_event_id INTEGER NOT NULL DEFAULT 0
);

-- Events published by bots. Each event has a unique ID for cursor tracking and replay detection.
CREATE TABLE IF NOT EXISTS bot_events (
  id INTEGER PRIMARY KEY,
  room TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS bot_events_room ON bot_events (room, id);

-- Rate limiting per bot: tracks send count in a time window.
CREATE TABLE IF NOT EXISTS bot_rate_limits (
  bot_name TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL
);
