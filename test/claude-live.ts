// Live Claude Code integration check for issue #76: a real `claude-agent-acp` in a real microVM, driven by the hub over
// ACP and the hub MCP tools, against a disposable repo. Two configurations, each recorded on its own and each with
// only its own key, so neither can fall back to the other: the Claude Pro/Max subscription sign-in
// (CLAUDE_CODE_OAUTH_TOKEN) and an Anthropic API key (ANTHROPIC_API_KEY). The body is test/live-harness.ts.
//
// Explicit opt-in only, it spends real model turns:  AGENTBOX_CLAUDE_LIVE=1 npm run test:claude-live
// Needs the keys stored first (`npm run cli -- login claude` and/or `npm run cli -- login anthropic`) and a built image.
// Not part of `npm test`.
import { pathToFileURL } from 'node:url';
import { STRATEGIES } from '../hub/login.ts';
import { liveMain, redact, type LiveSpec } from './live-harness.ts';

const subscription = STRATEGIES.find((s) => s.id === 'claude')!;
const apiKey = STRATEGIES.find((s) => s.id === 'anthropic')!;

export const CLAUDE_LIVE: LiveSpec = {
  issue: 76,
  optIn: 'AGENTBOX_CLAUDE_LIVE',
  resultsFile: 'claude-live-results.json',
  entryFile: 'claude-live.ts',
  agentName: 'claude-live',
  configs: [
    { id: 'subscription', label: 'Claude Pro or Max subscription', store: subscription.store, kind: 'claude',
      secrets: { [subscription.variable]: { store: subscription.store, hosts: subscription.hosts } }, versionCommand: ['claude', '--version'] },
    { id: 'apikey', label: 'Anthropic API key', store: apiKey.store, kind: 'claude',
      secrets: { [apiKey.variable]: { store: apiKey.store, hosts: apiKey.hosts } }, versionCommand: ['claude', '--version'] },
  ],
};

const invokedDirectly = !!process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  liveMain(CLAUDE_LIVE)
    .then((code) => process.exit(code))
    .catch((e) => { console.error(redact((e as Error).message)); process.exit(1); });
}
