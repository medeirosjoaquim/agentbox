// UI-3 (#652, epic #649): the live communications feed panel.
//
// A plain ES module: no build step, no dependency. The #650 shell defines `window.agentboxUI` and loads this file
// (as `<script type="module" src="/ui/comm-feed.js">`); on load the panel registers itself:
//   window.agentboxUI.register('comm-feed', { title, order, mount })
// The shell passes `mount(el, ctx)` a ctx per the #650 contract — `{ events, fetchJSON, stream }`:
//   ctx.events    subscribes to stream items: ctx.events.on((item) => ...) returns an unsubscribe function
//   ctx.stream    the connection: ctx.stream.since (number), ctx.stream.connected (boolean)
//   ctx.fetchJSON fetches hub JSON (the page reuses the hub's own operator/MCP data, never a second source)
// Everything live comes from the existing /events stream (hub/stream.ts `StreamItem`: one event, never a body), so the
// shell can reconnect with `since=<last seq>` and miss nothing. The pure parts are exported for the node test.

export const PANEL_ID = 'comm-feed';
export const PANEL_TITLE = 'Communications';
export const PANEL_ORDER = 30;

/** A short label for a stream kind and its prefixes (`task.claimed`, `interrupt:1`). */
export const KIND_LABELS = {
  delivery: 'message', 'comms.mail': 'mail', 'comms.channel': 'channel',
  claim: 'claim', verdict: 'verdict', 'task.verdict': 'verdict', 'task.claimed': 'claim',
  interrupt: 'interrupt', 'interrupt.sent': 'interrupt', 'bus.req': 'start', 'bus.req.done': 'started',
  'bus.reset': 'reset', 'bus.reset.done': 'reset', 'bus.alert': 'alert', 'bus.clear': 'clear',
  decision: 'decision', wait: 'wait', nudge: 'nudge', escalation: 'escalation', routing: 'routing', tracker: 'tracker',
};

/** The label of a kind: the longest entry that is the kind or a prefix of it (before `.` or `:`). */
export function kindLabel(kind) {
  const k = String(kind ?? '');
  let best = '';
  for (const key of Object.keys(KIND_LABELS)) if ((k === key || k.startsWith(`${key}.`) || k.startsWith(`${key}:`)) && key.length > best.length) best = key;
  return KIND_LABELS[best] ?? k;
}

const isItem = (v) => !!v && typeof v === 'object' && typeof v.seq === 'number' && typeof v.kind === 'string';

/** One `data:` line of the stream, or null: a comment/keepalive, another field, or unparseable JSON is skipped. */
export function parseStreamLine(line) {
  const t = String(line ?? '').trim();
  if (!t || t.startsWith(':') || !t.startsWith('data:')) return null;
  try { const v = JSON.parse(t.slice(5).trim()); return isItem(v) ? v : null; } catch { return null; }
}

/** A chunk of the SSE text: every complete `data:` event, comments and empty lines skipped. */
export function parseStreamChunk(text) {
  const out = [];
  let data = [];
  const flush = () => { if (!data.length) return; const item = parseStreamLine(`data: ${data.join('\n')}`); if (item) out.push(item); data = []; };
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw;
    if (line === '') { flush(); continue; }
    if (line.startsWith(':')) continue; // `: keepalive`, or a comment
    if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    // id:, event:, retry: are the shell's business: the sequence is in the item itself.
  }
  flush();
  return out;
}

const MSG_ID = /msg[_ ]?id\s*[:=]?\s*([A-Za-z0-9_.:-]{6,})/i;

/** A stream item as one feed row: time, kind, who, where, and the 80-char envelope summary. */
export function rowOf(item) {
  const text = String(item?.text ?? '');
  const address = /^to ([^\s(:]+)/.exec(text)?.[1] ?? null;
  const channel = /\(channel ([^)\s]+)\)/.exec(text)?.[1] ?? null;
  const at = text.indexOf(': ');
  return {
    seq: item.seq, at: item.at, kind: item.kind,
    member: item.member ?? null, task: item.task ?? null,
    address, channel, label: kindLabel(item.kind),
    subject: at >= 0 ? text.slice(at + 2) : '',
    summary: text.slice(0, 80),
    msgId: MSG_ID.exec(text)?.[1] ?? null,
    thread: false, linksTo: null,
  };
}

/** The initial reducer state. `claims` maps a task to the seq of the claim that took it. */
export function feedState() { return { rows: [], claims: {} }; }

/** Append one event: link a verdict to the claim of the same task, and mark a consecutive same-channel row. */
export function feedReducer(state, item) {
  const row = rowOf(item);
  const prev = state.rows[state.rows.length - 1];
  if (row.channel && prev && prev.channel === row.channel && prev.kind === row.kind) row.thread = true;
  const claims = { ...state.claims };
  const claimed = row.kind === 'claim' || row.kind === 'task.claimed' || /\bclaimed\b/i.test(row.summary);
  const verdict = row.kind === 'verdict' || row.kind === 'task.verdict' || /\b(verdict|approved|approve|changes requested|changes)\b/i.test(row.summary);
  if (claimed && row.task !== null) claims[row.task] = row.seq;
  if (verdict && row.task !== null && claims[row.task] !== undefined) row.linksTo = claims[row.task];
  return { rows: [...state.rows, row], claims };
}

/** Filter the rows: by kind (prefixes match), member, channel, team (from `teamsOf`), free text and `since` seq. */
export function filterFeed(rows, f = {}, teamsOf = {}) {
  const q = String(f.text ?? '').toLowerCase();
  return rows.filter((r) =>
    (!f.kind || r.kind === f.kind || r.kind.startsWith(`${f.kind}.`) || r.kind.startsWith(`${f.kind}:`))
    && (!f.member || r.member === f.member || r.address === f.member)
    && (!f.channel || r.channel === f.channel)
    && (!f.team || (teamsOf[r.member] ?? []).includes(f.team))
    && (!q || `${r.member ?? ''} ${r.address ?? ''} ${r.kind} ${r.label} ${r.summary}`.toLowerCase().includes(q))
    && (!f.since || r.seq > f.since));
}

/** Replay from a sequence: the same rows, in order, from after `since` (the /events reconnect rule). */
export function replay(rows, since) { return rows.filter((r) => r.seq > since); }

/** The last sequence in the rows, for `since=<n>` on a reconnect. */
export function nextSince(rows) { return rows.reduce((n, r) => Math.max(n, r.seq), 0); }

/** Collapse consecutive messages of the same channel into one thread: `{ channel, rows }`. */
export function threads(rows) {
  const out = [];
  for (const r of rows) {
    const last = out[out.length - 1];
    if (r.channel && last && last.channel === r.channel) last.rows.push(r);
    else out.push({ channel: r.channel ?? null, rows: [r] });
  }
  return out;
}

/** `12:34:56` in the browser's zone, or the ISO string when the time is not a number. */
export function formatTime(at) {
  const d = new Date(at);
  return Number.isFinite(at) ? d.toISOString().slice(11, 19) : String(at ?? '');
}

/** The URL to fetch one row's full body: the hub's own data, never a body in the stream. */
export function bodyRequest(row) {
  return row.msgId ? `/ui/mail/${encodeURIComponent(row.msgId)}` : `/ui/mail?seq=${row.seq}`;
}

/** Normalize a backlog answer (SSE text, array of items, or `{ events/items }`) into stream items. */
export function backlogItems(raw) {
  if (raw == null) return [];
  if (typeof raw === 'string') return parseStreamChunk(raw);
  if (Array.isArray(raw)) return raw.filter(isItem);
  if (typeof raw === 'object') {
    if (typeof raw.text === 'string') return parseStreamChunk(raw.text);
    if (Array.isArray(raw.events)) return raw.events.filter(isItem);
    if (Array.isArray(raw.items)) return raw.items.filter(isItem);
  }
  return [];
}

async function requestBacklog(ctx, since = 0) {
  const stream = ctx && ctx.stream;
  if (stream) {
    if (Array.isArray(stream.backlog)) return stream.backlog;
    if (typeof stream.backlog === 'function') return await stream.backlog(since);
    if (typeof stream.fetchBacklog === 'function') return await stream.fetchBacklog(since);
  }
  if (ctx && Array.isArray(ctx.backlog)) return ctx.backlog;
  if (ctx && typeof ctx.fetchBacklog === 'function') return await ctx.fetchBacklog(since);
  if (ctx && typeof ctx.fetchJSON === 'function') return await ctx.fetchJSON(`/events?since=${since}`);
  if (ctx && ctx.events) {
    if (Array.isArray(ctx.events)) return ctx.events;
    if (typeof ctx.events.slice === 'function') return ctx.events.slice();
  }
  return null;
}

/** The panel: a filter bar over a live list. Returns the unsubscribe function. */
export function mount(el, ctx = {}) {
  const doc = el.ownerDocument ?? globalThis.document;
  el.textContent = '';
  const bar = doc.createElement('div'); bar.className = 'cf-bar';
  const filters = doc.createElement('div'); filters.className = 'cf-filters';
  const field = (name, placeholder) => { const i = doc.createElement('input'); i.className = `cf-${name}`; i.placeholder = placeholder; return i; };
  const fMember = field('member', 'member'), fChannel = field('channel', 'channel'), fKind = field('kind', 'kind'), fText = field('text', 'text'), fSince = field('since', 'since seq');
  fSince.type = 'number';
  const live = doc.createElement('button'); live.type = 'button'; live.textContent = 'Pause live';
  const status = doc.createElement('span'); status.className = 'cf-status';
  filters.append(fMember, fChannel, fKind, fText, fSince, live);
  const list = doc.createElement('div'); list.className = 'cf-list';
  bar.append(filters, status); el.append(bar, list);

  let state = feedState();
  let paused = false;
  let online = !!(ctx.stream && ctx.stream.connected);
  let loadingBacklog = false;
  let loaded = false;
  let backlogPromise = null;
  const bySeq = new Map();
  const filter = () => ({ member: fMember.value, channel: fChannel.value, kind: fKind.value, text: fText.value, since: Number(fSince.value || 0) });
  const render = () => {
    list.textContent = '';
    for (const thread of threads(filterFeed(state.rows, filter()))) {
      const group = doc.createElement('div'); group.className = 'cf-thread';
      if (thread.channel) { const head = doc.createElement('div'); head.className = 'cf-thread-head'; head.textContent = `channel ${thread.channel} (${thread.rows.length})`; group.append(head); }
      for (const row of thread.rows) {
        const r = doc.createElement('div'); r.className = `cf-row cf-${row.kind}`; r.dataset.seq = String(row.seq);
        r.textContent = `${formatTime(row.at)} ${row.label} ${row.member ?? '-'}${row.address ? ` -> ${row.address}` : ''}: ${row.summary}${row.linksTo ? ` (claim ${row.linksTo})` : ''}`;
        group.append(r);
      }
      list.append(group);
    }
    status.textContent = `${online ? 'connected' : 'offline'} seq=${state.rows.length ? nextSince(state.rows) : (ctx.stream?.since ?? 0)}${paused ? ' paused' : ''}`;
  };
  const rebuild = () => {
    let next = feedState();
    for (const item of Array.from(bySeq.values()).sort((a, b) => a.seq - b.seq)) next = feedReducer(next, item);
    state = next;
  };
  const accept = (item, force = false) => {
    if (!isItem(item) || (paused && !force) || bySeq.has(item.seq)) return;
    bySeq.set(item.seq, item);
    rebuild();
    render();
  };
  const ingest = (raw) => {
    for (const item of backlogItems(raw)) if (isItem(item) && !bySeq.has(item.seq)) bySeq.set(item.seq, item);
    loadingBacklog = false;
    loaded = true;
    rebuild();
    render();
  };
  const loadBacklog = () => {
    if (loaded || loadingBacklog || backlogPromise) return backlogPromise;
    loadingBacklog = true;
    backlogPromise = Promise.resolve()
      .then(() => requestBacklog(ctx, 0))
      .then((raw) => { backlogPromise = null; ingest(raw); })
      .catch(() => {
        backlogPromise = null;
        loadingBacklog = false;
        rebuild();
        render();
      });
    return backlogPromise;
  };
  const ensureBacklog = () => { if (!loaded && !loadingBacklog && !backlogPromise) void loadBacklog(); };
  // On first connect (and if a mount happens after the shell is already connected) fetch the backlog since=0.
  const connect = () => { online = true; render(); ensureBacklog(); };
  const onState = (s) => {
    if (typeof s === 'string') online = s === 'connected';
    else if (s && typeof s === 'object' && s.state) online = s.state === 'connected';
    else online = !!(ctx.stream && ctx.stream.connected);
    render();
    if (online) ensureBacklog();
  };
  const onBacklog = (payload) => { ingest(payload); };
  if (ctx.events) {
    if (Array.isArray(ctx.events)) ctx.events.forEach((item) => accept(item, true));
    else if (typeof ctx.events.forEach === 'function') ctx.events.forEach((item) => accept(item, true));
  }
  const on = ctx.events?.on ?? (typeof ctx.events === 'function' ? ctx.events : null);
  const off = on ? on((item) => accept(item)) : undefined;
  const streamOffs = [];
  if (ctx.stream && typeof ctx.stream.on === 'function') {
    streamOffs.push(ctx.stream.on('connect', connect));
    streamOffs.push(ctx.stream.on('ready', connect));
    streamOffs.push(ctx.stream.on('state', onState));
    streamOffs.push(ctx.stream.on('backlog', onBacklog));
  }

  for (const input of [fMember, fChannel, fKind, fText]) input.addEventListener('input', render);
  fSince.addEventListener('change', render);
  live.addEventListener('click', () => { paused = !paused; live.textContent = paused ? 'Resume live' : 'Pause live'; render(); });
  list.addEventListener('click', async (ev) => {
    const rowEl = ev.target?.closest?.('.cf-row'); if (!rowEl) return;
    const existing = rowEl.querySelector('.cf-body');
    if (existing) { existing.remove(); return; }
    const row = state.rows.find((x) => x.seq === Number(rowEl.dataset.seq)); if (!row || typeof ctx.fetchJSON !== 'function') return;
    try {
      const data = await ctx.fetchJSON(bodyRequest(row));
      const body = doc.createElement('pre'); body.className = 'cf-body';
      body.textContent = String(data?.body ?? data?.text ?? JSON.stringify(data));
      rowEl.append(body);
    } catch (e) { const body = doc.createElement('pre'); body.className = 'cf-body'; body.textContent = String(e?.message ?? e); rowEl.append(body); }
  });

  render();
  if (online) ensureBacklog();
  return () => { off?.(); for (const u of streamOffs) if (typeof u === 'function') u(); };
}

// Register on load when the shell defined the registry (#650). In node the test defines a stub window first.
if (typeof window !== 'undefined' && window.agentboxUI && typeof window.agentboxUI.register === 'function') {
  window.agentboxUI.register(PANEL_ID, { title: PANEL_TITLE, order: PANEL_ORDER, mount });
}
