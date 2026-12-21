"""Repo-hosted hook projection: emit/check semantics (hooks/consumer source of truth)."""
from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parent.parent / "scripts"
sys.path.insert(0, str(SCRIPTS))

import hook_projection as hp  # noqa: E402

SOURCE_TEXT = (
    "# hook v-test\n"
    "版本真值核对 / 触发式 / 禁自动化 sentinels present.\n"
)


def _git(args: list[str], cwd: Path) -> None:
    subprocess.run(args, cwd=cwd, check=True, capture_output=True)


class HookProjectionTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.repo = Path(self._tmp.name)
        (self.repo / "hooks" / "consumer").mkdir(parents=True)
        (self.repo / "hooks" / "consumer" / "dsh.md").write_text(SOURCE_TEXT, encoding="utf-8")
        self.target = self.repo / "endpoints" / "dsh" / "AGENTS.md"
        config = {
            "endpoints": {
                "dsh": {
                    "local": True,
                    "targets": [str(self.target)],
                }
            }
        }
        (self.repo / "hook-projection.json").write_text(json.dumps(config), encoding="utf-8")
        _git(["git", "init", "-q"], self.repo)
        _git(["git", "config", "user.email", "t@t"], self.repo)
        _git(["git", "config", "user.name", "t"], self.repo)
        (self.repo / "seed.txt").write_text("seed", encoding="utf-8")
        _git(["git", "add", "-A"], self.repo)
        _git(["git", "commit", "-qm", "seed"], self.repo)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_emit_then_pass(self) -> None:
        meta = hp.emit(self.repo, "dsh")
        on_disk = (self.repo / "hooks" / "consumer" / "dsh.md").read_bytes()
        self.assertEqual(meta["source_sha256"], hp.sha256_bytes(on_disk))
        self.assertEqual(self.target.read_bytes(), on_disk)
        status, reasons = hp.check(self.repo, "dsh")
        self.assertEqual(status, "PASS", reasons)

    def test_source_change_makes_projection_stale(self) -> None:
        hp.emit(self.repo, "dsh")
        (self.repo / "hooks" / "consumer" / "dsh.md").write_text(
            SOURCE_TEXT + "more\n", encoding="utf-8"
        )
        status, reasons = hp.check(self.repo, "dsh")
        self.assertEqual(status, "FAIL")
        self.assertTrue(any("stale" in reason for reason in reasons), reasons)

    def test_target_drift_detected(self) -> None:
        hp.emit(self.repo, "dsh")
        self.target.write_text("drifted", encoding="utf-8")
        status, reasons = hp.check(self.repo, "dsh")
        self.assertEqual(status, "FAIL")
        self.assertTrue(any("drift" in reason for reason in reasons), reasons)

    def test_missing_target_detected(self) -> None:
        hp.emit(self.repo, "dsh")
        self.target.unlink()
        status, reasons = hp.check(self.repo, "dsh")
        self.assertEqual(status, "FAIL")
        self.assertTrue(any("missing" in reason for reason in reasons), reasons)

    def test_not_emitted_blocks(self) -> None:
        status, reasons = hp.check(self.repo, "dsh")
        self.assertEqual(status, "FAIL")
        self.assertTrue(any("not emitted" in reason for reason in reasons), reasons)

    def test_history_rewrite_detected(self) -> None:
        (self.repo / "change.txt").write_text("change", encoding="utf-8")
        _git(["git", "add", "-A"], self.repo)
        _git(["git", "commit", "-qm", "change"], self.repo)
        hp.emit(self.repo, "dsh")
        _git(["git", "reset", "--hard", "HEAD~1"], self.repo)
        status, reasons = hp.check(self.repo, "dsh")
        self.assertEqual(status, "FAIL")
        self.assertTrue(
            any("not an ancestor" in reason for reason in reasons), reasons
        )

    def test_sentinel_missing_blocks(self) -> None:
        hp.emit(self.repo, "dsh")
        (self.repo / "hooks" / "consumer" / "dsh.md").write_text(
            "# hook without sentinels\n", encoding="utf-8"
        )
        status, reasons = hp.check(self.repo, "dsh")
        self.assertEqual(status, "FAIL")
        self.assertTrue(any("sentinel" in reason for reason in reasons), reasons)

    def test_endpoint_listing_semantics(self) -> None:
        self.assertEqual(hp.local_endpoints(self.repo), ["dsh"])
        (self.repo / "hooks" / "consumer" / "codex.md").write_text("placeholder\n", encoding="utf-8")
        self.assertEqual(hp.available_sources(self.repo), ["codex", "dsh"])
        self.assertEqual(hp.configured_endpoints(self.repo), ["dsh"])


if __name__ == "__main__":
    unittest.main()