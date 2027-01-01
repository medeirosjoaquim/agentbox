// The MirrorSink interface for hub/notify.ts (#606).
//
// This is a dependency-free interface definition that the parent owner can adopt.
// MirrorSink is the contract for posting text to a room and checking health.

/**
 * The MirrorSink interface defines how the hub posts to a mirror room.
 * Post methods send text, health checks if the sink is operational.
 */
export interface MirrorSink {
  /** Post text to the room. */
  post(text: string, room: string): Promise<void>;
  
  /** Check if the sink is healthy and operational. */
  health(): Promise<boolean>;
}

/**
 * FakeMirrorSink is a test implementation that records all posts and can be set unhealthy.
 * Use this in tests to verify the hub's interactions with a mirror sink.
 */
export class FakeMirrorSink implements MirrorSink {
  /** Records all posts: array of {text, room} objects. */
  public posts: Array<{ text: string; room: string }> = [];
  
  /** Set to false to make health() return false. */
  private _healthy = true;
  
  /** Post text to the room, recording it for later inspection. */
  async post(text: string, room: string): Promise<void> {
    this.posts.push({ text, room });
  }
  
  /** Check if the sink is healthy. Returns false if setUnhealthy was called. */
  async health(): Promise<boolean> {
    return this._healthy;
  }
  
  /** Set the sink as unhealthy. Tests use this to simulate failures. */
  setUnhealthy(): void {
    this._healthy = false;
  }
  
  /** Set the sink as healthy again. */
  setHealthy(): void {
    this._healthy = true;
  }
  
  /** Get the recorded posts. */
  getPosts(): Array<{ text: string; room: string }> {
    return this.posts;
  }
  
  /** Clear all recorded posts. */
  clear(): void {
    this.posts = [];
  }
}