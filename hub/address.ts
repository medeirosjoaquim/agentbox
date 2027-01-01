// FLOW-1 (#580, epic #579): one address grammar for every send. The mainframe's address space (board address, channel
// number) becomes four kinds of address that all resolve, right now, to a list of recipients:
//   member:<name>   one agent or bot by its name; "human" is the operator
//   team:<id|name>   the current members of a team, by id or by name (names are matched as identifiers: case and
//                    runs of space or dash do not matter)
//   ch:<name>        the members of a channel (a room)
//   coop:            every active member but the sender, bounded by `maxCoopFanout`
// Parsing and resolution never guess: an unknown, empty or ambiguous address is refused with the reason. Nothing is
// delivered partly: the recipients are resolved completely before the first message is written.
import type { Store } from './store.ts';

export type Address =
  | { kind: 'member'; name: string }
  | { kind: 'human' }
  | { kind: 'team'; key: string }
  | { kind: 'channel'; name: string }
  | { kind: 'coop' };

export type Parsed = { address: Address; text: string } | { problem: string };
export type Resolved = { address: Address; text: string; members: string[] } | { problem: string };

/** The prefix of an address, so a plain agent name still means its member. */
const looksLikeAddress = (to: string) => /^(member:|team:|ch:|coop:|human$)/.test(to);

/** `to` as an address: a bare name is `member:<name>`, the word "human" is the operator. */
export function parseAddress(to: string): Parsed {
  const text = to.trim();
  if (!text) return { problem: 'Empty address: use member:<name>, team:<id|name>, ch:<name>, coop: or human.' };
  if (text === 'human') return { address: { kind: 'human' }, text };
  const m = /^(member|team|ch|coop):(.*)$/.exec(text);
  if (!m) return { address: { kind: 'member', name: text }, text };
  const [, kind, rest] = m!;
  if (kind === 'coop') return rest.trim() ? { problem: `coop: takes nothing after the colon (got "${text}"); it means every active member.` } : { address: { kind: 'coop' }, text };
  if (!rest.trim()) return { problem: `Empty ${kind === 'ch' ? 'channel' : kind} address: ${kind}: needs a ${kind === 'team' ? 'team id or name' : 'name'}.` };
  if (kind === 'member') return { address: { kind: 'member', name: rest.trim() }, text };
  if (kind === 'team') return { address: { kind: 'team', key: rest.trim() }, text };
  return { address: { kind: 'channel', name: rest.trim() }, text };
}

/** Names are compared as identifiers are: lowercase, and runs of spaces or dashes as one dash. */
export const identifier = (s: string) => s.trim().toLowerCase().replace(/[\s-]+/g, '-');

export type AddressBook = {
  members: string[]; // every active member: agents and bots
  store: Pick<Store, 'teams' | 'teamMembers' | 'room' | 'rooms'>;
  maxCoopFanout: number;
};

/**
 * Who `to` expands to right now, for a sender. The sender is left out of every group: nobody is messaged by their own
 * send. Each unknown name is refused; a group nobody else is in is refused too.
 */
export function resolveAddress(to: string, sender: string, book: AddressBook): Resolved {
  const p = parseAddress(to);
  if ('problem' in p) return p;
  const others = (names: string[]) => [...new Set(names)].filter((n) => n !== sender);
  switch (p.address.kind) {
    case 'human':
      return { ...p, members: sender === 'human' ? [] : ['human'] };
    case 'member': {
      const name = p.address.name;
      if (!book.members.includes(name)) return { problem: `Unknown member "${name}". Use list_agents for the names.` };
      return { ...p, members: others([name]) };
    }
    case 'team': {
      const key = p.address.key;
      const byId = /^\d+$/.test(key) ? book.store.teams().find((t) => t.id === Number(key)) : undefined;
      const matches = byId ? [byId] : book.store.teams().filter((t) => identifier(t.name) === identifier(key));
      if (!matches.length) return { problem: `Unknown team "${key}". No team has that id or name.` };
      if (matches.length > 1) return { problem: `Ambiguous team "${key}": ${matches.map((t) => `#${t.id} "${t.name}"`).join(', ')}. Use the id.` };
      const t = matches[0]!;
      if (t.state === 'dissolved') return { problem: `Team "${t.name}" (#${t.id}) is dissolved; it has no members to write to.` };
      return { ...p, members: others(book.store.teamMembers(t.id).map((m) => m.agent)) };
    }
    case 'channel': {
      const name = p.address.name;
      const exact = book.store.room(name);
      const all = exact ? [exact] : [];
      // A channel name is matched as an identifier too when no room has it exactly.
      if (!exact) for (const r of book.store.rooms()) if (identifier(r.name) === identifier(name)) all.push(r);
      if (!all.length) return { problem: `Unknown channel "${name}". No room has that name.` };
      if (all.length > 1) return { problem: `Ambiguous channel "${name}": ${all.map((r) => `"${r.name}"`).join(', ')}. Use the exact room name.` };
      return { ...p, members: others(all[0]!.members) };
    }
    case 'coop': {
      const members = others(book.members);
      if (!members.length) return { problem: 'coop: nobody else is active.' };
      if (members.length > book.maxCoopFanout) return { problem: `coop: expands to ${members.length} members, over the limit of ${book.maxCoopFanout} (maxCoopFanout). Write to a team or a channel instead.` };
      return { ...p, members };
    }
  }
}
