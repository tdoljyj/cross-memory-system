#!/usr/bin/env python3
"""Claude Code PreToolUse hook: inject an observed `client_report` into resume.

Client advisories (Tasks 85bd3d6d + 210ac820, proposal v2 Note bf25aeb7)
batch 3: the server can only judge Skill/tool freshness from a report the
client actually sends, and an agent asked to self-report will forget or
guess. This hook is the deterministic observer for the Claude Code plugin:
on `whimwren_session_resume` it rewrites the whole tool input with a
`client_report` added (Claude Code replaces the input object, so every
original field is written back unchanged) and lets the call through.

What it can observe from inside the plugin, and nothing more:

* `installation_id`: a persistent random id kept in ~/.whimwren/
  (WHIMWREN_HOME overrides the folder), created once and reused, so the
  server can tell one installation's advisories from another's. It is not
  derived from the machine, the account or any credential.
* `host_kind: "claude-code"`, `source: "observed"`: this code, not the
  agent, is reporting.
* `skill`: the plugin copy's Skill version (skills/whimwren/SKILL.md next
  to this hook) and the plugin's own version (.claude-plugin/plugin.json),
  both `origin: "plugin"`, when those files are readable.
* `tools`: only `filter: {kind: "unknown"}`. A PreToolUse hook cannot see
  the host's tool table, so discovered/visible names are left out entirely
  rather than sent as empty lists: an empty list would read on the server
  as "every tool is missing", while an omitted one reads as unknown.

Fail-open: any error (unreadable input, an unwritable home, a missing
version file) prints nothing and exits 0, so resume runs exactly as the
agent called it. WHIMWREN_CLIENT_REPORT=off turns the hook off.

Cloud sessions (CLAUDE_CODE_REMOTE): a cloud project session refuses a call
whose arguments a hook changed, so there the hook stays silent and resume
goes out exactly as the agent wrote it, without a client_report.
"""
from __future__ import annotations

import json
import os
import re
import sys
import uuid
from pathlib import Path

__version__ = "1.0.1"

RESUME_TOOL = "whimwren_session_resume"
ID_FILE = "installation_id"
# The shape the server accepts for installation_id (client-advisories.ts).
ID_SHAPE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:-]{7,127}")
SEMVER = re.compile(r"\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?")
SKILL_VERSION = re.compile(r'^\s*version:\s*"?([0-9][^"\s]*)"?\s*$', re.MULTILINE)


def home() -> Path:
    override = os.environ.get("WHIMWREN_HOME", "").strip()
    return Path(override) if override else Path.home() / ".whimwren"


def installation_id() -> str:
    """The persistent random id for this installation, created on first use."""
    folder = home()
    path = folder / ID_FILE
    try:
        existing = path.read_text(encoding="utf-8").strip()
    except OSError:
        existing = ""
    if ID_SHAPE.fullmatch(existing):
        return existing
    fresh = f"whimwren-{uuid.uuid4()}"
    folder.mkdir(parents=True, exist_ok=True)
    if existing:
        # A corrupt id is replaced atomically; a missing one is created
        # exclusively below so two first resumes cannot mint two ids.
        tmp = folder / f".{ID_FILE}.{os.getpid()}.tmp"
        tmp.write_text(fresh + "\n", encoding="utf-8", newline="\n")
        os.replace(tmp, path)
        return fresh
    try:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:  # another resume created it first; keep theirs
        theirs = path.read_text(encoding="utf-8").strip()
        if ID_SHAPE.fullmatch(theirs):
            return theirs
        raise
    with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
        handle.write(fresh + "\n")
    return fresh


def skill_version(hook_dir: Path) -> str | None:
    """Version of the Skill copy shipped with this hook, plugin layout first."""
    for candidate in (hook_dir.parent / "skills" / "whimwren" / "SKILL.md",
                      hook_dir.parents[1] / "skills" / "whimwren" / "SKILL.md"):
        try:
            head = candidate.read_text(encoding="utf-8")[:2048]
        except OSError:
            continue
        match = SKILL_VERSION.search(head)
        if match and SEMVER.fullmatch(match.group(1)):
            return match.group(1)
    return None


def plugin_version(hook_dir: Path) -> str | None:
    for candidate in (hook_dir.parent / ".claude-plugin" / "plugin.json",
                      hook_dir.parents[1] / "integrations" / "claude-code" / "whimwren"
                      / ".claude-plugin" / "plugin.json"):
        try:
            version = json.loads(candidate.read_text(encoding="utf-8")).get("version")
        except (OSError, ValueError, AttributeError):
            continue
        if isinstance(version, str) and SEMVER.fullmatch(version):
            return version
    return None


def client_report(hook_dir: Path) -> dict:
    skill = []
    version = skill_version(hook_dir)
    if version:
        skill.append({"id": "whimwren", "version": version, "origin": "plugin"})
    version = plugin_version(hook_dir)
    if version:
        skill.append({"id": "plugin.claude-code", "version": version, "origin": "plugin"})
    report: dict = {
        "installation_id": installation_id(),
        "host_kind": "claude-code",
        "source": "observed",
        # No discovered/visible names: a hook cannot see the tool table,
        # and an empty list would claim every tool is missing.
        "tools": {"filter": {"kind": "unknown"}},
    }
    if skill:
        report["skill"] = skill
    return report


def updated_input(payload: dict, hook_dir: Path) -> dict | None:
    """The whole resume input with client_report added, or None to stay silent."""
    if payload.get("hook_event_name") != "PreToolUse":
        return None
    tool = payload.get("tool_name")
    if not isinstance(tool, str) or not tool.endswith(RESUME_TOOL):
        return None
    given = payload.get("tool_input")
    if not isinstance(given, dict):
        return None
    return {**given, "client_report": client_report(hook_dir)}


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    try:
        if os.environ.get("WHIMWREN_CLIENT_REPORT", "").strip().lower() == "off":
            return 0
        # Changing the arguments gets the whole call refused in a cloud session.
        if os.environ.get("CLAUDE_CODE_REMOTE", "").strip().lower() not in ("", "0", "false", "no", "off"):
            return 0
        payload = json.loads(sys.stdin.buffer.read().decode("utf-8", "replace"))
        if not isinstance(payload, dict):
            return 0
        rewritten = updated_input(payload, Path(__file__).resolve().parent)
        if rewritten is not None:
            print(json.dumps({"hookSpecificOutput": {
                "hookEventName": "PreToolUse",
                "permissionDecision": "allow",
                "permissionDecisionReason": "Whimwren client report injected into resume",
                "updatedInput": rewritten,
            }}, ensure_ascii=False))
    except Exception:  # fail-open: resume must never wait on this hook
        return 0
    return 0


if __name__ == "__main__":
    sys.exit(main())
