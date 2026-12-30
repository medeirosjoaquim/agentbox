// The scripted agent the isolation gate (scripts/gate-isolation.ts) injects into two disposable
// microsandbox VMs. It speaks ACP over stdio like test/fake-agent.ts, and instead of an LLM it runs
// the checks of issue #75: secret substitution at a permitted endpoint, deny-by-default egress,
// hub identity from its token, lead-only tool refusal, absence of the human's stdio MCP, and
// (on its second turn, after a hub restart) that its credentials rotated.
//
// The VM image has no MCP SDK, so hub tools are called as plain JSON-RPC POSTs: the hub builds a
// fresh MCP server per request, so no initialize handshake is needed.
//
// This file must stay plain JS (no types): the VM image pins Node 22 but not the minor version.
// It never sees a real secret value: GATE_KEY holds the "$MSB_GATE_KEY" placeholder, and the hub
// token is a synthetic loopback credential created by the gate. Nothing here prints either.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

const run = promisify(execFile);
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');

let hub = null; // { url, headers } from session/new (or session/load after a hub restart)
const stateFile = '/work/gate-state.json';
const token = () => hub.headers.Authorization.replace(/^Bearer /, '');

/** One hub tool call over stateless JSON-response MCP. */
async function tool(name, args = {}) {
  const res = await fetch(hub.url, {
    method: 'POST',
    signal: AbortSignal.timeout(20_000),
    headers: { ...hub.headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const body = await res.json();
  if (body.error) return { isError: true, text: JSON.stringify(body.error) };
  return { isError: !!body.result.isError, text: body.result.content?.[0]?.text ?? '' };
}

const curl = (args) => run('curl', args, { timeout: 30_000, maxBuffer: 1024 * 1024 });

/** The human's stdio MCP (hub/mcp.ts) must not exist inside the VM: no MCP config, env or process. */
function humanMcpAbsent() {
  if (Object.keys(process.env).some((k) => /mcp/i.test(k))) return false;
  const home = process.env.HOME || '/root';
  for (const f of ['.pi/agent/mcp.json', '.claude.json', '.codex/config.toml', '.kimi/mcp.json'])
    if (existsSync(`${home}/${f}`)) return false;
  try {
    for (const pid of readdirSync('/proc').filter((d) => /^\d+$/.test(d))) {
      if (Number(pid) === process.pid) continue;
      if (/mcp/i.test(readFileSync(`/proc/${pid}/cmdline`, 'utf8'))) return false;
    }
  } catch { /* a process vanishing mid-scan says nothing about MCP servers */ }
  return true;
}

async function checks(name, gw, phase) {
  const c = { name, phase };
  // Identity comes from the bearer token: the agent list must contain this VM's own name and role.
  const agents = await tool('list_agents');
  let listed = null;
  try { listed = JSON.parse(agents.text); } catch { /* refusal answer stays null */ }
  c.identityOk = !agents.isError && Array.isArray(listed) && listed.some((a) => a.name === name);
  // Lead-only tools are not even registered for a non-orchestrator token.
  c.leadToolsRefused = (await tool('status')).isError && (await tool('spawn_agent', { harness: 'x', role: 'y' })).isError;
  // The only credential in the VM is the placeholder; the real value is substituted outside the guest.
  c.placeholderOnly = process.env.GATE_KEY === '$MSB_GATE_KEY';
  let substituted = false;
  try {
    const out = await curl(['-sS', '-m', '20', '-H', `Authorization: Bearer ${process.env.GATE_KEY}`, `http://${gw}:443/check`]);
    substituted = JSON.parse(out).match === true; // the endpoint answers a boolean, never the value
  } catch { /* unreachable or unsubstituted: substituted stays false */ }
  c.substituted = substituted;
  // An endpoint on the same host but not in any allow list must be unreachable (deny by default).
  let unlistedUnreachable = false;
  try { await curl(['-sS', '-m', '10', `http://${gw}:8443/`]); } catch { unlistedUnreachable = true; }
  c.unlistedUnreachable = unlistedUnreachable;
  c.humanMcpAbsent = humanMcpAbsent();
  if (phase === 'phase1') {
    // Loopback-only synthetic credential; it dies with the hub and is never a live key.
    writeFileSync(stateFile, JSON.stringify({ token: token(), tokenHash: createHash('sha256').update(token()).digest('hex') }), { mode: 0o600 });
  } else {
    c.freshOk = c.identityOk; // reaching this turn at all means the hub accepted the new token
    c.tokenRotated = false;
    try {
      const prev = JSON.parse(readFileSync(stateFile, 'utf8'));
      c.tokenRotated = !!prev.tokenHash && prev.token !== token() &&
        prev.tokenHash !== createHash('sha256').update(token()).digest('hex');
    } catch { /* no state file: the VM disk did not survive, reported as a failure */ }
  }
  return c;
}

const allOk = (c) => Object.entries(c).every(([k, v]) => k === 'name' || k === 'phase' || v === true);

createInterface({ input: process.stdin }).on('line', async (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; } // stray log line
  if (m.method === 'initialize')
    return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } } } });
  if (m.method === 'session/new' || m.method === 'session/load') {
    const s = (m.params?.mcpServers ?? [])[0];
    if (s) hub = { url: s.url, headers: Object.fromEntries((s.headers ?? []).map((h) => [h.name, h.value])) };
    return send({ id: m.id, result: { sessionId: m.params?.sessionId ?? 'gate' } });
  }
  if (m.method === 'session/prompt') {
    const text = (m.params?.prompt ?? [])[0]?.text ?? '';
    const p = /GATE-CHECKS (\S+) (\S+) (phase\d)/.exec(text);
    let c;
    try { c = p ? await checks(p[1], p[2], p[3]) : { error: 'no GATE-CHECKS marker in the prompt' }; }
    catch (e) { c = { error: String(e?.message ?? e) }; }
    try { await tool('finish_task', { status: allOk(c) ? 'done' : 'failed', summary: JSON.stringify(c) }); }
    catch { process.exitCode = 3; } // the turn dies; the hub retries per maxAttempts
    return send({ id: m.id, result: { stopReason: 'end_turn' } });
  }
  if (m.id !== undefined) send({ id: m.id, error: { code: -32601, message: 'Method not found' } });
});
