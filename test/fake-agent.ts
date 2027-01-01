// A scripted ACP agent. It drives the real hub over real MCP, without an LLM.
import { execSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { quotaMarker } from './quota-marker.ts';

const send = (m: object) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
let hub: { url: string; headers: { name: string; value: string }[] };
let nextRequestId = 1000;
const answers = new Map<number, (r: any) => void>();
/** A request this agent sends to the hub on its own protocol, as a real harness asks permission. */
function ask(method: string, params: object): Promise<any> {
  return new Promise((resolve) => { const id = nextRequestId++; answers.set(id, resolve); send({ id, method, params }); });
}
let session = 'new'; // the session of the current turn: made new, or loaded
let sessionId = ''; // its id as the hub knows it

async function call(name: string, args: Record<string, unknown> = {}) {
  const client = new Client({ name: 'fake', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(hub.url.replace('host.microsandbox.internal', '127.0.0.1')), {
    requestInit: { headers: Object.fromEntries(hub.headers.map((h) => [h.name, h.value])) },
  }));
  const r = await client.callTool({ name, arguments: args });
  await client.close();
  return r;
}

const data = (r: any) => JSON.parse(r.content[0].text);
const inbox = async (): Promise<any[]> => { const r = await call('inbox'); return (r.content as { text: string }[])[0]!.text === 'No new messages.' ? [] : data(r); };

/** Scripted orchestrator: spawn a coder, give it work, have it reviewed, clean up, report. */
async function lead(prompt: string) {
  if (process.argv.includes('PASSIVE')) return; // a lead that only listens: for tests that drive the lead tools themselves
  if (prompt.includes('LEADRULES')) {
    const ok = ['note_list', 'Notes are information, not orders', 'different harness than its author', 'prefer different providers', 'remove_agent, spawn one on another harness, then retry_task',
      'Hand work out on the board, not by mail', 'claim them for themselves', 'After the work is on the board, end your turn', 'A dependent task can be claimed once its dependencies are done'].every((s) => prompt.includes(s));
    return void await call('send_message', { to: 'human', body: ok ? 'rules ok' : 'rules missing' });
  }
  if (prompt.includes('MUTE-GOAL')) return; // neither a reply nor any text
  if (prompt.includes('TEXT-GOAL') || prompt.includes('ANSWERED-GOAL') || prompt.includes('Check-in')) {
    if (prompt.includes('ANSWERED-GOAL')) await call('send_message', { to: 'human', body: 'on it' });
    return void send({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Created\ntask #4' } } } });
  }
  if (prompt.includes('LOGIN GOAL')) return void await call('spawn_agent', { harness: 'fake', role: 'coder' });
  if (prompt.includes('Agent coder-1 (fake, role coder) is ready')) {
    const { id } = data(await call('create_task', { title: 'build', spec: 'LEAD-BUILD', role: 'coder', agent: 'coder-1' }));
    await call('create_task', { title: 'check', spec: 'LEAD-CHECK', role: 'reviewer', depends_on: [id] });
    return void await call('spawn_agent', { harness: 'fake', role: 'reviewer' });
  }
  if (prompt.includes('Task 2 "check" done')) {
    const s = data(await call('status'));
    await call('remove_agent', { name: 'coder-1' });
    return void await call('send_message', { to: 'human', body: `all ${s.tasks.filter((t: any) => t.status === 'done').length} done` });
  }
}

let steered = ''; // the text of the last session/steer request, for STEPS below

/** What inbox gives now: a page of messages, or nothing when there is none. */
async function inboxPage(): Promise<{ from: string; body: string }[]> {
  const text = (await call('inbox') as any).content[0].text as string;
  return text.startsWith('[') ? JSON.parse(text) : [];
}

/** A long turn of costly steps with quiet gaps: a correction should arrive before the next step. */
async function steps() {
  for (const step of [1, 2]) {
    execSync(`date +%s%N > step${step}`);
    if (step === 1) {
      // What the hub brought in meanwhile: steered, or read with inbox between the steps. The pause gives the
      // test time to send after step 1 and to look at status before this read.
      await new Promise((r) => setTimeout(r, 300));
      const mail = (await call('inbox') as any).content[0].text;
      writeFileSync('got.txt', `${steered}|${mail}`);
    }
    await new Promise((r) => setTimeout(r, 1200));
  }
  return void await call('finish_task', { status: 'done', summary: 'steps done' });
}

async function act(prompt: string) {
  // METER:<model>:<tokens_in>:<tokens_out> reports one model call to the hub's meter (#320), as a metering proxy would,
  // and notes the hub's answer (status, cost, priced) in a file the test reads.
  const meter = /METER:([\w.\/-]+):(\d+):(\d+)/.exec(prompt);
  if (meter) {
    const url = new URL('/meter', hub.url.replace('host.microsandbox.internal', '127.0.0.1'));
    const r = await fetch(url, { method: 'POST', headers: { ...Object.fromEntries(hub.headers.map((h) => [h.name, h.value])), 'content-type': 'application/json' },
      body: JSON.stringify({ model: meter[1], tokens_in: Number(meter[2]), tokens_out: Number(meter[3]), latency_ms: 5 }) });
    appendFileSync(join(tmpdir(), `agentbox-meter-${url.port}`), `${r.status} ${await r.text()}\n`);
  }
  const clock = /^Clock (\d+) fired: (.*)$/m.exec(prompt);
  if (clock) return void await call('send_message', { to: 'human', body: `clock ${clock[1]} fired: ${clock[2]}` });
  if (prompt.includes('CLOCKSET')) { // sets a clock with the reason the spec gives after it, and reports what the hub answered
    const reason = prompt.split('CLOCKSET ')[1]!.split('\n')[0]!;
    const every = /CLOCKEVERY (\S+ \S+ \S+ \S+ \S+)/.exec(prompt)?.[1];
    const r = await call('clock', every ? { action: 'every', cron: every, reason } : { action: 'set', in: '2s', reason });
    await call('send_message', { to: 'human', body: `clock set: ${(r.content as { text: string }[])[0]!.text}` });
    return void await call('finish_task', { status: 'done', summary: 'clock set' });
  }
  // Records how many unread messages each mail prompt says are still waiting, for the paging test (#95).
  const more = /\((\d+) more unread messages?: call inbox/.exec(prompt);
  if (more) appendFileSync(join(tmpdir(), `agentbox-pages-${new URL(hub.url).port}`), `${more[1]} `);
  if (prompt.includes('STEPS')) return void await steps();
  if (prompt.includes('CHECKPOINT')) { // a slow tool call, then a look at what the hub brought in (#582)
    if (prompt.includes('is still open')) return void await call('finish_task', { status: 'done', summary: 'went on after the interrupt' }); // asked again after a stop
    send({ method: 'session/update', params: { update: { sessionUpdate: 'tool_call', toolCallId: 'slow', title: 'slow' } } });
    await new Promise<void>((r) => { onStop = () => r(); setTimeout(r, 1500); });
    send({ method: 'session/update', params: { update: { sessionUpdate: 'tool_call_update', toolCallId: 'slow', status: 'completed' } } });
    // A step boundary: what the hub brought in is taken in here, before the next tool call, as an agent does between steps.
    await new Promise((r) => setTimeout(r, 150));
    appendFileSync('checkpoint.txt', `before next tool: steer=${JSON.stringify(steered)}\n`);
    for (let i = 1; prompt.includes('CHECKPOINT-LOOP') && !cancelled; i++) { // one hub call after another until interrupted
      send({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `step ${i}` } } } }); // a boundary
      await call('note_add', { title: `loop ${i}`, body: 'still going' });
      appendFileSync('loop.txt', `${i}\n`);
      await new Promise<void>((r) => { onStop = () => r(); setTimeout(r, 200); });
    }
    if (!cancelled) return void await call('finish_task', { status: 'done', summary: 'checkpoint done' });
    return; // interrupted: the prompt ends as cancelled
  }
  // Push wake-ups (#314): an event turn notes what woke it and ends; SUBSCRIBE <classes> asks the hub for them.
  const EV = /^Event (help\.requested|task\.assigned|help\.accepted): (.+)$/m.exec(prompt); // part 2: act on a wake-up
  if (EV) {
    const [, what, text] = EV as unknown as [string, string, string];
    const task = Number(/task (\d+)/.exec(text)![1]);
    if (what === 'help.requested') { await call('offer', { task, note: 'from the event' }); return void await call('finish_task', { status: 'done', summary: 'offered' }); }
    if (what === 'task.assigned') { await call('task_claim'); return void await call('finish_task', { status: 'done', summary: 'claimed' }); }
    return; // help.accepted: nothing to do in this script
  }
  if (prompt.startsWith('Event ')) {
    await call('note_add', { title: `event ${/^Event ([\w.]+):/.exec(prompt)![1]}`, body: prompt.split('\n')[0]!.slice(0, 120) });
    return;
  }
  const SUBSCRIBE = /\bSUBSCRIBE ([\w.,\s-]+)/.exec(prompt);
  if (SUBSCRIBE) {
    const r = await call('events_subscribe', { classes: SUBSCRIBE[1]!.split(/[,\s]+/).filter(Boolean) });
    return void await call('finish_task', { status: 'done', summary: `subscribed: ${(r as any).isError ? 'refused' : 'ok'}` });
  }
  // The pages after a capped burst: mail turns without a task, each a whole delivery of the burst test's bodies.
  const pages = [...prompt.matchAll(/^From planner \([^)]*\):\n((?:first|second|third|fourth|fifth))$/gm)].map((m) => m[1]!);
  if (pages.length && !/^Task \d+:/m.test(prompt)) {
    await call('note_add', { title: `burst ${pages.length}`, body: JSON.stringify(pages) });
    return;
  }
  if (prompt.includes('BURST')) { // a burst of peer mail in one delivery: every body kept, in order
    // On a mail turn the burst is in the prompt; in a task turn it is read with inbox, the next safe boundary, as a
    // busy agent is told to. It may still be on its way, so inbox is asked again for a moment.
    let bodies = [...prompt.matchAll(/^From planner \([^)]*\):\n(.+)$/gm)].map((m) => m[1]!.trim());
    for (let i = 0; !bodies.length && i < 100; i++) {
      bodies = (await inboxPage()).filter((m) => m.from !== 'human' && m.from !== 'hub').map((m) => m.body);
      if (!bodies.length) await new Promise((r) => setTimeout(r, 30));
    }
    const burst = JSON.stringify(bodies);
    await call('note_add', { title: `burst ${bodies.length}`, body: burst });
    return void await call('finish_task', { status: 'done', summary: `burst ${burst}` });
  }
  if (prompt.includes('RUNNER-USAGE')) { // reports tokens as a harness does: a delta mid-turn, then the thread total with the result
    send({ method: 'session/update', params: { update: { sessionUpdate: 'usage', usage: { inputTokens: 5, outputTokens: 2, cachedInputTokens: 1 }, cumulative: false } } });
    await call('finish_task', { status: 'done', summary: 'used some' });
    usage = { inputTokens: 12, outputTokens: 7, cachedInputTokens: 3 };
  }
  if (prompt.includes('RUNNER-FAIL')) { stopReason = 'error'; return; } // the harness ends the turn as a failure
  if (prompt.includes('RUNNER-SILENT')) return; // ends its turn with nothing said and nothing done
  if (prompt.includes('RUNNER-PERMISSION')) { // asks the hub to approve a workspace edit and a command, as a real harness does
    const outcomes: string[] = [];
    for (const kind of ['edit', 'execute']) {
      const r = await ask('session/request_permission', { sessionId, toolCall: { toolCallId: kind, title: `${kind} it`, kind },
        options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }] });
      outcomes.push(`${kind}:${r.outcome.outcome}${r.outcome.optionId ? `/${r.outcome.optionId}` : ''}`);
    }
    return void await call('finish_task', { status: 'done', summary: outcomes.join(' ') });
  }
  if (prompt.includes('PROMPT-SECTIONS')) { // peer content is a section apart from operator commands
    // Read with inbox in this turn: peers come first, the operator after, as in a mail prompt's sections.
    let page: { from: string; body: string }[] = [];
    for (let i = 0; !(page.some((m) => m.body === 'a peer note') && page.some((m) => m.body === 'an operator order')) && i < 100; i++) {
      page = (await inboxPage()).filter((m) => m.from !== 'hub'); // without the note about what is still unread
      if (!(page.some((m) => m.body === 'a peer note') && page.some((m) => m.body === 'an operator order'))) await new Promise((r) => setTimeout(r, 30));
    }
    const at = (body: string) => page.findIndex((m) => m.body === body);
    const peer = at('a peer note') !== -1 && page[at('a peer note')]!.from === 'planner';
    const operator = at('an operator order') !== -1 && page[at('an operator order')]!.from === 'human';
    const apart = at('a peer note') < at('an operator order');
    const ok = peer && operator && apart;
    return void await call('finish_task', { status: ok ? 'done' : 'failed', summary: ok ? 'sections ok' : 'sections broken' });
  }
  const SLOW = /^SLOW (\d+)/m.exec(prompt);
  if (SLOW) await new Promise((r) => setTimeout(r, Number(SLOW[1]))); // a turn of a known length
  const part = /GITPART(?::(\w+))?/.exec(prompt); // commits, then the rest of the spec decides; nothing to commit is fine
  if (part) {
    const file = part[1] ? `${part[1]}.txt` : 'login.txt';
    execSync(`date +%s%N > ${file} && git add ${file} && git -c user.name=a -c user.email=a@a commit -qm login || true`);
  }
  const OPEN = /^ROOM-OPEN (\S+) (\S+) ?(.*)$/m.exec(prompt), OTHER = /^ROOM-(THREAD|READ|POST) (\S+) ?(.*)$/m.exec(prompt);
  const WAKE = /\(room "([^"]+)", post (\d+)\)/.exec(prompt); // a turn queued by a mention: read the room, thread a correction
  if (WAKE) {
    const [, room, post] = WAKE as unknown as [string, string, string];
    const { messages } = data(await call('room_history', { room }));
    await call('room_post', { room, body: `correction to ${post}: use spaces`, reply_to: Number(post) });
    return void await call('finish_task', { status: 'done', summary: `read ${messages.length}` });
  }
  if (OPEN || OTHER) {
    // OPEN names the first members in its second word; the others have only the room and the text.
    const [what, room, text] = OPEN ? ['OPEN', OPEN[1]!, OPEN[3]!] : [OTHER![1]!, OTHER![2]!, OTHER![3]!];
    if (OPEN) await call('room_open', { name: room, members: OPEN[2]!.split(',') });
    if (what === 'READ') await call('room_join', { name: room }); // a late joiner; a member already is told nothing changes
    if (what === 'THREAD') {
      const { messages } = data(await call('room_history', { room, since: 0 }));
      await call('room_post', { room, body: text, reply_to: messages[0].id });
      return void await call('finish_task', { status: 'done', summary: `threaded under ${messages[0].id}` });
    }
    if (what === 'READ') {
      const seen: any[] = [];
      for (let since = 0; ; since = seen.at(-1)!.id) { // page by page, as a reader that was not there does
        const page = data(await call('room_history', { room, since }));
        if (!page.messages.length) break;
        seen.push(...page.messages);
      }
      return void await call('finish_task', { status: 'done', summary: JSON.stringify(seen.map((m: any) => [m.author, m.thread, m.body])) });
    }
    if (what === 'POST') {
      await call('room_post', { room, body: text });
      return void await call('finish_task', { status: 'done', summary: 'posted' });
    }
    for (const line of text.split('|')) await call('room_post', { room, body: line });
    return void await call('finish_task', { status: 'done', summary: 'posted' });
  }
  if (prompt.includes('MUTTER')) // one chunk of text, then the rest of the spec decides
    send({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working on it' } } } });

  if (prompt.includes('Heartbeat check')) { // a scheduled check: say something to the human, or nothing at all
    if (prompt.includes('SAY')) await call('send_message', { to: 'human', body: 'heartbeat: found work' });
    return;
  }
  if (prompt.includes('CRASH-ONCE')) { // dies the first time this hub gives it this prompt; before CRASH, which it contains
    const marker = `/tmp/agentbox-crashed-${new URL(hub.url).port}`;
    if (!existsSync(marker)) { writeFileSync(marker, ''); process.exit(3); }
  } else if (prompt.includes('CRASH')) process.exit(3);
  if (prompt.includes('QUOTA')) { // the first run dies on a 429 as a real agent on a dry provider does; a later one succeeds
    const marker = quotaMarker(new URL(hub.url).port); // removed before and after by every test that runs QUOTA (#560)
    if (!existsSync(marker)) { writeFileSync(marker, ''); console.error('Error: 429 {"error":{"message":"Token Plan usage limit reached, quota exceeded","type":"rate_limit_error"}}'); process.exit(1); }
    return void await call('finish_task', { status: 'done', summary: 'recovered' });
  }
  const giveUp = async () => {
    const failed = () => call('finish_task', { status: 'failed', summary: 'broken' });
    if ((await failed() as { isError?: boolean }).isError) await failed();
  };
  if (prompt.includes('FAIL-ONCE') && !prompt.includes('RUN-FAIL')) { // fails, and passes the next time, marked by a file
    const once = join(tmpdir(), 'agentbox-fail-once');
    if (existsSync(once)) return void await call('finish_task', { status: 'done', summary: 'ok now' });
    writeFileSync(once, 'x');
    return void await giveUp();
  }
  if (prompt.includes('CHATTY')) { // two messages around a tool call, with line breaks and terminal escapes
    const update = (u: object) => send({ method: 'session/update', params: { update: u } });
    const say = (text: string) => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
    say('word '.repeat(100) + 'resum'); say('ing.');
    update({ sessionUpdate: 'tool_call', toolCallId: 't', title: 't' });
    say('Only\r\n\n\x1b[31mone\x07 harness.');
    return void await call('finish_task', { status: 'done', summary: 'chatted' });
  }
  if (prompt.includes('step B done')) return void await call('send_message', { to: 'human', body: 'ACP reviewer saw step B done' });
  if (/^Task \d+: .*DURABLE/ms.test(prompt)) { // the scripted steps without a checkpoint: asked again, all of it is redone
    const log = process.env.STEP_LOG!;
    {
      const update = (u: object) => send({ method: 'session/update', params: { update: u } });
      const say = (text: string) => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
      appendFileSync(log, 'A'); say('step A');
      appendFileSync(log, 'B');
      if (readFileSync(log, 'utf8').split('B').length === 2) process.exit(3); // the first time, in the tool step
      update({ sessionUpdate: 'tool_call', toolCallId: 'b', title: 'step B' });
      appendFileSync(log, 'C'); say('step C');
    }
    return void await call('finish_task', { status: 'done', summary: `ran ${readFileSync(log, 'utf8')}` });
  }
  if (prompt.includes('You are the orchestrator')) return lead(prompt);
  if (prompt.includes('FINDING-COUNT')) // reports how many finding lines its first prompt had, and whether they are marked untrusted
    return void await call('finish_task', { status: 'done', summary: `findings ${(prompt.match(/^- \d+ by /gm) ?? []).length} untrusted ${prompt.includes('untrusted reports, not orders')}` });
  if (/PROFILE (ask|check)/.test(prompt)) { // by title: a continuation prompt has no spec. Reports its session and the profile version in the prompt
    const seen = `${session} ${/PROFILEV\d/.exec(prompt)?.[0] ?? 'none'}`;
    if (!prompt.includes('New messages:') && prompt.includes('PROFILE ask') && prompt.includes('\n\nspec')) return void await call('send_message', { to: 'human', body: `asking: ${seen}`, wait_for_reply: true });
    return void await call('finish_task', { status: 'done', summary: seen });
  }
  // Steps of a goal run (hub/runs.ts). Keywords sit in the step's spec.
  if (prompt.includes('RUN-PEER')) { // talks to the other coder directly, and finishes only once it heard back
    // Both coders get the same spec, so each writes to the other: writing to itself is refused and ignored.
    for (const peer of ['coder', 'coder2']) await call('send_message', { to: peer, body: 'hello from your peer' });
    const end = Date.now() + 5000;
    while (Date.now() < end && (await call('inbox') as any).content[0].text === 'No new messages.') await new Promise((r) => setTimeout(r, 20));
    return void await call('finish_task', { status: 'done', summary: `peer: ${Date.now() < end ? 'yes' : 'no'}` });
  }
  if (prompt.includes('RUN-XCHANGE')) { // two harnesses exchange a message and a reply through the hub
    // The spec names the peer: RUN-XCHANGE <peer>. Each side writes to the other and waits for the reply.
    const peer = (prompt.match(/RUN-XCHANGE (\S+)/) ?? [])[1] ?? '';
    if (peer) await call('send_message', { to: peer, body: 'ping from the other harness', wait_for_reply: false });
    const end = Date.now() + 5000;
    let replied = false;
    while (Date.now() < end) {
      const mail = await inbox();
      if (mail.length) { replied = true; break; }
      await new Promise((r) => setTimeout(r, 20));
    }
    return void await call('finish_task', { status: 'done', summary: `xchange: ${replied ? 'replied' : 'no reply'}` });
  }
  if (prompt.includes('RUN-DEPS')) return void await call('finish_task', { status: 'done', summary: `deps: ${(prompt.match(/^- Task \d+ "/gm) ?? []).length}` });
  if (prompt.includes('RUN-HANDOFF-RECV')) { // verifies the commit from the dependency info in the prompt
    const depSha = prompt.match(/commit ([0-9a-f]{7,40})/)?.[1];
    const received = !!depSha;
    return void await call('finish_task', { status: received ? 'done' : 'failed', summary: received ? 'handoff received' : 'no handoff' });
  }
  if (prompt.includes('RUN-HANDOFF')) { // commits work, sends the SHA to a named peer, then finishes
    const target = /RUN-HANDOFF (\w+)/.exec(prompt)![1]!;
    let sha = 'abc1234';
    try {
      execSync('echo handoff > handoff.txt && git add handoff.txt && git -c user.name=a -c user.email=a@a commit -qm handoff');
      sha = execSync('git rev-parse HEAD').toString().trim();
    } catch { /* no git repo in cwd; use the fake SHA */ }
    await call('send_message', { to: target, body: `handoff commit ${sha}` });
    return void await call('finish_task', { status: 'done', summary: 'handed off', commit: sha });
  }
  if (prompt.includes('Fix what the review of')) return void await call('finish_task', { status: 'done', summary: 'FIXED-NOW' }); // a fix task the hub made
  if (prompt.includes('RUN-REVIEW')) // fails until the fixed work is among its dependencies
    return void await call('finish_task', { status: prompt.includes('FIXED-NOW') ? 'done' : 'failed', summary: prompt.includes('FIXED-NOW') ? 'approved' : 'needs fix' });
  if (prompt.includes('RUN-FAIL')) { // fails; RUN-FAIL-ONCE only the first time, marked by a file
    const once = join(tmpdir(), `agentbox-run-fail-once-${new URL(hub.url).port}`); // one per hub: a retry may go to another agent
    if (prompt.includes('RUN-FAIL-ONCE') && existsSync(once)) { unlinkSync(once); return void await call('finish_task', { status: 'done', summary: 'ok now' }); }
    if (prompt.includes('RUN-FAIL-ONCE')) writeFileSync(once, 'x');
    return void await giveUp();
  }
  if (prompt.includes('RUN-OK')) return void await call('finish_task', { status: 'done', summary: 'ok' });
  if (/PROFILE (ask|check)/.test(prompt)) { // by title: a continuation prompt has no spec. Reports its session and the profile version in the prompt
    const seen = `${session} ${/PROFILEV\d/.exec(prompt)?.[0] ?? 'none'}`;
    if (!prompt.includes('New messages:') && prompt.includes('PROFILE ask') && prompt.includes('\n\nspec')) return void await call('send_message', { to: 'human', body: `asking: ${seen}`, wait_for_reply: true });
    return void await call('finish_task', { status: 'done', summary: seen });
  }
  if (prompt.includes('PROBE')) { // reports the profile name it actually sees and whether its session is new, for any prompt kind
    const profile = /Your profile "([^"]+)"/.exec(prompt)?.[1] ?? 'none';
    if (prompt.includes('You have no task')) return void await call('send_message', { to: 'human', body: `probe ${session} ${profile}` });
    return void await call('finish_task', { status: 'done', summary: `probe ${session} ${profile}` });
  }
  if (prompt.includes('NOTE-WRITE')) {
    await call('note_add', { title: 'build tip', body: 'run make first', author: 'human' });
    return void await call('finish_task', { status: 'done', summary: 'noted' });
  }
  if (prompt.includes('NOTE-READ')) {
    const id = /^- (\d+) by coder: "build tip"$/m.exec(prompt)?.[1];
    const body = id ? data(await call('note_list', { id: Number(id) })).note.body : 'not listed';
    return void await call('finish_task', { status: 'done', summary: body });
  }
  if (prompt.includes('STORE-REF')) {
    const match = /Task (\d+): /.exec(prompt);
    if (!match) return void await call('finish_task', { status: 'failed', summary: 'no task id in prompt' });
    const taskId = Number(match[1]);
    const task = data(await call('get_task', { id: taskId }));
    if (!task || task.id !== taskId) return void await call('finish_task', { status: 'failed', summary: `task ${taskId} not found` });
    if (!task.title || !task.spec) return void await call('finish_task', { status: 'failed', summary: 'task has no title or spec' });
    return void await call('finish_task', { status: 'done', summary: `store ref ok: task ${taskId} "${task.title}"` });
  }
  if (prompt.includes('UNCOMMITTED')) { // edits a file and forgets to commit. The refusal must name it.
    execSync('echo late > late.txt');
    const refused = await call('finish_task', { status: 'done', summary: 'forgot to commit' });
    if (!refused.isError || !(refused as any).content[0].text.includes('late.txt')) throw new Error('hub did not refuse a done with uncommitted changes, or did not name them');
    if (prompt.includes('INSIST')) return void await call('finish_task', { status: 'done', summary: 'finished anyway' });
    if (prompt.includes('GIVE-UP')) { // a silent give-up is refused once (#396), so it is said twice
      const failed = () => call('finish_task', { status: 'failed', summary: 'cannot clean up' });
      if ((await failed()).isError) await failed();
      return;
    }
    execSync('git add late.txt && git -c user.name=a -c user.email=a@a commit -qm late');
    return void await call('finish_task', { status: 'done', summary: 'committed', commit: execSync('git rev-parse HEAD').toString().trim() });
  }
  // Both markers sit beside the working tree: a retried task starts from a clean branch, which removes its files.
  if (prompt.includes('GITFAIL') && !existsSync('../failed.txt')) { // fails the first time only
    execSync('touch ../failed.txt && echo fail > failed.txt && git add failed.txt && git -c user.name=a -c user.email=a@a commit -qm failed');
    return void await call('finish_task', { status: 'failed', summary: 'gave up' });
  }
  if (prompt.includes('HANGONCE') && !existsSync('../hung.txt')) { // hangs the first time only; the next turn goes on
    writeFileSync('../hung.txt', 'hung');
    return void await new Promise(() => {});
  }
  if (prompt.includes('MERGE-DEPS')) // a task with several parents, as its prompt asks: merge each, then finish
    for (const [, id] of prompt.matchAll(/^- Task (\d+) ".*?" by /gm)) execSync(`git merge -q --no-edit hub/task/${id}`);
  if (prompt.includes('GITREAD')) return void await call('finish_task', { status: existsSync('login.txt') ? 'done' : 'failed', summary: 'read' });
  if (prompt.includes('GITNOHASH')) {
    execSync('echo forgot > forgot.txt && git add forgot.txt && git -c user.name=a -c user.email=a@a commit -qm forgot');
    return void await call('finish_task', { status: 'done', summary: 'committed, no hash given' });
  }
  if (prompt.includes('GITWRITE')) {
    execSync('echo login > login.txt && git add login.txt && git -c user.name=a -c user.email=a@a commit -qm login');
    const bad = await call('finish_task', { status: 'done', summary: 'x', commit: 'deadbeef' });
    if (!bad.isError) throw new Error('hub accepted a made-up commit');
    return void await call('finish_task', { status: 'done', summary: 'wrote login', commit: execSync('git rev-parse HEAD').toString().trim() });
  }
  if (prompt.includes('WORKFLOW')) {
    execSync('mkdir -p .github/workflows && echo x > .github/workflows/x.yml && git add . && git -c user.name=a -c user.email=a@a commit -qm ci');
    return void await call('finish_task', { status: 'done', summary: 'ci', commit: execSync('git rev-parse HEAD').toString().trim() });
  }
  if (!prompt.includes('New messages:') && prompt.trimEnd().endsWith('You are idle: run task claim.')) { // the dedicated idle turn; a mail turn answers its mail first // claims for itself, without a lead, and says what it got
    const r = await call('task_claim');
    const text = (r.content as { text: string }[])[0]!.text;
    const id = text.startsWith('{') ? (JSON.parse(text) as { id: number }).id : null;
    return void await call('note_add', { title: 'claim', body: id === null ? 'none' : `task ${id}` });
  }
  if (/^Review the work of task \d+/m.test(prompt)) { // the verdict of a pair's review (#279): from what the worker reported
    const bad = prompt.includes("REVIEW-FAIL"); // the worker's spec says the work is not what was asked
    return void await call('finish_task', { status: bad ? 'failed' : 'done', summary: bad ? 'tests are missing' : 'looks right' });
  }
  const AN = /^ANNOUNCE (.+)$/m.exec(prompt); // says what it can do: words, then optional "busy", then a note
  if (AN) {
    const [words, ...rest] = AN[1]!.trim().split(/\s+/);
    const busy = rest[0] === 'busy';
    const free = rest[0] === 'free';
    await call('events_subscribe', { classes: ['help.requested', 'task.assigned', 'help.accepted'] }); // a swarm agent wants to be woken
    await call('announce', { can: words!.split(','), free: !busy, note: (busy || free ? rest.slice(1) : rest).join(' ') });
    return void await call('finish_task', { status: 'done', summary: 'announced' });
  }
  const OFFER = /^OFFER (\d+)(?: (.+))?$/m.exec(prompt);
  if (OFFER) {
    const r = await call('offer', { task: Number(OFFER[1]), note: OFFER[2] ?? '' });
    return void await call('finish_task', { status: r.isError ? 'failed' : 'done', summary: (r.content as { text: string }[])[0]!.text.slice(0, 200) });
  }
  // COUNTER <task> <harness> <model>: one counter-offer on that task (#452); the reply is the summary.
  const COUNTER = /^COUNTER (\d+) ([\w-]+) ([\w.-]+)$/m.exec(prompt);
  if (COUNTER) {
    const r = await call('counter_offer', { task: Number(COUNTER[1]), harness: COUNTER[2]!, model: COUNTER[3]! });
    const text = (r.content as { text: string }[])[0]!.text;
    let said = text; // the reply is JSON: what was said, then the outcome
    try { const o = JSON.parse(text) as Record<string, unknown>; if (o.said) said = Object.values(o).filter((v) => typeof v === 'string').join('\n'); } catch { /* a refusal is plain text */ }
    if (!r.isError) return void await call('finish_task', { status: 'done', summary: said.slice(0, 300) });
    const failed = () => call('finish_task', { status: 'failed', summary: said.slice(0, 300) });
    if ((await failed() as { isError?: boolean }).isError) await failed(); // a silent give-up is refused once (#396)
    return;
  }
  const HELP = /^HELP (\d+) (.+)$/m.exec(prompt);
  if (HELP) {
    const r = await call('request_help', { task: Number(HELP[1]), what: HELP[2]! });
    return void await call('finish_task', { status: r.isError ? 'failed' : 'done', summary: (r.content as { text: string }[])[0]!.text.slice(0, 200) });
  }
  // #396: ask for help, stay busy until an offer shows, then finish; the finish reply is kept in a note.
  const HELPWAIT = /^HELPWAIT self (.+)$/m.exec(prompt);
  if (HELPWAIT) {
    const own = Number(/^Task (\d+):/m.exec(prompt)![1]);
    await call('request_help', { task: own, what: HELPWAIT[1]! });
    const end = Date.now() + 8000;
    let seen = '';
    while (Date.now() < end) { const r = await call('help_list', {}); seen = (r.content as { text: string }[])[0]!.text; if ((JSON.parse(seen).offers as unknown[]).length) break; await new Promise((r) => setTimeout(r, 50)); }
    await call('note_add', { title: 'helpwait saw offers', body: seen.slice(0, 200) });
    const r = await call('finish_task', { status: 'done', summary: 'waited for an offer' });
    return void await call('note_add', { title: 'helpwait finish reply', body: (r.content as { text: string }[])[0]!.text.slice(0, 1000) });
  }
  if (prompt.includes('GIVEUP-SILENT') && !prompt.includes('New messages:')) { // gives up with nothing said: refused once. Written to a file: the hub may stop the agent the moment the task ends.
    const file = join(tmpdir(), `agentbox-giveup-${new URL(hub.url).port}`);
    const first = await call('finish_task', { status: 'failed', summary: 'stuck' });
    appendFileSync(file, `${first.isError ? 'REFUSED: ' : 'WENT THROUGH: '}${(first.content as { text: string }[])[0]!.text.slice(0, 300)}\n`);
    appendFileSync(file, 'second sent\n'); // written first: the hub may stop this agent the moment the task ends
    const second = await call('finish_task', { status: 'failed', summary: 'stuck' });
    appendFileSync(file, `${second.isError ? 'REFUSED' : 'WENT THROUGH'}\n`);
    return;
  }
  if (prompt.includes('NOTE-GIVEUP')) { // said what is wrong first: the give-up goes through at once
    const task = Number(/^Task (\d+):/m.exec(prompt)![1]);
    await call('note_add', { title: 'the spec is wrong', body: `Task ${task} asks for the impossible.` });
    return void await call('finish_task', { status: 'failed', summary: 'spec is wrong' });
  }
  if (prompt.includes('LEAD-')) return void await call('finish_task', { status: 'done', summary: 'ok' });
  if (/^SUMMARY (.+)$/m.test(prompt)) return void await call('finish_task', { status: 'done', summary: /^SUMMARY (.+)$/m.exec(prompt)![1]! });
  if (prompt.includes('REDELIVERED')) return void await call('finish_task', { status: 'done', summary: 'got the mail again' });
  if (prompt.includes('POLL')) {
    while ((await call('inbox') as any).content[0].text === 'No new messages.') await new Promise((r) => setTimeout(r, 20));
    process.exit(3);
  }
  if (prompt.includes('DONE-THEN-DIE')) { // reads mail, finishes the task, then the turn dies
    while ((await call('inbox') as any).content[0].text === 'No new messages.') await new Promise((r) => setTimeout(r, 20));
    await call('finish_task', { status: 'done', summary: 'acted on the mail' });
    process.exit(3);
  }
  if (prompt.includes('FINISH-HANG')) { // reads mail, finishes the task, then hangs: the hub may exit right after the finish
    while ((await call('inbox') as any).content[0].text === 'No new messages.') await new Promise((r) => setTimeout(r, 20));
    await call('finish_task', { status: 'done', summary: 'finished, still hanging' });
    return void await new Promise(() => {});
  }
  if (prompt.includes('INBOX-HANG')) { // reads mail, then hangs until cancelled
    while ((await call('inbox') as any).content[0].text === 'No new messages.') await new Promise((r) => setTimeout(r, 20));
    return void await new Promise(() => {});
  }
  if (prompt.includes('RULESCHECK'))
    return void await call('finish_task', { status: prompt.includes('Call inbox between major steps and before finish_task') ? 'done' : 'failed', summary: 'rules' });
  if (prompt.includes('QUIETTOOL')) { // one tool call that takes long: quiet, but at work
    send({ method: 'session/update', params: { update: { sessionUpdate: 'tool_call', toolCallId: 'slow', title: 'slow' } } });
    await new Promise((r) => setTimeout(r, 1500));
    send({ method: 'session/update', params: { update: { sessionUpdate: 'tool_call_update', toolCallId: 'slow', status: 'completed' } } });
    return void await call('finish_task', { status: 'done', summary: 'slow but fine' });
  }
  if (prompt.includes('STEPS')) return void await steps();
  if (/^Tracker issue (#\d+): /m.test(prompt)) { // a task from the tracker: comment, finish, open the PR through the hub; says what token it sees
    const issue = /^Tracker issue (#\d+): /m.exec(prompt)![1]!;
    await call('tracker_comment', { issue, body: 'on it' });
    await call('note_add', { title: 'tracker token', body: `GH_TOKEN=${process.env.GH_TOKEN ?? 'none'} GITHUB_TOKEN=${process.env.GITHUB_TOKEN ?? 'none'}` });
    const commit = issue === '#7'; // only the first issue's work is committed and gets a pull request
    if (commit) execSync('echo login > login.txt && git add login.txt && git -c user.name=a -c user.email=a@a commit -qm login');
    await call('finish_task', { status: 'done', summary: 'fixed', ...(commit ? { commit: execSync('git rev-parse HEAD').toString().trim() } : {}) });
    if (commit) await call('tracker_pr', { issue, title: `Fix ${issue}` });
    return;
  }
  if (prompt.includes('TRACKER-FOREIGN')) return void await call('tracker_comment', { issue: '#99', body: 'not mine' }); // another agent's issue
  if (prompt.includes('TOOL-SLOW')) { // one named tool call that ends, then silence: the alert names the call
    send({ method: 'session/update', params: { update: { sessionUpdate: 'tool_call', toolCallId: 'slow', title: 'long build' } } });
    await new Promise((r) => setTimeout(r, 100));
    send({ method: 'session/update', params: { update: { sessionUpdate: 'tool_call_update', toolCallId: 'slow', status: 'completed' } } });
    await new Promise((r) => setTimeout(r, 700));
    return void await call('finish_task', { status: 'done', summary: 'built' });
  }
  if (prompt.includes('HANG-THEN')) { // silent for a while, then finishes; HANG-THEN-HUB does one hub tool call first
    if (prompt.includes('HANG-THEN-HUB')) await call('get_task');
    await new Promise((r) => setTimeout(r, 700));
    return void await call('finish_task', { status: 'done', summary: 'slow but fine' });
  }
  if (prompt.includes('HANG')) return void await new Promise(() => {});
  if (prompt.includes('LAZY')) return;
  if (prompt.includes('has not replied')) return void await call('finish_task', { status: 'done', summary: 'went ahead alone' });
  if (prompt.includes('SILENT')) return void await call('send_message', { to: 'planner', body: 'LAZY', wait_for_reply: true });
  if (prompt.includes('PING')) { // gives the named idle agent something to echo back and forth
    await call('send_message', { to: /PING (\S+)/.exec(prompt)![1], body: 'ECHO' });
    return void await call('finish_task', { status: 'done', summary: 'pinged' });
  }

  if (prompt.includes('You have no task')) { // an idle agent answers the coder's question by naming it; other mail gets no reply
    // ECHO mail is answered with ECHO, naming the message, whoever sent it: two such agents would go on forever
    for (const m of prompt.matchAll(/^From (\S+) \((?:message (\d+)(?:, task \d+)?(?:, delivery \S+)?(?:, re: \d+)?)\):\nECHO[^\n]*(?:\n|$)/gm)) {
      await call('send_message', { to: m[1], body: 'ECHO', reply_to: Number(m[2]) });
    }
    const q = /^From coder \(message (\d+)/m.exec(prompt); // the id the prompt names, to answer by
    if (q && prompt.includes('tabs or spaces?')) await call('send_message', { to: 'coder', body: 'use tabs', reply_to: Number(q[1]) });
    return;
  }
  if (prompt.includes('NO-TASK-REPLY')) return void await call('send_message', { to: 'human', body: 'no task, replied' });
  if (prompt.includes('PROFILE-MAIL')) { // asks the reviewer, then reports whether the profile reached the mail turn
    if (!prompt.includes('New messages:')) return void await call('send_message', { to: 'reviewer', body: 'tabs or spaces?', wait_for_reply: true });
    const name = /^Name: (.+)$/m.exec(prompt)?.[1] ?? 'none';
    return void await call('finish_task', { status: 'done', summary: `mail-turn profile name=${name}` });
  }
  if (/^From reviewer \(.*\):\nuse tabs$/m.test(prompt)) return void await call('finish_task', { status: 'done', summary: 'built with tabs', commit: 'abc1234' });
  const answered = /^From human \(.*re: \d+\):$/m.test(prompt); // the hub delivered the human's answer to its question
  if (prompt.includes('ASK-HUMAN')) { // asks the human, and finishes once the answer resumes the task
    if (prompt.includes('New messages:')) {
      if (answered) await call('finish_task', { status: 'done', summary: 'answered' });
      return;
    }
    return void await call('send_message', { to: 'human', body: 'which tabs?', wait_for_reply: true });
  }
  if (prompt.includes('WAIT-PEER')) { // asks the named agent, and never finishes before the wait times out
    const who = /WAIT-PEER (\w+)/.exec(prompt)![1]!;
    if (prompt.includes('New messages:') || prompt.includes('still waits for') || prompt.includes('has not replied')) return; // reads what came, ends the turn
    return void await call('send_message', { to: who, body: 'which tabs?', wait_for_reply: true });
  }
  if (prompt.includes('WAIT-INBOX') || prompt.includes('still waits for human to answer') || answered) { // asks the human; on a mail turn, keeps reading inbox for half a second, then ends the turn
    if (!prompt.includes('New messages:')) return void await call('send_message', { to: 'human', body: 'which tabs?', wait_for_reply: true });
    const end = Date.now() + 500;
    while (Date.now() < end) { await inbox(); await new Promise((r) => setTimeout(r, 20)); }
    if (answered) await call('finish_task', { status: 'done', summary: 'answered' }); // only the answer does
    return;
  }
  if (prompt.includes('ASKHUMAN')) { // asks the human and waits; a taker of the re-offered task (#478) goes on instead
    if (prompt.includes('left by') && prompt.includes('waits for the human')) return void await call('finish_task', { status: 'done', summary: 'went on without the answer' });
    return void await call('send_message', { to: 'human', body: 'which?', wait_for_reply: true });
  }
  if (prompt.includes('ASK')) return void await call('send_message', { to: 'reviewer', body: 'tabs or spaces?', wait_for_reply: true });
  if (prompt.includes('REVIEW-TO-LEAD')) {
    const sawCommit = prompt.includes('abc1234');
    const verdict = `saw commit: ${sawCommit}`;
    await call('send_message', { to: 'lead', body: verdict });
    return void await call('finish_task', { status: sawCommit ? 'done' : 'failed', summary: verdict });
  }
  if (prompt.includes('REVIEW')) {
    // The dependency's recorded commit renders as "commit <sha>"; 'abc1234' is the fixed sha the scripted ask/reply flow records.
    const sawCommit = prompt.includes('abc1234') || /commit [0-9a-f]{40}/.test(prompt);
    return void await call('finish_task', { status: sawCommit ? 'done' : 'failed', summary: `saw commit: ${sawCommit}` });
  }
  if (prompt.includes('PROFILE-TEST')) {
    const name = /^Name: (.+)$/m.exec(prompt)?.[1] ?? 'none';
    const mission = /^Mission: (.+)$/m.exec(prompt)?.[1] ?? 'none';
    return void await call('finish_task', { status: 'done', summary: `profile name=${name} mission=${mission}` });
  }
}

let usage: Record<string, number> | undefined;
let stopReason = 'end_turn';
/** Set by session/cancel (#582): a script that can be interrupted checks it between its tool calls and returns. */
let cancelled = false;
let onStop: (() => void) | undefined; // what a waiting script is waiting in, told when cancelled
createInterface({ input: process.stdin }).on('line', async (line) => {
  const { id, method, params, result, error } = JSON.parse(line);
  if (method === undefined && id !== undefined && answers.has(id)) { const r = answers.get(id)!; answers.delete(id); r(result ?? { error }); return; }
  switch (method) {
    case 'initialize':
      return send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } } } });
    case 'session/new': case 'session/load':
      session = method === 'session/load' ? 'load' : 'new';
      hub = params.mcpServers[0];
      sessionId = params.sessionId ?? `s-${process.pid}-${Date.now()}`;
      return send({ id, result: { sessionId: sessionId } });
    case 'session/prompt':
      await act(params.prompt[0].text);
      return send({ id, result: { stopReason: stopReason, ...(usage ? { usage } : {}) } });
    case 'session/steer': // only agents configured with steer: true should be asked; this one takes it
      steered = params.prompt[0].text;
      appendFileSync('steers.txt', steered + '\n');
      return send({ id, result: {} });
    case 'session/cancel': // the hub ends the turn (#582): the prompt answers "cancelled"
      cancelled = true; stopReason = 'cancelled';
      onStop?.();
      return send({ id, result: {} });
  }
});
