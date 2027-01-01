"""Optimizer providers on the CLIs vps1 runs: pi (Z.ai, GLM 5.4) and opencode (MiniMax). See #374.

Both are agent CLIs the operator has signed in to, so no key is ever in a file of ours: the provider starts the CLI
in the session workspace as a subprocess with the harness checkout as cwd, hands it the task prompt, and reads the
structured proposal back from `.autosaddler/session_output.json`, the contract every AutoSaddler provider uses.
The instruction file (AGENTS.md, written by the renderer) and the session context in the workspace are read by the
CLI itself; nothing else of the harness is configured. Usage is not reported by either CLI in a stable form, so a
session is priced as one session with unknown tokens (`usage_incomplete`), which the ledger records as such.
"""
from __future__ import annotations

import asyncio
import logging
import os
import subprocess
from collections.abc import Mapping, Sequence
from dataclasses import dataclass

from autosaddler.v3.core.domain import JsonValue
from autosaddler.v3.prompting.models import (
    SessionRequest,
    SessionResult,
    ToolCall,
    Usage,
)
from autosaddler.v3.providers.base import (
    AgentTransport,
    BaseAgentProvider,
    TransportOutcome,
    observe_usage,
)
from autosaddler.v3.providers.workspace_renderer import (
    CLAUDE_CAPABILITY_TO_TOOLS,
    RenderedSession,
    WorkspaceRenderer,
)

logger = logging.getLogger(__name__)

PI = "pi"
OPENCODE = "opencode"
PROVIDER_NAMES = (PI, OPENCODE)


@dataclass(frozen=True, slots=True)
class CliProviderConfig:
    """Settings of one CLI provider. `model` is left to the CLI's own default unless set; `executable` its command."""

    name: str
    executable: str
    model: str | None = None

    @classmethod
    def from_settings(cls, name: str, settings: Mapping[str, JsonValue]) -> CliProviderConfig:
        extra = sorted(set(settings) - {"model", "executable"})
        if extra:
            raise ValueError(f"Invalid keys at provider.settings for {name}: missing=[], extra={extra}")
        executable = settings.get("executable", name)
        model = settings.get("model")
        if not isinstance(executable, str) or not executable:
            raise TypeError("provider.settings.executable must be a non-empty string")
        if model is not None and (not isinstance(model, str) or not model):
            raise TypeError("provider.settings.model must be a non-empty string when given")
        return cls(name=name, executable=executable, model=model)


def cli_renderer(name: str) -> WorkspaceRenderer:
    """Both CLIs read AGENTS.md and their skills from the workspace; they edit files and run commands themselves."""
    return WorkspaceRenderer(
        provider=name,
        instruction_file="AGENTS.md",
        skill_directory=".agents/skills",
        capability_tools={capability: (capability,) for capability in CLAUDE_CAPABILITY_TO_TOOLS},
    )


def cli_runtime(name: str, executable: str) -> Mapping[str, JsonValue]:
    """The CLI's version, before a run is initialized: a missing or broken CLI is named here, not in a paid session."""
    try:
        result = subprocess.run([executable, "--version"], capture_output=True, text=True, check=True, timeout=10)
    except (OSError, subprocess.SubprocessError) as error:
        raise RuntimeError(f"{name} CLI is not runnable: {executable}") from error
    version = (result.stdout or result.stderr).strip()
    if not version:
        raise ValueError(f"{name} executable did not report a version")
    return {"schema_version": "autosaddler-provider-runtime/v1", "provider_type": name, "sdk": None, "cli": {"executable": executable, "version": version}}


class CliAgentProvider(BaseAgentProvider):
    def __init__(self, config: CliProviderConfig, *, transport: AgentTransport | None = None) -> None:
        super().__init__(cli_renderer(config.name), transport if transport is not None else CliTransport(config))


class CliTransport:
    """Runs one session: the CLI in the workspace, the task prompt on stdin, the proposal read from the output file."""

    def __init__(self, config: CliProviderConfig) -> None:
        self.config = config

    def command(self, session: RenderedSession, prompt: str) -> tuple[list[str], str | None]:
        """The command line, and the prompt: on stdin where the CLI reads it, else as its argument."""
        c = self.config
        if c.name == PI:
            return [c.executable, "-p", *(["--model", c.model] if c.model else [])], prompt  # print mode: the final answer on stdout
        if c.name == OPENCODE:
            # One turn. `--auto`: writing the output file is a permission the CLI would otherwise hold the turn for.
            # `--standalone`: its own server process for this session, so a wedged background service never holds it.
            return [c.executable, "run", "--auto", "--standalone", *(["--model", c.model] if c.model else []), prompt], None
        raise ValueError(f"Unknown CLI provider: {c.name}")

    def prompt(self, session: RenderedSession) -> str:
        # What the CLI does not pick up by itself: the task, and where the structured answer goes.
        return (
            f"{session.task_prompt.rstrip()}\n\n"
            "Read AGENTS.md and session_context.json in this directory first, for this session's context. "
            "Follow `.autosaddler/session_output_schema.json` and write the final JSON object to "
            "`.autosaddler/session_output.json` before you end. Print only a short confirmation."
        )

    async def run(self, session: RenderedSession, timeout_seconds: float) -> TransportOutcome:
        trace_root = (session.trace_dir or session.workspace / ".autosaddler") / f"{self.config.name}-session"
        trace_root.mkdir(parents=True, exist_ok=True)
        process: asyncio.subprocess.Process | None = None
        status = "failed"
        try:
            async with asyncio.timeout(timeout_seconds):
                with (trace_root / "stdout.log").open("wb") as out, (trace_root / "stderr.log").open("wb") as err:
                    command, on_stdin = self.command(session, self.prompt(session))
                    process = await asyncio.create_subprocess_exec(
                        *command,
                        cwd=session.workspace,
                        stdin=asyncio.subprocess.PIPE,
                        stdout=out,
                        stderr=err,
                        limit=4 * 1024 * 1024,
                        start_new_session=os.name == "posix",  # its own process group, so a timeout ends the CLI and its children
                    )
                    assert process.stdin is not None
                    if on_stdin is not None:
                        process.stdin.write(on_stdin.encode("utf-8"))
                        await process.stdin.drain()
                    process.stdin.close()
                    returncode = await process.wait()
            if returncode != 0:
                raise RuntimeError(f"{self.config.name} exited with status {returncode}; see {trace_root / 'stderr.log'}")
            if not session.output_path.exists():
                raise RuntimeError(f"{self.config.name} ended without writing {session.output_path.name}; see {trace_root / 'stdout.log'}")
            status = "completed"
            # Neither CLI reports token usage in a stable form: one session, tokens unknown, never free.
            # The proposal itself is the response: a session with nothing to show for it is retried, not accepted.
            response = session.output_path.read_text(encoding="utf-8")
            usage = Usage(role="optimizer", usage_incomplete=True)
            observe_usage(usage)  # streamed: the base class does not repeat it
            return TransportOutcome(raw_response=response, usage=(usage,), usage_streamed=True)
        except TimeoutError:
            status = "timeout"
            raise
        finally:
            await _stop(process)
            try:
                (trace_root / "export-manifest.json").write_text(
                    '{{"schema_version": "autosaddler-cli-trace-export/v1", "status": "{}", "session_id": "{}", "files": ["stdout.log", "stderr.log"], "sensitive": true}}\n'.format(status, session.session_id or ""),
                    encoding="utf-8",
                )
            except Exception:
                logger.warning("Failed to write the CLI trace export manifest", exc_info=True)


async def _stop(process: asyncio.subprocess.Process | None) -> None:
    if process is None or process.returncode is not None:
        return
    try:
        os.killpg(process.pid, 15) if os.name == "posix" else process.kill()
    except ProcessLookupError:
        return
    try:
        await asyncio.wait_for(process.wait(), 10)
    except TimeoutError:
        try:
            os.killpg(process.pid, 9) if os.name == "posix" else process.kill()
        except ProcessLookupError:
            pass


def build_cli_provider(*, ledger, settings: Mapping[str, JsonValue], name: str) -> CliAgentProvider:
    del ledger
    return CliAgentProvider(CliProviderConfig.from_settings(name, settings or {}))


def register_cli_providers(registry, *, names: Sequence[str] = PROVIDER_NAMES) -> None:
    """Adds `pi` and `opencode` to a registry's providers; see agentbox_scenario.cli for the entry point that uses it."""
    for name in names:
        registry.providers[name] = lambda *, ledger, settings, _name=name: build_cli_provider(ledger=ledger, settings=settings, name=_name)


def proposal_of(result: SessionResult) -> Mapping[str, JsonValue] | None:
    """The structured proposal of a finished session, or None when it did not produce one."""
    return result.structured_output if result.status == "completed" else None


void = (SessionRequest, ToolCall, observe_usage)
