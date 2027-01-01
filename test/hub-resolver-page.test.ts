// Address grammar rendering (#603, part of #580): the RESOLVER section on the text board and the human page shows
// what each address means right now — input, kind, target (member/team/channel), canonical form and who it reaches.
import { board, boardFrom, boardText } from '../hub/board.ts';
import { pageText, type Page } from '../hub/page.ts';
import { operator } from '../hub/operator.ts';
import { assert, test, finishFile, agent, led, hub } from './hub-helpers.ts';

test('RESOLVER on the board resolves members, human, teams, channels and coop with their canonical form', async () => {
  const { cfg, store, scheduler } = await hub({ ...led, agents: [agent('coder'), agent('reviewer')] });
  const guild = store.createTeam('backend-guild', 'ship the backend', null, null);
  store.joinTeam(guild, 'coder', 'member');
  store.joinTeam(guild, 'reviewer', 'member');
  store.createRoom('findings', ['coder', 'reviewer'], 'hub');
  const b = board(store, scheduler.progress().map(({ name, role, state }) => ({ name, role, state })), Object.keys(cfg.harnesses),
    { stalledMs: cfg.turnTimeoutMs, notes: 0, resolverMembers: ['coder', 'reviewer'], maxCoopFanout: cfg.maxCoopFanout });
  const section = b.sections.find((s) => s.title.startsWith('RESOLVER'))!;
  assert.ok(section, 'the board has a RESOLVER section');
  assert.deepEqual(section.lines, [
    'member:coder -> kind member, target coder, canonical member:coder; reaches: coder',
    'member:reviewer -> kind member, target reviewer, canonical member:reviewer; reaches: reviewer',
    'human -> kind human, target the operator, canonical human; reaches: human',
    `team:backend-guild -> kind team, target backend-guild (#${guild}), canonical team:${guild}; reaches: coder, reviewer`,
    'ch:findings -> kind channel, target findings, canonical ch:findings; reaches: coder, reviewer',
    'coop: -> kind coop, target everyone else, canonical coop:; reaches: coder, reviewer',
  ]);
  // The plain-text board and the offline boardFrom show the same section.
  const text = boardText(b);
  assert.ok(text.includes('RESOLVER (6)'));
  assert.ok(text.includes(`  team:backend-guild -> kind team, target backend-guild (#${guild}), canonical team:${guild}; reaches: coder, reviewer`));
  const offline = boardFrom(store, cfg);
  assert.ok(offline.sections.find((s) => s.title.startsWith('RESOLVER'))!.lines.includes(`team:backend-guild -> kind team, target backend-guild (#${guild}), canonical team:${guild}; reaches: coder, reviewer`));
});

test('the human page carries the RESOLVER rows and refuses a coop: over the fan-out limit', async () => {
  const { cfg, store } = await hub({ ...led, agents: [agent('coder'), agent('reviewer')], maxCoopFanout: 1 });
  const guild = store.createTeam('backend-guild', 'ship the backend', null, null);
  store.joinTeam(guild, 'coder', 'member');
  store.createRoom('findings', ['coder', 'reviewer'], 'hub');
  const page = (await operator(cfg, 'page', {})) as unknown as Page;
  const lines = page.resolver!.map((r) => r.text);
  assert.ok(lines.includes('member:coder -> kind member, target coder, canonical member:coder; reaches: coder'));
  assert.ok(lines.includes('human -> kind human, target the operator, canonical human; reaches: human'));
  assert.ok(lines.includes(`team:backend-guild -> kind team, target backend-guild (#${guild}), canonical team:${guild}; reaches: coder`));
  assert.ok(lines.includes('ch:findings -> kind channel, target findings, canonical ch:findings; reaches: coder, reviewer'));
  // Two members reach each other, over maxCoopFanout 1: the resolver refuses whole, never cuts the group.
  assert.ok(lines.includes('coop: -> kind coop, target everyone else, canonical coop:; refused: coop: expands to 3 members, over the limit of 1 (maxCoopFanout). Write to a team or a channel instead.'));
  assert.ok(page.resolver!.every((r) => r.action === null), 'resolver rows are read-only');
  const text = pageText(page);
  assert.match(text, new RegExp(`RESOLVER \\(${lines.length}\\):`));
  assert.match(pageText(page, 10), /coop: -> kind coop, target everyone else, canonical coop:; refused: coop: expands to 3 members/);
});

finishFile();
