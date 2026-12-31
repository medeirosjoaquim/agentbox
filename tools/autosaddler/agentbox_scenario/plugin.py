"""The scenario entry point (group autosaddler.v3.scenarios, name agentbox_fake)."""
from __future__ import annotations

from pathlib import Path

from autosaddler.v3.core.domain import Case, canonical_json, sha256_digest
from autosaddler.v3.core.ports import ScenarioComponents
from autosaddler.v3.harness.component_map import ComponentMapHarnessSpace
from autosaddler.v3.plugins.api import SCENARIO_PLUGIN_API_VERSION, ScenarioPlugin

from agentbox_scenario.evaluator import AgentboxEvaluator, AgentboxEvidenceBuilder
from agentbox_scenario.prompt_pack import AgentboxPromptPack
from agentbox_scenario.settings import parse_settings


def build(*, settings, base_dir: Path, run_dir: Path, store, ledger) -> ScenarioComponents:
    parsed = parse_settings(settings, base_dir=Path(base_dir))
    harness = ComponentMapHarnessSpace(baseline=parsed.baseline, store_root=run_dir / "candidates", materialization_root=run_dir / "materialized")
    return ScenarioComponents(
        name="agentbox_fake",
        version="1",
        harness_space=harness,
        evaluator=AgentboxEvaluator(settings=parsed, harness_space=harness, ledger=ledger),
        evidence_builder=AgentboxEvidenceBuilder(store),
        prompt_pack=AgentboxPromptPack(settings=parsed),
        train_cases=tuple(Case(case_id=c, split="train", payload={"task": parsed.case(c).task}) for c in parsed.train_case_ids),
        development_cases=tuple(Case(case_id=c, split="development", payload={"task": parsed.case(c).task}) for c in parsed.development_case_ids),
        required_capabilities=frozenset({"read_workspace", "edit_workspace", "load_skills"}),
        selection_session=True,
        resolved_entities={
            "resolved/sources/harness.json": {"type": "structured", "space": "component_map", "content_digest": parsed.source_digest,
                                              "components": {k: sha256_digest(v) for k, v in parsed.baseline.items()}},
            "resolved/sources/dataset.json": {"type": "agentbox-eval", "train_case_ids": list(parsed.train_case_ids),
                                              "development_case_ids": list(parsed.development_case_ids), "evaluator": parsed.evaluator},
            "resolved/prompts/lead_system.md": parsed.baseline.get("lead_system.md", ""),
            "resolved/prompts/task_spec_template.md": parsed.baseline.get("task_spec_template.md", ""),
            "resolved/prompts/evolve.md": "# Evolve\n\nSelect one accepted parent.\n",
            "resolved/prompts/diagnosis_patch.md": "# Diagnose and patch\n\nUse training evidence only.\n",
            "resolved/prompts/reflect.md": "# Reflect\n\nUse aggregate development feedback only.\n",
        },
    )


plugin = ScenarioPlugin(name="agentbox_fake", api_version=SCENARIO_PLUGIN_API_VERSION, factory=build)
void = (canonical_json,)
