# Budget and metering: what a run may spend, and what it cost

## Verify budget

Test runs are a resource of the fleet, not of one agent. An agent asks with the `verify` tool (`command`), and the hub runs
it in the agent's own work directory, inside its VM, only while a token of the budget is free; the other requests wait
their turn and every request ends, with the exit code and output or ended by the hub after its timeout. `verify` is the
only tool that runs a command: nothing else in the hub starts a test suite for an agent.

    "verify": { "concurrency": 2, "timeoutMs": 600000 }

`concurrency` is how many runs the whole host allows at once (default: half the host's cores, at least 1) and `timeoutMs`
how long one run may take (default 10 minutes) before the hub ends it, by the PID it recorded, never by a process name.
`board` and `status` show `VERIFY RUNS: running / waiting (budget)`.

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
