"""The AutoSaddler CLI with the agentbox providers added.

    cd tools/autosaddler && uv run python -m agentbox_scenario.cli --config agentbox_scenario/configs/agentbox_pi.yaml --run-id smoke-pi

The same arguments as `python -m autosaddler.v3.cli`; the only difference is that `provider.type` may be `pi` or
`opencode` (#374). Nothing in the hub or the CLI of agentbox imports anything from here.
"""
from __future__ import annotations

import argparse
from pathlib import Path

from autosaddler.v3.config.registry import (
    build_runtime,
    default_registry,
    validate_run_id,
)
from autosaddler.v3.storage.local import LocalRunStore

from agentbox_scenario.providers import register_cli_providers


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description="Run an AutoSaddler V3 method with the agentbox scenario and providers")
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--run-id", required=True)
    parser.add_argument("--fork-from-run-id")
    parser.add_argument("--fork-through-sequence", type=int)
    arguments = parser.parse_args(argv)
    if (arguments.fork_from_run_id is None) != (arguments.fork_through_sequence is None):
        parser.error("--fork-from-run-id and --fork-through-sequence must be provided together")
    if arguments.fork_from_run_id is not None:
        try:
            validate_run_id(arguments.fork_from_run_id, "--fork-from-run-id")
        except ValueError as error:
            parser.error(str(error))
    registry = default_registry()
    register_cli_providers(registry)
    runtime = build_runtime(arguments.config, run_id=arguments.run_id, registry=registry)
    if arguments.fork_from_run_id is not None:
        source = LocalRunStore(run_dir=runtime.config.storage.run_root / arguments.fork_from_run_id, run_id=arguments.fork_from_run_id)
        runtime.store.fork_from(source, through_sequence=arguments.fork_through_sequence)
    result = runtime.orchestrator.run()
    print(f"method={runtime.recipe.method}")
    print(f"selected_candidate_id={result.selected_candidate_id}")
    print(f"development_score={result.development_score:.6f}")


if __name__ == "__main__":
    main()
