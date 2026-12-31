// Turns one results directory of the harness into the tables and message graphs of a report:
//   node eval/report.ts eval/results/<timestamp>
// Prints markdown: the summary table, the communication metrics per configuration (mean over the repetitions), the
// task results, and for run 1 of each configuration a message graph of who talked to whom (direct messages from the
// event log, coordination room posts from the metrics).
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { LogLine } from './metrics.ts';

// Usage: node eval/report.ts <results dir>  (the directory the harness wrote; eval/reports/report-1/results holds one)

type Metrics = { config: string; repetition: number; success: number; tasks: { task: string; ok: boolean; status: string; ms: number | null }[]; wall_ms: number; turns: Record<string, number>; turns_mean: number;
  messages: number; room_posts?: number; reassignments: number; interventions: number; communication: number; cost_usd: number | null };
type Comm = { lead: string | null; time_to_first_claim: { median_ms: number | null; p90_ms: number | null; n: number }; idle_fraction: { mean: number; max: number }; lead_turns_per_completed_task: number | null;
  messages_per_task: Record<string, number>; stalls: Record<string, number>; wasted: Record<string, number>; rework_rate: number | null; agents: { name: string; turns: number; idle_fraction: number }[] };

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const f = (x: number, d = 1) => x.toFixed(d);

export function reportTables(dir: string): string {
  const configs = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  const load = <T,>(file: string): T | null => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as T : null);
  const runs = configs.flatMap((c) => readdirSync(join(dir, c)).filter((f) => /^run-\d+\.metrics\.json$/.test(f)).map((f) => ({ config: c, run: Number(/run-(\d+)/.exec(f)![1]), metrics: load<Metrics>(join(dir, c, f))!, comm: load<Comm>(join(dir, c, f.replace('.metrics.json', '.communication.json'))), log: load<{ log: LogLine[] }>(join(dir, c, f.replace('.metrics.json', '.events.json')))?.log ?? [] })));
  const out: string[] = [];
  // Sample standard deviation (n-1): with three repetitions the population one understates the spread.
  const sd = (xs: number[]) => { const m = mean(xs); return xs.length > 1 ? Math.sqrt(mean(xs.map((x) => (x - m) ** 2)) * xs.length / (xs.length - 1)) : 0; };
  // success is a count of tasks that passed; turns_mean is task turns (task_turns rows) over agents, so it counts
  // work turns only, not the claim turn before each (the agents table below counts every turn started).
  out.push('## Results\n', '| configuration | runs | success | wall s | task turns per agent | cost usd | messages (direct) | room posts | communication |', '|---|---|---|---|---|---|---|---|---|');
  for (const c of configs) {
    const r = runs.filter((x) => x.config === c);
    if (!r.length) continue; // a configuration's directory without run files
    const cost = r.every((x) => x.metrics.cost_usd === null) ? '-' : f(mean(r.map((x) => x.metrics.cost_usd ?? 0)), 4);
    out.push(`| ${c} | ${r.length} | ${f(mean(r.map((x) => x.metrics.success / x.metrics.tasks.length)) * 100, 0)}% | ${f(mean(r.map((x) => x.metrics.wall_ms / 1000)))} ± ${f(sd(r.map((x) => x.metrics.wall_ms / 1000)))} | ${f(mean(r.map((x) => x.metrics.turns_mean)))} | ${cost} | ${f(mean(r.map((x) => x.metrics.messages)))} | ${f(mean(r.map((x) => x.metrics.room_posts ?? 0)))} | ${f(mean(r.map((x) => x.metrics.communication)))} |`);
  }
  out.push('\n## Communication metrics (mean over the repetitions; eval/rubric.md defines each)\n', '| configuration | time to first claim (median / p90) | idle fraction (mean) | lead turns per task | messages per task (assignment, report, verdict, nudge, escalation, other) | stalls (unowned while idle, waiting on verdict, lead silent) | wasted (double claims, redone) | rework |', '|---|---|---|---|---|---|---|---|');
  for (const c of configs) {
    const r = runs.filter((x) => x.config === c && x.comm);
    if (!r.length) continue;
    const m = (g: (x: Comm) => number) => mean(r.map((x) => g(x.comm!)));
    const msg = (k: string) => f(m((x) => x.messages_per_task[k] ?? 0), 2);
    out.push(`| ${c} | ${f(m((x) => (x.time_to_first_claim.median_ms ?? 0) / 1000))} s / ${f(m((x) => (x.time_to_first_claim.p90_ms ?? 0) / 1000))} s | ${(m((x) => x.idle_fraction.mean) * 100).toFixed(0)}% | ${r[0]!.comm!.lead_turns_per_completed_task === null ? '-' : f(m((x) => x.lead_turns_per_completed_task ?? 0), 2)} | ${f(m((x) => x.messages_per_task.total ?? 0), 2)} (${msg('assignment')}, ${msg('report')}, ${msg('verdict')}, ${msg('nudge')}, ${msg('escalation')}, ${msg('other')}) | ${f(m((x) => x.stalls.unowned_while_idle))}, ${f(m((x) => x.stalls.waiting_on_verdict))}, ${f(m((x) => x.stalls.lead_silent_with_work_unowned))} | ${f(m((x) => x.wasted.double_claims))}, ${f(m((x) => x.wasted.redone))} | ${r[0]!.comm!.rework_rate === null ? '-' : (m((x) => x.rework_rate ?? 0) * 100).toFixed(0) + '%'} |`);
  }
  out.push('\n## Agents in run 1 (every turn started: the claim turn and the work turn of each task)\n', '| configuration | agent | turns started | idle fraction |', '|---|---|---|---|');
  for (const c of configs) for (const a of runs.find((x) => x.config === c && x.run === 1)?.comm?.agents ?? []) out.push(`| ${c} | ${a.name} | ${a.turns} | ${(a.idle_fraction * 100).toFixed(0)}% |`);
  // Every configuration ran the same task list, so one column list serves; a configuration on another list gets its own row.
  const first = runs[0];
  if (first) {
    out.push('\n## Tasks (ok in every repetition, or passes over repetitions)\n', '| configuration | ' + first.metrics.tasks.map((t) => t.task).join(' | ') + ' |', '|---|' + first.metrics.tasks.map(() => '---').join('|') + '|');
    for (const c of configs) {
      const r = runs.filter((x) => x.config === c);
      if (!r.length || r.some((x) => x.metrics.tasks.map((t) => t.task).join() !== first.metrics.tasks.map((t) => t.task).join())) continue;
      out.push(`| ${c} | ${first.metrics.tasks.map((t, i) => r.every((x) => x.metrics.tasks[i]!.ok) ? 'ok' : `${r.filter((x) => x.metrics.tasks[i]!.ok).length}/${r.length}`).join(' | ')} |`);
    }
  }
  out.push('\n## Message graphs (run 1)\n', 'Nodes are agents and the human; an edge is a direct message (from the event log) or a coordination room post (counted in the metrics); the label is how many.\n');
  for (const c of configs) {
    const x = runs.find((y) => y.config === c && y.run === 1);
    if (!x) continue;
    const edges = new Map<string, number>();
    for (const l of x.log) if (l.kind === 'delivery' && l.agent) {
      const to = /to (\S+)/.exec(l.summary)?.[1];
      if (to) edges.set(`${l.agent}->${to}`, (edges.get(`${l.agent}->${to}`) ?? 0) + 1);
    }
    const posts = x.metrics.room_posts ?? 0;
    const nodes = new Set<string>(['human', 'hub', ...(x.comm?.agents.map((a) => a.name) ?? [])]);
    out.push(`### ${c}\n`, edges.size || posts ? '```mermaid\nflowchart LR' : 'No message in this run: no direct delivery and no coordination room post.\n');
    if (!edges.size && !posts) continue;
    for (const [e, n] of edges) { const [from, to] = e.split('->'); nodes.add(from!); nodes.add(to!); }
    for (const n of nodes) out.push(`  ${n}[${n}]`);
    for (const [e, n] of edges) { const [from, to] = e.split('->'); out.push(`  ${from} -- "${n}" --> ${to}`); }
    if (posts) out.push(`  room["coordination room: ${posts} post(s)"]`);
    out.push('```\n');
  }
  return out.join('\n');
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) console.log(reportTables(process.argv[2]!));
