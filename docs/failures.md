# Failures and recovery

What the hub does when something fails, what you can do about it, and what it never does without you. The
classes and the recovery contract follow Symphony's failure model (SPEC 14 and 15, openai/symphony); the
behaviour is agentbox's own, with its board, claims and teams. Every row is in the code named in the last
column; `npm run cli -- page` names the intervention for whatever is stuck right now.

## The table

| Failure class | What the hub does | What you can do | Never done automatically | Where |
|---|---|---|---|---|
| **Tracker outage** (transport error, non-2xx, malformed payload, rate limit) | The tick logs the error and goes on; the next tick tries again. Open tasks are untouched. | Nothing, unless it repeats: check the tracker config and its credential (`npm run cli -- doctor`). | No task is failed, cancelled or reordered because the tracker was down. | `hub/tracker.ts` |
| **Agent crash** (the agent process exits, the turn errors) | The turn fails and is retried with backoff (`retryBaseMs * 2^(attempt - 1)`, capped at `retryBackoffMs`); after `maxAttempts` the task is `gave_up` and you are told once. A crash between attempts uses no attempt. | `retry_task <id>`, or read the agent's `last_error` in `status`. | A crashed turn never ends the task at once; work committed before the crash is kept on `hub/task/<id>`. | `hub/scheduler.ts` `onError`, `retryLater` |
| **Stall** (no sign of life for `stallMs`) | The agent is shown as `suspect` and told about once. With `stallTimeoutMs` set, the turn is stopped and the task retried with backoff, reading `stalled: no sign of life for N s`. Off by default. | `cancel <id> stuck` or `drain <agent>` from the page. | A silent turn is not stopped unless `stallTimeoutMs` says so. | `hub/scheduler.ts` `checkStall`, `hub/page.ts` |
| **Hook failure** (`before_run`, `after_create`, `after_run`, `before_remove`) | `before_run` fails the attempt, which is retried like a crash. The others are logged with their output truncated. Every hook has a timeout. | Fix the hook in the config or `WORKFLOW.md`; the next attempt runs it again. | A hook never hangs the hub, and its output never fills the log. | `hub/workspace.ts` |
| **Missing secret** (a key an agent needs is not stored) | Before anything listens: the hub refuses to start and names the key and the fix. While it runs: a login is recorded and the agent waits for it. | `npm run cli -- login <provider>`. | A secret value never enters a VM, a log or the database; the hub holds references only. | `hub/main.ts`, `hub/secrets.ts`, `hub/login.ts` |
| **Bad workflow** (`WORKFLOW.md` unreadable, unparseable, invalid) | The last good policy stays active, whole; the bad version is reported once. Reloaded between ticks, so a good edit applies without a restart. | Fix the file; the next tick applies it. | Nothing is half applied, and the hub does not restart itself. | `hub/workflow.ts` |
| **Conflict** (a task branch that does not merge into the base) | The `done` is refused with the files that conflict and how far behind the branch is; the agent is told to merge or rebase. | Nothing, unless it repeats: read the refusal in the task's events. | A conflicting branch is never merged, published or force-updated by the hub. | `hub/repo.ts` `mergeCheck` |
| **Quota** (a provider over quota or a sign-in broken; matched on the error text) | Every agent on that provider is paused for `quotaCooldownMs` (20 min by default), the open task is re-offered to another provider, and you are told once with `npm run cli -- resume <agent>`. The cool-off survives a restart and ends by itself; work nobody took comes back to the agent. | Wait, or resume the agent early. | No retry on the dry provider during its cool-off; the failing attempt costs the task nothing. | `hub/scheduler.ts` `providerFault` |
| **Agent gone** (removed from the config, or its harness gone after a restart) | At start, its open task is re-offered at once; while running, a claim with no live session and no turn is re-offered after `turnTimeoutMs`. The next owner is told where the work stands. | Add the agent back, or let the board hand the task on. | A task is never taken from a live agent, and a gone agent's workspace is not read. | `hub/recovery.ts`, `hub/scheduler.ts` `takeoverStale` |
| **Human wait** (a task waiting for your answer) | Nudged after `humanNudgeMs` (15 min), escalated after `humanEscalateMs` (60 min): re-offered to another agent, or parked with one notice naming the reply command. Your answer by message id ends the wait. | `npm run cli -- send <agent> --reply <id> <text>`, or reply from the page. | A human wait never times out by itself and counts as no attempt. | `hub/scheduler.ts` `nudgeHumanWaits`, `escalateHumanWaits` |
| **Over budget** (run limits: turns, cost, concurrency) | The agent is paused, told once with the command that raises the limit; a claim that finds no slot is requeued with the reason. | `npm run cli -- budget resume`, or raise the limits. | A run over its budget is not resumed, and an unknown cost is never taken as zero. | `hub/scheduler.ts`, `hub/ledger.ts` |
| **VM failure** (creation or setup fails, or never finishes) | At start the hub refuses and names the cause; while running, the agent gets no turn until its VM is set up and the log says so. | `npm run cli -- rm <agent>` and let it be made again, or restart the hub. | A half-made VM is never used for a turn. | `hub/main.ts`, `hub/scheduler.ts` |
| **Hub restart** (crash or deploy) | See below: every open task is resumed, re-offered or queued, each with its reason. | Nothing; read the summary the hub sends at start. | No open task is dropped, and no attempt is used by the restart. | `hub/recovery.ts` |

## Restart recovery

The hub keeps its board in its store, so a restart loses no task; what it does at start is reconcile every open
task with what its workspace holds and who is configured (`hub/recovery.ts`, called before the first tick):

- **Resumed.** A running or waiting task whose agent is still configured stays with it. For a local agent, the
  workspace is read at start: commits made but not yet collected are brought to `hub/task/<id>` before the first
  turn. An agent in a VM reads its workspace at its next turn. A task waiting for you keeps waiting.
- **Re-offered.** A task whose agent is gone from the config goes back to the board at once, with its branch and
  commit named; its old owner may not take it again without the lead.
- **Queued.** An open task nobody owns is on the board, as before.

Each gets one `recovery` event with its reason, and when anything was open the hub sends one summary to you
("Hub started: 2 tasks resumed in their workspaces, 1 re-offered (agent gone), 0 queued"). The tracker is polled
on the first tick, so an issue closed while the hub was down is reconciled then.

What a restart does **not** do, as in Symphony's model: retry timers, running sessions and live worker state are
not restored; a turn that was in flight counts as no attempt and is simply the next turn. Terminal workspaces need
no cleanup: a workspace is an agent's working directory, reused across tasks, and a finished task's work is its
branch, kept for its pull request. What is cleaned at start is the mail claims of dead turns (delivered again
under the same ids), leftover secret directories, and the records of spawned agents that are gone.

## Operator intervention points

- The page (`npm run cli -- page`, or `agentbox` alone): every stuck row carries its action as a tool call and a
  terminal command, and a line under the section names the intervention per failure class.
- `WORKFLOW.md`: most runtime settings, reloaded between ticks.
- The tracker: closing an issue ends its task at the next tick; a non-active state stops the session.
- `npm run cli -- resume|pause|drain <agent>`, `retry_task`, `cancel <id>`, `budget resume`.
- Restarting the hub, for a process that needs it; never as the way to apply a config or workflow change.

## Safety (SPEC 15)

agentbox is meant for a trusted operator with untrusted agents: everything an agent says is input, never
authority. The trust boundary is the VM (deny-by-default egress, one agent per VM, [isolation](isolation.md));
tracker credentials stay in the hub's process and are written to the tracker on the agent's behalf, never passed
into the VM. Workspace paths stay under the workspace root and are validated as such. Hooks are trusted
configuration: they run in the workspace with a timeout. What an agent may do is bounded by the limits above and
by the lead's and your approvals; nothing destructive is done on an agent's word alone.
