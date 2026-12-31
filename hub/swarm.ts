// Matching for message-based self-organization (#354, part 2), on top of the roster, offers and help requests of
// part 1. Pure code: who is woken for a help request, and which offer wins. The hub decides, never a prompt.
import type { Store } from './store.ts';

/** Politeness (#319): how many agents one request may wake, and how short a word must be to count as a skill. */
export const SWARM_LIMITS = { woken: 3, minWord: 2 };

export type RosterEntry = ReturnType<Store['roster']>[number];
export type Offer = ReturnType<Store['offers']>[number];

/** The words of a text that could name a skill: lowercase, at least three characters. */
export const words = (text: string) => new Set(text.toLowerCase().split(/[^a-z0-9-]+/).filter((w) => w.length >= SWARM_LIMITS.minWord));

/**
 * The agents to wake for a request for `what`: those whose announced skills appear in it, the free ones first, then
 * the ones with the least open work. Never the requester, and never more than `woken`.
 */
export function matchHelpers(what: string, roster: RosterEntry[], exclude: string, load: (agent: string) => number): string[] {
  const wanted = words(what);
  return roster
    .filter((r) => r.agent !== exclude && r.can.some((c) => wanted.has(c.toLowerCase())))
    .sort((a, b) => Number(b.free) - Number(a.free) || load(a.agent) - load(b.agent) || a.agent.localeCompare(b.agent))
    .slice(0, SWARM_LIMITS.woken)
    .map((r) => r.agent);
}

/**
 * Which offer wins for a task described by `text`: the most announced skills named in it, then a free agent, then
 * the one with the least open work. Never `exclude` (the agent that asked for help does not answer itself).
 */
export function bestOffer(text: string, offers: Offer[], roster: RosterEntry[], exclude: string | null, load: (agent: string) => number): Offer | undefined {
  const wanted = words(text);
  const skills = new Map(roster.map((r) => [r.agent, r]));
  return offers
    .filter((o) => o.agent !== exclude)
    .map((o) => ({ o, r: skills.get(o.agent) }))
    .sort((a, b) => overlap(b, wanted) - overlap(a, wanted) || Number(!!b.r?.free) - Number(!!a.r?.free) || load(a.o.agent) - load(b.o.agent) || a.o.at - b.o.at)
    .map(({ o }) => o)[0];
}
/** Whether `agent` announced a skill that `text` names. */
export const skillsIn = (text: string, agent: string, roster: RosterEntry[]) => overlap({ r: roster.find((x) => x.agent === agent) }, words(text)) > 0;

const overlap = ({ r }: { r?: RosterEntry }, wanted: Set<string>) => (r?.can ?? []).filter((c) => wanted.has(c.toLowerCase())).length;
