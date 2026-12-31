/**
 * Member Durable Object (#489, part of epic #488).
 * One per agent: inbox queue, connection state, capability roster entry, current claim, budget counters.
 */

import { DurableObject } from 'cloudflare:workers';

export interface Env {
  DB: D1Database;
}

export interface MemberState {
  name: string;
  inbox: Message[];
  connectionState: 'connected' | 'disconnected';
  capabilities: string[];
  currentClaim: number | null;
  budgetCounters: { turns: number; lastReset: number };
}

export interface Message {
  id: string;
  from: string;
  to: string;
  subject: string;
  body: string;
  timestamp: number;
  read: boolean;
}

export class Member extends DurableObject<Env> {
  private state: MemberState | null = null;

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    
    if (url.pathname === '/state') {
      return this.getState();
    }
    
    if (url.pathname === '/inbox') {
      return this.getInbox();
    }
    
    if (url.pathname === '/send' && request.method === 'POST') {
      return this.sendMessage(request);
    }
    
    if (url.pathname === '/claim' && request.method === 'POST') {
      return this.claimTask(request);
    }
    
    if (url.pathname === '/announce' && request.method === 'POST') {
      return this.announceCapabilities(request);
    }
    
    return new Response('Not found', { status: 404 });
  }

  private async getState(): Promise<Response> {
    await this.ensureInitialized();
    return Response.json(this.state);
  }

  private async getInbox(): Promise<Response> {
    await this.ensureInitialized();
    const unread = this.state!.inbox.filter(m => !m.read);
    return Response.json(unread);
  }

  private async sendMessage(request: Request): Promise<Response> {
    const message = await request.json() as Omit<Message, 'id' | 'timestamp' | 'read'>;
    await this.ensureInitialized();
    
    const msg: Message = {
      ...message,
      id: crypto.randomUUID(),
      timestamp: Date.now(),
      read: false,
    };
    
    this.state!.inbox.push(msg);
    await this.persistState();
    
    return Response.json({ success: true, messageId: msg.id });
  }

  private async claimTask(request: Request): Promise<Response> {
    const { taskId } = await request.json() as { taskId: number };
    await this.ensureInitialized();
    
    if (this.state!.currentClaim !== null) {
      return Response.json({ error: 'Already has a claim' }, { status: 400 });
    }
    
    this.state!.currentClaim = taskId;
    await this.persistState();
    
    return Response.json({ success: true, taskId });
  }

  private async announceCapabilities(request: Request): Promise<Response> {
    const { capabilities } = await request.json() as { capabilities: string[] };
    await this.ensureInitialized();
    
    this.state!.capabilities = capabilities;
    await this.persistState();
    
    return Response.json({ success: true });
  }

  private async ensureInitialized(): Promise<void> {
    if (this.state) return;
    
    const stored = await this.env.DB
      .prepare('SELECT state FROM member_state WHERE name = ?')
      .bind(this.name)
      .first<{ state: string }>();
    
    if (stored) {
      this.state = JSON.parse(stored.state) as MemberState;
    } else {
      this.state = {
        name: this.name,
        inbox: [],
        connectionState: 'disconnected',
        capabilities: [],
        currentClaim: null,
        budgetCounters: { turns: 0, lastReset: Date.now() },
      };
      await this.persistState();
    }
  }

  private async persistState(): Promise<void> {
    await this.env.DB
      .prepare('INSERT OR REPLACE INTO member_state (name, state) VALUES (?, ?)')
      .bind(this.state!.name, JSON.stringify(this.state))
      .run();
  }

  private get name(): string {
    return this.ctx.id.toString().replace('member:', '');
  }
}