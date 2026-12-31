/**
 * Room Durable Object (#489, part of epic #488).
 * One per coordination room/group: ordered message log with seq, subscribers, presence.
 */

import { DurableObject } from 'cloudflare:workers';

export interface Env {
  DB: D1Database;
}

export interface RoomState {
  name: string;
  messages: RoomMessage[];
  subscribers: string[];
  presence: PresenceEntry[];
  lastSeq: number;
}

export interface RoomMessage {
  seq: number;
  from: string;
  body: string;
  timestamp: number;
}

export interface PresenceEntry {
  agent: string;
  lastSeen: number;
}

export class Room extends DurableObject<Env> {
  private state: RoomState | null = null;

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    
    if (url.pathname === '/state') {
      return this.getState();
    }
    
    if (url.pathname === '/messages') {
      return this.getMessages(request);
    }
    
    if (url.pathname === '/post' && request.method === 'POST') {
      return this.postMessage(request);
    }
    
    if (url.pathname === '/subscribe' && request.method === 'POST') {
      return this.subscribe(request);
    }
    
    if (url.pathname === '/presence' && request.method === 'POST') {
      return this.updatePresence(request);
    }
    
    return new Response('Not found', { status: 404 });
  }

  private async getState(): Promise<Response> {
    await this.ensureInitialized();
    return Response.json(this.state);
  }

  private async getMessages(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const after = parseInt(url.searchParams.get('after') || '0');
    
    await this.ensureInitialized();
    const messages = this.state!.messages.filter(m => m.seq > after);
    return Response.json(messages);
  }

  private async postMessage(request: Request): Promise<Response> {
    const { from, body } = await request.json() as { from: string; body: string };
    await this.ensureInitialized();
    
    const seq = this.state!.lastSeq + 1;
    const message: RoomMessage = {
      seq,
      from,
      body,
      timestamp: Date.now(),
    };
    
    this.state!.messages.push(message);
    this.state!.lastSeq = seq;
    await this.persistState();
    
    return Response.json({ success: true, seq });
  }

  private async subscribe(request: Request): Promise<Response> {
    const { agent } = await request.json() as { agent: string };
    await this.ensureInitialized();
    
    if (!this.state!.subscribers.includes(agent)) {
      this.state!.subscribers.push(agent);
      await this.persistState();
    }
    
    return Response.json({ success: true });
  }

  private async updatePresence(request: Request): Promise<Response> {
    const { agent } = await request.json() as { agent: string };
    await this.ensureInitialized();
    
    const existing = this.state!.presence.find(p => p.agent === agent);
    if (existing) {
      existing.lastSeen = Date.now();
    } else {
      this.state!.presence.push({ agent, lastSeen: Date.now() });
    }
    
    await this.persistState();
    
    return Response.json({ success: true });
  }

  private async ensureInitialized(): Promise<void> {
    if (this.state) return;
    
    const stored = await this.env.DB
      .prepare('SELECT state FROM room_state WHERE name = ?')
      .bind(this.roomName)
      .first<{ state: string }>();
    
    if (stored) {
      this.state = JSON.parse(stored.state) as RoomState;
    } else {
      this.state = {
        name: this.roomName,
        messages: [],
        subscribers: [],
        presence: [],
        lastSeq: 0,
      };
      await this.persistState();
    }
  }

  private async persistState(): Promise<void> {
    await this.env.DB
      .prepare('INSERT OR REPLACE INTO room_state (name, state) VALUES (?, ?)')
      .bind(this.state!.name, JSON.stringify(this.state))
      .run();
  }

  private get roomName(): string {
    return this.ctx.id.toString().replace('room:', '');
  }
}