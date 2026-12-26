"""Tests for the private Whimwren plugin for Claude Code (integrations/claude-code/whimwren, Task 67c97003)."""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PLUGIN = ROOT / "integrations" / "claude-code" / "whimwren"
MARKETPLACE = ROOT / ".claude-plugin" / "marketplace.json"
BUILD = ROOT / "scripts" / "build_claude_code_plugin.py"


def load(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def stop_command() -> str:
    return load(PLUGIN / "hooks" / "hooks.json")["hooks"]["Stop"][0]["hooks"][0]["command"]


class PluginLayoutTest(unittest.TestCase):
    def test_copies_match_their_sources(self) -> None:
        run = subprocess.run([sys.executable, str(BUILD), "--check"], capture_output=True, text=True)
        self.assertEqual(run.returncode, 0, run.stderr)

    def test_only_tracked_source_files_count(self) -> None:
        # An untracked file in the source (a .DS_Store, a draft) is neither copied nor reported.
        stray = ROOT / "skills" / "whimwren" / "references" / "untracked-draft-for-test.md"
        self.assertFalse(stray.exists())
        stray.write_text("draft\n", encoding="utf-8")
        try:
            run = subprocess.run([sys.executable, str(BUILD), "--check"], capture_output=True, text=True)
            self.assertEqual(run.returncode, 0, run.stderr)
        finally:
            stray.unlink()

    def test_manifest(self) -> None:
        manifest = load(PLUGIN / ".claude-plugin" / "plugin.json")
        self.assertEqual(manifest["name"], "whimwren-auto")
        # Never the Skill's own name: a Skill uploaded to a claude.ai account reaches the desktop app as a
        # plugin named after the Skill, and Claude Code drops the installed plugin of the same name whole
        # (no hooks, no connection).
        self.assertFalse((PLUGIN / "skills" / manifest["name"]).exists())
        self.assertEqual(manifest["displayName"], "Whimwren")
        # No version on purpose: Claude Code then versions the install by commit, so a rebuilt
        # Skill or guard reaches existing installs; a pinned version would hide it until someone
        # raised it by hand.
        self.assertNotIn("version", manifest)
        # Shared-rules memory §4.4: one plugin is enough. It declares one connection, this address, with no
        # key, header or environment variable; the Owner authorizes it once in the browser.
        self.assertNotIn("mcpServers", manifest)
        self.assertEqual(load(PLUGIN / ".mcp.json"), {"mcpServers": {"whimwren": {
            "type": "http", "url": "https://whimwren.com/mcp?via=plugin"}}})
        # claude.ai and Cowork refuse a plugin with a top-level bin/.
        self.assertFalse((PLUGIN / "bin").exists())
        self.assertTrue((PLUGIN / "skills" / "whimwren" / "SKILL.md").is_file())

    def test_marketplace_lists_the_plugin(self) -> None:
        market = load(MARKETPLACE)
        self.assertEqual(market["name"], "whimwren-private")
        # One entry only, named by the manifest (single source), no leftover old-name entry.
        self.assertEqual(len(market["plugins"]), 1)
        entry = market["plugins"][0]
        self.assertEqual(entry["name"], load(PLUGIN / ".claude-plugin" / "plugin.json")["name"])
        self.assertEqual((ROOT / entry["source"]).resolve(), PLUGIN.resolve())

    def test_readme_commands_match_manifest(self) -> None:
        name = load(PLUGIN / ".claude-plugin" / "plugin.json")["name"]
        market = load(MARKETPLACE)["name"]
        readme = (PLUGIN / "README.md").read_text(encoding="utf-8")
        self.assertIn(f"/plugin install {name}@{market}", readme)
        self.assertIn(f"/plugin marketplace update {market}", readme)
        self.assertIn(f"/{name}:whimwren", readme)
        self.assertIn(f"plugin:{name}:whimwren", readme)
        self.assertNotIn("plugin:whimwren:whimwren", readme)
        self.assertNotIn(f"whimwren@{market}", readme)

    def test_old_hook_names_only_delegate(self) -> None:
        # B7 dual name: scripts/hooks/clued_*.py stay as tiny shims (a session started before the rename, the
        # installed plugin's existence check); each runs its whimwren_*.py and holds nothing else. Removed in B8.
        hooks = ROOT / "scripts" / "hooks"
        for name in ("capture_guard", "version_check", "work_claim_guard"):
            old, new = hooks / f"clued_{name}.py", hooks / f"whimwren_{name}.py"
            self.assertTrue(new.is_file(), new)
            text = old.read_text(encoding="utf-8")
            self.assertIn(f'runpy.run_path(str(Path(__file__).with_name("whimwren_{name}.py")), run_name="__main__")', text)
            self.assertLess(len(text.splitlines()), 15, old)
        self.assertFalse((hooks / "clued_work_write_set.py").exists())

    def test_old_directory_gone(self) -> None:
        self.assertFalse((ROOT / "integrations" / "claude-code" / "clued").exists())

    def test_no_old_names_on_install_side(self) -> None:
        # Mechanical copies follow their sources (not renamed in this batch): skills/** and the
        # two script copies under hooks/. B8 tightens this once the sources are renamed.
        old = re.compile(r"clued|kooyumi|kooyomi|beamingface", re.I)
        # README keeps the old install command once (migration note: clued@clued-private is uninstalled once).
        allowed = ("clued@clued-private",)
        copies = {PLUGIN / "hooks" / "whimwren_capture_guard.py", PLUGIN / "hooks" / "run_python.sh"}
        files = [MARKETPLACE] + [p for p in PLUGIN.rglob("*") if p.is_file()
                                 and (PLUGIN / "skills") not in p.parents and p not in copies]
        for path in files:
            for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
                if old.search(line) and not any(a in line for a in allowed):
                    self.fail(f"{path.relative_to(ROOT)}:{number} keeps an old name: {line.strip()}")

    @unittest.skipUnless(shutil.which("claude"), "Claude Code CLI not installed")
    def test_claude_validates_plugin_and_marketplace(self) -> None:
        for target in (PLUGIN, ROOT):
            run = subprocess.run([shutil.which("claude"), "plugin", "validate", str(target)],
                                 capture_output=True, text=True, timeout=120)
            self.assertEqual(run.returncode, 0, run.stdout + run.stderr)


class PluginStopHookTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)

    def run_stop(self, project_dir: Path) -> subprocess.CompletedProcess:
        # A committed Whimwren write with no checkpoint after it: the capture guard blocks the stop.
        entries = [
            {"type": "assistant", "message": {"role": "assistant", "content": [
                {"type": "tool_use", "id": "w1", "name": "mcp__Whimwren__whimwren_record_mutate",
                 "input": {"scope": "global"}}]}},
            {"type": "user", "message": {"role": "user", "content": [
                {"type": "tool_result", "tool_use_id": "w1",
                 "content": json.dumps({"status": "committed", "event_ids": ["1"]})}]}},
        ]
        transcript = Path(self.tmp.name) / "s.jsonl"
        transcript.write_text("".join(json.dumps(e) + "\n" for e in entries), encoding="utf-8")
        payload = {"session_id": "plugin-test", "transcript_path": str(transcript),
                   "hook_event_name": "Stop", "stop_hook_active": False}
        env = {**os.environ, "TMPDIR": self.tmp.name, "CLAUDE_PLUGIN_ROOT": str(PLUGIN),
               "CLAUDE_PROJECT_DIR": str(project_dir)}
        env.pop("WHIMWREN_CAPTURE_GUARD", None)
        env.pop("CLUED_CAPTURE_GUARD", None)
        return subprocess.run(["sh", "-c", stop_command()], input=json.dumps(payload), text=True,
                              capture_output=True, env=env, timeout=30)

    def test_blocks_an_unchecked_write_in_another_project(self) -> None:
        run = self.run_stop(Path(self.tmp.name))
        self.assertEqual(run.returncode, 2, run.stderr)
        self.assertIn("Whimwren capture guard", run.stderr)

    def test_stays_quiet_where_the_project_runs_its_own_guard(self) -> None:
        # This repository's .claude/settings.json already runs the guard; the plugin must not run it twice.
        run = self.run_stop(ROOT)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual(run.stderr, "")


if __name__ == "__main__":
    unittest.main()
