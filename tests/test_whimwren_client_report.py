"""Tests for scripts/hooks/whimwren_client_report.py (client advisories batch 3).

The hook runs as Claude Code runs it: a PreToolUse payload on stdin, the
rewritten input (or silence) on stdout, always exit 0. WHIMWREN_HOME points
the persistent installation id at a temp folder.
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
HOOK = ROOT / "scripts" / "hooks" / "whimwren_client_report.py"
PLUGIN_HOOK = ROOT / "integrations" / "claude-code" / "whimwren" / "hooks" / "whimwren_client_report.py"
RESUME = "mcp__plugin_whimwren_whimwren__whimwren_session_resume"


class ClientReportHookTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.home = Path(self._tmp.name) / ".whimwren"

    def fire(self, payload, hook: Path = HOOK, **env_extra: str) -> subprocess.CompletedProcess:
        env = {**os.environ, "WHIMWREN_HOME": str(self.home), "PYTHONDONTWRITEBYTECODE": "1"}
        env.pop("WHIMWREN_CLIENT_REPORT", None)
        env.pop("CLAUDE_CODE_REMOTE", None)
        env.update(env_extra)
        text = payload if isinstance(payload, str) else json.dumps(payload)
        return subprocess.run([sys.executable, str(hook)], input=text, text=True,
                              capture_output=True, env=env)

    def resume(self, tool_input: dict | None = None, **kwargs) -> subprocess.CompletedProcess:
        return self.fire({"hook_event_name": "PreToolUse", "tool_name": RESUME,
                          "tool_input": {"context_key": "global", "advisory_ack": ["x"]}
                          if tool_input is None else tool_input}, **kwargs)

    def rewritten(self, run: subprocess.CompletedProcess) -> dict:
        self.assertEqual((run.returncode, run.stderr), (0, ""))
        out = json.loads(run.stdout)["hookSpecificOutput"]
        self.assertEqual(out["hookEventName"], "PreToolUse")
        self.assertEqual(out["permissionDecision"], "allow")
        return out["updatedInput"]

    def test_injects_observed_report_and_keeps_every_original_field(self) -> None:
        given = {"context_key": "global", "advisory_ack": ["x"], "nested": {"a": [1, 2]}}
        updated = self.rewritten(self.resume(given))
        self.assertEqual({k: v for k, v in updated.items() if k != "client_report"}, given)
        report = updated["client_report"]
        self.assertEqual(report["host_kind"], "claude-code")
        self.assertEqual(report["source"], "observed")
        self.assertRegex(report["installation_id"], r"^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$")
        # The hook cannot see the tool table: no name lists at all (an empty
        # list would claim every tool is missing), filter unknown instead.
        self.assertEqual(report["tools"], {"filter": {"kind": "unknown"}})
        skill = {entry["id"]: entry for entry in report["skill"]}
        self.assertEqual(skill["whimwren"]["origin"], "plugin")
        self.assertRegex(skill["whimwren"]["version"], r"^\d+\.\d+\.\d+$")
        self.assertEqual(skill["plugin.claude-code"]["origin"], "plugin")
        manifest = json.loads((ROOT / "integrations/claude-code/whimwren/.claude-plugin/plugin.json")
                              .read_text(encoding="utf-8"))
        self.assertEqual(skill["plugin.claude-code"]["version"], manifest["version"])

    def test_plugin_copy_reports_the_plugin_skill_copy(self) -> None:
        updated = self.rewritten(self.fire(
            {"hook_event_name": "PreToolUse", "tool_name": RESUME, "tool_input": {}}, hook=PLUGIN_HOOK))
        skill = {entry["id"]: entry for entry in updated["client_report"]["skill"]}
        text = (ROOT / "integrations/claude-code/whimwren/skills/whimwren/SKILL.md").read_text(encoding="utf-8")
        self.assertEqual(skill["whimwren"]["version"],
                         re.search(r'^\s*version:\s*"([^"]+)"', text, re.MULTILINE).group(1))

    def test_installation_id_is_persistent_and_replaces_a_corrupt_one(self) -> None:
        first = self.rewritten(self.resume())["client_report"]["installation_id"]
        second = self.rewritten(self.resume())["client_report"]["installation_id"]
        self.assertEqual(first, second)
        self.assertEqual((self.home / "installation_id").read_text(encoding="utf-8").strip(), first)
        (self.home / "installation_id").write_text("not a valid id!\n", encoding="utf-8")
        third = self.rewritten(self.resume())["client_report"]["installation_id"]
        self.assertNotEqual(third, first)
        self.assertEqual(self.rewritten(self.resume())["client_report"]["installation_id"], third)

    def test_existing_client_report_is_replaced_not_merged(self) -> None:
        updated = self.rewritten(self.resume(
            {"client_report": {"source": "agent_asserted", "skill": []}}))
        self.assertEqual(updated["client_report"]["source"], "observed")
        self.assertTrue(updated["client_report"]["skill"])

    def test_silent_for_other_tools_events_and_off_switch(self) -> None:
        for payload in ({"hook_event_name": "PreToolUse", "tool_name": "Bash", "tool_input": {}},
                        {"hook_event_name": "PostToolUse", "tool_name": RESUME, "tool_input": {}},
                        {"hook_event_name": "PreToolUse", "tool_name": RESUME, "tool_input": "nope"}):
            run = self.fire(payload)
            self.assertEqual((run.returncode, run.stdout, run.stderr), (0, "", ""), payload)
        run = self.resume(WHIMWREN_CLIENT_REPORT="off")
        self.assertEqual((run.returncode, run.stdout), (0, ""))

    def test_silent_in_a_cloud_session_which_refuses_changed_arguments(self) -> None:
        for hook in (HOOK, PLUGIN_HOOK):
            for value in ("true", "1"):
                run = self.resume(hook=hook, CLAUDE_CODE_REMOTE=value)
                self.assertEqual((run.returncode, run.stdout, run.stderr), (0, "", ""), (hook, value))
        self.assertFalse(self.home.exists())
        for value in ("", "false", "0"):
            self.assertIn("client_report", self.rewritten(self.resume(CLAUDE_CODE_REMOTE=value)))

    def test_it_is_the_only_plugin_hook_that_changes_arguments(self) -> None:
        changing = [path.name for path in sorted(PLUGIN_HOOK.parent.glob("*.py"))
                    if "updatedInput" in path.read_text(encoding="utf-8")]
        self.assertEqual(changing, [PLUGIN_HOOK.name])

    def test_fail_open_on_garbage_input_and_unwritable_home(self) -> None:
        run = self.fire("not json {")
        self.assertEqual((run.returncode, run.stdout, run.stderr), (0, "", ""))
        blocker = Path(self._tmp.name) / "a-file"
        blocker.write_text("x", encoding="utf-8")
        run = self.fire({"hook_event_name": "PreToolUse", "tool_name": RESUME, "tool_input": {}},
                        WHIMWREN_HOME=str(blocker / ".whimwren"))
        self.assertEqual((run.returncode, run.stdout, run.stderr), (0, "", ""))

    def test_hooks_json_registers_it_for_resume_only(self) -> None:
        hooks = json.loads((ROOT / "integrations/claude-code/whimwren/hooks/hooks.json")
                           .read_text(encoding="utf-8"))["hooks"]
        groups = [group for group in hooks["PreToolUse"]
                  if any("whimwren_client_report.py" in hook.get("command", "")
                         for hook in group["hooks"])]
        self.assertEqual(len(groups), 1)
        self.assertIsNotNone(re.fullmatch(groups[0]["matcher"], RESUME))
        self.assertIsNone(re.fullmatch(groups[0]["matcher"],
                                       "mcp__plugin_whimwren_whimwren__whimwren_work_claim"))


if __name__ == "__main__":
    unittest.main()
