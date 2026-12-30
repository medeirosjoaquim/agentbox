import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';

export type Task = {
  id: number; title: string; spec: string; role: string; assignee: string | null;
  status: 'ready' | 'running' | 'waiting' | 'done' | 'failed';
  owner: string | null; waiting_on: string | null; waiting_for: number | null; waiting_since: number | null; attempts: number; prepared: 0 | 1; created_by: string;
  summary: string | null; commit_sha: string | null;
};
export type Outcome = 'done' | 'failed' | 'cancelled' | 'gave_up';
export type TaskMetrics = {
  task_id: number; harness: string | null; agents: string | null; turns: number; active_ms: number | null;
  wall_ms: number | null; outcome: Outcome | null;
};
export type Message = {
  id: number; sender: string; recipient: string; task_id: number | null;
  body: string; reply_to: number | null; created_at: number; read_at: number | null;
};

/** What an agent is doing, as `Scheduler.progress()` and the CLI report it. */
export type WorkerState = { name: string; role: string; state: string };
export type Note = { id: number; author: string; title: string; body: string; created_at: number };
/**
 * count and perAuthor bound the board. promptTitles bounds how many titles go into each task prompt,
 * so an agent cannot grow every prompt by adding notes.
 */
export const NOTE_LIMITS = { title: 100, body: 4000, count: 100, perAuthor: 20, promptTitles: 20 };

export class Store {
  private db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  }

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
    this.db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); this.db.exec('COMMIT'); return r; }
    catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  // --- agents ---
  registerAgent(name: string) { this.run('INSERT OR IGNORE INTO agents (name) VALUES (?)', name); }
  sessionOf(name: string) {
    return this.get<{ session_id: string | null }>('SELECT session_id FROM agents WHERE name = ?', name)?.session_id ?? null;
  }
  setSession(name: string, id: string) { this.run('UPDATE agents SET session_id = ? WHERE name = ?', id, name); }

  spawned() { return this.all<{ name: string; harness: string; role: string }>('SELECT * FROM spawned ORDER BY rowid'); }
  /** Picks <role>-<n>. Names are never reused, so a new agent cannot inherit old mail or sessions. */
  addSpawned(harness: string, role: string, taken: string[]): string {
    return this.tx(() => {
      let n = 1;
      while (taken.includes(`${role}-${n}`) || this.get('SELECT 1 FROM agents WHERE name = ?', `${role}-${n}`)) n++;
      const name = `${role}-${n}`;
      this.registerAgent(name);
      this.run('INSERT INTO spawned VALUES (?, ?, ?)', name, harness, role);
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

  // --- durable requests ---
  pendingRequest(name: string) {
    return this.get<{ id: string; task_id: number | null; prompt: string }>('SELECT id, task_id, prompt FROM requests WHERE agent = ?', name) ?? null;
  }
  /** Recorded before the request is sent; a crash in between is covered because the ID goes with the next attempt. */
  beginRequest(name: string, id: string, taskId: number | null, prompt: string) {
    this.run('INSERT OR REPLACE INTO requests VALUES (?, ?, ?, ?)', name, id, taskId, prompt);
  }
  /** Answered, or no longer waited for: cancelled or given up. */
  endRequest(name: string) { this.run('DELETE FROM requests WHERE agent = ?', name); }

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

  recordTurn(name: string) { this.run('INSERT INTO turns (agent) VALUES (?)', name); }
  turnsLastHour(name: string) {
    return this.get<{ n: number }>('SELECT count(*) n FROM turns WHERE agent = ? AND started_at > unixepoch() - 3600', name)!.n;
  }

  /** When an agent at its limit may run again, in seconds: once the `max`th newest turn is an hour old. */
  turnFreeAt(name: string, max: number) {
    return this.get<{ t: number }>(`SELECT started_at + 3600 t FROM turns WHERE agent = ? AND started_at > unixepoch() - 3600
      ORDER BY started_at DESC LIMIT 1 OFFSET ?`, name, max - 1)?.t;
  }

  // --- secrets ---
  /** Names only. This records what this hub stored, not what msb's store holds now. */
  recordSecret(name: string) { this.run('INSERT OR IGNORE INTO stored_secrets (name) VALUES (?)', name); }
  forgetSecret(name: string) { this.run('DELETE FROM stored_secrets WHERE name = ?', name); }
  storedSecrets() { return new Set(this.all<{ name: string }>('SELECT name FROM stored_secrets').map((r) => r.name)); }

  // --- metrics ---
  /** The caller decides the harness label: the kind for agents in the config, the harness name for spawned ones. */
  startTaskTurn(taskId: number, agent: string, harness: string): number {
    const now = Date.now();
    return Number(this.run(`INSERT INTO task_turns (task_id, agent, harness, started_at, ended_at)
      VALUES (?, ?, ?, ?, ?)`, taskId, agent, harness, now, now).lastInsertRowid);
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

  // --- tasks ---
  createTask(t: { title: string; spec: string; role: string; assignee?: string; createdBy: string; dependsOn?: number[] }): number {
    return this.tx(() => {
      const id = Number(this.run('INSERT INTO tasks (title, spec, role, assignee, created_by) VALUES (?, ?, ?, ?, ?)',
        t.title, t.spec, t.role, t.assignee ?? null, t.createdBy).lastInsertRowid);
      for (const d of new Set(t.dependsOn ?? [])) {
        if (d === id || !this.task(d)) throw new Error(`Unknown dependency: task ${d}`);
        this.run('INSERT INTO task_deps VALUES (?, ?)', id, d);
      }
      return id;
    });
  }
  task(id: number) { return this.get<Task>('SELECT * FROM tasks WHERE id = ?', id); }
  tasks() { return this.all<Task>('SELECT * FROM tasks ORDER BY id'); }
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
    return this.get<Task>("SELECT * FROM tasks WHERE owner = ? AND status IN ('running', 'waiting')", agent);
  }
  /** Atomically give the oldest unblocked task for this role to the agent. */
  claim(agent: string, role: string) {
    return this.get<Task>(`
      UPDATE tasks SET status = 'running', owner = ? WHERE id = (
        SELECT t.id FROM tasks t WHERE t.status = 'ready' AND t.role = ? AND coalesce(t.assignee, ?) = ? AND NOT EXISTS (
          SELECT 1 FROM task_deps d JOIN tasks p ON p.id = d.depends_on
          WHERE d.task_id = t.id AND p.status <> 'done')
        ORDER BY t.id LIMIT 1)
      RETURNING *`, agent, role, agent, agent);
  }
  markPrepared(id: number) { this.run('UPDATE tasks SET prepared = 1 WHERE id = ?', id); }
  /** Ask `on` for the task's owner and wait for the answer. The question and the wait are saved together. Returns the message id. */
  ask(taskId: number, on: string, body: string): number {
    return this.tx(() => {
      const task = this.task(taskId)!;
      const id = this.send({ from: task.owner!, to: on, body, taskId: taskId });
      this.run("UPDATE tasks SET status = 'waiting', waiting_on = ?, waiting_for = ?, waiting_since = ? WHERE id = ?", on, id, Date.now(), taskId);
      return id;
    });
  }
  resume(agent: string) {
    this.run("UPDATE tasks SET status = 'running', waiting_on = NULL, waiting_for = NULL, waiting_since = NULL WHERE owner = ? AND status = 'waiting'", agent);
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
  finish(id: number, status: 'done' | 'failed', summary: string, commit: string | null, outcome: Outcome = status) {
    this.tx(() => {
      this.run('UPDATE tasks SET status = ?, summary = ?, commit_sha = ? WHERE id = ?', status, summary, commit, id);
      this.run('INSERT OR REPLACE INTO task_outcomes VALUES (?, ?, ?)', id, outcome, Date.now());
      this.run('DELETE FROM uncommitted_refused WHERE task_id = ?', id);
    });
  }
  /** Work that was collected after `finish` ended a task: a cancelled or given-up task is collected afterwards. */
  setCommit(id: number, commit: string) { this.run('UPDATE tasks SET commit_sha = ? WHERE id = ?', commit, id); }
  /** The branch a PR was asked for, before gh is called: a retry looks for that PR first. */
  recordPrAttempt(id: number, branch: string) { this.run('INSERT OR REPLACE INTO pr_attempts VALUES (?, ?, unixepoch())', id, branch); }
  prAttempt(id: number) { return this.get<{ branch: string }>('SELECT branch FROM pr_attempts WHERE task_id = ?', id)?.branch ?? null; }
  /** Turns already spent stay counted; only the outcome is cleared. */
  retry(id: number) {
    return this.tx(() => {
      const retried = Number(this.run("UPDATE tasks SET status = 'ready', owner = NULL, attempts = 0, prepared = 0 WHERE id = ? AND status = 'failed'", id).changes) > 0;
      if (retried) {
        this.run('DELETE FROM task_outcomes WHERE task_id = ?', id);
        this.run('DELETE FROM interrupted WHERE task_id = ?', id); // must not excuse an attempt of the new run
      }
      return retried;
    });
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

  // --- messages ---
  /** Returns the new message's id. */
  send(m: { from: string; to: string; body: string; taskId: number | null; replyTo?: number | null }): number {
    return Number(this.run('INSERT INTO messages (sender, recipient, task_id, body, reply_to) VALUES (?, ?, ?, ?, ?)', m.from, m.to, m.taskId, m.body, m.replyTo ?? null).lastInsertRowid);
  }
  message(id: number) { return this.get<Message>('SELECT * FROM messages WHERE id = ?', id); }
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
  hasUnread(to: string) {
    return !!this.get('SELECT 1 FROM messages WHERE recipient = ? AND read_at IS NULL LIMIT 1', to);
  }
  /** `then` runs in the same transaction, so a reply taken is also acted on, or neither. */
  takeUnread(to: string, then?: (mail: Message[]) => void) {
    return this.tx(() => {
      const mail = this.all<Message>('UPDATE messages SET read_at = unixepoch() WHERE recipient = ? AND read_at IS NULL RETURNING *', to)
        .sort((a, b) => a.id - b.id);
      then?.(mail);
      return mail;
    });
  }
  /** Put messages back when the turn that should have delivered them failed. */
  markUnread(ids: number[]) { for (const id of ids) this.run('UPDATE messages SET read_at = NULL WHERE id = ?', id); }
  recentMessages(limit = 50) {
    return this.all<Message>('SELECT * FROM messages ORDER BY id DESC LIMIT ?', limit).reverse();
  }
}
