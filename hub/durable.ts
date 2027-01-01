import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { AgentChannel } from './acp.ts';

type Json = Record<string, any>;
type Pending = { resolve: (v: any) => void; reject: (e: Error) => void };

/**
 * Client for a durable worker: the agent interface over a worker that commits every step of a run to storage of its
 * own before it reports it. It runs where the agent lives, with the same HUB_URL and HUB_TOKEN as an ACP agent, so
 * its hub calls are under the same network and secret policy. Newline-delimited JSON-RPC on stdio:
 *
 *   open {}                                -> { pending, oldest_at? }   opens the storage; no run is continued until asked
 *   conversation/new {}                    -> { conversationId }
 *   conversation/open { conversationId }   -> { found }
 *   submit { conversationId, requestId, prompt } -> { submissionId, reused }  admitted before the reply
 *   wait { submissionId }                  -> { status, reason?, pending?, oldest_at? }  continues a run the storage holds
 *   abort {}                               -> { aborted }
 *   entry { submissionId, kind, text? }    notification, sent once the entry is committed
 *
 * The hub owns retries (AGENTS.md, "Durable workers"): it says which run goes on and which is aborted.
 */
export class DurableAgent implements AgentChannel {
  private proc: ChildProcessWithoutNullStreams;
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private stderr = '';
  sessionId: string | null = null;
  exited = false;
  /** Runs the storage holds that no turn finished. Read after `initialize` and refreshed after every `wait`. */
  unfinished = 0;
  /** When the oldest pending run was admitted, in ms, when the worker reports it. */
  private oldestAt: number | null = null;
  /** Reports the current pending count after `open`, every `wait` and `abort` (#617). */
  onPending: (pending: number, oldestAt: number | null) => void = () => {};
  onText: (text: string) => void = () => {};
  onBreak: () => void = () => {};
  onToolCall: (title: string) => void = () => {};

  constructor({ argv, env, stdin, spawnCwd }: {
    argv: string[]; env: Record<string, string>;
    /** Written before the first protocol message. */
    stdin?: string;
    spawnCwd?: string;
  }) {
    this.proc = spawn(argv[0]!, argv.slice(1), { env: { ...process.env, ...env }, cwd: spawnCwd });
    this.proc.stderr.on('data', (d) => { this.stderr = (this.stderr + d).slice(-2000); });
    this.proc.stdin.on('error', () => {}); // reported through 'close'
    if (stdin) this.proc.stdin.write(stdin);
    createInterface({ input: this.proc.stdout }).on('line', (l) => this.receive(l));
    this.proc.on('error', (e) => this.die(e));
    this.proc.on('close', (code) => this.die(new Error(`agent exited (${code}): ${this.stderr.trim()}`)));
  }

  private die(e: Error) {
    this.exited = true;
    for (const p of this.pending.values()) p.reject(e);
    this.pending.clear();
  }

  private write(msg: Json) { this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n'); }

  private request(method: string, params: Json, timeoutMs: number): Promise<any> {
    if (this.exited) return Promise.reject(new Error('agent is not running'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} timed out`)); }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.write({ id, method, params });
    });
  }

  private receive(line: string) {
    let m: Json;
    try { m = JSON.parse(line); } catch { return; } // stray log line
    if (m.method === 'entry') {
      if (m.params?.kind === 'text') this.onText(m.params.text ?? '');
      else this.onBreak();
    } else if (m.method && m.id !== undefined) {
      this.write({ id: m.id, error: { code: -32601, message: 'Method not found' } });
    } else if (m.id !== undefined) {
      const p = this.pending.get(m.id);
      this.pending.delete(m.id);
      if (m.error) p?.reject(new Error(`${m.error.message}${m.error.data ? ` ${JSON.stringify(m.error.data)}` : ''}`));
      else p?.resolve(m.result);
    }
  }

  async initialize() {
    const opened = await this.request('open', {}, 60_000);
    this.reportPending(Number(opened.pending ?? 0), typeof opened.oldest_at === 'number' ? opened.oldest_at : null);
  }

  private reportPending(pending: number, oldestAt: number | null = this.oldestAt) {
    this.unfinished = Math.max(0, Math.floor(Number.isFinite(pending) ? pending : 0));
    this.oldestAt = this.unfinished > 0 ? oldestAt : null;
    this.onPending(this.unfinished, this.oldestAt);
  }

  async newSession() {
    this.sessionId = (await this.request('conversation/new', {}, 60_000)).conversationId;
    return this.sessionId!;
  }

  async reopen(sessionId: string) {
    try {
      if (!(await this.request('conversation/open', { conversationId: sessionId }, 60_000)).found) return false;
    } catch (e) { if (this.exited) throw e; return false; }
    this.sessionId = sessionId;
    return true;
  }

  async prompt(text: string, timeoutMs: number, requestId: string): Promise<string> {
    // Admitted first: a worker that already has this ID answers with the same submission and nothing runs twice.
    const s = await this.request('submit', { conversationId: this.sessionId, requestId, prompt: [{ type: 'text', text }] }, 60_000);
    const r = await this.request('wait', { submissionId: s.submissionId }, timeoutMs);
    if (typeof r.pending === 'number') {
      this.reportPending(r.pending, typeof r.oldest_at === 'number' ? r.oldest_at : this.oldestAt);
    } else {
      // Older workers do not report the count after a wait: account for a newly admitted submission and its end.
      this.reportPending(this.unfinished + (s.reused ? 0 : 1) - 1);
    }
    return r.status === 'done' ? 'end_turn' : `unanswered: ${r.reason ?? 'unknown'}`;
  }

  /** Ends every run the storage holds. Resolves before the process is killed, so the worker records the abort. */
  abort() {
    return this.request('abort', {}, 5000).then((r) => { this.reportPending(0, null); return r.aborted as number; });
  }

  kill() {
    this.proc.kill();
    this.die(new Error('agent was killed'));
  }
}
