# Coordination protocol

How agents organize by message in agentbox (#354), on top of mail, rooms, the claim verb (#277), the coordination
patterns (#279), wake-up events (#314) and liveness (#281). State lives in the hub and is shown by `board`; the
**coordination room** is the conversation about it. A real agent needs only the tools below.

## The tools

| Tool | What it says | What the hub keeps |
|---|---|---|
| `announce { can, free, note }` | "I can do X, Y and I am free" (or busy). `can` are short words. | The **roster**: one entry per agent, replaced on each call. Posted to the room **once per fact**: repeating the same announcement adds nothing. |
| `roster {}` | — | What everyone announced, and who is free. |
| `offer { task, note }` | "I will take that open task." | One offer per agent and task; replaced, not multiplied; dropped when the task ends. |
| `request_help { task, what }` | "Task T needs Y", in one line. | An open help request, until someone takes it. |
| `help_list {}` | — | Open help requests and offers. |

`board` shows a ROSTER section and an OFFERS AND HELP section, so a pull agent sees the same state without a wake-up.

## The rules of politeness

- One post per fact. The room never carries a repeat of an announcement, an offer or a request.
- Help requests wake at most 3 matching agents (part 2); an offer wakes at most the one offerer who wins.
- Urgent is for blockers only (`send_message` with `urgent`), never for an offer.

## A run, in order

1. An idle agent calls `announce` with its skills and `free: true`.
2. A working agent that is stuck calls `request_help` for its task.
3. Another agent calls `offer` for a task it could take.
4. The board shows all three; the lead, or the matching that follows, assigns.

## Matching and wake-ups (part 2)

- `request_help` wakes the agents whose announced skill is named in `what`, the free ones first, then the least
  loaded: never the requester, never more than `SWARM_LIMITS.woken` (3). The tool reply lists them as `suggested`.
- An `offer` on a task with an open help request takes it: the best offer by skill, then free, then load; never
  the requester's. The offerer is told in the offer's reply that it takes the request; the requester is told by
  mail; the coordination room records it once.
- An `offer` on an unowned task is **held** until an offer names a skill the task's title or spec asks for. That
  offer wins whatever came first: the task is pinned to the offerer and it is woken by `task.assigned` to claim it.
  Offers without a matching skill stay on the board for the fallback claim.
- The wake-ups are events (#314): an agent is woken only if it subscribed to `help.requested`, `task.assigned` and
  `help.accepted` with `events_subscribe`, and never while busy, paused or gone. A busy agent's wake-up is not
  replayed: the board holds the same state.

Part 3 re-announces what a disappeared or stalled agent left open, and tells idle agents when work runs out.
