import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';

import { withoutTrackerSecrets } from './tracker.ts';
import { permissionDecision, usageReportOf, type PermissionDecision, type Posture, type UsageReport } from './runner.ts';

type Json = Record<string, any>;
type Pending = { resolve: (v: any) => void; reject: (e: Error) => void };

/**
 * How the scheduler talks to one agent, whichever protocol it speaks: AcpAgent, or DurableAgent for a durable worker.
 * A session ID is opaque to the hub: the agent opens it again, or says it no longer has it.
 */
export interface AgentChannel {
  sessionId: string | null;
  exited: boolean;
  onText: (text: string) => void;
  onBreak: () => void;
  initialize(): Promise<void>;
  newSession(): Promise<string>;
  /** Reopen an earlier session. Returns false if the agent no longer has it. */
  reopen(sessionId: string): Promise<boolean>;
  /** `requestId` is for durable workers: the same ID always gets the same run. Returns the stop reason. */
  prompt(text: string, timeoutMs: number, requestId?: string): Promise<string>;
  /** ACP agents only: bring a text into the prompt in flight. `toolRunning`: a tool call is open, so silence is work. */
  steer?(text: string): Promise<void>;
  /** End the open turn (#582); the prompt then answers "cancelled". */
  cancel?(): Promise<void>;
  toolRunning?: boolean;
  /** ACP agents only: each tool call the agent starts, by title. */
  onTool?: (title: string) => void;
  /** The approval posture of the current attempt (#558): the runner answers the agent's permission requests with it. */
  posture?: Posture;
  /** Called with each token report the agent sends: a usage update, or a prompt's result. */
  onUsage?: (report: UsageReport) => void;
  /** ACP agents only: called with the decision the posture reached for a permission request. */
  onPermission?: (decision: PermissionDecision) => void;
  kill(): void;
  /** Durable workers only: after `initialize`, the runs the storage holds that no turn finished, and how to end them. */
  unfinished?: number;
  abort?(): Promise<number>;
  /** Kinds whose ACP agent can be steered: bring a message into the running turn. */
  steer?(text: string): Promise<void>;
}

/** Minimal Agent Client Protocol (v1) client: newline-delimited JSON-RPC over stdio. */
export class AcpAgent implements AgentChannel {
  private proc: ChildProcessWithoutNullStreams;
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private caps: Json = {};
  private stderr = '';
  sessionId: string | null = null;
  exited = false;
  /** Called with each piece of text the agent writes. */
  onText: (text: string) => void = () => {};
  /** Called when the agent does something else than write, so later text is a new message. */
  onBreak: () => void = () => {};
  /** When the agent last said anything to the hub, whether text, a tool update or a request. */
  lastActivity = Date.now();
  /** A tool call is running: an agent may be quiet for a long while then, which alone is not a stall. */
  toolRunning = false;
  /** Called with the title of each tool call the agent starts. */
  onTool: (title: string) => void = () => {};
  posture: Posture | undefined;
  onUsage: (report: UsageReport) => void = () => {};
  onPermission: (decision: PermissionDecision) => void = () => {};
  private messageId: unknown;

  private hub: { url: string; token: string };
  private cwd: string;

  constructor({ argv, env, stdin, hub, cwd, spawnCwd }: {
    argv: string[]; env: Record<string, string>; hub: { url: string; token: string }; cwd: string;
    /** Written before the first protocol message. */
    stdin?: string;
    spawnCwd?: string;
  }) {
    this.hub = hub;
    this.cwd = cwd;
    // A tracker credential on the host never reaches an agent's process (#554, SPEC 15.3).
    this.proc = spawn(argv[0]!, argv.slice(1), { env: { ...withoutTrackerSecrets(process.env), ...env }, cwd: spawnCwd });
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

  private request(method: string, params: Json, timeoutMs?: number): Promise<any> {
    if (this.exited) return Promise.reject(new Error('agent is not running'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs ? setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, timeoutMs) : undefined;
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
    if (m.method) this.lastActivity = Date.now();
    const toolStatus = (u: Json) => (typeof u?.status === 'string' ? u.status : u?.status?.status);
    if (m.method === 'session/update') {
      const u = m.params?.update;
      if (u?.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') {
        if (u.messageId !== this.messageId) this.onBreak(); // optional in ACP
        this.messageId = u.messageId;
        this.onText(u.content.text);
      } else if (u?.sessionUpdate === 'usage') {
        const report = usageReportOf(u.usage ?? u, u.cumulative !== false);
        if (report) this.onUsage(report);
      } else if (['agent_thought_chunk', 'tool_call', 'tool_call_update', 'plan'].includes(u?.sessionUpdate)) {
        if (u.sessionUpdate === 'tool_call') { this.toolRunning = true; this.onTool(u.title ?? u.toolCallId ?? 'tool'); }
        if (u.sessionUpdate === 'tool_call_update' && ['completed', 'failed'].includes(toolStatus(u))) this.toolRunning = false;
        this.onBreak();
      }
    } else if (m.method === 'session/request_permission') {
      // The runner's posture decides (#558, SPEC 10.5). Approved once at most, never "always"; without a posture the VM
      // is the boundary and a call is approved once.
      const d: PermissionDecision = this.posture ? permissionDecision(this.posture, m.params ?? {})
        : permissionDecision('full', m.params ?? {});
      this.permission = d;
      this.onPermission(d);
      this.write({ id: m.id, result: { outcome: { outcome: d.outcome, ...(d.optionId ? { optionId: d.optionId } : {}) } } });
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
    const r = await this.request('initialize', {
      protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'agentbox-hub', version: '0.1.0' },
    }, 60_000);
    this.caps = r.agentCapabilities ?? {};
  }

  private sessionParams() {
    // pi-acp ignores MCP servers passed here; Pi reads its own mcp.json instead (see README).
    const mcpServers = this.caps.mcpCapabilities?.http
      ? [{ type: 'http', name: 'hub', url: this.hub.url, headers: [{ name: 'Authorization', value: `Bearer ${this.hub.token}` }] }]
      : [];
    return { cwd: this.cwd, mcpServers };
  }

  async newSession() {
    this.sessionId = (await this.request('session/new', this.sessionParams(), 60_000)).sessionId;
    return this.sessionId!;
  }

  /** Reopen an earlier session. Returns false if the agent no longer has it. */
  async reopen(sessionId: string) {
    const method = this.caps.sessionCapabilities?.resume ? 'session/resume' : this.caps.loadSession ? 'session/load' : null;
    if (!method) return false;
    try { await this.request(method, { sessionId, ...this.sessionParams() }, 60_000); }
    catch (e) { if (this.exited) throw e; return false; }
    this.sessionId = sessionId;
    return true;
  }

  /** Bring a message into the open turn. Fails when the agent does not take it; the turn itself is never touched. */
  async steer(text: string): Promise<void> {
    await this.request('session/steer', { sessionId: this.sessionId, prompt: [{ type: 'text', text }] }, 10_000);
  }

  /** End the open turn at the agent's next step: it answers the prompt with stopReason "cancelled". */
  async cancel(): Promise<void> {
    await this.request('session/cancel', { sessionId: this.sessionId }, 10_000);
  }

  /** The last permission request's decision, for the attempt's record. */
  permission: PermissionDecision | null = null;

  async prompt(text: string, timeoutMs: number): Promise<string> {
    const r = await this.request('session/prompt', { sessionId: this.sessionId, prompt: [{ type: 'text', text }] }, timeoutMs);
    const report = usageReportOf(r?.usage, true);
    if (report) this.onUsage(report);
    return r.stopReason;
  }

  /** Fails open requests at once: `close` may never fire, because `msb` can leave a child holding the pipes. */
  kill() {
    this.proc.kill();
    this.die(new Error('agent was killed'));
  }
}
