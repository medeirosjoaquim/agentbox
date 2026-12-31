// The coordination pattern of one task (#279, from the design in #276): a property of the task, declared in its
// spec and enforced by the hub, never by a prompt. A spec may carry a block of plain `key: value` lines, at the end
// or ended by a blank line before the rest of the spec (#319 puts it first):
//
//   coordination:
//     pattern: pair
//     reviewer: reviewer
//     merge: lead
//
// Without the block a task behaves as before.
import { z } from 'zod';

const key = z.string().regex(/^[a-z][a-z0-9-]{0,30}$/);
export const Coordination = z.object({
  pattern: z.enum(['solo', 'pair', 'swarm']),
  /** pair: the role, or the agent, that reviews. */
  reviewer: key.optional(),
  /** swarm: the lane the task runs in, and how many claimed tasks of that lane may run a turn at once. */
  lane: z.number().int().min(0).optional(),
  max_concurrency: z.number().int().min(1).max(50).optional(),
  /** Who brings the reviewed work into the project: the lead (told by the hub) or the human. Default: as before. */
  merge: z.enum(['lead', 'human']).optional(),
  /** How mail reaches the task's agent during a turn (#319): midturn, turn_boundary or pull. Overrides the agent's profile. */
  delivery: z.enum(['midturn', 'turn_boundary', 'pull']).optional(),
  /** Set by the hub on the review task a pair creates: the task it is the verdict for. */
  review_of: z.number().int().optional(),
  /** Set by the hub on the review task: what the worker reported, kept for the original's result. */
  work_summary: z.string().max(4000).optional(),
}).strict();
export type Coordination = z.infer<typeof Coordination>;

const LINE = /^([a-z_]+):\s*(\S.*)$/;

/**
 * The block at the very end of the spec, if any: a line `coordination:` and then only `key: value` lines (blank
 * lines allowed). Throws when the block is there but not valid, so a typo is refused when the task is made,
 * not found when the work is done.
 */
export function parseCoordination(spec: string): Coordination | null {
  const lines = spec.split('\n');
  const at = lines.findIndex((l) => l.trim().toLowerCase() === 'coordination:');
  if (at < 0) return null;
  const raw: Record<string, string> = {};
  for (const line of lines.slice(at + 1)) {
    // A blank line after the first entry ends the block; what follows is spec text again.
    if (!line.trim()) { if (Object.keys(raw).length) break; continue; }
    const m = LINE.exec(line.trim());
    if (!m) throw new Error(`coordination block: expected "key: value", got ${JSON.stringify(line.trim())}`);
    raw[m[1]!] = m[2]!;
  }
  const parsed = Coordination.safeParse({
    pattern: raw.pattern,
    reviewer: raw.reviewer,
    lane: raw.lane === undefined ? undefined : Number(raw.lane),
    max_concurrency: raw.max_concurrency === undefined ? undefined : Number(raw.max_concurrency),
    merge: raw.merge,
    delivery: raw.delivery,
  });
  if (!parsed.success) throw new Error(`coordination block: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  const c = Object.fromEntries(Object.entries(parsed.data).filter(([, v]) => v !== undefined)) as Coordination;
  if (c.pattern === 'pair' && !c.reviewer) throw new Error('coordination block: pair needs a reviewer.');
  if (c.pattern === 'swarm' && c.max_concurrency === undefined) throw new Error('coordination block: swarm needs max_concurrency.');
  return c;
}

/** The spec without the block: the pattern is enforced by the hub, so the agent is only told it exists. */
export function stripCoordination(spec: string): string {
  const lines = spec.split('\n');
  const at = lines.findIndex((l) => l.trim().toLowerCase() === 'coordination:');
  if (at < 0) return spec;
  let end = at + 1;
  while (end < lines.length && (lines[end]!.trim() || end === at + 1)) end++;
  return [...lines.slice(0, at), ...lines.slice(end)].join('\n').trim();
}

/** As the board and the prompts name it. */
export function describeCoordination(c: Coordination | null): string {
  if (!c) return '';
  const delivery = c.delivery ? `, delivery ${c.delivery}` : '';
  if (c.pattern === 'pair') return `pair, reviewed by ${c.review_of ? `task ${c.review_of}` : c.reviewer}${c.merge ? `, merge ${c.merge}` : ''}${delivery}`;
  if (c.pattern === 'swarm') return `swarm, lane ${c.lane ?? 'any'}, at most ${c.max_concurrency} at a time${delivery}`;
  return `solo${delivery}`;
}
