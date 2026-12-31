/**
 * The five fields of a cron line, for recurring clocks: minute, hour, day of month, month, day of week (0 or 7 is
 * Sunday). Each field takes `*`, a number, a range `a-b`, a step (`*` slash n) or a range with a step, and lists of those joined by commas.
 * No names and no specials: what an agent needs for "every hour" or "every weekday at nine".
 */
export type Cron = { min: Set<number>; hour: Set<number>; dom: Set<number>; mon: Set<number>; dow: Set<number> };

const RANGES: [number, number][] = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];

function field(spec: string, [low, high]: [number, number]): Set<number> {
  const out = new Set<number>();
  for (const part of spec.split(',')) {
    const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    if (!m) throw new Error(`Not a cron field: "${part}"`);
    const step = m[2] ? Number(m[2]) : 1;
    if (step < 1) throw new Error(`Not a cron field: "${part}"`);
    const [a, b] = m[1] === '*' ? [low, high] : m[1]!.includes('-') ? m[1]!.split('-').map(Number) : [Number(m[1]), Number(m[1])];
    if (a! < low || b! > high || a! > b!) throw new Error(`Not a cron field: "${part}" (allowed ${low}-${high})`);
    for (let v = a!; v <= b!; v += step) out.add(v);
  }
  return out;
}

/** Parses a cron line, or throws a message an agent can act on. */
export function parseCron(line: string): Cron {
  const parts = line.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error('A cron line has five fields: minute, hour, day of month, month, day of week.');
  const [min, hour, dom, mon, dow] = parts.map((p, i) => field(p, RANGES[i]!));
  if (dow.has(7)) { dow.delete(7); dow.add(0); }
  return { min, hour, dom, mon, dow };
}

/** The first minute after `after` (ms) that matches, in local time; null when none within a year. */
export function nextCron(c: Cron, after: number): number | null {
  const t = new Date(after + 60_000);
  t.setSeconds(0, 0);
  const end = after + 366 * 86_400_000;
  while (t.getTime() <= end) {
    if (c.mon.has(t.getMonth() + 1) && c.hour.has(t.getHours()) && c.min.has(t.getMinutes())
      && c.dom.has(t.getDate()) && c.dow.has(t.getDay())) return t.getTime();
    t.setMinutes(t.getMinutes() + 1);
  }
  return null;
}

/** "5s", "10m", "2h", "1d", or a bare number of minutes: ms, or null when it is neither. */
export function parseDuration(text: string): number | null {
  const m = /^(\d+(?:\.\d+)?)([smhd]?)$/.exec(text.trim());
  if (!m) return null;
  const n = Number(m[1]);
  return n * ({ s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, '': 60_000 } as Record<string, number>)[m[2]!]!;
}

/** A clock's `at` time: "HH:MM" today or tomorrow when passed, or anything `Date` parses; null when it is neither. */
export function parseAt(text: string, now: number): number | null {
  const t = text.trim();
  const hm = /^(\d{1,2}):(\d{2})$/.exec(t);
  if (hm) {
    const d = new Date(now);
    d.setHours(Number(hm[1]), Number(hm[2]), 0, 0);
    if (d.getTime() <= now) d.setDate(d.getDate() + 1);
    return d.getTime();
  }
  const d = new Date(t);
  return Number.isNaN(d.getTime()) ? null : d.getTime();
}
