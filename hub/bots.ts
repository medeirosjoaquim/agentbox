import { createServer, type Server } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { timingSafeEqual, createHash } from 'node:crypto';

type BotEvent = {
  id: number;
  room: string;
  event_type: string;
  payload: string;
  created_at: number;
};

type BotToken = {
  token: string;
  bot_name: string;
  revoked: boolean;
  created_at: number;
  revoked_at: number | null;
};

type BotCursor = {
  bot_name: string;
  last_event_id: number;
};

type BotRateLimit = {
  bot_name: string;
  window_start: number;
  count: number;
};

export class BotsStore {
  private db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  }

  close() { this.db.close(); }

  private get<T>(sql: string, ...args: (string | number | null)[]) {
    return this.db.prepare(sql).get(...args) as T | undefined;
  }
  private run(sql: string, ...args: (string | number | null)[]) {
    return this.db.prepare(sql).run(...args);
  }

  createBot(name: string, token: string): void {
    this.run('INSERT INTO bot_tokens (token, bot_name, created_at) VALUES (?, ?, ?)',
      token, name, Math.floor(Date.now() / 1000));
  }

  validateToken(token: string): { bot_name: string; revoked: boolean } | null {
    const row = this.get<BotToken>(
      'SELECT bot_name, revoked FROM bot_tokens WHERE token = ?',
      token
    );
    if (!row) return null;
    return { bot_name: row.bot_name, revoked: !!row.revoked };
  }

  revokeBot(name: string): void {
    this.run('UPDATE bot_tokens SET revoked = 1, revoked_at = ? WHERE bot_name = ?',
      Math.floor(Date.now() / 1000), name);
  }

  getCursor(botName: string): number {
    const row = this.get<BotCursor>(
      'SELECT last_event_id FROM bot_cursors WHERE bot_name = ?',
      botName
    );
    return row?.last_event_id ?? 0;
  }

  setCursor(botName: string, eventId: number): void {
    this.run(
      'INSERT OR REPLACE INTO bot_cursors (bot_name, last_event_id) VALUES (?, ?)',
      botName, eventId
    );
  }

  addEvent(room: string, eventType: string, payload: string): number {
    const result = this.run(
      'INSERT INTO bot_events (room, event_type, payload, created_at) VALUES (?, ?, ?, ?)',
      room, eventType, payload, Math.floor(Date.now() / 1000)
    );
    return Number(result.lastInsertRowid);
  }

  getEventsSince(room: string, sinceId: number, limit = 100): BotEvent[] {
    return this.getEventsSinceForBot(room, sinceId, limit, 'public');
  }

  getEventsSinceForBot(room: string, sinceId: number, limit: number, _botName: string): BotEvent[] {
    return this.db.prepare(
      'SELECT id, room, event_type, payload, created_at FROM bot_events WHERE room = ? AND id > ? ORDER BY id ASC LIMIT ?'
    ).all(room, sinceId, limit) as BotEvent[];
  }

  checkRateLimit(botName: string, maxPerWindow: number, windowSeconds: number): boolean {
    const now = Math.floor(Date.now() / 1000);
    const windowStart = now - windowSeconds;
    
    const existing = this.get<BotRateLimit>(
      'SELECT window_start, count FROM bot_rate_limits WHERE bot_name = ?',
      botName
    );

    if (!existing || existing.window_start < windowStart) {
      this.run(
        'INSERT OR REPLACE INTO bot_rate_limits (bot_name, window_start, count) VALUES (?, ?, 1)',
        botName, now
      );
      return true;
    }

    if (existing.count >= maxPerWindow) {
      return false;
    }

    this.run('UPDATE bot_rate_limits SET count = count + 1 WHERE bot_name = ?', botName);
    return true;
  }
}

export type BotServerDeps = {
  store: BotsStore;
  port: number;
};

export function startBotServer(deps: BotServerDeps): Promise<Server> {
  const { store, port } = deps;
  
  const http = createServer(async (req, res) => {
    const reject = (code: number, body = '') => { res.writeHead(code); res.end(body); };
    
    try {
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
      
      // All endpoints require POST for sends, but events can be fetched with GET
      if (req.method !== 'GET' && req.method !== 'POST') {
        return reject(405);
      }

      const authHeader = req.headers.authorization ?? '';
      const tokenMatch = /^Bearer (\S+)$/.exec(authHeader);
      if (!tokenMatch) return reject(401);
      
      const token = tokenMatch[1];
      const botInfo = store.validateToken(token);
      
      if (!botInfo) return reject(401);
      if (botInfo.revoked) return reject(403);
      
      const botName = botInfo.bot_name;
      
      if (url.pathname === '/api/events') {
        const room = url.searchParams.get('room');
        const cursor = url.searchParams.get('cursor');
        
        if (!room) return reject(400);
        
        const cursorNum = cursor ? parseInt(cursor, 10) : store.getCursor(botName);
        const events = store.getEventsSinceForBot(room, cursorNum, 100, botName);
        
        if (events.length > 0) {
          store.setCursor(botName, events[events.length - 1].id);
        }
        
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ events, cursor: store.getCursor(botName) }));
        return;
      }
      
      if (url.pathname === '/api/send') {
        if (req.method !== 'POST') return reject(405);
        
        if (!store.checkRateLimit(botName, 10, 60)) {
          res.writeHead(429, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Rate limit exceeded' }));
          return;
        }
        
        let body = '';
        for await (const chunk of req) {
          body += chunk;
        }
        
        const data = JSON.parse(body);
        const { room, event_type, payload } = data;
        
        if (!room || !event_type) {
          return reject(400);
        }
        
        const eventId = store.addEvent(room, event_type, JSON.stringify(payload));
        
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ event_id: eventId }));
        return;
      }
      
      reject(404);
    } catch (e) {
      console.error('[bot-server]', e);
      if (!res.headersSent) reject(500);
    }
  });

  return new Promise((resolve, reject) => {
    http.once('error', reject);
    http.listen(port, '127.0.0.1', () => resolve(http));
  });
}