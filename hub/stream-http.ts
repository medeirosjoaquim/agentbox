// The live event stream over HTTP (#585): `GET /events` as server-sent events and the same path upgraded to a
// WebSocket; both carry one JSON line per event with the event log's sequence as the id. Read-only, for the human:
// the operator key of this hub run opens it, as it does `POST /operator`. No dependency: a WebSocket server for
// small text frames is a page (RFC 6455: the handshake, and frames up to 64 KiB, no fragmentation).
import { createHash } from 'node:crypto';
import type { Duplex } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { parseFilter, streamLine, StreamHub, type StreamItem } from './stream.ts';
import type { HubDeps } from './server.ts';

export const EVENT_PATH = '/events';
export const isEventRequest = (req: IncomingMessage) => { try { return new URL(req.url ?? '/', 'http://x').pathname === EVENT_PATH; } catch { return false; } };
export const operatorKeyOf = (req: IncomingMessage) => /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1] ?? new URL(req.url ?? '/', 'http://x').searchParams.get('key') ?? '';

/** `GET /events?since=seq&kind=a,b&member=x&task=n`: the backlog, then live, as `id:`/`data:` lines. */
export function sseRoute(req: IncomingMessage, res: ServerResponse, deps: HubDeps, stream: StreamHub, key: string) {
  if (operatorKeyOf(req) !== key) { res.writeHead(401, { 'content-type': 'text/plain' }).end('Unauthorized: not the human'); return; }
  if (req.method !== 'GET') { res.writeHead(405).end(); return; }
  const filter = parseFilter(new URL(req.url!, 'http://x').searchParams);
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
  res.flushHeaders();
  // What a client resumes with, said at once: the last sequence the log has now.
  res.write(`event: ready\ndata: ${JSON.stringify({ last_seq: deps.store.lastSeq() })}\n\n`);
  let lastSeq = deps.store.lastSeq();
  const { detach } = stream.attach(filter, (e: StreamItem) => { lastSeq = e.seq; res.write(`id: ${e.seq}\ndata: ${streamLine(e)}\n\n`); });
  // Keepalive (#614): every 15 s, a comment line carrying the last sequence, so a silent stream is not a dead one.
  const ka = setInterval(() => {
    if (!res.writableEnded) res.write(`: keepalive ${lastSeq}\n\n`);
  }, 15_000);
  const cleanup = () => { clearInterval(ka); detach(); res.end(); };
  req.on('close', cleanup);
  res.on('error', () => { clearInterval(ka); detach(); });
}

// --- WebSocket: the handshake, and frames ---

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const frame = (payload: Buffer) => { // one text frame, unmasked, up to 64 KiB
  const n = payload.length;
  const head = n < 126 ? Buffer.from([0x81, n]) : Buffer.from([0x81, 126, n >> 8, n & 255]);
  return Buffer.concat([head, payload]);
};

/** `GET /events` with `Upgrade: websocket`: the same events, one text message each, after a `ready` message. */
export function wsUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, deps: HubDeps, stream: StreamHub, key: string) {
  const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}${GUID}`).digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  if (operatorKeyOf(req) !== key) { socket.write(frame(Buffer.from(JSON.stringify({ error: 'Unauthorized: not the human' })))); socket.destroy(); return; }
  const filter = parseFilter(new URL(req.url ?? '/', 'http://x').searchParams);
  let lastSeq = deps.store.lastSeq();
  const send = (e: StreamItem) => { lastSeq = e.seq; if (!socket.destroyed) socket.write(frame(Buffer.from(streamLine(e)))); };
  socket.write(frame(Buffer.from(JSON.stringify({ ready: true, last_seq: lastSeq }))));
  const { detach } = stream.attach(filter, send);
  // Keepalive (#614): every 15 s, a ping with the last sequence in its payload, so a silent stream is not a dead one.
  const ka = setInterval(() => {
    if (!socket.destroyed) {
      const payload = Buffer.from(String(lastSeq));
      socket.write(Buffer.concat([Buffer.from([0x89, payload.length]), payload]));
    }
  }, 15_000);
  const cleanup = () => { clearInterval(ka); detach(); };
  // What the client sends is read only to answer a ping and to honour a close: the stream takes no commands.
  let buf = head;
  const parse = () => {
    for (;;) {
      if (buf.length < 2) return;
      const opcode = buf[0]! & 0x0f, masked = (buf[1]! & 0x80) !== 0;
      let n = buf[1]! & 0x7f, off = 2;
      if (n === 126) { if (buf.length < 4) return; n = buf.readUInt16BE(2); off = 4; }
      if (n === 127) { cleanup(); socket.destroy(); return; } // no payload here is that long
      const maskLen = masked ? 4 : 0;
      if (buf.length < off + maskLen + n) return;
      const mask = masked ? buf.subarray(off, off + 4) : undefined;
      const payload = Buffer.from(buf.subarray(off + maskLen, off + maskLen + n));
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] = payload[i]! ^ mask[i % 4]!;
      buf = buf.subarray(off + maskLen + n);
      if (opcode === 0x8) { cleanup(); socket.write(Buffer.from([0x88, 0x00])); socket.end(); return; } // close
      if (opcode === 0x9) { if (!socket.destroyed) socket.write(Buffer.concat([Buffer.from([0x8a, payload.length]), payload])); } // ping: pong
    }
  };
  socket.on('data', (d: Buffer) => { buf = Buffer.concat([buf, d]); parse(); });
  socket.on('close', cleanup);
  socket.on('error', cleanup);
  parse();
}
