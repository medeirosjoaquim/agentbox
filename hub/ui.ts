// The hub-served live UI (#650, epic #649): plain HTML, CSS and JS from hub/ui/, read at serve time. No build step
// and no dependency. The shell is public and read-only without the operator key; panels call window.agentboxUI.register.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage, ServerResponse } from 'node:http';

export const UI_DIR = fileURLToPath(new URL('./ui/', import.meta.url));
export const UI_PATH = '/ui';
export const uiUrl = (port: number) => `http://127.0.0.1:${port}${UI_PATH}`;

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const pathOf = (req: IncomingMessage) => { try { return new URL(req.url ?? '/', 'http://x').pathname; } catch { return '/'; } };

// The panel order the #649 shell documents; any other hub/ui/*.js still loads after these, alphabetically.
const PANEL_SCRIPTS = ['status.js', 'tasks.js', 'comm-feed.js', 'costs.js', 'blinkenlights.js'];
const MODULE_SCRIPTS = new Set(['comm-feed.js']);

/** The shell page, with a script tag for every panel script in hub/ui/ (ui.js is loaded by index.html itself). */
export function renderUiHtml(): string {
  const html = readFileSync(join(UI_DIR, 'index.html'), 'utf8');
  const files = readdirSync(UI_DIR).filter((f) => f.endsWith('.js') && f !== 'ui.js' && statSync(join(UI_DIR, f)).isFile());
  const panels = [...PANEL_SCRIPTS.filter((f) => files.includes(f)), ...files.filter((f) => !PANEL_SCRIPTS.includes(f)).sort()];
  const tags = panels.map((f) => {
    const esm = MODULE_SCRIPTS.has(f) || /^\s*(?:export|import)\s/m.test(readFileSync(join(UI_DIR, f), 'utf8'));
    return `<script${esm ? ' type="module"' : ''} src="/ui/${encodeURIComponent(f)}"></script>`;
  });
  return html.replace('<!-- PANELS -->', tags.join('\n'));
}

export const isUiRequest = (req: IncomingMessage) => {
  const path = pathOf(req);
  return path === '/' || path === UI_PATH || path === `${UI_PATH}/` || path.startsWith(`${UI_PATH}/`);
};

/** `GET /`, `/ui` and `/ui/<asset>`: the live shell and its static files, read from disk at serve time. */
export function serveUi(req: IncomingMessage, res: ServerResponse) {
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { 'content-type': 'text/plain' }).end('GET only'); return; }
  const path = pathOf(req);
  let body: string | Buffer;
  let type: string;
  if (path === '/' || path === UI_PATH || path === `${UI_PATH}/`) {
    body = renderUiHtml();
    type = TYPES['.html']!;
  } else {
    let name: string;
    try { name = decodeURIComponent(path.slice(UI_PATH.length + 1)); } catch { res.writeHead(400).end(); return; }
    if (!/^[A-Za-z0-9._-]+$/.test(name) || name === '.' || name === '..') { res.writeHead(404).end(); return; }
    const file = join(UI_DIR, name);
    if (!existsSync(file) || !statSync(file).isFile()) { res.writeHead(404).end(); return; }
    body = readFileSync(file);
    type = TYPES[extname(name)] ?? 'application/octet-stream';
  }
  res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(req.method === 'HEAD' ? undefined : body);
}
