// The opt-in Codex live check (test/codex-live.ts on test/live-harness.ts) without a VM, a key or the network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseConfig } from '../hub/config.ts';
import { KINDS } from '../hub/agents.ts';
import { STRATEGIES } from '../hub/login.ts';
import { CODEX_LIVE } from './codex-live.ts';
import { livePlan, skipped } from './live-harness.ts';

test('codex-live plan: one codex VM with the API-key setup, tight budgets, disposable repo, PR creation off', () => {
  const [config] = CODEX_LIVE.configs;
  const cfg = parseConfig(livePlan({ dir: '/tmp/codex-live-x', port: 7794, config: config!, agentName: CODEX_LIVE.agentName }));
  const a = cfg.agents.find((x) => x.name === CODEX_LIVE.agentName)!;
  const openai = STRATEGIES.find((s) => s.id === 'openai')!;
  assert.equal(a.kind, 'codex');
  assert.equal(a.runner, 'msb');
  assert.match(KINDS.codex.setup!, /codex login --with-api-key/); // a clean VM signs in from the store reference
  assert.deepEqual(Object.keys(a.secrets), [openai.variable]); // one key, nothing else to fall back to
  assert.deepEqual(a.secrets[openai.variable], { store: openai.store, hosts: openai.hosts });
  assert.equal(cfg.maxAttempts, 1);
  assert.ok(cfg.turnTimeoutMs <= 10 * 60_000);
  assert.ok(cfg.idleStopMs > 0 && cfg.idleStopMs <= 60_000);
  assert.equal(cfg.repo!.path, '/tmp/codex-live-x/repo');
  assert.equal(cfg.github.autoPrAfter, undefined); // PR creation stays disabled
});

test('without the opt-in variable the check says how to run it and what it needs', () => {
  const text = skipped(CODEX_LIVE);
  assert.match(text, /AGENTBOX_CODEX_LIVE=1 node test\/codex-live\.ts/);
  assert.match(text, /login apikey/);
  assert.match(text, /AGENTBOX_CODEX_LIVE_STORE_APIKEY \(default "openai"\)/);
  assert.match(text, /codex-live-results\.json/);
});
