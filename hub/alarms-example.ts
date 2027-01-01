/**
 * Example: Using alarms to replace polling loops (#491)
 * 
 * This file shows how to use the alarm-based scheduling system to replace
 * polling loops for stall detection, heartbeats, and budget checks.
 */

import { AlarmScheduler, StallDetector, BudgetChecker } from './alarms.ts';

/**
 * Example: Replacing stall detection polling with alarms
 * 
 * OLD (polling):
 *   Every tick, check all claimed tasks:
 *     if (task.claimed_at + stallMs < now && no turns) {
 *       emit task.stalled event
 *     }
 * 
 * NEW (alarms):
 *   When a task is claimed, schedule an alarm for claimed_at + stallMs.
 *   When a turn starts, cancel the alarm.
 *   When the alarm fires, emit task.stalled event.
 */
export function exampleStallDetection() {
  const scheduler = new AlarmScheduler();
  const detector = new StallDetector(scheduler);

  // When a task is claimed:
  function onTaskClaimed(taskId: number, claimedAt: number, stallMs: number) {
    detector.arm(taskId, claimedAt, stallMs, () => {
      // Alarm fired: task has stalled
      console.log(`Task ${taskId} stalled: no turns for ${stallMs}ms`);
      // Emit task.stalled event here
    });
  }

  // When a turn starts:
  function onTurnStarted(taskId: number) {
    // Cancel the stall alarm: the task is active again
    detector.disarm(taskId);
  }

  // When a task completes:
  function onTaskCompleted(taskId: number) {
    // Clean up: no more stall alarm needed
    detector.disarm(taskId);
  }

  return { onTaskClaimed, onTurnStarted, onTaskCompleted };
}

/**
 * Example: Replacing heartbeat polling with alarms
 * 
 * OLD (polling):
 *   Every tick, check if heartbeat is due:
 *     if (heartbeat.due_at < now) {
 *       launch heartbeat turn
 *       reschedule heartbeat
 *     }
 * 
 * NEW (alarms):
 *   Schedule an alarm for heartbeat.due_at.
 *   When the alarm fires, launch the heartbeat turn and reschedule.
 */
export function exampleHeartbeat() {
  const scheduler = new AlarmScheduler();

  function scheduleHeartbeat(agentName: string, dueAt: number, interval: number) {
    scheduler.scheduleRecurring(dueAt, interval, () => {
      console.log(`Heartbeat due for ${agentName}`);
      // Launch heartbeat turn here
      // The recurring alarm will automatically reschedule
    }, `heartbeat-${agentName}`);
  }

  function cancelHeartbeat(agentName: string) {
    scheduler.cancel(`heartbeat-${agentName}`);
  }

  return { scheduleHeartbeat, cancelHeartbeat };
}

/**
 * Example: Replacing budget checking polling with alarms
 * 
 * OLD (polling):
 *   Every tick, check budgets:
 *     for each budget:
 *       if (budget.exhausted_at < now) {
 *         notify lead
 *       }
 * 
 * NEW (alarms):
 *   When a budget is created or updated, schedule an alarm for exhausted_at.
 *   When the alarm fires, check if the budget is actually exhausted and notify if so.
 */
export function exampleBudgetCheck() {
  const scheduler = new AlarmScheduler();
  const checker = new BudgetChecker(scheduler);

  function onBudgetUpdated(teamId: string, exhaustedAt: number) {
    checker.check(teamId, exhaustedAt, () => {
      console.log(`Budget check for team ${teamId}`);
      // Check if budget is actually exhausted
      // If so, notify lead and pause turns
    });
  }

  function onBudgetCancelled(teamId: string) {
    checker.cancel(teamId);
  }

  return { onBudgetUpdated, onBudgetCancelled };
}

/**
 * Example: Combining all three in a scheduler
 */
export function exampleIntegratedScheduler() {
  const scheduler = new AlarmScheduler();
  const stallDetector = new StallDetector(scheduler);
  const budgetChecker = new BudgetChecker(scheduler);

  // Task lifecycle
  function onTaskClaimed(taskId: number, claimedAt: number, stallMs: number) {
    stallDetector.arm(taskId, claimedAt, stallMs, () => {
      console.log(`Task ${taskId} stalled`);
      // Emit task.stalled event
    });
  }

  function onTurnStarted(taskId: number) {
    stallDetector.disarm(taskId);
  }

  function onTaskCompleted(taskId: number) {
    stallDetector.disarm(taskId);
  }

  // Heartbeat
  function scheduleHeartbeat(agentName: string, dueAt: number, interval: number) {
    scheduler.scheduleRecurring(dueAt, interval, () => {
      console.log(`Heartbeat for ${agentName}`);
      // Launch heartbeat turn
    }, `heartbeat-${agentName}`);
  }

  // Budget
  function onBudgetUpdated(teamId: string, exhaustedAt: number) {
    budgetChecker.check(teamId, exhaustedAt, () => {
      console.log(`Budget check for ${teamId}`);
      // Check and notify if exhausted
    });
  }

  // Cleanup
  function shutdown() {
    stallDetector.cancelAll();
    budgetChecker.cancelAll();
    scheduler.cancelAll();
  }

  return {
    onTaskClaimed,
    onTurnStarted,
    onTaskCompleted,
    scheduleHeartbeat,
    onBudgetUpdated,
    shutdown,
  };
}

/**
 * Migration guide: How to replace existing polling loops
 * 
 * 1. Stall detection (hub/store.ts: claimState):
 *    - OLD: Check every tick if claimed_at + stallMs < now
 *    - NEW: Schedule alarm when task is claimed, cancel when turn starts
 *    - File: hub/scheduler.ts, add StallDetector usage
 * 
 * 2. Heartbeats (hub/scheduler.ts: heartbeatDue):
 *    - OLD: Check every tick if due_at < now
 *    - NEW: Schedule recurring alarm for each heartbeat
 *    - File: hub/scheduler.ts, replace heartbeat polling with alarms
 * 
 * 3. Budget checks (hub/scheduler.ts: budget checks):
 *    - OLD: Check every tick if budget is exhausted
 *    - NEW: Schedule alarm for exhausted_at time
 *    - File: hub/scheduler.ts, add BudgetChecker usage
 * 
 * 4. Team call expiration (hub/scheduler.ts: sweepTeamCalls):
 *    - OLD: Sweep every SWEEP_MS
 *    - NEW: Schedule alarm for each team call's expiration time
 *    - File: hub/scheduler.ts, replace sweep with alarms
 * 
 * 5. Findings archival (hub/scheduler.ts: sweepFindings):
 *    - OLD: Sweep every SWEEP_MS
 *    - NEW: Schedule recurring alarm for archival
 *    - File: hub/scheduler.ts, replace sweep with recurring alarm
 */