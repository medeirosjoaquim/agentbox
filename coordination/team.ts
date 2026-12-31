/**
<<<<<<< HEAD
 * Team Durable Object (#489, epic #488).
 * Represents a team with its members, tasks, and ledger.
 */

export interface TeamState {
  id: string;
  name: string;
  members: string[]; // Member IDs
  tasks: Task[];
  ledger: LedgerEntry[];
  createdAt: number;
}

export interface Task {
  id: string;
  title: string;
  spec: string;
  assignedTo?: string; // Member ID
  claimedBy?: string; // Member ID
  claimedAt?: number;
  status: 'open' | 'claimed' | 'in_progress' | 'done' | 'failed';
=======
 * Team Durable Object (#489, part of epic #488).
 * One per team: charter, members, task pool, ledger view, board projection.
 */

import { DurableObject } from 'cloudflare:workers';

export interface Env {
  DB: D1Database;
}

export interface TeamState {
  id: string;
  name: string;
  charter: string;
  members: string[];
  taskPool: Task[];
  ledger: LedgerEntry[];
}

export interface Task {
  id: number;
  title: string;
  spec: string;
  assignee: string | null;
  status: 'ready' | 'running' | 'waiting' | 'done' | 'failed';
  createdBy: string;
>>>>>>> origin/dev
  createdAt: number;
}

export interface LedgerEntry {
<<<<<<< HEAD
  id: string;
  taskId: string;
  memberId: string;
  action: string;
  timestamp: number;
  data?: any;
}

export class Team {
  private state: TeamState;
  private storage: DurableStorage;

  constructor(state: TeamState, storage: DurableStorage) {
    this.state = state;
    this.storage = storage;
  }

  /**
   * Add a member to the team.
   */
  async addMember(memberId: string): Promise<void> {
    if (!this.state.members.includes(memberId)) {
      this.state.members.push(memberId);
      await this.storage.put(`team:${this.state.id}`, this.state);
    }
  }

  /**
   * Remove a member from the team.
   */
  async removeMember(memberId: string): Promise<void> {
    this.state.members = this.state.members.filter(id => id !== memberId);
    await this.storage.put(`team:${this.state.id}`, this.state);
  }

  /**
   * Create a task.
   */
  async createTask(title: string, spec: string): Promise<string> {
    const taskId = `task-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
    
    const task: Task = {
      id: taskId,
      title,
      spec,
      status: 'open',
      createdAt: Date.now(),
    };

    this.state.tasks.push(task);
    await this.storage.put(`team:${this.state.id}`, this.state);

    return taskId;
  }

  /**
   * Claim a task atomically (#489: atomic claims with two concurrent claimers).
   */
  async claimTask(taskId: string, memberId: string): Promise<boolean> {
    const task = this.state.tasks.find(t => t.id === taskId);
    if (!task) {
      throw new Error(`Task ${taskId} not found`);
    }

    if (task.status !== 'open') {
      return false; // Already claimed or completed
    }

    // Atomic claim: set status and assigned member in one transaction
    task.status = 'claimed';
    task.claimedBy = memberId;
    task.claimedAt = Date.now();

    await this.storage.put(`team:${this.state.id}`, this.state);
    return true;
  }

  /**
   * Complete a task.
   */
  async completeTask(taskId: string, memberId: string): Promise<void> {
    const task = this.state.tasks.find(t => t.id === taskId);
    if (!task) {
      throw new Error(`Task ${taskId} not found`);
    }

    task.status = 'done';
    
    // Record in ledger
    this.state.ledger.push({
      id: `ledger-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
      taskId,
      memberId,
      action: 'completed',
      timestamp: Date.now(),
    });

    await this.storage.put(`team:${this.state.id}`, this.state);
  }

  /**
   * Get the team state.
   */
  getState(): TeamState {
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
  timestamp: number;
  agent: string;
  action: string;
  details: string;
}

export class Team extends DurableObject<Env> {
  private state: TeamState | null = null;

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    
    if (url.pathname === '/state') {
      return this.getState();
    }
    
    if (url.pathname === '/members') {
      return this.getMembers();
    }
    
    if (url.pathname === '/join' && request.method === 'POST') {
      return this.joinTeam(request);
    }
    
    if (url.pathname === '/tasks') {
      return this.getTasks();
    }
    
    if (url.pathname === '/claim' && request.method === 'POST') {
      return this.claimTask(request);
    }
    
    if (url.pathname === '/ledger') {
      return this.getLedger();
    }
    
    return new Response('Not found', { status: 404 });
  }

  private async getState(): Promise<Response> {
    await this.ensureInitialized();
    return Response.json(this.state);
  }

  private async getMembers(): Promise<Response> {
    await this.ensureInitialized();
    return Response.json(this.state!.members);
  }

  private async joinTeam(request: Request): Promise<Response> {
    const { agentName } = await request.json() as { agentName: string };
    await this.ensureInitialized();
    
    if (this.state!.members.includes(agentName)) {
      return Response.json({ error: 'Already a member' }, { status: 400 });
    }
    
    this.state!.members.push(agentName);
    await this.persistState();
    
    return Response.json({ success: true });
  }

  private async getTasks(): Promise<Response> {
    await this.ensureInitialized();
    return Response.json(this.state!.taskPool);
  }

  private async claimTask(request: Request): Promise<Response> {
    const { taskId, agentName } = await request.json() as { taskId: number; agentName: string };
    await this.ensureInitialized();
    
    const task = this.state!.taskPool.find(t => t.id === taskId);
    if (!task) {
      return Response.json({ error: 'Task not found' }, { status: 404 });
    }
    
    if (!this.state!.members.includes(agentName)) {
      return Response.json({ error: 'Not a team member' }, { status: 403 });
    }
    
    if (task.assignee !== null) {
      return Response.json({ error: 'Task already claimed' }, { status: 400 });
    }
    
    task.assignee = agentName;
    task.status = 'running';
    await this.persistState();
    
    this.state!.ledger.push({
      timestamp: Date.now(),
      agent: agentName,
      action: 'claim',
      details: `Task ${taskId}: ${task.title}`,
    });
    
    await this.persistState();
    
    return Response.json({ success: true });
  }

  private async getLedger(): Promise<Response> {
    await this.ensureInitialized();
    return Response.json(this.state!.ledger);
  }

  private async ensureInitialized(): Promise<void> {
    if (this.state) return;
    
    const stored = await this.env.DB
      .prepare('SELECT state FROM team_state WHERE id = ?')
      .bind(this.teamId)
      .first<{ state: string }>();
    
    if (stored) {
      this.state = JSON.parse(stored.state) as TeamState;
    } else {
      this.state = {
        id: this.teamId,
        name: this.teamId,
        charter: '',
        members: [],
        taskPool: [],
        ledger: [],
      };
      await this.persistState();
    }
  }

  private async persistState(): Promise<void> {
    await this.env.DB
      .prepare('INSERT OR REPLACE INTO team_state (id, state) VALUES (?, ?)')
      .bind(this.state!.id, JSON.stringify(this.state))
      .run();
  }

  private get teamId(): string {
    return this.ctx.id.toString().replace('team:', '');
  }
>>>>>>> origin/dev
}