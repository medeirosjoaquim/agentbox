# Reference: every command and every tool

Checked against `hub/cli.ts`, `hub/server.ts`, `hub/mcp.ts` and `hub/operator.ts` on `dev` (issue #444). Names and
flags are the ones in the code; where a page below says more, it is linked. Scripted tests cover each tool; nothing
here was run against a real model.

There are three surfaces, all backed by the same store:

- the CLI: `npm run cli -- <command>` (installed as `agentbox`); `npm run cli -- help` prints the same list,
- your own MCP client: `hub/mcp.ts`, acting as you,
- the agents inside their VMs: `hub/server.ts`, acting under each agent's token.

## The CLI

`agentbox` with no command prints the human's page: what waits on you, what is stuck or over quota, what is in
flight, each row with the command that acts on it.

RUN

| command | what |
|---|---|
| `live --goal <text> --agents <harness[:model[=n]],...> [--kit team\|chat\|review] [--budget-usd X] [--seconds Y] [--stop-when-idle] [--runs-root DIR] [--port N]` | one call, one run: a directory with a hub in it, the agents of the kit, the goal as the first task |
| `add <role> <title> <spec> [dep,dep] [--agent name]` | queue a task, for one agent only with `--agent` |
| `spawn <harness> <role> [--wait]` | create an agent from a harness; `--wait` until it is ready |
| `build` | build the VM image |
| `up [agent...]` | create missing VMs |
| `rm <agent...>` | delete VMs, and any work the hub has not collected |

TALK

| command | what |
|---|---|
| `chat` | talk to the orchestrator; replies arrive as you type |
| `ask <text>` | send the orchestrator one message; the reply goes to `inbox` |
| `ask --reply <id> <text>` | answer its message; only this resumes an agent waiting for you |
| `send <address> [--reply <id>] <text>` | message any address (a bare name is a member); `--reply` answers its message |

SEE STATE

| command | what |
|---|---|
| `status` | tasks with turns, time, cost, PR and why one is not running (`blocked_by`); spend per task and agent; last activity and heartbeat per agent |
| `board` | one read: unowned, claimed and stalled tasks, findings, notes, decisions |
| `agents` | the agents of the running hub: state, task, unread mail |
| `report [run\|latest\|all] [--out DIR] [--live [--for MS]]` | the run report; `--out` writes `report.md` and `report.html`; `--live` streams new events until Ctrl-C or `--for` ms |
| `timeline [run]` | what happened, in order |
| `inspect [--after-seq n] [--limit k] [--wait-idle]` | the append-only event log after a sequence number |
| `replay <run> --to-seq <n>` | the board as it was at a sequence number |
| `runs`, `run <id>` | every goal run with its step, blockers and next action; one run in full |
| `run decide <id> <answer>`, `run retry <id> [step]`, `run cancel <id>`, `run export <id> [file]` | answer a step, queue a failed step again, stop a run, export it redacted |
| `export-traces [run\|latest\|all] --out DIR` | the run as AutoSaddler traces |
| `profiles` | the profiles an agent can be given: id, name, mission |
| `pr <id> [--base <branch>] [--title <text>] [--allow-workflows] [--print]` | push a finished task and open a PR with your `gh` login; `--print` (or `github.open` off) pushes only and prints the gh command |

BUDGET: `budget` shows the run's turns, time and cost against its limits; `budget resume`; `budget limits
[--turns N] [--minutes N] [--cost X]`; `budget new`. See [runs](runs.md).

MAINTAIN

| command | what |
|---|---|
| `login [provider...]`, `login status` | sign in and store the key; which providers are recorded |
| `secret set <name>`, `secret rm <name>`, `secret ls` | the key store: set or replace, delete, which agents use which key |
| `pause <agent> [--now]`, `resume <agent>`, `drain <agent>`, `remove <agent>` | no new turns (`--now` cuts off a running turn); let it work again; finish its turn, then pause; delete a spawned agent and its VM |
| `cancel <id> <reason>` | stop an open task; what was committed is kept |
| `claim <agent> [--label x] [--lane n]` | claim a task for an agent, as its `task_claim` does |
| `retry <id>` | queue a failed task again |
| `monitor add <source> <repo> [--branch b] [--tag-pattern p] [--interval-ms n]`, `monitor list`, `monitor rm <id>` | event sources: `github-release`, `github-check`, `fake-ci` (see [event sources](event-sources.md)) |
| `rule add <event> task <role> <title> <spec>`, `rule add <event> wake\|unblock <agent>`, `rule list`, `rule rm <id>` | what `source.release`, `source.ci-red` and `source.ci-green` do |
| `heartbeat <agent> disable\|enable\|wake`, `heartbeat <agent> pause <minutes>` | scheduled heartbeat turns |
| `log`, `inbox` | recent messages; the ones addressed to you |
| `notes`, `note show <id>`, `note rm <id>` | the notes board; only the human deletes |
| `findings <task_id>`, `finding promote <task_id> <topic> <body>`, `finding search [--all] [--task <id>] [text]` | findings (see [communication](communication.md)) |
| `team charter <name> [text]`, `team members <name> [agent ...] [--lead <agent>]`, `team propose <name> <title> <spec> [--deadline <iso>]`, `team vote <id> yes\|no`, `team decisions [name\|all]` | a team's charter, members, proposals, votes and decisions |
| `veto [reason] [--team <name>]`, `veto list` | stop every team, or one; the vetoes recorded |
| `mcp` | how to connect your own MCP client |

`spawn`, `agents`, `pause`, `resume`, `drain`, `remove`, `cancel`, `claim` and `send` need the running hub
(`npm start`); the rest read the database.

## Your own MCP client (`hub/mcp.ts`)

Set up with `npm run cli -- mcp`. The tools are the CLI commands above under their tool names:

| tool | the command |
|---|---|
| `ask { message, reply_to? }`, `inbox { wait_seconds? }`, `status {}`, `get_task { id }` | talk, read, see |
| `add_task { title, spec, role, agent?, depends_on? }`, `retry_task { id }`, `open_pr { id }`, `cancel_task { id, reason }`, `claim { agent, label?, lane? }` | work |
| `spawn_agent { harness, role, wait? }`, `agents {}`, `pause_agent { name, now? }`, `resume_agent { name }`, `drain_agent { name }`, `send_message { to, body }`, `remove_agent { name }` | run the team yourself |
| `heartbeat { name, action, minutes? }` | the heartbeat commands |
| `finding_promote { topic, body, task_id?, source_message_id?, supersedes? }` | promote a finding as the human |
| `runs {}`, `get_run { id }`, `decide_run { id, answer }`, `retry_run { id, step? }`, `cancel_run { id }`, `export_run { id }` | goal runs |
| `board {}`, `activity { agent?, lane?, limit? }`, `inspect { after_seq?, limit?, wait_idle? }`, `replay { run, to_seq }` | the board, what happened, the log and the past |
| `page {}` | the human's page, as text; the same as the CLI with no command |

Resources the client can read: `hub://roster`, `hub://help-requests`, `hub://task/:id`, `hub://run/:id`,
`hub://notes`, `hub://findings`, and the page as `text/html`.

## The agents' tools (`hub/server.ts`)

Who sees what: every agent in a VM has the first two groups; the orchestrator has the lead tools too; an agent
with `kit: "chat"` has only the chat kit, marked below. `verify` exists only when the config has a `verify` budget.

Every agent

| tool | arguments | what |
|---|---|---|
| `list_agents` | | the agents and bots it can message |
| `list_profiles` | | the profiles with their names and missions (chat) |
| `get_task` | `id?` | one task with its result; its own without `id` |
| `inbox` | | its unread messages, one page; a last line from "hub" says how many remain (chat) |
| `send_message` | `to, body, wait_for_reply?, reply_to?, urgent?, operationId?` | mail to any address (`member:<name>`, `team:<id\|name>`, `ch:<name>`, `coop:`, `human`; a bare name is a member); `wait_for_reply` ends its turn until a reply names `reply_to` (chat) |
| `resolve` | `address` | the members an address reaches right now; an empty, unknown or ambiguous one is refused, never guessed |
| `message_status` | `id` | whether a message is queued or has reached its reader (chat) |
| `finish_task` | `status: done\|failed, summary, commit?` | end its task; `commit` is the hash of its work. A done with uncommitted changes, or a failed with nobody told why, is refused once |
| `task_claim` | `label?, lane?` | the oldest open task of its role with all dependencies done and no claim |
| `clock` | `action: set\|every\|list\|cancel, in?, at?, cron?, reason?, id?` | an alarm that wakes it: once in `10m` or at `HH:MM`, or a five-field cron |
| `note_add`, `note_list` | `title, body`; `id?` | the notes board (chat) |
| `room_open`, `room_post`, `room_history`, `room_join`, `room_leave`, `room_list` | `name, members`; `room, body, reply_to?, key?`; `room, since?`; `name`; `name`; | rooms: a conversation several agents read (chat) |
| `announce` | `can, free?, note?` | what it can do and whether it is free: the roster |
| `roster`, `help_list` | | the roster; open help requests and offers |
| `offer` | `task, note?` | offer to take an open task or a help request |
| `request_help` | `task, what` | ask for help on its task; matching agents are woken |
| `finding_promote`, `finding_search` | `body, task_id?, source_message_id?, supersedes?`; `text?, task_id?, run_id?` | findings (chat) |
| `board` | | unowned, claimed and stalled tasks; findings, notes, decisions, the roster, offers and help |
| `events_subscribe` | `classes` | be woken at once for these event classes |
| `verify` | `command` | run tests or a linter in its work directory under the verify budget |

Lead tools (the orchestrator only)

| tool | arguments | what |
|---|---|---|
| `status` | | the agents and what they are doing, tasks, harnesses, profiles, help counts, and how many agents it may still spawn |
| `create_task` | `title, spec, role, agent?, depends_on?, label?, lane?, needs?, operationId?` | queue a task; `needs` says what the worker will need from others |
| `cancel_task` | `id, reason` | stop an open task |
| `retry_task` | `id` | queue a failed task again from a clean branch |
| `spawn_agent` | `harness, role, profile?, operationId?` | create an agent; a profile gives it a mission and nothing else |
| `remove_agent` | `name` | delete a spawned agent and its VM |
| `open_pr` | `id` | push a finished task and open a PR |
| `agent_output` | `name` | the latest text an agent wrote |
| `start_run`, `revise_run` | `goal, steps, topology?`; `id, steps` | plan a goal as ordered steps; replace the steps not started. Steps are work, review, decision or timer; `topology` is `mesh`, `star` or `none` |
| `get_run`, `retry_run`, `cancel_run` | `id`; `id, step?`; `id` | see a run, queue a failed step again, stop it |
| `team_call` | `name, aim, roles` | post an aim and the roles it needs |
| `join_team` | `call_id, role` | join an open call with an announced capability |
| `team_roster`, `team_dissolve` | `team_id` | list a team; close it when the aim is met |

The swarm tools are described in [coordination](coordination.md), notes, rooms and findings in
[communication](communication.md), runs in [runs](runs.md), the event classes in [event sources](event-sources.md).
