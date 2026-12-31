// The hub-enforced budget for verification runs (#280, from the design in #276): test runs are a resource of the
// fleet, not of one agent. An agent asks with the `verify` tool; the hub runs the command inside the agent's own VM
// only while a token is free (bucket `verify.concurrency`), else the request waits its turn. A run that does not end
// in `verify.timeoutMs` is ended by the hub, by the PID it recorded, never by a process name.
import { spawn, execFile } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { unlinkSync } from 'node:fs';
import { promisify } from 'node:util';
import { execPrefix } from './agents.ts';
import type { AgentConfig, HubConfig } from './config.ts';
import { oneLine } from './format.ts';

const run = promisify(execFile);

export type VerifyResult = {
  status: 'done' | 'timeout';
  exit_code: number | null;
  /** Stdout and stderr, the last part when long. */
  output: string;
  /** How long the command ran. */
  duration_ms: number;
  /** How long the request waited for a token. */
  waited_ms: number;
  /** The place in the queue when the request arrived: 0 is at once. */
  queue_position: number;
  /** Set when the hub ended the run. */
  reason?: string;
};

type Waiting = { resolve: () => void; reject: (e: Error) => void };

const OUTPUT = 8_000;

export class Verify {
  private running = new Set<symbol>();
  private queue: Waiting[] = [];
  private stopped = false;
  private cfg: HubConfig;

  constructor(cfg: HubConfig) { this.cfg = cfg; }

  counts() {
    return { running: this.running.size, waiting: this.queue.length, budget: this.cfg.verify.concurrency };
  }

  /** No new run starts; what waits is refused with the reason. Running ones end on their own or by the timeout. */
  stop(reason = 'the hub is shutting down') {
    this.stopped = true;
    for (const w of this.queue.splice(0)) w.reject(new Error(`Verify run refused: ${reason}.`));
  }

  private async token(): Promise<{ release: () => void; position: number }> {
    if (this.stopped) throw new Error('Verify run refused: the hub is shutting down.');
    if (this.running.size < this.cfg.verify.concurrency) return { release: this.admit(), position: 0 };
    const position = this.queue.length + 1;
    await new Promise<void>((resolve, reject) => this.queue.push({ resolve, reject }));
    return { release: this.admit(), position };
  }

  private admit() {
    const id = Symbol('verify');
    this.running.add(id);
    return () => {
      if (!this.running.delete(id)) return;
      this.queue.shift()?.resolve();
    };
  }

  /** Run `command` in the agent's work directory, under the budget. Never throws for what the command did. */
  async run(agent: AgentConfig, command: string, log?: (line: string) => void): Promise<VerifyResult> {
    const asked = Date.now();
    const { release, position } = await this.token();
    let result: VerifyResult;
    try { result = await this.execute(agent, command); }
    finally { release(); }
    result.waited_ms = Date.now() - asked - result.duration_ms;
    result.queue_position = position;
    log?.(`verify ${result.status} in ${result.duration_ms}ms (waited ${result.waited_ms}ms): ${oneLine(command)}${result.reason ? `: ${result.reason}` : result.exit_code ? `: exit ${result.exit_code}` : ''}`);
    return result;
  }

  private async execute(a: AgentConfig, command: string): Promise<VerifyResult> {
    const started = Date.now();
    // The shell writes its own PID, then becomes the command: that is the PID the hub ends, with its children.
    // Write the pid file to a temp dir so it never lands in the agent's checkout.
    const pidfile = join(tmpdir(), `.agentbox-verify-${process.pid}-${Date.now()}.pid`);
    const script = 'cd "$1"\necho $$ > "$2"\nexec sh -c "$3"';
    const [cmd, ...prefix] = [...execPrefix(a), 'sh', '-ec', script, 'sh', a.cwd, pidfile, command];
    const child = spawn(cmd!, prefix, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const take = (d: Buffer) => { out = (out + d.toString('utf8')).slice(-OUTPUT); };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
    let timedOut = false;
    const killer = setTimeout(() => {
      timedOut = true;
      void this.end(a, pidfile, child);
    }, this.cfg.verify.timeoutMs);
    const end = await exited;
    clearTimeout(killer);
    const duration_ms = Date.now() - started;
    return timedOut
      ? { status: 'timeout', exit_code: null, output: out, duration_ms, waited_ms: 0, queue_position: 0, reason: `ended by the hub after verify.timeoutMs (${this.cfg.verify.timeoutMs}ms)` }
      : { status: 'done', exit_code: end.code, output: out, duration_ms, waited_ms: 0, queue_position: 0 };
  }

  /** Ends the run by the PID the shell recorded, inside the agent's VM; the waiting exec is cut short after that. */
  private async end(a: AgentConfig, pidfile: string, child: ReturnType<typeof spawn>) {
    let pid = 0;
    for (let i = 0; i < 50 && !pid; i++) { // the shell may still be starting
      pid = await vmScript(a, 'cat "$1" 2>/dev/null || true', pidfile).then((t) => Number(t) || 0, () => 0);
      if (!pid) await new Promise((r) => setTimeout(r, 100));
    }
    if (pid) {
      const kill = (sig: string) => vmScript(a, `for p in $(pgrep -P "$1" 2>/dev/null); do kill -${sig} "$p" 2>/dev/null; done; kill -${sig} "$1" 2>/dev/null; true`, String(pid)).catch(() => {});
      await kill('TERM');
      await new Promise((r) => setTimeout(r, 2_000));
      await kill('KILL');
    }
    // The msb exec that waited for it: gone too, so the tool call returns.
    child.kill('SIGKILL');
    try { unlinkSync(pidfile); } catch { /* ignore */ }
  }
}

/** A one-off script in the agent's VM, in its work directory; `args` are its positional parameters. */
function vmScript(a: AgentConfig, script: string, ...args: string[]) {
  // `$1` of the script is its first argument, after the work directory.
  const [cmd, ...rest] = [...execPrefix(a), 'sh', '-ec', `cd "$1" && shift\n${script}`, 'sh', a.cwd, ...args];
  return run(cmd!, rest, { timeout: 30_000 }).then((r) => r.stdout.trim(), (e: Error) => { throw e; });
}
