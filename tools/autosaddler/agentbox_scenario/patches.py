"""Emits the candidates' changes to the prompt pack as unified diffs that `git apply` accepts.

    uv run python -m agentbox_scenario.patches <run_dir> [--repo-root <repo>]

One patch per candidate under <run_dir>/patches/<candidate_id>.patch, with paths from the repository root, so from the
repository root `git apply --check tools/autosaddler/outputs/agentbox_fake/<run>/patches/<id>.patch` tells whether it
applies cleanly, and `git apply` writes it into tools/autosaddler/agentbox_scenario/prompt_pack/.
"""
from __future__ import annotations

import argparse
import difflib
import json
from pathlib import Path


def candidate_components(run_dir: Path) -> dict[str, dict[str, str]]:
    """candidate_id -> components, from the run's candidates/<id>/candidate.json files."""
    out: dict[str, dict[str, str]] = {}
    for path in sorted((run_dir / "candidates").glob("*/candidate.json")):
        try:
            components = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if isinstance(components, dict) and components:
            out[path.parent.name] = components
    return out


_PREFIX = "tools/autosaddler/agentbox_scenario/prompt_pack/"


def unified_patch(component: str, before: str, after: str) -> str:
    return "".join(difflib.unified_diff(before.splitlines(keepends=True), after.splitlines(keepends=True),
                                        fromfile=f"a/{_PREFIX}{component}", tofile=f"b/{_PREFIX}{component}"))


def export_patches(run_dir: Path, *, prompt_pack: Path, out: Path | None = None) -> list[Path]:
    """Writes one patch per candidate that changes anything; returns the patch files."""
    target = out or run_dir / "patches"
    target.mkdir(parents=True, exist_ok=True)
    written: list[Path] = []
    for candidate_id, components in candidate_components(run_dir).items():
        pieces = []
        for component, text in sorted(components.items()):
            baseline = prompt_pack / component
            before = baseline.read_text(encoding="utf-8") if baseline.exists() else ""
            if before != text:
                pieces.append(unified_patch(component, before, text))
        if pieces:
            patch = target / f"{candidate_id}.patch"
            patch.write_text("".join(pieces), encoding="utf-8")
            written.append(patch)
    return written


def main() -> None:
    parser = argparse.ArgumentParser(description="Export a run's candidate patches against the prompt pack")
    parser.add_argument("run_dir", type=Path)
    parser.add_argument("--repo-root", type=Path, default=Path(__file__).resolve().parents[3])
    args = parser.parse_args()
    pack = args.repo_root / "tools" / "autosaddler" / "agentbox_scenario" / "prompt_pack"
    for patch in export_patches(args.run_dir, prompt_pack=pack):
        print(patch)


if __name__ == "__main__":
    main()
