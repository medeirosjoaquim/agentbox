# The mainframe: setup checklist

The eight-role mainframe (supervisor, storage, net, io, watchdog, batch-1..3) as a team in one hub. Each item is one
step you can check off; the command or file is named. The demo at the end proves the whole on one machine.

## 1. Boot

- [ ] `agentbox mainframe up [--repo <path>] [--tracker <label,...>]` makes the team `mainframe` with the supervisor as
      lead, the channels `ch:ops-alerts`, `ch:batch-compute`, `ch:architects`, and the eight roles as members. Each member
      gets a workspace under `workspace.root` when it has none, and its prompt as a profile.
- [ ] The command writes the members into the hub config (`agents`, `profiles`, `workspace`, and `repo`/`tracker` when
      given). Restart the hub to run them; `agentbox board` then lists the team with its members by role.
- [ ] Running it again adds only what is missing.

## 2. What each role may do

Tools are an allow list per role (`tools.allow` in the config), with `tools.lead` for the roles that dispatch or read
the board's own tools, and `tools.no_human` for every role but io:

| role | tools | writes to the human |
|---|---|---|
| supervisor | dispatch (`create_task`, `task_claim`, team tools, tracker), never `finish_task`, `verify` or `open_pr` | no |
| storage, net | their own tasks end to end, no `verify` | no |
| io | messages and rooms | yes, the only one |
| watchdog | read-only (`status`, `board`, history) plus its posts and reports | no |
| batch-1..3 | claim, work, `verify` | no |

A role that tries to write to the human is refused with a pointer to `ch:ops-alerts` or the supervisor.

## 3. Channels

- [ ] Channels are coordination rooms (`room_open`, `room_post`, `room_history`, `room_join`, `room_leave`). A name may
      carry the `ch:` prefix. A post wakes nobody: members read channels between steps and before `finish_task`.
- [ ] Fan-out policies (`all`, `one-of`, `quorum: k`) come with #581 on rooms that declare one.

## 4. The human mirror (optional)

- [ ] The io role mirrors what the human should see: it is the only role that writes to `human`. For a mirror into Slack
      or an Orca group chat, relay the human's inbox (`agentbox inbox`, or the MCP inbox of `agentbox mcp`) with the
      connector of your choice; the hub itself has no connector.

## 5. pi-durable pin

- [ ] Members are durable workers when `durable: true` and a `command` that speaks the durable protocol
      (`bin/pi-durable-worker.ts`, #513). Pin the runtime in your install (`@earendil-works/pi-durable`, the version
      `package.json` names) and check it with `agentbox doctor`.
- [ ] The demo runs with scripted ACP members instead, so it needs no runtime.

## 6. SQLite durability

- [ ] The hub's database is SQLite in WAL mode (`PRAGMA journal_mode = WAL`, `busy_timeout = 5000` in `hub/schema.sql`):
      every write is durable at the next checkpoint and survives a hub crash. Back up `hub.db` with the hub stopped, or
      with `sqlite3 hub.db ".backup"`.
- [ ] The event log is append-only; `agentbox replay` rebuilds a run from it and `inspect --after-seq` tails it.

## 7. The Orca assumption

- [ ] Orca bots launch pi, opencode or kimi, not pi-durable, and Orca has no orchestration toggle: the mainframe runs
      on agentbox's own worker runtime, not through an Orca setting. Orca group chats and connectors are a mirror only.

## 8. The demo

- [ ] `npm run demo:mainframe` (or `node scripts/mainframe-demo.ts`) boots the mainframe with the scripted team of
      `scripts/mainframe-roles.ts`, gives the supervisor a request, prints every event, and writes
      `docs/reports/mainframe-demo.md`: what worked, the timings, the tokens and the gaps. No VM, key or network.
- [ ] `node --test test/mainframe-demo.test.ts` runs it as a test.
