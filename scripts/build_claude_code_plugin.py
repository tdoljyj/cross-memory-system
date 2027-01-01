#!/usr/bin/env python3
"""Assemble the private Whimwren plugin for Claude Code from its sources.

A Claude Code plugin installed from a marketplace is copied as a directory, and
symlinks inside it are not followed, so the plugin keeps its own copies of the
files it shares with the rest of this repository. This script makes those
copies; `--check` fails when a copy differs from its source, so the plugin
never ships a Skill or hook that the repository has since changed.

Sources (left) and their copies under integrations/claude-code/whimwren/ (right):
  skills/whimwren/**                    -> skills/whimwren/**
  scripts/hooks/run_python.sh        -> hooks/run_python.sh
  scripts/hooks/whimwren_capture_guard.py -> hooks/whimwren_capture_guard.py
  scripts/hooks/whimwren_client_report.py -> hooks/whimwren_client_report.py
  scripts/hooks/whimwren_decision_reminder.py -> hooks/whimwren_decision_reminder.py
  scripts/hooks/whimwren_key_*.py        -> hooks/whimwren_key_*.py (reminder, restore, state)
  scripts/hooks/whimwren_rules.py        -> hooks/whimwren_rules.py
  scripts/hooks/whimwren_rules_words.json -> hooks/whimwren_rules_words.json
  scripts/hooks/whimwren_work_claim_guard.py -> hooks/whimwren_work_claim_guard.py
  scripts/hooks/whimwren_work_write_set.py -> hooks/whimwren_work_write_set.py

Only files git tracks are copied, so an untracked draft or a .DS_Store in the
source never reaches the plugin; on the plugin side __pycache__ and .DS_Store
are ignored, as scripts/whimwren_components.py does. The plugin's own files
(.claude-plugin/plugin.json, hooks/hooks.json, README.md) are written by hand
and not copied here. Task 67c97003.

plugin.json carries the version of component plugin.claude-code, and an
installed plugin is updated only when that version changes, so files that
changed must never be published under the old number (Decision 46e6cb3f).
Marketplace users install from main, so merging a change publishes it: a pull
request that changes the plugin runs `--release`, which rebuilds the copies and
raises the patch version when the files differ from what the number stood for,
here or on main (`--base`, default origin/main). It refuses a branch that does
not contain that main commit: the number it would pick may be taken there.
`whimwren_components.py check --base` refuses the merge otherwise
(ComponentVersioning v0.4 section 2.6). Both print the whole command, which takes
main in first (`main_release_command` in config/whimwren-components.json).
`--release-check` is run on the merged commit before uploading the plugin to a
claude.ai account.

Usage: python3 scripts/build_claude_code_plugin.py [--check | --release [--base REF] | --release-check]
"""
from __future__ import annotations

import argparse
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import whimwren_components  # noqa: E402

COMPONENT = "plugin.claude-code"
PLUGIN = ROOT / "integrations" / "claude-code" / "whimwren"

# (source relative to ROOT, copy relative to PLUGIN); a directory is copied whole.
COPIES = [
    ("skills/whimwren", "skills/whimwren"),
    ("scripts/hooks/run_python.sh", "hooks/run_python.sh"),
    ("scripts/hooks/whimwren_capture_guard.py", "hooks/whimwren_capture_guard.py"),
    ("scripts/hooks/whimwren_client_report.py", "hooks/whimwren_client_report.py"),
    ("scripts/hooks/whimwren_decision_reminder.py", "hooks/whimwren_decision_reminder.py"),
    ("scripts/hooks/whimwren_key_reminder.py", "hooks/whimwren_key_reminder.py"),
    ("scripts/hooks/whimwren_key_restore.py", "hooks/whimwren_key_restore.py"),
    ("scripts/hooks/whimwren_key_state.py", "hooks/whimwren_key_state.py"),
    ("scripts/hooks/whimwren_rules.py", "hooks/whimwren_rules.py"),
    ("scripts/hooks/whimwren_rules_words.json", "hooks/whimwren_rules_words.json"),
    ("scripts/hooks/whimwren_work_claim_guard.py", "hooks/whimwren_work_claim_guard.py"),
    ("scripts/hooks/whimwren_work_write_set.py", "hooks/whimwren_work_write_set.py"),
]


SKIP_PARTS = {"__pycache__", ".DS_Store"}


def tracked(source: str) -> list[str]:
    """Paths under `source` that git tracks, relative to ROOT, in a stable order."""
    out = subprocess.run(["git", "ls-files", "-z", "--", source], cwd=ROOT, check=True,
                         capture_output=True).stdout
    return sorted(p for p in out.decode("utf-8").split("\0") if p)


def source_files(source: str) -> dict[str, bytes]:
    files = {}
    for rel in tracked(source):
        name = "" if rel == source else Path(rel).relative_to(source).as_posix()
        files[name] = (ROOT / rel).read_bytes()
    return files


def copy_files(path: Path) -> dict[str, bytes]:
    if path.is_file():
        return {"": path.read_bytes()}
    if not path.is_dir():
        return {}
    return {
        p.relative_to(path).as_posix(): p.read_bytes()
        for p in sorted(path.rglob("*"))
        if p.is_file() and not SKIP_PARTS.intersection(p.relative_to(path).parts)
    }


def differences() -> list[str]:
    found = []
    for source, copy in COPIES:
        want, have = source_files(source), copy_files(PLUGIN / copy)
        if not want:
            found.append(f"{source}: source missing")
            continue
        for name in sorted(set(want) | set(have)):
            label = f"{copy}/{name}" if name else copy
            if name not in have:
                found.append(f"{label}: missing from the plugin")
            elif name not in want:
                found.append(f"{label}: not in {source}")
            elif want[name] != have[name]:
                found.append(f"{label}: differs from {source}")
    return found


def build() -> None:
    for source, copy in COPIES:
        dst = PLUGIN / copy
        if dst.is_dir():
            shutil.rmtree(dst)
        elif dst.exists():
            dst.unlink()
        for name, data in source_files(source).items():
            target = dst / name if name else dst
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
            shutil.copymode(ROOT / source / name if name else ROOT / source, target)


def release_blocker() -> str | None:
    """Why these files may not be published under the plugin's version, or None."""
    try:
        return whimwren_components.unreleased_change(COMPONENT, ROOT)
    except whimwren_components.BaseRefError as error:
        return f"cannot tell which commit released the plugin: {error}"


def raise_pending() -> bool:
    """No commit carries the version yet: it is already raised and waits for its commit."""
    return whimwren_components.released_at(COMPONENT, ROOT) is None


def main_commit(base: str | None) -> str | None:
    """The main commit to compare with, or None: without --base, a checkout with no origin/main is not compared."""
    try:
        return whimwren_components.resolve_base(base or "origin/main", ROOT)
    except whimwren_components.BaseRefError as error:
        if base is not None:
            raise
        print(f"claude-code plugin: not compared with main: {error}", file=sys.stderr)
        return None


def contains(commit: str) -> bool:
    return subprocess.run(["git", "merge-base", "--is-ancestor", commit, "HEAD"], cwd=ROOT, capture_output=True).returncode == 0


def taken_on_main(component: dict, commit: str) -> bool:
    """Whether main already has this version with other files."""
    manifest = whimwren_components.base_manifest(commit, ROOT)
    return manifest is not None and whimwren_components.unraised_on_main(component, manifest, commit, ROOT) is not None


def release(base: str | None = None) -> int:
    """Rebuild the copies and raise the patch version if the files changed under the current one."""
    component = whimwren_components.by_id(whimwren_components.load_manifest(ROOT))[COMPONENT]
    version = component["version"]
    try:
        main = main_commit(base)
        if main and not contains(main):
            print(f"claude-code plugin: this branch does not contain main ({main[:12]}), which may already use the next "
                  f"version. {whimwren_components.release_step(component)}", file=sys.stderr)
            return 1
        build()
        note = whimwren_components.untracked_note(component, ROOT)
        if note:
            print(f"claude-code plugin:{note}", file=sys.stderr)
        stands = not (main and taken_on_main(component, main)) and (raise_pending() or release_blocker() is None)
    except whimwren_components.BaseRefError as error:
        print(f"claude-code plugin: {error}", file=sys.stderr)
        return 1
    if stands:
        print(f"claude-code plugin: version {version} stands")
        return 0
    parts = list(whimwren_components.parse_version(version))
    parts[-1] += 1
    raised = ".".join(map(str, parts))
    whimwren_components.bump(COMPONENT, raised, ROOT)
    print(f"claude-code plugin: version {version} -> {raised}")
    print("Then run: node apps/whimwren-cloud/scripts/generate-agent-contract.mjs, and commit")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--check", action="store_true", help="fail if a copy differs from its source")
    mode.add_argument("--release", action="store_true", help="rebuild and raise the version if the files changed")
    mode.add_argument("--release-check", action="store_true",
                      help="fail unless this commit may be published under its version")
    parser.add_argument("--base", help="with --release: the main commit to compare with (default origin/main)")
    args = parser.parse_args(argv)
    if args.base is not None and not args.release:
        parser.error("--base goes with --release")
    if args.release:
        return release(args.base)
    if args.check or args.release_check:
        found = differences()
        for line in found:
            print(f"claude-code plugin: {line}", file=sys.stderr)
        if found:
            print(f"Run: {whimwren_components.host_command('python3 scripts/build_claude_code_plugin.py')}", file=sys.stderr)
            return 1
        blocker = release_blocker() if args.release_check else None
        if blocker:
            try:
                if raise_pending():
                    print("claude-code plugin: the raised version is not committed yet; commit it, then check again",
                          file=sys.stderr)
                    return 1
            except whimwren_components.BaseRefError:
                pass  # the blocker says so
            print(f"claude-code plugin: {blocker}", file=sys.stderr)
            print(f"Run: {whimwren_components.host_command('python3 scripts/build_claude_code_plugin.py --release')}",
                  file=sys.stderr)
            return 1
        print("claude-code plugin: copies match their sources")
        return 0
    build()
    print(f"claude-code plugin: copied {len(COPIES)} sources into {PLUGIN.relative_to(ROOT)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
