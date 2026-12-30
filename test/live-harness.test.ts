// The opt-in live checks (test/live-harness.ts, test/claude-live.ts, test/codex-live.ts) without a VM, a key or the network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseConfig } from '../hub/config.ts';
import { STRATEGIES } from '../hub/login.ts';
import { CLAUDE_LIVE } from './claude-live.ts';
import { CODEX_LIVE } from './codex-live.ts';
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

test('live Codex check (#77): the plan is the codex harness with only the OpenAI key, skipped unless opted in', () => {
  const [config] = CODEX_LIVE.configs;
  assert.equal(CODEX_LIVE.optIn, 'AGENTBOX_CODEX_LIVE');
  assert.equal(config!.kind, 'codex');
  assert.equal(config!.store, 'openai');
  const openai = STRATEGIES.find((s) => s.id === 'openai')!;
  assert.deepEqual(Object.keys(config!.secrets), [openai.variable]); // one key, so nothing is a fallback
  assert.deepEqual(config!.secrets[openai.variable], { store: openai.store, hosts: openai.hosts });
  const cfg = parseConfig(livePlan({ dir: '/tmp/live-x', port: 7794, config: config!, agentName: CODEX_LIVE.agentName }));
  const a = cfg.agents.find((x) => x.name === CODEX_LIVE.agentName)!;
  assert.equal(a.kind, 'codex'); // the built-in harness, so its ACP command (codex-acp) and key setup come from the hub
  assert.equal(a.runner, 'msb');
  assert.deepEqual(Object.keys(a.secrets), [openai.variable]);
  assert.equal(cfg.maxAttempts, 1);
  assert.equal(cfg.github.autoPrAfter, undefined); // PR creation stays disabled
  // Without the opt-in variable nothing runs: the entry point says how to run it and what it needs.
  assert.match(skipped(CODEX_LIVE), /AGENTBOX_CODEX_LIVE=1 node test\/codex-live\.ts/);
  assert.match(skipped(CODEX_LIVE), /login openai/);
  assert.match(skipped(CODEX_LIVE), /AGENTBOX_CODEX_LIVE_STORE_OPENAI \(default "openai"\)/);
  assert.match(skipped(CODEX_LIVE), /codex-live-results\.json/);
});
