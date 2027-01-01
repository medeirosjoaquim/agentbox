// `agentbox watch` (#585): the live event stream printed, from the hub's `/events` (server-sent events over the
// operator key; `--ws` takes the WebSocket instead). Filters: --kind a,b --member x --task n --since seq.
import { readFileSync } from 'node:fs';
import type { HubConfig } from './config.ts';
import { NOT_RUNNING, OPERATOR_FILE } from './operator.ts';
import type { StreamItem } from './stream.ts';
import { streamLine, toStreamItem } from './stream.ts';
import type { LogEvent } from './store.ts';

export type WatchOptions = { kinds?: string[]; member?: string; task?: number; since?: number; ws?: boolean };

const stamp = (ms: number) => new Date(ms).toLocaleTimeString('en-GB', { hour12: false });
/** One event, one line: time, sequence, kind, member, text. */
export const watchLine = (e: StreamItem) => `${stamp(e.at)} #${e.seq} ${e.kind} ${e.member ?? 'hub'}${e.task ? ` task ${e.task}` : ''}: ${e.text}`;

export function watchUrl(cfg: HubConfig, o: WatchOptions) {
  const q = new URLSearchParams();
  if (o.kinds?.length) q.set('kind', o.kinds.join(','));
  if (o.member) q.set('member', o.member);
  if (o.task !== undefined) q.set('task', String(o.task));
  if (o.since !== undefined) q.set('since', String(o.since));
  return `http://127.0.0.1:${cfg.port}/events${q.size ? `?${q}` : ''}`;
}

/**
 * Streams until the hub goes away. Prints `say` for each event; resolves when the hub is not running (after saying
 * NOT_RUNNING), or when the stream ends. Never exits the process: Ctrl-C is the user's.
 */
export async function watch(cfg: HubConfig, o: WatchOptions, say: (line: string) => void = console.log): Promise<void> {
  let key: string;
  try { key = readFileSync(OPERATOR_FILE(cfg.db), 'utf8').trim(); } catch { say(NOT_RUNNING); return; }
  if (o.ws) return watchWs(cfg, o, key, say);
  let res: Response;
  try { res = await fetch(watchUrl(cfg, o), { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10_000) }); }
  catch (e) { if ((e as { cause?: { code?: string } }).cause?.code === 'ECONNREFUSED') say(NOT_RUNNING); else say(`Could not read the stream: ${(e as Error).message}`); return; }
  if (!res.ok || !res.body) { say(res.status === 401 ? "The hub does not accept this hub's key. Is it another hub?" : `No stream: HTTP ${res.status}`); return; }
  // The hub sends nothing while nothing happens; the stream ends when the hub does, and so does this.
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  for (;;) {
    const { value, done: ended } = await reader.read();
    if (ended) break;
    text += decoder.decode(value, { stream: true });
    let i: number;
    while ((i = text.indexOf('\n\n')) >= 0) {
      const block = text.slice(0, i); text = text.slice(i + 2);
      const data = block.split('\n').find((l) => l.startsWith('data: '))?.slice(6);
      if (!data || block.includes('event: ready')) continue;
      say(watchLine(JSON.parse(data) as StreamItem));
    }
  }
  say('The hub stopped streaming.');
}

function watchWs(cfg: HubConfig, o: WatchOptions, key: string, say: (line: string) => void): Promise<void> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`${watchUrl(cfg, o).replace('http://', 'ws://')}&key=${encodeURIComponent(key)}`);
    ws.onerror = () => { say(NOT_RUNNING); resolve(); };
    ws.onclose = () => resolve();
    ws.onmessage = (m) => { const e = JSON.parse(String(m.data)) as Partial<StreamItem> & { ready?: true }; if (e.ready !== true && e.seq !== undefined) say(watchLine(e as StreamItem)); };
  });
}

/** The MCP resource's read (#585): the backlog after `since`, as items. */
export const eventsSince = (rows: LogEvent[], f: { kinds?: string[]; member?: string; task?: number }) =>
  rows.map(toStreamItem).filter((e) => (!f.kinds?.length || f.kinds.some((k) => e.kind === k || e.kind.startsWith(`${k}.`)))
    && (!f.member || f.member === e.member) && (f.task === undefined || f.task === e.task));
export { streamLine };
