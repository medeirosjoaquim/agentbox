// A scripted durable worker: it speaks the protocol in hub/durable.ts, without an LLM or @earendil-works/pi-durable.
// Every entry is appended to a JSONL journal (DURABLE_STORE/journal.jsonl) before the hub is told. A run the process
// died in continues from its last committed step when the hub waits for it again; nothing runs at `open`.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const send = (m: object) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
/** Read from the environment, as a Pi worker reads its own mcp.json: ACP servers passed over the protocol are not used. */
const hub = { url: process.env.HUB_URL!, headers: [{ name: 'Authorization', value: `Bearer ${process.env.HUB_TOKEN}` }] };

async function call(name: string, args: Record<string, unknown> = {}) {
  const client = new Client({ name: 'fake', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(hub.url.replace('host.microsandbox.internal', '127.0.0.1')), {
    requestInit: { headers: Object.fromEntries(hub.headers.map((h) => [h.name, h.value])) },
  }));
  const r = await client.callTool({ name, arguments: args });
  await client.close();
  return r;
}

// --- storage ---
/** A step the process died in is one failed attempt; past this many, a run ends instead of starting again. */
const LIMIT = Number(process.env.DURABLE_RESTART_LIMIT ?? 5);
const STORE = process.env.DURABLE_STORE ?? '.durable-store';
const LOG = process.env.STEP_LOG ?? 'steps.log';
type Step = { state: 'running' | 'done' | 'aborted'; attempt: number };
type Run = { id: string; prompt: string; conversation?: string; at?: number; steps: Record<string, Step>; status?: string; reason?: string };
const runs = new Map<string, Run>();

function open() {
  try { mkdirSync(STORE, { recursive: true }); }
  catch (e) { throw Object.assign(new Error(`storage unavailable: ${(e as Error & { code?: string }).code}`), { storage: true }); }
  runs.clear();
  const file = `${STORE}/journal.jsonl`;
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, 'utf8').split('\n').filter(Boolean)) {
    const ev = JSON.parse(line);
    const run: Run = runs.get(ev.id) ?? { id: ev.id, prompt: '', steps: {} };
    runs.set(ev.id, run);
    if (ev.e === 'admit') { run.prompt = ev.prompt; run.conversation = ev.conversation; if (typeof ev.at === 'number') run.at = ev.at; }
    else if (ev.e === 'step') run.steps[ev.name] = { state: ev.state, attempt: ev.attempt };
    else if (ev.e === 'end') { run.status = ev.status; run.reason = ev.reason; }
  }
}
/** Stored first, then shown: the hub hears of an entry only once it cannot be lost. */
const commit = (ev: object) => appendFileSync(`${STORE}/journal.jsonl`, JSON.stringify(ev) + '\n');
const unfinished = () => [...runs.values()].filter((r) => !r.status);
const pendingInfo = () => {
  const open = unfinished();
  const times = open.map((r) => r.at).filter((t): t is number => typeof t === 'number');
  return { pending: open.length, ...(times.length ? { oldest_at: Math.min(...times) } : {}) };
};
const end = (run: Run, status: string, reason?: string) => { run.status = status; run.reason = reason; commit({ e: 'end', id: run.id, status, reason }); };

// --- the scripted run: a text, a tool step that leaves a trace, and a text ---
const trace = (c: string) => appendFileSync(LOG, c);
const spec = (prompt: string) => /^Task \d+: .*\n\n(.*)$/ms.exec(prompt)?.[1] ?? '';

async function step(run: Run, name: string, act: () => Promise<void>) {
  run.steps[name] = { state: 'running', attempt: (run.steps[name]?.attempt ?? 0) + 1 };
  commit({ e: 'step', id: run.id, name, state: 'running', attempt: run.steps[name]!.attempt });
  await act(); // the process may die in here: the step is then an attempt that failed
  run.steps[name] = { state: 'done', attempt: run.steps[name]!.attempt };
  commit({ e: 'step', id: run.id, name, state: 'done', attempt: run.steps[name]!.attempt });
}
const say = (run: Run, text: string) => {
  commit({ e: 'text', id: run.id, text });
  send({ method: 'entry', params: { submissionId: run.id, kind: 'text', text } });
};

/** Continues `run` from its first step that is not done. */
async function continueRun(run: Run) {
  const s = spec(run.prompt);
  // Asked again about a task: the run that was cut off already answered the first time, so there is nothing to do.
  if (!s.includes('DURABLE') || /^Task \d+ is still open/m.test(run.prompt)) return end(run, 'done');
  const hang = s.includes('DURABLE-HANG'), loop = s.includes('DURABLE-LOOP'), tell = s.includes('DURABLE-TELL');
  for (const n of ['A', 'B', 'C'].filter((x) => run.steps[x]?.state !== 'done')) {
    const attempts = run.steps[n]?.attempt ?? 0;
    const first = attempts === 0;
    if (attempts >= LIMIT) return end(run, 'unanswered', 'restart_limit');
    if (n === 'A') await step(run, n, async () => { trace('A'); say(run, 'step A'); });
    if (n === 'B') await step(run, n, async () => {
      trace('B');
      if (loop || (!hang && !tell && first)) process.exit(3); // a plain task dies in its tool step the first time
      if (hang && first) await new Promise(() => {}); // the first time, until it is aborted
      if (tell) await call('send_message', { to: 'reviewer', body: 'step B done' });
    });
    if (n === 'C') await step(run, n, async () => { trace('C'); say(run, 'step C'); });
  }
  await call('finish_task', { status: 'done', summary: `ran ${readFileSync(LOG, 'utf8')}` });
  end(run, 'done');
}

createInterface({ input: process.stdin }).on('line', async (line) => {
  const { id, method, params } = JSON.parse(line);
  const fail = (e: Error & { storage?: boolean }) => send({ id, error: { code: e.storage ? -32000 : -32001, message: e.message } });
  const reply = (fn: () => unknown) => Promise.resolve().then(fn).then((result) => send({ id, result }), fail);
  switch (method) {
    case 'open': return void reply(() => { open(); return pendingInfo(); });
    case 'conversation/new': return void reply(() => ({ conversationId: `c-${process.pid}-${Date.now()}` }));
    case 'conversation/open': return void reply(() => ({ found: [...runs.values()].some((r) => r.conversation === params.conversationId) }));
    case 'submit': return void reply(() => {
      // The same ID is the same input: it gets the same run, never a second one.
      if (runs.has(params.requestId)) return { submissionId: params.requestId, reused: true };
      commit({ e: 'admit', id: params.requestId, conversation: params.conversation, prompt: params.prompt[0].text, at: Date.now() });
      open();
      return { submissionId: params.requestId, reused: false };
    });
    case 'wait': return void (async () => {
      const run = runs.get(params.submissionId);
      if (!run) return fail(new Error('unknown submission'));
      try { if (!run.status) await continueRun(run); } catch (e) { return fail(e as Error); }
      send({ id, result: { status: run.status, reason: run.reason, ...pendingInfo() } });
    })();
    case 'abort': return void reply(() => {
      let aborted = 0;
      for (const run of unfinished()) {
        for (const [name, s] of Object.entries(run.steps)) if (s.state === 'running') commit({ e: 'step', id: run.id, name, state: 'aborted', attempt: s.attempt });
        end(run, 'aborted', 'abort');
        aborted++;
      }
      return { aborted };
    });
  }
});
