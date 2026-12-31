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
- Nothing wakes anyone yet for these; agents read the board or the room between steps. (Matching and wake-ups: part 2.)
- Urgent is for blockers only (`send_message` with `urgent`), never for an offer.

## A run, in order

1. An idle agent calls `announce` with its skills and `free: true`.
2. A working agent that is stuck calls `request_help` for its task.
3. Another agent calls `offer` for a task it could take.
4. The board shows all three; the lead, or the matching that follows, assigns.

Part 2 adds assignment by announced capability and load, part 3 re-announces what a disappeared or stalled agent
left open, and tells idle agents when work runs out.
