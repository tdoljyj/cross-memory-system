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
        self.assertEqual(manifest["name"], "whimwren")
        self.assertEqual(manifest["displayName"], "Whimwren")
        # An upgrade shows a higher version (Decision 46e6cb3f); --release-check refuses changed files
        # under an old one.
        listed = {c["id"]: c["version"] for c in load(ROOT / "config" / "whimwren-components.json")["components"]}
        self.assertEqual(manifest["version"], listed["plugin.claude-code"])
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

    def test_old_hook_shims_removed(self) -> None:
        # B8: the dual-name shims under scripts/hooks were deleted with the rename window; only the current
        # hook files remain.
        hooks = ROOT / "scripts" / "hooks"
        self.assertEqual({p.name for p in hooks.glob("*.py")}, {
            "whimwren_capture_guard.py", "whimwren_rules.py", "whimwren_version_check.py",
            "whimwren_work_claim_guard.py", "whimwren_work_write_set.py",
        })

    def test_old_directory_gone(self) -> None:
        self.assertFalse((ROOT / "integrations" / "claude-code" / "clued").exists())

    def test_no_old_names_on_install_side(self) -> None:
        # Mechanical copies follow their sources (not renamed in this batch): skills/** and the
        # script copies under hooks/. B8 tightens this once the sources are renamed.
        old = re.compile(r"clued|kooyumi|kooyomi|beamingface", re.I)
        # README keeps the old install command once (migration note: clued@clued-private is uninstalled once).
        allowed = ("clued@clued-private",)
        copies = {PLUGIN / "hooks" / name for name in (
            "whimwren_capture_guard.py", "run_python.sh",
            "whimwren_work_claim_guard.py", "whimwren_work_write_set.py")}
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


GUARD = "whimwren_work_claim_guard.py"
WHIMWREN_REMOTE = "https://github.com/tdoljyj/cross-memory-system.git"


class PluginWorkClaimGuardTest(unittest.TestCase):
    """The plugin's work-claim guard, run through the commands hooks.json registers."""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.project = Path(self.tmp.name) / "project"
        self.project.mkdir()
        self.git("init", "-q")
        self.session = 0

    def git(self, *args: str) -> None:
        env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
        subprocess.run(["git", "-C", str(self.project), *args], check=True, capture_output=True, env=env, timeout=30)

    def commands(self, event: str, tool: str) -> list[str]:
        return [hook["command"] for group in load(PLUGIN / "hooks" / "hooks.json")["hooks"][event]
                for hook in group["hooks"] if GUARD in hook.get("command", "")
                and (event == "SessionStart" or re.fullmatch(group["matcher"], tool))]

    def fire(self, event: str, tool: str = "", tool_input: dict | None = None, response: dict | None = None,
             **extra: str) -> subprocess.CompletedProcess:
        self.session += 1  # Publish and spend are reported once per session.
        payload = {"session_id": f"s{self.session}", "hook_event_name": event, "cwd": str(self.project)}
        if tool:
            payload.update(tool_name=tool, tool_input=tool_input or {})
        if response is not None:
            payload["tool_response"] = response
        env = {**os.environ, "TMPDIR": self.tmp.name, "CLAUDE_PLUGIN_ROOT": str(PLUGIN),
               "CLAUDE_PROJECT_DIR": str(self.project), "PYTHONDONTWRITEBYTECODE": "1"}
        for name in ("WHIMWREN_CONTEXT_READ_TOKEN", "CLUED_CONTEXT_READ_TOKEN"):
            env.pop(name, None)
        env.update(extra)
        [command] = self.commands(event, tool)
        return subprocess.run(["sh", "-c", command], input=json.dumps(payload), text=True,
                              capture_output=True, env=env, timeout=30)

    def acts(self) -> list[subprocess.CompletedProcess]:
        return [self.fire("PreToolUse", "Bash", {"command": "git push"}),
                self.fire("PreToolUse", "Bash", {"command": "npm install"}),
                self.fire("PreToolUse", "Edit", {"file_path": str(self.project / "a.py")})]

    def claimed(self) -> subprocess.CompletedProcess:
        claim = {"claim_id": "11111111-1111-4111-8111-111111111111", "task_id": "22222222-2222-4222-8222-222222222222",
                 "fence": 1, "lease_version": 1, "status": "ACTIVE", "write_set": ["a.py"],
                 "expires_at": "2099-01-01T00:00:00+00:00"}
        return self.fire("PostToolUse", "mcp__Whimwren__whimwren_work_claim",
                         response={"status": "committed", "receipt_id": "r1", "claim": claim})

    def assert_silent(self) -> None:
        for run in [*self.acts(), self.fire("SessionStart"), self.claimed()]:
            self.assertEqual((run.returncode, run.stdout, run.stderr), (0, "", ""))
        self.assertFalse((self.project / ".whimwren").exists())

    def assert_guards(self) -> None:
        self.assertEqual([run.returncode for run in self.acts()], [2, 2, 2])
        self.assertIn("whimwren_work_claim", self.fire("SessionStart").stdout)

    def install_own_copy(self, text: str, registered: bool = True) -> None:
        hooks = self.project / "scripts" / "hooks"
        hooks.mkdir(parents=True, exist_ok=True)
        (hooks / GUARD).write_text(text, encoding="utf-8")
        (self.project / ".claude").mkdir(exist_ok=True)
        settings = load(ROOT / ".claude" / "settings.json") if registered else {"hooks": {}}
        (self.project / ".claude" / "settings.json").write_text(json.dumps(settings), encoding="utf-8")

    def test_does_nothing_in_a_project_that_does_not_use_claims(self) -> None:
        self.assert_silent()
        for remote in ("https://github.com/someone/else.git", "https://github.com/someone/cross-memory-system.git",
                       "https://github.com/tdoljyj/cross-memory-system-notes"):
            with self.subTest(remote=remote):
                self.git("config", "remote.origin.url", remote)
                self.assert_silent()

    def test_does_nothing_outside_git(self) -> None:
        shutil.rmtree(self.project / ".git")
        self.assert_silent()

    def test_guards_the_whimwren_repository_however_its_remote_is_written(self) -> None:
        for name, remote in (("origin", WHIMWREN_REMOTE), ("upstream", "git@github.com:Tdoljyj/Cross-Memory-System"),
                             ("origin", "ssh://git@github.com/tdoljyj/cross-memory-system.git/")):
            with self.subTest(remote=remote):
                self.git("config", f"remote.{name}.url", remote)
                self.assert_guards()
                self.git("config", "--unset", f"remote.{name}.url")

    def test_no_environment_variable_switches_it_off(self) -> None:
        self.git("config", "remote.origin.url", WHIMWREN_REMOTE)
        for prefix in ("WHIMWREN_", "CLUED_"):
            for name, value in (("WORK_CLAIM_GUARD", "off"), ("WORK_CLAIM", "11111111-1111-4111-8111-111111111111")):
                with self.subTest(name=prefix + name):
                    run = self.fire("PreToolUse", "Bash", {"command": "git push"}, **{prefix + name: value})
                    self.assertEqual(run.returncode, 2, run.stderr)

    def test_steps_aside_only_for_a_registered_copy_that_is_not_older(self) -> None:
        self.git("config", "remote.origin.url", WHIMWREN_REMOTE)
        same = (PLUGIN / "hooks" / GUARD).read_text(encoding="utf-8")
        version = re.search(r'^__version__ = "([^"]+)"', same, re.MULTILINE).group(0)
        for label, text, registered in (("empty", "", True), ("older", same.replace(version, '__version__ = "1.0.0"'), True),
                                        ("same version, other content", same + "\n# changed\n", True),
                                        ("not registered", same, False)):
            with self.subTest(label):
                self.install_own_copy(text, registered)
                self.assert_guards()
        for label, text in (("same", same), ("newer", same.replace(version, '__version__ = "99.0.0"'))):
            with self.subTest(label):
                self.install_own_copy(text)
                self.assert_silent()

    def test_stays_quiet_in_this_repository(self) -> None:
        self.git("config", "remote.origin.url", WHIMWREN_REMOTE)
        self.install_own_copy((ROOT / "scripts" / "hooks" / GUARD).read_text(encoding="utf-8"))
        self.assert_silent()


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
