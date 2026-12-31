/**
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
  createdAt: number;
}

export interface LedgerEntry {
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
}