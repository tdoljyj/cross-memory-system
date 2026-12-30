"""Tests for the lease key hooks: whimwren_key_state.py, whimwren_key_reminder.py, whimwren_key_restore.py,
and what the claim guard does with a claim nobody confirmed yet.

No test waits or reads the time: the functions take `now`, and the scripts are only started with
times far in the past or the future.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
HOOKS = ROOT / "scripts" / "hooks"
sys.path.insert(0, str(HOOKS))

import whimwren_key_reminder as reminder  # noqa: E402
import whimwren_key_restore as restore  # noqa: E402
import whimwren_key_state as key_state  # noqa: E402

HOST_ARGUMENTS = restore.host_arguments
NOW = datetime(2026, 12, 30, 12, 0, tzinfo=timezone.utc)
ONE = "11111111-1111-4111-8111-111111111111"
TWO = "22222222-2222-4222-8222-222222222222"
SESSION = "5e551011-0000-4000-8000-000000000001"
SCOPE = "project:0597aa60-9b98-4da6-a4ab-63d7705b632f"
CLAIM = "mcp__Whimwren__whimwren_work_claim"
RENEW = "mcp__Whimwren__whimwren_work_renew"
TAKEOVER = "mcp__Whimwren__whimwren_work_takeover"
RELEASE = "mcp__Whimwren__whimwren_work_release"
RESUME = "mcp__Whimwren__whimwren_session_resume"
FAR = "2099-01-01T00:00:00+00:00"


def key(letter: str) -> str:
    """A made-up key: right in form, never issued."""
    return "whimwren_lk_" + letter * 64


def at(**delta) -> str:
    return (NOW + timedelta(**delta)).isoformat()


def view(claim_id: str = ONE, **changes) -> dict:
    return {"claim_id": claim_id, "task_id": TWO, "context_key": SCOPE, "status": "ACTIVE", "fence": 1,
            "lease_version": 1, "expires_at": at(hours=2), "hard_deadline_at": at(hours=24),
            "write_set": ["src/a.py"], **changes}


def answer(claim: dict, **more) -> dict:
    return {"status": "committed", "claim": claim, **more}


class Case(unittest.TestCase):
    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.home = Path(folder.name)
        self.project = self.home / "project"
        (self.project / "src").mkdir(parents=True)
        (self.home / "tmp").mkdir()
        kept = {name: value for name, value in os.environ.items()
                if name not in restore.RECORDING and not name.startswith(("WHIMWREN_", "CLAUDE"))}
        self.env = {**kept, "TMPDIR": str(self.home / "tmp"), "TEMP": str(self.home / "tmp"),
                    "TMP": str(self.home / "tmp"), "CLAUDE_PROJECT_DIR": str(self.project),
                    "CLAUDE_PID": str(os.getpid())}
        for patch in (mock.patch.dict(os.environ, self.env, clear=True),
                      mock.patch.object(tempfile, "tempdir", str(self.home / "tmp")),
                      mock.patch.object(restore, "host_arguments", return_value=["claude"])):
            patch.start()
            self.addCleanup(patch.stop)
        folder = self.home / ".claude" / "projects" / "-project"
        folder.mkdir(parents=True)
        self.transcript = folder / f"{SESSION}.jsonl"
        self.transcript.touch(mode=0o600)
        self.count = 0

    def payload(self, event: str, **more) -> dict:
        return {"hook_event_name": event, "session_id": SESSION, "transcript_path": str(self.transcript),
                "cwd": str(self.project), **more}

    def call(self, tool: str, given: dict, body: dict, now: datetime = NOW, written: bool = True,
             answered: bool = True, error: bool = False, **more) -> str:
        """One Whimwren call as the hooks and the transcript see it."""
        self.count += 1
        use = f"toolu_{self.count:04d}"
        text = [{"type": "text", "text": json.dumps(body)}]
        if not error:
            key_state.record(self.payload("PostToolUse", tool_name=tool, tool_input=given, tool_response=text,
                                          tool_use_id=use, **more), now)
        entries = []
        if written:
            entries.append({"type": "assistant", "message": {"role": "assistant", "content": [
                {"type": "tool_use", "id": use, "name": tool, "input": given}]}})
        if written and answered:
            block = {"type": "tool_result", "tool_use_id": use, "content": text}
            entries.append({"type": "user", "message": {"role": "user", "content": [
                {**block, "is_error": True} if error else block]}})
        self.write(*entries, isSidechain=bool(more.get("agent_id")))
        return use

    def write(self, *entries, session: str = SESSION, isSidechain: bool = False) -> None:
        with self.transcript.open("a", encoding="utf-8") as handle:
            for entry in entries:
                handle.write(json.dumps({"sessionId": session, "isSidechain": isSidechain, **entry}) + "\n")

    def claim(self, letter: str = "a", claim_id: str = ONE, **changes) -> None:
        self.call(CLAIM, {"task_id": TWO}, answer(view(claim_id, **changes), lease_key=key(letter)))

    def ack(self, letter: str = "a", claim_id: str = ONE, **more) -> str:
        return self.call(RENEW, {"action": "ack_key", "claim_id": claim_id, "lease_key": key(letter)},
                         answer(view(claim_id)), **more)

    def near_expiry(self, now: datetime, **more) -> str | None:
        return key_state.near_expiry(self.payload("UserPromptSubmit", **more), now)

    def claims(self) -> dict:
        return key_state.load(SESSION)["claims"]


class StateTest(Case):
    def test_no_key_is_ever_stored(self):
        self.claim("a", confirmed=False, confirm_by=at(minutes=5))
        self.ack("a")
        self.call(TAKEOVER, {"claim_id": ONE}, answer(view(), lease_key=key("b"), key_status="confirm_to_move",
                                                      confirm_by=at(minutes=5)))
        files = [path for path in (self.home / "tmp").rglob("*") if path.is_file()]
        self.assertTrue(files)
        for path in files:
            self.assertNotIn(b"whimwren_lk_", path.read_bytes())

    def test_a_hold_is_unconfirmed_until_an_answer_says_otherwise(self):
        self.claim(confirmed=False, confirm_by=at(minutes=5), expires_at=at(minutes=5))
        self.assertIn(ONE, key_state.unconfirmed(key_state.load(SESSION), NOW))
        self.assertNotIn(ONE, key_state.unconfirmed(key_state.load(SESSION), NOW + timedelta(minutes=5)))
        self.assertEqual(key_state.held(key_state.load(SESSION), NOW + timedelta(minutes=5)), {})
        self.ack()  # an answer without the field: the switch was turned off in between
        self.assertNotIn("confirmed", self.claims()[ONE])

    def test_a_move_waits_beside_the_own_claim(self):
        self.claim()
        self.call(RENEW, {"claim_id": ONE}, answer(view(confirmed=True), lease_key=key("b"),
                                                   key_status="confirm_to_move", confirm_by=at(minutes=5)))
        state = key_state.load(SESSION)
        self.assertIn(ONE, state["claims"])
        self.assertIn(ONE, key_state.waiting(state, NOW))
        self.assertEqual(key_state.waiting(state, NOW + timedelta(minutes=6)), {})
        self.ack("b")
        self.assertEqual(key_state.load(SESSION)["waiting"], {})

    def test_another_holders_claim_is_not_taken_for_ours_before_the_move(self):
        self.call(TAKEOVER, {"claim_id": ONE}, answer(view(confirmed=True), lease_key=key("b"),
                                                      key_status="confirm_to_move", confirm_by=at(minutes=5)))
        self.assertEqual(self.claims(), {})

    def test_release_takeover_and_refusal(self):
        self.claim()
        self.call(RENEW, {"claim_id": ONE}, {"status": "error", "error_code": "work_claim_no_progress"})
        self.assertIn(ONE, self.claims())
        self.call(TAKEOVER, {"claim_id": ONE}, answer(view(TWO), lease_key=key("b")))
        self.assertEqual(list(self.claims()), [TWO])
        self.call(RELEASE, {"claim_id": TWO}, answer(view(TWO, status="RELEASED")))
        self.assertEqual(self.claims(), {})

    def test_resume_updates_own_claims_and_leaves_the_rest(self):
        self.claim()
        self.claim("b", TWO)
        listed = {"context_key": SCOPE, "active_work_claims": [
            view(expires_at=at(hours=3)), view("33333333-3333-4333-8333-333333333333", holder_session_ref="another")]}
        self.call(RESUME, {}, listed)
        self.assertEqual(list(self.claims()), [ONE])
        self.assertEqual(self.claims()[ONE]["expires_at"], at(hours=3))
        self.call(RESUME, {}, {"context_key": "global", "active_work_claims": []})
        self.assertEqual(list(self.claims()), [ONE])

    def test_near_expiry_is_said_once_per_lease(self):
        self.claim()
        self.assertIsNone(self.near_expiry(NOW + timedelta(minutes=80)))
        text = self.near_expiry(NOW + timedelta(minutes=91))
        self.assertIn("ends 14:00Z", text)
        self.assertNotIn("whimwren_lk_", text)
        self.assertIsNone(self.near_expiry(NOW + timedelta(minutes=95)))
        self.call(RENEW, {"claim_id": ONE}, answer(view(expires_at=at(hours=3))))
        self.assertIn("ends 15:00Z", self.near_expiry(NOW + timedelta(minutes=151)))
        self.assertIsNone(self.near_expiry(NOW + timedelta(hours=4)))

    def test_near_expiry_is_silent_for_holds_short_leases_and_subagents(self):
        self.claim(confirmed=False, confirm_by=at(minutes=5), expires_at=at(minutes=5))
        self.assertIsNone(self.near_expiry(NOW))
        self.claim(expires_at=at(minutes=20))
        self.assertIsNone(self.near_expiry(NOW))
        self.call(CLAIM, {}, answer(view(TWO), lease_key=key("b")), agent_id="agent-1")
        self.assertIsNone(self.near_expiry(NOW + timedelta(minutes=100)))

    def test_a_subagent_neither_hears_nor_uses_up_the_expiry_reminder(self):
        self.claim()
        late = NOW + timedelta(minutes=100)
        self.assertIsNone(self.near_expiry(late, agent_id="agent-1"))
        with mock.patch.dict(os.environ, {"WHIMWREN_KEY_REMINDER": "off"}):
            self.assertIsNone(self.near_expiry(late))
        self.assertIn("ends 14:00Z", self.near_expiry(late))

    def test_a_claim_that_went_to_another_session_is_forgotten(self):
        for change in ({"holder_session_ref": "another"}, {"fence": 2}):
            with self.subTest(change=change):
                self.claim(holder_session_ref="mine")
                self.call(RESUME, {}, {"context_key": SCOPE, "active_work_claims": [view(holder_session_ref="mine")]})
                self.assertIn(ONE, self.claims())
                self.call(RESUME, {}, {"context_key": SCOPE, "active_work_claims": [
                    view(**{"holder_session_ref": "mine", **change})]})
                self.assertEqual(self.claims(), {})

    def test_a_resume_settles_a_waiting_move(self):
        def move() -> None:
            self.call(TAKEOVER, {"claim_id": ONE, "holder_session_ref": "new"}, answer(
                view(holder_session_ref="old"), lease_key=key("b"), key_status="confirm_to_move", confirm_by=at(minutes=5)))

        def resume(**changes) -> dict:
            self.call(RESUME, {}, {"context_key": SCOPE, "active_work_claims": [
                view(**{"holder_session_ref": "old", **changes})]})
            return key_state.load(SESSION)
        move()
        self.assertIn(ONE, resume(confirmed=True, pending_move={"mode": "takeover"})["waiting"])
        self.assertIn(ONE, key_state.waiting(resume(), NOW))  # a view without the field says nothing about it
        dropped = resume(confirmed=True)
        self.assertEqual((key_state.waiting(dropped, NOW), dropped["claims"]), ({}, {}))
        self.assertEqual(resume(confirmed=True, fence=2)["claims"], {})  # and a later holder is not this session
        self.call(RESUME, {}, {"context_key": SCOPE, "active_work_claims": []})
        self.assertEqual(key_state.load(SESSION), {"claims": {}, "waiting": {}})
        move()
        third = resume(fence=2, holder_session_ref="third")  # another session took it over
        self.assertEqual((key_state.waiting(third, NOW), third["claims"]), ({}, {}))
        move()
        state = resume(fence=2, holder_session_ref="new")  # it was made, but the answer did not arrive
        self.assertEqual((list(state["claims"]), state["waiting"]), ([ONE], {}))

    @unittest.skipUnless(hasattr(os, "getuid"), "POSIX users")
    def test_each_user_has_an_own_folder(self):
        with mock.patch.object(os, "getuid", return_value=4242):
            self.assertEqual(key_state.state_path(SESSION).parent.name, "whimwren-keys-4242")

    def test_the_latest_end_is_not_offered_for_renewal(self):
        self.claim(hard_deadline_at=at(hours=2))
        self.assertIn("cannot be extended", self.near_expiry(NOW + timedelta(minutes=100)))


class ReminderTest(Case):
    def test_compaction_reminder_names_claims_and_no_key(self):
        self.assertIsNone(reminder.reminder(self.payload("PreCompact"), NOW))
        self.claim()
        text = reminder.reminder(self.payload("PreCompact"), NOW)
        self.assertIn(ONE, text)
        self.assertIn("nowhere but the summary", text)
        self.assertNotIn(key("a"), text)
        self.assertIsNone(reminder.reminder(self.payload("PreCompact"), NOW + timedelta(hours=25)))

    def test_a_lease_the_ci_may_have_extended_still_counts(self):
        self.claim()
        self.assertIn(ONE, reminder.reminder(self.payload("PreCompact"), NOW + timedelta(hours=5)))

    def test_subagents_are_told_whose_claim_it_is(self):
        self.assertIsNone(reminder.reminder(self.payload("SubagentStart"), NOW))
        self.claim()
        text = reminder.reminder(self.payload("SubagentStart"), NOW)
        self.assertIn(ONE, text)
        self.assertNotIn("whimwren_lk_", text)

    def test_capability_line(self):
        start = self.payload("SessionStart", source="startup")
        self.assertEqual(reminder.reminder(start, NOW), "Whimwren: this session restores lease keys after compaction")
        with mock.patch.dict(os.environ, {"WHIMWREN_KEY_RESTORE": "off"}):
            self.assertEqual(reminder.reminder(start, NOW),
                             "Whimwren: this session only reminds about lease keys at compaction")
        self.assertIsNone(reminder.reminder({**start, "source": "compact"}, NOW))
        self.assertIsNone(self.outside(start))

    def outside(self, start: dict):
        import whimwren_work_claim_guard as guard
        with mock.patch.object(guard, "uses_claims", return_value=False):
            return reminder.reminder(start, NOW)


class RestoreTest(Case):
    def after(self, now: datetime = NOW, **changes) -> str:
        sleeps = []
        ticks = iter(range(1000))
        text = restore.after_compaction(self.payload("SessionStart", source="compact", **changes), now,
                                        tick=lambda: next(ticks), sleep=sleeps.append)
        self.assertLessEqual(len(text.encode("utf-8")), 1024)
        return text

    def test_the_current_key_comes_back(self):
        self.claim("a")
        self.ack("a")
        text = self.after()
        self.assertTrue(text.startswith(reminder.RESTORES))
        self.assertIn(f"claim_id {ONE} scope {SCOPE} lease_key {key('a')}", text)
        self.assertIn("ack_key", text)

    def test_the_last_of_several_keys(self):
        self.claim("a")
        self.ack("a")
        self.call(RENEW, {"claim_id": ONE, "lease_key": key("a")}, answer(view(), lease_key=key("b")))
        self.ack("b")
        text = self.after()
        self.assertIn(key("b"), text)
        self.assertNotIn(key("a"), text)

    def test_both_keys_while_the_new_one_is_not_confirmed(self):
        self.claim("a")
        self.ack("a")
        self.call(RENEW, {"claim_id": ONE}, answer(view(confirmed=True), lease_key=key("b"),
                                                   key_status="confirm_to_move", confirm_by=at(minutes=5)))
        text = self.after()
        self.assertLess(text.index(key("b")), text.index(key("a")))

    def test_a_refused_new_key_is_not_handed_back(self):
        self.claim("a")
        self.ack("a")
        self.call(RENEW, {"claim_id": ONE}, answer(view(), lease_key=key("b")))
        self.call(RENEW, {"action": "ack_key", "claim_id": ONE, "lease_key": key("b")},
                  {"status": "error", "error_code": "work_claim_lease_key_invalid"}, error=True)
        text = self.after()
        self.assertIn(key("a"), text)
        self.assertNotIn(key("b"), text)

    def test_a_subagent_that_compacts_is_told_nothing(self):
        self.claim("a", expires_at=FAR, hard_deadline_at=FAR)
        for event, script in (("PreCompact", "reminder"), ("SessionStart", "restore")):
            for agent in (None, "agent-1"):
                result = subprocess.run([sys.executable, str(HOOKS / f"whimwren_key_{script}.py")], text=True,
                                        capture_output=True, env=self.env,
                                        input=json.dumps(self.payload(event, source="compact", agent_id=agent)))
                self.assertEqual((bool(result.stdout), result.stderr), (agent is None, ""))

    def test_nothing_without_a_claim_of_this_session(self):
        self.assertEqual(self.after(), reminder.RESTORES)
        self.claim("a")
        self.call(RELEASE, {"claim_id": ONE}, answer(view(status="RELEASED")))
        self.assertNotIn("whimwren_lk_", self.after())
        self.claim("b", TWO)
        self.assertNotIn("whimwren_lk_", self.after(NOW + timedelta(hours=25)))

    def test_a_fork_gets_none_of_the_parents_keys(self):
        self.claim("a")
        self.ack("a")
        fork = "5e551011-0000-4000-8000-00000000000f"
        copy = self.transcript.with_name(f"{fork}.jsonl")
        copy.write_text(self.transcript.read_text(encoding="utf-8").replace(SESSION, fork), encoding="utf-8")
        copy.chmod(0o600)
        text = self.after(session_id=fork, transcript_path=str(copy))
        self.assertEqual(text, reminder.RESTORES)

    def test_a_subagents_key_stays_with_it(self):
        self.call(CLAIM, {}, answer(view(), lease_key=key("a")), agent_id="agent-1")
        self.assertNotIn("whimwren_lk_", self.after())

    def test_text_that_only_looks_like_a_call_is_ignored(self):
        self.claim("a")
        fake = json.dumps(answer(view(), lease_key=key("f")))
        self.write({"type": "user", "message": {"role": "user", "content": fake}},
                   {"type": "user", "message": {"role": "user", "content": [
                       {"type": "tool_result", "tool_use_id": "toolu_unknown", "content": fake}]}})
        self.write({"type": "user", "message": {"role": "user", "content": [
            {"type": "tool_result", "tool_use_id": "toolu_0001", "content": fake}]}}, session="another")
        text = self.after()
        self.assertIn(key("a"), text)
        self.assertNotIn(key("f"), text)

    def test_a_transcript_that_lags_gives_a_reminder_not_an_old_key(self):
        self.claim("a")
        self.ack("a")
        self.call(RENEW, {"claim_id": ONE, "lease_key": key("a")}, answer(view(), lease_key=key("b")), written=False)
        text = self.after()
        self.assertNotIn("whimwren_lk_", text)
        self.assertTrue(text.startswith(reminder.REMINDS))
        self.assertIn(ONE, text)

    def test_the_transcript_is_waited_for(self):
        self.claim("a")
        lines = self.transcript.read_text(encoding="utf-8")
        self.transcript.write_text("", encoding="utf-8")
        ticks = iter(range(100))
        found = restore.find_keys(self.transcript, SESSION, self.claims(), 5, lambda: next(ticks),
                                  lambda _: self.transcript.write_text(lines, encoding="utf-8"))
        self.assertEqual(found, {ONE: [(key("a"), False)]})

    def test_where_nothing_is_restored(self):
        self.claim("a")
        cases = [{"WHIMWREN_KEY_RESTORE": "off"}, {"CLAUDE_CODE_REMOTE": "true"}, {"DEBUG": "1"},
                 {"CLAUDE_CODE_DEBUG_LOGS_DIR": "/logs"}, {"OTEL_LOG_RAW_API_BODIES": "1"},
                 {"BETA_TRACING_ENDPOINT": "http://localhost:1"}, {"ENABLE_BETA_TRACING_DETAILED": "1"}]
        for env in cases:
            with self.subTest(env=env), mock.patch.dict(os.environ, env):
                self.reminded(self.after())
        with mock.patch.object(restore, "host_arguments", return_value=["claude", "--debug-file", "x"]):
            self.reminded(self.after())
        with mock.patch.object(restore, "host_arguments", return_value=None):
            self.reminded(self.after())
        with mock.patch.object(key_state, "can_keep", return_value=False):
            self.reminded(self.after())
        debug = self.home / ".claude" / "debug"
        debug.mkdir()
        (debug / f"{SESSION}.txt").touch()
        self.reminded(self.after())

    def test_the_command_line_of_the_host(self):
        with mock.patch.dict(os.environ, {"CLAUDE_PID": ""}):
            self.assertIsNone(HOST_ARGUMENTS())
        self.assertIsNone(restore.command_output([str(self.home / "no-such-program")], 1))
        self.assertIsNone(restore.command_output([sys.executable, "-c", ""], 20))
        line = '"C:\\\\Program Files\\\\claude.exe" "--debug-file" x'
        words = restore.command_output([sys.executable, "-c", f"print('{line}')"], 20)
        self.assertIn("--debug-file", words)
        with mock.patch.object(restore.os, "name", "nt"), mock.patch.object(restore, "command_output",
                                                                            return_value=words) as asked:
            self.assertEqual(HOST_ARGUMENTS(), words)
        self.assertIn(f"ProcessId={os.getpid()}", asked.call_args.args[0][-1])

    def test_an_answer_that_cannot_be_read_gives_no_older_key(self):
        self.claim("a")
        self.ack("a")
        use = self.call(RENEW, {"claim_id": ONE, "lease_key": key("a")}, answer(view(), lease_key=key("b")), answered=False)
        self.write({"type": "user", "message": {"role": "user", "content": [
            {"type": "tool_result", "tool_use_id": use, "content": "Output too large, saved elsewhere"}]}})
        self.reminded(self.after())
        # The same when the hook could not read it either and so did not note the call.
        def forget(state: dict) -> None:
            state["claims"][ONE]["call"] = None
        key_state.update(key_state.state_path(SESSION), forget)
        self.reminded(self.after())
        self.call(RENEW, {"action": "ack_key", "claim_id": ONE, "lease_key": key("a")}, {"error": "x"}, error=True)
        self.reminded(self.after())
        self.ack("b")
        self.assertIn(key("b"), self.after())

    @unittest.skipIf(os.name == "nt", "POSIX links")
    def test_a_transcript_linked_into_a_synced_folder(self):
        self.claim("a")
        for name in ("Dropbox", "iCloudDrive", "My Drive", "CloudStorage", "Nextcloud"):
            with self.subTest(name=name):
                synced = self.home / name
                synced.mkdir()
                real = self.transcript.resolve()
                self.transcript.rename(synced / self.transcript.name)
                self.transcript.symlink_to(synced / self.transcript.name)
                self.reminded(self.after())
                self.transcript.unlink()
                (synced / self.transcript.name).rename(real)

    @unittest.skipIf(os.name == "nt", "POSIX file modes")
    def test_a_transcript_others_can_read(self):
        self.claim("a")
        self.transcript.chmod(0o644)
        self.reminded(self.after())

    def reminded(self, text: str) -> None:
        self.assertNotIn("whimwren_lk_", text)
        self.assertTrue(text.startswith(reminder.REMINDS), text)
        self.assertIn(ONE, text)

    def test_an_unknown_transcript_only_reminds(self):
        self.claim("a")
        self.transcript.write_bytes(b"\x00\xff not json\n[]\n{\"type\": 3}\n")
        self.reminded(self.after())

    def test_many_claims_stay_within_the_size(self):
        ids = [f"{n}{ONE[1:]}" for n in range(1, 6)]
        for n, claim_id in enumerate(ids):
            self.claim("abcde"[n], claim_id, expires_at=at(hours=2, minutes=n))
        text = self.after()
        self.assertEqual(text.count("whimwren_lk_"), 3)
        self.assertIn(key("e"), text)
        self.assertIn("2 more claim(s)", text)

    def test_the_script_writes_no_key_anywhere(self):
        self.claim("a", expires_at=FAR, hard_deadline_at=FAR)
        before = {path: path.read_bytes() for path in self.home.rglob("*") if path.is_file()}
        result = subprocess.run([sys.executable, str(HOOKS / "whimwren_key_restore.py")], text=True, capture_output=True,
                                input=json.dumps(self.payload("SessionStart", source="compact")), env=self.env)
        self.assertEqual((result.returncode, result.stderr), (0, ""))
        output = json.loads(result.stdout)["hookSpecificOutput"]
        self.assertEqual(output["hookEventName"], "SessionStart")
        self.assertIn(key("a"), output["additionalContext"])
        after = {path: path.read_bytes() for path in self.home.rglob("*") if path.is_file()}
        self.assertEqual(before, after)

    def test_an_error_says_nothing(self):
        self.claim("a")
        with mock.patch.object(restore, "find_keys", side_effect=ValueError(key("a"))):
            self.reminded(self.after())


class UnconfirmedGuardTest(Case):
    def hook(self, event: str, script: str = "whimwren_work_claim_guard.py", **more) -> subprocess.CompletedProcess:
        return subprocess.run([sys.executable, str(HOOKS / script)], input=json.dumps(self.payload(event, **more)),
                              text=True, capture_output=True, env=self.env)

    def post(self, tool: str, given: dict, body: dict) -> None:
        self.assertEqual(self.hook("PostToolUse", tool_name=tool, tool_input=given, tool_response=body,
                                   tool_use_id="toolu_1").returncode, 0)

    def hold(self, claim_id: str = ONE, **changes) -> dict:
        return view(claim_id, confirmed=False, confirm_by=FAR, expires_at=FAR, hard_deadline_at=FAR, **changes)

    def tried(self) -> dict:
        calls = {"edit": ("Edit", {"file_path": str(self.project / "src" / "a.py")}),
                 "push": ("Bash", {"command": "git push origin HEAD"}),
                 "agent": ("Agent", {"subagent_type": "general-purpose", "prompt": "x"}),
                 "test": ("Bash", {"command": "pytest"}), "look": ("Bash", {"command": "ls"}),
                 "explore": ("Agent", {"subagent_type": "Explore", "prompt": "x"})}
        return {name: self.hook("PreToolUse", tool_name=tool, tool_input=given) for name, (tool, given) in calls.items()}

    def test_a_hold_blocks_edit_publish_and_dispatch_every_time(self):
        self.post(CLAIM, {}, answer(self.hold(), lease_key=key("a")))
        for _ in range(2):
            results = self.tried()
            self.assertEqual({name: result.returncode for name, result in results.items()},
                             {"edit": 2, "push": 2, "agent": 2, "test": 0, "look": 0, "explore": 0})
            self.assertIn("action=ack_key", results["edit"].stderr)
            self.assertNotIn("whimwren_lk_", results["edit"].stderr)
        self.post(RENEW, {"action": "ack_key", "claim_id": ONE}, answer({**self.hold(), "confirmed": True}))
        self.assertEqual({result.returncode for result in self.tried().values()}, {0})

    def test_a_confirmed_claim_covers_only_its_own_files(self):
        self.post(CLAIM, {}, answer({**self.hold(TWO), "confirmed": True, "write_set": ["src/b.py"]}))
        self.post(CLAIM, {}, answer(self.hold(), lease_key=key("a")))
        results = self.tried()
        self.assertEqual((results["edit"].returncode, results["push"].returncode, results["agent"].returncode), (2, 0, 0))
        self.assertIn("action=ack_key", results["edit"].stderr)

    def test_a_move_is_not_recorded_as_ours_and_blocks_until_confirmed(self):
        moving = view(confirmed=True, expires_at=FAR, hard_deadline_at=FAR)
        self.post(TAKEOVER, {"claim_id": ONE}, answer(moving, lease_key=key("b"), key_status="confirm_to_move", confirm_by=FAR))
        self.assertFalse((self.project / ".whimwren" / "work-claim.json").exists())
        self.assertIn("action=ack_key", self.tried()["push"].stderr)
        self.post(RENEW, {"action": "ack_key", "claim_id": ONE}, answer(moving))
        self.assertEqual(self.tried()["push"].returncode, 0)

    def test_a_subagents_hold_stops_only_the_subagent(self):
        self.assertEqual(self.hook("PostToolUse", tool_name=CLAIM, tool_input={}, agent_id="agent-1", tool_use_id="toolu_1",
                                   tool_response=answer(self.hold(), lease_key=key("a"))).returncode, 0)
        push = {"tool_name": "Bash", "tool_input": {"command": "git push origin HEAD"}}
        edit = {"tool_name": "Edit", "tool_input": {"file_path": str(self.project / "src" / "a.py")}}
        # To the others it is no claim: said once for a push, and an edit of its files stays refused.
        for agent in ({}, {"agent_id": "agent-2"}):
            self.assertIn("No unique own-session", self.hook("PreToolUse", **edit, **agent).stderr)
        self.assertIn("no live work claim", self.hook("PreToolUse", **push).stderr)
        self.assertEqual(self.hook("PreToolUse", **push).returncode, 0)
        own = self.hook("PreToolUse", agent_id="agent-1", **push)
        self.assertEqual(own.returncode, 2)
        self.assertIn("action=ack_key", own.stderr)

    def test_a_subagents_hold_does_not_free_the_parents(self):
        self.post(CLAIM, {}, answer(self.hold(TWO, write_set=["src/b.py"]), lease_key=key("a")))
        self.assertEqual(self.hook("PostToolUse", tool_name=CLAIM, tool_input={}, agent_id="agent-1", tool_use_id="toolu_2",
                                   tool_response=answer(self.hold(), lease_key=key("b"))).returncode, 0)
        results = self.tried()
        for name in ("edit", "push", "agent"):
            self.assertIn(f"claim {TWO} is not yours", results[name].stderr)

    def test_a_subagents_hold_that_ran_out_stops_nobody_else(self):
        gone = "2020-01-01T00:00:00+00:00"
        for number, agent in enumerate(({"agent_id": "agent-1"}, {})):
            self.assertEqual(self.hook("PostToolUse", tool_name=CLAIM, tool_input={}, tool_use_id=f"toolu_{number}", **agent,
                                       tool_response=answer({**self.hold([ONE, TWO][number]), "confirm_by": gone, "expires_at": gone},
                                                            lease_key=key("a"))).returncode, 0)
            results = self.tried()
            if agent:
                self.assertNotIn("ended", results["push"].stderr)
                self.assertEqual({result.returncode for name, result in self.tried().items() if name != "edit"}, {0})
            else:  # its own: it must claim again
                self.assertIn("ended", results["push"].stderr)

    def test_an_older_guard_beside_this_one(self):
        """It writes a move that waits for its confirmation down as the asking session's own claim."""
        moving = view(confirmed=True, expires_at=FAR, hard_deadline_at=FAR)

        def older_guard(session: str) -> None:
            file = self.project / ".whimwren" / "work-claim.json"
            file.parent.mkdir(exist_ok=True)
            kept = {name: moving[name] for name in ("claim_id", "task_id", "context_key", "fence", "lease_version", "status",
                                                    "expires_at", "write_set")}
            file.write_text(json.dumps({"claims": {ONE: {**kept, "session_id": session}}}), encoding="utf-8")
        pending = {"confirm_by": FAR, "key_status": "confirm_to_move", "lease_key": key("b")}
        self.post(TAKEOVER, {"claim_id": ONE}, answer(moving, **pending))
        older_guard(SESSION)
        results = self.tried()
        self.assertEqual([results[name].returncode for name in ("edit", "push", "agent")], [2, 2, 2])
        self.post(RESUME, {}, {"status": "restored", "context_key": SCOPE, "active_work_claims": [moving]})
        self.assertEqual(self.tried()["edit"].returncode, 2)  # dropped: still not this session's
        # The holder's own session goes on as before.
        self.post(RENEW, {"action": "ack_key", "claim_id": ONE}, answer(moving))
        older_guard("another-session")
        self.assertEqual({result.returncode for result in self.tried().values()}, {0})
        moving["expires_at"] = "2020-01-01T00:00:00+00:00"  # it knows nothing of an extended lease either
        older_guard("another-session")
        self.assertEqual({result.returncode for result in self.tried().values()}, {0})
        self.post(CLAIM, {}, answer(self.hold(TWO, write_set=["src/b.py"]), lease_key=key("c")))
        self.assertEqual(self.tried()["push"].returncode, 0)
        moving["fence"] = 2
        older_guard("another-session")
        self.assertIn("action=ack_key", self.tried()["push"].stderr)  # what moved away confirms nothing here
        self.assertEqual(self.tried()["edit"].returncode, 2)
        (self.project / ".whimwren" / "work-claim.json").unlink()  # nor does it when its new holder released it
        self.assertIn("action=ack_key", self.tried()["push"].stderr)
        self.post(CLAIM, {}, answer(self.hold("33333333-3333-4333-8333-333333333333"), lease_key=key("d")))
        self.post(RENEW, {"action": "ack_key", "claim_id": "33333333-3333-4333-8333-333333333333"}, answer(
            {**self.hold("33333333-3333-4333-8333-333333333333"), "confirmed": True}))
        self.assertEqual(self.tried()["edit"].returncode, 0)  # claimed again: one claim covers the file

    def test_a_hold_still_blocks_when_the_own_file_cannot_be_written(self):
        (self.home / "tmp" / key_state.state_path(SESSION).parent.name).write_text("in the way", encoding="utf-8")
        self.post(CLAIM, {}, answer(self.hold(), lease_key=key("a")))
        self.assertIn("action=ack_key", self.tried()["edit"].stderr)
        self.assertIn("action=ack_key", self.tried()["push"].stderr)
        self.post(RENEW, {"action": "ack_key", "claim_id": ONE}, answer({**self.hold(), "confirmed": True}))
        self.assertEqual({result.returncode for result in self.tried().values()}, {0})

    def test_a_subagent_waits_for_its_parents_confirmation(self):
        self.post(CLAIM, {}, answer(self.hold(), lease_key=key("a")))
        self.assertEqual(self.hook("PreToolUse", agent_id="agent-1", tool_name="Bash",
                                   tool_input={"command": "git push origin HEAD"}).returncode, 2)

    def test_an_edit_outside_a_hold_is_told_to_confirm_first(self):
        self.post(CLAIM, {}, answer(self.hold(write_set=["src/b.py"]), lease_key=key("a")))
        self.assertIn("action=ack_key", self.tried()["edit"].stderr)

    def test_without_the_field_nothing_changes(self):
        self.post(CLAIM, {}, answer(view(expires_at=FAR, hard_deadline_at=FAR), lease_key=key("a")))
        self.assertEqual({result.returncode for result in self.tried().values()}, {0})

    def test_an_ended_own_claim_also_stops_dispatch(self):
        self.post(CLAIM, {}, answer(view(expires_at="2020-01-01T00:00:00+00:00")))
        results = self.tried()
        self.assertIn("ended", results["agent"].stderr)
        self.assertEqual(results["agent"].returncode, 2)

    def test_the_reminder_script_never_fails(self):
        for script in ("whimwren_key_reminder.py", "whimwren_key_restore.py", "whimwren_decision_reminder.py"):
            for text in ("", "[]", "{}", "not json", json.dumps(self.payload("PreCompact"))):
                with self.subTest(script=script, text=text):
                    result = subprocess.run([sys.executable, str(HOOKS / script)], input=text, text=True,
                                            capture_output=True, env=self.env)
                    self.assertEqual((result.returncode, result.stdout, result.stderr), (0, "", ""))

    def test_precompact_speaks_in_plain_text(self):
        self.post(CLAIM, {}, answer(view(expires_at=FAR, hard_deadline_at=FAR), lease_key=key("a")))
        result = self.hook("PreCompact", "whimwren_key_reminder.py")
        self.assertTrue(result.stdout.startswith("This session holds"))
        self.env["WHIMWREN_KEY_REMINDER"] = "off"
        self.assertEqual(self.hook("PreCompact", "whimwren_key_reminder.py").stdout, "")


if __name__ == "__main__":
    unittest.main()
