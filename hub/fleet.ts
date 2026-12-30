import { setTimeout as sleep } from 'node:timers/promises';
import { ensureVm, removeVm } from './agents.ts';
import { agentFromHarness, profileHash, type HubConfig } from './config.ts';
import { notify } from './notify.ts';
import type { Scheduler } from './scheduler.ts';
import { missingKeys } from './secrets.ts';
import type { Store } from './store.ts';
import type { Tokens } from './tokens.ts';

/** Add agents spawned in earlier runs to the config. Reads only: the CLI and the human's MCP client call it beside a running hub. */
export function restoreSpawned(cfg: HubConfig, store: Store) {
  for (const s of store.spawned()) {
    if (cfg.agents.some((a) => a.name === s.name)) continue;
    if (cfg.harnesses[s.harness]) {
      // A profile that is gone from the config is not invented: the agent comes back with its harness and role only.
      const profile = s.profile && cfg.profiles[s.profile] ? s.profile : undefined;
      if (s.profile && !profile) console.warn(`[hub] ${s.name} has no profile "${s.profile}" any more; it continues without one`);
      // The profile was edited since the agent was spawned: its next new session gets the new text, and that is said once here.
      if (profile && s.profile_hash && profileHash(cfg.profiles[profile]!) !== s.profile_hash)
        console.warn(`[hub] ${s.name}: profile "${profile}" changed since it was spawned; its next new task gets the new text`);
      cfg.agents.push(agentFromHarness(cfg, s.harness, s.name, s.role, profile));
    } else {
      // Without its harness it can never run again, so its work must not wait for it.
      store.forget(s.name);
      console.warn(`[hub] ignoring ${s.name}: harness "${s.harness}" is no longer in the config. Its tasks are free for any agent with their role.`);
    }
  }
}

/**
 * What the hub does at its start about spawned agents whose harness is gone, after restoreSpawned: they can never run
 * again, so their work must not wait for it. Only at the start: while the hub runs, a status call must not touch a task
 * an agent is still working on, even one the config no longer lists.
 */
export function forgetMissing(cfg: HubConfig, store: Store) {
  for (const s of store.spawned()) {
    if (cfg.agents.some((a) => a.name === s.name) || cfg.harnesses[s.harness]) continue;
    store.forget(s.name);
    console.warn(`[hub] forgetting ${s.name}: harness "${s.harness}" is no longer in the config. Its tasks are free for any agent with their role.`);
  }
}

/** Creates and removes agents while the hub runs. Harnesses, keys and network access always come from your config. */
export class Fleet {
  private creating = new Map<string, Promise<void>>();
  private cfg: HubConfig;
  private store: Store;
  private tokens: Tokens;
  private scheduler: Scheduler;

  constructor(cfg: HubConfig, store: Store, tokens: Tokens, scheduler: Scheduler) {
    this.cfg = cfg;
    this.store = store;
    this.tokens = tokens;
    this.scheduler = scheduler;
  }

  capacity() { return { used: this.store.spawned().length, max: this.cfg.maxSpawned }; }
  isCreating(name: string) { return this.creating.has(name); }
  /** Resolves once the agent's VM is made and it is in the pool. A name that is not being created resolves at once. */
  ready(name: string) { return this.creating.get(name) ?? Promise.resolve(); }

  /** Resolves when no VM is being created. */
  async settled() { await Promise.all(this.creating.values()); }

  /** Returns the name at once. The VM is created in the background and the result is announced. */
  spawn(harness: string, role: string, profile?: string): string {
    if (!this.cfg.harnesses[harness]) throw new Error(`Unknown harness "${harness}". Available: ${Object.keys(this.cfg.harnesses).join(', ')}`);
    if (profile && !this.cfg.profiles[profile]) throw new Error(`Unknown profile "${profile}". Available: ${Object.keys(this.cfg.profiles).join(', ') || 'none'}`);
    const { used, max } = this.capacity();
    if (used >= max) throw new Error(`Limit of ${max} spawned agents reached. Remove one first.`);
    const name = this.store.addSpawned(harness, role, this.cfg.agents.map((a) => a.name), profile, profile ? profileHash(this.cfg.profiles[profile]!) : null);
    const agent = agentFromHarness(this.cfg, harness, name, role, profile);
    const done = ensureVm(agent, this.cfg, this.store, this.scheduler.abort.signal).then(() => {
      this.tokens.add(name);
      this.cfg.agents.push(agent);
      this.scheduler.add(agent);
      notify(this.cfg, this.store, `Agent ${name} (${harness}, role ${role}) is ready.`);
    }, async (e: Error & { stderr?: string }) => {
      this.store.removeSpawned(name);
      // Ctrl-C also reaches `msb`, whose exit can be seen before the hub's own signal.
      await sleep(100);
      if (this.scheduler.stopped) return notify(this.cfg, this.store, `Agent ${name} was not created: the hub stopped while creating it.`);
      // A key msb says is gone lost its record in createVm, so the line from the start check names the fix.
      const missing = missingKeys([agent], this.store.storedSecrets());
      notify(this.cfg, this.store, `Could not create agent ${name}: ${missing.join('\n') || e.stderr?.trim() || e.message}`, null, { alsoHuman: true });
    }).finally(() => this.creating.delete(name));
    this.creating.set(name, done);
    return name;
  }

  /** Returns the queued tasks that were pinned to the agent. */
  async remove(name: string): Promise<number[]> {
    if (this.creating.has(name)) throw new Error(`${name} is still being created.`);
    const agent = this.cfg.agents.find((a) => a.name === name);
    if (!agent || !this.store.spawned().some((s) => s.name === name)) throw new Error(`${name} is not a spawned agent.`);
    const task = this.store.currentTask(name);
    if (task) throw new Error(`${name} is working on task ${task.id}. Cancel it first.`);
    // Out of the pool first, so it cannot pick up work while its VM is being deleted.
    this.scheduler.remove(name);
    this.cfg.agents.splice(this.cfg.agents.indexOf(agent), 1);
    this.tokens.remove(name);
    const unpinned = this.store.removeSpawned(name);
    if (agent.runner === 'msb') await removeVm(name);
    return unpinned;
  }
}
