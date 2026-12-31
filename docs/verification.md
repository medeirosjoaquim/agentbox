# What is verified where

Every claim in this documentation says its scope in the same sentence. This table sums them up. "Scripted" means the
scripted agent of `test/fake-agent.ts` and the stand-in `msb`: no model, no VM, no key, no network. "Real VMs" means a
microsandbox VM on this machine with a real harness. Nothing here says a provider accepted a sign-in unless the row
says so.

| What | Verified how | Where it is said |
|---|---|---|
| The hub: scheduling, mail, rooms, findings, claims, goal runs, limits, budgets, heartbeat, event sources, the operator route | Scripted, in `npm test` (offline) | every page; the behaviour pages say "scripted" where it matters |
| Starting a stopped VM to read a task's commits | Stand-in `msb` only | [git.md](git.md) |
| Urgent messages steered into a running turn | Scripted only; no built-in harness is known to support steering | [coordination.md](coordination.md), [communication.md](communication.md) |
| One-call live runs (`live`) | Scripted; the real harnesses were not run | [runs.md](runs.md) |
| GitHub event sources | A file-based `fake-ci` source; not run against GitHub | [event-sources.md](event-sources.md) |
| Comparing one agent with the team, the evaluation harness | Scripted (`--solver`); real harnesses need the image and stored keys | [comparison.md](comparison.md) |
| Isolation gate (egress, tokens, no secret in any artifact) | Real VMs, with a synthetic credential and a controlled endpoint; provider sign-ins untouched | [isolation.md](isolation.md) |
| VM lifecycle test | Never run against a real `msb` instance | [isolation.md](isolation.md) |
| Pi on Z.ai (`zai/glm-5.4`, Pi 1.12.0, msb 0.8.7) | Real VMs: answers and runs a hub task, with `api.z.ai` as its only host | [setup.md](setup.md) |
| Pi on MiniMax (`minimax/MiniMax-M4`) | Real VMs: reaches only `api.minimax.io`; no answer seen, the test account had used up its plan (HTTP 429) | [setup.md](setup.md) |
| Claude subscription sign-in, Claude Code harness | Opt-in live check exists; not recorded as passed here | [live-checks.md](live-checks.md) |
| Codex harness and the OpenAI key | Opt-in live check exists; not recorded as passed here | [live-checks.md](live-checks.md) |
| Kimi harness | Opt-in live check exists; `kimi --version` ran in the VM, but no task has been run with it | [live-checks.md](live-checks.md), [setup.md](setup.md) |
| Login storing half against the real `msb` secret store | Opt-in live check exists; not recorded as passed here | [live-checks.md](live-checks.md) |
| A real run ending in a draft pull request | Opt-in (`AGENTBOX_REAL_RUN=1`); it checks only its own plan | [comparison.md](comparison.md) |

If you run one of the live checks and it passes, update its row with the versions it reports.
