/**
<<<<<<< HEAD
 * Room Durable Object (#489, epic #488).
 * Represents a coordination room with messages, subscribers, and presence tracking.
 */

export interface RoomState {
  id: string;
  name: string;
  messages: RoomMessage[];
  subscribers: string[]; // Member IDs
  presence: PresenceEntry[];
  createdAt: number;
}

export interface RoomMessage {
  id: string;
  from: string; // Member ID
  body: string;
  timestamp: number;
  sequence: number;
}

export interface PresenceEntry {
  memberId: string;
  lastSeen: number;
  status: 'online' | 'offline' | 'away';
}

export class Room {
  private state: RoomState;
  private storage: DurableStorage;
  private sequence: number = 0;

  constructor(state: RoomState, storage: DurableStorage) {
    this.state = state;
    this.storage = storage;
    this.sequence = state.messages.length;
  }

  /**
   * Post a message to the room.
   */
  async postMessage(from: string, body: string): Promise<string> {
    const messageId = `msg-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
    
    const message: RoomMessage = {
      id: messageId,
      from,
      body,
      timestamp: Date.now(),
      sequence: ++this.sequence,
    };

    this.state.messages.push(message);
    await this.storage.put(`room:${this.state.id}`, this.state);

    return messageId;
  }

  /**
   * Subscribe a member to the room.
   */
  async subscribe(memberId: string): Promise<void> {
    if (!this.state.subscribers.includes(memberId)) {
      this.state.subscribers.push(memberId);
      await this.storage.put(`room:${this.state.id}`, this.state);
    }
  }

  /**
   * Unsubscribe a member from the room.
   */
  async unsubscribe(memberId: string): Promise<void> {
    this.state.subscribers = this.state.subscribers.filter(id => id !== memberId);
    await this.storage.put(`room:${this.state.id}`, this.state);
  }

  /**
   * Update presence for a member.
   */
  async updatePresence(memberId: string, status: 'online' | 'offline' | 'away'): Promise<void> {
    let presence = this.state.presence.find(p => p.memberId === memberId);
    
    if (!presence) {
      presence = {
        memberId,
        lastSeen: Date.now(),
        status,
      };
      this.state.presence.push(presence);
    } else {
      presence.lastSeen = Date.now();
      presence.status = status;
    }

    await this.storage.put(`room:${this.state.id}`, this.state);
  }

  /**
   * Get messages since a given sequence number.
   */
  getMessagesSince(sinceSequence: number): RoomMessage[] {
    return this.state.messages.filter(m => m.sequence > sinceSequence);
  }

  /**
   * Get all messages.
   */
  getMessages(): RoomMessage[] {
    return [...this.state.messages];
  }

  /**
   * Get the room state.
   */
  getState(): RoomState {
    return { ...this.state };
  }
}

/**
 * Durable storage interface (simplified for local workerd).
 */
export interface DurableStorage {
  get<T>(key: string): Promise<T | null>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<void>;
  list(prefix: string): Promise<string[]>;
=======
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
>>>>>>> origin/dev
}