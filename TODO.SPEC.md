# TODO: improve the hub's multi-agent results

Written 29 December 2026. Ticked boxes are built and merged.

## Source and confidence

The requested article, <https://www.letta.com/blog/studying-swarm-architectures/>, was **not read**: the site
returned 403 and search found no post with that title. The findings below come from search summaries of
Letta's [Swarm Harnesses](https://www.letta.com/blog/swarm-harness/) (also 403) and
[The New Stack](https://thenewstack.io/letta-multi-model-swarm/) (also 403). The Anthropic point comes from a
[third-party dev.to post](https://dev.to/kirtivr/multi-agent-coordination-is-a-harness-problem-1ma6), which was read.

**First:** get the article text and check this plan against it.

## Reported findings

Letta's setup: one coordinator and four workers, each with its own context and git branch, with cross-agent
messaging and git-backed shared memory. vLLM decoding speedup after 6 hours:

| Setup | Speedup |
|---|---|
| Opus 5.5 coordinator, 2 Opus 5.5 + 2 Gemini 4 Carbon workers | 11.5% |
| All-Gemini swarm | 7.9% |
| All-Opus swarm | 7.7% |
| Single Opus 5.5 agent | 3.7% |

No token costs, repeat runs or variance were found, so treat the gaps as indicative.

agentbox already has the coordinator and workers shape, and `maxSpawned: 4` matches Letta's team size.

## Tasks, in order

Run `npm run typecheck` and `npm test` before each commit.

### 1. Mix models in the team

- [x] In `LEAD_RULES` (`hub/scheduler.ts`), tell the orchestrator to spread coders across different harnesses,
      not only the reviewer.
- [ ] Set a key for each harness in use (`npm run cli -- secret set <store>`).

Done when: a goal with two or more parallel tasks spawns coders on at least two harnesses.

Note: Gemini is not a built-in kind. It would need a `custom` harness.

### 2. Shared notes board

Workers now share only messages, dependency commits and task summaries. Each new task starts a fresh session.

- [x] Add a `notes` table in `hub/schema.sql`, with all SQL in `hub/store.ts`.
- [x] Register `note_add` and `note_list` for every agent in `toolsFor` (`hub/server.ts`).
- [x] List note titles in `taskPrompt` (`hub/scheduler.ts`).
- [x] Cap title length, body length and note count in code. The author comes from the bearer token.
- [x] Label notes as information from other agents, not orders.
- [x] Cover the tools and limits in `test/hub.test.ts`.
- [x] Delete the local `hub.db*` (there are no migrations).

Done when: a note added by one agent is listed in another agent's next task prompt.

### 3. Read messages mid-task

A busy worker gets mail only when its turn ends (up to `turnTimeoutMs`, 30 minutes), unless it calls `inbox`.

- [x] In `RULES` (`hub/scheduler.ts`), tell workers to call `inbox` between major steps and before `finish_task`.

Done when: the worker prompt contains the instruction.

### 4. Measure whether the team helps

- [x] Record harness, duration, turns and outcome per task.
- [x] Show them in `npm run cli -- status`.
- [ ] Run one goal with a single agent, then with the mixed team. Repeat more than once before drawing a
      conclusion.

Done when: the two setups can be compared on result quality, wall time and turns.

## Hold off

- **More than 4 workers.** The dev.to account of Anthropic's research says the share of merged PRs fell as
  teams grew from 10 to 80 agents.
- **Sharing unfinished commits between workers.** The hub collects commits only at `finish_task`. Change this
  only if real runs show workers blocked on it.

## Not verified

Tests use a stand-in `msb`. A passing run does not prove any of this works in a real VM.
