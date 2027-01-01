// Run report (#353): how a hub run went and how the agents coordinated, from the append-only event log (#321) and
// what the hub already keeps: tasks and their turns, messages and room posts, claims, the timeline, metered calls.
// Read-only, from the database alone. `buildReport` makes the data, `reportMarkdown` and `reportHtml` render it.
// Bodies never enter the report: who talked to whom, when, how often, how urgently, and what it cost.
import { age } from './board.ts';
import { Meter } from './metering.ts';
import type { LogEvent, Store } from './store.ts';

export type ReportAgent = { name: string; role: string | null; turns: number; active_ms: number; taskless_turns: number; tasks_done: number; tasks_failed: number; stalls: number; retries: number; messages_sent: number; cost_usd: number | null; help: { requests: number; resolved: number; median_resolve_ms: number | null; helped: number } }; export type ReportTask = { id: number; title: string; role: string; status: string; owner: string | null; claimed_by: string | null; claims: number; started_at: number | null; ended_at: number | null; turns: number; retries: number; outcome: string | null };
export type ReportEdge = { from: string; to: string; kind: 'dm' | 'room'; room: string | null; urgent: number; count: number };
export type RunReport = {
  run: { id: string; started_at: number | null; stopped_at: number | null; events: number; first_seq: number | null; last_seq: number | null };
  agents: ReportAgent[];
  /** How work reached the agents in this run, from the hub's `routing` event; null for a run before the knob (#453). */
  routing: string | null;
  tasks: ReportTask[];
  /** Who talked to whom: direct messages, and posts in a room read as edges from author to each other member. */
  messages: ReportEdge[];
  claims: { task: number; title: string; agent: string | null; changes: number }[];
  stalls: { at: number; text: string }[];
  cost: { calls: number; usd: number; unpriced: number; by_agent: { agent: string; calls: number; usd: number | null }[]; by_task: { task: number | null; calls: number; usd: number | null }[] };
  /** The rubric of the evaluation harness (scripts/compare-runs.ts), computed here from the same facts. */
  metrics: { completion: number; rework: number; coordination_overhead: number | null; message_fanout: number; latency_ms: number | null; human_interventions: number };
};

const num = (s: string | null) => (s === null ? 0 : Number(s));

/** The report of one hub run (`run`), of the newest run (`latest`), or of everything logged (null). */
export function buildReport(store: Store, run: string | 'latest' | null, prices: Record<string, never> = {}): RunReport {
  const id = run === 'latest' ? store.hubRuns().at(-1)?.id ?? null : run;
  const events = id === null ? store.allEvents() : store.eventsUpTo(id, Number.MAX_SAFE_INTEGER);
  const hub = id === null ? null : store.hubRuns().find((r) => r.id === id) ?? null;
  const since = hub?.started_at ?? events[0]?.at ?? 0;
  const until = hub?.stopped_at ?? events.at(-1)?.at ?? Date.now();
  const inRun = (at: number | null) => at !== null && at >= since && at <= until + 1;

  // Tasks the run touched, or that were made while it ran.
  const touched = new Set(events.flatMap((e) => [e.task_id, /^task (\d+)\b/.exec(e.summary)?.map(Number)[0] ?? null].filter((x): x is number => x !== null)));
  const tasks = store.tasks().filter((t) => id === null || touched.has(t.id));
  const outcomes = store.outcomesOf(tasks.map((t) => t.id));
  const allTurns = store.taskTurnsOf(tasks.map((t) => t.id));
  const taskEvents = (pred: (e: LogEvent) => boolean, id: number) => events.filter((e) => (e.task_id ?? /^task (\d+)\b/.exec(e.summary)?.map(Number)[0]) === id && pred(e));
  const reportTasks: ReportTask[] = tasks.map((t) => {
    const mine = allTurns.filter((x) => x.task_id === t.id);
    const first = mine.length ? Math.min(...mine.map((x) => x.started_at)) : null;
    const last = mine.length ? Math.max(...mine.map((x) => x.ended_at)) : null;
    const o = outcomes.get(t.id);
    return { id: t.id, title: t.title, role: t.role, status: t.status, owner: t.owner, claimed_by: t.claimed_by ?? t.owner, claims: taskEvents((e) => e.kind === 'claim' || e.kind === 'dispatch', t.id).length,
      started_at: first, ended_at: o?.finished_at ?? last, turns: mine.length, retries: taskEvents((e) => e.kind === 'retry', t.id).length, outcome: o?.outcome ?? null };
  });

  // Messages in the run's time: direct messages, and room posts.
  const rows = store.talkBetween(since, until + 1);
  const edge = new Map<string, ReportEdge>();
  const add = (from: string, to: string, kind: 'dm' | 'room', urgent: number, room: string | null = null) => {
    const k = `${kind}|${room ?? ''}|${from}|${to}`;
    const e = edge.get(k) ?? { from, to, kind, room, urgent: 0, count: 0 };
    e.count++; e.urgent += urgent;
    edge.set(k, e);
  };
  for (const m of rows) if (m.room_id === null) { if (m.recipient !== null) add(m.sender, m.recipient, 'dm', m.urgent); } else {
    const name = store.roomName(m.room_id) ?? `room ${m.room_id}`;
    for (const member of store.roomMembers(m.room_id)) if (member !== m.sender) add(m.sender, member, 'room', 0, name);
  }
  const messages = [...edge.values()].sort((a, b) => b.count - a.count || a.from.localeCompare(b.from) || a.to.localeCompare(b.to));

  // Agents: those named by the run's events, turns or messages.
  const names = new Set<string>([...events.flatMap((e) => [e.agent].filter((x): x is string => !!x)), ...tasks.map((t) => t.owner).filter((x): x is string => !!x), ...rows.flatMap((m) => [m.sender, m.recipient]), ...messages.flatMap((m) => [m.from, m.to])].filter((n): n is string => !!n && n !== 'human' && n !== 'hub'));
  const meter = new Meter(store, prices);
  const sums = meter.sums();
  const costBy = new Map(sums.by_agent.map((s) => [s.key, s]));
  const agents: ReportAgent[] = [...names].sort().map((name) => {
    const own = tasks.filter((t) => t.owner === name);
    const turns = allTurns.filter((x) => x.agent === name);
    const taskless = events.filter((e) => e.kind === 'turn' && e.agent === name && /turn started: (new messages|no task)/.test(e.summary)).length; // a help turn is booked on the helped task (#396), never overhead
    return { name, role: own[0]?.role ?? store.agentRole(name), turns: turns.length + taskless, active_ms: turns.reduce((n, x) => n + Math.max(0, x.ended_at - x.started_at), 0), taskless_turns: taskless,
      tasks_done: own.filter((t) => t.status === 'done').length, tasks_failed: own.filter((t) => t.status === 'failed').length,
      stalls: events.filter((e) => e.agent === name && e.kind === 'decision' && /stall/i.test(e.summary)).length, retries: events.filter((e) => e.agent === name && e.kind === 'retry').length,
      messages_sent: rows.filter((m) => m.sender === name && m.room_id === null).length, cost_usd: costBy.get(name) ? usdOf(costBy.get(name)!) : null,
      help: store.helpStats(name) };
  });

  const claims = reportTasks.filter((t) => t.claims > 0 || t.claimed_by).map((t) => ({ task: t.id, title: t.title, agent: t.claimed_by, changes: t.claims }));
  const stalls = events.filter((e) => /stall/i.test(e.summary) && e.kind === 'decision').map((e) => ({ at: e.at, text: e.summary }));
  const delivered = rows.flatMap((m) => (m.sent_ms !== null && m.delivered_ms !== null ? [Math.max(0, m.delivered_ms - m.sent_ms)] : []));
  const totalTurns = agents.reduce((n, a) => n + a.turns, 0), taskless = agents.reduce((n, a) => n + a.taskless_turns, 0);
  const retries = reportTasks.reduce((n, t) => n + t.retries, 0);
  const done = reportTasks.filter((t) => t.status === 'done').length, open = reportTasks.filter((t) => t.status !== 'done' && t.status !== 'failed').length;
  return {
    run: { id: id ?? 'all events', started_at: hub?.started_at ?? events[0]?.at ?? null, stopped_at: hub?.stopped_at ?? null, events: events.length, first_seq: events[0]?.seq ?? null, last_seq: events.at(-1)?.seq ?? null },
    agents, tasks: reportTasks, messages, claims, stalls,
    routing: events.filter((e) => e.kind === 'routing').at(-1)?.summary ?? null,
    cost: { calls: sums.calls, usd: sums.cost_usd, unpriced: sums.unpriced, by_agent: sums.by_agent.map((s) => ({ agent: s.key, calls: s.calls, usd: usdOf(s) })), by_task: sums.by_task.map((s) => ({ task: s.key === 'null' ? null : Number(s.key), calls: s.calls, usd: usdOf(s) })) },
    metrics: {
      completion: reportTasks.length ? done / reportTasks.length : 1,
      rework: reportTasks.length ? retries / reportTasks.length : 0,
      coordination_overhead: totalTurns ? taskless / totalTurns : null,
      message_fanout: agents.length ? rows.filter((m) => m.room_id === null).length / agents.length : 0,
      latency_ms: delivered.length ? Math.round(delivered.reduce((a, b) => a + b, 0) / delivered.length) : null,
      human_interventions: events.filter((e) => e.kind === 'decision' && /^human intervention:/.test(e.summary)).length,
    },
  };
}

const usdOf = (s: { cost_usd: number; unpriced: number }) => (s.unpriced ? null : s.cost_usd);

const clock = (ms: number) => new Date(ms).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'medium' });
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const usd = (n: number | null) => (n === null ? 'unknown' : `$${n.toFixed(6)}`);

/** The report as markdown. */
export function reportMarkdown(r: RunReport): string {
  const out: string[] = [];
  out.push(`# Run report ${r.run.id}`, '');
  out.push(`- Started: ${r.run.started_at === null ? 'unknown' : clock(r.run.started_at)}${r.run.stopped_at !== null ? `; ended: ${clock(r.run.stopped_at)}, after ${age(r.run.started_at ?? r.run.stopped_at, r.run.stopped_at)}` : '; still running'}`);
  out.push(`- Events: ${r.run.events} (seq ${r.run.first_seq ?? '–'} to ${r.run.last_seq ?? '–'})`);
  if (r.routing) out.push(`- Routing: ${r.routing}`);
  out.push(`- Agents: ${r.agents.length}; tasks: ${r.tasks.length} (${r.tasks.filter((t) => t.status === 'done').length} done, ${r.tasks.filter((t) => t.status === 'failed').length} failed, ${r.tasks.filter((t) => t.status !== 'done' && t.status !== 'failed').length} open)`);
  out.push(`- Cost: ${usd(r.cost.usd)} over ${r.cost.calls} metered call${r.cost.calls === 1 ? '' : 's'}${r.cost.unpriced ? ` (${r.cost.unpriced} unpriced, so unknown)` : ''}`, '');
  out.push('## Rubric', '');
  out.push(`- Completion: ${(r.metrics.completion * 100).toFixed(0)}% of tasks done`);
  out.push(`- Rework: ${r.metrics.rework.toFixed(2)} retries per task`);
  out.push(`- Coordination overhead: ${r.metrics.coordination_overhead === null ? 'n/a' : `${(r.metrics.coordination_overhead * 100).toFixed(0)}% of turns without a task`}`);
  out.push(`- Message fan-out: ${r.metrics.message_fanout.toFixed(1)} direct messages per agent; mean delivery latency ${r.metrics.latency_ms === null ? 'n/a' : `${r.metrics.latency_ms} ms`}`);
  out.push(`- Human interventions: ${r.metrics.human_interventions} wait(s) on the human that ran past an hour`, '');
  out.push('## Agents', '', '| agent | role | turns | taskless | active | done | failed | sent | stalls | retries | cost |', '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|');
  for (const a of r.agents) out.push(`| ${a.name} | ${a.role ?? '-'} | ${a.turns} | ${a.taskless_turns} | ${age(a.active_ms, 0)} | ${a.tasks_done} | ${a.tasks_failed} | ${a.messages_sent} | ${a.stalls} | ${a.retries} | ${usd(a.cost_usd)} |`);
  out.push('', '## Task timeline', '', 'Each bar runs from the first turn to the end; `#` marks a retry.', '');
  for (const t of r.tasks) out.push(`- #${t.id} "${t.title}" (${t.role}): ${t.status}${t.outcome && t.outcome !== t.status ? ` (${t.outcome})` : ''}${t.claimed_by ? `, ${t.claimed_by}` : ''}, ${t.turns} turn${t.turns === 1 ? '' : 's'}${t.retries ? `, ${t.retries} retr${t.retries === 1 ? 'y' : 'ies'}` : ''}${t.started_at !== null ? `, ${clock(t.started_at)}${t.ended_at !== null ? ` to ${clock(t.ended_at)} (${age(t.ended_at - t.started_at, 0)})` : ''}` : ''}`);
  out.push('', '## Messages', '', '| from | to | kind | count | urgent |', '|---|---|---|---:|---:|');
  for (const m of r.messages) out.push(`| ${m.from} | ${m.to} | ${m.kind}${m.room ? ` (${m.room})` : ''} | ${m.count} | ${m.urgent} |`);
  out.push('', '## Claims', '');
  out.push(...(r.claims.length ? r.claims.map((c) => `- #${c.task} "${c.title}": ${c.agent ?? 'nobody'}, ${c.changes} change${c.changes === 1 ? '' : 's'}`) : ['- none']));
  out.push('', '## Stalls and escalations', '');
  out.push(...(r.stalls.length ? r.stalls.map((s) => `- ${clock(s.at)}: ${s.text}`) : ['- none']));
  out.push('', '## Cost', '');
  out.push(`- By agent: ${r.cost.by_agent.map((c) => `${c.agent} ${usd(c.usd)} (${c.calls})`).join(', ') || 'no metered calls'}`);
  out.push(`- By task: ${r.cost.by_task.map((c) => `#${c.task ?? '-'} ${usd(c.usd)} (${c.calls})`).join(', ') || 'no metered calls'}`);
  return out.join('\n') + '\n';
}

/** The report as one HTML page: the same sections, the task timeline as bars on a shared time axis, the message graph as an SVG. */
export function reportHtml(r: RunReport, now = Date.now()): string {
  const start = r.run.started_at ?? now, end = r.run.stopped_at ?? now;
  const pct = (at: number) => (end > start ? Math.max(0, Math.min(100, ((at - start) / (end - start)) * 100)) : 0);
  const bars = r.tasks.map((t) => {
    const a = t.started_at ?? start, b = t.ended_at ?? end;
    const left = t.started_at === null ? 0 : pct(a), width = Math.max(1, (t.ended_at === null ? 100 : pct(b)) - left);
    const colour = t.status === 'done' ? '#2a7' : t.status === 'failed' ? '#c44' : '#58c';
    return `<div class="row"><span class="lbl">#${t.id} ${esc(t.title)} <i>(${esc(t.role)}${t.claimed_by ? `, ${esc(t.claimed_by)}` : ''})</i></span><span class="bar" style="margin-left:${left.toFixed(2)}%;width:${width.toFixed(2)}%;background:${colour}" title="#${t.id} ${esc(t.status)}"></span>${t.retries ? `<span class="retry">${'#'.repeat(t.retries)}</span>` : ''}</div>`;
  }).join('\n');
  const nodes = r.agents.map((a) => a.name);
  const pos = new Map(nodes.map((n, i) => [n, { x: 200 + 160 * Math.cos((2 * Math.PI * i) / nodes.length - Math.PI / 2), y: 200 + 160 * Math.sin((2 * Math.PI * i) / nodes.length - Math.PI / 2) }] as const));
  const maxCount = Math.max(1, ...r.messages.map((m) => m.count));
  const edges = r.messages.map((m) => {
    const a = pos.get(m.from) ?? { x: 200, y: 200 }, b = pos.get(m.to) ?? { x: 200, y: 200 };
    return `<line x1="${a.x.toFixed(0)}" y1="${a.y.toFixed(0)}" x2="${b.x.toFixed(0)}" y2="${b.y.toFixed(0)}" stroke="${m.kind === 'room' ? '#58c' : m.urgent ? '#c44' : '#999'}" stroke-width="${(1 + (m.count / maxCount) * 5).toFixed(1)}" opacity="0.7"><title>${esc(m.from)} → ${esc(m.to)}: ${m.count} ${m.kind}${m.room ? ` in ${esc(m.room)}` : ''}${m.urgent ? `, ${m.urgent} urgent` : ''}</title></line>`;
  }).join('\n');
  const circles = nodes.map((n) => { const p = pos.get(n)!; return `<circle cx="${p.x}" cy="${p.y}" r="14" fill="#eee" stroke="#333"/><text x="${p.x}" y="${p.y + 4}" text-anchor="middle" font-size="11">${esc(n)}</text>`; }).join('\n');
  return `<!doctype html><html lang="en"><meta charset="utf-8"><title>Run report ${esc(r.run.id)}</title>
<style>body{font:14px/1.4 system-ui,sans-serif;margin:2rem;max-width:70rem}h1{font-size:1.4rem}h2{font-size:1.1rem;margin-top:1.5rem}table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:2px 8px;text-align:left}
.row{display:flex;align-items:center;gap:.5rem;margin:2px 0}.lbl{flex:0 0 22rem;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.bar{display:inline-block;height:12px;border-radius:3px}.retry{color:#c44}
svg{max-width:100%;height:auto}</style>
<h1>Run report ${esc(r.run.id)}</h1>
<p>Started ${r.run.started_at === null ? 'unknown' : esc(clock(r.run.started_at))}; ${r.run.stopped_at !== null ? `ended ${esc(clock(r.run.stopped_at))}` : 'still running'}. ${r.run.events} events (seq ${r.run.first_seq ?? '–'} to ${r.run.last_seq ?? '–'}). Cost ${usd(r.cost.usd)} over ${r.cost.calls} metered calls${r.cost.unpriced ? ` (${r.cost.unpriced} unpriced)` : ''}.</p>
<h2>Rubric</h2><ul><li>Completion: ${(r.metrics.completion * 100).toFixed(0)}%</li><li>Rework: ${r.metrics.rework.toFixed(2)} retries per task</li><li>Coordination overhead: ${r.metrics.coordination_overhead === null ? 'n/a' : `${(r.metrics.coordination_overhead * 100).toFixed(0)}% of turns without a task`}</li><li>Message fan-out: ${r.metrics.message_fanout.toFixed(1)} per agent; mean delivery latency ${r.metrics.latency_ms === null ? 'n/a' : `${r.metrics.latency_ms} ms`}</li></ul>
<h2>Agents</h2><table><tr><th>agent</th><th>role</th><th>turns</th><th>taskless</th><th>active</th><th>done</th><th>failed</th><th>sent</th><th>stalls</th><th>retries</th><th>cost</th></tr>
${r.agents.map((a) => `<tr><td>${esc(a.name)}</td><td>${esc(a.role ?? '-')}</td><td>${a.turns}</td><td>${a.taskless_turns}</td><td>${age(a.active_ms, 0)}</td><td>${a.tasks_done}</td><td>${a.tasks_failed}</td><td>${a.messages_sent}</td><td>${a.stalls}</td><td>${a.retries}</td><td>${usd(a.cost_usd)}</td></tr>`).join('\n')}
</table>
<h2>Task timeline</h2><div class="tl">${bars || '<p>no tasks</p>'}</div>
<h2>Message graph</h2><p>Grey: direct messages; red: with urgent ones; blue: posts in a room, author to each other member. Line width is the count. Hover for the number.</p>
<svg viewBox="0 0 400 400" width="400" height="400">${edges}${circles}</svg>
<table><tr><th>from</th><th>to</th><th>kind</th><th>count</th><th>urgent</th></tr>${r.messages.map((m) => `<tr><td>${esc(m.from)}</td><td>${esc(m.to)}</td><td>${m.kind}${m.room ? ` (${esc(m.room)})` : ''}</td><td>${m.count}</td><td>${m.urgent}</td></tr>`).join('\n')}</table>
<h2>Claims</h2><ul>${r.claims.length ? r.claims.map((c) => `<li>#${c.task} "${esc(c.title)}": ${esc(c.agent ?? 'nobody')}, ${c.changes} change${c.changes === 1 ? '' : 's'}</li>`).join('') : '<li>none</li>'}</ul>
<h2>Stalls and escalations</h2><ul>${r.stalls.length ? r.stalls.map((s) => `<li>${esc(clock(s.at))}: ${esc(s.text)}</li>`).join('') : '<li>none</li>'}</ul>
<h2>Cost</h2><p>By agent: ${esc(r.cost.by_agent.map((c) => `${c.agent} ${usd(c.usd)} (${c.calls})`).join(', ') || 'no metered calls')}</p><p>By task: ${esc(r.cost.by_task.map((c) => `#${c.task ?? '-'} ${usd(c.usd)} (${c.calls})`).join(', ') || 'no metered calls')}</p>
</html>`;
}
