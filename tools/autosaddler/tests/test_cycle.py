"""The acceptance of #373: a diagnosis-patch cycle with fake agents and the fake optimizer provider completes, and the
candidates' patches apply cleanly to the prompt pack."""
from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

import yaml
from autosaddler.v3.config.registry import build_runtime
from autosaddler.v3.storage.local import LocalRunStore

from agentbox_scenario.patches import export_patches

HERE = Path(__file__).resolve().parents[1]
CONFIG = HERE / "agentbox_scenario" / "configs" / "agentbox_fake.yaml"
REPO = HERE.parents[1]


def test_a_diagnosis_patch_cycle_completes_and_its_patches_apply_cleanly(tmp_path: Path) -> None:
    raw = yaml.safe_load(CONFIG.read_text())
    raw["storage"]["run_root"] = str(tmp_path / "runs")
    config_file = tmp_path / "agentbox_fake.yaml"
    # Paths in the config are relative to the config file: keep repo_root absolute for the copy.
    raw["scenario"]["settings"]["repo_root"] = str(REPO)
    config_file.write_text(yaml.safe_dump(raw))
    runtime = build_runtime(config_file, run_id="cycle-1")
    result = runtime.orchestrator.run()
    # The baseline lacks the phrases; the fake optimizer's patch has them all, so it is accepted and wins on development.
    assert result.development_score == 1.0
    assert result.selected_candidate_id is not None
    store = LocalRunStore(run_dir=runtime.config.storage.run_root / "cycle-1", run_id="cycle-1")
    assert (store.run_dir / "result.json").exists()

    patches = export_patches(store.run_dir, prompt_pack=HERE / "agentbox_scenario" / "prompt_pack")
    assert [p.name for p in patches] == [f"{result.selected_candidate_id.removeprefix('sha256:')}.patch"]
    # A clean apply: against a scratch git repository holding the prompt pack at the same paths.
    scratch = tmp_path / "scratch"
    pack = scratch / "tools" / "autosaddler" / "agentbox_scenario" / "prompt_pack"
    shutil.copytree(HERE / "agentbox_scenario" / "prompt_pack", pack)
    subprocess.run(["git", "init", "-q"], cwd=scratch, check=True)
    subprocess.run(["git", "add", "-A"], cwd=scratch, check=True)
    for patch in patches:
        subprocess.run(["git", "apply", "--check", str(patch)], cwd=scratch, check=True)
        subprocess.run(["git", "apply", str(patch)], cwd=scratch, check=True)
    for phrase in ("board", "claim", "files", "how to test", "done"):
        assert phrase in (pack / "lead_system.md").read_text() + (pack / "task_spec_template.md").read_text()
    # The evidence names what the baseline lacked, per training case.
    evidence = next((store.run_dir / "evidence").glob("*/evidence.json"))
    observations = __import__("json").loads(evidence.read_text())["observations"]
    assert {o["case_id"] for o in observations} == {"hand-out", "spec-parts"}
    assert all("missing_phrases" in o for o in observations)
