#!/usr/bin/env python3
"""Validate the adapter registry mirror against the rules the JSON Schema
cannot express on its own (contract section 9).

Usage: python3 integrations/_template/validate_registry.py [registry.json]

Checks, all deterministic:
- every host's core_id names a core already in the registry, and every
  semantic-ownership entry names an existing core exactly once;
- the declared capability level equals the level derived from
  adapter_implemented (connection is the gate: not connected is L0);
- L3 and the two safety fields carry probe evidence, and a safety field
  claimed true names the write forms it was tested on;
- a host whose plugin_name differs from canonical_plugin_name carries a
  registered plugin_name_mismatch gap;
- a host capability the adapter has not implemented, for the two safety
  fields, is a registered time-boxed gap (deadline may be null only while
  the registry awaits bootstrap approval);
- exceptions last at most 30 days per term, renewals past two need the
  Owner (recorded in approved_by), and every exception names a host;
- while status is effective, the bootstrap approval and extraction
  deadline are recorded and gap deadlines are set.

This is the schema-batch validator only. Claim-time reuse-declaration
checks and CI admission wiring are later batches and are not done here.
"""
from __future__ import annotations

import json
import sys
from datetime import date, datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
DEFAULT_REGISTRY = ROOT / "config" / "adapter-registry.json"

SAFETY_FIELDS = ("block_write_outside_write_set", "block_local_memory_write")
L3_FIELDS = (
    "inject_context",
    "deny_tool",
    "auto_call_mcp",
    "read_session_record",
    "block_write_outside_write_set",
    "block_local_memory_write",
)
L3_EVENTS = {"session_start", "user_prompt", "pre_tool", "stop"}
LOCAL_FIELDS = (
    "inject_context",
    "deny_tool",
    "rewrite_tool_input",
    "observe_tool_calls",
    "local_helper_present",
)


def derive_level(host: dict) -> str:
    if not host["connected"]:
        return "L0"
    implemented = host["adapter_implemented"]
    if all(implemented[field] for field in L3_FIELDS) and L3_EVENTS <= set(
        implemented["normalized_events"]
    ):
        return "L3"
    if implemented["normalized_events"] or any(
        implemented[field] for field in LOCAL_FIELDS
    ):
        return "L2"
    return "L1"


def validate(registry: dict) -> list[str]:
    errors: list[str] = []
    pending_bootstrap = registry["status"] == "pending_bootstrap_approval"

    core_ids = [core["core_id"] for core in registry["cores"]]
    if len(core_ids) != len(set(core_ids)):
        errors.append("duplicate core_id in cores")
    deployments = [core["deployment"] for core in registry["cores"]]
    for deployment in ("server", "shared_library"):
        if deployments.count(deployment) > 1:
            errors.append(f"more than one {deployment} core: semantics would fork")

    semantic_ids = [entry["semantic_id"] for entry in registry["semantic_ownership"]]
    if len(semantic_ids) != len(set(semantic_ids)):
        errors.append("a semantic is owned more than once in semantic_ownership")
    for entry in registry["semantic_ownership"]:
        if entry["owner_core_id"] not in core_ids:
            errors.append(
                f"semantic {entry['semantic_id']} owned by unknown core "
                f"{entry['owner_core_id']}"
            )

    if registry["status"] == "effective":
        for core in registry["cores"]:
            bootstrap = core.get("bootstrap")
            if bootstrap and (not bootstrap["approved_by"] or not bootstrap["extraction_deadline"]):
                errors.append(
                    f"core {core['core_id']} is effective without bootstrap "
                    "approval and extraction deadline"
                )

    host_kinds = set()
    for host in registry["hosts"]:
        kind = host["host_kind"]
        host_kinds.add(kind)
        if host["core_id"] not in core_ids:
            errors.append(f"{kind}: core_id {host['core_id']} is not in the registry")
        derived = derive_level(host)
        if host["declared_level"] != derived:
            errors.append(
                f"{kind}: declared_level {host['declared_level']} != derived {derived}"
            )
        if host["plugin_name"] != registry["canonical_plugin_name"] and not any(
            gap["kind"] == "plugin_name_mismatch" for gap in host["gaps"]
        ):
            errors.append(
                f"{kind}: plugin_name {host['plugin_name']!r} != canonical "
                f"{registry['canonical_plugin_name']!r} without a registered gap"
            )
        probe_fields = {
            item["field"]: item for item in host["evidence"] if item["kind"] == "probe"
        }
        if derived == "L3":
            for field in SAFETY_FIELDS:
                if field not in probe_fields:
                    errors.append(f"{kind}: L3 without probe evidence for {field}")
        for field in SAFETY_FIELDS:
            if host["adapter_implemented"][field]:
                evidence = probe_fields.get(field)
                if evidence is None:
                    errors.append(f"{kind}: {field} claimed without probe evidence")
                elif not evidence.get("tested_write_forms"):
                    errors.append(
                        f"{kind}: {field} probe does not name tested write forms"
                    )
            if host["host_capabilities"][field] and not host["adapter_implemented"][field]:
                if not any(
                    gap["kind"] == "safety_not_implemented" for gap in host["gaps"]
                ):
                    errors.append(
                        f"{kind}: host can {field} but the adapter has not "
                        "implemented it and no time-boxed gap is registered"
                    )
        if host["safety_floor"]["status"] == "achieved" and not all(
            host["adapter_implemented"][field] for field in SAFETY_FIELDS
        ):
            errors.append(f"{kind}: safety floor claimed achieved without both blocks")
        for gap in host["gaps"]:
            if gap["deadline"] is None and not pending_bootstrap:
                errors.append(f"{kind}: gap {gap['kind']} has no deadline")

    for exception in registry["exceptions"]:
        if exception["host_kind"] not in host_kinds:
            errors.append(
                f"exception {exception['exception_id']}: unknown host "
                f"{exception['host_kind']}"
            )
        approved = datetime.fromisoformat(
            exception["approved_at"].replace("Z", "+00:00")
        ).date()
        expires = date.fromisoformat(exception["expires_at"])
        if (expires - approved).days > 30:
            errors.append(
                f"exception {exception['exception_id']}: term exceeds 30 days"
            )
        if exception["renewals"] > 2 and "owner" not in exception["approved_by"].lower():
            errors.append(
                f"exception {exception['exception_id']}: renewed more than twice "
                "without the Owner's approval"
            )
        if exception["renewals"] > 0 and not exception.get("core_completion_task_ref"):
            errors.append(
                f"exception {exception['exception_id']}: renewal without a "
                "core-completion task"
            )

    return errors


def main(argv: list[str]) -> int:
    path = Path(argv[1]) if len(argv) > 1 else DEFAULT_REGISTRY
    registry = json.loads(path.read_text(encoding="utf-8"))
    errors = validate(registry)
    for error in errors:
        print(f"adapter-registry: {error}", file=sys.stderr)
    if errors:
        return 1
    print(
        f"adapter-registry: ok ({len(registry['hosts'])} hosts, "
        f"{len(registry['cores'])} cores, status {registry['status']})"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
