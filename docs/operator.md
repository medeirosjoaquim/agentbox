# You and the hub: the CLI, your own MCP client, the apps

The same operator route as text and as tools. `npm run cli -- help` and the README list the same commands.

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

## Board and activity as apps

In an MCP client that supports MCP Apps, `board` and `activity` on your own MCP client also show a small page:
the board with its counts, the lead line, verify runs and the unowned, claimed and stalled tasks; the activity
feed with the newest 50 events, claims, merges and escalations, filterable by agent and lane. The page calls
the same tool for its data, so it shows what the text shows, and it asks again every 10 seconds or on Refresh:
a claim or a pull request shows up without restarting anything. Clients without MCP Apps get the text, as before.
`activity` takes `agent`, `lane` and `limit` (at most 200) and works while the hub is down.
