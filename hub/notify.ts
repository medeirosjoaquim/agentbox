import type { HubConfig } from './config.ts';
import type { Store } from './store.ts';

/** Tell the orchestrator what you did yourself, so it does not misread what follows. */
export function tellLead(cfg: HubConfig, store: Store, body: string, taskId: number) {
  if (cfg.agents.some((a) => a.orchestrator)) notify(cfg, store, body, taskId);
}

/** Sends what an earlier run committed with a finished task and could not tell, each exactly once. Called when the hub starts. */
export function deliverEvents(cfg: HubConfig, store: Store) {
  store.deliverEvents((e) => notify(cfg, store, e.body, e.taskId, { alsoHuman: e.alsoHuman }));
}

/** Tell whoever is in charge: the orchestrator agent if there is one, otherwise you. */
export function notify(cfg: HubConfig, store: Store, body: string, taskId: number | null = null, opts: { alsoHuman?: boolean } = {}) {
  const lead = cfg.agents.find((a) => a.orchestrator)?.name;
  store.event('notify', null, `told ${lead ?? 'human'}${taskId ? ` about task ${taskId}` : ''}`); // the body stays out of the timeline
  store.send({ from: 'hub', to: lead ?? 'human', body, taskId });
  if (lead && opts.alsoHuman) store.send({ from: 'hub', to: 'human', body, taskId });
}
