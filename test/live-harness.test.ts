// The opt-in live checks (test/live-harness.ts, test/claude-live.ts, test/pi-live.ts) without a VM, a key or the network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONFIG_PATH, loadConfig, parseConfig } from '../hub/config.ts';
import { providerStates, STRATEGIES } from '../hub/login.ts';
import { keyUsers, missingKeys, secretUses } from '../hub/secrets.ts';
import { Store } from '../hub/store.ts';
import { CLAUDE_LIVE } from './claude-live.ts';
import { PI_LIVE } from './pi-live.ts';
import { livePlan, loginIds, notProvisioned, provision, provisionSource, redact, runLive, skipped, storeNameOf } from './live-harness.ts';

test('live plan: one VM, tight budgets, disposable repo, PR creation off, only the configuration\'s own key', () => {
  for (const config of CLAUDE_LIVE.configs) {
    const cfg = parseConfig(livePlan({ dir: '/tmp/live-x', port: 7793, config, agentName: CLAUDE_LIVE.agentName }));
    const a = cfg.agents.find((x) => x.name === CLAUDE_LIVE.agentName)!;
    assert.equal(a.kind, 'claude');
    assert.equal(a.runner, 'msb');
    assert.deepEqual(Object.keys(a.secrets), Object.keys(config.secrets)); // one key, so nothing is a fallback
    for (const [variable, ref] of Object.entries(a.secrets)) assert.deepEqual(ref, config.secrets[variable], `${variable} points at the store reference`);
    assert.equal(cfg.maxAttempts, 1);
    assert.ok(cfg.turnTimeoutMs <= 10 * 60_000);
    assert.ok(cfg.idleStopMs > 0 && cfg.idleStopMs <= 60_000);
    assert.equal(cfg.repo!.path, '/tmp/live-x/repo');
    assert.equal(cfg.github.autoPrAfter, undefined); // PR creation stays disabled
  }
});

test('the two Claude configurations use different keys, so each result stands alone', () => {
  const [subscription, apiKey] = CLAUDE_LIVE.configs;
  const oauth = STRATEGIES.find((s) => s.id === 'claude')!;
  const key = STRATEGIES.find((s) => s.id === 'anthropic')!;
  assert.deepEqual(Object.keys(subscription!.secrets), [oauth.variable]);
  assert.deepEqual(Object.keys(apiKey!.secrets), [key.variable]);
  assert.notDeepEqual(Object.keys(subscription!.secrets), Object.keys(apiKey!.secrets));
  assert.equal(subscription!.store, oauth.store);
  assert.equal(apiKey!.store, key.store);
  assert.equal(CLAUDE_LIVE.optIn, 'AGENTBOX_CLAUDE_LIVE');
});

test('live redact keeps diagnostics readable and drops credential-shaped strings', () => {
  assert.equal(redact('session/new rejected: Authentication required'), 'session/new rejected: Authentication required');
  assert.equal(redact('Authorization: Bearer abcdef1234567890XYZW'), 'Authorization: Bearer <redacted>');
  assert.equal(redact('key sk-abcdefghijklmnop leaked'), 'key sk-<redacted> leaked');
  assert.equal(redact('token 9f8e7d6c5b4a3f2e1d0c9b8a7f6e5d4c3b2a1f0e9d8c7b6a5f4e3d2c1b0a9f8e7d6c'), 'token <redacted>');
  assert.equal(redact('commit 2d605ce, branch task/3'), 'commit 2d605ce, branch task/3');
});

test('without the opt-in variable the check says how to run it and what it needs', () => {
  const text = skipped(CLAUDE_LIVE);
  assert.match(text, /AGENTBOX_CLAUDE_LIVE=1/);
  assert.match(text, /login subscription \| apikey/);
  assert.match(text, /AGENTBOX_CLAUDE_LIVE_STORE_SUBSCRIPTION \(default "claude"\)/);
  assert.match(text, /AGENTBOX_CLAUDE_LIVE_STORE_APIKEY \(default "anthropic"\)/);
  assert.match(text, /claude-live-results\.json/);
});

test('the report is refused when it would carry a credential', async () => {
  // A configuration whose label is a key-shaped string: nothing is written, the error names no key. Its source is a
  // path that provisions nothing, so this can never copy a record from the real project hub.db and reach a VM.
  const dir = mkdtempSync(join(tmpdir(), 'provision-none-'));
  try {
    const spec = { ...CLAUDE_LIVE, configs: [{ ...CLAUDE_LIVE.configs[0]!, label: 'sk-abcdefghijklmnop leaked' }] };
    await assert.rejects(runLive(spec, { AGENTBOX_CLAUDE_LIVE: '1', AGENTBOX_CLAUDE_LIVE_PROVISION_FROM: join(dir, 'hub.db') }), /may carry a credential/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// --- #327: the records of the keys a live hub runs, copied by name from the project's hub.db ---

/** A project hub.db with `names` recorded, as `npm run cli -- login` leaves it. Its path, in `dir`. */
const projectDb = (dir: string, names: string[]) => {
  const source = new Store(join(dir, 'project.db'));
  for (const name of names) source.recordSecret(name);
  source.close();
  return join(dir, 'project.db');
};

test('a live hub copies the records of only its own keys, so its setup check passes and `login status` agrees (#327)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'provision-'));
  try {
    const source = projectDb(dir, ['zai', 'minimax', 'claude']);
    const [, minimax] = PI_LIVE.configs;
    const cfg = parseConfig(livePlan({ dir, port: 7793, config: minimax!, agentName: PI_LIVE.agentName }));
    const live = new Store(cfg.db);
    provision(live, cfg, source);
    assert.deepEqual(live.storedSecrets(), new Set(['minimax'])); // its own key only, never the whole table
    assert.deepEqual(missingKeys(keyUsers(cfg), live.storedSecrets()), []); // the setup check's own question
    // What `login status` says for this hub: "stored" for the key it runs, as for the project hub.
    const rows = await providerStates(secretUses(cfg), live.storedSecrets());
    assert.equal(rows.find((r) => r.strategy.id === 'minimax')!.state, 'stored');
    live.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a source without the record, a missing path, a file that is no database or no source at all provisions nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'provision-'));
  try {
    const [, apiKey] = CLAUDE_LIVE.configs;
    const cfg = parseConfig(livePlan({ dir, port: 7793, config: apiKey!, agentName: CLAUDE_LIVE.agentName }));
    const live = new Store(cfg.db);
    provision(live, cfg, projectDb(dir, ['zai', 'minimax'])); // no "anthropic" there
    assert.deepEqual(live.storedSecrets(), new Set());
    provision(live, cfg, join(dir, 'no-such-hub.db'));
    assert.deepEqual(live.storedSecrets(), new Set());
    assert.equal(existsSync(join(dir, 'no-such-hub.db')), false); // a missing source is not made
    writeFileSync(join(dir, 'text.db'), 'not a database');
    provision(live, cfg, join(dir, 'text.db'));
    provision(live, cfg, null);
    assert.deepEqual(live.storedSecrets(), new Set());
    live.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the store override names the key that is provisioned, and the plan checks that same name', () => {
  const dir = mkdtempSync(join(tmpdir(), 'provision-'));
  try {
    const source = projectDb(dir, ['minimax', 'other']);
    const [, minimax] = PI_LIVE.configs;
    const storeName = storeNameOf(PI_LIVE, minimax!, { AGENTBOX_PI_LIVE_STORE_MINIMAX: 'other' });
    assert.equal(storeName, 'other');
    assert.equal(storeNameOf(PI_LIVE, minimax!, {}), 'minimax');
    const cfg = parseConfig(livePlan({ dir, port: 7793, config: minimax!, agentName: PI_LIVE.agentName, storeName }));
    const variable = STRATEGIES.find((s) => s.id === 'minimax')!.variable;
    assert.equal(cfg.agents[0]!.secrets[variable]!.store, 'other'); // the override reaches the plan, not only the label
    assert.deepEqual(cfg.agents[0]!.secrets[variable]!.hosts, minimax!.secrets[variable]!.hosts);
    const live = new Store(cfg.db);
    provision(live, cfg, source);
    assert.deepEqual(live.storedSecrets(), new Set(['other']));
    assert.deepEqual(missingKeys(keyUsers(cfg), live.storedSecrets()), []);
    live.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the blocked setup note says how to provision and keeps its variable through redaction; the source is the variable, else the db the CLI records into', () => {
  const note = notProvisioned(['agent pi-live: key "zai" for ZAI_API_KEY is not stored by this hub'], '/vps/agentbox/hub.db', 'AGENTBOX_KIMI_LIVE', ['kimi']);
  assert.match(note, /^store reference not provisioned: .*key "zai".*; no record of it in \/vps\/agentbox\/hub\.db\. To provision, run "npm run cli -- login kimi" in the checkout, or point the `AGENTBOX_KIMI_LIVE`_PROVISION_FROM variable at the hub\.db that has the record$/);
  // Every note goes through `redact`, which drops a run of 32+ key-shaped characters: the whole name would be one.
  assert.match(redact(note), /`AGENTBOX_KIMI_LIVE`_PROVISION_FROM variable at the hub\.db/);
  assert.equal(redact('point AGENTBOX_KIMI_LIVE_PROVISION_FROM at it'), 'point <redacted> at it');
  assert.match(notProvisioned(['x'], null, 'AGENTBOX_PI_LIVE', ['zai']), /; no hub\.db to copy a record from\./);
  assert.deepEqual(loginIds(PI_LIVE), ['zai', 'minimax']);
  assert.deepEqual(loginIds(CLAUDE_LIVE), ['claude', 'anthropic']); // a configuration id is not always a login id
  assert.equal(provisionSource('AGENTBOX_PI_LIVE', { AGENTBOX_PI_LIVE_PROVISION_FROM: '/elsewhere/hub.db' }), '/elsewhere/hub.db');
  assert.equal(provisionSource('AGENTBOX_PI_LIVE', {}), loadConfig(CONFIG_PATH).db); // hub.config.json's db, as `login` finds it
});

test('the Pi live plan: one VM per configuration, only its own key, PR creation off, the model it sets', () => {
  for (const config of PI_LIVE.configs) {
    const cfg = parseConfig(livePlan({ dir: '/tmp/live-x', port: 7793, config, agentName: PI_LIVE.agentName }));
    const a = cfg.agents.find((x) => x.name === PI_LIVE.agentName)!;
    assert.equal(a.kind, 'pi');
    assert.equal(a.runner, 'msb');
    assert.equal(a.model, config.model); // the plan's model is what Pi starts with
    assert.deepEqual(Object.keys(a.secrets), Object.keys(config.secrets)); // one key, so nothing is a fallback
    for (const [variable, ref] of Object.entries(a.secrets)) assert.deepEqual(ref, config.secrets[variable], `${variable} points at the store reference`);
    assert.equal(cfg.maxAttempts, 1);
    assert.ok(cfg.turnTimeoutMs <= 10 * 60_000);
    assert.ok(cfg.idleStopMs > 0 && cfg.idleStopMs <= 60_000);
    assert.equal(cfg.github.autoPrAfter, undefined); // PR creation stays disabled
  }
});

test('the two Pi configurations use different keys, so each result stands alone', () => {
  const [zai, minimax] = PI_LIVE.configs;
  const zaiStrategy = STRATEGIES.find((s) => s.id === 'zai')!;
  const minimaxStrategy = STRATEGIES.find((s) => s.id === 'minimax')!;
  assert.deepEqual(Object.keys(zai!.secrets), [zaiStrategy.variable]);
  assert.deepEqual(Object.keys(minimax!.secrets), [minimaxStrategy.variable]);
  assert.notDeepEqual(Object.keys(zai!.secrets), Object.keys(minimax!.secrets));
  assert.equal(zai!.store, zaiStrategy.store);
  assert.equal(minimax!.store, minimaxStrategy.store);
  assert.equal(zai!.model, zaiStrategy.model);
  assert.equal(minimax!.model, minimaxStrategy.model);
  assert.equal(PI_LIVE.optIn, 'AGENTBOX_PI_LIVE');
});

test('without the Pi opt-in variable the check says how to run it and what it needs', () => {
  const text = skipped(PI_LIVE);
  assert.match(text, /AGENTBOX_PI_LIVE=1/);
  assert.match(text, /login zai \| minimax/);
  assert.match(text, /AGENTBOX_PI_LIVE_STORE_ZAI \(default "zai"\)/);
  assert.match(text, /AGENTBOX_PI_LIVE_STORE_MINIMAX \(default "minimax"\)/);
  assert.match(text, /AGENTBOX_PI_LIVE_PROVISION_FROM \(hub\.db the key records are copied from, default the db of hub\.config\.json\)/);
  assert.match(text, /pi-live-results\.json/);
});
