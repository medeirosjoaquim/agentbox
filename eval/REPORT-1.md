# REPORT-1: coordination styles on the same tasks

First real use of the eval harness (#352, #357) and the communication metrics (#371). Four styles on one task set,
three repetitions each, on the stand-in msb with the scripted solver (#355). The owner's question: which style should
agentbox default to, and what does each cost.

## How it was run

    npm run eval -- eval/configs/solo.json eval/configs/pair.json eval/configs/swarm.json eval/configs/message-swarm.json \
      --repetitions 3 --tasks sum-file,fizzbuzz,reverse,vowels,todo-cli,palindrome,api-and-docs,fix-and-test --solver

- **Tasks**: the eight tasks the solver knows: six small coding tasks with a hidden `check.sh`, two of them two-part
  (`api-and-docs`, `fix-and-test`), which become two tasks when more than one agent is present. The 25-task set of #375
  is not solved by the scripted solver, so it is not in this report; with real harnesses, run the same command without
  the task list.
- **Agents**: `eval/solver.ts`, an ACP agent that solves each task by name and commits only the solution's files. It
  does what the style asks of it and nothing more: on an idle turn it claims (`task_claim`), and in the message swarm it
  first `announce`s what it can do and `offer`s for the first unowned task on the board. It never writes a message on
  its own, stalls, or fails, so this run measures the **hub's** coordination cost per style, not a model's.
- **Styles**: solo (one coder, hub push), pair (coder and reviewer, claim routing, a `coordination: pattern: pair`
  block on every task so the hub queues a review for each), swarm (three coders, claim routing, `pattern: swarm` with
  `max_concurrency: 3`), message-swarm (the same three coders, plus announce and offer before each claim).
- **Scoring**: `check.sh` on the worker's tree (for a two-part task on several workers, on a scratch tree with every
  owner's committed changes); the communication metrics from the event log (`eval/rubric.md`).
- Results of the run reported here: `eval/results/20261231T171610` (not committed; the tables below come from
  `node eval/report.ts` on it). The whole comparison takes about four minutes.

What the stand-in cannot show: a real agent's reading of the prompts, real model cost (tokens and dollars are 0 and
"unpriced" here: no metering proxy in the loop), and VM start and stop time.

## Results

| configuration | runs | success | wall s | turns per agent | messages (direct) | room posts | communication |
|---|---|---|---|---|---|---|---|
| message-swarm | 3 | 100% | 5.5 ± 0.2 | 3.3 | 0.0 | 3.0 | 98.0 |
| pair | 3 | 100% | 14.3 ± 0.2 | 10.0 | 10.0 | 0.0 | 94.0 |
| solo | 3 | 100% | 5.2 ± 0.2 | 8.0 | 0.0 | 0.0 | 98.0 |
| swarm | 3 | 100% | 5.4 ± 0.2 | 3.3 | 0.0 | 0.0 | 98.0 |

## Communication metrics (mean over the repetitions; eval/rubric.md defines each)

| configuration | time to first claim (median / p90) | idle fraction (mean) | lead turns per task | messages per task (assignment, report, verdict, nudge, escalation, other) | stalls (unowned while idle, waiting on verdict, lead silent) | wasted (double claims, redone) | rework |
|---|---|---|---|---|---|---|---|
| message-swarm | 2.0 s / 2.5 s | 13% | 0.00 | 0.00 (0.00, 0.00, 0.00, 0.00, 0.00, 0.00) | 0.0, 0.0, 0.0 | 0.0, 0.0 | 0% |
| pair | 0.8 s / 10.1 s | 53% | 0.00 | 0.50 (0.00, 0.00, 0.00, 0.00, 10.00, 0.00) | 0.0, 0.0, 0.0 | 0.0, 0.0 | 0% |
| solo | 1.5 s / 2.0 s | 16% | 0.00 | 0.00 (0.00, 0.00, 0.00, 0.00, 0.00, 0.00) | 0.0, 0.0, 0.0 | 0.0, 0.0 | 0% |
| swarm | 1.8 s / 2.2 s | 15% | 0.00 | 0.00 (0.00, 0.00, 0.00, 0.00, 0.00, 0.00) | 0.0, 0.0, 0.0 | 0.0, 0.0 | 0% |

## Agents in run 1

| configuration | agent | turns | idle fraction |
|---|---|---|---|
| message-swarm | coder-1 | 8 | 12% |
| message-swarm | coder-2 | 7 | 14% |
| message-swarm | coder-3 | 6 | 13% |
| pair | coder-1 | 20 | 48% |
| pair | reviewer-1 | 20 | 57% |
| solo | coder-1 | 8 | 15% |
| swarm | coder-1 | 6 | 12% |
| swarm | coder-2 | 6 | 17% |
| swarm | coder-3 | 8 | 17% |

## Tasks

| configuration | sum-file | fizzbuzz | reverse | vowels | todo-cli | palindrome | api-and-docs | fix-and-test |
|---|---|---|---|---|---|---|---|---|
| message-swarm | ok | ok | ok | ok | ok | ok | ok | ok |
| pair | ok | ok | ok | ok | ok | ok | ok | ok |
| solo | ok | ok | ok | ok | ok | ok | ok | ok |
| swarm | ok | ok | ok | ok | ok | ok | ok | ok |

## Message graphs (run 1)

Nodes are agents and the human; an edge is a direct message (from the event log) or a coordination room post (counted in the metrics); the label is how many.

### message-swarm

```mermaid
flowchart LR
  human[human]
  hub[hub]
  room["coordination room: 3 post(s)"]
```

### pair

```mermaid
flowchart LR
  human[human]
  hub[hub]
  hub -- "10" --> human
```

### solo

```mermaid
flowchart LR
  human[human]
  hub[hub]
```

### swarm

```mermaid
flowchart LR
  human[human]
  hub[hub]
```


## What went wrong in each style

**Solo.** Nothing lost, nothing wasted: 8 tasks, 8 turns, 8 claims, no message. It is also the slowest per agent: the
one agent serialises the work, so wall time is the sum of every task, and the time to first claim (1.5 s median) is
only the hub's own tick. With real agents that serial time is the model's, which is where a solo run actually hurts.

**Pair.** Every task costs two turns on the coder (the work, then a turn to read the verdict) and two on the reviewer
(the claim, then the review): 20 turns on each for 10 tasks, and the wall time is 2.7 times solo's, since each task
waits for its review before the next. Ten messages went to the human, one per finished task and review: the hub's
`alsoHuman` notices, which the metrics read as escalations. That is the cost of a verifier on every task, paid in
turns, and it is the style's design, not a fault; the metric counting routine notices as escalations is a fault of
the metric (#follow-up). Nothing stalled and nothing was redone.

**Swarm (board-first claims).** Three agents, 3.3 turns each, the same wall time as solo with the work spread: the
10 tasks were claimed within 2 s of being queued and every agent stayed busy (idle 12 to 17%, the gaps between a
`finish_task` and the next claim). No message at all. The one thing that went wrong was ours: the first version of the
solver committed its `setup.sh` debris (a buggy `math.js`, a `todo.json`) with `git add -A`, so a two-part task
assembled from two trees got the buggy file back; `fix-and-test` failed in every swarm run until the solver committed
only its own files. That is exactly the "lost work in the merge" class of failure the report is for, and a real agent
would hit it the same way; the harness now assembles and checks a merged tree, so it would show.

**Message swarm (announce and offer).** The same numbers as the swarm, plus three coordination room posts (one
announcement per agent, de-duplicated by the hub when repeated): the announcements and offers changed nothing here
because the scripted agents never differ in capability or load, so the hub's assignment by announcement always agreed
with the board claim. Its value shows only with real agents of different skills, or a stalled task an offer can take
over; this run cannot show that, and does not claim to.

## Recommendation, with the evidence

1. **Make board-first claims with a small swarm the default.** Same success as solo (100%), the same wall time as solo
   on the stand-in with the work spread over three agents, 3.3 turns per agent against solo's 8, no message, no stall,
   no rework (tables above). With real agents the serial cost of solo is model time, so the gap only grows. This is
   also what the owner's own data said (about ten times the merges per hour of lead-routed mail).
2. **Pair review on request, not by default.** Pair doubles the turns per task (20 per agent for 10 tasks against 3.3
   per agent in the swarm) and multiplies wall time by 2.7, and buys a verdict per task. Keep it for the work that
   needs a verifier (the `coordination: pattern: pair` block on the task), not for every task.
3. **Keep announce and offer available, and do not require them.** They cost one post per agent and nothing else here;
   their benefit (help for a stalled task, assignment by skill) needs real agents to show. Measure them in the next
   report with real harnesses.
4. **Drop lead-routed push for work that is on the board.** It was not run here (no lead among the scripted agents),
   but the owner's data and the metrics' reason for being both say the same: a lead turn per task is the bottleneck
   the communication score penalises most (weight 0.25).

## Follow-ups opened by these runs

- #432: the stand-in msb has no `msb create`, so an agent's `env` never reaches it; the harness now sets `EVAL_STYLE` in its
  own process as a workaround, which works only because every agent of a run shares one style.
- #433: the communication metrics count the hub's routine completion notices (`task N done`, `alsoHuman`) as escalations,
  which is why pair shows 10: a notice about a finished task is not an escalation.
- #434: the scripted solver needs the 25-task set of #375 solved by name before the optimizer's task set can be scored on
  the stand-in; and a two-part task on the stand-in needs the harness's merged tree to be checked, which a real VM
  run gets from the mirror.
