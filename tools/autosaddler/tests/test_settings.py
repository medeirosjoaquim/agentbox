from __future__ import annotations

import copy
from pathlib import Path

import pytest
import yaml

from agentbox_scenario.evaluator import alignment, missing_phrases
from agentbox_scenario.settings import parse_settings

HERE = Path(__file__).resolve().parents[1]  # tools/autosaddler
REPO = HERE.parents[1]
CONFIG = HERE / "agentbox_scenario" / "configs" / "agentbox_fake.yaml"


def settings() -> dict:
    return copy.deepcopy(yaml.safe_load(CONFIG.read_text())["scenario"]["settings"])


def test_the_smoke_config_parses_with_disjoint_splits_and_a_complete_prompt_pack() -> None:
    parsed = parse_settings(settings(), base_dir=CONFIG.parent)
    assert parsed.repo_root == REPO
    assert parsed.evaluator == "dry"
    assert set(parsed.train_case_ids).isdisjoint(parsed.development_case_ids)
    assert set(parsed.baseline) == {"lead_system.md", "worker_rules.md", "task_spec_template.md", "tool_descriptions.md", "coordination_defaults.md"}
    assert set(parsed.fake_patch) <= set(parsed.baseline)
    assert parsed.source_digest.startswith("sha256:")


@pytest.mark.parametrize(
    "mutate, message",
    [
        (lambda s: s.pop("evaluator"), "missing keys"),
        (lambda s: s.update(extra=1), "unexpected keys"),
        (lambda s: s.update(train_case_ids=["board-first"]), "do not exist|disjoint"),
        (lambda s: s.update(development_case_ids=["hand-out"]), "disjoint"),
        (lambda s: s.update(evaluator="real"), "evaluator must be dry or solver"),
        (lambda s: s["fake_patch"].update({"nope.md": "x"}), "not a prompt pack file"),
        (lambda s: s["cases"]["hand-out"].update(required_phrases=[]), "required_phrases"),
        (lambda s: s["cases"]["hand-out"].update(weight=1), "exactly task and required_phrases"),
        (lambda s: s.update(repo_root="/nonexistent"), "has no tools/autosaddler"),
    ],
)
def test_bad_settings_are_refused_before_any_evaluation(mutate, message: str) -> None:
    s = settings()
    mutate(s)
    with pytest.raises(ValueError, match=message):
        parse_settings(s, base_dir=CONFIG.parent)


def test_alignment_counts_the_phrases_of_the_prompt_components_only() -> None:
    components = {"lead_system.md": "Put work on the board and let agents claim it.", "task_spec_template.md": "Name the files and how to test.", "worker_rules.md": "done"}
    assert alignment(components, ["board", "claim", "files", "how to test", "done"]) == 0.8
    assert missing_phrases(components, ["board", "done"]) == ["done"]  # worker_rules.md is not a prompt component
