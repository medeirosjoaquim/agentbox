"""Check an agentbox trace export with AutoSaddler's evidence builder.

Usage (from the agentbox checkout, AutoSaddler cloned read-only elsewhere):

    uv run --project /tmp/AutoSaddler --no-sync python tools/autosaddler/validate_export.py <export-dir> [--json out]

The export (`npm run cli -- export-traces <run> --out DIR`, hub/traces.ts) is copied into a throwaway AutoSaddler run
store, each case's normalized trace becomes the `trace` of an `Observation`, and Meta-ARE's evidence builder
(`MetaAREEvidenceBuilder`) is run over them as a training evaluation. That is the contract a scenario plugin for
agentbox will have to meet: a JSON object with `interactions` (a list), `usage` (an object) and `trace_digests`
(an object), whose digest matches the file. Prints one JSON line with what was accepted; exits 1 on a refusal.
Nothing here runs at hub time: it is a development tool of epic #370.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import shutil
import sys
import tempfile
from pathlib import Path

from autosaddler.v3.core.domain import ArtifactRef, Cost, Evaluation, Observation, sha256_digest
from autosaddler.v3.plugins.meta_are.evidence import MetaAREEvidenceBuilder
from autosaddler.v3.storage.local import LocalRunStore

TRACE_KIND = "agentbox-normalized-trace"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("export_dir", type=Path)
    parser.add_argument("--candidate", default="agentbox-baseline")
    parser.add_argument("--json", type=Path, help="also write the evidence document here")
    args = parser.parse_args()
    export = args.export_dir.resolve()
    # AutoSaddler's ids are content-derived; the candidate is named by the digest of its name.
    candidate_id = sha256_digest(args.candidate.encode())
    manifest = json.loads((export / "manifest.json").read_text(encoding="utf-8"))
    if manifest.get("format") != "agentbox-autosaddler-traces":
        print(json.dumps({"ok": False, "error": f"not an agentbox trace export: {manifest.get('format')}"}))
        return 1

    with tempfile.TemporaryDirectory(prefix="agentbox-traces-") as tmp:
        store = LocalRunStore(run_dir=Path(tmp), run_id="agentbox-export")
        for name in ("traces", "sessions"):
            if (export / name).is_dir():
                shutil.copytree(export / name, Path(tmp) / name)
        observations = []
        for case_id in manifest["cases"]:
            uri = f"traces/{case_id}.json"
            path = Path(tmp) / uri
            if not path.is_file():
                print(json.dumps({"ok": False, "error": f"{case_id}: no normalized trace at {uri}"}))
                return 1
            payload = path.read_bytes()
            trace = json.loads(payload)
            decision = trace.get("validation_decision")
            disposition = "success" if decision == "accepted" else "task_failure" if decision == "task_failure" else "invalid"
            score = 1.0 if disposition == "success" else 0.0 if disposition == "task_failure" else None
            observations.append(
                Observation.create(
                    candidate_id=candidate_id,
                    case_id=case_id,
                    split="train",
                    repetition=0,
                    disposition=disposition,
                    score=score,
                    evaluator_fingerprint="agentbox-trace-export/v1",
                    trace=ArtifactRef(uri=uri, kind=TRACE_KIND, sha256=sha256_digest(payload), bytes=len(payload)),
                    attempts=1,
                    cost=Cost(rollouts=1),
                )
            )
        # The evidence builder re-hashes each trace file: the digest above must be the file's.
        evaluation = Evaluation(
            evaluation_id=sha256_digest(f"{args.candidate}:{manifest['exported_at']}".encode()),
            candidate_id=candidate_id,
            split="train",
            purpose="train_before",
            iteration=0,
            requested_case_ids=tuple(manifest["cases"]),
            observations=tuple(observations),
            artifact_dir=ArtifactRef(uri="evaluations/agentbox-export", kind="evaluation-directory"),
        )
        evidence_ref = MetaAREEvidenceBuilder(store=store).build(evaluation)
        evidence = store.read_json(evidence_ref.uri)

    interactions = sum(len(r["interactions"]) for c in evidence["case_records"] for r in c["per_repetition"])
    digest_ok = all(r["trace_artifact"] and r["trace_artifact"]["sha256"] == "sha256:" + hashlib.sha256(
        (export / "traces" / f"{c['case_id']}.json").read_bytes()).hexdigest() for c in evidence["case_records"] for r in c["per_repetition"])
    result = {
        "ok": True,
        "schema_version": evidence["schema_version"],
        "cases": [c["case_id"] for c in evidence["case_records"]],
        "consistency": {c["case_id"]: c["consistency"] for c in evidence["case_records"]},
        "interactions": interactions,
        "agents": sorted({i["agent_id"] for c in evidence["case_records"] for r in c["per_repetition"] for i in r["interactions"]}),
        "digests_match": digest_ok,
    }
    if args.json:
        args.json.write_text(json.dumps(evidence, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(result))
    return 0 if digest_ok else 1


if __name__ == "__main__":
    sys.exit(main())
