# agentbox hub

Give a goal to an orchestrator agent. It splits the work, spawns coding agents in their own microVMs,
hands out tasks, has the results reviewed and reports back. Approved work becomes a draft PR.

    you <-> orchestrator (claude, codex, kimi or pi)
                 |  hub tools: spawn, assign, status, cancel, retry
                hub: queue, messages, limits, git, PRs
                 |
       coder-1   coder-2   reviewer-1 ...   (one microVM each)

The hub drives every agent over ACP (stdio). Agents talk back to it over MCP (HTTP).

New here? [Quick start: a first swarm on one machine](docs/quickstart.md) takes a clean Ubuntu machine to two agents
working on one task.

| kind   | ACP command        | how it finds the hub        |
|--------|--------------------|-----------------------------|
| claude | `claude-agent-acp` | passed when a session opens |
| codex  | `codex-acp`        | passed when a session opens |
| kimi   | `kimi acp`         | passed when a session opens |
| pi     | `pi-acp`           | `~/.pi/agent/mcp.json`, written when the VM is created |

Any other ACP agent: `"kind": "custom", "command": ["my-agent", "acp"]`.

## Try it without a key

The scripted agent in `test/fake-agent.ts` stands in for a model, so you can watch a full run with no key and no VM.
It runs on your machine without isolation, so use it only with that script. From the project folder:

    npm install
    D=$(mktemp -d) && mkdir "$D/work"
    cat > "$D/hub.config.json" <<EOF
    { "port": 7799, "db": "hub.db", "orchestrator": "fake",
      "harnesses": { "fake": { "kind": "custom", "command": ["$(command -v node)", "$PWD/test/fake-agent.ts"],
                               "runner": "local", "cwd": "$D/work" } } }
    EOF
    export HUB_CONFIG="$D/hub.config.json"
    node hub/main.ts &                    # the hub
    sleep 1
    npm run cli -- ask "LOGIN GOAL"       # the goal the script understands
    sleep 8
    npm run cli -- status                 # tasks "build" and "check", both done
    npm run cli -- log                    # ends with: orchestrator-fake -> human: all 2 done
    kill %1; unset HUB_CONFIG

## Set up on Ubuntu

A step-by-step walkthrough of this setup, with the first two agents and one task, is in
[docs/quickstart.md](docs/quickstart.md).

You need Node 22.18+, git and Docker (only to build the image).

    npm install -g microsandbox
    msb doctor                      # checks KVM; if /dev/kvm is not accessible:
    sudo usermod -aG kvm "$USER"    # then log out and back in

    npm install && npm test

The shipped `hub.config.json` runs Claude on a **Pro or Max subscription**, with no API key, plus Pi on Z.ai and
MiniMax. The hub needs a key for every harness in the config: sign in to each, or remove the ones you do not use.
Set `repo.path` in it to your project (the default, `../my-project`, is a placeholder). Then:

    npm run cli -- login                 # checklist; Pi keys are copied for you
    npm run cli -- login status          # which providers are recorded as stored, or signed in with Pi

This needs Claude Code installed on this machine. To use an API key instead, replace `CLAUDE_CODE_OAUTH_TOKEN` with
`ANTHROPIC_API_KEY` in the config and run `npm run cli -- secret set claude`. On that config, `login claude` keeps your
API key: it stores the subscription token as `claude-2` and prints the harness to add.

    npm run cli -- build
    npm start                            # creates the orchestrator's VM on first run

In a second terminal:

    npm run cli -- chat                  # or: npm run cli -- ask "Add login with email and password"
    npm run cli -- status

`status` also shows what each task cost, to compare team setups:

| column | meaning |
|---|---|
| `agents` | agent names that worked on it, so two setups of the same harness can be told apart |
| `harness` | harness that worked on it (the `kind` for agents listed in `agents`) |
| `turns` | agent turns, retries included |
| `time` | time spent in those turns, including VM start and branch setup |
| `wall` | first turn to finish (or now), including waiting, gaps before a retry and hub downtime |
| `outcome` | `done`, `failed` (the agent said so), `gave_up` (too many attempts) or `cancelled` |

Under the table, every `ready` or `waiting` task gets a `blocked_by` line (the orchestrator sees the same text as `blocked_by`
in its `status` tool): the prerequisites it waits for, with their states, and what a failed one needs (`retry` or cancel);
a missing role, or an agent it is pinned to that no longer exists; or capacity, marked as temporary. The CLI cannot see what
the agents are doing, so for capacity it only lists who has the role.

A turn that helps another task, such as answering a message, is counted on the helper's own task, the one it owns.

To see what happened, in order, run `npm run cli -- timeline` (the newest run of the hub, or one by its id, as
`timeline <id>`). Each hub process is one run. It lists, with a time and an agent, every dispatch, wait, delivery,
retry, decision (cancelled, given up, paused by the hourly limit), result and turn, including the orchestrator's and
turns without a task. It keeps message bodies, prompts and summaries out: a delivery says who wrote to whom, about
which task, nothing more. A run that was cut off (crash, kill) shows as never stopped.

Every event is one row of an append-only log with a sequence number (`event_log`; `timeline` is a view of it), so a
run can be followed without polling for deltas: `npm run cli -- inspect --after-seq <n>` prints what came after
`n` and ends with `next: <cursor>`; the next call with that cursor returns exactly what came since, disjoint and
complete. `--wait-idle` first lets the running hub finish the turns it has (a hub that is down is idle), `--limit`
bounds the page. The same is the `inspect` tool on your own MCP client.
`npm run cli -- replay <run> --to-seq <n>` folds the log up to a sequence number into the board as it was then:
who owned what, and what was open, without running an agent (also the `replay` tool).
An older database has a `timeline` table where the log now goes: delete `hub.db*` after this change.
Mail turns without a task are not counted. The orchestrator's own turns are not part of any task either.

`status` also lists, per agent, when the hub last saw it do something (`last_activity_at`: any ACP update or hub tool
call, `unknown` when never, also after a hub restart) and what that was (`last_progress`, `acp: <text>` or
`tool: <name>`). The hub's own timers do not count: an agent whose turn hangs shows a `last_activity_at` that falls
behind while its `time` keeps growing.
### If setup fails

Run the preflight first; it checks, one line each, git, `repo.path`, the keys, msb and its image, `/dev/kvm`, `gh` when
`github` is on, and a push to the remote, and prints the fix under every red line. Exit code 1 while any is red.

    npm run cli -- doctor

When `npm start` refuses to start, it names the first red line of that preflight and its fix. For a message it does
not cover:

| Message | Fix |
|---|---|
| `microsandbox: runtime not installed` | npm left the platform package out. On Linux x64: `npm install -g @superradcompany/microsandbox-linux-x64-gnu@<version of microsandbox>` |
| `catalog ancestor ~/.microsandbox permits path substitution` | The folder is group-writable: `chmod -R go-w ~/.microsandbox`, then `build` again |
| `harness codex: key "openai" for OPENAI_API_KEY is not stored by this hub` | `npm run cli -- login openai` |
| `harness kimi: no key configured` | `npm run cli -- login kimi`, then add to harness `kimi` the `"secrets"` it prints |

The image uses Node 22, and the build warns that Kimi Code wants 24.15 or newer. `kimi --version` runs in the VM,
but no task has been run with it.

## More than one model

The shipped config has three harnesses: `claude`, and Pi on `zai` and on `minimax`. The hub needs a key for every
harness in the config: sign in to each, or remove the ones you do not use. For the Pi ones:

    npm run cli -- login zai         # copies the key from Pi on this machine if it is signed in
    npm run cli -- login minimax

A Pi harness picks its model with `"model": "provider/model"`. To add another provider, for example:

    "codex": { "kind": "codex", "secrets": { "OPENAI_API_KEY": { "store": "openai", "hosts": ["api.openai.com"] } } }

Then `npm run cli -- secret set openai`. The orchestrator is told to spread coders over the harnesses it has.

Checked in real VMs with Pi 1.12.0 and msb 0.8.7: `zai/glm-5.4` answers, and runs a hub task, with `api.z.ai` as its only
host. `minimax/MiniMax-M4` contacts only `api.minimax.io`, but the test account had used up its MiniMax Token Plan
(HTTP 429), so no MiniMax answer has been seen yet. The Claude subscription sign-in is not verified either.

## Verify budget

Test runs are a resource of the fleet, not of one agent. An agent asks with the `verify` tool (`command`), and the hub runs
it in the agent's own work directory, inside its VM, only while a token of the budget is free; the other requests wait
their turn and every request ends, with the exit code and output or ended by the hub after its timeout. `verify` is the
only tool that runs a command: nothing else in the hub starts a test suite for an agent.

    "verify": { "concurrency": 2, "timeoutMs": 600000 }

`concurrency` is how many runs the whole host allows at once (default: half the host's cores, at least 1) and `timeoutMs`
how long one run may take (default 10 minutes) before the hub ends it, by the PID it recorded, never by a process name.
`board` and `status` show `VERIFY RUNS: running / waiting (budget)`.

## Board and activity as apps

In an MCP client that supports MCP Apps, `board` and `activity` on your own MCP client also show a small page:
the board with its counts, the lead line, verify runs and the unowned, claimed and stalled tasks; the activity
feed with the newest 50 events, claims, merges and escalations, filterable by agent and lane. The page calls
the same tool for its data, so it shows what the text shows, and it asks again every 10 seconds or on Refresh:
a claim or a pull request shows up without restarting anything. Clients without MCP Apps get the text, as before.
`activity` takes `agent`, `lane` and `limit` (at most 200) and works while the hub is down.

## Heartbeat

An agent with a `heartbeat` block in its config gets turns of its own between tasks. The block requires
`intervalMinutes` and `purpose`; `quietHours` and `timezone` are optional.

**Quiet hours.** No heartbeat turn starts between `from` and `to` (clock times in the configured `timezone`;
the host's zone when omitted). A due time inside the window moves to `to`. A window that passes midnight
wraps (e.g. `from: "22:00", to: "07:00"`). When `from` equals `to`, the window covers the whole day: the
next due time is the end of the window the next day.

**DST changes.** A due time that falls in a skipped hour (spring forward) moves to the first valid local
time. A due time that falls in a repeated hour (fall back) keeps the earlier local time.

**Disabling.** There is no `disabled` flag. The only way to disable heartbeat is to remove the `heartbeat`
block from the agent's config. The status line shows `disabled` for an agent without heartbeat config.

## Shared notes and messages

Agents keep facts for later tasks with `note_add`, and read them with `note_list`. New task prompts list the newest 20
titles, before the task itself, marked as information from other agents, not orders.

- Limits: 100 notes on the board, 20 per author, titles of 100 characters (one line, no invisible characters, at
  least one visible one), bodies of 4000.
- You can see and delete notes: `npm run cli -- notes` lists id, author and title, `npm run cli -- note show <id>`
  prints one in full, and `npm run cli -- note rm <id>` deletes it. Agents have no delete tool.
- Notes stay in the database across goals; deleting `hub.db*` clears them, along with all tasks and messages.

### Limits for the whole run

`maxTurnsPerHour` limits each agent on its own; the orchestrator, which coordinates many workers and so turns more
often, has `orchestratorMaxTurnsPerHour` (default 120, against 30). A taskless turn that fails with the same error as
the turn before is a retry, not work: it does not count against the hourly budget, it backs off, and after
`maxErrorRetries` (default 3) such turns in a row the agent is paused and you are told once, with
`npm run cli -- resume <agent>`. A task that keeps failing is bounded by its own attempts, as before. To cap what a run
may spend over every agent, the lead included, set `limits` in the config:

    "limits": { "turns": 200, "minutes": 120, "cost": 10 }

Leave any of the three out for no such limit. `cost` is spent by the model calls the meter records (below): when the
priced calls of a run reach it, the run is paused with `cost limit` as the reason. A turn is taken from the budget only when an agent has one to
do, so idle agents cost nothing. When a limit is reached, the run is paused: no agent gets a turn, the human is told
once, and the pause is saved, so it outlives a hub restart. You decide what happens next:

    npm run cli -- budget                                  # turns and time used against the limits
    npm run cli -- budget limits --turns 300 --minutes 60   # raise or lower them; what you leave out stays
    npm run cli -- budget resume                           # let it go on
    npm run cli -- budget new                              # end this run; the next turn opens one with a fresh budget

The lead sees the same budget as `budget` in `status`.

For a conversation several agents should see, there are rooms: `room_open` names a room and its first members,
`room_post` writes to it (with `reply_to`, as a correction under an earlier message), `room_history` reads what came
after the last id read, `room_join` lets a latecomer in, `room_leave` exits a room you are in, and `room_list`
shows the rooms you are a member of. Only members read and post; the author is always the caller. Nothing in a
room wakes anyone, so agents read rooms between major steps.
after the last id read, and `room_join` lets a latecomer in. Only members read and post; the author is always the
caller. A post wakes nobody, so agents read rooms between major steps; only a post that says `@name` of a member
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

## Working on agentbox

    npm run typecheck && npm test   # no VM, key or network needed

The opt-in real VM lifecycle test (`test/vm-lifecycle.test.ts`) runs only when `AGENTBOX_REAL_VM_TEST=1` is set.
It requires KVM, Docker, `msb` and a loaded `agentbox:latest` image. When the variable is not set, the test
file is skipped and `npm test` stays offline. **Note:** this lifecycle has never been run against a real msb
instance; treat any failure as a possible test bug, not a hub bug.

    AGENTBOX_REAL_VM_TEST=1 npm test   # runs the real VM test (needs KVM, Docker, msb, image)

Coding agents started in this folder find skills in `.agents/skills/` (`.claude/skills` links to it): `run-tests`,
`run-hub-demo` and `run-hub-vm`. Pi loads them only after you trust the project. Open work is in `TODO.SPEC.md`.
What is done and what remains of the roadmap is in `docs/ROADMAP.md`.

## Verifying isolation in real VMs

`npm test` runs the hub against a stand-in `msb`; it proves nothing about real VMs. The isolation gate
(`scripts/gate-isolation.ts`, for [#75](https://github.com/medeirosjoaquim/agentbox/issues/75)) does, on this
machine, with two disposable microsandbox VMs, a controlled endpoint on the host and a synthetic credential —
no live key, provider or DNS name is involved:

    npm run gate:isolation            # needs msb + KVM + the built image (see "Set up on Ubuntu")
                                      # and the ability to bind 0.0.0.0:443 (the only port open for
                                      # secret hosts): as an unprivileged user,
                                      # sudo sysctl net.ipv4.ip_unprivileged_port_start=0

It asserts: the permitted endpoint receives the substituted credential (the endpoint answers a boolean) and an
unlisted endpoint on the same host is unreachable; each worker reaches the hub as itself, cannot call lead-only
tools, and has no trace of the human's stdio MCP; after a hub restart the old tokens answer 401 and the workers
run under rotated tokens; and the synthetic value appears in no artifact, log or VM argument (counted, never
printed). The in-VM worker is `scripts/gate-worker.mjs`; both VMs, the probe and the secret are removed again
(`--keep` leaves them for debugging). A pass covers this gate's checks only — provider sign-ins are untouched.

## Comparing one agent with the team

`scripts/compare-runs.ts` (for [#46](https://github.com/medeirosjoaquim/agentbox/issues/46)) runs one goal twice —
with a single agent and with the mixed team — and records the metrics TODO.SPEC.md asks for, so the two setups
can be compared on result quality, wall time and turns:

    npm run compare:runs -- [--runs 3] [--json out.json]

Both setups drive the real hub in-process with the scripted agent from `test/fake-agent.ts` (no VM, key or
network): solo is one agent implementing then verifying; team is the scripted orchestrator spawning a coder and
a reviewer. Each run records quality (1 when every step finished as scripted), wall time, turns, per-task status
and messages; with real harnesses the quality check is where a held-out evaluation plugs in. The run ends
nonzero unless every run of both setups had quality 1.

## Use it from your own agent (MCP)

You can run agentbox from Claude Code, Codex, Kimi, Pi, Cursor or any other MCP client on this machine,
instead of the CLI. The MCP server is included; there is nothing extra to install.

**1. Print the setup command for your client**, with the right paths filled in:

    npm run cli -- mcp

**2. Run the line for your client.** They look like this:

    claude mcp add --scope user agentbox -- /path/to/node /path/to/agentbox/hub/mcp.ts
    codex mcp add agentbox -- /path/to/node /path/to/agentbox/hub/mcp.ts
    pi mcp add agentbox -- /path/to/node /path/to/agentbox/hub/mcp.ts

For Kimi, Cursor, Claude Desktop and others, paste the printed JSON into the client's MCP config file.
For Kimi that is `~/.kimi-code/mcp.json`.

**3. Keep the hub running** in its own terminal with `npm start`. The MCP server only passes messages to it.

**4. Restart your client and ask it**, for example:

> Use agentbox to add login with email and password, then tell me when the PR is ready.

| Tool | What it does |
|---|---|
| `ask` | Send the orchestrator a goal, question or answer |
| `inbox` | Read its replies, PR links and failures; can wait up to 50 seconds |
| `status` | Is the hub running, which agents exist, how tasks are going |
| `get_task` | One task in full, with its result |
| `add_task` | Queue a task directly, without the orchestrator; `agent` pins it to one agent |
| `retry_task` | Queue a failed task again |
| `open_pr` | Push a finished task and open a PR with your GitHub login |
| `spawn_agent` | Create an agent from a configured harness; with `wait`, once it is ready |
| `agents` | Every agent and what it is doing: waiting for its VM, idle, working, paused |
| `send_message` | Guide one agent directly, without the orchestrator |
| `cancel_task` | Stop an open task; what its agent committed is kept |
| `claim` | Claim a task for an agent, as its own `task_claim` does: the oldest open task of its role with all dependencies done and no claim. Optional `label` and `lane` |
| `pause_agent` | Pause an agent: no new turn, its mail waits. `now` cuts off a running turn, excused |
| `resume_agent` | Resume it; the mail that waited is delivered once |
| `drain_agent` | Let an agent finish its turn, then pause it |
| `remove_agent` | Delete a spawned agent and its VM, once it is idle |

Good to know:

- Your client acts as you here. If it asks before using a tool, keep that on for `open_pr`.
- Each message is shown once. If `chat` is open too, whichever reads first gets it.
- If you move the agentbox folder or switch Node version, run step 1 again and replace the old entry.
- Not connecting? Run the printed `node ... mcp.ts` command yourself. It should wait silently; an error tells you
  what is wrong, usually in `hub.config.json`.

This is separate from the MCP server the hub offers to agents inside the VMs, which is set up for you.

## Run the team yourself

You need no orchestrator. From the CLI or your MCP client, spawn agents from your harnesses, pin work to one of
them, guide it, cancel what went wrong, and retire what is done:

    npm run cli -- spawn claude coder --wait
    npm run cli -- agents
    npm run cli -- add coder "Add logout" "The spec..." --agent coder-1
    npm run cli -- send coder-1 "Start with the test."
    npm run cli -- send coder-2 "Stop after this step."
    npm run cli -- pause coder-2          # or: --now, to cut off its running turn
    npm run cli -- resume coder-2
    npm run cli -- cancel 7 "going the wrong way"
    npm run cli -- drain coder-1
    npm run cli -- remove coder-1

These commands go to the running hub, which alone creates VMs, hands out tokens and starts turns. The hub
accepts them only with a key it writes next to its database, readable by your user alone: no agent in a VM has it,
and the agents' tokens are refused on that route. Without a running hub they say so and do nothing.

A pause is saved, so it outlives a hub restart. Mail to a paused agent waits and is delivered once when it
resumes. Pausing after a turn lets that turn end as it would have; pausing now cuts the turn off, and the task does
not count that as an attempt.

## Claiming work

### The coordination pattern of a task

A task spec may end with a `coordination` block. It is a property of the task, enforced by the hub, never by a prompt:

    add login\n\ncoordination:
      pattern: pair
      reviewer: reviewer
      merge: lead

- `pattern: solo` is today's behaviour. `pair` needs `reviewer` (a role, or an agent): the worker's done is kept on
  `hub/task/<id>` and waits; the hub makes the review task, and the review's verdict completes or fails the original.
  Nobody relays it: the board shows the wait, and the reviewer claims the review from there.
- `merge: lead` or `merge: human` says who brings the reviewed work in: the lead is told to use its `open_pr` tool (which
  works for these tasks only, and the human's `cli pr` is refused for them), or the human is told the command.
  Without it, a done review opens the PR as `github.autoPrAfter` says.
- `pattern: swarm` needs `max_concurrency: <k>`, with `lane: <n>` as for claiming: never more than `k` claimed tasks of
  that lane run a turn at once. Agents that try to exceed it simply find nothing to claim until one ends.

The pattern is stored on the task and shown by `board` in brackets. A block that does not parse is refused when the task
is made.

By default the hub gives an idle agent its next task itself (`"routing": "push"` on an agent or harness). With
`"routing": "claim"` the agent claims work for itself: when a task it could take is open, its next turn ends with
`You are idle: run task claim.`, and `task_claim` (optional `label` and `lane` filters; `create_task` takes the same
`label` and `lane`) gives it the oldest open task of its role whose dependencies are done and that nobody holds. The
hub records who claimed what, so two agents asking at once get different tasks; no lead turn is needed between a
finished task and the next claim. `status` shows each claim, and `stalled` for one that has had no turn for `stallMs`.
A claim ends with its task, or when the agent is gone. The CLI has `claim <agent> [--label x] [--lane n]` too.

## Live runs

One call makes a run: `npm run cli -- live --goal "fix the login form\nadd a test" --agents codex:gpt-5=2,claude --kit team --stop-when-idle`
creates `runs/<id>/` with a hub of its own, provisions the agents of the roster (`harness`, `harness:model` or
`harness:model=count`; each becomes `<harness>-<n>`), posts every line of the goal as a task and prints the run id. A kit is
a named preset: `team` (board, git and claim: every agent claims work for itself), `chat` (rooms and mail only, no tasks, no
repository) and `review` (team, and finished work is reviewed in pairs). `--budget-usd` is recorded with the run (the hub
cannot measure dollars), `--seconds` ends the run at that age. With `--stop-when-idle` the run ends by itself once every
agent is parked with no open task, no unread mail and no open goal run for ten seconds; `summary.json` in the run directory
lists the outcomes, the open tasks and the spend in turns. Over your MCP client or the CLI: `run_inspect` (agents, tasks with
claims, the board, notes), `run_steer <agent> <text>`, `run_agent add|restart|remove` (a restarted agent gets a new VM and
keeps its claims and notes), `run_stop`. Verified with the scripted agents; the real harnesses were not run here.


**Push wake-ups.** An agent that calls `events_subscribe` with any of `task.claimable`, `task.verdict`, `mail.arrived`,
`lead.stalled`, `verify.finished` is woken at once when one fires for it: a new turn whose prompt is one short line
with the id to act on (`Event task.verdict: Task 12 "review" (reviewer) ended done by reviewer. …`). An agent without a
subscription is a pull agent and sees things on its next turn, as before; `board` shows who is push and who is pull.
You are never woken by an event you caused, nor while you are busy, paused or gone (the next turn reads the board).
Mail to you is still one turn, the mail turn. The wake-up is a turn through ACP, not a message on a stream: idle agents
have no open stream to the hub's MCP endpoint, and the installed MCP SDK has no Events extension.
## Evaluation

`npm run eval -- eval/configs/<config>.json [more.json ...] [--tasks a,b] [--repetitions N]` measures agentbox runs on a
fixed task set: six small coding tasks with a hidden `check.sh` each and two two-part tasks under `eval/tasks/`, scored as
`eval/rubric.md` says (success, wall time, turns per agent, tokens and cost from the metering proxy, messages,
reassignments, human interventions). A configuration names the harness and model per role, the coordination pattern
(solo, pair, swarm), push or claim routing, who merges (lead or human) and the budgets; see `eval/configs/`. Every
repetition runs on a fresh hub and fresh repositories and writes `eval/results/<timestamp>/<config>/run-N.events.json`
(timeline and event log) and `run-N.metrics.json`; `summary.md` is a table of mean and spread per metric per
configuration. Real harnesses need the image and stored keys of a real hub; `--solver` runs the scripted solver
(`eval/solver.ts`) on the stand-in msb instead, which checks the harness and nothing about a model. The normal suite has a
smoke test of the harness with one task and one repetition.

The communication metrics of epic #370 are in `eval/metrics.ts`: from a run's event log alone, time to first claim, idle
fraction, lead turns per completed task, messages per task by kind, stalls, wasted work and rework rate, combined into a
`communication` score (0 to 100) with the weights in `eval/rubric.md`. Every run's `run-N.communication.json` holds them
and the summary table shows the score; `npm run eval -- --run <run-N.events.json>` scores a recorded run.

## Optimizing the communication layer with AutoSaddler

The core of agentbox is inter-agent communication, so its text (the lead's system prompt, the task spec template, the tool
descriptions, the coordination defaults, the board's format) is treated as a harness that an optimizer may improve. Under
`tools/autosaddler/` lives `agentbox_scenario`, a plugin for [AutoSaddler](https://github.com/microsoft/AutoSaddler) V3
(entry point group `autosaddler.v3.scenarios`, name `agentbox_fake`): the harness space is the prompt pack
(`agentbox_scenario/prompt_pack/`, each file mirroring a repo source, named in its `index.json`); the evaluator scores
task success through the eval harness and prompt alignment against phrases each case says a good prompt must contain;
the evidence builder lists, per training case, the score and the phrases the candidate lacked; train and development cases
are disjoint. Python 3.13 runs in a uv venv there, never globally:

    cd tools/autosaddler
    uv sync --extra dev && uv run --extra dev pytest            # the plugin's tests, including a full cycle
    uv run python -m autosaddler.v3.cli --config agentbox_scenario/configs/agentbox_fake.yaml --run-id smoke-1
    uv run python -m agentbox_scenario.patches outputs/agentbox_fake/smoke-1

The smoke config uses the fake optimizer provider, whose diagnosis proposes the patch in the config's `fake_patch`; with
real keys the provider is pi or opencode (#374) and the evaluator `solver` runs the eval harness per case. `patches.py`
writes every candidate's changes as unified diffs from the repository root, so `git apply --check` tells whether one
applies cleanly to the prompt pack; nothing is merged automatically.

## Event sources

The hub itself polls GitHub and turns a change into an event; no agent polls. `npm run cli -- monitor add github-release OWNER/REPO [--tag-pattern v.*]`
watches releases, `monitor add github-check OWNER/REPO --branch main` watches the check runs of a branch, each once
per `--interval-ms` (a minute by default), read with your own `gh` login. A new release emits `source.release`; checks
that stop passing emit `source.ci-red`, and pass again `source.ci-green`. The first reading counts as a change.
A rule says what an event does: `rule add source.ci-red task coder "CI red" "Fix the build: {url}. Seen: {detail}."`
creates a task from the template (`{url}`, `{repo}`, `{branch}`, `{detail}`) and tells the lead; `rule add
source.ci-green wake coder` sends a named agent a message; `rule add source.ci-green unblock coder` resumes the tasks
waiting on it. `monitor list` and `rule list` show them, `monitor rm <id>` and `rule rm <id>` remove them; the same is
in your MCP client as `monitor_add`, `rule_add` and friends. A source that cannot be read is logged and tried again at
its next interval. Verified with a file-based `fake-ci` source in the tests; the GitHub sources were not run against
GitHub here.

## The orchestrator

`"orchestrator": "codex"` puts that harness in charge. Switching later gives it a new VM and a fresh session.

It can create, assign, cancel and retry tasks, and spawn or remove agents. It cannot choose keys, network access
or VM size: those come from `harnesses` in your config. The hub also enforces `maxSpawned`, `maxTurnsPerHour`
(per agent), `maxAttempts` and `turnTimeoutMs`, whatever the orchestrator decides.

Its `status` shows each agent as active, suspect, waiting, paused, idle or sleeping VM. Suspect means a turn is open
but the agent has said nothing and run no tool for `stallMs` (5 minutes): a sign to look, never a reason to stop it.
An urgent message (`urgent: true` on `send_message`) is brought into the recipient's open turn when its harness can be
steered (`steer: true` on the agent or harness in the config); the orchestrator's `status` lists urgent messages as queued
or delivered, with the time from sending to arriving. No built-in harness is known to support steering yet, so this was
only tested with the scripted test agent. Everywhere else an urgent message waits for the next turn or inbox call, like any mail.

It wakes when you write, a task ends or an agent is ready, and after `checkInMs` if work is open but quiet.
It is also told when you queue or retry a task yourself.

### Profiles

A profile gives an agent a mission and a way of working, besides its role and harness, so two coders can take
different approaches. The orchestrator lists them with `status` (id, name and mission) and picks one when it spawns:
`spawn_agent` with `"profile": "cautious-maintainer"`. You see the same list with `npm run cli -- profiles`.
A listed agent in `agents` takes `"profile"` too. The profile goes into the first prompt of each new session, so a
changed profile applies to the agent's next new task, not to one under way; a profile that is not under `profiles` is
refused when the config is loaded. For a spawned agent the hub records the profile's content hash next to its id
(`npm run cli -- agents` shows both) and says once at start when the profile was edited since the spawn.

    "profiles": {
      "cautious-maintainer": {
        "name": "Cautious maintainer",
        "mission": "Keep the code working; change as little as the task allows.",
        "workingStyle": "Small steps, a test for each, and say what you left out.",
        "communication": "Short reports; name the files you touched.",
        "expertise": ["Legacy code and migrations"]
      },
      "experimental-profiler": {
        "name": "Experimental profiler",
        "mission": "Find out what is slow before changing anything.",
        "workingStyle": "Measure, try boldly, and report numbers."
      }
    }

Each entry is `name`, `mission` and optionally `workingStyle` (also written `working_style`), `communication` and
`expertise`. The key is the id: do not repeat it inside the entry.

A profile is text for the agent's first task prompt and nothing else, with one setting: `delivery`, how mail reaches
the agent during a turn (see "Delivery mode and topology" below).

### Delivery mode and topology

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

### Clocks

An agent can set alarms for itself with the `clock` tool, and the hub wakes it with the reason it gave as its next
input: "wake me in 10 minutes", "retry the flaky pair in 5 minutes", "check the release every hour".

    clock set in 10m "the verify budget may have freed a slot"     once, from now: 30s, 10m, 2h, 1d
    clock set at 18:00 "check the release"                        once, at a local time today (tomorrow when passed) or a date
    clock every "0 9 * * 1-5" "weekday standup"                   a five-field cron line, at every match
    clock list                                                     its clocks, with the next due time
    clock cancel <id>

A clock is a turn like any other: it waits while the agent is busy, paused or out of hourly budget, and a recurring
clock's next match is stored before its turn runs, so a crash never fires it twice. Clocks are kept in the hub database
and survive a restart. `clocks.max` (default 20) bounds the clocks one agent may hold and `clocks.globalMax`
(default 200) all of them together. The operator's heartbeat settings take precedence: while an agent's heartbeat is
paused or disabled (`npm run cli -- heartbeat <agent> pause|disable`), its clocks wait too.

### Heartbeat turns

An agent in `agents` may have `heartbeat: { intervalMinutes, purpose }`: every so often, when it has no task and no
mail, it gets a turn with that purpose as its prompt and nothing else. Such a turn that sends nothing is a fine
no-op: the hub notifies nobody about it, in either case. `maxTurnsPerRun` (default 0, no limit) caps how many
heartbeat turns one hub run spends on the agent. A heartbeat that falls due while the agent is busy, paused by
`maxTurnsPerHour`, waiting on the human, or out of its run budget is skipped and rescheduled; a heartbeat turn
counts as a turn like any other. `status` shows when the next one is due. Due times are kept in memory for now, so
they restart with the hub. An agent without `heartbeat` never gets one.
You can turn an agent's heartbeat off and on, pause it, or wake it by hand:
`npm run cli -- heartbeat <agent> disable|enable|pause <minutes>|wake`, or the `heartbeat` tool of the human MCP
server (`action` disable, enable, pause with `minutes`, wake). A paused or disabled agent never gets a scheduled
turn; a pause ends on its own. A wake runs one heartbeat turn as soon as the agent is free, even while paused or
disabled, without moving the schedule.
When a turn is cut off (cancel, `turnTimeoutMs`) or fails, the hub stops the agent's VM, so no command it
started keeps running; Ctrl-C on the hub stops every agent's VM. Files and the saved session stay
on the VM's disk, and the next turn starts it again. Background processes, such as a dev server, do not come back.
Ctrl-C waits at most `shutdownTimeoutMs` (30 s) for a VM that is being created or started, then ends that and stops
the VMs; a second Ctrl-C quits at once and can leave VMs running.
A turn cut off by Ctrl-C does not count against `maxAttempts`; one cut off by a hub crash does.
A VM whose creation or setup was interrupted is removed, at once or at the next start, and created again.

Without `orchestrator`, list fixed `agents` yourself and queue work with `npm run cli -- add`.

## Goal runs

A goal with several steps is a **run**: the orchestrator plans it with `start_run` (you can read it with `get_run`),
and the hub carries it along from then on, whatever happens to the orchestrator's session or the hub process.
Each step becomes one task, so it gets its own branch (`hub/task/<id>`) and any agent can run it:

- `work` and `review`: a spec for a role. A failed review gets up to `max_fixes` fix tasks, then fails.
- `decision`: a question for you. The run waits until you answer.
- `timer`: a pause of `wait_seconds`.

`depends_on` names steps that must be done first; steps without dependencies run in parallel, and a step that waits for
several is the join. Agents message each other as on any task. The hub enforces the limits: at most 10 open runs,
20 steps per plan, 3 fixes per review, an hour per timer, one line per title. `revise_run` replaces the steps that
have not started.

When a step fails, the steps behind it are blocked and you are told once, with the command to retry it
(`npm run cli -- run retry <run> <step>`) or to stop the run (`run cancel <run>`). `npm run cli -- runs` and
`run <id>`, and `runs`, `get_run`, `decide_run`, `retry_run` and `cancel_run` in your MCP client, show the current
step, the blockers and the next action from the database alone, so they work while the hub or the orchestrator is down.
Tasks outside a run are not affected.

To share how a run went, `npm run cli -- run export <run> [file]` (and `export_run` in your MCP client) writes a redacted
document: the run, its steps and tasks with states and commits, a timeline of turns, finishes and messages, message counts
and sizes, and turn time per agent and harness. Message bodies, specs, summaries, questions and answers never leave the
database; the goal and the titles are kept as one line, cut to 200 characters, with anything that looks like a credential
replaced. Usage and cost are marked unknown: the hub measures time only.

For AutoSaddler (the optimization of epic #370), `npm run cli -- export-traces [run|latest|all] --out DIR` writes the run as
traces: one case per task, one session per agent turn (the system prompt and the tool calls with their inputs and outputs when
`metering.rawDir` kept the raw model calls, the messages sent and received, and the claim, mail, verdict, stall and escalation
events inside the turn), and one normalized trace per case in the shape AutoSaddler's evidence builder reads. Message bodies
are kept there, with credentials replaced and project paths made relative. `tools/autosaddler/validate_export.py` runs
AutoSaddler's own evidence builder over an export, from a read-only clone: `uv run --project /tmp/AutoSaddler --no-sync python
tools/autosaddler/validate_export.py DIR`. Nothing else in this repository calls AutoSaddler.

`npm run cli -- report [run|latest|all]` answers "how did this run go and how did the agents coordinate", from the event log
and what the hub keeps: the agents and their roles, every task over time, who talked to whom (direct messages, with the
urgent ones counted, and room posts to each other member), claims and reassignments, stalls and escalations, cost per
task and per agent from the metering, and the rubric of the evaluation harness (completion, retries per task, the share
of turns without a task, messages per agent and their delivery latency). `--out DIR` writes `report.md` and
`report.html` (the timeline as bars, the message graph as a picture); `--live` prints the report, then every new event as
it is logged, then the report again. No message body is ever in it.


**Recovery contract.** Everything about a run lives in `hub.db` (`runs`, `run_steps`): the plan and its version, each
step's state, attempts, outputs, wake-up time and answer, and the run's result. A step's task, the question to you and
the failure report are written in the same transaction as the step change that causes them, and each is marked on the
step (`task_id`, `asked_at`, `told_at`), so after a restart the hub only ever does what is not yet recorded: a timer
that has passed ends, a step behind a finished one is dispatched, and nothing completed is made again. The hub owns
this state; an agent's own durable session (issue #69) is a worker behind the same task interface and never the
source of truth for a run. Replaying a tool call that was answered with a lost response (issue #58) is not covered yet.
## Profiles

A profile is a personality you write, apart from the role and the harness, so two coders can work differently:

```json
"profiles": {
  "cautious": { "name": "Cautious maintainer", "mission": "Keep the code working; change as little as possible.",
                "working_style": "Read the tests first, add one for each change.", "communication": "Short, factual.",
                "expertise": ["legacy code"] },
  "bold": { "name": "Experimental profiler", "mission": "Find the fastest design that passes the tests." }
}
```

An agent in `agents`, or a harness, names one with `"profile": "cautious"`; agents spawned from that harness get it too.
The profile goes into the first prompt of each new session of the agent. A changed profile therefore applies to the
agent's next new task, not to a task under way. A profile that is not under `profiles` is refused when the config is
loaded, with one line per mistake. A profile only shapes how an agent works: it cannot grant tools, secrets, hosts or
change limits.

## Your project's tools

Put a Dockerfile in your project and point `vm.dockerfile` at it (paths in the config are relative to the config file).
The build context is `repo.path`. Example for a pnpm project:

    FROM agentbox-base
    RUN corepack enable
    COPY package.json pnpm-lock.yaml ./
    RUN pnpm install --frozen-lockfile

Dependencies installed here live in the image. Keep them git-ignored so checkouts leave them alone.
After changing it: `build`, then `rm` the VMs. The hub creates missing ones when it starts.

Each step of `build` (Docker build, save, `msb load`) is ended after an hour. Creating a VM may take `vmCreateTimeoutMs`
(30 minutes), which leaves room to pull a large image; raise it in the config if `msb create` is cut short.

## How commits travel

The hub keeps a bare mirror (`repo.git`) and runs git through `msb exec`, so VMs need no git credentials.
Each task gets a branch `task/<id>`, starting from the task it depends on, or from your main branch.
A cancelled or given-up task keeps on it what its agent had committed. To read it, the hub starts the agent's VM if it
was stopped, by a failed turn or an idle stop, and stops it again; a VM that is gone, or does not start, adds nothing:
a new branch is where the task started, and the branch of a retried task keeps what an earlier run left.
Starting a stopped VM to read it is tested against a stand-in `msb` only.
Your own working copy is only read.
Before anything starts, at `npm start` and at every `up`, the hub checks `repo.path`: it must be a directory that is a git
checkout with the configured branch, or the hub refuses to start with the path, the reason and the fix, and no VM is made.
If the repository becomes unreachable while the hub runs, the mirror keeps serving what it has, the human is told once
with git's own error, and the fetch is tried again five minutes later, not on every turn.

An agent that finishes a task as `done` with uncommitted changes in its working tree is refused once and told to
commit or stash them. If it finishes `done` again anyway, the task ends without those changes, and you and the
orchestrator are told.

## Pull requests

Needs the GitHub CLI, signed in as you (`gh auth login`), and `git push` working from your machine.
Agents never see that login.

With `"github": { "autoPrAfter": "reviewer" }`, a task with the role `reviewer` that finishes as done pushes the
code it reviewed to `agentbox/task-<id>` and opens a draft PR. Results show up in `npm run cli -- inbox`.
Remove `autoPrAfter` to turn this off. To do it by hand for any finished task: `npm run cli -- pr <id>`, from the host,
where your `gh` login is; the VMs never hold a GitHub credential. `--base <branch>` and `--title <text>` override the
project's branch and the task's title. With `--print`, or `"open": false` under `github`, the branch is only pushed and
the exact `gh pr create` command is printed for you to run. If the project's origin is not on GitHub and `github.repo`
is not set, nothing can be opened: the push and `gh` commands are printed instead. `status` shows `PR #n` once a pull
request exists and `branch pushed` when only the branch was pushed.

The hub refuses to publish when:

- your local main branch has commits that are not on GitHub, because the PR would include them;
- files under `.github/` changed. Review them, then run `pr <id> --allow-workflows`.

An AI reviewer is not a security check. If your CI runs on branches or PRs, it runs agent-written code
(tests, package scripts) as soon as the PR opens. Limit which secrets those jobs can read.

## Secrets

    "secrets": { "OPENAI_API_KEY": { "store": "openai", "hosts": ["api.openai.com"] } }

- `OPENAI_API_KEY` is the variable the agent sees. It holds a placeholder.
- `store` names the real key in microsandbox's host secret store. Agents spawned from the same harness share it.
  To separate keys, define two harnesses, for example `claude-lead` and `claude-coder`.
- `hosts` are the only places the real key is sent, over HTTPS. All other outbound traffic is denied, except
  DNS, the hub, and hosts in `allow`.

Keys go into your system keyring. On a server without one, set `MSB_SECRET_STORE=file` for every `msb` and hub
command; those files are readable only by your user but **not encrypted**.

`login status` and the `login` checklist mark each provider:

| state | meaning |
|---|---|
| `stored` | stored by this hub's `login` or `secret set` |
| `partly stored` | your config uses several names for it, and only some were stored that way |
| `not recorded, Pi has it` | no record here, but Pi on this machine is signed in, so `login` copies the key |
| `not recorded` | no record here, and Pi does not have it |

`msb secret` cannot list its keys, so the hub records the names (never the values) in its database. It is a record,
not a check of msb's store:

- A key stored with `msb` directly, by a hub with another database, or before this record existed shows as not
  recorded, though msb may hold it. For Z.ai and MiniMax, `npm run cli -- login zai minimax` records them again with
  nothing to paste, if Pi on this machine is signed in to them.
- A key removed with `msb secret remove` still shows as stored until `npm run cli -- secret rm <name>` clears the
  record, or a command fails because msb does not find the key.
- The record does not say which msb backend holds the key. One stored with `MSB_SECRET_STORE=file` shows as stored
  in a shell without it, where VM creation does not find it.
- It does not say which variable the key was for. If you change the variable a name is used for, store it again.
- Deleting `hub.db*` clears the records, not the keys.

The hub and `up` go by these records. Before they make a VM, they name each harness that has no key and each key
without a record, with the variable and the `login` command to run, and stop until it is stored. A key that msb holds
without a record, after a `msb secret set` or a deleted database, must be stored again with `login` or `secret set`.

To rotate a key, run `secret set` again, then `msb restart <agent>`. Revoke the old one at the provider.

- `npm run cli -- login` offers: Claude subscription, Anthropic, OpenAI and Moonshot keys, and Z.ai and MiniMax for Pi. Each is one entry in
  `hub/login.ts`; add a provider there.
- A ChatGPT Plus or Pro plan cannot be used yet. Codex and Pi keep that sign-in in a file with a refresh token, and
  the hub never puts secrets into a VM. Codex access tokens exist only for ChatGPT Business and Enterprise.
- kimi: `env.KIMI_MODEL_NAME` is required with the key. The printed harness has one; change it, and the host, if your
  key belongs to another model or endpoint.
- pi: use the key variable of the provider you choose.

Substitution works for HTTPS only. Something like a database password would be a real value in the VM, so use
throwaway test databases.

Agents identify themselves to the hub with tokens that exist only in memory and change on every hub start.

## Metering: cost per task and per agent

Every model call an agent makes is recorded by the hub with its cost. The hub already limits the hosts a VM may reach;
the call is reported to it as it happens, with the agent's own token naming the agent and its current task:

    POST /meter   { "model": "m-mini", "tokens_in": 1200, "tokens_out": 300, "latency_ms": 840 }

The hub prices it with `prices` (USD per million tokens in and out) and keeps one row per call in `llm_calls`: agent,
task, model, tokens in and out, latency, estimated cost and the run it was made in. A model that is not in the price
list is flagged `unpriced` and its cost is unknown, never free: it is counted in the totals as an unknown call, and the
`status` tool, `npm run cli -- status` and the board say how many there are. The raw request and response are kept,
one file per call under `index.jsonl`, only when `metering.rawDir` names a directory; off by default:

    "prices": { "m-mini": { "input": 0.15, "output": 0.6 } },
    "metering": { "rawDir": "/var/lib/agentbox/llm_calls" }

`status` (tool and CLI) shows the spend per task and per agent; the board's `SPEND` line sums the run and names the
budget the run is paused at, if it is.

## Live Claude Code check

`npm test` never needs a VM, a key or the network. To verify the Claude Code harness against the real thing — a real
`claude-agent-acp` in a real microVM, driven over ACP and the hub MCP tools — run the opt-in live check:

    npm run cli -- login claude        # subscription sign-in, and/or: npm run cli -- login anthropic
    AGENTBOX_CLAUDE_LIVE=1 npm run test:claude-live

It is written for issue #76. Each configuration (the Claude Pro/Max subscription token, an Anthropic API key) runs on
its own hub and VM with only its own store reference, so the two results stand alone and neither can fall back to the
other. With a small turn and time budget (one VM per configuration, a few short tasks, one turn per task, minutes-long
turn cap, idle stop on) it checks, per configuration, that:

- ACP initializes, a session opens, and the model calls `list_agents`, sends a unique message to the human and finishes
  a small task whose commit is collected in the mirror;
- a task waiting on the human resumes after the idle stop (recording whether the session reopened or a fresh one fell
  back; the VM was down in between, so this is also a model request after a VM restart without interactive login), and a
  second task starts on a fresh session.

Pull-request creation is off (the live plan has no `github` section). The run needs operator-provisioned store
references (`AGENTBOX_CLAUDE_LIVE_STORE_SUBSCRIPTION`, default `claude`; `AGENTBOX_CLAUDE_LIVE_STORE_APIKEY`, default
`anthropic`) and writes a sanitized report — pass/fail/blocked per check and configuration with the image, adapter and
`msb` versions, no credentials and no transcripts — to `AGENTBOX_CLAUDE_LIVE_REPORT` (default
`claude-live-results.json`). Exit code 0 means every check passed; 2 means skipped (not opted in). The live hub
starts with a fresh database and copies the records of the keys it runs, by name, from the project's `hub.db`
(`AGENTBOX_CLAUDE_LIVE_PROVISION_FROM`, default the `db` of `hub.config.json`), so `login status` of the test hub
agrees with the project hub for those keys (see the Pi check below).

## Live sign-in check

`login claude` runs `claude setup-token`, which is interactive, and stores the token you paste. To verify that storing
half against the real `msb` secret store with a real credential, opt in and give the credential from the environment
(so nothing is pasted into a test):

    AGENTBOX_LOGIN_LIVE=1 AGENTBOX_CLAUDE_SETUP_TOKEN=<the token setup-token printed> npm run test:login-live
    AGENTBOX_LOGIN_LIVE=1 ANTHROPIC_API_KEY=<your key> npm run test:login-live

For each credential that is present it stores it under every store name a harness of that kind reads, records it as
`login` does, and checks that `login status` then says "stored" and that the hub's check before any VM work no longer
names one of those keys as missing. A credential that is absent is reported as skipped, never as failed. Exit code 0
means every present credential passed, 2 means nothing was opted in or present. The value never enters the report
(`AGENTBOX_LOGIN_LIVE_REPORT`, default `login-live-results.json`). It does not spend model turns; the model call from a
VM that proves the token works is the Claude live check below, which this one feeds.

## Live Kimi check

`npm test` never needs a VM, a key or the network. To verify the kimi harness against the real thing — a real
`kimi acp` in a real microVM, driven over ACP and the hub MCP tools — run the opt-in live check:

    npm run cli -- login kimi          # store the Moonshot key and build the image first
    AGENTBOX_KIMI_LIVE=1 npm run test:kimi-live

It is written for issue #78 and covers the model-selection regression of #39. With a small turn and time budget
(one VM, a few short tasks, one turn per task, minutes-long turn cap, idle stop on) it checks that:

- the generated `KIMI_MODEL_NAME` and the allowed host work with the stored key, and that the same key without
  a model name still fails the turn with the clean "Authentication required" diagnostic, naming no credential;
- a session opens over ACP and the model calls `list_agents`, sends a unique message to the human and finishes a
  small task whose commit is collected in the mirror;
- a task waiting on the human resumes after the idle stop (recording whether the session reopened or a fresh one
  fell back), and a second task starts on a fresh session.

Pull-request creation is off (the live plan has no `github` section). The run needs an operator-provisioned store
reference (`AGENTBOX_KIMI_STORE`, default `kimi`) and writes a sanitized report — pass/fail/blocked per check with
the image, adapter and model versions, no credentials and no transcripts — to `AGENTBOX_KIMI_LIVE_REPORT`
(default `kimi-live-results.json`). Exit code 0 means every check passed. The live hub starts with a fresh database and
copies the record of its key, by name, from the project's `hub.db` (`AGENTBOX_KIMI_LIVE_PROVISION_FROM`, default the
`db` of `hub.config.json`), so `login status` of the test hub agrees with the project hub for that key (see the Pi check).

## Live Codex check

`npm test` never needs a VM, a key or the network. To verify the Codex harness against the real thing — a real
`codex-acp` in a real microVM, driven over ACP and the hub MCP tools — run the opt-in live check:

    npm run cli -- login openai    # store the OpenAI key and build the image first
    AGENTBOX_CODEX_LIVE=1 npm run test:codex-live

It is written for issue #77, with the shared body of the live checks (`test/live-harness.ts`, see the Claude Code
check above). The one configuration, the OpenAI API key, is set up in a clean VM by the hub's
`codex login --with-api-key` from the host store reference, so no interactive login is needed. With a small turn and
time budget (one VM, a few short tasks, one turn per task, minutes-long turn cap, idle stop on) it checks that:

- ACP initializes, a session opens, and the model calls `list_agents`, sends a unique message to the human and finishes
  a small task whose commit is collected in the mirror;
- a task waiting on the human resumes after the idle stop (recording whether the session reopened or a fresh one fell
  back; the VM was down in between, so this is also a model request after a VM restart without interactive login), and a
  second task starts on a fresh session.

Pull-request creation is off (the live plan has no `github` section). The run needs the operator-provisioned store
reference (`AGENTBOX_CODEX_LIVE_STORE_APIKEY`, default `openai`) and writes a sanitized report — pass/fail/blocked per
check with the image, adapter and `msb` versions, no credentials and no transcripts — to `AGENTBOX_CODEX_LIVE_REPORT`
(default `codex-live-results.json`). Exit code 0 means every check passed; 2 means skipped (not opted in). The ChatGPT
subscription sign-in is not covered here (tracked in #11). The live hub copies the records of the keys it runs, by name,
from the project's `hub.db` (`AGENTBOX_CODEX_LIVE_PROVISION_FROM`, default the `db` of `hub.config.json`), so
`login status` of the test hub agrees with the project hub for those keys (see the Pi check below).

## Live Pi check

`npm test` never needs a VM, a key or the network. To verify the Pi harness against the real thing — a real
`pi-acp` in a real microVM, driven over ACP and the hub MCP tools — run the opt-in live check:

    npm run cli -- login zai           # store the Z.ai key
    npm run cli -- login minimax       # store the MiniMax key
    AGENTBOX_PI_LIVE=1 npm run test:pi-live

It is written for issue #79. Pi reads the hub from its own `~/.pi/agent/mcp.json`, written when the VM is created, and
picks its starting model from `AGENT_MODEL`, so the check covers model selection as the plan sets it. Each
configuration (the Z.ai coding plan, MiniMax) runs on its own hub and VM with only its own store reference, so the two
results stand alone and neither can fall back to the other. With a small turn and time budget (one VM per
configuration, a few short tasks, one turn per task, minutes-long turn cap, idle stop on) it checks, per
configuration, that:

- the model the plan sets is what the Pi agent starts with, and its key works with the allowed host;
- a session opens over ACP and the model calls `list_agents`, sends a unique message to the human and finishes a
  small task whose commit is collected in the mirror;
- a task waiting on the human resumes after the idle stop (recording whether the session reopened or a fresh one
  fell back; the VM was down in between, so this is also a model request after a VM restart without interactive
  login), and a second task starts on a fresh session.

Pull-request creation is off (the live plan has no `github` section). The run needs operator-provisioned store
references (`AGENTBOX_PI_LIVE_STORE_ZAI`, default `zai`; `AGENTBOX_PI_LIVE_STORE_MINIMAX`, default `minimax`) and
writes a sanitized report — pass/fail/blocked per check and configuration with the image, adapter and `msb` versions, no
credentials and no transcripts — to `AGENTBOX_PI_LIVE_REPORT` (default `pi-live-results.json`). Exit code 0 means every
check passed; 2 means skipped (not opted in).

Each live hub starts with a fresh database, so before its setup check it copies the records of the keys it runs from the
project's `hub.db`, the one `npm run cli -- login` records into: names only, the values stay in `msb`, and only the keys
of that configuration, so it still stands alone. The source is `AGENTBOX_PI_LIVE_PROVISION_FROM=<hub.db>`, by default the
`db` of `hub.config.json`: so from a clean checkout, `npm run cli -- login zai` is all it takes, and the records the
test hub holds for those keys, the ones `login status` reads, are the project hub's. A BLOCKED setup check says how to
provision: run the `login` above in the checkout, or point `AGENTBOX_PI_LIVE_PROVISION_FROM` at a `hub.db` that has the
record.

## Runners

`"runner": "local"` runs an agent on this machine with your permissions and **no isolation**.
The hub approves every permission request once, so use `local` only for trusted tests.

## A real run, ending in a pull request

`npm run test:real-run` checks only its own plan. The real thing is opt-in: it spends a key, starts VMs and opens a draft
pull request on a repository you may push to.

    AGENTBOX_REAL_RUN=1 AGENTBOX_REAL_RUN_REPO=/path/to/your/project npm run test:real-run

It clones that repository (your checkout is only read), runs a coder and a reviewer of one harness in real VMs on one
small goal, and opens a draft PR from an `agentbox/*` branch once the review is done. Optional: `AGENTBOX_REAL_RUN_HARNESS`
(`claude`, `codex`, `kimi` or `pi`), `AGENTBOX_REAL_RUN_LOGIN` (a login from `npm run cli -- login` of that kind),
`AGENTBOX_REAL_RUN_SPEC` and `AGENTBOX_REAL_RUN_MINUTES`. It needs msb with the agentbox image, the key in msb's store and
`gh` signed in. What happened is written to `real-run-results.json` next to the hub database, never with a credential in it.
