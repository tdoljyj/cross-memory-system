#!/usr/bin/env python3
"""What this session knows about its own Whimwren claims, for the claim guard and the key hooks.

One small file per session in the temporary directory. It holds claim ids, times, write sets and
whether a claim is confirmed; it never holds a lease_key. The claim guard's own file
(.whimwren/work-claim.json) is shared by every session of a checkout and is rewritten by older
copies of the guard, so what must not be lost or mixed up is kept here.

A claim is in this file only because this session's own tool call returned it, or because a resume
names this session as its holder. A forked session has a new id and so starts with none.
"""
from __future__ import annotations

import json
import os
import re
import sys
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.dont_write_bytecode = True

__version__ = "1.0.0"

CLAIM_TOOLS = {"whimwren_work_claim", "whimwren_work_renew", "whimwren_work_takeover", "whimwren_work_release"}
RESUME_TOOL = "whimwren_session_resume"
LIVE = {"ACTIVE", "DRAINING"}
NEAR = timedelta(minutes=30)
KEY = re.compile(r"whimwren_lk_[0-9a-f]{64}")
KEPT = ("claim_id", "task_id", "context_key", "status", "expires_at", "hard_deadline_at", "lease_version", "write_set",
        "fence", "holder_session_ref")


def tool_suffix(name) -> str:
    return str(name or "").rsplit("__", 1)[-1].lower()


def parse_time(value) -> datetime | None:
    """ISO timestamps from Postgres, whose fraction may have fewer than 6 digits."""
    match = re.match(r"^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?$", value.strip()) \
        if isinstance(value, str) else None
    if not match:
        return None
    date, clock, fraction, zone = match.groups()
    zone = "+00:00" if zone in (None, "Z") else (zone if ":" in zone else zone[:3] + ":" + zone[3:])
    try:
        return datetime.fromisoformat(f"{date}T{clock}.{(fraction or '0')[:6].ljust(6, '0')}{zone}")
    except ValueError:
        return None


def clock(value) -> str:
    moment = parse_time(value)
    return moment.astimezone(timezone.utc).strftime("%H:%MZ") if moment else "its deadline"


def response_body(response) -> dict | None:
    """The tool result object, whatever shape the Host passes it in."""
    if isinstance(response, dict):
        if isinstance(response.get("structuredContent"), dict):
            return response["structuredContent"]
        if "status" in response or not isinstance(response.get("content"), (list, str)):
            return response
        response = response["content"]
    if isinstance(response, list):
        response = "".join(str(block.get("text", "")) for block in response if isinstance(block, dict))
    try:
        data = json.loads(response) if isinstance(response, str) else None
    except ValueError:
        return None
    return data if isinstance(data, dict) else None


def succeeded(response) -> dict | None:
    """The answer of a call that went through, else None."""
    if isinstance(response, dict) and (response.get("isError") is True or response.get("is_error") is True):
        return None
    body = response_body(response)
    if not isinstance(body, dict) or body.get("error") or body.get("error_code"):
        return None
    return body if body.get("status") in (None, "committed", "restored", "ok") else None


# --- the file ----------------------------------------------------------------

def state_path(session: str, folder: str = "whimwren-keys") -> Path:
    safe = re.sub(r"[^A-Za-z0-9_.-]", "_", session or "unknown")
    # Several people can share one temporary directory, and each must be able to write.
    owner = f"-{os.getuid()}" if hasattr(os, "getuid") else ""
    return Path(tempfile.gettempdir()) / f"{folder}{owner}" / f"{safe}.json"


def can_keep(session: str) -> bool:
    """Whether this session's file can be written: without it no claim is known after a compaction."""
    folder = state_path(session).parent
    try:
        folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    except OSError:
        return False
    return os.access(folder, os.W_OK | os.X_OK)


def read(path: Path) -> dict:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def update(path: Path, change):
    """Apply `change` to the file as it is now, under a lock; returns what `change` returns."""
    import whimwren_rules  # only a write needs it, and it is slow to load

    with whimwren_rules.locked(path.parent):
        try:
            path.parent.chmod(0o700)
        except OSError:
            pass
        if not path.exists():
            forget_old(path.parent)
        state = read(path)
        before = json.dumps(state, sort_keys=True)
        result = change(state)
        if json.dumps(state, sort_keys=True) != before:
            whimwren_rules.write_atomic(path, json.dumps(state).encode("utf-8"))
    return result


def forget_old(folder: Path) -> None:
    """Drop the files of sessions that wrote nothing for a week; no claim lives that long."""
    try:
        files = sorted(folder.glob("*.json"), key=lambda file: file.stat().st_mtime)
        newest = files[-1].stat().st_mtime if files else 0
        for file in files:
            if newest - file.stat().st_mtime > 7 * 24 * 3600:
                file.unlink()
    except OSError:
        pass


def load(session: str) -> dict:
    state = read(state_path(session))
    return {name: {key: value for key, value in (state.get(name) or {}).items() if isinstance(value, dict)}
            if isinstance(state.get(name), dict) else {} for name in ("claims", "waiting")}


# --- what a tool answer says -------------------------------------------------

def record(payload: dict, now: datetime | None = None) -> None:
    """PostToolUse: keep what a claim call or a resume says about this session's claims."""
    suffix, session = tool_suffix(payload.get("tool_name")), payload.get("session_id")
    if suffix not in CLAIM_TOOLS | {RESUME_TOOL} or not isinstance(session, str) or not session:
        return
    body = succeeded(payload.get("tool_response"))
    if body is None:
        return
    now = now or datetime.now(timezone.utc)
    given = payload.get("tool_input") if isinstance(payload.get("tool_input"), dict) else {}

    def change(state: dict) -> None:
        for name in ("claims", "waiting"):
            if not isinstance(state.get(name), dict):
                state[name] = {}
        if suffix == RESUME_TOOL:
            sync(state, body, given, session, now)
        else:
            absorb(state, body, given, suffix, payload, now)

    update(state_path(session), change)


def view(claim: dict, old: dict, now: datetime) -> dict:
    """The stored entry for a claim view. A view without `confirmed` ends what was stored about it."""
    entry = {key: value for key, value in old.items() if key not in ("confirmed", "confirm_by")}
    entry.update({key: claim[key] for key in KEPT if key in claim})
    if isinstance(claim.get("confirmed"), bool):
        entry.update(confirmed=claim["confirmed"], confirm_by=claim.get("confirm_by"))
    expires = parse_time(entry.get("expires_at"))
    if expires and expires - now > NEAR:
        entry["long"] = entry["expires_at"]  # only such a lease is worth a near-expiry reminder
    return entry


def absorb(state: dict, body: dict, given: dict, suffix: str, payload: dict, now: datetime) -> None:
    claim = body.get("claim")
    if body.get("status") != "committed" or not isinstance(claim, dict) or not isinstance(claim.get("claim_id"), str):
        return
    claims, waiting, key = state["claims"], state["waiting"], claim["claim_id"].lower()
    issued = isinstance(body.get("lease_key"), str) and bool(KEY.fullmatch(body["lease_key"]))
    mark = {"agent": payload.get("agent_id"), "call": payload.get("tool_use_id")}
    if body.get("key_status") == "confirm_to_move":
        # The claim is still its previous holder's, which may be this session too.
        waiting[key] = {**{name: claim[name] for name in KEPT if name in claim}, "confirm_by": body.get("confirm_by"),
                        "asked_as": given.get("holder_session_ref"), **mark}
        return
    replaced = given.get("claim_id")
    if suffix == "whimwren_work_takeover" and isinstance(replaced, str) and replaced.lower() != key:
        claims.pop(replaced.lower(), None)
    if claim.get("status") not in LIVE:
        claims.pop(key, None)
        waiting.pop(key, None)
        return
    entry = view(claim, claims.get(key, {}), now)
    if issued or given.get("action") == "ack_key":
        entry.update(mark)
        waiting.pop(key, None)
    claims[key] = entry


def moved(claim: dict, old: dict) -> bool:
    """Whether a listed claim has another holder than the stored entry says."""
    return any(name in claim and name in old and claim[name] != old[name] for name in ("fence", "holder_session_ref"))


def sync(state: dict, body: dict, given: dict, session: str, now: datetime) -> None:
    listed = body.get("active_work_claims")
    if not isinstance(listed, list):
        return
    views = {item["claim_id"].lower(): item for item in listed
             if isinstance(item, dict) and isinstance(item.get("claim_id"), str)}
    claims, waiting = state["claims"], state["waiting"]
    context = body.get("context_key") or given.get("context_key")
    for key in list(claims):
        if key not in views and claims[key].get("context_key") == context:
            claims.pop(key)
        elif key in views and (key not in waiting or waiting[key].get("dropped")) and moved(views[key], claims[key]):
            claims.pop(key)  # another session has it now
    for key in list(waiting):
        entry, claim = waiting[key], views.get(key)
        if entry.get("context_key") != context or (claim or {}).get("pending_move"):
            continue
        if claim is None:
            waiting.pop(key)  # the claim has ended
        elif moved(claim, entry) and claim.get("holder_session_ref") in {session, entry.get("asked_as")} - {None}:
            claims[key] = waiting.pop(key)  # made, and the answer to the confirmation was lost
        elif "confirmed" in claim or moved(claim, entry):
            # Kept, because an older guard may have written the claim down as this session's. A claim
            # view without the field says nothing about a move, so then confirm_by decides.
            entry["dropped"] = True
    for key, claim in views.items():
        if key in claims or claim.get("holder_session_ref") == session:
            if claim.get("status") in LIVE:
                claims[key] = view(claim, claims.get(key, {}), now)
            else:
                claims.pop(key, None)


# --- questions ---------------------------------------------------------------

def unconfirmed(state: dict, now: datetime) -> dict:
    """Holds that nobody confirmed yet. One past confirm_by has ended: it is no claim at all."""
    return {key: claim for key, claim in state["claims"].items()
            if claim.get("confirmed") is False and not past(claim.get("confirm_by") or claim.get("expires_at"), now)}


def waiting(state: dict, now: datetime) -> dict:
    """Moves to this session whose new key is not confirmed yet."""
    return {key: claim for key, claim in state["waiting"].items()
            if not claim.get("dropped") and not past(claim.get("confirm_by"), now)}


def past(value, now: datetime) -> bool:
    moment = parse_time(value)
    return moment is not None and moment <= now


def held(state: dict, now: datetime) -> dict:
    """The claims whose key this session itself may be holding: not a subagent's, not one that ended.

    The Whimwren CI can extend a lease without this session hearing of it, so the hard deadline counts.
    """
    own = {}
    for key, claim in state["claims"].items():
        end = parse_time(claim.get("hard_deadline_at")) or parse_time(claim.get("expires_at"))
        ended = claim.get("confirmed") is False and key not in unconfirmed(state, now)
        if not claim.get("agent") and claim.get("status") in LIVE and end and end > now and not ended:
            own[key] = claim
    for key, claim in waiting(state, now).items():
        if not claim.get("agent"):
            own.setdefault(key, claim)
    return own


def near_expiry(payload: dict, now: datetime | None = None) -> str | None:
    """Once per lease: this session's claim ends within half an hour. A subagent must not renew it, so
    it neither hears this nor uses it up."""
    session = str(payload.get("session_id") or "")
    if payload.get("agent_id") or os.environ.get("WHIMWREN_KEY_REMINDER", "").strip().lower() == "off":
        return None
    now = now or datetime.now(timezone.utc)

    def due(state: dict) -> list:
        found = []
        for key, claim in held({"claims": state.get("claims") or {}, "waiting": {}}, now).items():
            end = parse_time(claim.get("expires_at"))
            if (claim.get("confirmed") is not False and claim.get("long") == claim.get("expires_at")
                    and claim.get("noted") != claim.get("expires_at") and end and now < end <= now + NEAR):
                found.append((key, claim))
        return found

    if not due(load(session)):
        return None

    def mark(state: dict) -> list:
        found = due(state)
        for key, claim in found:
            state["claims"][key]["noted"] = claim["expires_at"]
        return found

    lines = []
    for key, claim in update(state_path(session), mark):
        last = claim.get("hard_deadline_at") == claim.get("expires_at")
        lines.append(f"Whimwren: your claim {key[:8]} ends {clock(claim['expires_at'])}. " + (
            "That is its latest end and cannot be extended: finish or stop by then." if last else
            "If work remains, renew it with your lease_key and new progress; if it is done, release it."))
    return "\n".join(lines) or None
