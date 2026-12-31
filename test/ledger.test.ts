import { test } from 'node:test';
import assert from 'node:assert';
import { buildLedger, buildTeamLedger, formatLedger } from '../hub/ledger.ts';
import { Store } from '../hub/store.ts';

test('ledger: counts tasks claimed from claim events', () => {
  const store = new Store(':memory:');
  // Create tasks first to satisfy foreign key constraints
  const task1 = store.createTask({ title: 'task 1', spec: 'spec', role: 'coder', createdBy: 'alice' });
  const task2 = store.createTask({ title: 'task 2', spec: 'spec', role: 'coder', createdBy: 'alice' });
  const task3 = store.createTask({ title: 'task 3', spec: 'spec', role: 'reviewer', createdBy: 'bob' });
  store.event('claim', 'alice', 'task 1 (coder) claimed', task1);
  store.event('claim', 'alice', 'task 2 (coder) claimed', task2);
  store.event('claim', 'bob', 'task 3 (reviewer) claimed', task3);
  
  const ledger = buildLedger(store);
  
  assert.equal(ledger.get('alice')?.tasksClaimed, 2);
  assert.equal(ledger.get('bob')?.tasksClaimed, 1);
  
  store.close();
});

test('ledger: counts tasks completed from result events', () => {
  const store = new Store(':memory:');
  // Create tasks first to satisfy foreign key constraints
  const task1 = store.createTask({ title: 'task 1', spec: 'spec', role: 'coder', createdBy: 'alice' });
  const task2 = store.createTask({ title: 'task 2', spec: 'spec', role: 'coder', createdBy: 'alice' });
  const task3 = store.createTask({ title: 'task 3', spec: 'spec', role: 'reviewer', createdBy: 'bob' });
  store.event('result', 'alice', 'task 1 done', task1);
  store.event('result', 'alice', 'task 2 done', task2);
  store.event('result', 'bob', 'task 3 done', task3);
  
  const ledger = buildLedger(store);
  
  assert.equal(ledger.get('alice')?.tasksCompleted, 2);
  assert.equal(ledger.get('bob')?.tasksCompleted, 1);
  
  store.close();
});

test('ledger: counts reviews given', () => {
  const store = new Store(':memory:');
  // Create tasks first to satisfy foreign key constraints
  const task1 = store.createTask({ title: 'task 1', spec: 'spec', role: 'coder', createdBy: 'alice' });
  const task2 = store.createTask({ title: 'task 2', spec: 'spec', role: 'coder', createdBy: 'bob' });
  const task3 = store.createTask({ title: 'task 3', spec: 'spec', role: 'coder', createdBy: 'alice' });
  store.event('review', 'alice', 'task 1 APPROVE', task1);
  store.event('review', 'bob', 'task 2 APPROVE', task2);
  store.event('review', 'alice', 'task 3 APPROVE', task3);
  
  const ledger = buildLedger(store);
  
  assert.equal(ledger.get('alice')?.reviewsGiven, 2);
  assert.equal(ledger.get('bob')?.reviewsGiven, 1);
  
  store.close();
});

test('ledger: counts handoffs taken', () => {
  const store = new Store(':memory:');
  store.event('handoff', 'alice', 'handoff from bob', null);
  store.event('handoff', 'alice', 'handoff from bob', null);
  store.event('handoff', 'charlie', 'handoff from alice', null);
  
  const ledger = buildLedger(store);
  
  assert.equal(ledger.get('alice')?.handoffsTaken, 2);
  assert.equal(ledger.get('charlie')?.handoffsTaken, 1);
  
  store.close();
});

test('ledger: ignores hub events without agent', () => {
  const store = new Store(':memory:');
  // Create task first to satisfy foreign key constraints
  const task1 = store.createTask({ title: 'task 1', spec: 'spec', role: 'coder', createdBy: 'alice' });
  store.event('claim', null, 'task 1 claimed', task1);
  store.event('result', null, 'task 1 done', task1);
  
  const ledger = buildLedger(store);
  
  // No agent events, so no credits
  assert.equal(ledger.size, 0);
  
  store.close();
});

test('ledger: bounded read processes events in batches', () => {
  const store = new Store(':memory:');
  
  // Create tasks first to satisfy foreign key constraints
  const tasks = [];
  for (let i = 0; i < 600; i++) {
    const taskId = store.createTask({ title: `task ${i}`, spec: 'spec', role: 'coder', createdBy: 'alice' });
    tasks.push(taskId);
  }
  
  // Add 600 claim events (should trigger batching)
  for (let i = 0; i < 600; i++) {
    store.event('claim', 'alice', `task ${i} claimed`, tasks[i]);
  }
  
  const ledger = buildLedger(store);
  
  assert.equal(ledger.get('alice')?.tasksClaimed, 600);
  
  store.close();
});

test('formatLedger: produces table with headers', () => {
  const store = new Store(':memory:');
  // Create task first to satisfy foreign key constraints
  const task1 = store.createTask({ title: 'task 1', spec: 'spec', role: 'coder', createdBy: 'alice' });
  store.event('claim', 'alice', 'task 1 claimed', task1);
  store.event('result', 'alice', 'task 1 done', task1);
  
  const ledger = buildLedger(store);
  const output = formatLedger(ledger);
  
  assert.ok(output.includes('Member'));
  assert.ok(output.includes('alice'));
  assert.ok(output.includes('Tasks'));
  assert.ok(output.includes('Done'));
  
  store.close();
});