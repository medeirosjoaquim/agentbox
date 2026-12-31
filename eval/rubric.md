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

## The task set and its splits (#375)

`eval/tasks/manifest.json` is data, not code: one entry per task of the set with its `id` (1 to 24, fixed), `name`,
`kind` (docs, test, fix, tools, board), `split` (`train` or `dev`: 16 and 8, every third id is dev) and whether it has
two parts. A configuration's `tasks` may be `all`, `train`, `dev` or a list of names. The eight tasks of #352 stay
usable by name and are in neither split.

Each run's `metrics.json` carries the `coordination` setting and the `merge` mode it ran under, and each task result
its `split`, so the same task can be compared across settings. The scripted solver solves every task of the set, so
`npm run eval -- eval/configs/example.json --tasks all --solver` checks the harness, not a model.
