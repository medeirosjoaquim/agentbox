PRAGMA busy_timeout = 5000;
PRAGMA journal_mode = WAL;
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
  profile_text TEXT, -- the agent's profile as the session began: a change applies to the next new task
  label TEXT, -- free-form, for an agent's claim filter
  lane INTEGER, -- 0..lanes-1, so parallel agents can split work by lane
  priority INTEGER, -- 1..4: taken lowest first; anything else and null come after those, oldest first (#556)
  coordination TEXT, -- JSON, the task's coordination pattern (#279), parsed from the spec; enforced by the hub
  claimed_by TEXT, -- who claimed it, by push or by task claim; NULL once it ends or the claimer is gone
  claimed_at INTEGER, -- ms
  reoffered_from TEXT, -- the owner whose claim was taken over (#317); it may not claim the task again without the lead
  reoffered_at INTEGER, -- ms
  created_by TEXT NOT NULL,
  summary TEXT,
  commit_sha TEXT,
  merged_at INTEGER, -- when the tracker said the pull request merged (#619); NULL until then
  closed_at INTEGER, -- when the tracker said the pull request closed unmerged (#619); NULL unless then
  needs TEXT -- what the worker will need from others (create_task), shown by the board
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
  read_at INTEGER,
  delivery_id TEXT, -- set at the first delivery; the same whenever it is delivered again
  urgent INTEGER NOT NULL DEFAULT 0, -- sent with urgent: delivered during a turn where the harness can be steered
  sent_ms INTEGER, -- when it was sent, in ms: for the send-to-delivery time of urgent messages
  delivered_ms INTEGER, -- when an urgent message reached the agent
  acknowledged_ms INTEGER, -- when the agent acknowledged it acted on the urgent message
  msg_id TEXT UNIQUE, -- client-generated idempotency key; same msg_id returns original result (refs #512)
  body_summary TEXT, -- first 80 chars of body for envelope display (refs #511)
  channel_id TEXT, -- a channel post's envelope; NULL for a direct message (AMP-1, #573)
  msg_type TEXT, -- 'direct' or 'channel' (#573)
  subject TEXT, -- the header line of an envelope (#573)
  mail_status TEXT CHECK (mail_status IN ('unread', 'claimed', 'done')), -- NULL on mail from before #573: then derived from read_at
  claimed_at INTEGER -- ms, when mail_status became claimed; the claim TTL counts from it
);
CREATE INDEX IF NOT EXISTS messages_mailbox ON messages (recipient, mail_status, created_at);
-- The unified mailbox (#573): one row per envelope with its status, old mail included. Tools read this; the store writes the columns.
CREATE VIEW IF NOT EXISTS mailboxes AS
  SELECT id, msg_id, sender, recipient, channel_id, msg_type, subject, body_summary, length(body) AS chars, created_at, claimed_at,
    CASE WHEN mail_status = 'claimed' THEN 'claimed' WHEN mail_status = 'done' OR read_at IS NOT NULL THEN 'done' ELSE 'unread' END AS status
  FROM messages;

-- Channels of the AMP mainframe (#573): a named group of bots; a post is one envelope per member.
CREATE TABLE IF NOT EXISTS channels (
  channel_id TEXT PRIMARY KEY,
  topic TEXT NOT NULL DEFAULT '',
  human_mirror_id TEXT, -- the optional human mirror: a room, an Orca group chat, a Slack channel
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
-- The TTL of each mailbox claim (#573); the row goes when the claim is done or expired.
CREATE TABLE IF NOT EXISTS mail_claims (
  message_id INTEGER PRIMARY KEY REFERENCES messages(id),
  bot_id TEXT NOT NULL,
  ttl_ms INTEGER NOT NULL,
  claimed_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS channel_members (
  channel_id TEXT NOT NULL REFERENCES channels(channel_id),
  bot_id TEXT NOT NULL,
  joined_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (channel_id, bot_id)
);
CREATE INDEX IF NOT EXISTS messages_unread ON messages (recipient) WHERE read_at IS NULL;

-- Tracks what each bot has processed, so it can resume after reconnection.
CREATE TABLE IF NOT EXISTS bot_cursors (
  bot_name TEXT NOT NULL,
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  last_message_id INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (bot_name, task_id)
);
CREATE INDEX IF NOT EXISTS messages_reply ON messages (reply_to) WHERE reply_to IS NOT NULL;

-- Two agents that replied to each other in a loop, ended by the hub. last_id: the newest message of that loop. A human message to either clears it.
CREATE TABLE IF NOT EXISTS reply_stops (
  a TEXT NOT NULL,
  b TEXT NOT NULL,
  last_id INTEGER NOT NULL REFERENCES messages(id),
  PRIMARY KEY (a, b)
);

-- Names of keys stored through this hub's CLI, never values. msb cannot list its store, so this is all we know.
CREATE TABLE IF NOT EXISTS stored_secrets (
  name TEXT PRIMARY KEY
);

-- A run's budget: what every agent together may spend. Opened with the configured limits, open until it is ended. The pause
-- is saved, so it outlives a hub restart. Cost is measured from the calls recorded in llm_calls (#320); calls with no
-- price are unknown, never free. (A goal run, in `runs`, is a plan of steps; this is the spending side.)
CREATE TABLE IF NOT EXISTS budgets (
  id INTEGER PRIMARY KEY,
  turns_limit INTEGER, -- null: no limit
  time_limit_ms INTEGER, -- null: no limit
  cost_limit REAL, -- accepted, never measured
  turns_used INTEGER NOT NULL DEFAULT 0,
  active_ms INTEGER NOT NULL DEFAULT 0,
  cost_used REAL NOT NULL DEFAULT 0, -- the sum of the priced calls in llm_calls; unpriced ones are not free, only unknown
  paused_reason TEXT,
  started_at INTEGER NOT NULL DEFAULT (unixepoch()),
  ended_at INTEGER
);

-- Metering (#320): one row per model call an agent reports through the hub's metering endpoint. Cost is null and
-- priced is 0 for a model with no price: unknown, never free. The raw exchange, when the project keeps it, is a file.
-- The proxy key of an agent (#393): in its VM's base-URL variables, so it outlives a hub restart. Only with the
-- agent's own provider key does it let anything through, and only to the hosts the agent may reach.
CREATE TABLE IF NOT EXISTS proxy_keys (
  agent TEXT PRIMARY KEY,
  key TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS llm_calls (
  id INTEGER PRIMARY KEY,
  budget_id INTEGER NOT NULL REFERENCES budgets(id), -- the run it was made in
  agent TEXT NOT NULL,
  task_id INTEGER REFERENCES tasks(id), -- null: a call outside any task
  model TEXT NOT NULL,
  tokens_in INTEGER NOT NULL,
  tokens_out INTEGER NOT NULL,
  latency_ms INTEGER,
  cost_usd REAL, -- null when the model has no price
  priced INTEGER NOT NULL DEFAULT 1, -- 0: no price list entry, so the cost is unknown
  raw_path TEXT,
  status INTEGER, -- HTTP status of a call the hub forwarded (#393); null: reported by the agent itself
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS llm_calls_budget ON llm_calls(budget_id);

-- Mail a turn delivered and has not settled yet. One row per message; the same message under a new turn gets a new row.
CREATE TABLE IF NOT EXISTS claims (
  recipient TEXT NOT NULL,
  turn INTEGER NOT NULL REFERENCES turns(id),
  message_id INTEGER NOT NULL REFERENCES messages(id),
  delivery_id TEXT NOT NULL,
  claimed_at INTEGER NOT NULL, -- ms
  -- claimed: the turn has it; settled: that turn finished its task, so it is read for good; released: the turn failed or
  -- was cut off, so the message is unread again and is delivered again under the same delivery id.
  state TEXT NOT NULL DEFAULT 'claimed' CHECK (state IN ('claimed', 'settled', 'released')),
  PRIMARY KEY (recipient, message_id)
);
CREATE INDEX IF NOT EXISTS claims_state ON claims (recipient, state);
CREATE INDEX IF NOT EXISTS claims_turn ON claims (recipient, turn);


-- Rooms: persistent conversation beside the DMs. Members read and post; messages keep their order by id, so a
-- reader asks for what came after the last id it saw, across hub restarts. `thread` is the message answered.
CREATE TABLE IF NOT EXISTS rooms (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  policy TEXT NOT NULL DEFAULT 'all' -- channel fan-out (#581): all | one-of | quorum:<k>
);

CREATE TABLE IF NOT EXISTS room_members (
  room_id INTEGER NOT NULL REFERENCES rooms(id),
  agent TEXT NOT NULL,
  last_read INTEGER NOT NULL DEFAULT 0, -- unread: every message of the room with a higher id
  PRIMARY KEY (room_id, agent)
);

CREATE TABLE IF NOT EXISTS room_messages (
  id INTEGER PRIMARY KEY,
  room_id INTEGER NOT NULL REFERENCES rooms(id),
  author TEXT NOT NULL,
  thread INTEGER REFERENCES room_messages(id),
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS room_messages_room ON room_messages (room_id, id);
-- A post the sender may send twice (a lost reply): the same key, in the same room, by the same author is stored once.
-- The author is part of the key, so two members may each use a key string of their own.
-- A claim on a channel item (#581): a room post under one-of or quorum:2..k. A claim is live until it expires or
-- is answered; an expired claim returns the item to the queue, an answered one closes it (one-of) or counts toward k.
CREATE TABLE IF NOT EXISTS channel_claims (
  message_id INTEGER NOT NULL REFERENCES room_messages(id),
  room_id INTEGER NOT NULL REFERENCES rooms(id),
  agent TEXT NOT NULL,
  claimed_at INTEGER NOT NULL, -- ms
  expires_at INTEGER NOT NULL, -- ms
  answered_at INTEGER, -- ms; null while the claim is open
  PRIMARY KEY (message_id, agent)
);

CREATE TABLE IF NOT EXISTS room_receipts (
  room_id INTEGER NOT NULL REFERENCES rooms(id),
  author TEXT NOT NULL,
  key TEXT NOT NULL,
  message_id INTEGER NOT NULL REFERENCES room_messages(id),
  PRIMARY KEY (room_id, author, key)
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
  session_id TEXT,
  paused INTEGER NOT NULL DEFAULT 0 , -- set by the human; no turn runs until it is cleared
  last_activity_at INTEGER, -- ms, set by the hub from any ACP or tool event; not by hub timers
  last_progress TEXT -- "<source>: <text>", bounded, from the agent's last event
);

-- A provider's cool-off per agent (#394, kept across restarts by #461): no turn runs until `until` (ms) has passed.
CREATE TABLE IF NOT EXISTS agent_quota (
  agent TEXT PRIMARY KEY,
  fault TEXT NOT NULL,
  provider TEXT NOT NULL,
  until INTEGER NOT NULL
);

-- A notification still to send, committed together with the change that caused it. Sent once at the next start (#58).
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  body TEXT NOT NULL,
  task_id INTEGER REFERENCES tasks(id),
  also_human INTEGER NOT NULL DEFAULT 0
);

-- The request of the turn a durable worker did not answer, one per agent. Sent again with the same ID after a
-- crash, so the worker continues that run instead of running the input twice.
CREATE TABLE IF NOT EXISTS requests (
  agent TEXT PRIMARY KEY,
  id TEXT NOT NULL,
  task_id INTEGER REFERENCES tasks(id),
  prompt TEXT NOT NULL
);

-- Durable workers' unfinished runs (#617): the count reported at open and after each wait, with the oldest run's time.
CREATE TABLE IF NOT EXISTS durable_pending (
  agent TEXT PRIMARY KEY,
  pending INTEGER NOT NULL DEFAULT 0,
  oldest_at INTEGER, -- ms, when the oldest pending run was admitted (or first seen)
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

-- When each agent's next heartbeat turn is due, in ms. Survives a restart, so a hub that was down does not fire
-- one per interval it missed (#67). `last_run` and `occurrences` track opt-in heartbeat turns for non-lead agents.
CREATE TABLE IF NOT EXISTS heartbeats (
  name TEXT PRIMARY KEY,
  due_at INTEGER NOT NULL,
  last_run INTEGER,
  occurrences INTEGER NOT NULL DEFAULT 0
);

-- Operator control of an agent's heartbeat turns (#67): 'on', 'paused' (no scheduled turns until paused_until, ms)
-- or 'disabled'. `wake` is a pending manual-wake request the running hub consumes; written by the CLI and the
-- human's MCP client, read by the hub.
CREATE TABLE IF NOT EXISTS heartbeat_control (
  name TEXT PRIMARY KEY,
  state TEXT NOT NULL DEFAULT 'on' CHECK (state IN ('on', 'paused', 'disabled')),
  paused_until INTEGER,
  wake INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS spawned (
  name TEXT PRIMARY KEY,
  harness TEXT NOT NULL,
  role TEXT NOT NULL,
  profile TEXT, -- id in `profiles`, so a restart gives the agent its profile again
  profile_hash TEXT -- profileHash of the profile as it was when the agent was spawned: a later edit is told apart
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
CREATE TABLE IF NOT EXISTS hub_runs (
  id TEXT PRIMARY KEY,
  started_at INTEGER NOT NULL, -- ms
  stopped_at INTEGER -- ms, null while the hub runs or after a crash
);

-- What happened, in order, append-only: tasks made, claimed, ended; mail; turns; merges; decisions. Never a message
-- body, a prompt or anything secret: `summary` is a few words by the hub itself, with names and task ids.
-- `seq` is the cursor of `inspect --after-seq`: nothing is updated or deleted, so two reads with it never overlap.
CREATE TABLE IF NOT EXISTS event_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  run TEXT REFERENCES hub_runs(id), -- null: outside a hub run, as when the CLI queues a task
  at INTEGER NOT NULL, -- ms
  kind TEXT NOT NULL,
  agent TEXT, -- null for the hub itself
  task_id INTEGER REFERENCES tasks(id),
  summary TEXT NOT NULL
);
-- The timeline of the newest design is the log, read per run. (An older database has a `timeline` table: delete hub.db*.)
DROP TABLE IF EXISTS timeline;
CREATE VIEW timeline AS SELECT seq AS id, run, agent, kind, at, summary FROM event_log;
CREATE INDEX IF NOT EXISTS event_log_run ON event_log (run, seq);

CREATE TABLE IF NOT EXISTS turns (
  id INTEGER PRIMARY KEY,
  agent TEXT NOT NULL,
  started_at INTEGER NOT NULL DEFAULT (unixepoch()),
  counted INTEGER NOT NULL DEFAULT 1 -- 0: a repeat of the previous turn's error, a retry rather than work (#339)
);

-- Alarms and recurring schedules an agent sets for itself with the `clock` tool. `at` is the next due time in ms;
-- for `every` it moves to the next match of `cron` before the turn runs, so a crash does not fire it twice.
CREATE TABLE IF NOT EXISTS clocks (
  id INTEGER PRIMARY KEY,
  agent TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('in', 'at', 'every')),
  at INTEGER NOT NULL, -- ms
  cron TEXT,
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL -- ms
);
CREATE INDEX IF NOT EXISTS clocks_due ON clocks (at);

-- What each task cost, for comparing team setups. One row per agent turn spent on a task.
CREATE TABLE IF NOT EXISTS task_turns (
  id INTEGER PRIMARY KEY,
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  agent TEXT NOT NULL,
  harness TEXT NOT NULL, -- kept here because spawned agents are deleted
  started_at INTEGER NOT NULL, -- ms
  ended_at INTEGER NOT NULL -- ms, moved forward while the turn runs, so a hub crash keeps it
);

-- Which event classes an agent asked to be woken by (hub/events.ts). An agent without a row is a pull agent.
CREATE TABLE IF NOT EXISTS event_subs (
  agent TEXT PRIMARY KEY,
  classes TEXT NOT NULL, -- JSON array of event classes
  at INTEGER NOT NULL -- ms
);

-- Why a ready task cannot start, as long as it cannot: one notice when it is recorded, one when the row goes.
CREATE TABLE IF NOT EXISTS task_blockers (
  task_id INTEGER PRIMARY KEY REFERENCES tasks(id),
  reason TEXT NOT NULL,
  since INTEGER NOT NULL -- ms
);

-- A plan for one goal. Steps map to tasks; the hub moves them on from the database alone, so a restart resumes them.
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY,
  goal TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL, -- ms
  version INTEGER NOT NULL DEFAULT 1, -- the plan version; each revision of its pending steps adds one
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'waiting', 'blocked', 'done', 'cancelled')),
  result TEXT,
  topology TEXT NOT NULL DEFAULT 'mesh' CHECK (topology IN ('mesh', 'star', 'none')) -- who may message whom for this run (#319)
);

CREATE TABLE IF NOT EXISTS run_steps (
  run_id INTEGER NOT NULL REFERENCES runs(id),
  n INTEGER NOT NULL, -- position in the plan, from 1
  version INTEGER NOT NULL,
  title TEXT NOT NULL,
  spec TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('work', 'review', 'decision', 'timer')),
  role TEXT, -- null for decision and timer steps
  depends_on TEXT NOT NULL, -- JSON array of step numbers
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'queued', 'running', 'waiting', 'fixing', 'done', 'failed', 'blocked', 'cancelled')),
  task_id INTEGER REFERENCES tasks(id),
  fix_task_id INTEGER REFERENCES tasks(id), -- set while a fix task runs after a failed review
  attempts INTEGER NOT NULL DEFAULT 0, -- rounds the step ran: a review runs again after each fix
  fixes INTEGER NOT NULL DEFAULT 0,
  max_fixes INTEGER NOT NULL DEFAULT 0,
  wait_seconds INTEGER, -- timer
  wake_at INTEGER, -- ms; timer
  question TEXT, -- decision
  answer TEXT, -- decision
  asked_at INTEGER, -- ms: the human was asked, once
  told_at INTEGER, -- ms: the step's failure was reported, once
  output TEXT,
  commit_sha TEXT,
  updated_at INTEGER NOT NULL, -- ms
  PRIMARY KEY (run_id, n)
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
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  url TEXT -- the pull request once opened (#340); null while only the branch was pushed or the commands were printed
);

-- Findings promoted from messages or threads. Scoped to a task; supersedes links to an older finding it replaces.
CREATE TABLE IF NOT EXISTS findings (
  id INTEGER PRIMARY KEY,
  author TEXT NOT NULL,
  task_id INTEGER REFERENCES tasks(id),
  topic TEXT NOT NULL,
  body TEXT NOT NULL,
  evidence_ref TEXT, -- free-text reference to the source (e.g. message id or commit)
  supersedes INTEGER REFERENCES findings(id),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  archived_at INTEGER -- set when archived; NULL while active. A sweep archives what is older than findingsRetentionDays.
  -- Current findings only, for the prompt and the capacity count.
);

-- Calls with an operation id, by the token that made them: a repeated call (a lost response, a retried turn) returns
-- the stored result instead of acting twice. Tokens change at every hub start, so ids are scoped to one run.
CREATE TABLE IF NOT EXISTS operations (
  caller TEXT NOT NULL, -- hash of the caller's token, never the token
  operation_id TEXT NOT NULL,
  action TEXT NOT NULL,
  input TEXT NOT NULL, -- the call's other arguments, JSON
  result TEXT NOT NULL, -- what was returned, JSON
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (caller, operation_id)
);
-- Current findings only, for the prompt and the capacity count.
CREATE INDEX IF NOT EXISTS findings_current ON findings (archived_at) WHERE archived_at IS NULL;

-- Event sources (#316): monitors the hub polls, the transitions it saw, and what a transition does.
CREATE TABLE IF NOT EXISTS monitors (
  id INTEGER PRIMARY KEY,
  source TEXT NOT NULL,
  repo TEXT NOT NULL, -- "OWNER/REPO" for GitHub sources; a file path for the fake CI source of the tests
  branch TEXT,
  tag_pattern TEXT,
  interval_ms INTEGER NOT NULL,
  last_state TEXT, -- the last reading; a change from it is an event
  last_poll INTEGER, -- ms
  added_by TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS source_events (
  id INTEGER PRIMARY KEY,
  event TEXT NOT NULL, -- source.release, source.ci-red, source.ci-green
  monitor INTEGER NOT NULL REFERENCES monitors(id),
  url TEXT,
  detail TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS rules (
  id INTEGER PRIMARY KEY,
  event TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('task', 'wake', 'unblock')),
  role TEXT, -- task: the role that takes it
  title TEXT, -- task
  spec TEXT, -- task: a template; {url}, {repo}, {branch} and {detail} are filled in
  agent TEXT, -- wake, unblock: who
  added_by TEXT NOT NULL
);

-- Message-based self-organization (#354). The roster is what agents say they can do; offers and help requests are
-- what they ask of the group. State lives here, in plain rows; the coordination room is the conversation about it.
CREATE TABLE IF NOT EXISTS roster (
  agent TEXT PRIMARY KEY,
  can TEXT NOT NULL, -- JSON array of short capability words
  free INTEGER NOT NULL, -- 1: idle and asking for work
  note TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS offers (
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  agent TEXT NOT NULL,
  capability TEXT, -- what the offer is made with, from the roster when given
  note TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (task_id, agent)
);

CREATE TABLE IF NOT EXISTS help_requests (
  id INTEGER PRIMARY KEY,
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  by TEXT NOT NULL,
  what TEXT NOT NULL,
  at INTEGER NOT NULL,
  taken_by TEXT,
  taken_at INTEGER,
  resolved_at INTEGER, -- ms, when the helper's turn on the helped task ended
  escalated_at INTEGER -- ms, when the lead was told it was still open
);

-- A `finish_task` as failed that was refused once for silence (#396): no help request and no note for the task.
CREATE TABLE IF NOT EXISTS gave_up_refused (
  task_id INTEGER PRIMARY KEY REFERENCES tasks(id)
);

-- One-round negotiation (#452): a counter-offer is stated as a harness and a model, never free text, one per agent
-- and task. The hub settles it in the same tick into a board change or drops it; a second round is not opened.
CREATE TABLE IF NOT EXISTS counter_offers (
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  agent TEXT NOT NULL,
  harness TEXT NOT NULL,
  model TEXT NOT NULL,
  outcome TEXT NOT NULL, -- repin, accepted, split or dropped
  at INTEGER NOT NULL,
  PRIMARY KEY (task_id, agent)
);

-- Message-based self-organization (#354). The roster is what agents say they can do; offers and help requests are
-- what they ask of the group. State lives here, in plain rows; the coordination room is the conversation about it.
CREATE TABLE IF NOT EXISTS roster (
  agent TEXT PRIMARY KEY,
  can TEXT NOT NULL, -- JSON array of short capability words
  free INTEGER NOT NULL, -- 1: idle and asking for work
  note TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS offers (
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  agent TEXT NOT NULL,
  capability TEXT, -- what the offer is made with, from the roster when given
  note TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (task_id, agent)
);

CREATE TABLE IF NOT EXISTS help_requests (
  id INTEGER PRIMARY KEY,
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  by TEXT NOT NULL,
  what TEXT NOT NULL,
  at INTEGER NOT NULL,
  taken_by TEXT,
  taken_at INTEGER
);

-- Cooperative governance (#407): team charter, decisions, budgets, and owner veto.
CREATE TABLE IF NOT EXISTS team_charter (
  team TEXT PRIMARY KEY,
  charter TEXT NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS team_roster_407 (
  team TEXT NOT NULL,
  member TEXT NOT NULL,
  role TEXT NOT NULL, -- 'lead' or 'member'
  joined_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (team, member)
);

CREATE TABLE IF NOT EXISTS decisions (
  id INTEGER PRIMARY KEY,
  team TEXT NOT NULL,
  proposal TEXT NOT NULL,
  deadline INTEGER, -- ms; null: no deadline
  created_by TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('proposed', 'accepted', 'rejected', 'expired')),
  accepted_by TEXT, -- JSON array of agent names who accepted
  rejected_by TEXT, -- JSON array of agent names who rejected
  applied_at INTEGER,
  outcome TEXT, -- event id or note
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS team_budgets (
  team TEXT PRIMARY KEY,
  turns_limit INTEGER, -- null: no limit
  cost_limit REAL, -- null: no limit
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS member_budgets (
  member TEXT PRIMARY KEY,
  turns_limit INTEGER,
  cost_limit REAL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

-- Owner veto: an event that stops a team or cancels tasks.
CREATE TABLE IF NOT EXISTS vetoes (
  id INTEGER PRIMARY KEY,
  by TEXT NOT NULL, -- 'owner' or agent name
  team TEXT, -- null: all teams
  reason TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  lifted_at INTEGER, -- null while the veto stands (#440)
  lifted_by TEXT
);

-- Teams: first-class group objects with aim, charter, members and a shared task pool (#403).
CREATE TABLE IF NOT EXISTS teams (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  aim TEXT NOT NULL,
  charter TEXT, -- JSON, the team's rules and structure
  lead TEXT, -- who leads it, NULL if leadless or not elected yet
  state TEXT NOT NULL DEFAULT 'forming', -- forming | active | done | dissolved (#403)
  created_by TEXT, -- who created the team; NULL when unknown (#403)
  formed_at INTEGER NOT NULL DEFAULT (unixepoch()),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()), -- (#403)
  dissolved_at INTEGER -- when the team closed; NULL while active
);

CREATE TABLE IF NOT EXISTS team_members (
  team_id INTEGER NOT NULL REFERENCES teams(id),
  agent TEXT NOT NULL,
  role TEXT NOT NULL, -- the role this member joined for
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (team_id, agent)
);

CREATE TABLE IF NOT EXISTS team_calls (
  id INTEGER PRIMARY KEY,
  team_id INTEGER NOT NULL REFERENCES teams(id),
  caller TEXT NOT NULL,
  aim TEXT NOT NULL,
  roles_needed TEXT NOT NULL, -- JSON array of role names
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'filled', 'withdrawn', 'expired')),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  closed_at INTEGER -- when it was filled, withdrawn or expired
);

CREATE TABLE IF NOT EXISTS team_votes (
  team_id INTEGER NOT NULL REFERENCES teams(id),
  proposal TEXT NOT NULL, -- what is being voted on
  voter TEXT NOT NULL,
  vote TEXT NOT NULL CHECK (vote IN ('accept', 'reject')),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (team_id, voter));

-- Idempotency keys (#512): client-generated msgId for send, claim, handoff and fan-out. Replaying the same msgId returns
-- the original result without emitting a second event or delivery. The key is scoped by operation type and caller.
CREATE TABLE IF NOT EXISTS idempotency_keys (
  op TEXT NOT NULL, -- 'send', 'claim', 'handoff', or 'fanout:<member>'
  caller TEXT NOT NULL, -- the agent that called the operation
  msg_id TEXT NOT NULL, -- the client-generated idempotency key
  result TEXT NOT NULL, -- JSON-serialized result to return on replay
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (op, caller, msg_id)
);

-- Comms (#574): the envelopes of mail_send and channel_post. Channels are rooms (room_members are the subscribers).
-- A channel post writes one envelope per member, msg_id `<msgId>:<member>`; a direct mail one, msg_id `msgId`.
-- Same msgId and sender twice: the primary key keeps one envelope. Claimed, then done when the hub is told; the
-- `mailboxes` tables of #573 may replace this through the Mailbox interface.
CREATE TABLE IF NOT EXISTS comms_envelopes (
  msg_id TEXT PRIMARY KEY,
  root_id TEXT NOT NULL, -- the sender's msgId, the same for every envelope of one channel post
  kind TEXT NOT NULL CHECK (kind IN ('mail', 'channel')),
  sender TEXT NOT NULL,
  recipient TEXT NOT NULL,
  channel_id TEXT,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'unread' CHECK (status IN ('unread', 'claimed', 'done')),
  created_at INTEGER NOT NULL,
  -- A deadline (#616): ms since the epoch, set by `by` (minutes from now) on mail_send/channel_post; NULL when none.
  deadline_at INTEGER,
  claimed_at INTEGER
);
CREATE INDEX IF NOT EXISTS comms_recipient ON comms_envelopes (recipient, status, created_at);
