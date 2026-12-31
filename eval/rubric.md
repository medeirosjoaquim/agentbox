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
