/**
 * Alarm-based scheduling for DO-3 (#491): clocks, stall limits and team budgets wake the object.
 * 
 * This module provides an alarm abstraction that replaces polling loops. In DO mode, alarms are
 * scheduled via Durable Object alarms. In non-DO mode, they fall back to setTimeout/setInterval.
 * 
 * Key principles:
 * - One alarm per object for its earliest due event
 * - No polling loops: each alarm fires once at its scheduled time
 * - Recurring alarms reschedule themselves after firing
 */

export type AlarmCallback = () => void | Promise<void>;

export interface Alarm {
  /** The scheduled time (milliseconds since epoch) */
  time: number;
  /** The callback to run when the alarm fires */
  callback: AlarmCallback;
  /** Whether this is a recurring alarm */
  recurring: boolean;
  /** For recurring alarms: the interval in milliseconds */
  interval?: number;
  /** Unique identifier */
  id: string;
}

/**
 * AlarmScheduler manages alarms and fires them at the right time.
 * In DO mode, this would delegate to Durable Object alarms.
 * In non-DO mode, it uses setTimeout for single alarms and setInterval for recurring ones.
 */
export class AlarmScheduler {
  private alarms: Map<string, Alarm> = new Map();
  private timers: Map<string, NodeJS.Timeout> = new Map();
  private nextId = 1;

  /**
   * Schedule an alarm to fire once at the given time.
   */
  scheduleOne(time: number, callback: AlarmCallback, id?: string): string {
    const alarmId = id ?? `alarm-${this.nextId++}`;
    const alarm: Alarm = {
      time,
      callback,
      recurring: false,
      id: alarmId,
    };
    
    this.alarms.set(alarmId, alarm);
    this.scheduleTimer(alarm);
    
    return alarmId;
  }

  /**
   * Schedule a recurring alarm that fires every `interval` milliseconds.
   */
  scheduleRecurring(time: number, interval: number, callback: AlarmCallback, id?: string): string {
    const alarmId = id ?? `alarm-${this.nextId++}`;
    const alarm: Alarm = {
      time,
      callback,
      recurring: true,
      interval,
      id: alarmId,
    };
    
    this.alarms.set(alarmId, alarm);
    this.scheduleTimer(alarm);
    
    return alarmId;
  }

  /**
   * Cancel an alarm by ID.
   */
  cancel(alarmId: string): boolean {
    const alarm = this.alarms.get(alarmId);
    if (!alarm) return false;
    
    const timer = this.timers.get(alarmId);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(alarmId);
    }
    
    this.alarms.delete(alarmId);
    return true;
  }

  /**
   * Cancel all alarms.
   */
  cancelAll(): void {
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    this.alarms.clear();
  }

  /**
   * Get the earliest alarm time, or null if no alarms are scheduled.
   */
  earliestDue(): number | null {
    if (this.alarms.size === 0) return null;
    
    let earliest: number | null = null;
    for (const alarm of this.alarms.values()) {
      if (earliest === null || alarm.time < earliest) {
        earliest = alarm.time;
      }
    }
    
    return earliest;
  }

  /**
   * Get all scheduled alarms (for debugging/testing).
   */
  getAlarms(): Alarm[] {
    return Array.from(this.alarms.values());
  }

  /**
   * Schedule a timer for an alarm.
   */
  private scheduleTimer(alarm: Alarm): void {
    const now = Date.now();
    const delay = Math.max(0, alarm.time - now);
    
    const timer = setTimeout(async () => {
      this.timers.delete(alarm.id);
      
      try {
        await alarm.callback();
      } catch (e) {
        console.error(`[alarms] alarm ${alarm.id} failed:`, e);
      }
      
      // If recurring, reschedule
      if (alarm.recurring && alarm.interval) {
        const nextTime = Date.now() + alarm.interval;
        alarm.time = nextTime;
        this.scheduleTimer(alarm);
      } else {
        // One-shot alarm: remove it
        this.alarms.delete(alarm.id);
      }
    }, delay);
    
    this.timers.set(alarm.id, timer);
  }
}

/**
 * Stall detection using alarms instead of polling.
 * 
 * Instead of checking every tick whether a claim has stalled, we schedule an alarm
 * for each claim at its stall limit time. When the alarm fires, we emit the stall event.
 */
export class StallDetector {
  private scheduler: AlarmScheduler;
  private stallAlarms: Map<number, string> = new Map(); // taskId -> alarmId
  
  constructor(scheduler: AlarmScheduler) {
    this.scheduler = scheduler;
  }

  /**
   * Arm a stall alarm for a claimed task.
   * If the task is not turned within `stallMs`, the stall alarm fires.
   */
  arm(taskId: number, claimedAt: number, stallMs: number, onStall: () => void): void {
    // Cancel any existing alarm for this task
    this.disarm(taskId);
    
    const stallTime = claimedAt + stallMs;
    const alarmId = this.scheduler.scheduleOne(stallTime, onStall, `stall-${taskId}`);
    this.stallAlarms.set(taskId, alarmId);
  }

  /**
   * Disarm the stall alarm for a task (e.g., when a turn starts).
   */
  disarm(taskId: number): void {
    const alarmId = this.stallAlarms.get(taskId);
    if (alarmId) {
      this.scheduler.cancel(alarmId);
      this.stallAlarms.delete(taskId);
    }
  }

  /**
   * Cancel all stall alarms.
   */
  cancelAll(): void {
    for (const alarmId of this.stallAlarms.values()) {
      this.scheduler.cancel(alarmId);
    }
    this.stallAlarms.clear();
  }
}

/**
 * Budget checker using alarms instead of polling.
 * 
 * Instead of checking budgets on every tick, we schedule an alarm for when the budget
 * will be exhausted, and wake the lead at that time.
 */
export class BudgetChecker {
  private scheduler: AlarmScheduler;
  private budgetAlarms: Map<string, string> = new Map(); // key -> alarmId
  
  constructor(scheduler: AlarmScheduler) {
    this.scheduler = scheduler;
  }

  /**
   * Schedule a budget check alarm.
   * When the alarm fires, the callback is called to check if the budget is exhausted.
   */
  check(key: string, checkTime: number, onCheck: () => void): void {
    // Cancel any existing alarm for this key
    this.cancel(key);
    
    const alarmId = this.scheduler.scheduleOne(checkTime, onCheck, `budget-${key}`);
    this.budgetAlarms.set(key, alarmId);
  }

  /**
   * Cancel a budget check alarm.
   */
  cancel(key: string): void {
    const alarmId = this.budgetAlarms.get(key);
    if (alarmId) {
      this.scheduler.cancel(alarmId);
      this.budgetAlarms.delete(key);
    }
  }

  /**
   * Cancel all budget check alarms.
   */
  cancelAll(): void {
    for (const alarmId of this.budgetAlarms.values()) {
      this.scheduler.cancel(alarmId);
    }
    this.budgetAlarms.clear();
  }
}