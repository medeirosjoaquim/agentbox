// Live Codex integration check for issue #77 (#236): a real `codex-acp` in a real microVM, driven by the hub over
// ACP and the hub MCP tools, against a disposable repo. One configuration, with only its own key, the OpenAI API key
// (OPENAI_API_KEY), so the result shows that the codex harness works alone. The body is test/live-harness.ts.
//
// Explicit opt-in only, it spends real model turns:  AGENTBOX_CODEX_LIVE=1 npm run test:codex-live
// Without the opt-in variable, or without the stored key, it is skipped: exit code 2, nothing runs, nothing is spent.
// Needs the key stored first (`npm run cli -- login openai`) and a built image. Not part of `npm test`.
import { pathToFileURL } from 'node:url';
import { STRATEGIES } from '../hub/login.ts';
import { liveMain, redact, type LiveSpec } from './live-harness.ts';

const openai = STRATEGIES.find((s) => s.id === 'openai')!;

export const CODEX_LIVE: LiveSpec = {
  issue: 77,
  optIn: 'AGENTBOX_CODEX_LIVE',
  resultsFile: 'codex-live-results.json',
  agentName: 'codex-live',
  configs: [
    { id: 'openai', label: 'OpenAI API key (Codex)', store: openai.store, kind: 'codex',
      secrets: { [openai.variable]: { store: openai.store, hosts: openai.hosts } }, versionCommand: ['codex', '--version'] },
  ],
};

const invokedDirectly = !!process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  liveMain(CODEX_LIVE)
    .then((code) => process.exit(code))
    .catch((e) => { console.error(redact((e as Error).message)); process.exit(1); });
}
