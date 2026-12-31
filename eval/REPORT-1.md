# REPORT-1: coordination styles on the same tasks

First real use of the eval harness (#352, #357) and the communication metrics (#371). Four styles on one task set,
three repetitions each, on the stand-in msb with the scripted solver (#355). The owner's question: which style should
agentbox default to, and what does each cost.

## What was run, and what was not

- **Run**: the four configurations `eval/configs/{solo,pair,swarm,message-swarm}.json`, three repetitions each, on the
  stand-in msb, with the scripted solver, under the machine lock:

      npm run eval -- eval/configs/solo.json eval/configs/pair.json eval/configs/swarm.json eval/configs/message-swarm.json \
        --repetitions 3 --tasks sum-file,fizzbuzz,reverse,vowels,todo-cli,palindrome,api-and-docs,fix-and-test --solver

  The results directory of the run reported here is committed as `eval/reports/report-1/results/` (the JSON files;
  the hub databases are left out), so every number below can be checked with `node eval/report.ts` on it.
- **Not run, a deviation from the deliverable**: the full task set. The set has 33 tasks since #375 added 25 for the
  optimizer; the scripted solver solves the eight it was written for. On the other 25 it does nothing and the run
  waits out its budget (a first attempt took 666 s for 19 of 32), so they are left out (#434).
- **Not run**: real providers. No keys are stored on this machine, so no real harness was started.
- **Task set**: the eight original tasks: six small coding tasks with a hidden `check.sh`, two of them two-part
  (`api-and-docs`, `fix-and-test`), which become two tasks each when more than one agent is present (so 8 task checks
  per run, 10 tasks in the hub for the multi-agent styles).
- **Agents**: `eval/solver.ts`, an ACP agent that solves each task by name and commits only the solution's files. On an
  idle turn it claims (`task_claim`); in the message swarm it first `announce`s what it can do and `offer`s for the
  first unowned task on the board. It never writes a message on its own, stalls, or fails, so this run measures the
  **hub's** coordination cost per style, not a model's.
- **Styles**: solo (one coder, hub push); pair (coder and reviewer, claim routing, a `coordination: pattern: pair`
  block on every task so the hub queues a review for each); swarm (three coders, claim routing, `pattern: swarm`,
  `max_concurrency: 3`); message-swarm (the same, plus announce and offer before each claim).
- **Scoring**: `check.sh` on the worker's tree (for a two-part task on several workers, on a scratch tree with every
  owner's committed changes); the communication metrics from the event log (`eval/rubric.md`).
- **Cost** is empty (`-`): the stand-in runs no model, so no call reaches the metering proxy and nothing is priced.
  Tokens are 0 for the same reason. Wall time on the stand-in is process start and stop, not model time; it varies
  with the machine's load (swarm took 4.3 s in one run of this comparison and 6.8 s in another), so read differences
  under a few seconds as noise.

## Results

| configuration | runs | success | wall s | task turns per agent | cost usd | messages (direct) | room posts | communication |
|---|---|---|---|---|---|---|---|---|
| message-swarm | 3 | 100% | 9.0 ± 1.0 | 3.3 | - | 0.0 | 3.0 | 98.0 |
| pair | 3 | 100% | 15.2 ± 0.6 | 10.0 | - | 10.0 | 0.0 | 94.0 |
| solo | 3 | 100% | 4.6 ± 0.1 | 8.0 | - | 0.0 | 0.0 | 98.0 |
| swarm | 3 | 100% | 6.8 ± 1.9 | 3.3 | - | 0.0 | 0.0 | 98.0 |

## Communication metrics (mean over the repetitions; eval/rubric.md defines each)

| configuration | time to first claim (median / p90) | idle fraction (mean) | lead turns per task | messages per task (assignment, report, verdict, nudge, escalation, other) | stalls (unowned while idle, waiting on verdict, lead silent) | wasted (double claims, redone) | rework |
|---|---|---|---|---|---|---|---|
| message-swarm | 3.3 s / 4.2 s | 9% | 0.00 | 0.00 (0.00, 0.00, 0.00, 0.00, 0.00, 0.00) | 0.0, 0.0, 0.0 | 0.0, 0.0 | 0% |
| pair | 0.8 s / 10.7 s | 53% | 0.00 | 0.50 (0.00, 0.00, 0.00, 0.00, 10.00, 0.00) | 0.0, 0.0, 0.0 | 0.0, 0.0 | 0% |
| solo | 1.3 s / 1.8 s | 16% | 0.00 | 0.00 (0.00, 0.00, 0.00, 0.00, 0.00, 0.00) | 0.0, 0.0, 0.0 | 0.0, 0.0 | 0% |
| swarm | 2.2 s / 2.7 s | 14% | 0.00 | 0.00 (0.00, 0.00, 0.00, 0.00, 0.00, 0.00) | 0.0, 0.0, 0.0 | 0.0, 0.0 | 0% |

## Agents in run 1 (every turn started: the claim turn and the work turn of each task)

| configuration | agent | turns started | idle fraction |
|---|---|---|---|
| message-swarm | coder-1 | 6 | 9% |
| message-swarm | coder-2 | 6 | 8% |
| message-swarm | coder-3 | 8 | 11% |
| pair | coder-1 | 20 | 48% |
| pair | reviewer-1 | 20 | 57% |
| solo | coder-1 | 8 | 13% |
| swarm | coder-1 | 6 | 14% |
| swarm | coder-2 | 8 | 14% |
| swarm | coder-3 | 6 | 16% |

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
  coder-1[coder-1]
  coder-2[coder-2]
  coder-3[coder-3]
  room["coordination room: 3 post(s)"]
```

### pair

```mermaid
flowchart LR
  human[human]
  hub[hub]
  coder-1[coder-1]
  reviewer-1[reviewer-1]
  hub -- "10" --> human
```

### solo

No message in this run: no direct delivery and no coordination room post.

### swarm

No message in this run: no direct delivery and no coordination room post.


## What went wrong in each style

**Solo.** Nothing lost, nothing wasted: 8 tasks, 8 task turns, 8 claims, no message. One agent does the work in
sequence, so its wall time is the sum of the tasks; with a real model behind it that serial time is the model's, which
is where a solo run actually hurts. Here it is the fastest style only because a scripted turn costs process start.

**Pair.** Every task costs two work turns on the coder (the work, then a turn to read the verdict) and two on the
reviewer (the review, then a turn to read the result), so 10 task turns per agent for 10 tasks against 3.3 in the
swarm and 8 in solo; with the claim turns, 20 turns started per agent. Ten messages went to the human, one per
finished task and review: the hub's `alsoHuman` notices, which the metrics read as escalations (#433). Nothing
stalled and nothing was redone. This is the cost of a verifier on every task, and it is the style's design.

**Swarm (board-first claims).** Three agents, 3.3 task turns each, no message. The 10 tasks were claimed within about
two seconds of being queued and every agent stayed busy (idle 12 to 17%, the gaps between a `finish_task` and the
next claim). The one thing that went wrong was ours, before this run: the first version of the solver committed its
`setup.sh` debris (a buggy `math.js`, a `todo.json`) with `git add -A`, so a two-part task assembled from two trees
got the buggy file back and `fix-and-test` failed in every swarm run until the solver committed only its own files.
That is the "lost work in the merge" class of failure this report is for; the harness now assembles and checks a
merged tree, so a real agent doing the same would show (#434).

**Message swarm (announce and offer).** The same turns and claims as the swarm, plus three coordination room posts
(one announcement per agent; the hub de-duplicates a repeated one). The announcements and offers changed nothing here:
the scripted agents never differ in capability or load, so the hub's assignment by announcement always agreed with the
board claim. Their value needs real agents of different skills, or a stalled task an offer can take over; this run
cannot show that and does not claim to. The longer wall time of this run (9.0 s against the swarm's 6.8 s) is two more
tool calls per claim on a stand-in; it is within the load noise of this machine and not a finding.

## Recommendation, with the evidence

What these numbers support, with a scripted solver and no model in the loop:

1. **Board-first claims with a small swarm can be the default.** It passed every task in every run with no message,
   no stall and no rework, and used the fewest task turns per agent (3.3 against 8 for solo) for the same work. That
   it is also faster with real agents is an expectation, not a measurement here: with a model, three agents work in
   parallel while one works in series, and a claim turn costs one model call against a lead turn per task for push.
2. **Pair review on request, not by default.** Pair costs twice the work turns per task and a verdict message per
   task, for a verdict per task. Keep it for work that needs a verifier (the `coordination: pattern: pair` block on
   the task), not for every task.
3. **Keep announce and offer available, and do not require them.** They cost one post per agent here and changed
   nothing; their benefit needs real agents to show. Measure them with real harnesses before relying on them.
4. **Hub-routed push through a lead was not run here** (no lead among the scripted agents). The epic's premise
   (#370, the owner's observation of the 2026-12-30 run: the board with self-assignment merged about ten times as
   many pull requests per hour as lead-routed mail) is why the metrics penalise lead turns most; this report neither
   confirms nor measures that, and a push configuration with a scripted lead is the next run to add.

## Follow-ups opened by these runs

- #432: the stand-in msb has no `msb create`, so an agent's `env` never reaches it; the harness now sets `EVAL_STYLE`
  in its own process as a workaround, which works only because every agent of a run shares one style.
- #433: the communication metrics count the hub's routine completion notices (`task N done`, `alsoHuman`) as
  escalations, which is why pair shows 10: a notice about a finished task is not an escalation.
- #434: the scripted solver does not solve the 25-task set of #375, so the full set was not run; and a two-part task
  on the stand-in needs the harness's merged tree to be checked, which a real VM run gets from the mirror.

