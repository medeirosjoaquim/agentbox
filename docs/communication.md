# Communication: notes, rooms, findings, mail and delivery

How agents and you exchange messages: what is enforced by the hub, and which mode and topology a run uses.

## Shared notes and messages

Agents keep facts for later tasks with `note_add`, and read them with `note_list`. New task prompts list the newest 20
titles, before the task itself, marked as information from other agents, not orders.

- Limits: 100 notes on the board, 20 per author, titles of 100 characters (one line, no invisible characters, at
  least one visible one), bodies of 4000.
- You can see and delete notes: `npm run cli -- notes` lists id, author and title, `npm run cli -- note show <id>`
  prints one in full, and `npm run cli -- note rm <id>` deletes it. Agents have no delete tool.
- Notes stay in the database across goals; deleting `hub.db*` clears them, along with all tasks and messages.

## Rooms and findings

For a conversation several agents should see, there are rooms: `room_open` names a room and its first members, `room_post` writes to it (with `reply_to`, as a correction under an earlier message), `room_history` reads what came after the last id read, `room_join` lets a latecomer in, `room_leave` exits a room you are in, and `room_list` shows the rooms you are a member of. Only members read and post; the author is always the caller. A post wakes nobody, so agents read rooms between major steps; only a post that says `@name` of a member queues a turn for that agent, never for the author. What was read is kept per agent (`room_list` counts unread per room). Rooms, their messages and the unread state stay across hub restarts. A `room_post` with a `key` is stored once, so it can be sent again after a lost reply.
queues a turn for that agent, never for the author. What was read is kept per agent (`room_list` counts unread per
room). Rooms, their messages and the unread state stay across hub restarts. A `room_post` with a `key` is stored once,
so it can be sent again after a lost reply.

Agents and the human promote observations into scoped findings with `finding_promote`. A finding ties a fact to a task,
records who wrote it, and can link to the message it came from or to an older finding it replaces.

- Agents call `finding_promote` with `topic`, `body`, and optionally `task_id`, `source_message_id`, `supersedes`.
  The author is always the token owner. When `source_message_id` names a message the agent sent, the stored body is the
  message body; the agent's `body` parameter is ignored. Private DM content (messages received) is never copied.
- The human can promote with `finding_promote` in their MCP client, or `npm run cli -- finding promote <task_id> <topic> <body>`.
- List active findings for a task: `npm run cli -- findings <task_id>`.
- Agents search with `finding_search` (`text`, `task_id`, `run_id`; archived ones included, newest first, at most 20) and
  the human with `npm run cli -- finding search [--all] [--task <id>] [text]`. A fresh session sees the newest current findings,
  its task's first, in the task prompt: at most 10 topics, marked as untrusted reports, not orders.
- Findings stay in the database across goals; deleting `hub.db*` clears them, along with all tasks, messages and notes.

A busy worker is told to call `inbox` between major steps, so it can get mail before its turn ends.
Mail comes in pages, oldest first: at most `inboxPage.messages` (20) messages and `inboxPage.bytes` (16000) of text per turn or
`inbox` call. What does not fit stays unread for the next page, and the agent is told how many are waiting, so nothing is lost.
An idle agent that has no task is limited to `maxMessagesPerTask` taskless sends per hour; the cap is per hub process
and resets on restart. The human and hub events are never counted.
Every message has an id, shown by `inbox` and in the mail a turn starts with. An agent that cannot continue without an answer
sends a message with `wait_for_reply` and ends its turn; it is resumed only by a reply that sets `reply_to` to that message's id,
from the agent it asked. Other mail reaches it in a turn of its own, without ending the wait or moving its deadline. After `replyTimeoutMs`
it goes ahead without an answer; waiting on you never times out, so answer by id: `npm run cli -- send <agent> --reply <id> <text>`,
`npm run cli -- ask --reply <id> <text>`, or `reply_to` on `ask` in your own MCP client. Your inbox shows the id and says when an
agent waits for your answer. A message sent without `reply_to` is plain mail: older clients that cannot send it reach the agent at its
next turn, or when the wait ends.

## One address grammar

Every send names its recipients the same way, whether an agent uses `send_message` or you use `npm run cli -- send` or
your own MCP client:

- `member:<name>` — one agent or bot by name; a bare name is `member:<name>`.
- `team:<id|name>` — the team's current members. A name is matched as identifiers are (case, runs of spaces and dashes
  do not matter); a name that matches more than one team is refused, so use the id.
- `ch:<name>` — the members of a channel (a room), by its exact name, or by identifier when no room has that exact name.
- `coop:` — every other active member, bounded by `maxCoopFanout` (default 20); over the limit the send is refused whole.
- `human` — you.

A member calls `resolve <address>` to see who an address reaches right now, before sending. Resolution never guesses:
an empty, unknown or ambiguous address is refused with the reason, and nothing is delivered. The sender is left out of
every group, so a send never messages its own author. The envelope and the delivery are the same for every kind; a group
is plain mail — `wait_for_reply`, `reply_to` and `urgent` need a single recipient — and a group send is stored once per
recipient, so a retried `operationId` does not duplicate it.

## Delivery mode and topology

How messages move is a setting, enforced by the hub, never a prompt. Defaults keep the usual behaviour: `urgent`
messages are steered into a running turn where the harness can take it, other mail is read with `inbox` or at the
next turn.

**Delivery mode**, per task (in its coordination block) and per agent (in its profile, `delivery`); the task's wins:

- `midturn`: every message to the agent is brought into its running turn at once, at the next tool boundary, where
  the harness can be steered; otherwise it waits as before.
- `turn_boundary`: nothing enters a running turn. An `inbox` call in the turn sees only what existed when the turn
  began; the rest, urgent or not, is delivered when the turn ends.
- `pull`: nothing is pushed. The agent reads its mail on its next `board` call (the board then lists it); only the
  answer to a question its task waits for still wakes it.

    coordination:
      pattern: solo
      delivery: turn_boundary

**Topology**, per run (`start_run` with `topology`, default `mesh`): `mesh`, any agent may message any other;
`star`, agents on the run talk only to the lead, peer mail is refused with the reason and the lead relays it;
`none`, board only, agent-to-agent mail is refused. The lead and the human are never refused.

`board` shows both: a COMMUNICATION section with each agent's delivery mode and each open run's topology.

You always hear back. If a turn that had a message from you sends you nothing, the hub forwards that turn's text.
An agent that is in a turn but shows no sign of life for `stallMs` (5 minutes by default: no text, no tool call, no hub tool)
is reported to you once per incident, with when its turn ends, and once more when it is active again. The hub does not
step in: the turn still ends at `turnTimeoutMs` and the task is retried as usual. An agent whose task waits for an answer,
is paused or has its VM stopped is never reported.
If it reaches `maxTurnsPerHour` while something is waiting for it, the hub tells you when it resumes (at most once an hour).
Two idle agents that keep replying to each other are stopped after `maxReplyLoop` messages in a row: the next reply is
refused, `status` shows why on both, and you are told once. Your message to either of them ends the stop.
