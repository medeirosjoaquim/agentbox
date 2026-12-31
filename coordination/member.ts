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
    
    if (url.pathname === '/stream') {
      return this.handleWebSocket(request);
    }
    
    return new Response('Not found', { status: 404 });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    // Client can acknowledge messages or send responses
    const data = JSON.parse(message as string);
    if (data.type === 'ack' && data.messageId) {
      await this.markMessageRead(data.messageId);
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string, wasClean: boolean): Promise<void> {
    // Mark member as disconnected
    await this.ensureInitialized();
    this.state!.connectionState = 'disconnected';
    await this.persistState();
  }

  async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    console.error('WebSocket error in Member:', error);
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

  private async handleWebSocket(request: Request): Promise<Response> {
    const upgradeHeader = request.headers.get('Upgrade');
    if (!upgradeHeader || upgradeHeader !== 'websocket') {
      return new Response('Expected WebSocket upgrade', { status: 426 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    // Accept the connection
    this.ctx.acceptWebSocket(server);

    // Mark as connected
    await this.ensureInitialized();
    this.state!.connectionState = 'connected';
    await this.persistState();

    // Send unread messages (FIFO)
    const unread = this.state!.inbox.filter(m => !m.read);
    server.send(JSON.stringify({
      type: 'init',
      messages: unread,
    }));

    return new Response(null, { status: 101, webSocket: client });
  }

  private async markMessageRead(messageId: string): Promise<void> {
    await this.ensureInitialized();
    const msg = this.state!.inbox.find(m => m.id === messageId);
    if (msg) {
      msg.read = true;
      await this.persistState();
    }
  }

  private get name(): string {
    return this.ctx.id.toString().replace('member:', '');
  }
}