# Limits and goal runs

What bounds a run, how a goal with several steps is carried along, and what a live run is.

## Limits for the whole run

`maxTurnsPerHour` limits each agent on its own; the orchestrator, which coordinates many workers and so turns more
often, has `orchestratorMaxTurnsPerHour` (default 120, against 30). A taskless turn that fails with the same error as
the turn before is a retry, not work: it does not count against the hourly budget, it backs off, and after
`maxErrorRetries` (default 3) such turns in a row the agent is paused and you are told once, with
`npm run cli -- resume <agent>`. A task that keeps failing is bounded by its own attempts, as before. To cap what a run
may spend over every agent, the lead included, set `limits` in the config:

    "limits": { "turns": 200, "minutes": 120, "cost": 10 }

Leave any of the three out for no such limit. `cost` is spent by the model calls the meter records ([metering.md](metering.md)): when the
priced calls of a run reach it, the run is paused with `cost limit` as the reason. A turn is taken from the budget only when an agent has one to
do, so idle agents cost nothing. When a limit is reached, the run is paused: no agent gets a turn, the human is told
once, and the pause is saved, so it outlives a hub restart. You decide what happens next:

    npm run cli -- budget                                  # turns and time used against the limits
    npm run cli -- budget limits --turns 300 --minutes 60   # raise or lower them; what you leave out stays
    npm run cli -- budget resume                           # let it go on
    npm run cli -- budget new                              # end this run; the next turn opens one with a fresh budget

The lead sees the same budget as `budget` in `status`.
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
