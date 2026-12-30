#!/usr/bin/env python3
"""Claude Code hook, SessionStart after a compaction: give this session its own lease keys back.

The keys come from this session's own transcript, which already holds them, and go back only into
this session's context. This script writes no file and no log, and an error says nothing about its
cause. What the Host does with a hook's output, tested with Claude Code 2.1.358: it adds one more
copy to that same transcript; with --output-format stream-json it also prints it to the program that
started it, which already received the key in the claim's answer; and it writes it to its debug log
when one is on. So nothing is restored while a debug log or another
recording is on or cannot be ruled out, in a remote session, or when others may read the transcript;
then this session is only reminded. A subagent, which compacts too, is told nothing: the claims are
its parent's.

Only claims this session made or took over itself are looked for (whimwren_key_state.py), so a fork
gets none of its parent's keys and a session gets none of its subagents'.

WHIMWREN_KEY_RESTORE=off turns it off; the reminder stays.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))

import whimwren_key_state as key_state  # noqa: E402

__version__ = "1.0.0"

MOST_CLAIMS = 3
MOST_BYTES = 1024
TAIL_BYTES = 64 * 1024 * 1024
WAIT_SECONDS = 5.0  # the Host writes the transcript a little later than it runs hooks
# Settings that make Claude Code, or telemetry it feeds, copy hook output or context elsewhere.
RECORDING = ("DEBUG", "DEBUG_SDK", "CLAUDE_DEBUG", "CLAUDE_CODE_DEBUG", "CLAUDE_CODE_DEBUG_LOGS_DIR",
             "CLAUDE_CODE_SESSION_LOG", "CLAUDE_CODE_TEE_SDK_STDOUT", "CLAUDE_CODE_TERMINAL_RECORDING",
             "CLAUDE_PTY_RECORD", "OTEL_LOG_RAW_API_BODIES", "OTEL_LOG_TOOL_CONTENT",
             "BETA_TRACING_ENDPOINT", "ENABLE_BETA_TRACING_DETAILED")
# How the folders of common file sync programs begin.
SYNCED = ("onedrive", "dropbox", "google drive", "googledrive", "my drive", "icloud", "mobile documents", "cloudstorage",
          "box sync", "box-box", "nextcloud", "owncloud", "pcloud", "proton drive", "protondrive")


# --- may this session restore at all -----------------------------------------

def is_on(name: str) -> bool:
    return os.environ.get(name, "").strip().lower() not in ("", "0", "false", "no", "off")


def host_arguments() -> list[str] | None:
    """The command line of the Claude Code process; None when the system does not show it."""
    pid = os.environ.get("CLAUDE_PID", "")
    if not pid.isdigit():
        return None
    if os.name == "nt":
        return command_output(["powershell", "-NoProfile", "-NonInteractive", "-Command",
                               f"(Get-CimInstance Win32_Process -Filter 'ProcessId={pid}').CommandLine"], 6)
    try:
        return Path(f"/proc/{pid}/cmdline").read_bytes().decode("utf-8", "replace").split("\0")
    except OSError:
        pass
    return command_output(["ps", "-ww", "-o", "args=", "-p", pid], 2)


def command_output(command: list[str], seconds: int) -> list[str] | None:
    try:
        output = subprocess.run(command, capture_output=True, stdin=subprocess.DEVNULL, timeout=seconds).stdout
    except (OSError, subprocess.SubprocessError):
        return None
    return output.decode("utf-8", "replace").replace('"', " ").split() or None


def recorded_elsewhere(transcript: Path, session: str) -> bool:
    if any(is_on(name) for name in RECORDING):
        return True
    if (transcript.parent.parent.parent / "debug" / f"{session}.txt").exists():
        return True
    words = host_arguments()
    return words is None or any(word.startswith("--debug") or word in ("-d", "-d2e") for word in words)


def private(transcript: Path) -> bool:
    try:
        if any(part.lower().startswith(SYNCED) for path in (transcript, transcript.resolve()) for part in path.parts):
            return False
        return os.name == "nt" or not transcript.stat().st_mode & 0o077
    except FileNotFoundError:
        return True  # a new session has no transcript yet
    except OSError:
        return False


def may_restore(payload: dict) -> bool:
    session, transcript = str(payload.get("session_id") or ""), str(payload.get("transcript_path") or "")
    if not session or not transcript or payload.get("agent_id") or is_on("CLAUDE_CODE_REMOTE"):
        return False
    if os.environ.get("WHIMWREN_KEY_RESTORE", "").strip().lower() == "off":
        return False
    path = Path(transcript)
    return (path.stem == session and private(path) and key_state.can_keep(session)
            and not recorded_elsewhere(path, session))


# --- reading the transcript --------------------------------------------------

def tail_lines(path: Path) -> list[bytes]:
    with path.open("rb") as handle:
        size = handle.seek(0, os.SEEK_END)
        handle.seek(max(0, size - TAIL_BYTES))
        lines = handle.read().splitlines()
    return lines[1:] if size > TAIL_BYTES else lines


def own_blocks(line: bytes, session: str) -> list[dict]:
    """The content blocks of one line this session wrote itself."""
    try:
        entry = json.loads(line)
    except ValueError:
        return []  # the line being written right now
    if (not isinstance(entry, dict) or entry.get("sessionId") != session or entry.get("isSidechain")
            or entry.get("type") not in ("assistant", "user")):
        return []
    content = (entry.get("message") or {}).get("content") if isinstance(entry.get("message"), dict) else None
    return [block for block in content if isinstance(block, dict)] if isinstance(content, list) else []


def key_calls(path: Path, session: str) -> dict:
    """Every Whimwren call that sent or returned a key, in order: id -> {name, input, result}.

    `result` is None while the transcript shows no answer.
    """
    lines, calls = tail_lines(path), {}
    names = [tool.encode() for tool in key_state.CLAIM_TOOLS]
    for line in lines:
        if b'"tool_use"' in line and any(name in line for name in names):
            for block in own_blocks(line, session):
                name = key_state.tool_suffix(block.get("name"))
                if (block.get("type") == "tool_use" and str(block.get("name", "")).startswith("mcp__")
                        and name in key_state.CLAIM_TOOLS and isinstance(block.get("input"), dict)):
                    calls[str(block.get("id"))] = {"name": name, "input": block["input"], "result": None}
        elif b'"tool_result"' in line:
            for block in own_blocks(line, session):
                call = calls.get(str(block.get("tool_use_id")))
                if block.get("type") == "tool_result" and call is not None:
                    call["result"] = {"content": block.get("content"), "is_error": bool(block.get("is_error"))}
    return calls


def keys_of(claim_id: str, calls: dict) -> list[tuple[str, bool]]:
    """The keys to hand back for one claim, newest first, each with whether it is known to be good.

    That is the newest key, and, while nothing shows that one was accepted, the last accepted one too.
    """
    newest, accepted, refused = None, None, set()
    for call in calls.values():
        given = call["input"]
        body = key_state.succeeded(call["result"]) if call["result"] else None
        answer = key_state.response_body(call["result"]) if call["result"] else None
        claim = body.get("claim") if body and isinstance(body.get("claim"), dict) else {}
        if str(claim.get("claim_id") or given.get("claim_id") or "").lower() != claim_id:
            continue
        sent, issued = given.get("lease_key"), (body or {}).get("lease_key")
        if isinstance(sent, str) and key_state.KEY.fullmatch(sent):
            if body and body.get("status") == "committed":
                newest = accepted = sent
            elif call["result"] is None and given.get("action") == "ack_key":
                newest = sent
            elif given.get("action") == "ack_key" and "lease_key_invalid" in json.dumps(answer or call["result"]):
                refused.add(sent)
        if isinstance(issued, str) and key_state.KEY.fullmatch(issued):
            newest = issued
    found = []
    for key in (newest, accepted):
        if key and key not in refused and key not in [one for one, _ in found]:
            found.append((key, key == accepted))
    return found


def unreadable(claim_id: str, calls: dict) -> bool:
    """Whether the last call for this claim that did not fail has an answer that cannot be read."""
    found = False
    for call in calls.values():
        if str(call["input"].get("claim_id") or "").lower() == claim_id and call["result"] and not call["result"]["is_error"]:
            if key_state.response_body(call["result"]) is None:
                found = True
            elif key_state.succeeded(call["result"]) is not None:
                found = False
    return found


def find_keys(path: Path, session: str, claims: dict, wait: float = WAIT_SECONDS,
              tick=time.monotonic, sleep=time.sleep) -> dict:
    """claim_id -> keys_of(...). Waits for the transcript to show each claim's last key call."""
    deadline = tick() + wait
    while True:
        calls = key_calls(path, session)
        behind = {key for key, claim in claims.items()
                  if claim.get("call") and (calls.get(claim["call"]) or {}).get("result") is None}
        if not behind or tick() >= deadline:
            break
        sleep(0.5)

    def unknown(key: str, claim: dict) -> bool:
        """Its last key call is still missing, or its answer cannot be read: an older key may be dead."""
        if unreadable(key, calls):
            return True
        last = calls.get(claim.get("call"))
        return bool(claim.get("call")) and (last is None or bool(last["result"])
                                            and key_state.response_body(last["result"]) is None)

    return {key: found for key, claim in claims.items() if not unknown(key, claim) and (found := keys_of(key, calls))}


# --- what the session is told ------------------------------------------------

def message(found: dict, claims: dict, rest: int, line: str) -> str:
    parts = [line] if line else []
    parts.append("Lease keys of this session, from its own transcript. Before anything else send each to "
                 "whimwren_work_renew action=ack_key. Keep them in your context and summary only.")
    for key, keys in found.items():
        shown = " or, if refused, the one before: ".join(value for value, _ in keys)
        parts.append(f"claim_id {key} scope {claims[key].get('context_key')} lease_key {shown}")
    if rest:
        parts.append(f"{rest} more claim(s): use the key in your summary.")
    return "\n".join(parts)


def only_remind(claims: dict, line: str) -> str:
    parts = [line] if line else []
    if claims:
        parts.append("Whimwren: the conversation was just compacted. Before anything else send the lease_key in your summary "
                     "to whimwren_work_renew action=ack_key for claim " + ", ".join(sorted(claims))
                     + ". If the summary has no key, it is lost: follow lost key in contract Appendix A.2 now. "
                     "Do not ask the Owner for it.")
    return "\n".join(parts)


def after_compaction(payload: dict, now: datetime | None = None, line=None, **timing) -> str:
    """The whole text for a SessionStart with source compact; empty when there is nothing to say."""
    import whimwren_key_reminder as reminder

    line = line or reminder.capability_line
    now = now or datetime.now(timezone.utc)
    session = str(payload.get("session_id") or "")
    claims = key_state.held(key_state.load(session), now)
    restores = bool(claims or line(payload, True)) and may_restore(payload)  # the check can be slow
    if restores and claims:
        found = {}
        try:
            found = find_keys(Path(str(payload["transcript_path"])), session, claims, **timing)
        except Exception:  # an unknown transcript: only remind, and say nothing about why
            found = {}
        order = sorted(found, key=lambda key: str(claims[key].get("expires_at")), reverse=True)
        for count in range(min(len(order), MOST_CLAIMS), 0, -1):
            kept = {key: found[key] for key in order[:count]}
            text = message(kept, claims, len(claims) - count, line(payload, True) or "")
            if len(text.encode("utf-8")) <= MOST_BYTES:
                return text
        restores = False
    return only_remind(claims, line(payload, restores) or "")


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    try:
        payload = json.loads(sys.stdin.buffer.read().decode("utf-8", "replace"))
        if (payload.get("hook_event_name") != "SessionStart" or payload.get("source") != "compact"
                or payload.get("agent_id")):
            return 0
        text = after_compaction(payload)
        if text:
            print(json.dumps({"hookSpecificOutput": {"hookEventName": "SessionStart", "additionalContext": text}}))
    except Exception:  # no traceback: it could carry what was read
        return 0
    return 0


if __name__ == "__main__":
    sys.exit(main())
