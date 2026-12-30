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

-- One hub process, for the timeline (`npm run cli -- timeline`). Started by the scheduler, never by the CLI.
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  started_at INTEGER NOT NULL, -- ms
  stopped_at INTEGER -- ms, null while the hub runs or after a crash
);

-- What happened, in order: dispatch, waits, delivery, retries, decisions, results and turns. Never a message body,
-- a prompt or anything secret: `summary` is a few words by the hub itself, with names and task ids.
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  run TEXT NOT NULL REFERENCES runs(id),
  agent TEXT, -- null for the hub itself
  kind TEXT NOT NULL,
  at INTEGER NOT NULL, -- ms
  summary TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_run ON events(run, id);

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
