// AMP-3 (#575): one command boots the mainframe kit of #514 as a team with eight members, each with its own tools.
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from './hub-helpers.ts';
import { boardFrom, boardText, cliRun, client, hub, agent, assert, parseConfig, until } from './hub-helpers.ts';
import { MAINFRAME, READ_TOOLS, bootMainframe, mainframeAgents, mainframeProfiles, mainframeStatus, statusLine, mainframeDiff } from '../hub/mainframe.ts';
import { MAINFRAME_ROLES } from '../hub/lifecycle.ts';
import { Store } from '../hub/store.ts';

const ROLES = ['supervisor', 'storage', 'net', 'io', 'watchdog', 'batch-1', 'batch-2', 'batch-3'];

test('mainframe up makes the team with the supervisor as lead, the three channels and eight members with their roles, and again changes nothing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mainframe-'));
  const base = parseConfig({ agents: [agent('x')], workspace: { root } });
  const store = new Store(join(mkdtempSync(join(tmpdir(), 'mf-db-')), 'hub.db'));
  const first = await bootMainframe(base, store, { command: [process.execPath, '-e', ''] });
  assert.equal(first.created, true);
  const team = store.teamByName(MAINFRAME.team)!;
  assert.equal(team.lead, 'mainframe-supervisor');
  assert.deepEqual(store.teamMembers(team.id).map((m) => [m.agent, m.role]).sort(),
    // The lead's member role is `lead`, as for every team the store makes; the other seven carry their own.
    ROLES.map((r) => [`mainframe-${r}`, r === 'supervisor' ? 'lead' : r]).sort());
  assert.deepEqual(first.channels.map((c) => [c.name, c.created]), [['ch:ops-alerts', true], ['ch:batch-compute', true], ['ch:architects', true]]);
  assert.deepEqual(store.room('ch:ops-alerts')!.members.sort(), ['mainframe-io', 'mainframe-supervisor', 'mainframe-watchdog']);
  for (const r of ROLES) assert.ok(existsSync(join(root, `mainframe-${r}`)), `workspace of ${r}`); // a member without one gets one (#557)
  assert.equal(first.workspaces.length, 8);

  const again = await bootMainframe(base, store, { command: [process.execPath, '-e', ''] });
  assert.equal(again.created, false);
  assert.equal(again.team, team.id);
  assert.deepEqual(again.channels.map((c) => c.created), [false, false, false]);
  assert.deepEqual(again.workspaces, []);
  assert.equal(store.teamMembers(team.id).length, 8);
  assert.deepEqual(store.teams().map((t) => t.name), [MAINFRAME.team]);
});

test('each role gets only its tools: the supervisor never verifies or opens a PR, the watchdog is read-only, only io writes to the human', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mainframe-'));
  const probe = await hub({ agents: [agent('x')], workspace: { root } });
  const made = await mainframeAgents(probe.cfg, { command: agent('x').command, root });
  const { cfg, store, tokens } = await hub({ agents: made.agents, profiles: mainframeProfiles(), workspace: { root } });
  for (const a of made.agents) store.registerAgent(a.name);
  await bootMainframe(cfg, store, { command: agent('x').command, root });
  const tools: Record<string, string[]> = {};
  for (const a of made.agents) {
    const c = await client(cfg.port, tokens.of(a.name));
    tools[a.role!] = (await c.listTools()).tools.map((t) => t.name).sort();
    await c.close();
  }
  assert.deepEqual(Object.keys(tools).sort(), [...ROLES].sort());
  assert.ok(!tools.supervisor!.includes('verify') && !tools.supervisor!.includes('open_pr') && tools.supervisor!.includes('team_call') && tools.supervisor!.includes('task_claim'), tools.supervisor!.join(','));
  assert.ok(!tools.supervisor!.includes('finish_task'), 'the supervisor never edits code');
  for (const r of ['batch-1', 'batch-2', 'batch-3']) assert.ok(tools[r]!.includes('verify') && tools[r]!.includes('task_claim') && !tools[r]!.includes('create_task'), r);
  assert.ok(!tools.storage!.includes('verify') && tools.storage!.includes('finish_task'));
  const watchdogOnly = tools.watchdog!.filter((t) => !READ_TOOLS.includes(t)).sort();
  assert.deepEqual(watchdogOnly, ['note_add', 'offer', 'request_help', 'room_join', 'room_open', 'room_post', 'send_message', 'watchdog_alert', 'watchdog_pause', 'watchdog_report', 'watchdog_resume']); // read plus pause and resume (#576)
  for (const r of ROLES) assert.ok(!tools[r]!.includes('spawn_agent') && !tools[r]!.includes('remove_agent'), `${r} leads nobody: ${tools[r]!.join(',')}`);
  // Every role carries its prompt as a profile.
  for (const r of ROLES) assert.equal(cfg.profiles[`mainframe-${r}`]!.mission, MAINFRAME_ROLES.find((x) => x.role === r)!.hint);

  // Only io writes to the human; the others are told where to post instead.
  for (const r of ['supervisor', 'watchdog', 'batch-1']) {
    const c = await client(cfg.port, tokens.of(`mainframe-${r}`));
    const sent = await c.callTool({ name: 'send_message', arguments: { to: 'human', body: 'done' } });
    assert.equal((sent as { isError?: boolean }).isError, true, r);
    assert.match((sent as { content: { text: string }[] }).content[0]!.text, /Only the io role writes to the human/);
    await c.close();
  }
  const io = await client(cfg.port, tokens.of('mainframe-io'));
  assert.equal(((await io.callTool({ name: 'send_message', arguments: { to: 'human', body: 'for you' } })) as { isError?: boolean }).isError, undefined);
  await io.close();
  await until(() => store.recentMessages().some((m) => m.sender === 'mainframe-io' && m.recipient === 'human' && m.body === 'for you'));

  // The board lists the members by role.
  const text = boardText(boardFrom(store, cfg));
  for (const r of ROLES) assert.ok(text.includes(`mainframe-${r} (${r === 'supervisor' ? 'lead' : r})`), r);
  assert.match(text, /mainframe \[forming\] lead mainframe-supervisor/);
});

test('agentbox mainframe up writes the eight members, their profiles, the repo and the tracker scope into the config', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mf-cli-'));
  const file = join(dir, 'hub.config.json');
  const repo = mkdtempSync(join(tmpdir(), 'mf-repo-'));
  const root = join(dir, 'workspaces');
  writeFileSync(file, JSON.stringify({ db: join(dir, 'hub.db'), agents: [agent('x')], github: { repo: 'me/app' }, workspace: { root } }));
  const r = cliRun(file, 'mainframe', 'up', '--repo', repo, '--tracker', 'triage, mainframe');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Mainframe booted: team "mainframe" #1 \(new\), lead mainframe-supervisor\./);
  assert.match(r.stdout, /channel ch:ops-alerts \(#1\) created/);
  assert.equal(r.stdout.match(/workspace .* created/g)!.length, 8);
  const saved = JSON.parse(readFileSync(file, 'utf8')) as { agents: { name: string; role: string; durable: boolean; kit?: string }[]; profiles: Record<string, { mission: string }>; repo: { path: string }; tracker: { type: string; repo: string; labels: string[] }; workspace: { root: string }; db: string };
  assert.deepEqual(saved.agents.map((a) => a.name), ['x', ...ROLES.map((x) => `mainframe-${x}`)]);
  for (const a of saved.agents.slice(1)) { assert.equal(a.durable, true); assert.equal(a.kit, 'mainframe'); }
  assert.equal(Object.keys(saved.profiles).length, 8);
  assert.equal(saved.repo.path, repo);
  assert.deepEqual(saved.tracker, { type: 'github', repo: 'me/app', labels: ['triage', 'mainframe'] });
  assert.equal(saved.workspace.root, root);
  assert.equal(saved.db, join(dir, 'hub.db')); // what was there stays
  const store = new Store(saved.db);
  assert.equal(store.teamMembers(store.teamByName(MAINFRAME.team)!.id).length, 8);
  // The saved config is one the hub accepts, with the members in it.
  assert.equal(parseConfig(JSON.parse(readFileSync(file, 'utf8'))).agents.length, 9);

  const again = cliRun(file, 'mainframe', 'up', '--repo', repo, '--tracker', 'triage, mainframe');
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /#1, lead mainframe-supervisor\./);
  assert.doesNotMatch(again.stdout, /created/);
  assert.equal((JSON.parse(readFileSync(file, 'utf8')) as { agents: unknown[] }).agents.length, 9); // no second copy
});

test('mainframe status shows a role with no event in ten minutes as down; mainframe diff prints nothing on the kit and names one edit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mf-status-'));
  const file = join(dir, 'hub.config.json');
  const root = join(dir, 'workspaces');
  writeFileSync(file, JSON.stringify({ db: join(dir, 'hub.db'), agents: [agent('x')], workspace: { root } }));
  const up = cliRun(file, 'mainframe', 'up');
  assert.equal(up.status, 0, up.stderr);
  const cfg = parseConfig(JSON.parse(readFileSync(file, 'utf8')));
  const store = new Store(join(dir, 'hub.db'));
  // Boot writes member.joined events for every role; a role with an event right now is up, one ten minutes stale is down.
  const now = Date.now();
  store.event('turn', 'mainframe-io', 'turn started');
  const rows = mainframeStatus(store, cfg, now, 10 * 60_000);
  assert.equal(rows.length, 8);
  const io = rows.find((r) => r.role === 'io')!;
  assert.equal(io.up, true);
  assert.ok(io.channels.includes('ch:ops-alerts'));
  const net = rows.find((r) => r.role === 'net')!;
  // Boot just wrote member.joined for net: it is up now; ten minutes later the same event makes it down.
  assert.equal(net.up, true, JSON.stringify(net));
  const later = mainframeStatus(store, cfg, net.last_event! + 10 * 60_000 + 1000, 10 * 60_000).find((r) => r.role === 'net')!;
  assert.equal(later.up, false, JSON.stringify(later));
  assert.match(statusLine(later), /down \(\d+s\)/);
  // Pending steps of the role show on its line.
  const run = store.createRun('goal', 'human', [{ n: 1, title: 'store it', spec: 'x', kind: 'work', role: 'storage', max_fixes: 0, wait_seconds: null, question: null, depends_on: [] }]);
  const after = mainframeStatus(store, cfg, Date.now(), 10 * 60_000).find((r) => r.role === 'storage')!;
  assert.deepEqual(after.pending, [{ run, step: 1, title: 'store it' }]);
  assert.match(statusLine(after), /pending: run \d+ step 1/);
  // A paused role is said so (the agents table has no row until the hub registers it, so register first).
  for (const r of ROLES) store.registerAgent(`mainframe-${r}`);
  store.setPaused('mainframe-io', 'watchdog: test');
  assert.equal(mainframeStatus(store, cfg, Date.now(), 10 * 60_000).find((r) => r.role === 'io')!.paused, true);
  // The CLI prints one line per role (the events above are minutes old by now, so every line shows an age).
  const st = cliRun(file, 'mainframe', 'status');
  assert.equal(st.status, 0, st.stderr);
  assert.equal(st.stdout.trim().split('\n').length, 8);
  assert.match(st.stdout, /mainframe-net\s+(up|down)/);
  // The diff of the kit against itself is nothing.
  assert.deepEqual(cliRun(file, 'mainframe', 'diff').status, 0);
  assert.equal(cliRun(file, 'mainframe', 'diff').stdout.trim(), '');
  // One edit in the config: the diff names that role and that field, and exits 1.
  const raw = JSON.parse(readFileSync(file, 'utf8')) as { agents: Record<string, unknown>[]; profiles: Record<string, { mission: string }> };
  raw.profiles['mainframe-io']!.mission = 'edited away from the kit';
  writeFileSync(file, JSON.stringify(raw, null, 2));
  const d = cliRun(file, 'mainframe', 'diff');
  assert.equal(d.status, 1);
  assert.match(d.stdout, /agent mainframe-io: profile mainframe-io: prompt differs \([0-9a-f]{12}\)/);
  // A tool taken from the allow list is named as such; the edited profile is still named.
  const raw2 = JSON.parse(readFileSync(file, 'utf8')) as { agents: { name: string; tools?: { allow?: string[] } }[] };
  const netAgent = raw2.agents.find((a) => a.name === 'mainframe-net')!;
  netAgent.tools!.allow = netAgent.tools!.allow!.filter((t) => t !== 'finding_search');
  writeFileSync(file, JSON.stringify(raw2, null, 2));
  const d2 = cliRun(file, 'mainframe', 'diff');
  assert.equal(d2.status, 1);
  assert.match(d2.stdout, /agent mainframe-net: tools\.allow lacks finding_search/);
  assert.match(d2.stdout, /agent mainframe-io: profile mainframe-io: prompt differs/);
  // The kit function itself, for the hub and tests: the two edits are the only differences.
  const all = mainframeDiff(parseConfig(JSON.parse(readFileSync(file, 'utf8'))));
  assert.deepEqual(all.filter((l) => !l.includes('mainframe-net') && !l.includes('mainframe-io')), []);
});
