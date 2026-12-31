/**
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
  createdAt: number;
}

export interface LedgerEntry {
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
}
