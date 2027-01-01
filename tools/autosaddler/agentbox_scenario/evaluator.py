"""The evaluator: task success from the eval harness (solver mode) and prompt alignment, and the evidence builder.

With the fake optimizer provider the agents are the eval harness's scripted solver, so the only thing a candidate
changes is the prompt text. A case therefore names the phrases a good lead prompt and spec template must contain;
alignment is the share of them found in the candidate's lead_system.md and task_spec_template.md. In solver mode the
score is 0.5 * task success (check.sh through the eval harness on the stand-in msb) + 0.5 * alignment; in dry mode
it is alignment alone. With real harnesses the same evaluator reads the communication score of #371 instead.
"""
from __future__ import annotations

import json
import tempfile
from collections.abc import Mapping, Sequence
from pathlib import Path

from autosaddler.v3.core.domain import (
    ArtifactRef,
    Cost,
    Evaluation,
    Observation,
    sha256_digest,
)
from autosaddler.v3.core.ports import EvaluationContext
from autosaddler.v3.harness.component_map import ComponentMapHarnessSpace

from agentbox_scenario.settings import AgentboxSettings

PROMPT_COMPONENTS = ("lead_system.md", "task_spec_template.md")


def alignment(components: Mapping[str, str], phrases: Sequence[str]) -> float:
    """The share of phrases present in the prompt components; a phrase that is missing is listed in the evidence."""
    if not phrases:
        return 0.0
    text = "\n".join(components.get(name, "") for name in PROMPT_COMPONENTS)
    return sum(1 for phrase in phrases if phrase in text) / len(phrases)


def missing_phrases(components: Mapping[str, str], phrases: Sequence[str]) -> list[str]:
    text = "\n".join(components.get(name, "") for name in PROMPT_COMPONENTS)
    return [phrase for phrase in phrases if phrase not in text]


def run_solver(settings: AgentboxSettings, task: str, work: Path) -> tuple[float | None, dict]:
    """Runs the eval harness once for one task with the scripted solver; returns task success (1, 0 or None) and the metrics."""
    import subprocess

    results = work / "eval-results"
    config = work / "eval-config.json"
    config.write_text(json.dumps({"name": "agentbox-case", "repetitions": 1, "tasks": task, "coordination": {"pattern": "solo", "routing": "claim"},
                                  "merge": "human", "roles": {"coder": {"harness": "custom", "model": None}}, "budget": {"turns": 10, "minutes": 5}}), encoding="utf-8")
    command = ["npm", "run", "eval", "--", str(config), "--tasks", task, "--repetitions", "1", "--solver"]
    try:
        done = subprocess.run(command, cwd=settings.repo_root, capture_output=True, text=True, timeout=300, check=False)
    except (OSError, subprocess.TimeoutExpired) as error:
        return None, {"error": str(error)}
    if done.returncode != 0:
        return None, {"error": done.stderr[-2000:]}
    metrics_files = sorted(results.glob("*/agentbox-case/run-1.metrics.json"))
    if not metrics_files:
        return None, {"error": "no run-1.metrics.json under the results"}
    metrics = json.loads(metrics_files[-1].read_text(encoding="utf-8"))
    return float(metrics["success"]) / max(1, len(metrics["tasks"])), {"metrics": metrics}


class AgentboxEvaluator:
    def __init__(self, *, settings: AgentboxSettings, harness_space: ComponentMapHarnessSpace, ledger) -> None:
        self.settings = settings
        self.harness_space = harness_space
        self.ledger = ledger
        self.fingerprint = f"agentbox-evaluator/v1:{settings.evaluator}:{settings.source_digest.removeprefix('sha256:')[:12]}"

    async def evaluate(self, candidate, cases, context: EvaluationContext) -> Evaluation:
        if not cases or any(case.split != context.split for case in cases):
            raise ValueError("agentbox evaluator cases must match EvaluationContext.split")
        materialized = self.harness_space.materialize(candidate, "evaluate")
        try:
            components = json.loads((materialized.root / "candidate.json").read_text(encoding="utf-8"))
        finally:
            materialized.release()
        observations: list[Observation] = []
        for case in cases:
            spec = self.settings.case(case.case_id)
            for repetition in range(context.repetitions):
                cached = context.attempt_sink.completed(candidate_id=candidate.candidate_id, case_id=case.case_id, repetition=repetition)
                if cached is not None:
                    observations.append(cached)
                    continue
                attempt_id, attempt_number = context.attempt_sink.start(candidate_id=candidate.candidate_id, case_id=case.case_id, repetition=repetition)
                success: float | None = None
                detail: dict = {}
                with tempfile.TemporaryDirectory(prefix="agentbox-eval-") as work:
                    if self.settings.evaluator == "solver":
                        self.ledger.record("rollout", f"{candidate.candidate_id}:{case.case_id}:{repetition}:harness")
                        success, detail = run_solver(self.settings, spec.task, Path(work))
                aligned = alignment(components, spec.required_phrases)
                score = aligned if success is None else 0.5 * success + 0.5 * aligned
                disposition = "success" if score >= 0.99 else "task_failure"
                if self.settings.evaluator == "solver" and success is None:
                    disposition, score = "execution_error", None
                observation = Observation.create(
                    candidate_id=candidate.candidate_id, case_id=case.case_id, split=case.split, repetition=repetition,
                    disposition=disposition, score=score, evaluator_fingerprint=self.fingerprint, attempts=attempt_number,
                    cost=Cost(rollouts=1 if self.settings.evaluator == "solver" else 0),
                    metadata={"alignment": aligned, "task_success": success, "missing_phrases": missing_phrases(components, spec.required_phrases), **detail},
                )
                context.attempt_sink.complete(attempt_id, observation, Cost(rollouts=1 if self.settings.evaluator == "solver" else 0))
                observations.append(observation)
        evaluation_id = sha256_digest(context.operation_id)
        prefix = {"train": "evaluations", "development": "quarantine/dev", "test": "post_optimization/test"}[context.split]
        return Evaluation(evaluation_id=evaluation_id, candidate_id=candidate.candidate_id, split=context.split, purpose=context.purpose,
                          iteration=context.iteration, requested_case_ids=tuple(case.case_id for case in cases), observations=tuple(observations),
                          artifact_dir=ArtifactRef(uri=f"{prefix}/{evaluation_id.removeprefix('sha256:')}", kind="evaluation-directory"))


class AgentboxEvidenceBuilder:
    """Training evidence: per case the score, the task result and what the prompt lacked, plus the traces of the runs."""

    def __init__(self, store) -> None:
        self.store = store

    def build(self, evaluation: Evaluation) -> ArtifactRef:
        if evaluation.split != "train":
            raise ValueError("Optimization evidence may be built from training evaluations only")
        evidence_id = sha256_digest(evaluation.evaluation_id)
        return self.store.write_json(
            f"evidence/{evidence_id.removeprefix('sha256:')}/evidence.json",
            {
                "schema_version": "agentbox-evidence/v1",
                "evaluation_id": evaluation.evaluation_id,
                "observations": [
                    {
                        "case_id": o.case_id, "disposition": o.disposition, "score": o.score, **dict(o.metadata),
                    }
                    for o in evaluation.observations
                ],
            },
            kind="training-evidence",
        )
