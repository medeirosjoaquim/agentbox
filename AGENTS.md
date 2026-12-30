# agentbox hub

Host process that runs coding agents (Claude Code, Codex, Kimi, Pi) in separate microVMs.
An orchestrator agent leads them through hub tools. The hub queues tasks, relays messages, moves commits and enforces limits. Setup and usage: `README.md`.

## Commands

    npm install
    npm run typecheck
    npm test                  # no VM, API key or network needed
    npm run cli -- status     # CLI; run without arguments for usage

Run `npm run typecheck` and `npm test` before every commit. CI (`.github/workflows/ci.yml`) runs both on every
pull request and on every push to `main`.

## Layout

| File | Responsibility |
|---|---|
| `hub/main.ts` | Wires everything together |
| `hub/config.ts` | Zod schema for `hub.config.json` |
| `hub/schema.sql`, `hub/store.ts` | SQLite; the only place that contains SQL |
| `hub/scheduler.ts` | Plain code that decides who runs next; prompts, retries, limits, idle stop |
| `hub/fleet.ts` | Spawns and removes agents while the hub runs |
| `hub/notify.ts` | Sends hub events to the orchestrator, or to the human if there is none |
| `hub/acp.ts` | ACP client: hub to agent, JSON-RPC over stdio |
| `hub/server.ts` | MCP server: agent to hub, the tools agents call |
| `hub/mcp.ts` | MCP server for the human's own client, over stdio. Never print to stdout here |
| `hub/agents.ts` | Per-agent commands and VM lifecycle through `msb` |
| `hub/secrets.ts` | References to keys in microsandbox's host secret store |
| `hub/login.ts` | One sign-in strategy per provider |
| `hub/tokens.ts` | In-memory hub tokens, one per agent |
| `hub/repo.ts` | Bare git mirror that relays commits |
| `hub/github.ts` | Opens PRs with the user's own `gh` login |
| `hub/image.ts` | Builds the VM image and loads it into microsandbox |
| `hub/operator.ts` | The human's commands to the running hub (spawn, inspect, steer, pause, retire) and their key check |
| `hub/cli.ts` | Human CLI; reads the database directly, sends commands to the hub through `operator.ts` |
| `template/Dockerfile` | Base VM image with pinned agent CLIs |
| `test/fake-agent.ts` | Scripted ACP agent; keywords in a task's spec select its behaviour |

## Code rules

- Node runs the TypeScript directly by stripping types. Use only erasable syntax: no enums, namespaces or
  constructor parameter properties. Import local files with the `.ts` extension.
- ESM only. Prefer Node built-ins; ask before adding a dependency.
- Pass external commands as argument arrays. Never build a shell string from config, task or agent input.
- There are no database migrations. After changing `schema.sql`, delete your local `hub.db*`.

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
- Approve agent permission requests once, never "always".

## Behaviour to preserve

- `cfg.agents` changes at runtime. Look agents up when needed; do not cache the list.
- Spawned agent names are never reused.
- An agent runs one turn at a time and owns at most one unfinished task.
- If a turn fails, its messages go back to unread and its task is retried up to `maxAttempts`.
- A new task gets a new session and branch. Later turns on that task reuse both.
- Every finished task has a `task/<id>` branch in the mirror, even when it made no commit.
- A `done` with uncommitted changes in the working tree is refused once. The next `done` goes through and tells the human and the orchestrator.

## Common changes

- **New agent kind:** add it to `KINDS` in `hub/agents.ts` and to the enum in `hub/config.ts`, then pin its CLI
  in `template/Dockerfile`. Check over ACP that it reports `mcpCapabilities.http`; if not, it needs a `setup`
  command like Pi's.
- **New hub tool:** register it in `toolsFor` in `hub/server.ts` (`leadTools` if only the orchestrator may use it) and cover it in `test/hub.test.ts`.
- **New `msb` flag:** confirm it with `msb <command> --help`. The CLI is beta and its flags change.

Tests use a stand-in `msb`. A pass does not prove that a real VM works, so say so when you change VM code.
