// Live Codex integration check for issue #77: a real `codex-acp` in a real microVM, driven by the hub over ACP and the
// hub MCP tools, against a disposable repo. One configuration, the OpenAI API key (OPENAI_API_KEY), set up in the VM by
// the hub's `codex login --with-api-key` from the host store reference, so a clean VM needs no interactive login; the
// ChatGPT subscription sign-in is tracked separately in #11. The body is test/live-harness.ts.
//
// Explicit opt-in only, it spends real model turns:  AGENTBOX_CODEX_LIVE=1 npm run test:codex-live
// Needs the key stored first (`npm run cli -- login openai`) and a built image. Not part of `npm test`.
import { pathToFileURL } from 'node:url';
import { STRATEGIES } from '../hub/login.ts';
import { liveMain, redact, type LiveSpec } from './live-harness.ts';

const openai = STRATEGIES.find((s) => s.id === 'openai')!;

export const CODEX_LIVE: LiveSpec = {
  issue: 77,
  optIn: 'AGENTBOX_CODEX_LIVE',
  resultsFile: 'codex-live-results.json',
  entryFile: 'codex-live.ts',
  agentName: 'codex-live',
  configs: [
    { id: 'apikey', label: 'OpenAI API key', store: openai.store, kind: 'codex',
      secrets: { [openai.variable]: { store: openai.store, hosts: openai.hosts } }, versionCommand: ['codex', '--version'] },
  ],
};

const invokedDirectly = !!process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  liveMain(CODEX_LIVE)
    .then((code) => process.exit(code))
    .catch((e) => { console.error(redact((e as Error).message)); process.exit(1); });
}
