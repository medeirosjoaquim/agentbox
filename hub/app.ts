// MCP Apps (the `ui` extension of MCP): the board and the activity feed as a small HTML page that an MCP Apps
// client shows next to the chat. The page holds no data: it calls its own tool through the host, like the
// chat does, so it renders exactly what the text tool answers, and it asks again to refresh.
// Clients without MCP Apps see the plain-text tool result as before.
/** The data a page renders, as the tool returns it: JSON in the first text item. */
export const APP_VIEWS = {
  board: { tool: 'board', title: 'agentbox board', args: '{}' },
  activity: { tool: 'activity', title: 'agentbox activity', args: '{}' },
  page: { tool: 'page', title: 'agentbox: the human\'s page', args: '{}' },
} as const;
export type AppView = keyof typeof APP_VIEWS;

export const appUri = (view: AppView) => `ui://agentbox/${view}`;

/** Which tool a `ui` resource is for. */
export function viewOf(uri: string): AppView | null {
  const m = /^ui:\/\/agentbox\/(board|activity|page)$/.exec(uri);
  return m ? (m[1] as AppView) : null;
}

/** `_meta` for a tool an MCP Apps client shows as a page instead of, or beside, its text. */
export const appMeta = (view: AppView) => ({ ui: { resourceUri: appUri(view) } });

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/**
 * The page for `view`. It speaks the MCP Apps bridge: the host sends `ui/initialize`, then the page may send
 * `tools/call` to its parent. Without a host (opened as a file) it says so.
 */
export function appHtml(view: AppView): string {
  const { tool, title } = APP_VIEWS[view];
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${esc(title)}</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  :root { color-scheme: light dark; font: 13px/1.4 system-ui, sans-serif; }
  body { margin: 0; padding: 10px; }
  header { display: flex; gap: 8px; align-items: center; margin-bottom: 8px; }
  header b { flex: 1; }
  button, select, input { font: inherit; }
  .mute { color: #888; font-size: 12px; }
  pre { white-space: pre-wrap; margin: 0; }
  .item { display: grid; grid-template-columns: 5.5em 6em 1fr; gap: 6px; padding: 3px 0; border-bottom: 1px solid #8884; }
  .item .k { color: #888; }
  .claim .k { color: #2a7; } .merge .k { color: #27a; } .escalation .k { color: #c53; }
  .counts span { display: inline-block; margin-right: 10px; }
</style></head>
<body>
<header><b>${esc(title)}</b><span id="state" class="mute"></span><button id="refresh">Refresh</button></header>
<form id="filters" hidden><input id="agent" placeholder="agent" size="10"> <input id="lane" placeholder="lane" size="4" type="number" min="0"> <button>Filter</button></form>
<div id="view"></div>
<script>
  const TOOL = ${JSON.stringify(tool)}, IS_ACTIVITY = ${tool === 'activity'}, IS_PAGE = ${tool === 'page'};
  const $ = (id) => document.getElementById(id);
  let host = null, nextId = 1, filterArgs = {}; const waiting = new Map();
  function call(args) {
    return new Promise((resolve, reject) => {
      if (!host) return reject(new Error('no host'));
      const id = nextId++;
      waiting.set(id, { resolve, reject });
      window.parent.postMessage({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: TOOL, arguments: args } }, '*');
    });
  }
  window.addEventListener('message', (e) => {
    const m = e.data; if (!m || m.jsonrpc !== '2.0') return;
    if (m.id !== undefined && m.method === 'ui/initialize') {
      host = e.source;
      e.source.postMessage({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-11-04', uiCapabilities: { serverCapabilities: {} } } }, '*');
      e.source.postMessage({ jsonrpc: '2.0', method: 'notifications/ui/initialized', params: {} }, '*');
      load();
      return;
    }
    const w = waiting.get(m.id); if (!w) return; waiting.delete(m.id);
    if (m.error) w.reject(new Error(m.error.message || 'tool call failed')); else w.resolve(m.result);
  });
  const text = (r) => (r && r.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\\n');
  let data = (r) => r.structuredContent;
  async function load() {
    $('state').textContent = 'loading…';
    try {
      const r = await call(filterArgs);
      if (r && r.isError) throw new Error(text(r));
      $('state').textContent = 'updated ' + new Date().toLocaleTimeString();
      lastResult = r;
      render(r);
    } catch (e) { $('state').textContent = String(e.message || e); $('view').textContent = ''; }
  }
  function act(a, rowText) {
    // An action is the human's own tool call, through the host: a client that asks before tool calls keeps asking.
    if (a.tool === 'cli') { $('state').textContent = a.command; return; }
    const args = { ...a.args };
    if (a.tool === 'send_message' && !args.body) { args.body = window.prompt(rowText + '\n\nYour reply:'); if (!args.body) return; }
    if (!host) { $('state').textContent = 'No host to act through: ' + a.command; return; }
    const id = nextId++;
    waiting.set(id, { resolve: (r) => { $('state').textContent = a.label + ': ' + ((r && r.isError) ? 'refused: ' + text(r) : 'done'); setTimeout(load, 1500); },
      reject: (e) => { $('state').textContent = a.label + ': ' + (e.message || e); } });
    window.parent.postMessage({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: a.tool, arguments: args } }, '*');
  }
  function render(r) {
    const d = data(r);
    if (IS_PAGE) return renderPage(d && d.counts ? d : null, text(r));
    if (IS_ACTIVITY) return renderActivity(d && d.items ? d : null, text(r));
    if (!d) return ($('view').innerHTML = '<pre>' + esc(text(r)) + '</pre>');
    const c = d.counts || {};
    $('view').innerHTML = '<div class="counts">' + ['open', 'unowned', 'claimed', 'stalled', 'findings', 'notes', 'decisions']
      .map((k) => '<span><b>' + esc(c[k]) + '</b> ' + k + '</span>').join('') + '</div>'
      + '<p class="mute">' + (d.header || []).map(esc).join('<br>') + '</p>'
      + (d.sections || []).map((s) => '<h4 style="margin:8px 0 2px">' + esc(s.title) + '</h4>'
        + (s.lines.length ? s.lines.map((l) => '<div class="item"><span class="k"></span><span></span><span>' + esc(l) + '</span></div>').join('') : '<div class="mute">none</div>')).join('');
  }
  function renderPage(d, fallback) {
    if (!d) return ($('view').innerHTML = '<pre>' + esc(fallback) + '</pre>');
    const section = (title, rows, key) => '<h4 style="margin:8px 0 2px">' + esc(title) + (rows.length ? ' (' + rows.length + ')' : '') + '</h4>'
      + (rows.length ? rows.map((r) => '<div class="item"><span class="k"></span><span>' + esc(r.text) + '</span><span>'
        + (r.action ? '<button data-i="' + key + ':' + rows.indexOf(r) + '">' + esc(r.action.label) + '</button> <span class="mute">' + esc(r.action.command) + '</span>' : '') + '</span></div>').join('') : '<div class="mute">none</div>');
    $('view').innerHTML = '<p class="mute">' + (d.header || []).map(esc).join('<br>') + '</p>'
      + section('Waiting on you', d.waiting, 'waiting') + section('Stuck or over quota', d.stuck, 'stuck') + section('Last results', d.results, 'results') + section('In flight', d.inflight, 'inflight') + section('RESOLVER', d.resolver || [], 'resolver');
    let all = null;
    $('view').querySelectorAll('button[data-i]').forEach((b) => b.onclick = () => {
      if (!all) { const p = data(lastResult); all = p; }
      const [k, i] = b.dataset.i.split(':'); const row = all[k][Number(i)];
      if (row && row.action) act(row.action, row.text);
    });
  }
  let lastResult = null;
  function renderActivity(d, fallback) {
    if (!d) return ($('view').innerHTML = '<pre>' + esc(fallback) + '</pre>');
    $('filters').hidden = false;
    $('view').innerHTML = d.items.length ? d.items.map((i) =>
      '<div class="item ' + i.kind + '"><span class="k">' + esc(i.kind) + '</span><span class="mute">' + esc(i.agent || (i.lane !== null ? 'lane ' + i.lane : '')) + '</span><span>' + esc(i.text) + '</span></div>').join('')
      : '<div class="mute">Nothing yet.</div>';
  }
  function esc(s) { return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]); }
  $('refresh').onclick = load;
  $('filters').onsubmit = (e) => {
    e.preventDefault();
    filterArgs = { ...($('agent').value ? { agent: $('agent').value } : {}), ...($('lane').value !== '' ? { lane: Number($('lane').value) } : {}) };
    load();
  };
  setInterval(() => { if (host) load(); }, 10000); // the feed follows claims and merges without a restart
  if (window.parent === window) $('state').textContent = 'This page is shown by an MCP Apps client. The text tool has the same data.';
</script>
</body></html>`;
}
