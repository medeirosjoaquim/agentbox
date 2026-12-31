# Eval rubric

One run = one configuration applied to the task set once. Every run gets the same tasks, each in a fresh repository made
by its `setup.sh`. A configuration says which agents there are (harness and model per role), how they coordinate
(`coordination.pattern`: solo, pair or swarm; `routing`: hub push or board claim), who merges (`merge`: lead or human)
and the budgets (turns and minutes per run; dollars are recorded from the metering proxy, not enforced here).

Per run, per task, from the hub's own records:

| Metric | Meaning | Source |
|---|---|---|
| success | `check.sh` of the task exits 0 on the collected work | run on the worker's tree after the run |
| wall_ms | from the first task posted to the last task ended, or the budget cut | task metrics |
| turns per agent | turns each agent spent, and the mean | `task_turns` |
| tokens, cost | in and out tokens and dollars of the model calls behind the metering proxy; 0 and "unpriced" without it | `llm_calls` |
| messages | mail and room messages the agents sent | `messages`, `room_messages` |
| reassignments | claims beyond the first on a task | event log (`dispatch`) |
| human interventions | hub decisions and operator commands during the run | event log (`decision`, operator) |

The summary gives the mean and the spread (population standard deviation) of each metric over the repetitions of a
configuration, and the success count over tasks. Nothing here grades the quality of a solution beyond `check.sh`: add a
stricter `check.sh` to a task rather than a score.

The scripted solver (`eval/solver.ts`) solves the tasks by name on the stand-in msb; it checks the harness, not a model.

## Communication metrics (#371, epic #370)

`eval/metrics.ts` computes these from the event log alone (`run-N.events.json`, or `Store.eventsAfter(0)`), so a run can be
scored long after its database is gone: `npm run eval -- --run eval/results/<stamp>/<config>/run-1.events.json` prints the
table and writes `run-1.metrics.json` next to the log; the harness writes it for every run and puts the score in the summary.

| Metric | Definition |
|---|---|
| time to first claim | per task, from its `queued by` event to its first claim or dispatch; median and p90 over the tasks claimed at all |
| idle fraction | per agent (only who takes turns): the share of its life, from its first to its last event, that is neither a turn (turn started to turn ended or failed) nor pending input (a delivery to it until its next turn starts); the mean and the max over agents |
| lead turns per completed task | the lead is the agent named, or the one that never took a task and turned the most; its turns started over completed tasks |
| messages per completed task | delivery events by what they are: to the lead (assignment), from an agent to the lead or the human about a task (report), a reply to a report (verdict), from the hub to an agent (nudge), from anyone to the human with no task or from the hub (escalation), the rest (other) |
| stalls | tasks whose unowned time (queued to claimed) overlaps an agent's idle time by more than five seconds; reports that got a verdict after a wait (an agent waiting on a verdict); tasks unowned while the lead itself was idle |
| wasted work | tasks claimed by two agents; tasks retried (still open after a turn, or requeued) |
| rework rate | completed tasks that needed a retry, over completed tasks |

The **communication score** is 100 minus the weighted parts, each scaled 0 to 1 by a bound and clamped at that bound:
time to first claim (a minute) 0.15, idle fraction 0.10, lead turns per task (two) 0.25, messages per task (ten) 0.15,
stalls (every task once) 0.20, wasted work (every task once) 0.10, rework rate 0.05. The weights and bounds are
`SCORE` in `eval/metrics.ts`. A one-second hand-off is not a stall; the threshold is five seconds.

## The task set and its splits (#375)

`eval/tasks/manifest.json` is data, not code: one entry per task of the set with its `id` (1 to 24, fixed), `name`,
`kind` (docs, test, fix, tools, board), `split` (`train` or `dev`: 16 and 8, every third id is dev) and whether it has
two parts. A configuration's `tasks` may be `all`, `train`, `dev` or a list of names. The eight tasks of #352 stay
usable by name and are in neither split.

Each run's `metrics.json` carries the `coordination` setting and the `merge` mode it ran under, and each task result
its `split`, so the same task can be compared across settings. The scripted solver solves every task of the set, so
`npm run eval -- eval/configs/example.json --tasks all --solver` checks the harness, not a model.
