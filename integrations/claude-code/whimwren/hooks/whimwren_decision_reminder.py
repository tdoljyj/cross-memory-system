#!/usr/bin/env python3
"""Claude Code hook: new Owner decisions this session has seen listed but not answered yet.

Whimwren lists them as `new_decisions` in the answers to resume, claim, renew, takeover, checkpoint
and record writes (plan: 新决定自动通知 v0.4). This hook remembers their refs and titles for the
session and says them again where they get lost:

* UserPromptSubmit: each one once per session.
* SessionStart after a compaction: all that are still open, after the lease key check.
* SubagentStart: a subagent does not see what its parent was told.

It never blocks and never answers for anyone; the check itself is in the service. Only in a project
that uses work claims. WHIMWREN_DECISION_REMINDER=off turns it off. Every error lets the action through.
"""
from __future__ import annotations

import json
import os
import re
import sys
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))

import whimwren_key_state as key_state  # noqa: E402

__version__ = "1.0.0"

FOLDER = "whimwren-decisions"
REF = re.compile(r"[0-9a-fA-F-]{36}@[0-9]{1,18}")
MOST_KEPT, MOST_SHOWN, TITLE = 100, 5, 80


def record(payload: dict) -> None:
    """PostToolUse on a Whimwren tool: keep the listed decisions, drop the answered ones."""
    session = payload.get("session_id")
    response = payload.get("tool_response")
    body = key_state.response_body(response)
    if not isinstance(session, str) or not session or body is None:
        return
    notice = body.get("new_decisions")
    notice = notice if isinstance(notice, dict) else {}
    items = notice.get("items") if isinstance(notice.get("items"), list) else None
    listed = {item["ref"]: " ".join(str(item.get("title") or "").split())[:TITLE] for item in items or []
              if isinstance(item, dict) and isinstance(item.get("ref"), str) and REF.fullmatch(item["ref"])}
    given = payload.get("tool_input") if isinstance(payload.get("tool_input"), dict) else {}
    answers = given.get("decision_answers") if key_state.succeeded(response) is not None else None
    done = {ref for answer in (answers if isinstance(answers, list) else []) if isinstance(answer, dict)
            for ref in (answer.get("decisions") if isinstance(answer.get("decisions"), list) else [])}
    if notice.get("status") == "answered":
        done |= set(listed)
    whole = key_state.tool_suffix(payload.get("tool_name")) == key_state.RESUME_TOOL and items is not None
    if not listed and not done and not whole:
        return

    def change(state: dict) -> None:
        kept = {} if whole else dict(state.get("open") or {})
        kept.update(listed)
        state["open"] = dict([(ref, title) for ref, title in kept.items() if ref not in done][-MOST_KEPT:])

    key_state.update(key_state.state_path(session, FOLDER), change)


def shown(refs: dict) -> str:
    lines = [f"- {title or 'untitled'} ({ref})" for ref, title in list(refs.items())[-MOST_SHOWN:]]
    if len(refs) > MOST_SHOWN:
        lines.append(f"- and {len(refs) - MOST_SHOWN} more: whimwren_session_resume lists them")
    return "\n".join(lines)


def reminder(payload: dict) -> str | None:
    event, session = payload.get("hook_event_name"), str(payload.get("session_id") or "")
    for_subagent = event == "SubagentStart" or bool(payload.get("agent_id"))  # it compacts too
    path = key_state.state_path(session, FOLDER)
    state = key_state.read(path)
    unanswered = state.get("open") if isinstance(state.get("open"), dict) else {}
    told = state.get("told") if isinstance(state.get("told"), list) else []
    if event == "UserPromptSubmit" and not for_subagent:
        unanswered = {ref: title for ref, title in unanswered.items() if ref not in told}
    elif event != "SubagentStart" and not (event == "SessionStart" and payload.get("source") == "compact"):
        return None
    if not unanswered:
        return None
    import whimwren_work_claim_guard as guard
    if not guard.uses_claims(payload):
        return None
    if for_subagent:
        return ("Whimwren: Owner decisions that are new to the session that started you:\n" + shown(unanswered)
                + "\nIf one touches your part, follow it and say so in your result. The holder of the claim answers them, not you.")

    def mark(state: dict) -> None:
        before = state.get("told") if isinstance(state.get("told"), list) else []
        state["told"] = (before + [ref for ref in unanswered if ref not in before])[-2 * MOST_KEPT:]

    key_state.update(path, mark)
    first = "After the lease key check, look again at these. " if event == "SessionStart" else ""
    return ("Whimwren: new Owner decisions this session has not answered yet. " + first
            + "Compare each with the work in hand and change the work where it no longer fits; "
            "answer with decision_answers when Whimwren asks for it.\n" + shown(unanswered))


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    try:
        if os.environ.get("WHIMWREN_DECISION_REMINDER", "").strip().lower() == "off":
            return 0
        payload = json.loads(sys.stdin.buffer.read().decode("utf-8", "replace"))
        if payload.get("hook_event_name") == "PostToolUse":
            record(payload)
            return 0
        text = reminder(payload)
        if text:
            print(json.dumps({"hookSpecificOutput": {"hookEventName": payload["hook_event_name"],
                                                     "additionalContext": text}}, ensure_ascii=False))
    except Exception:  # never hold up the session
        return 0
    return 0


if __name__ == "__main__":
    sys.exit(main())
