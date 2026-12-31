# Dogfood 2: issue texts (GitHub #338, #339, #340)

## #338
### hub: a missing or unreachable repo path must fail fast and tell the human, not loop
Found while dogfooding agentbox's own hub on vps1 (2026-12-31). Branch from `origin/dev`, PR `--base dev`, hub tests against the stand-in msb included.
## What happened
`repo.path` pointed at a directory that did not exist. The orchestrator's VM booted, tried the mirror fetch, failed (`Command failed: git --git-dir .../repo.git ... fetch`), and repeated the same failing turn 30 times until the hourly turn limit paused it. The human saw nothing in the inbox.
## Wanted
- At `npm start` and at every `up`: validate `repo.path` (exists, is a git checkout, has the configured branch). Refuse to start the orchestrator with one clear message and the fix.
- A mirror fetch failure is reported to the human once (inbox) with the exact git error, and retried with backoff, not on every turn.
## Acceptance
- With a wrong `repo.path`, `npm start` exits non-zero with the path and the reason, no VM is created.
- With a repo that fails mid-run, the orchestrator gets one notice and does not burn its turns on the same error.

## #339
### orchestrator turn budget: default too low, and an error loop should not consume it
Found while dogfooding agentbox's own hub on vps1 (2026-12-31). Branch from `origin/dev`, PR `--base dev`, hub tests against the stand-in msb included.
## What happened
The orchestrator hit `maxTurnsPerHour` (default 30) in a few minutes while retrying a failing git fetch, and paused itself for the rest of the hour with work unassigned.
## Wanted
- Separate budgets for the orchestrator and spawned agents (an orchestrator coordinates many workers and legitimately turns more often); a higher default for the orchestrator (for example 120).
- A turn that ends in the same error as the previous one counts against a much smaller retry budget and triggers the backoff of the previous issue.
- The pause is reported to the human once, with the resume command.
## Acceptance
- Ten identical failures produce at most three retries and one human notice; the orchestrator is not paused for the hour.
- Tests cover both budgets.

## #340
### operator command: open a pull request from a finished task branch without a token in the VM
Found while dogfooding agentbox's own hub on vps1 (2026-12-31). Branch from `origin/dev`, PR `--base dev`, hub tests against the stand-in msb included.
## What happened
Workers commit to `task/<n>` branches in the hub's mirror; the VMs have no GitHub credentials (correct). There is no operator command to publish a finished task as a PR from the host, where the credentials are.
## Wanted
- `msb pr <task-id> [--base dev] [--title ..]`: pushes the task branch to the project's GitHub remote from the host and opens the PR using the host's `gh` login, or prints the exact commands if auto-open is off.
- Shown in `status` as `branch pushed / PR #n`.
## Acceptance
- A finished task with a GitHub remote configured produces a PR from the host with one command; without a remote it prints the push commands.

