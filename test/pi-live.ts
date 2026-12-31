// Live Pi integration check for issue #79: a real `pi-acp` in a real microVM, driven by the hub over ACP and the
// hub MCP tools, against a disposable repo. Two configurations, each recorded on its own and each with only its own
// key, so neither can fall back to the other: the Z.ai coding plan (ZAI_API_KEY) and MiniMax (MINIMAX_API_KEY).
// Pi reads the hub from its own ~/.pi/agent/mcp.json, written when the VM is created, and picks its starting model
// from AGENT_MODEL, so the check covers model selection as the plan sets it. The body is test/live-harness.ts.
//
// Explicit opt-in only, it spends real model turns:  AGENTBOX_PI_LIVE=1 npm run test:pi-live
// Needs the keys stored first (`npm run cli -- login zai` and `npm run cli -- login minimax`) and a built image.
// Key records are copied, by name only, from the project's hub.db (AGENTBOX_PI_LIVE_PROVISION_FROM, default the db of hub.config.json; #327).
// Not part of `npm test` (AGENTS.md: tests need no VM, key or network).
import { pathToFileURL } from 'node:url';
import { STRATEGIES } from '../hub/login.ts';
import { liveMain, redact, type LiveSpec } from './live-harness.ts';

const zai = STRATEGIES.find((s) => s.id === 'zai')!;
const minimax = STRATEGIES.find((s) => s.id === 'minimax')!;

export const PI_LIVE: LiveSpec = {
  issue: 79,
  optIn: 'AGENTBOX_PI_LIVE',
  resultsFile: 'pi-live-results.json',
  entryFile: 'pi-live.ts',
  agentName: 'pi-live',
  configs: [
    { id: 'zai', label: 'Z.ai coding plan (Pi)', store: zai.store, kind: 'pi', model: zai.model,
      secrets: { [zai.variable]: { store: zai.store, hosts: zai.hosts } }, versionCommand: ['pi', '--version'] },
    { id: 'minimax', label: 'MiniMax (Pi)', store: minimax.store, kind: 'pi', model: minimax.model,
      secrets: { [minimax.variable]: { store: minimax.store, hosts: minimax.hosts } }, versionCommand: ['pi', '--version'] },
  ],
};

const invokedDirectly = !!process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  liveMain(PI_LIVE)
    .then((code) => process.exit(code))
    .catch((e) => { console.error(redact((e as Error).message)); process.exit(1); });
}
