"""Strict settings of the agentbox scenario: an exact key set, typed values, paths resolved against the config file."""
from __future__ import annotations

import re
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from autosaddler.v3.core.domain import canonical_json, sha256_digest

_CASE_ID = re.compile(r"[a-z0-9][a-z0-9-]*")
COMPONENT = re.compile(r"[a-z_]+\.md")
_KEYS = {"repo_root", "train_case_ids", "development_case_ids", "cases", "evaluator", "fake_patch"}


@dataclass(frozen=True, slots=True)
class CaseSpec:
    """One case: an eval task, the phrases a good lead prompt and spec template must contain, and its weight."""
    case_id: str
    task: str
    required_phrases: tuple[str, ...]

    def __post_init__(self) -> None:
        if not self.required_phrases:
            raise ValueError(f"Case {self.case_id} needs required_phrases")


@dataclass(frozen=True, slots=True)
class AgentboxSettings:
    repo_root: Path
    prompt_pack: Path
    baseline: Mapping[str, str]
    cases: Mapping[str, CaseSpec]
    train_case_ids: tuple[str, ...]
    development_case_ids: tuple[str, ...]
    evaluator: str  # "dry": prompt alignment only; "solver": the eval harness on the stand-in msb, plus alignment
    fake_patch: Mapping[str, str]  # component -> the text the fake optimizer proposes
    source_digest: str

    def case(self, case_id: str) -> CaseSpec:
        return self.cases[case_id]


def _type(value: Any, expected: type, where: str) -> None:
    if not isinstance(value, expected) or (expected is not float and isinstance(value, bool)):
        raise ValueError(f"{where} must be {expected.__name__}")


def parse_settings(settings: Mapping[str, Any], *, base_dir: Path) -> AgentboxSettings:
    extra = sorted(set(settings) - _KEYS)
    missing = sorted(_KEYS - set(settings))
    if extra or missing:
        raise ValueError(f"agentbox_fake settings: unexpected keys {extra}, missing keys {missing}")

    repo_root = (base_dir / str(settings["repo_root"])).resolve()
    pack = repo_root / "tools" / "autosaddler" / "agentbox_scenario" / "prompt_pack"
    if not pack.is_dir():
        raise ValueError(f"repo_root {repo_root} has no tools/autosaddler/agentbox_scenario/prompt_pack")
    baseline = {p.name: p.read_text(encoding="utf-8") for p in sorted(pack.glob("*.md"))}
    if not baseline:
        raise ValueError("the prompt pack is empty")

    raw_cases = settings["cases"]
    _type(raw_cases, dict, "cases")
    cases: dict[str, CaseSpec] = {}
    for case_id, spec in raw_cases.items():
        if not isinstance(case_id, str) or not _CASE_ID.fullmatch(case_id):
            raise ValueError(f"case id {case_id!r} must match {_CASE_ID.pattern}")
        if not isinstance(spec, dict) or set(spec) != {"task", "required_phrases"}:
            raise ValueError(f"case {case_id} must have exactly task and required_phrases")
        phrases = spec["required_phrases"]
        if not isinstance(phrases, list) or not all(isinstance(p, str) and p.strip() for p in phrases):
            raise ValueError(f"case {case_id} required_phrases must be non-empty strings")
        cases[case_id] = CaseSpec(case_id=case_id, task=str(spec["task"]), required_phrases=tuple(phrases))

    train, development = settings["train_case_ids"], settings["development_case_ids"]
    for name, ids in (("train_case_ids", train), ("development_case_ids", development)):
        _type(ids, list, name)
        if not ids:
            raise ValueError(f"{name} must not be empty")
        unknown = [i for i in ids if i not in cases]
        if unknown:
            raise ValueError(f"{name} names cases that do not exist: {unknown}")
    overlap = sorted(set(train) & set(development))
    if overlap:
        raise ValueError(f"train and development cases must be disjoint; shared: {overlap}")

    evaluator = settings["evaluator"]
    if evaluator not in ("dry", "solver"):
        raise ValueError("evaluator must be dry or solver")

    fake_patch = settings["fake_patch"]
    _type(fake_patch, dict, "fake_patch")
    for component, text in fake_patch.items():
        if component not in baseline:
            raise ValueError(f"fake_patch names {component!r}, which is not a prompt pack file")
        _type(text, str, f"fake_patch[{component}]")

    return AgentboxSettings(
        repo_root=repo_root,
        prompt_pack=pack,
        baseline=baseline,
        cases=cases,
        train_case_ids=tuple(train),
        development_case_ids=tuple(development),
        evaluator=evaluator,
        fake_patch=dict(fake_patch),
        source_digest=sha256_digest(canonical_json(baseline)),
    )
