// The opt-in live checks (test/live-harness.ts, test/claude-live.ts) without a VM, a key or the network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseConfig } from '../hub/config.ts';
import { STRATEGIES } from '../hub/login.ts';
import { CLAUDE_LIVE } from './claude-live.ts';
import { PI_LIVE } from './pi-live.ts';
import { livePlan, redact, runLive, skipped } from './live-harness.ts';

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
  // A configuration whose label is a key-shaped string: nothing is written, the error names no key.
  const spec = { ...CLAUDE_LIVE, configs: [{ ...CLAUDE_LIVE.configs[0]!, label: 'sk-abcdefghijklmnop leaked' }] };
  await assert.rejects(runLive(spec, { AGENTBOX_CLAUDE_LIVE: '1' }), /may carry a credential/);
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
  assert.match(text, /pi-live-results\.json/);
});
