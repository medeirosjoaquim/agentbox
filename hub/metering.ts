// Metering (#320): every model call an agent makes is recorded with its cost, per agent and per task, and counted
// against the run's budget. The hub sits between the agents and their model providers (it already limits the hosts a VM
// may reach), so a call is reported to the hub as it happens; the hub prices it, keeps the record and adds it up.
//
// A call whose model has no price is flagged and never counted as free: its cost is unknown, not zero. The raw
// request and response are kept only when the project asks for it (`metering.rawDir`); off by default.
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Store } from './store.ts';

/** USD per million tokens. */
export type Price = { input: number; output: number };
export type Prices = Record<string, Price>;

/** What one model call used. `agent` comes from the token that reported it, never from the body. */
export type CallInput = { model: string; tokens_in: number; tokens_out: number; latency_ms?: number; raw?: { request?: unknown; response?: unknown };
  /** The HTTP status of a forwarded call (#393); null for one the agent reported itself. */
  status?: number;
  /** Record the cost as unknown whatever the price list says: a call whose reply said what it used not. */
  unpriced?: boolean };
export type Call = { id: number; budget_id: number; agent: string; task_id: number | null; model: string; tokens_in: number; tokens_out: number;
  latency_ms: number | null; cost_usd: number | null; priced: 0 | 1; raw_path: string | null; created_at: number; status: number | null };

/** The cost of a call, or null when the model has no price: then it is unpriced, never free. */
export function costOf(prices: Prices, model: string, tokensIn: number, tokensOut: number): { usd: number | null; priced: boolean } {
  const p = prices[model];
  if (!p) return { usd: null, priced: false };
  return { usd: (tokensIn * p.input + tokensOut * p.output) / 1_000_000, priced: true };
}

/** A whole number of tokens, not negative, not a fraction; anything else is refused. */
export const tokens = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0;

export const usd = (n: number | null) => (n === null ? 'unknown' : `$${n.toFixed(6)}`);

/** What a per-dollar metric needs from the metering records. */
export type MeteredCall = Pick<Call, 'task_id' | 'cost_usd' | 'priced'>;
export type CallCost = { calls: number; cost_usd: number | null; unpriced: number; note: string };
/**
 * The denominator of a per-dollar metric, from the metering records. The total is null and said why when the records
 * are empty or when any call is unpriced: an unknown cost is never counted as zero. `taskIds` keeps only the calls of
 * those tasks; omitted means every call.
 */
export function costOfCalls(calls: MeteredCall[], taskIds?: number[]): CallCost {
  const kept = taskIds ? calls.filter((c) => c.task_id !== null && taskIds.includes(c.task_id)) : calls;
  const unpriced = kept.filter((c) => !c.priced || c.cost_usd === null).length;
  const cost_usd = kept.length === 0 ? null : unpriced ? null : kept.reduce((t, c) => t + c.cost_usd!, 0);
  return { calls: kept.length, cost_usd, unpriced, note: kept.length === 0 ? 'no metered calls' : unpriced ? `${unpriced} unpriced call${unpriced === 1 ? '' : 's'}, cost unknown` : '' };
}
/** `count` per dollar; null when the cost is unknown or zero, so it is never shown as infinite or free. */
export const perDollar = (count: number, cost: { cost_usd: number | null }) => (cost.cost_usd !== null && cost.cost_usd > 0 ? count / cost.cost_usd : null);

/**
 * Records calls in the store, prices them, adds them to the open run's budget and keeps the raw exchange when a
 * directory is configured. One file per call, named by its id, so nothing is overwritten.
 */
export class Meter {
  private store: Store;
  private prices: Prices;
  private rawDir: string | null;

  constructor(store: Store, prices: Prices, rawDir: string | null = null) {
    this.store = store; this.prices = prices; this.rawDir = rawDir;
  }

  record(agent: string, taskId: number | null, call: CallInput): Call {
    const budget = this.store.openBudget({ turns: null, timeMs: null, cost: null });
    const { usd: listed } = costOf(this.prices, call.model, call.tokens_in, call.tokens_out);
    const priced = call.unpriced ? false : listed !== null;
    const cost = priced ? listed : null; // an unpriced call has no cost to add, whatever the price list says

    const id = this.store.recordCall({ budget_id: budget.id, agent, task_id: taskId, model: call.model, tokens_in: call.tokens_in, tokens_out: call.tokens_out,
      latency_ms: call.latency_ms ?? null, cost_usd: cost, priced: priced ? 1 : 0, raw_path: null, status: call.status ?? null });
    if (this.rawDir && call.raw) {
      // One file per call, named by its id, so nothing is overwritten; the index names every file, in order.
      mkdirSync(this.rawDir, { recursive: true });
      const file = join(this.rawDir, `call-${id}.json`);
      writeFileSync(file, JSON.stringify({ id, agent, task_id: taskId, model: call.model, tokens_in: call.tokens_in, tokens_out: call.tokens_out,
        latency_ms: call.latency_ms ?? null, cost_usd: cost, priced, request: call.raw.request ?? null, response: call.raw.response ?? null }, null, 2) + '\n', { mode: 0o600 });
      appendFileSync(join(this.rawDir, 'index.jsonl'), JSON.stringify({ id, file }) + '\n');
      this.store.setCallRawPath(id, file);
    }
    const made = this.store.call(id)!;
    // A metering event: one per recorded call, so a live client (#654) refreshes as calls complete without polling.
    this.store.event('call', agent, `${call.model}: ${call.tokens_in}+${call.tokens_out} tokens${made.priced && made.cost_usd !== null ? `, ${usd(made.cost_usd)}` : ', unpriced'}`, taskId);
    return made;
  }

  /** Per task and per agent, from the recorded calls; `unpriced` counts the calls with no price, whose cost is unknown. */
  sums(sinceBudgetId?: number) {
    const calls = this.store.calls(sinceBudgetId);
    const by = (key: (c: Call) => string) => {
      const m = new Map<string, { calls: number; tokens_in: number; tokens_out: number; cost_usd: number; unpriced: number }>();
      for (const c of calls) {
        const k = key(c);
        const s = m.get(k) ?? { calls: 0, tokens_in: 0, tokens_out: 0, cost_usd: 0, unpriced: 0 };
        s.calls++; s.tokens_in += c.tokens_in; s.tokens_out += c.tokens_out;
        if (c.cost_usd === null || !c.priced) s.unpriced++; else s.cost_usd += c.cost_usd;
        m.set(k, s);
      }
      return [...m].map(([k, s]) => ({ key: k, ...s }));
    };
    const total = calls.reduce((t, c) => t + (c.priced && c.cost_usd !== null ? c.cost_usd : 0), 0);
    return { calls: calls.length, cost_usd: total, unpriced: calls.filter((c) => !c.priced).length, by_task: by((c) => String(c.task_id)), by_agent: by((c) => c.agent) };
  }
}
