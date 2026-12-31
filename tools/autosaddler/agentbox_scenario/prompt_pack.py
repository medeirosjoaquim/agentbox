"""The session prompts. With the fake optimizer provider the answer comes from .autosaddler/fake_response.json that the
session writes into the workspace (as autosaddler's own fake scenario does): the diagnosis proposes the configured patch."""
from __future__ import annotations

from collections.abc import Mapping

from autosaddler.v3.core.domain import JsonValue, canonical_json
from autosaddler.v3.prompting.models import SessionSpec

from agentbox_scenario.settings import AgentboxSettings

SKILL = """---
name: agentbox-communication
description: "How agentbox's communication layer is shaped, and what a patch may change."
---

# The agentbox harness space

agentbox is a hub that runs coding agents in VMs and coordinates them through MCP tools. Its communication layer is
text the optimizer may change: the lead's system prompt (lead_system.md), the task spec template (task_spec_template.md),
the tool descriptions (tool_descriptions.md), the coordination defaults and the board's text format.

What loses time, from our runs: leads that hand out every task by mail while agents sit idle; specs that do not name
the files, the check and the meaning of done; agents that wait for a verdict nobody sends. Board self-assignment gave
about ten times the merges per hour of lead-routed mail, so a lead prompt should tell the lead to queue work on the
board and answer the human, not to assign tasks one by one.

A diagnosis names what the evidence shows and patches one or more components with complete replacement texts.
"""


def _object_schema(required: tuple[str, ...]) -> Mapping[str, JsonValue]:
    return {"type": "object", "required": list(required), "properties": {name: {} for name in required}, "additionalProperties": False}


class AgentboxPromptPack:
    def __init__(self, *, settings: AgentboxSettings) -> None:
        self.settings = settings

    def session(self, kind: str, context: Mapping[str, JsonValue]) -> SessionSpec:
        if kind == "evolve":
            candidate_ids = context.get("candidate_ids")
            if not isinstance(candidate_ids, list) or not candidate_ids:
                raise ValueError("Evolve context requires candidate_ids")
            response = {"schema_version": "autosaddler-evolution/v1", "parent_ids": [candidate_ids[0]], "component_sources": {},
                        "rationale": "Keep the only accepted candidate as the parent."}
            if "fixed_current_candidate_id" in context:
                response = {**response, "changed_paths": [], "donor_candidate_ids": []}
            schema = _object_schema(tuple(response))
        elif kind == "select":
            latest = context.get("latest_candidate_id")
            if not isinstance(latest, str):
                raise ValueError("Select context requires latest_candidate_id")
            response = {"schema_version": "autosaddler-selection/v1", "parent_candidate_ids": [latest], "reasoning": "Continue from the latest candidate."}
            schema = {**_object_schema(("schema_version", "parent_candidate_ids", "reasoning")), "properties": {
                **_object_schema(("schema_version", "parent_candidate_ids", "reasoning"))["properties"], "updates": {}}}
        elif kind == "diagnose_patch":
            response = {"schema_version": "autosaddler-diagnosis-patch/v1", "updates": dict(self.settings.fake_patch),
                        "diagnosis": "The lead prompt and the spec template do not say how work is handed out and what a spec must name."}
            schema = _object_schema(("schema_version", "updates", "diagnosis"))
        elif kind == "reflect":
            response = {"schema_version": "autosaddler-reflection/v1", "lessons": [
                {"scope": "component", "statement": "Naming the board and the spec's parts in the lead prompt matched every training case.",
                 "evidence_case_ids": context.get("train_case_ids", [])}]}
            schema = _object_schema(("schema_version", "lessons"))
        else:
            raise ValueError(f"Unknown agentbox session kind: {kind}")
        return SessionSpec(
            kind=kind, system_context="Use training evidence only and obey the structured output contract.",
            task_prompt=f"Execute the {kind} phase for the agentbox communication layer.",
            skills={"agentbox-communication": SKILL}, output_schema=schema,
            workspace_files={"session_context.json": canonical_json(context) + "\n", ".autosaddler/fake_response.json": canonical_json(response) + "\n"},
            capabilities=frozenset({"read_workspace", "edit_workspace", "load_skills"}),
        )
