// The scripted members of the mainframe demo (#578): one ACP agent that acts by the role its profile names, without an
// LLM. It stands in for a pi-durable worker (#513) and proves the hub side: the boot, the team, the channels, the
// tools each role may use, the event stream and the report. What each role does is fixed here, so the demo runs the
// same way twice.
import { createInterface } from 'node:readline';
import { writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const send = (m: object) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
let hub: { url: string; headers: { name: string; value: string }[] };

async function call(name: string, args: Record<string, unknown> = {}) {
  const client = new Client({ name: 'role', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(hub.url.replace('host.microsandbox.internal', '127.0.0.1')), {
    requestInit: { headers: Object.fromEntries(hub.headers.map((h) => [h.name, h.value])) },
  }));
  const r = await client.callTool({ name, arguments: args });
  await client.close();
  if ((r as { isError?: boolean }).isError) throw new Error(`${name} refused: ${JSON.stringify((r as { content: { text: string }[] }).content[0]!.text)}`);
  const text = (r as { content: { text: string }[] }).content[0]!.text;
  try { return JSON.parse(text); } catch { return text; }
}

// The role is in the member's workspace name (hub/mainframe.ts), so it is known on every turn; a task prompt also names it.
const roleOf = (prompt: string) => basename(process.cwd()).replace(/^mainframe-/, '') || /^Name: ([\w-]+)$/m.exec(prompt)?.[1] || 'unknown';
const goalIn = (prompt: string) => /^From human \(.*?\):\nGOAL: (.+)$/m.exec(prompt)?.[1];

/** What each role does with a prompt. Everything goes through the hub's tools, as a real member's would. */
async function act(prompt: string): Promise<void> {
  const role = roleOf(prompt);
  const task = /^Task (\d+): (.+)$/m.exec(prompt);
  if (role === 'supervisor') {
    const goal = goalIn(prompt);
    if (!goal) return; // idle, or mail that asks nothing of it
    // Split the request: one task per batch role, each with a check of its own; then say so in the channels.
    const ids: number[] = [];
    for (const n of [1, 2, 3]) {
      const r = await call('create_task', { title: `part ${n}`, role: `batch-${n}`, spec: `DEMO part ${n} of: ${goal}. Write part-${n}.txt in your workspace with one line, then finish as done.` });
      ids.push(r.id);
    }
    await call('room_post', { room: 'ch:batch-compute', body: `split "${goal}" into tasks ${ids.join(', ')}` });
    await call('room_post', { room: 'ch:architects', body: `plan: three parts, one per batch role; storage and net stand by.` });
    await call('send_message', { to: 'mainframe-watchdog', body: 'watch this run: check spend and stalls now.' });
    await call('send_message', { to: 'mainframe-io', body: `the supervisor split the request into tasks ${ids.join(', ')}` });
    return;
  }
  if (/^batch-[123]$/.test(role) && /run task claim|You are idle/.test(prompt) && !task) { // under claim routing an idle worker takes the next task of its role
    const r = await call('task_claim') as { id?: number } | string;
    if (typeof r === 'object' && r?.id) { // the hub starts the task with us next turn
      writeFileSync(`part-${role.slice(-1)}.txt`, `part ${role.slice(-1)} of the request\n`);
    }
    return;
  }
  if (/^batch-[123]$/.test(role) && task) {
    const n = role.slice(-1);
    writeFileSync(`part-${n}.txt`, `part ${n} of the request\n`);
    await call('room_post', { room: 'ch:batch-compute', body: `task ${task[1]} done: part-${n}.txt written` });
    await call('finish_task', { status: 'done', summary: `wrote part-${n}.txt` });
    return;
  }
  if (role === 'watchdog') {
    const s = await call('status') as { tasks: { id: number; status: string }[] };
    const open = s.tasks.filter((t) => !['done', 'failed'].includes(t.status)).length;
    const done = s.tasks.filter((t) => t.status === 'done').length;
    const budget = await call('board');
    const text = typeof budget === 'string' ? budget : JSON.stringify(budget);
    const stalled = (text.match(/STALLED \((\d+)\)/)?.[1] ?? '0');
    await call('room_post', { room: 'ch:ops-alerts', body: `watchdog: ${done} done, ${open} open, ${stalled} stalled; spend: no metered calls (scripted agents)` });
    return;
  }
  if (role === 'io') {
    const note = /^From mainframe-supervisor \(.*?\):\n(.+)$/m.exec(prompt)?.[1] ?? 'nothing to report';
    await call('send_message', { to: 'human', body: `io: ${note}` });
    return;
  }
  if (role === 'storage' || role === 'net') { // stand by: nothing is asked of them in this demo
    return;
  }
}

createInterface({ input: process.stdin }).on('line', async (line) => {
  const { id, method, params } = JSON.parse(line);
  switch (method) {
    case 'initialize':
      return send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } } } });
    case 'session/new': case 'session/load':
      hub = params.mcpServers[0];
      return send({ id, result: { sessionId: params.sessionId ?? `s-${process.pid}-${Date.now()}` } });
    case 'session/prompt':
      await act(params.prompt[0].text);
      return send({ id, result: { stopReason: 'end_turn' } });
  }
});
