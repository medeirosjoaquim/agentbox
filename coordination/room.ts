/**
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
}