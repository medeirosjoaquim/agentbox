# Lazy start and idempotent RESET

This document describes two related lifecycle operations for agentbox members:
lazy start (BUSREQ) and idempotent RESET.

## Lazy start (BUSREQ)

Lazy start allows a member to be created and started on demand, rather than
being pre-configured in the team.

### Behavior

- When a message is sent to a member that does not exist yet, lazy start can
  create and start that member automatically.
- The message is not lost: it is queued and delivered once the member reports
  ready.
- Lazy start is opt-in per team configuration. When lazy start is off, sending
  a message to a non-existent member is refused with a reason.

### Example

```typescript
// With lazy start enabled:
await sendMessage('team-a', 'new-member', 'Hello, welcome!');
// 'new-member' is created, started, and receives the message once ready.

// With lazy start disabled:
await sendMessage('team-a', 'unknown-member', 'Hello');
// Error: member 'unknown-member' does not exist and lazy start is off.
```

## Idempotent RESET

RESET clears a member's state and returns them to a clean starting point.

### Behavior

- `reset <member>` clears that member's queue, claims, current turn state, and
  subscription state.
- The member's held tasks are re-queued back to the market.
- A reset never touches another member or the ledger.
- RESET is safe to repeat: a second reset is a no-op.

### Example

```typescript
await reset('member-1');
// Clears member-1's state and re-queues their tasks.

await reset('member-1');
// No-op: member-1 is already in a clean state.
```

## Integration

These operations are part of the FLOW-4 initiative (#583) and integrate with
the hub's lifecycle management (spawn/pause) and the pi-durable runtime (#513).

For more details on the broader FLOW-4 initiative, see issue #583.