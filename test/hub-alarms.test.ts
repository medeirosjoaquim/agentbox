import { test } from 'node:test';
import assert from 'node:assert';
import { AlarmScheduler, StallDetector, BudgetChecker } from '../hub/alarms.ts';

test('AlarmScheduler: scheduleOne fires once at the right time', async () => {
  const scheduler = new AlarmScheduler();
  let fired = false;
  let firedAt = 0;
  
  const now = Date.now();
  const delay = 100;
  
  scheduler.scheduleOne(now + delay, () => {
    fired = true;
    firedAt = Date.now();
  });
  
  // Should not have fired yet
  assert.strictEqual(fired, false);
  
  // Wait for the alarm to fire
  await new Promise(r => setTimeout(r, delay + 50));
  
  assert.strictEqual(fired, true);
  assert.ok(firedAt >= now + delay, 'Alarm fired at or after scheduled time');
  
  scheduler.cancelAll();
});

test('AlarmScheduler: scheduleRecurring fires multiple times', async () => {
  const scheduler = new AlarmScheduler();
  let count = 0;
  
  const now = Date.now();
  const interval = 50;
  
  scheduler.scheduleRecurring(now + interval, interval, () => {
    count++;
  });
  
  // Wait for 3 intervals
  await new Promise(r => setTimeout(r, interval * 3 + 20));
  
  assert.ok(count >= 3, `Expected at least 3 firings, got ${count}`);
  
  scheduler.cancelAll();
});

test('AlarmScheduler: cancel stops an alarm', async () => {
  const scheduler = new AlarmScheduler();
  let fired = false;
  
  const now = Date.now();
  const delay = 100;
  
  const alarmId = scheduler.scheduleOne(now + delay, () => {
    fired = true;
  });
  
  scheduler.cancel(alarmId);
  
  await new Promise(r => setTimeout(r, delay + 50));
  
  assert.strictEqual(fired, false, 'Cancelled alarm should not fire');
  
  scheduler.cancelAll();
});

test('AlarmScheduler: earliestDue returns the earliest alarm time', () => {
  const scheduler = new AlarmScheduler();
  const now = Date.now();
  
  scheduler.scheduleOne(now + 300, () => {});
  scheduler.scheduleOne(now + 100, () => {});
  scheduler.scheduleOne(now + 200, () => {});
  
  const earliest = scheduler.earliestDue();
  assert.ok(earliest !== null);
  assert.ok(Math.abs(earliest - (now + 100)) < 10, 'Earliest due should be the smallest time');
  
  scheduler.cancelAll();
});

test('StallDetector: arms and disarms stall alarms', async () => {
  const scheduler = new AlarmScheduler();
  const detector = new StallDetector(scheduler);
  
  let stallFired = false;
  const taskId = 123;
  const claimedAt = Date.now();
  const stallMs = 100;
  
  detector.arm(taskId, claimedAt, stallMs, () => {
    stallFired = true;
  });
  
  // Disarm before it fires
  await new Promise(r => setTimeout(r, 50));
  detector.disarm(taskId);
  
  // Wait past the stall time
  await new Promise(r => setTimeout(r, stallMs + 50));
  
  assert.strictEqual(stallFired, false, 'Disarmed alarm should not fire');
  
  detector.cancelAll();
  scheduler.cancelAll();
});

test('StallDetector: stall alarm fires when not disarmed', async () => {
  const scheduler = new AlarmScheduler();
  const detector = new StallDetector(scheduler);
  
  let stallFired = false;
  const taskId = 456;
  const claimedAt = Date.now();
  const stallMs = 100;
  
  detector.arm(taskId, claimedAt, stallMs, () => {
    stallFired = true;
  });
  
  // Wait for the stall alarm to fire
  await new Promise(r => setTimeout(r, stallMs + 50));
  
  assert.strictEqual(stallFired, true, 'Stall alarm should fire');
  
  detector.cancelAll();
  scheduler.cancelAll();
});

test('BudgetChecker: schedules and cancels budget checks', async () => {
  const scheduler = new AlarmScheduler();
  const checker = new BudgetChecker(scheduler);
  
  let checkFired = false;
  const now = Date.now();
  const checkTime = now + 100;
  
  checker.check('team-1', checkTime, () => {
    checkFired = true;
  });
  
  // Cancel before it fires
  await new Promise(r => setTimeout(r, 50));
  checker.cancel('team-1');
  
  // Wait past the check time
  await new Promise(r => setTimeout(r, 100));
  
  assert.strictEqual(checkFired, false, 'Cancelled budget check should not fire');
  
  checker.cancelAll();
  scheduler.cancelAll();
});

test('BudgetChecker: budget check fires when not cancelled', async () => {
  const scheduler = new AlarmScheduler();
  const checker = new BudgetChecker(scheduler);
  
  let checkFired = false;
  const now = Date.now();
  const checkTime = now + 100;
  
  checker.check('team-2', checkTime, () => {
    checkFired = true;
  });
  
  // Wait for the check to fire
  await new Promise(r => setTimeout(r, 150));
  
  assert.strictEqual(checkFired, true, 'Budget check should fire');
  
  checker.cancelAll();
  scheduler.cancelAll();
});