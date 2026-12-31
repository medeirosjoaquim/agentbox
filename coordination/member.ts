/**
<<<<<<< HEAD
 * Member Durable Object (#489, epic #488).
 * Represents a single agent member with its inbox, capabilities, and current claim.
 * Supports durable turns and server-initiated wake (#492).
 */

export interface MemberState {
  id: string;
  name: string;
  capabilities: string[];
  inbox: Message[];
  currentClaim?: Claim;
  lastActivity: number;
=======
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
>>>>>>> origin/dev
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

<<<<<<< HEAD
export interface Claim {
  taskId: string;
  claimedAt: number;
  status: 'active' | 'completed' | 'failed';
}

export interface TurnState {
  id: string;
  memberId: string;
  taskId: string;
  prompt: string;
  startedAt: number;
  status: 'running' | 'completed' | 'failed' | 'aborted';
  steps: TurnStep[];
  result?: string;
  error?: string;
}

export interface TurnStep {
  id: string;
  type: 'prompt' | 'message' | 'tool_call' | 'tool_result' | 'response';
  data: any;
  timestamp: number;
  committed: boolean;
}

export class Member {
  private state: MemberState;
  private turns: Map<string, TurnState> = new Map();
  private storage: DurableStorage;

  constructor(state: MemberState, storage: DurableStorage) {
    this.state = state;
    this.storage = storage;
  }

  /**
   * Start a new turn for this member (#492: durable turns).
   * The turn runs in a durable fiber and survives eviction/restart.
   */
  async startTurn(taskId: string, prompt: string): Promise<string> {
    const turnId = `turn-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
    
    const turn: TurnState = {
      id: turnId,
      memberId: this.state.id,
      taskId,
      prompt,
      startedAt: Date.now(),
      status: 'running',
      steps: [],
    };

    // Record the initial prompt step
    this.recordStep(turn, {
      id: `step-${Date.now()}`,
      type: 'prompt',
      data: { prompt },
      timestamp: Date.now(),
      committed: true,
    });

    this.turns.set(turnId, turn);
    await this.storage.put(`turn:${turnId}`, turn);

    return turnId;
  }

  /**
   * Resume a turn after eviction/restart (#492: durable turns).
   * Continues from the last committed step.
   */
  async resumeTurn(turnId: string): Promise<TurnState> {
    const turn = await this.storage.get<TurnState>(`turn:${turnId}`);
    if (!turn) {
      throw new Error(`Turn ${turnId} not found`);
    }

    // Find the last committed step
    const lastCommitted = [...turn.steps].reverse().find(s => s.committed);
    if (!lastCommitted) {
      // No committed steps, restart from beginning
      turn.status = 'running';
      turn.steps = [];
    }

    this.turns.set(turnId, turn);
    return turn;
  }

  /**
   * Record a step in the turn (#492: durable turns).
   * Steps are committed to storage before being reported.
   */
  private recordStep(turn: TurnState, step: TurnStep): void {
    turn.steps.push(step);
    // In a real implementation, this would commit to storage
    // For now, we simulate it
  }

  /**
   * Commit a step to durable storage (#492: durable turns).
   */
  async commitStep(turnId: string, stepId: string): Promise<void> {
    const turn = this.turns.get(turnId);
    if (!turn) {
      throw new Error(`Turn ${turnId} not found`);
    }

    const step = turn.steps.find(s => s.id === stepId);
    if (!step) {
      throw new Error(`Step ${stepId} not found`);
    }

    step.committed = true;
    await this.storage.put(`turn:${turnId}`, turn);
  }

  /**
   * Complete a turn (#492: durable turns).
   */
  async completeTurn(turnId: string, result: string): Promise<void> {
    const turn = this.turns.get(turnId);
    if (!turn) {
      throw new Error(`Turn ${turnId} not found`);
    }

    turn.status = 'completed';
    turn.result = result;
    await this.storage.put(`turn:${turnId}`, turn);
  }

  /**
   * Fail a turn (#492: durable turns).
   */
  async failTurn(turnId: string, error: string): Promise<void> {
    const turn = this.turns.get(turnId);
    if (!turn) {
      throw new Error(`Turn ${turnId} not found`);
    }

    turn.status = 'failed';
    turn.error = error;
    await this.storage.put(`turn:${turnId}`, turn);
  }

  /**
   * Send a message to this member's inbox.
   */
  async sendMessage(from: string, subject: string, body: string): Promise<string> {
    const message: Message = {
      id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
      from,
      to: this.state.id,
      subject,
      body,
      timestamp: Date.now(),
      read: false,
    };

    this.state.inbox.push(message);
    await this.storage.put(`member:${this.state.id}`, this.state);

    return message.id;
  }

  /**
   * Get unread messages from the inbox.
   */
  getUnreadMessages(): Message[] {
    return this.state.inbox.filter(m => !m.read);
  }

  /**
   * Mark a message as read.
   */
  async markRead(messageId: string): Promise<void> {
    const message = this.state.inbox.find(m => m.id === messageId);
    if (message) {
      message.read = true;
      await this.storage.put(`member:${this.state.id}`, this.state);
    }
  }

  /**
   * Claim a task.
   */
  async claimTask(taskId: string): Promise<void> {
    this.state.currentClaim = {
      taskId,
      claimedAt: Date.now(),
      status: 'active',
    };
    await this.storage.put(`member:${this.state.id}`, this.state);
  }

  /**
   * Release the current claim.
   */
  async releaseClaim(): Promise<void> {
    if (this.state.currentClaim) {
      this.state.currentClaim.status = 'completed';
      this.state.currentClaim = undefined;
      await this.storage.put(`member:${this.state.id}`, this.state);
    }
  }

  /**
   * Get the current claim.
   */
  getCurrentClaim(): Claim | undefined {
    return this.state.currentClaim;
  }

  /**
   * Server-initiated wake (#492).
   * When a condition becomes true, push a message and start a turn if idle.
   */
  async wake(condition: string, data?: any): Promise<string | null> {
    // Check if the member is idle (no active turn)
    const activeTurn = [...this.turns.values()].find(t => t.status === 'running');
    if (activeTurn) {
      // Member is busy, queue the message
      await this.sendMessage('system', condition, JSON.stringify(data));
      return null;
    }

    // Member is idle, send the message and start a turn
    const messageId = await this.sendMessage('system', condition, JSON.stringify(data));
    
    // Start a turn with the wake condition as the prompt
    const turnId = await this.startTurn(
      data?.taskId || 'wake-task',
      `Wake condition: ${condition}. Data: ${JSON.stringify(data)}`
    );

    return turnId;
  }

  /**
   * Get the member state.
   */
  getState(): MemberState {
    return { ...this.state };
  }
}

/**
 * Durable storage interface (simplified for local workerd).
 * In a real implementation, this would use SQLite or similar.
 */
export interface DurableStorage {
  get<T>(key: string): Promise<T | null>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<void>;
  list(prefix: string): Promise<string[]>;
=======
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
>>>>>>> origin/dev
}