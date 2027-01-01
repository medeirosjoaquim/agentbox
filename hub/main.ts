import { ensureVm, sweepSecretDirs } from './agents.ts';
import { Bots, startBotServer } from './bots.ts';
import { CONFIG_PATH, loadConfig } from './config.ts';
import { Fleet, forgetMissing, restoreSpawned } from './fleet.ts';
import { Verify } from './verify.ts';
import { Repo, cwdProblem, repoProblem } from './repo.ts';
import { workspaceProblem } from './workspace.ts';
import { Scheduler } from './scheduler.ts';
import { keyUsers, missingKeys } from './secrets.ts';
import { startServer } from './server.ts';
import { Store } from './store.ts';
import { Tokens } from './tokens.ts';
import { doctor } from './doctor.ts';
import { uiUrl } from './ui.ts';
import { dirname } from 'node:path';

const cfg = loadConfig(CONFIG_PATH);
// `agentbox ui --port N` starts the hub on another port when it is not already running.
const portAt = process.argv.indexOf('--port');
if (portAt >= 0) {
  const raw = process.argv[portAt + 1];
  if (!raw || !/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > 65535) { console.error('--port takes a number from 1 to 65535'); process.exit(1); }
  cfg.port = Number(raw);
}
const store = new Store(cfg.db);
// No turn of an earlier run is live, so all mail it claimed is delivered again, under the same ids.
store.recoverClaims();
restoreSpawned(cfg, store);
forgetMissing(cfg, store);
/** Ends the hub with `why`, then the first red line of the preflight, so the fix is named where the user stands (#395). */
const refuse = async (why: string): Promise<never> => {
  const first = (await doctor(cfg, store.storedSecrets(), { quick: true })).find((c) => c.status === 'red');
  console.error(`${why}${first ? `\nnpm run cli -- doctor says: ${first.check}: ${first.detail.replace(/\n/g, ' | ')}\n  fix: ${first.fix}` : ''}\nThe hub did not start.`);
  process.exit(1);
};
// Before anything listens or a VM is made: a wrong repository path would otherwise fail on every turn of the orchestrator (#338).
if (cfg.repo) {
  const problem = await repoProblem(cfg.repo);
  if (problem) {
    await refuse(`${problem}\nFix "repo.path" in the config (or remove "repo" to run without a mirror).`);
  }
}
// Before anything listens or a VM is made: a local agent working in the hub's own directories would check the mirror out over them (#347).
{
  const problems = cfg.agents.map((a) => cwdProblem(a, cfg.repo) ?? workspaceProblem(a, cfg.workspace.root)).filter((p): p is string => p !== null);
  if (problems.length) {
    await refuse(problems.join('\n') + '\nGive each of these agents its own "cwd" (an empty directory).');
  }
}
// Names only, and before anything listens or a VM is made: a missing key would otherwise fail inside the VM.
const missing = missingKeys(keyUsers(cfg), store.storedSecrets());
if (missing.length) await refuse(missing.join('\n'));
const tokens = new Tokens(cfg.agents.map((a) => a.name));
const bots = new Bots();
for (const b of cfg.bots) bots.register(b.name, b.role);
// Bot tokens are loopback-only credentials; write them next to the database with mode 0600 so a script can
// authenticate, instead of printing secrets to a log.
bots.writeTokens(dirname(cfg.db));
const repo = cfg.repo && new Repo(cfg.repo, store);
const scheduler = new Scheduler(cfg, store, tokens, repo);
const fleet = new Fleet(cfg, store, tokens, scheduler);
// Verification runs wait here for a token of the fleet's budget (#280).
const verify = new Verify(cfg);

// Listens before any VM work, so a port in use ends the hub with nothing to clean up. No agent has a turn yet.
const http = await startServer({ cfg, store, tokens, scheduler, fleet, repo, bots, verify }).catch((e: NodeJS.ErrnoException) => {
  console.error(e.code === 'EADDRINUSE'
    ? `Port ${cfg.port} is in use. Is a hub already running? If not, set another "port" in the config.`
    : `Could not listen on port ${cfg.port}: ${e.message}`);
  process.exit(1);
});
// The bot endpoint is loopback-only and shares the hub's process; it never takes a port from the config.
const botHttp = await startBotServer({ cfg, store, bots });
await sweepSecretDirs();

let stopping = false;
const created = (async () => {
  for (const a of cfg.agents) if (!stopping) await ensureVm(a, cfg, store, scheduler.abort.signal);
})();

// A test can ask for the interruption a crash leaves behind (#237): the task of the named agent stays open, marked
// interrupted, and the hub keeps running. The next turn on it does not count as an attempt.
if (process.env.AGENTBOX_INTERRUPT_MARK) {
  process.once('SIGUSR1', () => {
    const name = process.env.AGENTBOX_INTERRUPT_MARK!;
    const task = store.currentTask(name);
    if (task) store.markInterrupted(task.id);
  });
}

// Registered before the VMs exist, so Ctrl-C during their creation still cleans up.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    stopping = true;
    verify.stop(); // what waits for a verify token is refused; a running verify ends by its timeout
    http.closeAllConnections();
    http.close();
    botHttp.closeAllConnections();
    botHttp.close();
    // Ends turns at once, lets VM creation finish or clean up (for a limited time), then stops the VMs.
    // A second signal ends the hub at once.
    void scheduler.stop(Promise.allSettled([created, fleet.settled()])).finally(() => process.exit(0));
  });
}

try {
  await created;
} catch (e) {
  if (!stopping) {
    // A creation that found a key gone forgot its record (createVm), so the check from the start names it again.
    const missing = missingKeys(keyUsers(cfg), store.storedSecrets());
    if (missing.length) await refuse(missing.join('\n'));
    const err = e as Error & { stderr?: string };
    console.error(`Could not create a VM: ${err.stderr?.trim() || err.message}`);
    process.exit(1);
  }
}
scheduler.onRunFinished = () => {
  console.log('run finished; stopping the hub');
  void scheduler.stop(Promise.allSettled([created, fleet.settled()])).finally(() => process.exit(0));
};
if (!stopping) {
  scheduler.start();
  console.log(`hub on 127.0.0.1:${cfg.port}: ${cfg.agents.map((a) => a.name).join(', ')}`);
  console.log(`ui on ${uiUrl(cfg.port)}`);
}
