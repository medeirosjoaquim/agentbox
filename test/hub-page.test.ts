// The human's page (#398): waiting on you, stuck or over quota, in flight, each row with its action; and the nudge
// on a human wait.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { board, boardText } from '../hub/board.ts';
import { pageText, type Page } from '../hub/page.ts';
import { buildReport } from '../hub/report.ts';
import { operator } from '../hub/operator.ts';
import { assert, test, finishFile, agent, led, clock, freePort, hub, until, client, humanClient } from './hub-helpers.ts';

test('page: one agent waiting on the human, one paused by the hourly cap and one finished task show as three rows with their actions; a reply from the page resumes the waiting agent', async () => {
  const { cfg, store, tokens, scheduler } = await hub({ ...led, agents: [agent('coder'), agent('reviewer')], maxTurnsPerHour: 3 });
  // The reviewer at its hourly cap: three tasks done are its three turns of the hour, so it is paused afterwards.
  const sums = [1, 2, 3].map((i) => store.createTask({ title: `sum${i}`, spec: 'LEAD-ok', role: 'reviewer', createdBy: 'human' }));
  await until(() => sums.every((id) => store.task(id)!.status === 'done'));
  const done = sums[0]!;
  const ask = store.createTask({ title: 'decide', spec: 'ASKHUMAN', role: 'coder', createdBy: 'human' });
  await until(() => store.task(ask)!.status === 'waiting'); // the coder asks the human and waits
  await until(() => scheduler.progress().find((p) => p.name === 'reviewer')!.state === 'paused (hourly limit)');
  const page = (await operator(cfg, 'page', {})) as unknown as Page;
  assert.deepEqual(page.counts, { waiting: 1, stuck: 1, inflight: 1 });
  assert.match(page.waiting[0]!.text, /^coder: task \d+ "decide" waits \d+s for your answer to: which\?$/);
  assert.deepEqual(page.waiting[0]!.action, { tool: 'send_message', label: 'Reply', args: { to: 'coder', reply_to: store.task(ask)!.waiting_for, body: '' }, command: `npm run cli -- send coder --reply ${store.task(ask)!.waiting_for} <text>` });
  assert.match(page.stuck[0]!.text, /^reviewer: paused \(hourly limit\)$/);
  assert.deepEqual({ tool: page.stuck[0]!.action!.tool, args: page.stuck[0]!.action!.args }, { tool: 'resume_agent', args: { name: 'reviewer' } });
  assert.match(page.inflight[0]!.text, new RegExp(`^task ${ask} "decide": coder, waiting for human$`));
  assert.match(page.inflight.find((r) => r.text.startsWith(`task ${done}`))!.text, /^task 1 "sum1": done: ok$/);
  assert.match(page.header[1]!, /^Tasks: 1 open \(0 unowned, 1 claimed, 0 stalled\)\.$/);
  // The page agrees with status and the board on every count: both come from the same progress and tasks.
  // `status` is the lead's tool on dev; the page is the human's. Both read the same progress and tasks.
  const c = await client(cfg.port, tokens.of('orchestrator-fake'));
  const status = JSON.parse(((await c.callTool({ name: 'status', arguments: {} })).content as { text: string }[])[0]!.text) as { agents: { name: string; state: string; task: number | null }[] };
  assert.equal(status.agents.filter((a) => /^paused/.test(a.state)).length, page.counts.stuck);
  assert.equal(status.agents.filter((a) => a.task !== null).length, page.counts.inflight);
  await c.close();
  const b = board(store, scheduler.progress().map(({ name, role, state }) => ({ name, role, state })), Object.keys(cfg.harnesses), { stalledMs: cfg.turnTimeoutMs, notes: 0, humanNudgeMs: cfg.humanNudgeMs });
  assert.deepEqual([b.counts.unowned, b.counts.claimed, b.counts.stalled], [0, 1, 0]);
  // The human's page tool carries the same rows as data and as text.
  const file = join(mkdtempSync(join(tmpdir(), 'page-')), 'hub.config.json');
  writeFileSync(file, JSON.stringify({ ...led, port: cfg.port, db: cfg.db, agents: [agent('coder'), agent('reviewer')] }));
  const human = await humanClient(file);
  const r = await human.call('page');
  assert.ok(!r.error, r.text);
  const text = r.text;
  assert.ok(text.split('\n').length < 20, text);
  assert.match(text, /Waiting on you \(1\):\n {2}coder: task \d+ "decide" waits \d+s for your answer to: which\? {2}\[npm run cli -- send coder --reply \d+ <text>\]/);
  // Reply from the page: the same call a client makes for the row's action resumes the waiting agent.
  const q = store.task(ask)!.waiting_for!; // read before the reply, which ends the wait and clears it
  const reply = await human.call('send_message', { ...page.waiting[0]!.action!.args, body: 'yes' }); // the row's action, with the human's words
  assert.ok(!reply.error, reply.text);
  await human.close();
  assert.equal(store.recentMessages().filter((m) => m.recipient === 'coder' && m.reply_to === q).length, 1); // sent through the real path
  await until(() => store.task(ask)!.status !== 'waiting');
  await until(() => store.task(ask)!.status === 'done');
  const after = (await operator(cfg, 'page', {})) as unknown as Page;
  assert.deepEqual(after.counts, { waiting: 0, stuck: 1, inflight: 0 });
});

test('a human wait of 16 minutes is put before the human once more in the inbox and on the board; at 61 minutes the run counts one human intervention', async () => {
  const c = clock();
  const { cfg, store, scheduler } = await hub({ ...led, agents: [agent('coder')] }, c.now);
  const ask = store.createTask({ title: 'decide', spec: 'ASKHUMAN', role: 'coder', createdBy: 'human' });
  await until(() => store.task(ask)!.status === 'waiting');
  const q = store.task(ask)!.waiting_for!;
  const nudges = () => store.recentMessages(500).filter((m) => m.recipient === 'human' && m.sender === 'hub' && /has waited \d+m for your answer to message \d+\. Reply:/.test(m.body) /* the nudge only, not the escalation (#478) */);
  c.advance(14 * 60_000);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(nudges().length, 0); // not yet
  const b = () => boardText(board(store, scheduler.progress().map(({ name, role, state }) => ({ name, role, state })), Object.keys(cfg.harnesses), { stalledMs: cfg.turnTimeoutMs, notes: 0, humanNudgeMs: cfg.humanNudgeMs }, c.now()));
  assert.doesNotMatch(b(), /nudged/);
  c.advance(2 * 60_000); // 16 minutes
  await until(() => nudges().length === 1);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(nudges().length, 1); // once
  assert.equal(nudges()[0]!.body, `Task ${ask} "decide": coder has waited 16m for your answer to message ${q}. Reply: npm run cli -- send coder --reply ${q} <text>`);
  assert.match(b(), new RegExp(`^  #${ask} "decide" \\(coder\\): coder has waited 1[56]m for the human's answer \\(nudged\\)\\. Reply: npm run cli -- send coder --reply ${q} <text>$`, 'm'));
  assert.doesNotMatch(b(), /CLAIMED \(1\)/); // it is stalled now, not claimed
  assert.equal(buildReport(store, 'latest').metrics.human_interventions, 0);
  c.advance(45 * 60_000); // 61 minutes
  await until(() => buildReport(store, 'latest').metrics.human_interventions === 1);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(buildReport(store, 'latest').metrics.human_interventions, 1); // once
  assert.equal(nudges().length, 1); // the nudge is not repeated
  // The wait ends: the nudge is forgotten, so a later wait of the same task is nudged again.
  store.send({ from: 'human', to: 'coder', body: 'yes', taskId: ask, replyTo: q });
  await until(() => store.task(ask)!.status === 'done');
});

test('the CLI with no arguments prints the three sections, and says when the hub is down', async () => {
  const { cfg, store } = await hub({ ...led, agents: [agent('coder')] });
  const dir = mkdtempSync(join(tmpdir(), 'page-'));
  // Without the hub (a port nobody answers on): the three sections are not known, so the board stands in and the hub is named.
  const down = join(dir, 'down.json');
  writeFileSync(down, JSON.stringify({ ...led, port: await freePort(), db: cfg.db, agents: [agent('coder')] }));
  const run = (file: string) => spawnSync(process.execPath, [fileURLToPath(new URL('../hub/cli.ts', import.meta.url))], { env: { ...process.env, HUB_CONFIG: file }, encoding: 'utf8', cwd: dir });
  const off = run(down);
  assert.equal(off.status, 0, off.stderr);
  assert.match(off.stdout, /^The hub is not running: start it with npm start\. BOARD:/);
  assert.doesNotMatch(off.stdout, /usage:/);
  // The page as text is under 20 lines when little is on.
  assert.ok(pageText({ header: ['Run x, 5m', 'Tasks: 1 open (1 unowned, 0 claimed, 0 stalled).'], counts: { waiting: 0, stuck: 0, inflight: 0 }, waiting: [], stuck: [], results: [], inflight: [{ text: 'Spend: coder 0 turns, 0s', action: null }] }).split('\n').length < 20);
});

finishFile();
