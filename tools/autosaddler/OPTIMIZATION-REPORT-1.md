# Optimization cycle 1: the lead hands work out on the board, not by mail

Issue #376, part of epic #370. Run on vps1 on 2026-12-31 against dev 74cb9a2, with the agentbox scenario of
`tools/autosaddler` (AutoSaddler V3, `method: autosaddler`, gate `strict_improvement`, `full_on_accept`,
`best_on_development`). Optimizer provider: **pi (Z.ai, GLM 5.4)**, as the opencode background service was wedged on the
machine; three pi sessions per iteration (diagnose-patch, reflect, evolve), about 64 s of wall time for one iteration.
Named `OPTIMIZATION-REPORT-1.md` because `REPORT-1.md` is the coordination-pattern comparison of #355 (coder-spec);
this report does not depend on it and cites no numbers of it.

## Setup

- Harness space: the prompt pack (`tools/autosaddler/agentbox_scenario/prompt_pack/`), five components, each a mirror of
  a hub text (`index.json` names the source).
- Task set (`configs/agentbox_pi.yaml`): train `hand-out` (sum-file; phrases "board", "claim") and `spec-parts`
  (reverse; "files", "how to test", "done"); development `board-first` (fizzbuzz; "board", "finish_task") and
  `done-means` (vowels; "checkable", "done").
- Evaluator `dry`: alignment only, the share of a case's phrases present in the candidate's `lead_system.md` and
  `task_spec_template.md`. Solver mode and real harnesses were not run (see "Not run").
- Runs, kept under `tools/autosaddler/outputs/` (git-ignored): `agentbox_fake/baseline-fake-1`,
  `agentbox_pi/cycle-pi-1`, `agentbox_pi/cycle-pi-2it` (the new `configs/agentbox_pi_cycle.yaml`, `max_iterations: 2`).

## Scores

| Run | Candidate | Train (hand-out, spec-parts) | Dev (board-first, done-means) |
|---|---|---|---|
| fake baseline, fake provider | prompt pack as on dev | **0.75** (0.5 missing "claim"; 1.0) | **0.75** (1.0; 0.5 missing "checkable") |
| fake baseline, fake provider | the configured fake patch | 1.0 (1.0; 1.0) | 1.0 (1.0; 1.0) |
| pi cycle 1 (1 iteration) | as on dev (`862fd109`) | **0.75** (0.5 missing "claim"; 1.0) | **0.75** (1.0; 0.5 missing "checkable") |
| pi cycle 1 (1 iteration) | accepted (`4cc9dc2b`), lead_system.md | **1.0** (1.0; 1.0) | **0.75** (1.0; 0.5 missing "checkable") |
| pi cycle 1 (2 iterations) | accepted (`be7d29a6`), lead_system.md + task_spec_template.md | **1.0** (1.0; 1.0) | **0.75** (1.0; 0.5 missing "checkable") |
| pi cycle 1 (2 iterations), iteration 1 | evolution of `be7d29a6` | no patch: `no_training_failures` | not evaluated |

The gate is on training evidence, so the pi candidate was accepted (0.75 to 1.0 on train) and selected
(`best_on_development`: 0.75, tied with the baseline). **On the development split the cycle did not improve the score:
0.75 before, 0.75 after.** The epic's acceptance (an improvement on dev without lower task success) is not met by this
cycle; nothing lowered either.

## Failure patterns in the evidence

There were no real-run traces to read (see "Not run"), so the patterns come from the per-case evidence (score, missing
phrases) and the optimizer's diagnoses and reflections, kept in each run's `workspaces/.attempts/*/.autosaddler/session_output.json`.

1. **Lead-routed hand-out by mail** (train, `hand-out`). The lead prompt said "Tasks go to any free agent with the role,
   or to one agent if you set agent" and "After handing out work, end your turn", which reads as the lead assigning tasks
   one by one with `send_message` while agents wait; the word "claim" never appeared. The skill notes board
   self-assignment at about ten times the merges per hour of lead-routed mail. Patched in `lead_system.md`.
2. **"Done" without a check** (development, `done-means`, the phrase "checkable"). The spec template says "as something
   that can be checked", the rubric asks for "checkable". Never patched: after iteration 0 training has no failure left,
   so the diagnose step has nothing to work on (iteration 1: `no_training_failures`), and the development aggregate
   reaches the optimizer only as a reflection lesson, which the next diagnosis does not act on. This is a property of
   the task set and loop, not of the prompt: a training case that asks for a checkable "done" would let it be learned.
3. **Dependent tasks look unclaimable** (`lead_system.md`): "Dependent code needs depends_on" without saying when a
   dependent task can be claimed. Patched: "A dependent task can be claimed once its dependencies are done."
4. **Reviews assigned rather than claimed** (`lead_system.md`): "create a task with role reviewer" said nothing about
   who takes it. Patched: "and let a reviewer claim it."
5. **A spec that does not say who may take it** (`task_spec_template.md`): written "for a worker who has no other
   context" without the claim. Patched: written for the worker who claims it; an agent is named only when the task
   must go to that one.

## The proposed patches and the files they touch

| Candidate | Component | Hub source (per `index.json`) | Change |
|---|---|---|---|
| `be7d29a6` (selected, from `cycle-pi-2it`; `4cc9dc2b` is the same lead change from `cycle-pi-1`) | `lead_system.md` | `hub/scheduler.ts` `LEAD_RULES` | hand work out on the board, not by mail; end the turn after the tasks exist; a dependent task is claimable once its dependencies are done; a reviewer claims the review |
| same | `task_spec_template.md` | `hub/server.ts` `create_task` description | the spec is written for the agent that claims it; an agent is named only when the task must go to that one |

`reports/cycle-1-lead-board.patch` is the selected candidate's diff against the prompt pack.
`git apply --check tools/autosaddler/reports/cycle-1-lead-board.patch` from the repository root: **applies cleanly** on
dev 74cb9a2. The hub's own texts (`LEAD_RULES`, the `create_task` description) are changed by the patch's PR to match.

Rejected: nothing was rejected by the gate. The evolution step of iteration 1 proposed no change (one accepted parent,
no second parent to cross, no training failure to diagnose). The fake provider's run (`baseline-fake-1`) shows the loop
end to end with the configured patch (dev 1.0) and is not a finding about the prompt.

## Not run

- **Baseline with real VMs.** Blocked on this machine: `msb` and the image `agentbox:latest` are there, but no model key
  is recorded in the msb secret store (`npm run cli -- login status`: claude, anthropic, openai, kimi, minimax "not
  recorded"; zai "not recorded, Pi has it", which a VM cannot read). No turn was spent.
- **Solver mode** (`evaluator: solver`, the eval harness with the scripted solver, about a minute per case) was not
  used, so task success is not part of the scores above; the dry scores are prompt alignment only.
- The communication score of #371 was not read by the evaluator; with real harnesses it would be.

## What this says for the loop

- The train split should get a case like `done-means` (a checkable "done"), or the diagnose step should receive the
  development aggregate it is shown in reflection; today a development-only gap is never patched.
- One iteration is enough for a single-pattern task set; `max_iterations: 2` costs a second iteration that ends in
  `no_training_failures`.
