# DO-3: Alarms Replace Polling (#491)

## Overview

This module implements alarm-based scheduling to replace polling loops for clocks, stall limits, and team budgets. It's part of the "coordination on durable objects" epic (#488), sub-issue #491.

## Problem

The current hub uses polling loops (via `setInterval`) to check:
- Whether claimed tasks have stalled
- Whether heartbeats are due
- Whether budgets are exhausted
- Whether team calls have expired
- Whether findings need archival

These polling loops run every tick (typically 100-1000ms), checking all tasks and agents even when nothing has changed. This is inefficient and doesn't scale.

## Solution

Use alarms to schedule one-time or recurring events. Each alarm fires once at its scheduled time, eliminating the need for polling.

### Key Principles

1. **One alarm per event**: Each stall, heartbeat, or budget check gets its own alarm
2. **No polling**: Alarms fire at the scheduled time, not on a polling interval
3. **Automatic rescheduling**: Recurring alarms reschedule themselves after firing
4. **Cancellation**: Alarms can be cancelled when the event is no longer needed

## Components

### AlarmScheduler

The core alarm scheduling system. Manages one-time and recurring alarms.

```typescript
import { AlarmScheduler } from './alarms.ts';

const scheduler = new AlarmScheduler();

// Schedule a one-time alarm
scheduler.scheduleOne(Date.now() + 60000, () => {
  console.log('Alarm fired after 60 seconds');
});

// Schedule a recurring alarm
scheduler.scheduleRecurring(Date.now() + 30000, 30000, () => {
  console.log('Alarm fires every 30 seconds');
});

// Cancel an alarm
const alarmId = scheduler.scheduleOne(/* ... */);
scheduler.cancel(alarmId);

// Cancel all alarms
scheduler.cancelAll();
```

### StallDetector

Replaces stall detection polling. Schedules an alarm for each claimed task at its stall limit time.

```typescript
import { AlarmScheduler, StallDetector } from './alarms.ts';

const scheduler = new AlarmScheduler();
const detector = new StallDetector(scheduler);

// When a task is claimed
detector.arm(taskId, claimedAt, stallMs, () => {
  // Alarm fired: task has stalled
  emit('task.stalled', { taskId });
});

// When a turn starts (task is active again)
detector.disarm(taskId);

// When a task completes
detector.disarm(taskId);
```

### BudgetChecker

Replaces budget checking polling. Schedules an alarm for when a budget will be exhausted.

```typescript
import { AlarmScheduler, BudgetChecker } from './alarms.ts';

const scheduler = new AlarmScheduler();
const checker = new BudgetChecker(scheduler);

// When a budget is created or updated
checker.check(teamId, exhaustedAt, () => {
  // Alarm fired: check if budget is exhausted
  if (isExhausted(teamId)) {
    notifyLead(teamId);
  }
});

// When a budget is cancelled or completed
checker.cancel(teamId);
```

## Migration Guide

### 1. Stall Detection

**Before (polling):**
```typescript
// In tick(), every 100-1000ms
for (const task of claimedTasks) {
  if (task.claimed_at + stallMs < now && task.turns === 0) {
    emit('task.stalled', { taskId: task.id });
  }
}
```

**After (alarms):**
```typescript
// When task is claimed
stallDetector.arm(task.id, task.claimed_at, stallMs, () => {
  emit('task.stalled', { taskId: task.id });
});

// When turn starts
stallDetector.disarm(task.id);
```

### 2. Heartbeats

**Before (polling):**
```typescript
// In tick(), every 100-1000ms
for (const worker of workers) {
  if (worker.heartbeatDue && worker.heartbeatDue < now) {
    launchHeartbeat(worker);
    scheduleNextHeartbeat(worker);
  }
}
```

**After (alarms):**
```typescript
// Schedule recurring heartbeat
scheduler.scheduleRecurring(
  worker.heartbeatDue,
  worker.heartbeatInterval,
  () => launchHeartbeat(worker),
  `heartbeat-${worker.name}`
);

// Cancel when worker is removed
scheduler.cancel(`heartbeat-${worker.name}`);
```

### 3. Budget Checks

**Before (polling):**
```typescript
// In tick(), every 100-1000ms
for (const budget of budgets) {
  if (budget.exhausted_at < now) {
    notifyLead(budget);
  }
}
```

**After (alarms):**
```typescript
// When budget is created/updated
budgetChecker.check(budget.id, budget.exhausted_at, () => {
  if (isExhausted(budget)) {
    notifyLead(budget);
  }
});
```

### 4. Team Call Expiration

**Before (polling):**
```typescript
// Sweep every SWEEP_MS (1 hour)
for (const call of teamCalls) {
  if (call.created_at + TTL < now) {
    closeCall(call);
  }
}
```

**After (alarms):**
```typescript
// When team call is created
scheduler.scheduleOne(
  call.created_at + TTL,
  () => closeCall(call),
  `team-call-${call.id}`
);
```

### 5. Findings Archival

**Before (polling):**
```typescript
// Sweep every SWEEP_MS (1 hour)
archiveFindingsBefore(cutoffTime);
```

**After (alarms):**
```typescript
// Schedule recurring archival
scheduler.scheduleRecurring(
  Date.now() + SWEEP_MS,
  SWEEP_MS,
  () => archiveFindingsBefore(cutoffTime),
  'findings-archival'
);
```

## Benefits

1. **Efficiency**: No polling when nothing is due
2. **Scalability**: O(1) per event instead of O(n) per tick
3. **Precision**: Alarms fire at exact times, not on polling intervals
4. **Simplicity**: Clearer code: schedule when event should happen, not check every tick

## DO Integration

In Durable Object mode, the `AlarmScheduler` would delegate to DO alarms:

```typescript
// In DO mode
class MyDurableObject {
  async scheduleAlarm(time: number, callback: () => void) {
    // Use DO alarm API
    await this.storage.put('alarm_time', time);
    await this.storage.setAlarm(time);
  }
  
  async alarm() {
    // Called by the DO runtime when the alarm fires
    await this.callback();
    
    // Reschedule if recurring
    if (this.isRecurring) {
      await this.scheduleAlarm(Date.now() + this.interval, this.callback);
    }
  }
}
```

For now, the `AlarmScheduler` uses `setTimeout` for local mode. The DO integration will be added in a future sub-issue.

## Testing

Run the tests:

```bash
node --test test/hub-alarms.test.ts
```

All tests should pass, verifying that:
- One-time alarms fire at the right time
- Recurring alarms fire multiple times
- Alarms can be cancelled
- Stall detection works correctly
- Budget checking works correctly

## Files

- `hub/alarms.ts`: Core alarm scheduling system
- `hub/alarms-example.ts`: Examples and migration guide
- `test/hub-alarms.test.ts`: Tests for the alarm system

## Future Work

1. Integrate `AlarmScheduler` into the main scheduler (`hub/scheduler.ts`)
2. Replace existing polling loops with alarm-based scheduling
3. Add DO alarm integration for durable object mode
4. Add metrics to track alarm firing and scheduling
5. Add alarm persistence for restart resilience

## References

- Issue #491: DO-3: alarms replace polling
- Epic #488: coordination on durable objects
- Sub-issue #489: DO-1: coordination atoms as durable objects
- Sub-issue #490: DO-2: streams
- Sub-issue #492: DO-4: durable turns
- Sub-issue #493: DO-5: McpAgent per room