// Rendering of resolved addresses (#603, part of #580): the RESOLVER section on the text board and the human page.
// The resolver itself lives in hub/address.ts; this only lays out what it returns for the hub's address space.
import { resolveAddress, type AddressBook } from './address.ts';
import type { Store } from './store.ts';

/** One row of the RESOLVER section: the input address, its kind, what it names, the canonical form and who it reaches. */
export type ResolverRow = {
  input: string;
  kind: string;
  target: string;
  canonical: string;
  members: string[];
  problem: string | null;
};

const rowText = (r: ResolverRow) => `${r.input} -> kind ${r.kind}, target ${r.target}, canonical ${r.canonical}; `
  + (r.problem ? `refused: ${r.problem}` : `reaches: ${r.members.length ? r.members.join(', ') : 'nobody'}`);

/** The hub's address space, resolved right now: each known member, human, every team and channel, and coop:. */
export function resolverRows(store: Store, members: string[], maxCoopFanout: number, sender = 'hub'): ResolverRow[] {
  const known = [...new Set(members)].sort();
  const book: AddressBook = { members: known, store, maxCoopFanout };
  const rows: ResolverRow[] = [];
  const add = (input: string, kind: string, target: string, canonical: string) => {
    const r = resolveAddress(input, sender, book);
    rows.push('problem' in r
      ? { input, kind, target, canonical, members: [], problem: r.problem }
      : { input, kind, target, canonical, members: r.members, problem: null });
  };
  for (const name of known) add(`member:${name}`, 'member', name, `member:${name}`);
  add('human', 'human', 'the operator', 'human');
  for (const t of store.teams().filter((t) => t.state !== 'dissolved')) add(`team:${t.name}`, 'team', `${t.name} (#${t.id})`, `team:${t.id}`);
  for (const r of store.rooms()) add(`ch:${r.name}`, 'channel', r.name, `ch:${r.name}`);
  add('coop:', 'coop', 'everyone else', 'coop:');
  return rows;
}

/** The RESOLVER section's lines, shared by the board and the human page. */
export function resolverLines(store: Store, members: string[], maxCoopFanout: number, sender = 'hub'): string[] {
  return resolverRows(store, members, maxCoopFanout, sender).map(rowText);
}
