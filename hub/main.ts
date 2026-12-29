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

let stopping = false;
let http: Awaited<ReturnType<typeof startServer>> | undefined;
const created = (async () => {
  for (const a of cfg.agents) if (!stopping) await ensureVm(a, cfg, store, scheduler.abort.signal);
})();

// Registered before the VMs exist, so Ctrl-C during their creation still cleans up.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    stopping = true;
    http?.closeAllConnections();
    http?.close();
    // Ends turns at once, lets VM creation finish or clean up (for a limited time), then stops the VMs.
    // A second signal ends the hub at once.
    void scheduler.stop(Promise.allSettled([created, fleet.settled()])).finally(() => process.exit(0));
  });
}

try {
  await created;
} catch (e) {
  if (!stopping) {
    const err = e as Error & { stderr?: string };
    console.error(`Could not create a VM: ${err.stderr?.trim() || err.message}`);
    process.exit(1);
  }
}
if (!stopping) {
  http = await startServer({ cfg, store, tokens, scheduler, fleet, repo });
  scheduler.start();
  console.log(`hub on 127.0.0.1:${cfg.port}: ${cfg.agents.map((a) => a.name).join(', ')}`);
}
