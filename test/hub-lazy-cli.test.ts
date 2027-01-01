// The lazy-start surface (#601, part of #583): the `lazy` agent tool and `agentbox lazy` say what a member's start
// state is, and asking for a start is one BUSREQ entry in the log that #583's scheduler hook reads.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { agent, assert, client, finishFile, hub, led, test } from './hub-helpers.ts';
import { Store } from '../hub/store.ts';
import { BUSREQ, BUSREQ_DONE, RESET, RESET_DONE } from '../hub/lazy-cli.ts';

const cli = (config: string, ...args: string[]) => spawnSync(process.execPath, [fileURLToPath(new URL('../hub/cli.ts', import.meta.url)), ...args],
  { env: { ...process.env, HUB_CONFIG: config }, encoding: 'utf8', input: '', timeout: 20_000 });

/** Every `bus.req` in the log, oldest first: what the surface wrote. */
const requests = (store: Store) => store.allEvents().filter((e) => e.kind === BUSREQ);

test('the agent tool shows a member state and asks for a start once', async () => {
  const h = await hub();
  const c = await client(h.cfg.port, h.tokens.of('coder'));
  const said = async (args: Record<string, unknown>) => {
    const r = await c.callTool({ name: 'lazy', arguments: args });
    return { error: !!r.isError, text: (r.content as { text: string }[])[0]!.text };
  };

  // A configured member with no turn in flight is idle: exactly what lazy start is for.
  assert.deepEqual(await said({ member: 'planner' }), { error: false, text: 'lazy planner: idle (read only)' });
  assert.equal(requests(h.store).length, 0, 'reading a state writes nothing');

  assert.deepEqual(await said({ member: 'planner', busreq: true }),
    { error: false, text: 'lazy planner: idle, a start was requested (the hub starts it on its next tick)' });
  const one = requests(h.store);
  assert.equal(one.length, 1);
  assert.equal(one[0]!.agent, 'planner');
  assert.match(one[0]!.summary, /^bus\.req: coder asked for a start$/, 'the request says who asked');

  // Asking again is kept, not repeated: one BUSREQ per member until the hook starts it.
  assert.deepEqual(await said({ member: 'planner', busreq: true }),
    { error: false, text: 'lazy planner: idle (a start was already requested)' });
  assert.equal(requests(h.store).length, 1, 'the second ask writes nothing');

  // Once #583's hook reports the start, a later request is a new one again.
  h.store.event(BUSREQ_DONE, 'planner', 'bus.req.done: started planner');
  assert.deepEqual(await said({ member: 'planner', busreq: true }),
    { error: false, text: 'lazy planner: idle, a start was requested (the hub starts it on its next tick)' });
  assert.equal(requests(h.store).length, 2);

  // A reset is shown while it is pending, and no start is asked for in the middle of one.
  h.store.event(RESET, 'planner', 'bus.reset: resetting planner');
  assert.equal((await said({ member: 'planner' })).text, 'lazy planner: reset pending (read only)');
  assert.deepEqual(await said({ member: 'planner', busreq: true }),
    { error: false, text: 'lazy planner: reset pending (a reset is pending)' });
  assert.equal(requests(h.store).length, 2, 'a pending reset takes no request');
  h.store.event(RESET_DONE, 'planner', 'bus.reset.done: planner is clear');
  assert.equal((await said({ member: 'planner' })).text, 'lazy planner: idle (read only)');

  // A name the hub does not know is refused with the names it does know.
  const ghost = await said({ member: 'ghost' });
  assert.equal(ghost.error, true);
  assert.match(ghost.text, /^lazy: no member "ghost"\. Known members: coder, planner, reviewer\.$/);
});

test('agentbox lazy prints the same words with the hub up and with it down', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lazy-cli-'));
  const config = join(dir, 'hub.config.json');
  writeFileSync(config, JSON.stringify({ ...led, db: 'hub.db', agents: [agent('planner')] }));
  const store = new Store(join(dir, 'hub.db'));

  // No hub on this port: the records alone answer, and the CLI still names the state.
  const idle = cli(config, 'lazy', 'planner');
  assert.equal(idle.status, 0, idle.stderr);
  assert.equal(idle.stdout.trim(), 'lazy planner: idle (read only)');

  const asked = cli(config, 'lazy', 'planner', '--busreq');
  assert.equal(asked.status, 0, asked.stderr);
  assert.equal(asked.stdout.trim(), 'lazy planner: idle, a start was requested (the hub starts it on its next tick)');
  assert.equal(requests(store).length, 1);

  const again = cli(config, 'lazy', 'planner', '--busreq');
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.stdout.trim(), 'lazy planner: idle (a start was already requested)');
  assert.equal(requests(store).length, 1);

  // Nothing to read and nothing to ask: no member by that name, and the exit code says so.
  const ghost = cli(config, 'lazy', 'ghost');
  assert.notEqual(ghost.status, 0);
  assert.equal(ghost.stdout.trim(), 'lazy: no member "ghost". Known members: orchestrator-fake, planner.');

  store.close();
});

finishFile();
