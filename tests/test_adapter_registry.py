"""Tests for the adapter registry schema batch (contract section 9):
config/adapter-registry.json against config/adapter-registry.schema.json,
the cross-field rules in integrations/_template/validate_registry.py, and
the normalized-event fixtures."""
from __future__ import annotations

import copy
import importlib.util
import json
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
REGISTRY = ROOT / "config" / "adapter-registry.json"
SCHEMA = ROOT / "config" / "adapter-registry.schema.json"
TEMPLATE = ROOT / "integrations" / "_template"


def load(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


spec = importlib.util.spec_from_file_location(
    "validate_registry", TEMPLATE / "validate_registry.py"
)
validate_registry = importlib.util.module_from_spec(spec)
spec.loader.exec_module(validate_registry)


class RegistrySeedTest(unittest.TestCase):
    def setUp(self) -> None:
        self.registry = load(REGISTRY)

    def test_seed_registry_is_valid(self) -> None:
        self.assertEqual(validate_registry.validate(self.registry), [])

    def test_seed_matches_schema_when_jsonschema_available(self) -> None:
        try:
            import jsonschema
        except ImportError:
            self.skipTest("jsonschema not installed")
        jsonschema.validate(self.registry, load(SCHEMA))
        example = load(TEMPLATE / "capability-entry.example.json")
        host_schema = load(SCHEMA)["$defs"]["host"]
        jsonschema.validate(
            example, {"$defs": load(SCHEMA)["$defs"], **host_schema}
        )

    def test_first_adapter_and_bootstrap_state_are_honest(self) -> None:
        self.assertEqual(self.registry["status"], "effective")
        self.assertEqual(self.registry["canonical_plugin_name"], "whimwren")
        hosts = {host["host_kind"]: host for host in self.registry["hosts"]}
        self.assertEqual(hosts["claude-code"]["declared_level"], "L3")
        self.assertEqual(hosts["claude-code"]["plugin_name"], "whimwren")
        self.assertTrue(
            any(
                gap["kind"] == "core_extraction_debt"
                for gap in hosts["claude-code"]["gaps"]
            )
        )
        self.assertEqual(hosts["codex"]["declared_level"], "L1")
        self.assertEqual(hosts["codex"]["safety_floor"]["status"], "not_achieved")
        self.assertTrue(
            any(
                gap["kind"] == "plugin_name_mismatch"
                for gap in hosts["codex"]["gaps"]
            )
        )
        server = next(
            core for core in self.registry["cores"]
            if core["core_id"] == "whimwren.core.server"
        )
        self.assertEqual(server["bootstrap"]["approved_by"], "owner")
        self.assertEqual(server["bootstrap"]["extraction_deadline"], "2027-01-16")
        self.assertTrue(server["bootstrap"]["coupling_debt"])


class DerivationTest(unittest.TestCase):
    def setUp(self) -> None:
        self.registry = load(REGISTRY)

    def host(self, kind: str) -> dict:
        return next(h for h in self.registry["hosts"] if h["host_kind"] == kind)

    def test_level_derivation_tiers(self) -> None:
        host = copy.deepcopy(self.host("claude-code"))
        self.assertEqual(validate_registry.derive_level(host), "L3")
        host["adapter_implemented"]["block_local_memory_write"] = False
        self.assertEqual(validate_registry.derive_level(host), "L2")
        host["adapter_implemented"] = {
            key: ([] if key == "normalized_events" else False)
            for key in host["adapter_implemented"]
        }
        self.assertEqual(validate_registry.derive_level(host), "L1")
        host["connected"] = False
        self.assertEqual(validate_registry.derive_level(host), "L0")

    def test_declared_above_derived_is_rejected(self) -> None:
        registry = copy.deepcopy(self.registry)
        codex = next(h for h in registry["hosts"] if h["host_kind"] == "codex")
        codex["declared_level"] = "L3"
        errors = validate_registry.validate(registry)
        self.assertTrue(any("declared_level" in error for error in errors))

    def test_unknown_core_is_rejected(self) -> None:
        registry = copy.deepcopy(self.registry)
        registry["hosts"][0]["core_id"] = "whimwren.core.invented"
        errors = validate_registry.validate(registry)
        self.assertTrue(any("not in the registry" in error for error in errors))

    def test_plugin_name_mismatch_needs_registered_gap(self) -> None:
        registry = copy.deepcopy(self.registry)
        codex = next(h for h in registry["hosts"] if h["host_kind"] == "codex")
        codex["gaps"] = [
            gap for gap in codex["gaps"] if gap["kind"] != "plugin_name_mismatch"
        ]
        errors = validate_registry.validate(registry)
        self.assertTrue(any("canonical" in error for error in errors))

    def test_unimplemented_safety_capability_needs_gap(self) -> None:
        registry = copy.deepcopy(self.registry)
        codex = next(h for h in registry["hosts"] if h["host_kind"] == "codex")
        codex["host_capabilities"]["block_local_memory_write"] = True
        errors = validate_registry.validate(registry)
        self.assertTrue(any("time-boxed gap" in error for error in errors))

    def test_exception_term_and_renewal_rules(self) -> None:
        registry = copy.deepcopy(self.registry)
        registry["exceptions"].append({
            "exception_id": "exception.example",
            "host_kind": "codex",
            "scope": "one behaviour",
            "why_core_cannot_express": "no normalized event yet",
            "avoids_second_semantics": "translation only",
            "removal_plan": "delete when the core covers it",
            "approved_by": "independent reviewer",
            "approved_at": "2027-01-02T00:00:00+08:00",
            "expires_at": "2027-03-01",
            "renewals": 3,
            "core_completion_task_ref": None,
        })
        errors = validate_registry.validate(registry)
        self.assertTrue(any("30 days" in error for error in errors))
        self.assertTrue(any("more than twice" in error for error in errors))
        self.assertTrue(any("core-completion" in error for error in errors))


class FixturesTest(unittest.TestCase):
    def test_normalized_socket_is_complete_and_fail_closed(self) -> None:
        fixtures = load(TEMPLATE / "normalized-events.json")
        self.assertEqual(
            [event["event"] for event in fixtures["events"]],
            ["session_start", "user_prompt", "pre_tool", "post_tool",
             "subagent_start", "stop", "pre_compact"],
        )
        actions = {action["action"]: action for action in fixtures["actions"]}
        self.assertEqual(
            set(actions),
            {"inject_context", "deny", "allow_with_rewrite", "call_mcp",
             "remind_once", "noop_fail_open"},
        )
        self.assertFalse(actions["noop_fail_open"]["safety"])
        self.assertTrue(actions["deny"]["safety"])


if __name__ == "__main__":
    unittest.main()
