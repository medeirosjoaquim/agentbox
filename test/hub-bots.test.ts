// The bots area of the hub's tests, moved from test/hub.test.ts (#369) onto the shared harness.
import { execFileSync, execSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { agentFromHarness, parseConfig, budgetLimits, profileHash } from '../hub/config.ts';
import { nextCron, parseAt, parseCron, parseDuration } from '../hub/cron.ts';
import { runLoginLive, skippedLogin } from './login-live.ts';
import { heartbeatStatus, nextHeartbeat, Scheduler } from '../hub/scheduler.ts';
import { Fleet, restoreSpawned } from '../hub/fleet.ts';
import { duration, oneLine, tail } from '../hub/format.ts';
import { buildImage } from '../hub/image.ts';
import { startServer } from '../hub/server.ts';
import { Bots, startBotServer } from '../hub/bots.ts';
import { createArgs, createVm, ensureVm, execPrefix, launchSpec, MSB_TIMEOUTS, removeVm, startVm, stopVm, sweepSecretDirs } from '../hub/agents.ts';
import { openPr, quote, repoFromUrl } from '../hub/github.ts';
import type { AgentConfig } from '../hub/config.ts';
import { deliverEvents } from '../hub/notify.ts';
import { Repo, UncommittedChanges, cwdProblem } from '../hub/repo.ts';
import { advanceRuns, decideRun, retryRun, runView, startRun } from '../hub/runs.ts';
import { prLabel } from '../hub/store.ts';
import { board, boardFrom, boardText, leadLine, modeName } from '../hub/board.ts';
import { buildReport, reportHtml, reportMarkdown } from '../hub/report.ts';
import { replayRun, replayText } from '../hub/replay.ts';
import { costOf, Meter } from '../hub/metering.ts';
import { parseCoordination } from '../hub/coordination.ts';
import { exportRun, scrub } from '../hub/export.ts';
import { OPERATOR, operator } from '../hub/operator.ts';
import { pollSources } from '../hub/sources.ts';
import { goalTasks, parseRoster, rosterAgents } from '../hub/lifecycle.ts';
import { allTasks, evalRoster, loadEvalConfig, MANIFEST, partsOf, runEval, standInMsb } from '../eval/harness.ts';
import { keyUsers, missingKeys, secretConf } from '../hub/secrets.ts';
import { gateConfig } from '../scripts/gate-isolation.ts';
import { ACTIVITY, FINDING_LIMITS, NOTE_LIMITS, Store } from '../hub/store.ts';
import { Tokens } from '../hub/tokens.ts';
import { Verify } from '../hub/verify.ts';
import { livePlan, redact } from './kimi-live.ts';
import { assert, test, finishFile, after, WAIT_MS, SETTLE_MS, fake, scratch, agent, led, clock, freePort, hub, until, settle, client, botClient, toHuman, toLead, ports, pause, roomSize, deliveryProfiles, inboxes, waitingFor, still, hubProcess, MSB, fakeMsb, untilHub, ownTmp, exitsSoon, withPath, assertInterrupted, collecting, gitProject, gitHub, stateOf, resting, cliWith, humanClient, filedHub, solo, failedTask, CLI, MCP, advance, ticks, port, queued, project, heartbeat, at, runners, leadClient, view, statuses, MARKER, cliRun, durable, durableDir, heartbeatHub, PROFILE_HELP, BLOCKER_MARKER, notices, fakeClock, checkIns, settled, advanceToCheckIn, ctlHub, claimsOf, escalation, pairSpec, near } from './hub-helpers.ts';
ports.next = 3500; // this file's ports for hubs run as their own process


test('a service bot subscribes over the loopback endpoint, receives a request and replies in-thread linked to the task', async () => {
  const { cfg, store, tokens, bots, botHttp } = await hub({ agents: [agent('coder')], bots: [{ name: 'reporter', role: 'test-reporter' }] });
  const task = store.createTask({ title: 'build', spec: 's', role: 'coder', createdBy: 'human' });
  store.claim('coder', 'coder');

  // The request: coder messages the bot on its task. Bots are a valid recipient.
  const coder = await client(cfg.port, tokens.of('coder'));
  const asked = await coder.callTool({ name: 'send_message', arguments: { to: 'reporter', body: 'please report' } });
  assert.equal(asked.isError, undefined);
  const askId = Number((asked.content as { text: string }[])[0]!.text.match(/message (\d+)/)![1]);

  // A bot connects with its token and reads its inbox.
  const token = bots.get('reporter')!.token;
  const bot = await botClient((botHttp.address() as AddressInfo).port, token);
  // Subscribed to the room: taken through the claim-aware path, so nothing of it is left for a turn.
  const inbox = await bot.callTool({ name: 'subscribe', arguments: { task_id: task } });
  assert.equal(inbox.isError, undefined);
  const mail = JSON.parse((inbox.content as { text: string }[])[0]!.text);
  assert.equal(mail.length, 1);
  assert.equal(mail[0].id, askId);
  assert.equal(mail[0].from, 'coder');
  assert.equal(mail[0].task_id, task);
  assert.equal(store.hasUnread('reporter'), false);
  assert.equal(store.message(askId)!.read_at !== null, true);

  // The bot replies in-thread: reply_to names the request, so the reply is linked to the task.
  const reply = await bot.callTool({ name: 'reply', arguments: { to: 'coder', body: 'RESULT', reply_to: mail[0].id } });
  assert.equal(reply.isError, undefined);
  const sent = Number((reply.content as { text: string }[])[0]!.text.match(/message (\d+)/)![1]);
  const stored = store.message(sent)!;
  assert.equal(stored.sender, 'reporter');
  assert.equal(stored.recipient, 'coder');
  assert.equal(stored.task_id, task);
  assert.equal(stored.reply_to, mail[0].id);

  // Agents can list the bot as a bot.
  const listed = JSON.parse(((await coder.callTool({ name: 'list_agents', arguments: {} })).content as { text: string }[])[0]!.text);
  assert.ok(listed.some((a: { name: string; bot?: boolean }) => a.name === 'reporter' && a.bot === true));
  await bot.close(); await coder.close();
});

test('a bot cannot message itself (self-trigger denied)', async () => {
  const { bots, botHttp } = await hub({ agents: [agent('coder')], bots: [{ name: 'reporter', role: 'test-reporter' }] });
  const token = bots.get('reporter')!.token;
  const bot = await botClient((botHttp.address() as AddressInfo).port, token);
  const res = await bot.callTool({ name: 'reply', arguments: { to: 'reporter', body: 'loop' } });
  assert.ok(res.isError);
  assert.match((res.content as { text: string }[])[0]!.text, /cannot message yourself/);
  await bot.close();
});

test('a bot does not have fleet tools (create_task, spawn_agent, etc.)', async () => {
  const { bots, botHttp } = await hub({ agents: [agent('coder')], bots: [{ name: 'reporter', role: 'test-reporter' }] });
  const token = bots.get('reporter')!.token;
  const bot = await botClient((botHttp.address() as AddressInfo).port, token);
  const fleetTools = ['create_task', 'cancel_task', 'retry_task', 'spawn_agent', 'remove_agent', 'status', 'start_run', 'get_run'];
  for (const tool of fleetTools) {
    const res = await bot.callTool({ name: tool, arguments: {} });
    assert.ok(res.isError, `${tool} should not be available to a bot`);
    assert.match((res.content as { text: string }[])[0]!.text, /not found/i);
  }
  await bot.close();
});

test('a bot does not have PR tools (open_pr, etc.)', async () => {
  const { bots, botHttp } = await hub({ agents: [agent('coder')], bots: [{ name: 'reporter', role: 'test-reporter' }] });
  const token = bots.get('reporter')!.token;
  const bot = await botClient((botHttp.address() as AddressInfo).port, token);
  const prTools = ['open_pr'];
  for (const tool of prTools) {
    const res = await bot.callTool({ name: tool, arguments: {} });
    assert.ok(res.isError, `${tool} should not be available to a bot`);
    assert.match((res.content as { text: string }[])[0]!.text, /not found/i);
  }
  await bot.close();
});

test('a bot does not have human MCP access (agent endpoint rejects bot token)', async () => {
  const { cfg, bots } = await hub({ agents: [agent('coder')], bots: [{ name: 'reporter', role: 'test-reporter' }] });
  const token = bots.get('reporter')!.token;
  // A bot token must not work on the agent MCP endpoint.
  const c = new Client({ name: 't', version: '0' });
  await assert.rejects(
    c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${cfg.port}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    })),
    /401|Unauthorized|invalid/i,
  );
});

test('a bot cannot impersonate an agent (its token is its identity, not input)', async () => {
  const { cfg, store, bots, botHttp } = await hub({ agents: [agent('coder')], bots: [{ name: 'reporter', role: 'test-reporter' }] });
  const token = bots.get('reporter')!.token;
  const bot = await botClient((botHttp.address() as AddressInfo).port, token);
  // Try to send a message pretending to be the coder agent.
  const res = await bot.callTool({ name: 'reply', arguments: { to: 'coder', body: 'pretend' } });
  assert.equal(res.isError, undefined);
  const sent = Number((res.content as { text: string }[])[0]!.text.match(/message (\d+)/)![1]);
  // The stored message sender must be the bot's name, not whatever was in the input.
  const stored = store.message(sent)!;
  assert.equal(stored.sender, 'reporter');
  assert.notEqual(stored.sender, 'coder');
  await bot.close();
});

test('bot tokens are written next to the database with mode 0600', async () => {
  const { cfg, store, bots } = await hub({ bots: [{ name: 'reporter', role: 'test-reporter' }] });
  const dir = join(cfg.db, '..', 'bot-tokens');
  const paths = bots.writeTokens(dir);
  assert.equal(paths.length, 1);
  const token = readFileSync(paths[0]!, 'utf8').trim();
  assert.equal(token, bots.get('reporter')!.token);
  // Mode 0600: owner read/write only.
  assert.equal(statSync(paths[0]!).mode & 0o777, 0o600);
  store.close();
});

test('store reference injection: a task can read its own task via get_task', async () => {
  const { store } = await hub();
  const a = store.createTask({ title: 'verify ref', spec: 'STORE-REF check that this task is readable', role: 'coder', createdBy: 'human' });
  await until(() => store.task(a)!.status === 'done');
  const summary = store.task(a)!.summary!;
  assert.match(summary, /^store ref ok: task \d+ "verify ref"$/);
});

test('ACP protocol: scripted agent responds to prompt and returns result', async () => {
  const { store } = await hub({ agents: [agent('coder')] });
  
  // Create a task with RUN-OK spec that the fake-agent recognizes
  const taskId = store.createTask({
    title: 'ACP protocol test',
    spec: 'RUN-OK',
    role: 'coder',
    createdBy: 'human'
  });
  
  // Wait for the task to complete
  await until(() => store.task(taskId)!.status === 'done');
  
  // Verify the task completed with expected summary from scripted agent
  const task = store.task(taskId)!;
  assert.equal(task.status, 'done');
  assert.equal(task.summary, 'ok');
  
  // The agent reached the hub through MCP inside that ACP prompt: the turn is recorded and the summary is the one
  // finish_task was called with (the scripted RUN-OK sends no message, so the messages table says nothing here).
  assert.equal(store.turnsLastHour('coder'), 1, 'Agent should have made its tool calls via MCP');
});

test('a bot reconnects and resumes from its durable cursor', async () => {
  // Issue #64: a bot can reconnect after disconnecting and resume from where it left off.
  const { cfg, store, tokens, bots, botHttp } = await hub({ agents: [agent('coder')], bots: [{ name: 'reporter', role: 'test-reporter' }] });
  const task = store.createTask({ title: 'build', spec: 's', role: 'coder', createdBy: 'human' });
  store.claim('coder', 'coder');

  // Send two messages to the bot
  const coder = await client(cfg.port, tokens.of('coder'));
  await coder.callTool({ name: 'send_message', arguments: { to: 'reporter', body: 'first', task_id: task } });
  await coder.callTool({ name: 'send_message', arguments: { to: 'reporter', body: 'second', task_id: task } });

  const token = bots.get('reporter')!.token;
  const port = (botHttp.address() as AddressInfo).port;

  // First connection: take messages
  const bot1 = await botClient(port, token);
  const inbox1 = await bot1.callTool({ name: 'subscribe', arguments: { task_id: task } });
  const mail1 = JSON.parse((inbox1.content as { text: string }[])[0]!.text);
  assert.equal(mail1.length, 2);
  await bot1.close();

  // Cursor should be set to the last message ID
  const cursor = store.botCursor('reporter', task);
  assert.equal(cursor, mail1[1].id);

  // Send a third message
  await coder.callTool({ name: 'send_message', arguments: { to: 'reporter', body: 'third', task_id: task } });

  // Second connection: should only see the new message (cursor resumed)
  const bot2 = await botClient(port, token);
  const inbox2 = await bot2.callTool({ name: 'subscribe', arguments: { task_id: task } });
  const mail2 = JSON.parse((inbox2.content as { text: string }[])[0]!.text);
  assert.equal(mail2.length, 1);
  assert.equal(mail2[0].body, 'third');
  await bot2.close();

  // Acknowledge tool updates the cursor
  const bot3 = await botClient(port, token);
  const ack = await bot3.callTool({ name: 'acknowledge', arguments: { task_id: task, message_id: mail2[0].id } });
  assert.equal(ack.isError, undefined);
  const newCursor = store.botCursor('reporter', task);
  assert.equal(newCursor, mail2[0].id);
  await bot3.close();

  await coder.close();
});

finishFile();
