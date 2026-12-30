# Roadmap: a human-controlled, durable multi-agent hub

State of issue #72 on `dev`, reviewed at 5b049e4 (2026-12-30). Each line names what is on `dev` now, the issues
that delivered it, and what is still open. The sections follow the implementation order of the issue.

## 1. Reliable communication first

- **Waits and in-flight mail are protected** (#56, #57). A task waits until the requested reply arrives; other mail
  does not release it. Mail a turn claimed is delivered again after a crash, under the same delivery id.
- **Replay and volume are bounded** (#58, #59). Hub commands with an operation id replay safely after a lost
  response and refuse conflicting reuse; completion events are sent once. Taskless messaging has an hourly cap,
  reply loops between two agents are stopped, and the inbox is taken in pages by count and bytes, in order.
- **Rooms, threads and mentions** (#62). Persistent rooms with scoped history sit alongside DMs; a mention wakes
  its recipient, the author is never woken by their own post.
- **Urgent peer updates** (#63): an urgent message is steered into a running turn where the harness allows it,
  otherwise it waits for the next turn; a burst is one delivery. The parent issue is still open; check what it
  still lists before closing it.

## 2. Direct control, profiles, visible health and blockers

- **Direct fleet control** (#60): the CLI and the human MCP server can spawn, pause, resume, drain, steer and
  remove agents, and cancel tasks.
- **Profiles** (#61): named personalities in `profiles`, given to an agent or a harness, independent of role.
  In the first prompt of a new session, and on the mail turn that resumes its task. The parent issue is still
  open; check what it still lists before closing it.
- **Health** (#66): per agent, the last activity and last progress are persisted and shown in `status`; a stall
  (no text or tool call while a prompt is open) is told to the human once per incident and told again when the
  agent is active again. Waiting, paused and sleeping agents are never called suspect.
- **Blockers** (#70): `status` says why a ready or waiting task cannot run and how to unblock it, with one
  notice when a task can start again.

## 3. Service bots, findings, heartbeats

- **Service bots** (#64): scoped bots read rooms through the bot endpoint with a durable cursor per task.
- **Findings** (#65): a thread or DM is promoted into a scoped finding; findings are searched by topic, run and
  task with a cap, listed in prompts as untrusted reports, and archived after `findingsRetentionDays` within
  `maxFindings`.
- **Heartbeat turns** (#67): per agent, `heartbeat: { intervalMinutes, purpose }` with quiet hours and a zone;
  due times are persisted, missed ticks coalesce, and a turn respects the hourly limit, the run budget, waits
  on the human and one turn at a time. A heartbeat that sends nothing notifies nobody.

## 4. Durable runs and recovery

- **Goal runs** (#68): a goal is planned as steps; runs, their waits and their state survive workers, waits and
  restarts, with `run` commands and an MCP tool to plan, revise and retry.
- **Pi Durable** (#69): recovery of a crashed worker behind the existing agent interface; a request is sent
  again with its id so nothing committed runs twice.
- **Collected work after a crash** (#55): a task given up on after a crash or timeout has its commits read from
  the stopped VM, which is started for the read and stopped again.

## 5. Measuring cost and quality

- **Run-wide limits** (#119, 2/2 of #71): one budget of turns and time for the whole run, with a persisted pause.
- **Timeline** (#118, 1/2 of #71): open. PR #154 adds a `timeline` of each hub run (dispatch, waits, delivery,
  retries, decisions, results, turns, with the lead and taskless activity) and `npm run cli -- timeline`.
- **Comparison with a single agent** (#46): open. The redacted run export (`run export`) exists on `dev`; the
  measurement itself is not done. Defaults are unchanged until it is.

## 6. Real VMs and providers

Real microVM lifecycle and Git relay (#73), VM isolation with MCP identity and egress rules (#75), live Claude
Code (#76) and live Kimi (#78) are merged, all opt-in and outside the offline suite. Still open: interruption and
restart recovery on real VMs (#74), live Codex (#77, PR #220), live Pi with Z.ai and MiniMax (#79), and a live
cross-provider multi-VM run (#80). The first real run on a real repository, including a pull request, is #45.

## The demonstration

Scripted: two agents on different harness kinds exchange messages with run and task references intact, a
review waits for the human across a hub restart, and a bot reads a room with a durable cursor; these are tests in
`test/hub.test.ts`. Not yet done as one scripted scenario: a worker posting a failed hypothesis, a peer changing
course and a test bot answering in the same thread, with an unrelated heartbeat leaving the wait intact, then
inspecting the branch, the timeline and the total work together. Not done at all on real VMs: that is #45 and
#80.

Baseline at review time: typecheck passes on `dev`; the scripted suite is run by the gate before a release.
