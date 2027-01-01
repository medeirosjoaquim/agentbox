# agentbox

Give a goal to an orchestrator agent. It splits the work, spawns coding agents in their own microVMs, hands out
tasks, has the results reviewed and reports back. Approved work becomes a draft PR.

    you <-> orchestrator (claude, codex, kimi or pi)
                 |  hub tools: spawn, assign, status, cancel, retry
                hub: queue, messages, limits, git, PRs
                 |
       coder-1   coder-2   reviewer-1 ...   (one microVM each)

The hub drives every agent over ACP (stdio). Agents talk back to it over MCP (HTTP).

## One hub with five doors

agentbox is one program, not several apps. `hub/main.ts` is the only long-running process: the scheduler, the store
(`hub.db`), the VMs, the git mirror, the meter and the limits. Everything else is a door into that hub over the same
database, so the CLI, your MCP client and the board always agree.

| door | what | who uses it |
|---|---|---|
| `npm start` (`hub/main.ts`) | the hub: scheduler, store, VMs, git mirror, meter, limits | runs on the host |
| agent MCP endpoint (`hub/server.ts`, HTTP) | the agent tools: tasks, mail, rooms, claims, finish | agents in VMs, each with its own token |
| `hub/mcp.ts` | the operator tools, as an MCP server over stdio | you, from any MCP client |
| `agentbox` (`hub/cli.ts`) or `agentbox` | the same operator route as text | you, in a terminal |
| board and activity (`hub/app.ts`) | two MCP App pages on the same tools | you |

Two doors look separate only because clients need it: MCP Apps binds one page to one tool, and MCP clients launch
servers over stdio. `eval/`, `scripts/` and `tools/autosaddler/` are separate on purpose: they start their own
throwaway hub and the hub itself stays dependency-free.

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
    agentbox ask "LOGIN GOAL"       # the goal the script understands
    sleep 8
    agentbox status                 # tasks "build" and "check", both done
    agentbox log                    # ends with: orchestrator-fake -> human: all 2 done
    kill %1; unset HUB_CONFIG

## Quick start with a real model

[docs/quickstart.md](docs/quickstart.md) takes a clean Ubuntu machine (Node 22.18+, git, Docker to build the image,
KVM for the VMs) to two agents working on one task. In short:

    npm install -g microsandbox && npm install && npm test
    agentbox login        # sign in to each harness in hub.config.json, or remove it there
    agentbox build
    npm start                   # creates the orchestrator's VM on first run

## OpenRouter

One key, any model by slug. The client is `hub/openrouter.ts` (no dependency: OpenRouter speaks the OpenAI
chat-completions API); models are listed at https://openrouter.ai/models.

    export OPENROUTER_API_KEY_FILE=~/.config/openrouter/key   # or OPENROUTER_API_KEY=...
    npm run openrouter:check -- --model anthropic/claude-opus-5.5 "Reply with the single word READY"

The check script prints the model, the answer, tokens and reported cost; exit code 2 means the key is missing.
Errors are typed: 401 invalid_key, 402 insufficient_credits, 429 rate_limited (honours Retry-After, retried),
5xx provider_error (retried once), empty_reply when the model returned no text. Tests: `node --test
test/openrouter.test.ts` (local fake server, no key or network). The key is never written to the repo or an event.

## The ten commands you use

`agentbox help` lists all commands with their options; your MCP client has the same ones as tools. Every command and
every tool, with its flags, is in the [reference](docs/tools.md). `agentbox` alone prints your page: what waits on
you, what is stuck, what is in flight, each with the command that acts on it.

| command | what |
|---|---|
| `npm start` | run the hub; Ctrl-C stops every agent's VM |
| `agentbox chat` or `ask "<goal>"` | talk to the orchestrator, or send it one message |
| `agentbox status` | the tasks, what each cost, and why one is not running |
| `agentbox board` | one read: unowned, claimed and stalled tasks, findings, notes, decisions |
| `agentbox add <role> "<title>" "<spec>"` | queue a task without the orchestrator |
| `agentbox send <agent> "<text>"` | guide one agent directly; it reads this before its next step |
| `agentbox cancel <id> "<reason>"` | stop an open task; what its agent committed is kept |
| `agentbox inbox` | replies, questions, PR links, failures |
| `agentbox run decide <run> "<answer>"` | answer a run's step that waits for you |
| `agentbox pr <id>` | push a finished task and open a PR with your own `gh` login |

The other commands: [running the team yourself](docs/operator.md), [secrets](docs/secrets.md), [budgets](docs/metering.md),
[event sources](docs/event-sources.md), [goal runs](docs/runs.md), [failures and recovery](docs/failures.md), `agentbox watch` for the live event stream.

## The agent runner

Every harness goes through one runner (`hub/runner.ts`, from Symphony's agent-runner contract): each turn is one
*attempt*, and the runner streams typed events into the hub's log (`npm run cli -- inspect`): `attempt_started`,
`turn_started`, `tool_call`, `token_usage`, `stall_warning`, `turn_ended` and `attempt_ended` with its reason.

- **Why an attempt ended** is mapped from what the hub saw: `stall_timeout` (no sign of life for `stallTimeoutMs`;
  the warning comes at `stallMs`), `worker_timeout` (the prompt ran out of `turnTimeoutMs`), `no_output` (the turn
  ended with nothing said and nothing done), `crashed`, `cancelled`, `turn_failed`, or `done`. The board's
  ATTEMPTS section shows each agent's last attempt with its elapsed time and tokens.
- **Tokens:** taken from the harness's usage reports (thread totals win over deltas). They feed the meter per attempt,
  unless the metering proxy already meters that agent.
- **Approval posture:** the runner answers the agent's permission requests, never a prompt. `runner.posture` is the
  default (`auto-approve-edit`: a workspace edit is approved once, a command is not) and `runner.byPattern` sets one
  per coordination pattern. `full` approves everything once; `manual` refuses everything and tells you once. The
  agent always goes on with a refusal, so nothing waits on you.

## Limits and safety

- **Agents are untrusted.** Everything from an agent (messages, summaries, commits) is data. An agent's identity comes
  from its bearer token, never from tool input; the orchestrator is an untrusted agent too, so limits are enforced in
  code, never only in its prompt. It cannot choose keys, hosts, VM size or runners.
- **Your authority stays yours.** `hub/mcp.ts` acts with it and is never reachable from a VM or the network. The hub
  listens on `127.0.0.1` only. Operator commands are accepted only with a key next to the database that your user
  alone can read.
- **Secrets never enter a VM.** The hub passes store references only; `msb` reads the values. A key is sent, over
  HTTPS, only to the `hosts` you list for it, and all other outbound traffic is denied except DNS, the hub and `allow`.
  Egress is deny-by-default; see [the isolation gate](docs/isolation.md) for what was checked on real VMs.
- **Your repository is only read.** Agents work on `task/<id>` branches of a mirror; the hub pushes only to
  `agentbox/*`, never with force, and never a `.github/` change without `--allow-workflows`.
- **Every turn is bounded.** `maxAttempts` per task, `maxTurnsPerHour` per agent, `turnTimeoutMs` per turn, and
  optional `limits` on a whole run (turns, minutes, cost) that pause it until you say go on:
  [limits and budgets](docs/runs.md). A cut-off turn is excused, and the hub stops the VM so no command keeps running.
- **Retries, stalls and slots follow one policy.** A failed task turn is retried after `retryBaseMs * 2^(attempt - 1)`,
  capped at `retryBackoffMs` (10 s, 20 s, 40 s by default); with `stallTimeoutMs` set, a turn silent that long is ended
  and its task retried the same way. Tasks are taken by `priority` (1 to 4, lowest first), then oldest first. Set
  `maxConcurrentTurns` or `maxConcurrentByRole` (as `{ reviewer: 1 }`) to bound how many tasks run at once: a task that
  finds no slot is requeued with the reason in the log and starts when one frees.
- **Cost is measured, never guessed free.** Every model call is recorded and priced; a model with no price counts as
  an unknown call, never as zero: [metering](docs/metering.md).
- **`runner: "local"` has no isolation.** It runs an agent on your machine with your permissions: tests only, never a
  default.
- **An AI reviewer is not a security check.** If your CI runs on PRs, it runs agent-written code as soon as the PR
  opens; limit which secrets those jobs can read.

## What is verified where

`npm test` proves the hub against a stand-in `msb` and a scripted agent; it proves nothing about real VMs. Each page
of the reference says its scope in the sentence where it makes a claim. The summary is
[docs/verification.md](docs/verification.md).

## Contents

| page | what it covers |
|---|---|
| [Quick start](docs/quickstart.md) | a first swarm on one machine, step by step |
| [What is verified where](docs/verification.md) | one table: verified on real VMs, or scripted only |
| [Setup, keys and the image](docs/setup.md) | Ubuntu setup, troubleshooting, more than one model, your project's tools |
| [Secrets](docs/secrets.md) | the store, `hosts`, login records, rotation |
| [Workflow policy](docs/workflow.md) | WORKFLOW.md in your repository: pattern, lanes, backoff, stall, prompt template, reloaded between ticks |
| [Coordination](docs/coordination.md) | claiming work, the pattern of a task, the orchestrator, heartbeat turns, clocks |
| [Communication](docs/communication.md) | notes, rooms, findings, mail, delivery mode and topology |
| [Human mirror](docs/mirror.md) | mirror channel posts to an Orca group chat, Slack or Discord as a one-line envelope |
| [Profiles](docs/profiles.md) | a mission and a way of working per agent |
| [Limits and goal runs](docs/runs.md) | run limits, budgets, multi-step runs, one-call live runs |
| [You and the hub](docs/operator.md) | the CLI, your own MCP client, the board and activity apps |
| [Reference: commands and tools](docs/tools.md) | every CLI command and MCP tool with its flags, checked against the code |
| [Budget and metering](docs/metering.md) | the verify budget, cost per task and per agent |
| [Git](docs/git.md) | how commits travel, pull requests |
| [Failures and recovery](docs/failures.md) | one table: each failure class, what the hub does, what you can do, what is never automatic; restart recovery |
| [Event sources](docs/event-sources.md) | GitHub releases and checks as events, rules |
| [Isolation](docs/isolation.md) | runners, the isolation gate, working on agentbox |
| [Live checks](docs/live-checks.md) | Claude Code, sign-in, Kimi, Codex and Pi against the real thing |
| [Comparing and evaluating](docs/comparison.md) | one agent against the team, the eval harness, AutoSaddler, a real run |
| [Lazy start and RESET](docs/lazy-start.md) | BUSREQ: create a member on demand; RESET: clear a member's state, idempotent |
| [Roadmap](docs/ROADMAP.md) | what is done and what remains |
| [Auth proxy spec](docs/auth-proxy.md) | a design spec for using Pi sign-ins from agent VMs |

## Working on agentbox

    npm run typecheck && npm test   # no VM, key or network needed

Code runs as TypeScript directly (erasable syntax only, ESM, no new dependencies without asking). The rules are in
[AGENTS.md](AGENTS.md); open work is in `TODO.SPEC.md`.
