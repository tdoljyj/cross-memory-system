#!/usr/bin/env python3
"""Claude Code hook: reminders about Whimwren lease keys. No reminder ever contains a key.

* PostToolUse on the claim tools and session_resume: keep what the answer says (whimwren_key_state.py).
* SessionStart: one line saying what this Host can do for a key at compaction, only in a project that
  uses claims. After a compaction whimwren_key_restore.py speaks instead.
* PreCompact: copy the current keys into the summary. Claude Code hands this to the summary's author.
* SubagentStart: whose claim is whose.
* UserPromptSubmit: a lease that ends within 30 minutes, once. The claim guard asks the same
  question before a tool call.

The compaction, subagent and expiry reminders speak only while this session holds a claim, and
never tell a subagent to handle it.
WHIMWREN_KEY_REMINDER=off turns the reminders off; keeping the claim state goes on, the guard needs it.
Every error lets the action through.
"""
from __future__ import annotations

import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))

import whimwren_key_state as key_state  # noqa: E402

__version__ = "1.0.0"

RESTORES = "Whimwren: this session restores lease keys after compaction"
REMINDS = "Whimwren: this session only reminds about lease keys at compaction"


def named(claims: dict) -> str:
    return ", ".join(sorted(claims))


def reminder(payload: dict, now: datetime | None = None) -> str | None:
    now = now or datetime.now(timezone.utc)
    event, session = payload.get("hook_event_name"), str(payload.get("session_id") or "")
    if payload.get("agent_id") and event != "SubagentStart":
        return None  # a subagent compacts too; the keys and claims are its parent's
    if event == "UserPromptSubmit":
        return key_state.near_expiry(payload, now)
    if event == "SessionStart":
        if payload.get("source") == "compact":
            return None
        if not capability_line(payload, True):
            return None  # before the slower check
        import whimwren_key_restore
        return capability_line(payload, whimwren_key_restore.may_restore(payload))
    claims = key_state.held(key_state.load(session), now)
    if not claims:
        return None
    if event == "PreCompact":
        return ("This session holds Whimwren lease keys. For each of these claims the summary must contain claim_id, scope "
                "and the current lease_key (whimwren_lk_ and 64 characters), copied character for character: "
                + named(claims) + ". If a newer key is not confirmed yet, copy both keys and say which is which. "
                "Write the keys nowhere but the summary. State that the first step after it is whimwren_work_renew "
                "action=ack_key for each claim.")
    if event == "SubagentStart":
        return ("Whimwren: the session that started you holds claim " + named(claims) + ". Work under it; do not claim, "
                "renew or release for it, and do not ask for its lease_key. If you claim a Task of your own, confirm it "
                "(whimwren_work_renew action=ack_key), keep that key in your own context only, and release it before you end.")
    return None


def capability_line(payload: dict, restores: bool) -> str | None:
    import whimwren_work_claim_guard as guard
    return (RESTORES if restores else REMINDS) if guard.uses_claims(payload) else None


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    try:
        payload = json.loads(sys.stdin.buffer.read().decode("utf-8", "replace"))
        event = payload.get("hook_event_name")
        if event == "PostToolUse":
            key_state.record(payload)
            return 0
        if os.environ.get("WHIMWREN_KEY_REMINDER", "").strip().lower() == "off":
            return 0
        text = reminder(payload)
        if text and event == "PreCompact":
            print(text)  # plain output becomes part of the instructions for the summary
        elif text:
            print(json.dumps({"hookSpecificOutput": {"hookEventName": event, "additionalContext": text}}))
    except Exception:  # never hold up the session
        return 0
    return 0


if __name__ == "__main__":
    sys.exit(main())
