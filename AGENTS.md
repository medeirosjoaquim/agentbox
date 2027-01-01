# agentbox hub

Host process that runs coding agents (Claude Code, Codex, Kimi, Pi) in separate microVMs.
An orchestrator agent leads them through hub tools. The hub queues tasks, relays messages, moves commits and enforces limits. Setup and usage: `README.md`.

## Commands

    npm install
    npm run typecheck
    npm test                  # no VM, API key or network needed
    npm run cli --            # the human's page: waiting on you, stuck, in flight, with the action of each row
    npm run cli -- help       # usage; `status` is one of the commands

Run `npm run typecheck` and `npm test` before every commit. CI (`.github/workflows/ci.yml`) runs both on every
pull request and on every push to `main`.

## Layout

| File | Responsibility |
|---|---|
| `hub/main.ts` | Wires everything together |
| `hub/config.ts` | Zod schema for `hub.config.json` |
| `hub/schema.sql`, `hub/store.ts` | SQLite; the only place that contains SQL |
| `hub/scheduler.ts` | Plain code that decides who runs next; prompts, retries, limits, idle stop |
| `hub/watchdog.ts` | The watchdog (#576): spend, latency percentiles, stalls and retry storms from the hub's records; one alert per incident on ch:ops-alerts; pauses a member with the reason; read-only otherwise |
| `hub/tracker.ts` | The issue-tracker contract (#554): adapters (GitHub through the host's `gh`, a JSON file) normalize issues, the hub puts dispatchable ones on the board, and writes to the tracker for a worker with the host's credential; no tracker token reaches a VM |
| `hub/blockers.ts` | Says once why a ready task cannot start (failed prerequisite, no agent with the role) and once when it can again |
| `hub/recovery.ts` | Restart recovery: every open task resumed, re-offered or queued at start, with its reason and one summary (docs/failures.md) |
| `hub/health.ts` | Bus health (#584): per member and channel the unread depth, oldest unread age, open claims and delivery latency, from the records; the `health` command, the board's BUS line and one `bus.alert`/`bus.clear` per queue |
| `hub/stream.ts`, `hub/stream-http.ts` | The live event stream (#585): every event of the log, in order, by sequence; SSE and WebSocket on `/events`, resumed from a sequence, read-only |
| `hub/watch.ts` | `watch`: the stream printed, with filters and from a sequence |
| `hub/board.ts` | One board read: every open task once as UNOWNED, CLAIMED or STALLED (with the reason), then findings, notes and decisions; CLI, agent tool and human MCP show the same text |
| `hub/runs.ts` | Goal runs: a validated plan of steps, each one task; moved on from the database on every tick, so restarts resume |
| `hub/fleet.ts` | Spawns and removes agents while the hub runs |
| `hub/events.ts` | Push wake-ups: the event classes an agent can subscribe to, and the one-line prompt it is woken with |
| `hub/notify.ts` | Sends hub events to the orchestrator, or to the human if there is none; mirrors a channel post to its human mirror (docs/mirror.md) |
| `hub/acp.ts` | ACP client: hub to agent, JSON-RPC over stdio |
| `hub/server.ts` | MCP server: agent to hub, the tools agents call |
| `hub/durable.ts` | The same interface for a durable worker (prototype): it commits each step to storage it keeps |
| `hub/mcp.ts` | MCP server for the human's own client, over stdio. Never print to stdout here |
| `hub/agents.ts` | Per-agent commands and VM lifecycle through `msb` |
| `hub/secrets.ts` | References to keys in microsandbox's host secret store |
| `hub/login.ts` | One sign-in strategy per provider |
| `hub/tokens.ts` | In-memory hub tokens, one per agent |
| `hub/cron.ts` | Five-field cron lines and the time formats of the `clock` tool |
| `hub/repo.ts` | Bare git mirror that relays commits |
| `hub/github.ts` | Opens PRs with the user's own `gh` login |
| `hub/image.ts` | Builds the VM image and loads it into microsandbox |
| `hub/operator.ts` | The human's commands to the running hub (spawn, inspect, steer, pause, retire) and their key check |
| `hub/cli.ts` | Human CLI; reads the database directly, sends commands to the hub through `operator.ts` |
| `scripts/gate-isolation.ts` | Isolation gate for #75: two real VMs, a controlled endpoint and a synthetic credential; `npm run gate:isolation` |
| `scripts/gate-worker.mjs` | Scripted ACP agent the gate injects into the VMs; runs the checks and reports through `finish_task` |
| `scripts/compare-runs.ts` | Issue #46: runs one goal solo and as a mixed team, recording quality, wall time and turns; `npm run compare:runs` |
| `hub/export.ts` | Redacted export of one run for sharing: structure, times and counts; never a body, spec or answer |
| `hub/report.ts` | The run report from the event log: agents, task timeline, who talked to whom, claims, stalls, cost and the rubric, as markdown and HTML; `npm run cli -- report` |
| `docs/lazy-start.md` | Lazy start (BUSREQ) and idempotent RESET of a member's state; docs only, no code |
| `template/Dockerfile` | Base VM image with pinned agent CLIs |
| `test/fake-agent.ts` | Scripted ACP agent; keywords in a task's spec select its behaviour |
| `test/fake-durable.ts` | Scripted durable worker for the protocol in `hub/durable.ts`, with a JSONL journal as its storage |

## Code rules

- Node runs the TypeScript directly by stripping types. Use only erasable syntax: no enums, namespaces or
  constructor parameter properties. Import local files with the `.ts` extension.
- ESM only. Prefer Node built-ins; ask before adding a dependency.
- Pass external commands as argument arrays. Never build a shell string from config, task or agent input.
- There are no database migrations, except the columns `ADDED` in `hub/store.ts` adds to an existing `messages` table.
  After any other change to `schema.sql`, delete your local `hub.db*`.

## Rules that keep it safe

- An agent's identity comes from its bearer token, never from tool input.
- `hub/mcp.ts` acts with the human's authority. Never expose it to agents in VMs or over the network.
- The same goes for `POST /operator`: its key is in `<db>.operator`, readable by your user only. No agent gets it.
- Everything from an agent is untrusted: messages, summaries, commit hashes, git objects.
- Secret values never go into VM arguments, files, logs or the database. The hub handles
  store references only; `msb` reads the values itself.
- VM egress stays deny-by-default. The hub listens on `127.0.0.1` only.
- Never write to the user's repo (`repo.path`); only fetch from it.
- Push only to `agentbox/*` branches, never with force, and never `.github/` changes without `--allow-workflows`.
- `runner: "local"` has no isolation. Use it in tests, never as a default.
- The orchestrator is an untrusted agent too. Enforce limits in code, never only in its prompt. It must not be able
  to choose keys, hosts, VM size or runner.
- Approve agent permission requests once, never "always", as the runner's posture says (SPEC 10.5): `full` approves any call once, `auto-approve-edit` (the default) only a change to the workspace, `manual` refuses everything and tells the human. The agent always goes on, so nothing stalls.

## Behaviour to preserve

- A claim (`claimed_by`, `claimed_at`) is one statement: two agents claiming at once get different tasks. It ends
  with the task or with the agent; a claimed task with no turn for `stallMs` shows as stalled.

- A burst of messages to one agent is a single delivery, every body kept in order and within `maxMessagesPerTask`; the rest wait for
  the next turn. Peer messages and operator commands (human, hub) are separate sections of the prompt. Verified with the fake agent only:
  no real harness has been shown to handle a long coalesced prompt or `session/steer` with it (see `canSteer` for which claim to).

- `cfg.agents` changes at runtime. Look agents up when needed; do not cache the list.
- Spawned agent names are never reused.
- An agent runs one turn at a time and owns at most one unfinished task.
- If a turn fails, its messages go back to unread and its task is retried up to `maxAttempts`.
- A new task gets a new session and branch. Later turns on that task reuse both.
- Every finished task has a `task/<id>` branch in the mirror, even when it made no commit.
- The hub never runs an agent's git in its own checkout, its working directory, the source repository or the mirror: a
  `runner: "local"` agent with such a `cwd` is refused at `npm start` and before any repository work. Tests give every agent a
  scratch `cwd` (`scratch()` in `test/hub-helpers.ts`), never `process.cwd()`.
- Each agent's next heartbeat is due at a time kept in `heartbeats`. One fires once however many intervals were
  missed, after a restart or a jump of the clock forward; a clock that jumps back brings a distant one nearer.
  Only the orchestrator's heartbeat is a turn (#67).
- A task's completion is told to the orchestrator once: the message is committed with the finish (`events`), and sent at
  once or by the next start.
- An agent's heartbeat can be disabled, paused until a time, or woken by hand (CLI and the human MCP, state in
  `heartbeat_control`). A paused or disabled agent never gets a scheduled turn; a wake runs one turn now without
  moving the schedule (#67).
- A room with a fan-out policy is a channel (#581): `all` (every member reads it), `one-of` (one live claim at a
  time; an expired claim puts the post back), `quorum:<k>`. A claim is one atomic statement; a late joiner reads past posts
  as history, never as unread.
- A `done` with uncommitted changes in the working tree is refused once. The next `done` goes through and tells the human and the orchestrator.

## Common changes

- **New agent kind:** add it to `KINDS` in `hub/agents.ts` and to the enum in `hub/config.ts`, then pin its CLI
  in `template/Dockerfile`. Check over ACP that it reports `mcpCapabilities.http`; if not, it needs a `setup`
  command like Pi's. Set `steer: true` only once you have checked over ACP that it answers `session/steer` during an open turn.
- **New hub tool:** register it in `toolsFor` in `hub/server.ts` (`leadTools` if only the orchestrator may use it) and cover it in the area file it belongs to (`test/hub-*.test.ts`, all on the harness of `test/hub-helpers.ts`: the clock seam, `until` for state, never a real sleep or an assertion on elapsed ms).
- **New `msb` flag:** confirm it with `msb <command> --help`. The CLI is beta and its flags change.

## Durable workers (prototype, #69)

`durable: true` on an agent or harness makes the scheduler talk to its `command` with `hub/durable.ts` instead of ACP.
The command is required, because no built-in kind ships a durable worker yet. Same interface as `AcpAgent`
(`AgentChannel` in `hub/acp.ts`), same `HUB_URL` and `HUB_TOKEN`, so the worker's hub calls are under the same network and
secret policy as an ACP agent's, and both take part in one hub.

**Protocol** (newline JSON-RPC on stdio): `open` -> `{ pending }`, `conversation/new`, `conversation/open`,
`submit { conversationId, requestId, prompt }` -> `{ submissionId, reused }`, `wait { submissionId }` -> `{ status, reason }`,
`abort {}` -> `{ aborted }`, and notifications `entry { kind: text | tool }`. `open` runs nothing.

**Who owns what.** The worker commits each step before it reports it and never continues a run on its own; the hub
owns retries. Each turn is one request with a UUID, recorded in `requests` before it is sent with its prompt. After a
crash of the worker, the hub or the VM, the next turn sends that request again: the worker answers it from its
committed state (`reused: true`) and only the step that was not committed runs again. A run nothing waits for is
`abort`ed: on `cancel_task`, on giving up, and at `open` when the hub holds no request for it. Hub IDs map like this:
hub turn = request (`requests.id`), task = `requests.task_id`, session = conversation (`agents.session_id`), hub run =
one `open` of the worker. External effects need operation IDs of their own (#58): a step that died after its effect
is redone, once per attempt.

**Evaluation of [@earendil-works/pi-durable](https://github.com/earendil-works/pi/blob/main/packages/durable/README.md)**
(read at 1.12.0, the version of `pi-coding-agent` the image pins; the API is marked experimental and changes between
releases; it needs Node >= 22.19): a Harness over Node SQLite or JSONL storage gives this shape: `submit` with a `requestId` admits an
input once, `wait` settles it, `resume()` continues what a crash cut off, a model request died in counts as a failed
attempt up to `restartLimit` (default 5), and `abort` ends a run. It would replace `pi-acp` for a Pi worker, with
the hub reached through Pi's own `mcp.json` as now; `resume()` is not called, as the hub says what goes on. **Not added:** it is a new
dependency and needs approval first. The protocol above is what an adapter would speak.

**Storage lifetime.** The worker's storage is on the VM's root disk: it outlives `msb stop` and a hub restart, and is
gone with `msb rm`. The hub's `session_id` and request then point at nothing: the worker opens a new conversation and
runs the request once, as a new agent would. `runner: "local"` keeps it in the worker's own folder.

**Works with the fake runner** (`test/fake-durable.ts`, `runner: "local"` and through the stand-in `msb`): a scripted
text, tool, text run cut off in its tool step and continued from the committed step, where the ACP path redoes the
turn; the hub dying on a wait and the next hub answering the same request once; abort on cancel; unavailable storage
failing the turn and the task, not the hub; a restart limit beside the hub's own attempt count; a stop between turns
keeping the storage; `msb rm` losing it; an ACP worker beside it.

**Still needs a real VM and the real package:** that `@earendil-works/pi-durable` runs in the image and resumes from
its SQLite file after a real `msb stop` and start; its model requests and tool calls under the VM's egress rules and
key handling; tokens passed on stdin through `msb exec`; how Pi's own `mcp.json` and the harness's tools agree; memory
and disk use over long runs; and a crash loop of the real process against `restartLimit` and `maxAttempts`. #68's goal
runs would store their steps the same way, with the hub owning them.

Tests use a stand-in `msb`. A pass does not prove that a real VM works, so say so when you change VM code.
