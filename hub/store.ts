import { DatabaseSync } from 'node:sqlite';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Coordination as CoordinationSchema, parseCoordination, type Coordination } from './coordination.ts';
import { defaultCoordination, type Workflow } from './workflow.ts';
import { oneLine } from './format.ts';
import type { Monitor, SourceEvent } from './sources.ts';

/**
 * Whole seconds since the epoch, the unit the schema stores timestamps in (`DEFAULT (unixepoch())`). The team
 * tables mixed this with `Date.now()` milliseconds, which put `formed_at` and `dissolved_at` three orders of
 * magnitude apart in one row (#424).
 */
const now = (): number => Math.floor(Date.now() / 1000);

/** A team name: lowercase, starting with a letter, dashes allowed (#403). */
const TEAM_NAME = /^[a-z][a-z0-9-]{0,30}$/;

export type Rule = { id: number; event: string; action: 'task' | 'wake' | 'unblock'; role: string | null; title: string | null; spec: string | null; agent: string | null };

export type Task = {
  id: number; title: string; spec: string; role: string; assignee: string | null;
  status: 'ready' | 'running' | 'waiting' | 'done' | 'failed';
  owner: string | null; waiting_on: string | null; waiting_for: number | null; waiting_since: number | null; attempts: number; prepared: 0 | 1; profile_text: string | null; created_by: string;
  summary: string | null; commit_sha: string | null; label: string | null; lane: number | null; claimed_by: string | null; claimed_at: number | null;
  /** When the tracker said the task's pull request merged (#619); null until then. */
  merged_at: number | null;
  /** When the tracker said the task's pull request closed unmerged (#619); null unless then. */
  closed_at: number | null;
  reoffered_from: string | null; reoffered_at: number | null;
  /** 1..4: claimed lowest first, before every task without one; otherwise a tie-break after age (#556). */
  priority: number | null;
  coordination: Coordination | null;
  needs: string | null;
};
/**
 * The task's state as the tracker sees it (#619): a merged pull request or one closed unmerged overrides the task's
 * own status, so the board and the ledger show `merged` / `closed` rather than `done`. Stored in columns, not in
 * `status`, so a database from before this feature needs no table rebuild.
 */
export const taskState = (t: Pick<Task, 'status' | 'merged_at' | 'closed_at'>): string =>
  t.closed_at !== null ? 'closed' : t.merged_at !== null ? 'merged' : t.status;
/** One row of `vetoes`: standing while `lifted_at` is null. */
export type Veto = { id: number; by: string; team: string | null; reason: string | null; created_at: number; lifted_at: number | null; lifted_by: string | null };
export type Decision = { id: number; team: string; proposal: string; created_by: string; status: string; deadline: number | null; accepted_by: string | null; rejected_by: string | null; applied_at: number | null; outcome: string | null; created_at: number };
export type Outcome = 'done' | 'failed' | 'cancelled' | 'gave_up';
export type TaskMetrics = {
  task_id: number; harness: string | null; agents: string | null; turns: number; active_ms: number | null;
  wall_ms: number | null; outcome: Outcome | null;
};
/** A message as the trace export reads it: a direct message, or a room post (`room` set, `to` null). Times in ms. */
export type Talk = { id: number; room: string | null; from: string; to: string | null; task_id: number | null; body: string; created_at: number; reply_to: number | null;
  urgent: number; sent_ms: number | null; delivered_ms: number | null };

export type Message = {
  id: number; sender: string; recipient: string; task_id: number | null;
  body: string; reply_to: number | null; created_at: number; read_at: number | null;
  urgent: 0 | 1; sent_ms: number | null; delivered_ms: number | null; acknowledged_ms: number | null;
  /** Set at the first delivery; the same whenever it is delivered again (null on a database from before it, until then). */
  delivery_id?: string | null;
  /** Client-generated idempotency key for the send/claim/handoff (refs #512). */
  msg_id?: string | null;
  /** First 80 chars of body for envelope display; not the full body (refs #511). */
  body_summary?: string | null;
};
export type UrgentMessage = Pick<Message, 'id' | 'sender' | 'recipient' | 'task_id' | 'body' | 'sent_ms' | 'delivered_ms' | 'acknowledged_ms'>;

/** What an agent is doing, as `Scheduler.progress()` and the CLI report it. */
export type WorkerState = { name: string; role: string; state: string; last_attempt?: import('./runner.ts').Attempt | null };
export type RunLimits = { turns: number | null; timeMs: number | null; cost: number | null };
/** One row of `budgets`: the limits as columns, what was spent, and why it is paused, if it is. */
export type Budget = { id: number; turns_limit: number | null; time_limit_ms: number | null; cost_limit: number | null; turns_used: number; active_ms: number; cost_used: number; paused_reason: string | null; started_at: number; ended_at: number | null };
/** A message as delivered: the same delivery_id each time it is delivered again to the same recipient. */
export type Delivery = Message & { delivery_id: string };

/** Envelope for mail inbox display: sender, subject (msg_id or empty), kind, length, and body summary. Full body fetched on demand. */
export type Envelope = {
  msg_id: string | null;
  sender: string;
  recipient: string;
  task_id: number | null;
  subject: string; // msg_id or empty string
  kind: string; // message kind (e.g., 'text', 'urgent')
  length: number; // body length in chars
  body_summary: string; // first 80 chars
  created_at: number;
  urgent: 0 | 1;
};

type ClaimState = 'claimed' | 'settled' | 'released';
export type Claim = { recipient: string; turn: number; message_id: number; delivery_id: string; claimed_at: number; state: ClaimState };

/** What the hub last saw an agent do. Null when it never saw anything, also after a hub restart. */
export type Activity = { name: string; last_activity_at: number | null; last_progress: string | null };
/** Bounds the heartbeat columns: a chunk of agent text is free text. */
export const ACTIVITY = { progress: 200, writeMs: 1000 };

/** A timeline event. `summary` is the hub's own few words, never an agent's text. */
export type TimelineEvent = { id: number; run: string; agent: string | null; kind: string; at: number; summary: string };
/** One line of the append-only `event_log`. */
export type LogEvent = { seq: number; run: string | null; at: number; kind: string; agent: string | null; task_id: number | null; summary: string };
export type HubRun = { id: string; started_at: number; stopped_at: number | null };
/**
 * The stable order tasks are taken in (#556, Symphony 8.2): priority ascending for 1..4, every other value and null after
 * that bucket, then the oldest first (the lowest id), then the id itself as the tie-break.
 */
export const PRIORITY_ORDER = '(t.priority IS NULL OR t.priority < 1 OR t.priority > 4), t.priority, t.id';

/** Bounds a timeline summary. */
export const EVENT_SUMMARY = 200;

export type Note = { id: number; author: string; title: string; body: string; created_at: number };
export type Room = { id: number; name: string; created_by: string; members: string[]; policy: FanOut };
/** A channel's fan-out policy (#581): every subscriber gets the post; exactly one claims it; or k claims close it. */
export type FanOut = 'all' | 'one-of' | `quorum:${number}`;
export const parseFanOut = (policy: unknown): FanOut => {
  if (policy === undefined || policy === 'all' || policy === 'one-of') return (policy ?? 'all') as FanOut;
  const m = /^quorum:(\d+)$/.exec(String(policy));
  if (m && Number(m[1]) >= 2 && Number(m[1]) <= 50) return `quorum:${Number(m[1])}` as FanOut;
  throw new Error(`A room policy is "all", "one-of" or "quorum:<k>" with k from 2 to 50, not ${JSON.stringify(policy)}.`);
};
export type ChannelItem = { message: number; policy: FanOut; open: boolean; claims: { agent: string; claimed_at: number; expires_at: number; answered: boolean }[]; needed: number | null };
export type RoomMessage = { id: number; room_id: number; author: string; thread: number | null; body: string; created_at: number };
/** page bounds one read of a room: the rest comes with `since` set to the last id read. body bounds one message. */
export const ROOM_LIMITS = { page: 50, body: 4000, claimTtl: 30 * 60_000 };
/** A room or channel name. `ch:` names a mainframe channel (#575, #579); the rest is as before (#356). */
export const ROOM_NAME = /^(ch:)?[a-z0-9][a-z0-9-]{0,30}$/;
/** The room the hub's self-organization talks in (#354); made on first use. */
export const COORDINATION_ROOM = 'coordination';

export type Finding = {
  id: number; author: string; task_id: number | null; topic: string; body: string;
  evidence_ref: string | null; supersedes: number | null; created_at: number; archived_at: number | null;
};
/** promptFindings bounds how many findings a task prompt lists, so agents cannot grow every prompt by adding findings. search bounds one answer. */
export const FINDING_LIMITS = { prompt: 10, search: 20 };
export type RunStatus = 'active' | 'waiting' | 'blocked' | 'done' | 'cancelled';
export type StepKind = 'work' | 'review' | 'decision' | 'timer';
export type StepStatus = 'pending' | 'queued' | 'running' | 'waiting' | 'fixing' | 'done' | 'failed' | 'blocked' | 'cancelled';
export type Topology = 'mesh' | 'star' | 'none';
export type Run = { id: number; goal: string; created_by: string; created_at: number; version: number; status: RunStatus; result: string | null; topology: Topology };
export type Clock = { id: number; agent: string; kind: 'in' | 'at' | 'every'; at: number; cron: string | null; reason: string; created_at: number };
export type Step = {
  run_id: number; n: number; version: number; title: string; spec: string; kind: StepKind; role: string | null; depends_on: string;
  status: StepStatus; task_id: number | null; fix_task_id: number | null; attempts: number; fixes: number; max_fixes: number;
  wait_seconds: number | null; wake_at: number | null; question: string | null; answer: string | null; asked_at: number | null; told_at: number | null;
  output: string | null; commit_sha: string | null; updated_at: number;
};
export type StepRow = Pick<Step, 'n' | 'title' | 'spec' | 'kind' | 'role' | 'max_fixes' | 'wait_seconds' | 'question'> & { depends_on: number[] };
/** Columns of run_steps that runs.ts may set. */
const STEP_FIELDS = new Set(['version', 'title', 'spec', 'kind', 'role', 'depends_on', 'status', 'task_id', 'fix_task_id', 'attempts', 'fixes',
  'max_fixes', 'wait_seconds', 'wake_at', 'question', 'answer', 'asked_at', 'told_at', 'output', 'commit_sha']);
/**
 * count and perAuthor bound the board. promptTitles bounds how many titles go into each task prompt,
 * so an agent cannot grow every prompt by adding notes.
 */
export const NOTE_LIMITS = { title: 100, body: 4000, count: 100, perAuthor: 20, promptTitles: 20 };

/** One envelope of the unified mailbox (#573), as `Store.mailbox` lists it: headers only, no body. */
export type MailboxEnvelope = { id: number; msg_id: string | null; sender: string; recipient: string; channel_id: string | null; msg_type: string | null;
    subject: string | null; body_summary: string | null; chars: number; created_at: number; claimed_at: number | null; status: 'unread' | 'claimed' | 'done' };

/** Columns a later version added to `messages`, with their type as in schema.sql. */
const ADDED = [['urgent', 'INTEGER NOT NULL DEFAULT 0'], ['sent_ms', 'INTEGER'], ['delivered_ms', 'INTEGER'], ['acknowledged_ms', 'INTEGER'], ['delivery_id', 'TEXT'], ['msg_id', 'TEXT'], ['body_summary', 'TEXT'],
  ['channel_id', 'TEXT'], ['msg_type', 'TEXT'], ['subject', 'TEXT'], ['mail_status', 'TEXT'], ['claimed_at', 'INTEGER']] as const;

/** `PR #12` from a GitHub pull request url, else the url as it is (#340). */
export const prLabel = (url: string | null | undefined) => (url ? (/pull\/(\d+)/.exec(url) ? `PR #${/pull\/(\d+)/.exec(url)![1]}` : url) : '');

/** When a `by` (minutes from now, #616) deadline lands, in ms; null when none was given. */
const deadlineOf = (by?: number) => (by === undefined ? null : Date.now() + by * 60_000);
/** Whole minutes an envelope is past its deadline at `now`, or null when it has none or is not overdue yet (#616). */
const overdueMin = (deadline: number | null, now: number) => (deadline !== null && now > deadline ? Math.max(1, Math.floor((now - deadline) / 60_000)) : null);

export class Store {
  private db: DatabaseSync;
  /** The hub run this process started with `startHubRun`; null in the CLI and before the scheduler starts. */
  private runId: string | null = null;
  private sends = new Map<string, number[]>(); // send times per agent, ms, for the hourly cap on taskless sends
  /** Transactions nest: an inner one is saved by the outer commit, or undone with its rollback. */
  private depth = 0;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA busy_timeout = 5000');
    const addMessageColumns = () => {
      const have = new Set(this.all<{ name: string }>('PRAGMA table_info(messages)').map((c) => c.name));
      for (const [column, type] of ADDED) {
        if (!have.has(column)) this.db.exec(`ALTER TABLE messages ADD COLUMN ${column} ${type}`);
      }
    };
    const hadMessages = !!this.get("SELECT 1 FROM sqlite_master WHERE name = 'messages'");
    // schema.sql's mailbox view and index name columns added later: an old messages table needs them first.
    if (hadMessages) addMessageColumns();
    // Only a database without the newest table gets the schema, which takes a write lock: the CLI, the human's MCP client
    // and tests open a database the hub is writing to all the time.
    // `event_log` is the newest table (#329): a database from between the two gets the schema too, since every statement in it is IF NOT EXISTS.
    if (!this.get('SELECT 1 FROM sqlite_master WHERE name = ?', 'run_steps') || !this.get('SELECT 1 FROM sqlite_master WHERE name = ?', 'event_log')) {
      this.db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
    }
    // A database from before `messages` grew these columns gets them here. Reading them takes no lock; the write
    // happens only for such a database, whatever else it already has.
    if (this.get("SELECT 1 FROM sqlite_master WHERE name = 'messages'")) addMessageColumns();
    // Create unique index for msg_id (SQLite doesn't allow UNIQUE on ALTER TABLE ADD COLUMN, so we use an index instead)
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS messages_msg_id_unique ON messages (msg_id)');
    // The mailbox of #573 on any database: its index, and its view over the columns just added.
    this.db.exec('CREATE INDEX IF NOT EXISTS messages_mailbox ON messages (recipient, mail_status, created_at)');
    this.db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8').replace(/--.*$/gm, '').match(/CREATE VIEW IF NOT EXISTS mailboxes[\s\S]*?;/)?.[0] ?? 'SELECT 1');
    // The governance tables (#407) on a database from before them, or one whose schema file failed midway
    // (#414 review): created one by one here, so each is there whatever the rest of the file did.
    {
      const blocks = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8').replace(/--.*$/gm, '').split(/\n(?=CREATE TABLE IF NOT EXISTS )/);
      // agents.pause_reason (#576): a database from before gets the column; a reason is kept only while paused.
      if (this.get("SELECT 1 FROM sqlite_master WHERE name = 'agents'") && !this.all<{ name: string }>('PRAGMA table_info(agents)').some((c) => c.name === 'pause_reason')) this.db.exec('ALTER TABLE agents ADD COLUMN pause_reason TEXT');
      for (const table of ['team_charter', 'team_roster_407', 'decisions', 'team_budgets', 'member_budgets', 'vetoes', 'channel_claims', 'channels', 'channel_members', 'mail_claims', 'durable_pending', 'comms_envelopes']) {
        if (this.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", table)) continue;
        const block = blocks.find((b: string) => b.includes(` ${table} (`));
        const make = block && /CREATE TABLE IF NOT EXISTS [\s\S]*?;/.exec(block);
        if (make) this.db.exec(make[0]);
      }
    }
    // A veto from before #440 stands until it is lifted; its lift columns are added here.
    // Rooms from before the channel policies (#581) fan out to every subscriber, as they always did.
    if (this.get("SELECT 1 FROM sqlite_master WHERE name = 'rooms'") && !this.all<{ name: string }>('PRAGMA table_info(rooms)').some((c) => c.name === 'policy')) this.db.exec('ALTER TABLE rooms ADD COLUMN policy TEXT NOT NULL DEFAULT \'all\'');
    if (this.get("SELECT 1 FROM sqlite_master WHERE name = 'vetoes'")) {
      const cols = new Set(this.all<{ name: string }>('PRAGMA table_info(vetoes)').map((c) => c.name));
      for (const [column, type] of [['lifted_at', 'INTEGER'], ['lifted_by', 'TEXT']]) {
        if (!cols.has(column!)) this.db.exec(`ALTER TABLE vetoes ADD COLUMN ${column} ${type}`);
      }
    }
    // A run from before metering (#320) gets what was spent, as nothing measured then.
    if (this.get("SELECT 1 FROM sqlite_master WHERE name = 'budgets'")
      && !this.all<{ name: string }>('PRAGMA table_info(budgets)').some((c) => c.name === 'cost_used')) {
      this.db.exec('ALTER TABLE budgets ADD COLUMN cost_used REAL NOT NULL DEFAULT 0');
    }
    // PR attempts from before #340 had no url column.
    if (this.get("SELECT 1 FROM sqlite_master WHERE name = 'pr_attempts'")
      && !this.all<{ name: string }>('PRAGMA table_info(pr_attempts)').some((c) => c.name === 'url')) {
      this.db.exec('ALTER TABLE pr_attempts ADD COLUMN url TEXT');
    }
    // Runs from before topologies (#319) were all mesh, which is the default.
    if (this.get("SELECT 1 FROM sqlite_master WHERE name = 'runs'")
      && !this.all<{ name: string }>('PRAGMA table_info(runs)').some((c) => c.name === 'topology')) {
      this.db.exec("ALTER TABLE runs ADD COLUMN topology TEXT NOT NULL DEFAULT 'mesh'");
    }
    // Teams from before #403 had no state: they were forming, and their created time is the one they already have.
    // (unixepoch()) is not allowed as an ADD COLUMN default, so the column starts at 0 and is filled from formed_at.
    if (this.get("SELECT 1 FROM sqlite_master WHERE name = 'teams'")
      && !this.all<{ name: string }>('PRAGMA table_info(teams)').some((c) => c.name === 'state')) {
      this.db.exec("ALTER TABLE teams ADD COLUMN state TEXT NOT NULL DEFAULT 'forming'; ALTER TABLE teams ADD COLUMN created_by TEXT;"
        + " ALTER TABLE teams ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0; UPDATE teams SET created_at = formed_at, state = CASE WHEN dissolved_at IS NOT NULL THEN 'dissolved' ELSE 'forming' END");
    }
    // Repair databases already migrated by #463: a team dissolved before #403 came back as forming.
    if (this.get("SELECT 1 FROM sqlite_master WHERE name = 'teams'")) {
      this.db.exec("UPDATE teams SET state = 'dissolved' WHERE state = 'forming' AND dissolved_at IS NOT NULL");
    }
    // Calls from before the proxy (#393) have no status; a NULL is a call the agent reported itself.
    if (this.get("SELECT 1 FROM sqlite_master WHERE name = 'llm_calls'")
      && !this.all<{ name: string }>('PRAGMA table_info(llm_calls)').some((c) => c.name === 'status')) {
      this.db.exec('ALTER TABLE llm_calls ADD COLUMN status INTEGER');
    }
    // Tasks from before takeover (#317) get their two columns the same way.
    if (this.get("SELECT 1 FROM sqlite_master WHERE name = 'tasks'")) {
      const taskColumns = new Set(this.all<{ name: string }>('PRAGMA table_info(tasks)').map((c) => c.name));
      for (const [column, type] of [['reoffered_from', 'TEXT'], ['reoffered_at', 'INTEGER'], ['needs', 'TEXT'], ['merged_at', 'INTEGER'], ['closed_at', 'INTEGER']]) {
        if (!taskColumns.has(column)) this.db.exec(`ALTER TABLE tasks ADD COLUMN ${column} ${type}`);
      }
    }
    // Help requests from before #396 had no resolution or escalation.
    for (const [column, type] of [['resolved_at', 'INTEGER'], ['escalated_at', 'INTEGER']]) {
      if (this.get("SELECT 1 FROM sqlite_master WHERE name = 'help_requests'")
        && !this.all<{ name: string }>('PRAGMA table_info(help_requests)').some((c) => c.name === column)) {
        this.db.exec(`ALTER TABLE help_requests ADD COLUMN ${column} ${type}`);
      }
    }
    // Vetoes from before #440 had no lift: an owner could add one but never lift it. They get the two columns here.
    if (this.get("SELECT 1 FROM sqlite_master WHERE name = 'vetoes'")) {
      const vetoColumns = new Set(this.all<{ name: string }>('PRAGMA table_info(vetoes)').map((c) => c.name));
      if (!vetoColumns.has('lifted_at')) this.db.exec('ALTER TABLE vetoes ADD COLUMN lifted_at INTEGER');
      if (!vetoColumns.has('lifted_by')) this.db.exec('ALTER TABLE vetoes ADD COLUMN lifted_by TEXT');
    }
    // Receipts from before the author was part of their key would match another member's post: they are only a
    // guard against a doubled send, so such a database starts them over.
    if (this.get("SELECT 1 FROM sqlite_master WHERE name = 'room_receipts'")
      && !this.all<{ name: string }>('PRAGMA table_info(room_receipts)').some((c) => c.name === 'author')) {
      this.db.exec(`DROP TABLE room_receipts;
        CREATE TABLE room_receipts (
          room_id INTEGER NOT NULL REFERENCES rooms(id),
          author TEXT NOT NULL,
          key TEXT NOT NULL,
          message_id INTEGER NOT NULL REFERENCES room_messages(id),
          PRIMARY KEY (room_id, author, key))`);
    }
    // Comms envelopes (#616): a database from before deadlines gets the column; without one an envelope is never overdue.
    if (this.get("SELECT 1 FROM sqlite_master WHERE name = 'comms_envelopes'")
      && !this.all<{ name: string }>('PRAGMA table_info(comms_envelopes)').some((c) => c.name === 'deadline_at')) {
      this.db.exec('ALTER TABLE comms_envelopes ADD COLUMN deadline_at INTEGER');
    }
  }

  // --- idempotency (#512) ---
  /** Check if a msgId has been used before. Returns the stored result if found, null otherwise. */
  checkIdempotency(op: string, caller: string, msgId: string): string | null {
    const row = this.get<{ result: string }>(
      'SELECT result FROM idempotency_keys WHERE op = ? AND caller = ? AND msg_id = ?',
      op, caller, msgId);
    return row?.result ?? null;
  }
  /** Store the result for a msgId so replays return it. */
  storeIdempotency(op: string, caller: string, msgId: string, result: unknown): void {
    this.run(
      'INSERT OR REPLACE INTO idempotency_keys (op, caller, msg_id, result) VALUES (?, ?, ?, ?)',
      op, caller, msgId, JSON.stringify(result));
  }

  // --- timeline ---
  /** A new run of the hub process. Every timeline event until `endHubRun` belongs to it. */
  startHubRun(): string {
    const started = Date.now();
    const id = `${new Date(started).toISOString().slice(0, 19)}-${randomBytes(3).toString('hex')}`;
    this.runId = id;
    this.run('INSERT INTO hub_runs VALUES (?, ?, NULL)', id, started);
    return id;
  }
  endHubRun() {
    if (this.runId) this.run('UPDATE hub_runs SET stopped_at = ? WHERE id = ?', Date.now(), this.runId);
    this.runId = null;
  }
  get currentRun() { return this.runId; }
  /**
   * Append what happened to the log, in the current hub run or outside any. `summary` is one bounded line; the
   * caller keeps message bodies, prompts and secrets out of it. Returns the sequence number, the cursor of `inspect`.
   */
  /** Called for every event written, with its row, in order (#585: the live stream reads the log through it). */
  onEvent?: (e: LogEvent) => void;
  event(kind: string, agent: string | null, summary: string, taskId: number | null = null): number {
    const seq = Number(this.run('INSERT INTO event_log (run, at, kind, agent, task_id, summary) VALUES (?, ?, ?, ?, ?, ?)',
      this.runId, Date.now(), kind, agent, taskId, oneLine(summary).slice(0, EVENT_SUMMARY)).lastInsertRowid);
    this.onEvent?.({ seq, run: this.runId, at: Date.now(), kind, agent, task_id: taskId, summary: oneLine(summary).slice(0, EVENT_SUMMARY) });
    return seq;
  }
  /** The log entries of `kinds` about one member, oldest first: what `lazy` reads (#601). */
  memberEvents(name: string, kinds: string[]) {
    if (!kinds.length) return [];
    return this.all<{ seq: number; kind: string }>(`SELECT seq, kind FROM event_log WHERE agent = ? AND kind IN (${kinds.map(() => '?').join(', ')}) ORDER BY seq`, name, ...kinds);
  }
  /** The newest sequence number: what `inspect --after-seq` starts from to see only what comes next. */
  lastSeq(): number { return this.get<{ seq: number }>('SELECT coalesce(max(seq), 0) seq FROM event_log')!.seq; }
  /** Everything after `seq`, oldest first, at most `limit`; `run` keeps one run only. */
  eventsAfter(seq: number, limit = 200, run?: string): LogEvent[] {
    return this.all<LogEvent>(`SELECT * FROM event_log WHERE seq > ?${run ? ' AND run = ?' : ''} ORDER BY seq LIMIT ?`, seq, ...(run ? [run] : []), limit);
  }
  /** Everything of `run` up to `seq`, oldest first: what `replay` folds. */
  eventsUpTo(run: string, seq: number): LogEvent[] { return this.all<LogEvent>('SELECT * FROM event_log WHERE run = ? AND seq <= ? ORDER BY seq', run, seq); }
  /** The events of `run`, or the newest run, in order. */
  /** The newest `limit` events of every run, newest first: the human's activity feed. */
  recentTimeline(limit: number): TimelineEvent[] {
    return this.all<TimelineEvent>('SELECT * FROM timeline ORDER BY id DESC LIMIT ?', limit);
  }
  /** What reached the human and wants its attention, newest first: the hub's notices and urgent mail. Bodies stay out of the feed. */
  escalations(limit: number) {
    return this.all<Pick<Message, 'id' | 'sender' | 'task_id' | 'created_at' | 'sent_ms'>>(`SELECT id, sender, task_id, created_at, sent_ms FROM messages
      WHERE recipient = 'human' AND (sender = 'hub' OR urgent = 1) ORDER BY id DESC LIMIT ?`, limit);
  }
  /** The first turn spent on each task: who claimed it and when, in ms. One row per task that ever ran. */
  firstTurns() {
    return this.all<{ task_id: number; agent: string; started_at: number }>('SELECT task_id, agent, min(started_at) started_at FROM task_turns GROUP BY task_id');
  }
  /** When the task of a pull request attempt ended, in ms: the moment of the merge. Null without an attempt. */
  prAttemptAt(id: number) {
    return this.get<{ finished_at: number }>(`SELECT o.finished_at FROM task_outcomes o JOIN pr_attempts p ON p.task_id = o.task_id
      WHERE o.task_id = ?`, id)?.finished_at ?? null;
  }
  /** The timeline of `run`, or the newest hub run, in order. */
  timeline(run?: string): TimelineEvent[] {
    const id = run ?? this.get<{ id: string }>('SELECT id FROM hub_runs ORDER BY started_at DESC LIMIT 1')?.id;
    return id ? this.all<TimelineEvent>('SELECT * FROM timeline WHERE run = ? ORDER BY id', id) : [];
  }
  hubRuns(): HubRun[] { return this.all<HubRun>('SELECT * FROM hub_runs ORDER BY started_at'); }

  close() { this.db.close(); }

  private get<T>(sql: string, ...args: (string | number | null)[]) {
    return this.db.prepare(sql).get(...args) as T | undefined;
  }
  private all<T>(sql: string, ...args: (string | number | null)[]) {
    return this.db.prepare(sql).all(...args) as T[];
  }
  private run(sql: string, ...args: (string | number | null)[]) {
    return this.db.prepare(sql).run(...args);
  }
  private tx<T>(fn: () => T): T {
    if (this.depth++) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); this.db.exec('COMMIT'); return r; }
    catch (e) { this.db.exec('ROLLBACK'); throw e; }
    finally { this.depth--; }
  }
  /** Runs a function as one transaction, so a step and the effect it records are saved together or not at all. */
  transaction<T>(fn: () => T): T { return this.tx(fn); }

  // --- agents ---
  /** A paused agent gets no turn. Saved, so it stays paused across a hub restart. */
  /** Paused, with why: by the human (no reason kept) or by the watchdog with its evidence (#576). */
  setPaused(name: string, reason: string | null = null) { this.run('UPDATE agents SET paused = 1, pause_reason = ? WHERE name = ?', reason, name); }
  pauseReason(name: string) { return this.get<{ pause_reason: string | null }>('SELECT pause_reason FROM agents WHERE name = ?', name)?.pause_reason ?? null; }
  /** Every paused agent with its reason, for the board. */
  pausedAgents() { return this.all<{ name: string; pause_reason: string | null }>('SELECT name, pause_reason FROM agents WHERE paused = 1 ORDER BY name'); }
  /** Every model call of every run, oldest first: the watchdog's spend and latency. */
  callsAll() { return this.all<import('./metering.ts').Call>('SELECT * FROM llm_calls ORDER BY id'); }
  unpause(name: string) { this.run('UPDATE agents SET paused = 0, pause_reason = NULL WHERE name = ?', name); }
  isPaused(name: string) { return !!this.get<{ paused: number }>('SELECT paused FROM agents WHERE name = ?', name)?.paused; }
  registerAgent(name: string) { this.run('INSERT OR IGNORE INTO agents (name) VALUES (?)', name); }
  sessionOf(name: string) {
    return this.get<{ session_id: string | null }>('SELECT session_id FROM agents WHERE name = ?', name)?.session_id ?? null;
  }
  setSession(name: string, id: string) { this.run('UPDATE agents SET session_id = ? WHERE name = ?', id, name); }
  /** One write per observed event. `progress` is `<source>: <text>`, kept to `ACTIVITY.progress` characters. */
  setActivity(name: string, progress: string) {
    this.run('UPDATE agents SET last_activity_at = ?, last_progress = ? WHERE name = ?', Date.now(), oneLine(progress).slice(0, ACTIVITY.progress) || null, name);
  }
  activity() { return this.all<Activity>('SELECT name, last_activity_at, last_progress FROM agents'); }

  spawned() {
    return this.all<{ name: string; harness: string; role: string; profile: string | null; profile_hash: string | null }>('SELECT * FROM spawned ORDER BY rowid');
  }
  /** Picks <role>-<n>. Names are never reused, so a new agent cannot inherit old mail or sessions. */
  addSpawned(harness: string, role: string, taken: string[], profile?: string, profileHash?: string | null): string {
    return this.tx(() => {
      let n = 1;
      while (taken.includes(`${role}-${n}`) || this.get('SELECT 1 FROM agents WHERE name = ?', `${role}-${n}`)) n++;
      const name = `${role}-${n}`;
      this.registerAgent(name);
      this.run('INSERT INTO spawned (name, harness, role, profile, profile_hash) VALUES (?, ?, ?, ?, ?)', name, harness, role, profile ?? null, profileHash ?? null);
      return name;
    });
  }
  /** Unpins its tasks: names are never reused, so no one could take them. Returns the queued ones. */
  removeSpawned(name: string): number[] {
    return this.tx(() => {
      this.run('DELETE FROM spawned WHERE name = ?', name);
      const unpinned = this.all<{ id: number; status: string }>('SELECT id, status FROM tasks WHERE assignee = ?', name);
      this.run('UPDATE tasks SET assignee = NULL WHERE assignee = ?', name);
      return unpinned.filter((t) => t.status === 'ready').map((t) => t.id);
    });
  }

  /**
   * An agent that cannot come back, such as a spawned one whose harness is no longer configured: its queued tasks lose
   * their pin and an open one is queued again. Attempts stay counted, so it cannot loop forever.
   */
  forget(name: string) {
    return this.tx(() => {
      this.run('DELETE FROM spawned WHERE name = ?', name);
      this.run('DELETE FROM durable_pending WHERE agent = ?', name);
      this.run("UPDATE tasks SET claimed_by = NULL, claimed_at = NULL WHERE claimed_by = ? AND status IN ('ready', 'running', 'waiting')", name);
      this.run('UPDATE tasks SET assignee = NULL WHERE assignee = ?', name);
      this.run(`UPDATE tasks SET status = 'ready', owner = NULL, prepared = 0, waiting_on = NULL, waiting_for = NULL, waiting_since = NULL
        WHERE owner = ? AND status IN ('running', 'waiting')`, name);
    });
  }
  // --- durable requests ---
  pendingRequest(name: string) {
    return this.get<{ id: string; task_id: number | null; prompt: string }>('SELECT id, task_id, prompt FROM requests WHERE agent = ?', name) ?? null;
  }
  /** The unfinished runs a durable worker reported (#617); zero removes the row so only pending work is listed. */
  reportDurablePending(agent: string, pending: number, oldestAt: number | null = null) {
    const n = Math.max(0, Math.floor(pending));
    if (!n) { this.run('DELETE FROM durable_pending WHERE agent = ?', agent); return; }
    const prev = this.get<{ oldest_at: number | null }>('SELECT oldest_at FROM durable_pending WHERE agent = ?', agent);
    const oldest = oldestAt ?? prev?.oldest_at ?? Date.now();
    this.run(`INSERT INTO durable_pending (agent, pending, oldest_at, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(agent) DO UPDATE SET pending = excluded.pending, oldest_at = excluded.oldest_at, updated_at = excluded.updated_at`,
      agent, n, oldest, Date.now());
  }
  durablePending(agent: string) {
    return this.get<{ agent: string; pending: number; oldest_at: number | null; updated_at: number }>('SELECT * FROM durable_pending WHERE agent = ? AND pending > 0', agent) ?? null;
  }
  durablePendingAll() {
    return this.all<{ agent: string; pending: number; oldest_at: number | null; updated_at: number }>('SELECT * FROM durable_pending WHERE pending > 0 ORDER BY pending DESC, agent');
  }
  clearDurablePending(agent: string) { this.run('DELETE FROM durable_pending WHERE agent = ?', agent); }
  /** Recorded before the request is sent; a crash in between is covered because the ID goes with the next attempt. */
  beginRequest(name: string, id: string, taskId: number | null, prompt: string) {
    this.run('INSERT OR REPLACE INTO requests (agent, id, task_id, prompt) VALUES (?, ?, ?, ?)', name, id, taskId, prompt);
  }
  /** Answered, or no longer waited for: cancelled or given up. */
  endRequest(name: string) { this.run('DELETE FROM requests WHERE agent = ?', name); }

  // --- heartbeats ---
  heartbeatDue(name: string) { return this.get<{ due_at: number }>('SELECT due_at FROM heartbeats WHERE name = ?', name)?.due_at ?? null; }
  setHeartbeatDue(name: string, at: number) { this.run('INSERT INTO heartbeats (name, due_at) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET due_at = excluded.due_at', name, at); }
  /** The agent is gone for good: drop its due time, so a name is never held by a stale row. */
  removeHeartbeatDue(name: string) { this.run('DELETE FROM heartbeats WHERE name = ?', name); }

  // --- heartbeat operator control: written by the CLI and the human's MCP client, read by the hub (#67) ---
  heartbeatControl(name: string) {
    return this.get<{ state: 'on' | 'paused' | 'disabled'; paused_until: number | null; wake: number }>(
      'SELECT state, paused_until, wake FROM heartbeat_control WHERE name = ?', name) ?? null;
  }
  /** Pause, resume or disable an agent's scheduled heartbeat turns. A pending wake is left as it is. */
  setHeartbeatControl(name: string, state: 'on' | 'paused' | 'disabled', pausedUntil: number | null) {
    this.run('INSERT INTO heartbeat_control (name, state, paused_until, wake) VALUES (?, ?, ?, 0) '
      + 'ON CONFLICT(name) DO UPDATE SET state = excluded.state, paused_until = excluded.paused_until', name, state, pausedUntil);
  }
  /** A manual wake the running hub has not consumed yet. */
  requestHeartbeatWake(name: string) {
    this.run('INSERT INTO heartbeat_control (name, state, paused_until, wake) VALUES (?, \'on\', NULL, 1) '
      + 'ON CONFLICT(name) DO UPDATE SET wake = 1', name);
  }
  /** Takes a pending wake: true exactly once per request. Reads first, so an idle agent costs no write per tick. */
  takeHeartbeatWake(name: string) {
    if (!this.get('SELECT 1 FROM heartbeat_control WHERE name = ? AND wake = 1', name)) return false;
    this.run('UPDATE heartbeat_control SET wake = 0 WHERE name = ?', name);
    return true;
  }

  // --- VM creation ---
  creation(name: string) { return this.get<{ id: string; pid: number }>('SELECT id, pid FROM creating WHERE name = ?', name); }
  /** Returns the pid of another live process that is creating this VM; then nothing is recorded. */
  startCreation(name: string, id: string, alive: (pid: number) => boolean = () => false): number | undefined {
    return this.tx(() => {
      const other = this.creation(name);
      if (other && other.pid !== process.pid && alive(other.pid)) return other.pid;
      this.run('INSERT OR REPLACE INTO creating VALUES (?, ?, ?)', name, id, process.pid);
      return undefined;
    });
  }
  endCreation(name: string, id: string) { this.run('DELETE FROM creating WHERE name = ? AND id = ?', name, id); }
  /** The VM was deleted, so there is nothing left to finish. */
  dropCreation(name: string) { this.run('DELETE FROM creating WHERE name = ?', name); }

  recordTurn(name: string): number { return Number(this.run('INSERT INTO turns (agent) VALUES (?)', name).lastInsertRowid); }
  /** A turn that failed again with the same error does not count against the hourly budget (#339). The row stays: claims and task turns name it. */
  unrecordTurn(id: number) { this.run('UPDATE turns SET counted = 0 WHERE id = ?', id); }
  /** The turns that count against the hourly budget: a repeat of the previous turn's error is not among them (#339). */
  countedTurnsLastHour(name: string) {
    return this.get<{ n: number }>('SELECT count(*) n FROM turns WHERE agent = ? AND counted = 1 AND started_at > unixepoch() - 3600', name)!.n;
  }
  turnsLastHour(name: string) {
    return this.get<{ n: number }>('SELECT count(*) n FROM turns WHERE agent = ? AND started_at > unixepoch() - 3600', name)!.n;
  }

  /** When `name` last began a turn, in ms; null before its first turn. */
  lastTurnStart(name: string) { const t = this.get<{ t: number | null }>('SELECT max(started_at) t FROM turns WHERE agent = ?', name)!.t; return t === null ? null : t * 1000; }
  /** When an agent at its limit may run again, in seconds: once the `max`th newest turn is an hour old. */
  turnFreeAt(name: string, max: number) {
    return this.get<{ t: number }>(`SELECT started_at + 3600 t FROM turns WHERE agent = ? AND counted = 1 AND started_at > unixepoch() - 3600
      ORDER BY started_at DESC LIMIT 1 OFFSET ?`, name, max - 1)?.t;
  }

  // --- heartbeats (opt-in turn tracking) ---
  /** The persisted heartbeat state of `name`, or null before its first turn. `due_at` is ms. */
  heartbeatOf(name: string) {
    return this.get<{ due_at: number | null; last_run: number | null; occurrences: number }>(
      'SELECT due_at, last_run, occurrences FROM heartbeats WHERE name = ?', name);
  }
  /** Record that `name`'s heartbeat ran at `now` (ms): advance the schedule and count one occurrence. */
  recordHeartbeatRun(name: string, now: number, dueAt: number) {
    this.run(`INSERT INTO heartbeats (name, due_at, last_run, occurrences)
      VALUES (?, ?, ?, 1) ON CONFLICT(name) DO UPDATE SET due_at = excluded.due_at, last_run = excluded.last_run, occurrences = occurrences + 1`,
      name, dueAt, now);
  }

  // --- secrets ---
  /** Names only. This records what this hub stored, not what msb's store holds now. */
  recordSecret(name: string) { this.run('INSERT OR IGNORE INTO stored_secrets (name) VALUES (?)', name); }
  forgetSecret(name: string) { this.run('DELETE FROM stored_secrets WHERE name = ?', name); }
  storedSecrets() { return new Set(this.all<{ name: string }>('SELECT name FROM stored_secrets').map((r) => r.name)); }
  /**
   * The names recorded in the database at `path`, another hub's. Opened read-only and closed at once, so a hub writing
   * to it goes undisturbed and a missing file is not made. Empty when it cannot be read: no such file, not a database,
   * or one without the table. Names only, as in `stored_secrets`. (On a WAL database nobody has open, SQLite leaves an
   * empty -wal and -shm beside it, which the next hub's open removes.)
   */
  static storedSecretsOf(path: string): Set<string> {
    try {
      const db = new DatabaseSync(path, { readOnly: true });
      try { return new Set(db.prepare('SELECT name FROM stored_secrets').all().map((r) => (r as { name: string }).name)); }
      finally { db.close(); }
    } catch { return new Set(); }
  }

  // --- metrics ---
  /** The caller decides the harness label: the kind for agents in the config, the harness name for spawned ones. */
  startTaskTurn(taskId: number, agent: string, harness: string): number {
    const now = Date.now();
    return Number(this.run(`INSERT INTO task_turns (task_id, agent, harness, started_at, ended_at)
      VALUES (?, ?, ?, ?, ?)`, taskId, agent, harness, now, now).lastInsertRowid);
  }
  /** A turn that started earlier is booked on a task from its start (a help turn, #396). */
  startTaskTurnAt(taskId: number, agent: string, harness: string, startedAt: number): number {
    return Number(this.run(`INSERT INTO task_turns (task_id, agent, harness, started_at, ended_at) VALUES (?, ?, ?, ?, ?)`, taskId, agent, harness, startedAt, Date.now()).lastInsertRowid);
  }
  touchTaskTurn(id: number) { this.run('UPDATE task_turns SET ended_at = ? WHERE id = ?', Date.now(), id); }
  /**
   * Totals per task, retries included. `active_ms` is time spent in turns. `wall_ms` runs from the first turn
   * until the task ended (or now), so it also counts waiting, gaps before retries and hub downtime.
   */
  taskMetrics() {
    return this.all<TaskMetrics>(`
      SELECT t.id task_id, group_concat(DISTINCT r.harness) harness, group_concat(DISTINCT r.agent) agents, count(r.id) turns,
        sum(r.ended_at - r.started_at) active_ms,
        CASE WHEN o.finished_at IS NULL THEN ? ELSE max(o.finished_at, max(r.ended_at)) END - min(r.started_at) wall_ms,
        o.outcome
      FROM tasks t
      LEFT JOIN task_turns r ON r.task_id = t.id
      LEFT JOIN task_outcomes o ON o.task_id = t.id
      GROUP BY t.id ORDER BY t.id`, Date.now());
  }

  // --- events (hub/events.ts): who asked to be woken ---
  /** Records the classes an agent subscribes to; an empty list is a pull agent again. */
  subscribeEvents(agent: string, classes: string[]) {
    if (!classes.length) { this.run('DELETE FROM event_subs WHERE agent = ?', agent); return; }
    this.run('INSERT OR REPLACE INTO event_subs VALUES (?, ?, ?)', agent, JSON.stringify(classes), Date.now());
  }
  /** The agents subscribed to a class. */
  eventSubscribers(cls: string): string[] {
    return this.all<{ agent: string; classes: string }>('SELECT agent, classes FROM event_subs').filter((r) => (JSON.parse(r.classes) as string[]).includes(cls)).map((r) => r.agent);
  }
  /** Every agent with a subscription and its classes; agents not in it are pull agents. */
  eventSubs(): Map<string, string[]> {
    return new Map(this.all<{ agent: string; classes: string }>('SELECT agent, classes FROM event_subs ORDER BY agent').map((r) => [r.agent, JSON.parse(r.classes) as string[]]));
  }

  // --- bus health (hub/health.ts): queues and latencies from the records, nothing self-reported ---
  /** Every member that ever got mail, or reads a channel; the hub and the human are the ends of the bus, not queues (the human is told, and reads when they read). */
  busMembers(): string[] {
    return [...new Set([...this.all<{ n: string }>("SELECT DISTINCT recipient n FROM messages WHERE recipient NOT IN ('hub', 'human')").map((r) => r.n),
      // A member whose only mail is a comms envelope (#616) is a queue too.
      ...this.all<{ n: string }>("SELECT DISTINCT recipient n FROM comms_envelopes WHERE recipient NOT IN ('hub', 'human')").map((r) => r.n),
      ...this.all<{ n: string }>('SELECT DISTINCT agent n FROM room_members').map((r) => r.n)])].sort();
  }
  /** A member's unread comms envelopes that carry a deadline, soonest first: what the bus health may call missed (#616). */
  busCommsDeadlinesOf(member: string): { due: number; sender: string; subject: string }[] {
    return this.all<{ due: number; sender: string; subject: string }>("SELECT deadline_at due, sender, subject FROM comms_envelopes WHERE recipient = ? AND status = 'unread' AND deadline_at IS NOT NULL ORDER BY deadline_at", member);
  }
  /** A member's unread mail: when each was sent, in ms. Comms envelopes (#574) count too, at their created time. */
  busUnreadOf(member: string): { at: number }[] {
    return this.all<{ at: number }>(`SELECT coalesce(m.sent_ms, m.created_at * 1000) at FROM messages m WHERE m.recipient = ? AND m.read_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM claims c WHERE c.recipient = m.recipient AND c.message_id = m.id AND c.state != 'released')
      UNION ALL
      SELECT e.created_at at FROM comms_envelopes e WHERE e.recipient = ? AND e.status = 'unread'
      ORDER BY at`, member, member);
  }
  /** Claims a turn took and neither settled nor released. */
  busOpenClaimsOf(member: string): { at: number }[] {
    return this.all<{ at: number }>("SELECT claimed_at at FROM claims WHERE recipient = ? AND state = 'claimed' ORDER BY claimed_at", member);
  }
  /** Delivery times of the last hour for a member: sent to delivered, and sent to claimed, in ms where measured. */
  busLatenciesOf(member: string, sinceMs: number): { delivered: number | null; claimed: number | null }[] {
    return this.all<{ sent: number; delivered: number | null; claimed: number | null }>(`SELECT m.sent_ms sent, m.delivered_ms delivered,
        (SELECT c.claimed_at FROM claims c WHERE c.message_id = m.id AND c.recipient = m.recipient ORDER BY c.claimed_at LIMIT 1) claimed
      FROM messages m WHERE m.recipient = ? AND m.sent_ms >= ?`, member, sinceMs)
      .map((r) => ({ delivered: r.delivered === null ? null : Math.max(0, r.delivered - r.sent), claimed: r.claimed === null ? null : Math.max(0, r.claimed - r.sent) }));
  }
  /** Every member's cursor in every channel. */
  busRoomCursors(): { room_id: number; room: string; agent: string }[] {
    return this.all<{ room_id: number; room: string; agent: string }>('SELECT r.id room_id, r.name room, m.agent FROM rooms r JOIN room_members m ON m.room_id = r.id ORDER BY r.id, m.agent');
  }
  /** A member's unread posts in a channel: when each was posted, in ms. */
  busRoomUnreadRows(roomId: number, agent: string): { at: number }[] {
    return this.all<{ at: number }>('SELECT x.created_at * 1000 at FROM room_messages x JOIN room_members m ON m.room_id = x.room_id WHERE x.room_id = ? AND m.agent = ? AND x.id > m.last_read ORDER BY x.id', roomId, agent);
  }

  // --- report (hub/report.ts): who talked to whom, and every event ---
  /** Every event of the log, oldest first. */
  allEvents(): LogEvent[] { return this.all<LogEvent>('SELECT * FROM event_log ORDER BY seq'); }
  /** Direct messages and room posts sent between `since` and `until` (ms; kept to the second, as messages are), oldest first, with their bodies. For the trace export only. */
  talkBetweenWithBodies(since: number, until: number): Talk[] {
    since = Math.floor(since / 1000) * 1000; until = Math.floor(until / 1000) * 1000 + 999;
    const direct = this.all<Talk>(`SELECT id, NULL room, sender "from", recipient "to", task_id, body, created_at * 1000 created_at, reply_to, urgent, sent_ms, delivered_ms
      FROM messages WHERE created_at * 1000 >= ? AND created_at * 1000 <= ?`, since, until);
    const posts = this.all<Talk>(`SELECT p.id, r.name room, p.author "from", NULL "to", NULL task_id, p.body, p.created_at * 1000 created_at, p.thread reply_to, 0 urgent, NULL sent_ms, NULL delivered_ms
      FROM room_messages p JOIN rooms r ON r.id = p.room_id WHERE p.created_at * 1000 >= ? AND p.created_at * 1000 <= ?`, since, until);
    return [...direct, ...posts].sort((a, b) => a.id - b.id);
  }
  /** Direct messages and room posts sent between `since` and `until` (ms): who talked to whom, how urgently, and how fast it arrived. */
  talkBetween(since: number, until: number) {
    const direct = this.all<{ room_id: number | null; sender: string; recipient: string | null; urgent: number; sent_ms: number | null; delivered_ms: number | null }>(
      'SELECT NULL room_id, sender, recipient, urgent, sent_ms, delivered_ms FROM messages WHERE coalesce(sent_ms, created_at * 1000) >= ? AND coalesce(sent_ms, created_at * 1000) < ?', since, until);
    const rooms = this.all<{ room_id: number; sender: string; recipient: null; urgent: 0; sent_ms: null; delivered_ms: null }>(
      'SELECT room_id, author sender, NULL recipient, 0 urgent, NULL sent_ms, NULL delivered_ms FROM room_messages WHERE created_at * 1000 >= ? AND created_at * 1000 < ?', since, until);
    return [...direct, ...rooms];
  }
  roomName(roomId: number): string | null { return this.get<{ name: string }>('SELECT name FROM rooms WHERE id = ?', roomId)?.name ?? null; }
  roomMembers(roomId: number): string[] { return this.all<{ agent: string }>('SELECT agent FROM room_members WHERE room_id = ?', roomId).map((r) => r.agent); }
  /** The role an agent was last configured with, from its tasks or its claims; null when unknown. */
  agentRole(name: string): string | null {
    return this.get<{ role: string }>("SELECT role FROM tasks WHERE owner = ? OR claimed_by = ? ORDER BY id DESC LIMIT 1", name, name)?.role ?? null;
  }

  // --- board (hub/board.ts): one read of where everything is ---
  /** When the first turn on the task started, in ms; null before any turn. */
  firstTurnOf(taskId: number) {
    return this.get<{ at: number }>('SELECT min(started_at) at FROM task_turns WHERE task_id = ?', taskId)?.at ?? null;
  }
  /** Findings not archived, newest first. */
  activeFindings(limit = 100) {
    return this.all<Finding>('SELECT * FROM findings WHERE archived_at IS NULL ORDER BY id DESC LIMIT ?', limit);
  }
  /** What was decided: the human's answers to decision steps, and the decision events of the timeline, newest first. */
  decisions(): { at: number; by: string; text: string }[] {
    const answers = this.all<{ at: number; by: string; text: string }>(`SELECT s.updated_at at, r.created_by as by, s.answer text FROM run_steps s JOIN runs r ON r.id = s.run_id
      WHERE s.kind = 'decision' AND s.answer IS NOT NULL ORDER BY s.updated_at DESC`);
    const events = this.all<{ at: number; by: string | null; text: string }>("SELECT at, agent by, summary text FROM timeline WHERE kind = 'decision' ORDER BY at DESC LIMIT 50")
      .map((e) => ({ at: e.at, by: e.by ?? 'hub', text: e.text }));
    return [...answers, ...events].sort((a, b) => b.at - a.at).slice(0, 50);
  }

  // --- export (hub/export.ts): counts and times only, never a body ---
  /** The given tasks, by id. */
  tasksByIds(ids: number[]) {
    if (!ids.length) return [];
    return this.all<Task>(`SELECT * FROM tasks WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY id`, ...ids);
  }
  /** One row per agent turn spent on the given tasks, oldest first. */
  taskTurnsOf(ids: number[]) {
    if (!ids.length) return [];
    return this.all<{ task_id: number; agent: string; harness: string; started_at: number; ended_at: number }>(
      `SELECT task_id, agent, harness, started_at, ended_at FROM task_turns WHERE task_id IN (${ids.map(() => '?').join(',')}) ORDER BY started_at, id`, ...ids);
  }
  /** The outcomes of the given tasks: when each ended and how. */
  outcomesOf(ids: number[]) {
    return new Map(this.all<{ task_id: number; outcome: Outcome; finished_at: number }>(
      `SELECT task_id, outcome, finished_at FROM task_outcomes WHERE task_id IN (${ids.map(() => '?').join(',')})`, ...ids).map((o) => [o.task_id, o] as const));
  }
  /** Messages about the given tasks, or to or from the given agents, oldest first. Only the size of each body. */
  messagesAbout(ids: number[], agents: string[]) {
    const where: string[] = [];
    const args: (number | string)[] = [];
    if (ids.length) { where.push(`task_id IN (${ids.map(() => '?').join(',')})`); args.push(...ids); }
    if (agents.length) { where.push(`sender IN (${agents.map(() => '?').join(',')})`, `recipient IN (${agents.map(() => '?').join(',')})`); args.push(...agents, ...agents); }
    if (!where.length) return [];
    return this.all<{ id: number; sender: string; recipient: string; task_id: number | null; characters: number; reply_to: number | null; created_at: number; urgent: number;
      sent_ms: number | null; delivered_ms: number | null }>(
      `SELECT id, sender, recipient, task_id, length(body) characters, reply_to, created_at, urgent, sent_ms, delivered_ms FROM messages WHERE ${where.join(' OR ')} ORDER BY id`, ...args);
  }

  /** The workflow policy that gives a task without a coordination block of its own its pattern (#555); null: solo, as before. */
  workflowPolicy: (() => Workflow['policy'] | null) | null = null;
  setWorkflowPolicy(fn: () => Workflow['policy'] | null) { this.workflowPolicy = fn; }

  // --- tasks ---
  createTask(t: { title: string; spec: string; role: string; assignee?: string; createdBy: string; dependsOn?: number[]; label?: string | null; lane?: number | null; priority?: number | null; needs?: string | null; coordination?: Coordination | null }): number {
  // A block in the spec is refused here, when the task is made, if it is not valid.
  let coordination = t.coordination === undefined ? parseCoordination(t.spec) : t.coordination;
  if (!coordination && this.workflowPolicy) {
    // No block of its own: the workflow policy decides the pattern (as `parseCoordination` would read it, so a mistake in the policy is refused here too).
    const policy = this.workflowPolicy();
    const d = policy ? defaultCoordination(policy, t.lane ?? null) : null;
    if (d) coordination = CoordinationSchema.parse(d);
  }
  // A swarm block names its lane: it is the task's lane for claiming too, unless the caller set one.
  const lane = t.lane ?? coordination?.lane ?? null;
    return this.tx(() => {
      const id = Number(this.run('INSERT INTO tasks (title, spec, role, assignee, created_by, label, lane, priority, coordination, needs) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        t.title, t.spec, t.role, t.assignee ?? null, t.createdBy, t.label ?? null, lane, t.priority ?? null, coordination ? JSON.stringify(coordination) : null, t.needs?.trim() || null).lastInsertRowid);
      for (const d of new Set(t.dependsOn ?? [])) {
        if (d === id || !this.task(d)) throw new Error(`Unknown dependency: task ${d}`);
        this.run('INSERT INTO task_deps VALUES (?, ?)', id, d);
      }
      this.event('task', null, `task ${id} "${t.title}" (${t.role}) queued by ${t.createdBy}${t.dependsOn?.length ? `, after ${t.dependsOn.join(', ')}` : ''}`, id);
      return id;
    });
  }
  /** A task row with its coordination pattern read back; the column holds JSON. */
  private withCoordination<T extends { coordination: string | null }>({ coordination, ...row }: T): Omit<T, 'coordination'> & { coordination: Coordination | null } {
    return { ...row, coordination: coordination ? (JSON.parse(coordination) as Coordination) : null };
  }
  task(id: number) {
    const row = this.get<Omit<Task, 'coordination'> & { coordination: string | null }>('SELECT * FROM tasks WHERE id = ?', id);
    return row && this.withCoordination(row);
  }
  tasks() {
    return this.all<Omit<Task, 'coordination'> & { coordination: string | null }>('SELECT * FROM tasks ORDER BY id').map((r) => this.withCoordination(r));
  }
  /** The run a task belongs to, through its steps (a fix task counts for its step), or null for a task outside every run. */
  runOfTask(taskId: number) {
    const row = this.get<{ run_id: number }>('SELECT run_id FROM run_steps WHERE task_id = ? OR fix_task_id = ? LIMIT 1', taskId, taskId);
    return row ? this.getRun(row.run_id) : null;
  }
  /** The review task a pair made for `id`, if any. */
  reviewOf(id: number) { return this.tasks().find((t) => t.coordination?.review_of === id); }
  dependencies(id: number) {
    return this.all<Task>('SELECT t.* FROM tasks t JOIN task_deps d ON d.depends_on = t.id WHERE d.task_id = ? ORDER BY t.id', id);
  }
  /**
   * Everything `blockers` reads, fetched once for a whole status: the dependencies of each task, what
   * agents are doing (`workers`, from `Scheduler.progress()` or the CLI) and which harnesses are still in the config.
   */
  blockerContext(workers: WorkerState[], harnesses: string[]) {
    const deps = new Map<number, Task[]>();
    for (const t of this.tasks()) deps.set(t.id, this.dependencies(t.id));
    return { deps, workers, harnesses };
  }
  /**
   * Why an open task is not being worked on, most important first. Read-only; the human's CLI and the lead's status tool
   * show the same lines. A failed prerequisite needs someone to retry or cancel; capacity clears by itself.
   */
  blockers(task: Task, { deps, workers, harnesses }: ReturnType<Store['blockerContext']>): string[] {
    const label = (t: Task) => {
      const o = t.status === 'failed' ? this.get<{ outcome: Outcome }>('SELECT outcome FROM task_outcomes WHERE task_id = ?', t.id)?.outcome : undefined;
      return `#${t.id} "${t.title}" (${t.status}${o && o !== t.status ? `, ${o}` : ''}${t.status !== 'ready' && t.owner ? `, ${t.owner}` : ''})`;
    };
    /** One line per path from `t` to a dependency that is not done; a ready dependency's own paths follow it. `true` when a path ends in a failed task. */
    const paths = (t: Task, seen: Set<number>): [string, boolean][] => (deps.get(t.id) ?? []).filter((d) => d.status !== 'done').flatMap((d) => {
      const own = d.status === 'ready' && !seen.has(d.id) ? paths(d, new Set([...seen, d.id])) : [];
      return own.length ? own.map(([p]) => [`${label(d)} <- ${p}`, own.some(([, f]) => f)] as [string, boolean]) : [[label(d), d.status === 'failed'] as [string, boolean]];
    });
    const r: string[] = [];
    if (task.status === 'waiting') r.push(task.waiting_on === 'human' ? 'Waiting for the human to answer.' : `Waiting for a reply from ${task.waiting_on}.`);
    const found = paths(task, new Set([task.id]));
    if (found.length) {
      r.push(found.some(([, failed]) => failed)
        ? `Failed prerequisite: ${found.map(([p]) => p).join('; ')}. This does not clear by itself: retry the failed task, or cancel task ${task.id}.`
        : `Waiting for prerequisites: ${found.map(([p]) => p).join('; ')}.`);
    }
    if (task.status === 'waiting') return r; // someone owns it; capacity is not the question
    const free = (w: WorkerState) => !['working', 'paused (hourly limit)', 'waiting for its VM'].includes(w.state);
    const temporary = (w: WorkerState) => `Capacity, temporary: ${w.name} is ${w.state}.`;
    if (task.assignee) {
      const w = workers.find((x) => x.name === task.assignee);
      if (!w) {
        const s = this.get<{ harness: string }>('SELECT harness FROM spawned WHERE name = ?', task.assignee);
        r.push(s && !harnesses.includes(s.harness)
          ? `Pinned to agent "${task.assignee}", which is not running because its harness "${s.harness}" is no longer in the config. Put the harness back, or cancel task ${task.id} and queue it for the role.`
          : `Pinned to agent "${task.assignee}", which does not exist any more (removed or renamed). Cancel task ${task.id} and queue it again.`);
      } else if (!free(w)) r.push(temporary(w));
      else if (!r.length) r.push(`Not blocked: ${w.name} is ${w.state} and takes it next.`);
      return r;
    }
    const withRole = workers.filter((w) => w.role === task.role);
    if (!withRole.length) { r.push(`No agent has the role "${task.role}". Spawn one.`); return r; }
    if (withRole.some(free)) { if (!r.length) r.push(`Not blocked: ${withRole.filter(free).map((w) => w.name).join(', ')} can take it next.`); return r; }
    const unknown = withRole.filter((w) => w.state === 'unknown').length === withRole.length;
    r.push(unknown
      ? `No blocker in the hub's records: ${withRole.map((w) => w.name).join(', ')} have the role. The running hub hands it to a free one.`
      : `Capacity, temporary: every agent with the role is busy. ${withRole.map((w) => `${w.name} is ${w.state}`).join('; ')}.`);
    return r;
  }
  /** The one unfinished task an agent owns, if any. */
  currentTask(agent: string) {
    const row = this.get<Omit<Task, 'coordination'> & { coordination: string | null }>("SELECT * FROM tasks WHERE owner = ? AND status IN ('running', 'waiting')", agent);
    return row && this.withCoordination(row);
  }
  /** Atomically give the oldest unblocked task for this role to the agent. `byLead`: the human or the lead may give a task back to the agent whose claim was taken over.
   * With `msgId` (#512): replaying the same msgId returns the original task without claiming a second one. */
  claim(agent: string, role: string, filter: { label?: string; lane?: number; fullLanes?: number[]; byLead?: boolean; msgId?: string } = {}) {
    // Idempotency check (#512)
    if (filter.msgId) {
      const cached = this.checkIdempotency('claim', agent, filter.msgId);
      if (cached !== null) return JSON.parse(cached) as Task;
    }
    // One statement, so two agents claiming at once get different tasks: the second finds the first's task taken.
    const task = this.get<Task>(`
      UPDATE tasks SET status = 'running', owner = ?, claimed_by = ?, claimed_at = ? WHERE id = (
        SELECT t.id FROM tasks t WHERE t.status = 'ready' AND t.role = ? AND (coalesce(t.assignee, ?) = ? OR (${this.teamAssigneeSql('t')})) AND NOT EXISTS (
          SELECT 1 FROM task_deps d JOIN tasks p ON p.id = d.depends_on
          WHERE d.task_id = t.id AND p.status <> 'done')
          ${filter.label === undefined ? '' : 'AND t.label = ?'} ${filter.lane === undefined ? '' : 'AND t.lane = ?'}
          ${!filter.fullLanes?.length ? '' : `AND (t.lane IS NULL OR t.lane NOT IN (${filter.fullLanes.map(() => '?').join(',')}))`}
          AND (? OR t.reoffered_from IS NULL OR t.reoffered_from <> ?)
        ORDER BY ${PRIORITY_ORDER} LIMIT 1)
      RETURNING *`, agent, agent, Date.now(), role, agent, agent, agent, ...(filter.label === undefined ? [] : [filter.label]), ...(filter.lane === undefined ? [] : [filter.lane]), ...(filter.fullLanes ?? []), filter.byLead ? 1 : 0, agent);
    if (task) this.event(task.claimed_by === agent ? 'claim' : 'dispatch', agent, `task ${task.id} (${role})${task.claimed_by === agent ? ' claimed' : ' resumed'}`, task.id);
    const result = task && this.withCoordination(task as unknown as Omit<Task, 'coordination'> & { coordination: string | null });
    // Store the result for idempotency (#512)
    if (filter.msgId && result) this.storeIdempotency('claim', agent, filter.msgId, result);
    return result;
  }
  /** Tasks an agent with `role` could claim now, newest last: open, dependencies done, nobody's claim. */
  claimableCount(role: string, filter: { label?: string; lane?: number; fullLanes?: number[]; agent?: string } = {}) {
    return this.all<Pick<Task, 'id'>>(`
      SELECT t.id FROM tasks t WHERE t.status = 'ready' AND t.role = ? AND (t.assignee IS NULL${filter.agent ? ` OR (${this.teamAssigneeSql('t')})` : ''}) AND NOT EXISTS (
        SELECT 1 FROM task_deps d JOIN tasks p ON p.id = d.depends_on
        WHERE d.task_id = t.id AND p.status <> 'done')
        ${filter.label === undefined ? '' : 'AND t.label = ?'} ${filter.lane === undefined ? '' : 'AND t.lane = ?'}
        ${!filter.fullLanes?.length ? '' : `AND (t.lane IS NULL OR t.lane NOT IN (${filter.fullLanes.map(() => '?').join(',')}))`} ORDER BY ${PRIORITY_ORDER}`,
      role, ...(filter.agent ? [filter.agent] : []), ...(filter.label === undefined ? [] : [filter.label]), ...(filter.lane === undefined ? [] : [filter.lane]), ...(filter.fullLanes ?? [])).length;
  }
  /** A claimed task with no turn since its claim for longer than `stallMs` is stalled; null otherwise. */
  claimState(t: Task, stallMs: number, now: () => number = Date.now): 'stalled' | null {
    if (t.claimed_at === null || !['running', 'waiting'].includes(t.status)) return null;
    const turned = this.get<{ n: number }>('SELECT count(*) n FROM task_turns WHERE task_id = ? AND started_at >= ?', t.id, t.claimed_at)!.n;
    // `now` is the caller's clock: the hub passes its own, so a test moves it.
    return turned === 0 && now() - t.claimed_at > stallMs ? 'stalled' : null;
  }
  /** Open tasks claimed before `now - ms` whose claim is older than the limit: candidates for takeover (#317). */
  staleClaims(ms: number, now = Date.now()): Task[] {
    return this.all<Task & { coordination: string | null }>("SELECT * FROM tasks WHERE owner IS NOT NULL AND claimed_at IS NOT NULL AND claimed_at < ? AND status IN ('running', 'waiting') ORDER BY id", now - ms)
      .map((t) => this.withCoordination(t) as unknown as Task);
  }
  /**
   * Takeover (#317): the claim goes back to the board with the previous owner kept on the task, which the next owner
   * is told about in its prompt. The branch and what was committed on it stay where they are.
   */
  reoffer(id: number, why: string, now = Date.now()) {
    return this.tx(() => {
      const t = this.task(id);
      if (!t || !t.owner || t.reoffered_from) return null;
      this.run("UPDATE tasks SET status = 'ready', owner = NULL, claimed_by = NULL, claimed_at = NULL, prepared = 0, reoffered_from = ?, reoffered_at = ? WHERE id = ?", t.owner, now, id);
      this.event('decision', t.owner, `task ${id} re-offered: ${why}; it was claimed by ${t.owner}, branch hub/task/${id}, commit ${t.commit_sha ?? 'none'}`);
      return this.task(id);
    });
  }
  /** A provider's cool-off (#394), kept so a restart does not forget it and tell the human again (#461). */
  setQuota(agent: string, fault: 'over quota' | 'sign-in error', provider: string, until: number) {
    this.run('INSERT INTO agent_quota (agent, fault, provider, until) VALUES (?, ?, ?, ?) ON CONFLICT(agent) DO UPDATE SET fault = excluded.fault, provider = excluded.provider, until = excluded.until', agent, fault, provider, until);
  }
  clearQuota(agent: string) { this.run('DELETE FROM agent_quota WHERE agent = ?', agent); }
  quotaOf(agent: string): { fault: 'over quota' | 'sign-in error'; provider: string; until: number } | null {
    return this.get<{ fault: 'over quota' | 'sign-in error'; provider: string; until: number }>('SELECT fault, provider, until FROM agent_quota WHERE agent = ?', agent) ?? null;
  }

  /** Work `agent` re-offered that is still waiting (#394: its harness was over quota and is back): `claim` may give it to the agent again. */
  takeBack(agent: string) {
    this.run("UPDATE tasks SET reoffered_from = NULL WHERE status = 'ready' AND reoffered_from = ? AND owner IS NULL", agent);
  }
  /** The task `claim` refuses `agent` only because its claim was taken over: then the message that says so. */
  takeoverRefusal(agent: string, role: string, filter: { label?: string; lane?: number } = {}): Task | null {
    const t = this.get<Task & { coordination: string | null }>(`
      SELECT t.* FROM tasks t WHERE t.status = 'ready' AND t.role = ? AND t.reoffered_from = ? AND (coalesce(t.assignee, ?) = ? OR (${this.teamAssigneeSql('t')})) AND NOT EXISTS (
        SELECT 1 FROM task_deps d JOIN tasks p ON p.id = d.depends_on WHERE d.task_id = t.id AND p.status <> 'done')
        ${filter.label === undefined ? '' : 'AND t.label = ?'} ${filter.lane === undefined ? '' : 'AND t.lane = ?'} ORDER BY ${PRIORITY_ORDER} LIMIT 1`,
      role, agent, agent, agent, agent, ...(filter.label === undefined ? [] : [filter.label]), ...(filter.lane === undefined ? [] : [filter.lane]));
    return t ? (this.withCoordination(t) as unknown as Task) : null;
  }
  /** A task pinned to a team ("team:<name>", #475) is every member's to claim: the fragment binds the agent's name once more. */
  private teamAssigneeSql(alias: string) {
    return `${alias}.assignee LIKE 'team:%' AND EXISTS (SELECT 1 FROM team_members m JOIN teams tm ON tm.id = m.team_id WHERE tm.name = substr(${alias}.assignee, 6) AND m.agent = ?)`;
  }
  /** Whether `agent` may take a task pinned to `assignee`: itself, nobody's, or a team it belongs to. */
  assigneeAllows(assignee: string | null, agent: string): boolean {
    if (!assignee) return true;
    if (assignee.startsWith('team:')) return !!this.get('SELECT 1 FROM team_members m JOIN teams tm ON tm.id = m.team_id WHERE tm.name = ? AND m.agent = ?', assignee.slice(5), agent);
    return assignee === agent;
  }
  releaseClaims(agent: string) {
    this.run("UPDATE tasks SET claimed_by = NULL, claimed_at = NULL WHERE claimed_by = ? AND status IN ('running', 'waiting')", agent);
  }
  /** Whether `claim` would find a task for this agent now, without giving it one. */
  /** `fullLanes`: lanes at their swarm concurrency, which no claim may add to this pass. */
  claimable(role: string, agent: string, fullLanes: number[] = []) {
    return !!this.get(`SELECT 1 FROM tasks t WHERE t.status = 'ready' AND t.role = ? AND (coalesce(t.assignee, ?) = ? OR (${this.teamAssigneeSql('t')})) AND NOT EXISTS (
      SELECT 1 FROM task_deps d JOIN tasks p ON p.id = d.depends_on WHERE d.task_id = t.id AND p.status <> 'done')
      ${!fullLanes.length ? '' : `AND (t.lane IS NULL OR t.lane NOT IN (${fullLanes.map(() => '?').join(',')}))`} LIMIT 1`, role, agent, agent, agent, ...fullLanes);
  }
  /** `profileText` is kept with the task, so a profile changed later never reaches a session that is under way. */
  markPrepared(id: number, profileText: string | null = null) { this.run('UPDATE tasks SET prepared = 1, profile_text = ? WHERE id = ?', profileText, id); }
  /** Ask `on` for the task's owner and wait for the answer. The question and the wait are saved together. Returns the message id. */
  ask(taskId: number, on: string, body: string): number {
    return this.tx(() => {
      const task = this.task(taskId)!;
      const id = this.send({ from: task.owner!, to: on, body, taskId: taskId });
      this.run("UPDATE tasks SET status = 'waiting', waiting_on = ?, waiting_for = ?, waiting_since = ? WHERE id = ?", on, id, Date.now(), taskId);
      this.event('wait', task.owner, `task ${taskId} waits for ${on}`);
      return id;
    });
  }
  resume(agent: string) {
    const waited = this.all<{ id: number }>("SELECT id FROM tasks WHERE owner = ? AND status = 'waiting'", agent);
    this.run("UPDATE tasks SET status = 'running', waiting_on = NULL, waiting_for = NULL, waiting_since = NULL WHERE owner = ? AND status = 'waiting'", agent);
    for (const t of waited) this.event('wait', agent, `task ${t.id} answered, resumed`);
  }
  /** Whether `m` is the answer a waiting task waits for: from the one asked, naming its question. */
  isReply(task: Task, m: Message) { return task.status === 'waiting' && m.reply_to !== null && m.reply_to === task.waiting_for && m.sender === task.waiting_on; }
  /** The open tasks that wait for `name` to answer, oldest first. */
  waitingOn(name: string) { return this.all<Task>("SELECT * FROM tasks WHERE status = 'waiting' AND waiting_on = ? ORDER BY id", name); }
  addAttempt(id: number) {
    return this.get<{ attempts: number }>('UPDATE tasks SET attempts = attempts + 1 WHERE id = ? RETURNING attempts', id)!.attempts;
  }
  markInterrupted(id: number) { this.run('INSERT OR IGNORE INTO interrupted VALUES (?)', id); }
  /** Remembers a refused `done` across hub restarts, so the next one goes through. Cleared by prepare and finish. */
  markUncommittedRefused(id: number) { this.run('INSERT OR IGNORE INTO uncommitted_refused VALUES (?)', id); }
  clearUncommittedRefused(id: number) { this.run('DELETE FROM uncommitted_refused WHERE task_id = ?', id); }
  uncommittedRefused(id: number) { return !!this.get('SELECT 1 FROM uncommitted_refused WHERE task_id = ?', id); }
  /** True once after markInterrupted. */
  takeInterrupted(id: number) { return Number(this.run('DELETE FROM interrupted WHERE task_id = ?', id).changes) > 0; }
  /** `event` is then told to whoever is in charge: stored here, in the same commit, so a crash cannot lose it. */
  finish(id: number, status: 'done' | 'failed', summary: string, commit: string | null, outcome: Outcome = status, event?: { body: string; alsoHuman?: boolean }) {
    this.tx(() => {
      this.run("UPDATE tasks SET status = ?, summary = ?, commit_sha = ?, claimed_by = NULL, claimed_at = NULL WHERE id = ?", status, summary, commit, id);
      this.run('INSERT OR REPLACE INTO task_outcomes VALUES (?, ?, ?)', id, outcome, Date.now());
      this.event('result', this.get<{ owner: string | null }>('SELECT owner FROM tasks WHERE id = ?', id)?.owner ?? null,
        `task ${id} ${status}${outcome !== status ? ` (${outcome})` : ''}${commit ? ` commit ${commit.slice(0, 7)}` : ''}`, id);
      if (event) this.run('INSERT INTO events (body, task_id, also_human) VALUES (?, ?, ?)', event.body, id, event.alsoHuman ? 1 : 0);
      this.run('DELETE FROM uncommitted_refused WHERE task_id = ?', id);
      this.run('DELETE FROM gave_up_refused WHERE task_id = ?', id);
      for (const h of this.all<{ id: number; taken_by: string }>('SELECT id, taken_by FROM help_requests WHERE task_id = ? AND resolved_at IS NULL AND taken_by IS NOT NULL', id))
        this.event('help', h.taken_by, `help request ${h.id} for task ${id} resolved: the task ended`, id);
      this.run('UPDATE help_requests SET resolved_at = ? WHERE task_id = ? AND resolved_at IS NULL AND taken_by IS NOT NULL', Date.now(), id);
    });
  }
  /**
   * Hands each stored event to `send` and forgets it in one commit: so each is told exactly once, whatever happens
   * around it. `send` must not write to the database itself.
   */
  deliverEvents(send: (e: { id: number; body: string; taskId: number | null; alsoHuman: boolean }) => void) {
    for (const e of this.all<{ id: number; body: string; task_id: number | null; also_human: number }>('SELECT * FROM events ORDER BY id')) {
      this.tx(() => {
        send({ id: e.id, body: e.body, taskId: e.task_id, alsoHuman: !!e.also_human });
        this.run('DELETE FROM events WHERE id = ?', e.id);
      });
    }
  }
  /** Work that was collected after `finish` ended a task: a cancelled or given-up task is collected afterwards. */
  setCommit(id: number, commit: string) { this.run('UPDATE tasks SET commit_sha = ? WHERE id = ?', commit, id); }
  /**
   * A pair (#279): the worker's work is collected, but the task is complete only once the review task `reviewId`
   * has given its verdict. It waits for that review, never for a reply, so no timeout resumes it.
   */
  waitForReview(id: number, commit: string | null, reviewId: number) {
    this.run("UPDATE tasks SET status = 'waiting', waiting_on = ?, waiting_for = NULL, waiting_since = ?, commit_sha = ? WHERE id = ?", `review ${reviewId}`, Date.now(), commit, id);
  }
  /** The branch a PR was asked for, before gh is called: a retry looks for that PR first. */
  recordPrAttempt(id: number, branch: string) {
    this.run("INSERT OR REPLACE INTO pr_attempts (task_id, branch, created_at) VALUES (?, ?, unixepoch())", id, branch);
    this.event('merge', null, `task ${id}: pull request attempt on ${branch}`, id);
  }
  /** The pull request opened for the branch: on record, so status can show it and a retry returns it. */
  setPrUrl(id: number, url: string) { this.run('UPDATE pr_attempts SET url = ? WHERE task_id = ?', url, id); }
  prAttempt(id: number) { return this.get<{ branch: string }>('SELECT branch FROM pr_attempts WHERE task_id = ?', id)?.branch ?? null; }
  /** The PR attempt of a task: the branch pushed and, once opened, the pull request's url. */
  /** The newest task outcomes, with when they finished: the last results of a run. */
  lastOutcomes(limit = 3) { return this.all<{ task_id: number; finished_at: number; outcome: string | null }>('SELECT task_id, finished_at, outcome FROM task_outcomes ORDER BY finished_at DESC LIMIT ?', limit); }
  /** Whether an event of `kind` about task `taskId` (with `part` in its summary) was logged at or after `since`, in any run. */
  eventSince(kind: string, taskId: number, since: number, part = '') {
    return !!this.get("SELECT 1 FROM event_log WHERE kind = ? AND task_id = ? AND at >= ? AND summary LIKE ? LIMIT 1", kind, taskId, since, `%${part}%`);
  }
  prOf(id: number) { return this.get<{ branch: string; url: string | null }>('SELECT branch, url FROM pr_attempts WHERE task_id = ?', id) ?? null; }
  /**
   * The tracker says the task's pull request merged (#619): the task is `merged` from this time on, whatever its own
   * status says. The event names the owner, so the ledger counts merged work per member, team and task.
   */
  setTaskMerged(id: number, at: number) {
    this.tx(() => {
      // The task itself is done (a merged PR is finished work); merged_at carries what the board and ledger show.
      this.run("UPDATE tasks SET status = CASE WHEN status = 'failed' THEN 'failed' ELSE 'done' END, merged_at = ?, closed_at = NULL WHERE id = ?", at, id);
      this.event('merged', this.get<{ owner: string | null }>('SELECT owner FROM tasks WHERE id = ?', id)?.owner ?? null, `task ${id} merged`, id);
    });
  }
  /**
   * The tracker says the task's pull request closed without merging (#619): the task is `closed`, never counted as
   * merged. The event names the owner, as `setTaskMerged` does.
   */
  setTaskClosed(id: number) {
    this.tx(() => {
      this.run("UPDATE tasks SET status = CASE WHEN status = 'failed' THEN 'failed' ELSE 'done' END, closed_at = ? WHERE id = ?", Date.now(), id);
      this.event('closed', this.get<{ owner: string | null }>('SELECT owner FROM tasks WHERE id = ?', id)?.owner ?? null, `task ${id} closed unmerged`, id);
    });
  }
  /** Tasks the tracker decided on (#619), newest first: the board's MERGED section. */
  mergedTasks() {
    return this.tasks().filter((t) => t.merged_at !== null || t.closed_at !== null)
      .sort((a, b) => (b.merged_at ?? b.closed_at ?? 0) - (a.merged_at ?? a.closed_at ?? 0));
  }
  /** Turns already spent stay counted; only the outcome is cleared. */
  retry(id: number) {
    return this.tx(() => {
      const retried = Number(this.run("UPDATE tasks SET status = 'ready', owner = NULL, attempts = 0, prepared = 0, profile_text = NULL WHERE id = ? AND status = 'failed'", id).changes) > 0;
      if (retried) {
        this.event('retry', null, `task ${id} requeued`);
        this.run('DELETE FROM task_outcomes WHERE task_id = ?', id);
        this.run('DELETE FROM interrupted WHERE task_id = ?', id); // must not excuse an attempt of the new run
      }
      return retried;
    });
  }

// --- budgets ---
  /** The open run, or a new one with these limits. An open run keeps its budget and its pause across hub restarts. */
  openBudget(limits: RunLimits): Budget {
    return this.tx(() => {
      const open = this.get<Budget>('SELECT * FROM budgets WHERE ended_at IS NULL ORDER BY id DESC LIMIT 1');
      if (open) return open;
      this.run('INSERT INTO budgets (turns_limit, time_limit_ms, cost_limit) VALUES (?, ?, ?)', limits.turns, limits.timeMs, limits.cost);
      return this.get<Budget>('SELECT * FROM budgets ORDER BY id DESC LIMIT 1')!;
    });
  }
  currentBudget() { return this.get<Budget>('SELECT * FROM budgets WHERE ended_at IS NULL ORDER BY id DESC LIMIT 1'); }
  /**
   * Take one turn from the run's budget for `agent`, or pause the run if nothing is left. One transaction, so two
   * workers asking at once never both get the last turn. A pause is saved, and its reason is what was hit.
   * Returns the budget as it now is; throws 'paused' with the reason otherwise.
   */
  reserveTurn(agent: string): Budget {
    // `agent` is for the log of whoever asks; the budget itself has no owner.
    let hit: string | null = null;
    const run = this.tx(() => {
      const open = this.currentBudget();
      if (!open) throw new Error('No run is open.');
      if (open.paused_reason) throw new Error(open.paused_reason);
      hit = open.turns_limit !== null && open.turns_used >= open.turns_limit ? 'turn limit'
        : open.time_limit_ms !== null && open.active_ms >= open.time_limit_ms ? 'time limit'
        : open.cost_limit !== null && open.cost_used >= open.cost_limit ? 'cost limit' : null;
      if (hit) return open;
      this.run('UPDATE budgets SET turns_used = turns_used + 1 WHERE id = ?', open.id);
      return { ...open, turns_used: open.turns_used + 1 };
    });
    // Saved outside the reservation: a throw inside it would roll the pause back with it.
    if (hit) {
      const reason = `Run limit reached: ${hit}. The run is paused.`;
      this.run('UPDATE budgets SET paused_reason = ? WHERE id = ?', reason, run.id);
      throw new Error(reason);
    }
    return run;
  }
  /** What a turn took, counted when it ends. The next reservation sees it against the time limit. */
  /** A reservation that found no turn to do, e.g. a task cancelled in between, goes back. */
  unreserveTurn(runId: number) { this.run('UPDATE budgets SET turns_used = max(turns_used - 1, 0) WHERE id = ?', runId); }
  endTurn(runId: number, activeMs: number) { this.run('UPDATE budgets SET active_ms = active_ms + ? WHERE id = ?', activeMs, runId); }
  // --- metering (#320) ---
  /** One model call, added to its run's spend in the same transaction. */
  /** The proxy key of an agent (#393), made on first use and kept: a VM's environment outlives a hub restart. */
  proxyKey(agent: string): string {
    const has = this.get<{ key: string }>('SELECT key FROM proxy_keys WHERE agent = ?', agent)?.key;
    if (has) return has;
    const key = randomBytes(16).toString('hex');
    this.run('INSERT OR IGNORE INTO proxy_keys VALUES (?, ?)', agent, key);
    return this.get<{ key: string }>('SELECT key FROM proxy_keys WHERE agent = ?', agent)!.key;
  }
  /** The agent a proxy key belongs to, or undefined. */
  agentForProxyKey(key: string) { return this.get<{ agent: string }>('SELECT agent FROM proxy_keys WHERE key = ?', key)?.agent; }

  recordCall(c: Omit<import('./metering.ts').Call, 'id' | 'created_at'>): number {
    return this.tx(() => {
      const id = Number(this.run('INSERT INTO llm_calls (budget_id, agent, task_id, model, tokens_in, tokens_out, latency_ms, cost_usd, priced, raw_path, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        c.budget_id, c.agent, c.task_id, c.model, c.tokens_in, c.tokens_out, c.latency_ms, c.cost_usd, c.priced, c.raw_path, c.status).lastInsertRowid);
      if (c.priced && c.cost_usd !== null) this.run('UPDATE budgets SET cost_used = cost_used + ? WHERE id = ?', c.cost_usd, c.budget_id);
      return id;
    });
  }
  call(id: number) { return this.get<import('./metering.ts').Call>('SELECT * FROM llm_calls WHERE id = ?', id); }
  setCallRawPath(id: number, file: string) { this.run('UPDATE llm_calls SET raw_path = ? WHERE id = ?', file, id); }
  /** The calls of one run (the open one by default), oldest first. */
  /** One line for the board: the open run's spend and its budget state, from the recorded calls. Null when nothing is recorded. */
  spendLine() {
    const rows = this.calls();
    const run = this.currentBudget();
    if (!rows.length && !run?.paused_reason) return null;
    const priced = rows.filter((c) => c.priced && c.cost_usd !== null);
    const usd = priced.reduce((t, c) => t + c.cost_usd!, 0);
    const unpriced = rows.length - priced.length;
    const per = new Map<string, number>();
    for (const c of priced) per.set(c.agent, (per.get(c.agent) ?? 0) + c.cost_usd!);
    const byAgent = [...per].map(([a, v]) => `${a} $${v.toFixed(4)}`).join(', ');
    const limit = run?.cost_limit === null || run?.cost_limit === undefined ? '' : ` of $${run.cost_limit} budget`;
    return `SPEND: ${rows.length} model calls, $${usd.toFixed(4)}${limit}${unpriced ? `, ${unpriced} unpriced (unknown, not free)` : ''}`
      + `${byAgent ? `; ${byAgent}` : ''}${run?.paused_reason ? `. ${run.paused_reason}` : ''}`;
  }
  /** Every metered call made between `since` and `until` (ms; kept to the second, as calls are), oldest first. For the trace export. */
  callsBetween(since: number, until: number) {
    since = Math.floor(since / 1000) * 1000; until = Math.floor(until / 1000) * 1000 + 999;
    return this.all<import('./metering.ts').Call>('SELECT * FROM llm_calls WHERE created_at * 1000 >= ? AND created_at * 1000 <= ? ORDER BY id', since, until);
  }

  /** Cost in USD for an agent's calls in the last hour. Returns 0 if no priced calls exist. */
  agentCostLastHour(agent: string): number {
    const row = this.get<{ cost: number | null }>('SELECT SUM(cost_usd) cost FROM llm_calls WHERE agent = ? AND cost_usd IS NOT NULL AND created_at > unixepoch() - 3600', agent);
    return row?.cost ?? 0;
  }
  calls(budgetId?: number) {
    const id = budgetId ?? this.currentBudget()?.id;
    return id === undefined ? [] : this.all<import('./metering.ts').Call>('SELECT * FROM llm_calls WHERE budget_id = ? ORDER BY id', id);
  }
  resumeBudget() { this.run('UPDATE budgets SET paused_reason = NULL WHERE ended_at IS NULL'); }
  /** The human's override: new limits for the open run. `null' means no limit, as in the config. */
  setBudgetLimits(limits: RunLimits) {
    this.run('UPDATE budgets SET turns_limit = ?, time_limit_ms = ?, cost_limit = ? WHERE ended_at IS NULL', limits.turns, limits.timeMs, limits.cost);
  }
  /** End the open run; the next turn opens a fresh one with the configured limits. */
  endBudget() { this.run('UPDATE budgets SET ended_at = unixepoch() WHERE ended_at IS NULL'); }
  // --- blockers ---
  blocker(taskId: number) { return this.get<{ reason: string; since: number }>('SELECT reason, since FROM task_blockers WHERE task_id = ?', taskId); }
  /** Both in one transaction, so the notice for a blocker is sent exactly as often as it is recorded or cleared. */
  setBlocker(taskId: number, reason: string | null, change: () => void) {
    this.tx(() => {
      if (reason === null) this.run('DELETE FROM task_blockers WHERE task_id = ?', taskId);
      else this.run('INSERT OR REPLACE INTO task_blockers VALUES (?, ?, ?)', taskId, reason, Date.now());
      change();
    });
  }

  // --- runs ---
  openRuns() { return this.all<Run>("SELECT * FROM runs WHERE status NOT IN ('done', 'cancelled') ORDER BY id"); }
  getRun(id: number) { return this.get<Run>('SELECT * FROM runs WHERE id = ?', id); }
  runs() { return this.all<Run>('SELECT * FROM runs ORDER BY id'); }
  /** The run and its first plan version, in one transaction. */
  createRun(goal: string, createdBy: string, steps: StepRow[], topology: Topology = 'mesh'): number {
    return this.tx(() => {
      const id = Number(this.run('INSERT INTO runs (goal, created_by, created_at, topology) VALUES (?, ?, ?, ?)', goal, createdBy, Date.now(), topology).lastInsertRowid);
      this.insertSteps(id, 1, steps);
      return id;
    });
  }
  insertSteps(runId: number, version: number, steps: StepRow[]) {
    const at = Date.now();
    for (const s of steps) {
      this.run(`INSERT INTO run_steps (run_id, n, version, title, spec, kind, role, depends_on, max_fixes, wait_seconds, question, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        runId, s.n, version, s.title, s.spec, s.kind, s.role, JSON.stringify(s.depends_on), s.max_fixes, s.wait_seconds, s.question, at);
    }
  }
  /** With `onlyIfStatus`, changes nothing once the run moved on from that status, as it can from the CLI while the hub ticks. */
  setRun(id: number, fields: Record<string, string | number | null>, onlyIfStatus?: RunStatus) {
    const keys = Object.keys(fields);
    if (!keys.length) return true;
    return Number(this.run(`UPDATE runs SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?${onlyIfStatus ? ' AND status = ?' : ''}`,
      ...keys.map((k) => fields[k]), id, ...(onlyIfStatus ? [onlyIfStatus] : [])).changes) > 0;
  }
  runSteps(runId: number) { return this.all<Step>('SELECT * FROM run_steps WHERE run_id = ? ORDER BY n', runId); }
  step(runId: number, n: number) { return this.get<Step>('SELECT * FROM run_steps WHERE run_id = ? AND n = ?', runId, n); }
  /** Sets some columns of a step. `updated_at` always moves, so a view can tell a step that just changed. */
  setStep(runId: number, n: number, fields: Record<string, string | number | null>) {
    const keys = Object.keys(fields);
    if (keys.some((k) => !STEP_FIELDS.has(k))) throw new Error('Not a step column.');
    this.run(`UPDATE run_steps SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE run_id = ? AND n = ?`,
      ...keys.map((k) => fields[k]), Date.now(), runId, n);
  }
  /** Replaces the plan's pending steps with a new version. Steps that are underway or finished stay as they are. */
  reviseRun(runId: number, version: number, steps: StepRow[]) {
    this.tx(() => {
      this.run("DELETE FROM run_steps WHERE run_id = ? AND status IN ('pending', 'blocked')", runId);
      this.insertSteps(runId, version, steps);
      this.run('UPDATE runs SET version = ? WHERE id = ?', version, runId);
    });
  }
  /** Steps of a run that still have an open task, directly or as a fix. */
  openRunTasks(runId: number) {
    return this.all<{ task_id: number; fix_task_id: number | null }>(
      "SELECT task_id, fix_task_id FROM run_steps WHERE run_id = ? AND task_id IS NOT NULL AND status IN ('queued', 'running', 'waiting', 'fixing')", runId);
  }

  /** What an agent says it can do. `can` are short words; `free` says it is idle and asking for work. */
  announce(agent: string, can: string[], free: boolean, note: string) {
    this.run('INSERT OR REPLACE INTO roster VALUES (?, ?, ?, ?, ?)', agent, JSON.stringify(can), free ? 1 : 0, note, Date.now());
  }
  roster(): { agent: string; can: string[]; free: boolean; note: string; updated_at: number; helped?: number }[] {
    return this.all<{ agent: string; can: string; free: number; note: string; updated_at: number }>('SELECT * FROM roster ORDER BY agent')
      .map((r) => ({ agent: r.agent, can: JSON.parse(r.can) as string[], free: r.free === 1, note: r.note, updated_at: r.updated_at, helped: this.helpedCount(r.agent) }));
  }
  /** How many help requests the agent took. */
  helpedCount(agent: string) { return this.get<{ n: number }>('SELECT count(*) n FROM help_requests WHERE taken_by = ?', agent)!.n; }
  /** Help per agent, for `status` and the run report: requests made, resolved, and the median time to resolve (ms). */
  helpStats(agent: string) {
    const made = this.helpRequests().filter((h) => h.by === agent);
    const resolved = made.filter((h) => h.resolved_at !== null).map((h) => h.resolved_at! - h.at).sort((a, b) => a - b);
    return { requests: made.length, resolved: resolved.length, median_resolve_ms: resolved.length ? resolved[Math.floor(resolved.length / 2)]! : null, helped: this.helpedCount(agent) };
  }
  forgetAnnouncement(agent: string) { this.run('DELETE FROM roster WHERE agent = ?', agent); }
  /** An offer for an open task: one per agent and task, the newest replacing the older. */
  offer(taskId: number, agent: string, capability: string | null, note: string) {
    const t = this.task(taskId);
    if (!t) throw new Error(`No task ${taskId}.`);
    if (t.status === 'done' || t.status === 'failed') throw new Error(`Task ${taskId} is ${t.status}: nothing to offer for.`);
    this.run('INSERT OR REPLACE INTO offers VALUES (?, ?, ?, ?, ?)', taskId, agent, capability, note, Date.now());
  }
  withdrawOffers(agent: string) { this.run('DELETE FROM offers WHERE agent = ?', agent); }
  withdrawOffer(taskId: number, agent: string) { this.run('DELETE FROM offers WHERE task_id = ? AND agent = ?', taskId, agent); }
  offers(): { task_id: number; agent: string; capability: string | null; note: string; at: number }[] {
    return this.all('SELECT o.* FROM offers o JOIN tasks t ON t.id = o.task_id WHERE t.status NOT IN (\'done\', \'failed\') ORDER BY o.at, o.task_id');
  }
  /** Pins an open task to one agent: only it may claim it (#279's assignee), as when an offer wins. */
  assign(id: number, agent: string) { this.run('UPDATE tasks SET assignee = ? WHERE id = ?', agent, id); }
  /** A working agent asks the group for help with a task. Open until someone takes it. */
  requestHelp(taskId: number, by: string, what: string): number {
    const t = this.task(taskId);
    if (!t) throw new Error(`No task ${taskId}.`);
    if (t.status === 'done' || t.status === 'failed') throw new Error(`Task ${taskId} is ${t.status}: no help needed.`);
    return Number(this.run('INSERT INTO help_requests (task_id, by, what, at) VALUES (?, ?, ?, ?)', taskId, by, what, Date.now()).lastInsertRowid);
  }
  helpRequests(): { id: number; task_id: number; by: string; what: string; at: number; taken_by: string | null; taken_at: number | null; resolved_at: number | null; escalated_at: number | null }[] {
    return this.all('SELECT * FROM help_requests ORDER BY id');
  }
  takeHelp(id: number, agent: string) { this.run('UPDATE help_requests SET taken_by = ?, taken_at = ? WHERE id = ? AND taken_by IS NULL', agent, Date.now(), id); }
  /**
   * A request is resolved once the helped work closes (#396): the task ended, or its helper wrote to the requester
   * about it. A helper that only offered resolves nothing, so "resolved" is not inflated. Returns how many closed.
   */
  resolveHelp(taskId: number, by?: string) {
    return Number(this.run('UPDATE help_requests SET resolved_at = ? WHERE task_id = ? AND resolved_at IS NULL AND taken_by IS NOT NULL', Date.now()).changes);
  }
  /** The helper wrote to the requester (#396): the requests of that requester it took are resolved. */
  resolveHelpFrom(helper: string, requester: string) {
    for (const h of this.all<{ id: number; task_id: number }>("SELECT id, task_id FROM help_requests WHERE taken_by = ? AND by = ? AND resolved_at IS NULL AND taken_by IS NOT NULL", helper, requester)) {
      this.run('UPDATE help_requests SET resolved_at = ? WHERE id = ?', Date.now(), h.id);
      this.event('help', helper, `help request ${h.id} for task ${h.task_id} resolved: ${helper} wrote to ${requester}`, h.task_id);
    }
  }
  /** The lead was told that the request is still open. */
  escalateHelp(id: number) { this.run('UPDATE help_requests SET escalated_at = ? WHERE id = ? AND escalated_at IS NULL', Date.now(), id); }
  /** A `finish_task` as failed was refused once for silence (#396); the next one goes through. */
  markGaveUpRefused(id: number) { this.run('INSERT OR IGNORE INTO gave_up_refused VALUES (?)', id); }
  gaveUpRefused(id: number) { return !!this.get('SELECT 1 FROM gave_up_refused WHERE task_id = ?', id); }
  /** Whether anything was said about the task beyond its own work: a help request, a finding, or a note naming it. */
  spokenFor(taskId: number) {
    if (this.helpRequests().some((h) => h.task_id === taskId)) return true;
    if (this.all('SELECT 1 FROM findings WHERE task_id = ? LIMIT 1', taskId).length) return true;
    return this.all<{ body: string; title: string }>('SELECT body, title FROM notes').some((n) => new RegExp(`\\btask ${taskId}\\b`).test(`${n.title} ${n.body}`));
  }
  /** The newest post of the coordination room that names the task, if any. */
  newestPostAbout(taskId: number): { author: string; body: string; at: number } | null {
    const p = this.get<{ author: string; body: string; created_at: number }>(`SELECT author, body, created_at FROM room_messages
      WHERE room_id = (SELECT id FROM rooms WHERE name = ?) AND body LIKE ? ORDER BY id DESC LIMIT 1`, COORDINATION_ROOM, `%task ${taskId}%`);
    return p ? { author: p.author, body: p.body, at: p.created_at * 1000 } : null;
  }

  // --- one-round negotiation (#452) ---
  /** A counter-offer, one per agent and task. `first` is false when this agent already made one: that is dropped. */
  counterOffer(taskId: number, agent: string, harness: string, model: string): { id: number; first: boolean } {
    const first = Number(this.run("INSERT OR IGNORE INTO counter_offers (task_id, agent, harness, model, outcome, at) VALUES (?, ?, ?, ?, 'dropped', ?)", taskId, agent, harness, model, Date.now()).changes) > 0;
    return { id: this.get<{ id: number }>('SELECT rowid AS id FROM counter_offers WHERE task_id = ? AND agent = ?', taskId, agent)!.id, first };
  }
  countersOf(taskId: number) {
    return this.all<{ id: number; task_id: number; agent: string; harness: string; model: string; outcome: string; at: number }>('SELECT rowid AS id, * FROM counter_offers WHERE task_id = ? ORDER BY rowid', taskId);
  }
  setCounterOutcome(id: number, outcome: string) { this.run('UPDATE counter_offers SET outcome = ? WHERE rowid = ?', outcome, id); }

  /** The room the hub coordinates in: made on first use, joined by whoever posts in it. */
  coordinationPost(author: string, body: string, key: string): number | null {
    if (!this.room(COORDINATION_ROOM)) this.createRoom(COORDINATION_ROOM, [], 'hub');
    this.joinRoom(COORDINATION_ROOM, author);
    // The same key again is the same fact, whatever its words are now (a repeat of a counter-offer is `dropped`): not said again.
    if (this.get('SELECT 1 FROM room_receipts WHERE room_id = (SELECT id FROM rooms WHERE name = ?) AND author = ? AND key = ?', COORDINATION_ROOM, author, key)) return null;
    const before = this.roomSize(COORDINATION_ROOM);
    this.post(COORDINATION_ROOM, author, body, null, key);
    const after = this.roomSize(COORDINATION_ROOM);
    return after > before ? this.history(COORDINATION_ROOM, author).at(-1)!.id : null;
  }

  // --- comms (#574): the envelopes of the comms tools, over rooms as channels ---
  /** A direct envelope, once per (sender, msgId). `by` (minutes from now, #616) sets a deadline. Returns whether it was written now. */
  commsSend(m: { msgId: string; from: string; to: string; subject: string; body: string; by?: number }): boolean {
    return Number(this.run('INSERT OR IGNORE INTO comms_envelopes (msg_id, root_id, kind, sender, recipient, channel_id, subject, body, deadline_at, created_at) VALUES (?, ?, \'mail\', ?, ?, NULL, ?, ?, ?, ?)',
      m.msgId, m.msgId, m.from, m.to, m.subject, m.body, deadlineOf(m.by), Date.now()).changes) > 0;
  }
  /** One envelope per member of the channel, `<msgId>:<member>`, each once. `by` sets the same deadline on each (#616). Returns who has one now or from before. */
  commsPost(m: { msgId: string; from: string; channelId: string; subject: string; body: string; by?: number }): { created: boolean; delivered: string[] } {
    return this.tx(() => {
      // The subscribers other than the sender: a post is fanned out to them, and wakes them and nobody else.
      const members = (this.room(m.channelId)?.members ?? []).filter((member) => member !== m.from);
      if (!members.length) throw new Error(`No channel "${m.channelId}" with other members. Open it with room_open first.`);
      const deadline = deadlineOf(m.by);
      let written = 0;
      for (const member of members) {
        written += Number(this.run('INSERT OR IGNORE INTO comms_envelopes (msg_id, root_id, kind, sender, recipient, channel_id, subject, body, deadline_at, created_at) VALUES (?, ?, \'channel\', ?, ?, ?, ?, ?, ?, ?)',
          `${m.msgId}:${member}`, m.msgId, m.from, member, m.channelId, m.subject, m.body, deadline, Date.now()).changes);
      }
      return { created: written > 0, delivered: members };
    });
  }
  commsCheck(bot: string, now = Date.now()): import('./comms.ts').Envelope[] {
    return this.all<Omit<import('./comms.ts').Envelope, 'chars' | 'overdueMin'> & { body: string; deadline: number | null }>(`SELECT msg_id msgId, channel_id channelId, sender, subject, kind, status, created_at createdAt, deadline_at deadline, body
      FROM comms_envelopes WHERE recipient = ? AND status != 'done' ORDER BY created_at, msg_id`, bot)
      .map(({ body, deadline, ...e }) => ({ ...e, channelId: e.channelId, deadline, overdueMin: overdueMin(deadline, now), chars: body.length }));
  }
  /** The atomic claim: unread becomes claimed under the recipient's name; a letter claimed already is returned again. */
  commsRead(msgId: string, bot: string, now = Date.now()): import('./comms.ts').Letter | null {
    return this.tx(() => {
      this.run("UPDATE comms_envelopes SET status = 'claimed', claimed_at = ? WHERE msg_id = ? AND recipient = ? AND status = 'unread'", Date.now(), msgId, bot);
      const row = this.get<Omit<import('./comms.ts').Letter, 'chars' | 'overdueMin'> & { body: string; deadline: number | null }>(`SELECT msg_id msgId, channel_id channelId, sender, subject, kind, status, created_at createdAt, deadline_at deadline, body
        FROM comms_envelopes WHERE msg_id = ? AND recipient = ?`, msgId, bot);
      return row ? { ...row, deadline: row.deadline, overdueMin: overdueMin(row.deadline, now), chars: row.body.length } : null;
    });
  }
  /** Every open comms envelope, headers only, with its deadline: the `hub://mail` resource (#616). */
  commsOpen(limit = 200) {
    return this.all<{ msgId: string; recipient: string; sender: string; subject: string; kind: string; channelId: string | null; status: string; createdAt: number; deadline: number | null }>(
      `SELECT msg_id msgId, recipient, sender, subject, kind, channel_id channelId, status, created_at createdAt, deadline_at deadline
        FROM comms_envelopes WHERE status != 'done' ORDER BY created_at DESC, msg_id LIMIT ?`, limit);
  }

  // --- notes ---
  addNote(author: string, title: string, body: string): number {
    return this.tx(() => {
      if (this.get<{ n: number }>('SELECT count(*) n FROM notes')!.n >= NOTE_LIMITS.count) throw new Error('The notes board is full.');
      if (this.get<{ n: number }>('SELECT count(*) n FROM notes WHERE author = ?', author)!.n >= NOTE_LIMITS.perAuthor) {
        throw new Error(`You already have ${NOTE_LIMITS.perAuthor} notes on the board, the most one agent can keep.`);
      }
      return Number(this.run('INSERT INTO notes (author, title, body) VALUES (?, ?, ?)', author, title, body).lastInsertRowid);
    });
  }
  note(id: number) { return this.get<Note>('SELECT * FROM notes WHERE id = ?', id); }
  /** The newest `limit` titles, oldest first. The default of -1 means all of them. */
  noteTitles(limit = -1) {
    return this.all<Pick<Note, 'id' | 'author' | 'title'>>(
      'SELECT id, author, title FROM (SELECT id, author, title FROM notes ORDER BY id DESC LIMIT ?) ORDER BY id', limit);
  }
  noteCount() { return this.get<{ n: number }>('SELECT count(*) n FROM notes')!.n; }
  /** Human only: the CLI calls this; no agent tool does. */
  deleteNote(id: number) { return Number(this.run('DELETE FROM notes WHERE id = ?', id).changes) > 0; }

  // --- rooms ---
  /** A named room with its first members. The maker is a member too. Names are unique, members are not empty. */
  /** A room's name (ROOM_NAME); a mainframe channel may carry the `ch:` prefix of #579's address grammar. */
  createRoom(name: string, members: string[], by: string, policy?: FanOut): number {
    return this.tx(() => {
      if (this.get('SELECT 1 FROM rooms WHERE name = ?', name)) throw new Error(`Room "${name}" exists.`);
      const id = Number(this.run('INSERT INTO rooms (name, created_by, policy) VALUES (?, ?, ?)', name, by, policy ?? 'all').lastInsertRowid);
      for (const m of new Set([by, ...members])) this.run('INSERT OR IGNORE INTO room_members (room_id, agent, last_read) VALUES (?, ?, (SELECT coalesce(max(id), 0) FROM room_messages))', id, m); // by column: the table grew `last_read`
      return id;
    });
  }
  room(name: string): Room | undefined {
    const r = this.get<Omit<Room, 'members'>>('SELECT * FROM rooms WHERE name = ?', name);
    return r && { ...r, members: this.all<{ agent: string }>('SELECT agent FROM room_members WHERE room_id = ? ORDER BY rowid', r.id).map((m) => m.agent) };
  }
  /** Every channel (room) with its members, oldest first. */
  rooms(): Room[] {
    return this.all<Omit<Room, 'members'>>('SELECT * FROM rooms ORDER BY id')
      .map((r) => ({ ...r, members: this.all<{ agent: string }>('SELECT agent FROM room_members WHERE room_id = ? ORDER BY rowid', r.id).map((m) => m.agent) }));
  }
  /** The rooms an agent is a member of. */
  roomsOf(agent: string) { return this.all<{ name: string }>('SELECT r.name FROM rooms r JOIN room_members m ON m.room_id = r.id WHERE m.agent = ? ORDER BY r.id', agent).map((r) => r.name); }
  /** The rooms an agent is in, each with how many messages it has not read. Kept per agent; the author's own posts count until it reads. */
  roomUnread(agent: string) {
    return this.all<{ name: string; unread: number }>(`SELECT r.name, (SELECT count(*) FROM room_messages x WHERE x.room_id = r.id AND x.id > m.last_read) unread
      FROM rooms r JOIN room_members m ON m.room_id = r.id WHERE m.agent = ? ORDER BY r.id`, agent);
  }
  /** How many messages a room holds. Reads nothing, so it moves no reader's cursor. */
  roomSize(name: string) { return this.get<{ n: number }>('SELECT count(*) n FROM room_messages WHERE room_id = (SELECT id FROM rooms WHERE name = ?)', name)!.n; }
  unread(name: string, agent: string) { return this.roomUnread(agent).find((r) => r.name === name)?.unread ?? 0; }
  lastRead(name: string, agent: string) {
    return this.get<{ last_read: number }>('SELECT last_read FROM room_members WHERE agent = ? AND room_id = (SELECT id FROM rooms WHERE name = ?)', agent, name)?.last_read ?? 0;
  }
  isMember(name: string, agent: string) {
    return !!this.get('SELECT 1 FROM room_members m JOIN rooms r ON r.id = m.room_id WHERE r.name = ? AND m.agent = ?', name, agent);
  }
  /** Membership changes take effect at once: a member who left reads nothing more and can post nothing. */
  /** A late joiner (#581) reads what was posted before as history, not as unread: its cursor starts at the newest message. */
  joinRoom(name: string, agent: string) { this.run('INSERT OR IGNORE INTO room_members (room_id, agent, last_read) SELECT id, ?, (SELECT coalesce(max(id), 0) FROM room_messages WHERE room_id = rooms.id) FROM rooms WHERE name = ?', agent, name); }
  /** Leaving a room one is not in (or that does not exist) is a mistake, not a silent success. */
  leaveRoom(name: string, agent: string) {
    if (!this.isMember(name, agent)) throw new Error(`You are not a member of room "${name}".`);
    this.run('DELETE FROM room_members WHERE agent = ? AND room_id = (SELECT id FROM rooms WHERE name = ?)', agent, name);
  }
  /** Post to a room as one of its members. `thread` names the message in the room this answers. Returns the message id. */
  post(name: string, author: string, body: string, thread: number | null = null, key: string | null = null): number {
    if (!body.trim()) throw new Error('An empty message.');
    if (body.length > ROOM_LIMITS.body) throw new Error(`A message is at most ${ROOM_LIMITS.body} characters.`);
    return this.tx(() => {
      if (!this.isMember(name, author)) throw new Error(`You are not a member of room "${name}".`);
      // The same key sent again is the same post: it was delivered once, whatever came of the first reply.
      const again = key === null ? undefined : this.get<{ message_id: number; body: string; thread: number | null }>(
        `SELECT r.message_id, m.body, m.thread FROM room_receipts r JOIN room_messages m ON m.id = r.message_id
         WHERE r.room_id = (SELECT id FROM rooms WHERE name = ?) AND r.author = ? AND r.key = ?`, name, author, key);
      if (again) {
        // The same key is the same post only if it says the same thing; otherwise the key is misused, and that is said.
        if (again.body !== body || again.thread !== thread) throw new Error(`Key ${JSON.stringify(key)} was already used in room "${name}" for a different message.`);
        return again.message_id;
      }
      if (thread !== null && !this.get('SELECT 1 FROM room_messages WHERE id = ? AND room_id = (SELECT id FROM rooms WHERE name = ?)', thread, name)) throw new Error(`Message ${thread} is not in room "${name}".`);
      const id = Number(this.run('INSERT INTO room_messages (room_id, author, thread, body) VALUES ((SELECT id FROM rooms WHERE name = ?), ?, ?, ?)', name, author, thread, body).lastInsertRowid);
      if (key !== null) this.run('INSERT INTO room_receipts VALUES ((SELECT id FROM rooms WHERE name = ?), ?, ?, ?)', name, author, key, id);
      return id;
    });
  }
  // --- channels (#581): fan-out policies on a room ---
  /** The item state of a room post: who holds a live claim, and how many are needed. */
  channelItem(message: number, now = Date.now()): ChannelItem | null {
    const m = this.get<{ id: number; room_id: number }>('SELECT id, room_id FROM room_messages WHERE id = ?', message);
    if (!m) return null;
    const policy = (this.get<{ policy: string }>('SELECT policy FROM rooms WHERE id = ?', m.room_id)?.policy ?? 'all') as FanOut;
    const rows = this.all<{ agent: string; claimed_at: number; expires_at: number; answered_at: number | null }>('SELECT agent, claimed_at, expires_at, answered_at FROM channel_claims WHERE message_id = ? ORDER BY claimed_at, agent', message);
    const claims = rows.map((c) => ({ agent: c.agent, claimed_at: c.claimed_at, expires_at: c.expires_at, answered: c.answered_at !== null }));
    const live = claims.filter((c) => !c.answered && c.expires_at > now).length; // holding the item now
    const needed = policy === 'one-of' ? 1 : policy.startsWith('quorum:') ? Number(policy.slice(7)) : null;
    const answered = claims.filter((c) => c.answered).length;
    return { message, policy, open: needed === null || (live < needed && answered < needed), claims, needed };
  }
  /**
   * Claim a room post for its policy (#581), exactly once per agent. one-of: one live claim at a time, so the first
   * claimer has it and the others see it taken; quorum: k, up to k live claims, a further one is refused. A claim
   * that expired, or was answered, no longer holds the item: an expired one-of claim puts the post back in the queue.
   * Returns false when the item is not claimable by this agent now, with the reason in `reason`.
   */
  claimRoomPost(name: string, message: number, agent: string, now = Date.now(), ttlMs = ROOM_LIMITS.claimTtl): { claimed: boolean; reason?: string; item: ChannelItem } {
    return this.tx(() => {
      const item = this.channelItem(message, now)!;
      const fail = (reason: string) => ({ claimed: false, reason, item });
      if (!item) return fail(`No message ${message}.`);
      if (!this.isMember(name, agent)) return fail(`You are not a member of room "${name}".`);
      if (item.needed === null) return fail(`Room "${name}" takes every reply: nothing to claim.`);
      const mine = item.claims.find((c) => c.agent === agent);
      if (mine && !mine.answered && mine.expires_at > now) return fail(`You already hold message ${message}.`);
      const answered = item.claims.filter((c) => c.answered).length;
      if (answered >= item.needed) return fail(`Message ${message} is closed: ${answered} of ${item.needed} answered.`);
      const holders = item.claims.filter((c) => !c.answered && c.expires_at > now && c.agent !== agent);
      if (holders.length >= item.needed) return fail(item.needed === 1 ? `Message ${message} is taken by ${holders[0]!.agent}.` : `Message ${message} has its ${item.needed} claims (${holders.map((c) => c.agent).join(', ')}).`);
      if (item.claims.length && holders.length === 0 && !mine) { /* every earlier claim expired: the post is back in the queue */ }
      this.run('INSERT OR REPLACE INTO channel_claims (message_id, room_id, agent, claimed_at, expires_at, answered_at) VALUES (?, (SELECT id FROM rooms WHERE name = ?), ?, ?, ?, NULL)', message, name, agent, now, now + ttlMs);
      return { claimed: true, item: this.channelItem(message, now)! };
    });
  }
  /** The claim's answer: a post in the room's thread on the item, and the claim marked answered. The item closes with it (one-of) or at k answers. */
  answerRoomPost(name: string, message: number, agent: string, body: string, now = Date.now()): { id: number; item: ChannelItem } {
    return this.tx(() => {
      const item = this.channelItem(message, now)!;
      const mine = item?.claims.find((c) => c.agent === agent && !c.answered && c.expires_at > now);
      if (!mine) throw new Error(`You hold no live claim on message ${message} in room "${name}".`);
      const id = this.post(name, agent, body, message);
      this.run('UPDATE channel_claims SET answered_at = ? WHERE message_id = ? AND agent = ?', now, message, agent);
      return { id, item: this.channelItem(message, now)! };
    });
  }

  /**
   * What was posted after message `since`, oldest first, at most one page: read again with the last id to go on.
   * Reading takes nothing away, so the same `since` gives the same messages, and none is delivered twice.
   * What was read is remembered for the reader alone: it is no longer unread for it.
   */
  history(name: string, reader: string, since = 0, limit = ROOM_LIMITS.page): RoomMessage[] {
    if (!this.isMember(name, reader)) throw new Error(`You are not a member of room "${name}".`);
    const page = this.all<RoomMessage>('SELECT * FROM room_messages WHERE room_id = (SELECT id FROM rooms WHERE name = ?) AND id > ? ORDER BY id LIMIT ?', name, since, limit);
    if (page.length) this.run('UPDATE room_members SET last_read = max(last_read, ?) WHERE agent = ? AND room_id = (SELECT id FROM rooms WHERE name = ?)', page.at(-1)!.id, reader, name);
    return page;
  }


  // --- findings ---
  /**
   * Promote a finding. `author` is always the token owner (never from tool input).
   * `body` must already be checked for DM privacy by the caller (server.ts).
   * Returns the new finding's id.
   */
  addFinding(f: {
    author: string; taskId?: number | null; topic: string; body: string;
    evidenceRef?: string | null; supersedes?: number | null; at?: number;
  }, max: number = Number.MAX_SAFE_INTEGER): number {
    return this.tx(() => {
      // Capacity is for current findings: an archived one takes no room in a prompt, so it leaves room.
      if (this.openFindingCount() >= max) throw new Error(`The findings board is full (${max} current findings). Supersede old ones, or wait until the retention policy archives them.`);
      return Number(this.run(
        'INSERT INTO findings (author, task_id, topic, body, evidence_ref, supersedes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        f.author, f.taskId ?? null, f.topic, f.body, f.evidenceRef ?? null, f.supersedes ?? null, f.at === undefined ? Math.floor(Date.now() / 1000) : Math.floor(f.at / 1000)).lastInsertRowid);
    });
  }
  finding(id: number) { return this.get<Finding>('SELECT * FROM findings WHERE id = ?', id); }
  /** Active findings for a task (not archived), newest first, up to `limit`. */
  findingsFor(taskId: number, limit = 20) {
    return this.all<Finding>(
      'SELECT * FROM findings WHERE task_id = ? AND archived_at IS NULL ORDER BY id DESC LIMIT ?', taskId, limit);
  }
  archiveFinding(id: number) {
    return Number(this.run('UPDATE findings SET archived_at = unixepoch() WHERE id = ? AND archived_at IS NULL', id).changes) > 0;
  }
  openFindingCount() { return this.get<{ n: number }>('SELECT count(*) n FROM findings WHERE archived_at IS NULL')!.n; }
  /** Current findings, the ones a prompt may show, oldest first. Archived ones never come from here. */
  openFindings() { return this.all<Finding>('SELECT * FROM findings WHERE archived_at IS NULL ORDER BY id'); }
  /**
   * Findings for searching, archived or not, newest first, at most `limit`: a match on topic, body, evidence or author,
   * and/or the task, and/or the run (a finding on any task of the run's steps).
   */
  searchFindings(q: { text?: string; taskId?: number; runId?: number; limit?: number } = {}) {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (q.text !== undefined) { where.push('(topic LIKE ? OR body LIKE ? OR evidence_ref LIKE ? OR author LIKE ?)'); args.push(...[q.text, q.text, q.text, q.text].map((t) => `%${t}%`)); }
    if (q.taskId !== undefined) { where.push('task_id = ?'); args.push(q.taskId); }
    if (q.runId !== undefined) { where.push('task_id IN (SELECT task_id FROM run_steps WHERE run_id = ? AND task_id IS NOT NULL)'); args.push(q.runId); }
    return this.all<Finding>(`SELECT * FROM findings ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`, ...args, Math.min(q.limit ?? FINDING_LIMITS.search, FINDING_LIMITS.search)); // the cap holds however much is asked for
  }
  /**
   * What a task prompt lists: the current findings of the task, newest first; without any, the newest current findings
   * of other tasks, so a fresh session still sees the board. At most `limit`. Archived ones never come from here.
   */
  promptFindings(taskId: number | null, limit = FINDING_LIMITS.prompt): Finding[] {
    const own = taskId === null ? [] : this.all<Finding>('SELECT * FROM findings WHERE task_id = ? AND archived_at IS NULL ORDER BY id DESC LIMIT ?', taskId, limit);
    const rest = this.all<Finding>('SELECT * FROM findings WHERE archived_at IS NULL AND (? IS NULL OR task_id IS NOT ?) ORDER BY id DESC LIMIT ?',
      taskId, taskId, Math.max(0, limit - own.length));
    return [...own, ...rest];
  }
  /** Archives every current finding made before `before` (seconds). Returns how many. */
  archiveFindingsBefore(before: number) {
    return Number(this.run('UPDATE findings SET archived_at = unixepoch() WHERE archived_at IS NULL AND created_at < ?', before).changes);
  }

  // --- event sources (#316) ---
  monitors(): Monitor[] { return this.all<Monitor>('SELECT id, source, repo, branch, tag_pattern, interval_ms, last_state, last_poll FROM monitors ORDER BY id'); }
  monitor(id: number) { return this.get<Monitor>('SELECT id, source, repo, branch, tag_pattern, interval_ms, last_state, last_poll FROM monitors WHERE id = ?', id); }
  addMonitor(m: { source: string; repo: string; branch?: string | null; tag_pattern?: string | null; interval_ms: number }, by: string): number {
    return Number(this.run('INSERT INTO monitors (source, repo, branch, tag_pattern, interval_ms, added_by) VALUES (?, ?, ?, ?, ?, ?)',
      m.source, m.repo, m.branch ?? null, m.tag_pattern ?? null, m.interval_ms, by).lastInsertRowid);
  }
  removeMonitor(id: number) { this.run('DELETE FROM source_events WHERE monitor = ?', id); return Number(this.run('DELETE FROM monitors WHERE id = ?', id).changes) > 0; }
  setMonitorPolled(id: number, at: number) { this.run('UPDATE monitors SET last_poll = ? WHERE id = ?', at, id); }
  setMonitorState(id: number, state: string) { this.run('UPDATE monitors SET last_state = ? WHERE id = ?', state, id); }
  addSourceEvent(e: Omit<SourceEvent, 'id'>): SourceEvent {
    const id = Number(this.run('INSERT INTO source_events (event, monitor, url, detail) VALUES (?, ?, ?, ?)', e.event, e.monitor, e.url, e.detail).lastInsertRowid);
    this.event('source', null, `${e.event} from monitor ${e.monitor}: ${e.url ?? ''}`);
    return { ...e, id };
  }
  sourceEvents(limit = 50) { return this.all<SourceEvent>('SELECT * FROM source_events ORDER BY id DESC LIMIT ?', limit).reverse(); }
  rules(): Rule[] { return this.all<Rule>('SELECT * FROM rules ORDER BY id'); }
  rule(id: number) { return this.get<Rule>('SELECT * FROM rules WHERE id = ?', id); }
  addRule(r: { event: string; action: string; role?: string | null; title?: string | null; spec?: string | null; agent?: string | null }, by: string): number {
    return Number(this.run('INSERT INTO rules (event, action, role, title, spec, agent, added_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
      r.event, r.action, r.role ?? null, r.title ?? null, r.spec ?? null, r.agent ?? null, by).lastInsertRowid);
  }
  removeRule(id: number) { return Number(this.run('DELETE FROM rules WHERE id = ?', id).changes) > 0; }

  // --- messages ---
  /** Returns the new message's id. `urgent` asks for delivery during the recipient's turn, where its harness allows that.
   * A message from the human to an agent ends a reply loop that was stopped between them.
   * With `msgId` (#512): replaying the same msgId returns the original message id without sending a second message. */
  send(m: { from: string; to: string; body: string; taskId: number | null; replyTo?: number | null; urgent?: boolean; msgId?: string }): number {
    // Idempotency check (#512)
    if (m.msgId) {
      const cached = this.checkIdempotency('send', m.from, m.msgId);
      if (cached !== null) return JSON.parse(cached) as number;
    }
    // Size limit: body over 32 KB is refused (refs #511).
    if (m.body.length > 32768) {
      throw new Error(`Message body exceeds 32 KB limit (${m.body.length} chars). Refusing to send.`);
    }
    // Envelope: store body_summary with first 80 chars (refs #511).
    const body_summary = m.body.slice(0, 80);
    // Who wrote to whom is the timeline's business; what was written is not.
    this.event('delivery', m.from, `to ${m.to}${m.urgent ? ' (urgent)' : ''}${m.taskId ? ` about task ${m.taskId}` : ''}${m.replyTo ? ` (reply ${m.replyTo})` : ''}`, m.taskId);
    if (m.from === 'human') this.run('DELETE FROM reply_stops WHERE a = ? OR b = ?', m.to, m.to);
    const msgId = Number(this.run('INSERT INTO messages (sender, recipient, task_id, body, reply_to, urgent, sent_ms, msg_id, body_summary) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      m.from, m.to, m.taskId, m.body, m.replyTo ?? null, m.urgent ? 1 : 0, m.urgent ? Date.now() : null, m.msgId ?? null, body_summary).lastInsertRowid);
    // Store the result for idempotency (#512)
    if (m.msgId) this.storeIdempotency('send', m.from, m.msgId, msgId);
    return msgId;
  }
  /** An urgent message reached the agent, steered into its turn or read between turns. */
  delivered(id: number) { this.run('UPDATE messages SET delivered_ms = ? WHERE id = ?', Date.now(), id); }
  /** The agent acknowledged it acted on the urgent message. */
  acknowledge(id: number) { this.run('UPDATE messages SET acknowledged_ms = ? WHERE id = ?', Date.now(), id); }
  /** Whether one message is still queued or has reached its reader, and when. Only sender and recipient may ask. */
  messageState(id: number) {
    return this.get<{ id: number; sender: string; recipient: string; urgent: number; sent_ms: number | null; delivered_ms: number | null; read_at: number | null }>(
      'SELECT id, sender, recipient, urgent, sent_ms, delivered_ms, read_at FROM messages WHERE id = ?', id);
  }
  /** Urgent messages of this run and earlier ones, newest last, with how long each took to arrive (`null` while queued). */
  urgent(sinceMs: number) {
    return this.all<UrgentMessage>('SELECT id, sender, recipient, task_id, body, sent_ms, delivered_ms, acknowledged_ms FROM messages WHERE urgent = 1 AND sent_ms >= ? ORDER BY id', sinceMs)
      .map((m) => ({ ...m, state: m.acknowledged_ms !== null ? 'acknowledged' as const : m.delivered_ms === null ? 'queued' as const : 'delivered' as const, latency_ms: m.delivered_ms === null ? null : m.delivered_ms - m.sent_ms! }));
  }
  // --- reply loops ---
  /** The agent a stopped reply loop was with, if any. */
  replyStop(name: string) {
    const row = this.get<{ a: string; b: string }>('SELECT a, b FROM reply_stops WHERE a = ? OR b = ?', name, name);
    return row && { with: row.a === name ? row.b : row.a };
  }
  /**
   * Whether the taskless message `from` is about to send `to` continues a reply loop: a chain of taskless messages, each a
   * reply to the previous one, between just these two. Past `max` the loop is stopped and the refusal is returned; nothing is
   * sent. A reply into a loop that was stopped is refused too, until the human writes to either of them.
   */
  replyLoop(from: string, to: string, replyTo: number | null, max: number): string | null {
    const pair = [from, to].sort();
    const stopped = this.get<{ last_id: number }>('SELECT last_id FROM reply_stops WHERE a = ? AND b = ?', pair[0]!, pair[1]!);
    if (stopped && replyTo !== null && replyTo <= stopped.last_id) {
      return `Message not sent: your reply loop with "${to}" was stopped. Write to "human" if you need something.`;
    }
    let n = 1;
    for (let cur = replyTo === null ? undefined : this.message(replyTo); cur && cur.task_id === null && cur.reply_to !== null; cur = this.message(cur.reply_to)) n++;
    if (n < max) return null;
    this.run('INSERT OR REPLACE INTO reply_stops VALUES (?, ?, ?)', pair[0], pair[1], replyTo ?? this.lastMessageId());
    return `Message not sent: you and "${to}" sent each other ${n} replies in a row without a task. The hub told the human; do not message "${to}" again until the human or a task gives you a reason.`;
  }
  // --- channels and the unified mailbox (AMP-1, #573) ---
  createChannel(channelId: string, topic = '', humanMirrorId: string | null = null) {
    this.run('INSERT OR IGNORE INTO channels (channel_id, topic, human_mirror_id) VALUES (?, ?, ?)', channelId, topic, humanMirrorId);
  }
  channel(channelId: string) { return this.get<{ channel_id: string; topic: string; human_mirror_id: string | null; created_at: number }>('SELECT * FROM channels WHERE channel_id = ?', channelId) ?? null; }
  joinChannel(channelId: string, botId: string) {
    if (!this.channel(channelId)) throw new Error(`No channel "${channelId}".`);
    this.run('INSERT OR IGNORE INTO channel_members (channel_id, bot_id) VALUES (?, ?)', channelId, botId);
  }
  leaveChannel(channelId: string, botId: string) { this.run('DELETE FROM channel_members WHERE channel_id = ? AND bot_id = ?', channelId, botId); }
  channelMembers(channelId: string): string[] {
    return this.all<{ bot_id: string }>('SELECT bot_id FROM channel_members WHERE channel_id = ? ORDER BY joined_at, bot_id', channelId).map((r) => r.bot_id);
  }
  channelsOf(botId: string): string[] {
    return this.all<{ channel_id: string }>('SELECT channel_id FROM channel_members WHERE bot_id = ? ORDER BY channel_id', botId).map((r) => r.channel_id);
  }


  /** An envelope's id: the one an earlier call with this msg_id wrote, or a new one. Never two for one key. */
  sendMail(m: { msgId: string; from: string; to: string; subject?: string; body: string; channelId?: string | null; taskId?: number | null }): { id: number; replayed: boolean } {
    if (!m.msgId.trim()) throw new Error('sendMail: msgId is required.');
    const before = this.get<{ id: number }>('SELECT id FROM messages WHERE msg_id = ?', m.msgId);
    if (before) return { id: before.id, replayed: true };
    const msg_type = m.channelId ? 'channel' : 'direct';
    this.event('delivery', m.from, `to ${m.to}${m.channelId ? ` (channel ${m.channelId})` : ''}: ${m.subject ?? ''}`, m.taskId ?? null);
    const id = Number(this.run(`INSERT INTO messages (sender, recipient, task_id, body, body_summary, msg_id, channel_id, msg_type, subject, mail_status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'unread')`, m.from, m.to, m.taskId ?? null, m.body, m.body.slice(0, 80), m.msgId, m.channelId ?? null, msg_type, m.subject ?? null).lastInsertRowid);
    return { id, replayed: false };
  }
  /**
   * One envelope per current member of the channel, other than the sender, each under `<msgId>:<member>`, so the
   * same post sent twice makes none twice. Returns the envelopes, made or replayed.
   */
  postToChannel(m: { msgId: string; from: string; channelId: string; subject?: string; body: string; taskId?: number | null }): { id: number; to: string; replayed: boolean }[] {
    if (!this.channel(m.channelId)) throw new Error(`No channel "${m.channelId}".`);
    return this.tx(() => this.channelMembers(m.channelId).filter((bot) => bot !== m.from)
      .map((to) => ({ to, ...this.sendMail({ msgId: `${m.msgId}:${to}`, from: m.from, to, subject: m.subject, body: m.body, channelId: m.channelId, taskId: m.taskId }) })));
  }
  /** The envelope headers of a bot's mailbox, newest last: no bodies. `status` limits it; default is what is open. */
  mailbox(botId: string, status: ('unread' | 'claimed' | 'done')[] = ['unread', 'claimed']): MailboxEnvelope[] {
    if (!status.length) return [];
    return this.all<MailboxEnvelope>(`SELECT * FROM mailboxes WHERE recipient = ? AND status IN (${status.map(() => '?').join(', ')}) ORDER BY created_at, id`, botId, ...status);
  }
  /**
   * Claims an envelope for its addressee and returns its body: once, since the claim is one UPDATE on the unread
   * row. `ttlMs` bounds the claim; an expired one is back to unread by `expireMailClaims`. Null when there is no
   * such unread envelope for this bot.
   */
  claimMail(msgId: string, botId: string, ttlMs: number, now = Date.now()): string | null {
    const row = this.tx(() => {
      const got = this.get<{ id: number; body: string }>(`UPDATE messages SET mail_status = 'claimed', claimed_at = ?, read_at = unixepoch()
        WHERE msg_id = ? AND recipient = ? AND read_at IS NULL AND (mail_status = 'unread' OR mail_status IS NULL) RETURNING id, body`, now, msgId, botId);
      if (!got) return null;
      this.run('INSERT OR REPLACE INTO mail_claims (message_id, bot_id, ttl_ms, claimed_at) VALUES (?, ?, ?, ?)', got.id, botId, ttlMs, now);
      return got;
    });
    if (!row) return null;
    return this.get<{ body: string }>('SELECT body FROM messages WHERE id = ?', row.id)!.body;
  }
  /** Claims past their TTL are unread again, to be claimed by the next reader. Returns how many went back. */
  expireMailClaims(now: number): number {
    return this.tx(() => {
      const n = Number(this.run(`UPDATE messages SET mail_status = 'unread', read_at = NULL, claimed_at = NULL
        WHERE mail_status = 'claimed' AND id IN (SELECT message_id FROM mail_claims WHERE claimed_at + ttl_ms <= ?)`, now).changes);
      this.run('DELETE FROM mail_claims WHERE claimed_at + ttl_ms <= ?', now);
      return n;
    });
  }
  /** The addressee is done with the envelope. */
  mailDone(msgId: string, botId: string) {
    this.tx(() => {
      this.run("UPDATE messages SET mail_status = 'done', read_at = coalesce(read_at, unixepoch()) WHERE msg_id = ? AND recipient = ?", msgId, botId);
      this.run('DELETE FROM mail_claims WHERE message_id IN (SELECT id FROM messages WHERE msg_id = ? AND recipient = ?)', msgId, botId);
    });
  }

  message(id: number) { return this.get<Message>('SELECT * FROM messages WHERE id = ?', id); }
  /** Counts a message an agent sends without a task, and tells how many it sent in the last hour. The limit is per sender; the human and hub events never pass here. */
  countSend(name: string) {
    const now = Date.now();
    const recent = (this.sends.get(name) ?? []).filter((t) => t > now - 3_600_000);
    recent.push(now);
    this.sends.set(name, recent);
    return recent.length;
  }
  lastMessageId() { return this.get<{ id: number }>('SELECT coalesce(max(id), 0) id FROM messages')!.id; }
  /** The newest of these messages that the human wrote. */
  lastFromHuman(ids: number[]) {
    return ids.filter((id) => this.get("SELECT 1 FROM messages WHERE id = ? AND sender = 'human'", id)).sort((a, b) => b - a)[0];
  }
  wroteToHuman(from: string, afterId: number) {
    return !!this.get("SELECT 1 FROM messages WHERE sender = ? AND recipient = 'human' AND id > ? LIMIT 1", from, afterId);
  }
  messagesOnTask(taskId: number) {
    return this.get<{ n: number }>("SELECT count(*) n FROM messages WHERE task_id = ? AND sender NOT IN ('human', 'hub')", taskId)!.n;
  }
  /** Read and not claimed: what a next turn delivers. */
  /** Unread messages of `to`, oldest first, claimed or not: for the hub to decide whether one of them must wake the agent. */
  unreadOf(to: string) {
    return this.all<Message>('SELECT * FROM messages WHERE recipient = ? AND read_at IS NULL ORDER BY id', to);
  }
  hasUnread(to: string) {
    return !!this.get(`SELECT 1 FROM messages m WHERE m.recipient = ? AND m.read_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM claims c WHERE c.recipient = m.recipient AND c.message_id = m.id AND c.state != 'released') LIMIT 1`, to);
  }
  /** How many messages of `to` are not read yet. */
  unreadCount(to: string) {
    return this.get<{ n: number }>(`SELECT count(*) n FROM messages m WHERE m.recipient = ? AND m.read_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM claims c WHERE c.recipient = m.recipient AND c.message_id = m.id AND c.state != 'released')`, to)!.n;
  }
  /**
   * Delivers the unread messages of `to`, oldest first. Under a turn they are claimed, not read: the claim names the turn
   * that has them, until `settle` or `markUnread`. Without a turn (the human reading) they are read at once.
   * An urgent message records when it reached the reader. `then` runs in the same transaction, so a reply taken is also acted on, or neither.
   * At most `limit` messages and `bytes` of their bodies are taken, oldest first; a single message larger than `bytes` is still
   * taken, alone, so it never blocks the rest. What does not fit stays unread for the next turn or inbox call (#95).
   */
  /** `before`: only messages that existed when the turn began, for an agent whose mail waits for the end of its turn (#319). */
  takeUnread(to: string, turn: number | null = null, then?: (mail: Message[]) => void, limit = Infinity, bytes = Infinity, before?: number): Delivery[] {
    const now = Date.now();
    return this.tx(() => {
      const mail = this.pageUnread(to, limit, bytes, before).map(({ id, n }) => {
        const message = this.deliverMessage(id);
        if (turn === null) { this.run('UPDATE messages SET read_at = unixepoch() WHERE id = ?', id); return { ...message, delivery_id: '' }; }
        this.run('INSERT OR REPLACE INTO claims VALUES (?, ?, ?, ?, ?, ?)', to, turn, id, message.delivery_id, now, 'claimed');
        return message;
      });
      then?.(mail.map(({ delivery_id: _, ...m }) => m as Message));
      return mail;
    });
  }
  /** The ids of the oldest unread messages of `to` that fit in a page, with each body's size in bytes. At least one, when any is unread. */
  private pageUnread(to: string, limit: number, bytes: number, before?: number) {
    const rows = this.all<{ id: number; n: number }>(`SELECT m.id, length(CAST(m.body AS BLOB)) n FROM messages m WHERE m.recipient = ? AND m.read_at IS NULL
      AND (? IS NULL OR m.id <= ?) AND NOT EXISTS (SELECT 1 FROM claims c WHERE c.recipient = m.recipient AND c.message_id = m.id AND c.state != 'released') ORDER BY m.id`, to, before ?? null, before ?? null);
    const page: { id: number; n: number }[] = [];
    let used = 0;
    for (const r of rows) {
      if (page.length >= limit || (page.length > 0 && used + r.n > bytes)) break;
      page.push(r); used += r.n;
    }
    return page;
  }
  /**
   * Prepares message `id` for delivery, inside the caller's transaction: it keeps the delivery id it was first delivered
   * under, and an urgent one records when it reached the reader.
   */
  private deliverMessage(id: number): Delivery {
    // A message put back keeps the id it was delivered under, so a repeated delivery can be told apart from a new one.
    this.run('UPDATE messages SET delivery_id = coalesce(delivery_id, ?) WHERE id = ?', randomUUID(), id);
    if (this.get('SELECT 1 FROM messages WHERE id = ? AND urgent = 1', id)) this.delivered(id);
    const { delivery_id, ...message } = this.get<Message & { delivery_id: string }>('SELECT * FROM messages WHERE id = ?', id)!;
    return { ...message, delivery_id };
  }

  /** What `to` holds under `turn`, oldest message first. */
  claims(to: string, turn: number) {
    return this.all<Claim>("SELECT * FROM claims WHERE recipient = ? AND turn = ? AND state = 'claimed' ORDER BY message_id", to, turn);
  }
  /** The turn delivered its messages and the agent acted on them: its claims are settled and the messages read for good. The rows stay, as the record of each delivery. Urgent messages are acknowledged. */
  settle(to: string, turn: number) {
    this.tx(() => {
      this.run("UPDATE claims SET state = 'settled' WHERE recipient = ? AND turn = ? AND state = 'claimed'", to, turn);
      this.run('UPDATE messages SET read_at = unixepoch(), acknowledged_ms = CASE WHEN urgent = 1 AND acknowledged_ms IS NULL THEN ? ELSE acknowledged_ms END WHERE id IN (SELECT message_id FROM claims WHERE recipient = ? AND turn = ?)', Date.now(), to, turn);
    });
  }
  /**
   * Called when the hub starts, when no turn is live: every claim still claimed belongs to a turn that is over, whether
   * it ended or the hub died in it, and nothing will settle it now. Each is released, so its message goes back to unread
   * and is delivered again under the same delivery id. Returns how many. A turn that settled its claims (finish_task)
   * has none left to release, so it is not delivered again.
   */
  recoverClaims() { return Number(this.run("UPDATE claims SET state = 'released' WHERE state = 'claimed'").changes); }

  /**
   * A service bot reading one room (task): only that room's unread messages, other rooms stay unread. Claim-aware like a turn:
   * a message a live turn has claimed is left to it. What the bot takes is read at once, so no turn is handed it again;
   * a bot has no turn to hold a claim, so it records none. An urgent message records when it reached the bot.
   */
  takeUnreadForTask(to: string, taskId: number, then?: (mail: Message[]) => void) {
    return this.tx(() => {
      const mail = this.all<{ id: number }>(`SELECT m.id FROM messages m WHERE m.recipient = ? AND m.read_at IS NULL AND m.task_id = ?
        AND NOT EXISTS (SELECT 1 FROM claims c WHERE c.recipient = m.recipient AND c.message_id = m.id AND c.state != 'released') ORDER BY m.id`, to, taskId)
        .map(({ id }) => {
          this.deliverMessage(id);
          this.run('UPDATE messages SET read_at = unixepoch() WHERE id = ?', id);
          return this.get<Message>('SELECT * FROM messages WHERE id = ?', id)!;
        });
      then?.(mail);
      return mail;
    });
  }
  /** A steered message is not mail for the next turn. */
  markRead(id: number) { this.run('UPDATE messages SET read_at = unixepoch() WHERE id = ?', id); }
  /** Put messages back when the turn that should have delivered them failed, under their earlier delivery id. */
  /** Put messages back when the turn that should have delivered them failed, under their earlier delivery id. */
  // Only a claim goes back: a message that was read for good (settled, or steered into a turn) stays read, even if that turn fails late.
  markUnread(ids: number[]) {
    for (const id of ids) {
      const released = Number(this.run("UPDATE claims SET state = 'released' WHERE message_id = ? AND state = 'claimed'", id).changes);
      if (!released) continue;
      this.run('UPDATE messages SET read_at = NULL WHERE id = ?', id);
    }
  }
  recentMessages(limit = 50) {
    return this.all<Message>('SELECT * FROM messages ORDER BY id DESC LIMIT ?', limit).reverse();
  }

  /** Envelope list for mail inbox: sender, subject (msg_id or empty), kind, length, and body summary; full body fetched on demand (refs #511). */
  envelopes(to: string, limit = 20): Envelope[] {
    return this.all<Envelope>(
      `SELECT msg_id, sender, recipient, task_id,
        coalesce(msg_id, '') as subject,
        coalesce(msg_id, '') as kind,
        length(body) as length,
        coalesce(body_summary, substr(body, 1, 80)) as body_summary,
        created_at, urgent
      FROM messages
      WHERE recipient = ? AND read_at IS NULL
      ORDER BY id DESC LIMIT ?`,
      to, limit
    );
  }

  /** Fetch full body of one message by msg_id or id, mark it read (refs #511). */
  mailRead(to: string, msgIdOrId: string | number): Message | null {
    const clause = typeof msgIdOrId === 'number' ? 'id = ?' : 'msg_id = ?';
    const message = this.get<Message>(`SELECT * FROM messages WHERE recipient = ? AND ${clause} AND read_at IS NULL`, to, msgIdOrId);
    if (!message) return null;
    this.run('UPDATE messages SET read_at = unixepoch() WHERE id = ?', message.id);
    return message;
  }

  // --- operations ---
  /** What an earlier call with this id returned, if the same caller made one. */
  operation(caller: string, operationId: string) {
    return this.get<{ action: string; input: string; result: string }>(
      'SELECT action, input, result FROM operations WHERE caller = ? AND operation_id = ?', caller, operationId) ?? null;
  }
  /** Kept for a repeated call. Throws when the id was used for another call. */
  recordOperation(caller: string, operationId: string, action: string, input: string, result: string) {
    this.tx(() => {
      const before = this.operation(caller, operationId);
      if (before) {
        if (before.action === action && before.input === input) return;
        throw new Error(`Operation id "${operationId}" was already used for ${before.action}. Use a new id.`);
      }
      this.run('INSERT INTO operations (caller, operation_id, action, input, result) VALUES (?, ?, ?, ?, ?)', caller, operationId, action, input, result);
    });
  }

  // --- clocks ---
  /** A clock the agent set for itself. `at` is its next due time, ms. */
  addClock(c: { agent: string; kind: 'in' | 'at' | 'every'; at: number; cron?: string; reason: string }): number {
    return Number(this.run('INSERT INTO clocks (agent, kind, at, cron, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      c.agent, c.kind, c.at, c.cron ?? null, c.reason, Date.now()).lastInsertRowid);
  }
  clock(id: number) { return this.get<Clock>('SELECT * FROM clocks WHERE id = ?', id); }
  clocksOf(agent: string) { return this.all<Clock>('SELECT * FROM clocks WHERE agent = ? ORDER BY at, id', agent); }
  clockCount(agent?: string) {
    return this.get<{ n: number }>(`SELECT count(*) n FROM clocks${agent ? ' WHERE agent = ?' : ''}`, ...(agent ? [agent] : []))!.n;
  }
  /** Deletes the clock when it is the agent's own. Returns whether there was one. */
  cancelClock(id: number, agent: string) { return Number(this.run('DELETE FROM clocks WHERE id = ? AND agent = ?', id, agent).changes) > 0; }
  /** Clocks due at or before `now` (ms), earliest first. */
  dueClocks(now: number) { return this.all<Clock>('SELECT * FROM clocks WHERE at <= ? ORDER BY at, id', now); }
  /** A clock fired: a one-off clock is gone; a recurring one waits for its next match (none: it is gone too). */
  clockFired(id: number, next: number | null) {
    if (next === null) this.run('DELETE FROM clocks WHERE id = ?', id);
    else this.run('UPDATE clocks SET at = ? WHERE id = ?', next, id);
  }

  // --- bot cursors ---
  /** Returns the last message ID the bot has processed in this task, or 0 if none. */
  botCursor(botName: string, taskId: number): number {
    const row = this.get<{ last_message_id: number }>(
      'SELECT last_message_id FROM bot_cursors WHERE bot_name = ? AND task_id = ?', botName, taskId);
    return row?.last_message_id ?? 0;
  }
  /** Updates the bot's cursor to the given message ID. */
  updateBotCursor(botName: string, taskId: number, messageId: number): void {
    this.run(
      'INSERT INTO bot_cursors (bot_name, task_id, last_message_id, updated_at) VALUES (?, ?, ?, unixepoch()) ' +
      'ON CONFLICT(bot_name, task_id) DO UPDATE SET last_message_id = ?, updated_at = unixepoch()',
      botName, taskId, messageId, messageId);
  }

  // Cooperative governance (#407)

  setTeamCharter(team: string, charter: string): void {
    this.run(
      'INSERT INTO team_charter (team, charter, updated_at) VALUES (?, ?, unixepoch()) ' +
      'ON CONFLICT(team) DO UPDATE SET charter = ?, updated_at = unixepoch()',
      team, charter, charter);
  }

  getTeamCharter(team: string): string | null {
    const row = this.get<{ charter: string }>('SELECT charter FROM team_charter WHERE team = ?', team);
    return row?.charter ?? null;
  }

  addTeamMember(team: string, member: string, role: 'lead' | 'member' = 'member'): void {
    this.run(
      'INSERT INTO team_roster_407 (team, member, role, joined_at) VALUES (?, ?, ?, unixepoch()) ' +
      'ON CONFLICT(team, member) DO UPDATE SET role = ?',
      team, member, role, role);
  }

  removeTeamMember(team: string, member: string): void {
    this.run('DELETE FROM team_roster_407 WHERE team = ? AND member = ?', team, member);
  }

  getTeamMembers(team: string): { member: string; role: string }[] {
    return this.all<{ member: string; role: string }>('SELECT member, role FROM team_roster_407 WHERE team = ?', team).map((r) => ({ ...r }));
  }
  /**
   * The teams an agent is a member of, oldest membership first (#407): from the governance roster and from the
   * `teams` of #403 by name, so a member joined with `team join` is governed too.
   */
  teamsOf(member: string): string[] {
    const roster = this.all<{ team: string; at: number }>('SELECT team, joined_at at FROM team_roster_407 WHERE member = ?', member);
    const teams = this.all<{ team: string; at: number }>('SELECT t.name team, m.joined_at at FROM team_members m JOIN teams t ON t.id = m.team_id WHERE m.agent = ? AND t.dissolved_at IS NULL', member);
    return [...roster, ...teams].filter((r) => r.team).sort((a, b) => a.at - b.at).map((r) => r.team);
  }

  /**
   * The newest veto that still stands for a team: one naming that team, or one naming no team (every team). An agent
   * in no team (`team` undefined) is stopped by an all-teams veto only: a veto on one team never stops it (#440).
   */
  latestVeto(team?: string): Veto | null {
    return team
      ? this.get<Veto>('SELECT * FROM vetoes WHERE lifted_at IS NULL AND (team = ? OR team IS NULL) ORDER BY id DESC LIMIT 1', team) ?? null
      : this.get<Veto>('SELECT * FROM vetoes WHERE lifted_at IS NULL AND team IS NULL ORDER BY id DESC LIMIT 1') ?? null;
  }
  /** The veto is lifted (#440): it stops nothing any more, and the event says who lifted it. */
  liftVeto(id: number, by: string): boolean {
    const v = this.get<Veto>('SELECT * FROM vetoes WHERE id = ?', id);
    if (!v || v.lifted_at !== null) return false;
    this.run('UPDATE vetoes SET lifted_at = ?, lifted_by = ? WHERE id = ?', Math.floor(Date.now() / 1000), by, id);
    this.event('decision', by, `veto lifted: ${v.team ? `team ${v.team}` : 'all teams'}${v.reason ? `, was: ${v.reason}` : ''}`);
    return true;
  }

  proposeDecision(team: string, proposal: string, createdBy: string, deadline?: number): number {
    const result = this.run(
      'INSERT INTO decisions (team, proposal, deadline, created_by, status) VALUES (?, ?, ?, ?, \'proposed\')',
      team, proposal, deadline ?? null, createdBy);
    return Number(result.lastInsertRowid);
  }

  /**
   * One vote by one member. The tally is kept in the columns, as a list of who voted each way, and the status stays
   * 'proposed': a vote does not decide the decision, the tally is read against the quorum when it is needed. A member
   * may vote once per proposal, and only while it is proposed.
   */
  voteDecision(id: number, voter: string, accept: boolean): void {
    const d = this.getDecision(id);
    if (!d) throw new Error(`No decision ${id}`);
    if (d.status !== 'proposed') throw new Error(`Decision ${id} is ${d.status}, not open for votes`);
    const yes = d.accepted_by ? (JSON.parse(d.accepted_by) as string[]) : [];
    const no = d.rejected_by ? (JSON.parse(d.rejected_by) as string[]) : [];
    if (yes.includes(voter) || no.includes(voter)) throw new Error(`${voter} already voted on decision ${id}`);
    const field = accept ? 'accepted_by' : 'rejected_by';
    const tally = [...(accept ? yes : no), voter];
    this.run(`UPDATE decisions SET ${field} = ? WHERE id = ?`, JSON.stringify(tally), id);
  }

  getDecision(id: number): Decision | null {
    return this.get<Decision>('SELECT * FROM decisions WHERE id = ?', id) ?? null;
  }
  /** Every decision, oldest first; one team's decisions with `team`. */
  decisionsFor(team?: string): { id: number; team: string; proposal: string; created_by: string; status: string; deadline: number | null; accepted_by: string | null; rejected_by: string | null }[] {
    return team
      ? this.all('SELECT * FROM decisions WHERE team = ? ORDER BY id', team)
      : this.all('SELECT * FROM decisions ORDER BY id');
  }
  /** The open proposal of a team, or null. */
  openDecision(team: string) {
    return this.get<{ id: number; team: string; proposal: string; created_by: string; status: string }>("SELECT * FROM decisions WHERE team = ? AND status = 'proposed' ORDER BY id", team) ?? null;
  }

  /**
   * Resolve a proposed decision (#440). The lead's vote, or the human's, decides alone. Otherwise two thirds of the
   * members (rounded up) accept it; it is rejected once that is out of reach, or when its deadline (ms) has passed.
   * The outcome is an event and a note.
   */
  resolveDecision(id: number): { status: string; accepted: number; rejected: number; members: string[] } {
    const d = this.getDecision(id);
    if (!d) throw new Error(`No decision ${id}`);
    const yes = d.accepted_by ? (JSON.parse(d.accepted_by) as string[]) : [];
    const no = d.rejected_by ? (JSON.parse(d.rejected_by) as string[]) : [];
    const roster = this.getTeamMembers(d.team);
    const team = this.teamByName(d.team);
    const lead = team?.lead ?? roster.find((m) => m.role === 'lead')?.member ?? null;
    const members = [...new Set([...roster.map((m) => m.member), ...this.teamMembersByName(d.team).map((m) => m.agent), ...(lead ? [lead] : [])])];
    const inFavour = yes.filter((v) => members.includes(v)).length;
    const against = no.filter((v) => members.includes(v)).length;
    const result = (status: string) => ({ status, accepted: yes.length, rejected: no.length, members });
    if (d.status !== 'proposed') return result(d.status);
    const decider = [lead, 'human'].find((v) => v !== null && (yes.includes(v) || no.includes(v)));
    const need = Math.ceil((members.length * 2) / 3);
    let status: 'accepted' | 'rejected';
    let why: string;
    if (decider) [status, why] = [yes.includes(decider) ? 'accepted' : 'rejected', `decided by ${decider}`];
    else if (members.length && inFavour >= need) [status, why] = ['accepted', 'two thirds in favour'];
    else if (members.length && against > members.length - need) [status, why] = ['rejected', 'two thirds out of reach'];
    else if (d.deadline !== null && Date.now() >= d.deadline) [status, why] = ['rejected', 'expired'];
    else return result('proposed');
    const outcome = `${status}, ${why} (${yes.length} yes, ${no.length} no)`;
    this.run('UPDATE decisions SET status = ?, outcome = ?, applied_at = ? WHERE id = ?', status, outcome, Date.now(), id);
    this.event('decision', 'hub', `decision ${id} of team ${d.team}: ${outcome}`);
    try { this.addNote('hub', `Decision ${id} (${d.team}): ${status}`, `${d.proposal}\n\n${outcome}`); }
    catch (e) { console.log(`[hub] decision ${id}: no note, ${(e as Error).message}`); }
    return result(status);
  }

  setTeamBudget(team: string, turnsLimit?: number, costLimit?: number): void {
    this.run(
      'INSERT INTO team_budgets (team, turns_limit, cost_limit) VALUES (?, ?, ?) ' +
      'ON CONFLICT(team) DO UPDATE SET turns_limit = COALESCE(?, turns_limit), cost_limit = COALESCE(?, cost_limit)',
      team, turnsLimit ?? null, costLimit ?? null, turnsLimit ?? null, costLimit ?? null);
  }

  getTeamBudget(team: string): { turns_limit: number | null; cost_limit: number | null } | null {
    const row = this.get<{ turns_limit: number | null; cost_limit: number | null }>('SELECT turns_limit, cost_limit FROM team_budgets WHERE team = ?', team);
    return row ? { ...row } : null;
  }

  setMemberBudget(member: string, turnsLimit?: number, costLimit?: number): void {
    this.run(
      'INSERT INTO member_budgets (member, turns_limit, cost_limit) VALUES (?, ?, ?) ' +
      'ON CONFLICT(member) DO UPDATE SET turns_limit = COALESCE(?, turns_limit), cost_limit = COALESCE(?, cost_limit)',
      member, turnsLimit ?? null, costLimit ?? null, turnsLimit ?? null, costLimit ?? null);
  }

  getMemberBudget(member: string): { turns_limit: number | null; cost_limit: number | null } | null {
    const row = this.get<{ turns_limit: number | null; cost_limit: number | null }>('SELECT turns_limit, cost_limit FROM member_budgets WHERE member = ?', member);
    return row ? { ...row } : null;
  }

  /** An owner veto: stops a team (all tasks of its members, no new claims), or cancels tasks. Said to the log too. */
  addVeto(by: string, team?: string, reason?: string): number {
    const id = Number(this.run('INSERT INTO vetoes (by, team, reason) VALUES (?, ?, ?)', by, team ?? null, reason ?? null).lastInsertRowid);
    this.event('decision', by, `veto: ${team ? `team ${team}` : 'all teams'}${reason ? `, reason: ${reason}` : ''}`);
    return id;
  }

  getVetoes(team?: string): Veto[] {
    if (team) {
      return this.all('SELECT * FROM vetoes WHERE (team = ? OR team IS NULL) ORDER BY id', team);
    }
    return this.all('SELECT * FROM vetoes ORDER BY id');
  }

  // --- teams ---
  createTeam(name: string, aim: string, charter: string | null, lead: string | null, createdBy: string | null = null): number {
    if (!TEAM_NAME.test(name)) throw new Error(`bad team name ${name}: expected [a-z][a-z0-9-]{0,30}`);
    // created_at is written here, not left to the column default: on a database migrated in the constructor that default is 0.
    const id = Number(this.run('INSERT INTO teams (name, aim, charter, lead, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)', name, aim, charter, lead, createdBy, now()).lastInsertRowid);
    this.event('team.created', createdBy, `team ${name}: ${aim}`, null);
    // The lead and the creator are members; when they are the same agent, one row, the lead's (#475: the pair is the primary key).
    if (lead) this.run('INSERT OR IGNORE INTO team_members (team_id, agent, role, joined_at) VALUES (?, ?, ?, ?)', id, lead, 'lead', now());
    if (createdBy) this.run('INSERT OR IGNORE INTO team_members (team_id, agent, role, joined_at) VALUES (?, ?, ?, ?)', id, createdBy, 'member', now());
    return id;
  }
  team(id: number) { return this.get<{ id: number; name: string; aim: string; charter: string | null; lead: string | null; state: string; created_by: string | null; formed_at: number; created_at: number; dissolved_at: number | null }>('SELECT * FROM teams WHERE id = ?', id); }
  teamByName(name: string) { return this.get<{ id: number; name: string; aim: string; charter: string | null; lead: string | null; state: string; created_by: string | null; formed_at: number; created_at: number; dissolved_at: number | null }>('SELECT * FROM teams WHERE name = ?', name); }
  /** Every team, dissolved ones last. */
  teams(): Array<{ id: number; name: string; aim: string; lead: string | null; state: string }> {
    return this.all<{ id: number; name: string; aim: string; lead: string | null; state: string }>('SELECT id, name, aim, lead, state FROM teams ORDER BY (state = \'dissolved\'), id');
  }
  joinTeam(teamId: number, agent: string, role: string): void {
    const t = this.team(teamId);
    if (!t) throw new Error(`no team ${teamId}`);
    if (t.state === 'dissolved') throw new Error(`team ${t.name} is dissolved`);
    this.run('INSERT OR IGNORE INTO team_members (team_id, agent, role, joined_at) VALUES (?, ?, ?, ?)', teamId, agent, role, now());
    this.event('member.joined', agent, `${agent} joined ${t.name} as ${role}`, null);
  }
  /** Remove a member; when the last one leaves, the team dissolves. */
  leaveTeam(teamId: number, agent: string): void {
    const t = this.team(teamId);
    if (!t) return;
    this.run('DELETE FROM team_members WHERE team_id = ? AND agent = ?', teamId, agent);
    this.event('member.left', agent, `${agent} left ${t.name}`, null);
    if (this.teamMembers(teamId).length === 0) this.setTeamState(teamId, 'dissolved');
  }
  /** Move a team through forming | active | done | dissolved; dissolving stamps dissolved_at. */
  setTeamState(teamId: number, state: 'forming' | 'active' | 'done' | 'dissolved'): void {
    const t = this.team(teamId);
    if (!t) return;
    this.run('UPDATE teams SET state = ?, dissolved_at = ? WHERE id = ?', state, state === 'dissolved' ? now() : t.dissolved_at, teamId);
    this.event('team.state', null, `team ${t.name} is now ${state}`, null);
  }
  /** Appoint a lead, adding them to the team as a member with role lead. */
  setTeamLead(teamId: number, lead: string | null): void {
    const t = this.team(teamId);
    if (!t) return;
    this.run('UPDATE teams SET lead = ? WHERE id = ?', lead, teamId);
    if (lead) this.run('INSERT OR IGNORE INTO team_members (team_id, agent, role, joined_at) VALUES (?, ?, ?, ?)', teamId, lead, 'lead', now());
    this.event('team.lead', null, `team ${t.name} lead is ${lead ?? 'none'}`, null);
  }
  teamMembers(teamId: number): Array<{ agent: string; role: string; joined_at: number }> {
    return this.all<{ agent: string; role: string; joined_at: number }>('SELECT agent, role, joined_at FROM team_members WHERE team_id = ? ORDER BY joined_at', teamId);
  }
  /** Members of a team by its name (not id): the roster for a team that is looked up by name. */
  teamMembersByName(name: string): Array<{ agent: string; role: string; joined_at: number }> {
    const t = this.teamByName(name);
    if (!t) return [];
    return this.teamMembers(t.id);
  }
  createTeamCall(teamId: number, caller: string, aim: string, rolesNeeded: string[]): number {
    return Number(this.run('INSERT INTO team_calls (team_id, caller, aim, roles_needed) VALUES (?, ?, ?, ?)',
      teamId, caller, aim, JSON.stringify(rolesNeeded)).lastInsertRowid);
  }
  teamCall(id: number) {
    return this.get<{ id: number; team_id: number; caller: string; aim: string; roles_needed: string; status: string; created_at: number; closed_at: number | null }>('SELECT * FROM team_calls WHERE id = ?', id);
  }
  closeTeamCall(id: number, status: 'filled' | 'withdrawn' | 'expired'): void {
    this.run('UPDATE team_calls SET status = ?, closed_at = ? WHERE id = ?', status, now(), id);
  }
  /** Open calls older than the given age, in whole seconds, that no member has answered. */
  staleTeamCalls(olderThanSec: number): Array<{ id: number; team_id: number; caller: string; aim: string }> {
    return this.all<{ id: number; team_id: number; caller: string; aim: string }>(
      `SELECT c.id, c.team_id, c.caller, c.aim FROM team_calls c
       WHERE c.status = 'open' AND c.created_at <= ?
         AND NOT EXISTS (SELECT 1 FROM team_members m WHERE m.team_id = c.team_id)`,
      now() - olderThanSec);
  }
  openTeamCalls(): Array<{ id: number; team_id: number; caller: string; aim: string; roles_needed: string; created_at: number }> {
    return this.all<{ id: number; team_id: number; caller: string; aim: string; roles_needed: string; created_at: number }>('SELECT * FROM team_calls WHERE status = ? ORDER BY created_at', 'open');
  }
  dissolveTeam(id: number): void {
    const t = this.team(id);
    if (!t) return;
    this.run('UPDATE teams SET state = ?, dissolved_at = ? WHERE id = ?', 'dissolved', now(), id);
    this.event('team.state', null, `team ${t.name} is now dissolved`, null);
  }
}
