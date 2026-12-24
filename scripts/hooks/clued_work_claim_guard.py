"""Old name of whimwren_work_claim_guard.py (Whimwren rename B7), kept until every Claude Code session and installed plugin has moved on.

A session started before the rename still calls this path from its .claude/settings.json snapshot, and the installed
Whimwren plugin before its dual-name release checks that this file exists to skip its own copy of the capture guard.
It runs the hook under its new name, with the same stdin, environment and exit code. Remove in B8.
"""
import runpy
from pathlib import Path

runpy.run_path(str(Path(__file__).with_name("whimwren_work_claim_guard.py")), run_name="__main__")
