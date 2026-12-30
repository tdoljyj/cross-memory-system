"""Tests for scripts/hooks/whimwren_decision_reminder.py: Owner decisions listed but not answered yet."""
from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts" / "hooks"))

import whimwren_decision_reminder as reminder  # noqa: E402
import whimwren_work_claim_guard as guard  # noqa: E402

PREFIX = "mcp__plugin_whimwren_whimwren__"


def ref(number: int, version: int = 1) -> str:
    return f"{number:08d}-1111-4111-8111-111111111111@{version}"


def notice(*numbers, status: str = "for_information") -> dict:
    return {"status": status, "count": len(numbers),
            "items": [{"ref": ref(number), "title": f"决定 {number}"} for number in numbers]}


class DecisionReminderTest(unittest.TestCase):
    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        for patch in (mock.patch.object(tempfile, "tempdir", folder.name),
                      mock.patch.object(guard, "uses_claims", return_value=True)):
            patch.start()
            self.addCleanup(patch.stop)

    def post(self, tool: str, body: dict, given: dict | None = None) -> None:
        reminder.record({"hook_event_name": "PostToolUse", "session_id": "s1", "tool_name": PREFIX + tool,
                         "tool_input": given or {}, "tool_response": body})

    def say(self, event: str = "UserPromptSubmit", **more) -> str | None:
        return reminder.reminder({"hook_event_name": event, "session_id": "s1", **more})

    def test_each_decision_is_said_once(self):
        self.assertIsNone(self.say())
        self.post("whimwren_session_resume", {"new_decisions": notice(1, 2)})
        text = self.say()
        self.assertIn("决定 1", text)
        self.assertIn(ref(2), text)
        self.assertIsNone(self.say())
        self.post("whimwren_work_renew", {"status": "committed", "new_decisions": notice(3)})
        text = self.say()
        self.assertIn("决定 3", text)
        self.assertNotIn("决定 1", text)

    def test_all_open_ones_again_after_a_compaction(self):
        self.post("whimwren_session_resume", {"new_decisions": notice(1)})
        self.say()
        self.assertIsNone(self.say("SessionStart", source="startup"))
        for _ in range(2):
            self.assertIn("After the lease key check", self.say("SessionStart", source="compact"))

    def test_subagents_are_told_and_the_parent_still_is(self):
        self.post("whimwren_session_resume", {"new_decisions": notice(1)})
        self.assertIn("The holder of the claim answers them", self.say("SubagentStart"))
        self.assertIn("决定 1", self.say())

    def test_answered_decisions_are_dropped(self):
        self.post("whimwren_session_resume", {"new_decisions": notice(1, 2, 3)})
        given = {"decision_answers": [{"decisions": [ref(1)], "answer": "unrelated", "note": "x"}]}
        self.post("whimwren_work_renew", {"status": "error", "error_code": "decision_check_required"}, given)
        self.assertIn("决定 1", self.say("SubagentStart"))
        self.post("whimwren_work_renew", {"status": "committed", "new_decisions": notice(2, status="answered")}, given)
        text = self.say("SubagentStart")
        self.assertNotIn("决定 1", text)
        self.assertNotIn("决定 2", text)
        self.assertIn("决定 3", text)

    def test_a_resume_adds_to_the_list(self):
        self.post("whimwren_session_resume", {"new_decisions": notice(1)})
        self.post("whimwren_session_resume", {"new_decisions": notice(2)})
        text = self.say()  # it names only the newest few, so the ones it leaves out stay open
        self.assertIn("决定 1", text)
        self.assertIn("决定 2", text)
        self.post("whimwren_session_resume", {"new_decisions": {"status": "unavailable"}})
        self.assertIn("决定 2", self.say("SubagentStart"))

    def test_a_long_list_is_cut(self):
        self.post("whimwren_work_claim", {"status": "committed", "new_decisions": notice(*range(1, 41))})
        text = self.say()
        self.assertEqual(text.count("决定"), 5)
        self.assertIn("and 35 more", text)

    def test_nothing_in_a_project_without_claims_or_without_a_list(self):
        self.post("whimwren_session_resume", {"active_work_claims": []})
        self.assertIsNone(self.say())
        self.post("whimwren_session_resume", {"new_decisions": notice(1)})
        with mock.patch.object(guard, "uses_claims", return_value=False):
            self.assertIsNone(self.say())
        self.assertIsNotNone(self.say())


if __name__ == "__main__":
    unittest.main()
