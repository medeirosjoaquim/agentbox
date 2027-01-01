# Comparing, evaluating and optimizing: one agent against the team

## Comparing one agent with the team

`scripts/compare-runs.ts` (for [#46](https://github.com/medeirosjoaquim/agentbox/issues/46)) runs one goal twice —
with a single agent and with the mixed team — and records the metrics TODO.SPEC.md asks for, so the two setups
can be compared on result quality, wall time and turns:

    npm run compare:runs -- [--runs 3] [--json out.json]

Both setups drive the real hub in-process with the scripted agent from `test/fake-agent.ts` (no VM, key or
network): solo is one agent implementing then verifying; team is the scripted orchestrator spawning a coder and
a reviewer. Each run records quality (1 when every step finished as scripted), wall time, turns, per-task status
and messages; with real harnesses the quality check is where a held-out evaluation plugs in. The run ends
nonzero unless every run of both setups had quality 1.

## Evaluation

`npm run eval -- eval/configs/<config>.json [more.json ...] [--tasks a,b] [--repetitions N]` measures agentbox runs on a
fixed task set: six small coding tasks with a hidden `check.sh` each and two two-part tasks under `eval/tasks/`, scored as
`eval/rubric.md` says (success, wall time, turns per agent, tokens and cost from the metering proxy, messages,
reassignments, human interventions). A configuration names the harness and model per role, the coordination pattern
(solo, pair, swarm), push or claim routing, who merges (lead or human) and the budgets; see `eval/configs/`. Every
repetition runs on a fresh hub and fresh repositories and writes `eval/results/<timestamp>/<config>/run-N.events.json`
(timeline and event log) and `run-N.metrics.json`; `summary.md` is a table of mean and spread per metric per
configuration. Real harnesses need the image and stored keys of a real hub; `--solver` runs the scripted solver
(`eval/solver.ts`) on the stand-in msb instead, which checks the harness and nothing about a model. The normal suite has a
smoke test of the harness with one task and one repetition.

The communication metrics of epic #370 are in `eval/metrics.ts`: from a run's event log alone, time to first claim, idle
fraction, lead turns per completed task, messages per task by kind, stalls, wasted work and rework rate, combined into a
`communication` score (0 to 100) with the weights in `eval/rubric.md`. Every run's `run-N.communication.json` holds them
and the summary table shows the score; `npm run eval -- --run <run-N.events.json>` scores a recorded run.

`npm run eval:real -- eval/configs/<config>.json [more.json ...] [--tasks a,b] [--hub-config hub.config.json]` runs a
configuration on the dev split of the task set against real providers and VMs. It refuses before any VM or provider
call when a key one of its harnesses reads is not stored by this hub (`npm run cli -- doctor` names them) and writes
under `eval/reports/`, with every report passed through the credential redaction. It spends real model turns.

## Optimizing the communication layer with AutoSaddler

The core of agentbox is inter-agent communication, so its text (the lead's system prompt, the task spec template, the tool
descriptions, the coordination defaults, the board's format) is treated as a harness that an optimizer may improve. Under
`tools/autosaddler/` lives `agentbox_scenario`, a plugin for [AutoSaddler](https://github.com/microsoft/AutoSaddler) V3
(entry point group `autosaddler.v3.scenarios`, name `agentbox_fake`): the harness space is the prompt pack
(`agentbox_scenario/prompt_pack/`, each file mirroring a repo source, named in its `index.json`); the evaluator scores
task success through the eval harness and prompt alignment against phrases each case says a good prompt must contain;
the evidence builder lists, per training case, the score and the phrases the candidate lacked; train and development cases
are disjoint. Python 3.13 runs in a uv venv there, never globally:

    cd tools/autosaddler
    uv sync --extra dev && uv run --extra dev pytest            # the plugin's tests, including a full cycle
    uv run python -m autosaddler.v3.cli --config agentbox_scenario/configs/agentbox_fake.yaml --run-id smoke-1
    uv run python -m agentbox_scenario.patches outputs/agentbox_fake/smoke-1

The smoke config uses the fake optimizer provider, whose diagnosis proposes the patch in the config's `fake_patch`; with
real keys the provider is pi or opencode (#374) and the evaluator `solver` runs the eval harness per case. `patches.py`
writes every candidate's changes as unified diffs from the repository root, so `git apply --check` tells whether one
applies cleanly to the prompt pack; nothing is merged automatically.

## A real run, ending in a pull request

`npm run test:real-run` checks only its own plan. The real thing is opt-in: it spends a key, starts VMs and opens a draft
pull request on a repository you may push to.

    AGENTBOX_REAL_RUN=1 AGENTBOX_REAL_RUN_REPO=/path/to/your/project npm run test:real-run

It clones that repository (your checkout is only read), runs a coder and a reviewer of one harness in real VMs on one
small goal, and opens a draft PR from an `agentbox/*` branch once the review is done. Optional: `AGENTBOX_REAL_RUN_HARNESS`
(`claude`, `codex`, `kimi` or `pi`), `AGENTBOX_REAL_RUN_LOGIN` (a login from `npm run cli -- login` of that kind),
`AGENTBOX_REAL_RUN_SPEC` and `AGENTBOX_REAL_RUN_MINUTES`. It needs msb with the agentbox image, the key in msb's store and
`gh` signed in. What happened is written to `real-run-results.json` next to the hub database, never with a credential in it.

## Other opt-in live checks

Two more checks spend real sign-ins and are not part of `npm test`. `npm run test:cross-provider-live` (as
`AGENTBOX_CROSS_PROVIDER_LIVE=1 npm run test:cross-provider-live`) runs a coder and a reviewer on two providers in real
VMs, a write and a review across `send_message`; it needs msb with the image and keys for both. `npm run test:chatgpt-plan`
checks that a Plus, Pro or Free ChatGPT sign-in is refused and a Business or Enterprise one passes; its first half runs
always, its second only as `AGENTBOX_CHATGPT_SIGNIN=1 npm run test:chatgpt-plan`, which needs a ChatGPT sign-in in Pi.
