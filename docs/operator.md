# You and the hub: the CLI, your own MCP client, the apps

The same operator route as text and as tools. `npm run cli -- help` lists the commands; the
[reference](tools.md) has every command and every tool with its flags.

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
    npm run cli -- claim coder-2 --lane 1     # claim a task for it, as its task_claim does
    npm run cli -- pr 7 --print              # push the branch and print the gh command, without opening the PR

With no command, `agentbox` prints your page: what waits on you, what is stuck or over quota, what is in
flight, each row with the command that acts on it. Teams have their own commands, `team charter|members|propose|vote|decisions`
and `veto`: see the reference.

These commands go to the running hub, which alone creates VMs, hands out tokens and starts turns. The hub
accepts them only with a key it writes next to its database, readable by your user alone: no agent in a VM has it,
and the agents' tokens are refused on that route. Without a running hub they say so and do nothing.

A pause is saved, so it outlives a hub restart. Mail to a paused agent waits and is delivered once when it
resumes. Pausing after a turn lets that turn end as it would have; pausing now cuts the turn off, and the task does
not count that as an attempt.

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
| `ask` | Send the orchestrator a goal, question or answer; `reply_to` answers one of its messages |
| `inbox` | Read its replies, PR links and failures; `wait_seconds` waits up to 50 s |
| `status` | Is the hub running, which agents exist, how tasks are going |
| `get_task` | One task in full, with its result |
| `add_task` | Queue a task directly, without the orchestrator; `agent` pins it to one agent |
| `retry_task` | Queue a failed task again |
| `open_pr` | Push a finished task and open a PR with your GitHub login |
| `spawn_agent` | Create an agent from a configured harness; with `wait`, once it is ready |
| `agents` | Every agent and what it is doing: waiting for its VM, idle, active, paused |
| `send_message` | Guide a member, a team, a channel or the whole cooperative directly, without the orchestrator (`member:<name>`, `team:<id\|name>`, `ch:<name>`, `coop:`, `human`) |
| `cancel_task` | Stop an open task; what its agent committed is kept |
| `claim` | Claim a task for an agent, as its own `task_claim` does: the oldest open task of its role with all dependencies done and no claim. Optional `label` and `lane` |
| `pause_agent` | Pause an agent: no new turn, its mail waits. `now` cuts off a running turn, excused |
| `resume_agent` | Resume it; the mail that waited is delivered once |
| `drain_agent` | Let an agent finish its turn, then pause it |
| `remove_agent` | Delete a spawned agent and its VM, once it is idle |
| `heartbeat` | `disable`, `enable`, `wake`, or `pause` for `minutes`: the agent's scheduled heartbeat turns |
| `finding_promote` | Promote an observation into a finding, as the human: `topic`, `body`, and the task or message it is about |
| `runs`, `get_run`, `decide_run`, `retry_run`, `cancel_run`, `export_run` | The goal runs: list, read one, answer a step, queue a failed step again, stop one, export one redacted |
| `board` | The same one read as the CLI: unowned, claimed and stalled tasks, findings, notes, decisions, roster, help |
| `activity` | What happened, newest first; filter by `agent` or `lane` |
| `inspect`, `replay` | The event log after a sequence number; the board as it was at one |
| `page` | Your page, as text: what waits on you, what is stuck, what is in flight, with the command for each |

Every tool with its arguments is in the [reference](tools.md). The client can also read the roster, the open help
requests, a task, a run, the notes and the findings as resources.

Good to know:

- Your client acts as you here. If it asks before using a tool, keep that on for `open_pr`.
- Each message is shown once. If `chat` is open too, whichever reads first gets it.
- If you move the agentbox folder or switch Node version, run step 1 again and replace the old entry.
- Not connecting? Run the printed `node ... mcp.ts` command yourself. It should wait silently; an error tells you
  what is wrong, usually in `hub.config.json`.

This is separate from the MCP server the hub offers to agents inside the VMs, which is set up for you.

## Watch: one live stream of everything

`npm run cli -- watch` is the front panel: every coordination event the hub records, in order, each with the event
log's sequence number, as it happens. `--kind task,turn` keeps kinds (a prefix matches: `task` is `task.created`
and `task.done`), `--member coder` one agent, `--task 3` one task, `--since 123` starts after a sequence you
already saw, `--ws` takes the WebSocket instead of server-sent events. A reconnecting client resumes exactly where
it stopped: nothing twice, nothing missing. The stream is read-only; commands stay on the CLI and your MCP client.

The same stream is on the hub at `GET /events` (server-sent events) and as a WebSocket on the same path, opened
with the hub's operator key (`Authorization: Bearer`, or `?key=` for a browser client). Your MCP client reads the
backlog as the resource `hub://events/<seq>`. The hub sends nothing while nothing happens.

## Board and activity as apps

In an MCP client that supports MCP Apps, `board` and `activity` on your own MCP client also show a small page:
the board with its counts, the lead line, verify runs and the unowned, claimed and stalled tasks; the activity
feed with the newest 50 events, claims, merges and escalations, filterable by agent and lane. The page calls
the same tool for its data, so it shows what the text shows, and it asks again every 10 seconds or on Refresh:
a claim or a pull request shows up without restarting anything. Clients without MCP Apps get the text, as before.
`activity` takes `agent`, `lane` and `limit` (at most 200) and works while the hub is down.
