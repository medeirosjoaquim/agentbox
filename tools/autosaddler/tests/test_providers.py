"""The providers of #374: a pi or opencode CLI in the workspace returns a parseable proposal through AutoSaddler's
provider contract, and the agentbox CLI runs a diagnosis-patch cycle on them."""
from __future__ import annotations

import asyncio
import json
import os
import stat
from pathlib import Path

import pytest
import yaml
from autosaddler.v3.config.registry import default_registry
from autosaddler.v3.prompting.models import SessionRequest, SessionSpec
from autosaddler.v3.providers.workspace_renderer import RenderedSession

from agentbox_scenario.cli import main as agentbox_cli
from agentbox_scenario.providers import (
    OPENCODE,
    PI,
    CliAgentProvider,
    CliProviderConfig,
    CliTransport,
    cli_runtime,
    proposal_of,
    register_cli_providers,
)

HERE = Path(__file__).resolve().parents[1]
CONFIGS = HERE / "agentbox_scenario" / "configs"
REPO = HERE.parents[1]


def _fake_cli(path: Path, answer: dict, *, seen: list[str] | None = None, sleep: float = 0) -> Path:
    """A stand-in CLI: reads the prompt on stdin (or the argument), writes the answer where the schema says."""
    script = path / "cli"
    script.write_text(
        "#!/bin/sh\n"
        'if [ "$1" = "--version" ]; then echo "cli 1.2.3"; exit 0; fi\n'
        f"sleep {sleep}\n"
        'cat > "$PWD/.autosaddler/prompt-seen.txt"\n'
        '[ -s .autosaddler/prompt-seen.txt ] || echo "$@" > .autosaddler/prompt-seen.txt\n'
        'cat session_context.json > .autosaddler/context-seen.json\n'
        f"printf '%s\\n' '{json.dumps(answer)}' > .autosaddler/session_output.json\n"
        'echo "done"\n',
    )
    script.chmod(script.stat().st_mode | stat.S_IXUSR)
    return script


def _spec() -> SessionSpec:
    return SessionSpec(
        kind="diagnose_patch",
        system_context="Use training evidence only.",
        task_prompt="Diagnose the agentbox communication layer.",
        skills={},
        output_schema={"type": "object", "required": ["schema_version", "updates"], "properties": {"schema_version": {"type": "string"}, "updates": {"type": "object"}}},
        workspace_files={"session_context.json": '{"cases": []}\n'},
        capabilities=frozenset({"read_workspace", "edit_workspace"}),
    )


@pytest.mark.parametrize("name", [PI, OPENCODE])
def test_a_cli_session_returns_a_parseable_proposal(tmp_path: Path, name: str) -> None:
    answer = {"schema_version": "autosaddler-diagnosis-patch/v1", "updates": {"lead_system.md": "Put work on the board."}}
    cli = _fake_cli(tmp_path, answer)
    config = CliProviderConfig.from_settings(name, {"executable": str(cli), "model": "some/model"})
    assert cli_runtime(name, str(cli))["cli"]["version"] == "cli 1.2.3"
    provider = CliAgentProvider(config)
    observed: list[object] = []
    result = asyncio.run(provider.run(SessionRequest(session_id="s1", operation_id="o1", spec=_spec(), workspace=tmp_path / "work", timeout_seconds=30, usage_observer=observed.append)))
    assert result.status == "completed", result.error
    assert proposal_of(result) == answer
    assert result.cost.sessions == 1
    work = tmp_path / "work"
    # The CLI ran in the workspace, got the task and the context, and was asked for the output file.
    assert json.loads((work / ".autosaddler" / "context-seen.json").read_text()) == {"cases": []}
    assert "Diagnose the agentbox communication layer." in (work / ".autosaddler" / "prompt-seen.txt").read_text()
    assert ".autosaddler/session_output.json" in (work / ".autosaddler" / "prompt-seen.txt").read_text()
    assert (work / "AGENTS.md").exists()
    assert (work / ".autosaddler" / f"{name}-session" / "stdout.log").read_text().strip() == "done"
    assert json.loads((work / ".autosaddler" / f"{name}-session" / "export-manifest.json").read_text())["status"] == "completed"
    # Tokens are unknown, never free.
    assert [getattr(u, "usage_incomplete", None) for u in observed] == [True]


def test_settings_are_credential_free_and_strict() -> None:
    with pytest.raises(ValueError, match="extra=\\['api_key'\\]"):
        CliProviderConfig.from_settings(PI, {"api_key": "x"})
    with pytest.raises(TypeError, match="executable"):
        CliProviderConfig.from_settings(OPENCODE, {"executable": ""})
    assert CliProviderConfig.from_settings(PI, {}).executable == "pi"
    assert CliProviderConfig.from_settings(OPENCODE, {"model": "minimax/text"}).model == "minimax/text"


@pytest.mark.parametrize("name", [PI, OPENCODE])
def test_the_commands_of_each_cli(name: str) -> None:
    session = RenderedSession(provider=name, workspace=Path("."), task_prompt="t", system_context="", instruction_path=Path("AGENTS.md"),
                              skill_directory=Path(".agents/skills"), output_schema_path=Path("s"), output_path=Path("o"), allowed_tools=(), session_id="s", trace_dir=None)
    bare = CliProviderConfig(name=name, executable=name)
    with_model = CliProviderConfig(name=name, executable=name, model="m")
    assert CliTransport(bare).command(session, "PROMPT") == (([name, "-p"], "PROMPT") if name == PI else ([name, "run", "--auto", "--standalone", "PROMPT"], None))
    assert CliTransport(with_model).command(session, "PROMPT") == (([name, "-p", "--model", "m"], "PROMPT") if name == PI else ([name, "run", "--auto", "--standalone", "--model", "m", "PROMPT"], None))


def test_a_cli_that_fails_or_hangs_ends_the_session_with_the_reason(tmp_path: Path) -> None:
    work = tmp_path / "work"
    broken = _fake_cli(tmp_path, {})
    broken.write_text('#!/bin/sh\n[ "$1" = "--version" ] && { echo "cli 1"; exit 0; }\necho "no login" >&2\nexit 3\n')
    result = asyncio.run(CliAgentProvider(CliProviderConfig(name=PI, executable=str(broken))).run(SessionRequest(session_id="s1", operation_id="o1", spec=_spec(), workspace=work, timeout_seconds=30, usage_observer=None)))
    assert result.status == "failed"
    assert "exited with status 3" in result.error
    assert proposal_of(result) is None
    silent = tmp_path / "silent"
    silent.write_text('#!/bin/sh\n[ "$1" = "--version" ] && { echo "cli 1"; exit 0; }\nsleep 60 &\necho $! > sleepy.pid\nwait\n')
    silent.chmod(0o755)
    hung = asyncio.run(CliAgentProvider(CliProviderConfig(name=OPENCODE, executable=str(silent))).run(SessionRequest(session_id="s1", operation_id="o1", spec=_spec(), workspace=work, timeout_seconds=1, usage_observer=None)))
    assert hung.status == "timeout" and proposal_of(hung) is None
    asyncio.run(asyncio.sleep(0.5))
    # The stand-in and its `sleep` ended with the session: its own process group was killed as a whole.
    child = int((work / "sleepy.pid").read_text())
    with pytest.raises(ProcessLookupError):
        os.kill(child, 0)


@pytest.mark.parametrize("name", [PI, OPENCODE])
def test_the_agentbox_cli_runs_a_cycle_on_a_cli_provider(tmp_path: Path, capsys: pytest.CaptureFixture[str], name: str) -> None:
    raw = yaml.safe_load((CONFIGS / f"agentbox_{name}.yaml").read_text())
    assert raw["provider"]["type"] == name
    assert set(raw["provider"]["settings"]) <= {"model"}
    # The optimizer is the fake CLI here: it answers with the proposal the prompt pack laid out for the fake provider,
    # so the cycle is the real one (sessions, candidates, gate, development) with a stand-in for the model.
    raw["provider"]["settings"] = {"executable": str(_fake_cli(tmp_path, {}))}  # replaced below: the script reads the fake response itself
    (tmp_path / "cli").write_text(
        '#!/bin/sh\n[ "$1" = "--version" ] && { echo "cli 1"; exit 0; }\ncat > .autosaddler/prompt-seen.txt\n'
        'cp .autosaddler/fake_response.json .autosaddler/session_output.json\n')
    (tmp_path / "cli").chmod(0o755)
    raw["provider"]["settings"] = {"executable": str(tmp_path / "cli")}
    raw["storage"]["run_root"] = str(tmp_path / "runs")
    raw["scenario"]["settings"]["repo_root"] = str(REPO)
    config_file = tmp_path / f"agentbox_{name}.yaml"
    config_file.write_text(yaml.safe_dump(raw))
    agentbox_cli(["--config", str(config_file), "--run-id", f"smoke-{name}"])
    out = capsys.readouterr().out
    assert "development_score=1.000000" in out
    assert "selected_candidate_id=sha256:" in out
    # Every optimizer session of the cycle went through the CLI: its traces are in the run directory.
    traces = list((tmp_path / "runs" / f"smoke-{name}").rglob(f"{name}-session/export-manifest.json"))
    assert len(traces) >= 3  # diagnosis-patch, select, evolve
    assert all(json.loads(t.read_text())["status"] == "completed" for t in traces)


def test_the_registry_knows_both_providers() -> None:
    registry = default_registry()
    register_cli_providers(registry)
    for name in (PI, OPENCODE):
        provider = registry.resolve("providers", name)(ledger=None, settings={})
        assert isinstance(provider, CliAgentProvider)
    with pytest.raises(ValueError, match="api_key"):
        registry.resolve("providers", PI)(ledger=None, settings={"api_key": "x"})
