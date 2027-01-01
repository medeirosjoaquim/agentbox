// The mainframe demo (#578, AMP-6): boots the mainframe (#575) against a scripted team (scripts/mainframe-roles.ts),
// gives the supervisor a request, and prints every event as it happens (the blinkenlights stream of #579). At the end
// it writes a run report: what worked, the timings, the tokens and the gaps.
//
//   node scripts/mainframe-demo.ts [--out docs/reports/mainframe-demo.md] [--work DIR] [--seconds 60] [--quiet]
//
// No VM, key or network: the members run on this host as scripted ACP agents, in workspaces of their own.
import { createServer, type AddressInfo } from 'node:net';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseConfig, type AgentConfig, type HubConfig } from '../hub/config.ts';
import { Fleet } from '../hub/fleet.ts';
import { MAINFRAME, bootMainframe, mainframeAgents, mainframeProfiles } from '../hub/mainframe.ts';
import { Scheduler } from '../hub/scheduler.ts';
import { startServer } from '../hub/server.ts';
import { Bots } from '../hub/bots.ts';
import { Store } from '../hub/store.ts';
import { Tokens } from '../hub/tokens.ts';

const ROLES = [process.execPath, fileURLToPath(new URL('./mainframe-roles.ts', import.meta.url))];
const args = process.argv.slice(2);
const opt = (flag: string) => { const i = args.indexOf(flag); return i === -1 ? undefined : args[i + 1]; };
const out = opt('--out') ?? fileURLToPath(new URL('../docs/reports/mainframe-demo.md', import.meta.url));
const seconds = Number(opt('--seconds') ?? 60);
const quiet = args.includes('--quiet');
const work = opt('--work') ?? mkdtempSync(join(tmpdir(), 'mainframe-demo-'));

async function freePort() {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await new Promise<void>((r) => probe.once('listening', r));
  const { port } = probe.address() as AddressInfo;
  probe.close();
  return port;
}
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const say = (line: string) => { if (!quiet) console.log(line); };
const ms = (n: number) => `${(n / 1000).toFixed(1)} s`;

// --- boot ---
mkdirSync(work, { recursive: true });
const root = join(work, 'workspaces');
const base = parseConfig({ agents: [{ name: 'boot', kind: 'custom', command: ROLES, role: 'boot', runner: 'local', cwd: work }], workspace: { root } });
const db = join(work, 'hub.db');
const store = new Store(db);
const booted = await bootMainframe(base, store, { command: ROLES, root });
// Scripted ACP members stand in for the pi-durable workers (#513), which need a real agent behind them.
const agents = booted.agents.map((a) => ({ ...a, durable: false })) as AgentConfig[];
const cfg: HubConfig = parseConfig({
  port: await freePort(), db, tickMs: 50, maxAttempts: 1, idleStopMs: 0, maxTurnsPerHour: 10_000,
  workspace: { root }, agents, profiles: mainframeProfiles(),
} as Record<string, unknown>);
const tokens = new Tokens(cfg.agents.map((a) => a.name));
const bots = new Bots();
const scheduler = new Scheduler(cfg, store, tokens);
const fleet = new Fleet(cfg, store, tokens, scheduler);
const http = await startServer({ cfg, store, tokens, scheduler, fleet, bots });
scheduler.start();

// --- the stream: every event, in order, with its sequence number ---
let seq = 0;
const lines: string[] = [];
let printing: NodeJS.Timeout | undefined;
const print = () => {
  for (const e of store.eventsAfter(seq, 500)) {
    seq = e.seq;
    const line = `[${String(e.seq).padStart(4)}] ${new Date(e.at).toISOString().slice(11, 23)} ${e.kind.padEnd(12)} ${(e.agent ?? '-').padEnd(22)} ${e.summary.replace(/\s+/g, ' ').slice(0, 110)}`;
    lines.push(line);
    say(line);
  }
};
printing = setInterval(print, 100);

// --- the run ---
const t0 = Date.now();
const at = () => ms(Date.now() - t0);
const checks: { ok: boolean; what: string }[] = [];
const check = (ok: boolean, what: string) => { checks.push({ ok, what }); say(`${ok ? 'ok  ' : 'FAIL'} ${what}`); };
const goalAt = Date.now();
let doneAt = goalAt;
try {
  const team = store.teamByName(MAINFRAME.team)!;
  check(team.lead === 'mainframe-supervisor' && store.teamMembers(team.id).length === 8, `boot: team "${MAINFRAME.team}" with the supervisor as lead and 8 members (${at()})`);
  check(Object.keys(MAINFRAME.channels).every((c) => (store.room(c)?.members.length ?? 0) >= 3), `boot: the three channels with their members`);
  check(booted.workspaces.length === 8, `boot: a workspace for each member under ${root}`);

  store.send({ from: 'human', to: 'mainframe-supervisor', body: `GOAL: write a greeting in three parts`, taskId: null });
  const deadline = Date.now() + seconds * 1000;
  const tasks = () => store.tasks();
  while (tasks().filter((t) => t.status === 'done').length < 3 && Date.now() < deadline) await sleep(100);
  doneAt = Date.now();
  const done = tasks().filter((t) => t.status === 'done');
  check(done.length === 3, `work: 3 of 3 tasks done by the batch roles, ${done.map((t) => `${t.owner}:${t.summary}`).join(', ')} (request to all done: ${ms(doneAt - goalAt)})`);
  check(done.every((t) => /^mainframe-batch-[123]$/.test(t.owner ?? '')), 'work: each task was done by a batch role');
  check([...done].sort((x, y) => x.id - y.id).every((t, i) => t.owner === `mainframe-batch-${i + 1}`), 'work: one task per batch role, as the split meant');

  store.send({ from: 'human', to: 'mainframe-watchdog', body: 'final check: spend and stalls.', taskId: null });
  for (let i = 0; i < 50 && !store.recentMessages().some((m) => m.sender === 'mainframe-io' && m.recipient === 'human'); i++) await sleep(100);
  for (let i = 0; i < 30 && !store.history('ch:ops-alerts', 'mainframe-supervisor').some((m) => /final|done, 0 open|3 done/.test(m.body)); i++) await sleep(100);
  await sleep(300);

  const posts = (room: string) => store.history(room, 'mainframe-supervisor', 0, 1000); // a member of every channel reads it
  const ops = posts('ch:ops-alerts'), compute = posts('ch:batch-compute'), architects = posts('ch:architects');
  check(compute.some((m) => /split "write a greeting in three parts" into tasks/.test(m.body)) && compute.filter((m) => /task \d+ done/.test(m.body)).length === 3,
    `channels: ch:batch-compute has the split and three done posts (${compute.length} posts)`);
  check(architects.length > 0, `channels: ch:architects has the plan (${architects.length} posts)`);
  check(ops.length >= 1 && ops.some((m) => /watchdog: \d+ done, \d+ open, \d+ stalled/.test(m.body)), `watchdog: ch:ops-alerts carries its checks (${ops.length} posts)`);
  const toHuman = store.recentMessages().filter((m) => m.sender === 'mainframe-io' && m.recipient === 'human');
  check(toHuman.length === 1 && /^io: the supervisor split/.test(toHuman[0]!.body), `io: the human was told, by io alone (${toHuman.map((m) => m.body).join(' | ')})`);
  check(!store.recentMessages().some((m) => m.recipient === 'human' && m.sender.startsWith('mainframe-') && m.sender !== 'mainframe-io'), 'permissions: no role but io wrote to the human');
  const files = [1, 2, 3].map((n) => join(root, `mainframe-batch-${n}`, `part-${n}.txt`));
  check(files.every((f) => existsSync(f)), 'workspaces: part-1..3.txt written in the batch roles\' workspaces');
} finally {
  clearInterval(printing);
  print();
  await scheduler.stop().catch(() => {});
  http.closeAllConnections(); http.close();
}

// --- the report ---
const events = store.eventsAfter(0, 100_000);
const calls = store.calls();
const tokensTotal = calls.reduce((t, c) => t + c.tokens_in + c.tokens_out, 0);
const passed = checks.filter((c) => c.ok).length;
const report = `# Mainframe demo run report

Generated by \`node scripts/mainframe-demo.ts\` on ${new Date().toISOString()} from ${work}.
A scripted team (scripts/mainframe-roles.ts) stands in for pi-durable workers (#513); no VM, key or network.

## What worked

${passed} of ${checks.length} checks passed.

| | check |
|---|---|
${checks.map((c) => `| ${c.ok ? 'ok' : 'FAIL'} | ${c.what} |`).join('\n')}

## Timings

- boot (team, channels, workspaces, hub): ${at()} after the script started
- request to three tasks done: ${ms(doneAt - goalAt)}
- whole run: ${ms(Date.now() - t0)}

## Tokens and cost

${calls.length === 0 ? 'No metered calls: the scripted members make none, so tokens and cost are unknown, not zero. A run with real workers is metered (#320, #393) and reported by `agentbox report`.' : `${calls.length} metered calls, ${tokensTotal} tokens, $${calls.reduce((t, c) => t + (c.cost_usd ?? 0), 0).toFixed(6)}.`}

## Gaps

- AMP-1 and AMP-2 (#573, #574) are not on dev yet: the channels here are the coordination rooms (#356) with the fan-out of #581, and the comms tools are the hub's room tools.
- The members are scripted ACP agents, not pi-durable workers; nothing here proves the durable runtime.
- No VM: the roles run on the host under \`runner: local\`, so isolation is not shown.
- The storage and net roles stand by in this demo; nothing is asked of them.
- Spend and stall checks are read from \`status\` and \`board\`; the watchdog's pause (#572 item 4) is not exercised.

## The stream (${events.length} events)

\`\`\`
${lines.slice(0, 400).join('\n')}
\`\`\`
`;
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, report);
say(`\n${passed} of ${checks.length} checks passed; report: ${out}`);
if (opt('--work') === undefined) rmSync(work, { recursive: true, force: true });
process.exit(passed === checks.length ? 0 : 1);
