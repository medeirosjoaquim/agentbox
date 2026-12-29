import { ensureVm } from './agents.ts';
import { CONFIG_PATH, loadConfig } from './config.ts';
import { Fleet, restoreSpawned } from './fleet.ts';
import { Repo } from './repo.ts';
import { Scheduler } from './scheduler.ts';
import { startServer } from './server.ts';
import { Store } from './store.ts';
import { Tokens } from './tokens.ts';

const cfg = loadConfig(CONFIG_PATH);
const store = new Store(cfg.db);
restoreSpawned(cfg, store);
const tokens = new Tokens(cfg.agents.map((a) => a.name));
const repo = cfg.repo && new Repo(cfg.repo, store);
const scheduler = new Scheduler(cfg, store, tokens, repo);
const fleet = new Fleet(cfg, store, tokens, scheduler);

try {
  for (const a of cfg.agents) await ensureVm(a, cfg);
} catch (e) {
  const err = e as Error & { stderr?: string };
  console.error(`Could not create a VM: ${err.stderr?.trim() || err.message}`);
  process.exit(1);
}
const http = await startServer({ cfg, store, tokens, scheduler, fleet, repo });
scheduler.start();
console.log(`hub on 127.0.0.1:${cfg.port}: ${cfg.agents.map((a) => a.name).join(', ')}`);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    http.closeAllConnections();
    http.close();
    // Waits for the VMs to stop. A second signal ends the hub at once.
    void scheduler.stop().finally(() => process.exit(0));
  });
}
